import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { loadConfig, type AppConfig, type BotId } from '../config.js';
import type { ChannelKind } from '../channels/types.js';
import { mergeEnvContent, parseEnvFile } from '../scripts/setup.js';
import {
  BotClient,
  createFeishuAgentMessenger,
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
import { Orchestrator, shouldDispatchParallelWorker, type AgyRunnerLike, type BotMessenger, type CodexRunnerLike } from '../orchestrator.js';
import {
  APPEND_ONLY_INITIAL_PROGRESS,
  AppendOnlyProgressLog,
  describeFriendlyAction,
  formatElapsedDuration,
  renderFriendlyErrorCard,
  renderFriendlyProgressBody,
} from '../progress.js';
import { AgyRunner, AgyStreamAccumulator, buildAgyPrompt, type AgyRunInput } from '../runners/agy-runner.js';
import { buildCodexSessionName, CodexRunner, isRecoverableCodexSessionError, type CodexRunInput } from '../runners/codex-runner.js';
import { parsePsCpuTimeSeconds, runChildProcess, type RunnerProgress, type SpawnResult } from '../runners/process-utils.js';
import { StateStore } from '../state.js';
import { normalizeTelegramUpdate } from '../telegram/bot-client.js';
import { markdownToTelegramHtml } from '../telegram/format.js';

test('formatElapsedDuration rounds and formats seconds, minutes, and hours in Chinese', () => {
  const cases = [[-5, '0秒'], [0, '0秒'], [42, '42秒'], [59.6, '1分钟'], [120, '2分钟'],
    [93, '1分33秒'], [3600, '1小时'], [7261, '2小时1分']] as const;
  for (const [seconds, expected] of cases) assert.equal(formatElapsedDuration(seconds), expected);
});

test('renderFriendlyErrorCard keeps raw diagnostics in technical cards and gives friendly recovery guidance', () => {
  const input = { style: 'friendly', botName: 'Codex', elapsedSec: 93, lastStage: '  核对订单  ' } as const;
  assert.deepEqual(renderFriendlyErrorCard({ ...input, rawError: '任务已被用户通过 /stop 中断。' }), {
    body: '⏹️ **任务已按你的指令取消**\n\n> 取消前停在：核对订单',
    footer: '⏹️ 已取消 · 用时 1分33秒', template: 'grey',
  });
  const idle = renderFriendlyErrorCard({ ...input, chatType: 'group', rawError: 'Codex 执行超时（连续 90s 无任何输出）' });
  assert.equal(idle.template, 'orange');
  assert.equal(idle.footer, '⏱️ 已超时暂停 · 用时 1分33秒');
  assert.match(idle.body, /等待超时，已自动暂停[\s\S]+中止前停在：核对订单[\s\S]+回复 `@Codex 继续` 即可接着处理/);
  const wall = renderFriendlyErrorCard({ ...input, chatType: 'p2p', lastStage: ' ', queuedAfter: 2, rawError: '执行超时（总耗时超过 120s 上限）' });
  assert.equal(wall.template, 'orange');
  assert.equal(wall.footer, idle.footer);
  assert.match(wall.body, /耗时超过上限，已自动暂停[\s\S]+直接回复「继续」即可接着处理。\n\n📌 队列里还有 \*\*2\*\* 条待处理消息/);
  assert.doesNotMatch(wall.body, /中止前停在|@Codex/);

  const rawError = `\n 未找到   工作目录\n\n ${'x'.repeat(350)} \n`;
  const failure = renderFriendlyErrorCard({ ...input, rawError });
  assert.equal(failure.template, 'red');
  assert.equal(failure.footer, '❌ 执行异常 · 用时 1分33秒');
  assert.match(failure.body, /Codex 处理任务时遇到异常[\s\S]+发生阶段：核对订单[\s\S]+发送 `\/status`/);
  const summary = /^> 错误摘要：(.*)$/m.exec(failure.body)?.[1];
  assert.equal(summary?.length, 300);
  assert.match(summary ?? '', /^未找到 工作目录 x+\.\.\.$/);
  assert.deepEqual(renderFriendlyErrorCard({ ...input, rawError, style: 'technical', queuedAfter: 2 }), {
    body: `❌ **Codex 执行出错**：\n\n\`\`\`text\n${rawError}\n\`\`\``,
    footer: '❌ 失败 · 用时 1分33秒', template: 'red',
  });
});

test('describeFriendlyAction classifies tools and shell hints without revealing their raw details', () => {
  const cases: Array<[string, string[]]> = [
    ['正在生成文档与页面', ['write_file (/tmp/brief.PDF)', 'apply_edits (/tmp/page.html)', 'apply_patch (/tmp/deck.pptx)']],
    ['正在整理和编写内容', ['edit_file (/tmp/brief.md)', 'replace_file_content', 'multi_replace_file_content']],
    ['正在查阅相关资料', ['read_file', 'view_file', 'fast_read_slices', 'fast_quick_outline', 'mcp_agy-fast_fast_read_slices',
      'find_by_name', 'grep_search', 'list_dir', 'batch_search', 'Read file /tmp/brief.md', 'List files in /tmp', 'Search for pytest']],
    ['正在联网检索资料', ['search_web', 'read_url_content', 'web_search']],
    ['正在跟进后台制作进度', ['manage_task', 'schedule']],
    ['正在协同处理子任务', ['invoke_subagent', 'send_message']],
    ['正在后台制作成品（较复杂，可能需要几分钟）', ['run_command (acpx codex exec)']],
    ['正在读取或同步钉钉信息', ['run_command (dws doc read_file /tmp/notes)', 'Run command: dingtalk sync']],
    ['正在连接服务器并处理部署配置', ['run_command (ssh root@server nginx -t)', 'run_command (scp site.html root@server:/opt/)']],
    ['正在自查与验证成品效果', ['run_command (pytest /tmp/test_report.py)', 'run_checks (vitest)', 'mcp_agy-fast_fast_run_checks (curl https://example.com)', 'npm test', 'Run `playwright screenshot`']],
    ['正在排版并导出文件', ['run_command (pandoc /tmp/draft.md -o /tmp/out.pdf)', '/bin/zsh -lc "soffice /tmp/draft.docx"']],
    ['正在处理本地文件与任务', ['run_command (git status /tmp/repo)', 'exec_command (ls /tmp/repo)']],
    ['正在处理任务细节', ['unknown_tool (/tmp/read_file.pdf)', 'unknown_tool (pytest)']],
  ];
  for (const [expected, events] of cases) {
    for (const event of events) assert.equal(describeFriendlyAction(event), expected, event);
  }
});

test('renderFriendlyProgressBody keeps the three most recent distinct phases and reassures after 90 seconds', () => {
  const opts = {
    statusLine: '正在处理任务...',
    toolEvents: ['schedule', 'read_file', 'view_file', 'web_search', 'edit_file', 'grep_search'],
    partialText: '', elapsedSec: 90, livePreviewLimit: 5,
  };
  const expected = [
    '⏳ 正在查阅相关资料...',
    '**当前进展**\n- 正在联网检索资料\n- 正在整理和编写内容\n- 正在查阅相关资料',
  ].join('\n\n');
  assert.equal(renderFriendlyProgressBody({ ...opts, elapsedSec: 89 }), expected);
  assert.equal(renderFriendlyProgressBody(opts),
    `${expected}\n\n> 任务较复杂，正在后台持续处理中，做好后会直接发消息通知你，可以先忙别的。`);
  assert.equal(renderFriendlyProgressBody({ ...opts, elapsedSec: 1, toolEvents: [] }), '⏳ 正在处理任务...');
  assert.equal(renderFriendlyProgressBody({ ...opts, elapsedSec: 1, toolEvents: ['run_command (codex)'] }),
    '⏳ 正在后台制作成品（较复杂，可能需要几分钟）');
  assert.equal(renderFriendlyProgressBody({ ...opts, partialText: '  这是最终回复内容  ' }),
    '> ✍️ 正在整理最终回复...\n\n...(前文已省略)...\n终回复内容 ▌');
  assert.equal(renderFriendlyProgressBody({ ...opts, partialText: '  短回复  ' }), '> ✍️ 正在整理最终回复...\n\n短回复 ▌');
});

test('renderFriendlyProgressBody keeps concrete steps visible until the streamed reply is final', () => {
  const steps = [
    { title: '收集订单', status: 'done' as const },
    { title: '核对订单金额', status: 'in_progress' as const },
    { title: '汇总差异', status: 'pending' as const },
    { title: '核对已取消订单', status: 'skipped' as const },
    { title: '下载历史账单', status: 'failed' as const },
  ];
  const opts = {
    focus: ' 正在核对上周的订单金额 ', steps, toolEvents: ['view_file', 'edit_file'],
    partialText: '  ', elapsedSec: 89, livePreviewLimit: 5,
  };
  const checklist = '**任务进度**\n- ✅ 收集订单\n- 🔄 核对订单金额\n- ⬜ 汇总差异\n- ⏭️ 核对已取消订单\n- ⚠️ 下载历史账单';
  const body = `⏳ 当前正在：**正在核对上周的订单金额**\n\n${checklist}`;
  const reassurance = '> 任务较复杂，正在后台持续处理中，做好后会直接发消息通知你，可以先忙别的。';
  const activeStepOpts = { ...opts, focus: '  ' };
  assert.equal(renderFriendlyProgressBody(opts), body);
  assert.equal(renderFriendlyProgressBody(activeStepOpts), `⏳ 当前正在：**核对订单金额**\n\n${checklist}`);
  assert.equal(renderFriendlyProgressBody({ ...opts, elapsedSec: 90 }), `${body}\n\n${reassurance}`);
  assert.equal(renderFriendlyProgressBody({ ...opts, elapsedSec: 90, partialText: ' 已发现两处金额差异 ' }),
    `${body}\n\n> ...(前文已省略)...\n处金额差异 ▌\n\n${reassurance}`);
  const finished = steps.map((s) => s.status === 'in_progress' || s.status === 'pending'
    ? { ...s, status: 'done' as const }
    : s);
  const finishedOpts = { ...opts, steps: finished, elapsedSec: 90, partialText: ' 两处差异 ' };
  assert.equal(renderFriendlyProgressBody(finishedOpts), '> ✍️ 正在整理最终回复...\n\n两处差异 ▌');
});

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

test('loadConfig defaults invalid Codex session limits to 32 MiB and preserves zero', (t) => {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  for (const [value, expected] of [['', 32], ['-1', 32], ['0oops', 32], ['0', 0], ['16', 16]] as const) {
    process.env = { CODEX_SESSION_MAX_MB: value, WEIXIN_ENABLED: 'false' };
    const config = loadConfig({ requireBothApps: false, envFile: '/nonexistent/.env' });
    assert.equal(config.codexSessionMaxMb, expected, value);
  }
});

test('loadConfig trims AGY_PROJECT and treats empty or whitespace values as unset', (t) => {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  const read = (value: string) => {
    process.env = { AGY_PROJECT: value, WEIXIN_ENABLED: 'false' };
    return loadConfig({ requireBothApps: false, envFile: '/nonexistent/.env' }).agyProject;
  };
  assert.equal(read('  日常任务  '), '日常任务');
  assert.equal(read(''), undefined);
  assert.equal(read('  \t '), undefined);
});

test('loadConfig defaults Feishu long-task cards to five minutes and accepts overrides', () => {
  const previous = process.env.FEISHU_LONG_TASK_CARD_INTERVAL_SEC;
  const options = { requireBothApps: false, envFile: '/nonexistent/.env' };
  try {
    delete process.env.FEISHU_LONG_TASK_CARD_INTERVAL_SEC;
    assert.equal(loadConfig(options).feishuLongTaskCardIntervalSec, 300);
    process.env.FEISHU_LONG_TASK_CARD_INTERVAL_SEC = '180';
    assert.equal(loadConfig(options).feishuLongTaskCardIntervalSec, 180);
    process.env.FEISHU_LONG_TASK_CARD_INTERVAL_SEC = '0';
    assert.equal(loadConfig(options).feishuLongTaskCardIntervalSec, 0);
  } finally {
    if (previous === undefined) delete process.env.FEISHU_LONG_TASK_CARD_INTERVAL_SEC;
    else process.env.FEISHU_LONG_TASK_CARD_INTERVAL_SEC = previous;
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

async function captureAgySessionArgs(t: TestContext, agyProject?: string, conversationId?: string) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-agy-project-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const agyBin = path.join(cwd, 'fake-agy');
  fs.writeFileSync(agyBin, [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2);',
    'require("node:fs").appendFileSync("argv.jsonl", JSON.stringify(args) + "\\n");',
    'if (args.includes("expired")) process.exit(1);',
    'console.log(JSON.stringify({ response: "ok" }));',
  ].join('\n'), { mode: 0o755 });
  const config = { ...createTestConfig(cwd), agyBin, agyProject };
  await new AgyRunner(config).run({
    cwd, conversationId, prompt: '你好', senderName: '用户', senderRole: 'user', recentMessages: [],
  });
  return fs.readFileSync(path.join(cwd, 'argv.jsonl'), 'utf8').trim().split('\n').map((line) => {
    const args: string[] = JSON.parse(line);
    return args.flatMap((arg, i) => arg === '--conversation' || arg === '--project' ? [arg, args[i + 1]] : []);
  });
}

test('AgyRunner passes AGY_PROJECT when starting a conversation', async (t) => {
  assert.deepEqual(await captureAgySessionArgs(t, '日常任务'), [['--project', '日常任务']]);
});

test('AgyRunner omits AGY_PROJECT when resuming an existing conversation', async (t) => {
  assert.deepEqual(await captureAgySessionArgs(t, '日常任务', 'existing'), [['--conversation', 'existing']]);
});

test('AgyRunner passes AGY_PROJECT only on the fresh retry after a failed resume', async (t) => {
  const project = 'bb894ce4-2bc1-43c9-9ea4-06840cf349c2';
  assert.deepEqual(await captureAgySessionArgs(t, project, 'expired'), [
    ['--conversation', 'expired'],
    ['--project', project],
  ]);
});

test('AgyRunner omits --project when AGY_PROJECT is unset', async (t) => {
  assert.deepEqual(await captureAgySessionArgs(t), [[]]);
});

test('buildAgyPrompt asks for concrete progress in plain Chinese on every channel', () => {
  const config = createTestConfig(os.tmpdir());
  const channels: ChannelKind[] = ['feishu', 'telegram', 'dingtalk', 'weixin', 'wecom'];
  const instruction = '执行多步骤或耗时任务时，请调用 `update_steps`（列出 3～6 个通俗中文步骤）和 `update_focus`（说明此刻具体在做什么），面向普通用户用大白话表达，避免出现英文工具名、文件名或技术术语。';
  for (const channel of channels) {
    const prompt = buildAgyPrompt({
      cwd: os.tmpdir(), prompt: '核对订单', senderName: '用户', senderRole: 'user', channel, recentMessages: [],
    }, config);
    assert.ok(prompt.includes(instruction), channel);
    assert.ok(prompt.includes('【定时提醒红线】'), channel);
    assert.ok(prompt.includes('严禁使用 schedule 挂分钟级/小时级延时提醒'), channel);
  }
});

test('isRecoverableCodexSessionError distinguishes stale sessions from unrelated failures', () => {
  for (const detail of [
    'Internal error',
    "Cannot change this thread's model provider from 'custom' to 'openai' on resume",
    'Model provider mismatch on resume',
    'QUEUE_RUNTIME_PROMPT_FAILED',
    'Queue owner disconnected before acknowledging',
    'Queue observer output backlog limit reached',
    'ACP agent exited before initialize completed',
    'failed to load configuration',
    'Failed to resume thread',
    'session abc not found',
    'unknown session',
    'thread not found',
  ]) assert.equal(isRecoverableCodexSessionError(detail), true, detail);
  for (const detail of ['permission denied', 'rate limit exceeded', '任务已被用户通过 /stop 中断']) {
    assert.equal(isRecoverableCodexSessionError(detail), false, detail);
  }
});

const codexInput: CodexRunInput = {
  sessionKey: 'codex-chat', cwd: os.tmpdir(), epoch: 1, prompt: '测试', senderName: '用户',
  senderRole: 'user', recentMessages: [],
};
const processOk: SpawnResult = { exitCode: 0, stdout: '', stderr: '', aborted: false, timedOut: false };

function codexChunk(text: string): string {
  return JSON.stringify({ params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
}

test('CodexRunner accepts only a record ID from the first ensure line without path separators', async () => {
  for (const [stdout, expected] of [
    ['abc\t(created)\nmore output', 'abc'],
    ['\nabc\t(existing)', undefined],
    ['../abc\t(existing)', undefined],
    ['..\\abc\t(existing)', undefined],
  ] as const) {
    const runner = new CodexRunner(createTestConfig(codexInput.cwd), {
      async runProcess() { return { ...processOk, stdout }; },
    });
    assert.equal(await runner.ensureSession(codexInput.cwd, 'test'), expected);
  }
});

test('CodexRunner rotates before prompting only at or above an enabled session limit', async (t) => {
  const acpxSessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-acpx-'));
  t.after(() => fs.rmSync(acpxSessionsDir, { recursive: true, force: true }));
  const recordId = 'record:1';
  const file = path.join(acpxSessionsDir, `${encodeURIComponent(recordId)}.json`);
  fs.writeFileSync(file, '');
  const oldName = buildCodexSessionName(codexInput.sessionKey, codexInput.cwd, 1);
  const freshName = buildCodexSessionName(codexInput.sessionKey, codexInput.cwd, 2);
  const mib = 1024 * 1024;
  for (const [size, limit, rotate] of [[mib - 1, 1, false], [mib, 1, true], [mib + 1, 1, true], [mib + 1, 0, false]] as const) {
    await t.test(`${size} bytes with limit ${limit} MiB`, async (subtest) => {
      fs.truncateSync(file, size);
      const warn = subtest.mock.method(console, 'warn', () => {});
      const calls: string[] = [];
      const progress: RunnerProgress[] = [];
      const runner = new CodexRunner({ ...createTestConfig(codexInput.cwd), codexSessionMaxMb: limit }, {
        acpxSessionsDir,
        async runProcess(_command, args, options) {
          if (args.includes('ensure')) {
            calls.push(`ensure ${args.at(-1)}`);
            return { ...processOk, stdout: args.at(-1) === oldName ? `${recordId}\t(existing)\n` : 'new\t(created)\n' };
          }
          if (args.includes('close')) calls.push(`close ${args.at(-1)}`);
          if (options.onStdoutLine) {
            calls.push(`prompt ${args.at(-2)}`);
            options.onStdoutLine(codexChunk('完成'));
          }
          return processOk;
        },
      });
      const result = await runner.run({ ...codexInput, onProgress: (p) => progress.push(p) });
      const sessionName = rotate ? freshName : oldName;
      assert.deepEqual(result, { replyText: '完成', sessionName, epoch: rotate ? 2 : 1 });
      assert.deepEqual(calls, [
        `ensure ${oldName}`, ...(rotate ? [`close ${oldName}`, `ensure ${freshName}`] : []), `prompt ${sessionName}`,
      ]);
      assert.equal(progress.some((p) => p.statusLine?.includes('新会话')), rotate);
      assert.equal(warn.mock.calls.length, rotate ? 1 : 0);
      if (rotate) assert.match(warn.mock.calls[0].arguments[0], /record:1.*MiB.*epoch 2/);
    });
  }
});

test('CodexRunner closes a disconnected queue but only replays a prompt without streamed text', async (t) => {
  const oldName = buildCodexSessionName(codexInput.sessionKey, codexInput.cwd, 1);
  const freshName = buildCodexSessionName(codexInput.sessionKey, codexInput.cwd, 2);
  for (const streamed of [false, true]) {
    await t.test(streamed ? 'partial output' : 'no output', async (subtest) => {
      subtest.mock.method(console, 'warn', () => {});
      const calls: string[] = [];
      const runner = new CodexRunner(createTestConfig(codexInput.cwd), {
        async runProcess(_command, args, options) {
          if (args.includes('close')) calls.push(`close ${args.at(-1)}`);
          if (!options.onStdoutLine) return processOk;
          calls.push(`prompt ${args.at(-2)}`);
          if (args.at(-2) === oldName) {
            if (streamed) options.onStdoutLine(codexChunk('已执行'));
            return { ...processOk, exitCode: 1, stderr: 'Queue owner disconnected before prompt completion; outcome unknown' };
          }
          options.onStdoutLine(codexChunk('恢复成功'));
          return processOk;
        },
      });
      if (streamed) {
        await assert.rejects(runner.run(codexInput), /体积超限.*已自动清理旧会话.*重试/);
        assert.deepEqual(calls, [`prompt ${oldName}`, `close ${oldName}`]);
      } else {
        assert.deepEqual(await runner.run(codexInput), { replyText: '恢复成功', sessionName: freshName, epoch: 2 });
        assert.deepEqual(calls, [`prompt ${oldName}`, `close ${oldName}`, `prompt ${freshName}`]);
      }
    });
  }
});

test('CodexRunner retries a provider mismatch once with a fresh configured session', async (t) => {
  const config = createTestConfig(codexInput.cwd);
  const oldName = buildCodexSessionName(codexInput.sessionKey, codexInput.cwd, 1);
  const freshName = buildCodexSessionName(codexInput.sessionKey, codexInput.cwd, 2);
  const data = "Cannot change this thread's model provider from 'custom' to 'openai' on resume.";
  const warn = t.mock.method(console, 'warn', () => {});
  const calls: string[][] = [];
  const progress: RunnerProgress[] = [];
  const runner = new CodexRunner(config, {
    async runProcess(_command, args, options) {
      const command = args.slice(args.indexOf('codex') + 1);
      if (command[0] === '-s') {
        calls.push(command.slice(0, 2));
        options.onStdoutLine?.(command[1] === oldName
          ? JSON.stringify({ error: { message: 'Internal error', data } })
          : codexChunk('恢复成功'));
      } else {
        calls.push(command);
      }
      return processOk;
    },
  });

  const result = await runner.run({ ...codexInput, onProgress: (update) => progress.push(update) });
  assert.deepEqual(result, { replyText: '恢复成功', sessionName: freshName, epoch: 2 });
  assert.ok(progress.some((p) => p.statusLine === '旧 Codex 会话不兼容或已失效，正在开启新会话重试...'));
  assert.ok(String(warn.mock.calls[0].arguments[0]).includes(`Internal error: ${data}`));
  const attempt = (name: string) => [
    ['sessions', 'ensure', '-s', name],
    ['set', '-s', name, 'model', config.codexModel],
    ['set', '-s', name, 'reasoning_effort', config.codexReasoningEffort],
    ['-s', name],
  ];
  assert.deepEqual(calls, [...attempt(oldName), ['sessions', 'close', oldName], ...attempt(freshName)]);
});

test('CodexRunner stops after one retry even if session ensure and the fresh prompt both fail', async () => {
  let ensures = 0;
  const runner = new CodexRunner(createTestConfig(codexInput.cwd), {
    async runProcess(_command, args, options) {
      if (args.includes('ensure') && ++ensures === 1) {
        return { ...processOk, exitCode: 1, stderr: 'unknown session' };
      }
      const data = { message: 'failed to load configuration', details: 'thread not found' };
      options.onStdoutLine?.(JSON.stringify({ error: { message: 'Internal error', data } }));
      return processOk;
    },
  });
  await assert.rejects(runner.run(codexInput), /Codex 执行失败: Internal error: failed to load configuration: thread not found/);
  assert.equal(ensures, 2);
});

test('CodexRunner avoids replay after partial output, cancellation, timeout or unrelated failure', async (t) => {
  for (const [name, message, result, expected] of [
    ['permission', 'permission denied', {}, /Codex 执行失败: permission denied/],
    ['partial', 'Internal error', {}, /Codex 执行失败: Internal error/],
    ['abort', 'Internal error', { aborted: true }, /用户通过 \/stop 中断/],
    ['timeout', 'Internal error', { timedOut: true, timeoutKind: 'idle' }, /Codex 执行超时（连续/],
  ] as const) {
    await t.test(name, async () => {
      let prompts = 0;
      let closes = 0;
      const runner = new CodexRunner(createTestConfig(codexInput.cwd), {
        async runProcess(_command, args, options) {
          if (args.includes('close')) closes++;
          if (!options.onStdoutLine) return processOk;
          prompts++;
          if (name === 'partial') options.onStdoutLine(codexChunk('已开始执行'));
          options.onStdoutLine(JSON.stringify({ error: { message } }));
          return { ...processOk, exitCode: 1, ...result };
        },
      });
      await assert.rejects(runner.run(codexInput), expected);
      assert.equal(prompts, 1);
      assert.equal(closes, 0);
    });
  }
});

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

test('loadConfig defaults MAX_CONCURRENT_RUNS to three and accepts positive overrides', () => {
  const previous = process.env.MAX_CONCURRENT_RUNS;
  const options = { requireBothApps: false, envFile: '/nonexistent/.env' };
  try {
    delete process.env.MAX_CONCURRENT_RUNS;
    assert.equal(loadConfig(options).maxConcurrentRuns, 3);
    process.env.MAX_CONCURRENT_RUNS = '5';
    assert.equal(loadConfig(options).maxConcurrentRuns, 5);
    process.env.MAX_CONCURRENT_RUNS = '0';
    assert.equal(loadConfig(options).maxConcurrentRuns, 3);
  } finally {
    if (previous === undefined) delete process.env.MAX_CONCURRENT_RUNS;
    else process.env.MAX_CONCURRENT_RUNS = previous;
  }
});

test('shouldDispatchParallelWorker prioritizes relay and sender checks before prompt heuristics', () => {
  const base = { chatType: 'group', senderRole: 'user', activeSenderKey: 'A', incomingSenderKey: 'A' } as const;
  const different = { ...base, incomingSenderKey: 'B' };
  const serial = { parallel: false };
  for (const senderRole of ['agy', 'codex'] as const) {
    assert.deepEqual(shouldDispatchParallelWorker({ ...different, senderRole, prompt: 'https://example.org' }), serial);
  }
  assert.deepEqual(shouldDispatchParallelWorker({ ...different, prompt: '好' }), { parallel: true, reason: 'different-sender' });
  assert.deepEqual(shouldDispatchParallelWorker({ ...different, chatType: 'p2p', prompt: '好' }), serial);
  for (const prompt of ['继续 HTTPS://example.org', '[飞书图片]', '[钉钉语音]', '[Telegram文件]', '[视频]', '[企微附件]']) {
    assert.deepEqual(shouldDispatchParallelWorker({ ...base, prompt }), serial);
  }
  for (const prompt of ['继续', '选 A！', 'ok?', '随便问问', '刚才' + '文'.repeat(30), '选' + ' '.repeat(30) + '一', '文'.repeat(27) + ' ']) {
    assert.deepEqual(shouldDispatchParallelWorker({ ...base, prompt }), serial);
  }
  assert.deepEqual(shouldDispatchParallelWorker({ ...base, prompt: '文'.repeat(28) }), serial);
});

test('StateStore loads legacy state and persists only the 200 newest message routes', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-routes-'));
  const file = path.join(tmpDir, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: {} }));
  const stateStore = new StateStore(file, tmpDir);
  t.after(async () => {
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  assert.equal(stateStore.getMessageRoute(undefined), undefined);
  assert.equal(stateStore.getMessageRoute('old'), undefined);
  const route = { sessionKey: 'room', targetBot: 'agy', agyConversationId: 'worker' } as const;
  await stateStore.recordMessageRoutes(['old', '', 'keep'], route);
  const old = stateStore.getMessageRoute('old')!;
  assert.ok(Number.isFinite(Date.parse(old.updatedAt)));
  old.updatedAt = '2000-01-01T00:00:00.000Z';
  await stateStore.recordMessageRoutes(Array.from({ length: 199 }, (_, i) => String(i)), route);
  const restored = new StateStore(file, tmpDir);
  assert.equal(restored.getMessageRoute('old'), undefined);
  assert.equal(restored.getMessageRoute(''), undefined);
  assert.equal(restored.getMessageRoute('keep')?.agyConversationId, 'worker');
  assert.equal(restored.getMessageRoute('198')?.sessionKey, 'room');
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).messageRoutes).length, 200);
});

