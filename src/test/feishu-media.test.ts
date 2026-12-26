import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WSClient, type EventDispatcher } from '@larksuiteoapi/node-sdk';
import type { AppConfig, BotAppConfig, BotId } from '../config.js';
import { BotClient, extractFeishuResources, type IncomingMessage } from '../feishu/bot-client.js';
import { Orchestrator } from '../orchestrator.js';
import { buildAgyPrompt } from '../runners/agy-runner.js';
import { StateStore } from '../state.js';

function botConfig(id: BotId = 'agy'): BotAppConfig {
  return {
    id, name: id === 'agy' ? 'Antigravity' : 'Codex',
    appId: 'cli_test_' + id, appSecret: 'test-secret', openIdOverride: 'ou_' + id,
  };
}

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-media-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return dir;
}

function event(messageId: string, messageType: string, content: object) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_user' } },
    message: {
      message_id: messageId,
      chat_id: 'oc_group',
      chat_type: 'p2p',
      message_type: messageType,
      content: JSON.stringify(content),
      mentions: [] as Array<{ key: string; id: { open_id: string }; name: string }>,
    },
  };
}

type ReceiveEvent = ReturnType<typeof event>;

function groupEvent(id: string, type: string, content: object, sender = 'ou_user', time = Date.now()) {
  const data = event(id, type, content);
  data.sender.sender_id.open_id = sender;
  data.message.chat_type = 'group';
  Object.assign(data.message, { create_time: String(time) });
  return data;
}

function mention(id: string, text: string, parentId?: string) {
  const data = groupEvent(id, 'text', { text: `@_user_1 ${text}` });
  data.message.mentions.push({ key: '@_user_1', id: { open_id: 'ou_agy' }, name: 'Antigravity' });
  Object.assign(data.message, { parent_id: parentId });
  return data;
}

async function connect(
  t: TestContext, bot: BotClient, onMessage?: (msg: IncomingMessage) => Promise<void>,
) {
  let dispatcher: EventDispatcher | undefined;
  const start = t.mock.method(WSClient.prototype, 'start', async (params: { eventDispatcher: EventDispatcher }) => {
    dispatcher = params.eventDispatcher;
  });
  const waiters = new Map<string, (msg: IncomingMessage) => void>();
  await bot.start(async (msg) => {
    await onMessage?.(msg);
    waiters.get(msg.messageId)?.(msg);
    waiters.delete(msg.messageId);
  });
  start.mock.restore();
  assert.ok(dispatcher);
  const handle = dispatcher;
  const dispatch = (data: ReceiveEvent) => handle.invoke({
    schema: '2.0', header: { event_type: 'im.message.receive_v1' }, event: data,
  }, { needCheck: false });
  const waitForMessage = (messageId: string) => new Promise<IncomingMessage>((resolve) => {
    waiters.set(messageId, resolve);
  });
  return {
    dispatch,
    waitForMessage,
    async receive(data: ReceiveEvent) {
      const message = waitForMessage(data.message.message_id);
      await dispatch(data);
      return message;
    },
  };
}

test('Feishu normalizes create_time and logs only metadata and recognized command names', async (t) => {
  const bot = new BotClient(botConfig(), 'feishu', { inboundDir: tempDir(t) });
  const { receive } = await connect(t, bot);
  const log = t.mock.method(console, 'log', () => {});
  for (const [id, text, time, expected] of [
    ['ms', '/cwd private-path', '1700000000123', 1700000000123],
    ['sec', '/stop', '1700000000', 1700000000000],
    ['invalid', '/private-command', 'invalid', undefined],
    ['missing', 'private-message', undefined, undefined],
  ] as const) {
    const data = event(id, 'text', { text });
    Object.assign(data.message, { create_time: time });
    assert.equal((await receive(data)).createdAtMs, expected);
    const line = log.mock.calls.at(-1)!.arguments[0];
    assert.match(line, /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/);
    assert.ok(line.includes(`[Inbound:agy] messageId=${id}`));
    assert.ok(line.includes(`type=text length=${text.length}`));
    assert.doesNotMatch(line, /private/);
    if (expected) {
      assert.ok(line.includes(`createTime=${expected}`));
      assert.ok(line.includes(`cmd=${text.split(' ')[0]}`));
    } else {
      assert.doesNotMatch(line, /cmd=/);
    }
  }
});

