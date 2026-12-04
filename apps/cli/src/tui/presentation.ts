import { relayDiagnostic, sessionDiagnostic } from '../daemon/diagnostics.ts';
import type { Tool } from '../accounts/config.ts';
import { accountLabel } from '../accounts/naming.ts';
import {
  billingDetails,
  usageHint,
  formatPercent,
  hasEmptyQuotaInventory,
  formatUsageTime as date,
  isOldReading,
  usageSourceLabel,
} from '../usage/display.ts';
import type { AccountStatus, DaemonStatus } from '../daemon/supervisor.ts';
import { accountObservation, type CombinedStatus, type HostState } from '../hosts/status.ts';
import type { SessionReport } from '../sessions/controller.ts';
import type { UsageReading } from '../usage/reading.ts';
import type { Detail, Metric, Page, ScreenRow, Tone } from './screen.ts';

export type Scope = string | null | undefined; // All hosts, or a single SSH alias (undefined is local).
export interface Machine {
  alias?: string;
  label: string;
  status?: DaemonStatus;
  state?: HostState;
  error?: string;
}
export interface Placement {
  host: Machine;
  account: AccountStatus;
}
export type SessionItem = {
  host: Machine;
  row: SessionReport['live'][number] | SessionReport['recent'][number];
  live: boolean;
};
export type Entity =
  | { kind: 'account'; entry: Placement; peers: Placement[] }
  | { kind: 'group'; entries: Placement[] }
  | { kind: 'session'; entry: SessionItem }
  | { kind: 'host'; host: Machine };
export interface Item {
  row: ScreenRow;
  entity: Entity;
  detail: Omit<Detail, 'actions'>;
}
export interface SessionLoad {
  report?: SessionReport;
  error?: string;
}
type AccountFilter = { tool: string; name: string; host?: string };

export function sessionGaps(
  hosts: Machine[],
  sessions: ReadonlyMap<string | undefined, SessionLoad>,
  filter?: AccountFilter,
): string[] {
  return hosts.flatMap((host) => {
    if (filter && filter.host !== host.alias) return [];
    const load = sessions.get(host.alias);
    if (load?.error) return ['Could not read sessions on ' + host.label + '.'];
    return (load?.report?.unavailable ?? [])
      .filter((entry) => !filter || (entry.tool === filter.tool && entry.account === filter.name))
      .map(
        (entry) =>
          'Codex ' +
          sessionAccount(host, entry.tool, entry.account) +
          ' on ' +
          host.label +
          ' · ' +
          (entry.reason || 'session list unavailable.'),
      );
  });
}

export const id = (...parts: unknown[]) => 'row:' + JSON.stringify(parts);
const words = (s: string) => s.replaceAll('_', ' ');
export const tone = (s: string): Tone =>
  ['running', 'signed_in', 'active', 'ready'].includes(s)
    ? 'good'
    : [
          'waiting',
          'blocked',
          'connecting',
          'sign_in_needed',
          'starting',
          'relay connecting',
          'relay unavailable',
        ].includes(s)
      ? 'warn'
      : ['signed_out', 'identity_mismatch', 'unavailable', 'unreachable', 'offline'].includes(s)
        ? 'bad'
        : 'muted';
function accountState(account: AccountStatus): string {
  const { state, relay } = account.server;
  if (state === 'running' && relay && relay !== 'connected' && relay !== 'disabled')
    return 'relay ' + relay;
  return state;
}

// Sessions name their account by its internal id. Show the account's email instead.
function sessionAccount(host: Machine, tool: string, name?: string): string {
  if (!name) return 'Shared history';
  return accountLabel(
    host.status?.accounts.find((a) => a.tool === tool && a.name === name) ?? { name },
  );
}

function profileFields({ account, host }: Placement, desktopPlatform: boolean): Metric[] {
  const provider = account.tool === 'claude' ? 'Claude' : 'Codex';
  const primary = account.name === 'main';
  const fields: Metric[] = [];
  if (primary)
    fields.push({
      label: 'Profile',
      value: 'Existing ' + provider + ' profile on ' + (host.alias ?? 'this machine') + '.',
    });
  if (desktopPlatform && !host.alias)
    fields.push({
      label: 'Desktop sign-in',
      value:
        account.tool === 'codex'
          ? primary
            ? 'Default Codex window. Uses this account’s CLI login.'
            : 'Uses this account’s CLI login.'
          : primary
            ? 'Uses the usual Claude Desktop profile.'
            : 'This window has its own sign-in. Complete it on first use.',
    });
  return fields;
}

