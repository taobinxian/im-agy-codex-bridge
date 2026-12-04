import { spawn } from 'node:child_process';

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

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (idleTimer) clearTimeout(idleTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (options.signal && onAbort) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const terminateChild = () => {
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
        timedOut = true;
        timeoutKind = 'wall';
        terminateChild();
      }, options.timeoutMs);
      timeoutTimer.unref();
    }

    const armIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (options.idleTimeoutMs && options.idleTimeoutMs > 0 && !settled) {
        idleTimer = setTimeout(() => {
          timedOut = true;
          timeoutKind = 'idle';
          terminateChild();
        }, options.idleTimeoutMs);
        idleTimer.unref();
      }
    };
    armIdleTimer();

    const pushChunk = (chunk: string, isStderr: boolean) => {
      armIdleTimer();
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
