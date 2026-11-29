import type { Command } from 'commander';
import type { Context } from '../core/context.ts';
import { daemonStatus } from '../daemon/control.ts';
import { pendingNotice } from '../daemon/claude-projects.ts';
import type { AccountStatus, DaemonStatus } from '../daemon/supervisor.ts';
import {
  diagnosticText,
  onHost,
  relayDiagnostic,
  sessionDiagnostic,
} from '../daemon/diagnostics.ts';
import {
  billingDetails,
  formatPercent,
  formatUsageTime,
  isOldReading,
  usageHint,
  usageSourceLabel,
} from '../usage/display.ts';
import type { UsageReading } from '../usage/reading.ts';
import { statusAll, type CombinedStatus } from '../hosts/status.ts';
import { accountArgument, accountLabel, loginCommand } from '../accounts/naming.ts';

type Quota = 'fiveHour' | 'sevenDay';
function formatUsageWindow(usage: UsageReading | undefined, key: Quota, showReset: boolean) {
  const win = usage?.[key];
  if (!win) return '';
  const reset = showReset && win.resetsAt ? ' · ' + formatUsageTime(win.resetsAt) : '';
  return formatPercent(win.percent) + (isOldReading(usage) ? ' (old)' : '') + reset;
}

export function formatUsageReading(usage: UsageReading | undefined): string {
  if (!usage) return '';
  const source = usageSourceLabel(usage.source);
  return source + ' · ' + formatUsageTime(usage.observedAt);
}

function quotaColumns(accounts: ReadonlyArray<{ usage?: UsageReading }>) {
  return (
    [
      ['5h used', 'fiveHour', true],
      ['7d used', 'sevenDay', false],
    ] as const
  ).filter(([, key]) => accounts.some((account) => account.usage?.[key]));
}

function formatSessions(counts: DaemonStatus['accounts'][number]['sessions']): string {
  return counts ? counts.live + ' live · ' + counts.waiting + ' waiting' : '—';
}

function appendDiagnostics(
  lines: string[],
  scope: string,
  account: AccountStatus,
  host?: string,
): void {
  const relay = relayDiagnostic(account.server);
  const server = diagnosticText(account.server.message);
  const sessions = sessionDiagnostic(account);
  if (relay) lines.push('  ' + scope + ' · Relay · ' + relay);
  else if (server) lines.push('  ' + scope + ' · ' + onHost(server, host));
  if (sessions) lines.push('  ' + scope + ' · Sessions · ' + sessions);
  for (const project of account.rcProjects ?? [])
    if (project.pending) lines.push('  ' + scope + ' · ' + project.folder + ' · ' + pendingNotice);
}

// Who a sign-in warning is about, for an account that may have no email yet.
function subject(account: AccountStatus): string {
  return account.email ?? (account.name === 'main' ? 'The default account' : account.name);
}

export function formatStatus(status: DaemonStatus): string[] {
  const lines = [status.host + ' · daemon ' + (status.daemon ? 'running' : 'stopped')];
  for (const tool of ['claude', 'codex']) {
    const accounts = status.accounts.filter((a) => a.tool === tool);
    if (!accounts.length) continue;
    const quotas = quotaColumns(accounts);
    const rows = [
      [
        tool.toUpperCase(),
        ...quotas.map(([label]) => label),
        'Usage reading',
        'Server',
        'Sessions',
      ],
      ...accounts.map((a) => {
        return [
          accountLabel(a),
          ...quotas.map(([, key, reset]) => formatUsageWindow(a.usage, key, reset)),
          formatUsageReading(a.usage),
          a.server.state.replaceAll('_', ' '),
          formatSessions(a.sessions),
        ];
      }),
    ];
    lines.push('', ...align(rows));
    for (const a of accounts) {
      const label = accountLabel(a);
      for (const item of billingDetails(a.tool, a.usage))
        lines.push('  ' + label + ' · ' + item.label + ' · ' + item.value);
      if (a.server.state === 'signed_out')
        lines.push('! ' + subject(a) + ' is signed out. Run ' + loginCommand(a) + '.');
      else if (a.warning) lines.push('! ' + a.warning);
      appendDiagnostics(lines, label, a);
      for (const p of a.rcProjects ?? []) if (p.warning) lines.push('! ' + p.warning);
      const hint = usageHint(
        a,
        Boolean(status.daemon),
        'Run dojo usage refresh claude ' + accountArgument(a) + '.',
      );
      if (hint) lines.push('  ' + label + ' · ' + hint);
    }
  }
  if (status.accounts.length === 0) lines.push('No accounts on this machine.');
  return lines;
}

