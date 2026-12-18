import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WSClient, type BaseMessage, type WSClientOptions, type WsFrame } from '@wecom/aibot-node-sdk';
import type { IncomingMessage } from '../channels/types.js';
import { loadConfig, type BotId } from '../config.js';
import { Orchestrator } from '../orchestrator.js';
import { buildAgyPrompt } from '../runners/agy-runner.js';
import { buildCodexPrompt } from '../runners/codex-runner.js';
import { StateStore } from '../state.js';
import { createWeComAgentMessenger, normalizeWeComFrame, WeComBotClient, type WeComWsClientLike } from '../wecom/bot-client.js';

const agyConfig = { id: 'agy', name: 'Antigravity', botId: 'bot-agy', secret: 'test-agy' } as const;
const codexConfig = { id: 'codex', name: 'Codex', botId: 'bot-codex', secret: 'test-codex' } as const;
const agyEnv = { WECOM_AGY_BOT_ID: agyConfig.botId, WECOM_AGY_BOT_SECRET: agyConfig.secret };
const codexEnv = { WECOM_CODEX_BOT_ID: codexConfig.botId, WECOM_CODEX_BOT_SECRET: codexConfig.secret };

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-wecom-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return dir;
}

function configEnv(t: TestContext, vars: Record<string, string> = {}) {
  const dir = tempDir(t);
  const previous = process.env;
  process.env = Object.fromEntries(Object.entries(previous).filter(([key]) =>
    !/^(?:AGY_FEISHU_|CODEX_FEISHU_|TELEGRAM_|DINGTALK_|WEIXIN_|WECOM_)/.test(key)));
  Object.assign(process.env, { WEIXIN_ENABLED: 'false', STATE_FILE: path.join(dir, 'state.json'), ...vars });
  t.after(() => { process.env = previous; });
  return { dir, envFile: path.join(dir, 'unconfigured.env') };
}

test('WeCom supports either credential pair and enables relay only when configured', (t) => {
  const { envFile } = configEnv(t, {
    ...agyEnv, WECOM_AGY_BOT_NAME: 'Planner', WECOM_WS_URL: 'wss://example.test/socket',
    WECOM_ALLOWED_CHAT_IDS: 'group, staff ', WECOM_ALLOWED_USER_IDS: 'staff,, manager',
  });
  const load = () => loadConfig({ envFile, requireChannel: 'wecom' }).wecom!;
  assert.equal(loadConfig({ envFile }).wecomEnabled, true);
  assert.deepEqual(load(), {
    agyBot: { ...agyConfig, name: 'Planner' }, codexBot: undefined,
    singleBotMode: true, defaultBotId: 'agy', agyBotName: 'Planner', codexBotName: 'Codex',
    enableRelay: false, wsUrl: 'wss://example.test/socket',
    allowedChatIds: new Set(['group', 'staff']), allowedUserIds: new Set(['staff', 'manager']),
  });
  Object.assign(process.env, codexEnv, { WECOM_ENABLE_RELAY: 'true' });
  assert.equal(load().singleBotMode, false);
  assert.equal(load().defaultBotId, 'agy');
  assert.equal(load().enableRelay, true);
  delete process.env.WECOM_AGY_BOT_ID;
  delete process.env.WECOM_AGY_BOT_SECRET;
  assert.deepEqual(load().codexBot, codexConfig);
  assert.equal(load().singleBotMode, true);
  assert.equal(load().defaultBotId, 'codex');
  assert.equal(load().agyBot, undefined);
});

test('WeCom configuration identifies missing pairs and rejects duplicate bot IDs', (t) => {
  const { envFile } = configEnv(t);
  const load = () => loadConfig({ envFile, requireChannel: 'wecom' });
  assert.throws(load, /Missing required WeCom credentials/);
  assert.throws(() => loadConfig({ envFile }), /No messaging channel.*WeCom/);
  for (const agent of ['AGY', 'CODEX']) {
    const id = `WECOM_${agent}_BOT_ID`;
    const secret = `WECOM_${agent}_BOT_SECRET`;
    process.env[id] = 'bot';
    assert.throws(load, new RegExp(`Incomplete WeCom.*${secret}`));
    delete process.env[id];
    process.env[secret] = 'test-secret';
    assert.throws(load, new RegExp(`Incomplete WeCom.*${id}`));
    delete process.env[secret];
  }
  Object.assign(process.env, agyEnv, codexEnv, { WECOM_CODEX_BOT_ID: agyConfig.botId });
  assert.throws(load, /Duplicate WeCom botId.*WECOM_AGY_BOT_ID.*WECOM_CODEX_BOT_ID/);
});