async function waitForDispatch(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) await flushMicrotasks(1);
  assert.ok(check(), 'Timed out waiting for the expected turn or card');
}

function setupDispatch(t: TestContext, options: {
  maxConcurrentRuns?: number;
  staleControlMaxAgeMs?: number;
  dingTalk?: boolean;
  botId?: BotId;
  freshFinal?: boolean;
  mergeInterruptWindowSec?: number;
  sameSenderAutoParallel?: boolean;
  rejectAbort?: boolean;
  agyRunner?: AgyRunnerLike;
} = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-dispatch-'));
  const config = createTestConfig(tmpDir);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  config.mergeInterruptWindowSec = options.mergeInterruptWindowSec;
  config.sameSenderAutoParallel = options.sameSenderAutoParallel;
  const channel = options.dingTalk ? 'dingtalk' : 'feishu';
  if (options.dingTalk) {
    config.dingtalk = {
      singleBotMode: true, defaultBotId: 'agy', agyBotName: 'Antigravity', codexBotName: 'Codex',
      cardContentKey: 'content', allowedChatIds: new Set(), allowedUserIds: new Set(),
    };
  }
  const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity', channel);
  const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex', channel);
  const botId = options.botId ?? 'agy';
  const bot = botId === 'agy' ? agyBot : codexBot;
  if (options.dingTalk) Object.assign(bot, { appendOnlyCardStream: true });
  const session = stateStore.getSession(options.dingTalk ? 'dt:room' : 'room');
  session.agyConversationId = 'primary';
  session.codexSessionEpoch = 4;
  const runs: Array<{ input: AgyRunInput | CodexRunInput; release: () => void }> = [];
  const completed: string[] = [];
  t.mock.method(bot, 'removeReaction', async (id: string) => { completed.push(id); });
  const block = (input: AgyRunInput | CodexRunInput) => new Promise<void>((release, reject) => {
    runs.push({ input, release });
    input.signal?.addEventListener('abort', () => {
      if (options.rejectAbort) reject(new Error('任务已被用户通过 /stop 中断。'));
      else release();
    }, { once: true });
  });
  const orchestrator = new Orchestrator({
    config, stateStore, agyBot, codexBot, defaultBotId: botId,
    maxConcurrentRuns: options.maxConcurrentRuns,
    staleControlMaxAgeMs: options.staleControlMaxAgeMs,
    progressPatchIntervalMs: 1,
    finalNewMessageAfterSec: options.freshFinal ? 1 : 0,
    agyRunner: options.agyRunner ?? {
      async run(input) {
        await block(input);
        return { replyText: '完成 ' + input.prompt, conversationId: input.conversationId ?? 'worker' };
      },
    },
    codexRunner: {
      async run(input) {
        await block(input);
        return { replyText: '完成 ' + input.prompt, sessionName: 'test', epoch: input.epoch + 1 };
      },
      async closeSession() {},
    },
  });
  t.after(async () => {
    await orchestrator.shutdown();
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const send = (messageId: string, text: string, overrides: Partial<IncomingMessage> = {}) =>
    orchestrator.handleIncomingMessage({
      botId, messageId, chatId: 'room', chatType: 'group', senderType: 'user', senderUserId: 'A',
      messageType: 'text', text, mentionedSelf: true, mentions: [], ...overrides,
    });
  const start = async (messageId: string, text: string, overrides?: Partial<IncomingMessage>) => {
    const index = runs.length;
    await send(messageId, text, overrides);
    await waitForDispatch(() => Boolean(runs[index]));
    return runs[index].input;
  };
  const finish = async (index: number, messageId: string) => {
    runs[index].release();
    await waitForDispatch(() => completed.includes(messageId));
  };
  return { send, start, finish, runs, completed, bot, session, stateStore, orchestrator };
}

function assertSenderMention(markdown: string, openId: string): void {
  const tag = `<at id="${openId}"></at>`;
  assert.ok(markdown.startsWith(tag + '\n'), markdown);
  assert.equal(markdown.indexOf(tag, 1), -1, markdown);
}

function mockFeishuTransport(config: AppConfig) {
  const transport = new BotClient({ ...config.agyBot, openIdOverride: 'ou_bot' }, config.feishuDomain);
  const messages = new MockBotMessenger('agy', 'ou_bot', 'Antigravity');
  transport.sendText = messages.sendText.bind(messages);
  transport.sendMarkdownCard = messages.sendMarkdownCard.bind(messages);
  transport.updateMarkdownCard = messages.updateMarkdownCard.bind(messages);
  transport.addReaction = messages.addReaction.bind(messages);
  transport.removeReaction = messages.removeReaction.bind(messages);
  return { transport, messages };
}

test('Feishu single-bot messenger keeps mentions first and prefixes text and card edits only once', async (t) => {
  const { transport, messages } = mockFeishuTransport(createTestConfig(os.tmpdir()));
  const bot = createFeishuAgentMessenger(transport, 'codex', 'Codex', '[Codex]');
  assert.equal(bot.id, 'codex');
  assert.equal(bot.displayName, 'Codex');
  assert.equal(bot.channel, 'feishu');
  assert.equal(bot.maxChunkChars, transport.maxChunkChars);
  assert.equal(bot.supportsCardEdit, true);
  assert.equal(bot.openId, 'ou_bot');
  t.mock.getter(transport, 'openId', () => 'ou_resolved');
  assert.equal(bot.openId, 'ou_resolved');
  const tag = '<at id="ou_sender"></at>';
  assert.equal(bot.formatAtMentions?.('请 @小明 回复', [
    { names: ['小明'], openId: 'ou_sender', displayName: '小明' },
  ]), `请 ${tag} 回复`);

  await bot.sendText('room', '正文', 'original');
  assert.equal(messages.sent[0].text, '[Codex]\n正文');
  assert.equal(messages.sent[0].replyTo, 'original');
  const [id] = await bot.sendMarkdownCard('room', `  ${tag}\n正文`, { replyToMessageId: 'original' });
  assert.equal(messages.sent[1].text, `${tag}\n[Codex]\n正文`);
  assert.equal(messages.sent[1].replyTo, 'original');
  await bot.updateMarkdownCard(id, `${tag}更新`);
  await bot.updateMarkdownCard(id, messages.patches[0].markdown);
  assert.equal(messages.patches[0].markdown, `${tag}\n[Codex]\n更新`);
  assert.equal(messages.patches[1].markdown, messages.patches[0].markdown);
});

test('Feishu single-bot Orchestrator routes to AGY or /codex and mentions the sender without relaying', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-feishu-single-'));
  const config = createTestConfig(tmpDir);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  const { transport, messages } = mockFeishuTransport(config);
  const completed: string[] = [];
  t.mock.method(transport, 'removeReaction', async (id: string) => { completed.push(id); });
  const runs: string[] = [];
  const orchestrator = new Orchestrator({
    config, stateStore, singleBotMode: true, defaultBotId: 'agy', disableRelay: true,
    agyBot: createFeishuAgentMessenger(transport, 'agy', 'Antigravity'),
    codexBot: createFeishuAgentMessenger(transport, 'codex', 'Codex', '[Codex]'),
    agyRunner: {
      async run(input) {
        runs.push('agy:' + input.prompt);
        return { replyText: '请 @Codex 复核', conversationId: 'test' };
      },
    },
    codexRunner: {
      async run(input) {
        runs.push('codex:' + input.prompt);
        return { replyText: '已复核', sessionName: 'test' };
      },
      async closeSession() {},
    },
  });
  t.after(async () => {
    await orchestrator.shutdown();
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  for (const [messageId, text] of [['a', '规划'], ['b', '/codex 复核']]) {
    await orchestrator.handleIncomingMessage({
      botId: 'agy', messageId, text, chatId: 'room', chatType: 'group', messageType: 'text',
      senderType: 'user', senderOpenId: 'ou_sender', mentionedSelf: true, mentions: [],
    });
    await waitForDispatch(() => completed.includes(messageId));
  }
  assert.deepEqual(runs, ['agy:规划', 'codex:复核']);
  assert.equal(messages.sent.length, 2);
  for (const sent of messages.sent) assertSenderMention(sent.text, 'ou_sender');
  assert.deepEqual(messages.patches.map((patch) => patch.markdown), [
    '<at id="ou_sender"></at>\n请 <at id="ou_bot"></at> 复核',
    '<at id="ou_sender"></at>\n[Codex]\n已复核',
  ]);
});

test('Feishu group replies include the sender only on the first chunk and keep the original history', async (t) => {
  const { start, finish, bot, session } = setupDispatch(t);
  Object.assign(bot, { maxChunkChars: 256 });
  const prompt = '文'.repeat(240);
  await start('a', prompt, { senderOpenId: ' ou_sender ' });
  await finish(0, 'a');

  const first = bot.patches.at(-1)!;
  assert.equal(first.messageId, bot.sent[0].id);
  assertSenderMention(first.markdown, 'ou_sender');
  assert.ok(first.markdown.length <= 256);
  assert.equal(bot.sent.length, 2);
  assert.doesNotMatch(bot.sent[1].text, /<at id=/);
  assert.equal(first.markdown + bot.sent[1].text, '<at id="ou_sender"></at>\n完成 ' + prompt);
  assert.equal(session.recentMessages.at(-1)?.text, '完成 ' + prompt);
});

test('Feishu keeps an existing sender mention on a fresh final card without duplicating it', async (t) => {
  const replyText = '<at id="ou_sender"></at>\n已处理';
  const { send, completed, bot } = setupDispatch(t, {
    freshFinal: true, agyRunner: { async run() { return { replyText }; } },
  });
  await send('a', '处理', { senderOpenId: 'ou_sender' });
  await waitForDispatch(() => completed.includes('a'));
  assert.equal(bot.sent[1].text, replyText);
});

test('Feishu queue and merge notices mention the waiting sender', async (t) => {
  const { start, send, finish, bot, runs } = setupDispatch(t, { maxConcurrentRuns: 1 });
  await start('a', '主任务', { senderOpenId: 'ou_a' });
  const sender = { senderUserId: 'B', senderOpenId: 'ou_b' };
  await send('b', '第二个任务', sender);
  await send('c', '补充说明', sender);
  assert.match(bot.sent[1].text, /已为你排队/);
  assert.match(bot.sent[2].text, /已将补充内容合并/);
  for (const notice of bot.sent.slice(1)) assertSenderMention(notice.text, 'ou_b');
  await finish(0, 'a');
  await waitForDispatch(() => runs.length === 2);
  await finish(1, 'c');
  assertSenderMention(bot.patches.at(-1)!.markdown, 'ou_b');
});

test('Feishu skips blank sender open IDs even when a user ID is available', async (t) => {
  const { start, finish, bot } = setupDispatch(t);
  await start('a', '检查', { senderOpenId: '  ' });
  await finish(0, 'a');
  assert.doesNotMatch(bot.sent[0].text, /<at id=/);
  assert.equal(bot.patches.at(-1)?.markdown, '完成 检查');
});

test('same-sender parallelism requires an explicit prefix by default, regardless of age or content', () => {
  const base = {
    chatType: 'p2p', senderRole: 'user', activeSenderKey: 'A', incomingSenderKey: 'A',
    activePrompt: '分析洛神板', elapsedMs: 86_400_000,
  } as const;
  const unrelated = '请整理本周数据库慢查询日志，按耗时降序列出前十条语句并分别给出索引优化建议';
  for (const prefix of ['', 'https://example.org ', '[钉钉图片] ', '[飞书文件] ', '/parallelism ', '提到了另开一个']) {
    assert.deepEqual(shouldDispatchParallelWorker({ ...base, prompt: prefix + unrelated }), { parallel: false });
  }
  for (const prompt of ['另开一个', '新开一个', '新开会话', '并行处理', '并行跑', '另一件事', '换个话题', '无关上一个', '独立任务', '/parallel', ' /PARALLEL 继续']) {
    assert.deepEqual(shouldDispatchParallelWorker({ ...base, elapsedMs: 1, prompt }), { parallel: true, reason: 'explicit-new-topic' });
    assert.deepEqual(shouldDispatchParallelWorker({ ...base, senderRole: 'agy', prompt }), { parallel: false });
  }
});

test('loadConfig disables SAME_SENDER_AUTO_PARALLEL unless explicitly enabled', () => {
  const previous = process.env.SAME_SENDER_AUTO_PARALLEL;
  try {
    const read = () => loadConfig({ requireBothApps: false, envFile: '/nonexistent/.env' }).sameSenderAutoParallel;
    delete process.env.SAME_SENDER_AUTO_PARALLEL;
    assert.equal(read(), false);
    process.env.SAME_SENDER_AUTO_PARALLEL = 'true';
    assert.equal(read(), true);
    process.env.SAME_SENDER_AUTO_PARALLEL = 'false';
    assert.equal(read(), false);
  } finally {
    if (previous === undefined) delete process.env.SAME_SENDER_AUTO_PARALLEL;
    else process.env.SAME_SENDER_AUTO_PARALLEL = previous;
  }
});

test('Feishu dashboard feedback 66 seconds apart continues in the original Agy conversation', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { start, send, runs, finish, bot, session } = setupDispatch(t);
  const first = await start('a', 'agy都归类为对话了？这个不合理吧。codex只做后端编程，其他所有的活都是agy干的') as AgyRunInput;
  const detail = '日常协同/高危审批/高峰满载/夜间值守这几个有必要拆开吗？是不是直接合并一个大屏页面就可以了？';
  now += 66_000;
  await send('b', detail);
  assert.equal(runs.length, 1);
  assert.equal(first.signal?.aborted, false);
  assert.match(bot.sent.at(-1)!.text, /已合并接入当前同一会话/);
  await finish(0, 'a');
  await waitForDispatch(() => runs.length === 2);
  assert.equal(first.conversationId, 'primary');
  assert.equal((runs[1].input as AgyRunInput).conversationId, first.conversationId);
  assert.equal(runs[1].input.prompt, detail);
  await finish(1, 'b');
  assert.equal(session.agyConversationId, 'primary');
  assert.ok(!bot.sent.some((card) => card.text.includes('开启独立会话')));
});

test('/parallel starts a separate worker even with a pending same-sender supplement', async (t) => {
  const { start, send, finish, runs } = setupDispatch(t);
  const first = await start('a', '核对订单');
  first.onProgress?.({ toolEvent: 'read_file' });
  await send('b', '加上本周数据');
  const other = await start('c', '/parallel 核对订单归档规则') as AgyRunInput;
  assert.equal(other.conversationId, undefined);
  assert.equal(first.signal?.aborted, false);
  await finish(1, 'c');
  await finish(0, 'a');
  await waitForDispatch(() => runs.length === 3);
  assert.equal(runs[2].input.prompt, '加上本周数据');
  assert.equal((runs[2].input as AgyRunInput).conversationId, 'primary');
  await finish(2, 'b');
});

test('opt-in matching uses earlier chat history even when the active prompt has no shared words', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { start, send, finish, runs } = setupDispatch(t, { sameSenderAutoParallel: true });
  await send('history', '之前讨论过夜间值守', { mentionedSelf: false });
  await start('a', '核对订单');
  now += 66_000;
  const prompt = '夜间值守模块需要展示当班人员的实时在线状态、紧急联系人和下一次自动巡检时间';
  await send('b', prompt);
  assert.equal(runs.length, 1);
  await finish(0, 'a');
  await waitForDispatch(() => runs.length === 2);
  assert.equal((runs[1].input as AgyRunInput).conversationId, 'primary');
  await finish(1, 'b');
});

test('opt-in related turns stay together across long prompts, media pairs and topic overlaps', () => {
  const base = {
    chatType: 'p2p', senderRole: 'user', activeSenderKey: 'A', incomingSenderKey: 'A',
    activePrompt: '分析梅钢洛神板市场机会和销售渠道', elapsedMs: 60_000, sameSenderAutoParallel: true,
  } as const;
  const unrelated = '请整理本周数据库慢查询日志，按耗时降序列出前十条语句并分别给出索引优化建议';
  const check = (prompt: string, elapsedMs = 60_000, activePrompt: string = base.activePrompt) =>
    shouldDispatchParallelWorker({ ...base, prompt, activePrompt, elapsedMs });
  for (const text of ['洛神板', '用图片发出来', '国外同类', '还要', '顺带', '这份', '突出', '能不能', '这几个', '这些', '那些', '是不是', '大屏']) {
    assert.equal(check(text + unrelated).parallel, false, text);
  }
  assert.equal(check('Kubernetes ' + unrelated, 60_000, '排查 kubernetes 部署').parallel, false);
  for (const media of ['[飞书文件]', '[钉钉图片]', 'https://example.org']) {
    assert.equal(check(media + unrelated, 30_000).parallel, false);
    assert.equal(check(unrelated, 30_000, media).parallel, false);
    assert.equal(check(media + unrelated, 60_000, '请阅读宣传册').parallel, false);
  }
  assert.equal(check(unrelated, 15_000).parallel, false);
  assert.equal(check(unrelated, 20_000).parallel, false);
  assert.equal(check(unrelated.slice(0, 34)).parallel, false);
  assert.deepEqual(check(unrelated.slice(0, 35), 20_001), { parallel: true, reason: 'independent-prompt' });
  assert.equal(check('另开一个，继续分析洛神板', 1).parallel, true);
});

test('loadConfig supports a default, custom or disabled merge interrupt window', () => {
  const previous = process.env.MERGE_INTERRUPT_WINDOW_SEC;
  try {
    const read = () => loadConfig({ requireBothApps: false, envFile: '/nonexistent/.env' }).mergeInterruptWindowSec;
    delete process.env.MERGE_INTERRUPT_WINDOW_SEC;
    assert.equal(read(), 15);
    process.env.MERGE_INTERRUPT_WINDOW_SEC = '0';
    assert.equal(read(), 0);
    process.env.MERGE_INTERRUPT_WINDOW_SEC = '4';
    assert.equal(read(), 4);
  } finally {
    if (previous === undefined) delete process.env.MERGE_INTERRUPT_WINDOW_SEC;
    else process.env.MERGE_INTERRUPT_WINDOW_SEC = previous;
  }
});

const mention = (openId: string) => ({ key: openId, openId, name: openId });

for (const dingTalk of [false, true]) {
  test('early merge restarts silently on one ' + (dingTalk ? 'DingTalk stream' : 'Feishu card'), async (t) => {
    const { start, send, runs, bot, finish } = setupDispatch(t, { dingTalk, rejectAbort: dingTalk });
    const first = await start('a', '分析洛神板宣传册', { mentions: [mention('A')] });
    first.onProgress?.({ focus: '整理需求', partialText: '  ' });
    await waitForDispatch(() => bot.patches.length > 0);
    const prior = bot.patches.at(-1)!.markdown;
    const beforeMerge = bot.patches.length;
    const next = await start('b', '[飞书文件] /tmp/brochure.pdf', {
      senderOpenId: 'ou_sender', mentions: [mention('A'), mention('B')],
    }) as AgyRunInput;
    assert.ok(first.signal?.aborted);
    assert.equal(next.conversationId, 'primary');
    assert.match(next.prompt, /分析洛神板宣传册.*刚启动.*一并处理.*brochure.pdf/s);
    assert.deepEqual(next.inboundMentionUserIds, ['A', 'B']);
    const merged = bot.patches.at(-1)!.markdown;
    assert.match(merged, /📎 已合并后续补充内容/);
    if (dingTalk) assert.ok(merged.startsWith(prior));
    next.onProgress?.({ toolEvent: 'read_file' });
    await waitForDispatch(() => bot.patches.at(-1)!.markdown !== merged);
    if (dingTalk) assert.ok(bot.patches.at(-1)!.markdown.startsWith(merged));
    await finish(1, 'a');
    assert.equal(runs.length, 2);
    assert.equal(bot.sent.length, 1);
    assert.ok(bot.patches.every((p) => p.messageId === bot.sent[0].id && !/任务已按你的指令取消|执行失败/.test(p.markdown)));
    assert.equal(bot.patches.filter((p) => p.opts?.template === 'blue').length, 1);
    for (const patch of bot.patches.slice(beforeMerge)) {
      if (dingTalk) assert.doesNotMatch(patch.markdown, /<at id=/);
      else assertSenderMention(patch.markdown, 'ou_sender');
    }
    await send('status', '/status');
    assert.match(bot.sent.at(-1)!.text, /Antigravity.*空闲（排队 0）/);
  });
}

for (const botId of ['agy', 'codex'] as const) {
  test('substantive progress preserves one pending follow-up in the same ' + botId + ' session', async (t) => {
    const { start, send, runs, bot, finish } = setupDispatch(t, { botId });
    const first = await start('a', '分析洛神板');
    first.onProgress?.(botId === 'agy' ? { toolEvent: 'read_file' } : { partialText: '正文' });
    await send('b', '补充海外案例', { mentions: [mention('B')] });
    await send('c', '用图片发出来', { mentions: [mention('C')] });
    assert.equal(first.signal?.aborted, false);
    assert.equal(runs.length, 1);
    assert.match(bot.sent[1].text, /已合并接入当前同一会话/);
    assert.match(bot.sent[2].text, /已将补充内容合并到排队中的同一任务/);
    await send('s', '/status');
    assert.match(bot.sent.at(-1)!.text, /运行中（排队 2）/);
    await finish(0, 'a');
    await waitForDispatch(() => runs.length === 2);
    const next = runs[1].input;
    assert.equal(next.prompt, '补充海外案例\n\n[用户追加补充]\n用图片发出来');
    assert.deepEqual(next.inboundMentionUserIds, ['B', 'C']);
    if ('sessionKey' in next) {
      assert.equal(next.sessionKey, 'room');
      assert.equal(next.epoch, 5);
    } else assert.equal(next.conversationId, 'primary');
    await finish(1, 'c');
    await send('done', '/status');
    assert.match(bot.sent.at(-1)!.text, /空闲（排队 0）.*\n.*空闲（排队 0）/);
    assert.equal(runs.length, 2);
  });
}

test('an early merge resumes the conversation ID emitted by a fresh Agy child before abort', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-merge-agy-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const config = createTestConfig(tmpDir);
  config.agyBin = path.join(tmpDir, 'fake-agy');
  fs.writeFileSync(config.agyBin, [
    '#!/bin/sh',
    'case " $* " in',
    '  *" --conversation fresh "*) echo \'{"response":"已续接"}\' ;;',
    '  *) echo \'{"conversation_id":"fresh","event":"step_update","step_update":{"step_type":"tool","state":"ACTIVE","tool_name":"update_focus","tool_info":{"parameters":{"focus":"整理需求"}}}}\'; exec sleep 5 ;;',
    'esac',
  ].join('\n'), { mode: 0o755 });
  const { session, send, bot, completed } = setupDispatch(t, { agyRunner: new AgyRunner(config) });
  session.agyConversationId = undefined;
  await send('a', '市场调研');
  await waitForDispatch(() => bot.patches.some((p) => p.markdown.includes('整理需求')));
  await send('b', '补充国外产品');
  await waitForDispatch(() => completed.includes('a'));
  assert.equal(session.agyConversationId, 'fresh');
  assert.equal(bot.patches.at(-1)?.markdown, '已续接');
  assert.equal(bot.sent.length, 1);
});

