import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { createDingTalkAgentMessenger, DingTalkBotClient } from './dingtalk/bot-client.js';
import { BotClient, createFeishuAgentMessenger } from './feishu/bot-client.js';
import { Orchestrator } from './orchestrator.js';
import { BridgeScheduler } from './scheduler.js';
import { StateStore } from './state.js';
import { TelegramBotClient } from './telegram/bot-client.js';
import { createWeComAgentMessenger, WeComBotClient } from './wecom/bot-client.js';
import { createWeixinAgentMessenger, WeixinBotClient } from './weixin/bot-client.js';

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
  const scheduler = new BridgeScheduler({ stateFile: config.stateFile });
  const stopHandlers: Array<() => void | Promise<void>> = [];
  const orchestrators: Orchestrator[] = [];
  const startupLogs: string[] = [];
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    scheduler.stop();
    console.log(`\nReceived ${signal}, shutting down active channel clients...`);
    const forceTimer = setTimeout(() => process.exit(0), 7000);
    forceTimer.unref();
    await Promise.allSettled(orchestrators.map((orchestrator) => orchestrator.shutdown()));
    await Promise.allSettled(stopHandlers.map(async (stop) => stop()));
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  if (config.feishuEnabled) {
    const clientOpts = {
      blockedPathPatterns: config.blockedPathPatterns,
      inboundDir: path.join(path.dirname(config.stateFile), 'inbound', 'feishu'),
    };
    if (config.feishuSingleBotMode) {
      const defaultBotId = config.feishuDefaultBotId ?? (config.agyBot.appId ? 'agy' : 'codex');
      const transportConfig = defaultBotId === 'agy' ? config.agyBot : config.codexBot;
      const transport = new BotClient(transportConfig, config.feishuDomain, clientOpts);
      const info = await transport.init();
      if (shuttingDown) return;

      const agyBot = createFeishuAgentMessenger(
        transport, 'agy', config.agyBot.name, defaultBotId === 'agy' ? undefined : '[Antigravity]',
      );
      const codexBot = createFeishuAgentMessenger(
        transport, 'codex', config.codexBot.name, defaultBotId === 'codex' ? undefined : '[Codex]',
      );
      const orchestrator = new Orchestrator({
        config, stateStore, scheduler, agyBot, codexBot, singleBotMode: true, defaultBotId, disableRelay: true,
      });
      orchestrators.push(orchestrator);
      stopHandlers.push(() => transport.stop());
      await transport.start((msg) => orchestrator.handleIncomingMessage(msg));
      startupLogs.push(
        `[Feishu/Lark] WebSocket 已启动 (single-bot, default=${defaultBotId})`,
        `- Bot : ${transport.displayName} (open_id=${info.openId ?? 'unknown'})`,
      );
    } else {
      const feishuAgy = new BotClient(config.agyBot, config.feishuDomain, clientOpts);
      const feishuCodex = new BotClient(config.codexBot, config.feishuDomain, clientOpts);
      const [agyInfo, codexInfo] = await Promise.all([feishuAgy.init(), feishuCodex.init()]);
      if (shuttingDown) return;

      const feishuOrchestrator = new Orchestrator({
        config,
        stateStore,
        scheduler,
        agyBot: feishuAgy,
        codexBot: feishuCodex,
      });
      orchestrators.push(feishuOrchestrator);

      stopHandlers.push(() => {
        feishuAgy.stop();
        feishuCodex.stop();
      });
      await Promise.all([
        feishuAgy.start((msg) => feishuOrchestrator.handleIncomingMessage(msg)),
        feishuCodex.start((msg) => feishuOrchestrator.handleIncomingMessage(msg)),
      ]);
      startupLogs.push(
        `[Feishu/Lark] WebSocket 已启动`,
        `- Antigravity Bot : ${feishuAgy.displayName} (open_id=${agyInfo.openId ?? 'unknown'})`,
        `- Codex Bot       : ${feishuCodex.displayName} (open_id=${codexInfo.openId ?? 'unknown'})`,
      );
    }
  }

  if (shuttingDown) return;
  if (config.telegramEnabled && config.telegram) {
    const tgOpts = {
      apiBaseUrl: config.telegram.apiBaseUrl,
      proxyUrl: config.telegram.proxyUrl,
      blockedPathPatterns: config.blockedPathPatterns,
    };
    const tgAgy = new TelegramBotClient(config.telegram.agyBot, tgOpts);
    const tgCodex = new TelegramBotClient(config.telegram.codexBot, tgOpts);
    const [tgAgyInfo, tgCodexInfo] = await Promise.all([tgAgy.init(), tgCodex.init()]);
    if (shuttingDown) return;

    const tgOrchestrator = new Orchestrator({
      config,
      stateStore,
      scheduler,
      agyBot: tgAgy,
      codexBot: tgCodex,
      progressPatchIntervalMs: 3000,
    });
    orchestrators.push(tgOrchestrator);

    stopHandlers.push(() => {
      tgAgy.stop();
      tgCodex.stop();
    });
    await Promise.all([
      tgAgy.start((msg) => tgOrchestrator.handleIncomingMessage(msg)),
      tgCodex.start((msg) => tgOrchestrator.handleIncomingMessage(msg)),
    ]);
    startupLogs.push(
      `[Telegram] Long Polling 已启动 (proxy=${config.telegram.proxyUrl ? 'configured' : 'direct'})`,
      `- Antigravity Bot : ${tgAgy.displayName} (@${tgAgyInfo.username ?? 'unknown'}, id=${tgAgyInfo.userId ?? 'unknown'})`,
      `- Codex Bot       : ${tgCodex.displayName} (@${tgCodexInfo.username ?? 'unknown'}, id=${tgCodexInfo.userId ?? 'unknown'})`,
    );
  }

  if (shuttingDown) return;
  if (config.dingtalkEnabled && config.dingtalk) {
    const { agyBot: agyConfig, codexBot: codexConfig, agyBotName, codexBotName,
      singleBotMode, defaultBotId, cardContentKey } = config.dingtalk;
    const options = {
      cardContentKey,
      blockedPathPatterns: config.blockedPathPatterns,
      inboundDir: path.join(path.dirname(config.stateFile), 'inbound', 'dingtalk'),
      groupConversationIds: new Set<string>(),
    };
    const defaultConfig = agyConfig ?? codexConfig;
    if (!defaultConfig) throw new Error('DingTalk has no configured bot.');
    const transport = new DingTalkBotClient(defaultConfig, options);
    const codexTransport = !singleBotMode && codexConfig ? new DingTalkBotClient(codexConfig, options) : undefined;
    const agyBot = singleBotMode ? createDingTalkAgentMessenger(
      transport, 'agy', agyBotName, defaultBotId === 'agy' ? undefined : '[Antigravity]',
    ) : transport;
    const codexBot = codexTransport ?? createDingTalkAgentMessenger(
      transport, 'codex', codexBotName, defaultBotId === 'codex' ? undefined : '[Codex]',
    );
    const transports = codexTransport ? [transport, codexTransport] : [transport];
    await Promise.all(transports.map((client) => client.init()));
    if (shuttingDown) return;
    const orchestrator = new Orchestrator({
      config, stateStore, scheduler, agyBot, codexBot, singleBotMode, defaultBotId, disableRelay: singleBotMode,
      maxProgressPatches: transport.supportsCardEdit ? 120 : undefined,
      maxProgressCards: transport.supportsCardEdit ? 1 : undefined,
      finalNewMessageAfterSec: 0,
    });
    orchestrators.push(orchestrator);
    stopHandlers.push(...transports.map((client) => () => client.stop()));
    await Promise.all(transports.map((client) => client.start((msg) => orchestrator.handleIncomingMessage(msg))));
    startupLogs.push(`[DingTalk] Stream 客户端已启动 (${singleBotMode ? 'single-bot' : 'dual-bot'})`);
  }

  if (shuttingDown) return;
  if (config.weixinEnabled && config.weixin) {
    const { agyBot: agyConfig, codexBot: codexConfig, singleBotMode, agyBotName, codexBotName } = config.weixin;
    const options = { blockedPathPatterns: config.blockedPathPatterns };
    const agyTransport = new WeixinBotClient(agyConfig, options);
    const codexTransport = codexConfig ? new WeixinBotClient(codexConfig, options) : undefined;
    const agyBot = singleBotMode ? createWeixinAgentMessenger(agyTransport, 'agy', agyBotName) : agyTransport;
    const codexBot = codexTransport ?? createWeixinAgentMessenger(agyTransport, 'codex', codexBotName, '[Codex]');
    const transports = codexTransport ? [agyTransport, codexTransport] : [agyTransport];
    await Promise.all(transports.map((transport) => transport.init()));
    if (shuttingDown) return;
    const orchestrator = new Orchestrator({ config, stateStore, scheduler, agyBot, codexBot, singleBotMode });
    orchestrators.push(orchestrator);
    stopHandlers.push(...transports.map((transport) => () => transport.stop()));
    await Promise.all(transports.map((transport) => transport.start((msg) => orchestrator.handleIncomingMessage(msg))));
    startupLogs.push(`[Weixin] Long Polling 已启动 (${singleBotMode ? 'single-bot' : 'dual-bot'})`);
  }

  if (shuttingDown) return;
  if (config.wecomEnabled && config.wecom) {
    const { agyBot: agyConfig, codexBot: codexConfig, agyBotName, codexBotName,
      singleBotMode, defaultBotId, enableRelay, wsUrl } = config.wecom;
    const options = { wsUrl, blockedPathPatterns: config.blockedPathPatterns };
    const defaultConfig = agyConfig ?? codexConfig;
    if (!defaultConfig) throw new Error('WeCom has no configured bot.');
    const transport = new WeComBotClient(defaultConfig, options);
    const codexTransport = !singleBotMode && codexConfig ? new WeComBotClient(codexConfig, options) : undefined;
    const agyBot = singleBotMode ? createWeComAgentMessenger(
      transport, 'agy', agyBotName, defaultBotId === 'agy' ? undefined : '[Antigravity]',
    ) : transport;
    const codexBot = codexTransport ?? createWeComAgentMessenger(
      transport, 'codex', codexBotName, defaultBotId === 'codex' ? undefined : '[Codex]',
    );
    const transports = codexTransport ? [transport, codexTransport] : [transport];
    const orchestrator = new Orchestrator({
      config, stateStore, scheduler, agyBot, codexBot, singleBotMode, defaultBotId,
      disableRelay: singleBotMode || !enableRelay,
      progressPatchIntervalMs: 1500,
      maxProgressPatches: 120,
      maxProgressCards: 1, // A callback can only start one native stream.
      finalNewMessageAfterSec: 0,
    });
    orchestrators.push(orchestrator);
    stopHandlers.push(...transports.map((client) => () => client.stop()));
    try {
      await Promise.all(transports.map((client) => client.start((msg) => orchestrator.handleIncomingMessage(msg))));
    } catch (err) {
      for (const client of transports) client.stop();
      if (shuttingDown) return;
      throw err;
    }
    startupLogs.push(`[WeCom] 智能机器人长连接已启动 (${singleBotMode ? 'single-bot' : 'dual-bot'})`);
  }

  if (shuttingDown) return;
  scheduler.start();
  console.log('====================================================');
  console.log('Antigravity × Codex Multi-Channel Bridge 已启动');
  for (const line of startupLogs) {
    console.log(line);
  }
  console.log(`- Default CWD     : ${config.defaultCwd}`);
  console.log(`- Session Scope   : ${config.sessionScope}`);
  console.log(`- Max Bot Hops    : ${config.maxBotHops}`);
  console.log('====================================================');
}

main().catch((err) => {
  console.error('[Bridge] Fatal startup error:', err);
  process.exit(1);
});
