import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, type AppConfig, type BotId } from '../config.js';
import type { ChannelKind } from '../channels/types.js';
import { mergeEnvContent, parseEnvFile } from '../scripts/setup.js';
import {
  isTransientFeishuNetworkError,
  withFeishuRetry,
  type IncomingMessage,
  type MarkdownCardOptions,
  type SendLocalFileResult,
  type SendMarkdownCardOptions,
} from '../feishu/bot-client.js';
import {
  chunkMessage,
  extractAtUserDirectives,
  extractFileDirectives,
  extractPeerMentions,
  formatFeishuAtMentions,
  formatFeishuCardAtMentions,
  formatTelegramAtMentions,
  matchKnownMentions,
  parseSlashCommand,
  validateSendableFilePath,
  type AtReplacement,
} from '../mentions.js';
import { Orchestrator, type AgyRunnerLike, type BotMessenger, type CodexRunnerLike } from '../orchestrator.js';
import { AgyStreamAccumulator } from '../runners/agy-runner.js';
import { runChildProcess } from '../runners/process-utils.js';
import { StateStore } from '../state.js';
import { normalizeTelegramUpdate } from '../telegram/bot-client.js';
import { markdownToTelegramHtml } from '../telegram/format.js';

test('extractAtUserDirectives removes only prose directives and keeps the first non-empty name for each staff ID', () => {
  const example = '示例 `[AT_ALL]`\n```text\n[AT_USER:example:示例]\n\n\n```';
  const reply = `说明\n[AT_USER:staff-1]\n[at_user : staff-1 : 杨正云]\n[AT_USER:staff-1:其他名字]\n[AT_USER:staff-2:]\n\n${example}\n[at_all]`;
  assert.deepEqual(extractAtUserDirectives(reply), {
    atUsers: [{ userId: 'staff-1', name: '杨正云' }, { userId: 'staff-2' }],
    atAll: true,
    cleanedText: `说明\n\n${example}`,
  });
  assert.deepEqual(extractAtUserDirectives(example), { atUsers: [], atAll: false, cleanedText: example });
  const openFence = '示例\n```text\n[AT_USER:example:示例]\n[AT_ALL]';
  assert.deepEqual(extractAtUserDirectives(openFence, true), { atUsers: [], atAll: false, cleanedText: openFence });
});

test('matchKnownMentions honors name boundaries and only notifies each known member once', () => {
  const members = new Map([
    ['杨', 'short'], ['杨正云', 'staff-1'], ['杨老师', 'staff-1'], ['杨正云 老师', 'staff-2'],
    ['Alice', 'alice'], ['Other', 'other'],
  ]);
  const text = '请 @杨正云 老师、@杨正云：看一下，@杨老师，@aLiCe。 `@Other`\n```text\n@Other\n```\nmail@Other.com @OtherSuffix';
  assert.deepEqual(matchKnownMentions(text, members), [
    { userId: 'staff-2', name: '杨正云 老师' },
    { userId: 'staff-1', name: '杨正云' },
    { userId: 'alice', name: 'Alice' },
  ]);
});

test('extractPeerMentions detects mentions outside code spans and ignores inside code spans', () => {
  const targets = [{ id: 'codex' as const, names: ['Codex', 'codex'] }];

  const insideCode = extractPeerMentions(
    '请查看 ` @Codex ` 或如下代码块：\n```ts\n// @Codex fix this\nconst a = 1;\n```',
    targets,
  );
  assert.deepEqual(insideCode.targets, []);

  const emailLike = extractPeerMentions('联系 admin@codex.dev 获取账号', targets);
  assert.deepEqual(emailLike.targets, []);

  const realMention = extractPeerMentions('收到，@Codex：请检查 src/index.ts 并修复类型错误', targets);
  assert.deepEqual(realMention.targets, ['codex']);
  assert.equal(realMention.cleanedText, '收到，：请检查 src/index.ts 并修复类型错误');
});

test('formatFeishuAtMentions & formatFeishuCardAtMentions convert @Bot outside code blocks', () => {
  const replacements = [
    { names: ['Codex'], openId: 'ou_codex_123', displayName: 'Codex' },
    { names: ['Antigravity'], openId: 'ou_agy_456', displayName: 'Antigravity' },
  ];

  const textFormatted = formatFeishuAtMentions(
    '请 @Codex 看一下 ` @Codex ` 里的逻辑，再汇报给 @Antigravity。',
    replacements,
  );
  assert.equal(
    textFormatted,
    '请 <at user_id="ou_codex_123">Codex</at> 看一下 ` @Codex ` 里的逻辑，再汇报给 <at user_id="ou_agy_456">Antigravity</at>。',
  );

  const cardFormatted = formatFeishuCardAtMentions(
    '请 @Codex 看一下 ` @Codex ` 里的逻辑，再汇报给 @Antigravity。',
    replacements,
  );
  assert.equal(
    cardFormatted,
    '请 <at id="ou_codex_123"></at> 看一下 ` @Codex ` 里的逻辑，再汇报给 <at id="ou_agy_456"></at>。',
  );
});

test('extractFileDirectives extracts paths outside code spans and strips directive lines', () => {
  const raw = [
    '这里是最新进展摘要。',
    '[SEND_FILE:/tmp/report.html]',
    '```md',
    '[SEND_FILE:/tmp/should-ignore-in-code.html]',
    '```',
    '[SEND_IMAGE:"/tmp/diagram.png"]',
  ].join('\n');

  const extracted = extractFileDirectives(raw);
  assert.deepEqual(extracted.files, [
    { path: '/tmp/report.html', kind: 'auto' },
    { path: '/tmp/diagram.png', kind: 'image' },
  ]);
  assert.ok(!extracted.cleanedText.includes('/tmp/report.html'));
  assert.ok(extracted.cleanedText.includes('/tmp/should-ignore-in-code.html'));
});