test('extractFeishuResources supports standalone messages and deduplicates post media across layouts', () => {
  assert.deepEqual(extractFeishuResources('image', '{"image_key":"img_1"}'), [
    { kind: 'image', resourceType: 'image', fileKey: 'img_1' },
  ]);
  assert.deepEqual(extractFeishuResources('media', '{"file_key":"vid_1","file_name":"demo.mp4","duration":15000}'), [
    { kind: 'video', resourceType: 'file', fileKey: 'vid_1', fileName: 'demo.mp4', durationMs: 15000 },
  ]);
  assert.deepEqual(extractFeishuResources('audio', '{"file_key":"aud_1","duration":2000}'), [
    { kind: 'audio', resourceType: 'file', fileKey: 'aud_1', durationMs: 2000 },
  ]);
  assert.deepEqual(extractFeishuResources('file', '{"file_key":"file_1","file_name":"a.pdf"}'), [
    { kind: 'file', resourceType: 'file', fileKey: 'file_1', fileName: 'a.pdf' },
  ]);
  assert.deepEqual(extractFeishuResources('post', JSON.stringify({
    zh_cn: { content: [[{ tag: 'text', text: '说明' }, { tag: 'img', image_key: 'shared_key' }]] },
    en_us: { content: [[{ tag: 'img', image_key: 'shared_key' }, { tag: 'media', file_key: 'shared_key' }]] },
    content: [[{ tag: 'media', file_key: 'top_level' }, { tag: 'img' }]],
  })), [
    { kind: 'image', resourceType: 'image', fileKey: 'shared_key' },
    { kind: 'video', resourceType: 'file', fileKey: 'shared_key' },
    { kind: 'video', resourceType: 'file', fileKey: 'top_level' },
  ]);
  assert.deepEqual(extractFeishuResources('post', '{"en_us":{"content":[[{"tag":"img","image_key":"en"}]]}}'), [
    { kind: 'image', resourceType: 'image', fileKey: 'en' },
  ]);
  assert.deepEqual(extractFeishuResources('post', '{"content":[[{"tag":"media","file_key":"top"}]]}'), [
    { kind: 'video', resourceType: 'file', fileKey: 'top' },
  ]);
  assert.deepEqual(extractFeishuResources('image', '{bad json'), []);
  assert.deepEqual(extractFeishuResources('post', 'null'), []);
});

type GetResource = BotClient['client']['im']['v1']['messageResource']['get'];
type ResourceRequest = NonNullable<Parameters<GetResource>[0]>;
type HttpRequest = Parameters<BotClient['client']['httpInstance']['request']>[0];

function downloadResponse(bytes: Buffer | string, contentType?: string) {
  return {
    headers: { 'content-type': contentType },
    writeFile: async (dest: string) => fs.promises.writeFile(dest, bytes),
  };
}

function resourceError(code: number, msg: string, streamBody = true) {
  const data = { code, msg };
  return Object.assign(new Error('Request failed with status code 400'), {
    response: { status: 400, data: streamBody ? Readable.from([JSON.stringify(data)]) : data },
  });
}

function mockResourceHttp(
  t: TestContext,
  bot: BotClient,
  respond: (range: string | undefined) => { headers: Record<string, string>; data: Readable },
) {
  t.mock.method(bot.client.tokenManager, 'getTenantAccessToken', async () => 'test-tenant-token');
  const ranges: Array<string | undefined> = [];
  t.mock.method(bot.client.httpInstance, 'request', async (request: HttpRequest) => {
    assert.equal(request.url, `${bot.client.domain}/open-apis/im/v1/messages/om_range/resources/file-key`);
    assert.equal(request.method, 'GET');
    assert.equal(request.responseType, 'stream');
    assert.deepEqual(request.params, { type: 'file' });
    assert.equal(request.headers?.Authorization, 'Bearer test-tenant-token');
    const range = request.headers?.Range as string | undefined;
    ranges.push(range);
    return respond(range);
  });
  return ranges;
}

test('an ordinary inbound file downloads once without Range', { timeout: 3000 }, async (t) => {
  const inboundDir = tempDir(t);
  const bot = new BotClient(botConfig(), 'feishu', { inboundDir });
  const ranges = mockResourceHttp(t, bot, () => ({
    headers: { 'content-type': 'application/pdf' },
    data: Readable.from([Buffer.from('ordinary file')]),
  }));
  const { receive } = await connect(t, bot);
  const message = await receive(event('om_range', 'file', { file_key: 'file-key' }));
  const dest = message.text.match(/^\[飞书文件\] (.*\.pdf)$/)?.[1];
  assert.ok(dest, message.text);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'ordinary file');
  assert.deepEqual(ranges, [undefined]);
  assert.deepEqual(fs.readdirSync(inboundDir), [path.basename(dest)]);
});

for (const streamBody of [true, false]) {
  test(`234037 with a ${streamBody ? 'stream' : 'plain object'} body downloads by Range and retries an interrupted chunk`,
    { timeout: 5000 }, async (t) => {
      const inboundDir = tempDir(t);
      const options = { inboundDir, inboundRangeChunkBytes: 4, maxInboundFileBytes: 11 };
      const bot = new BotClient(botConfig(), 'feishu', options);
      const bytes = Buffer.from('abcdefghijk');
      let interruption = true;
      let partialWritten = false;
      const ranges = mockResourceHttp(t, bot, (range) => {
        if (!range) throw resourceError(234037, 'Downloaded file size exceeds limit.', streamBody);
        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
        assert.ok(match);
        const start = Number(match[1]);
        const end = Math.min(Number(match[2]), bytes.length - 1);
        const headers = { 'Content-Range': `Bytes ${start}-${end}/${bytes.length}`, 'Content-Type': start === 0 ? 'video/mp4' : 'application/pdf' };
        if (start === 4 && interruption) {
          interruption = false;
          return { headers, data: Readable.from((async function* () {
            yield bytes.subarray(start, start + 2);
            const tmp = path.join(inboundDir, fs.readdirSync(inboundDir).find((name) => name.includes('.tmp-'))!);
            while (fs.statSync(tmp).size !== start + 2) await delay(5, undefined, { signal: t.signal });
            partialWritten = true;
            throw Object.assign(new Error('connection interrupted'), { code: 'ECONNRESET' });
          })()) };
        }
        return { headers, data: Readable.from([bytes.subarray(start, end + 1)]) };
      });
      const { receive } = await connect(t, bot);
      const message = await receive(event('om_range', 'file', { file_key: 'file-key' }));
      const dest = message.text.match(/^\[飞书文件\] (.*\.mp4)$/)?.[1];
      assert.ok(dest, message.text);
      assert.deepEqual(ranges, [undefined, 'bytes=0-3', 'bytes=4-7', 'bytes=4-7', 'bytes=8-10']);
      assert.equal(partialWritten, true);
      assert.deepEqual(fs.readFileSync(dest), bytes);
      assert.deepEqual(fs.readdirSync(inboundDir), [path.basename(dest)]);
    });
}

