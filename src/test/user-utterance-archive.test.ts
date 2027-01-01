import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { BotMessenger, IncomingMessage } from '../channels/types.js';
import { loadConfig, type BotId } from '../config.js';
import { Orchestrator } from '../orchestrator.js';
import { StateStore } from '../state.js';
import { normalizeTelegramUpdate } from '../telegram/bot-client.js';
import { normalizeWeComFrame } from '../wecom/bot-client.js';
import { normalizeWeixinMessage } from '../weixin/bot-client.js';
import { archiveUserUtterance } from '../user-utterance-archive.js';

const midnight = Date.parse('2026-12-31T16:00:00Z');
const message: IncomingMessage = {
  botId: 'agy', messageId: 'msg', createdAtMs: midnight, chatId: 'room', chatType: 'p2p',
  senderType: 'user', senderOpenId: 'owner', messageType: 'text', text: '第一行\n第二行',
  mentionedSelf: true, mentions: [],
};

function configFrom(env: NodeJS.ProcessEnv) {
  const original = process.env;
  process.env = { WEIXIN_ENABLED: 'false', OWNER_OPEN_ID: ' owner ', ...env };
  try {
    return loadConfig({ requireBothApps: false, envFile: os.devNull });
  } finally {
    process.env = original;
  }
}

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utterances-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'archive');
  const config = configFrom({ USER_ARCHIVE_DIR: ' ' + root + ' ' });
  const day = path.join(root, '2027/01/01');
  const read = () => fs.readFileSync(path.join(day, '2027-01-01_原始发言.md'), 'utf8');
  return { config, root, dir, day, read };
}

test('archive is opt-in and an explicit sender list replaces the owner default', () => {
  assert.equal(configFrom({ USER_ARCHIVE_DIR: '  ' }).userArchiveDir, undefined);
  const config = configFrom({ USER_ARCHIVE_SENDER_IDS: ' , ' });
  assert.deepEqual(config.userArchiveSenderIds, new Set(['owner']));
  assert.equal(config.userArchiveTimezone, 'Asia/Shanghai');
  const custom = configFrom({ USER_ARCHIVE_SENDER_IDS: ' a, b, a ', USER_ARCHIVE_TIMEZONE: ' UTC ' });
  assert.deepEqual(custom.userArchiveSenderIds, new Set(['a', 'b']));
  assert.equal(custom.userArchiveTimezone, 'UTC');
});

test('local midnight rolls over and concurrent sends retain order with one heading', async (t) => {
  const { config, root, read } = fixture(t);
  const write = (changes: Partial<IncomingMessage>) => archiveUserUtterance(config, { ...message, ...changes });
  await write({ senderOpenId: 'other' });
  assert.ok(!fs.existsSync(root));
  await Promise.all([
    write({ createdAtMs: midnight - 1 }), write({}),
    write({ senderOpenId: 'other', senderUnionId: 'owner', text: '后续', chatType: 'group' }),
    write({ senderOpenId: undefined, senderUserId: 'owner', text: '结束', channel: 'weixin' }),
  ]);
  assert.match(fs.readFileSync(path.join(root, '2026/12/31/2026-12-31_原始发言.md'), 'utf8'), /23:59:59 · 飞书单聊/);
  assert.equal(read(), '# 2027-01-01 本人原始发言记录\n\n## 00:00:00 · 飞书单聊\n\n第一行\n第二行\n\n' +
    '## 00:00:00 · 飞书群聊\n\n后续\n\n## 00:00:00 · 微信单聊\n\n结束\n\n');
});

test('disabled archives do nothing and custom time zones determine the file date', async (t) => {
  const { config, root } = fixture(t);
  await archiveUserUtterance({ ...config, userArchiveDir: undefined }, message);
  assert.ok(!fs.existsSync(root));
  await archiveUserUtterance({ ...config, userArchiveTimezone: 'UTC' }, message);
  assert.match(fs.readFileSync(path.join(root, '2026/12/31/2026-12-31_原始发言.md'), 'utf8'), /16:00:00 · 飞书单聊/);
});

test('copies only current audio, preserves originals and handles filename collisions', async (t) => {
  const { config, dir, day, read } = fixture(t);
  const files = ['one.ogg', 'two.ogg'].map((name) => path.join(dir, name));
  for (const [index, filePath] of files.entries()) {
    fs.writeFileSync(filePath, String(index));
    await archiveUserUtterance(config, {
      ...message, channel: index ? 'dingtalk' : 'feishu', messageType: 'audio', messageId: 'id/1',
      text: '[引用消息]\nAI 回复\n\n[飞书语音] ' + filePath, rawUserText: index ? '听写内容' : '',
      rawAudioFiles: [{ filePath, durationText: '3秒' }],
    });
  }
  const markdown = read();
  assert.match(markdown, /钉钉单聊[\s\S]*听写内容/);
  assert.doesNotMatch(markdown, /AI 回复|one\.ogg|two\.ogg/);
  const links = [...markdown.matchAll(/\[语音原件\]\((audio\/000000_id_1[^/)]*\.ogg)\).*3秒/g)];
  assert.equal(links.length, 2);
  for (const [index, link] of links.entries()) {
    assert.equal(fs.readFileSync(path.join(day, link[1]), 'utf8'), String(index));
    assert.equal(fs.readFileSync(files[index], 'utf8'), String(index));
  }
});