test('validateSendableFilePath allows normal temp files and blocks sensitive files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-file-check-'));
  try {
    const htmlPath = path.join(tmpDir, 'panorama.html');
    fs.writeFileSync(htmlPath, '<html><body>ok</body></html>', 'utf8');

    const okRes = validateSendableFilePath(htmlPath);
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.isImage, false);
      assert.equal(okRes.resolvedPath, htmlPath);
    }

    const envPath = path.join(tmpDir, '.env');
    fs.writeFileSync(envPath, 'SECRET=123', 'utf8');
    const blockedEnv = validateSendableFilePath(envPath);
    assert.equal(blockedEnv.ok, false);

    const sshKey = path.join(tmpDir, '.ssh', 'id_ed25519');
    fs.mkdirSync(path.dirname(sshKey), { recursive: true });
    fs.writeFileSync(sshKey, 'PRIVATE KEY', 'utf8');
    const blockedSsh = validateSendableFilePath(sshKey);
    assert.equal(blockedSsh.ok, false);

    const clientSecret = path.join(tmpDir, 'clientSecret_app.txt');
    fs.writeFileSync(clientSecret, 'secret', 'utf8');
    const blockedSecret = validateSendableFilePath(clientSecret);
    assert.equal(blockedSecret.ok, false);

    const customDirFile = path.join(tmpDir, 'private-vault', 'credentials', 'token.txt');
    fs.mkdirSync(path.dirname(customDirFile), { recursive: true });
    fs.writeFileSync(customDirFile, 'token', 'utf8');
    assert.equal(validateSendableFilePath(customDirFile).ok, true);
    assert.equal(
      validateSendableFilePath(customDirFile, ['private-vault/credentials']).ok,
      false,
    );

    const siblingFile = path.join(tmpDir, 'private-vault', 'notes.md');
    fs.writeFileSync(siblingFile, '# notes', 'utf8');
    assert.equal(
      validateSendableFilePath(siblingFile, ['private-vault/credentials']).ok,
      true,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadConfig uses generic defaults and parses BLOCKED_PATH_PATTERNS', () => {
  const prevCwd = process.env.DEFAULT_CWD;
  const prevBlocked = process.env.BLOCKED_PATH_PATTERNS;
  const prevCodexModel = process.env.CODEX_MODEL;
  try {
    delete process.env.DEFAULT_CWD;
    delete process.env.CODEX_MODEL;
    process.env.BLOCKED_PATH_PATTERNS = 'vault/keys, secrets/tokens ';

    const cfg = loadConfig({ requireBothApps: false, envFile: '/nonexistent/.env' });
    assert.equal(cfg.defaultCwd, os.homedir());
    assert.equal(cfg.codexModel, undefined);
    assert.deepEqual(cfg.blockedPathPatterns, ['vault/keys', 'secrets/tokens']);
  } finally {
    if (prevCwd === undefined) delete process.env.DEFAULT_CWD;
    else process.env.DEFAULT_CWD = prevCwd;
    if (prevBlocked === undefined) delete process.env.BLOCKED_PATH_PATTERNS;
    else process.env.BLOCKED_PATH_PATTERNS = prevBlocked;
    if (prevCodexModel === undefined) delete process.env.CODEX_MODEL;
    else process.env.CODEX_MODEL = prevCodexModel;
  }
});

