import { hostOption } from './host.ts';
import { runOnHost } from '../hosts/remote.ts';
import { resolve } from 'node:path';
import { Command } from 'commander';
import { toolSchema, type Account } from '../accounts/config.ts';
import { accountLabel, findAccount, NoAccount } from '../accounts/naming.ts';
import type { Context } from '../core/context.ts';
import { daemonRequest, daemonStatus } from '../daemon/control.ts';
import { startInstalledDaemon } from '../daemon/install.ts';
import { readLocalSessions } from '../sessions/read.ts';

// The accounts a session list filter picks: the matching account of each tool.
async function pickAccounts(context: Context, query: string): Promise<Account[]> {
  const found: Account[] = [];
  for (const tool of toolSchema.options) {
    try {
      found.push(await findAccount(context, query, tool));
    } catch (error) {
      if (!(error instanceof NoAccount)) throw error;
    }
  }
  if (!found.length) throw new NoAccount(`No account matches ${query}.`);
  return found;
}

export function registerSession(program: Command, context: Context): void {
  const group = program.command('session').description('Manage local sessions');
  group
    .command('list')
    .option('--account <email>', 'Show sessions for this account')
    .addOption(hostOption())
    .action(async (opts: { account?: string; host?: string }) => {
      if (opts.host) {
        process.exitCode = await runOnHost(context, opts.host, [
          'session',
          'list',
          ...(opts.account ? ['--account', opts.account] : []),
        ]);
        return;
      }
      const picked = opts.account ? await pickAccounts(context, opts.account) : undefined;
      const wanted = (row: { tool: string; account?: string }) =>
        !picked || picked.some((a) => a.tool === row.tool && a.name === row.account);
      const report = await readLocalSessions(context);
      const live = report.live.filter(wanted);
      const recent = report.recent.filter(wanted);
      const unavailable = report.unavailable.filter(wanted);
      if (context.json) {
        context.stdout(JSON.stringify({ ...report, live, recent, unavailable }));
        return;
      }
      const { accounts } = await daemonStatus(context);
      const label = (row: { tool: string; account?: string }) => {
        const account = accounts.find((a) => a.tool === row.tool && a.name === row.account);
        if (!account) return row.account ?? '';
        return account.email || account.name !== 'main' ? accountLabel(account) : 'default';
      };
      for (const r of live)
        context.stdout([r.tool, label(r), r.id, r.status, r.remoteName ?? r.name].join('\t'));
      for (const r of recent)
        context.stdout([r.tool, label(r), r.id, 'recent', r.title].join('\t'));
      for (const row of unavailable)
        context.stdout(
          [row.tool, label(row), 'unavailable', ...(row.reason ? [row.reason] : [])].join('\t'),
        );
      if (!live.length && !recent.length && !unavailable.length) context.stdout('No sessions.');
    });
  for (const action of ['resume', 'continue', 'close'] as const) {
    const cmd = group.command(action + ' <id>').addOption(hostOption());
    if (action === 'continue')
      cmd.requiredOption('--account <email>', 'Destination Claude account');
    else cmd.option('--account <email>', 'Claude account', 'main');
    if (action === 'resume') cmd.option('--folder <path>', 'Working folder');
    cmd.action(async (value: string, opts: { account: string; folder?: string; host?: string }) => {
      if (opts.host) {
        process.exitCode = await runOnHost(context, opts.host, [
          'session',
          action,
          '--account',
          opts.account,
          ...(opts.folder ? ['--folder', opts.folder] : []),
          '--',
          value,
        ]);
        return;
      }
      const { name: account } = await findAccount(context, opts.account, 'claude');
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