test('opt-in matching allows unrelated prompts without matching the incoming message against itself', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { start, send, runs, finish } = setupDispatch(t, { sameSenderAutoParallel: true });
  const first = await start('a', '分析梅钢洛神板');
  now += 35_000;
  const prompt = '调研洛神板在日韩市场的落地项目，按住宅、医院、学校和公共建筑分别列出真实案例';
  await send('b', prompt);
  assert.equal(first.signal?.aborted, false);
  assert.equal(runs.length, 1);
  now += 35_000;
  const other = await start('c', '请整理本周数据库慢查询日志，按耗时降序列出前十条语句并分别给出索引优化建议') as AgyRunInput;
  assert.equal(other.conversationId, undefined);
  await finish(1, 'c');
  await finish(0, 'a');
  await waitForDispatch(() => runs.length === 3);
  assert.equal(runs[2].input.prompt, prompt);
  assert.equal((runs[2].input as AgyRunInput).conversationId, 'primary');
  await finish(2, 'b');
});

test('/reset discards queued supplements and prevents an old result restoring the session', async (t) => {
  const { start, send, session, runs, completed, bot } = setupDispatch(t);
  const first = await start('a', '分析宣传册');
  first.onProgress?.({ toolEvent: 'read_file' });
  await send('b', '补充图片');
  await send('c', '同时注明来源');
  await send('reset', '/reset');
  await waitForDispatch(() => completed.includes('a'));
  assert.ok(first.signal?.aborted);
  assert.equal(session.agyConversationId, undefined);
  assert.equal(session.recentMessages.length, 0);
  assert.equal(runs.length, 1);
  await send('s', '/status');
  assert.match(bot.sent.at(-1)!.text, /Antigravity.*空闲（排队 0）/);
});