test('chunkMessage splits long messages cleanly under maxChars without leaving unclosed code fences', () => {
  const codeLine = 'console.log("hello");';
  const fenced = `\`\`\`ts\n${Array.from({ length: 80 }, () => codeLine).join('\n')}\n\`\`\``;
  const chunks = chunkMessage(fenced, 500);
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 500);
    const fenceCount = (chunk.match(/```/g) ?? []).length;
    assert.equal(fenceCount % 2, 0);
  }
});

test('parseSlashCommand parses supported commands', () => {
  assert.deepEqual(parseSlashCommand('/help'), { kind: 'help' });
  assert.deepEqual(parseSlashCommand('  /status '), { kind: 'status' });
  assert.deepEqual(parseSlashCommand('/projects'), { kind: 'projects' });
  assert.deepEqual(parseSlashCommand('/cwd 2'), { kind: 'cwd', arg: '2' });
  assert.deepEqual(parseSlashCommand('/cwd /tmp/my-repo'), { kind: 'cwd', arg: '/tmp/my-repo' });
  assert.deepEqual(parseSlashCommand('/reset'), { kind: 'reset' });
  assert.deepEqual(parseSlashCommand('/stop'), { kind: 'stop' });
  assert.equal(parseSlashCommand('hello /cwd'), null);
});

function createTestConfig(tmpDir: string, maxBotHops = 2): AppConfig {
  return {
    feishuEnabled: true,
    telegramEnabled: false,
    dingtalkEnabled: false,
    weixinEnabled: false,
    wecomEnabled: false,
    agyBot: {
      id: 'agy',
      name: 'Antigravity',
      appId: 'cli_agy_test',
      appSecret: 'secret_agy',
    },
    codexBot: {
      id: 'codex',
      name: 'Codex',
      appId: 'cli_codex_test',
      appSecret: 'secret_codex',
    },
    feishuDomain: 'feishu',
    defaultCwd: tmpDir,
    allowedChatIds: new Set(),
    allowedUserUnionIds: new Set(),
    groupName: 'Test Group',
    agyBin: '/opt/homebrew/bin/agy',
    agyMode: 'auto',
    agySkipPermissions: true,
    acpxBin: '/opt/homebrew/opt/node/bin/acpx',
    codexModel: 'gpt-6.2-sol',
    codexReasoningEffort: 'high',
    codexPermissions: 'approve-all',
    sessionScope: 'chat',
    taskTimeoutSec: 60,
    idleTimeoutSec: 900,
    maxBotHops,
    blockedPathPatterns: [],
    stateFile: path.join(tmpDir, 'state.json'),
  };
}

class MockBotMessenger implements BotMessenger {
  readonly sent: Array<{ chatId: string; text: string; replyTo?: string; id: string; footer?: string }> = [];
  readonly patches: Array<{ messageId: string; markdown: string; opts?: MarkdownCardOptions }> = [];
  readonly uploadedFiles: Array<{ chatId: string; rawPath: string; replyTo?: string }> = [];
  patchShouldFail = false;
  private seq = 0;

  constructor(
    readonly id: BotId,
    readonly openId: string,
    readonly displayName: string,
    readonly channel: ChannelKind = 'feishu',
    readonly username?: string,
  ) {}

  formatAtMentions(text: string, replacements: AtReplacement[]): string {
    return this.channel === 'telegram'
      ? formatTelegramAtMentions(text, replacements)
      : formatFeishuCardAtMentions(text, replacements);
  }

  async sendText(chatId: string, text: string, replyToMessageId?: string): Promise<string[]> {
    this.seq += 1;
    const id = `om_${this.id}_${this.seq}`;
    this.sent.push({ chatId, text, replyTo: replyToMessageId, id });
    return [id];
  }

  async sendMarkdownCard(
    chatId: string,
    markdown: string,
    opts?: SendMarkdownCardOptions,
  ): Promise<string[]> {
    this.seq += 1;
    const id = `om_${this.id}_${this.seq}`;
    this.sent.push({ chatId, text: markdown, replyTo: opts?.replyToMessageId, id, footer: opts?.footer });
    return [id];
  }

  async updateMarkdownCard(
    messageId: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<boolean> {
    this.patches.push({ messageId, markdown, opts });
    return !this.patchShouldFail;
  }

  async sendLocalFile(
    chatId: string,
    rawPath: string,
    replyToMessageId?: string,
  ): Promise<SendLocalFileResult> {
    this.seq += 1;
    this.uploadedFiles.push({ chatId, rawPath, replyTo: replyToMessageId });
    return { ok: true, messageId: `om_file_${this.id}_${this.seq}` };
  }

  async addReaction(): Promise<string | undefined> {
    return 'react_1';
  }

  async removeReaction(): Promise<void> {
    return;
  }
}

async function flushMicrotasks(rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('Orchestrator streams progress patches, uploads [SEND_FILE], relays @Codex -> @Antigravity, and enforces MAX_BOT_HOPS', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bridge-test-'));
  try {
    const config = createTestConfig(tmpDir, 2);
    const stateStore = new StateStore(config.stateFile, tmpDir);
    const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
    const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex');

    let agyRuns = 0;
    let codexRuns = 0;

    const agyRunner: AgyRunnerLike = {
      async run(input) {
        agyRuns += 1;
        input.onProgress?.({ toolEvent: 'list_dir' });
        input.onProgress?.({ partialText: '正在汇总...' });
        return {
          replyText: `请 @Codex 执行第 ${agyRuns} 次任务\n[SEND_FILE:${tmpDir}/overview.html]`,
          conversationId: 'conv_test_1',
        };
      },
    };

    const codexRunner: CodexRunnerLike = {
      async run(input) {
        codexRuns += 1;
        input.onProgress?.({ partialText: '执行完成' });
        return {
          replyText: `完成第 ${codexRuns} 次任务，请 @Antigravity 验收`,
          sessionName: 'feishu-test',
        };
      },
      async closeSession() {
        return;
      },
    };

    const orchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot,
      codexBot,
      agyRunner,
      codexRunner,
      progressPatchIntervalMs: 1,
    });

    const userMsg: IncomingMessage = {
      botId: 'agy',
      messageId: 'om_user_1',
      chatId: 'oc_chat_1',
      chatType: 'group',
      senderType: 'user',
      senderOpenId: 'ou_human_1',
      senderUnionId: 'on_human_1',
      messageType: 'text',
      text: '帮我修复登录校验',
      mentionedSelf: true,
      mentions: [],
    };

    await orchestrator.handleIncomingMessage(userMsg);
    await orchestrator.handleIncomingMessage(userMsg);
    await flushMicrotasks();

    assert.equal(agyRuns, 2);
    assert.equal(codexRuns, 1);

    assert.ok(agyBot.patches.some((p) => p.markdown.includes('<at id="ou_codex_bot"></at>')));
    assert.ok(codexBot.patches.some((p) => p.markdown.includes('<at id="ou_agy_bot"></at>')));
    assert.equal(agyBot.uploadedFiles.length, 2);
    assert.equal(agyBot.uploadedFiles[0].rawPath, `${tmpDir}/overview.html`);
    assert.ok(agyBot.sent.some((m) => m.text.includes('接力上限')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Orchestrator handles /status once across both bots via shared messageId dedup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bridge-slash-'));
  try {
    const config = createTestConfig(tmpDir, 6);
    const stateStore = new StateStore(config.stateFile, tmpDir);
    const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
    const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex');

    const orchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot,
      codexBot,
    });

    const baseMsg = {
      messageId: 'om_slash_1',
      chatId: 'oc_chat_1',
      chatType: 'group' as const,
      senderType: 'user',
      senderOpenId: 'ou_human_1',
      senderUnionId: 'on_human_1',
      messageType: 'text',
      text: '/status',
      mentionedSelf: false,
      mentions: [],
    };

    await orchestrator.handleIncomingMessage({ ...baseMsg, botId: 'agy' });
    await orchestrator.handleIncomingMessage({ ...baseMsg, botId: 'codex' });

    assert.equal(agyBot.sent.length, 1);
    assert.equal(codexBot.sent.length, 0);
    assert.ok(agyBot.sent[0].text.includes(tmpDir));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runChildProcess idle watchdog keeps active processes alive and kills truly silent stalls', async () => {
  const activeRes = await runChildProcess(
    process.execPath,
    [
      '-e',
      'let n=0; const t=setInterval(()=>{ n++; console.log("tick-"+n); if(n===4){ clearInterval(t); } }, 80);',
    ],
    {
      cwd: os.tmpdir(),
      timeoutMs: 0,
      idleTimeoutMs: 320,
    },
  );
  assert.equal(activeRes.timedOut, false);
  assert.equal(activeRes.exitCode, 0);
  assert.ok(activeRes.stdout.includes('tick-4'));

  const stalledRes = await runChildProcess(
    process.execPath,
    ['-e', 'setTimeout(()=>{ console.log("late"); }, 1000);'],
    {
      cwd: os.tmpdir(),
      timeoutMs: 0,
      idleTimeoutMs: 160,
    },
  );
  assert.equal(stalledRes.timedOut, true);
  assert.equal(stalledRes.timeoutKind, 'idle');
});

test('Orchestrator does not relay @Codex inside 1-on-1 p2p DM chats', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bridge-p2p-'));
  try {
    const config = createTestConfig(tmpDir, 6);
    const stateStore = new StateStore(config.stateFile, tmpDir);
    const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
    const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex');

    let codexRuns = 0;
    const agyRunner: AgyRunnerLike = {
      async run() {
        return {
          replyText: '如果是在群里可以请 @Codex 协助，但这里仅作说明。',
          conversationId: 'conv_p2p_1',
        };
      },
    };
    const codexRunner: CodexRunnerLike = {
      async run() {
        codexRuns += 1;
        return { replyText: 'should not run', sessionName: 'feishu-test' };
      },
      async closeSession() {
        return;
      },
    };

    const orchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot,
      codexBot,
      agyRunner,
      codexRunner,
      progressPatchIntervalMs: 1,
    });

    const p2pMsg: IncomingMessage = {
      botId: 'agy',
      messageId: 'om_p2p_1',
      chatId: 'oc_p2p_chat',
      chatType: 'p2p',
      senderType: 'user',
      senderOpenId: 'ou_human_1',
      senderUnionId: 'on_human_1',
      messageType: 'text',
      text: '解释一下流程',
      mentionedSelf: true,
      mentions: [],
    };

    await orchestrator.handleIncomingMessage(p2pMsg);
    await flushMicrotasks();

    assert.equal(codexRuns, 0);
    assert.equal(codexBot.sent.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseEnvFile and mergeEnvContent preserve comments, update keys, quote spaces, and append new keys', () => {
  const template = [
    '# Bridge settings',
    'AGY_FEISHU_APP_ID=',
    'AGY_BOT_NAME=Antigravity',
    'ALLOWED_CHAT_IDS=oc_existing',
    '',
  ].join('\n');

  const merged = mergeEnvContent(template, {
    AGY_FEISHU_APP_ID: 'cli_123',
    AGY_BOT_NAME: 'My Antigravity Bot',
    NEW_CUSTOM_KEY: 'value#1',
  });

  assert.ok(merged.includes('# Bridge settings'));
  assert.ok(merged.includes('ALLOWED_CHAT_IDS=oc_existing'));
  assert.ok(merged.includes('AGY_FEISHU_APP_ID=cli_123'));
  assert.ok(merged.includes('AGY_BOT_NAME="My Antigravity Bot"'));
  assert.ok(merged.includes('NEW_CUSTOM_KEY="value#1"'));

  const parsed = parseEnvFile(merged);
  assert.equal(parsed.get('AGY_FEISHU_APP_ID'), 'cli_123');
  assert.equal(parsed.get('AGY_BOT_NAME'), 'My Antigravity Bot');
  assert.equal(parsed.get('ALLOWED_CHAT_IDS'), 'oc_existing');
  assert.equal(parsed.get('NEW_CUSTOM_KEY'), 'value#1');
});

test('parseSlashCommand supports Telegram @bot_username suffixes and formatTelegramAtMentions preserves code spans', () => {
  assert.deepEqual(parseSlashCommand('/status@my_agy_bot'), { kind: 'status' });
  assert.deepEqual(parseSlashCommand('/cwd@my_agy_bot 3'), { kind: 'cwd', arg: '3' });
  assert.deepEqual(parseSlashCommand('/stop@my_codex_bot'), { kind: 'stop' });

  const formatted = formatTelegramAtMentions(
    '请 @Codex 看一下 ` @Codex `，然后回复 @Antigravity。',
    [
      { names: ['Codex'], username: 'my_codex_bot', displayName: 'Codex' },
      { names: ['Antigravity'], username: 'my_agy_bot', displayName: 'Antigravity' },
    ],
  );
  assert.equal(
    formatted,
    '请 @my_codex_bot 看一下 ` @Codex `，然后回复 @my_agy_bot。',
  );
});

test('markdownToTelegramHtml converts Markdown safely without corrupting code blocks', () => {
  const md = [
    '## 执行结果',
    '> 状态正常 <ok>',
    '请查看 **核心改动** 与 [文档](https://example.com/docs?a=1&b=2)，变量 `x < y`。',
    '```ts',
    'const msg = "<b>raw</b> & @Codex";',
    '```',
  ].join('\n');

  const html = markdownToTelegramHtml(md, { title: '🤖 进度', footer: '耗时 3s' });
  assert.ok(html.includes('<b>🤖 进度</b>'));
  assert.ok(html.includes('<b>执行结果</b>'));
  assert.ok(html.includes('<blockquote>状态正常 &lt;ok&gt;</blockquote>'));
  assert.ok(html.includes('<b>核心改动</b>'));
  assert.ok(html.includes('<a href="https://example.com/docs?a=1&amp;b=2">文档</a>'));
  assert.ok(html.includes('<code>x &lt; y</code>'));
  assert.ok(html.includes('<pre><code>const msg = "<b>raw</b> &amp; @Codex";</code></pre>'.replace(/<b>/g, '&lt;b&gt;').replace(/<\/b>/g, '&lt;/b&gt;')));
  assert.ok(html.includes('<i>耗时 3s</i>'));
});

