import type { Command } from 'commander';
import { findAccount } from '../accounts/naming.ts';
import type { Context } from '../core/context.ts';
import { daemonRequest } from '../daemon/control.ts';
import type { NativeUsageResult } from '../usage/native-claude.ts';

export function registerUsage(program: Command, context: Context): void {
  program
    .command('usage')
    .description('Read provider account usage')
    .command('refresh <provider> <account>')
    .description('Refresh a signed-in Claude account through its native read-only usage report')
    .option('--background', 'Return while the provider check runs')
    .action(async (provider: string, name: string, opts: { background?: boolean }) => {
      if (provider !== 'claude') throw new Error('Native usage refresh is available for Claude.');
      const { name: account } = await findAccount(context, name, 'claude');
      if (!context.json && !opts.background && process.stderr.isTTY)
        context.stderr('Checking native Claude usage…');
      let result: NativeUsageResult;
      try {
        result = (await daemonRequest(context, 'usage/refresh', {
          tool: 'claude',
          name: account,
          background: !!opts.background,
        })) as NativeUsageResult;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ECONNREFUSED')
          throw new Error('Start the local Dojo daemon to refresh the registered account.');
        throw error;
      }
      const reported = ['updated', 'empty', 'checking', 'unreported'].includes(result.state);
      if (context.json) context.stdout(JSON.stringify(result));
      else if (reported) context.stdout(result.message);
      else throw new Error(result.message);
      if (!reported) process.exitCode = 1;
    });
}
