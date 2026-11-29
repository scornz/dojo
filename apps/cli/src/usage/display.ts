import type { Tool } from '../accounts/config.ts';
import type { AccountStatus } from '../daemon/supervisor.ts';
import type { UsageReading } from './reading.ts';

const currencies = new Set(Intl.supportedValuesOf('currency'));
const amountFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const percentFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const timeFormat = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

export function usageSourceLabel(source: UsageReading['source']): string {
  return {
    'claude-status-line': 'Status line',
    'claude-usage-report': 'Claude /usage',
    'codex-app-server': 'App server',
  }[source];
}

// Usage can move quickly, so a reading older than this is shown as old.
const currentForMs = 15 * 60_000;
export function isOldReading(reading: UsageReading, now = Date.now()): boolean {
  return now - Date.parse(reading.observedAt) > currentForMs;
}

export function formatUsageTime(value: string | number): string {
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) ? timeFormat.format(instant) : '—';
}

export function formatPercent(value: number): string {
  if (value === 0) return '0%';
  if (value > 0 && value < 0.05) return '<0.1%';
  if (value >= 99.95 && value < 100) return '>99.9%';
  if (value > 100 && value < 100.05) return '>100%';
  return percentFormat.format(value) + '%';
}

function formatAmount(value: number | string, prefix = ''): string {
  const numeric = Number(value);
  if (numeric === 0) return prefix + '0';
  if (numeric > 0 && numeric < 0.005) return '<' + prefix + '0.01';
  return prefix + amountFormat.format(numeric);
}

export function hasEmptyQuotaInventory(reading?: UsageReading): boolean {
  return (
    reading?.source === 'claude-usage-report' &&
    reading.reportedMeterCount === 0 &&
    !reading.fiveHour &&
    !reading.sevenDay
  );
}

export function usageHint(
  account: AccountStatus,
  daemonRunning: boolean,
  localClaudeAction?: string,
): string | undefined {
  if (
    !daemonRunning ||
    account.auth !== 'signed_in' ||
    account.changePending ||
    ['signed_out', 'identity_mismatch', 'stopped'].includes(account.server.state)
  )
    return;
  if (account.usage)
    return hasEmptyQuotaInventory(account.usage) ? 'Claude reported no quota windows.' : undefined;
  if (account.tool === 'codex') {
    if (account.server.state === 'unavailable' && account.server.message) return;
    return 'No Codex usage reading yet. Check status again.';
  }
  const collection = account.usageCollection;
  const latest = collection?.native;
  const native = latest?.state === 'checking' ? latest.previous : latest;
  const marked = native && ['empty', 'unsupported', 'unreported'].includes(native.state);
  const hint =
    (marked && native.message) ||
    (collection &&
      !['current', 'waiting', 'stale'].includes(collection.state) &&
      collection.message);
  if (typeof hint === 'string') {
    const message = hint.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim();
    if (message) return message;
  }
  return localClaudeAction ?? 'No Dojo reading. See Claude Settings → Usage.';
}

export function billingDetails(
  tool: Tool,
  reading?: UsageReading,
): { label: string; value: string }[] {
  const details: { label: string; value: string }[] = [];
  if (tool === 'claude') {
    const claude = reading?.source !== 'codex-app-server' ? reading : undefined;
    const spend = claude?.gatewaySpendLimit;
    if (spend) {
      const figures = [];
      if (spend.estimatedUsed !== null)
        figures.push(formatAmount(spend.estimatedUsed, '$') + ' estimated used');
      if (spend.limit !== null) figures.push(formatAmount(spend.limit, '$') + ' cap');
      if (spend.usedPercent !== null) figures.push(formatPercent(spend.usedPercent) + ' used');
      if (spend.period) figures.push(spend.period);
      if (figures.length)
        details.push({ label: 'Gateway spend (USD)', value: figures.join(' · ') });
      if (spend.resetsAt)
        details.push({ label: 'Gateway reset', value: formatUsageTime(spend.resetsAt) });
      if (
        spend.observedAt &&
        (spend.observedAt !== claude?.observedAt || claude?.source !== 'claude-status-line')
      )
        details.push({
          label: 'Gateway reading',
          value: 'Status line · ' + formatUsageTime(spend.observedAt),
        });
    }
    const personal = claude?.personalUsageCredits;
    if (personal) {
      const { currency, usedMinor, monthlyLimitMinor, enabled } = personal;
      const amounts: string[] = [];
      if (currency && currencies.has(currency)) {
        const digits = new Intl.NumberFormat(undefined, {
          style: 'currency',
          currency,
        }).resolvedOptions().maximumFractionDigits;
        if (digits !== undefined) {
          const scale = 10 ** digits;
          if (usedMinor != null) amounts.push(formatAmount(usedMinor / scale) + ' used');
          if (monthlyLimitMinor != null)
            amounts.push(formatAmount(monthlyLimitMinor / scale) + ' monthly limit');
        }
      }
      const activity = amounts.join(' / ');
      const state = enabled ? 'Enabled' : 'Disabled';
      details.push({
        label: 'Personal usage credits' + (activity ? ' (' + currency + ')' : ''),
        value: activity ? activity + (enabled ? '' : ' · ' + state) : state,
      });
      if (
        personal.observedAt &&
        (personal.observedAt !== claude?.observedAt || claude?.source !== 'claude-usage-report')
      )
        details.push({
          label: 'Personal credit reading',
          value: 'Claude /usage · ' + formatUsageTime(personal.observedAt),
        });
    }
    return details;
  }

  const codex = reading?.source === 'codex-app-server' ? reading : undefined;
  if (codex?.workspaceName) details.push({ label: 'Workspace', value: codex.workspaceName });
  const credits = codex?.workspaceCredits;
  if (credits) {
    const value = credits.unlimited
      ? 'Unlimited'
      : credits.balance !== null
        ? formatAmount(credits.balance) + ' credits' + (credits.hasCredits ? '' : ' · unavailable')
        : credits.hasCredits
          ? 'Available'
          : 'Unavailable';
    details.push({ label: 'Workspace credits', value });
  }
  const monthly = codex?.individualCreditLimit;
  if (monthly) {
    const used = monthly.used === null ? '' : formatAmount(monthly.used) + ' used';
    const limit = monthly.limit === null ? '' : formatAmount(monthly.limit) + ' limit';
    const remaining =
      monthly.remainingPercent === null
        ? ''
        : formatPercent(monthly.remainingPercent) + ' remaining';
    const figures = [[used, limit].filter(Boolean).join(' / '), remaining].filter(Boolean);
    if (figures.length)
      details.push({ label: 'Individual monthly credits', value: figures.join(' · ') });
    if (monthly.resetsAt)
      details.push({ label: 'Monthly credit reset', value: formatUsageTime(monthly.resetsAt) });
  }
  if (codex?.spendControlReached) details.push({ label: 'Spend control', value: 'Reached' });
  if (codex?.availableResets !== undefined)
    details.push({
      label: 'Available rate-limit resets',
      value: formatAmount(codex.availableResets),
    });
  return details;
}
