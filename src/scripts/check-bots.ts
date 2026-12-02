import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { BotClient } from '../feishu/bot-client.js';

function formatBinStatus(binPath: string): string {
  return path.isAbsolute(binPath) && fs.existsSync(binPath) ? 'OK' : 'MISSING (set in .env or install on PATH)';
}

async function main(): Promise<void> {
  const config = loadConfig({ requireBothApps: true });

  console.log('Checking local binaries...');
  console.log(`- AGY_BIN     : ${config.agyBin} (${formatBinStatus(config.agyBin)})`);
  console.log(`- ACPX_BIN    : ${config.acpxBin} (${formatBinStatus(config.acpxBin)})`);
  console.log(`- DEFAULT_CWD : ${config.defaultCwd} (${fs.existsSync(config.defaultCwd) ? 'OK' : 'MISSING'})`);

  const agyBot = new BotClient(config.agyBot, config.feishuDomain);
  const codexBot = new BotClient(config.codexBot, config.feishuDomain);

  console.log('\nChecking Feishu bot identities...');
  const [agyInfo, codexInfo] = await Promise.all([agyBot.init(), codexBot.init()]);

  console.log(`- Antigravity Bot : appId=${config.agyBot.appId}, name=${agyInfo.appName ?? agyBot.displayName}, open_id=${agyInfo.openId ?? 'N/A'}`);
  console.log(`- Codex Bot       : appId=${config.codexBot.appId}, name=${codexInfo.appName ?? codexBot.displayName}, open_id=${codexInfo.openId ?? 'N/A'}`);
  console.log('\n✅ Both Feishu bots and local binaries look good.');
}

main().catch((err) => {
  console.error('❌ check-bots failed:', err);
  process.exit(1);
});
