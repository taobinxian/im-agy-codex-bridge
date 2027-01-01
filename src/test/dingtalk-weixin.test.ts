import assert from 'node:assert/strict';
import { createDecipheriv, createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream';
import type { BotMessenger, ChannelKind, IncomingMessage } from '../channels/types.js';
import { loadConfig, type BotId, type WeixinBotConfig } from '../config.js';
import { DingTalkTokenCache, downloadDingTalkRobotFile, sendSessionWebhookMarkdown } from '../dingtalk/api.js';
import {
  createDingTalkAgentMessenger, DingTalkBotClient, normalizeDingTalkRobotMessage, type DingTalkRobotPayload,
} from '../dingtalk/bot-client.js';
import { extractAtUserDirectives, formatPlainAtMentions, validateSendableFilePath } from '../mentions.js';
import { Orchestrator } from '../orchestrator.js';
import { APPEND_ONLY_INITIAL_PROGRESS } from '../progress.js';
import { buildAgyPrompt } from '../runners/agy-runner.js';
import { buildCodexPrompt } from '../runners/codex-runner.js';
import { runWeixinLogin } from '../scripts/weixin-login.js';
import { StateStore } from '../state.js';
import { getWeixinUpdates, parseWeixinApiJson, type WeixinMessage } from '../weixin/api.js';
import { createWeixinAgentMessenger, normalizeWeixinMessage, WeixinBotClient } from '../weixin/bot-client.js';
import { aesEcbPaddedSize, encryptAesEcb } from '../weixin/cdn.js';
import { formatWeixinText } from '../weixin/format.js';

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-channel-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function configEnv(t: TestContext, overrides: Record<string, string> = {}) {
  const names = Object.keys(process.env).filter((key) => /^(AGY_FEISHU_|CODEX_FEISHU_|TELEGRAM_|DINGTALK_|WEIXIN_|WECOM_)/.test(key));
  const dir = tempDir(t);
  const vars: Record<string, string> = {
    WEIXIN_CREDENTIAL_FILE: path.join(dir, 'agy.json'),
    WEIXIN_CODEX_CREDENTIAL_FILE: path.join(dir, 'codex.json'),
    ...overrides,
  };
  const keys = new Set([...names, ...Object.keys(vars)]);
  const previous = [...keys].map((key) => [key, process.env[key]] as const);
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, vars);
  t.after(() => previous.forEach(([key, value]) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }));
  return dir;
}

const loadTestConfig = (requireChannel: 'any' | 'dingtalk' | 'weixin' = 'any') =>
  loadConfig({ envFile: '/nonexistent/.env', requireChannel });

test('loadConfig accepts either DingTalk bot alone or both with distinct credentials', (t) => {
  configEnv(t, {
    DINGTALK_AGY_CLIENT_ID: 'app-agy', DINGTALK_AGY_CLIENT_SECRET: 'agy-test-secret',
    DINGTALK_CODEX_CLIENT_ID: '', DINGTALK_CODEX_CLIENT_SECRET: '',
    DINGTALK_AGY_BOT_NAME: '  Planner  ', DINGTALK_CODEX_BOT_NAME: '  Engineer  ',
  });
  const load = () => loadTestConfig('dingtalk');
  const agyOnly = load();
  assert.equal(agyOnly.dingtalkEnabled, true);
  assert.equal(agyOnly.feishuEnabled, false);
  assert.equal(agyOnly.telegramEnabled, false);
  assert.equal(agyOnly.weixinEnabled, false);
  assert.equal(agyOnly.dingtalk?.agyBot?.robotCode, 'app-agy');
  assert.equal(agyOnly.dingtalk?.codexBot, undefined);
  assert.equal(agyOnly.dingtalk?.cardContentKey, 'content');
  assert.equal(agyOnly.dingtalk?.singleBotMode, true);
  assert.equal(agyOnly.dingtalk?.defaultBotId, 'agy');
  assert.equal(agyOnly.dingtalk?.agyBotName, 'Planner');
  assert.equal(agyOnly.dingtalk?.codexBotName, 'Engineer');

  process.env.DINGTALK_CODEX_CLIENT_ID = 'app-codex';
  process.env.DINGTALK_CODEX_CLIENT_SECRET = 'codex-test-secret';
  const dual = load().dingtalk;
  assert.equal(dual?.singleBotMode, false);
  assert.equal(dual?.defaultBotId, 'agy');
  assert.equal(dual?.agyBot?.name, 'Planner');
  assert.equal(dual?.codexBot?.name, 'Engineer');

  process.env.DINGTALK_CODEX_CLIENT_ID = 'app-agy';
  assert.throws(load, /DINGTALK_AGY_CLIENT_ID and DINGTALK_CODEX_CLIENT_ID must be distinct/);
  process.env.DINGTALK_CODEX_CLIENT_ID = 'app-codex';
  delete process.env.DINGTALK_AGY_CLIENT_ID;
  delete process.env.DINGTALK_AGY_CLIENT_SECRET;
  const codexOnly = load().dingtalk;
  assert.equal(codexOnly?.agyBot, undefined);
  assert.equal(codexOnly?.codexBot?.robotCode, 'app-codex');
  assert.equal(codexOnly?.singleBotMode, true);
  assert.equal(codexOnly?.defaultBotId, 'codex');
  assert.equal(codexOnly?.agyBotName, 'Planner');
});

test('loadConfig disables DingTalk without credentials and rejects incomplete credential pairs', (t) => {
  configEnv(t, {
    DINGTALK_AGY_CLIENT_ID: '', DINGTALK_AGY_CLIENT_SECRET: '',
    DINGTALK_CODEX_CLIENT_ID: '', DINGTALK_CODEX_CLIENT_SECRET: '',
  });
  assert.equal(loadConfig({ envFile: '/nonexistent/.env', requireBothApps: false }).dingtalk, undefined);
  const load = () => loadTestConfig('dingtalk');
  assert.throws(load, /DINGTALK_AGY_CLIENT_ID.*or.*DINGTALK_CODEX_CLIENT_ID.*or both/);
  for (const bot of ['AGY', 'CODEX']) {
    const id = `DINGTALK_${bot}_CLIENT_ID`;
    const secret = `DINGTALK_${bot}_CLIENT_SECRET`;
    process.env[id] = 'app-test';
    assert.throws(load, new RegExp(`Incomplete DingTalk.*missing ${secret}\\.`));
    delete process.env[id];
    process.env[secret] = 'test-secret';
    assert.throws(load, new RegExp(`Incomplete DingTalk.*missing ${id}\\.`));
    delete process.env[secret];
  }
});

test('attachment validation blocks WeChat credentials, cursors and OpenClaw WeChat data', (t) => {
  const dir = tempDir(t);
  for (const name of [
    'weixin-bot.json', 'weixin-codex-bot.json', 'weixin-sync-buf.json',
    'weixin-codex-sync-buf.json', '.openclaw/openclaw-weixin/accounts/example.json',
  ]) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    assert.deepEqual(validateSendableFilePath(file).ok, false, name);
  }
  const alias = path.join(dir, 'attachment.json');
  fs.symlinkSync(path.join(dir, 'weixin-bot.json'), alias);
  assert.equal(validateSendableFilePath(alias).ok, false);
  const file = path.join(dir, 'large.dat');
  fs.closeSync(fs.openSync(file, 'w'));
  assert.match((validateSendableFilePath(file) as { reason: string }).reason, /空文件无法上传/);
  fs.truncateSync(file, 21 * 1024 * 1024);
  assert.equal(validateSendableFilePath(file).ok, true);
  assert.match((validateSendableFilePath(file, [], 20 * 1024 * 1024) as { reason: string }).reason, /文件超过 20MB 上限/);
});

test('loadConfig accepts standalone WeChat, requires an opt-in token, and honors disable and overrides', (t) => {
  const dir = configEnv(t, { WEIXIN_ENABLED: 'true', WEIXIN_BOT_TOKEN: '', WEIXIN_CODEX_BOT_TOKEN: '', WEIXIN_BASE_URL: '' });
  assert.throws(() => loadTestConfig(), /WEIXIN_ENABLED.*npm run weixin-login/);
  process.env.WEIXIN_BOT_TOKEN = 'env-token';
  let cfg = loadTestConfig('weixin');
  assert.equal(cfg.weixinEnabled, true);
  assert.equal(cfg.weixin?.singleBotMode, true);
  assert.equal(cfg.weixin?.agyBot.baseUrl, 'https://ilinkai.weixin.qq.com');
  assert.equal(cfg.weixin?.agyBot.cdnBaseUrl, 'https://novac2c.cdn.weixin.qq.com/c2c');

  fs.writeFileSync(path.join(dir, 'agy.json'), JSON.stringify({
    botToken: 'file-token', accountId: 'agy-account', userId: 'user-id', baseUrl: 'https://paired.example',
  }));
  fs.writeFileSync(path.join(dir, 'codex.json'), JSON.stringify({ botToken: 'secondary-token', baseUrl: 'https://codex.example' }));
  assert.equal(validateSendableFilePath(path.join(dir, 'agy.json'), cfg.blockedPathPatterns).ok, false);
  cfg = loadTestConfig();
  assert.equal(cfg.weixin?.agyBot.token, 'env-token');
  assert.equal(cfg.weixin?.agyBot.baseUrl, 'https://paired.example');
  assert.equal(cfg.weixin?.agyBot.accountId, 'agy-account');
  assert.equal(cfg.weixin?.agyBot.userId, 'user-id');
  assert.equal(cfg.weixin?.codexBot?.baseUrl, 'https://codex.example');
  assert.equal(cfg.weixin?.singleBotMode, false);

  delete process.env.WEIXIN_BOT_TOKEN;
  delete process.env.WEIXIN_ENABLED;
  process.env.WEIXIN_BASE_URL = 'https://override.example';
  cfg = loadTestConfig();
  assert.equal(cfg.weixin?.agyBot.token, 'file-token');
  assert.equal(cfg.weixin?.codexBot?.baseUrl, 'https://override.example');
  process.env.WEIXIN_CODEX_BOT_TOKEN = 'file-token';
  assert.throws(() => loadTestConfig(), /distinct WeChat bot tokens/);

  process.env.WEIXIN_ENABLED = 'false';
  fs.writeFileSync(path.join(dir, 'agy.json'), 'invalid json');
  assert.throws(() => loadTestConfig('weixin'), /disabled/);
  assert.throws(() => loadTestConfig(), /Feishu\/Lark, Telegram, DingTalk, WeChat, or WeCom/);
  assert.equal(loadConfig({ envFile: '/nonexistent/.env', requireBothApps: false }).weixinEnabled, false);
});

const dingBot = { id: 'agy' as const, name: 'Agy (Test)', clientId: 'app-key', clientSecret: 'app-secret' };
const dingGroup: DingTalkRobotPayload = {
  conversationId: 'group-id', conversationType: '2', msgId: 'msg-id', msgtype: 'text',
  senderStaffId: 'staff-id', senderId: 'union-id', senderNick: 'Alice', isInAtList: false,
  text: { content: ' @Agy (Test) 任务 ' }, robotCode: 'agy-robot',
};
const dingDm: DingTalkRobotPayload = {
  ...dingGroup, conversationId: 'dm-id', conversationType: '1', senderStaffId: undefined,
};
const dingInboundMentions = {
  chatbotUserId: 'robot-user',
  atUsers: [
    { dingtalkId: 'robot-user', staffId: 'robot-staff' },
    { dingtalkId: 'human-user', staffId: 'staff-2' },
    { dingtalkId: 'human-user', staffId: 'staff-2' },
    { dingtalkId: 'no-staff-id' },
  ],
};

