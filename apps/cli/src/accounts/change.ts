import { installUsageHook } from '../usage/install.ts';
import { lstat } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { daemonPaths } from '../daemon/state.ts';
import { Supervisor, type DaemonStatus } from '../daemon/supervisor.ts';
import { dirname, join } from 'node:path';
import { createContext, type Context } from '../core/context.ts';
import { acquireLock } from '../core/lock.ts';
import { daemonRequest } from '../daemon/control.ts';
import { offerRemoteControl, remoteControlReady } from '../daemon/claude-projects.ts';
import { startInstalledDaemon } from '../daemon/install.ts';
import {
  accountPaths,
  editConfig,
  prepareConfig,
  readConfig,
  registerDefault,
  toolSchema,
  type Account,
  type Tool,
} from './config.ts';
import { readAccountIdentity } from './identity.ts';
import { checkProfileRoot, prepareProfile, profileExists, removeProfile } from './layout.ts';
import { saveLogin } from './login-backup.ts';
import { accountArgument, accountLabel, findAccount, loginCommand } from './naming.ts';
import { pairAccount } from './pairing.ts';
import { loginProvider, logoutProvider, providerLoginArgs } from './provider.ts';
import { changeInProgress } from './sign-in-errors.ts';

const same = (a: Account, b: Account) => a.tool === b.tool && a.name === b.name;
const normalized = (email: string) => email.trim().toLowerCase();
const provider = (tool: Tool) => (tool === 'claude' ? 'Claude' : 'Codex');

export function parseTool(command: string, tool?: string): Tool {
  const parsed = toolSchema.safeParse(tool);
  if (!parsed.success)
    throw new Error(`Name the tool: dojo ${command} claude or dojo ${command} codex.`);
  return parsed.data;
}

async function ifRunning(
  context: Context,
  method: 'account/stop' | 'reconcile',
  params?: Record<string, unknown>,
): Promise<boolean> {
  try {
    await daemonRequest(context, method, params);
    return true;
  } catch (error) {
    if (
      !['ECONNREFUSED', 'ENOENT', 'ECONNRESET', 'EPIPE'].includes(
        (error as NodeJS.ErrnoException).code ?? '',
      )
    )
      throw error;
    return false;
  }
}

async function setPending(ctx: Context, account: Account, pending: boolean) {
  await editConfig(ctx, (config) => {
    const row = config.accounts.find((a) => same(a, account));
    if (row) {
      if (pending) row.changePending = true;
      else delete row.changePending;
    }
  });
}

function cleanupContext(ctx: Context): Context {
  return createContext({ paths: ctx.paths, env: ctx.env, version: ctx.version });
}

async function restorePause(ctx: Context, account: Account): Promise<void> {
  await setPending(ctx, account, false);
  await ifRunning(ctx, 'reconcile', { tool: account.tool, name: account.name });
}

async function stopForChange(ctx: Context, account: Account): Promise<void> {
  await setPending(ctx, account, true);
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (await ifRunning(ctx, 'account/stop', { tool: account.tool, name: account.name })) return;
      const unlock = await acquireLock(daemonPaths(ctx).lock);
      if (unlock) {
        try {
          await new Supervisor(ctx).stopAccount(account);
        } finally {
          await unlock();
        }
        return;
      }
      await delay(100, undefined, { signal: ctx.signal });
    }
    throw new Error('The daemon is starting or stopping. Retry the account change.');
  } catch (error) {
    if (!account.changePending) await restorePause(cleanupContext(ctx), account);
    throw error;
  }
}

async function lockChanges(context: Context) {
  const release = await acquireLock(join(context.paths.config, 'account-changes.lock'));
  if (!release) throw new Error(changeInProgress());
  return release;
}

// The account folder is named before sign-in and never renamed: on macOS, Claude ties its
// Keychain entry to the folder path.
async function nextAccount(context: Context, tool: Tool): Promise<Account> {
  const { accounts } = await readConfig(context);
  for (let n = 2; ; n++) {
    const account: Account = { tool, name: 'account-' + n };
    const folder = dirname(accountPaths(context, account).config);
    const taken = await lstat(folder).then(
      () => true,
      () => false,
    );
    if (!taken && !accounts.some((a) => same(a, account))) return account;
  }
}

async function signedInEmail(context: Context, account: Account): Promise<string> {
  const email = await readAccountIdentity(context, account);
  if (!email)
    throw new Error('The provider did not confirm a signed-in subscription account with an email.');
  return email;
}

