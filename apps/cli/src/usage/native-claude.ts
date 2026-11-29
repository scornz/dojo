import { randomUUID } from 'node:crypto';
import { checkProfileRoot, ensureLaunchDirectory } from '../accounts/layout.ts';
import { join } from 'node:path';
import { z } from 'zod';
import { accountEnv, accountPaths, type Account } from '../accounts/config.ts';
import { readClaudeLogin } from '../accounts/identity.ts';
import type { Context } from '../core/context.ts';
import { readJson } from '../core/files.ts';
import type { RunningProcess } from '../core/runner.ts';
import { formatUsageTime } from './display.ts';
import { claudeNativeReading, type UsageReading } from './reading.ts';

export type NativeUsageState =
  | 'updated'
  | 'empty'
  | 'checking'
  | 'unreported'
  | 'unsupported'
  | 'unavailable'
  | 'busy';
type NativeOutcome = { state: NativeUsageState; message: string };
export type NativeUsageResult = NativeOutcome & { previous?: NativeOutcome };
const unavailable: NativeUsageResult = {
  state: 'unavailable',
  message: 'Claude’s native usage report is unavailable. Check Settings → Usage.',
};
const minimum = [2, 1, 330];
const unsupported = (found?: string): NativeUsageResult => ({
  state: 'unsupported',
  message:
    'Dojo needs Claude Code ' +
    minimum.join('.') +
    ' or later to read usage. Found ' +
    (found ?? 'no version') +
    '.',
});
const noReport: NativeUsageResult = {
  state: 'unreported',
  message: 'Claude returned no usage numbers.',
};
// Retry minutes after each reply without numbers in a row.
const retryMinutes = [5, 10, 20, 30];

function reportedUsage(raw: unknown, now?: Date): UsageReading | NativeOutcome {
  if (!raw || typeof raw !== 'object') return unavailable;
  if ('rate_limits_available' in raw && raw.rate_limits_available === false)
    return {
      state: 'unreported',
      message: 'Claude can’t read plan usage for this login yet. See Settings → Usage.',
    };
  if (!('rate_limits' in raw || 'rate_limits_available' in raw || 'session' in raw))
    return unavailable;
  return claudeNativeReading(raw, now) ?? noReport;
}

const savedCopy = z.object({
  oauthAccount: z.object({ accountUuid: z.string() }),
  cachedUsageUtilization: z.object({
    accountUuid: z.string(),
    fetchedAtMs: z.number(),
    utilization: z.record(z.string(), z.unknown()),
  }),
});

// When Claude cannot reach its usage service, it answers with its saved copy of the numbers, up to
// an hour old, and the reply does not say so. The copy in .claude.json records when it was fetched.
async function savedCopyTime(context: Context, account: Account, reply: unknown) {
  const home = account.name === 'main' ? context.paths.home : accountPaths(context, account).config;
  const saved = savedCopy.safeParse(await readJson(join(home, '.claude.json')).catch(() => null));
  const rates = (reply as { rate_limits?: Record<string, unknown> } | null)?.rate_limits;
  if (!saved.success || !rates || !(rates.five_hour ?? rates.seven_day)) return;
  const { oauthAccount, cachedUsageUtilization: copy } = saved.data;
  const same = (key: string) =>
    JSON.stringify(rates[key]) === JSON.stringify(copy.utilization[key]);
  if (
    copy.accountUuid === oauthAccount.accountUuid &&
    copy.fetchedAtMs <= Date.now() &&
    same('five_hour') &&
    same('seven_day')
  )
    return new Date(copy.fetchedAtMs);
}

async function nativeReport(
  context: Context,
  account: Account,
): Promise<UsageReading | NativeUsageResult> {
  await checkProfileRoot(context, account, { owned: true });
  const dir = join(context.paths.config, 'daemon', 'usage-query');
  for (const path of [context.paths.config, join(context.paths.config, 'daemon'), dir])
    await ensureLaunchDirectory(path);
  // CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC would stop Claude from asking for usage at all.
  const env = {
    ...accountEnv(context, account),
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
  };
  const options = { cwd: dir, env, signal: context.signal };
  const version = await context.runner.spawn(['claude', '--version'], {
    ...options,
    timeoutMs: 3000,
  });
  const match = /^(\d+)\.(\d+)\.(\d+) \(Claude Code\)$/.exec(version.stdout.trim());
  const found = version.code === 0 && match ? match.slice(1).map(Number) : undefined;
  if (!found || (found[0] - minimum[0] || found[1] - minimum[1] || found[2] - minimum[2]) < 0)
    return unsupported(found?.join('.'));
  const expected = account.email?.toLowerCase();
  if (!expected || (await readClaudeLogin(context, account, dir)).email !== expected)
    return unavailable;
  const id = randomUUID();
  let result: UsageReading | NativeUsageResult | undefined,
    reply: unknown,
    size = 0,
    child: RunningProcess,
    grace: ReturnType<typeof setTimeout> | undefined;
  // Only a native control request is sent. No user message or positional prompt can reach a model.
  child = context.runner.start(
    [
      'claude',
      '--safe-mode',
      '--print',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--no-session-persistence',
      '--strict-mcp-config',
      '--tools',
      '',
      '--setting-sources',
      '',
    ],
    {
      ...options,
      timeoutMs: 30_000,
      onData(chunk) {
        size += Buffer.byteLength(chunk);
        if (size > 512 * 1024) child.kill('SIGKILL');
      },
      onLine(line, stream) {
        if (result || stream !== 'stdout' || size > 512 * 1024) return;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          return;
        }
        if (event?.type !== 'control_response' || event.response?.request_id !== id) return;
        const raw = event.response.response;
        if (event.response.subtype === 'success') result = reportedUsage((reply = raw));
        else
          result =
            typeof event.response.error === 'string' &&
            /not supported|unknown control/i.test(event.response.error)
              ? unsupported(found.join('.'))
              : unavailable;
        child.stdin?.end();
        grace = setTimeout(() => child.kill('SIGTERM'), 500);
      },
    },
  );
  child.stdin?.write(
    JSON.stringify({
      type: 'control_request',
      request_id: id,
      request: { subtype: 'get_usage', skip_behaviors: true, detached: true },
    }) + '\n',
  );
  try {
    await child.completion;
  } finally {
    clearTimeout(grace);
  }
  context.signal.throwIfAborted();
  if (!result || size > 512 * 1024) return unavailable;
  if ('state' in result && result.state !== 'unreported') return result;
  await checkProfileRoot(context, account, { owned: true });
  if ((await readClaudeLogin(context, account, dir)).email !== expected) return unavailable;
  const savedAt = 'state' in result ? undefined : await savedCopyTime(context, account, reply);
  return savedAt ? reportedUsage(reply, savedAt) : result;
}

