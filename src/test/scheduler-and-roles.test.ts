import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { BotMessenger, IncomingMessage, MarkdownCardOptions } from '../channels/types.js';
import { loadConfig } from '../config.js';
import { Orchestrator } from '../orchestrator.js';
import { extractRoleDirective, formatRoleCardTitle } from '../roles.js';
import { buildAgyPrompt, type AgyRunInput } from '../runners/agy-runner.js';
import { buildCodexPrompt } from '../runners/codex-runner.js';
import { BridgeScheduler, computeNextCronRunMs, summarizeWorkbench, type ScheduledTurn } from '../scheduler.js';
import { StateStore } from '../state.js';

const now = Date.parse('2027-01-01T15:59:00Z');
const once = { chatId: 'room', chatType: 'group', title: '核验', prompt: '请提交', kind: 'once',
  expr: String(now + 10_000), mode: 'notify_only', targetOpenId: 'ou_abc', escalateEveryMin: 15, escalateMax: 2 } as const;

function temporaryDb(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-cron-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'scheduler.db');
}

function setup(t: TestContext, reply = '收到') {
  const dbPath = temporaryDb(t);
  let clear = false;
  let clock = now;
  const scheduler = new BridgeScheduler({ dbPath, now: () => clock,
    probe: async () => ({ clear, count: clear ? 0 : 1, summary: '逾期事项 A' }) });
  t.after(() => scheduler.close());
  const cards: Array<{ text: string; opts?: MarkdownCardOptions }> = [];
  const bot: BotMessenger = {
    id: 'agy', displayName: 'Antigravity', openId: 'ou_bot',
    async sendMarkdownCard(_, text, opts) { cards.push({ text, opts }); return ['m1']; },
    async updateMarkdownCard(_, text, opts) { cards.push({ text, opts }); return true; },
    async addReaction() { return 'r'; }, async removeReaction() {}, async sendText() { return []; },
    async sendLocalFile() { return { ok: false }; },
  };
  const config = loadConfig({ requireBothApps: false, envFile: path.join(path.dirname(dbPath), '.env') });
  config.stateFile = path.join(path.dirname(dbPath), 'state.json');
  config.allowedChatIds.clear();
  config.allowedUserUnionIds.clear();
  const inputs: AgyRunInput[] = [];
  const orchestrator = new Orchestrator({ config, scheduler, agyBot: bot, codexBot: { ...bot, id: 'codex', openId: 'ou_codex' },
    stateStore: new StateStore(config.stateFile, os.tmpdir()), progressPatchIntervalMs: 0,
    agyRunner: { async run(input) {
      inputs.push(input);
      input.onProgress?.({ partialText: '[ROL' });
      input.onProgress?.({ partialText: reply });
      await new Promise(resolve => setImmediate(resolve));
      return { replyText: reply };
    } } });
  t.after(() => orchestrator.shutdown());
  let seq = 0;
  const send = (text: string, overrides?: Partial<IncomingMessage>) => orchestrator.handleIncomingMessage({
    chatId: 'room', chatType: 'group', botId: 'agy', senderType: 'user', senderOpenId: 'ou_abc',
    messageId: String(++seq), messageType: 'text', mentionedSelf: true, text,
    mentions: [{ key: '1', name: '机器人', openId: 'ou_bot' }, { key: '2', name: '小明', openId: 'ou_xyz' }], ...overrides,
  });
  return { scheduler, orchestrator, cards, send, inputs, config, dbPath, setClear(value: boolean) { clear = value; },
    tick(ms = 10_000) { clock += ms; return scheduler.tick(); } };
}

