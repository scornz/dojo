import { readlink, realpath, rm } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import type { Context } from '../core/context.ts';
import { writeJson } from '../core/files.ts';
import { acquireLock } from '../core/lock.ts';
import { readManagedFile, writeManagedFile } from './managed-files.ts';
import { processIdentity, readIdentity, sameProcess, terminate } from './state.ts';

const oldMarkers = ['# >>> dojo recovery >>>', '# <<< dojo recovery <<<'] as const;
const markers = ['# >>> dojo daemon recovery >>>', '# <<< dojo daemon recovery <<<'] as const;

function recoveryPaths(context: Context) {
  const directory = join(context.paths.config, 'daemon');
  return {
    launcher: join(context.paths.config, 'recover.sh'),
    pid: join(directory, 'recovery.pid.json'),
    lock: join(directory, 'recovery.lock'),
    startLock: join(directory, 'recovery-start.lock'),
    stopped: join(directory, 'recovery-stopped'),
    log: join(directory, 'recovery.log'),
  };
}

function shellQuote(text: string): string {
  return "'" + text.replaceAll("'", "'\"'\"'") + "'";
}

export function replaceRecoveryHook(
  text: string,
  [begin, end]: readonly [string, string],
  hook?: string,
): string {
  const lines = text.split(/(?<=\n)/);
  const locations = lines.map((line) => line.replace(/\r?\n$/, ''));
  const first = locations.indexOf(begin);
  const last = locations.indexOf(end);
  if (first < 0 !== last < 0 || (first >= 0 && last < first))
    throw new Error('A Dojo recovery block in the startup files is incomplete.');
  if (locations.lastIndexOf(begin) !== first || locations.lastIndexOf(end) !== last)
    throw new Error('A startup file contains duplicate Dojo recovery blocks.');
  const clean = first < 0 ? text : [...lines.slice(0, first), ...lines.slice(last + 1)].join('');
  if (!hook) return clean;
  return `${clean}${clean && !clean.endsWith('\n') ? '\n' : ''}${begin}\n${hook}\n${end}\n`;
}

function withinHome(home: string, path: string): boolean {
  const location = relative(home, path);
  return (
    Boolean(location) &&
    location !== '..' &&
    !location.startsWith(`..${sep}`) &&
    !isAbsolute(location)
  );
}

async function readStartupHook(home: string, canonicalHome: string, name: string) {
  const path = join(home, name);
  let link: string;
  try {
    link = await readlink(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'ENOENT') throw error;
    return { path, existing: await readManagedFile(path) };
  }

  const error = () =>
    new Error(`Startup file ${name} must link to a regular file inside the home directory.`);
  const target = resolve(home, link);
  if (!withinHome(home, target) && !withinHome(canonicalHome, target)) throw error();
  const canonicalTarget = await realpath(target);
  if (!withinHome(canonicalHome, canonicalTarget)) throw error();
  const existing = await readManagedFile(canonicalTarget);
  if (!existing) throw error();
  return { path: canonicalTarget, existing };
}

export async function planRecoveryHooks(context: Context, useShell: boolean, retireLegacy = false) {
  const home = context.paths.home;
  const canonicalHome = await realpath(home);
  const launcher = recoveryPaths(context).launcher;
  const command = `${shellQuote(launcher)} </dev/null >/dev/null 2>&1`;
  const edits = [];
  for (const name of ['.zshenv', '.profile', '.tmux.conf.local']) {
    const { path, existing } = await readStartupHook(home, canonicalHome, name);
    if (!existing && !useShell) continue;
    const original = existing?.text ?? '';
    const clean = retireLegacy ? replaceRecoveryHook(original, oldMarkers) : original;
    const commandWithGuard =
      name === '.tmux.conf.local'
        ? `run-shell -b ${shellQuote(command)}`
        : `if [ -x ${shellQuote(launcher)} ]; then ${command} || true; fi`;
    const text = useShell ? replaceRecoveryHook(clean, markers, commandWithGuard) : clean;
    if (original !== text) edits.push({ path, text, mode: existing?.mode ?? 0o600 });
  }
  return edits;
}

