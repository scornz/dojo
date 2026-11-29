import { Option, type Command } from 'commander';
import type { Context } from '../core/context.ts';
import { addHost, removeHost, sshAlias } from '../hosts/remote.ts';

export function hostOption(): Option {
  return new Option('--host <ssh-host>', 'Run on this SSH host').argParser(sshAlias);
}

export function registerHost(program: Command, context: Context): void {
  const host = program.command('host').description('Manage machines reachable by SSH');
  host
    .command('add <ssh-host>')
    .option('--from-dir <directory>', 'Install a verified local release bundle with no download')
    .addOption(new Option('--expected-host <observation>').hideHelp())
    .option('--replace-legacy', 'Intentionally replace a recognized earlier Dojo installation')
    .option('--connect-only', 'Register a compatible running host without changing it')
    .option('--start', 'Start an existing compatible daemon and register the host')
    .option('--install', 'Install or update Dojo on the selected host and register it')
    .description('Connect to a running Dojo host or set it up over SSH')
    .action(
      async (
        name: string,
        options: {
          replaceLegacy?: boolean;
          expectedHost?: string;
          fromDir?: string;
          connectOnly?: boolean;
          start?: boolean;
          install?: boolean;
        },
      ) => {
        if (
          [
            options.connectOnly,
            options.start,
            options.install || options.fromDir !== undefined,
          ].filter(Boolean).length > 1
        )
          throw new Error('Choose one of --connect-only, --start or --install.');
        await addHost(
          context,
          name,
          options.fromDir,
          options.connectOnly
            ? 'connect'
            : options.start
              ? 'start'
              : options.install || options.fromDir !== undefined
                ? 'install'
                : 'auto',
          options.expectedHost,
          options.replaceLegacy,
        );
        context.stdout(context.json ? JSON.stringify({ host: name }) : `Added ${name}.`);
      },
    );
  host
    .command('remove <ssh-host>')
    .description('Forget an SSH host')
    .action(async (name: string) => {
      await removeHost(context, name);
      context.stdout(context.json ? JSON.stringify({ host: name }) : `Removed ${name}.`);
    });
}