test('normalizeTelegramUpdate handles DM, group @mention, reply-to-bot, forum threads, and ignores bots', () => {
  const identity = {
    botId: 'agy' as const,
    botUserId: '10001',
    username: 'agy_bridge_bot',
    displayName: 'Antigravity',
    configName: 'Antigravity',
  };

  assert.equal(
    normalizeTelegramUpdate(
      {
        update_id: 1,
        message: {
          message_id: 10,
          chat: { id: -1001, type: 'supergroup' },
          from: { id: 10002, is_bot: true, username: 'codex_bot' },
          text: 'bot message',
        },
      },
      identity,
    ),
    null,
  );

  const dm = normalizeTelegramUpdate(
    {
      update_id: 2,
      message: {
        message_id: 11,
        chat: { id: 999, type: 'private' },
        from: { id: 999, is_bot: false, username: 'alice' },
        text: 'hello',
      },
    },
    identity,
  );
  assert.ok(dm);
  assert.equal(dm.channel, 'telegram');
  assert.equal(dm.chatType, 'p2p');
  assert.equal(dm.mentionedSelf, true);
  assert.equal(dm.messageId, '999:11');
  assert.equal(dm.senderDisplayName, '@alice');

  const groupMention = normalizeTelegramUpdate(
    {
      update_id: 3,
      message: {
        message_id: 12,
        message_thread_id: 77,
        chat: { id: -10088, type: 'supergroup' },
        from: { id: 555, is_bot: false, first_name: 'Bob' },
        text: '@agy_bridge_bot 检查构建',
        entities: [{ type: 'mention', offset: 0, length: 15 }],
      },
    },
    identity,
  );
  assert.ok(groupMention);
  assert.equal(groupMention.chatType, 'group');
  assert.equal(groupMention.mentionedSelf, true);
  assert.equal(groupMention.threadId, '77');
  assert.equal(groupMention.text, '检查构建');

  const replyToBot = normalizeTelegramUpdate(
    {
      update_id: 4,
      message: {
        message_id: 13,
        chat: { id: -10088, type: 'group' },
        from: { id: 555, is_bot: false, first_name: 'Bob' },
        text: '继续处理',
        reply_to_message: { message_id: 10, from: { id: 10001, is_bot: true } },
      },
    },
    identity,
  );
  assert.ok(replyToBot);
  assert.equal(replyToBot.mentionedSelf, true);
  assert.equal(replyToBot.parentId, '-10088:10');
});