function unavailableDesktop({ account, host }: Placement): Metric[] {
  if (host.alias || account.desktop?.available !== false) return [];
  return [{ label: 'Desktop', value: account.desktop.reason ?? 'Unavailable', tone: 'warn' }];
}

// The desktop app opens only for a profile on this Mac.
export function needsMacProfile(entries: Placement[], hosts: Machine[]): boolean {
  const local = hosts.find((h) => !h.alias);
  return process.platform === 'darwin' && !!local?.status && entries.every((p) => p.host.alias);
}

function capabilityFields(placements: Placement[]): Metric[] {
  return placements.flatMap(({ account, host }) => {
    const scope = placements.length > 1 ? ' · ' + host.label : '';
    const relay = relayDiagnostic(account.server);
    const sessions = sessionDiagnostic(account);
    return [
      ...(relay
        ? [{ label: 'Relay' + scope, value: relay, tone: tone(accountState(account)) }]
        : []),
      ...(sessions ? [{ label: 'Sessions' + scope, value: sessions, tone: 'warn' as const }] : []),
    ];
  });
}
function codexRuntime(account: AccountStatus): Metric[] {
  if (account.tool !== 'codex') return [];
  const { providerVersion, installedVersion, managedVersion, restartHint } = account.server;
  const versions = [
    providerVersion && 'Serving ' + providerVersion,
    installedVersion && 'CLI ' + installedVersion,
    managedVersion && 'Managed ' + managedVersion,
  ].filter(Boolean);
  return [
    ...(versions.length ? [{ label: 'Codex versions', value: versions.join(' · ') }] : []),
    ...(restartHint &&
    (account.server.state !== 'running' ||
      (installedVersion && installedVersion !== providerVersion))
      ? [{ label: 'App-server', value: restartHint }]
      : []),
  ];
}

function quotas(u?: UsageReading): Metric[] {
  const old = u && isOldReading(u);
  return (
    [
      ['5h used', u?.fiveHour],
      ['7d used', u?.sevenDay],
    ] as const
  ).flatMap(([label, window]) =>
    window
      ? [
          {
            label,
            value: formatPercent(window.percent),
            percent: window.percent,
            tone: old ? 'muted' : window.percent >= 90 ? 'warn' : 'accent',
          },
        ]
      : [],
  );
}