test('Range downloads reject files over FEISHU_MAX_INBOUND_FILE_BYTES and clean up', { timeout: 3000 }, async (t) => {
  const inboundDir = tempDir(t);
  const previous = process.env.FEISHU_MAX_INBOUND_FILE_BYTES;
  process.env.FEISHU_MAX_INBOUND_FILE_BYTES = '8';
  t.after(() => {
    if (previous === undefined) delete process.env.FEISHU_MAX_INBOUND_FILE_BYTES;
    else process.env.FEISHU_MAX_INBOUND_FILE_BYTES = previous;
  });
  const bot = new BotClient(botConfig(), 'feishu', { inboundDir });
  const ranges = mockResourceHttp(t, bot, (range) => {
    if (!range) throw resourceError(234037, 'Downloaded file size exceeds limit.');
    return { headers: { 'content-range': 'bytes 0-8/9' }, data: Readable.from([Buffer.alloc(9)]) };
  });
  const { receive } = await connect(t, bot);
  const message = await receive(event('om_range', 'file', { file_key: 'file-key' }));
  assert.match(message.text, /下载失败.*9 字节.*上限 8 字节/);
  assert.deepEqual(ranges, [undefined, 'bytes=0-16777215']);
  assert.deepEqual(fs.readdirSync(inboundDir), []);
});

test('invalid Range responses fail after the first chunk and leave no partial file', { timeout: 3000 }, async (t) => {
  for (const [contentRange, body, error] of [
    ['bytes 5-7/8', 'fgh', /Content-Range/],
    ['bytes 4-3/8', '', /Content-Range/],
    ['bytes 4-7/0', 'efgh', /Content-Range/],
    ['bytes 4-7/9', 'efgh', /Content-Range/],
    ['bytes 4-8/8', 'efghi', /Content-Range/],
    ['bytes 4-7/*', 'efgh', /Content-Range/],
    ['bytes 4-7/8', 'ef', /分片字节数不符.*预期 4.*实际 2/],
    ['bytes 4-7/8', 'efghi', /分片字节数不符.*预期 4.*实际 5/],
  ] as const) {
    await t.test(`${contentRange}, ${body.length} body bytes`, async (subtest) => {
      const inboundDir = tempDir(subtest);
      const options = { inboundDir, inboundRangeChunkBytes: 4 };
      const bot = new BotClient(botConfig(), 'feishu', options);
      const ranges = mockResourceHttp(subtest, bot, (range) => {
        if (!range) throw resourceError(234037, 'Downloaded file size exceeds limit.');
        if (range === 'bytes=0-3') {
          return { headers: { 'content-range': 'bytes 0-3/8' }, data: Readable.from([Buffer.from('abcd')]) };
        }
        return { headers: { 'content-range': contentRange }, data: Readable.from([Buffer.from(body)]) };
      });
      const { receive } = await connect(subtest, bot);
      const message = await receive(event('om_range', 'file', { file_key: 'file-key' }));
      assert.match(message.text, /下载失败/);
      assert.match(message.text, error);
      assert.deepEqual(ranges, [undefined, 'bytes=0-3', 'bytes=4-7']);
      assert.deepEqual(fs.readdirSync(inboundDir), []);
    });
  }
});

test('inbound WS events download each type and combine post text with media paths', { timeout: 3000 }, async (t) => {
  const inboundDir = tempDir(t);
  const bot = new BotClient(botConfig(), 'feishu', { inboundDir });
  const resources: ResourceRequest[] = [];
  t.mock.method(bot.client.im.v1.messageResource, 'get', async (request: ResourceRequest) => {
    resources.push(request);
    switch (request.path.file_key) {
      case 'image-key':
        return downloadResponse('jpeg', 'Image/JPEG; charset=binary');
      case 'video-key':
        return { headers: {}, getReadableStream: () => Readable.from([Buffer.from('0000ftypisom')]) };
      case 'audio-key':
        return downloadResponse('audio', 'audio/ogg');
      default:
        return downloadResponse('document', 'application/pdf');
    }
  });
  const { receive } = await connect(t, bot);
  const image = await receive(event('om_img', 'image', { image_key: 'image-key' }));
  assert.match(image.text, /^\[飞书图片\] \/.*\.jpg$/);
  const video = await receive(event('om_vid', 'media', { file_key: 'video-key', duration: 15000 }));
  assert.match(video.text, /^\[飞书视频\] \/.*\.mp4 \(15秒\)$/);
  const audio = await receive(event('om_aud', 'audio', { file_key: 'audio-key', duration: 2000 }));
  assert.match(audio.text, /^\[飞书语音\] \/.*\.ogg \(2秒\)$/);
  const file = await receive(event('om_file', 'file', { file_key: 'file-key', file_name: 'notes.txt' }));
  assert.match(file.text, /^\[飞书文件\] \/.*\.txt \(notes\.txt\)$/);
  const post = await receive(event('om_post', 'post', {
    zh_cn: { title: '标题', content: [[
      { tag: 'text', text: '说明' }, { tag: 'img', image_key: 'image-key' },
      { tag: 'media', file_key: 'video-key', file_name: 'demo.mp4', duration: 15000 },
      { tag: 'img', image_key: 'image-key' },
    ]] },
  }));
  assert.match(post.text, /^标题\n说明\n\n\[飞书图片\] \/.*\.jpg\n\n\[飞书视频\] \/.*\.mp4 \(demo\.mp4, 15秒\)$/);
  assert.deepEqual(resources.map(({ path, params }) => [path.message_id, path.file_key, params.type]), [
    ['om_img', 'image-key', 'image'], ['om_vid', 'video-key', 'file'], ['om_aud', 'audio-key', 'file'],
    ['om_file', 'file-key', 'file'], ['om_post', 'image-key', 'image'], ['om_post', 'video-key', 'file'],
  ]);
  assert.equal(fs.readdirSync(inboundDir).length, 6);
});

