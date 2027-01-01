import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveWeixinCredentialFile, type FeishuDomain } from '../config.js';
import { DingTalkBotClient } from '../dingtalk/bot-client.js';
import { BotClient } from '../feishu/bot-client.js';
import { TelegramBotClient } from '../telegram/bot-client.js';
import { WeComBotClient } from '../wecom/bot-client.js';
import { DEFAULT_WEIXIN_BASE_URL } from '../weixin/api.js';
import { WeixinBotClient } from '../weixin/bot-client.js';
import { runWeixinLogin } from './weixin-login.js';

export function parseEnvFile(content: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    result.set(key, value);
  }
  return result;
}

function formatEnvValue(value: string): string {
  if (value === '') return '';
  if (/[\s#"'`]/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

export function mergeEnvContent(
  templateOrExisting: string,
  updates: Record<string, string>,
): string {
  const remaining = new Map(Object.entries(updates));
  const lines = templateOrExisting ? templateOrExisting.split(/\r?\n/) : [];
  const nextLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed && !trimmed.startsWith('#')) {
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex > 0) {
        const key = trimmed.slice(0, eqIndex).trim();
        if (remaining.has(key)) {
          const val = remaining.get(key) ?? '';
          nextLines.push(`${key}=${formatEnvValue(val)}`);
          remaining.delete(key);
          continue;
        }
      }
    }
    nextLines.push(rawLine);
  }

  if (remaining.size > 0) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== '') {
      nextLines.push('');
    }
    for (const [key, val] of remaining.entries()) {
      nextLines.push(`${key}=${formatEnvValue(val)}`);
    }
  }

  return `${nextLines.join('\n').replace(/\n+$/, '')}\n`;
}