test('Orchestrator in telegram mode isolates tg: sessions, enforces allowlists, relays via @username, and blocks DM relay', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-bridge-test-'));
  try {
    const config: AppConfig = {
      ...createTestConfig(tmpDir, 2),
      feishuEnabled: false,
      telegramEnabled: true,
      telegram: {
        agyBot: { id: 'agy', name: 'Antigravity', token: 'tg_agy_tok' },
        codexBot: { id: 'codex', name: 'Codex', token: 'tg_codex_tok' },
        allowedChatIds: new Set(['-100123']),
        allowedUserIds: new Set(['42']),
        apiBaseUrl: 'https://api.telegram.org',
      },
    };
    const stateStore = new StateStore(config.stateFile, tmpDir);
    const agyBot = new MockBotMessenger('agy', '1001', 'Antigravity', 'telegram', 'agy_test_bot');
    const codexBot = new MockBotMessenger('codex', '1002', 'Codex', 'telegram', 'codex_test_bot');

    let agyRuns = 0;
    let codexRuns = 0;
    const agyRunner: AgyRunnerLike = {
      async run(input) {
        agyRuns += 1;
        assert.equal(input.channel, 'telegram');
        return { replyText: '请 @Codex 处理这个 bug', conversationId: 'conv_tg_1' };
      },
    };
    const codexRunner: CodexRunnerLike = {
      async run(input) {
        codexRuns += 1;
        assert.equal(input.channel, 'telegram');
        return { replyText: '已修复，请 @Antigravity 验收', sessionName: 'feishu-tg' };
      },
      async closeSession() {
        return;
      },
    };

    const orchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot,
      codexBot,
      agyRunner,
      codexRunner,
      progressPatchIntervalMs: 1,
    });

    assert.equal(orchestrator.getSessionKey({ chatId: '-100123' }), 'tg:-100123');

    // Unauthorized user is ignored
    await orchestrator.handleIncomingMessage({
      channel: 'telegram',
      botId: 'agy',
      messageId: '-100123:1',
      chatId: '-100123',
      chatType: 'group',
      senderType: 'user',
      senderUserId: '999',
      senderOpenId: '999',
      messageType: 'text',
      text: 'hi',
      mentionedSelf: true,
      mentions: [],
    });
    await flushMicrotasks(10);
    assert.equal(agyRuns, 0);

    // Authorized user triggers group relay
    await orchestrator.handleIncomingMessage({
      channel: 'telegram',
      botId: 'agy',
      messageId: '-100123:2',
      chatId: '-100123',
      chatType: 'group',
      senderType: 'user',
      senderUserId: '42',
      senderOpenId: '42',
      senderDisplayName: '@owner',
      messageType: 'text',
      text: '排查问题',
      mentionedSelf: true,
      mentions: [],
    });
    await flushMicrotasks();

    assert.equal(agyRuns, 2);
    assert.equal(codexRuns, 1);
    assert.ok(agyBot.patches.some((p) => p.markdown.includes('@codex_test_bot')));
    assert.ok(codexBot.patches.some((p) => p.markdown.includes('@agy_test_bot')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadConfig validates Feishu-only, Telegram-only, dual-channel, and rejects partial configs', () => {
  const keys = [
    'AGY_FEISHU_APP_ID',
    'AGY_FEISHU_APP_SECRET',
    'CODEX_FEISHU_APP_ID',
    'CODEX_FEISHU_APP_SECRET',
    'TELEGRAM_AGY_BOT_TOKEN',
    'TELEGRAM_CODEX_BOT_TOKEN',
    'TELEGRAM_PROXY_URL',
  ] as const;
  const saved = new Map<string, string | undefined>(keys.map((k) => [k, process.env[k]]));

  try {
    for (const k of keys) delete process.env[k];

    assert.throws(() => loadConfig({ requireBothApps: true, envFile: '/nonexistent/.env' }), /No messaging channel/);

    process.env.TELEGRAM_AGY_BOT_TOKEN = '111:AAA';
    assert.throws(() => loadConfig({ requireBothApps: true, envFile: '/nonexistent/.env' }), /Incomplete Telegram/);

    process.env.TELEGRAM_CODEX_BOT_TOKEN = '222:BBB';
    process.env.TELEGRAM_PROXY_URL = 'http://127.0.0.1:1082';
    const tgOnly = loadConfig({ requireBothApps: true, envFile: '/nonexistent/.env' });
    assert.equal(tgOnly.feishuEnabled, false);
    assert.equal(tgOnly.telegramEnabled, true);
    assert.equal(tgOnly.telegram?.proxyUrl, 'http://127.0.0.1:1082');

    process.env.AGY_FEISHU_APP_ID = 'cli_1';
    process.env.AGY_FEISHU_APP_SECRET = 'sec_1';
    process.env.CODEX_FEISHU_APP_ID = 'cli_2';
    process.env.CODEX_FEISHU_APP_SECRET = 'sec_2';
    const both = loadConfig({ requireBothApps: true, envFile: '/nonexistent/.env' });
    assert.equal(both.feishuEnabled, true);
    assert.equal(both.telegramEnabled, true);
  } finally {
    for (const k of keys) {
      const val = saved.get(k);
      if (val === undefined) delete process.env[k];
      else process.env[k] = val;
    }
  }
});