function frame(body: Partial<BaseMessage> = {}): WsFrame<BaseMessage> {
  return {
    cmd: 'aibot_msg_callback',
    headers: { req_id: `callback-${body.msgid ?? 'message'}` },
    body: {
      msgid: 'message', aibotid: agyConfig.botId, chattype: 'group', chatid: 'group',
      from: { userid: 'staff' }, msgtype: 'text', text: { content: '@Antigravity， run tests' },
      ...body,
    },
  };
}

test('WeCom normalizes group mentions, DM IDs, mixed text, voice and quoted context', () => {
  const normalize = (input: WsFrame<BaseMessage>) => normalizeWeComFrame(input, 'agy', 'Antigravity');
  assert.deepEqual(normalize(frame()), {
    channel: 'wecom', botId: 'agy', messageId: 'message', chatId: 'group', chatType: 'group',
    senderType: 'user', senderUserId: 'staff', senderOpenId: 'staff', messageType: 'text',
    text: 'run tests', mentionedSelf: true, mentions: [],
  });
  const dm = normalize(frame({
    chattype: 'single', create_time: 1700000000, text: { content: 'reply' },
    quote: { msgtype: 'text', text: { content: 'earlier' } },
  }))!;
  assert.equal(dm.chatType, 'p2p');
  assert.equal(dm.createdAtMs, 1700000000000);
  assert.equal(dm.chatId, 'staff');
  assert.equal(dm.text, 'reply\n\n[引用] earlier');
  assert.equal(normalize(frame({
    msgtype: 'mixed', mixed: { msg_item: [
      { msgtype: 'image', image: { url: 'ignored' } },
      { msgtype: 'text', text: { content: '@antigravity: first' } },
      { msgtype: 'text', text: { content: 'second' } },
    ] },
    quote: { msgtype: 'voice', voice: { content: 'earlier audio' } },
  }))?.text, 'first\nsecond\n\n[引用] earlier audio');
  assert.equal(normalize(frame({
    msgtype: 'voice', voice: { content: 'transcribed audio' },
    quote: { msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'text', text: { content: 'earlier mixed' } }] } },
  }))?.text, 'transcribed audio\n\n[引用] earlier mixed');
  assert.equal(normalize(frame({ text: { content: '@AntigravityExtra task' } }))?.text, '@AntigravityExtra task');
});

test('WeCom ignores incomplete, unsupported and empty messages', () => {
  for (const input of [
    { headers: { req_id: 'empty' } }, frame({ msgid: '' }), frame({ from: undefined }),
    frame({ from: { userid: '' } }), frame({ chatid: undefined }), frame({ msgtype: 'image' }),
    frame({ text: { content: '@Antigravity ： ' } }), frame({ text: { content: { malformed: true } } }),
    frame({ msgtype: 'mixed', mixed: { msg_item: 'malformed' } }),
  ]) {
    assert.equal(normalizeWeComFrame(input, 'agy', 'Antigravity'), null);
  }
});

interface TestSocket extends NodeJS.EventEmitter {
  send(data: string): void;
  terminate(): void;
}

interface TestSocketServer extends NodeJS.EventEmitter {
  address(): { port: number };
  clients: Set<TestSocket>;
  close(callback: () => void): void;
}

