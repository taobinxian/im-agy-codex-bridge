import { loadConfig } from '../config.js';
import { BotClient } from '../feishu/bot-client.js';

function getCliArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

function hasCliFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

async function resolveOwnerId(
  agyBot: BotClient,
  explicitId?: string,
  mobile?: string,
  email?: string,
): Promise<string | undefined> {
  if (explicitId) return explicitId;

  if (mobile || email) {
    try {
      const res = await agyBot.client.contact.v3.user.batchGetId({
        params: { user_id_type: 'open_id' },
        data: {
          mobiles: mobile ? [mobile] : undefined,
          emails: email ? [email] : undefined,
        },
      });
      const list = res?.data?.user_list ?? [];
      const found = list.find((u) => Boolean(u.user_id));
      if (found?.user_id) {
        console.log(`Resolved owner open_id via contact batchGetId: ${found.user_id}`);
        return found.user_id;
      }
      console.warn(
        'Warning: contact.v3.user.batchGetId returned no matching user_id (check contact:user.id:readonly permission or app availability scope).',
      );
    } catch (err) {
      console.warn('Warning: failed to resolve OWNER_MOBILE/OWNER_EMAIL via contact API:', err);
    }
  }

  // Fallback: check root department users if contact list scope is granted.
  try {
    const usersResp = await agyBot.client.request<{
      code?: number;
      data?: {
        items?: Array<{ name?: string; open_id?: string; union_id?: string }>;
      };
    }>({
      method: 'GET',
      url: '/open-apis/contact/v3/users',
      params: { department_id: '0', user_id_type: 'open_id', page_size: 10 },
    });
    const items = usersResp?.data?.items ?? [];
    if (items.length === 1 && items[0].open_id) {
      console.log(`Auto-discovered sole user open_id via contact users: ${items[0].open_id}`);
      return items[0].open_id;
    }
  } catch {
    // Ignore when contact scope is absent.
  }

  return undefined;
}