// Another account on this machine that is signed in as this email.
async function owner(context: Context, account: Account, email: string) {
  for (const other of (await readConfig(context)).accounts) {
    if (other.tool !== account.tool || same(other, account)) continue;
    const known = other.email ?? (await readAccountIdentity(context, other).catch(() => undefined));
    if (known && normalized(known) === normalized(email)) return { ...other, email: known };
  }
}

async function activate(context: Context, account: Account): Promise<boolean> {
  if (account.tool === 'claude') {
    try {
      await installUsageHook(context);
    } catch {
      context.stderr('Claude usage status-line setup could not be completed.');
    }
    await offerRemoteControl(context, account);
  }
  // A daemon the user runs themselves may be stopped. Sign-in still finishes.
  const started = await startInstalledDaemon(context, false);
  const status = started.daemon
    ? ((await daemonRequest(context, 'reconcile', {
        tool: account.tool,
        name: account.name,
      })) as DaemonStatus)
    : started;
  const row = status.accounts.find((a) => same(a, account));
  return (
    row?.server.relay === 'connected' ||
    (row?.server.relay === undefined &&
      row?.server.state === 'running' &&
      !!row.server.environmentId)
  );
}

function pairingAfter(context: Context, account: Account, relayReady: boolean, wanted: boolean) {
  if (
    account.tool !== 'codex' ||
    !wanted ||
    context.json ||
    !process.stdin.isTTY ||
    !process.stderr.isTTY
  )
    return;
  if (relayReady) return account;
  context.stderr(
    'Optional device pairing skipped: the Codex relay is not connected. Check dojo status, then run dojo pair codex ' +
      accountArgument(account) +
      ' --device phone if you want to pair.',
  );
}

async function pair(context: Context, account: Account | undefined): Promise<void> {
  if (!account) return;
  try {
    await pairAccount(context, account);
  } catch {
    context.signal.throwIfAborted();
    context.stderr(
      'Sign-in is complete. Optional Codex pairing is unavailable. Check dojo status and retry with dojo pair codex ' +
        accountArgument(account) +
        ' --device phone when the relay is connected.',
    );
  }
}

// The dashboard reads this to ask about Remote Control right after a Claude sign-in.
async function answer(context: Context, account: Account): Promise<string> {
  const { tool, name, email } = account;
  return JSON.stringify({
    tool,
    name,
    email,
    ...(tool === 'claude' && {
      remoteControl: await remoteControlReady(context, account).catch(() => undefined),
    }),
  });
}

export async function addAccount(context: Context, tool: Tool, pairDevices = true): Promise<void> {
  const release = await lockChanges(context);
  let pairing: Account | undefined;
  try {
    await prepareConfig(context);
    const account = await nextAccount(context, tool);
    await checkProfileRoot(context, account);
    const argv = await providerLoginArgs(context, account);
    let accepted = false;
    try {
      await prepareProfile(context, account);
      await loginProvider(context, account, argv);
      const email = await signedInEmail(context, account);
      const other = await owner(context, account, email);
      if (other)
        throw new Error(
          `${email} is already on this machine. To sign it in again, run ${loginCommand(other)}.`,
        );
      await editConfig(context, (config) => {
        config.accounts.push({ ...account, email });
      });
      accepted = true;
      account.email = email;
      const relayReady = await activate(context, account);
      context.stdout(
        context.json ? await answer(context, account) : `Added ${provider(tool)} account ${email}.`,
      );
      pairing = pairingAfter(context, account, relayReady, pairDevices);
    } catch (error) {
      // Every added account has an email, so a sign-in that did not finish leaves nothing behind.
      if (!accepted) {
        const cleanup = cleanupContext(context);
        await logoutProvider(cleanup, account);
        await removeProfile(cleanup, account).catch(() => {});
      }
      throw error;
    }
  } finally {
    await release();
  }
  await pair(context, pairing);
}

class Rejected extends Error {
  constructor(
    readonly reason: string,
    readonly next = '',
  ) {
    super(reason);
  }
}

async function confirmSwitch(context: Context, current: string, email: string): Promise<boolean> {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await reader.question(
      `The default account is ${current}. Make ${email} the default instead? ${current} will no longer be signed in on this machine. [y/N] `,
      { signal: AbortSignal.any([context.signal, AbortSignal.timeout(60_000)]) },
    );
    return /^y(es)?$/i.test(answer.trim());
  } catch {
    context.signal.throwIfAborted();
    return false;
  } finally {
    reader.close();
  }
}

