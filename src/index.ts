import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { BotClient } from './feishu/bot-client.js';
import { Orchestrator } from './orchestrator.js';
import { StateStore } from './state.js';

function assertBinaryAvailable(binPath: string, envVarName: string): void {
  if (!path.isAbsolute(binPath) || !fs.existsSync(binPath)) {
    throw new Error(
      `${envVarName} binary not found (${binPath}). Install the CLI on PATH or set ${envVarName} in .env.`,
    );
  }
}

async function main(): Promise<void> {
  const config = loadConfig({ requireBothApps: true });

  assertBinaryAvailable(config.agyBin, 'AGY_BIN');
  assertBinaryAvailable(config.acpxBin, 'ACPX_BIN');
  if (!fs.existsSync(config.defaultCwd)) {
    throw new Error(`DEFAULT_CWD does not exist: ${config.defaultCwd}`);
  }

  const stateStore = new StateStore(config.stateFile, config.defaultCwd);
  const clientOpts = { blockedPathPatterns: config.blockedPathPatterns };
  const agyBot = new BotClient(config.agyBot, config.feishuDomain, clientOpts);
  const codexBot = new BotClient(config.codexBot, config.feishuDomain, clientOpts);

  const [agyInfo, codexInfo] = await Promise.all([agyBot.init(), codexBot.init()]);

  const orchestrator = new Orchestrator({
    config,
    stateStore,
    agyBot,
    codexBot,
  });

  await Promise.all([
    agyBot.start((msg) => orchestrator.handleIncomingMessage(msg)),
    codexBot.start((msg) => orchestrator.handleIncomingMessage(msg)),
  ]);

  console.log('====================================================');
  console.log('Feishu Antigravity × Codex Bridge 已启动 (WebSocket)');
  console.log(`- Antigravity Bot : ${agyBot.displayName} (open_id=${agyInfo.openId ?? 'unknown'})`);
  console.log(`- Codex Bot       : ${codexBot.displayName} (open_id=${codexInfo.openId ?? 'unknown'})`);
  console.log(`- Default CWD     : ${config.defaultCwd}`);
  console.log(`- Session Scope   : ${config.sessionScope}`);
  console.log(`- Max Bot Hops    : ${config.maxBotHops}`);
  console.log('====================================================');

  const shutdown = (signal: string) => {
    console.log(`\nReceived ${signal}, shutting down WebSocket clients...`);
    agyBot.stop();
    codexBot.stop();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[Bridge] Fatal startup error:', err);
  process.exit(1);
});
