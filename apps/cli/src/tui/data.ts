import { z } from 'zod';
import {
  accountNameSchema,
  projectSettingsSchema,
  readConfig,
  toolSchema,
  type Tool,
} from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { readLocalSessions } from '../sessions/read.ts';
import { remoteSessions, sshAlias } from '../hosts/remote.ts';
import { desktopPlans } from '../open/focus.ts';
import type { AccountStatus, DaemonStatus } from '../daemon/supervisor.ts';
import {
  accountObservation,
  combineAccounts,
  statusAll,
  type CombinedStatus,
} from '../hosts/status.ts';
import type { SessionReport } from '../sessions/controller.ts';
import { recentSessionSchema, sessionSchema } from '../sessions/types.ts';

const projectRows = z.array(
  z.object({
    folder: z.string().min(1).max(4096),
    primary: z.boolean(),
    state: z.enum(['running', 'stopped', 'starting', 'unavailable']),
    pid: z.number().int().positive().optional(),
    message: z.string().optional(),
    settings: projectSettingsSchema.optional(),
    pending: z.literal(true).optional(),
    warning: z.string().optional(),
  }),
);

function currentSnapshot(snapshot: CombinedStatus, previous?: CombinedStatus): CombinedStatus {
  const hosts = snapshot.hosts.map((node) => {
    // A host keeps its last reading on screen until the new one arrives.
    if (!('status' in node))
      return (
        (node.state === 'connecting' &&
          previous?.hosts.slice(1).find((known) => known.host === node.host)) ||
        node
      );
    const accounts = node.status.accounts.map((account) => ({
      ...account,
      ...accountObservation(account),
      rcProjects:
        account.tool === 'claude' ? projectRows.safeParse(account.rcProjects).data : undefined,
    }));
    return { ...node, status: { ...node.status, accounts } };
  });
  return { ...snapshot, hosts, accounts: combineAccounts(hosts) };
}

type DesktopCheck = NonNullable<AccountStatus['desktop']>;

function desktopScope(status: DaemonStatus, tool: Tool): string {
  const group = status.accounts
    .filter((row) => row.tool === tool)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((row) => [row.name, row.email ?? null, row.auth ?? null, Boolean(row.changePending)]);
  return JSON.stringify([status.host, status.daemon?.pid ?? null, group]);
}

export async function readDashboard(
  context: Context,
  onLocal?: (s: CombinedStatus) => void,
  onPeer?: (s: CombinedStatus) => void,
  options: { previous?: CombinedStatus; inspectDesktop?: typeof desktopPlans } = {},
): Promise<CombinedStatus> {
  let latest: CombinedStatus | undefined;
  let probe: Promise<void> | undefined;
  const inspectDesktop =
    options.inspectDesktop ?? (process.platform === 'darwin' ? desktopPlans : undefined);
  const previous = options.previous?.hosts[0];
  const available = new Map<Tool, { scope: string; checks: Map<string, DesktopCheck> }>();
  if (inspectDesktop && previous && 'status' in previous) {
    for (const tool of toolSchema.options) {
      available.set(tool, {
        scope: desktopScope(previous.status, tool),
        checks: new Map(
          previous.status.accounts.flatMap((row) =>
            row.tool === tool && row.desktop ? [[row.name, row.desktop]] : [],
          ),
        ),
      });
    }
  }
  const decorate = (snapshot: CombinedStatus) => {
    const result = currentSnapshot(snapshot, options.previous);
    const local = result.hosts[0];
    if (!inspectDesktop || !local || !('status' in local)) return result;
    for (const tool of toolSchema.options) {
      const known = available.get(tool);
      const matches = known?.scope === desktopScope(local.status, tool);
      for (const row of local.status.accounts) {
        if (row.tool !== tool) continue;
        row.desktop =
          row.auth === 'identity_mismatch'
            ? {
                available: false,
                reason: 'The active profile differs from the registered account. Sign in again.',
              }
            : matches && !row.changePending
              ? known?.checks.get(row.name)
              : undefined;
      }
    }
    return result;
  };
  const inspect = (snapshot: CombinedStatus) => {
    latest = snapshot;
    const local = snapshot.hosts[0];
    if (probe || !inspectDesktop || !local || !('status' in local)) return;
    probe = (async () => {
      for (const tool of toolSchema.options) {
        const plans = await inspectDesktop(context, tool, local.status.accounts);
        available.set(tool, {
          scope: desktopScope(local.status, tool),
          checks: new Map(
            [...plans].map(([name, p]) => [
              name,
              p.kind === 'blocked' ? { available: false, reason: p.reason } : { available: true },
            ]),
          ),
        });
      }
      if (!context.signal.aborted && latest) onPeer?.(decorate(latest));
    })();
    void probe.catch(() => {});
  };
  const all = await statusAll(
    context,
    (s) => {
      inspect(s);
      onLocal?.(decorate(s));
    },
    (s) => {
      inspect(s);
      onPeer?.(decorate(s));
    },
  );
  if (!probe && inspectDesktop) {
    inspect(all);
    onLocal?.(decorate(all));
  }
  latest = all;
  await probe;
  context.signal.throwIfAborted();
  return decorate(all);
}

const sessionReportSchema = z.object({
  host: z.string(),
  unavailable: z
    .array(
      z.object({
        tool: z.literal('codex'),
        account: accountNameSchema,
        reason: z.string().optional(),
      }),
    )
    .default([]),
  live: z.array(sessionSchema.extend({ account: accountNameSchema })),
  recent: z.array(recentSessionSchema.extend({ account: accountNameSchema.optional() })),
});

export async function readDashboardSessions(
  context: Context,
  host?: string,
): Promise<SessionReport> {
  context.signal.throwIfAborted();
  if (host !== undefined) {
    const alias = sshAlias(host);
    if (!(await readConfig(context)).hosts.includes(alias))
      throw new Error('This host was removed.');
    const raw = await remoteSessions(context, alias);
    try {
      return sessionReportSchema.parse(JSON.parse(raw));
    } catch {
      throw new Error('This host returned an unsupported session report.');
    }
  }
  return readLocalSessions(context);
}
