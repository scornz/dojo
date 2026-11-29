import { randomUUID } from 'node:crypto';
import { open, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hostname } from 'node:os';

interface LockOwner {
  pid: number;
  token: string;
  host: string;
  identity?: string;
}

async function processIdentity(pid: number): Promise<string | undefined> {
  if (process.platform !== 'linux') return undefined;
  try {
    const [boot, status] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      readFile(`/proc/${pid}/stat`, 'utf8'),
    ]);
    return `${boot.trim()}:${status.slice(status.lastIndexOf(')') + 2).split(' ')[19]}`;
  } catch {
    return undefined;
  }
}

async function isAlive(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    let owner: LockOwner;
    try {
      owner = JSON.parse(await readFile(path, 'utf8')) as LockOwner;
    } catch {
      return Date.now() - info.mtimeMs < 60_000;
    }
    if (owner.host !== hostname()) return false;
    if (!Number.isInteger(owner.pid) || owner.pid <= 0) return Date.now() - info.mtimeMs < 60_000;
    try {
      process.kill(owner.pid, 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
    return !owner.identity || (await processIdentity(owner.pid)) === owner.identity;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function acquireLock(path: string): Promise<(() => Promise<void>) | undefined> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const owner: LockOwner = {
    pid: process.pid,
    token: randomUUID(),
    host: hostname(),
    identity: await processIdentity(process.pid),
  };
  const writeOwner = async (destination: string): Promise<void> => {
    const file = await open(destination, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(owner));
    } finally {
      await file.close();
    }
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeOwner(path);
      return async () => {
        try {
          const current = JSON.parse(await readFile(path, 'utf8')) as LockOwner;
          if (current.token === owner.token) await rm(path, { force: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (await isAlive(path)) return undefined;
      const recovery = `${path}.recovery`;
      try {
        await writeOwner(recovery);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (await isAlive(recovery)) return undefined;
        await rm(recovery, { force: true });
        continue;
      }
      try {
        if (!(await isAlive(path))) await rm(path, { force: true });
      } finally {
        await rm(recovery, { force: true });
      }
    }
  }
  return undefined;
}
