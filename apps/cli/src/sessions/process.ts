import { constants } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import type { Context } from '../core/context.ts';
import { processIdentity } from '../daemon/state.ts';

export type Liveness = 'live' | 'dead' | 'unknown';

function startStamp(value: string): string | undefined {
  const fields =
    /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(0?[1-9]|[12]\d|3[01])\s+((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)\s+(\d{4})$/.exec(
      value.trim(),
    );
  if (fields) return [fields[1], fields[2], Number(fields[3]), fields[4], fields[5]].join(' ');
}

export interface ProcessInspection {
  state: Liveness;
  registrationMatched: boolean;
  reason?: string;
}
const dead: ProcessInspection = { state: 'dead', registrationMatched: false };
const live: ProcessInspection = { state: 'live', registrationMatched: true };
const uncertain = (reason: string, registrationMatched = false): ProcessInspection => ({
  state: 'unknown',
  registrationMatched,
  reason,
});

function literal(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function isClaudeExecutable(
  context: Context,
  pid: number,
  kernel: string,
  command: string,
  kernelPath: string | undefined,
) {
  if (!kernelPath || !isAbsolute(kernelPath)) return false;
  const resolved = await realpath(kernelPath).catch(() => undefined);
  if (!resolved) return false;
  const node = basename(resolved) === 'node' && kernel === 'node' && basename(command) === 'node';
  const native = /^(?:claude|\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/.test(basename(resolved));
  if (!node && !native) return false;
  const directories = new Set([
    ...(context.env.PATH ?? '').split(delimiter).filter(isAbsolute),
    join(context.paths.home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ]);
  if (node) {
    const installedNodes = await Promise.all(
      [...directories].map((dir) => realpath(join(dir, 'node')).catch(() => undefined)),
    );
    if (!installedNodes.includes(resolved)) return false;
  }
  for (const directory of directories) {
    const entry = join(directory, 'claude');
    let expected: string;
    try {
      await access(entry, constants.X_OK);
      expected = await realpath(entry);
    } catch {
      continue;
    }
    if (native && resolved === expected) return true;
    // pgrep joins argv with spaces. An exact npm entry point is positive evidence only
    // when the interpreter and script paths have unambiguous argument boundaries.
    if (
      node &&
      expected.endsWith('/node_modules/@anthropic-ai/claude-code/cli.js') &&
      !/\s/.test(command)
    ) {
      const scripts = [entry, expected].filter((path) => !/\s/.test(path));
      if (!scripts.length) continue;
      const pattern =
        '^' + literal(command) + '[[:space:]]+(' + scripts.map(literal).join('|') + ')$';
      const match = await context.runner.spawn(
        ['/usr/bin/pgrep', '-U', String(process.getuid?.()), '-f', pattern],
        { env: { ...context.env, LC_ALL: 'C' }, signal: context.signal, timeoutMs: 3000 },
      );
      if (
        match.code === 0 &&
        match.stdout
          .trim()
          .split(/\s+/)
          .some((n) => n === String(pid))
      )
        return true;
    }
  }
  // A native self-update can advance the claude symlink while an older session is still running.
  if (native && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(basename(resolved))) {
    const versions = await realpath(join(context.paths.home, '.local/share/claude/versions')).catch(
      () => undefined,
    );
    if (versions && dirname(resolved) === versions) {
      const [dir, file] = await Promise.all([stat(versions), stat(resolved)]);
      if (
        dir.isDirectory() &&
        file.isFile() &&
        [dir, file].every((i) => i.uid === process.getuid?.() && !(i.mode & 0o022)) &&
        file.mode & 0o111
      )
        return true;
    }
  }
  return false;
}

export async function inspectProcess(
  pid: number,
  procStart: string,
  context: Context,
  platform: NodeJS.Platform = process.platform,
): Promise<ProcessInspection> {
  if (platform === 'linux') {
    const identity = await processIdentity(context, pid);
    if (!identity) return dead;
    if (!/^\d+$/.test(procStart))
      return uncertain('The registration has no usable process start stamp.');
    return identity.startTicks === procStart ? live : dead;
  }
  if (platform !== 'darwin' || !Number.isSafeInteger(pid) || pid < 1)
    return uncertain('The registered process cannot be inspected.');
  try {
    // Claude writes Darwin procStart using LC_ALL=C TZ=UTC, regardless of the user's timezone.
    const result = await context.runner.spawn(
      ['/bin/ps', '-ww', '-p', String(pid), '-o', 'pid=,uid=,stat=,ucomm=,lstart=,comm='],
      { env: { ...context.env, LC_ALL: 'C', TZ: 'UTC' }, timeoutMs: 3000, signal: context.signal },
    );
    if (result.code !== 0 || !result.stdout.trim()) {
      process.kill(pid, 0);
      return uncertain('The process exists, but macOS did not return its identity.');
    }
    const row = /^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/.exec(
      result.stdout.trim(),
    );
    if (!row || Number(row[1]) !== pid)
      return uncertain('macOS returned incomplete process identity information.');
    if (Number(row[2]) !== process.getuid?.() || row[3].startsWith('Z')) return dead;
    const expected = startStamp(procStart),
      observed = startStamp(row[5]);
    if (!expected)
      return uncertain('The registration has no recognized Claude process start stamp.');
    if (!observed) return uncertain('The macOS process start stamp could not be read.');
    const image = context.runner.executablePath?.(pid);
    const matches = await isClaudeExecutable(context, pid, row[4], row[6], image);
    if (expected === observed)
      return matches
        ? live
        : uncertain(
            image
              ? 'The registered process is running, but its Claude executable could not be verified.'
              : 'The start time matched, but macOS could not identify the executable.',
            true,
          );
    const possibleWriter = matches || /^(?:claude|node|bun|\d+\.\d+\.\d+(?:[-+].+)?)$/.test(row[4]);
    return possibleWriter
      ? uncertain('The process start time differs from Claude’s registration.')
      : dead;
  } catch (error) {
    context.signal.throwIfAborted();
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
      ? dead
      : uncertain('macOS could not verify the registered process.');
  }
}
export async function processLiveness(
  pid: number,
  procStart: string,
  context: Context,
  platform: NodeJS.Platform = process.platform,
): Promise<Liveness> {
  return (await inspectProcess(pid, procStart, context, platform)).state;
}
