import {
  chmod,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join, sep } from 'node:path';
import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';
import type { Context } from '../core/context.ts';
import { accountPaths } from '../accounts/config.ts';
import { acquireLock } from '../core/lock.ts';

const marker = ' # dojo usage status line';
const bin = '"${HOME:-}/.local/bin/dojo"';
const prefix =
  'if [ -n "${HOME:-}" ] && [ -x ' +
  bin +
  ' ] && [ -S "${HOME:-}/.dojo/daemon/control.sock" ]; then DOJO_NO_UPDATE=1 ' +
  bin +
  ' _usage-status-line';
const silent = prefix + '; else cat >/dev/null; fi' + marker;
const forward = [prefix + ' --forward; else cat; fi | (\n', '\n)' + marker] as const;
export const installedUsageCommand = (value: unknown): value is string =>
  typeof value === 'string' &&
  (value === silent || (value.startsWith(forward[0]) && value.endsWith(forward[1])));
export function withUsageHook(text: string): string {
  const errors: ParseError[] = [];
  const settings = parse(text, errors, { allowTrailingComma: true });
  if (errors.length || !settings || Array.isArray(settings) || typeof settings !== 'object')
    throw new Error('Claude settings could not be parsed. Usage collection was skipped.');
  const line = settings.statusLine;
  if (line !== undefined && (line?.type !== 'command' || typeof line.command !== 'string'))
    return text;
  const old: string | undefined = line?.command;
  if (installedUsageCommand(old)) {
    if (old === silent && line.refreshInterval === undefined)
      return applyEdits(text, modify(text, ['statusLine', 'refreshInterval'], 60, {}));
    return text;
  }
  // Settings may be shared by the owner's dotfiles across installation homes.
  const pipe = old ? ' --forward; else cat; fi | (\n' + old + '\n)' : '; else cat >/dev/null; fi';
  const command = prefix + pipe + marker;
  const edit =
    old !== undefined
      ? modify(text, ['statusLine', 'command'], command, {})
      : modify(
          text,
          ['statusLine'],
          { type: 'command', command, refreshInterval: 60 },
          {
            formattingOptions: { insertSpaces: true, tabSize: 2 },
          },
        );
  return applyEdits(text, edit);
}

// Takes dojo's status line out again. A status line it wrapped gets its own command back.
export function withoutUsageHook(text: string): string {
  const errors: ParseError[] = [];
  const command = parse(text, errors, { allowTrailingComma: true })?.statusLine?.command;
  if (errors.length || !installedUsageCommand(command)) return text;
  const edit =
    command === silent
      ? modify(text, ['statusLine'], undefined, {})
      : modify(
          text,
          ['statusLine', 'command'],
          command.slice(forward[0].length, -forward[1].length),
          {},
        );
  return applyEdits(text, edit);
}

export async function installUsageHook(ctx: Context): Promise<void> {
  const config = accountPaths(ctx, { tool: 'claude', name: 'main' }).config;
  try {
    await mkdir(config, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await editSettings(ctx, withUsageHook);
}

export async function removeUsageHook(ctx: Context): Promise<void> {
  const config = accountPaths(ctx, { tool: 'claude', name: 'main' }).config;
  if (await stat(config).then(Boolean, () => false)) await editSettings(ctx, withoutUsageHook);
}

async function editSettings(ctx: Context, edit: (text: string) => string): Promise<void> {
  const home = await realpath(ctx.paths.home);
  const config = await realpath(accountPaths(ctx, { tool: 'claude', name: 'main' }).config);
  const directory = await stat(config);
  if (
    !config.startsWith(home + sep) ||
    !directory.isDirectory() ||
    directory.uid !== process.getuid?.() ||
    directory.mode & 0o022
  )
    throw new Error('Claude settings are outside a safe user directory.');
  await mkdir(ctx.paths.config, { recursive: true, mode: 0o700 });
  const unlock = await acquireLock(join(ctx.paths.config, 'usage-setup.lock'));
  if (!unlock) return;
  let temporary: string | undefined;
  try {
    let path = join(config, 'settings.json'),
      old = '{}\n',
      mode = 0o600,
      exists = false;
    try {
      const file = await lstat(path);
      exists = true;
      if (file.isSymbolicLink()) path = await realpath(path);
      const info = await stat(path);
      if (
        !path.startsWith(home + sep) ||
        !info.isFile() ||
        info.uid !== process.getuid?.() ||
        info.mode & 0o022
      )
        throw new Error('Claude settings must be an owned regular file inside the home directory.');
      old = await readFile(path, 'utf8');
      mode = info.mode & 0o777;
    } catch (error) {
      if (exists || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const changed = edit(old);
    if (changed === old) return;
    if (!exists) {
      await writeFile(path, changed, { flag: 'wx', mode });
      return;
    }
    temporary = path + '.dojo-' + randomUUID() + '.tmp';
    await writeFile(temporary, changed, { flag: 'wx', mode });
    await chmod(temporary, mode);
    if ((await readFile(path, 'utf8')) !== old)
      throw new Error('Claude settings changed while dojo was editing them. Try again.');
    await rename(temporary, path);
    temporary = undefined;
  } finally {
    if (temporary) await rm(temporary, { force: true });
    await unlock();
  }
}
