import { lstat, readFile, realpath, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parse, stringify, type TomlTable } from 'smol-toml';
import { z } from 'zod';
import type { Context } from '../core/context.ts';
import { writeText } from '../core/files.ts';
import { acquireLock } from '../core/lock.ts';

export const toolSchema = z.enum(['claude', 'codex']);
export const accountNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
export const spawnModes = ['same-dir', 'worktree', 'session'] as const;
// Options for one folder's Remote Control server. Unset options keep the defaults.
export const projectSettingsSchema = z.object({
  spawn: z.enum(spawnModes).optional(),
  name: z
    .string()
    .regex(/^[^\p{Cc}]{1,64}$/u)
    .optional(),
  capacity: z.number().int().min(1).optional(),
});
export type ProjectSettings = z.infer<typeof projectSettingsSchema>;
export const accountSchema = z.object({
  tool: toolSchema,
  name: accountNameSchema,
  email: z.string().trim().min(1).optional(),
  changePending: z.literal(true).optional(),
  rc: z
    .object({
      primary: z.string().min(1).optional(),
      additional: z.array(z.string().min(1)).optional(),
      settings: z.record(z.string().min(1), projectSettingsSchema).optional(),
    })
    .optional(),
});
export type Tool = z.infer<typeof toolSchema>;
export type Account = z.infer<typeof accountSchema>;
const machineSchema = z.object({
  hostFolder: z.string().min(1),
  hosts: z.array(z.string()).default([]),
  accounts: z.array(accountSchema).default([]),
  tui: z.unknown().optional(),
  updates: z.looseObject({ automatic: z.boolean().optional() }).optional(),
  daemon: z.looseObject({ mode: z.enum(['service', 'manual']).optional() }).optional(),
});
export type MachineConfig = z.infer<typeof machineSchema>;

export function accountPaths(context: Context, account: Pick<Account, 'tool' | 'name'>) {
  toolSchema.parse(account.tool);
  accountNameSchema.parse(account.name);
  const directory = join(context.paths.config, account.tool, account.name);
  const config =
    account.name === 'main'
      ? join(context.paths.home, '.' + account.tool)
      : join(directory, 'config');
  return { config, desktop: join(directory, 'desktop') };
}

export const providerAuthOverrides = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
] as const;

export function accountEnv(context: Context, account: Account): NodeJS.ProcessEnv {
  const { config } = accountPaths(context, account);
  const env: NodeJS.ProcessEnv = { ...context.env };
  for (const key of providerAuthOverrides) env[key] = undefined;
  if (account.tool === 'claude') {
    if (account.name === 'main') env.CLAUDE_CONFIG_DIR = undefined;
    else env.CLAUDE_CONFIG_DIR = config;
  } else {
    env.CODEX_HOME = config;
    if (account.name !== 'main') env.CODEX_SQLITE_HOME = undefined;
  }
  return env;
}

export function homeFolder(context: Context): Promise<string> {
  return realpath(context.paths.home).catch(() => context.paths.home);
}

// An account with no folder chosen serves the home folder. Older versions served an empty
// ~/.dojo/host instead and read hostFolder for it, so hostFolder stays in the file.
function serveHome(config: MachineConfig, home: string) {
  const old = join(home, '.dojo', 'host');
  config.hostFolder = home;
  for (const { rc } of config.accounts) {
    if (rc?.primary !== old) continue;
    delete rc.primary;
    if (rc.settings?.[old]) {
      rc.settings[home] ??= rc.settings[old];
      delete rc.settings[old];
    }
  }
}

async function readConfigDocument(
  context: Context,
): Promise<{ config: MachineConfig; document: TomlTable; exists: boolean }> {
  const path = join(context.paths.config, 'config.toml');
  const home = await homeFolder(context);
  try {
    const document = parse(await readFile(path, 'utf8'));
    const config = machineSchema.parse(document);
    const keys = config.accounts.map(accountKey);
    if (new Set(keys).size !== keys.length) throw new Error('Duplicate accounts in ' + path);
    serveHome(config, home);
    return { config, document, exists: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const config: MachineConfig = { hostFolder: home, hosts: [], accounts: [] };
    return { config, document: {}, exists: false };
  }
}

function accountKey(account: Pick<Account, 'tool' | 'name'>): string {
  return account.tool + '/' + account.name;
}

export async function readConfig(context: Context): Promise<MachineConfig> {
  return (await readConfigDocument(context)).config;
}

export async function readConfigState(context: Context) {
  const { config, exists } = await readConfigDocument(context);
  return { config, exists };
}

export async function editConfig(
  context: Context,
  edit: (config: MachineConfig, existed: boolean) => void,
): Promise<MachineConfig> {
  const lock = join(context.paths.config, 'config.lock');
  for (let i = 0; i < 100; i++) {
    const release = await acquireLock(lock);
    if (!release) {
      await pause(50, undefined, { signal: context.signal });
      continue;
    }
    try {
      const { config, document, exists } = await readConfigDocument(context);
      const rawAccounts = Array.isArray(document.accounts) ? document.accounts : [];
      const originals = new Map(
        config.accounts.map((account, index) => [accountKey(account), rawAccounts[index]]),
      );
      const before = stringify(config);
      edit(config, exists);
      const saved = machineSchema.parse(config);
      if (stringify(saved) !== before) {
        const accounts = saved.accounts.map((account) => {
          const original = originals.get(accountKey(account));
          if (!original || typeof original !== 'object' || Array.isArray(original)) return account;
          const extra = Object.fromEntries(
            Object.entries(original).filter(([key]) => !Object.hasOwn(accountSchema.shape, key)),
          );
          return { ...extra, ...account };
        });
        await writeText(
          join(context.paths.config, 'config.toml'),
          stringify({ ...document, ...saved, accounts }),
        );
      }
      return config;
    } finally {
      await release();
    }
  }
  throw new Error('Another process is editing Dojo configuration. Try again.');
}

export async function adoptMain(context: Context, firstInstall = false): Promise<MachineConfig> {
  const config = await editConfig(context, (c, existed) => {
    if (firstInstall && !existed) c.tui = { welcomePending: true };
    for (const tool of toolSchema.options)
      if (!c.accounts.some((a) => a.tool === tool && a.name === 'main'))
        c.accounts.push({ tool, name: 'main' });
  });
  // Remove the folder older versions served, if it is still empty. Claude's records of it stay.
  const old = join(context.paths.config, 'host');
  const info = await lstat(old).catch(() => undefined);
  if (info?.isDirectory() && info.uid === process.getuid?.()) await rmdir(old).catch(() => {});
  return config;
}