async function main(): Promise<void> {
  const config = loadConfig({ requireBothApps: true, requireChannel: 'feishu' });
  if (config.feishuSingleBotMode) {
    throw new Error('当前为飞书单机器人模式，创建双机器人协作群需要同时配置 AGY 与 Codex 两个飞书 App 的凭据。');
  }
  const agyBot = new BotClient(config.agyBot, config.feishuDomain);
  const codexBot = new BotClient(config.codexBot, config.feishuDomain);

  await Promise.all([agyBot.init(), codexBot.init()]);

  const ownerId = await resolveOwnerId(
    agyBot,
    getCliArg('--owner') ?? config.ownerOpenId,
    config.ownerMobile,
    config.ownerEmail,
  );
  const allowNoOwner = hasCliFlag('--allow-no-owner');

  if (!ownerId && !allowNoOwner) {
    console.error(
      [
        '❌ 未能解析到你的飞书用户 ID（open_id / union_id），已阻止创建无人主群。',
        '请任选以下一种方式后重试：',
        `1. 在飞书私聊给「${agyBot.displayName}」发送一条 "hi"，从网关心跳/入站日志里查看 openId / unionId 后执行：`,
        '   npm run create-group -- --owner <ou_xxx 或 on_xxx>',
        '2. 在 .env 填入 OWNER_OPEN_ID、OWNER_MOBILE 或 OWNER_EMAIL 后重跑 npm run create-group',
        '3. 如果你确实想先建群（或只测试 API），可显式加上 --allow-no-owner 参数。',
      ].join('\n'),
    );
    process.exit(1);
  }

  const userIdType: 'open_id' | 'union_id' = ownerId?.startsWith('on_') ? 'union_id' : 'open_id';
  const groupName = getCliArg('--name') ?? config.groupName;

  console.log(`Creating Feishu group "${groupName}" (user_id_type=${userIdType})...`);
  let chatId: string | undefined;
  let codexAdded = false;

  try {
    const createRes = await agyBot.client.im.v1.chat.create({
      params: { user_id_type: userIdType },
      data: {
        name: groupName,
        description: `Antigravity (${agyBot.displayName}) 与 Codex (${codexBot.displayName}) 协作群`,
        owner_id: ownerId,
        user_id_list: ownerId ? [ownerId] : undefined,
        bot_id_list: [config.codexBot.appId],
      },
    });
    if (createRes?.code && createRes.code !== 0) {
      throw new Error(`code=${createRes.code}: ${createRes.msg}`);
    }
    chatId = createRes?.data?.chat_id;
    codexAdded = true;
  } catch (err) {
    console.warn('Initial chat.create with bot_id_list failed, retrying without bot_id_list:', err);
    const retryRes = await agyBot.client.im.v1.chat.create({
      params: { user_id_type: userIdType },
      data: {
        name: groupName,
        description: `Antigravity (${agyBot.displayName}) 与 Codex (${codexBot.displayName}) 协作群`,
        owner_id: ownerId,
        user_id_list: ownerId ? [ownerId] : undefined,
      },
    });
    if (retryRes?.code && retryRes.code !== 0) {
      throw new Error(`chat.create failed code=${retryRes.code}: ${retryRes.msg}`);
    }
    chatId = retryRes?.data?.chat_id;
  }

  if (!chatId) {
    throw new Error('Feishu chat.create succeeded but returned no chat_id.');
  }

  if (!codexAdded) {
    try {
      const addBotRes = await agyBot.client.im.v1.chatMembers.create({
        path: { chat_id: chatId },
        params: { member_id_type: 'app_id' },
        data: {
          id_list: [config.codexBot.appId],
        },
      });
      if (addBotRes?.code && addBotRes.code !== 0) {
        throw new Error(`code=${addBotRes.code}: ${addBotRes.msg}`);
      }
      codexAdded = true;
    } catch (err) {
      console.warn(
        `Warning: could not invite Codex bot (${config.codexBot.appId}) automatically. Please add "${codexBot.displayName}" manually in Feishu group settings -> 群机器人.`,
        err,
      );
    }
  }

  const codexMention = codexBot.openId
    ? `<at user_id="${codexBot.openId}">${codexBot.displayName}</at>`
    : `@${codexBot.displayName}`;

  await agyBot.sendText(
    chatId,
    [
      `👋 协作群已建好！我是 ${agyBot.displayName}。`,
      `当前默认工作目录：\`${config.defaultCwd}\``,
      `- 在群里 \`@${agyBot.displayName} <任务>\` 可让我规划/执行，或在需要时由我直接 ${codexMention} 派发编码任务。`,
      `- 发送 \`/help\` 查看所有群指令（支持 \`/projects\`、\`/cwd\`、\`/status\`、\`/reset\`、\`/stop\`）。`,
    ].join('\n'),
  );

  if (codexAdded) {
    try {
      await codexBot.sendText(
        chatId,
        `🤖 ${codexBot.displayName} 已入群就位，可随时由你或 @${agyBot.displayName} 派发工程任务。`,
      );
    } catch (err) {
      console.warn('Warning: Codex bot could not post welcome message yet:', err);
    }
  }

  console.log('\n====================================================');
  console.log(`✅ 飞书协作群创建成功！`);
  console.log(`- chat_id      : ${chatId}`);
  console.log(`- owner_id     : ${ownerId ?? '未指定'}`);
  console.log(`- Codex 已入群 : ${codexAdded ? '是' : '否（请在群设置 -> 群机器人中手动添加）'}`);
  console.log(`\n建议将该 chat_id 填入 .env 的 ALLOWED_CHAT_IDS=${chatId} 以锁定仅响应本群。`);
  console.log('====================================================');
}

main().catch((err) => {
  console.error('❌ create-group failed:', err);
  process.exit(1);
});
