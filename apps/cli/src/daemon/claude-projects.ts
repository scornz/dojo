import { checkProfileRoot } from '../accounts/layout.ts';
import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { basename, dirname, join, parse, resolve } from 'node:path';
import {
  accountNameSchema,
  editConfig,
  homeFolder,
  readConfig,
  type Account,
  type ProjectSettings,
} from '../accounts/config.ts';
import { readClaudeLogin } from '../accounts/identity.ts';
import { accountArgument, accountLabel } from '../accounts/naming.ts';
import type { Context } from '../core/context.ts';
import { acquireLock } from '../core/lock.ts';
import { createInterface } from 'node:readline/promises';
import {
  ensureClaudeTrust,
  hasRemoteControlConsent,
  isClaudeProjectTrusted,
  recordRemoteControlConsent,
} from './providers.ts';

export type ProjectAction = 'set-primary' | 'add' | 'remove';
export type ProjectFolder = { folder: string; primary: boolean; settings?: ProjectSettings };
export type ProjectStatus = ProjectFolder & {
  state: 'running' | 'stopped' | 'starting' | 'unavailable';
  pid?: number;
  message?: string;
  // The running server was started with other settings. They apply at its next start.
  pending?: true;
  warning?: string;
};
const projectMessages = {
  input: 'Use an existing project directory on the selected machine.',
  directory: 'Choose an existing project directory on the selected machine.',
  account: 'This Claude account is not registered on the selected machine.',
  pending: 'Finish changing the Claude account before editing its projects.',
  verify: 'The selected Claude profile could not be verified.',
  login: 'Sign in to the registered Claude account first.',
  primary: 'Choose a new primary before removing the current primary project.',
  busy: 'Another account change is in progress. Try again when it finishes.',
  changed: 'The account or project changed. Check the folder and confirm again.',
  redirect: 'The project directory changed. Check it again.',
  saved: 'The projects were saved. Check daemon status to confirm the new servers.',
  trustWrite: 'Claude could not save trust for this project in the selected account.',
  trustRead: 'Could not read Claude project trust for the selected account.',
  consentWrite: 'Claude could not save Remote Control approval for the selected account.',
  unknown: 'Serve this folder first with dojo rc set-primary or dojo rc add.',
  capacity: 'Capacity does not apply to --spawn session.',
  worktree: 'This folder is not in a git repository, which --spawn worktree needs.',
};
// A short form of the notice Claude shows before it first enables Remote Control.
export const remoteControlNotice =
  'Use this account’s sessions from the Claude app or claude.ai/code while they run on this machine.';
// The default account needs no --account.
const rcCommand = (command: string, account: Account, host?: string) =>
  'dojo rc ' +
  command +
  (account.name === 'main' ? '' : ' --account ' + accountArgument(account)) +
  (host ? ' --host ' + host : '');
const rcEnable = (account: Account) => rcCommand('enable', account);
export const remoteControlApproval = (account: Account) =>
  'Remote Control needs your approval. Run ' + rcEnable(account) + '.';
// With no folder chosen, an account serves the home folder. The user approves it with Remote Control.
export const servesHome = (account: Pick<Account, 'rc'>) => !account.rc?.primary;
export const homeFolderNotice = (account: Account, host?: string) =>
  'They can edit any file in your home folder. To use another folder, run ' +
  rcCommand('set-primary <folder>', account, host) +
  '.';
