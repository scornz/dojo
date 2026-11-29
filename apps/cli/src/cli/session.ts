import { hostOption } from './host.ts';
import { runOnHost } from '../hosts/remote.ts';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { accountNameSchema } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { daemonRequest } from '../daemon/control.ts';
import { startInstalledDaemon } from '../daemon/install.ts';
import { readLocalSessions } from '../sessions/read.ts';

export function registerSession(program: Command, context: Context): void {
  const group = program.command('session').description('Manage local sessions');
  group
    .command('list')
    .option('--account <name>', 'Show sessions for this account')
    .addOption(hostOption())
    .action(async (opts: { account?: string; host?: string }) => {
      if (opts.account) accountNameSchema.parse(opts.account);
      if (opts.host) {
        process.exitCode = await runOnHost(context, opts.host, [
          'session',
          'list',
          ...(opts.account ? ['--account', opts.account] : []),
        ]);
        return;
      }
      const report = await readLocalSessions(context);
      const live = report.live.filter((row) => !opts.account || row.account === opts.account);
      const recent = report.recent.filter((row) => !opts.account || row.account === opts.account);
      const unavailable = report.unavailable.filter(
        (row) => !opts.account || row.account === opts.account,
      );
      if (context.json) {
        context.stdout(JSON.stringify({ ...report, live, recent, unavailable }));
        return;
      }
      for (const r of live)
        context.stdout([r.tool, r.account, r.id, r.status, r.remoteName ?? r.name].join('\t'));
      for (const r of recent)
        context.stdout([r.tool, r.account ?? '', r.id, 'recent', r.title].join('\t'));
      for (const row of unavailable)
        context.stdout(
          [row.tool, row.account, 'unavailable', ...(row.reason ? [row.reason] : [])].join('\t'),
        );
      if (!live.length && !recent.length && !unavailable.length) context.stdout('No sessions.');
    });
  for (const action of ['resume', 'continue', 'close'] as const) {
    const cmd = group.command(action + ' <id>').addOption(hostOption());
    if (action === 'continue') cmd.requiredOption('--account <name>', 'Destination Claude account');
    else cmd.option('--account <name>', 'Claude account', 'main');
    if (action === 'resume') cmd.option('--folder <path>', 'Working folder');
    cmd.action(async (value: string, opts: { account: string; folder?: string; host?: string }) => {
      const account = accountNameSchema.parse(opts.account);
      if (opts.host) {
        process.exitCode = await runOnHost(context, opts.host, [
          'session',
          action,
          '--account',
          account,
          ...(opts.folder ? ['--folder', opts.folder] : []),
          '--',
          value,
        ]);
        return;
      }
      const folder =
        opts.folder && !opts.folder.startsWith('~') ? resolve(opts.folder) : opts.folder;
      await startInstalledDaemon(context);
      const response = await daemonRequest(context, `sessions/${action}`, {
        account,
        value,
        folder,
      });
      context.stdout(JSON.stringify(response, undefined, context.json ? undefined : 2));
    });
  }
}
