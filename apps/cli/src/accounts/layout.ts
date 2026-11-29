import { lstat, mkdir, readlink, rm, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Context } from '../core/context.ts';
import { accountNameSchema, accountPaths, type Account } from './config.ts';

const claudeFiles = [
  'settings.json',
  'CLAUDE.md',
  'skills',
  'agents',
  'commands',
  'projects',
  'history.jsonl',
];
const directoryNames = new Set(['skills', 'agents', 'commands', 'projects']);

type DirectoryOptions = { create?: boolean; owned?: boolean };

async function directory(path: string, options: DirectoryOptions): Promise<void> {
  if (options.create) {
    try {
      await mkdir(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  try {
    const info = await lstat(path);
    if (!info.isDirectory())
      throw new Error('Expected a private account directory at ' + path + '.');
    if (options.owned && (info.uid !== process.getuid?.() || (info.mode & 0o022) !== 0))
      throw new Error(
        'Expected an owned directory without group or other write access at ' + path + '.',
      );
  } catch (error) {
    if (options.owned || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function ensureLaunchDirectory(path: string): Promise<void> {
  await directory(path, { create: true, owned: true });
}

export async function checkProfileRoot(
  context: Context,
  account: Account,
  options: DirectoryOptions = {},
): Promise<void> {
  accountNameSchema.parse(account.name);
  if (account.name === 'main') return;
  const paths = accountPaths(context, account);
  for (const path of [
    context.paths.config,
    join(context.paths.config, account.tool),
    dirname(paths.config),
    paths.config,
  ]) {
    await directory(path, options);
  }
}

export async function prepareDesktopDirectory(context: Context, account: Account): Promise<string> {
  await checkProfileRoot(context, account, { owned: true });
  const { desktop } = accountPaths(context, account);
  await ensureLaunchDirectory(desktop);
  return desktop;
}

export async function prepareProfile(context: Context, account: Account): Promise<void> {
  if (account.name === 'main') return;
  await checkProfileRoot(context, account, { create: true });
  const home = accountPaths(context, { tool: account.tool, name: 'main' }).config;
  const config = accountPaths(context, account).config;
  await mkdir(home, { recursive: true, mode: 0o700 });
  for (const item of account.tool === 'claude' ? claudeFiles : ['config.toml']) {
    const source = join(home, item),
      destination = join(config, item);
    if (directoryNames.has(item)) await mkdir(source, { recursive: true, mode: 0o700 });
    try {
      await symlink(source, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (
        !(await lstat(destination)).isSymbolicLink() ||
        resolve(config, await readlink(destination)) !== source
      )
        throw new Error('An existing file prevents sharing ' + destination + '.');
    }
  }
}

export async function profileExists(context: Context, account: Account): Promise<boolean> {
  try {
    return (await lstat(dirname(accountPaths(context, account).config))).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function removeProfile(context: Context, account: Account): Promise<void> {
  if (account.name === 'main') throw new Error('The main account cannot be removed.');
  await checkProfileRoot(context, account);
  await rm(dirname(accountPaths(context, account).config), { recursive: true, force: true });
}
