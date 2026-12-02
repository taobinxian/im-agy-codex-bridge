import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, type AppConfig, type BotId } from '../config.js';
import { mergeEnvContent, parseEnvFile } from '../scripts/setup.js';
import type {
  IncomingMessage,
  MarkdownCardOptions,
  SendLocalFileResult,
  SendMarkdownCardOptions,
} from '../feishu/bot-client.js';
import {
  chunkMessage,
  extractFileDirectives,
  extractPeerMentions,
  formatFeishuAtMentions,
  formatFeishuCardAtMentions,
  parseSlashCommand,
  validateSendableFilePath,
} from '../mentions.js';
import { Orchestrator, type AgyRunnerLike, type BotMessenger, type CodexRunnerLike } from '../orchestrator.js';
import { runChildProcess } from '../runners/process-utils.js';
import { StateStore } from '../state.js';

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
  readonly sent: Array<{ chatId: string; text: string; replyTo?: string; id: string }> = [];
  readonly patches: Array<{ messageId: string; markdown: string; opts?: MarkdownCardOptions }> = [];
  readonly uploadedFiles: Array<{ chatId: string; rawPath: string; replyTo?: string }> = [];
  private seq = 0;

  constructor(
    readonly id: BotId,
    readonly openId: string,
    readonly displayName: string,
  ) {}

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
    this.sent.push({ chatId, text: markdown, replyTo: opts?.replyToMessageId, id });
    return [id];
  }

  async updateMarkdownCard(
    messageId: string,
    markdown: string,
    opts?: MarkdownCardOptions,
  ): Promise<void> {
    this.patches.push({ messageId, markdown, opts });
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
      idleTimeoutMs: 220,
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
      idleTimeoutMs: 120,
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
