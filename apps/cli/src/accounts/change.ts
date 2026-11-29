import { installUsageHook } from '../usage/install.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { daemonPaths } from '../daemon/state.ts';
import { Supervisor, type DaemonStatus } from '../daemon/supervisor.ts';
import { join } from 'node:path';
import { createContext, type Context } from '../core/context.ts';
import { acquireLock } from '../core/lock.ts';
import { daemonRequest } from '../daemon/control.ts';
import { offerRemoteControl } from '../daemon/claude-projects.ts';
import { startInstalledDaemon } from '../daemon/install.ts';
import {
  accountNameSchema,
  adoptMain,
  editConfig,
  readConfig,
  toolSchema,
  type Account,
} from './config.ts';
import { readAccountIdentity } from './identity.ts';
import { checkProfileRoot, prepareProfile, profileExists, removeProfile } from './layout.ts';
import { pairAccount } from './pairing.ts';
import { loginProvider, logoutProvider, providerLoginArgs } from './provider.ts';

type Action = 'add' | 'login' | 'remove';
const same = (a: Account, b: Account) => a.tool === b.tool && a.name === b.name;
const normalized = (email: string) => email.trim().toLowerCase();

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

class IdentityConflict extends Error {}

async function checkIdentity(context: Context, account: Account, email: string): Promise<void> {
  if (account.email && normalized(account.email) !== normalized(email))
    throw new IdentityConflict(
      'Sign-in did not match the email recorded for ' + account.tool + ' ' + account.name + '.',
    );
  for (const other of (await readConfig(context)).accounts) {
    if (other.tool !== account.tool || same(other, account)) continue;
    const known = other.email ?? (await readAccountIdentity(context, other));
    if (known && normalized(known) === normalized(email))
      throw new IdentityConflict(
        'This login already belongs to ' + other.tool + ' ' + other.name + '.',
      );
  }
}

export async function changeAccount(
  context: Context,
  action: Action,
  tool: string,
  name: string,
  followUps = true,
): Promise<void> {
  const target: Account = { tool: toolSchema.parse(tool), name: accountNameSchema.parse(name) };
  if (action === 'remove' && name === 'main')
    throw new Error(
      `The main account cannot be removed. It is this machine’s default ${target.tool} profile (~/.${target.tool}).`,
    );
  await checkProfileRoot(context, target);
  const release = await acquireLock(join(context.paths.config, 'account-changes.lock'));
  if (!release) throw new Error('Another account change is in progress. Retry after it finishes.');
  let pair: Account | undefined;
  let relayReady = false;
  try {
    if (action !== 'remove') await adoptMain(context);
    const existing = (await readConfig(context)).accounts.find((a) => same(a, target));
    if (!existing && action === 'login')
      throw new Error('Unknown account. Run dojo add ' + tool + ' ' + name + '.');
    if (action === 'remove') {
      const present = await profileExists(context, target);
      if (!existing && !present) {
        context.stdout(
          context.json
            ? JSON.stringify({ tool, name, removed: false })
            : tool + ' ' + name + ' is already absent.',
        );
        return;
      }
      await stopForChange(context, existing ?? target);
      const loggedOut = !present || (await logoutProvider(context, target));
      await removeProfile(context, target);
      await editConfig(context, (config) => {
        config.accounts = config.accounts.filter((a) => !same(a, target));
      });
      await ifRunning(context, 'reconcile');
      if (!loggedOut)
        context.stderr('Removed the local account. Provider sign-out could not be confirmed.');
      context.stdout(
        context.json
          ? JSON.stringify({ tool, name, removed: true })
          : 'Removed ' + tool + ' ' + name + '.',
      );
      return;
    }
    const account = existing ?? target;
    await prepareProfile(context, account);
    let email = action === 'login' ? undefined : await readAccountIdentity(context, account);
    const needsLogin = action === 'login' || !email;
    const providerCommand = needsLogin ? await providerLoginArgs(context, account) : undefined;
    if (needsLogin && existing) await stopForChange(context, account);
    try {
      if (providerCommand) {
        await loginProvider(context, account, providerCommand);
        email = await readAccountIdentity(context, account);
      }
      if (!email)
        throw new Error(
          'The provider did not confirm a signed-in subscription account with an email.',
        );
      await checkIdentity(context, account, email);
      if (!account.email || needsLogin || account.changePending) {
        const confirmedEmail = email;
        await editConfig(context, (config) => {
          const record = config.accounts.find((a) => same(a, target));
          if (record) {
            record.email = confirmedEmail;
            delete record.changePending;
          } else config.accounts.push({ ...target, email: confirmedEmail });
        });
      }
      if (account.tool === 'claude') {
        try {
          await installUsageHook(context);
        } catch {
          context.stderr('Claude usage status-line setup could not be completed.');
        }
        await offerRemoteControl(context, account, followUps);
      }
      const started = await startInstalledDaemon(context, false);
      const status = started.daemon
        ? ((await daemonRequest(context, 'reconcile', { tool, name })) as DaemonStatus)
        : started;
      const row = status.accounts.find((a) => same(a, account));
      relayReady =
        row?.server.relay === 'connected' ||
        (row?.server.relay === undefined &&
          row?.server.state === 'running' &&
          !!row.server.environmentId);
    } catch (error) {
      const cleanup = cleanupContext(context);
      if (error instanceof IdentityConflict && needsLogin) await logoutProvider(cleanup, account);
      if (existing) await restorePause(cleanup, existing);
      throw error;
    }
    context.stdout(
      context.json
        ? JSON.stringify({ tool, name, email })
        : tool + ' ' + name + ' is signed in as ' + email + '.',
    );
    if (
      tool === 'codex' &&
      followUps &&
      !context.json &&
      process.stdin.isTTY &&
      process.stderr.isTTY
    ) {
      if (relayReady) pair = { ...account, email };
      else
        context.stderr(
          'Optional device pairing skipped: the Codex relay is not connected. Check dojo status, then rerun dojo add codex ' +
            name +
            ' if you want to pair.',
        );
    }
  } finally {
    await release();
  }
  if (pair) {
    try {
      await pairAccount(context, pair);
    } catch {
      context.signal.throwIfAborted();
      context.stderr(
        'Sign-in is complete. Optional Codex pairing is unavailable. Check dojo status and retry dojo add codex ' +
          name +
          ' when the relay is connected.',
      );
    }
  }
}