test('/stop while the merge notice is in flight cancels the restart exactly once', async (t) => {
  const { start, send, runs, completed, bot } = setupDispatch(t);
  const patch = bot.updateMarkdownCard.bind(bot);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  t.mock.method(bot, 'updateMarkdownCard', async (...args: Parameters<typeof patch>) => {
    const result = await patch(...args);
    if (args[1].includes('📎')) await blocked;
    return result;
  });
  await start('a', '分析宣传册');
  await send('b', '补充内容');
  await waitForDispatch(() => bot.patches.length > 0);
  await send('stop', '/stop');
  release();
  await waitForDispatch(() => completed.includes('a'));
  assert.equal(runs.length, 1);
  assert.equal(bot.patches.filter((p) => p.markdown.includes('任务已按你的指令取消')).length, 1);
  await send('s', '/status');
  assert.match(bot.sent.at(-1)!.text, /Antigravity.*空闲（排队 0）/);
});

test('/reset during the final card edit cannot repopulate cleared history', async (t) => {
  const { start, send, session, runs, completed, bot } = setupDispatch(t);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const patch = bot.updateMarkdownCard.bind(bot);
  t.mock.method(bot, 'updateMarkdownCard', async (...args: Parameters<typeof patch>) => {
    const result = await patch(...args);
    if (args[2]?.template === 'blue') await blocked;
    return result;
  });
  await start('a', '调研产品');
  runs[0].release();
  await waitForDispatch(() => bot.patches.some((p) => p.opts?.template === 'blue'));
  await send('reset', '/reset');
  release();
  await waitForDispatch(() => completed.includes('a'));
  assert.deepEqual(session.recentMessages, []);
  assert.equal(session.agyConversationId, undefined);
});

