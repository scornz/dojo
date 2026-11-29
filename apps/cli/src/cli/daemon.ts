import { registerCodexRestart } from './codex-control.ts';
import type { Command } from 'commander';
import type { Context } from '../core/context.ts';
import { daemonRequest, daemonStatus, ensureDaemon, runDaemon } from '../daemon/control.ts';
import { installDaemon, startInstalledDaemon, stopInstalledDaemon } from '../daemon/install.ts';
import { ensureRecovery, runRecovery } from '../daemon/recovery.ts';

export function registerDaemon(program: Command, context: Context): void {
  const daemon = program.command('daemon').description('Manage the local Dojo daemon');
  registerCodexRestart(daemon, context);
  const print = (value: unknown) =>
    context.stdout(JSON.stringify(value, undefined, context.json ? undefined : 2));
  daemon
    .command('install')
    .description('Adopt main accounts and install the daemon service')
    .action(async () => print({ backend: await installDaemon(context) }));
  daemon
    .command('start')
    .description('Ensure the local daemon is running')
    .action(async () => print(await startInstalledDaemon(context)));
  daemon.command('ensure', { hidden: true }).action(async () => print(await ensureDaemon(context)));
  daemon
    .command('stop')
    .description('Stop this daemon and its account servers')
    .action(async () => {
      await stopInstalledDaemon(context);
      print({ stopped: true });
    });
  daemon
    .command('status')
    .description('Report local daemon state')
    .action(async () => print(await daemonStatus(context)));
  daemon.command('run', { hidden: true }).action(async () => runDaemon(context));
  daemon
    .command('reconcile')
    .description('Recheck account identities and servers')
    .action(async () => print(await daemonRequest(context, 'reconcile')));
  const recovery = daemon.command('recovery', { hidden: true });
  recovery.command('start').action(async () => {
    await ensureRecovery(context);
  });
  recovery.command('run').action(async () => runRecovery(context));
}
