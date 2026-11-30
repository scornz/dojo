import type { Command } from 'commander';
import type { Context } from '../core/context.ts';
import { addAccount, loginAccount, parseTool, removeAccount } from '../accounts/change.ts';
import { runOnHost } from '../hosts/remote.ts';
import { hostOption } from './host.ts';

type Options = { host?: string; pair?: boolean; yes?: boolean };

export function registerAccountCommands(program: Command, context: Context): void {
  program
    .command('add [tool]')
    .description('Add a Claude or Codex account and sign in')
    .addOption(hostOption())
    .option('--no-pair', 'Finish sign-in without optional Codex device pairing')
    .action(async (name: string | undefined, options: Options) => {
      const tool = parseTool('add', name);
      if (options.host) {
        process.exitCode = await runOnHost(context, options.host, [
          'add',
          tool,
          ...(options.pair === false ? ['--no-pair'] : []),
        ]);
        return;
      }
      await addAccount(context, tool, options.pair !== false);
    });
  program
    .command('login [tool] [account]')
    .description('Sign an account in again: the default one, or one named by its email')
    .addOption(hostOption())
    .option('--yes', 'Make a different email the default account without asking')
    .option('--no-pair', 'Finish sign-in without optional Codex device pairing')
    .action(async (name: string | undefined, account: string | undefined, options: Options) => {
      const tool = parseTool('login', name);
      if (options.host) {
        process.exitCode = await runOnHost(context, options.host, [
          'login',
          tool,
          ...(options.yes ? ['--yes'] : []),
          ...(options.pair === false ? ['--no-pair'] : []),
          ...(account === undefined ? [] : ['--', account]),
        ]);
        return;
      }
      await loginAccount(context, tool, account, options);
    });
  program
    .command('remove <tool> <account>')
    .description('Remove an account from this machine')
    .addHelpText(
      'after',
      '\nRemoving the default account only stops dojo tracking it. The CLI stays signed in.',
    )
    .action(async (name: string, account: string) =>
      removeAccount(context, parseTool('remove', name), account),
    );
}