test('shutdown aborts a merged Codex turn without running waiting supplements or posting cancellation errors', async (t) => {
  const { start, send, runs, completed, bot, orchestrator } = setupDispatch(t, { botId: 'codex' });
  const first = await start('a', '分析报表') as CodexRunInput;
  const next = await start('b', '加上销售趋势') as CodexRunInput;
  assert.equal(next.sessionKey, first.sessionKey);
  assert.equal(next.epoch, first.epoch);
  next.onProgress?.({ toolEvent: 'read_file' });
  await send('c', '还要上月数据');
  await send('d', '补充链接');
  await orchestrator.shutdown('即将重启');
  await waitForDispatch(() => completed.includes('a'));
  assert.equal(runs.length, 2);
  assert.ok(first.signal?.aborted && next.signal?.aborted);
  assert.equal(bot.patches.filter((p) => p.markdown.includes('即将重启')).length, 1);
  assert.ok(!bot.patches.some((p) => /任务已按你的指令取消|执行异常/.test(p.markdown)));
});

test('a pending supplement retains the original topic even if its own text only gives formatting', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { start, send, runs, finish } = setupDispatch(t);
  const first = await start('a', '分析梅钢洛神板市场');
  first.onProgress?.({ toolEvent: 'read_file' });
  await send('b', '做一张图');
  now += 40_000;
  const detail = '调研洛神板在日韩市场的落地项目，按住宅、医院、学校和公共建筑分别列出真实案例';
  await send('c', detail);
  await finish(0, 'a');
  await waitForDispatch(() => runs.length === 2);
  assert.equal(runs[1].input.prompt, '做一张图\n\n[用户追加补充]\n' + detail);
  await finish(1, 'c');
});

test('Orchestrator lets a second group sender finish a short task without changing the primary conversation', async (t) => {
  const { start, finish, session, completed, bot } = setupDispatch(t);
  assert.equal((await start('a', '主任务') as AgyRunInput).conversationId, 'primary');
  const worker = await start('b', '好', { senderUserId: 'B', senderOpenId: 'ou_b' }) as AgyRunInput;
  assert.equal(worker.conversationId, undefined);
  await finish(1, 'b');
  assert.deepEqual(completed, ['b']);
  assert.equal(session.agyConversationId, 'primary');
  const card = bot.sent.find((m) => m.replyTo === 'b')!;
  assertSenderMention(card.text, 'ou_b');
  assert.ok(bot.patches.some((p) => p.messageId === card.id && p.markdown === '<at id="ou_b"></at>\n完成 好'));
  await finish(0, 'a');
});

test('Orchestrator runs an explicitly independent URL immediately and resumes its quoted reply while the primary is busy', async (t) => {
  const { start, send, finish, completed, bot, session, stateStore, runs } = setupDispatch(t, { freshFinal: true });
  await start('a', '主任务');
  const worker = await start('b', '另开一个 https://example.org') as AgyRunInput;
  assert.equal(worker.conversationId, undefined);
  const progress = bot.sent.find((m) => m.replyTo === 'b')!;
  assert.match(progress.text, /已为你开启独立会话并行处理/);
  await finish(1, 'b');
  assert.deepEqual(completed, ['b']);
  const reply = bot.sent.find((m) => m.replyTo === 'b' && m.text.startsWith('完成'))!;
  assert.equal(stateStore.getMessageRoute(progress.id)?.agyConversationId, 'worker');
  const resumed = await start('c', '继续', { parentId: reply.id }) as AgyRunInput;
  assert.equal(resumed.conversationId, 'worker');
  assert.doesNotMatch(bot.sent.find((m) => m.replyTo === 'c')!.text, /开启独立会话/);
  await send('d', 'https://example.org/next', { rootId: progress.id });
  assert.match(bot.sent.find((m) => m.replyTo === 'd')!.text, /已为你排队/);
  await finish(2, 'c');
  await waitForDispatch(() => runs.length === 4);
  assert.equal((runs[3].input as AgyRunInput).conversationId, 'worker');
  await finish(3, 'd');
  assert.equal(session.agyConversationId, 'primary');
  await finish(0, 'a');
});

test('Orchestrator serializes a continuation when early restart is disabled', async (t) => {
  const { start, send, finish, runs, bot } = setupDispatch(t, { mergeInterruptWindowSec: 0 });
  await start('a', '主任务');
  await send('b', '继续');
  assert.match(bot.sent.find((m) => m.replyTo === 'b')!.text, /已合并接入当前同一会话/);
  assert.equal(runs.length, 1);
  await finish(0, 'a');
  await waitForDispatch(() => runs.length === 2);
  assert.equal((runs[1].input as AgyRunInput).conversationId, 'primary');
  await finish(1, 'b');
});

test('Orchestrator queues excess independent tasks and reuses freed worker capacity', async (t) => {
  const { start, send, finish, runs, bot } = setupDispatch(t, { maxConcurrentRuns: 2 });
  await start('a', '主任务');
  await start('b', '独立任务 [图片]');
  await send('c', '并行处理 https://example.org');
  assert.equal(runs.length, 2);
  assert.match(bot.sent.find((m) => m.replyTo === 'c')!.text, /已达并行上限 2/);
  await finish(1, 'b');
  await start('d', '换个话题 [文件]');
  await finish(2, 'd');
  await finish(0, 'a');
  await waitForDispatch(() => runs.length === 4);
  assert.equal(runs[3].input.prompt, '并行处理 https://example.org');
  await finish(3, 'c');
});

test('Orchestrator restores a quoted Codex worker key and recovered epoch without touching the primary epoch', async (t) => {
  const { start, finish, session, bot } = setupDispatch(t, { botId: 'codex' });
  await start('a', '主任务');
  const worker = await start('b', '[文件]', { senderUserId: 'B' }) as CodexRunInput;
  assert.match(worker.sessionKey, /^room::worker::/);
  assert.equal(worker.epoch, 1);
  await finish(1, 'b');
  const rootId = bot.sent.find((m) => m.replyTo === 'b')!.id;
  const resumed = await start('c', '继续', { parentId: 'missing', rootId }) as CodexRunInput;
  assert.equal(resumed.sessionKey, worker.sessionKey);
  assert.equal(resumed.epoch, 2);
  await finish(2, 'c');
  assert.equal(session.codexSessionEpoch, 4);
  await finish(0, 'a');
  assert.equal(session.codexSessionEpoch, 5);
});

test('Orchestrator /status summarizes both runs and /stop aborts both within the session', async (t) => {
  const error = t.mock.method(console, 'error', () => {});
  const { start, send, finish, bot, completed } = setupDispatch(t);
  const first = await start('a', '主任务');
  const second = await start('b', '[文件]', { senderUserId: 'B' });
  const other = await start('other', '其他群', { chatId: 'other' });
  await send('status', '/status');
  const status = bot.sent.find((m) => m.replyTo === 'status')!.text;
  assert.match(status, /并行运行中（2 个任务，排队 2）/);
  assert.match(status, /「主任务」.*「\[文件\]」/s);
  assert.doesNotMatch(status, /其他群/);
  await send('stop', '/stop');
  assert.match(bot.sent.find((m) => m.replyTo === 'stop')!.text, /共停止 2 个运行中的任务/);
  assert.ok(first.signal?.aborted && second.signal?.aborted);
  assert.equal(other.signal?.aborted, false);
  await waitForDispatch(() => completed.length === 2);
  assert.equal(error.mock.calls.length, 0);
  await finish(2, 'other');
});

test('Orchestrator ignores stale /stop but interrupts at exactly the two-minute limit', async (t) => {
  const { start, send, bot, completed } = setupDispatch(t);
  const run = await start('task', '主任务');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const warn = t.mock.method(console, 'warn', () => {});
  const log = t.mock.method(console, 'log', () => {});
  await send('old', '/stop', { createdAtMs: now - 120_001 });
  assert.equal(run.signal?.aborted, false);
  assert.equal(bot.sent.some((m) => m.replyTo === 'old'), false);
  assert.match(warn.mock.calls[0].arguments[0], /Ignored stale \/stop messageId=old ageMs=120001 chat=room/);

  await send('fresh', '/stop', { createdAtMs: now - 120_000 });
  assert.equal(run.signal?.aborted, true);
  const line = log.mock.calls.find((c) => c.arguments[0].includes('messageId=fresh'))!.arguments[0];
  assert.match(line, /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/);
  assert.ok(line.includes(`/stop messageId=fresh chatId=room createdAtMs=${now - 120_000} stoppedCount=1`));
  await waitForDispatch(() => completed.includes('task'));
});

test('Orchestrator ignores stale /reset at the configured limit without clearing the session', async (t) => {
  const { send, stateStore, bot } = setupDispatch(t, { staleControlMaxAgeMs: 5000 });
  const warn = t.mock.method(console, 'warn', () => {});
  await send('old', '/reset', { createdAtMs: Date.now() - 5001 });
  assert.equal(stateStore.getSession('room').agyConversationId, 'primary');
  assert.equal(bot.sent.length, 0);
  assert.match(warn.mock.calls[0].arguments[0], /Ignored stale \/reset messageId=old/);
});

