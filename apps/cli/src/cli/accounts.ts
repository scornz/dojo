import type { Command } from 'commander';
import type { Context } from '../core/context.ts';
import { changeAccount } from '../accounts/change.ts';
import { accountNameSchema, toolSchema } from '../accounts/config.ts';
import { runOnHost } from '../hosts/remote.ts';
import { hostOption } from './host.ts';

export function registerAccountCommands(program: Command, context: Context): void {
  for (const [action, description] of [
    ['add', 'Add a Claude or Codex login'],
    ['login', 'Sign an existing account in again'],
    ['remove', 'Remove a named account from this machine'],
  ] as const) {
    const command = program.command(action + ' <tool> <name>').description(description);
    if (action !== 'remove')
      command
        .addOption(hostOption())
        .option('--no-pair', 'Skip the optional device pairing and Remote Control questions');
    command.action(
      async (tool: string, name: string, options: { host?: string; pair?: boolean }) => {
        if (action !== 'remove' && options.host) {
          const selected = [toolSchema.parse(tool), accountNameSchema.parse(name)];
          process.exitCode = await runOnHost(context, options.host, [
            action,
            ...selected,
            ...(options.pair === false ? ['--no-pair'] : []),
          ]);
          return;
        }
        await changeAccount(context, action, tool, name, options.pair !== false);
      },
    );
  }
}