test('compiled WeCom client imports the real SDK and verifies WebSocket auth success and rejection', { timeout: 5000 }, async (t) => {
  const sdkRequire = createRequire(createRequire(import.meta.url).resolve('@wecom/aibot-node-sdk'));
  const { WebSocketServer } = sdkRequire('ws') as {
    WebSocketServer: new (options: { host: string; port: number }) => TestSocketServer;
  };
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    return new Promise<void>((resolve) => server.close(resolve));
  });
  await once(server, 'listening');
  const wsUrl = `ws://127.0.0.1:${server.address().port}`;
  const subscriptions: unknown[] = [];
  const replies: unknown[] = [];
  const closed: Array<Promise<unknown>> = [];
  server.on('connection', (socket: TestSocket) => {
    closed.push(once(socket, 'close'));
    socket.on('message', (raw: Buffer) => {
      const { cmd, headers, body } = JSON.parse(raw.toString());
      const accepted = cmd !== 'aibot_subscribe' || body?.secret === agyConfig.secret;
      if (cmd === 'aibot_subscribe') subscriptions.push({ cmd, body });
      else replies.push({ cmd, headers, body });
      socket.send(JSON.stringify({ headers, errcode: accepted ? 0 : 40001, errmsg: accepted ? 'ok' : 'test rejection' }));
    });
  });
  assert.deepEqual(await new WeComBotClient(agyConfig, { wsUrl }).init(), {
    botId: agyConfig.botId, displayName: agyConfig.name,
  });
  await assert.rejects(new WeComBotClient(codexConfig, { wsUrl }).init(), /Authentication failed.*test rejection/);
  await Promise.all(closed);
  assert.deepEqual(subscriptions, [agyConfig, codexConfig].map((config) => ({
    cmd: 'aibot_subscribe', body: { bot_id: config.botId, secret: config.secret },
  })));
  assert.equal(server.clients.size, 0);

  const client = new WeComBotClient(agyConfig, { wsUrl });
  t.after(() => client.stop());
  let receive!: (message: IncomingMessage) => void;
  const incoming = new Promise<IncomingMessage>((resolve) => { receive = resolve; });
  await client.start(async (msg) => { receive(msg); });
  const callback = { ...frame(), cmd: 'aibot_msg_callback' };
  [...server.clients][0].send(JSON.stringify(callback));
  assert.equal((await incoming).text, 'run tests');
  const [streamId] = await client.sendMarkdownCard('group', 'starting', {
    template: 'wathet', replyToMessageId: 'message',
  });
  assert.equal(await client.updateMarkdownCard(streamId, 'working', { template: 'wathet' }), true);
  assert.equal(await client.updateMarkdownCard(streamId, 'done', { template: 'blue' }), true);
  assert.deepEqual(replies, ['starting', 'working', 'done'].map((content, index) => ({
    cmd: 'aibot_respond_msg', headers: callback.headers,
    body: { msgtype: 'stream', stream: { id: streamId, content, finish: index === 2 } },
  })));
  client.stop();
  await Promise.all(closed);
});

function mockWeCom(accept = true) {
  const calls: Record<string, unknown[][]> = { reply: [], progress: [], send: [], upload: [], media: [] };
  const client = new WSClient(agyConfig);
  let disconnects = 0;
  let replyError = false;
  const methods: Omit<WeComWsClientLike, 'on' | 'off'> = {
    connect() {
      if (accept) client.emit('authenticated');
      else client.emit('error', new Error('mock auth failure'));
      return client;
    },
    disconnect() { disconnects += 1; },
    async replyStream(...args: Parameters<WeComWsClientLike['replyStream']>) {
      calls.reply.push(args);
      if (replyError) throw new Error('callback expired');
      return { headers: { req_id: 'reply' } };
    },
    async replyStreamNonBlocking(...args: Parameters<WeComWsClientLike['replyStreamNonBlocking']>) {
      calls.progress.push(args);
      return 'skipped' as const;
    },
    async sendMessage(...args: Parameters<WeComWsClientLike['sendMessage']>) {
      calls.send.push(args);
      return { headers: { req_id: `sent-${calls.send.length}` } };
    },
    async uploadMedia(...args: Parameters<WeComWsClientLike['uploadMedia']>) {
      calls.upload.push(args);
      return { media_id: `media-${calls.upload.length}`, type: args[1].type, created_at: '1' };
    },
    async sendMediaMessage(...args: Parameters<WeComWsClientLike['sendMediaMessage']>) {
      calls.media.push(args);
      return { headers: { req_id: 'media' } };
    },
  };
  Object.assign(client, methods);
  const options: WSClientOptions[] = [];
  return {
    calls, options,
    get disconnects() { return disconnects; },
    failReplies() { replyError = true; },
    emit(input: WsFrame<BaseMessage>) { client.emit('message', input); },
    createWsClient(opts: WSClientOptions) { options.push(opts); return client; },
  };
}