// Throws Rejected when this sign-in must not replace the account's own.
async function checkLogin(context: Context, account: Account, email: string, yes: boolean) {
  const other = await owner(context, account, email);
  if (other)
    throw new Rejected(
      `${email} is already on this machine.`,
      `To sign it in again, run ${loginCommand(other)}.`,
    );
  const expected = account.email;
  if (!expected || normalized(expected) === normalized(email)) return;
  const wrong = `You signed in as ${email}, not ${expected}.`;
  if (account.name !== 'main')
    throw new Rejected(wrong, `To add ${email}, run dojo add ${account.tool}.`);
  if (yes) return;
  if (!context.json && process.stdin.isTTY && process.stderr.isTTY) {
    if (!(await confirmSwitch(context, expected, email))) throw new Rejected(wrong);
  } else
    throw new Rejected(
      wrong,
      `To make ${email} the default, run dojo login ${account.tool} --yes.`,
    );
}

// Puts the account's previous sign-in back after a rejected or failed one, and says where that
// leaves the account.
async function putBack(
  context: Context,
  account: Account,
  before: string | undefined,
  restore: () => Promise<void>,
) {
  const who =
    account.email ?? before ?? (account.name === 'main' ? 'The default account' : 'This account');
  const current = () => readAccountIdentity(context, account).catch(() => null);
  let now = await current();
  if (now !== before) {
    try {
      await restore();
    } catch {
      context.signal.throwIfAborted();
    }
    now = await current();
  }
  if (now === before)
    return {
      changed: false,
      text: before ? `${before} is unchanged.` : `${who} is still signed out.`,
    };
  await logoutProvider(context, account);
  return {
    changed: true,
    text: `${who} is now signed out. Run ${loginCommand(account)} to sign it in again.`,
  };
}

export async function loginAccount(
  context: Context,
  tool: Tool,
  query = 'main',
  options: { pair?: boolean; yes?: boolean } = {},
): Promise<void> {
  const release = await lockChanges(context);
  let pairing: Account | undefined;
  try {
    await prepareConfig(context);
    if (['main', 'default'].includes(query.trim().toLowerCase()))
      await registerDefault(context, tool);
    const account = await findAccount(context, query, tool);
    await prepareProfile(context, account);
    const argv = await providerLoginArgs(context, account);
    const before = await readAccountIdentity(context, account).catch(() => undefined);
    const restore = await saveLogin(context, account);
    await stopForChange(context, account);
    let accepted = false;
    try {
      await loginProvider(context, account, argv);
      const email = await signedInEmail(context, account);
      await checkLogin(context, account, email, options.yes ?? false);
      await editConfig(context, (config) => {
        const record = config.accounts.find((a) => same(a, account));
        if (record) {
          record.email = email;
          delete record.changePending;
        }
      });
      accepted = true;
      const signedIn = { ...account, email };
      const relayReady = await activate(context, signedIn);
      context.stdout(
        context.json
          ? await answer(context, signedIn)
          : `${provider(tool)} ${accountLabel(signedIn)} is signed in.`,
      );
      pairing = pairingAfter(context, signedIn, relayReady, options.pair !== false);
    } catch (error) {
      const cleanup = cleanupContext(context);
      if (!accepted) {
        const state = await putBack(cleanup, account, before, restore);
        if (error instanceof Rejected)
          error.message = [error.reason, state.text, error.next].filter(Boolean).join(' ');
        else if (state.changed && error instanceof Error) error.message += ' ' + state.text;
      }
      await restorePause(cleanup, account);
      throw error;
    }
  } finally {
    await release();
  }
  await pair(context, pairing);
}

export async function removeAccount(context: Context, tool: Tool, query: string): Promise<void> {
  const release = await lockChanges(context);
  try {
    const account = await findAccount(context, query, tool);
    if (account.name === 'main') {
      await editConfig(context, (config) => {
        const row = config.accounts.find((a) => same(a, account));
        if (row) row.registered = false;
      });
      await ifRunning(context, 'reconcile');
      context.stdout(
        context.json
          ? JSON.stringify({ tool, name: account.name, email: account.email, removed: true })
          : `Dojo no longer tracks the default ${provider(tool)} account. ${provider(tool)} stays signed in.`,
      );
      return;
    }
    const present = await profileExists(context, account);
    await stopForChange(context, account);
    const loggedOut = !present || (await logoutProvider(context, account));
    await removeProfile(context, account);
    await editConfig(context, (config) => {
      config.accounts = config.accounts.filter((a) => !same(a, account));
    });
    await ifRunning(context, 'reconcile');
    if (!loggedOut)
      context.stderr('Removed the local account. Provider sign-out could not be confirmed.');
    context.stdout(
      context.json
        ? JSON.stringify({ tool, name: account.name, email: account.email, removed: true })
        : `Removed ${provider(tool)} account ${accountLabel(account)}.`,
    );
  } finally {
    await release();
  }
}
