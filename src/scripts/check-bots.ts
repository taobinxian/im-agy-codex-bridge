import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { BotClient } from '../feishu/bot-client.js';
import { TelegramBotClient } from '../telegram/bot-client.js';

function formatBinStatus(binPath: string): string {
  return path.isAbsolute(binPath) && fs.existsSync(binPath)
    ? 'OK'
    : 'MISSING (set in .env or install on PATH)';
}

async function main(): Promise<void> {
  const config = loadConfig({ requireBothApps: true });

  console.log('Checking local binaries...');
  console.log(`- AGY_BIN     : ${config.agyBin} (${formatBinStatus(config.agyBin)})`);
  console.log(`- ACPX_BIN    : ${config.acpxBin} (${formatBinStatus(config.acpxBin)})`);
  console.log(`- DEFAULT_CWD : ${config.defaultCwd} (${fs.existsSync(config.defaultCwd) ? 'OK' : 'MISSING'})`);

  if (config.feishuEnabled) {
    const agyBot = new BotClient(config.agyBot, config.feishuDomain);
    const codexBot = new BotClient(config.codexBot, config.feishuDomain);

    console.log('\nChecking Feishu bot identities...');
    const [agyInfo, codexInfo] = await Promise.all([agyBot.init(), codexBot.init()]);

    console.log(
      `- Antigravity Bot : appId=${config.agyBot.appId}, name=${agyInfo.appName ?? agyBot.displayName}, open_id=${agyInfo.openId ?? 'N/A'}`,
    );
    console.log(
      `- Codex Bot       : appId=${config.codexBot.appId}, name=${codexInfo.appName ?? codexBot.displayName}, open_id=${codexInfo.openId ?? 'N/A'}`,
    );
  }

  if (config.telegramEnabled && config.telegram) {
    const tgOpts = {
      apiBaseUrl: config.telegram.apiBaseUrl,
      proxyUrl: config.telegram.proxyUrl,
    };
    const tgAgy = new TelegramBotClient(config.telegram.agyBot, tgOpts);
    const tgCodex = new TelegramBotClient(config.telegram.codexBot, tgOpts);

    console.log(
      `\nChecking Telegram bot identities (proxy=${config.telegram.proxyUrl ? 'configured' : 'direct'})...`,
    );
    const [tgAgyInfo, tgCodexInfo] = await Promise.all([tgAgy.init(), tgCodex.init()]);

    console.log(
      `- Antigravity Bot : @${tgAgyInfo.username ?? 'N/A'}, name=${tgAgyInfo.firstName ?? tgAgy.displayName}, id=${tgAgyInfo.userId ?? 'N/A'}`,
    );
    console.log(
      `- Codex Bot       : @${tgCodexInfo.username ?? 'N/A'}, name=${tgCodexInfo.firstName ?? tgCodex.displayName}, id=${tgCodexInfo.userId ?? 'N/A'}`,
    );
  }

  console.log('\n✅ Configured bots and local binaries look good.');
}

main().catch((err) => {
  console.error('❌ check-bots failed:', err);
  process.exit(1);
});
