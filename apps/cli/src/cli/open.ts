import { Argument, Option, type Command } from 'commander';
import { accountNameSchema, readConfig, type Account } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { openDesktop } from '../open/desktop.ts';
import { openTerminal } from '../open/terminal.ts';

async function resolveAccount(
  context: Context,
  name: string,
  tool?: Account['tool'],
): Promise<Account> {
  accountNameSchema.parse(name);
  const { accounts } = await readConfig(context);
  const matches = accounts.filter(
    (account) => account.name === name && (!tool || account.tool === tool),
  );
  if (!matches.length) throw new Error(`No account named ${name}${tool ? ` for ${tool}` : ''}.`);
  if (matches.length > 1)
    throw new Error(`${name} exists for Claude and Codex. Choose --tool claude or --tool codex.`);
  return matches[0];
}

export function registerOpen(program: Command, context: Context): void {
  program
    .command('open <account>')
    .description('Open an account terminal or desktop app')
    .addArgument(new Argument('<target>').choices(['desktop', 'codex', 'terminal']))
    .addOption(
      new Option('--tool <tool>', 'Choose the provider for a name used by both tools').choices([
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
        const account = await resolveAccount(context, name, tool);
        if (target === 'terminal') process.exitCode = await openTerminal(context, account);
        else await openDesktop(context, account);
      },
    );
}
