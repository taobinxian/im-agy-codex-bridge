import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../config.js';
import { DingTalkBotClient } from '../dingtalk/bot-client.js';
import { BotClient } from '../feishu/bot-client.js';
import { TelegramBotClient } from '../telegram/bot-client.js';
import { WeComBotClient } from '../wecom/bot-client.js';
import { WeixinBotClient } from '../weixin/bot-client.js';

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
    console.log(`\nChecking Feishu bot identities (${config.feishuSingleBotMode ? 'single-bot' : 'dual-bot'})...`);
    const bots = [config.agyBot, config.codexBot]
      .filter((bot) => bot.appId)
      .map((bot) => new BotClient(bot, config.feishuDomain));
    const infos = await Promise.all(bots.map((bot) => bot.init()));
    for (const [index, bot] of bots.entries()) {
      const info = infos[index];
      const label = bot.id === 'agy' ? 'Antigravity Bot' : 'Codex Bot      ';
      console.log(`- ${label} : appId=${bot.config.appId}, name=${info.appName ?? bot.displayName}, open_id=${info.openId ?? 'N/A'}`);
    }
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

  if (config.dingtalkEnabled && config.dingtalk) {
    const { agyBot, codexBot, singleBotMode } = config.dingtalk;
    console.log(`\nChecking DingTalk bot credentials (${singleBotMode ? 'single-bot' : 'dual-bot'})...`);
    for (const bot of [agyBot, codexBot]) {
      if (!bot) continue;
      const info = await new DingTalkBotClient(bot).init();
      console.log(`- ${info.displayName}: clientId=${info.clientId}`);
    }
  }

  if (config.weixinEnabled && config.weixin) {
    console.log(`\nChecking WeChat configuration (${config.weixin.singleBotMode ? 'single-bot' : 'dual-bot'})...`);
    const bots = [config.weixin.agyBot, config.weixin.codexBot];
    for (const bot of bots) {
      if (!bot) continue;
      const { accountId, baseUrl } = await new WeixinBotClient(bot).init();
      console.log(`- ${bot.name}: accountId=${accountId ?? 'unknown'}, baseUrl=${baseUrl}`);
    }
  }

  if (config.wecomEnabled && config.wecom) {
    const { agyBot, codexBot, singleBotMode, wsUrl } = config.wecom;
    console.log(`\nChecking WeCom Smart Bot authentication (${singleBotMode ? 'single-bot' : 'dual-bot'})...`);
    for (const bot of [agyBot, codexBot]) {
      if (!bot) continue;
      const { displayName, botId } = await new WeComBotClient(bot, { wsUrl }).init();
      console.log(`- ${displayName}: botId=${botId}`);
    }
  }

  console.log('\n✅ Configured bot checks complete.');
}

main().catch((err) => {
  console.error('❌ check-bots failed:', err);
  process.exit(1);
});
