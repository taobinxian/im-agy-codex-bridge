import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SpawnResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
  timedOut: boolean;
  timeoutKind?: 'idle' | 'wall';
}

export interface SpawnOptions {
  cwd: string;
  timeoutMs: number;
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  checkActivity?: (pid: number) => Promise<boolean> | boolean;
  onIdleExtended?: (extensionCount: number) => void;
  maxIdleExtensions?: number;
}

export type ProgressStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface ProgressStep {
  title: string;
  status: ProgressStepStatus;
}

export interface RunnerProgress {
  toolEvent?: string;
  partialText?: string;
  statusLine?: string;
  focus?: string;
  steps?: ProgressStep[];
}

export function parsePsCpuTimeSeconds(raw: string): number {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):([0-5]\d(?:\.\d{2})?)$/.exec(raw.trim());
  if (!match) return 0;
  const [, days, hours, minutes, seconds] = match;
  if ((days && Number(hours) >= 24) || (hours && Number(minutes) >= 60)) return 0;
  const total = Number(days ?? 0) * 86400 + Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds);
  return Number.isFinite(total) ? total : 0;
}

async function sampleProcessGroupCpuSec(pgid: number): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,pgid=,stat=,cputime='], { timeout: 2000 });
    let total: number | null = null;
    for (const line of stdout.split('\n')) {
      const [, pgidCol, statCol, cpuCol] = line.trim().split(/\s+/);
      if (Number(pgidCol) === pgid && statCol && cpuCol && !statCol.startsWith('Z')) {
        total = (total ?? 0) + parsePsCpuTimeSeconds(cpuCol);
      }
    }
    return total;
  } catch {
    return null;
  }
}

function killProcessTree(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      // Process already exited.
    }
  }
}

/**
 * Spawns a CLI process in its own process group with incremental line callbacks,
 * an activity-resetting idle watchdog, optional wall-clock timeout, and AbortSignal teardown.
 */
export function runChildProcess(
  command: string,
  args: string[],
  options: SpawnOptions,
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: 'Aborted before start',
        aborted: true,
        timedOut: false,
      });
      return;
    }

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    let stdout = '';
    let stderr = '';
    let stdoutLineBuf = '';
    let stderrLineBuf = '';
    let aborted = false;
    let timedOut = false;
    let timeoutKind: 'idle' | 'wall' | undefined;
    let settled = false;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let idleExtensions = 0;
    let idleTimerToken = 0;
    let baselineCpuSec: number | null = null;

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const terminateChild = () => {
      if (forceKillTimer) return;
      killProcessTree(child.pid, 'SIGTERM');
      forceKillTimer = setTimeout(() => {
        killProcessTree(child.pid, 'SIGKILL');
      }, 4000);
      forceKillTimer.unref();
    };

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (options.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled || aborted || timedOut) return;
        timedOut = true;
        timeoutKind = 'wall';
        terminateChild();
      }, options.timeoutMs);
      timeoutTimer.unref();
    }

    const armIdleTimer = (resetExtensions = true) => {
      if (idleTimer) clearTimeout(idleTimer);
      const token = ++idleTimerToken;
      if (resetExtensions) idleExtensions = 0;
      if (options.idleTimeoutMs && options.idleTimeoutMs > 0 && !settled) {
        if (resetExtensions && !options.checkActivity && child.pid) {
          baselineCpuSec = null;
          void sampleProcessGroupCpuSec(child.pid).then((sample) => {
            if (token === idleTimerToken && !settled) baselineCpuSec = sample;
          });
        }

        const isStale = () => settled || aborted || timedOut || token !== idleTimerToken;
        idleTimer = setTimeout(async () => {
          if (isStale()) return;
          const maxExt = options.maxIdleExtensions ?? 3;
          if (idleExtensions < maxExt && child.pid) {
            let currentCpu: number | null = null;
            let active = false;
            if (options.checkActivity) {
              try {
                active = Boolean(await options.checkActivity(child.pid));
              } catch {
                // A failed activity check cannot extend the idle deadline.
              }
            } else {
              currentCpu = await sampleProcessGroupCpuSec(child.pid);
              active = baselineCpuSec !== null && currentCpu !== null && currentCpu > baselineCpuSec + 0.5;
            }
            if (isStale()) return;
            if (active) {
              idleExtensions += 1;
              if (currentCpu !== null) baselineCpuSec = currentCpu;
              options.onIdleExtended?.(idleExtensions);
              if (!isStale()) armIdleTimer(false);
              return;
            }
          }
          timedOut = true;
          timeoutKind = 'idle';
          terminateChild();
        }, options.idleTimeoutMs);
        idleTimer.unref();
      }
    };
    armIdleTimer();

    const pushChunk = (chunk: string, isStderr: boolean) => {
      armIdleTimer(true);
      if (isStderr) {
        stderr += chunk;
        if (options.onStderrLine) {
          stderrLineBuf += chunk;
          const parts = stderrLineBuf.split(/\r?\n/);
          stderrLineBuf = parts.pop() ?? '';
          for (const line of parts) {
            options.onStderrLine(line);
          }
        }
      } else {
        stdout += chunk;
        if (options.onStdoutLine) {
          stdoutLineBuf += chunk;
          const parts = stdoutLineBuf.split(/\r?\n/);
          stdoutLineBuf = parts.pop() ?? '';
          for (const line of parts) {
            options.onStdoutLine(line);
          }
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => pushChunk(chunk, false));
    child.stderr.on('data', (chunk: string) => pushChunk(chunk, true));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (options.onStdoutLine && stdoutLineBuf.trim()) {
        options.onStdoutLine(stdoutLineBuf);
      }
      if (options.onStderrLine && stderrLineBuf.trim()) {
        options.onStderrLine(stderrLineBuf);
      }
      cleanup();
      resolve({
        exitCode: code,
        stdout,
        stderr,
        aborted,
        timedOut,
        timeoutKind,
      });
    });
  });
}