test('WeCom startup rejects auth errors, disconnects, and permits a retry', async () => {
  const failed = mockWeCom(false);
  const recovered = mockWeCom();
  let attempts = 0;
  const client = new WeComBotClient(agyConfig, {
    createWsClient: (opts) => (attempts++ === 0 ? failed : recovered).createWsClient(opts),
  });
  await assert.rejects(client.start(async () => {}), /mock auth failure/);
  assert.equal(failed.disconnects, 1);
  await client.start(async () => {});
  client.stop();
  assert.equal(recovered.disconnects, 1);
});

test('WeCom streams progress and final edits on the inbound request through a single-bot wrapper', async (t) => {
  const mock = mockWeCom();
  const transport = new WeComBotClient(agyConfig, { ...mock, wsUrl: 'wss://example.test', verifyOnInit: false });
  const bot = createWeComAgentMessenger(transport, 'codex', 'Codex', '[Codex]');
  assert.equal(bot.supportsCardEdit, true);
  await transport.init();
  assert.equal(mock.options.length, 0);
  const received: IncomingMessage[] = [];
  await transport.start(async (msg) => { received.push(msg); });
  t.after(() => transport.stop());
  assert.deepEqual(mock.options[0], {
    botId: agyConfig.botId, secret: agyConfig.secret, wsUrl: 'wss://example.test',
    maxReconnectAttempts: -1, maxAuthFailureAttempts: 5,
  });
  const inbound = frame();
  mock.emit(inbound);
  assert.equal(received[0]?.text, 'run tests');
  const [streamId] = await bot.sendMarkdownCard('group', 'starting', {
    replyToMessageId: 'message', title: 'Progress', footer: 'time', template: 'wathet',
  });
  assert.match(streamId, /^stream/);
  assert.deepEqual(mock.calls.reply, [[inbound, streamId, '**Progress**\n\n[Codex]\n\nstarting\n\ntime', false]]);
  assert.equal(await bot.updateMarkdownCard(streamId, 'working', { template: 'wathet' }), true);
  assert.deepEqual(mock.calls.progress, [[inbound, streamId, '[Codex]\n\nworking', false]]);
  assert.equal(await bot.updateMarkdownCard(streamId, 'done', { template: 'blue' }), true);
  assert.deepEqual(mock.calls.reply[1], [inbound, streamId, '[Codex]\n\ndone', true]);
  assert.equal(await bot.updateMarkdownCard(streamId, 'already ended', { template: 'blue' }), false);
  mock.emit(inbound);
  assert.deepEqual(await bot.sendText('group', 'another reply', 'message'), ['sent-1']);
  assert.deepEqual(mock.calls.send, [['group', { msgtype: 'markdown', markdown: { content: '[Codex]\n\nanother reply' } }]]);
});

test('WeCom chunks one-shot replies, falls back from an expired callback, and evicts old frames', async (t) => {
  const mock = mockWeCom();
  const client = new WeComBotClient(agyConfig, mock);
  await client.start(async () => {});
  t.after(() => client.stop());
  const original = frame();
  mock.emit(original);
  const [streamId, extraId] = await client.sendText('group', 'a'.repeat(5000), 'message');
  assert.equal(extraId, 'sent-1');
  assert.deepEqual(mock.calls.reply[0], [original, streamId, 'a'.repeat(3984), true]);
  const expired = frame({ msgid: 'expired' });
  mock.emit(expired);
  mock.failReplies();
  assert.deepEqual(await client.sendText('group', 'expired reply', 'expired'), ['sent-2']);
  assert.equal(mock.calls.reply.length, 2);
  mock.emit(frame({ msgid: 'old' }));
  for (let i = 0; i < 300; i++) mock.emit(frame({ msgid: `new-${i}` }));
  assert.deepEqual(await client.sendText('group', 'evicted', 'old'), ['sent-3']);
  assert.deepEqual(await client.sendText('staff', 'proactive'), ['sent-4']);
  assert.equal(mock.calls.reply.length, 2);
});

test('WeCom finalization failure releases the stream and allows proactive recovery', async (t) => {
  const mock = mockWeCom();
  const client = new WeComBotClient(agyConfig, mock);
  await client.start(async () => {});
  t.after(() => client.stop());
  mock.emit(frame());
  const [streamId] = await client.sendMarkdownCard('group', 'starting', {
    replyToMessageId: 'message', template: 'wathet',
  });
  mock.failReplies();
  assert.equal(await client.updateMarkdownCard(streamId, 'done', { template: 'blue' }), false);
  assert.equal(await client.updateMarkdownCard(streamId, 'done again', { template: 'blue' }), false);
  assert.equal(mock.calls.reply.length, 2);
  assert.deepEqual(await client.sendText('group', 'done', 'message'), ['sent-1']);
});