test('two bots share an atomic download and reuse its nonempty file after ACK', { timeout: 3000 }, async (t) => {
  const inboundDir = tempDir(t);
  const agy = new BotClient(botConfig(), 'feishu', { inboundDir });
  const codex = new BotClient(botConfig('codex'), 'feishu', { inboundDir });
  let releaseDownload!: () => void;
  const pendingWrite = new Promise<void>((resolve) => { releaseDownload = resolve; });
  let wroteTemporary!: () => void;
  const temporaryReady = new Promise<void>((resolve) => { wroteTemporary = resolve; });
  const first = t.mock.method(agy.client.im.v1.messageResource, 'get', async () => ({
    headers: { 'content-type': 'video/mp4' },
    async writeFile(dest: string) {
      await fs.promises.writeFile(dest, 'demo');
      wroteTemporary();
      await pendingWrite;
    },
  }));
  const second = t.mock.method(codex.client.im.v1.messageResource, 'get', async () => {
    assert.fail('the second bot must reuse the resource');
  });
  const agySocket = await connect(t, agy);
  const codexSocket = await connect(t, codex);
  const data = event('om_shared', 'media', { file_key: 'vid', file_name: '../../etc\\passwd\u0000' });
  const firstMessage = agySocket.waitForMessage('om_shared');
  const secondMessage = codexSocket.waitForMessage('om_shared');
  try {
    await agySocket.dispatch(data);
    await temporaryReady;
    assert.match(fs.readdirSync(inboundDir).join(), /\.mp4\.tmp-/);
    await codexSocket.dispatch(data);
  } finally {
    releaseDownload();
  }
  const [a, b] = await Promise.all([firstMessage, secondMessage]);
  const downloaded = a.text.match(/^\[飞书视频\] (.*\.mp4) \((.*)\)$/);
  assert.ok(downloaded);
  assert.equal(path.dirname(downloaded[1]), inboundDir);
  assert.doesNotMatch(downloaded[2], /[\/\\\u0000]|\.\./);
  assert.equal(fs.readFileSync(downloaded[1], 'utf8'), 'demo');
  assert.deepEqual(fs.readdirSync(inboundDir), [path.basename(downloaded[1])]);
  assert.equal(b.text, a.text);
  assert.equal((await codexSocket.receive(data)).text, a.text);
  assert.equal(first.mock.callCount(), 1);
  assert.equal(second.mock.callCount(), 0);
});

test('inbound skips bot events and passes through download errors without leaving partial files', { timeout: 3000 }, async (t) => {
  const inboundDir = tempDir(t);
  const bot = new BotClient(botConfig(), 'feishu', { inboundDir });
  const download = t.mock.method(bot.client.im.v1.messageResource, 'get', async ({ path }: ResourceRequest) => {
    if (path.file_key === 'forbidden') {
      throw Object.assign(new Error('Request failed with status code 403'), {
        response: { status: 403, data: Readable.from([JSON.stringify({ code: 99991672, msg: 'no permission' })]) },
      });
    }
    return {
      ...downloadResponse('partial'),
      async writeFile(dest: string) {
        await fs.promises.writeFile(dest, 'partial');
        throw new Error('stream interrupted');
      },
    };
  });
  const { receive } = await connect(t, bot);
  const own = event('om_self', 'media', { file_key: 'bot-video' });
  own.sender.sender_id.open_id = bot.openId!;
  assert.equal((await receive(own)).text, '');
  const otherBot = event('om_bot', 'image', { image_key: 'bot-image' });
  otherBot.sender.sender_type = 'app';
  assert.equal((await receive(otherBot)).text, '');
  assert.equal(download.mock.callCount(), 0);
  const forbidden = await receive(event('om_denied', 'file', { file_key: 'forbidden', file_name: 'report.pdf' }));
  assert.equal(forbidden.text, '[飞书文件下载失败: report.pdf (缺少飞书应用权限 (code=99991672): no permission)]');
  assert.equal(download.mock.callCount(), 1);
  const interrupted = await receive(event('om_bad', 'image', { image_key: 'broken' }));
  assert.equal(interrupted.text, '[飞书图片下载失败: broken (stream interrupted)]');
  assert.deepEqual(fs.readdirSync(inboundDir), []);
});