test('quoted replies never enter ASR text, even for an empty utterance, and captions retain spaces', async (t) => {
  const { config, read } = fixture(t);
  config.userArchiveSenderIds = new Set();
  const wx = normalizeWeixinMessage({
    message_type: 1, from_user_id: 'user', item_list: [
      { type: 3, voice_item: { text: '微信听写' }, ref_msg: { title: 'AI 回复' } },
    ],
  }, 'agy')!;
  const wc = normalizeWeComFrame({
    cmd: 'aibot_msg_callback', headers: { req_id: 'request' },
    body: { msgid: 'voice', aibotid: 'bot', chattype: 'single', from: { userid: 'user' },
      msgtype: 'voice', voice: { content: '企微听写' }, quote: { msgtype: 'text', text: { content: 'AI 回复' } } },
  }, 'agy', 'Bot')!;
  const tg = normalizeTelegramUpdate({
    update_id: 1, message: { message_id: 1, from: { id: 1 }, chat: { id: 1, type: 'private' }, caption: 'a   b' },
  }, { botId: 'agy', displayName: 'Bot', configName: 'Bot' })!;
  for (const msg of [wx, wc, tg, { ...message, rawUserText: '', text: '[引用消息]\nAI 回复' }]) {
    await archiveUserUtterance(config, { ...msg, createdAtMs: midnight });
  }
  assert.match(read(), /微信听写[\s\S]*企业微信单聊[\s\S]*语音[\s\S]*企微听写[\s\S]*Telegram单聊[\s\S]*a   b/);
  assert.doesNotMatch(read(), /AI 回复|引用/);
});

function bridge(t: TestContext, singleBotMode = false) {
  const data = fixture(t);
  const { config, dir } = data;
  config.allowedChatIds.add('room');
  const stateStore = new StateStore(path.join(dir, 'state.json'), dir);
  t.mock.method(stateStore, 'save', async () => {});
  const bot = (id: BotId): BotMessenger => ({
    id, openId: id, displayName: id,
    async sendText() { return []; }, async sendMarkdownCard() { return []; },
    async updateMarkdownCard() { return true; }, async sendLocalFile() { return { ok: true }; },
    async addReaction() { return undefined; }, async removeReaction() {},
  });
  const run = t.mock.fn(async () => ({ replyText: 'AI 回复', sessionName: 'test' }));
  const orchestrator = new Orchestrator({
    config, stateStore, singleBotMode, agyBot: bot('agy'), codexBot: bot('codex'),
    agyRunner: { run }, codexRunner: { run, async closeSession() {} }, listProjects: async () => [],
  });
  t.after(() => orchestrator.shutdown());
  const send = (changes: Partial<IncomingMessage>) => orchestrator.handleIncomingMessage({ ...message, ...changes });
  return { ...data, send, run };
}

test('only addressed humans are archived once across bots, excluding controls and replies', async (t) => {
  const { send, root, read } = bridge(t);
  for (const text of ['/help', '/status', '/stop', '/reset', '/cwd', '/projects', '/cron list']) {
    await send({ text, messageId: text, createdAtMs: undefined });
  }
  await send({ messageId: 'app', senderType: 'app' });
  await send({ messageId: 'bot', senderOpenId: 'codex', senderUnionId: 'owner' });
  await send({ messageId: 'denied', chatId: 'elsewhere' });
  await send({ messageId: 'passive', chatType: 'group', mentionedSelf: false });
  assert.ok(!fs.existsSync(root));
  await Promise.all([send({}), send({ botId: 'codex' })]);
  assert.equal(read(), '# 2027-01-01 本人原始发言记录\n\n## 00:00:00 · 飞书单聊\n\n第一行\n第二行\n\n');
});

test('a nonmatching delivery cannot consume the archive key for the other bot', async (t) => {
  const { send, root, read } = bridge(t);
  await send({ senderOpenId: 'other' });
  assert.ok(!fs.existsSync(root));
  await send({ botId: 'codex' });
  assert.match(read(), /第一行/);
});

test('single-bot group prefixes count as addressed even without a native mention', async (t) => {
  const { send, read } = bridge(t, true);
  for (const text of ['/agy first', '/codex second', '@Codex third']) {
    await send({ messageId: text, text, chatType: 'group', mentionedSelf: false });
  }
  assert.match(read(), /\/agy first[\s\S]*\/codex second[\s\S]*@Codex third/);
});

test('archive failure warns without blocking replies or poisoning the next write', async (t) => {
  const { send, run, root, read } = bridge(t);
  const warning = t.mock.method(console, 'warn', () => {});
  fs.writeFileSync(root, 'blocked');
  await send({});
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(run.mock.callCount(), 1);
  fs.unlinkSync(root);
  await send({ messageId: 'next', text: 'recovered' });
  assert.ok(warning.mock.callCount() > 0);
  assert.match(read(), /recovered/);
});