export async function installRecoveryLauncher(context: Context): Promise<void> {
  const paths = recoveryPaths(context);
  const text = [
    '#!/bin/sh',
    `export HOME=${shellQuote(context.paths.home)}`,
    `if [ -e ${shellQuote(paths.stopped)} ]; then exit 0; fi`,
    `pidfile=${shellQuote(paths.pid)}`,
    'if [ -r "$pidfile" ]; then',
    '  pid=$(sed -n \'s/.*"pid":[[:space:]]*\\([0-9][0-9]*\\).*/\\1/p\' "$pidfile" | head -n 1)',
    '  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && grep -qs recovery "/proc/$pid/cmdline"; then',
    '    exit 0',
    '  fi',
    'fi',
    `exec ${shellQuote(context.paths.executable)} daemon recovery start`,
    '',
  ].join('\n');
  await writeManagedFile(paths.launcher, text, 0o700);
}

export async function ensureRecovery(context: Context): Promise<void> {
  const paths = recoveryPaths(context);
  let release: (() => Promise<void>) | undefined;
  for (let attempt = 0; attempt < 50; attempt++) {
    if ((await readManagedFile(paths.stopped)) || (await readIdentity(context, paths.pid))) return;
    release = await acquireLock(paths.startLock);
    if (release) break;
    await pause(100, undefined, { signal: context.signal });
  }
  if (!release) throw new Error('Another Dojo process is starting shell recovery.');
  try {
    if ((await readManagedFile(paths.stopped)) || (await readIdentity(context, paths.pid))) return;
    const child = context.runner.start([context.paths.executable, 'daemon', 'recovery', 'run'], {
      cwd: context.paths.home,
      env: context.env,
      detached: true,
      logFile: paths.log,
    });
    const exited = child.completion.then(
      () => true,
      () => true,
    );
    try {
      for (let attempt = 0; attempt < 50; attempt++) {
        if ((await readManagedFile(paths.stopped)) || (await readIdentity(context, paths.pid)))
          return;
        if (await Promise.race([exited, pause(100, false, { signal: context.signal })])) break;
      }
      throw new Error(`Dojo shell recovery did not start. See ${basename(paths.log)}.`);
    } catch (error) {
      child.kill('SIGTERM');
      throw error;
    }
  } finally {
    await release();
  }
}

export async function recoveryStopped(context: Context): Promise<boolean> {
  return Boolean(await readManagedFile(recoveryPaths(context).stopped));
}

export async function resumeRecovery(context: Context): Promise<void> {
  await rm(recoveryPaths(context).stopped, { force: true });
}

export async function stopRecovery(context: Context): Promise<void> {
  const paths = recoveryPaths(context);
  await writeManagedFile(paths.stopped, '1\n', 0o600);
  const identity = await readIdentity(context, paths.pid);
  if (!identity) return;
  await terminate(context, identity);
  if (await sameProcess(context, identity)) throw new Error('Dojo shell recovery did not stop.');
}

export async function runRecovery(context: Context): Promise<void> {
  const paths = recoveryPaths(context);
  const release = await acquireLock(paths.lock);
  if (!release) return;
  const controller = new AbortController();
  const stop = () => controller.abort();
  const signal = AbortSignal.any([context.signal, controller.signal]);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (await readManagedFile(paths.stopped)) return;
    const identity = await processIdentity(context, process.pid);
    if (!identity) throw new Error('Could not identify the Dojo shell recovery process.');
    await writeJson(paths.pid, identity);
    while (!signal.aborted && !(await readManagedFile(paths.stopped))) {
      try {
        const result = await context.runner.spawn([context.paths.executable, 'daemon', 'ensure'], {
          cwd: context.paths.home,
          env: { ...context.env, DOJO_RECOVERY: '1' },
          signal,
          timeoutMs: 30_000,
        });
        if (result.code !== 0) throw new Error('The daemon did not start.');
      } catch {
        if (!signal.aborted)
          context.stderr('Dojo shell recovery will retry the daemon in one minute.');
      }
      await pause(60_000, undefined, { signal }).catch(() => {});
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await rm(paths.pid, { force: true });
    await release();
  }
}