test('WeCom uploads images, videos and files with matching media types and validates local paths', async (t) => {
  const mock = mockWeCom();
  const client = new WeComBotClient(agyConfig, { ...mock, blockedPathPatterns: ['restricted'] });
  await client.start(async () => {});
  t.after(() => client.stop());
  const dir = tempDir(t);
  for (const [i, [filename, type]] of [['photo.png', 'image'], ['movie.MP4', 'video'], ['text.md', 'file']].entries()) {
    const file = path.join(dir, filename);
    fs.writeFileSync(file, filename);
    const mediaId = `media-${i + 1}`;
    assert.deepEqual(await client.sendLocalFile('group', file), { ok: true, messageId: mediaId });
    assert.deepEqual(mock.calls.upload[i], [Buffer.from(filename), { type, filename }]);
    assert.deepEqual(mock.calls.media[i], ['group', type, mediaId]);
  }
  const restricted = path.join(dir, 'restricted.md');
  fs.writeFileSync(restricted, 'test');
  assert.equal((await client.sendLocalFile('group', restricted)).ok, false);
  const large = path.join(dir, 'large.bin');
  fs.closeSync(fs.openSync(large, 'w'));
  fs.truncateSync(large, 20 * 1024 * 1024 + 1);
  assert.equal((await client.sendLocalFile('group', large)).ok, false);
  assert.equal(mock.calls.upload.length, 3);
});

async function eventually(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for the WeCom turn');
}

test('WeCom preserves raw tool details when PROGRESS_STYLE=technical', async (t) => {
  const { dir, envFile } = configEnv(t, { ...agyEnv, PROGRESS_STYLE: 'technical' });
  const config = loadConfig({ envFile, requireChannel: 'wecom' });
  const ws = mockWeCom();
  const transport = new WeComBotClient(agyConfig, ws);
  t.after(() => transport.stop());
  const stateStore = new StateStore(config.stateFile, dir);
  const toolEvent = 'run_command (npm test /tmp/report)';
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const orchestrator = new Orchestrator({
    config, stateStore, agyBot: transport, codexBot: transport, singleBotMode: true,
    finalNewMessageAfterSec: 0,
    agyRunner: { async run(input) {
      now += 93_000;
      input.onProgress?.({ statusLine: '正在处理任务...', toolEvent });
      await eventually(() => ws.calls.progress.length === 1);
      return { replyText: '检查完成' };
    } },
  });
  await transport.start((msg) => orchestrator.handleIncomingMessage(msg));
  ws.emit(frame({ text: { content: '@Antigravity run tests' } }));
  await eventually(() => stateStore.getSession('wc:group').recentMessages.length === 2);
  assert.match(String(ws.calls.reply[0]?.[2]), /⏳ 已收到，正在思考和准备处理\.\.\.[\s\S]*已用时 0秒/);
  assert.equal(ws.calls.progress[0]?.[2],
    `> 正在处理任务...\n\n**执行步骤**\n- 🔧 \`${toolEvent}\`\n\n⏱️ 已用时 1分33秒 · 发送 \`/stop\` 可取消`);
  assert.equal(ws.calls.reply.at(-1)?.[2], '检查完成\n\n✅ 完成 · 用时 1分33秒');
  await stateStore.save();
});

