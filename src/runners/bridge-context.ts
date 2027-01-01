import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChannelKind } from '../channels/types.js';

export interface BridgeContext {
  chatId?: string;
  senderOpenId?: string;
  inboundMentions?: Array<{ openId?: string; name: string }>;
}

const script = fileURLToPath(new URL('../scripts/bridge-cron.js', import.meta.url));

export function bridgeContext(input: BridgeContext, channel: ChannelKind, stateFile: string): string[] {
  const db = path.join(path.dirname(stateFile), 'scheduler.db');
  const members = input.inboundMentions?.filter(m => m.openId).map(m => `${m.name} (openId: ${m.openId})`);
  return [
    ...(input.chatId ? [`当前会话 chatId: ${input.chatId}`] : []),
    ...(channel === 'feishu' && input.senderOpenId ? [`发送者 openId: ${input.senderOpenId}`] : []),
    ...(channel === 'feishu' && members?.length ? [`本条消息提及的成员: ${members.join('、')}`] : []),
    `【定时提醒红线】严禁使用 schedule 挂分钟级/小时级延时提醒，schedule() 会阻塞无头进程。创建、查询、暂停、恢复、取消提醒或督办查岗统一运行 node "${script}" <create|list|runs|pause|resume|cancel> --db "${db}" --channel ${channel} --chat-id <当前会话ID> ...。创建时指定 --chat-type、--title、--mode、--kind、--expr、--prompt。`,
    '多角色协同时，回复首行可写 [ROLE:P01] 至 [ROLE:P07] 或 [ROLE:P05:到点查岗] 展示星舰工位卡片头。',
    ...(channel === 'feishu' ? ['飞书群内点名提醒真人成员可输出 [AT_USER:<openId>:<姓名>]。'] : []),
  ];
}
