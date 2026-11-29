import { z } from 'zod';

const time = z.iso.datetime();
const nonnegative = z.number().nonnegative();
const percent = nonnegative.max(100);
const window = z.object({ percent, resetsAt: time.nullable() });
const amount = z
  .string()
  .trim()
  .max(80)
  .regex(/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i)
  .refine((value) => Number.isFinite(Number(value)));
const period = z.enum(['daily', 'weekly', 'monthly']);
export const workspaceNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/u);

const observation = {
  observedAt: time,
  fiveHour: window.nullable(),
  sevenDay: window.nullable(),
};
const personalCredits = z.object({
  enabled: z.boolean(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable(),
  usedMinor: nonnegative.nullable().optional(),
  monthlyLimitMinor: nonnegative.nullable().optional(),
  utilization: nonnegative.nullable().optional(),
  observedAt: time.optional(),
});
const claude = z.object({
  ...observation,
  source: z.literal('claude-status-line'),
  personalUsageCredits: personalCredits.optional(),
  gatewaySpendLimit: z
    .object({
      currency: z.literal('USD'),
      observedAt: time.optional(),
      estimatedUsed: nonnegative.nullable(),
      limit: nonnegative.nullable(),
      period: period.nullable(),
      usedPercent: nonnegative.nullable(),
      resetsAt: time.nullable(),
    })
    .optional(),
});
const codex = z.object({
  ...observation,
  source: z.literal('codex-app-server'),
  workspaceName: workspaceNameSchema.optional(),
  workspaceCredits: z
    .object({
      unit: z.literal('credits'),
      hasCredits: z.boolean(),
      unlimited: z.boolean(),
      balance: amount.nullable(),
    })
    .optional(),
  individualCreditLimit: z
    .object({
      unit: z.literal('credits'),
      period: z.literal('monthly'),
      used: amount.nullable(),
      limit: amount.nullable(),
      remainingPercent: percent.nullable(),
      resetsAt: time.nullable(),
    })
    .optional(),
  spendControlReached: z.boolean().optional(),
  availableResets: z.number().int().nonnegative().optional(),
});
const claudeNative = claude.extend({
  source: z.literal('claude-usage-report'),
  reportedMeterCount: z.number().int().nonnegative().optional(),
});
export const readingSchema = z.discriminatedUnion('source', [claude, claudeNative, codex]);
export const claudeReportSchema = z
  .object({
    configDirectory: z.string().min(1).max(4096),
    usage: claude.omit({ personalUsageCredits: true }).optional(),
    observedAt: time.optional(),
  })
  .refine((report) => !!report.usage || !!report.observedAt);
export type UsageReading = z.infer<typeof readingSchema>;

function fields(input: unknown): Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}
function resetTime(input: unknown): string | null {
  if (typeof input !== 'number' || !Number.isFinite(input) || input <= 0 || input >= 8.64e12)
    return null;
  return new Date(input * 1000).toISOString();
}
function quota(used: unknown, reset: unknown) {
  const value = percent.safeParse(used);
  return value.success ? { percent: value.data, resetsAt: resetTime(reset) } : null;
}

export function claudeReading(input: unknown, now = new Date()): UsageReading | undefined {
  const limits = fields(fields(input).rate_limits);
  const five = fields(limits.five_hour),
    seven = fields(limits.seven_day),
    spend = fields(limits.spend_limit);
  const reading: z.infer<typeof claude> = {
    source: 'claude-status-line',
    observedAt: now.toISOString(),
    fiveHour: quota(five.used_percentage, five.resets_at),
    sevenDay: quota(seven.used_percentage, seven.resets_at),
  };
  const usedPercent = nonnegative.safeParse(spend.used_percentage).data ?? null;
  const estimatedUsed = nonnegative.safeParse(spend.used_usd).data ?? null;
  const limit = nonnegative.safeParse(spend.limit_usd).data ?? null;
  if (usedPercent !== null || estimatedUsed !== null || limit !== null) {
    reading.gatewaySpendLimit = {
      currency: 'USD',
      estimatedUsed,
      limit,
      usedPercent,
      period: period.safeParse(spend.period).data ?? null,
      resetsAt: resetTime(spend.resets_at),
    };
  }
  if (reading.fiveHour || reading.sevenDay || reading.gatewaySpendLimit) return reading;
}