test('WeCom pauses refresh at the patch cap and finalizes the same stream on /stop', async (t) => {
  const { dir, envFile } = configEnv(t, { ...agyEnv, PROGRESS_STYLE: 'friendly' });
  const config = loadConfig({ envFile, requireChannel: 'wecom' });
  const ws = mockWeCom();
  const transport = new WeComBotClient(agyConfig, ws);
  t.after(() => transport.stop());
  const stateStore = new StateStore(config.stateFile, dir);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const orchestrator = new Orchestrator({
    config, stateStore, agyBot: transport, codexBot: transport, singleBotMode: true,
    finalNewMessageAfterSec: 0, progressPatchIntervalMs: 1, maxProgressPatches: 1, maxProgressCards: 1,
    agyRunner: { async run(input) {
      now += 2000;
      input.onProgress?.({ focus: '处理订单' });
      now += 1000;
      input.onProgress?.({ focus: '核对订单' });
      return new Promise((_, reject) => {
        input.signal?.addEventListener('abort', () => reject(new Error('任务已被用户通过 /stop 中断。')), { once: true });
      });
    } },
  });
  await transport.start((msg) => orchestrator.handleIncomingMessage(msg));
  ws.emit(frame());
  await eventually(() => ws.calls.progress.length === 2);
  assert.match(String(ws.calls.progress.at(-1)?.[2]),
    /⏳ 已进入后台持续处理（当前已用时 3秒）· 暂停本卡实时刷新，请稍候 · 发送 `\/stop` 可取消$/);
  const streamId = ws.calls.reply[0]?.[1];
  ws.emit(frame({ msgid: 'stop', text: { content: '@Antigravity /stop' } }));
  await eventually(() => ws.calls.reply.some((call) => call[1] === streamId && call[3] === true));
  const final = ws.calls.reply.find((call) => call[1] === streamId && call[3] === true);
  assert.match(String(final?.[2]), /任务已按你的指令取消[\s\S]+取消前停在：核对订单/);
  assert.equal(ws.calls.send.length, 0);
  await stateStore.save();
});