test('inbound cleanup removes old files and leaves active writes alone', { timeout: 3000 }, async (t) => {
  const inboundDir = tempDir(t);
  const oldFile = path.join(inboundDir, 'old.bin');
  const activeWrite = path.join(inboundDir, 'active.bin.tmp-123-0123456789ab');
  const freshFile = path.join(inboundDir, 'fresh.bin');
  const old = new Date(Date.now() - 73 * 60 * 60 * 1000);
  for (const file of [oldFile, activeWrite, freshFile]) fs.writeFileSync(file, 'data');
  fs.utimesSync(oldFile, old, old);
  fs.utimesSync(activeWrite, old, old);
  const bot = new BotClient(botConfig(), 'feishu', { inboundDir });
  const { receive } = await connect(t, bot);
  await receive(event('om_cleanup', 'text', { text: 'ping' }));
  while (fs.existsSync(oldFile)) await delay(10, undefined, { signal: t.signal });
  assert.equal(fs.existsSync(activeWrite), true);
  assert.equal(fs.existsSync(freshFile), true);
  fs.utimesSync(freshFile, old, old);
  const secondBot = new BotClient(botConfig('codex'), 'feishu', { inboundDir });
  const secondSocket = await connect(t, secondBot);
  const readDir = t.mock.method(fs.promises, 'readdir');
  await secondSocket.receive(event('om_throttled', 'text', { text: 'ping' }));
  assert.equal(readDir.mock.callCount(), 0);
});

function groupBot(t: TestContext) {
  const bot = new BotClient(botConfig(), 'feishu', { inboundDir: tempDir(t) });
  const downloads: string[] = [];
  t.mock.method(bot.client.im.v1.messageResource, 'get', async ({ path }: ResourceRequest) => {
    downloads.push(path.message_id);
    return downloadResponse(path.file_key, 'image/png');
  });
  t.mock.method(bot.client.im.v1.chatMembers, 'get', async () => ({ data: { items: [] } }));
  return { bot, downloads };
}

function historyImage(id: string, sender = 'ou_user', time = Date.now()) {
  return {
    message_id: id, msg_type: 'image', create_time: String(time),
    sender: { id: sender, sender_type: 'user' },
    body: { content: JSON.stringify({ image_key: id }) },
  };
}

test('an @ alone on a quoted picture creates a nonempty prompt and takes precedence over history', async (t) => {
  const { bot, downloads } = groupBot(t);
  const get = t.mock.method(bot.client.im.v1.message, 'get', async () => ({ data: { items: [historyImage('parent')] } }));
  const list = t.mock.method(bot.client.im.v1.message, 'list', async () => ({ data: { items: [] } }));
  const { receive } = await connect(t, bot);
  const msg = await receive(mention('reply', '', 'parent'));
  assert.equal(msg.mentionedSelf, true);
  assert.deepEqual(get.mock.calls[0]?.arguments[0], { path: { message_id: 'parent' } });
  assert.deepEqual(downloads, ['parent']);
  assert.match(msg.text, /^\[引用消息\]\n\[飞书图片\] \/.*\.png$/);
  assert.equal(list.mock.callCount(), 0);
});

test('quoted text is bounded, slash commands bypass context and unavailable parents preserve the question', async (t) => {
  const { bot } = groupBot(t);
  const get = t.mock.method(bot.client.im.v1.message, 'get', async ({ path }: { path: { message_id: string } }) => {
    if (path.message_id === 'missing') throw new Error('not found');
    return { data: { items: [{ deleted: path.message_id === 'deleted', body: { content: JSON.stringify({ text: '文'.repeat(1600) }) } }] } };
  });
  const list = t.mock.method(bot.client.im.v1.message, 'list', async () => ({ data: { items: [] } }));
  const { receive } = await connect(t, bot);
  assert.equal((await receive(mention('cmd', '/status', 'p'))).text, '/status');
  assert.equal(get.mock.callCount(), 0);
  assert.equal(list.mock.callCount(), 0);
  assert.equal((await receive(mention('a', '请总结', 'p'))).text, '[引用消息]\n' + '文'.repeat(1500) + '\n\n请总结');
  for (const id of ['missing', 'deleted']) assert.equal((await receive(mention(id + '-reply', '问题', id))).text, '问题');
});

test('unmentioned group images are downloaded once in creation order for the same sender and chat', async (t) => {
  const { bot, downloads } = groupBot(t);
  const list = t.mock.method(bot.client.im.v1.message, 'list', async () => ({
    data: { items: [historyImage('second'), historyImage('first')] },
  }));
  const { receive } = await connect(t, bot);
  const now = Date.now();
  await receive(groupEvent('second', 'image', { image_key: 'b' }, 'ou_user', now - 1000));
  await receive(groupEvent('first', 'image', { image_key: 'a' }, 'ou_user', now - 240_000));
  await receive(groupEvent('expired', 'image', { image_key: 'old' }, 'ou_user', now - 301_000));
  await receive(groupEvent('other', 'image', { image_key: 'other' }, 'ou_other'));
  const elsewhere = groupEvent('elsewhere', 'image', { image_key: 'elsewhere' });
  elsewhere.message.chat_id = 'oc_elsewhere';
  await receive(elsewhere);
  assert.deepEqual(downloads, []);
  const msg = await receive(mention('question', '比较一下'));
  assert.deepEqual(downloads, ['first', 'second']);
  assert.equal(list.mock.callCount(), 0);
  assert.match(msg.text, /^\[同发送人前序附件\]\n\[飞书图片\] .*\.png\n+\[飞书图片\] .*\.png\n+比较一下$/);
  assert.equal((await receive(mention('next', '继续'))).text, '继续');
  assert.equal(list.mock.callCount(), 1);
  assert.deepEqual(downloads, ['first', 'second']);
});

