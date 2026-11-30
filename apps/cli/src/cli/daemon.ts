import { registerCodexRestart } from './codex-control.ts';
import { Argument, type Command } from 'commander';
import type { Context } from '../core/context.ts';
import { daemonRequest, daemonStatus, ensureDaemon, runDaemon } from '../daemon/control.ts';
import {
  daemonMode,
  installDaemon,
  refreshUnit,
  startInstalledDaemon,
  stopInstalledDaemon,
  type DaemonMode,
} from '../daemon/install.ts';
import { ensureRecovery, runRecovery } from '../daemon/recovery.ts';

const manualHelp = `
In manual mode you run the daemon yourself, so claude gets your terminal's
environment and the macOS permissions you gave it. dojo never starts it for you.
Switch with dojo daemon mode manual, and back with dojo daemon mode service. To
set up a new install or host this way, set DOJO_DAEMON_MODE=manual when you run
the install script, dojo for the first time, or dojo host add.

The daemon exits when dojo updates itself, so run it in a loop, such as in tmux:

  tmux new -s dojo 'while :; do dojo daemon run; sleep 1; done'`;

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
  daemon
    .command('mode')
    .description('Show or change who runs the daemon: a service, or you with dojo daemon run')
    .addArgument(new Argument('[mode]').choices(['service', 'manual']))
    .addHelpText('after', manualHelp)
    .action(async (mode?: DaemonMode) => {
      const current = await daemonMode(context);
      if (mode === 'service' && current === 'manual' && (await daemonStatus(context)).daemon)
        throw new Error('Stop the daemon you started with dojo daemon run, then try again.');
      if (mode) await installDaemon(context, mode);
      print({ mode: mode ?? current });
    });
  daemon
    .command('run')
    .description('Run the daemon in this terminal')
    .addHelpText('after', manualHelp)
    .action(async () => {
      await refreshUnit(context).catch(() =>
        context.stderr('Dojo could not update its systemd unit.'),
      );
      await runDaemon(context);
    });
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