test('Orchestrator caps intermediate patches and falls back to sendMarkdownCard when final patch fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-patch-fallback-'));
  try {
    const config = createTestConfig(tmpDir, 2);
    const stateStore = new StateStore(config.stateFile, tmpDir);
    const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
    const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex');

    const agyRunner: AgyRunnerLike = {
      async run(input) {
        for (let i = 1; i <= 6; i += 1) {
          input.onProgress?.({ toolEvent: `step-${i}`, partialText: `chunk-${i}` });
          await new Promise((r) => setTimeout(r, 8));
        }
        agyBot.patchShouldFail = true;
        return { replyText: '最终完整答复内容', conversationId: 'conv_fallback_1' };
      },
    };
    const codexRunner: CodexRunnerLike = {
      async run() {
        return { replyText: 'ok', sessionName: 's' };
      },
      async closeSession() {
        return;
      },
    };

    const orchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot,
      codexBot,
      agyRunner,
      codexRunner,
      progressPatchIntervalMs: 1,
      maxProgressPatches: 2,
      maxProgressCards: 1,
      finalNewMessageAfterSec: 999,
    });

    await orchestrator.handleIncomingMessage({
      botId: 'agy',
      messageId: 'om_patch_fb_1',
      chatId: 'oc_chat_fb',
      chatType: 'group',
      senderType: 'user',
      senderOpenId: 'ou_human_1',
      senderUnionId: 'on_human_1',
      messageType: 'text',
      text: '测试补丁失败兜底',
      mentionedSelf: true,
      mentions: [],
    });
    await flushMicrotasks();

    // 2 intermediate patches + 1 cap-notice patch + 1 failed final patch attempt = 4 patches total
    assert.equal(agyBot.patches.length, 4);
    for (const patch of agyBot.patches.slice(0, 2)) {
      assert.match(patch.opts?.footer ?? '', /^⏱️ 已耗时 \d+s · 发送 `\/stop` 可中断$/);
    }
    assert.ok(agyBot.patches.some((p) => p.opts?.footer?.includes('任务仍在后台执行')));
    // Initial progress card + fallback new final card = 2 sent messages
    assert.equal(agyBot.sent.length, 2);
    assert.equal(agyBot.sent[0].footer, '⏱️ 已耗时 0s · 发送 `/stop` 可中断');
    assert.ok(agyBot.sent[1].text.includes('最终完整答复内容'));
    assert.equal(agyBot.sent[1].replyTo, 'om_patch_fb_1');
    assert.match(agyBot.sent[1].footer ?? '', /^✅ 完成 · 耗时 \d+s$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Orchestrator sends a fresh final notification card when elapsed >= finalNewMessageAfterSec', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-fresh-final-'));
  try {
    const config = createTestConfig(tmpDir, 2);
    const stateStore = new StateStore(config.stateFile, tmpDir);
    const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
    const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex');

    const agyRunner: AgyRunnerLike = {
      async run() {
        await new Promise((r) => setTimeout(r, 40));
        return { replyText: '长任务最终结论', conversationId: 'conv_long_1' };
      },
    };
    const codexRunner: CodexRunnerLike = {
      async run() {
        return { replyText: 'ok', sessionName: 's' };
      },
      async closeSession() {
        return;
      },
    };

    const orchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot,
      codexBot,
      agyRunner,
      codexRunner,
      progressPatchIntervalMs: 500,
      finalNewMessageAfterSec: 1,
    });

    await orchestrator.handleIncomingMessage({
      botId: 'agy',
      messageId: 'om_fresh_1',
      chatId: 'oc_chat_fresh',
      chatType: 'p2p',
      senderType: 'user',
      senderOpenId: 'ou_human_1',
      senderUnionId: 'on_human_1',
      messageType: 'text',
      text: '长任务测试',
      mentionedSelf: true,
      mentions: [],
    });
    await flushMicrotasks();

    assert.equal(agyBot.sent.length, 2);
    assert.ok(agyBot.sent[1].text.includes('长任务最终结论'));
    assert.match(agyBot.sent[1].footer ?? '', /^✅ 完成 · 耗时 \d+s$/);
    const archivedProgress = agyBot.patches.find((p) => p.markdown.includes('完整结果已发送至下方新消息'));
    assert.match(archivedProgress?.opts?.footer ?? '', /^⏱️ 耗时 \d+s$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Orchestrator.shutdown aborts active runs and updates in-flight progress card', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-shutdown-'));
  try {
    const config = createTestConfig(tmpDir, 2);
    const stateStore = new StateStore(config.stateFile, tmpDir);
    const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
    const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex');

    let signalAborted = false;
    const agyRunner: AgyRunnerLike = {
      run(input) {
        return new Promise((_resolve, reject) => {
          input.signal?.addEventListener('abort', () => {
            signalAborted = true;
            reject(new Error('aborted'));
          });
        });
      },
    };
    const codexRunner: CodexRunnerLike = {
      async run() {
        return { replyText: 'ok', sessionName: 's' };
      },
      async closeSession() {
        return;
      },
    };

    const orchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot,
      codexBot,
      agyRunner,
      codexRunner,
      progressPatchIntervalMs: 500,
    });

    await orchestrator.handleIncomingMessage({
      botId: 'agy',
      messageId: 'om_sd_1',
      chatId: 'oc_chat_sd',
      chatType: 'p2p',
      senderType: 'user',
      senderOpenId: 'ou_human_1',
      senderUnionId: 'on_human_1',
      messageType: 'text',
      text: '运行中',
      mentionedSelf: true,
      mentions: [],
    });
    await flushMicrotasks(10);

    await orchestrator.shutdown('测试重启中断通知');
    await flushMicrotasks(10);

    assert.equal(signalAborted, true);
    assert.ok(agyBot.patches.some((p) => p.markdown.includes('测试重启中断通知')));
    assert.equal(agyBot.sent.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AgyStreamAccumulator separates multi-turn agent responses by step_index and emits phase status lines', () => {
  const acc = new AgyStreamAccumulator();
  const updates: Array<{ statusLine?: string; toolEvent?: string; partialText?: string }> = [];
  const onProgress = (u: { statusLine?: string; toolEvent?: string; partialText?: string }) => {
    updates.push(u);
  };

  acc.handleEvent(
    { event: 'step_update', step_update: { step_index: 1, step_type: 'thinking', state: 'ACTIVE' } },
    onProgress,
  );
  acc.handleEvent(
    { event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', text_delta: '第一段分析' } },
    onProgress,
  );
  acc.handleEvent(
    {
      event: 'step_update',
      step_update: { step_index: 3, step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file' },
    },
    onProgress,
  );
  acc.handleEvent(
    { event: 'step_update', step_update: { step_index: 3, step_type: 'tool', state: 'DONE' } },
    onProgress,
  );
  acc.handleEvent(
    { event: 'step_update', step_update: { step_index: 4, step_type: 'agent_response', text_delta: '第二段结论' } },
    onProgress,
  );

  assert.equal(acc.streamedText, '第一段分析\n\n第二段结论');
  assert.ok(updates.some((u) => u.statusLine === '正在思考与规划...'));
  assert.ok(updates.some((u) => u.statusLine === '正在执行工具...' && u.toolEvent === 'read_file'));
  assert.ok(updates.some((u) => u.statusLine === '工具执行完成，继续分析中...'));
  assert.ok(updates.some((u) => u.statusLine === '正在生成回复...'));
});

test('isTransientFeishuNetworkError classifies transient TLS/socket/5xx errors vs permanent 4xx errors', () => {
  const nestedConnReset = Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('disconnected before secure TLS connection was established'), {
      code: 'ECONNRESET',
    }),
  });
  assert.equal(isTransientFeishuNetworkError(nestedConnReset), true);
  assert.equal(isTransientFeishuNetworkError(new Error('socket hang up')), true);
  assert.equal(isTransientFeishuNetworkError({ response: { status: 503 } }), true);
  assert.equal(
    isTransientFeishuNetworkError({ response: { status: 400, data: { code: 99991672, msg: 'no perm' } } }),
    false,
  );
  assert.equal(isTransientFeishuNetworkError(new Error('invalid argument')), false);
});