test('角色只解析正文开头与独立行，保留代码示例并隐藏流式残片', () => {
  assert.equal(formatRoleCardTitle('P01'), '🧭 P01 司南 · 总控与监工');
  assert.equal(extractRoleDirective('[role:p01]正文').cleanedText, '正文');
  assert.deepEqual(extractRoleDirective('开始\n[ROLE:P05:到点查岗]\n正文', true), {
    roleCode: 'P05', cardTitle: '🔍 P05 明镜 · 到点查岗', customLabel: '到点查岗', template: 'orange', cleanedText: '开始\n正文',
  });
  for (const text of ['正文 [ROLE:P05]', '[ROLE:P08]', '`[ROLE:P01]`', '```\n[ROLE:P02]\n```', '`x`[ROLE:P01]']) {
    assert.deepEqual(extractRoleDirective(text), { cleanedText: text });
  }
  for (const suffix of ['[R', '[ROLE', '[ROLE:P05:查']) {
    assert.equal(extractRoleDirective('正文\n' + suffix, true).cleanedText, '正文');
  }
  assert.equal(formatRoleCardTitle('P05', '字'.repeat(30) + '\n更多'), '🔍 P05 明镜 · ' + '字'.repeat(24));
});

test('飞书进度和终卡显示工位，真实点名去重，提示词只列真人，日志不含正文', { timeout: 5000 }, async t => {
  const { send, cards, inputs, config } = setup(t, '[ROLE:P05:到点查岗]\n机密正文\n[AT_USER:ou_xyz:小明]\n[AT_USER:ou_abc:本人]\n[AT_USER:bad:无效]\n[AT_ALL]');
  const roleLog = new Promise<string>(resolve => {
    t.mock.method(console, 'log', (message: unknown) => {
      if (typeof message === 'string' && message.includes('[StarshipRole]')) resolve(message);
    });
  });
  await send('查岗');
  const line = await roleLog;
  await new Promise(r => setImmediate(r));
  assert.ok(cards.every(c => !/\[ROL|\[AT_/.test(c.text)));
  assert.ok(cards.filter(c => c.opts?.title === '🔍 P05 明镜 · 到点查岗' && c.opts.template === 'orange').length >= 2);
  assert.equal(cards.at(-1)?.text, '<at id="ou_abc"></at>\n<at id="ou_xyz"></at>\n<at id="all"></at>\n机密正文');
  assert.match(line, /role=P05 bot=agy source=chat chat=room \(group\) title=/);
  assert.doesNotMatch(line, /机密正文/);
  for (const prompt of [buildAgyPrompt(inputs[0], config), buildCodexPrompt({ ...inputs[0], senderRole: 'user', epoch: 1, sessionKey: 'room' }, config)]) {
    assert.match(prompt, /当前会话 chatId: room/);
    assert.match(prompt, /openId: ou_abc/);
    assert.match(prompt, /小明 \(openId: ou_xyz\)/);
    assert.doesNotMatch(prompt, /ou_bot/);
    assert.match(prompt, /dist\/scripts\/bridge-cron.js/);
  }
});

test('北京时间跨日、工作日、周日别名、闰年与高频门禁', t => {
  assert.equal(computeNextCronRunMs('* * * * *', now), now + 60_000);
  assert.equal(computeNextCronRunMs('0,30 0-8 * * *', now), now + 60_000);
  for (const sunday of [0, 7]) assert.equal(computeNextCronRunMs('0 9 * * ' + sunday, now), Date.parse('2027-01-03T01:00Z'));
  assert.equal(computeNextCronRunMs('*/15 9-18 * * 1-5', now), Date.parse('2027-01-04T01:00Z'));
  assert.equal(computeNextCronRunMs('0 0 29 2 *', now), Date.parse('2028-02-28T16:00Z'));
  const { scheduler, dbPath } = setup(t);
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  for (const expr of ['* * * * *', '*/5 * * * *', '0,30,35 1 * * *', '0,55 0,23 * * *', '0 25 * * *', '0 0 31 2 *']) {
    assert.throws(() => scheduler.create({ ...once, kind: 'cron', expr }));
  }
  for (const invalid of [{ expr: String(now + 9999) }, { kind: 'interval', expr: '14m' }, { escalateMax: 4 },
    { escalateEveryMin: 14 }, { probePreset: 'shell' }, { mode: 'probe_then_agent' }]) {
    assert.throws(() => scheduler.create({ ...once, ...invalid }));
  }
  const first = scheduler.create(once);
  scheduler.pause(first.id);
  for (let i = 0; i < 20; i++) scheduler.create(once);
  assert.throws(() => scheduler.create(once), /20/);
  assert.throws(() => scheduler.resume(first.id), /20/);
});

test('普通群发言仅为对应真人销账，命令和机器人不会停催', async t => {
  const { scheduler, tick, send, cards, inputs } = setup(t);
  const job = scheduler.create(once);
  await tick();
  assert.equal(cards[0].text, '<at id="ou_abc"></at>\n请提交');
  assert.equal(cards[0].opts?.title, '🔍 P05 明镜 · 定时提醒');
  assert.equal(inputs.length, 0);
  await send('/status');
  assert.match(cards.at(-1)!.text, /启用 1 条.*\/cron/);
  await send('@Antigravity /cron list', { mentionedSelf: false, botId: 'codex' });
  await send('已办', { senderType: 'app' });
  await send('已办', { mentionedSelf: false, senderOpenId: 'ou_other' });
  assert.ok(scheduler.get(job.id).escalation_next_at);
  await send('已办', { mentionedSelf: false });
  assert.equal(scheduler.get(job.id).status, 'completed');
  assert.equal(scheduler.get(job.id).escalation_next_at, null);
  await tick(900_000);
  assert.deepEqual(scheduler.runs(job.id).map(r => r.status), ['satisfied', 'delivered']);
});

test('探针只选未结事项并区分日期，标题脱敏', () => {
  const rows = ['2026-12-31', '2027-01-01', '2027-01-02'].map(date => ({ date, status: '待协调', title: '复查 https://example.com token=secret\n' }));
  const data = [...rows, { ...rows[0], done: true }, { ...rows[0], type: '资料' }, { ...rows[0], status: '完成' }];
  assert.equal(summarizeWorkbench(data, 'lili_workbench_today', now).count, 1);
  const result = summarizeWorkbench(data, 'lili_workbench_overdue', now);
  assert.equal(result.count, 2);
  assert.match(result.summary, /逾期/);
  assert.match(result.summary, /今日/);
  assert.doesNotMatch(result.summary, /secret|https/);
});

test('工作台清空后停止追问，未结时隔离 Agent 并按轮次点名', async t => {
  const { scheduler, tick, orchestrator, cards, setClear, send } = setup(t);
  const turns: ScheduledTurn[] = [];
  t.mock.method(orchestrator, 'enqueueScheduledTurn', async (p: ScheduledTurn) => { turns.push(p); return 'm'; });
  const probe = { ...once, mode: 'probe_then_agent', probePreset: 'lili_workbench_overdue' };
  const a = scheduler.create(probe);
  setClear(true);
  await tick();
  assert.equal(scheduler.runs(a.id)[0].status, 'skipped_clear');
  assert.equal(scheduler.get(a.id).status, 'completed');
  assert.equal(cards.length, 0);
  const b = scheduler.create({ ...probe, expr: String(now + 20_000) });
  setClear(false);
  await tick();
  await send('完成', { mentionedSelf: false });
  await tick(900_000);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].ephemeralSession, true);
  assert.equal(turns[0].turnSource, 'cron');
  assert.match(turns[0].prompt, /逾期事项 A/);
  assert.match(turns[0].prompt, /\[AT_USER:ou_abc:负责人\]/);
  assert.match(turns[1].prompt, /第 1 次追问/);
  setClear(true);
  await tick(900_000);
  assert.equal(scheduler.runs(b.id)[0].status, 'satisfied');
  assert.equal(scheduler.get(b.id).status, 'completed');
});

