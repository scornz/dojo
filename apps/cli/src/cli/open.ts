import { Argument, Option, type Command } from 'commander';
import type { Account } from '../accounts/config.ts';
import { findAccount } from '../accounts/naming.ts';
import type { Context } from '../core/context.ts';
import { openDesktop } from '../open/desktop.ts';
import { openTerminal, runAs } from '../open/terminal.ts';
import { runOnHost } from '../hosts/remote.ts';
import { hostOption } from './host.ts';

const toolOption = () =>
  new Option('--tool <tool>', 'Choose the provider for an email used by both tools').choices([
    'claude',
    'codex',
  ]);

export function registerOpen(program: Command, context: Context): void {
  program
    .command('open <account>')
    .description('Open an account terminal or desktop app')
    .addArgument(new Argument('<target>').choices(['desktop', 'codex', 'terminal']))
    .addOption(toolOption())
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
  program
    .command('exec <account> <command...>')
    .description('Run one command as an account, such as claude mcp add')
    .addHelpText('after', '\nPut -- before the command, as in dojo exec work -- claude mcp list')
    .addOption(toolOption())
    .addOption(hostOption())
    .action(
      async (name: string, argv: string[], options: { tool?: Account['tool']; host?: string }) => {
        if (options.host) {
          process.exitCode = await runOnHost(context, options.host, [
            'exec',
            ...(options.tool ? ['--tool', options.tool] : []),
            '--',
            name,
            ...argv,
          ]);
          return;
        }
        process.exitCode = await runAs(
          context,
          await findAccount(context, name, options.tool),
          argv,
        );
      },
    );
}