test('withFeishuRetry retries transient errors and rejects permanent errors immediately', async () => {
  let transientCalls = 0;
  const recovered = await withFeishuRetry(
    async () => {
      transientCalls += 1;
      if (transientCalls <= 2) {
        throw Object.assign(new Error('TLS reset'), { cause: { code: 'ECONNRESET' } });
      }
      return 'ok';
    },
    'test:transient',
    [5, 5],
  );
  assert.equal(recovered, 'ok');
  assert.equal(transientCalls, 3);

  let permCalls = 0;
  await assert.rejects(
    () =>
      withFeishuRetry(
        async () => {
          permCalls += 1;
          throw { response: { status: 400, data: { code: 99991672 } } };
        },
        'test:perm',
        [5, 5],
      ),
    (err: unknown) => (err as { response?: { status?: number } })?.response?.status === 400,
  );
  assert.equal(permCalls, 1);
});

test('Orchestrator rotates to a fresh progress card when maxProgressPatches is reached', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-rotate-'));
  try {
    const config = createTestConfig(tmpDir, 2);
    const stateStore = new StateStore(config.stateFile, tmpDir);
    const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
    const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex');

    const agyRunner: AgyRunnerLike = {
      async run(input) {
        for (let i = 1; i <= 5; i += 1) {
          input.onProgress?.({ toolEvent: `tool-${i}`, partialText: `part-${i}` });
          await new Promise((r) => setTimeout(r, 10));
        }
        return { replyText: '全部执行完成', conversationId: 'conv_rotate_1' };
      },
    };
    const codexRunner: CodexRunnerLike = {
      async run() {
        return { replyText: 'ok', sessionName: 's' };
      },
      async closeSession() {
        return;
      },
    };

    const orchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot,
      codexBot,
      agyRunner,
      codexRunner,
      progressPatchIntervalMs: 1,
      maxProgressPatches: 2,
      maxProgressCards: 3,
      finalNewMessageAfterSec: 999,
    });

    await orchestrator.handleIncomingMessage({
      botId: 'agy',
      messageId: 'om_rot_1',
      chatId: 'oc_chat_rot',
      chatType: 'p2p',
      senderType: 'user',
      senderOpenId: 'ou_human_1',
      senderUnionId: 'on_human_1',
      messageType: 'text',
      text: '长任务续卡测试',
      mentionedSelf: true,
      mentions: [],
    });
    await flushMicrotasks();

    // Initial progress card + at least 1 rotated progress card
    assert.ok(agyBot.sent.length >= 2);
    const firstCardId = agyBot.sent[0].id;
    const secondCardId = agyBot.sent[1].id;
    assert.notEqual(firstCardId, secondCardId);
    assert.ok(
      agyBot.patches.some(
        (p) => p.messageId === firstCardId && p.opts?.footer?.includes('最新实时进度见下方续卡'),
      ),
    );
    assert.ok(
      agyBot.patches.some(
        (p) => p.messageId === secondCardId && p.markdown.includes('全部执行完成'),
      ),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Orchestrator includes live running task summary in queued notice card', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-queue-live-'));
  try {
    const config = createTestConfig(tmpDir, 2);
    const stateStore = new StateStore(config.stateFile, tmpDir);
    const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
    const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex');

    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let runs = 0;

    const agyRunner: AgyRunnerLike = {
      async run(input) {
        runs += 1;
        if (runs === 1) {
          input.onProgress?.({ statusLine: '正在执行工具...', toolEvent: 'edit_file (revise_all.py)' });
          await firstDone;
          return { replyText: '第一条完成', conversationId: 'conv_q_1' };
        }
        return { replyText: '第二条完成', conversationId: 'conv_q_1' };
      },
    };
    const codexRunner: CodexRunnerLike = {
      async run() {
        return { replyText: 'ok', sessionName: 's' };
      },
      async closeSession() {
        return;
      },
    };

    const orchestrator = new Orchestrator({
      config,
      stateStore,
      agyBot,
      codexBot,
      agyRunner,
      codexRunner,
      progressPatchIntervalMs: 500,
    });

    await orchestrator.handleIncomingMessage({
      botId: 'agy',
      messageId: 'om_q_1',
      chatId: 'oc_chat_q',
      chatType: 'p2p',
      senderType: 'user',
      senderOpenId: 'ou_human_1',
      senderUnionId: 'on_human_1',
      messageType: 'text',
      text: '重活任务',
      mentionedSelf: true,
      mentions: [],
    });
    await flushMicrotasks(10);

    await orchestrator.handleIncomingMessage({
      botId: 'agy',
      messageId: 'om_q_2',
      chatId: 'oc_chat_q',
      chatType: 'p2p',
      senderType: 'user',
      senderOpenId: 'ou_human_1',
      senderUnionId: 'on_human_1',
      messageType: 'text',
      text: '啥进度了',
      mentionedSelf: true,
      mentions: [],
    });
    await flushMicrotasks(10);

    const queueCard = agyBot.sent.find((m) => m.text.includes('前面有 **1** 个任务执行中'));
    assert.ok(queueCard);
    assert.ok(queueCard.text.includes('当前任务进展'));
    assert.ok(queueCard.text.includes('edit_file (revise_all.py)'));

    releaseFirst();
    await flushMicrotasks();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
