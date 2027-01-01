import fs from 'node:fs/promises';
import path from 'node:path';
import type { IncomingMessage } from './channels/types.js';
import type { AppConfig } from './config.js';

const labels = { feishu: '飞书', dingtalk: '钉钉', weixin: '微信', wecom: '企业微信', telegram: 'Telegram' };
// Channel orchestrators can share the same archive.
const pending = new Map<string, Promise<void>>();

export async function archiveUserUtterance(
  config: AppConfig, msg: IncomingMessage, markAndCheckDuplicate?: () => boolean,
): Promise<void> {
  const { userArchiveDir: root, userArchiveSenderIds: ids, userArchiveTimezone: timeZone } = config;
  if (!root || msg.senderType !== 'user') return;
  if (ids?.size && ![msg.senderOpenId, msg.senderUnionId, msg.senderUserId].some(id => id && ids.has(id))) return;

  const text = msg.rawUserText ?? msg.text;
  const audio = msg.rawAudioFiles ?? [];
  if (!text.trim() && !audio.length) return;
  if (markAndCheckDuplicate?.()) return;

  const timestamp = msg.createdAtMs ?? Date.now();
  const previous = pending.get(root) ?? Promise.resolve();
  const write = previous.then(async () => {
    const parts = new Intl.DateTimeFormat('en', {
      timeZone: timeZone ?? 'Asia/Shanghai', hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(timestamp);
    const { year, month, day, hour, minute, second } = Object.fromEntries(parts.map(p => [p.type, p.value]));
    const date = `${year}-${month}-${day}`;
    const dir = path.join(root, year, month, day);
    const label = labels[msg.channel ?? 'feishu'] + (msg.chatType === 'group' ? '群聊' : '单聊');
    const body = [];
    if (text.trim()) body.push(msg.messageType === 'voice' ? `语音：${text}` : text);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    for (const { filePath, durationText } of audio) {
      const safeId = msg.messageId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
      try {
        const file = await copyAudio(dir, filePath, `${hour}${minute}${second}_${safeId}`);
        body.push(`[语音原件](audio/${file})${durationText ? ' ' + durationText : ''}`);
      } catch (err) {
        console.warn('[UserArchive] Audio copy failed:', err);
      }
    }
    if (!body.length) return;

    const file = await fs.open(path.join(dir, `${date}_原始发言.md`), 'a', 0o600);
    try {
      const header = (await file.stat()).size ? '' : `# ${date} 本人原始发言记录\n\n`;
      await file.appendFile(`${header}## ${hour}:${minute}:${second} · ${label}\n\n${body.join('\n\n')}\n\n`);
    } finally {
      await file.close();
    }
  });
  pending.set(root, write.catch(() => {}));
  return write;
}

async function copyAudio(dir: string, source: string, stem: string): Promise<string> {
  const audioDir = path.join(dir, 'audio');
  await fs.mkdir(audioDir, { recursive: true, mode: 0o700 });
  const ext = path.extname(source);
  for (let i = 0; ; i++) {
    const name = stem + (i ? `_${i}` : '') + ext;
    try {
      await fs.copyFile(source, path.join(audioDir, name), fs.constants.COPYFILE_EXCL);
      return name;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}