test('DingTalk normalizes mentioned group text, direct rich text and audio recognition', () => {
  assert.deepEqual(normalizeDingTalkRobotMessage(dingGroup, 'agy', dingBot.name), {
    channel: 'dingtalk', botId: 'agy', chatId: 'group-id', messageId: 'msg-id', chatType: 'group',
    orgCorpId: undefined,
    senderUserId: 'staff-id', senderOpenId: 'staff-id', senderUnionId: 'union-id',
    senderDisplayName: 'Alice', senderType: 'user', messageType: 'text', text: '任务',
    mentionedSelf: true, mentions: [],
  });
  const rich = normalizeDingTalkRobotMessage({
    ...dingDm, createAt: 1700000000123, msgtype: 'richText', content: { richText: [{ text: 'first ' }, { type: 'picture' }, { text: 'second' }] },
  }, 'codex', 'Codex');
  assert.equal(rich?.chatType, 'p2p');
  assert.equal(rich?.createdAtMs, 1700000000123);
  assert.equal(rich?.senderOpenId, 'union-id');
  assert.equal(rich?.mentionedSelf, true);
  assert.equal(rich?.text, 'first second');
  const audio = normalizeDingTalkRobotMessage({ ...dingDm, msgtype: 'audio', content: { recognition: ' speech ' } }, 'agy', dingBot.name);
  assert.equal(audio?.text, 'speech');
  assert.equal(normalizeDingTalkRobotMessage({ ...dingGroup, msgtype: 'picture' }, 'agy', dingBot.name), null);
  assert.equal(normalizeDingTalkRobotMessage({ ...dingGroup, conversationType: 'unknown' }, 'agy', dingBot.name), null);
});

test('DingTalk keeps attachment-only callbacks even without a transcript or caption', () => {
  for (const msgtype of ['file', 'picture', 'video', 'audio', 'richText']) {
    const content = msgtype === 'richText'
      ? { richText: [{ type: 'picture', pictureDownloadCode: 'code' }] }
      : { downloadCode: 'code', recognition: '' };
    const msg = normalizeDingTalkRobotMessage({ ...dingDm, msgtype, content }, 'agy', dingBot.name);
    assert.equal(msg?.messageType, msgtype);
    assert.equal(msg.text, '');
  }
});

test('DingTalk prefers the trimmed sender corpId and falls back to the trimmed chatbot corpId', () => {
  const chatbot = { ...dingGroup, chatbotCorpId: ' ding-bot ' };
  const sender = { ...chatbot, senderCorpId: ' ding-sender ' };
  const blankSender = { ...chatbot, senderCorpId: ' ' };
  const blankBoth = { ...blankSender, chatbotCorpId: ' ' };
  assert.equal(normalizeDingTalkRobotMessage(sender, 'agy', dingBot.name)?.orgCorpId, 'ding-sender');
  assert.equal(normalizeDingTalkRobotMessage(chatbot, 'agy', dingBot.name)?.orgCorpId, 'ding-bot');
  assert.equal(normalizeDingTalkRobotMessage(blankSender, 'agy', dingBot.name)?.orgCorpId, 'ding-bot');
  assert.equal(normalizeDingTalkRobotMessage(blankBoth, 'agy', dingBot.name)?.orgCorpId, undefined);
});

test('DingTalk bot prompts guide dws to the inbound organization when its corpId is known', (t) => {
  configEnv(t, { DINGTALK_AGY_CLIENT_ID: 'app-agy', DINGTALK_AGY_CLIENT_SECRET: 'synthetic' });
  const config = loadTestConfig('dingtalk');
  const input = {
    channel: 'dingtalk' as const, prompt: '查日程', cwd: '/tmp', sessionKey: 'dt:chat-id', epoch: 0,
    senderRole: 'user' as const, senderName: 'Alice', recentMessages: [],
  };
  const withOrganization = { ...input, orgCorpId: 'ding-sender' };
  for (const buildPrompt of [buildAgyPrompt, buildCodexPrompt]) {
    for (const chatType of ['group', 'p2p'] as const) {
      const prompt = buildPrompt({ ...withOrganization, chatType }, config);
      assert.match(prompt, /^当前钉钉组织 corpId: ding-sender$/m);
      assert.match(prompt, /`dws --profile ding-sender \.\.\.`/);
      assert.doesNotMatch(buildPrompt({ ...input, chatType }, config), /当前钉钉组织 corpId:|dws --profile/);
    }
    assert.doesNotMatch(buildPrompt({ ...withOrganization, channel: 'feishu' }, config), /当前钉钉组织 corpId:|dws --profile/);
  }
});

test('DingTalk exposes only human staff IDs in group mentions and bot prompts', (t) => {
  configEnv(t, { DINGTALK_AGY_CLIENT_ID: 'app-agy', DINGTALK_AGY_CLIENT_SECRET: 'synthetic' });
  const config = loadTestConfig('dingtalk');
  const msg = normalizeDingTalkRobotMessage({ ...dingGroup, ...dingInboundMentions }, 'agy', dingBot.name)!;
  assert.deepEqual(msg.mentions, [{ key: 'staff-2', openId: 'staff-2', name: 'staff-2' }]);
  const input = {
    channel: 'dingtalk' as const, chatType: msg.chatType, prompt: msg.text, cwd: '/tmp',
    sessionKey: 'dt:group-id', epoch: 0, senderRole: 'user' as const, senderName: msg.senderDisplayName!,
    senderUserId: msg.senderUserId, inboundMentionUserIds: msg.mentions.map((mention) => mention.openId!),
    recentMessages: [],
  };
  for (const buildPrompt of [buildAgyPrompt, buildCodexPrompt]) {
    const groupPrompt = buildPrompt(input, config);
    assert.match(groupPrompt, /Alice \(userId: staff-id\)/);
    assert.match(groupPrompt, /\[本条消息同时 @ 了以下群成员 userId: staff-2\]/);
    assert.match(groupPrompt, /钉钉[^\n]*发文件[^\n]*\][\s\S]*\[AT_USER:<userId>:<姓名>\][^\n]*\[AT_ALL\]/);
    assert.doesNotMatch(buildPrompt({ ...input, chatType: 'p2p' }, config), /userId|\[AT_ALL\]/);
  }
});

interface HttpCall {
  url: URL;
  method?: string;
  redirect?: RequestRedirect;
  headers: Headers;
  body: unknown;
  signal?: AbortSignal | null;
}

function mockFetch(handler: (call: HttpCall) => Response | Promise<Response>) {
  const calls: HttpCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const call = {
      url: new URL(String(input)),
      method: init?.method,
      redirect: init?.redirect,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : init?.body,
      signal: init?.signal,
    };
    calls.push(call);
    return handler(call);
  };
  return { calls, fetchImpl };
}

const json = (value: object): Response => Response.json(value);
const dingToken = () => json({ accessToken: 'token+/=', expireIn: 7200 });

test('DingTalk uses accessToken with camelCase fields, coalesces refreshes and retries transient errors', async (t) => {
  const now = t.mock.method(Date, 'now', () => 10_000);
  const { calls, fetchImpl } = mockFetch(() => calls.length === 1 ? new Response('', { status: 503 }) : dingToken());
  const cache = new DingTalkTokenCache('client-id', 'client-secret', fetchImpl);
  assert.deepEqual(await Promise.all([cache.getAccessToken(), cache.getAccessToken()]), ['token+/=', 'token+/=']);
  assert.equal(await cache.getAccessToken(), 'token+/=');
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url.href, 'https://api.dingtalk.com/v1.0/oauth2/accessToken');
    assert.equal(call.method, 'POST');
    assert.deepEqual(call.body, { appKey: 'client-id', appSecret: 'client-secret' });
  }
  now.mock.mockImplementation(() => 10_000 + (7200 - 300) * 1000);
  await cache.getAccessToken();
  assert.equal(calls.length, 3);
});

const downloadOpts = { robotCode: 'robot', downloadCode: 'code' };

test('DingTalk retries transient media failures without forwarding credentials to the download host', async () => {
  const { calls, fetchImpl } = mockFetch(() => {
    if (calls.length === 1) return json({ downloadUrl: 'https://cdn.example/file?signature=secret' });
    if (calls.length === 2) return new Response(null, { status: 503 });
    return new Response('pdf', { headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': "attachment; filename=fallback.pdf; filename*=UTF-8''%E6%89%8B%E5%86%8C.pdf",
    } });
  });
  const result = await downloadDingTalkRobotFile('token', downloadOpts, fetchImpl);
  assert.deepEqual(result, { buffer: Buffer.from('pdf'), contentType: 'application/pdf', fileName: '手册.pdf' });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url.href, 'https://api.dingtalk.com/v1.0/robot/messageFiles/download');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(calls[0].body, downloadOpts);
  assert.equal(calls[0].headers.get('x-acs-dingtalk-access-token'), 'token');
  for (const call of calls.slice(1)) {
    assert.equal(call.url.href, 'https://cdn.example/file?signature=secret');
    assert.equal(call.headers.has('x-acs-dingtalk-access-token'), false);
    assert.equal(call.redirect, 'error');
    assert.ok(call.signal);
  }
});

test('DingTalk passes signed CDN URLs verbatim for both download response shapes', async () => {
  for (const [origin, code, nested] of [
    ['https://cdn.example:443', 'OK', true],
    ['http://down.dingtalk.com', '0', false],
    ['http://bucket.oss-cn-hangzhou.aliyuncs.com', 'ok', true],
    ['http://dingtalk.io', 0, false],
    ['http://img.dingtalkapps.com', '', false],
    ['http://img.alicdn.com', undefined, false],
    ['http://img.taobaocdn.com', undefined, false],
  ] as const) {
    const downloadUrl = origin + "/file?name=a'b&Signature=a%2fb+c%3D";
    const payload = nested ? { result: { downloadUrl } } : { downloadUrl };
    const inputs: unknown[] = [];
    const result = await downloadDingTalkRobotFile('token', downloadOpts, async (input) => {
      inputs.push(input);
      return inputs.length === 1 ? json({ code, message: 'success', ...payload }) : new Response('pdf');
    });
    assert.equal(inputs[1], downloadUrl);
    assert.equal(result.buffer.toString(), 'pdf');
  }
});

