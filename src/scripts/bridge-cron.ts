import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '../config.js';
import { BridgeScheduler, parseJobId, runProbe } from '../scheduler.js';

const flags = [
  'db', 'now', 'chat-id', 'chat-type', 'chat-title', 'channel', 'role', 'bot', 'title', 'kind', 'expr', 'mode', 'prompt',
  'probe-preset', 'preset', 'silent-when-clear', 'target-open-id', 'target-name', 'creator-open-id', 'creator-name',
  'escalate-every-min', 'escalate-max', 'max-runs', 'id', 'reason', 'limit',
];

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { ...Object.fromEntries(flags.map(key => [key, { type: 'string' }])), all: { type: 'boolean' } },
  });
  const args = values as Record<string, string | undefined>;
  const [command] = positionals;
  if (positionals.length !== 1 || !['create', 'list', 'runs', 'pause', 'resume', 'cancel', 'delete', 'probe'].includes(command)) {
    throw new Error('请选择子命令 create、list、runs、pause、resume、cancel、delete 或 probe');
  }
  const required = (name: string) => {
    const value = args[name]?.trim();
    if (!value) throw new Error(`缺少必要参数 --${name}`);
    return value;
  };
  const fixedNow = args.now === undefined ? undefined : Number(args.now);
  if (fixedNow !== undefined && !Number.isSafeInteger(fixedNow)) throw new Error('--now 须为毫秒时间戳');
  if (command === 'probe') return runProbe(args.preset ?? required('probe-preset'), fixedNow);
  const limit = args.limit === undefined ? undefined : Number(args.limit);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) throw new Error('--limit 必须是正整数');
  let stateFile: string | undefined;
  if (args.db === undefined) {
    const bridgeRoot = fileURLToPath(new URL('../..', import.meta.url));
    // loadConfig 会相对当前工作目录将 STATE_FILE 解析为绝对路径。
    process.chdir(bridgeRoot);
    stateFile = loadConfig({ envFile: path.join(bridgeRoot, '.env'), requireBothApps: false }).stateFile;
  }
  const scheduler = new BridgeScheduler({
    dbPath: args.db,
    stateFile,
    now: fixedNow === undefined ? undefined : () => fixedNow,
  });
  try {
    if (command === 'create') {
      const silent = args['silent-when-clear'] ?? 'true';
      if (!['1', '0', 'true', 'false'].includes(silent)) throw new Error('--silent-when-clear 请使用 1、0、true 或 false');
      return { job: scheduler.create({
        chatId: required('chat-id'), chatType: required('chat-type'), chatTitle: args['chat-title'],
        channel: args.channel, role: args.role, bot: args.bot, title: required('title'), kind: required('kind'),
        expr: required('expr'), mode: required('mode'), prompt: required('prompt'), probePreset: args['probe-preset'],
        silentWhenClear: silent === '1' || silent === 'true', targetOpenId: args['target-open-id'], targetName: args['target-name'],
        creatorOpenId: args['creator-open-id'], creatorName: args['creator-name'], escalateEveryMin: Number(args['escalate-every-min'] ?? 0),
        escalateMax: Number(args['escalate-max'] ?? 0), maxRuns: Number(args['max-runs'] ?? 0),
      }) };
    }
    if (command === 'list') {
      const chatId = values.all ? undefined : required('chat-id');
      return { jobs: scheduler.list(chatId, args.channel, limit) };
    }
    const id = parseJobId(required('id'));
    const job = scheduler.get(id, args['chat-id'], args.channel);
    switch (command) {
      case 'runs': return { job, runs: scheduler.runs(id, limit) };
      case 'pause': return { job: scheduler.pause(id) };
      case 'resume': return { job: scheduler.resume(id) };
      case 'cancel': return { job: scheduler.cancel(id, args.reason) };
      case 'delete': scheduler.delete(id); return { deleted: id };
    }
  } finally {
    scheduler.close();
  }
}

try {
  console.log(JSON.stringify({ ok: true, ...await main() }));
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: '定时督办命令失败：' + (err instanceof Error ? err.message : String(err)) }));
  process.exitCode = 1;
}