function align(rows: string[][]): string[] {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)));
  return rows.map((row) =>
    row
      .map((column, i) => column.padEnd(widths[i]))
      .join('  ')
      .trimEnd(),
  );
}

function formatAllStatus(status: CombinedStatus): string[] {
  const lines = status.hosts.map((host) =>
    'status' in host
      ? `${host.host} · daemon ${host.status.daemon ? 'running' : 'stopped'}`
      : `${host.host} · ${host.error ?? host.state}`,
  );
  for (const tool of ['claude', 'codex']) {
    const accounts = status.accounts.filter((account) => account.tool === tool);
    if (!accounts.length) continue;
    const quotas = quotaColumns(accounts);
    lines.push(
      '',
      ...align([
        [
          tool.toUpperCase(),
          ...quotas.map(([label]) => label),
          'Usage reading',
          'Servers',
          'Sessions',
        ],
        ...accounts.map((account) => [
          accountLabel({
            name: account.servers.every((s) => s.name === 'main') ? 'main' : account.name,
            email: account.email,
          }),
          ...quotas.map(([, key, reset]) => formatUsageWindow(account.usage, key, reset)),
          formatUsageReading(account.usage),
          account.servers
            .map((entry) =>
              [
                entry.host,
                ...(entry.name === 'main' && account.servers.some((s) => s.name !== 'main')
                  ? ['default']
                  : []),
                entry.server.state.replaceAll('_', ' '),
              ].join(' · '),
            )
            .join(', '),
          formatSessions(account.sessions),
        ]),
      ]),
    );
    for (const a of accounts)
      for (const item of billingDetails(a.tool, a.usage))
        lines.push('  ' + (a.email ?? a.name) + ' · ' + item.label + ' · ' + item.value);
  }
  for (const [index, host] of status.hosts.entries()) {
    if (!('status' in host)) continue;
    const suffix = index === 0 ? '' : ' --host ' + host.host;
    for (const account of host.status.accounts) {
      const login = loginCommand(account);
      const label = accountLabel(account);
      if (account.server.state === 'signed_out')
        lines.push(`! ${host.host} · ${subject(account)} is signed out. Run ${login}${suffix}.`);
      else if (typeof account.warning === 'string')
        lines.push(`! ${host.host} · ${account.warning.replace(login, login + suffix)}`);
      const hint = usageHint(
        account,
        Boolean(host.status.daemon),
        index === 0 ? 'Run dojo usage refresh claude ' + accountArgument(account) + '.' : undefined,
      );
      if (hint) lines.push('  ' + host.host + ' · ' + label + ' · ' + hint);
      appendDiagnostics(
        lines,
        host.host + ' · ' + label,
        account,
        index === 0 ? undefined : host.host,
      );
      for (const p of account.rcProjects ?? [])
        if (p.warning) lines.push('! ' + host.host + ' · ' + p.warning);
    }
  }
  if (!status.accounts.length) lines.push('No accounts on the available machines.');
  return lines;
}

export function registerStatus(program: Command, context: Context): void {
  program
    .command('status')
    .description('Show account usage, servers and sessions')
    .option('--all', 'Include configured SSH hosts')
    .action(async (options: { all?: boolean }) => {
      if (options.all) {
        const result = await statusAll(context);
        context.stdout(context.json ? JSON.stringify(result) : formatAllStatus(result).join('\n'));
        return;
      }
      const result = await daemonStatus(context);
      context.stdout(context.json ? JSON.stringify(result) : formatStatus(result).join('\n'));
    });
  program
    .command('_usage-status-line', { hidden: true })
    .option('--forward')
    .action(async (options: { forward?: boolean }) => {
      const { captureStatusLine } = await import('../usage/hook.ts');
      await captureStatusLine(context, Boolean(options.forward));
    });
}
