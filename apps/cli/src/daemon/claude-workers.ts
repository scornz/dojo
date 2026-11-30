import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, readFile, realpath, rename, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Account } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { writeJson } from '../core/files.ts';
import {
  projectFolders,
  remoteControlApproval,
  remoteControlArgs,
  servesHome,
  type ProjectStatus,
} from './claude-projects.ts';
import { isClaudeProjectTrusted, startClaude } from './providers.ts';
import {
  forgetResume,
  keepRecord,
  restoreRecord,
  resumeWarning,
  saveStoppedRecord,
  type Server,
} from './claude-resume.ts';
import {
  daemonPaths,
  identitySchema,
  sameProcess,
  processIdentity,
  terminate,
  type ProcessIdentity,
} from './state.ts';

const digest = (folder: string) => createHash('sha256').update(folder).digest('hex');
const primaryFile = (c: Context, a: Account) =>
  join(daemonPaths(c).children, 'claude.' + a.name + '.json');
function extraFile(c: Context, a: Account, folder: string) {
  return join(daemonPaths(c).children, 'claude.' + a.name + '.' + digest(folder) + '.json');
}
// Each server's output goes to a log beside its record, so a failed start can say why.
const logFile = (record: string) => record.replace(/\.json$/, '.log');
async function move(from: string, to: string) {
  await rename(from, to);
  await rename(logFile(from), logFile(to)).catch(() => {});
}
// Servers this daemon started, by record: when, how the last one exited, and why it failed.
type Launch = { at: number; code?: number; failure?: string };
const launches = new Map<string, Launch>();
const settleMs = 30_000;
async function exitReason(record: string, a: Account): Promise<string> {
  const output = await readFile(logFile(record), 'utf8').catch(() => '');
  const tail = stripVTControlCharacters(output.slice(-4096));
  // Claude asks this on a server's first start, and no one can answer a background server.
  if (tail.includes('Enable Remote Control?')) return remoteControlApproval(a);
  const last = tail
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  return last ? 'Remote Control stopped: ' + last.slice(0, 200) : 'Remote Control stopped.';
}
export async function claudeWorkerFiles(c: Context, a: Account) {
  const root = daemonPaths(c).children,
    prefix = 'claude.' + a.name + '.';
  const entries = await readdir(root).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  return [
    primaryFile(c, a),
    ...entries
      .filter(
        (name) => name.startsWith(prefix) && /^[a-f0-9]{64}\.json$/.test(name.slice(prefix.length)),
      )
      .map((name) => join(root, name)),
  ];
}
class UnverifiedWorker extends Error {}
async function readWorkerFile(file: string): Promise<Partial<ProcessIdentity> | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > 16 * 1024) throw new UnverifiedWorker();
    const raw = JSON.parse(await handle.readFile('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new UnverifiedWorker();
    return raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new UnverifiedWorker();
  } finally {
    await handle?.close();
  }
}
async function recordedWorker(c: Context, file: string) {
  const raw = await readWorkerFile(file);
  if (!raw) return;
  const checked = identitySchema.safeParse(raw);
  if (checked.success && (await sameProcess(c, checked.data))) return checked.data;
  if (!raw.pid || !Number.isSafeInteger(raw.pid) || raw.pid < 2) throw new UnverifiedWorker();
  const observed = await processIdentity(c, raw.pid);
  if (observed) {
    if (
      observed.bootId !== 'darwin' &&
      typeof raw.bootId === 'string' &&
      typeof raw.startTicks === 'string' &&
      (observed.bootId !== raw.bootId || observed.startTicks !== raw.startTicks)
    )
      return;
    throw new UnverifiedWorker();
  }
  try {
    process.kill(raw.pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw new UnverifiedWorker();
  }
  const state = await c.runner.spawn(['ps', '-p', String(raw.pid), '-o', 'stat='], {
    env: { ...c.env, LC_ALL: 'C' },
    signal: c.signal,
    timeoutMs: 1500,
  });
  if (state.code !== 0 || !state.stdout.trim().startsWith('Z')) throw new UnverifiedWorker();
}
async function stopFile(c: Context, file: string, a: Account) {
  const worker = await recordedWorker(c, file);
  if (worker) {
    if (
      (worker.projectAccount !== undefined && worker.projectAccount !== a.name) ||
      (file !== primaryFile(c, a) &&
        (!worker.projectFolder ||
          file !== extraFile(c, a, worker.projectFolder) ||
          worker.projectAccount !== a.name))
    )
      throw new Error('Could not verify the account and project of this worker.');
    await terminate(c, worker);
    if (await sameProcess(c, worker))
      throw new Error('A Claude Remote Control server did not stop.');
    if (worker.projectFolder) await saveStoppedRecord(c, a, worker.projectFolder, worker.pid);
  }
  await rm(file, { force: true });
  await rm(logFile(file), { force: true });
}
export async function stopClaudeWorkers(c: Context, a: Account) {
  let failed = false;
  for (const file of await claudeWorkerFiles(c, a)) {
    try {
      await stopFile(c, file, a);
    } catch {
      c.signal.throwIfAborted();
      failed = true;
    }
  }
  if (failed) throw new Error('One or more Claude Remote Control servers could not be stopped.');
}
export async function servingClaudePids(c: Context, a: Account, pids: (number | null)[]) {
  const result = new Map<number, boolean>();
  for (const file of await claudeWorkerFiles(c, a)) {
    let raw: Partial<ProcessIdentity> | undefined;
    try {
      raw = await readWorkerFile(file);
    } catch (error) {
      if (!(error instanceof UnverifiedWorker)) throw error;
      for (const pid of pids) if (pid && !result.has(pid)) result.set(pid, false);
      continue;
    }
    if (raw && (!raw.pid || !Number.isSafeInteger(raw.pid) || raw.pid < 2)) {
      for (const pid of pids) if (pid && !result.has(pid)) result.set(pid, false);
      continue;
    }
    if (!raw?.pid || !pids.includes(raw.pid)) continue;
    const proof = identitySchema.safeParse(raw);
    const verified =
      proof.success &&
      (raw.projectAccount === undefined || raw.projectAccount === a.name) &&
      (await sameProcess(c, proof.data));
    result.set(raw.pid, result.get(raw.pid) === true || verified);
  }
  return result;
}

async function verifiedCwdIdentity(
  context: Context,
  worker: ProcessIdentity,
  folder: string,
): Promise<string | undefined> {
  try {
    const expected = await stat(folder, { bigint: true });
    if (process.platform === 'linux') {
      const path = '/proc/' + worker.pid + '/cwd';
      const live = await stat(path, { bigint: true });
      if (
        live.dev !== expected.dev ||
        live.ino !== expected.ino ||
        (await realpath(path)) !== folder
      )
        return undefined;
    } else if (process.platform === 'darwin') {
      // lsof restricts the projection to this process's cwd vnode. No arguments, environment or open files are requested.
      const report = await context.runner.spawn(
        ['/usr/sbin/lsof', '-nP', '-a', '-p', String(worker.pid), '-d', 'cwd', '-F', 'fDin'],
        { signal: context.signal, timeoutMs: 1800 },
      );
      const fields = report.stdout.trimEnd().split('\n');
      const device = fields.find((line) => /^D0x[0-9a-f]+$/i.test(line))?.slice(1);
      if (
        report.code !== 0 ||
        !fields.includes('p' + worker.pid) ||
        !fields.includes('fcwd') ||
        !fields.includes('n' + folder) ||
        !fields.includes('i' + expected.ino) ||
        !device ||
        BigInt(device) !== expected.dev
      )
        return undefined;
    } else return undefined;
    return (await sameProcess(context, worker))
      ? String(expected.dev) + ':' + String(expected.ino)
      : undefined;
  } catch {
    context.signal.throwIfAborted();
    return undefined;
  }
}

export async function reconcileClaudeWorkers(
  c: Context,
  a: Account,
  hostFolder: string,
  start = true,
  check = () => c.signal.throwIfAborted(),
  // Folders that other accounts also serve, and the servers running now.
  sharing?: { folders: Set<string>; servers: () => Server[] },
): Promise<ProjectStatus[]> {
  const oldDefault = await realpath(hostFolder).catch(() => hostFolder);
  const targets = projectFolders(a, oldDefault);
  const primary = primaryFile(c, a);
  const wanted = new Map(
    targets.map((row) => [row.folder, row.primary ? primary : extraFile(c, a, row.folder)]),
  );
  const current = new Map<string, { file: string; worker: ProcessIdentity }>();
  const blocked = new Set<string>();
  const failed = new Set<string>();
  for (const file of await claudeWorkerFiles(c, a)) {
    let worker;
    try {
      worker = await recordedWorker(c, file);
    } catch (e) {
      if (!(e instanceof UnverifiedWorker)) throw e;
      blocked.add(file);
      continue;
    }
    if (!worker) {
      // An error exit, not a signal, means the server failed. Wait before starting it again.
      const launch = launches.get(file);
      if (launch?.code && launch.code < 128) {
        launch.failure = await exitReason(file, a);
        delete launch.code;
        failed.add(file);
      }
      await rm(file, { force: true });
      continue;
    }
    if (
      (worker.projectAccount !== undefined && worker.projectAccount !== a.name) ||
      (file !== primary &&
        (!worker.projectFolder ||
          file !== extraFile(c, a, worker.projectFolder) ||
          worker.projectAccount !== a.name))
    )
      throw new Error('Could not verify the account and project of this worker.');
    const folder = worker.projectFolder ?? (file === primary ? oldDefault : undefined);
    if (folder && (!worker.projectFolder || !worker.projectDirectory)) {
      const observed = await verifiedCwdIdentity(c, worker, folder);
      if (!observed) {
        await stopFile(c, file, a);
        continue;
      }
      worker.projectDirectory = observed;
    }
    if (folder && current.get(folder)?.worker.pid === worker.pid) {
      await rm(file, { force: true });
      continue;
    }
    if (!folder || !wanted.has(folder) || current.has(folder)) {
      await stopFile(c, file, a);
      continue;
    }
    current.set(folder, { file, worker });
  }
  // Move the old primary out of its reserved slot first when two live roles are swapped.
  for (const [folder, entry] of current) {
    if (entry.file === primary && wanted.get(folder) !== primary) {
      const file = wanted.get(folder)!;
      if (blocked.has(file)) continue;
      await move(entry.file, file);
      entry.file = file;
    }
  }
  const rows: ProjectStatus[] = [];
  for (const target of targets) {
    check();
    const file = wanted.get(target.folder)!;
    if (blocked.has(file)) {
      rows.push({
        ...target,
        state: 'unavailable',
        message: 'The recorded project process could not be verified.',
      });
      continue;
    }
    let owned = current.get(target.folder)?.worker;
    const args = remoteControlArgs(a, target);
    try {
      let directory;
      try {
        const canonical = await realpath(target.folder);
        if (canonical !== target.folder) throw new Error('Project directory changed.');
        const meta = await stat(canonical, { bigint: true });
        if (!meta.isDirectory()) throw new Error('Project directory changed.');
        directory = String(meta.dev) + ':' + String(meta.ino);
      } catch (e) {
        if (owned) await stopFile(c, current.get(target.folder)!.file, a);
        throw e;
      }
      if (owned?.projectDirectory && owned.projectDirectory !== directory) {
        await stopFile(c, current.get(target.folder)!.file, a);
        owned = undefined;
      }
      if (owned) {
        const previous = current.get(target.folder)!.file;
        if (previous !== file) await move(previous, file);
        const log = await stat(logFile(file)).catch(() => undefined);
        if (log && log.size > 1024 * 1024) await truncate(logFile(file), 0);
        if (owned.projectFolder === undefined || !owned.projectDirectory || !owned.projectAccount)
          await writeJson(file, {
            ...owned,
            projectFolder: target.folder,
            projectAccount: a.name,
            projectDirectory: directory,
          });
      } else {
        // Without approval, the account and the home folder it serves by default wait as stopped.
        if (
          !start ||
          (target.primary && servesHome(a) && !(await isClaudeProjectTrusted(c, a, target.folder)))
        ) {
          rows.push({ ...target, state: 'stopped' });
          continue;
        }
        if (failed.has(file)) {
          rows.push({ ...target, state: 'unavailable', message: launches.get(file)?.failure });
          continue;
        }
        const canonical = await realpath(target.folder);
        if (canonical !== target.folder)
          throw new Error('The configured directory now resolves to a different path.');
        const shared = sharing?.folders.has(canonical) && sharing;
        let offered: string | undefined;
        const launchServer = async () => {
          if (shared) offered = await restoreRecord(c, a, canonical, shared.servers());
          const launch: Launch = { at: Date.now(), failure: launches.get(file)?.failure };
          launches.set(file, launch);
          const server = {
            ...(await startClaude(c, a, canonical, args, logFile(file), (code) => {
              launch.code = code;
            })),
            projectArgs: args,
          };
          try {
            await writeJson(file, {
              ...server,
              projectFolder: canonical,
              projectAccount: a.name,
              projectDirectory: directory,
            });
          } catch (error) {
            await terminate(c, server);
            throw error;
          }
          return server;
        };
        owned = await launchServer();
        // Servers in a shared folder start one at a time, each once the last wrote its record.
        // A record rewritten by another server just before this one read it gets one retry.
        if (shared) {
          const keep = (server: ProcessIdentity) =>
            keepRecord(c, a, canonical, server, shared.servers(), check, offered);
          if (!(await keep(owned))) {
            await terminate(c, owned);
            owned = await launchServer();
            await keep(owned);
          }
        } else forgetResume(a, canonical);
      }
      // A server started before dojo recorded its options used the defaults.
      const started = owned.projectArgs ?? remoteControlArgs(a, { ...target, settings: undefined });
      const notes = {
        ...(started.join('\0') !== args.join('\0') && { pending: true as const }),
        ...(sharing?.folders.has(target.folder) && { warning: resumeWarning(a, target.folder) }),
      };
      // A server that failed stays reported as failing until its replacement settles.
      const launch = launches.get(file);
      if (launch?.failure && Date.now() - launch.at < settleMs)
        rows.push({
          ...target,
          state: 'unavailable',
          pid: owned.pid,
          message: launch.failure,
          ...notes,
        });
      else {
        if (launch) delete launch.failure;
        rows.push({ ...target, state: 'running', pid: owned.pid, ...notes });
      }
    } catch (error) {
      check();
      const text = error instanceof Error ? error.message : '';
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      rows.push({
        ...target,
        state: 'unavailable',
        message: missing
          ? 'The project directory or Claude CLI is missing.'
          : text.includes('trust')
            ? 'Approve this exact project folder before starting Remote Control.'
            : text.includes('exited during startup')
              ? await exitReason(file, a)
              : 'Could not verify or start this project server.',
      });
    }
  }
  check();
  return rows;
}