test('DingTalk rejects unsafe download URLs before a second request and logs only protocol and host', async (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  for (const downloadUrl of [
    'file:///etc/passwd', 'ftp://down.dingtalk.com/file', 'data:text/plain,secret', 'https://', 'invalid',
    'http://example.com/file', 'http://evildingtalk.com/file', 'http://dingtalk.com.example/file',
    'https://localhost./file', 'https://printer.local/file', 'https://127.0.0.1/file', 'https://0x7f000001/file',
    'https://10.0.0.1/file', 'https://172.31.255.255/file', 'https://192.168.1.1/file',
    'https://169.254.169.254/file', 'https://0.0.0.0/file', 'https://[::1]/file', 'https://[::ffff:127.0.0.1]/file',
    'https://[fd00::1]/file', 'https://[febf::1]/file', 'https://user:pass@down.dingtalk.com/private?Signature=secret',
  ]) {
    warn.mock.resetCalls();
    const { calls, fetchImpl } = mockFetch(() => json({ downloadUrl }));
    await assert.rejects(downloadDingTalkRobotFile('token', downloadOpts, fetchImpl), (err: Error) => {
      assert.match(err.message, /钉钉返回的下载链接不受信任/);
      assert.equal(warn.mock.callCount(), 1);
      const diagnostic = JSON.stringify(warn.mock.calls[0].arguments);
      assert.doesNotMatch(err.message + diagnostic, /user:pass|private|Signature|secret|passwd|\/file/);
      if (downloadUrl.includes('user:pass')) {
        assert.match(err.message, /https:\/\/down\.dingtalk\.com/);
        assert.match(diagnostic, /https:\/\/down\.dingtalk\.com/);
      }
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('DingTalk reports missing download URLs with safe API errors and warns with top-level keys only', async (t) => {
  const warn = t.mock.method(console, 'warn', () => undefined);
  const token = 'robot-secret+/=';
  const message = `下载码已过期 ${token} ${encodeURIComponent(token)} https://cdn.example/private?Signature=hidden`;
  for (const [body, expected, status = 200] of [
    [{ code: 'InvalidDownloadCode', message }, /InvalidDownloadCode.*下载码已过期/],
    [{ code: 'Forbidden', message }, /HTTP 403.*Forbidden.*下载码已过期/, 403],
    [{ success: false, code: 403, message }, /403.*下载码已过期/],
    [{ message }, /下载码已过期/],
    [{ code: 'Forbidden' }, /Forbidden/],
    [{ result: { debug: 'hidden' }, requestId: 'hidden' }, /keys: result, requestId/],
  ] as const) {
    warn.mock.resetCalls();
    const { calls, fetchImpl } = mockFetch(() => Response.json(body, { status }));
    await assert.rejects(downloadDingTalkRobotFile(token, downloadOpts, fetchImpl), (err: Error) => {
      assert.match(err.message, /钉钉未返回 downloadUrl/);
      assert.match(err.message, expected);
      assert.equal(warn.mock.callCount(), 1);
      const diagnostic = JSON.stringify(warn.mock.calls[0].arguments);
      assert.match(diagnostic, new RegExp(Object.keys(body)[0]));
      assert.doesNotMatch(diagnostic, /InvalidDownloadCode|下载码已过期|Forbidden/);
      assert.doesNotMatch(err.message + diagnostic, /robot-secret|cdn\.example|Signature|hidden/);
      return true;
    });
    assert.equal(calls.length, 1);
  }
});

test('DingTalk cancels oversized streams even if the server omits Content-Length', async () => {
  let cancelled = false;
  const chunk = new Uint8Array(1024 * 1024);
  let reads = 0;
  const { fetchImpl } = mockFetch(({ url }) => url.hostname === 'cdn.example'
    ? new Response(new ReadableStream({
      pull(controller) {
        if (++reads > 52) controller.close();
        else controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    }))
    : json({ downloadUrl: 'https://cdn.example/file' }));
  await assert.rejects(downloadDingTalkRobotFile('token', downloadOpts, fetchImpl), /50\s*MB/);
  assert.equal(cancelled, true);
});

function fakeDingStream(t: TestContext) {
  const orders: string[] = [];
  const stream = new DWClient({ clientId: 'stream-id', clientSecret: 'stream-secret', keepAlive: true });
  t.mock.method(stream, 'connect', async () => { orders.push('connect'); });
  t.mock.method(stream, 'disconnect', () => { orders.push('disconnect'); });
  const ack = t.mock.method(stream, 'socketCallBackResponse', () => { orders.push('ack'); });
  const emit = (payload: DingTalkRobotPayload) => stream.emit(TOPIC_ROBOT, {
    headers: { messageId: 'callback-id' }, data: JSON.stringify(payload),
  });
  return { createStreamClient: () => stream, orders, ack, emit };
}

test('DingTalk acknowledges Stream callbacks before dispatch and uses only fresh session webhooks', async (t) => {
  const stream = fakeDingStream(t);
  const { calls, fetchImpl } = mockFetch(({ url }) => {
    if (url.pathname.endsWith('/accessToken')) return dingToken();
    if (url.hostname === 'webhook.example') return json({ errcode: 0 });
    return json({ processQueryKey: 'openapi-id' });
  });
  const client = new DingTalkBotClient(dingBot, { ...stream, fetchImpl });
  t.after(() => client.stop());
  assert.deepEqual(await client.init(), { clientId: 'app-key', displayName: 'Agy (Test)' });
  await client.start(async () => { stream.orders.push('handler'); });
  assert.equal(client.supportsCardEdit, false);
  const fresh = { sessionWebhook: 'https://webhook.example/session', sessionWebhookExpiredTime: Date.now() + 120_000 };
  stream.emit({ ...dingGroup, ...fresh });
  assert.deepEqual(stream.orders, ['connect', 'ack', 'handler']);
  assert.deepEqual(stream.ack.mock.calls[0].arguments, ['callback-id', { status: 200, body: 'ok' }]);
  await client.sendMarkdownCard('group-id', 'result', { title: 'Title', footer: 'Footer' });
  assert.equal(calls[1].url.href, fresh.sessionWebhook);
  assert.deepEqual(calls[1].body, { msgtype: 'markdown', markdown: { title: 'Title', text: '**Title**\n\nresult\n\nFooter' } });

  await sendSessionWebhookMarkdown(fresh.sessionWebhook, 'title', 'body', ['staff-id'], fetchImpl);
  assert.deepEqual(calls[2].body, {
    msgtype: 'markdown', markdown: { title: 'title', text: 'body' }, at: { atUserIds: ['staff-id'], isAtAll: false },
  });
  stream.emit({ ...dingGroup, ...fresh, sessionWebhookExpiredTime: Date.now() + 30_000 });
  assert.deepEqual(await client.sendText('group-id', 'fallback'), ['openapi-id']);
  assert.equal(calls[3].url.pathname, '/v1.0/robot/groupMessages/send');
  assert.equal(calls[3].headers.get('x-acs-dingtalk-access-token'), 'token+/=');
  assert.deepEqual(calls[3].body, {
    robotCode: 'agy-robot', openConversationId: 'group-id', msgKey: 'sampleMarkdown',
    msgParam: JSON.stringify({ title: 'Agy (Test)', text: 'fallback' }),
  });
  stream.emit(dingDm);
  await client.sendText('dm-id', 'direct');
  assert.equal(calls[4].url.pathname, '/v1.0/robot/oToMessages/batchSend');
  assert.deepEqual((calls[4].body as { userIds: string[] }).userIds, ['union-id']);
  client.stop();
  assert.equal(stream.orders.at(-1), 'disconnect');
});

async function inboundDingStream(t: TestContext, download: (code: string) => Response | Promise<Response>) {
  const inboundDir = path.join(tempDir(t), 'inbound');
  const stream = fakeDingStream(t);
  const messages: IncomingMessage[] = [];
  const { calls, fetchImpl } = mockFetch(({ url, body }) => {
    if (url.pathname.endsWith('/accessToken')) return dingToken();
    if (url.hostname === 'cdn.example') return download(url.pathname.slice(1));
    const { downloadCode } = body as typeof downloadOpts;
    if (downloadCode === 'denied') return new Response(null, { status: 403 });
    return json({ downloadUrl: 'https://cdn.example/' + downloadCode });
  });
  const client = new DingTalkBotClient(dingBot, { ...stream, inboundDir, fetchImpl });
  t.after(() => client.stop());
  await client.start(async (msg) => { messages.push(msg); });
  async function receive(msgtype: string, content: DingTalkRobotPayload['content']) {
    const index = messages.length;
    stream.emit({ ...dingDm, msgtype, content });
    await eventually(() => messages.length > index);
    return messages[index].text;
  }
  return { ...stream, messages, inboundDir, calls, receive };
}

test('DingTalk ACKs before waiting for a PDF and shares one atomic download across duplicate callbacks', async (t) => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => { finish = resolve; });
  const stream = await inboundDingStream(t, () => pending);
  const content = { fileName: '产品手册.pdf', downloadCode: 'manual', fileId: 'file', spaceId: 'space' };
  const payload = { ...dingGroup, msgtype: 'file', content };
  stream.emit(payload);
  stream.emit(payload);
  assert.deepEqual(stream.orders, ['connect', 'ack', 'ack']);
  await eventually(() => stream.calls.length >= 3);
  assert.equal(stream.messages.length, 0);
  assert.deepEqual(stream.calls[1].body, { robotCode: 'agy-robot', downloadCode: 'manual' });
  finish(new Response('manual', { headers: { 'Content-Type': 'image/png' } }));
  await eventually(() => stream.messages.length === 2);
  assert.equal(stream.calls.length, 3);
  const files = fs.readdirSync(stream.inboundDir);
  assert.equal(files.length, 1);
  const saved = path.join(stream.inboundDir, files[0]);
  assert.equal(path.extname(saved), '.pdf');
  assert.equal(fs.readFileSync(saved, 'utf8'), 'manual');
  assert.equal(fs.statSync(stream.inboundDir).mode & 0o777, 0o700);
  for (const msg of stream.messages) assert.equal(msg.text, '[钉钉文件] ' + saved + ' (产品手册.pdf)');
  assert.equal(await stream.receive('file', content), stream.messages[0].text);
  assert.equal(stream.calls.length, 3);
});

test('DingTalk keeps pictures in rich text order, including repeated nodes, and infers their extensions', async (t) => {
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const { receive, inboundDir } = await inboundDingStream(t, (code) => code === 'a'
    ? new Response(png) : new Response('photo', { headers: { 'Content-Type': 'image/jpeg; charset=binary' } }));
  const first = await receive('picture', { pictureDownloadCode: 'a' });
  const second = await receive('picture', { downloadCode: 'b' });
  const saved = (line: string) => line.slice('[钉钉图片] '.length);
  assert.match(first, /^\[钉钉图片\] .+\.png$/);
  assert.match(second, /^\[钉钉图片\] .+\.jpg$/);
  assert.equal(path.dirname(saved(first)), inboundDir);
  assert.deepEqual(fs.readFileSync(saved(first)), png);
  assert.equal(fs.readFileSync(saved(second), 'utf8'), 'photo');
  const mixed = await receive('richText', { richText: [
    { text: '@Agy (Test) 比较' }, { type: 'picture', downloadCode: 'a' }, { text: '和' },
    { pictureDownloadCode: 'b' }, { text: '再看' }, { downloadCode: 'a' },
  ] });
  assert.equal(mixed, ['比较', first, '和', second, '再看', first].join('\n\n'));
});

test('DingTalk delivers voice with or without recognition and video with media metadata', async (t) => {
  const { receive, inboundDir, messages } = await inboundDingStream(t, (code) =>
    new Response(code === 'video' ? '0000ftypisom' : 'OggS'));
  for (const recognition of ['听写内容', '']) {
    const audio = await receive('audio', { downloadCode: 'voice', recognition, duration: 3000 });
    const [file] = fs.readdirSync(inboundDir);
    assert.equal(path.extname(file), '.ogg');
    assert.equal(messages.at(-1)?.rawUserText, recognition);
    assert.deepEqual(messages.at(-1)?.rawAudioFiles, [{ filePath: path.join(inboundDir, file), durationText: '3秒' }]);
    assert.equal(audio, [recognition, '[钉钉语音] ' + path.join(inboundDir, file) + ' (3秒)'].filter(Boolean).join('\n\n'));
  }
  const video = await receive('video', { downloadCode: 'video', videoType: 'mp4', duration: 6000 });
  const saved = video.match(/^\[钉钉视频\] (.+\.mp4) \(6秒\)$/)?.[1];
  assert.ok(saved);
  assert.equal(fs.readFileSync(saved, 'utf8'), '0000ftypisom');
});

test('DingTalk reports denied and oversized attachments without dropping the message or exposing codes', async (t) => {
  let cancelled = false;
  const { receive, inboundDir } = await inboundDingStream(t, () => new Response(
    new ReadableStream({ cancel() { cancelled = true; } }), { headers: { 'Content-Length': '52428801' } },
  ));
  const denied = await receive('file', { downloadCode: 'denied', fileName: '文件.pdf' });
  assert.match(denied, /^\[钉钉文件下载失败: 文件.pdf \(.*403.*\)\]$/);
  const large = await receive('file', { downloadCode: 'private-code', fileName: '大文件.zip' });
  assert.match(large, /^\[钉钉文件下载失败: 大文件.zip \(.*50\s*MB.*\)\]$/);
  assert.equal(cancelled, true);
  const mixed = await receive('richText', { richText: [{ text: '保留正文' }, { downloadCode: 'denied' }] });
  assert.match(mixed, /^保留正文\n\n\[钉钉图片下载失败: /);
  assert.doesNotMatch(mixed, /denied/);
  assert.deepEqual(fs.readdirSync(inboundDir), []);
});

test('DingTalk confines untrusted filenames to the inbound directory and expires old downloads', async (t) => {
  const { receive, inboundDir } = await inboundDingStream(t, () => new Response('manual', {
    headers: { 'Content-Disposition': 'attachment; filename="report.pdf"' },
  }));
  fs.mkdirSync(inboundDir);
  const stale = path.join(inboundDir, 'a'.repeat(32) + '.pdf');
  fs.writeFileSync(stale, 'old');
  fs.utimesSync(stale, 1, 1);
  const text = await receive('file', { downloadCode: 'bad', fileName: '../../etc\\passwd\n.pdf' });
  const [_, saved, name] = text.match(/^\[钉钉文件\] (.+) \((.+)\)$/) ?? [];
  assert.equal(path.dirname(saved), inboundDir);
  assert.equal(path.extname(saved), '.pdf');
  assert.equal(fs.readFileSync(saved, 'utf8'), 'manual');
  assert.doesNotMatch(name, /\.\.|[\\/\n]/);
  await eventually(() => !fs.existsSync(stale));
  assert.match(await receive('file', { downloadCode: 'header' }), /^\[钉钉文件\] .+\.pdf \(report.pdf\)$/);
});

test('DingTalk refuses to save or clean up through an inbound directory symlink', async (t) => {
  const { receive, inboundDir, calls } = await inboundDingStream(t, () => new Response('private'));
  const outside = tempDir(t);
  const existing = path.join(outside, 'b'.repeat(32) + '.pdf');
  fs.writeFileSync(existing, 'preserve');
  fs.utimesSync(existing, 1, 1);
  fs.symlinkSync(outside, inboundDir, 'dir');
  const text = await receive('file', { downloadCode: 'manual', fileName: 'manual.pdf' });
  assert.match(text, /^\[钉钉文件下载失败: manual.pdf /);
  assert.deepEqual(fs.readdirSync(outside), [path.basename(existing)]);
  assert.equal(calls.length, 0);
});

test('DingTalk infers unnamed file extensions from signatures before using the default', async (t) => {
  const samples = new Map([
    ['pdf', '%PDF-1.7'], ['jpg', '\xff\xd8\xff'], ['webp', 'RIFF1234WEBP'], ['gif', 'GIF89a'],
    ['zip', 'PK\x03\x04'], ['mp4', '0000ftypisom'], ['mp3', 'ID3'], ['bin', 'unknown'],
  ]);
  const { receive } = await inboundDingStream(t, (code) => new Response(Buffer.from(samples.get(code)!, 'latin1')));
  for (const [ext, sample] of samples) {
    const text = await receive('file', { downloadCode: ext });
    const saved = text.slice('[钉钉文件] '.length);
    assert.equal(path.extname(saved), '.' + ext);
    assert.equal(fs.readFileSync(saved, 'latin1'), sample);
  }
});

function assertDingTalkCardStream(
  call: HttpCall, outTrackId: string, content: string, isFinalize: boolean, isError = false, key = 'markdown',
): string {
  assert.equal(call.method, 'PUT');
  assert.equal(call.url.pathname, '/v1.0/card/streaming');
  const { guid, ...body } = call.body as { guid: string };
  assert.match(guid, /^[0-9a-f-]{36}$/);
  assert.deepEqual(body, { outTrackId, key, content, isFull: true, isFinalize, isError });
  return guid;
}

function assertDingTalkCardStarted(call: HttpCall, outTrackId: string): void {
  assert.equal(call.method, 'PUT');
  assert.equal(call.url.pathname, '/v1.0/card/instances');
  assert.deepEqual(call.body, {
    outTrackId,
    cardData: { cardParamMap: { flowStatus: '2', config: JSON.stringify({ autoLayout: true }) } },
    cardUpdateOptions: { updateCardDataByKey: true },
  });
}

test('DingTalk sends group @ notices to explicit users and known members using a fresh session webhook', async (t) => {
  const stream = fakeDingStream(t);
  const { calls, fetchImpl } = mockFetch(() => json({ errcode: 0 }));
  const client = new DingTalkBotClient(dingBot, { ...stream, fetchImpl });
  t.after(() => client.stop());
  await client.start(async () => undefined);
  const fresh = { sessionWebhook: 'https://webhook.example/session', sessionWebhookExpiredTime: Date.now() + 120_000 };
  stream.emit({ ...dingGroup, ...fresh, senderNick: '杨正云', senderStaffId: 'staff-2' });
  stream.emit({ ...dingGroup, ...fresh });
  stream.emit({ ...dingDm, ...fresh });

  const { atUsers, cleanedText: replyText } = extractAtUserDirectives('请 @杨正云 查看。\n[AT_USER:staff-3:李雷]');
  assert.deepEqual(await client.sendGroupAtNotice('dm-id', { atUsers, replyText }), []);
  assert.deepEqual(await client.sendGroupAtNotice('group-id', { atUsers: [], replyText: '`@杨正云`' }), []);
  assert.equal(calls.length, 0);
  assert.deepEqual(await client.sendGroupAtNotice('group-id', { atUsers, replyText }), []);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url.href, fresh.sessionWebhook);
  assert.deepEqual(calls[0].body, {
    msgtype: 'text', text: { content: '@staff-3 @staff-2 👆 请查看上方回复' },
    at: { atUserIds: ['staff-3', 'staff-2'], isAtAll: false },
  });
  await client.sendGroupAtNotice('group-id', { atUsers: [], atAll: true });
  assert.deepEqual(calls[1].body, {
    msgtype: 'text', text: { content: '@所有人 👆 请查看上方回复' },
    at: { atUserIds: [], isAtAll: true },
  });
  stream.emit({ ...dingGroup, ...fresh, sessionWebhookExpiredTime: Date.now() - 1 });
  assert.deepEqual(await client.sendGroupAtNotice('group-id', { atUsers }), []);
  assert.equal(calls.length, 2);
});

test('DingTalk delivers and finalizes a group @ notice card when the session webhook expires', async (t) => {
  const stream = fakeDingStream(t);
  const { calls, fetchImpl } = mockFetch(({ url }) => url.pathname.endsWith('/accessToken') ? dingToken() : json({ success: true }));
  const client = new DingTalkBotClient({ ...dingBot, cardTemplateId: 'template' }, { ...stream, fetchImpl });
  t.after(() => client.stop());
  await client.start(async () => undefined);
  stream.emit({
    ...dingGroup, senderNick: '杨正云', senderStaffId: 'staff-2',
    sessionWebhook: 'https://webhook.example/session', sessionWebhookExpiredTime: Date.now() - 1,
  });
  const [outTrackId] = await client.sendGroupAtNotice('group-id', {
    atUsers: [{ userId: 'staff-2' }, { userId: 'staff-3' }], atAll: true, replyText: '@杨正云',
  });
  assert.equal(calls.length, 4);
  const [, create, update, finalize] = calls;
  assert.equal(create.url.pathname, '/v1.0/card/instances/createAndDeliver');
  assert.deepEqual((create.body as { imGroupOpenDeliverModel: unknown }).imGroupOpenDeliverModel, {
    robotCode: 'agy-robot', atUserIds: { '@ALL': '@ALL', 'staff-2': '杨正云', 'staff-3': 'staff-3' },
  });
  assertDingTalkCardStarted(update, outTrackId);
  assertDingTalkCardStream(finalize, outTrackId, '@所有人 @staff-2 @staff-3 👆 请查看上方回复', true, false, 'content');
});

test('DingTalk streams initial progress and closes progress cards on error, completion or rotation', async (t) => {
  const stream = fakeDingStream(t);
  const { calls, fetchImpl } = mockFetch(({ url }) => url.pathname.endsWith('/accessToken') ? dingToken() : json({ success: true }));
  const client = new DingTalkBotClient({ ...dingBot, cardTemplateId: 'template' }, { ...stream, fetchImpl, cardContentKey: 'markdown' });
  t.after(() => client.stop());
  await client.start(async () => undefined);
  stream.emit(dingGroup);
  assert.equal(client.supportsCardEdit, true);
  assert.equal(client.appendOnlyCardStream, true);
  await client.init();
  for (const [template, finalContent] of [['red', 'failed'], ['blue', 'done'], ['grey', 'archived']] as const) {
    const start = calls.length;
    const [groupId] = await client.sendMarkdownCard('group-id', 'progress', { template: 'wathet' });
    assert.match(groupId, /^[0-9a-f-]{36}$/);
    assert.equal(calls.length, start + 3);
    const [create, update, initial] = calls.slice(start);
    assert.equal(create.method, 'POST');
    assert.equal(create.url.pathname, '/v1.0/card/instances/createAndDeliver');
    assert.deepEqual(create.body, {
      cardTemplateId: 'template', outTrackId: groupId, callbackType: 'STREAM',
      cardData: { cardParamMap: { markdown: 'progress', config: JSON.stringify({ autoLayout: true }), flowStatus: '1' } },
      openSpaceId: 'dtv1.card//IM_GROUP.group-id', imGroupOpenSpaceModel: { supportForward: true },
      imGroupOpenDeliverModel: { robotCode: 'agy-robot' },
    });
    assertDingTalkCardStarted(update, groupId);
    const initialGuid = assertDingTalkCardStream(initial, groupId, 'progress', false);
    assert.equal(await client.updateMarkdownCard(groupId, 'working', { template: 'wathet' }), true);
    const progressGuid = assertDingTalkCardStream(calls[start + 3], groupId, 'working', false);
    assert.equal(await client.updateMarkdownCard(groupId, finalContent, { template }), true);
    const finalGuid = assertDingTalkCardStream(calls[start + 4], groupId, finalContent, true, false);
    assert.equal(new Set([initialGuid, progressGuid, finalGuid]).size, 3);
    assert.equal(await client.updateMarkdownCard(groupId, 'closed'), false);
    assert.equal(calls.length, start + 5);
  }
});

test('DingTalk finalizes one-shot cards immediately and splits long replies into finalized cards', async (t) => {
  const stream = fakeDingStream(t);
  const { calls, fetchImpl } = mockFetch(({ url }) => url.pathname.endsWith('/accessToken') ? dingToken() : json({ success: true }));
  const client = new DingTalkBotClient({ ...dingBot, cardTemplateId: 'template' }, { ...stream, fetchImpl, cardContentKey: 'markdown' });
  t.after(() => client.stop());
  await client.start(async () => undefined);
  stream.emit(dingGroup);
  stream.emit(dingDm);
  const codexBot = createDingTalkAgentMessenger(client, 'codex', 'Codex', '[Codex]');
  const [textId] = await client.sendText('group-id', 'plain text');
  const [dmId] = await codexBot.sendText('dm-id', 'direct text');
  const [statusId] = await client.sendMarkdownCard('group-id', 'ready', { template: 'wathet', title: 'Status' });
  const [errorId] = await client.sendMarkdownCard('group-id', 'failed', { template: 'red' });
  const firstChunk = 'a'.repeat(client.maxChunkChars - 20);
  const secondChunk = 'b'.repeat(40);
  const longIds = await client.sendMarkdownCard('group-id', `${firstChunk}\n${secondChunk}`, { template: 'blue' });
  assert.equal(longIds.length, 2);
  assert.equal(new Set([textId, dmId, statusId, errorId, ...longIds]).size, 6);

  assert.deepEqual(calls[4].body, {
    cardTemplateId: 'template', outTrackId: dmId, callbackType: 'STREAM',
    cardData: { cardParamMap: { markdown: '[Codex]\n\ndirect text', config: JSON.stringify({ autoLayout: true }), flowStatus: '1' } },
    openSpaceId: 'dtv1.card//IM_ROBOT.union-id', imRobotOpenSpaceModel: { supportForward: true },
    imRobotOpenDeliverModel: { spaceType: 'IM_ROBOT', robotCode: 'agy-robot' },
  });
  const cards = [
    [textId, 'plain text'], [dmId, '[Codex]\n\ndirect text'], [statusId, '**Status**\n\nready'],
    [errorId, 'failed'], [longIds[0], firstChunk], [longIds[1], secondChunk],
  ];
  for (const [index, [outTrackId, content]] of cards.entries()) {
    const [create, update, finalize] = calls.slice(1 + 3 * index, 4 + 3 * index);
    assert.equal(create.url.pathname, '/v1.0/card/instances/createAndDeliver');
    const card = create.body as { outTrackId: string; cardData: object };
    assert.deepEqual(card.cardData, {
      cardParamMap: { markdown: content, config: JSON.stringify({ autoLayout: true }), flowStatus: '1' },
    });
    assert.equal(card.outTrackId, outTrackId);
    assertDingTalkCardStarted(update, outTrackId);
    assertDingTalkCardStream(finalize, outTrackId, content, true, false);
    assert.equal(await client.updateMarkdownCard(outTrackId, 'closed'), false);
  }
  assert.equal(calls.length, 1 + cards.length * 3);
});

test('DingTalk streams cards when the flow status update fails and falls back only for unfinished chunks', async (t) => {
  const stream = fakeDingStream(t);
  const warning = t.mock.method(console, 'warn', () => undefined);
  const secondChunk = 'b'.repeat(40);
  const { calls, fetchImpl } = mockFetch(({ url, body }) => {
    if (url.pathname.endsWith('/accessToken')) return dingToken();
    if (url.pathname === '/v1.0/card/instances') return new Response('', { status: 403 });
    if (url.pathname.endsWith('/streaming') && (body as { content: string }).content === secondChunk) {
      return new Response('', { status: 403 });
    }
    return json({ success: true, messageId: 'markdown-id' });
  });
  const client = new DingTalkBotClient({ ...dingBot, cardTemplateId: 'template' }, { ...stream, fetchImpl });
  t.after(() => client.stop());
  await client.start(async () => undefined);
  stream.emit(dingGroup);

  const [progressId] = await client.sendMarkdownCard('group-id', 'progress', { template: 'wathet' });
  assert.equal(calls.length, 4);
  assertDingTalkCardStream(calls[3], progressId, 'progress', false, false, 'content');
  assert.equal(await client.updateMarkdownCard(progressId, 'done', { template: 'blue' }), true);

  const firstChunk = 'a'.repeat(client.maxChunkChars - 20);
  const ids = await client.sendText('group-id', `${firstChunk}\n${secondChunk}`);
  assert.equal(ids.length, 2);
  assertDingTalkCardStream(calls[7], ids[0], firstChunk, true, false, 'content');
  assert.equal(ids[1], 'markdown-id');
  const markdownCalls = calls.filter(({ url }) => url.pathname === '/v1.0/robot/groupMessages/send');
  assert.equal(markdownCalls.length, 1);
  assert.deepEqual(markdownCalls[0].body, {
    robotCode: 'agy-robot', openConversationId: 'group-id', msgKey: 'sampleMarkdown',
    msgParam: JSON.stringify({ title: 'Agy (Test)', text: secondChunk }),
  });
  assert.deepEqual(warning.mock.calls.map(({ arguments: [, message] }) => message), [
    'DingTalk card update returned HTTP 403', 'DingTalk card update returned HTTP 403',
    'DingTalk card update returned HTTP 403', 'DingTalk card streaming returned HTTP 403',
  ]);
});

test('DingTalk falls back from failed cards and sends multipart images and files with OpenAPI', async (t) => {
  const dir = tempDir(t);
  const stream = fakeDingStream(t);
  const { calls, fetchImpl } = mockFetch(async ({ url, body }) => {
    if (url.pathname.endsWith('/accessToken')) return dingToken();
    if (url.pathname.endsWith('/createAndDeliver')) return new Response('', { status: 403 });
    if (url.pathname === '/media/upload') {
      assert.equal(url.searchParams.get('access_token'), 'token+/=');
      const part = (body as FormData).get('media');
      assert.ok(part instanceof Blob);
      const mediaType = url.searchParams.get('type');
      assert.equal((part as File).name, mediaType === 'image' ? 'preview.png' : 'report.pdf');
      assert.equal(await part.text(), 'attachment');
      return json({ errcode: 0, media_id: `${mediaType}-media` });
    }
    return json({});
  });
  const client = new DingTalkBotClient({ ...dingBot, cardTemplateId: 'template' }, { ...stream, fetchImpl });
  t.after(() => client.stop());
  await client.start(async () => undefined);
  stream.emit({ ...dingGroup, sessionWebhook: 'https://webhook.example/fresh', sessionWebhookExpiredTime: Date.now() + 120_000 });
  stream.emit(dingDm);
  await client.sendText('group-id', 'fallback after card failure');
  assert.equal(calls[1].url.pathname, '/v1.0/card/instances/createAndDeliver');
  assert.equal(calls[2].url.href, 'https://webhook.example/fresh');
  assert.deepEqual(calls[2].body, {
    msgtype: 'markdown', markdown: { title: 'Agy (Test)', text: 'fallback after card failure' },
  });
  for (const [chat, fileName, endpoint, msgKey, params] of [
    ['group-id', 'preview.png', '/v1.0/robot/groupMessages/send', 'sampleImageMsg', { photoURL: 'image-media' }],
    ['dm-id', 'report.pdf', '/v1.0/robot/oToMessages/batchSend', 'sampleFile', { mediaId: 'file-media', fileName: 'report.pdf', fileType: 'pdf' }],
  ] as const) {
    const file = path.join(dir, fileName);
    fs.writeFileSync(file, 'attachment');
    assert.equal((await client.sendLocalFile(chat, file)).ok, true);
    const request = calls.at(-1)!;
    assert.equal(request.url.pathname, endpoint);
    const body = request.body as { msgKey: string; msgParam: string };
    assert.equal(body.msgKey, msgKey);
    assert.deepEqual(JSON.parse(body.msgParam), params);
  }
});

test('WeChat preserves uint64 identifiers and ignores key-like text in escaped JSON strings', () => {
  const text = 'escaped quote: "message_id": 18446744073709551615, backslash: \\';
  const raw = '{"message_id":18446744073709551615,"msg_id":1,"n":42,' +
    '"item":{"s\\u0076r_id":9007199254740993},"text":' + JSON.stringify(text) + '}';
  assert.deepEqual(parseWeixinApiJson(raw), {
    message_id: '18446744073709551615', msg_id: '1', n: 42, item: { svr_id: '9007199254740993' }, text,
  });
});

test('WeChat AES-128-ECB adds PKCS7 padding including a full block at exact boundaries', () => {
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  const data = Buffer.from('00112233445566778899aabbccddeeff', 'hex');
  const cipher = encryptAesEcb(data, key);
  assert.equal(cipher.subarray(0, 16).toString('hex'), '69c4e0d86a7b0430d8cdb78070b4c55a');
  for (const [size, padded] of [[0, 16], [15, 16], [16, 32], [17, 32], [32, 48]]) {
    assert.equal(aesEcbPaddedSize(size), padded);
    assert.equal(encryptAesEcb(Buffer.alloc(size), key).length, padded);
  }
});

test('WeChat formats Markdown as readable text and preserves code and literal mention names', () => {
  const code = '```ts\n# literal **code** _name_\n```';
  assert.equal(
    formatWeixinText('# Title ###\n**strong** and _plain_ [docs](https://example.org/a_(b))\n' + code,
      '**done**', '[Codex]\n'),
    '[Codex]\nTitle\nstrong and plain docs (https://example.org/a_(b))\n' + code + '\n\ndone',
  );
  assert.equal(formatPlainAtMentions('@Codex `@Codex`', [{ names: ['Codex'], displayName: 'Engineer $1' }]), '@Engineer $1 `@Codex`');
});

const wxInbound: WeixinMessage = {
  message_id: '18446744073709551615', message_type: 1, from_user_id: 'user@im.wechat',
  context_token: 'test-context', item_list: [{ type: 1, text_item: { text: 'task' } }],
};

test('WeChat accepts user text and transcribed voice with quotes, and ignores bot messages', () => {
  const incoming = normalizeWeixinMessage(wxInbound, 'agy');
  assert.deepEqual(incoming, {
    channel: 'weixin', botId: 'agy', messageId: '18446744073709551615',
    chatId: 'user@im.wechat', chatType: 'p2p', senderUserId: 'user@im.wechat', senderOpenId: 'user@im.wechat',
    senderType: 'user', mentionedSelf: true, mentions: [], messageType: 'text', text: 'task',
  });
  assert.equal(normalizeWeixinMessage({ ...wxInbound, message_type: 2 }, 'agy'), null);
  assert.equal(normalizeWeixinMessage({ ...wxInbound, from_user_id: '' }, 'agy'), null);
  const quotedVoice = normalizeWeixinMessage({
    ...wxInbound, message_id: undefined, create_time_ms: 42,
    item_list: [{ type: 3, voice_item: { text: 'voice text' }, ref_msg: { title: 'quoted text' } }],
  }, 'codex');
  assert.equal(quotedVoice?.messageId, 'user@im.wechat:42');
  assert.equal(quotedVoice?.createdAtMs, 42);
  assert.equal(quotedVoice?.text, 'voice text\n[引用] quoted text');
  assert.equal(normalizeWeixinMessage({ ...wxInbound, message_id: undefined, msg_id: 123 }, 'agy')?.messageId, '123');
});

const wxBaseInfo = { channel_version: '2.4.10', bot_agent: 'im-agy-codex-bridge/1.2.0' };
const wxUser = wxInbound.from_user_id!;

function wxBotConfig(dir: string): WeixinBotConfig {
  return {
    id: 'agy', name: 'Antigravity', token: 'test-token', baseUrl: 'https://ilink.example',
    cdnBaseUrl: 'https://cdn.example/c2c', syncBufFile: path.join(dir, 'state', 'cursor.json'),
  };
}

function abortedFetch(call: HttpCall): Promise<Response> {
  return new Promise((_, reject) => {
    if (call.signal?.aborted) reject(call.signal.reason);
    else call.signal?.addEventListener('abort', () => reject(call.signal?.reason), { once: true });
  });
}

async function eventually(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail('Timed out waiting for expected calls');
}

test('WeChat polls with wire headers, resumes its saved cursor, and uses context for replies and typing', async (t) => {
  const config = wxBotConfig(tempDir(t));
  let polls = 0;
  const { calls, fetchImpl } = mockFetch((call) => {
    switch (call.url.pathname) {
      case '/ilink/bot/getupdates':
        if (++polls === 1) return json({ ret: 0, get_updates_buf: 'new-cursor', msgs: [wxInbound] });
        return abortedFetch(call);
      case '/ilink/bot/getconfig':
        return json({ ret: 0, typing_ticket: 'ticket' });
      case '/ilink/bot/sendmessage':
        return new Response('{"ret":0,"message_id":18446744073709551613}');
      default:
        return json({ ret: 0 });
    }
  });
  const client = new WeixinBotClient(config, { fetchImpl });
  t.after(() => client.stop());
  const inbound: IncomingMessage[] = [];
  await client.start(async (msg) => { inbound.push(msg); });
  await eventually(() => polls === 2);
  assert.equal(inbound[0]?.messageId, wxInbound.message_id);
  assert.deepEqual(JSON.parse(fs.readFileSync(config.syncBufFile, 'utf8')), { get_updates_buf: 'new-cursor' });
  assert.equal(fs.statSync(config.syncBufFile).mode & 0o777, 0o600);
  assert.deepEqual(calls[1].body, { get_updates_buf: '', base_info: wxBaseInfo });
  assert.deepEqual(calls[2].body, { get_updates_buf: 'new-cursor', base_info: wxBaseInfo });
  assert.equal(calls[1].headers.get('iLink-App-Id'), 'bot');
  assert.equal(calls[1].headers.get('iLink-App-ClientVersion'), '132106');
  assert.equal(calls[1].headers.get('AuthorizationType'), 'ilink_bot_token');
  assert.equal(calls[1].headers.get('Authorization'), 'Bearer test-token');
  assert.equal(calls[1].headers.get('Content-Type'), 'application/json');
  const uin = Buffer.from(calls[1].headers.get('X-WECHAT-UIN')!, 'base64').toString('utf8');
  assert.match(uin, /^\d+$/);
  assert.ok(Number(uin) <= 0xffffffff);

  await Promise.all([client.sendTyping(wxUser, true), client.sendTyping(wxUser, false)]);
  assert.deepEqual(calls.filter((call) => call.url.pathname.endsWith('/getconfig')).map((call) => call.body), [
    { ilink_user_id: wxUser, context_token: 'test-context', base_info: wxBaseInfo },
  ]);
  assert.deepEqual(calls.filter((call) => call.url.pathname.endsWith('/sendtyping')).map((call) => call.body), [
    { ilink_user_id: wxUser, typing_ticket: 'ticket', status: 1, base_info: wxBaseInfo },
    { ilink_user_id: wxUser, typing_ticket: 'ticket', status: 2, base_info: wxBaseInfo },
  ]);
  const codex = createWeixinAgentMessenger(client, 'codex', 'Engineer', '[Codex]');
  assert.equal(codex.id, 'codex');
  assert.equal(codex.displayName, 'Engineer');
  assert.equal(codex.supportsCardEdit, false);
  assert.equal(codex.suppressInitialProgressMessage, true);
  assert.equal(await codex.updateMarkdownCard('old', 'new'), false);
  assert.deepEqual(await codex.sendMarkdownCard(wxUser, '## Answer', { footer: 'Done' }), ['18446744073709551613']);
  const message = calls.at(-1)!.body as { msg: WeixinMessage; base_info: object };
  assert.ok(message.msg.client_id);
  assert.deepEqual(message, { msg: {
    from_user_id: '', to_user_id: wxUser, client_id: message.msg.client_id,
    message_type: 2, message_state: 2, context_token: 'test-context',
    item_list: [{ type: 1, text_item: { text: '[Codex]\nAnswer\n\nDone' } }],
  }, base_info: wxBaseInfo });
  const longIds = await client.sendText(wxUser, 'x'.repeat(3600));
  assert.equal(longIds.length, 2);
  const chunks = calls.slice(-2).map((call) => (call.body as typeof message).msg);
  assert.notEqual(chunks[0].client_id, chunks[1].client_id);
  const texts = chunks.map((msg) => msg.item_list?.[0].text_item?.text ?? '');
  assert.ok(texts.every((text) => text.length <= 3500));
  assert.equal(texts.join(''), 'x'.repeat(3600));

  await client.stop();
  const restarted = new WeixinBotClient(config, { fetchImpl });
  t.after(() => restarted.stop());
  await restarted.start(async () => assert.fail('Polling a saved cursor must not replay the old message'));
  await eventually(() => polls === 3);
  assert.deepEqual(calls.at(-1)?.body, { get_updates_buf: 'new-cursor', base_info: wxBaseInfo });
  await restarted.stop();
  assert.deepEqual(calls.filter((call) => call.url.pathname.includes('/msg/')).map((call) => call.url.pathname), [
    '/ilink/bot/msg/notifystart', '/ilink/bot/msg/notifystop',
    '/ilink/bot/msg/notifystart', '/ilink/bot/msg/notifystop',
  ]);
});

test('WeChat returns an empty successful batch when a long poll times out', async () => {
  const { fetchImpl } = mockFetch(abortedFetch);
  const opts = { baseUrl: 'https://ilink.example', longPollTimeoutMs: 5, fetchImpl };
  assert.deepEqual(await getWeixinUpdates(opts, 'existing'), { ret: 0, msgs: [], get_updates_buf: 'existing' });
});

test('WeChat cools down after session expiry from errcode or ret and can stop during cooldown', async (t) => {
  for (const response of [{ errcode: -14 }, { ret: -14 }]) {
    const { calls, fetchImpl } = mockFetch(({ url }) => url.pathname.endsWith('/getupdates') ? json(response) : json({}));
    const client = new WeixinBotClient(wxBotConfig(tempDir(t)), { fetchImpl });
    t.after(() => client.stop());
    const warn = t.mock.method(console, 'warn', () => undefined);
    await client.start(async () => assert.fail('Expired polling must not dispatch a message'));
    await eventually(() => warn.mock.callCount() === 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /Session expired \(-14\).*npm run weixin-login/);
    await delay(25);
    assert.equal(calls.filter((call) => call.url.pathname.endsWith('/getupdates')).length, 1);
    await client.stop();
    assert.equal(calls.at(-1)?.url.pathname, '/ilink/bot/msg/notifystop');
    warn.mock.restore();
  }
});

test('WeChat uploads AES-ECB media to the CDN and sends compatible image, video and file items', async (t) => {
  const plaintext = Buffer.from('synthetic attachment');
  const dir = tempDir(t);
  const config = wxBotConfig(dir);
  const { calls, fetchImpl } = mockFetch(({ url }) => {
    if (url.pathname.endsWith('/getupdates')) {
      const polls = calls.filter((call) => call.url.pathname.endsWith('/getupdates'));
      if (polls.length === 1) return json({ ret: 0, msgs: [wxInbound] });
      return abortedFetch(polls.at(-1)!);
    }
    if (url.pathname.endsWith('/getuploadurl')) {
      return calls.filter((call) => call.url.pathname.endsWith('/getuploadurl')).length === 1
        ? json({ upload_full_url: ' https://upload.example/full ' })
        : json({ upload_param: 'upload+/=' });
    }
    if (url.hostname === 'upload.example' || url.hostname === 'cdn.example') {
      const attempts = calls.filter((call) => call.url.hostname === 'upload.example');
      if (url.hostname === 'upload.example' && attempts.length === 1) return new Response('', { status: 503 });
      return new Response('', { headers: { 'x-encrypted-param': 'download+/=' } });
    }
    return json({ ret: 0 });
  });
  const client = new WeixinBotClient(config, { fetchImpl });
  t.after(() => client.stop());
  let ready = false;
  await client.start(async () => { ready = true; });
  await eventually(() => ready);

  for (const [fileName, mediaType, itemType] of [['image.png', 1, 2], ['movie.webm', 2, 5], ['report.pdf', 3, 4]] as const) {
    const file = path.join(dir, fileName);
    fs.writeFileSync(file, plaintext);
    const start = calls.length;
    assert.equal((await client.sendLocalFile(wxUser, file)).ok, true);
    const [presign, ...rest] = calls.slice(start);
    const req = presign.body as { aeskey: string; filekey: string; [key: string]: unknown };
    assert.match(req.aeskey, /^[a-f0-9]{32}$/);
    assert.match(req.filekey, /^[a-f0-9]{32}$/);
    assert.deepEqual(req, {
      filekey: req.filekey, aeskey: req.aeskey, media_type: mediaType, to_user_id: wxUser,
      rawsize: plaintext.length, rawfilemd5: createHash('md5').update(plaintext).digest('hex'),
      filesize: 32, no_need_thumb: true, base_info: wxBaseInfo,
    });

    const send = rest.pop()!;
    assert.equal(rest.length, mediaType === 1 ? 2 : 1);
    for (const upload of rest) {
      assert.equal(upload.method, 'POST');
      assert.equal(upload.headers.get('Content-Type'), 'application/octet-stream');
      const decipher: ReturnType<typeof createDecipheriv> = createDecipheriv('aes-128-ecb', Buffer.from(req.aeskey, 'hex'), null);
      assert.deepEqual(Buffer.concat([decipher.update(upload.body as Uint8Array), decipher.final()]), plaintext);
      if (mediaType === 1) assert.equal(upload.url.href, 'https://upload.example/full');
      else assert.equal(upload.url.href, `https://cdn.example/c2c/upload?encrypted_query_param=upload%2B%2F%3D&filekey=${req.filekey}`);
    }
    const { msg } = send.body as { msg: WeixinMessage };
    const media = { encrypt_query_param: 'download+/=', aes_key: Buffer.from(req.aeskey, 'utf8').toString('base64'), encrypt_type: 1 };
    assert.equal(msg.context_token, 'test-context');
    assert.deepEqual(msg.item_list, itemType === 2 ? [{ type: 2, image_item: { media, mid_size: 32 } }] :
      itemType === 5 ? [{ type: 5, video_item: { media, video_size: 32 } }] :
        [{ type: 4, file_item: { media, file_name: fileName, len: String(plaintext.length) } }]);
  }
  await client.stop();
});

test('compiled QR login renders terminal QR and follows redirect, verification and expiry before saving credentials', async (t) => {
  const dir = tempDir(t);
  const logged = t.mock.method(console, 'log', () => undefined);
  let qrRequests = 0;
  const { calls, fetchImpl } = mockFetch(({ url }) => {
    if (url.pathname.endsWith('/get_bot_qrcode')) return json({ qrcode: `qr-${++qrRequests}`, qrcode_img_content: 'https://wx.example/qr' });
    if (url.searchParams.get('qrcode') === 'qr-1') return json({ status: 'expired' });
    if (url.hostname === 'login.example') return json({ status: 'scaned_but_redirect', redirect_host: 'redirect.example' });
    if (!url.searchParams.get('verify_code')) return json({ status: 'need_verifycode' });
    return json({ status: 'confirmed', bot_token: 'paired-test-token', ilink_bot_id: 'account', ilink_user_id: 'user' });
  });
  const credentialFile = path.join(dir, 'subdir', 'credential.json');
  const credentials = await runWeixinLogin({
    id: 'codex', baseUrl: 'https://login.example', credentialFile, fetchImpl, askVerifyCode: async () => '123 456',
  });
  assert.equal(qrRequests, 2);
  assert.match(String(logged.mock.calls[0].arguments[0]), /\u001b\[/);
  assert.equal(logged.mock.calls[1].arguments[0], 'https://wx.example/qr');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].url.searchParams.get('bot_type'), '3');
  assert.deepEqual(calls[0].body, { local_token_list: [] });
  assert.equal(calls.at(-1)?.method, 'GET');
  assert.equal(calls.at(-1)?.url.searchParams.get('verify_code'), '123 456');
  assert.equal(calls.at(-1)?.headers.get('AuthorizationType'), null);
  assert.equal(calls.at(-1)?.headers.get('iLink-App-ClientVersion'), '132106');
  assert.equal(credentials.baseUrl, 'https://redirect.example');
  assert.deepEqual(JSON.parse(fs.readFileSync(credentialFile, 'utf8')), credentials);
  assert.equal(fs.statSync(credentialFile).mode & 0o777, 0o600);
  assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).includes('WEIXIN_ALLOWED_USER_IDS=user')));
  assert.ok(logged.mock.calls.every((call) => !String(call.arguments[0]).includes('paired-test-token')));
});

test('DingTalk relays group work with the peer bot robot code and inbound corpId and keeps channel sessions isolated', async (t) => {
  const dir = configEnv(t, {
    DINGTALK_AGY_CLIENT_ID: 'agy-client', DINGTALK_AGY_CLIENT_SECRET: 'synthetic',
    DINGTALK_CODEX_CLIENT_ID: 'codex-client', DINGTALK_CODEX_CLIENT_SECRET: 'synthetic',
    DINGTALK_CODEX_ROBOT_CODE: 'codex-robot', DINGTALK_CODEX_BOT_NAME: 'Engineer',
    DINGTALK_ALLOWED_CHAT_IDS: 'group-id', DINGTALK_ALLOWED_USER_IDS: 'staff-id',
    WEIXIN_BOT_TOKEN: 'primary-token', WEIXIN_ALLOWED_USER_IDS: 'staff-id',
  });
  const config = loadTestConfig();
  const stateStore = new StateStore(path.join(dir, 'bridge.json'), dir);
  const groupConversationIds = new Set<string>();
  const { calls, fetchImpl } = mockFetch(({ url }) => (
    url.pathname.endsWith('/accessToken') ? dingToken() : json({ processQueryKey: 'test-id' })
  ));
  const agyStream = fakeDingStream(t);
  const codexStream = fakeDingStream(t);
  const agyBot = new DingTalkBotClient(config.dingtalk!.agyBot!, { ...agyStream, groupConversationIds, fetchImpl });
  const codexBot = new DingTalkBotClient(config.dingtalk!.codexBot!, { ...codexStream, groupConversationIds, fetchImpl });
  t.after(() => { agyBot.stop(); codexBot.stop(); });

  const runs: string[] = [];
  const orchestrator = new Orchestrator({
    config, stateStore, agyBot, codexBot,
    agyRunner: { async run(input) {
      runs.push(`agy:${input.channel}:${input.orgCorpId}:${input.prompt}`);
      assert.match(buildAgyPrompt(input, config), /钉钉.*\n[\s\S]*@Engineer/);
      return { replyText: '@Codex implement the task' };
    } },
    codexRunner: {
      async run(input) {
        runs.push(`codex:${input.sessionKey}:${input.senderRole}:${input.orgCorpId}:${input.prompt}`);
        assert.match(buildCodexPrompt(input, config), /你的身份: Engineer/);
        return { replyText: 'Implemented', sessionName: 'dt-session' };
      },
      async closeSession() {},
    },
  });
  await agyBot.start((msg) => orchestrator.handleIncomingMessage(msg));
  await codexBot.start((msg) => orchestrator.handleIncomingMessage(msg));
  agyStream.emit({ ...dingGroup, msgId: 'wrong-chat', conversationId: 'other-group' });
  agyStream.emit({ ...dingGroup, msgId: 'wrong-user', senderStaffId: 'outside' });
  const task = { ...dingGroup, senderCorpId: 'ding-sender', text: { content: '@Antigravity plan' } };
  agyStream.emit(task);
  agyStream.emit(task);
  await eventually(() => stateStore.getSession('dt:group-id').recentMessages.length === 3);
  assert.deepEqual(runs, ['agy:dingtalk:ding-sender:plan', 'codex:dt:group-id:agy:ding-sender:implement the task']);
  const openApi = calls.filter((call) => call.url.pathname === '/v1.0/robot/groupMessages/send');
  assert.deepEqual(openApi.map((call) => (call.body as { robotCode: string }).robotCode),
    ['agy-robot', 'agy-robot', 'codex-robot', 'codex-robot']);
  assert.match(JSON.parse((openApi[1].body as { msgParam: string }).msgParam).text, /@Engineer implement/);
  assert.equal(orchestrator.getSessionKey({ channel: 'weixin', chatId: 'group-id' }), 'wx:group-id');
  assert.equal(orchestrator.getSessionKey({ channel: 'telegram', chatId: 'group-id' }), 'tg:group-id');
  assert.equal(orchestrator.getSessionKey({ channel: 'feishu', chatId: 'group-id' }), 'group-id');
  assert.deepEqual(stateStore.getSession('wx:group-id').recentMessages, []);
});

test('DingTalk streams append-only progress patches and replaces cleanly on final AI Card frame', async (t) => {
  const dir = configEnv(t, {
    DINGTALK_AGY_CLIENT_ID: 'single-client', DINGTALK_AGY_CLIENT_SECRET: 'synthetic',
    DINGTALK_AGY_CARD_TEMPLATE_ID: 'single-template', PROGRESS_STYLE: 'friendly',
  });
  const config = loadTestConfig('dingtalk');
  const stream = fakeDingStream(t);
  const { calls, fetchImpl } = mockFetch(({ url }) => url.pathname.endsWith('/accessToken') ? dingToken() : json({ success: true }));
  const transport = new DingTalkBotClient(config.dingtalk!.agyBot!, { ...stream, fetchImpl });
  t.after(() => transport.stop());
  const stateStore = new StateStore(path.join(dir, 'bridge.json'), dir);
  const cardStreams = () => calls.filter((call) => call.url.pathname === '/v1.0/card/streaming');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const orchestrator = new Orchestrator({
    config, stateStore, agyBot: transport, codexBot: transport, singleBotMode: true,
    progressPatchIntervalMs: 1, finalNewMessageAfterSec: 0,
    maxProgressPatches: 4, maxProgressCards: 1,
    agyRunner: { async run(input) {
      // Duplicate tool category should only emit one intermediate patch.
      now += 2000;
      input.onProgress?.({ toolEvent: 'read_file (/tmp/notes-1.md)' });
      await eventually(() => cardStreams().length >= 2);
      now += 2000;
      input.onProgress?.({ toolEvent: 'read_file (/tmp/notes-2.md)' });
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(cardStreams().length, 2);

      // Step plan + focus + completion + 90s reassurance -> hits maxProgressPatches=4, then cap notice.
      now += 3000;
      input.onProgress?.({
        steps: [{ title: '整理资料', status: 'in_progress' }, { title: '导出成品', status: 'pending' }],
      });
      await eventually(() => cardStreams().length >= 3);

      now += 15_000;
      input.onProgress?.({
        focus: '正在导出四份练习PDF',
        steps: [{ title: '整理资料', status: 'done' }, { title: '导出成品', status: 'in_progress' }],
      });
      await eventually(() => cardStreams().length >= 4);

      now += 75_000;
      input.onProgress?.({
        focus: '正在复核打印排版',
        steps: [{ title: '整理资料', status: 'done' }, { title: '导出成品', status: 'done' }],
      });
      await eventually(() => cardStreams().length >= 5);

      now += 2000;
      input.onProgress?.({ toolEvent: 'write_file (/tmp/out.pdf)' });
      await eventually(() => cardStreams().length >= 6);
      return { replyText: '制作完成' };
    } },
  });
  await transport.start((msg) => orchestrator.handleIncomingMessage(msg));
  stream.emit(dingDm);
  await eventually(() => stateStore.getSession('dt:dm-id').recentMessages.some((message) => message.senderRole === 'agy'));

  assert.equal(calls.filter((call) => call.url.pathname === '/v1.0/card/instances/createAndDeliver').length, 1);
  const updates = cardStreams();
  assert.equal(updates.length, 7); // Initial stream, 4 append-only progress patches, cap notice, and final reply.
  const { outTrackId } = updates[0].body as { outTrackId: string };
  const streamingFrames = updates.slice(0, 6).map((call) => {
    const body = call.body as { content: string };
    assertDingTalkCardStream(call, outTrackId, body.content, false, false, 'content');
    return body.content;
  });
  for (let i = 1; i < streamingFrames.length; i += 1) {
    assert.ok(streamingFrames[i].startsWith(streamingFrames[i - 1]), `Frame ${i} broke append-only prefix invariant`);
  }
  assert.doesNotMatch(streamingFrames.at(-1)!, /read_file|\/tmp\/|⏱️ 已用时/);
  assert.match(streamingFrames.at(-1)!, /任务较复杂.*任务仍在后台处理中，完成后将直接更新最终结果/s);
  assertDingTalkCardStream(updates[6], outTrackId, '制作完成\n\n✅ 完成 · 用时 1分39秒', true, false, 'content');
});

test('Single-bot DingTalk hides group @ directives during streaming and sends a notice after the final card', async (t) => {
  const dir = configEnv(t, {
    DINGTALK_AGY_CLIENT_ID: 'single-client', DINGTALK_AGY_CLIENT_SECRET: 'synthetic',
    DINGTALK_AGY_CARD_TEMPLATE_ID: 'single-template', PROGRESS_STYLE: 'friendly',
  });
  const config = loadTestConfig('dingtalk');
  const stream = fakeDingStream(t);
  const { calls, fetchImpl } = mockFetch(({ url }) => url.pathname.endsWith('/accessToken') ? dingToken() : json({ success: true }));
  const transport = new DingTalkBotClient(config.dingtalk!.agyBot!, { ...stream, fetchImpl });
  t.after(() => transport.stop());
  const stateStore = new StateStore(path.join(dir, 'bridge.json'), dir);
  const replyText = '请查看处理结果。\n\n[AT_USER:staff-2:杨正云]';
  const webhook = 'https://webhook.example/session';
  const cardStreams = () => calls.filter((call) => call.url.pathname === '/v1.0/card/streaming');
  const orchestrator = new Orchestrator({
    config, stateStore, singleBotMode: true, defaultBotId: 'agy', disableRelay: true,
    agyBot: transport,
    codexBot: createDingTalkAgentMessenger(transport, 'codex', 'Codex', '[Codex]'),
    progressPatchIntervalMs: 1, finalNewMessageAfterSec: 0,
    codexRunner: {
      async run(input) {
        assert.equal(input.senderUserId, 'staff-id');
        assert.deepEqual(input.inboundMentionUserIds, ['staff-2']);
        input.onProgress?.({ partialText: '请查看处理结果。\n\n[AT_USER:staff-' });
        await eventually(() => cardStreams().some((call) => JSON.stringify(call.body).includes('正在整理最终回复...')));
        input.onProgress?.({ partialText: replyText });
        return { replyText, sessionName: 'dt-mention' };
      },
      async closeSession() {},
    },
  });
  await transport.start((msg) => orchestrator.handleIncomingMessage(msg));
  stream.emit({
    ...dingGroup, ...dingInboundMentions, text: { content: '/codex 发群提醒' },
    sessionWebhook: webhook, sessionWebhookExpiredTime: Date.now() + 120_000,
  });
  await eventually(() => stateStore.getSession('dt:group-id').recentMessages.some((message) => message.senderRole === 'codex'));
  const streams = cardStreams();
  const streamingFrames = streams.slice(0, -1).map((call) => (call.body as { content: string }).content);
  assert.ok(streamingFrames.length >= 2);
  for (let i = 1; i < streamingFrames.length; i += 1) {
    assert.ok(streamingFrames[i].startsWith(streamingFrames[i - 1]));
  }
  assert.ok(streamingFrames.some((frame) => frame.startsWith('[Codex]\n\n> ✨ **已收到任务，正在处理中**') && frame.includes('✍️ 正在整理最终回复...')));
  assert.ok(streams.every((call) => !JSON.stringify(call.body).includes('[AT_USER')));
  const final = streams.at(-1)!;
  const { outTrackId, content } = final.body as { outTrackId: string; content: string };
  assertDingTalkCardStream(final, outTrackId, content, true, false, 'content');
  assert.match(content, /^\[Codex\]\n\n请查看处理结果。\n\n✅ 完成/);
  const notice = calls.at(-1)!;
  assert.equal(calls.at(-2), final);
  assert.equal(notice.url.href, webhook);
  assert.deepEqual(notice.body, {
    msgtype: 'text', text: { content: '@staff-2 👆 请查看上方回复' },
    at: { atUserIds: ['staff-2'], isAtAll: false },
  });
});

for (const physicalBot of ['agy', 'codex'] as const) {
  test(`Single-bot DingTalk (${physicalBot} only) routes both agents without group relay`, async (t) => {
    const prefix = `DINGTALK_${physicalBot.toUpperCase()}`;
    const dir = configEnv(t, {
      [`${prefix}_CLIENT_ID`]: 'single-client', [`${prefix}_CLIENT_SECRET`]: 'synthetic',
      [`${prefix}_CARD_TEMPLATE_ID`]: 'single-template',
      DINGTALK_AGY_BOT_NAME: 'Planner', DINGTALK_CODEX_BOT_NAME: 'Build Engineer',
    });
    const config = loadTestConfig('dingtalk');
    const { agyBot: agyConfig, codexBot: codexConfig, singleBotMode, defaultBotId, agyBotName, codexBotName } = config.dingtalk!;
    const stream = fakeDingStream(t);
    const { calls, fetchImpl } = mockFetch(({ url }) => (
      url.pathname.endsWith('/accessToken') ? dingToken() : json({ success: true })
    ));
    const transport = new DingTalkBotClient((agyConfig ?? codexConfig)!, { ...stream, fetchImpl });
    t.after(() => transport.stop());
    const agyBot = createDingTalkAgentMessenger(transport, 'agy', agyBotName, defaultBotId === 'agy' ? undefined : '[Antigravity]');
    const codexBot = createDingTalkAgentMessenger(transport, 'codex', codexBotName, defaultBotId === 'codex' ? undefined : '[Codex]');
    const stateStore = new StateStore(path.join(dir, 'bridge.json'), dir);
    const runs: string[] = [];
    const orchestrator = new Orchestrator({
      config, stateStore, agyBot, codexBot, singleBotMode, defaultBotId, disableRelay: true,
      finalNewMessageAfterSec: 0,
      agyRunner: { async run(input) {
        runs.push(`agy:${input.prompt}`);
        assert.equal(input.disableRelay, true);
        assert.match(buildAgyPrompt(input, config), /你的身份: Planner/);
        return { replyText: '@Codex implement this' };
      } },
      codexRunner: {
        async run(input) {
          runs.push(`codex:${input.prompt}`);
          assert.equal(input.disableRelay, true);
          assert.match(buildCodexPrompt(input, config), /你的身份: Build Engineer/);
          return { replyText: '@Antigravity review this', sessionName: 'dt-single' };
        },
        async closeSession() {},
      },
    });
    await transport.init();
    await transport.start((msg) => orchestrator.handleIncomingMessage(msg));

    const turns = [
      ['default task', physicalBot, 'default task'],
      ['/codex build', 'codex', 'build'],
      ['/agy plan', 'agy', 'plan'],
      ['@Codex test', 'codex', 'test'],
      ['@Antigravity review', 'agy', 'review'],
      ['@Build Engineer inspect', 'codex', 'inspect'],
      ['@Planner summarize', 'agy', 'summarize'],
    ] as const;
    for (const [i, [text, agent]] of turns.entries()) {
      const raw = i === 0 ? dingDm : dingGroup;
      const content = i === 0 ? text : `@${transport.displayName} ${text}`;
      const start = calls.length;
      stream.emit({ ...raw, msgId: `single-${i}`, text: { content } });
      await eventually(() => stateStore.getSession(`dt:${raw.conversationId}`).recentMessages
        .filter((message) => message.senderRole !== 'user').length === (i === 0 ? 1 : i));

      const replyPrefix = agent === physicalBot ? '' : agent === 'agy' ? '[Antigravity]\n\n' : '[Codex]\n\n';
      const reply = agent === 'agy' ? '@Build Engineer implement this' : '@Planner review this';
      assert.deepEqual(runs, turns.slice(0, i + 1).map(([, id, task]) => `${id}:${task}`));
      const [progress, startUpdate, initial, final] = calls.slice(start);
      assert.equal(calls.length - start, 4);
      assert.equal(progress.url.pathname, '/v1.0/card/instances/createAndDeliver');
      const card = progress.body as { outTrackId: string; cardData: { cardParamMap: { content: string } } };
      assert.ok(card.cardData.cardParamMap.content.startsWith(`${replyPrefix}${APPEND_ONLY_INITIAL_PROGRESS}`));
      assertDingTalkCardStarted(startUpdate, card.outTrackId);
      assertDingTalkCardStream(initial, card.outTrackId, card.cardData.cardParamMap.content, false, false, 'content');
      const update = final.body as { content: string };
      assertDingTalkCardStream(final, card.outTrackId, update.content, true, false, 'content');
      assert.ok(update.content.startsWith(`${replyPrefix}${reply}\n\n`), update.content);
    }
    const statusStart = calls.length;
    stream.emit({ ...dingDm, msgId: 'single-status', text: { content: '/status' } });
    await eventually(() => calls.length === statusStart + 3);
    const [statusCreate, statusUpdate, statusFinal] = calls.slice(statusStart);
    assert.equal(statusCreate.url.pathname, '/v1.0/card/instances/createAndDeliver');
    const statusCard = statusCreate.body as { outTrackId: string; cardData: { cardParamMap: { content: string } } };
    const status = statusCard.cardData.cardParamMap.content;
    assertDingTalkCardStarted(statusUpdate, statusCard.outTrackId);
    assertDingTalkCardStream(statusFinal, statusCard.outTrackId, status, true, false, 'content');
    assert.match(status, /工作目录/);
    assert.doesNotMatch(status, /\[(Antigravity|Codex)\]/);
    assert.equal(stream.ack.mock.callCount(), turns.length + 1);
  });
}

function recordingMessenger(id: BotId, channel: ChannelKind, suppressInitialProgressMessage = true) {
  const sent: string[] = [];
  const edits: string[] = [];
  const typing: boolean[] = [];
  const bot: BotMessenger = {
    id, channel, displayName: id === 'agy' ? 'Antigravity' : 'Codex', supportsCardEdit: false,
    suppressInitialProgressMessage,
    async sendText(_chatId, text) { sent.push(text); return [`${id}:${sent.length}`]; },
    async sendMarkdownCard(_chatId, text) { sent.push(text); return [`${id}:${sent.length}`]; },
    async updateMarkdownCard(_messageId, text) { edits.push(text); return false; },
    async sendTyping(_chatId, active) { typing.push(active); },
    async sendLocalFile() { return { ok: true }; },
    async addReaction() { return undefined; },
    async removeReaction() {},
  };
  return { bot, sent, edits, typing };
}

test('Single-bot WeChat routes direct messages and explicit agent commands with native typing only', async (t) => {
  const dir = configEnv(t, {
    WEIXIN_BOT_TOKEN: 'primary-token', WEIXIN_CODEX_BOT_NAME: 'Build Engineer', WEIXIN_ALLOWED_USER_IDS: wxUser,
  });
  const config = loadTestConfig();
  const stateStore = new StateStore(path.join(dir, 'state.json'), dir);
  const agy = recordingMessenger('agy', 'weixin');
  const codex = recordingMessenger('codex', 'weixin');
  const prompts: string[] = [];
  const orchestrator = new Orchestrator({
    config, stateStore, agyBot: agy.bot, codexBot: codex.bot, singleBotMode: true,
    maxProgressPatches: 0, progressPatchIntervalMs: 1,
    agyRunner: { async run(input) {
      prompts.push(`agy:${input.prompt}`);
      assert.match(buildAgyPrompt(input, config), /微信纯文本.*\[SEND_FILE:/s);
      input.onProgress?.({ statusLine: 'agy progress' });
      return { replyText: 'Antigravity final' };
    } },
    codexRunner: {
      async run(input) {
        prompts.push(`codex:${input.prompt}`);
        assert.match(buildCodexPrompt(input, config), /你的身份: Build Engineer/);
        input.onProgress?.({ statusLine: 'codex progress', partialText: 'partial' });
        return { replyText: 'Codex final', sessionName: 'wx-session' };
      },
      async closeSession() {},
    },
  });
  const msg = normalizeWeixinMessage(wxInbound, 'agy')!;
  await orchestrator.handleIncomingMessage({ ...msg, chatId: 'denied', senderUserId: undefined, senderOpenId: undefined });
  for (const [i, text] of ['plain', '/CoDeX first\nline', '@codex second', '@Build Engineer third', '/agy fourth'].entries()) {
    const input = { ...msg, messageId: String(i), text };
    await orchestrator.handleIncomingMessage(input);
    await orchestrator.handleIncomingMessage(input);
    await eventually(() => agy.sent.length + codex.sent.length === i + 1 && [...agy.typing, ...codex.typing].length === 2 * (i + 1));
  }
  assert.deepEqual(prompts, ['agy:plain', 'codex:first\nline', 'codex:second', 'codex:third', 'agy:fourth']);
  assert.deepEqual(agy.sent, ['Antigravity final', 'Antigravity final']);
  assert.deepEqual(codex.sent, ['Codex final', 'Codex final', 'Codex final']);
  assert.deepEqual(agy.typing, [true, false, true, false]);
  assert.deepEqual(codex.typing, [true, false, true, false, true, false]);
  assert.deepEqual([...agy.edits, ...codex.edits], []);
  assert.deepEqual(stateStore.getSession(`dt:${wxUser}`).recentMessages, []);
  assert.deepEqual(stateStore.getSession(`wx:${wxUser}`).recentMessages.filter((item) => item.senderRole === 'user')
    .map((item) => item.text), ['plain', '/CoDeX first\nline', '@codex second', '@Build Engineer third', '/agy fourth']);

  for (const [i, text] of ['/codex', '@codex', '/agy', '/help'].entries()) {
    const command = { ...msg, messageId: `usage-${i}`, text };
    await orchestrator.handleIncomingMessage(command);
    await orchestrator.handleIncomingMessage(command);
  }
  assert.equal(prompts.length, 5);
  assert.equal(codex.sent.filter((text) => text.startsWith('用法')).length, 2);
  assert.equal(agy.sent.filter((text) => text.startsWith('用法')).length, 1);
  assert.match(agy.sent.at(-1)!, /Antigravity[\s\S]*\/codex[\s\S]*@Codex[\s\S]*\/status[\s\S]*\/projects[\s\S]*\/cwd[\s\S]*\/reset[\s\S]*\/stop/);
});

test('Non-editable channels send new error and shutdown notices even with an existing progress message ID', async (t) => {
  const dir = configEnv(t, { WEIXIN_BOT_TOKEN: 'primary-token' });
  const config = loadTestConfig();
  const stateStore = new StateStore(path.join(dir, 'state.json'), dir);
  const agy = recordingMessenger('agy', 'weixin', false);
  const codex = recordingMessenger('codex', 'weixin');
  let running = false;
  const orchestrator = new Orchestrator({
    config, stateStore, agyBot: agy.bot, codexBot: codex.bot,
    agyRunner: { async run(input) {
      if (input.prompt === 'task') throw new Error('runner failed');
      return new Promise((_, reject) => {
        input.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        running = true;
      });
    } },
  });
  const msg = normalizeWeixinMessage(wxInbound, 'agy')!;
  await orchestrator.handleIncomingMessage(msg);
  await eventually(() => agy.typing.length === 2);
  assert.match(agy.sent[0], /正在思考/);
  assert.match(agy.sent[1], /runner failed/);
  await orchestrator.handleIncomingMessage({ ...msg, messageId: 'interrupt', text: 'interrupt me' });
  await eventually(() => running);
  await orchestrator.shutdown('shutdown notice');
  await eventually(() => agy.typing.length === 4);
  assert.match(agy.sent.at(-1)!, /shutdown notice/);
  assert.equal(agy.sent.length, 4);
  assert.deepEqual(agy.edits, []);
  assert.deepEqual(agy.typing, [true, false, true, false]);
});
