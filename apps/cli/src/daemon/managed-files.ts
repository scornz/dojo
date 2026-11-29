import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

interface ManagedFile {
  text: string;
  mode: number;
}

export async function readManagedFile(path: string): Promise<ManagedFile | undefined> {
  try {
    const metadata = await lstat(path);
    if (!metadata.isFile()) throw new Error(`Dojo cannot edit the nonregular file ${path}.`);
    return { text: await readFile(path, 'utf8'), mode: metadata.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function writeManagedFile(path: string, text: string, mode: number): Promise<void> {
  const existing = await readManagedFile(path);
  if (existing?.text === text && existing.mode === mode) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { mode, flag: 'wx' });
    await chmod(temporary, mode);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
