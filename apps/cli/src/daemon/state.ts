import { readFile, stat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import type { Context } from '../core/context.ts';
import { readJson } from '../core/files.ts';

export const identitySchema = z.object({
  pid: z.number().int().positive(),
  uid: z.number().int(),
  bootId: z.string(),
  startTicks: z.string(),
  codexTransport: z.literal('direct').optional(),
  projectFolder: z.string().optional(),
  projectAccount: z.string().optional(),
  projectDirectory: z.string().optional(),
  // The options a Remote Control server started with.
  projectArgs: z.array(z.string()).optional(),
});
export type ProcessIdentity = z.infer<typeof identitySchema>;

export function daemonPaths(context: Context) {
  const root = join(context.paths.config, 'daemon');
  return {
    root,
    socket: join(root, 'control.sock'),
    pid: join(root, 'pid.json'),
    lock: join(root, 'run.lock'),
    startLock: join(root, 'start.lock'),
    children: join(root, 'children'),
  };
}

export async function prepareDirectory(context: Context) {
  await mkdir(daemonPaths(context).children, { recursive: true, mode: 0o700 });
}

export async function processIdentity(
  context: Context,
  pid: number,
): Promise<ProcessIdentity | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'darwin') {
      const info = await context.runner.spawn(
        ['ps', '-p', String(pid), '-o', 'uid=,stat=,lstart='],
        { env: { ...context.env, LC_ALL: 'C' }, timeoutMs: 3000, signal: context.signal },
      );
      const match = /^(\d+)\s+(\S+)\s+(.+)$/.exec(info.stdout.trim());
      if (
        info.code !== 0 ||
        !match ||
        Number(match[1]) !== process.getuid?.() ||
        match[2].includes('Z')
      )
        return;
      return { pid, uid: Number(match[1]), bootId: 'darwin', startTicks: match[3] };
    }
    const [boot, text, meta] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
      readFile('/proc/' + pid + '/stat', 'utf8'),
      stat('/proc/' + pid),
    ]);
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
    if (fields[0] === 'Z' || meta.uid !== process.getuid?.()) return;
    return { pid, uid: meta.uid, bootId: boot.trim(), startTicks: fields[19] };
  } catch (error) {
    context.signal.throwIfAborted();
    if (
      (error as NodeJS.ErrnoException).code === 'ENOENT' ||
      (error as NodeJS.ErrnoException).code === 'ESRCH'
    )
      return;
    throw error;
  }
}

export async function sameProcess(context: Context, identity: ProcessIdentity): Promise<boolean> {
  const current = await processIdentity(context, identity.pid);
  return (
    !!current &&
    current.bootId === identity.bootId &&
    current.startTicks === identity.startTicks &&
    current.uid === identity.uid
  );
}

export async function readIdentity(
  context: Context,
  path: string,
): Promise<ProcessIdentity | undefined> {
  const record = identitySchema.safeParse(await readJson(path));
  return record.success && (await sameProcess(context, record.data)) ? record.data : undefined;
}

export async function terminate(context: Context, identity: ProcessIdentity): Promise<void> {
  return terminateVerified(context, identity.pid, () => sameProcess(context, identity));
}

export async function terminateVerified(
  context: Context,
  pid: number,
  stillOwned: () => Promise<boolean>,
): Promise<void> {
  if (!(await stillOwned())) return;
  try {
    process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 50; i++) {
      if (!(await stillOwned())) return;
      await pause(100, undefined, { signal: context.signal });
    }
    if (await stillOwned()) {
      process.kill(pid, 'SIGKILL');
      for (let i = 0; i < 20; i++) {
        if (!(await stillOwned())) return;
        await pause(50, undefined, { signal: context.signal });
      }
      throw new Error('The verified process did not stop.');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