export class ClaudeUsageMonitor {
  private active?: { key: string; cancel: AbortController; promise: Promise<NativeUsageResult> };
  private readonly last = new Map<
    string,
    { at: number; result: NativeOutcome; pendingCount: number }
  >();
  cancel(account?: Account) {
    if (account)
      for (const key of this.last.keys())
        if (key.startsWith(account.name + '\0')) this.last.delete(key);
    if (this.active && (!account || this.active.key.startsWith(account.name + '\0'))) {
      this.active.cancel.abort();
      return this.active.promise;
    }
  }
  status(account: Account): NativeUsageResult | undefined {
    const key = account.name + '\0' + account.email?.toLowerCase();
    const previous = this.last.get(key)?.result;
    return this.active?.key === key
      ? { state: 'checking', message: 'Checking Claude usage…', ...(previous && { previous }) }
      : previous;
  }
  poll(
    context: Context,
    account: Account,
    manual: boolean,
    save: (reading: UsageReading, signal: AbortSignal) => Promise<boolean>,
  ): Promise<NativeUsageResult> {
    const key = account.name + '\0' + account.email?.toLowerCase();
    if (this.active)
      return this.active.key === key
        ? this.active.promise
        : Promise.resolve({
            state: 'busy',
            message: 'Another Claude account is refreshing. Try again shortly.',
          });
    const last = this.last.get(key);
    // An old Claude Code fails at the local version check, so check again each minute.
    const interval = manual
      ? 30_000
      : last?.result.state === 'unsupported'
        ? 60_000
        : (last?.pendingCount ? retryMinutes[last.pendingCount - 1]! : 5) * 60_000;
    if (last && Date.now() - last.at < interval) return Promise.resolve(last.result);
    const cancel = new AbortController();
    const signal = AbortSignal.any([context.signal, cancel.signal, AbortSignal.timeout(40_000)]);
    const promise = (async (): Promise<NativeUsageResult> => {
      let status: NativeUsageResult;
      try {
        const report = await nativeReport({ ...context, signal }, account);
        signal.throwIfAborted();
        if ('state' in report) status = report;
        else {
          let abort = () => {};
          const expired = new Promise<boolean>((resolve) => {
            abort = () => resolve(false);
            signal.addEventListener('abort', abort, { once: true });
          });
          try {
            const accepted = await Promise.race([save(report, signal), expired]);
            status = !accepted
              ? unavailable
              : report.source === 'claude-usage-report' &&
                  report.reportedMeterCount === 0 &&
                  !report.personalUsageCredits
                ? { state: 'empty', message: 'Claude reported no quota windows.' }
                : {
                    state: 'updated',
                    message:
                      Date.now() - Date.parse(report.observedAt) > 60_000
                        ? 'Claude returned its saved usage from ' +
                          formatUsageTime(report.observedAt) +
                          '.'
                        : 'Claude usage refreshed.',
                  };
          } finally {
            signal.removeEventListener('abort', abort);
          }
        }
      } catch {
        status = unavailable;
      }
      const pendingCount =
        status.state === 'unreported' || status.state === 'empty'
          ? Math.min(retryMinutes.length, (last?.pendingCount ?? 0) + 1)
          : 0;
      if (status.state === 'unreported')
        status = {
          ...status,
          message: status.message + ' Retrying in ' + retryMinutes[pendingCount - 1] + ' min.',
        };
      if (!cancel.signal.aborted && !context.signal.aborted)
        this.last.set(key, { at: Date.now(), result: status, pendingCount });
      return status;
    })().finally(() => {
      if (this.active?.key === key) this.active = undefined;
    });
    this.active = { key, cancel, promise };
    return promise;
  }
}
