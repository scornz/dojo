import { join } from 'node:path';
import { acquireLock } from '../core/lock.ts';
import { setTimeout as pause } from 'node:timers/promises';
import {
  accountEnv,
  accountPaths,
  claudeMemoryVariable,
  readConfig,
  type Account,
} from '../accounts/config.ts';
import { prepareDesktopDirectory } from '../accounts/layout.ts';
import type { Context } from '../core/context.ts';
import { daemonStatus } from '../daemon/control.ts';
import { activateDesktop, desktopPlans, bundles } from './focus.ts';

export async function openDesktop(context: Context, account: Account): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('Opening a desktop app requires macOS.');
  const named = account.name !== 'main';
  const release = named
    ? await acquireLock(
        join(context.paths.config, 'desktop.' + account.tool + '.' + account.name + '.lock'),
      )
    : undefined;
  if (named && !release) throw new Error('The selected account window is already opening.');
  try {
    await openAccountWindow(context, account);
  } finally {
    await release?.();
  }
}

async function openAccountWindow(context: Context, account: Account): Promise<void> {
  const group = (await readConfig(context)).accounts.filter((a) => a.tool === account.tool);
  const status = await daemonStatus(context).catch(() => {
    context.signal.throwIfAborted();
    return undefined;
  });
  const row = status?.accounts.find((a) => a.tool === account.tool && a.name === account.name);
  if (row?.auth === 'identity_mismatch')
    throw new Error(
      'The active profile differs from the registered account. Sign in to the intended account before opening Desktop.',
    );
  const plan = (await desktopPlans(context, account.tool, group, account.name)).get(account.name);
  if (!plan || plan.kind === 'blocked')
    throw new Error(plan?.reason ?? 'This account is no longer configured.');
  if (plan.kind === 'focus') return activateDesktop(context, account.tool, plan);
  const identifier = bundles[account.tool],
    argv = ['/usr/bin/open', '-b', identifier],
    env = accountEnv(context, account);
  if (account.name === 'main') {
    if (plan.otherInstances) argv.push('-n');
  } else {
    const desktop = await prepareDesktopDirectory(context, account);
    const { config } = accountPaths(context, account);
    const key = account.tool === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
    argv.push('-n', '--env', 'HOME=' + context.paths.home, '--env', key + '=' + config);
    if (account.tool === 'claude')
      argv.push('--env', claudeMemoryVariable + '=' + env[claudeMemoryVariable]);
    // LaunchServices can supply its own environment. Codex's explicit sqlite_home setting still wins.
    if (account.tool === 'codex') argv.push('--env', 'CODEX_SQLITE_HOME=' + config);
    if (env.SSH_AUTH_SOCK) argv.push('--env', 'SSH_AUTH_SOCK=' + env.SSH_AUTH_SOCK);
    argv.push('--args', '--user-data-dir=' + desktop);
  }
  const result = await context.runner.spawn(argv, {
    env,
    signal: context.signal,
    timeoutMs: 15_000,
  });
  if (result.code !== 0)
    throw new Error('macOS could not launch the selected desktop app. Check its installation.');
  const verify = {
    ...context,
    signal: AbortSignal.any([context.signal, AbortSignal.timeout(5000)]),
  };
  let previous: { pid: number; start: number } | undefined;
  try {
    while (!verify.signal.aborted) {
      await pause(150, undefined, { signal: verify.signal });
      const opened = (await desktopPlans(verify, account.tool, group, account.name)).get(
        account.name,
      );
      if (opened?.kind === 'focus') {
        if (previous?.pid === opened.app.pid && previous.start === opened.app.start) return;
        previous = opened.app;
      } else previous = undefined;
    }
  } catch {
    context.signal.throwIfAborted();
  }
  throw new Error(
    'macOS accepted the launch, but the window for this account could not be verified. Check the selected account window, then refresh.',
  );
}
