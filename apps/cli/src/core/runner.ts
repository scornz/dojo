import {
  darwinDesktopSelectors,
  darwinExecutable,
  type DesktopSelectors,
} from './darwin-process.ts';
import { spawn as spawnProcess } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import type { Writable } from 'node:stream';

export type OutputStream = 'stdout' | 'stderr';
export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  stdio?: 'pipe' | 'inherit' | 'ignore';
  logFile?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  detached?: boolean;
  onLine?: (line: string, stream: OutputStream) => void;
  onData?: (chunk: string, stream: OutputStream) => void;
}
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export interface RunningProcess {
  pid: number | undefined;
  stdin: Writable | null;
  completion: Promise<RunResult>;
  kill(signal?: NodeJS.Signals): boolean;
}
export interface ProcessRunner {
  executablePath?(pid: number): string | undefined;
  desktopSelectors?(pid: number): DesktopSelectors | undefined;
  spawn(argv: readonly string[], options?: RunOptions): Promise<RunResult>;
  start(argv: readonly string[], options?: RunOptions): RunningProcess;
}

export class NativeRunner implements ProcessRunner {
  executablePath(pid: number) {
    return darwinExecutable(pid);
  }

  desktopSelectors(pid: number) {
    return darwinDesktopSelectors(pid);
  }
  constructor(private readonly signal?: AbortSignal) {}

  async spawn(argv: readonly string[], options: RunOptions = {}): Promise<RunResult> {
    return this.start(argv, options).completion;
  }

  start(argv: readonly string[], options: RunOptions = {}): RunningProcess {
    this.signal?.throwIfAborted();
    options.signal?.throwIfAborted();
    if (!argv.length) throw new Error('A process requires an executable.');
    const signals = [options.signal, ...(options.detached ? [] : [this.signal])].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    const signal = signals.length ? AbortSignal.any(signals) : undefined;
    const logFd = options.logFile ? openSync(options.logFile, 'a', 0o600) : undefined;
    const child = spawnProcess(argv[0], argv.slice(1), {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: logFd === undefined ? (options.stdio ?? 'pipe') : ['ignore', logFd, logFd],
      detached: options.detached,
    });
    if (logFd !== undefined) closeSync(logFd);
    if (options.detached && (logFd !== undefined || options.stdio === 'ignore')) child.unref();
    const output = { stdout: '', stderr: '' };
    const pending = { stdout: '', stderr: '' };
    let timedOut = false;
    let cancelled: Error | undefined;
    let escalation: ReturnType<typeof setTimeout> | undefined;
    const closePipes = () => {
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const abort = () => {
      if (cancelled) return;
      cancelled = signal?.reason instanceof Error ? signal.reason : new Error('Cancelled.');
      child.kill('SIGTERM');
      closePipes();
      escalation = setTimeout(() => child.kill('SIGKILL'), 1_000);
    };
    const timeout = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
          closePipes();
        }, options.timeoutMs)
      : undefined;
    const cleanup = () => {
      clearTimeout(timeout);
      clearTimeout(escalation);
      signal?.removeEventListener('abort', abort);
    };
    const completion = new Promise<RunResult>((resolve, reject) => {
      for (const stream of ['stdout', 'stderr'] as const) {
        child[stream]?.setEncoding('utf8');
        child[stream]?.on('data', (chunk: string) => {
          output[stream] = (output[stream] + chunk).slice(-4 * 1024 * 1024);
          options.onData?.(chunk, stream);
          pending[stream] += chunk;
          const lines = pending[stream].split(/\r?\n/);
          pending[stream] = lines.pop() ?? '';
          for (const line of lines) options.onLine?.(line, stream);
        });
      }
      child.on('error', (error) => {
        cleanup();
        reject(cancelled ?? error);
      });
      child.on('close', (code, signal) => {
        cleanup();
        for (const stream of ['stdout', 'stderr'] as const) {
          if (!cancelled && pending[stream]) options.onLine?.(pending[stream], stream);
        }
        if (cancelled) {
          reject(cancelled);
        } else if (timedOut) {
          reject(new Error(`${argv[0]} timed out after ${options.timeoutMs}ms.`));
        } else {
          resolve({ code: code ?? (signal ? 128 : 1), ...output });
        }
      });
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    child.stdin?.on('error', () => {});
    if (options.stdin !== undefined) child.stdin?.end(options.stdin);
    return {
      pid: child.pid,
      stdin: child.stdin,
      completion,
      kill: (signal = 'SIGTERM') => child.kill(signal),
    };
  }
}
