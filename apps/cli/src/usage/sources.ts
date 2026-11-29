import { dirname, join } from 'node:path';
import { acquireLock } from '../core/lock.ts';
import { z } from 'zod';
import type { Context } from '../core/context.ts';
import { readJson, writeJson } from '../core/files.ts';
import { accountPaths, type Account } from '../accounts/config.ts';
import { accountCodexSocket } from '../daemon/codex-socket.ts';
import { AppServer } from '../daemon/appserver.ts';
import {
  codexReading,
  currentReading,
  readingSchema,
  workspaceNameSchema,
  timeWindowsOnly,
  type UsageReading,
} from './reading.ts';

const saved = z.object({ email: z.string(), usage: readingSchema });
const cachePath = (c: Context, a: Account, native = false) =>
  join(dirname(accountPaths(c, a).desktop), native ? 'native-usage.json' : 'usage.json');

export async function savedUsage(
  c: Context,
  account: Account,
  native = false,
): Promise<UsageReading | undefined> {
  if (!account.email) return;
  const result = saved.safeParse(await readJson(cachePath(c, account, native)));
  if (!result.success || result.data.email !== account.email.toLowerCase()) return;
  const reading = result.data.usage;
  if (
    reading.source ===
    (account.tool === 'claude'
      ? native
        ? 'claude-usage-report'
        : 'claude-status-line'
      : 'codex-app-server')
  ) {
    return reading;
  }
}

export function retainNativeMeasurements(
  previous: UsageReading | undefined,
  incoming: UsageReading,
): UsageReading {
  const old = previous && currentReading(previous);
  if (old?.source !== 'claude-usage-report' || incoming.source !== 'claude-usage-report')
    return incoming;
  const missingInventory =
    !incoming.fiveHour && !incoming.sevenDay && incoming.reportedMeterCount !== 0;
  const windows =
    missingInventory && (old.fiveHour || old.sevenDay || old.reportedMeterCount === 0)
      ? old
      : incoming;
  const credits =
    incoming.personalUsageCredits ??
    (old.personalUsageCredits && {
      ...old.personalUsageCredits,
      observedAt: old.personalUsageCredits.observedAt ?? old.observedAt,
    });
  return { ...windows, ...(credits && { personalUsageCredits: credits }) };
}

export function combineClaudeUsage(
  terminal?: UsageReading,
  report?: UsageReading,
): UsageReading | undefined {
  const line = terminal && currentReading(terminal),
    native = report && currentReading(report);
  if (!native || native.source !== 'claude-usage-report') return line;
  if (!line || line.source !== 'claude-status-line') return native;
  const nativeWindows = !!native.fiveHour || !!native.sevenDay || native.reportedMeterCount === 0;
  const lineWindows = !!line.fiveHour || !!line.sevenDay;
  const selected =
    nativeWindows && (!lineWindows || native.observedAt >= line.observedAt) ? native : line;
  return {
    ...selected,
    ...(line.gatewaySpendLimit && {
      gatewaySpendLimit: {
        ...line.gatewaySpendLimit,
        ...(selected === native && { observedAt: line.observedAt }),
      },
    }),
    ...(native.personalUsageCredits && { personalUsageCredits: native.personalUsageCredits }),
  };
}

export async function cachedUsage(c: Context, account: Account): Promise<UsageReading | undefined> {
  const reading = await savedUsage(c, account);
  return reading && currentReading(reading);
}

export async function saveUsage(
  c: Context,
  account: Account,
  usage: UsageReading,
): Promise<boolean> {
  if (!account.email) return false;
  const path = cachePath(c, account, usage.source === 'claude-usage-report');
  const release = await acquireLock(path + '.lock');
  if (!release) return false;
  try {
    const previous = saved.safeParse(await readJson(path));
    if (
      previous.success &&
      previous.data.email === account.email.toLowerCase() &&
      previous.data.usage.observedAt > usage.observedAt
    )
      return false;
    c.signal.throwIfAborted();
    await writeJson(path, { email: account.email.toLowerCase(), usage }, c.signal);
    return true;
  } finally {
    await release();
  }
}

export class UsagePoller {
  private readonly next = new Map<string, { at: number; usage?: UsageReading }>();
  async read(c: Context, account: Account): Promise<UsageReading | undefined> {
    if (!account.email) return;
    const cached = await cachedUsage(c, account);
    if (account.tool === 'claude') return cached;
    const key = account.name + '/' + account.email.toLowerCase();
    const previous = this.next.get(key);
    if (previous && Date.now() < previous.at) {
      return previous.usage && cached?.observedAt === previous.usage.observedAt
        ? currentReading(previous.usage)
        : undefined;
    }
    // The email alone cannot bind a saved balance to the currently selected workspace.
    let fallback = timeWindowsOnly(cached);
    let client: AppServer | undefined;
    try {
      client = await AppServer.connect(await accountCodexSocket(c, account), c.version, {
        signal: c.signal,
        timeoutMs: 4000,
      });
      const current = z
        .object({
          account: z.object({
            type: z.literal('chatgpt'),
            email: z.string(),
            workspaceName: z.unknown().optional(),
          }),
        })
        .safeParse(await client.request('account/read', { refreshToken: false }));
      if (
        !current.success ||
        current.data.account.email.toLowerCase() !== account.email.toLowerCase()
      )
        return;
      // A newly started control socket may not answer yet. Throttle only after confirming its account.
      const workspaceName = workspaceNameSchema.safeParse(current.data.account.workspaceName).data;
      if (workspaceName && cached?.source === 'codex-app-server' && cached.workspaceName) {
        fallback = cached.workspaceName === workspaceName ? cached : undefined;
      }
      const next = { at: Date.now() + 2 * 60_000, usage: fallback };
      this.next.set(key, next);
      const usage = codexReading(
        await client.request('account/rateLimits/read'),
        new Date(),
        workspaceName,
      );
      if (!usage) return fallback;
      if (await saveUsage(c, account, usage)) next.usage = usage;
      else this.next.delete(key);
      return usage;
    } catch {
      c.signal.throwIfAborted();
      return fallback;
    } finally {
      client?.close();
    }
  }
}