export function claudeNativeReading(raw: unknown, now = new Date()): UsageReading | undefined {
  const report = fields(raw),
    rates = fields(report.rate_limits);
  if (report.rate_limits_available === false) return;
  const reading: z.infer<typeof claudeNative> = {
    source: 'claude-usage-report',
    observedAt: now.toISOString(),
    fiveHour: null,
    sevenDay: null,
  };
  const window = (used: unknown, reset: unknown) => {
    const value = percent.safeParse(used);
    const at = typeof reset === 'string' ? Date.parse(reset) : NaN;
    return value.success
      ? { percent: value.data, resetsAt: Number.isFinite(at) ? new Date(at).toISOString() : null }
      : null;
  };
  if (Array.isArray(rates.limits)) {
    reading.reportedMeterCount = rates.limits.length;
    for (const entry of rates.limits) {
      const row = fields(entry),
        scope = fields(row.scope);
      if (scope.model || scope.surface) continue;
      if (row.kind === 'session') reading.fiveHour = window(row.percent, row.resets_at);
      if (row.kind === 'weekly_all') reading.sevenDay = window(row.percent, row.resets_at);
    }
  } else {
    const five = fields(rates.five_hour),
      seven = fields(rates.seven_day);
    reading.fiveHour = window(five.utilization, five.resets_at);
    reading.sevenDay = window(seven.utilization, seven.resets_at);
  }
  const extra = fields(rates.extra_usage);
  if (typeof extra.is_enabled === 'boolean') {
    const currency =
      typeof extra.currency === 'string' && /^[a-z]{3}$/i.test(extra.currency)
        ? extra.currency.toUpperCase()
        : null;
    const amounts = personalCredits.shape.usedMinor;
    const used = amounts.safeParse(extra.used_credits).data,
      cap = amounts.safeParse(extra.monthly_limit).data,
      util = amounts.safeParse(extra.utilization).data;
    reading.personalUsageCredits = {
      enabled: extra.is_enabled,
      currency,
      observedAt: reading.observedAt,
      ...(used !== undefined && { usedMinor: used }),
      ...(cap !== undefined && { monthlyLimitMinor: cap }),
      ...(util !== undefined && { utilization: util }),
    };
  }
  return currentReading(reading, now.getTime());
}

export function codexReading(
  input: unknown,
  now = new Date(),
  workspaceName?: string,
): UsageReading | undefined {
  const response = fields(input);
  const bucket = fields(fields(response.rateLimitsByLimitId).codex ?? response.rateLimits);
  const reading: z.infer<typeof codex> = {
    source: 'codex-app-server',
    observedAt: now.toISOString(),
    fiveHour: null,
    sevenDay: null,
  };
  if (bucket.limitId == null || bucket.limitId === 'codex') {
    for (const value of [bucket.primary, bucket.secondary]) {
      const part = fields(value);
      if (part.windowDurationMins === 300)
        reading.fiveHour = quota(part.usedPercent, part.resetsAt);
      if (part.windowDurationMins === 10080)
        reading.sevenDay = quota(part.usedPercent, part.resetsAt);
    }
    const credits = fields(bucket.credits);
    if (typeof credits.hasCredits === 'boolean' && typeof credits.unlimited === 'boolean') {
      reading.workspaceCredits = {
        unit: 'credits',
        hasCredits: credits.hasCredits,
        unlimited: credits.unlimited,
        balance: amount.safeParse(credits.balance).data ?? null,
      };
    }
    const individual = fields(bucket.individualLimit);
    const used = amount.safeParse(individual.used).data ?? null;
    const limit = amount.safeParse(individual.limit).data ?? null;
    const remainingPercent = percent.safeParse(individual.remainingPercent).data ?? null;
    if (used !== null || limit !== null || remainingPercent !== null) {
      reading.individualCreditLimit = {
        unit: 'credits',
        period: 'monthly',
        used,
        limit,
        remainingPercent,
        resetsAt: resetTime(individual.resetsAt),
      };
    }
    if (typeof bucket.spendControlReached === 'boolean')
      reading.spendControlReached = bucket.spendControlReached;
  }
  const count = fields(response.rateLimitResetCredits).availableCount;
  if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)
    reading.availableResets = count;
  const name = codex.shape.workspaceName.safeParse(workspaceName);
  if (name.success && name.data) reading.workspaceName = name.data;
  return currentReading(reading, now.getTime());
}