function detectBinary(binName: string, extraDirs: string[]): string | undefined {
  const pathDirs = (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean);
  for (const dir of [...new Set([...pathDirs, ...extraDirs])]) {
    const candidate = path.join(dir, binName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return undefined;
}

function printHelp(): void {
  console.log(
    [
      'IM Antigravity x Codex Bridge - Setup Wizard',
      '',
      'Usage:',
      '  npm run setup',
      '  node dist/scripts/setup.js [--help]',
      '',
      'Configures and checks Feishu/Lark, Telegram, DingTalk, personal WeChat, and WeCom Smart Bot.',
      'The wizard can also start the bridge, create a Feishu group, or install launchd.',
    ].join('\n'),
  );
}

async function runSetupWizard(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
    return;
  }

  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) {
    throw new Error(`Node.js >= 22.13 is required (current: ${process.versions.node}).`);
  }

  const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  process.chdir(projectDir);
  const envPath = path.join(projectDir, '.env');
  const examplePath = path.join(projectDir, '.env.example');

  const baseContent = fs.existsSync(envPath)
    ? fs.readFileSync(envPath, 'utf8')
    : fs.existsSync(examplePath)
      ? fs.readFileSync(examplePath, 'utf8')
      : '';
  const existing = parseEnvFile(baseContent);

  const detectedAgy = detectBinary('agy', ['/opt/homebrew/bin', '/usr/local/bin']);
  const detectedAcpx = detectBinary('acpx', [
    '/opt/homebrew/opt/node/bin',
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]);

  console.log('====================================================');
  console.log('IM Antigravity x Codex Bridge - Interactive Setup');
  console.log('====================================================');
  console.log(`Project dir : ${projectDir}`);
  console.log(`Node.js     : v${process.versions.node}`);
  console.log(`agy binary  : ${detectedAgy ?? 'not found on PATH'}`);
  console.log(`acpx binary : ${detectedAcpx ?? 'not found on PATH'}`);
  console.log('');

  const rl = createInterface({ input, output });
  const ask = async (
    label: string,
    defaultValue = '',
    options: { required?: boolean; maskDefault?: boolean } = {},
  ): Promise<string> => {
    const hint = defaultValue
      ? options.maskDefault
        ? ' [***set***, Enter to keep]'
        : ` [${defaultValue}]`
      : '';
    while (true) {
      const answer = (await rl.question(`${label}${hint}: `)).trim();
      const resolved = answer || defaultValue;
      if (options.required && !resolved) {
        console.log('  -> This field is required.');
        continue;
      }
      return resolved;
    }
  };

  let updates: Record<string, string> = {};
  let selectedDomain: FeishuDomain = 'feishu';
  try {
    const hasFeishuExisting = Boolean(
      existing.get('AGY_FEISHU_APP_ID') && existing.get('CODEX_FEISHU_APP_ID'),
    );
    const hasTgExisting = Boolean(
      existing.get('TELEGRAM_AGY_BOT_TOKEN') && existing.get('TELEGRAM_CODEX_BOT_TOKEN'),
    );
    const hasDingTalkAgy = Boolean(existing.get('DINGTALK_AGY_CLIENT_ID'));
    const hasDingTalkCodex = Boolean(existing.get('DINGTALK_CODEX_CLIENT_ID'));
    const hasWeixinExisting = existing.get('WEIXIN_ENABLED') === 'true' || Boolean(existing.get('WEIXIN_BOT_TOKEN'));
    const hasWeComAgy = Boolean(existing.get('WECOM_AGY_BOT_ID'));
    const hasWeComCodex = Boolean(existing.get('WECOM_CODEX_BOT_ID'));
    const defaultChannelChoice = [
      hasFeishuExisting && '1', hasTgExisting && '2', (hasDingTalkAgy || hasDingTalkCodex) && '3', hasWeixinExisting && '4',
      (hasWeComAgy || hasWeComCodex) && '5',
    ].filter(Boolean).join(',') || '1';

    console.log('Select messaging channels to configure:');
    console.log('  [1] Feishu / Lark');
    console.log('  [2] Telegram');
    console.log('  [3] DingTalk Stream');
    console.log('  [4] Personal WeChat (iLink)');
    console.log('  [5] WeCom Smart Bot (Long Connection)');
    const choices = (await ask('Channel numbers (comma-separated)', defaultChannelChoice)).split(',').map((value) => value.trim());
    if (choices.some((choice) => !['1', '2', '3', '4', '5'].includes(choice))) throw new Error('Select channel numbers 1 through 5.');
    const enableFeishu = choices.includes('1');
    const enableTelegram = choices.includes('2');
    const enableDingTalk = choices.includes('3');
    const enableWeixin = choices.includes('4');
    const enableWeCom = choices.includes('5');

    if (enableFeishu) {
      console.log('\n--- Feishu / Lark Configuration ---');
      const domainRaw = (
        await ask('Feishu domain (feishu | lark)', existing.get('FEISHU_DOMAIN') || 'feishu')
      ).toLowerCase();
      selectedDomain = domainRaw === 'lark' ? 'lark' : 'feishu';

      const agyAppId = await ask(
        'Antigravity Feishu App ID',
        existing.get('AGY_FEISHU_APP_ID') || '',
        { required: true },
      );
      const agyAppSecret = await ask(
        'Antigravity Feishu App Secret',
        existing.get('AGY_FEISHU_APP_SECRET') || '',
        { required: true, maskDefault: true },
      );
      const agyBotName = await ask(
        'Antigravity Bot Display Name',
        existing.get('AGY_BOT_NAME') || 'Antigravity',
      );

      let codexAppId = '';
      while (true) {
        codexAppId = await ask(
          'Codex Feishu App ID',
          existing.get('CODEX_FEISHU_APP_ID') || '',
          { required: true },
        );
        if (codexAppId === agyAppId) {
          console.log('  -> Codex App ID must be distinct from Antigravity App ID.');
          continue;
        }
        break;
      }
      const codexAppSecret = await ask(
        'Codex Feishu App Secret',
        existing.get('CODEX_FEISHU_APP_SECRET') || '',
        { required: true, maskDefault: true },
      );
      const codexBotName = await ask(
        'Codex Bot Display Name',
        existing.get('CODEX_BOT_NAME') || 'Codex',
      );

      console.log('\nOptional: fill one owner identifier if you want npm run create-group to add you:');
      const ownerOpenId = await ask('Owner open_id (ou_xxx, optional)', existing.get('OWNER_OPEN_ID') || '');
      const ownerMobile = ownerOpenId
        ? existing.get('OWNER_MOBILE') || ''
        : await ask('Owner mobile (optional)', existing.get('OWNER_MOBILE') || '');
      const ownerEmail =
        ownerOpenId || ownerMobile
          ? existing.get('OWNER_EMAIL') || ''
          : await ask('Owner email (optional)', existing.get('OWNER_EMAIL') || '');

      Object.assign(updates, {
        FEISHU_DOMAIN: selectedDomain,
        AGY_FEISHU_APP_ID: agyAppId,
        AGY_FEISHU_APP_SECRET: agyAppSecret,
        AGY_BOT_NAME: agyBotName,
        CODEX_FEISHU_APP_ID: codexAppId,
        CODEX_FEISHU_APP_SECRET: codexAppSecret,
        CODEX_BOT_NAME: codexBotName,
        OWNER_OPEN_ID: ownerOpenId,
        OWNER_MOBILE: ownerMobile,
        OWNER_EMAIL: ownerEmail,
      });
    }

    if (enableTelegram) {
      console.log('\n--- Telegram Configuration ---');
      const tgAgyToken = await ask(
        'Antigravity Telegram Bot Token (from @BotFather)',
        existing.get('TELEGRAM_AGY_BOT_TOKEN') || '',
        { required: true, maskDefault: true },
      );
      const tgAgyName = await ask(
        'Antigravity Telegram Bot Display Name',
        existing.get('TELEGRAM_AGY_BOT_NAME') || 'Antigravity',
      );

      let tgCodexToken = '';
      while (true) {
        tgCodexToken = await ask(
          'Codex Telegram Bot Token (from @BotFather)',
          existing.get('TELEGRAM_CODEX_BOT_TOKEN') || '',
          { required: true, maskDefault: true },
        );
        if (tgCodexToken === tgAgyToken) {
          console.log('  -> Codex Bot Token must be distinct from Antigravity Bot Token.');
          continue;
        }
        break;
      }
      const tgCodexName = await ask(
        'Codex Telegram Bot Display Name',
        existing.get('TELEGRAM_CODEX_BOT_NAME') || 'Codex',
      );
      const tgProxyUrl = await ask(
        'Telegram HTTP/HTTPS Proxy URL (optional, e.g. http://127.0.0.1:1082)',
        existing.get('TELEGRAM_PROXY_URL') || '',
      );
      const tgAllowedUsers = await ask(
        'Allowed Telegram numeric user IDs (comma-separated, optional)',
        existing.get('TELEGRAM_ALLOWED_USER_IDS') || '',
      );

      Object.assign(updates, {
        TELEGRAM_AGY_BOT_TOKEN: tgAgyToken,
        TELEGRAM_AGY_BOT_NAME: tgAgyName,
        TELEGRAM_CODEX_BOT_TOKEN: tgCodexToken,
        TELEGRAM_CODEX_BOT_NAME: tgCodexName,
        TELEGRAM_PROXY_URL: tgProxyUrl,
        TELEGRAM_ALLOWED_USER_IDS: tgAllowedUsers,
      });
    }

    if (enableDingTalk) {
      console.log('\n--- DingTalk Stream Configuration ---');
      const mode = (await ask(
        'DingTalk bots to configure (agy | codex | both)',
        hasDingTalkCodex ? (hasDingTalkAgy ? 'both' : 'codex') : 'agy',
      )).toLowerCase();
      if (!['agy', 'codex', 'both'].includes(mode)) throw new Error('Choose agy, codex, or both for DingTalk.');
      for (const [id, name] of [['agy', 'Antigravity'], ['codex', 'Codex']]) {
        const prefix = `DINGTALK_${id.toUpperCase()}`;
        if (mode !== id && mode !== 'both') {
          updates[`${prefix}_CLIENT_ID`] = '';
          updates[`${prefix}_CLIENT_SECRET`] = '';
          continue;
        }
        const clientId = await ask(`${name} DingTalk Client ID`, existing.get(`${prefix}_CLIENT_ID`) || '', { required: true });
        if (id === 'codex' && clientId === updates.DINGTALK_AGY_CLIENT_ID) {
          throw new Error('DingTalk requires distinct Client IDs when both bots are configured.');
        }
        updates[`${prefix}_CLIENT_ID`] = clientId;
        updates[`${prefix}_CLIENT_SECRET`] = await ask(
          `${name} DingTalk Client Secret`, existing.get(`${prefix}_CLIENT_SECRET`) || '',
          { required: true, maskDefault: true },
        );
        updates[`${prefix}_CARD_TEMPLATE_ID`] = await ask(
          `${name} AI Card template ID (optional)`, existing.get(`${prefix}_CARD_TEMPLATE_ID`) || '',
        );
      }
      updates.DINGTALK_ALLOWED_USER_IDS = await ask(
        'Allowed DingTalk user IDs (comma-separated, optional)', existing.get('DINGTALK_ALLOWED_USER_IDS') || '',
      );
      updates.DINGTALK_ALLOWED_CHAT_IDS = await ask(
        'Allowed DingTalk conversation IDs (comma-separated, optional)', existing.get('DINGTALK_ALLOWED_CHAT_IDS') || '',
      );
    }

    if (enableWeixin) {
      console.log('\n--- Personal WeChat (iLink) Configuration ---');
      const credentialPath = await ask(
        'WeChat credential file', existing.get('WEIXIN_CREDENTIAL_FILE') || './data/weixin-bot.json',
      );
      const credentialFile = resolveWeixinCredentialFile('agy', credentialPath);
      const paired = fs.existsSync(credentialFile) || Boolean(existing.get('WEIXIN_BOT_TOKEN'));
      const pairNow = (await ask('Run weixin-login now to pair via QR code? (y/n)', paired ? 'n' : 'y')).toLowerCase();
      let pairedUserId: string | undefined;
      if (pairNow === 'y' || pairNow === 'yes') {
        const credentials = await runWeixinLogin({
          id: 'agy',
          baseUrl: process.env.WEIXIN_BASE_URL?.trim() || existing.get('WEIXIN_BASE_URL') || DEFAULT_WEIXIN_BASE_URL,
          credentialFile,
          askVerifyCode: () => ask('Enter the verification code shown on your phone', '', { required: true }),
        });
        pairedUserId = credentials.userId;
        updates.WEIXIN_BOT_TOKEN = '';
      }
      updates.WEIXIN_ENABLED = 'true';
      updates.WEIXIN_CREDENTIAL_FILE = credentialPath;
      updates.WEIXIN_ALLOWED_USER_IDS = await ask(
        'Allowed WeChat iLink user IDs (comma-separated, optional)',
        existing.get('WEIXIN_ALLOWED_USER_IDS') || pairedUserId || '',
      );
    }

    if (enableWeCom) {
      console.log('\n--- WeCom Smart Bot Long Connection Configuration ---');
      const mode = (await ask(
        'WeCom bots to configure (agy | codex | both)',
        hasWeComCodex ? (hasWeComAgy ? 'both' : 'codex') : 'agy',
      )).toLowerCase();
      if (!['agy', 'codex', 'both'].includes(mode)) throw new Error('Choose agy, codex, or both for WeCom.');
      for (const [id, name] of [['agy', 'Antigravity'], ['codex', 'Codex']]) {
        const prefix = `WECOM_${id.toUpperCase()}_BOT`;
        if (mode !== id && mode !== 'both') {
          updates[`${prefix}_ID`] = '';
          updates[`${prefix}_SECRET`] = '';
          continue;
        }
        const botId = await ask(`${name} WeCom BotID`, existing.get(`${prefix}_ID`) || '', { required: true });
        if (id === 'codex' && botId === updates.WECOM_AGY_BOT_ID) {
          throw new Error('WeCom requires distinct BotIDs when both bots are configured.');
        }
        updates[`${prefix}_ID`] = botId;
        updates[`${prefix}_SECRET`] = await ask(
          `${name} WeCom Secret`, existing.get(`${prefix}_SECRET`) || '', { required: true, maskDefault: true },
        );
        updates[`${prefix}_NAME`] = await ask(`${name} WeCom Display Name`, existing.get(`${prefix}_NAME`) || name);
      }
      updates.WECOM_ALLOWED_USER_IDS = await ask(
        'Allowed WeCom user IDs (comma-separated, optional)', existing.get('WECOM_ALLOWED_USER_IDS') || '',
      );
      updates.WECOM_ALLOWED_CHAT_IDS = await ask(
        'Allowed WeCom chat IDs or DM user IDs (comma-separated, optional)', existing.get('WECOM_ALLOWED_CHAT_IDS') || '',
      );
      updates.WECOM_ENABLE_RELAY = mode === 'both'
        ? await ask('Enable WeCom group relay? (true | false)', existing.get('WECOM_ENABLE_RELAY') || 'false')
        : 'false';
    }

    const defaultCwd = await ask(
      '\nDefault Working Directory (DEFAULT_CWD)',
      existing.get('DEFAULT_CWD') || os.homedir(),
    );

    let agyBin = existing.get('AGY_BIN') || '';
    if (!agyBin && !detectedAgy) {
      agyBin = await ask('Path to agy CLI (AGY_BIN, optional)', '');
    }
    let acpxBin = existing.get('ACPX_BIN') || '';
    if (!acpxBin && !detectedAcpx) {
      acpxBin = await ask('Path to acpx CLI (ACPX_BIN, optional)', '');
    }

    Object.assign(updates, {
      DEFAULT_CWD: defaultCwd,
      AGY_BIN: agyBin,
      ACPX_BIN: acpxBin,
    });

    const merged = mergeEnvContent(baseContent, updates);
    fs.writeFileSync(envPath, merged, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(envPath, 0o600);
    console.log(`\nSaved ${envPath} (mode 600).`);

    if (enableFeishu) {
      console.log('\nVerifying Feishu bot credentials...');
      const agyClient = new BotClient(
        {
          id: 'agy',
          name: updates.AGY_BOT_NAME,
          appId: updates.AGY_FEISHU_APP_ID,
          appSecret: updates.AGY_FEISHU_APP_SECRET,
        },
        selectedDomain,
      );
      const codexClient = new BotClient(
        {
          id: 'codex',
          name: updates.CODEX_BOT_NAME,
          appId: updates.CODEX_FEISHU_APP_ID,
          appSecret: updates.CODEX_FEISHU_APP_SECRET,
        },
        selectedDomain,
      );

      try {
        const [agyInfo, codexInfo] = await Promise.all([agyClient.init(), codexClient.init()]);
        console.log(
          `- ${agyInfo.appName ?? agyClient.displayName} : open_id=${agyInfo.openId ?? 'unknown'}`,
        );
        console.log(
          `- ${codexInfo.appName ?? codexClient.displayName} : open_id=${codexInfo.openId ?? 'unknown'}`,
        );
        console.log('Feishu bot credentials verified.\n');
      } catch (err) {
        console.error(
          '\nWarning: Feishu bot verification failed:',
          err instanceof Error ? err.message : String(err),
        );
        console.error('Check App ID / App Secret and ensure Bot capability is enabled in Feishu.\n');
      }
    }

    if (enableTelegram) {
      console.log('\nVerifying Telegram bot tokens...');
      const apiBaseUrl = (existing.get('TELEGRAM_API_BASE_URL') || 'https://api.telegram.org').replace(/\/+$/, '');
      const tgOpts = {
        apiBaseUrl,
        proxyUrl: updates.TELEGRAM_PROXY_URL || undefined,
      };
      const tgAgy = new TelegramBotClient(
        {
          id: 'agy',
          name: updates.TELEGRAM_AGY_BOT_NAME,
          token: updates.TELEGRAM_AGY_BOT_TOKEN,
        },
        tgOpts,
      );
      const tgCodex = new TelegramBotClient(
        {
          id: 'codex',
          name: updates.TELEGRAM_CODEX_BOT_NAME,
          token: updates.TELEGRAM_CODEX_BOT_TOKEN,
        },
        tgOpts,
      );

      try {
        const [tgAgyInfo, tgCodexInfo] = await Promise.all([tgAgy.init(), tgCodex.init()]);
        console.log(
          `- ${tgAgyInfo.firstName ?? tgAgy.displayName} : @${tgAgyInfo.username ?? 'unknown'} (id=${tgAgyInfo.userId ?? 'unknown'})`,
        );
        console.log(
          `- ${tgCodexInfo.firstName ?? tgCodex.displayName} : @${tgCodexInfo.username ?? 'unknown'} (id=${tgCodexInfo.userId ?? 'unknown'})`,
        );
        console.log('Telegram bot tokens verified.\n');
      } catch (err) {
        console.error(
          '\nWarning: Telegram bot verification failed:',
          err instanceof Error ? err.message : String(err),
        );
        console.error('Check bot tokens and TELEGRAM_PROXY_URL if behind a firewall.\n');
      }
    }

    if (enableDingTalk || enableWeixin || enableWeCom) {
      const config = loadConfig({ envFile: envPath });
      if (enableDingTalk) {
        if (!config.dingtalk) throw new Error('No DingTalk credentials were loaded.');
        const { agyBot, codexBot, singleBotMode } = config.dingtalk;
        console.log(`\nVerifying DingTalk bot credentials (${singleBotMode ? 'single-bot' : 'dual-bot'})...`);
        for (const bot of [agyBot, codexBot]) {
          if (bot) await new DingTalkBotClient(bot).init();
        }
        console.log('DingTalk bot credentials verified.');
      }
      if (enableWeixin) {
        if (!config.weixin) throw new Error('WeChat is disabled by the current environment. Check WEIXIN_ENABLED.');
        console.log(`\nChecking WeChat configuration (${config.weixin.singleBotMode ? 'single-bot' : 'dual-bot'})...`);
        await new WeixinBotClient(config.weixin.agyBot).init();
        if (config.weixin.codexBot) await new WeixinBotClient(config.weixin.codexBot).init();
      }
      if (enableWeCom) {
        if (!config.wecom) throw new Error('No WeCom credentials were loaded.');
        const { agyBot, codexBot, singleBotMode, wsUrl } = config.wecom;
        console.log(`\nVerifying WeCom Smart Bots (${singleBotMode ? 'single-bot' : 'dual-bot'})...`);
        for (const bot of [agyBot, codexBot]) {
          if (!bot) continue;
          const { displayName, botId } = await new WeComBotClient(bot, { wsUrl }).init();
          console.log(`- ${displayName}: botId=${botId}`);
        }
      }
    }

    console.log('Choose next action:');
    console.log('  [1] Start bridge in foreground (recommended first time)');
    if (enableFeishu) {
      console.log('  [2] Create Feishu collaboration group now (requires Feishu apps already published)');
    }
    if (process.platform === 'darwin') {
      console.log('  [3] Install and start macOS launchd background service');
    }
    console.log('  [4] Exit');

    const choice = (await rl.question('Select [1-4] (default 4): ')).trim() || '4';
    rl.close();

    if (choice === '1') {
      spawnSync(process.execPath, [path.join(projectDir, 'dist', 'index.js')], {
        cwd: projectDir,
        stdio: 'inherit',
      });
    } else if (choice === '2' && enableFeishu) {
      spawnSync(process.execPath, [path.join(projectDir, 'dist', 'scripts', 'create-group.js')], {
        cwd: projectDir,
        stdio: 'inherit',
      });
    } else if (choice === '3' && process.platform === 'darwin') {
      spawnSync('bash', [path.join(projectDir, 'scripts', 'install-launchd.sh')], {
        cwd: projectDir,
        stdio: 'inherit',
      });
    } else {
      console.log('\nNext commands:');
      console.log(`  cd ${projectDir}`);
      console.log('  npm start          # Start bridge');
      if (enableFeishu) {
        console.log('  npm run create-group');
      }
      if (process.platform === 'darwin') {
        console.log('  npm run install:launchd');
      }
    }
  } finally {
    rl.close();
  }
}

const isEntrypoint = (() => {
  const argvPath = process.argv[1];
  if (!argvPath) return false;
  try {
    return fs.realpathSync(argvPath) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(argvPath) === path.resolve(fileURLToPath(import.meta.url));
  }
})();

if (isEntrypoint) {
  runSetupWizard().catch((err) => {
    console.error('Setup failed:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