test('Orchestrator deduplicates /stop across bots for 24 hours even without a creation time', async (t) => {
  const { start, send, bot, finish } = setupDispatch(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await send('retry', '/stop');
  now += 24 * 60 * 60 * 1000 - 1;
  const run = await start('later', '新任务');
  await send('retry', '/stop', { botId: 'codex' });
  assert.equal(run.signal?.aborted, false);
  assert.equal(bot.sent.filter((m) => m.replyTo === 'retry').length, 1);
  await finish(0, 'later');
});

test('DingTalk parallel worker progress appends strictly to its own initial header', async (t) => {
  const { start, finish, bot } = setupDispatch(t, { dingTalk: true });
  await start('a', '主任务');
  const worker = await start('b', '新开会话 [钉钉图片]');
  const card = bot.sent.find((m) => m.replyTo === 'b')!;
  const header = '> ✨ **已收到，已为你开启独立会话并行处理中** · 发送 `/stop` 可随时取消';
  assert.equal(card.text, header);
  const patches = () => bot.patches.filter((p) => p.messageId === card.id && p.opts?.template === 'wathet');
  let previous = header;
  for (const focus of ['读取图片', '提取文字']) {
    const count = patches().length;
    worker.onProgress?.({ focus });
    await waitForDispatch(() => patches().length > count);
    const next = patches().at(-1)!.markdown;
    assert.ok(next.startsWith(previous) && next.length > previous.length);
    previous = next;
  }
  const log = new AppendOnlyProgressLog(0, header);
  log.appendCapNotice(10);
  assert.equal(log.reset(1000), header);
  await finish(1, 'b');
  await finish(0, 'a');
});

test('Orchestrator persists the recovered Codex epoch across restarts', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-codex-epoch-'));
  const config = createTestConfig(tmpDir);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  t.after(async () => {
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex');
  const finished = new Promise<void>((resolve) => {
    t.mock.method(codexBot, 'removeReaction', async () => resolve());
  });
  const orchestrator = new Orchestrator({
    config, stateStore, codexBot, agyBot: new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity'),
    codexRunner: {
      async run() { return { replyText: '恢复成功', sessionName: 'fresh', epoch: 2 }; },
      async closeSession() {},
    },
  });
  const key = 'codex-chat';
  await orchestrator.handleIncomingMessage({
    botId: 'codex', messageId: 'user_codex', chatId: key, chatType: 'p2p',
    senderType: 'user', senderOpenId: 'human', messageType: 'text', text: '测试',
    mentionedSelf: true, mentions: [],
  });
  await finished;
  assert.equal(stateStore.getSession(key).codexSessionEpoch, 2);
  assert.equal(new StateStore(config.stateFile, tmpDir).getSession(key).codexSessionEpoch, 2);
});

test('Orchestrator streams progress patches, uploads [SEND_FILE], relays @Codex -> @Antigravity, and enforces MAX_BOT_HOPS', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bridge-test-'));
  const config = createTestConfig(tmpDir, 2);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  try {
    const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
    const codexBot = new MockBotMessenger('codex', 'ou_codex_bot', 'Codex');

    let agyRuns = 0;
    let codexRuns = 0;
    let relayPrompt = '';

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
        relayPrompt = input.prompt;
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
    assert.equal(relayPrompt, '请 执行第 1 次任务');

    assertSenderMention(agyBot.patches.find((p) => p.opts?.template === 'blue')!.markdown, 'ou_human_1');
    for (const sent of codexBot.sent) assert.doesNotMatch(sent.text, /ou_human_1/);
    for (const patch of codexBot.patches) assert.doesNotMatch(patch.markdown, /ou_human_1/);
    assert.ok(agyBot.patches.some((p) => p.markdown.includes('<at id="ou_codex_bot"></at>')));
    assert.ok(codexBot.patches.some((p) => p.markdown.includes('<at id="ou_agy_bot"></at>')));
    assert.equal(agyBot.uploadedFiles.length, 2);
    assert.equal(agyBot.uploadedFiles[0].rawPath, `${tmpDir}/overview.html`);
    assert.ok(agyBot.sent.some((m) => m.text.includes('接力上限')));
  } finally {
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('Orchestrator handles /status once across both bots via shared messageId dedup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bridge-slash-'));
  const config = createTestConfig(tmpDir, 6);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  try {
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
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('parsePsCpuTimeSeconds handles ps CPU times with and without days, hours, and fractions', () => {
  const cases = {
    ' 02:15 ': 135, '2:15.25': 135.25, '65:05.50': 3905.5, '01:02:03': 3723,
    '01:02:03.50': 3723.5, '2-01:02:03': 176523, '2-01:02:03.75': 176523.75,
    '': 0, '01:60': 0, '02:60:12': 0, '2-24:00:00': 0, '1-02:15': 0, '01:02.01junk': 0,
  };
  for (const [raw, expected] of Object.entries(cases)) {
    assert.equal(parsePsCpuTimeSeconds(raw), expected, raw);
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

test('runChildProcess extends only while active and within the idle extension limit', async (t) => {
  for (const [name, maxIdleExtensions, checksBeforeStall, expectedCount] of [
    ['configured extension limit', 2, Infinity, 2],
    ['default extension limit', undefined, Infinity, 3],
    ['activity stops', 3, 1, 1],
  ] as const) {
    await t.test(name, async () => {
      let checks = 0;
      const extensions: number[] = [];
      const result = await runChildProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        cwd: os.tmpdir(), timeoutMs: 3000, idleTimeoutMs: 70, maxIdleExtensions,
        checkActivity: async () => ++checks <= checksBeforeStall,
        onIdleExtended: (count) => extensions.push(count),
      });
      assert.deepEqual(extensions, Array.from({ length: expectedCount }, (_, i) => i + 1));
      assert.equal(checks, expectedCount + (name === 'activity stops' ? 1 : 0));
      assert.equal(result.timedOut, true);
      assert.equal(result.timeoutKind, 'idle');
    });
  }
});

test('runChildProcess resets idle extension counts on stdout', async () => {
  let pid = 0;
  const extensions: number[] = [];
  const script = `process.on('SIGUSR2', () => console.log('progress')); console.log('ready'); setInterval(() => {}, 1000);`;
  const result = await runChildProcess(process.execPath, ['-e', script], {
    cwd: os.tmpdir(), timeoutMs: 5000, idleTimeoutMs: 250, maxIdleExtensions: 1,
    checkActivity: (childPid) => { pid = childPid; return true; },
    onIdleExtended: (count) => {
      extensions.push(count);
      if (extensions.length === 1) process.kill(pid, 'SIGUSR2');
    },
  });
  assert.equal(result.stdout, 'ready\nprogress\n');
  assert.deepEqual(extensions, [1, 1]);
  assert.equal(result.timeoutKind, 'idle');
});

test('runChildProcess preserves wall and abort deadlines during idle activity checks', async () => {
  const wall = await runChildProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: os.tmpdir(), timeoutMs: 200, idleTimeoutMs: 60, checkActivity: () => true,
  });
  assert.equal(wall.timeoutKind, 'wall');

  const controller = new AbortController();
  let startCheck!: () => void;
  let finishCheck!: (active: boolean) => void;
  const checking = new Promise<void>((resolve) => { startCheck = resolve; });
  const activity = new Promise<boolean>((resolve) => { finishCheck = resolve; });
  const extensions: number[] = [];
  const running = runChildProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: os.tmpdir(), timeoutMs: 3000, idleTimeoutMs: 60, signal: controller.signal,
    checkActivity: () => { startCheck(); return activity; },
    onIdleExtended: (count) => extensions.push(count),
  });
  // The child must close while the activity check is still unresolved.
  await Promise.race([checking, running]);
  controller.abort();
  const aborted = await running;
  finishCheck(true);
  await activity;
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.timedOut, false);
  assert.deepEqual(extensions, []);
});