export function remoteControlQuestion(account: Account): string {
  const home = servesHome(account);
  return [
    remoteControlNotice,
    home && homeFolderNotice(account),
    'Enable Remote Control for ' +
      (account.email ?? (account.name === 'main' ? 'the default account' : account.name)) +
      (home ? ' in your home folder (~)' : '') +
      '?',
  ]
    .filter(Boolean)
    .join(' ');
}
export async function askYes(context: Context, question: string): Promise<boolean> {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await reader.question(question + ' [y/N] ', {
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(60000)]),
    });
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    reader.close();
  }
}
export class ProjectError extends Error {
  static fromMessage(value: unknown): ProjectError | undefined {
    return typeof value === 'string' && Object.values(projectMessages).includes(value)
      ? new ProjectError(value)
      : undefined;
  }
}
export function projectFolders(account: Account, hostFolder: string): ProjectFolder[] {
  const primary = account.rc?.primary ?? hostFolder;
  return [...new Set([primary, ...(account.rc?.additional ?? [])])].map((folder) => {
    const settings = account.rc?.settings?.[folder];
    return { folder, primary: folder === primary, ...(settings && { settings }) };
  });
}
// Sessions are named after the account unless the project sets a name: main for the default
// account, otherwise the account's name, or its email's local part when dojo named the account.
export function defaultServerName(account: Account): string {
  return /^account-\d+$/.test(account.name) && account.email
    ? account.email.split('@')[0]
    : account.name;
}
export function remoteControlArgs(account: Account, project: ProjectFolder): string[] {
  const { spawn = 'same-dir', name, capacity } = project.settings ?? {};
  const base = defaultServerName(account);
  // An extra project's sessions also carry its folder name and a short hash of its path.
  const label =
    name ??
    (project.primary
      ? base
      : base +
        '-' +
        (basename(project.folder)
          .replace(/[^\p{L}\p{N}._-]+/gu, '-')
          .slice(0, 32) || 'project') +
        '-' +
        createHash('sha256').update(project.folder).digest('hex').slice(0, 8));
  return [
    '--spawn',
    spawn,
    ...(capacity && spawn !== 'session' ? ['--capacity', String(capacity)] : []),
    '--remote-control-session-name-prefix',
    label,
    ...(name || !project.primary ? ['--name', label] : []),
  ];
}
export function describeSettings(settings: ProjectSettings | undefined): string {
  return [
    settings?.spawn,
    settings?.name && 'name ' + settings.name,
    settings?.capacity && 'capacity ' + settings.capacity,
  ]
    .filter(Boolean)
    .join(', ');
}
export const pendingNotice = 'New settings apply when this server restarts.';
export function projectRevision(account: Account, hostFolder: string): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        account.name,
        account.email?.toLowerCase(),
        projectFolders(account, hostFolder),
      ]),
    )
    .digest('hex');
}
function absoluteInput(context: Context, input: string): string {
  if (
    !input ||
    /[\x00-\x1f\x7f]/.test(input) ||
    (input.startsWith('~') && input !== '~' && !input.startsWith('~/'))
  )
    throw new ProjectError(projectMessages.input);
  return input === '~'
    ? context.paths.home
    : input.startsWith('~/')
      ? resolve(context.paths.home, input.slice(2))
      : resolve(input);
}
export async function resolveProjectFolder(context: Context, input: string): Promise<string> {
  try {
    const folder = await realpath(absoluteInput(context, input));
    if (folder === parse(folder).root || !(await stat(folder)).isDirectory()) throw new Error();
    return folder;
  } catch {
    throw new ProjectError(projectMessages.directory);
  }
}

// Claude makes each session's worktree from the folder's git repository.
async function checkSpawn(folder: string, settings: ProjectSettings) {
  if (settings.spawn !== 'worktree') return;
  for (let dir = folder; ; dir = dirname(dir)) {
    if (await stat(join(dir, '.git')).then(Boolean, () => false)) return;
    if (dir === dirname(dir)) throw new ProjectError(projectMessages.worktree);
  }
}

async function changePlan(context: Context, name: string, action: ProjectAction, input: string) {
  const config = await readConfig(context);
  const stored = config.accounts.find((a) => a.name === name && a.tool === 'claude');
  if (!stored) throw new ProjectError(projectMessages.account);
  if (stored.changePending) throw new ProjectError(projectMessages.pending);
  let account = stored;
  if (action !== 'remove') {
    try {
      await checkProfileRoot(context, stored, { owned: true });
    } catch {
      throw new ProjectError(projectMessages.verify);
    }
    const login = await readClaudeLogin(context, stored).catch(() => {
      context.signal.throwIfAborted();
      throw new ProjectError(projectMessages.verify);
    });
    if (
      !login.email ||
      (stored.name !== 'main' && !stored.email) ||
      (stored.email && stored.email.toLowerCase() !== login.email)
    )
      throw new ProjectError(projectMessages.login);
    account = { ...stored, email: login.email };
  }
  const primary = stored.rc?.primary ?? config.hostFolder;
  const all = projectFolders(stored, config.hostFolder).map((p) => p.folder);
  let folder: string;
  if (action === 'remove' && all.includes(absoluteInput(context, input)))
    folder = absoluteInput(context, input);
  else folder = await resolveProjectFolder(context, input);
  const canonicalPrimary = await realpath(primary).catch(() => primary);
  if (action === 'remove' && folder === canonicalPrimary)
    throw new ProjectError(projectMessages.primary);
  const already =
    action === 'set-primary'
      ? canonicalPrimary === folder
      : all.includes(folder) || canonicalPrimary === folder;
  const change =
    action === 'remove'
      ? already
      : !already ||
        !(await isClaudeProjectTrusted(context, stored, folder).catch(() => {
          throw new ProjectError(projectMessages.trustRead);
        }));
  const remoteControl =
    action === 'remove' ||
    (await hasRemoteControlConsent(context, stored).catch(() => {
      throw new ProjectError(projectMessages.trustRead);
    }));
  const location =
    action === 'remove'
      ? undefined
      : await stat(folder, { bigint: true }).catch(() => {
          throw new ProjectError(projectMessages.directory);
        });
  const expectedProjects = createHash('sha256')
    .update(
      JSON.stringify([
        projectRevision(account, config.hostFolder),
        action,
        folder,
        location?.dev.toString(),
        location?.ino.toString(),
      ]),
    )
    .digest('hex');
  return {
    folder,
    primary: canonicalPrimary,
    change,
    remoteControl,
    expectedProjects,
    account: stored,
    hostFolder: config.hostFolder,
  };
}