export function timeWindowsOnly(input?: UsageReading): UsageReading | undefined {
  if (!input || (!input.fiveHour && !input.sevenDay)) return;
  return {
    source: input.source,
    observedAt: input.observedAt,
    fiveHour: input.fiveHour,
    sevenDay: input.sevenDay,
  };
}

export function currentReading(input: UsageReading, now = Date.now()): UsageReading | undefined {
  const observedAt = Date.parse(input.observedAt);
  if (!Number.isFinite(observedAt) || observedAt > now + 60_000) return;
  const fresh = (w: UsageReading['fiveHour'], duration: number) =>
    w && observedAt + duration > now && (!w.resetsAt || Date.parse(w.resetsAt) > now) ? w : null;
  const fiveHour = fresh(input.fiveHour, 5 * 3600000),
    sevenDay = fresh(input.sevenDay, 7 * 86400000);
  // Balances have no reset timestamp. Match the native Codex status freshness window.
  const freshBilling = now - observedAt < 15 * 60_000;
  const freshPeriod = (reset: string | null | undefined) =>
    freshBilling && (!reset || Date.parse(reset) > now);
  if (input.source !== 'codex-app-server') {
    const { gatewaySpendLimit, personalUsageCredits, ...base } = input;
    const creditAt = Date.parse(personalUsageCredits?.observedAt ?? input.observedAt);
    const credits =
      personalUsageCredits && creditAt <= now + 60_000 && now - creditAt < 15 * 60_000
        ? personalUsageCredits
        : undefined;
    const gatewayAt = Date.parse(gatewaySpendLimit?.observedAt ?? input.observedAt);
    const gateway =
      gatewaySpendLimit &&
      gatewayAt <= now + 60_000 &&
      now - gatewayAt < 15 * 60_000 &&
      (!gatewaySpendLimit.resetsAt || Date.parse(gatewaySpendLimit.resetsAt) > now)
        ? gatewaySpendLimit
        : undefined;
    if (
      fiveHour ||
      sevenDay ||
      gateway ||
      credits ||
      (input.source === 'claude-usage-report' && input.reportedMeterCount === 0 && freshBilling)
    )
      return {
        ...base,
        fiveHour,
        sevenDay,
        ...(gateway && { gatewaySpendLimit: gateway }),
        ...(credits && { personalUsageCredits: credits }),
      };
  } else {
    const {
      workspaceCredits,
      individualCreditLimit,
      spendControlReached,
      availableResets,
      ...base
    } = input;
    const individual =
      individualCreditLimit && freshPeriod(individualCreditLimit.resetsAt)
        ? individualCreditLimit
        : undefined;
    const billing = freshBilling
      ? {
          workspaceCredits,
          individualCreditLimit: individual,
          spendControlReached,
          availableResets,
        }
      : {};
    if (
      fiveHour ||
      sevenDay ||
      billing.workspaceCredits ||
      billing.individualCreditLimit ||
      billing.spendControlReached !== undefined ||
      billing.availableResets !== undefined
    )
      return { ...base, fiveHour, sevenDay, ...billing };
  }
}
