import { Argument, Option, type Command } from 'commander';
import type { Account } from '../accounts/config.ts';
import { findAccount } from '../accounts/naming.ts';
import type { Context } from '../core/context.ts';
import { openDesktop } from '../open/desktop.ts';
import { openTerminal } from '../open/terminal.ts';

export function registerOpen(program: Command, context: Context): void {
  program
    .command('open <account>')
    .description('Open an account terminal or desktop app')
    .addArgument(new Argument('<target>').choices(['desktop', 'codex', 'terminal']))
    .addOption(
      new Option('--tool <tool>', 'Choose the provider for an email used by both tools').choices([
        'claude',
        'codex',
      ]),
    )
    .action(
      async (
        name: string,
        target: 'desktop' | 'terminal' | 'codex',
        options: { tool?: Account['tool'] },
      ) => {
        const tool =
          target === 'terminal' ? options.tool : target === 'desktop' ? 'claude' : 'codex';
        if (options.tool && options.tool !== tool)
          throw new Error('The selected desktop app requires a ' + tool + ' account.');
        const account = await findAccount(context, name, tool);
        if (target === 'terminal') process.exitCode = await openTerminal(context, account);
        else await openDesktop(context, account);
      },
    );
}