async function orchestrate(t: TestContext, vars: Record<string, string>) {
  const { dir, envFile } = configEnv(t, vars);
  const config = loadConfig({ envFile, requireChannel: 'wecom' });
  const { singleBotMode, defaultBotId, enableRelay, agyBotName, codexBotName } = config.wecom!;
  const disableRelay = singleBotMode || !enableRelay;
  const stateStore = new StateStore(config.stateFile, dir);
  const agyWs = mockWeCom();
  const codexWs = mockWeCom();
  const agyTransport = config.wecom?.agyBot && new WeComBotClient(config.wecom.agyBot, agyWs);
  const codexTransport = config.wecom?.codexBot && new WeComBotClient(config.wecom.codexBot, codexWs);
  const defaultTransport = (agyTransport ?? codexTransport)!;
  const agyBot = singleBotMode
    ? createWeComAgentMessenger(defaultTransport, 'agy', agyBotName, defaultBotId === 'agy' ? undefined : '[Antigravity]')
    : agyTransport!;
  const codexBot = singleBotMode
    ? createWeComAgentMessenger(defaultTransport, 'codex', codexBotName, defaultBotId === 'codex' ? undefined : '[Codex]')
    : codexTransport!;
  const runs: Array<{ botId: BotId; prompt: string; disableRelay: boolean | undefined }> = [];
  const orchestrator = new Orchestrator({
    config, stateStore, agyBot, codexBot, singleBotMode, defaultBotId, disableRelay,
    agyRunner: { async run(input) {
      runs.push({ botId: 'agy', prompt: input.prompt, disableRelay: input.disableRelay });
      assert.match(buildAgyPrompt(input, config), /企业微信 Markdown.*\[SEND_FILE:/s);
      if (disableRelay) {
        assert.match(buildAgyPrompt(input, config), new RegExp(`直接.*回复用户.*不要.*@${codexBotName}`));
      }
      return { replyText: '@Codex implement next' };
    } },
    codexRunner: {
      async run(input) {
        runs.push({ botId: 'codex', prompt: input.prompt, disableRelay: input.disableRelay });
        assert.match(buildCodexPrompt(input, config), /企业微信 Markdown.*\[SEND_IMAGE:/s);
        if (disableRelay) {
          assert.match(buildCodexPrompt(input, config), new RegExp(`直接.*用户.*不要.*@${agyBotName}`));
        }
        return { replyText: 'Codex result', sessionName: input.sessionKey };
      },
      async closeSession() {},
    },
  });
  for (const transport of [agyTransport, codexTransport]) {
    if (!transport) continue;
    await transport.start((msg) => orchestrator.handleIncomingMessage(msg));
    t.after(() => transport.stop());
  }
  return { orchestrator, stateStore, runs, agyWs, codexWs };
}

for (const enableRelay of [false, true]) {
  test(`WeCom isolates allowed group turns and ${enableRelay ? 'relays with opt-in' : 'blocks automatic relay by default'}`, async (t) => {
    const { orchestrator, stateStore, runs, agyWs, codexWs } = await orchestrate(t, {
      ...agyEnv, ...codexEnv, WECOM_AGY_BOT_NAME: 'Planner', WECOM_CODEX_BOT_NAME: 'Engineer',
      WECOM_ALLOWED_CHAT_IDS: 'group', WECOM_ALLOWED_USER_IDS: 'staff',
      ...(enableRelay ? { WECOM_ENABLE_RELAY: 'true' } : {}),
    });
    for (const input of [frame({ msgid: 'wrong-chat', chatid: 'denied' }),
      frame({ msgid: 'wrong-user', from: { userid: 'denied' } })]) {
      await orchestrator.handleIncomingMessage(normalizeWeComFrame(input, 'agy', 'Antigravity')!);
    }
    agyWs.emit(frame({ text: { content: '@Planner plan this' } }));
    await eventually(() => stateStore.getSession('wc:group').recentMessages.length === (enableRelay ? 3 : 2));
    assert.deepEqual(runs, [
      { botId: 'agy', prompt: 'plan this', disableRelay: !enableRelay },
      ...(enableRelay ? [{ botId: 'codex', prompt: 'implement next', disableRelay: false }] : []),
    ]);
    assert.match(String(agyWs.calls.reply.at(-1)?.[2]), /@Engineer implement next/);
    assert.equal(orchestrator.getSessionKey({ channel: 'wecom', chatId: 'group' }), 'wc:group');
    assert.equal(orchestrator.getSessionKey({ channel: 'weixin', chatId: 'group' }), 'wx:group');
    assert.deepEqual(stateStore.getSession('dt:group').recentMessages, []);

    const helpFrame = frame({ msgid: 'help', text: { content: '@Engineer /help' } });
    const help = normalizeWeComFrame(helpFrame, 'codex', 'Engineer')!;
    codexWs.emit(helpFrame);
    await eventually(() => [...codexWs.calls.reply, ...codexWs.calls.send, ...agyWs.calls.send]
      .some((call) => JSON.stringify(call).includes('双机器人协作指令')));
    const response = String(codexWs.calls.reply.find((call) => call[0] === helpFrame)?.[2]);
    assert.match(response, /@Planner <任务>[\s\S]*@Engineer <任务>/);
    assert.equal(response.includes('接力'), enableRelay);
    assert.equal(help.text, '/help');
    await stateStore.save();
  });
}

for (const defaultBotId of ['agy', 'codex'] as const) {
  test(`WeCom single-bot ${defaultBotId} routes default messages and both slash and mention switches`, async (t) => {
    const { stateStore, runs, agyWs, codexWs } = await orchestrate(t, defaultBotId === 'agy' ? agyEnv : codexEnv);
    const ws = defaultBotId === 'agy' ? agyWs : codexWs;
    const tasks = ['default task', '/codex codex slash', '/agy agy slash', '@Codex codex mention', '@Antigravity agy mention'];
    // Group messages can contain a platform mention for the physical bot and a logical agent selector.
    const name = defaultBotId === 'agy' ? 'Antigravity' : 'Codex';
    for (const [i, text] of tasks.entries()) {
      ws.emit(frame({ msgid: `task-${i}`, text: { content: `@${name} ${text}` } }));
      await eventually(() => stateStore.getSession('wc:group').recentMessages.length === 2 * (i + 1));
    }
    assert.deepEqual(runs, [
      [defaultBotId, 'default task'], ['codex', 'codex slash'], ['agy', 'agy slash'],
      ['codex', 'codex mention'], ['agy', 'agy mention'],
    ].map(([botId, prompt]) => ({ botId, prompt, disableRelay: true })));
    const finals = ws.calls.reply.filter((call) => call[3] === true).map((call) => String(call[2]));
    const prefix = defaultBotId === 'agy' ? '[Codex]' : '[Antigravity]';
    assert.equal(finals.filter((value) => value.startsWith(prefix)).length, 2);
    ws.emit(frame({ msgid: 'help', text: { content: `@${name} /help` } }));
    await eventually(() => ws.calls.reply.length === 11);
    assert.match(String(ws.calls.reply.at(-1)?.[2]), new RegExp(`默认.*${name}.*\\/agy.*\\/codex`, 's'));
    await stateStore.save();
  });
}