export async function planClaudeProjectChange(
  context: Context,
  name: string,
  action: ProjectAction,
  input: string,
) {
  accountNameSchema.parse(name);
  const { folder, primary, change, remoteControl, expectedProjects } = await changePlan(
    context,
    name,
    action,
    input,
  );
  return { folder, primary, change, remoteControl, expectedProjects };
}

export async function editClaudeProjects(
  context: Context,
  name: string,
  action: ProjectAction,
  canonicalFolder: string,
  expectedProjects?: string,
  settings: ProjectSettings = {},
): Promise<void> {
  accountNameSchema.parse(name);
  if (action !== 'remove') await checkSpawn(canonicalFolder, settings);
  const unlock = await acquireLock(join(context.paths.config, 'account-changes.lock'));
  if (!unlock) throw new ProjectError(projectMessages.busy);
  try {
    const plan = await changePlan(context, name, action, canonicalFolder);
    if (
      plan.folder !== canonicalFolder ||
      (expectedProjects !== undefined && expectedProjects !== plan.expectedProjects)
    )
      throw new ProjectError(projectMessages.changed);
    if (!plan.change) return;
    const prior = projectRevision(plan.account, plan.hostFolder);
    if (action !== 'remove') {
      const trusted = await ensureClaudeTrust(context, plan.account, canonicalFolder).catch(() => {
        throw new ProjectError(projectMessages.trustWrite);
      });
      if (trusted !== canonicalFolder) throw new ProjectError(projectMessages.redirect);
      await recordRemoteControlConsent(context, plan.account).catch(() => {
        throw new ProjectError(projectMessages.consentWrite);
      });
    }
    await editConfig(context, (c) => {
      const row = c.accounts.find((a) => a.name === name && a.tool === 'claude');
      if (!row || row.changePending || projectRevision(row, c.hostFolder) !== prior)
        throw new ProjectError(projectMessages.changed);
      const extras = new Set(row.rc?.additional ?? []);
      if (action === 'set-primary') {
        extras.delete(canonicalFolder);
        row.rc = { ...row.rc, primary: canonicalFolder, additional: [...extras] };
      } else {
        if (action === 'remove') extras.delete(canonicalFolder);
        else if (canonicalFolder !== plan.primary) extras.add(canonicalFolder);
        row.rc = { ...row.rc, additional: [...extras] };
      }
      // A folder's settings go when it is no longer served.
      const served = new Set(projectFolders(row, c.hostFolder).map((p) => p.folder));
      const all = Object.fromEntries(
        Object.entries(row.rc.settings ?? {}).filter(([folder]) => served.has(folder)),
      );
      if (Object.keys(settings).length)
        all[canonicalFolder] = mergeSettings(all[canonicalFolder], settings);
      row.rc.settings = all;
      if (!Object.keys(all).length) delete row.rc.settings;
    });
  } finally {
    await unlock();
  }
  try {
    const { daemonRequest } = await import('./control.ts');
    await daemonRequest(context, 'reconcile', { tool: 'claude', name });
  } catch (e) {
    context.signal.throwIfAborted();
    if (!['ENOENT', 'ECONNREFUSED'].includes((e as NodeJS.ErrnoException).code ?? ''))
      throw new ProjectError(projectMessages.saved);
    const { daemonPaths } = await import('./state.ts');
    const lock = await acquireLock(daemonPaths(context).lock);
    if (lock) {
      try {
        const cfg = await readConfig(context),
          account = cfg.accounts.find((a) => a.tool === 'claude' && a.name === name);
        if (account) {
          const { reconcileClaudeWorkers } = await import('./claude-workers.ts');
          await reconcileClaudeWorkers(context, account, cfg.hostFolder, false);
        }
      } finally {
        await lock();
      }
    }
  }
}

