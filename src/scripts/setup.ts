import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import type { FeishuDomain } from '../config.js';
import { BotClient } from '../feishu/bot-client.js';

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
      'Feishu Antigravity x Codex Bridge - Setup Wizard',
      '',
      'Usage:',
      '  npm run setup',
      '  node dist/scripts/setup.js [--help]',
      '',
      'Walks you through configuring .env, verifying both Feishu bot credentials,',
      'and optionally starting the bridge, creating a group, or installing launchd.',
    ].join('\n'),
  );
}

async function runSetupWizard(): Promise<void> {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    printHelp();
    return;
  }

  const majorNode = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  if (majorNode < 20) {
    throw new Error(`Node.js >= 20 is required (current: ${process.versions.node}).`);
  }

  const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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
  console.log('Feishu Antigravity x Codex Bridge - Interactive Setup');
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

  let updates: Record<string, string>;
  let selectedDomain: FeishuDomain;
  try {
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

    const defaultCwd = await ask(
      'Default Working Directory (DEFAULT_CWD)',
      existing.get('DEFAULT_CWD') || os.homedir(),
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

    let agyBin = existing.get('AGY_BIN') || '';
    if (!agyBin && !detectedAgy) {
      agyBin = await ask('Path to agy CLI (AGY_BIN, optional)', '');
    }
    let acpxBin = existing.get('ACPX_BIN') || '';
    if (!acpxBin && !detectedAcpx) {
      acpxBin = await ask('Path to acpx CLI (ACPX_BIN, optional)', '');
    }

    updates = {
      FEISHU_DOMAIN: selectedDomain,
      AGY_FEISHU_APP_ID: agyAppId,
      AGY_FEISHU_APP_SECRET: agyAppSecret,
      AGY_BOT_NAME: agyBotName,
      CODEX_FEISHU_APP_ID: codexAppId,
      CODEX_FEISHU_APP_SECRET: codexAppSecret,
      CODEX_BOT_NAME: codexBotName,
      DEFAULT_CWD: defaultCwd,
      OWNER_OPEN_ID: ownerOpenId,
      OWNER_MOBILE: ownerMobile,
      OWNER_EMAIL: ownerEmail,
      AGY_BIN: agyBin,
      ACPX_BIN: acpxBin,
    };

    const merged = mergeEnvContent(baseContent, updates);
    fs.writeFileSync(envPath, merged, { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(envPath, 0o600);
    console.log(`\nSaved ${envPath} (mode 600).`);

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
        '\nWarning: Bot verification failed:',
        err instanceof Error ? err.message : String(err),
      );
      console.error('Check App ID / App Secret and ensure Bot capability is enabled in Feishu.\n');
    }

    console.log('Choose next action:');
    console.log('  [1] Start bridge in foreground (recommended first time before saving Feishu Long Connection)');
    console.log('  [2] Create collaboration group now (requires apps already published)');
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
    } else if (choice === '2') {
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
      console.log('  npm start          # Start WebSocket bridge');
      console.log('  npm run create-group');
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
