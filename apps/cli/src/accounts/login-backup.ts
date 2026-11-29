import { createHash } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import type { Context } from '../core/context.ts';
import { writeText } from '../core/files.ts';
import { accountPaths, type Account } from './config.ts';

// A provider sign-in replaces the profile's saved login. Keep a copy so a rejected sign-in can put
// the previous one back. Claude keeps its login in .credentials.json, or in the macOS Keychain, and
// the signed-in account in .claude.json. Codex keeps it in auth.json.
type Item = { read(): Promise<string | undefined>; write(value?: string): Promise<void> };

async function text(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function file(path: string): Item {
  return {
    read: () => text(path),
    write: (value) => (value === undefined ? rm(path, { force: true }) : writeText(path, value)),
  };
}

// Only the signed-in account in .claude.json, which also holds settings Claude keeps changing.
function claudeAccount(path: string): Item {
  const settings = async () => {
    const raw = await text(path);
    const document: unknown = raw === undefined ? {} : JSON.parse(raw);
    if (!document || typeof document !== 'object' || Array.isArray(document))
      throw new Error('Claude settings could not be read.');
    return document as Record<string, unknown>;
  };
  return {
    read: async () => {
      const value = (await settings()).oauthAccount;
      return value === undefined ? undefined : JSON.stringify(value);
    },
    write: async (value) => {
      const document = await settings();
      if (value === undefined) delete document.oauthAccount;
      else document.oauthAccount = JSON.parse(value);
      await writeText(path, JSON.stringify(document, null, 2));
    },
  };
}

// Claude 2.1 names its Keychain item after the config folder, and spills large logins into two
// overflow items.
function keychain(context: Context, account: Account): Item[] {
  let user = context.env.USER || userInfo().username;
  if (!/^[a-zA-Z0-9._-]+$/.test(user)) user = 'claude-code-user';
  const folder = account.name === 'main' ? undefined : accountPaths(context, account).config;
  const hash = folder
    ? '-' + createHash('sha256').update(folder.normalize('NFC')).digest('hex').slice(0, 8)
    : '';
  const service = 'Claude Code-credentials' + hash;
  return [service, service + '-overflow-a', service + '-overflow-b'].map((name) => ({
    read: async () => {
      const result = await context.runner.spawn(
        ['security', 'find-generic-password', '-a', user, '-s', name, '-w'],
        { env: context.env, timeoutMs: 10_000 },
      );
      if (result.code === 44) return undefined;
      if (result.code !== 0) throw new Error('The macOS Keychain could not be read.');
      return result.stdout.replace(/\n$/, '');
    },
    write: async (value) => {
      const result = await context.runner.spawn(
        value === undefined
          ? ['security', 'delete-generic-password', '-a', user, '-s', name]
          : ['security', '-i'],
        {
          env: context.env,
          timeoutMs: 10_000,
          // Passed on standard input so the login never shows in the process list.
          stdin:
            value === undefined
              ? undefined
              : `add-generic-password -U -a "${user}" -s "${name}" -X "${Buffer.from(value).toString('hex')}"\n`,
        },
      );
      if (result.code !== 0 && !(value === undefined && result.code === 44))
        throw new Error('The macOS Keychain could not be updated.');
    },
  }));
}

function items(context: Context, account: Account): Item[] {
  const { config } = accountPaths(context, account);
  if (account.tool === 'codex') return [file(join(config, 'auth.json'))];
  return [
    file(join(config, '.credentials.json')),
    claudeAccount(join(account.name === 'main' ? context.paths.home : config, '.claude.json')),
    ...(process.platform === 'darwin' ? keychain(context, account) : []),
  ];
}

// Returns a function that puts the saved login back, writing only what changed since. A part that
// could not be read is left alone, and the caller checks the result.
export async function saveLogin(context: Context, account: Account) {
  const saved = await Promise.all(
    items(context, account).map(async (item) => {
      try {
        return { item, value: await item.read() };
      } catch {
        return undefined;
      }
    }),
  );
  return async () => {
    for (const part of saved)
      if (part && (await part.item.read()) !== part.value) await part.item.write(part.value);
  };
}