function reading(
  tool: Tool,
  u?: UsageReading,
  host?: string,
  placements: Placement[] = [],
): Metric[] {
  if (!u) {
    for (const placement of placements) {
      const localAction = placement.host.alias
        ? undefined
        : placements.length === 1
          ? 'No reading yet. Select Refresh Claude usage.'
          : 'Inspect this machine to refresh Claude usage.';
      const message = usageHint(
        placement.account,
        Boolean(placement.host.status?.daemon),
        localAction,
      );
      if (message)
        return [
          {
            label: placements.length === 1 ? 'Usage' : 'Usage · ' + placement.host.label,
            value: message,
          },
        ];
    }
    return [];
  }
  return [
    ...quotas(u),
    ...(
      [
        ['5h reset', u.fiveHour?.resetsAt],
        ['7d reset', u.sevenDay?.resetsAt],
      ] as const
    ).flatMap(([label, t]) => (t ? [{ label, value: date(t) }] : [])),
    {
      label: 'Usage reading',
      value:
        usageSourceLabel(u.source) +
        ' · ' +
        date(u.observedAt) +
        (isOldReading(u) ? ' (old)' : '') +
        (host ? ' · ' + host : ''),
    },
    ...(hasEmptyQuotaInventory(u) ? [{ label: 'Quota windows', value: 'None reported' }] : []),
    ...billingDetails(tool, u),
  ];
}
export function machines(data?: CombinedStatus): Machine[] {
  return (
    data?.hosts.map((h, i) => ({
      alias: i ? h.host : undefined,
      label: i ? h.host : h.host + ' · local',
      ...('status' in h ? { status: h.status } : { state: h.state, error: h.error }),
    })) ?? []
  );
}
export function placements(hosts: Machine[]): Placement[] {
  return hosts.flatMap((host) =>
    (host.status?.accounts ?? []).map((account) => ({ host, account })),
  );
}
export function accountKey(p: Placement) {
  return id('account', p.host.alias ?? null, p.account.tool, p.account.name);
}
export function usable(p: Placement) {
  return (
    !p.account.changePending && !['signed_out', 'identity_mismatch'].includes(p.account.auth ?? '')
  );
}
export function verifiedIdentity({ host, account }: Placement): string | undefined {
  const email = account.email?.trim().toLowerCase();
  if (
    !host.status?.daemon ||
    account.auth !== 'signed_in' ||
    account.changePending ||
    account.server.state === 'signed_out' ||
    account.server.state === 'identity_mismatch' ||
    !email ||
    /[\p{Cc}\p{Bidi_Control}]/u.test(email)
  )
    return;
  return email;
}
export function identityKey(tool: Tool, email: string) {
  return id('identity', tool, email.trim().toLowerCase());
}
export function identityPlacements(data: CombinedStatus, tool: Tool, email: string): Placement[] {
  const identity = email.trim().toLowerCase();
  return placements(machines(data)).filter(
    (p) => p.account.tool === tool && verifiedIdentity(p) === identity,
  );
}
function identityGroups(visible: Placement[]) {
  const grouped = new Map<string, Placement[]>();
  for (const p of visible) {
    const email = verifiedIdentity(p);
    if (!email) continue;
    const key = identityKey(p.account.tool, email);
    const existing = grouped.get(key);
    if (existing) existing.push(p);
    else grouped.set(key, [p]);
  }
  return grouped;
}
function measured(p: Placement): UsageReading | undefined {
  if (!verifiedIdentity(p)) return;
  const usage = accountObservation(p.account).usage;
  return usage && (p.account.tool === 'codex') === (usage.source === 'codex-app-server')
    ? usage
    : undefined;
}
function identityUsage(entries: Placement[]): { fields: Metric[]; meters: Metric[] } {
  const observations = entries
    .flatMap((p) => {
      const usage = measured(p);
      return usage ? [{ p, usage }] : [];
    })
    .sort((a, b) => Date.parse(b.usage.observedAt) - Date.parse(a.usage.observedAt));
  // Keep one dated source. A credits-only response from another host must not replace a reported quota window.
  const source =
    observations.find(
      ({ usage }) => usage.fiveHour || usage.sevenDay || hasEmptyQuotaInventory(usage),
    ) ?? observations[0];
  if (!source)
    return { fields: [{ label: 'Usage', value: 'No current provider reading.' }], meters: [] };
  let sample = source.usage;
  const gateway =
    entries.length > 1 &&
    observations.some(
      ({ usage }) => usage.source !== 'codex-app-server' && usage.gatewaySpendLimit,
    );
  if (gateway && sample.source !== 'codex-app-server')
    sample = { ...sample, gatewaySpendLimit: undefined };
  return {
    meters: quotas(sample),
    fields: [
      ...reading(source.p.account.tool, sample, source.p.host.label),
      ...(gateway
        ? [{ label: 'Gateway spend', value: 'View the host profile for its gateway budget.' }]
        : []),
    ],
  };
}
export function profileItem(p: Placement, desktopPlatform = process.platform === 'darwin'): Item {
  const a = p.account;
  const provider = a.tool === 'claude' ? 'Claude' : 'Codex';
  const usage = measured(p);
  const online = Boolean(p.host.status?.daemon);
  const state = online ? accountState(a) : 'unreported';
  const auth = !online
    ? 'unreported'
    : a.changePending
      ? 'setup in progress'
      : a.server.state === 'signed_out' || a.server.state === 'identity_mismatch'
        ? a.server.state
        : (a.auth ?? 'unreported');
  return {
    row: {
      id: accountKey(p),
      title: a.email ?? (a.name === 'main' ? 'signed out' : accountLabel(a)),
      defaultProfile: a.name === 'main',
      tool: a.tool,
      subtitle: p.host.label,
      badge: words(state),
      tone: online && a.warning ? 'warn' : tone(state),
      metrics: quotas(usage),
    },
    entity: { kind: 'account', entry: p, peers: [p] },
    detail: {
      title: accountLabel(a),
      subtitle: provider + ' · ' + p.host.label,
      fields: [
        ...(online && a.warning
          ? [{ label: 'Attention', value: a.warning, tone: 'warn' as const }]
          : []),
        ...(a.email
          ? [{ label: verifiedIdentity(p) ? 'Identity' : 'Registered identity', value: a.email }]
          : []),
        {
          label: 'CLI sign-in',
          value: words(auth),
        },
        ...profileFields(p, desktopPlatform),
        { label: 'Server', value: online ? words(a.server.state) : 'Unreported' },
        ...(online && a.sessions
          ? [
              {
                label: 'Sessions',
                value: a.sessions.live + ' live · ' + a.sessions.waiting + ' waiting',
              },
            ]
          : []),
        ...(online ? capabilityFields([p]) : []),
        ...(online ? codexRuntime(a) : []),
        ...reading(a.tool, usage, undefined, [p]),
        ...unavailableDesktop(p),
      ],
    },
  };
}