test('/cron 只管理本会话，手动执行不消耗计划，取消原因可回查', async t => {
  const { scheduler, send, cards } = setup(t);
  scheduler.create(once);
  scheduler.create({ ...once, chatId: 'other' });
  for (const cmd of ['/cron', '/cron list']) {
    await send(cmd);
    assert.match(cards.at(-1)!.text, /#S1.*明镜/);
    assert.doesNotMatch(cards.at(-1)!.text, /#S2/);
  }
  await send('/cron del 2');
  assert.equal(scheduler.get(2).status, 'active');
  await send('/cron pause S1');
  assert.equal(scheduler.get(1).status, 'paused');
  await send('/cron resume 1');
  assert.equal(scheduler.get(1).status, 'active');
  await send('/cron run S1');
  assert.equal(scheduler.runs(1)[0].status, 'delivered');
  assert.equal(scheduler.get(1).run_count, 0);
  await send('/cron del 1 计划调整');
  assert.equal(scheduler.get(1).status, 'cancelled');
  await send('/cron runs S1');
  assert.match(cards.at(-1)!.text, /计划调整/);
  assert.match(cards.at(-1)!.text, /delivered/);
});

test('bridge-cron 跨目录调用时使用安装目录的数据库，不在调用目录建库', t => {
  const root = path.dirname(temporaryDb(t));
  const cwd = path.dirname(temporaryDb(t));
  fs.cpSync(new URL('../', import.meta.url), path.join(root, 'dist'), { recursive: true });
  fs.copyFileSync(new URL('../../package.json', import.meta.url), path.join(root, 'package.json'));
  fs.symlinkSync(fileURLToPath(new URL('../../node_modules', import.meta.url)), path.join(root, 'node_modules'), 'junction');
  const script = path.join(root, 'dist/scripts/bridge-cron.js');
  for (const dir of ['data', 'custom']) {
    if (dir === 'custom') fs.writeFileSync(path.join(root, '.env'), 'STATE_FILE=./custom/state.json\n');
    const res = spawnSync(process.execPath, [script, 'list', '--all'], {
      cwd, encoding: 'utf8', env: { ...process.env, STATE_FILE: undefined },
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.deepEqual(JSON.parse(res.stdout), { ok: true, jobs: [] });
    assert.equal(fs.existsSync(path.join(cwd, 'data/scheduler.db')), false);
    assert.ok(fs.existsSync(path.join(root, dir, 'scheduler.db')));
  }
});

test('bridge-cron 多进程共用数据库，取消保留记录，删除级联清理', t => {
  const db = temporaryDb(t);
  const cli = (...args: string[]) => {
    const res = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/bridge-cron.js', import.meta.url)), ...args, '--db', db], { encoding: 'utf8' });
    const result = JSON.parse(res.stdout);
    assert.equal(res.status === 0, result.ok);
    return result;
  };
  assert.equal(cli('create', '--chat-id', 'room', '--chat-type', 'group', '--title', '提醒', '--mode', 'notify_only',
    '--kind', 'interval', '--expr', '15m', '--prompt', '提交').job.id, 1);
  assert.equal(cli('list', '--chat-id', 'room').jobs.length, 1);
  assert.equal(cli('pause', '--id', 'S1').job.status, 'paused');
  assert.equal(cli('resume', '--id', '1').job.status, 'active');
  assert.equal(cli('cancel', '--id', '1', '--reason', '取消测试').job.cancel_reason, '取消测试');
  assert.equal(cli('runs', '--id', '1').runs[0].status, 'cancelled');
  assert.equal(cli('delete', '--id', '1').ok, true);
  assert.deepEqual(cli('list', '--all').jobs, []);
  assert.equal(cli('probe', '--preset', 'invalid').ok, false);
  const reader = new DatabaseSync(db, { readOnly: true });
  try {
    assert.equal(reader.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    assert.equal(reader.prepare('SELECT count(*) AS n FROM job_runs').get()?.n, 0);
  } finally {
    reader.close();
  }
});

test('一次性查岗仅按配置追问两轮，重复 tick 不重复投递', async t => {
  const { scheduler, tick, cards } = setup(t);
  const job = scheduler.create(once);
  await Promise.all([tick(), scheduler.tick()]);
  assert.equal(scheduler.get(job.id).status, 'active');
  await tick(900_000);
  assert.equal(scheduler.get(job.id).escalation_count, 1);
  await tick(900_000);
  await tick(900_000);
  assert.equal(cards.length, 3);
  assert.equal(cards[2].opts?.title, '🔍 P05 明镜 · 逾期追问');
  assert.equal(scheduler.get(job.id).escalation_next_at, null);
  assert.equal(scheduler.get(job.id).status, 'completed');
  assert.deepEqual(scheduler.runs(job.id).map(r => r.kind), ['escalation', 'escalation', 'scheduled']);
});

test('定时 Agent 默认工位生效，按真实结果记录，达到 max_runs 后收尾', async t => {
  const { scheduler, tick, cards, inputs, orchestrator } = setup(t);
  const job = scheduler.create({ ...once, mode: 'agent_turn', role: 'P03', kind: 'interval', expr: '1h', maxRuns: 2 });
  const log = t.mock.method(console, 'log', () => {});
  await tick(3600_000);
  assert.equal(inputs[0].conversationId, undefined);
  assert.equal(cards.at(-1)?.opts?.title, '✍️ P03 墨白 · 定时巡检');
  assert.equal(cards.at(-1)?.opts?.template, 'indigo');
  assert.equal(scheduler.runs(job.id)[0].message_id, 'm1');
  assert.equal(scheduler.get(job.id).next_run_at, now + 7200_000);
  assert.equal(scheduler.get(job.id).run_count, 1);
  assert.equal(log.mock.calls.length, 1);
  assert.match(log.mock.calls[0].arguments[0], /role=P03 bot=agy source=cron/);
  t.mock.method(orchestrator, 'enqueueScheduledTurn', async () => { throw new Error('投递失败'); });
  await tick(3600_000);
  assert.equal(scheduler.runs(job.id)[0].status, 'failed');
  assert.equal(scheduler.get(job.id).last_error, '投递失败');
  assert.equal(scheduler.get(job.id).status, 'completed');
  assert.equal(log.mock.calls.length, 1);
});

test('空探针可发绿色确认卡，Agent 自选工位优先且不重复插入已有点名', async t => {
  const { scheduler, tick, setClear, cards, inputs } = setup(t, '[ROLE:P02]\n<at id="ou_abc"></at>\n[AT_USER:ou_abc:小明]');
  scheduler.create({ ...once, mode: 'probe_then_agent', probePreset: 'lili_workbench_today', silentWhenClear: false });
  setClear(true);
  await tick();
  assert.equal(inputs.length, 0);
  assert.equal(cards[0].opts?.template, 'green');
  scheduler.create({ ...once, mode: 'agent_turn', expr: String(now + 20_000) });
  await tick();
  assert.equal(cards.at(-1)?.opts?.title, '📡 P02 听风 · 情报选题');
  assert.equal(cards.at(-1)?.text, '<at id="ou_abc"></at>');
});

test('CLI 支持以固定时钟创建北京时间单次任务并拒绝不足十秒的任务', t => {
  const db = temporaryDb(t);
  const script = fileURLToPath(new URL('../scripts/bridge-cron.js', import.meta.url));
  for (const [expr, ok] of [['2027-01-01 23:59:09', false], ['2027-01-01 23:59:10', true]] as const) {
    const res = spawnSync(process.execPath, [script, 'create', '--db', db, '--now', String(now), '--chat-id', 'room',
      '--chat-type', 'p2p', '--title', '提醒', '--kind', 'once', '--expr', expr, '--mode', 'notify_only', '--prompt', '提交'],
    { encoding: 'utf8' });
    assert.equal(res.status, ok ? 0 : 1);
    const result = JSON.parse(res.stdout);
    if (ok) assert.equal(result.job.next_run_at, now + 10_000);
    else assert.match(result.error, /10 秒/);
  }
});
