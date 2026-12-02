import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { BotClient } from './feishu/bot-client.js';
import { Orchestrator } from './orchestrator.js';
import { StateStore } from './state.js';
import { TelegramBotClient } from './telegram/bot-client.js';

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
  const stopHandlers: Array<() => void> = [];
  const orchestrators: Orchestrator[] = [];
  const startupLogs: string[] = [];

  if (config.feishuEnabled) {
    const clientOpts = { blockedPathPatterns: config.blockedPathPatterns };
    const feishuAgy = new BotClient(config.agyBot, config.feishuDomain, clientOpts);
    const feishuCodex = new BotClient(config.codexBot, config.feishuDomain, clientOpts);
    const [agyInfo, codexInfo] = await Promise.all([feishuAgy.init(), feishuCodex.init()]);

    const feishuOrchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot: feishuAgy,
      codexBot: feishuCodex,
    });
    orchestrators.push(feishuOrchestrator);

    await Promise.all([
      feishuAgy.start((msg) => feishuOrchestrator.handleIncomingMessage(msg)),
      feishuCodex.start((msg) => feishuOrchestrator.handleIncomingMessage(msg)),
    ]);

    stopHandlers.push(() => {
      feishuAgy.stop();
      feishuCodex.stop();
    });
    startupLogs.push(
      `[Feishu/Lark] WebSocket 已启动`,
      `- Antigravity Bot : ${feishuAgy.displayName} (open_id=${agyInfo.openId ?? 'unknown'})`,
      `- Codex Bot       : ${feishuCodex.displayName} (open_id=${codexInfo.openId ?? 'unknown'})`,
    );
  }

  if (config.telegramEnabled && config.telegram) {
    const tgOpts = {
      apiBaseUrl: config.telegram.apiBaseUrl,
      proxyUrl: config.telegram.proxyUrl,
      blockedPathPatterns: config.blockedPathPatterns,
    };
    const tgAgy = new TelegramBotClient(config.telegram.agyBot, tgOpts);
    const tgCodex = new TelegramBotClient(config.telegram.codexBot, tgOpts);
    const [tgAgyInfo, tgCodexInfo] = await Promise.all([tgAgy.init(), tgCodex.init()]);

    const tgOrchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot: tgAgy,
      codexBot: tgCodex,
      progressPatchIntervalMs: 3000,
    });
    orchestrators.push(tgOrchestrator);

    await Promise.all([
      tgAgy.start((msg) => tgOrchestrator.handleIncomingMessage(msg)),
      tgCodex.start((msg) => tgOrchestrator.handleIncomingMessage(msg)),
    ]);

    stopHandlers.push(() => {
      tgAgy.stop();
      tgCodex.stop();
    });
    startupLogs.push(
      `[Telegram] Long Polling 已启动 (proxy=${config.telegram.proxyUrl ? 'configured' : 'direct'})`,
      `- Antigravity Bot : ${tgAgy.displayName} (@${tgAgyInfo.username ?? 'unknown'}, id=${tgAgyInfo.userId ?? 'unknown'})`,
      `- Codex Bot       : ${tgCodex.displayName} (@${tgCodexInfo.username ?? 'unknown'}, id=${tgCodexInfo.userId ?? 'unknown'})`,
    );
  }

  console.log('====================================================');
  console.log('Antigravity × Codex Multi-Channel Bridge 已启动');
  for (const line of startupLogs) {
    console.log(line);
  }
  console.log(`- Default CWD     : ${config.defaultCwd}`);
  console.log(`- Session Scope   : ${config.sessionScope}`);
  console.log(`- Max Bot Hops    : ${config.maxBotHops}`);
  console.log('====================================================');

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\nReceived ${signal}, shutting down active channel clients...`);
    for (const stop of stopHandlers) {
      stop();
    }
    const forceTimer = setTimeout(() => process.exit(0), 5000);
    forceTimer.unref();
    await Promise.allSettled(orchestrators.map((o) => o.shutdown()));
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((err) => {
  console.error('[Bridge] Fatal startup error:', err);
  process.exit(1);
});