test('only the newest five images are kept and equal timestamps preserve arrival order', async (t) => {
  const { bot, downloads } = groupBot(t);
  t.mock.method(bot.client.im.v1.message, 'list', async () => ({ data: { items: [] } }));
  const { receive } = await connect(t, bot);
  const now = Date.now();
  for (const id of ['1', '2', '3', '4', '5', '6']) {
    await receive(groupEvent(id, 'image', { image_key: id }, 'ou_user', now));
  }
  await receive(mention('question', '看图'));
  assert.deepEqual(downloads, ['2', '3', '4', '5', '6']);
  assert.equal((await receive(mention('next', '继续'))).text, '继续');
});

test('a mentioned post downloads its own picture without looking up history', async (t) => {
  const { bot, downloads } = groupBot(t);
  const list = t.mock.method(bot.client.im.v1.message, 'list', async () => ({ data: { items: [] } }));
  const { receive } = await connect(t, bot);
  const post = groupEvent('post', 'post', { content: [[{ tag: 'img', image_key: 'pic' }]] });
  post.message.mentions = mention('post', '').message.mentions;
  assert.match((await receive(post)).text, /^\[飞书图片\]/);
  assert.deepEqual(downloads, ['post']);
  assert.equal(list.mock.callCount(), 0);
});

test('history starts before the mention and stops at the first different sender', async (t) => {
  const { bot, downloads } = groupBot(t);
  const items = [
    historyImage('newer'), { message_id: 'question' }, historyImage('b'), historyImage('a'),
    historyImage('other', 'ou_other'), historyImage('older'),
  ];
  const list = t.mock.method(bot.client.im.v1.message, 'list', async () => ({ data: { items } }));
  const { receive } = await connect(t, bot);
  const msg = await receive(mention('question', '看图'));
  assert.deepEqual(list.mock.calls[0]?.arguments[0], {
    params: { container_id_type: 'chat', container_id: 'oc_group', page_size: 10, sort_type: 'ByCreateTimeDesc' },
  });
  assert.deepEqual(downloads, ['a', 'b']);
  assert.match(msg.text, /^\[同发送人前序附件\]/);
  assert.match(msg.text, /看图$/);
});

test('history without the current message respects the three minute window and text boundaries', async (t) => {
  const { bot, downloads } = groupBot(t);
  const items = [historyImage('fresh'), historyImage('old', 'ou_user', Date.now() - 181_000)];
  t.mock.method(bot.client.im.v1.message, 'list', async () => ({ data: { items } }));
  const { receive } = await connect(t, bot);
  await receive(mention('question', '看图'));
  items.unshift({ ...historyImage('text'), msg_type: 'text' }, historyImage('behind-text'));
  assert.equal((await receive(mention('next', '继续'))).text, '继续');
  assert.deepEqual(downloads, ['fresh']);
});