// Records the user's yes as Claude would: its Remote Control answer, and trust for the home folder
// when the account serves it.
async function approveRemoteControl(context: Context, account: Account) {
  if (servesHome(account))
    await ensureClaudeTrust(context, account, await homeFolder(context)).catch(() => {
      throw new ProjectError(projectMessages.trustWrite);
    });
  await recordRemoteControlConsent(context, account).catch(() => {
    throw new ProjectError(projectMessages.consentWrite);
  });
}
export async function remoteControlReady(context: Context, account: Account): Promise<boolean> {
  return (
    (await hasRemoteControlConsent(context, account)) &&
    (!servesHome(account) ||
      (await isClaudeProjectTrusted(context, account, await homeFolder(context))))
  );
}

export async function enableRemoteControl(context: Context, name: string): Promise<void> {
  accountNameSchema.parse(name);
  const config = await readConfig(context);
  const account = config.accounts.find((a) => a.name === name && a.tool === 'claude');
  if (!account) throw new ProjectError(projectMessages.account);
  await approveRemoteControl(context, account);
  // A running daemon also retries on its own within seconds.
  const { daemonRequest } = await import('./control.ts');
  await daemonRequest(context, 'reconcile', { tool: 'claude', name }).catch(() =>
    context.signal.throwIfAborted(),
  );
}

function mergeSettings(
  current: ProjectSettings | undefined,
  change: ProjectSettings,
  reset = false,
) {
  const settings = { ...(reset ? {} : current), ...change };
  if (settings.spawn === 'session') {
    if (change.capacity) throw new ProjectError(projectMessages.capacity);
    delete settings.capacity;
  }
  return settings;
}

// Saves options for a served folder. A running server keeps its options until it restarts.
export async function editProjectSettings(
  context: Context,
  name: string,
  input: string,
  change: ProjectSettings,
  reset = false,
): Promise<{ folder: string; settings: ProjectSettings }> {
  accountNameSchema.parse(name);
  const config = await readConfig(context);
  const stored = config.accounts.find((a) => a.name === name && a.tool === 'claude');
  if (!stored) throw new ProjectError(projectMessages.account);
  if (stored.changePending) throw new ProjectError(projectMessages.pending);
  const hostFolder = await realpath(config.hostFolder).catch(() => config.hostFolder);
  const served = projectFolders(stored, hostFolder).map((p) => p.folder);
  let folder = absoluteInput(context, input);
  if (!served.includes(folder)) folder = await resolveProjectFolder(context, input);
  if (!served.includes(folder)) throw new ProjectError(projectMessages.unknown);
  await checkSpawn(folder, change);
  let settings: ProjectSettings = {};
  await editConfig(context, (c) => {
    const row = c.accounts.find((a) => a.name === name && a.tool === 'claude');
    if (!row || projectRevision(row, hostFolder) !== projectRevision(stored, hostFolder))
      throw new ProjectError(projectMessages.changed);
    settings = mergeSettings(row.rc?.settings?.[folder], change, reset);
    row.rc = { ...row.rc };
    row.rc.settings = { ...row.rc.settings, [folder]: settings };
    if (!Object.keys(settings).length) delete row.rc.settings[folder];
    if (!Object.keys(row.rc.settings).length) delete row.rc.settings;
  });
  // Lets a running daemon show the change as pending.
  const { daemonRequest } = await import('./control.ts');
  await daemonRequest(context, 'reconcile', { tool: 'claude', name }).catch(() =>
    context.signal.throwIfAborted(),
  );
  return { folder, settings };
}

// Asks after sign-in in place of Claude's own first-run question, which a background server
// cannot answer.
export async function offerRemoteControl(context: Context, account: Account) {
  if (await remoteControlReady(context, account)) return;
  if (
    !context.json &&
    process.stdin.isTTY &&
    process.stdout.isTTY &&
    (await askYes(context, remoteControlQuestion(account)).catch(() => {
      context.signal.throwIfAborted();
      return false;
    }))
  )
    return approveRemoteControl(context, account);
  context.stderr(
    'Remote Control is off for Claude ' +
      accountLabel(account) +
      '. Run ' +
      rcEnable(account) +
      ' to turn it on.',
  );
}
