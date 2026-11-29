import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { accountPaths, type Account } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { projectFolders } from './claude-projects.ts';
import { daemonPaths, sameProcess, type ProcessIdentity } from './state.ts';

// A Claude Remote Control server records the environment it registered for its folder, and a
// server that finds its own record there reuses that environment and gets its sessions back. The
// record sits in the projects folder that dojo shares between logins, so logins serving the same
// folder overwrite each other's record. dojo keeps a copy of each login's record and puts it back
// before that login's server starts, one server at a time.

export type Server = { account: Account; folder: string; pid: number };
type Record = { text: string; mtime: number; pid: number; environmentId: string } & Partial<{
  machineId: string;
  accountUuid: string;
}>;

// Claude's name for a folder: each character other than a letter or digit becomes '-', and a
// long name is cut to 200 characters followed by a hash of the path.
export function folderSlug(folder: string): string {
  const slug = folder.replace(/[^a-zA-Z0-9]/g, '-');
  if (slug.length <= 200) return slug;
  let hash = 0;
  for (let i = 0; i < folder.length; i++) hash = ((hash << 5) - hash + folder.charCodeAt(i)) | 0;
  return slug.slice(0, 200) + '-' + Math.abs(hash).toString(36);
}
const recordPath = (c: Context, a: Account, folder: string) =>
  join(accountPaths(c, a).config, 'projects', folderSlug(folder), 'bridge-pointer.json');
const copyPath = (c: Context, a: Account, folder: string) =>
  join(
    daemonPaths(c).root,
    'rc-records',
    a.name + '.' + createHash('sha256').update(folder).digest('hex') + '.json',
  );

async function read(path: string): Promise<Record | undefined> {
  try {
    const text = await readFile(path, 'utf8');
    const { mtimeMs } = await stat(path);
    const data = JSON.parse(text);
    if (Number.isSafeInteger(data?.pid) && typeof data.environmentId === 'string')
      return { ...data, text, mtime: mtimeMs };
  } catch {
    return;
  }
}
// Keeps the record's time, which Claude reads as its age.
async function write(path: string, record: Record) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, record.text, { mode: 0o600 });
    await utimes(temporary, record.mtime / 1000, record.mtime / 1000);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
const sameLogin = (a: Record, b: Record) =>
  a.machineId && b.machineId
    ? a.machineId === b.machineId && a.accountUuid === b.accountUuid
    : a.environmentId === b.environmentId;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
};

// Folders that two or more Claude accounts serve.
export function sharedFolders(accounts: Account[], hostFolder: string): Set<string> {
  const seen = new Set<string>(),
    shared = new Set<string>();
  for (const account of accounts)
    if (account.tool === 'claude' && !account.changePending)
      for (const { folder } of projectFolders(account, hostFolder))
        (seen.has(folder) ? shared : seen).add(folder);
  return shared;
}

// Accounts whose last server in a shared folder did not leave a record dojo could keep.
const unsaved = new Set<string>();
const unsavedKey = (a: Account, folder: string) => a.name + '\0' + folder;
export const resumeWarning = (a: Account, folder: string) =>
  unsaved.has(unsavedKey(a, folder))
    ? (a.email ?? (a.name === 'main' ? 'The default account' : a.name)) +
      ' won’t keep its sessions across restarts in ' +
      folder +
      '.'
    : undefined;
export const forgetResume = (a: Account, folder: string) => unsaved.delete(unsavedKey(a, folder));

// Before a server starts, put its account's copy in place of another login's record. With no
// copy, clear a record that a running server holds, or the new server would never write its own.
// Returns the environment the record now offers.
export async function restoreRecord(
  c: Context,
  a: Account,
  folder: string,
  servers: Server[],
): Promise<string | undefined> {
  const path = recordPath(c, a, folder);
  const current = await read(path);
  const owner =
    current &&
    servers.find((s) => s.pid === current.pid && s.folder === folder && s.account.name !== a.name);
  if (owner) await write(copyPath(c, owner.account, folder), current);
  const copy = await read(copyPath(c, a, folder));
  if (copy && !(current && sameLogin(current, copy))) {
    await write(path, copy);
    return copy.environmentId;
  }
  if (!copy && owner && alive(owner.pid)) await rm(path, { force: true });
  else return current?.environmentId;
}

// Waits for the new server to write its record, then keeps a copy. Returns false when another
// server rewrote the record first, so the new server never wrote one and should start again.
export async function keepRecord(
  c: Context,
  a: Account,
  folder: string,
  server: ProcessIdentity,
  servers: Server[],
  check: () => void,
  offered?: string,
): Promise<boolean> {
  const path = recordPath(c, a, folder);
  const deadline = Date.now() + 10_000;
  let record: Record | undefined,
    last: Record | undefined,
    since = 0,
    writes = 0,
    running = true;
  while (Date.now() < deadline) {
    check();
    record = await read(path);
    if (record?.pid === server.pid && record.mtime !== last?.mtime) {
      writes++;
      if (!last) since = Date.now();
      last = record;
    }
    // Claude writes a new environment's record once as it starts, and a reused one's twice.
    if (last && (last.environmentId !== offered || writes > 1 || Date.now() - since > 3_000)) break;
    if (!(running = await sameProcess(c, server))) {
      record = await read(path);
      break;
    }
    await pause(250);
  }
  if (last && running) {
    await write(copyPath(c, a, folder), last);
    forgetResume(a, folder);
    return true;
  }
  unsaved.add(unsavedKey(a, folder));
  return !(record && servers.some((s) => s.pid === record.pid && s.account.name !== a.name));
}

// Running servers rewrite their record hourly and as their sessions change. Keep each copy current.
const saved = new Map<string, number>();
export async function refreshRecords(c: Context, servers: Server[], shared: Set<string>) {
  for (const server of servers) {
    if (!shared.has(server.folder)) continue;
    const record = await read(recordPath(c, server.account, server.folder));
    const owner = record && servers.find((s) => s.pid === record.pid && s.folder === server.folder);
    if (!owner) continue;
    const copy = copyPath(c, owner.account, owner.folder);
    if (saved.get(copy) === record.mtime) continue;
    await write(copy, record);
    saved.set(copy, record.mtime);
    forgetResume(owner.account, owner.folder);
  }
}

// A stopping server can write its record one last time.
export async function saveStoppedRecord(c: Context, a: Account, folder: string, pid: number) {
  const copy = copyPath(c, a, folder);
  const record = await read(recordPath(c, a, folder));
  if (record?.pid === pid && (await read(copy))) await write(copy, record);
}