test('history permission errors warn once and cool down without dropping questions', async (t) => {
  const { bot } = groupBot(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const list = t.mock.method(bot.client.im.v1.message, 'list', async () => {
    throw resourceError(99991672, 'no permission', false);
  });
  list.mock.mockImplementationOnce(async () => ({ code: 230027 }));
  const { receive } = await connect(t, bot);
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal((await receive(mention('first', '问题一'))).text, '问题一');
  assert.equal((await receive(mention('second', '问题二'))).text, '问题二');
  assert.equal(list.mock.callCount(), 1);
  assert.equal(warn.mock.callCount(), 1);
  now += 300_001;
  await receive(mention('third', '问题三'));
  await receive(mention('fourth', '问题四'));
  assert.equal(list.mock.callCount(), 2);
  assert.equal(warn.mock.callCount(), 2);
});

test('group names are cached per chat, including failures, and private messages skip lookup', async (t) => {
  const bot = new BotClient(botConfig(), 'feishu', { inboundDir: tempDir(t) });
  const members = t.mock.method(bot.client.im.v1.chatMembers, 'get', async ({ path }: { path: { chat_id: string } }) => {
    if (path.chat_id === 'oc_denied') throw resourceError(99991672, 'no permission', false);
    return { data: { items: [{ member_id: 'ou_111111', name: '徐立立' }, { member_id: 'ou_222222', name: '晓秋' }] } };
  });
  const { receive } = await connect(t, bot);
  assert.equal((await receive(event('dm', 'text', { text: '你好' }))).senderDisplayName, undefined);
  assert.equal(members.mock.callCount(), 0);
  for (const [id, name] of [['ou_111111', '徐立立'], ['ou_222222', '晓秋']]) {
    assert.equal((await receive(groupEvent(id, 'text', { text: '你好' }, id))).senderDisplayName, name);
  }
  assert.deepEqual(members.mock.calls[0]?.arguments[0], {
    path: { chat_id: 'oc_group' }, params: { member_id_type: 'open_id', page_size: 100 },
  });
  assert.equal(members.mock.callCount(), 1);
  for (const id of ['ou_111111', 'ou_222222']) {
    const denied = groupEvent('denied-' + id, 'text', { text: '你好' }, id);
    denied.message.chat_id = 'oc_denied';
    assert.equal((await receive(denied)).senderDisplayName, '群成员(' + id.slice(-6) + ')');
  }
  assert.equal(members.mock.callCount(), 2);
});

test('a group video reaches the Antigravity prompt only when the sender mentions the bot', { timeout: 3000 }, async (t) => {
  const dir = tempDir(t);
  const config: AppConfig = {
    feishuEnabled: true, telegramEnabled: false, dingtalkEnabled: false, weixinEnabled: false, wecomEnabled: false,
    agyBot: botConfig(), codexBot: botConfig('codex'), feishuDomain: 'feishu',
    defaultCwd: dir, stateFile: path.join(dir, 'state.json'), groupName: 'Test Group',
    allowedChatIds: new Set(), allowedUserUnionIds: new Set(), blockedPathPatterns: [],
    agyBin: 'agy', agyMode: 'auto', agySkipPermissions: true, acpxBin: 'acpx',
    codexPermissions: 'approve-all', sessionScope: 'chat', taskTimeoutSec: 10, idleTimeoutSec: 10, maxBotHops: 2,
  };
  const agy = new BotClient(config.agyBot, 'feishu', { inboundDir: path.join(dir, 'inbound') });
  const codex = new BotClient(config.codexBot, 'feishu');
  const download = t.mock.method(agy.client.im.v1.messageResource, 'get', async () => downloadResponse('video', 'video/mp4'));
  t.mock.method(agy.client.im.v1.chatMembers, 'get', async () => ({ data: { items: [] } }));
  const list = t.mock.method(agy.client.im.v1.message, 'list', async () => ({ data: { items: [] } }));
  t.mock.method(agy, 'addReaction', async () => undefined);
  t.mock.method(agy, 'sendMarkdownCard', async () => []);
  const stateStore = new StateStore(config.stateFile, dir);
  let capturePrompt!: (prompt: string) => void;
  const promptReceived = new Promise<string>((resolve) => { capturePrompt = resolve; });
  const run = t.mock.fn(async (input: Parameters<typeof buildAgyPrompt>[0]) => {
    capturePrompt(buildAgyPrompt(input, config));
    return { replyText: '已看到视频。' };
  });
  const orchestrator = new Orchestrator({ config, stateStore, agyBot: agy, codexBot: codex, agyRunner: { run } });
  const { receive } = await connect(t, agy, (msg) => orchestrator.handleIncomingMessage(msg));

  const video = await receive(groupEvent('om_group_video', 'media', { file_key: 'video', file_name: 'demo.mp4', duration: 15000 }));
  assert.equal(video.mentionedSelf, false);
  assert.equal(run.mock.callCount(), 0);
  assert.equal(download.mock.callCount(), 0);
  assert.equal(video.text, '');

  await receive(mention('om_mention', '看一下上面视频'));
  const prompt = await promptReceived;
  assert.equal(download.mock.callCount(), 1);
  assert.equal(list.mock.callCount(), 0);
  assert.match(prompt, /\[同发送人前序附件\]\n\[飞书视频\] \/.*\.mp4 \(demo\.mp4, 15秒\)/);
  assert.match(prompt, /看一下上面视频/);
  assert.match(prompt, /\[SEND_FILE:\/绝对路径\/文件名\].*\.mp4 视频和音频/);
  while (!stateStore.getSession('oc_group').recentMessages.some((message) => message.senderRole === 'agy')) {
    await delay(10, undefined, { signal: t.signal });
  }
  await stateStore.save();
});

type FileUpload = NonNullable<Parameters<BotClient['client']['im']['v1']['file']['create']>[0]>['data'];
type ImageUpload = NonNullable<Parameters<BotClient['client']['im']['v1']['image']['create']>[0]>['data'];
type MessageCreate = NonNullable<Parameters<BotClient['client']['im']['v1']['message']['create']>[0]>['data'];

function mockUploads(t: TestContext, bot: BotClient, failMessages: string[] = []) {
  const calls: object[] = [];
  const coverPaths: string[] = [];
  t.mock.method(bot.client.im.v1.image, 'create', async ({ data }: { data: ImageUpload }) => {
    assert.ok(data.image instanceof fs.ReadStream);
    assert.ok((await buffer(data.image)).length > 0);
    coverPaths.push(String(data.image.path));
    calls.push({ imageType: data.image_type });
    return { image_key: 'img_key' };
  });
  t.mock.method(bot.client.im.v1.file, 'create', async ({ data }: { data: FileUpload }) => {
    const { file, ...fields } = data;
    assert.ok(file instanceof fs.ReadStream);
    assert.ok((await buffer(file)).length > 0);
    calls.push(fields);
    return { file_key: data.file_type + '_key' };
  });
  t.mock.method(bot.client.im.v1.message, 'create', async ({ data }: { data: MessageCreate }) => {
    calls.push({ type: data.msg_type, content: JSON.parse(data.content) });
    if (failMessages.includes(data.msg_type)) return { code: 230055, msg: 'mismatch' };
    return { code: 0, data: { message_id: 'om_sent' } };
  });
  return { calls, coverPaths };
}

function fixture(dir: string, fileName: string): string {
  const result = path.join(dir, fileName);
  fs.writeFileSync(result, 'fixture bytes');
  return result;
}

test('MP4 and Opus send as native media and audio with positive integer durations', async (t) => {
  const dir = tempDir(t);
  const cover = fixture(dir, 'cover.jpg');
  const bot = new BotClient(botConfig(), 'feishu', {
    extractVideoCoverAndDuration: async () => ({
      coverPath: cover, durationMs: 15000, cleanup: () => fs.promises.unlink(cover),
    }),
    probeAudioDurationMs: async () => 2000,
  });
  const { calls } = mockUploads(t, bot);
  assert.deepEqual(await bot.sendLocalFile('oc_group', fixture(dir, 'demo.mp4')), { ok: true, messageId: 'om_sent' });
  assert.deepEqual(await bot.sendLocalFile('oc_group', fixture(dir, 'voice.opus')), { ok: true, messageId: 'om_sent' });
  assert.deepEqual(calls, [
    { imageType: 'message' },
    { file_type: 'mp4', file_name: 'demo.mp4', duration: 15000 },
    { type: 'media', content: { file_key: 'mp4_key', image_key: 'img_key' } },
    { file_type: 'opus', file_name: 'voice.opus', duration: 2000 },
    { type: 'audio', content: { file_key: 'opus_key' } },
  ]);
  assert.equal(fs.existsSync(cover), false);
});

test('MP4 without a cover and ordinary files choose matching file upload types', async (t) => {
  const dir = tempDir(t);
  const bot = new BotClient(botConfig(), 'feishu', { extractVideoCoverAndDuration: async () => ({}) });
  const { calls } = mockUploads(t, bot);
  for (const name of ['demo.mp4', 'report.pdf', 'notes.txt']) {
    assert.equal((await bot.sendLocalFile('oc_group', fixture(dir, name))).ok, true);
  }
  assert.deepEqual(calls, [
    { file_type: 'stream', file_name: 'demo.mp4' }, { type: 'file', content: { file_key: 'stream_key' } },
    { file_type: 'pdf', file_name: 'report.pdf' }, { type: 'file', content: { file_key: 'pdf_key' } },
    { file_type: 'stream', file_name: 'notes.txt' }, { type: 'file', content: { file_key: 'stream_key' } },
  ]);
});

test('failed native sends fall back to stream files and omit invalid durations', async (t) => {
  const dir = tempDir(t);
  const cover = fixture(dir, 'cover.jpg');
  const bot = new BotClient(botConfig(), 'feishu', {
    extractVideoCoverAndDuration: async () => ({
      coverPath: cover, durationMs: NaN, cleanup: () => fs.promises.unlink(cover),
    }),
    probeAudioDurationMs: async () => 1.5,
  });
  const { calls } = mockUploads(t, bot, ['media', 'audio']);
  assert.equal((await bot.sendLocalFile('oc_group', fixture(dir, 'demo.mp4'))).ok, true);
  assert.equal((await bot.sendLocalFile('oc_group', fixture(dir, 'voice.opus'))).ok, true);
  assert.deepEqual(calls, [
    { imageType: 'message' },
    { file_type: 'mp4', file_name: 'demo.mp4' }, { type: 'media', content: { file_key: 'mp4_key', image_key: 'img_key' } },
    { file_type: 'stream', file_name: 'demo.mp4' }, { type: 'file', content: { file_key: 'stream_key' } },
    { file_type: 'opus', file_name: 'voice.opus' }, { type: 'audio', content: { file_key: 'opus_key' } },
    { file_type: 'stream', file_name: 'voice.opus' }, { type: 'file', content: { file_key: 'stream_key' } },
  ]);
  assert.equal(fs.existsSync(cover), false);
});

test('sendLocalFile explains a 230055 error when the final file send also fails', async (t) => {
  const bot = new BotClient(botConfig(), 'feishu');
  mockUploads(t, bot, ['file']);
  const sent = await bot.sendLocalFile('oc_group', fixture(tempDir(t), 'report.pdf'));
  assert.equal(sent.ok, false);
  assert.match(sent.error ?? '', /飞书上传文件类型与消息类型不匹配 \(code=230055\)/);
});

test('the default ffmpeg extractor cleans its cover after upload and on extraction failure', async (t) => {
  const dir = tempDir(t);
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  const probe = path.join(binDir, 'ffprobe');
  const ffmpeg = path.join(binDir, 'ffmpeg');
  const previousPath = process.env.PATH;
  const previousTmpDir = process.env.TMPDIR;
  process.env.PATH = binDir;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousTmpDir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTmpDir;
  });
  fs.writeFileSync(probe, '#!/bin/sh\nprintf "2.25\\n"\n', { mode: 0o700 });
  fs.writeFileSync(ffmpeg, '#!/bin/sh\nfor cover do :; done\nprintf cover > "$cover"\n', { mode: 0o700 });
  const bot = new BotClient(botConfig(), 'feishu');
  const { calls, coverPaths } = mockUploads(t, bot);
  const clip = fixture(dir, 'demo.mp4');
  assert.equal((await bot.sendLocalFile('oc_group', clip)).ok, true);
  assert.equal(coverPaths.length, 1);
  assert.equal(path.extname(coverPaths[0]), '.jpg');
  assert.equal(fs.existsSync(coverPaths[0]), false);
  assert.deepEqual(calls[1], { file_type: 'mp4', file_name: 'demo.mp4', duration: 2250 });

  fs.appendFileSync(ffmpeg, 'exit 1\n');
  assert.equal((await bot.sendLocalFile('oc_group', clip)).ok, true);
  assert.deepEqual(calls.slice(-2), [
    { file_type: 'stream', file_name: 'demo.mp4' }, { type: 'file', content: { file_key: 'stream_key' } },
  ]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['bin', 'demo.mp4']);
});