test('Orchestrator does not relay @Codex inside 1-on-1 p2p DM chats', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-bridge-p2p-'));
  const config = createTestConfig(tmpDir, 6);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  try {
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

    assert.doesNotMatch(agyBot.sent[0].text, /<at id=/);
    assert.doesNotMatch(agyBot.patches.at(-1)!.markdown, /ou_human_1/);
    assert.equal(codexRuns, 0);
    assert.equal(codexBot.sent.length, 0);
  } finally {
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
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

  const html = markdownToTelegramHtml(md, { title: '🤖 进度', footer: '用时 3秒' });
  assert.ok(html.includes('<b>🤖 进度</b>'));
  assert.ok(html.includes('<b>执行结果</b>'));
  assert.ok(html.includes('<blockquote>状态正常 &lt;ok&gt;</blockquote>'));
  assert.ok(html.includes('<b>核心改动</b>'));
  assert.ok(html.includes('<a href="https://example.com/docs?a=1&amp;b=2">文档</a>'));
  assert.ok(html.includes('<code>x &lt; y</code>'));
  assert.ok(html.includes('<pre><code>const msg = "<b>raw</b> &amp; @Codex";</code></pre>'.replace(/<b>/g, '&lt;b&gt;').replace(/<\/b>/g, '&lt;/b&gt;')));
  assert.ok(html.includes('<i>用时 3秒</i>'));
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
        date: 1_700_000_000,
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
  assert.equal(dm.createdAtMs, 1_700_000_000_000);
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
  try {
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
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('loadConfig selects the only configured Feishu app and requires distinct apps for dual mode', (t) => {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  const envFile = '/nonexistent/.env';
  const agy = { AGY_FEISHU_APP_ID: 'cli_agy', AGY_FEISHU_APP_SECRET: 'secret_agy' };
  const codex = { CODEX_FEISHU_APP_ID: 'cli_codex', CODEX_FEISHU_APP_SECRET: 'secret_codex' };
  const load = (credentials: Record<string, string>, requireChannel?: 'feishu') => {
    process.env = { WEIXIN_ENABLED: 'false', ...credentials };
    return loadConfig({ envFile, requireChannel });
  };

  assert.throws(() => load({}, 'feishu'), /Missing required Feishu credentials/);
  for (const [credentials, defaultId] of [[agy, 'agy'], [codex, 'codex']] as const) {
    for (const channel of [undefined, 'feishu'] as const) {
      const config = load(credentials, channel);
      assert.equal(config.feishuEnabled, true);
      assert.equal(config.feishuSingleBotMode, true);
      assert.equal(config.feishuDefaultBotId, defaultId);
    }
  }
  assert.throws(() => load({ ...agy, ...codex, CODEX_FEISHU_APP_ID: agy.AGY_FEISHU_APP_ID }),
    /must be two distinct Feishu apps/);
  const dual = load({ ...agy, ...codex }, 'feishu');
  assert.equal(dual.feishuEnabled, true);
  assert.equal(dual.feishuSingleBotMode, false);
  assert.equal(dual.feishuDefaultBotId, 'agy');
});

test('loadConfig identifies the missing Feishu key even when the other app is complete', (t) => {
  const previous = process.env;
  t.after(() => { process.env = previous; });
  for (const [agent, other] of [['AGY', 'CODEX'], ['CODEX', 'AGY']]) {
    const id = `${agent}_FEISHU_APP_ID`;
    const secret = `${agent}_FEISHU_APP_SECRET`;
    process.env = { WEIXIN_ENABLED: 'false', [id]: 'cli_test' };
    assert.throws(() => loadConfig({ envFile: '/nonexistent/.env' }), {
      message: `Incomplete Feishu configuration in .env: missing ${secret}.`,
    });
    process.env = {
      WEIXIN_ENABLED: 'false', [secret]: 'secret',
      [`${other}_FEISHU_APP_ID`]: 'cli_other', [`${other}_FEISHU_APP_SECRET`]: 'other_secret',
    };
    assert.throws(() => loadConfig({ envFile: '/nonexistent/.env', requireChannel: 'feishu' }), {
      message: `Incomplete Feishu configuration in .env: missing ${id}.`,
    });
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
    'DINGTALK_AGY_CLIENT_ID', 'DINGTALK_AGY_CLIENT_SECRET', 'DINGTALK_CODEX_CLIENT_ID', 'DINGTALK_CODEX_CLIENT_SECRET',
    'WECOM_AGY_BOT_ID', 'WECOM_AGY_BOT_SECRET', 'WECOM_CODEX_BOT_ID', 'WECOM_CODEX_BOT_SECRET',
    'WEIXIN_ENABLED',
    'PROGRESS_STYLE',
  ] as const;
  const saved = new Map<string, string | undefined>(keys.map((k) => [k, process.env[k]]));

  try {
    for (const k of keys) delete process.env[k];

    process.env.WEIXIN_ENABLED = 'false';
    assert.throws(() => loadConfig({ requireBothApps: true, envFile: '/nonexistent/.env' }), /No messaging channel/);

    process.env.TELEGRAM_AGY_BOT_TOKEN = '111:AAA';
    assert.throws(() => loadConfig({ requireBothApps: true, envFile: '/nonexistent/.env' }), /Incomplete Telegram/);

    process.env.TELEGRAM_CODEX_BOT_TOKEN = '222:BBB';
    process.env.TELEGRAM_PROXY_URL = 'http://127.0.0.1:1082';
    const tgOnly = loadConfig({ requireBothApps: true, envFile: '/nonexistent/.env' });
    assert.equal(tgOnly.feishuEnabled, false);
    assert.equal(tgOnly.feishuSingleBotMode, false);
    assert.equal(tgOnly.feishuDefaultBotId, undefined);
    assert.equal(tgOnly.telegramEnabled, true);
    assert.equal(tgOnly.telegram?.proxyUrl, 'http://127.0.0.1:1082');
    assert.equal(tgOnly.progressStyle, 'friendly');
    process.env.PROGRESS_STYLE = ' TeChNiCaL ';
    assert.equal(loadConfig({ envFile: '/nonexistent/.env' }).progressStyle, 'technical');
    process.env.PROGRESS_STYLE = 'unknown';
    assert.equal(loadConfig({ envFile: '/nonexistent/.env' }).progressStyle, 'friendly');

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
  const config = createTestConfig(tmpDir, 2);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  try {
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
      assert.match(patch.opts?.footer ?? '', /^⏱️ 已用时 \d+秒 · 发送 `\/stop` 可取消$/);
    }
    assert.match(agyBot.patches[2].opts?.footer ?? '',
      /^⏳ 已进入后台持续处理（当前已用时 \d+秒）· 暂停本卡实时刷新，完成后将发新消息通知 · 发送 `\/stop` 可取消$/);
    // Initial progress card + fallback new final card = 2 sent messages
    assert.equal(agyBot.sent.length, 2);
    assert.equal(agyBot.sent[0].text, '<at id="ou_human_1"></at>\n⏳ 已收到，正在思考和准备处理...');
    for (const patch of agyBot.patches) assertSenderMention(patch.markdown, 'ou_human_1');
    assertSenderMention(agyBot.sent[1].text, 'ou_human_1');
    assert.equal(agyBot.sent[0].footer, '⏱️ 已用时 0秒 · 发送 `/stop` 可取消');
    assert.ok(agyBot.sent[1].text.includes('最终完整答复内容'));
    assert.equal(agyBot.sent[1].replyTo, 'om_patch_fb_1');
    assert.match(agyBot.sent[1].footer ?? '', /^✅ 完成 · 用时 \d+秒$/);
  } finally {
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('Orchestrator sends a fresh final notification card when elapsed >= finalNewMessageAfterSec', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-fresh-final-'));
  const config = createTestConfig(tmpDir, 2);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  try {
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
      chatType: 'group',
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
    assert.equal(agyBot.sent[1].text, '<at id="ou_human_1"></at>\n长任务最终结论');
    assert.match(agyBot.sent[1].footer ?? '', /^✅ 完成 · 用时 \d+秒$/);
    const archivedProgress = agyBot.patches.find((p) => p.markdown.includes('完整结果已发送至下方新消息'));
    assertSenderMention(archivedProgress!.markdown, 'ou_human_1');
    assert.match(archivedProgress?.opts?.footer ?? '', /^⏱️ 用时 \d+秒$/);
  } finally {
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('Orchestrator sends fresh error cards for long turns and finalizes short and DingTalk turns in place', async (t) => {
  for (const scenario of [
    { name: 'long failure with a queued turn', channel: 'feishu', threshold: 15, seconds: 15, fresh: true, queued: true },
    { name: 'short failure', channel: 'feishu', threshold: 15, seconds: 2, fresh: false },
    { name: 'DingTalk long failure', channel: 'dingtalk', threshold: 0, seconds: 120, fresh: false },
    { name: 'failed patch fallback', channel: 'feishu', threshold: 15, seconds: 2, fresh: true, patchFails: true },
  ] as const) {
    await t.test(scenario.name, { timeout: 3000 }, async (subtest) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-error-card-'));
      const error = subtest.mock.method(console, 'error', () => {});
      const config = createTestConfig(tmpDir);
      if (scenario.channel === 'dingtalk') {
        config.dingtalk = {
          singleBotMode: true, defaultBotId: 'agy', agyBotName: 'Antigravity', codexBotName: 'Codex',
          cardContentKey: 'content', allowedChatIds: new Set(), allowedUserIds: new Set(),
        };
      }
      const stateStore = new StateStore(config.stateFile, tmpDir);
      subtest.after(async () => {
        await stateStore.save();
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      });
      let now = Date.now();
      subtest.mock.method(Date, 'now', () => now);
      const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity', scenario.channel);
      agyBot.patchShouldFail = 'patchFails' in scenario;
      let start!: () => void;
      let release!: () => void;
      let finish!: () => void;
      const started = new Promise<void>((resolve) => { start = resolve; });
      const released = new Promise<void>((resolve) => { release = resolve; });
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      const queued = 'queued' in scenario;
      let remaining = queued ? 2 : 1;
      subtest.mock.method(agyBot, 'removeReaction', async () => {
        if (--remaining === 0) finish();
      });
      const orchestrator = new Orchestrator({
        config, stateStore, agyBot, codexBot: new MockBotMessenger('codex', 'ou_codex_bot', 'Codex', scenario.channel),
        finalNewMessageAfterSec: scenario.threshold,
        maxConcurrentRuns: 1,
        agyRunner: {
          async run(input) {
            if (input.prompt === '独立任务：排队任务') return { replyText: '排队任务完成' };
            input.onProgress?.({ focus: '核对订单', steps: [{ title: '准备数据', status: 'in_progress' }] });
            start();
            await released;
            now += scenario.seconds * 1000;
            throw new Error('执行超时（连续 120s 无任何输出，判定卡死并自动终止）');
          },
        },
      });
      const message: IncomingMessage = {
        channel: scenario.channel, botId: 'agy', messageId: 'user_failure', chatId: 'error-chat', chatType: 'group',
        senderType: 'user', senderOpenId: 'human', messageType: 'text', text: '处理订单', mentionedSelf: true, mentions: [],
      };
      try {
        await orchestrator.handleIncomingMessage(message);
        await started;
        if (queued) {
          await orchestrator.handleIncomingMessage({ ...message, messageId: 'user_queued', text: '独立任务：排队任务' });
        }
      } finally {
        release();
      }
      await finished;

      const key = scenario.channel === 'dingtalk' ? 'dt:error-chat' : 'error-chat';
      assert.equal(error.mock.calls.length, 1);
      assert.ok(error.mock.calls[0].arguments[0].startsWith(
        `[Orchestrator:agy] Turn failed (session=${key}, elapsed=${scenario.seconds}s): 执行超时`,
      ));
      const initialId = agyBot.sent[0].id;
      const fresh = agyBot.sent.find((m) => m.text.includes('等待超时'));
      const patched = agyBot.patches.find((p) => p.messageId === initialId && p.markdown.includes('等待超时'));
      assert.equal(Boolean(fresh), scenario.fresh);
      assert.equal(Boolean(patched), !scenario.fresh || 'patchFails' in scenario);
      if (fresh) assert.equal(fresh.replyTo, 'user_failure');
      const body = fresh?.text ?? patched?.markdown ?? '';
      if (scenario.channel === 'feishu') assertSenderMention(body, 'human');
      else assert.doesNotMatch(body, /<at id=/);
      assert.match(body, /中止前停在：核对订单/);
      assert.match(body, /回复 `@Antigravity 继续`/);
      assert.equal(body.includes('队列里还有 **1** 条待处理消息'), queued);
      const footer = fresh?.footer ?? patched?.opts?.footer;
      assert.match(footer ?? '', /^⏱️ 已超时暂停 · 用时 /);
      if (patched) assert.equal(patched.opts?.template, 'orange');

      const archive = agyBot.patches.find((p) => p.messageId === initialId && p.markdown.includes('详细原因与恢复建议'));
      assert.equal(Boolean(archive), scenario.fresh && !('patchFails' in scenario));
      if (archive) {
        assert.equal(archive.markdown, '<at id="human"></at>\n⚠️ 本次任务已中止，详细原因与恢复建议见下方新消息。');
        assert.deepEqual(archive.opts, { footer, template: 'orange' });
      }
    });
  }
});

test('Orchestrator.shutdown aborts active runs and updates in-flight progress card', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-shutdown-'));
  const config = createTestConfig(tmpDir, 2);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  try {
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
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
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
  assert.ok(updates.some((u) => u.statusLine === '正在处理任务...' && u.toolEvent === 'read_file'));
  assert.ok(updates.some((u) => u.statusLine === '已完成当前步骤，继续推进中...'));
  assert.ok(updates.some((u) => u.statusLine === '正在整理回复...'));
});

test('AgyStreamAccumulator emits structured progress and only uses short Chinese tool summaries as focus', () => {
  const acc = new AgyStreamAccumulator();
  const updates: RunnerProgress[] = [];
  const activeTool = (name: string, parameters: Record<string, unknown>) => acc.handleEvent({
    event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_info: { name, parameters } },
  }, (update) => updates.push(update));

  activeTool('update_steps', { steps: [
    { title: '  " 收集订单 "  ', status: 'done' },
    { title: ' 核对金额 ' },
    { title: 123, status: 'pending' },
    { title: '无效状态', status: 'unknown' },
    { title: '  ' }, null, '不是步骤',
  ] });
  const nextSteps = [
    { title: '核对金额', status: 'in_progress' },
    { title: '汇总差异', status: 'pending' },
    ...Array.from({ length: 12 }, (_, i) => ({ title: `复核订单 ${i + 1}`, status: 'pending' })),
  ];
  activeTool('update_steps', { steps: JSON.stringify(nextSteps) });
  activeTool('update_steps', { steps: 'malformed JSON' });
  activeTool('update_focus', { focus: '  " 正在核对上周的订单金额 "  ' });
  activeTool('update_focus', { focus: ' " " ' });
  activeTool('update_focus', { focus: 123 });
  activeTool('view_file', { Path: '/tmp/orders.csv', toolSummary: JSON.stringify('核对\n 订单金额') });
  activeTool('view_file', { Path: '/tmp/orders.csv', toolSummary: 'Review order amounts' });
  activeTool('view_file', { Path: '/tmp/orders.csv', toolSummary: '核'.repeat(61) });

  const fileProgress = { statusLine: '正在处理任务...', toolEvent: 'view_file (orders.csv)' };
  assert.deepEqual(updates, [
    { steps: [{ title: '收集订单', status: 'done' }, { title: '核对金额', status: 'pending' }, { title: '123', status: 'pending' }] },
    { steps: nextSteps.slice(0, 12) },
    { focus: '正在核对上周的订单金额' },
    { ...fileProgress, focus: '核对 订单金额' },
    fileProgress,
    fileProgress,
  ]);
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
  const config = createTestConfig(tmpDir, 2);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  try {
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
      chatType: 'group',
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
    for (const card of agyBot.sent) assertSenderMention(card.text, 'ou_human_1');
    for (const patch of agyBot.patches) assertSenderMention(patch.markdown, 'ou_human_1');
    const firstCardId = agyBot.sent[0].id;
    const secondCardId = agyBot.sent[1].id;
    assert.notEqual(firstCardId, secondCardId);
    assert.ok(
      agyBot.patches.some(
        (p) => p.messageId === firstCardId && /^📌 前 \d+秒 进度已归档，最新实时进度见下方续卡$/.test(p.opts?.footer ?? ''),
      ),
    );
    assert.ok(
      agyBot.patches.some(
        (p) => p.messageId === secondCardId && p.markdown.includes('全部执行完成'),
      ),
    );
  } finally {
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

async function startFeishuProgressTurn(
  t: TestContext,
  options: { maxProgressPatches?: number; maxProgressCards?: number; maxLongTaskCards?: number; longTaskCardIntervalMs?: number },
) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-periodic-progress-'));
  const config = createTestConfig(tmpDir);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let heartbeat!: () => void;
  const setInterval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (callback: () => void) => {
    heartbeat = callback;
    return setInterval(callback, 60_000);
  });

  let start!: (onProgress: (update: RunnerProgress) => void) => void;
  let release!: () => void;
  let finish!: () => void;
  const started = new Promise<(update: RunnerProgress) => void>((resolve) => { start = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  t.mock.method(agyBot, 'removeReaction', async () => { finish(); });
  t.after(async () => {
    release();
    await finished;
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });

  const orchestrator = new Orchestrator({
    config, stateStore, agyBot, codexBot: new MockBotMessenger('codex', 'ou_codex_bot', 'Codex'),
    ...options,
    progressPatchIntervalMs: 1000,
    finalNewMessageAfterSec: 0,
    agyRunner: {
      async run(input) {
        start(input.onProgress!);
        await released;
        return { replyText: '长任务完成' };
      },
    },
  });
  await orchestrator.handleIncomingMessage({
    botId: 'agy', messageId: 'user_periodic', chatId: 'periodic-chat', chatType: 'p2p',
    senderType: 'user', senderOpenId: 'human', messageType: 'text', text: '长任务测试',
    mentionedSelf: true, mentions: [],
  });
  const onProgress = await started;
  const flushPatches = () => new Promise<void>((resolve) => setImmediate(resolve));
  return {
    agyBot,
    async report(partialText: string) {
      now += 1000;
      onProgress({ partialText });
      await flushPatches();
    },
    async heartbeatAfter(ms: number) {
      now += ms;
      heartbeat();
      await flushPatches();
    },
  };
}

test('Orchestrator gives capped Feishu tasks fresh progress cards on the heartbeat until the periodic limit', async (t) => {
  const { agyBot, report, heartbeatAfter } = await startFeishuProgressTurn(t, {
    maxProgressPatches: 1, maxProgressCards: 2, maxLongTaskCards: 1,
  });
  await report('第一张卡进度');
  await report('第二张卡创建');
  await report('第二张卡更新');
  await report('常规预算耗尽');
  const cappedId = agyBot.sent[1].id;
  assert.equal(agyBot.sent.length, 2);
  assert.equal(agyBot.patches.at(-1)?.messageId, cappedId);
  assert.match(agyBot.patches.at(-1)?.opts?.footer ?? '', /每 5分钟 自动续发新进度卡/);

  const patchCount = agyBot.patches.length;
  await report('等待续卡期间的最新进度');
  await heartbeatAfter(296_000);
  assert.equal(agyBot.patches.length, patchCount);
  assert.equal(agyBot.sent.length, 2);

  await heartbeatAfter(1000);
  assert.equal(agyBot.sent.length, 3);
  const periodicCard = agyBot.sent[2];
  assert.notEqual(periodicCard.id, cappedId);
  assert.match(periodicCard.text, /等待续卡期间的最新进度/);
  assert.equal(agyBot.patches.at(-1)?.messageId, cappedId);
  assert.equal(agyBot.patches.at(-1)?.opts?.template, 'grey');
  assert.match(agyBot.patches.at(-1)?.opts?.footer ?? '', /前 .+ 进度已归档，最新实时进度见下方续卡/);

  await report('续卡恢复实时刷新');
  assert.equal(agyBot.patches.at(-1)?.messageId, periodicCard.id);
  assert.match(agyBot.patches.at(-1)?.markdown ?? '', /续卡恢复实时刷新/);
  assert.match(agyBot.patches.at(-1)?.opts?.footer ?? '', /^⏱️ 已用时/);
  await report('续卡预算耗尽');
  assert.match(agyBot.patches.at(-1)?.opts?.footer ?? '', /暂停本卡实时刷新，完成后将发新消息通知/);
  const finalPatchCount = agyBot.patches.length;
  await heartbeatAfter(600_000);
  await report('达到上限后的进度');
  assert.equal(agyBot.sent.length, 3);
  assert.equal(agyBot.patches.length, finalPatchCount);
});

test('Orchestrator keeps Feishu live progress after one or two failed patches and clears the streak on success', async (t) => {
  const { agyBot, report } = await startFeishuProgressTurn(t, {});
  for (const failures of [1, 2]) {
    agyBot.patchShouldFail = true;
    for (let i = 1; i <= failures; i += 1) {
      await report(`第 ${i} 次更新失败`);
    }
    agyBot.patchShouldFail = false;
    const recovery = `${failures} 次失败后更新恢复`;
    await report(recovery);
    assert.ok(agyBot.patches.at(-1)?.markdown.includes(recovery));
    assert.equal(agyBot.patches.at(-1)?.messageId, agyBot.sent[0].id);
  }
  assert.equal(agyBot.patches.length, 5);
  assert.equal(agyBot.sent.length, 1);
});

test('Orchestrator rotates the Feishu card after three consecutive failed patches', async (t) => {
  const { agyBot, report, heartbeatAfter } = await startFeishuProgressTurn(t, { longTaskCardIntervalMs: 10_000 });
  const update = agyBot.updateMarkdownCard.bind(agyBot);
  t.mock.method(agyBot, 'updateMarkdownCard', async (id: string, body: string, opts?: MarkdownCardOptions) => {
    const ok = await update(id, body, opts);
    if (body.includes('更新失败二')) throw new Error('temporary patch error');
    return ok;
  });
  agyBot.patchShouldFail = true;
  await report('更新失败一');
  await report('更新失败二');
  await report('更新失败三');
  assert.equal(agyBot.patches.length, 3);

  await report('等待恢复的最新进度');
  await heartbeatAfter(5000);
  assert.equal(agyBot.patches.length, 3);
  assert.equal(agyBot.sent.length, 1);

  await heartbeatAfter(1000);
  assert.equal(agyBot.sent.length, 2);
  assert.match(agyBot.sent[1].text, /等待恢复的最新进度/);
  agyBot.patchShouldFail = false;
  await report('新卡开始实时刷新');
  assert.equal(agyBot.patches.at(-1)?.messageId, agyBot.sent[1].id);
  assert.match(agyBot.patches.at(-1)?.markdown ?? '', /新卡开始实时刷新/);
});

test('Orchestrator backs off between failed Feishu card sends and retries with the latest progress', async (t) => {
  const { agyBot, report, heartbeatAfter } = await startFeishuProgressTurn(t, {
    maxProgressPatches: 1, maxProgressCards: 2, longTaskCardIntervalMs: 10_000, maxLongTaskCards: 1,
  });
  const send = agyBot.sendMarkdownCard.bind(agyBot);
  let attempts = 0;
  t.mock.method(agyBot, 'sendMarkdownCard', async (chatId: string, body: string, opts?: SendMarkdownCardOptions) => {
    attempts += 1;
    if (attempts === 1) return [];
    if (attempts === 2) throw new Error('temporary send error');
    return send(chatId, body, opts);
  });

  await report('常规进度');
  await report('首次续卡未成功');
  assert.equal(attempts, 1);
  await heartbeatAfter(9000);
  assert.equal(attempts, 1);
  await report('第二次续卡未成功');
  assert.equal(attempts, 2);
  assert.equal(agyBot.sent.length, 1);

  await report('续卡应展示的最新进度');
  await heartbeatAfter(8000);
  assert.equal(attempts, 2);
  await heartbeatAfter(1000);
  assert.equal(attempts, 3);
  assert.equal(agyBot.sent.length, 2);
  assert.match(agyBot.sent[1].text, /续卡应展示的最新进度/);
});

test('Orchestrator shows friendly progress and queue notices by default', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-queue-live-'));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const config = createTestConfig(tmpDir, 2);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  try {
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
          now += 93_000;
          input.onProgress?.({ statusLine: '正在处理任务...', toolEvent: 'edit_file (revise_all.py)' });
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
      maxConcurrentRuns: 1,
    });

    const message: IncomingMessage = {
      botId: 'agy',
      messageId: 'om_q_1',
      chatId: 'oc_chat_q',
      chatType: 'p2p',
      senderType: 'user',
      senderOpenId: 'ou_human_1',
      senderUnionId: 'on_human_1',
      messageType: 'text',
      text: '  重活任务\n\t0123456789012345678901234567890123  ',
      mentionedSelf: true,
      mentions: [],
    };
    await orchestrator.handleIncomingMessage(message);
    await flushMicrotasks(10);

    for (let i = 2; i <= 4; i += 1) {
      await orchestrator.handleIncomingMessage({ ...message, messageId: `om_q_${i}`, text: `独立任务 ${i}` });
    }

    const livePatch = agyBot.patches[0];
    releaseFirst();
    await flushMicrotasks();

    assert.match(livePatch.markdown, /^⏳ 正在整理和编写内容\.\.\./);
    assert.match(livePatch.markdown, /任务较复杂/);
    assert.doesNotMatch(livePatch.markdown, /edit_file|revise_all\.py|🔧/);
    assert.equal(livePatch.opts?.footer, '⏱️ 已用时 1分33秒 · 发送 `/stop` 可取消');

    const queueCard = agyBot.sent.find((m) => m.replyTo === 'om_q_2');
    assert.ok(queueCard);
    assert.match(queueCard.text, /前面有 \*\*1 个任务正在处理\*\*，已为你排队（发送 `\/stop` 可取消当前任务）/);
    const activeSummary = /当前任务进展：已用时 1分33秒 · 「重活任务 01234567890123456789012\.\.\.」.*正在整理和编写内容/;
    assert.match(queueCard.text, activeSummary);
    assert.doesNotMatch(queueCard.text, /最近工具|edit_file|revise_all\.py/);
    const fourthNotice = agyBot.sent.find((m) => m.replyTo === 'om_q_4')?.text ?? '';
    assert.match(fourthNotice, /前面还有 \*\*3\*\* 个任务（1 个处理中，2 个排队中）/);
    assert.match(fourthNotice, activeSummary);
  } finally {
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test('Orchestrator shows the active step and then the concrete focus in live cards and queue notices', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-queue-steps-'));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const config = createTestConfig(tmpDir);
  const stateStore = new StateStore(config.stateFile, tmpDir);
  t.after(async () => {
    await stateStore.save();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  });
  const agyBot = new MockBotMessenger('agy', 'ou_agy_bot', 'Antigravity');
  const acc = new AgyStreamAccumulator();
  let releaseFirst!: () => void;
  const firstDone = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let onProgress: ((update: RunnerProgress) => void) | undefined;
  const orchestrator = new Orchestrator({
    config,
    stateStore,
    agyBot,
    codexBot: new MockBotMessenger('codex', 'ou_codex_bot', 'Codex'),
    agyRunner: {
      async run(input) {
        onProgress = input.onProgress;
        await firstDone;
        return { replyText: '订单核对完成' };
      },
    },
    progressPatchIntervalMs: 500,
    maxConcurrentRuns: 1,
  });
  const message: IncomingMessage = {
    botId: 'agy', messageId: 'om_steps_1', chatId: 'oc_chat_steps', chatType: 'p2p',
    senderType: 'user', senderOpenId: 'ou_human_1', senderUnionId: 'on_human_1',
    messageType: 'text', text: '核对订单', mentionedSelf: true, mentions: [],
  };
  const emitTool = (tool_name: string, parameters: Record<string, unknown>) => {
    now += 500;
    acc.handleEvent({
      event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name, tool_info: { parameters } },
    }, onProgress);
  };
  const steps = [{ title: '收集订单', status: 'done' }, { title: '核对金额', status: 'in_progress' }];
  try {
    await orchestrator.handleIncomingMessage(message);
    await flushMicrotasks(10);
    assert.ok(onProgress);

    emitTool('view_file', { Path: '/tmp/orders.csv' });
    emitTool('update_steps', { steps });
    await orchestrator.handleIncomingMessage({ ...message, messageId: 'om_steps_2', text: '独立任务：核对上月订单' });
    await flushMicrotasks(10);
    const stepBody = agyBot.patches.at(-1)?.markdown;
    assert.equal(stepBody, '⏳ 当前正在：**核对金额**\n\n**任务进度**\n- ✅ 收集订单\n- 🔄 核对金额');
    assert.match(agyBot.sent.find((m) => m.replyTo === 'om_steps_2')?.text ?? '', /当前任务进展：.*核对金额/);

    emitTool('update_focus', { focus: '正在核对上周的订单金额' });
    await orchestrator.handleIncomingMessage({ ...message, messageId: 'om_steps_3', text: '独立任务：汇总差异' });
    await flushMicrotasks(10);
    const focusBody = agyBot.patches.at(-1)?.markdown;
    assert.equal(focusBody, stepBody?.replace('**核对金额**', '**正在核对上周的订单金额**'));
    const queueBody = agyBot.sent.find((m) => m.replyTo === 'om_steps_3')?.text ?? '';
    assert.match(queueBody, /当前任务进展：.*正在核对上周的订单金额/);
    assert.doesNotMatch(queueBody, /最近工具|正在查阅相关资料|orders\.csv/);
  } finally {
    releaseFirst();
    await flushMicrotasks(10);
  }
});

test('AppendOnlyProgressLog maintains strict prefix monotonicity across friendly and technical updates', () => {
  const startedAt = 1_000_000;
  const log = new AppendOnlyProgressLog(startedAt);
  let prev = log.currentText;
  assert.equal(prev, APPEND_ONLY_INITIAL_PROGRESS);

  const assertAdvanced = (input: Parameters<AppendOnlyProgressLog['advance']>[0], expectChanged: boolean) => {
    const res = log.advance(input);
    assert.equal(res.changed, expectChanged);
    assert.ok(res.text.startsWith(prev));
    assert.equal(res.text.trim(), res.text);
    prev = res.text;
    return res.text;
  };

  // Duplicate friendly actions should not emit new lines.
  const firstTool = assertAdvanced({
    style: 'friendly', toolEvents: ['read_file (/tmp/a.md)'], partialText: '', elapsedSec: 3, nowMs: startedAt + 3_000,
  }, true);
  assert.match(firstTool, /\*\*执行进展\*\*\n\n🔄 正在查阅相关资料 · 3秒$/);
  assertAdvanced({
    style: 'friendly', toolEvents: ['read_file (/tmp/b.md)'], partialText: '', elapsedSec: 8, nowMs: startedAt + 8_000,
  }, false);

  // Plan arrival and step progression render clean numbered plans without collapsing into slashes or bullets.
  const withPlan = assertAdvanced({
    style: 'friendly',
    steps: [{ title: '核对错题', status: 'in_progress' }, { title: '导出PDF', status: 'pending' }],
    toolEvents: ['read_file (/tmp/b.md)'],
    partialText: '',
    elapsedSec: 12,
    nowMs: startedAt + 12_000,
  }, true);
  assert.match(withPlan, /\*\*任务计划\*\*\n1\. 核对错题\n2\. 导出PDF\n\n🔄 \*\*核对错题\*\* · 12秒$/);

  const withDoneAndFocus = assertAdvanced({
    style: 'friendly',
    focus: '正在导出四份打印版PDF',
    steps: [{ title: '核对错题', status: 'done' }, { title: '导出PDF', status: 'in_progress' }],
    toolEvents: ['write_file (/tmp/a.pdf)'],
    partialText: '',
    elapsedSec: 45,
    nowMs: startedAt + 45_000,
  }, true);
  assert.match(withDoneAndFocus, /✅ 已完成：核对错题 · 45秒\n\n🔄 \*\*正在导出四份打印版PDF\*\* · 45秒$/);

  // Different tool category during the same focus emits a sub-action entry; same category repeats do not.
  const withSubAction = assertAdvanced({
    style: 'friendly',
    focus: '正在导出四份打印版PDF',
    steps: [{ title: '核对错题', status: 'done' }, { title: '导出PDF', status: 'in_progress' }],
    toolEvents: ['run_command (ssh root@server nginx -t)'],
    partialText: '',
    elapsedSec: 60,
    nowMs: startedAt + 60_000,
  }, true);
  assert.match(withSubAction, /↳ 正在连接服务器并处理部署配置 · 1分钟$/);
  assertAdvanced({
    style: 'friendly',
    focus: '正在导出四份打印版PDF',
    steps: [{ title: '核对错题', status: 'done' }, { title: '导出PDF', status: 'in_progress' }],
    toolEvents: ['run_command (scp a.html root@server:/opt/)'],
    partialText: '',
    elapsedSec: 70,
    nowMs: startedAt + 70_000,
  }, false);

  // Final reply drafting + 90s reassurance only appear once each.
  const withDraftAnd90s = assertAdvanced({
    style: 'friendly',
    focus: '正在导出四份打印版PDF',
    steps: [{ title: '核对错题', status: 'done' }, { title: '导出PDF', status: 'done' }],
    toolEvents: ['write_file (/tmp/a.pdf)'],
    partialText: '已完成所有导出',
    elapsedSec: 95,
    nowMs: startedAt + 95_000,
  }, true);
  assert.match(
    withDraftAnd90s,
    /✅ 已完成：导出PDF · 1分35秒\n\n↳ 正在生成文档与页面 · 1分35秒\n\n✍️ 正在整理最终回复\.\.\. · 1分35秒\n\n> 💡 任务较复杂/,
  );

  const quiet = (elapsedSec: number, expectChanged: boolean, focus = '正在导出四份打印版PDF') => assertAdvanced({
    style: 'friendly',
    focus,
    steps: [{ title: '核对错题', status: 'done' }, { title: '导出PDF', status: 'done' }],
    toolEvents: ['write_file (/tmp/a.pdf)'],
    partialText: '已完成所有导出',
    elapsedSec,
    nowMs: startedAt + elapsedSec * 1000,
  }, expectChanged);
  quiet(154, false);
  const keepAlive = quiet(155, true);
  assert.match(keepAlive, /⏱️ 仍在推进「正在导出四份打印版PDF」· 已用时 2分35秒$/);
  assert.doesNotMatch(keepAlive, /^- /m);
  quiet(274, false);
  assert.match(quiet(275, true), /⏱️ 后台仍在持续处理，完成后会自动更新结果 · 已用时 4分35秒$/);
  quiet(574, false);
  assert.match(quiet(575, true), /⏱️ 后台仍在持续处理，完成后会自动更新结果 · 已用时 9分35秒$/);
  quiet(875, false);
  quiet(900, true, '正在核对导出的文件');
  quiet(959, false, '正在核对导出的文件');
  assert.match(quiet(960, true, '正在核对导出的文件'), /⏱️ 仍在推进「正在核对导出的文件」· 已用时 16分钟$/);

  const capped = log.appendCapNotice(965);
  assert.ok(capped.startsWith(prev));
  assert.match(capped, /> ⏱️ 任务仍在后台处理中，完成后将直接更新最终结果 · 已用时 16分5秒$/);
  assert.equal(log.appendCapNotice(970), capped);

  // Technical mode also strictly appends raw tool events without overwriting history.
  const techLog = new AppendOnlyProgressLog(startedAt);
  const techInit = techLog.currentText;
  const techStep = techLog.advance({
    style: 'technical', toolEvents: ['run_command (npm test)'], partialText: '', elapsedSec: 5, nowMs: startedAt + 5_000,
  });
  assert.equal(techStep.changed, true);
  assert.ok(techStep.text.startsWith(techInit));
  assert.match(techStep.text, /\*\*执行进展\*\*\n\n🔧 `run_command \(npm test\)` · 5秒$/);
});
