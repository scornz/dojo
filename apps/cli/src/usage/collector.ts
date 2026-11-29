import { constants } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { parse, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { accountPaths, type Account } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { readJson, writeJson } from '../core/files.ts';
import { installedUsageCommand } from './install.ts';
import type { NativeUsageResult } from './native-claude.ts';
import type { UsageReading } from './reading.ts';

type Hook = 'configured' | 'missing' | 'disabled' | 'unavailable';
type State =
  | 'waiting'
  | 'no_rate_fields'
  | 'stale'
  | 'current'
  | 'hook_missing'
  | 'hook_disabled'
  | 'hook_unavailable';
export interface UsageCollection {
  hook: Hook;
  state: State;
  message: string;
  lastCallbackAt?: string;
  lastReadingAt?: string;
  lastCallbackHadLimits?: boolean;
  native?: NativeUsageResult;
}
const receiptSchema = z.object({
  email: z.string(),
  observedAt: z.iso.datetime(),
  hadLimits: z.boolean(),
});
type Receipt = z.infer<typeof receiptSchema>;
const receiptPath = (c: Context, a: Account) =>
  join(dirname(accountPaths(c, a).desktop), 'status-line.json');

export async function inspectUsageHook(c: Context, a: Account): Promise<Hook> {
  try {
    const home = await realpath(c.paths.home);
    const path = await realpath(join(accountPaths(c, a).config, 'settings.json'));
    const meta = await stat(path);
    if (
      !path.startsWith(home + sep) ||
      !meta.isFile() ||
      meta.uid !== process.getuid?.() ||
      (meta.mode & 0o022) !== 0 ||
      meta.size > 1024 * 1024
    )
      return 'unavailable';
    const errors: ParseError[] = [];
    const settings = parse(await readFile(path, 'utf8'), errors, { allowTrailingComma: true });
    if (errors.length || !settings || typeof settings !== 'object' || Array.isArray(settings))
      return 'unavailable';
    if (settings.disableAllHooks === true) return 'disabled';
    if (
      settings.statusLine !== undefined &&
      (settings.statusLine?.type !== 'command' || typeof settings.statusLine.command !== 'string')
    )
      return 'unavailable';
    if (!installedUsageCommand(settings.statusLine?.command)) return 'missing';
    try {
      await access(c.paths.executable, constants.X_OK);
    } catch {
      return 'unavailable';
    }
    return 'configured';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable';
  }
}

export async function readReceipt(c: Context, a: Account): Promise<Receipt | undefined> {
  const saved = receiptSchema.safeParse(await readJson(receiptPath(c, a)));
  return saved.success && saved.data.email === a.email?.toLowerCase() ? saved.data : undefined;
}

export async function noteCallback(
  c: Context,
  a: Account,
  observedAt: string,
  hadLimits: boolean,
): Promise<Receipt | undefined> {
  if (!a.email) return;
  const prev = await readReceipt(c, a);
  if (prev && Date.parse(prev.observedAt) > Date.parse(observedAt)) return prev;
  const receipt = { email: a.email.toLowerCase(), observedAt, hadLimits };
  if (
    !prev ||
    prev.hadLimits !== hadLimits ||
    Date.parse(observedAt) - Date.parse(prev.observedAt) >= 60_000
  )
    await writeJson(receiptPath(c, a), receipt);
  return receipt;
}

export function describeCollection(
  hook: Hook,
  lastCallbackAt: string | undefined,
  lastReadingAt: string | undefined,
  usage: UsageReading | undefined,
  native?: NativeUsageResult,
  lastCallbackHadLimits?: boolean,
): UsageCollection {
  let state: State, message: string;
  if (
    usage?.source === 'claude-usage-report' &&
    usage.reportedMeterCount === 0 &&
    !usage.personalUsageCredits &&
    !usage.gatewaySpendLimit
  ) {
    state = 'no_rate_fields';
    message = 'Claude reported no quota windows.';
  } else if (usage) {
    state = 'current';
    message =
      usage.source === 'claude-usage-report'
        ? 'Claude’s native report is current.'
        : 'Claude’s status line reported usage.';
  } else if (hook === 'missing') {
    state = 'hook_missing';
    message = 'Run dojo daemon install to restore the status-line collector.';
  } else if (hook === 'disabled') {
    state = 'hook_disabled';
    message = 'Claude user settings disable hooks. Check /status in Claude Code.';
  } else if (hook === 'unavailable') {
    state = 'hook_unavailable';
    message = 'Check Claude /status and the installed Dojo status-line command.';
  } else if (lastReadingAt) {
    state = 'stale';
    message = 'Previous reading expired. Check Claude Settings → Usage.';
  } else if (lastCallbackAt && lastCallbackHadLimits === false) {
    state = 'no_rate_fields';
    message = 'Claude’s status line returned no current quota values.';
  } else {
    state = 'waiting';
    message = 'Waiting for a native Claude usage report.';
  }
  if (
    !usage &&
    native &&
    native.state !== 'updated' &&
    (state === 'waiting' || state === 'no_rate_fields')
  )
    message = native.message;
  return {
    hook,
    state,
    message,
    ...(lastCallbackHadLimits !== undefined && { lastCallbackHadLimits }),
    ...(native && { native }),
    ...(lastCallbackAt && { lastCallbackAt }),
    ...(lastReadingAt && { lastReadingAt }),
  };
}
