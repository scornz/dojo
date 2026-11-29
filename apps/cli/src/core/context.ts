import { join, delimiter } from 'node:path';
import { pathsFor, version, type DojoPaths } from './env.ts';
import { NativeRunner, type ProcessRunner } from './runner.ts';

export interface Context {
  paths: DojoPaths;
  runner: ProcessRunner;
  version: string;
  env: NodeJS.ProcessEnv;
  json: boolean;
  signal: AbortSignal;
  cancel(reason?: Error): void;
  interrupt?(): void;
  stdout(text: string): void;
  stderr(text: string): void;
}

export function createContext(options: Partial<Omit<Context, 'cancel'>> = {}): Context {
  const controller = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([controller.signal, options.signal])
    : controller.signal;
  const paths = options.paths ?? pathsFor(options.env?.HOME);
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env, HOME: paths.home };
  env.PATH = [
    paths.bin,
    join(paths.home, '.bun', 'bin'),
    env.PATH ?? '/usr/bin:/bin',
    '/opt/homebrew/bin',
  ].join(delimiter);
  return {
    runner: new NativeRunner(signal),
    version,
    json: false,
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
    ...options,
    paths,
    env,
    signal,
    cancel: (reason = new Error('Cancelled.')) => controller.abort(reason),
  };
}