export function accountItems(
  data: CombinedStatus,
  scope: Scope,
  page: Page,
  sessions: ReadonlyMap<string | undefined, SessionLoad>,
  filter?: AccountFilter,
): Item[] {
  const allHosts = machines(data),
    hosts = allHosts.filter((h) => scope === null || h.alias === scope);
  if (page === 'hosts')
    return allHosts.map((host) => {
      const state = host.state ?? (host.status?.daemon ? 'running' : 'stopped');
      const count = host.status?.accounts.length ?? 0;
      return {
        row: {
          id: id('host', host.alias ?? null),
          title: host.label,
          subtitle: host.status
            ? count + (count === 1 ? ' profile' : ' profiles')
            : (host.error ?? 'SSH host'),
          badge: words(state),
          tone: tone(state),
        },
        entity: { kind: 'host', host },
        detail: {
          title: host.label,
          subtitle: host.alias ? 'SSH host' : 'This machine',
          fields: [
            host.state
              ? { label: 'SSH', value: host.error ?? 'Connecting', tone: tone(state) }
              : { label: 'Daemon', value: state, tone: tone(state) },
            ...(host.status?.daemon
              ? [{ label: 'Version', value: host.status.daemon.version }]
              : []),
          ],
        },
      };
    });
  if (page === 'overview') {
    const connecting = allHosts.filter((host) => host.state === 'connecting').length;
    const pending = connecting ? ' · ' + connecting + ' connecting' : '';
    return [...identityGroups(placements(allHosts))]
      .sort(([left], [right]) => left.localeCompare(right))
      .filter(([, entries]) => scope === null || entries.some((p) => p.host.alias === scope))
      .map(([key, entries]) => {
        const { tool } = entries[0].account;
        const email = verifiedIdentity(entries[0])!;
        const count = new Set(entries.map((p) => p.host.alias)).size;
        const provider = tool === 'claude' ? 'Claude' : 'Codex';
        const { meters, fields } = identityUsage(entries);
        const warning = entries.some((p) => p.account.warning);
        // Mark the default account of this machine, or of the host in scope.
        const primary = entries.some(
          (p) => p.host.alias === (scope ?? undefined) && p.account.name === 'main',
        );
        return {
          row: {
            id: key,
            title: email,
            defaultProfile: primary,
            tool,
            subtitle: 'Signed in on ' + count + (count === 1 ? ' host' : ' hosts') + pending,
            compactSubtitle: count + (count === 1 ? ' host' : ' hosts') + pending,
            ...(warning ? { badge: 'attention', tone: 'warn' as const } : {}),
            metrics: meters,
          },
          entity: { kind: 'group', entries },
          detail: {
            title: primary ? accountLabel({ name: 'main', email }) : email,
            subtitle: provider + ' account',
            fields: [
              ...fields,
              ...entries.flatMap(unavailableDesktop),
              ...(needsMacProfile(entries, allHosts)
                ? [{ label: 'Desktop', value: 'Sign in to this account on this Mac first.' }]
                : []),
            ],
          },
        };
      });
  }
  const entries = hosts
    .flatMap((host) => {
      const r = sessions.get(host.alias)?.report;
      return [
        ...(r?.live ?? []).map((row) => ({ row, live: true, host })),
        ...(r?.recent ?? []).map((row) => ({ row, live: false, host })),
      ];
    })
    .filter(
      ({ host, row }) =>
        !filter ||
        (host.alias === filter.host && row.tool === filter.tool && row.account === filter.name),
    );
  const rank = (s: SessionItem) =>
    !s.live ? 3 : 'status' in s.row && ['waiting', 'blocked'].includes(s.row.status) ? 0 : 1;
  return entries
    .sort((a, b) => rank(a) - rank(b) || b.row.updatedAt.localeCompare(a.row.updatedAt))
    .map((entry) => {
      const r = entry.row,
        state = 'status' in r ? r.status : 'recent',
        unverified =
          entry.live && r.tool === 'claude' && 'status' in r && r.processVerified !== true,
        activityUnknown = entry.live && state === 'unknown' && !unverified,
        server = entry.live && 'processRole' in r && r.processRole === 'rc-server',
        registered = unverified && 'registrationMatched' in r && r.registrationMatched === true,
        indicator = unverified
          ? registered
            ? 'Registered'
            : 'Unverified'
          : server
            ? 'RC server'
            : activityUnknown
              ? 'Live'
              : state,
        rowTone = unverified ? 'warn' : activityUnknown ? 'good' : tone(state),
        title = 'name' in r ? (r.remoteName ?? r.name) : r.title;
      return {
        row: {
          id: id('session', entry.host.alias ?? null, r.tool, r.account ?? null, r.id, entry.live),
          title,
          tool: r.tool,
          subtitle: sessionAccount(entry.host, r.tool, r.account) + ' · ' + entry.host.label,
          badge: indicator,
          tone: rowTone,
        },
        entity: { kind: 'session', entry },
        detail: {
          title,
          subtitle: r.tool + ' · ' + sessionAccount(entry.host, r.tool, r.account),
          fields: [
            {
              label: 'Status',
              value: unverified
                ? registered
                  ? 'Registered · session ownership unverified'
                  : 'Process unverified'
                : server
                  ? 'Account Remote Control server'
                  : activityUnknown
                    ? 'Live · activity unreported'
                    : state,
              tone: rowTone,
            },
            ...(unverified
              ? [
                  {
                    label: 'Verification',
                    value:
                      ('processReason' in r && r.processReason) ||
                      'Refresh to retry process verification.',
                  },
                ]
              : []),
            ...(server
              ? [
                  {
                    label: 'Session controls',
                    value:
                      'This process hosts Remote Control. Choose an individual session to close or continue.',
                  },
                ]
              : []),
            { label: 'Host', value: entry.host.label },
            { label: 'Folder', value: r.cwd || 'Unknown' },
            { label: 'Updated', value: date(r.updatedAt) },
            { label: 'ID', value: r.id },
            ...('detail' in r && r.detail ? [{ label: 'Activity', value: r.detail }] : []),
          ],
        },
      };
    });
}
export function metrics(data: CombinedStatus, scope: Scope): Metric[] {
  const hosts = machines(data).filter((h) => scope === null || h.alias === scope);
  const visible = placements(hosts),
    accounts = identityGroups(visible);
  const elements = visible.map((p) => accountObservation(p.account).sessions);
  const missing = hosts.some((h) => !h.status?.daemon) || elements.some((c) => !c);
  const sum = (key: 'live' | 'waiting') => {
    const n = elements.reduce((v, c) => v + (c?.[key] ?? 0), 0);
    return missing ? (n ? n + '+' : '—') : String(n);
  };
  const connecting = hosts.some((h) => h.state === 'connecting');
  return [
    {
      id: 'summary:accounts',
      label: 'Accounts',
      value: connecting ? (accounts.size ? accounts.size + '+' : '—') : String(accounts.size),
    },
    { id: 'summary:live', label: 'Live sessions', value: sum('live'), tone: 'good' },
    { id: 'summary:waiting', label: 'Waiting', value: sum('waiting'), tone: 'warn' },
    { id: 'summary:hosts', label: 'Hosts', value: String(hosts.length) },
  ];
}
