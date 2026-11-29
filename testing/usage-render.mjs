import assert from 'node:assert/strict';
import { formatStatus } from '../apps/cli/src/cli/status.ts';
import {
  accountItems,
  machines,
  placements,
  profileItem,
} from '../apps/cli/src/tui/presentation.ts';
import { dashboardProblems } from '../apps/cli/src/tui/problems.ts';
import { defaultThemes } from '../apps/cli/src/tui/theme.ts';
import { renderView } from '../apps/cli/src/tui/view.ts';
import {
  billingDetails,
  formatPercent,
  formatUsageTime,
  usageHint,
} from '../apps/cli/src/usage/display.ts';

const observedAt = new Date().toISOString();
const reset = new Date(Date.now() + 3600_000).toISOString();
const codex = {
  source: 'codex-app-server',
  observedAt,
  fiveHour: null,
  sevenDay: { percent: 100, resetsAt: reset },
  workspaceCredits: { unit: 'credits', hasCredits: true, unlimited: false, balance: null },
  individualCreditLimit: {
    unit: 'credits',
    period: 'monthly',
    used: '7237.752271056175',
    limit: '20000',
    remainingPercent: 64,
    resetsAt: reset,
  },
};
const account = (name, tool, usage) => ({
  name,
  tool,
  email: name + '@example.invalid',
  usage,
  auth: 'signed_in',
  server: { state: 'running' },
});
const noReading = account('drafts', 'claude');
const hookMissing = {
  ...noReading,
  usageCollection: {
    state: 'hook_missing',
    message: 'Run dojo daemon install on this host.',
  },
};
const signedOut = {
  ...noReading,
  name: 'signed-out',
  auth: 'signed_out',
  server: { state: 'signed_out' },
};
const status = {
  schema: 1,
  host: 'fixture',
  daemon: { pid: 10, version: '0.1.0', product: 'dojo' },
  updatedAt: observedAt,
  accounts: [
    noReading,
    signedOut,
    account('weekly', 'codex', codex),
    account('near-cap', 'codex', {
      ...codex,
      sevenDay: { percent: 99.99, resetsAt: reset },
      workspaceCredits: undefined,
      individualCreditLimit: undefined,
    }),
  ],
};
const hostStatus = { schema: 1, hosts: [{ host: status.host, status }], accounts: [] };
function testProfiles(data, scope = null, desktop = false) {
  return placements(machines(data).filter((h) => scope === null || h.alias === scope)).map((p) =>
    profileItem(p, desktop),
  );
}
const items = testProfiles(hostStatus);
const selected = items.find(({ row }) => row.title === 'weekly@example.invalid');
assert.deepEqual(
  selected.row.metrics.map(({ label }) => label),
  ['7d used'],
);
const readableCredits = billingDetails('codex', {
  ...codex,
  workspaceCredits: { ...codex.workspaceCredits, balance: '0', hasCredits: false },
});
assert.ok(readableCredits.some(({ value }) => value === '0 credits · unavailable'));
assert.ok(
  billingDetails('codex', {
    ...codex,
    workspaceCredits: { ...codex.workspaceCredits, unlimited: true },
  }).some(({ value }) => value === 'Unlimited'),
);
assert.equal(formatPercent(0), '0%');
assert.equal(formatPercent(0.001), '<0.1%');
assert.equal(formatPercent(99.99), '>99.9%');
assert.equal(formatPercent(100), '100%');
assert.equal(formatPercent(100.01), '>100%');
assert.ok(
  selected.detail.fields.some(
    ({ label, value }) => label === 'Monthly credit reset' && value === formatUsageTime(reset),
  ),
);

const nativeReport = {
  source: 'claude-usage-report',
  observedAt,
  fiveHour: null,
  sevenDay: { percent: 14, resetsAt: reset },
  personalUsageCredits: { currency: 'USD', enabled: true, usedMinor: 321, monthlyLimitMinor: 2500 },
};
const report = (personalUsageCredits) =>
  billingDetails('claude', { ...nativeReport, personalUsageCredits });
assert.deepEqual(report(nativeReport.personalUsageCredits), [
  { label: 'Personal usage credits (USD)', value: '3.21 used / 25 monthly limit' },
]);
assert.deepEqual(
  report({ ...nativeReport.personalUsageCredits, currency: 'JPY', monthlyLimitMinor: null }),
  [{ label: 'Personal usage credits (JPY)', value: '321 used' }],
);
assert.deepEqual(report({ ...nativeReport.personalUsageCredits, currency: null }), [
  { label: 'Personal usage credits', value: 'Enabled' },
]);
assert.match(
  formatStatus({ ...status, accounts: [account('native', 'claude', nativeReport)] }).join('\n'),
  /Claude \/usage/,
);

const earlier = new Date(Date.now() - 60_000).toISOString();
const mixedReport = {
  ...nativeReport,
  source: 'claude-status-line',
  personalUsageCredits: { ...nativeReport.personalUsageCredits, observedAt: earlier },
};
assert.ok(
  billingDetails('claude', mixedReport).some(
    ({ label, value }) =>
      label === 'Personal credit reading' &&
      value === 'Claude /usage · ' + formatUsageTime(earlier),
  ),
);
const carriedGateway = billingDetails('claude', {
  ...nativeReport,
  gatewaySpendLimit: {
    currency: 'USD',
    estimatedUsed: 0,
    limit: 50,
    period: 'monthly',
    usedPercent: null,
    resetsAt: reset,
    observedAt: earlier,
  },
});
assert.ok(
  carriedGateway.some(
    ({ label, value }) =>
      label === 'Gateway reading' && value === 'Status line · ' + formatUsageTime(earlier),
  ),
);

const model = {
  page: 'overview',
  nav: [],
  scope: { id: 'scope', label: 'All hosts' },
  refresh: { id: 'refresh', label: 'Refresh' },
  back: { id: 'back', label: 'Back' },
  detailOpen: false,
  detailScroll: 0,
  summary: [],
  actions: [],
  rows: items.map(({ row }) => row),
  selected: selected.row.id,
  detail: { ...selected.detail, actions: [] },
  empty: 'No accounts',
  scroll: 0,
  animation: 1,
  color: false,
  busy: false,
  palette: defaultThemes.selected.palette,
};
for (const size of [
  { width: 80, height: 24 },
  { width: 108, height: 32 },
]) {
  const shown = (frame) => frame.lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
  const roster = shown(renderView(model, size));
  assert.match(roster, /Quota used/);
  assert.match(roster, /weekly.*7d +100%/);
  assert.match(roster, /near-cap.*7d +>99\.9%/);
  const frame = renderView({ ...model, detailOpen: true }, size);
  assert.ok(frame.inspector);
  const { x, y, width, height } = frame.inspector;
  const inspector = shown(frame)
    .split('\n')
    .slice(y + 1, y + height - 1)
    .map((line) => line.slice(x + 1, x + width - 1))
    .join('\n');
  assert.match(inspector, /7d used +100%/);
  assert.doesNotMatch(inspector, /5h used|Time windows|Unreported|7237\.752/);
  assert.match(inspector, /Workspace credits +Available/);
  assert.match(inspector.replace(/\s+/g, ' '), /7,237\.75 used \/ 20,000 limit · 64% remaining/);
}
const relayFailure = {
  ...account('main', 'codex', codex),
  email: 'same@example.invalid',
  server: {
    state: 'running',
    relay: 'unavailable',
    relayIssue: { operation: 'enable', reason: 'state_database', code: -32600 },
  },
  sessionIssue:
    'Codex 0.144.3 cannot confirm an account-only thread list. Update Codex to 0.168.0 or later.',
};
const legacy = {
  ...relayFailure,
  server: { state: 'running', relay: 'unavailable' },
  sessionIssue: undefined,
  sessions: { live: 2, waiting: 1 },
};
const connecting = { ...legacy, server: { state: 'running', relay: 'connecting' } };
const localSnapshot = { ...status, accounts: [relayFailure] };
const relayStatus = {
  ...hostStatus,
  hosts: [
    { host: 'fixture', status: localSnapshot },
    { host: 'old-peer', status: { ...status, accounts: [legacy] } },
    { host: 'pending-peer', status: { ...status, accounts: [connecting] } },
  ],
};
const [overview] = accountItems(relayStatus, null, 'overview', new Map());
assert.equal(overview.row.title, 'same@example.invalid');
assert.equal(overview.entity.entries.length, 3);
const [onLocal, onOld, onPending] = testProfiles(relayStatus);
const val = (item, label) => item.detail.fields.find((f) => f.label === label)?.value;
assert.match(val(onLocal, 'Relay'), /Enable \(-32600\).*state database/);
assert.match(val(onLocal, 'Sessions'), /0\.144\.3.*0\.168\.0/);
assert.equal(val(onOld, 'Relay'), 'Unavailable · Cause not reported.');
assert.equal(val(onOld, 'Sessions'), '2 live · 1 waiting');
assert.equal(val(onPending, 'Relay'), 'Connecting');
for (const size of [
  { width: 80, height: 24 },
  { width: 108, height: 32 },
]) {
  const terminal = renderView(
    {
      ...model,
      page: 'overview',
      detailOpen: true,
      rows: [onLocal.row],
      selected: onLocal.row.id,
      detail: { ...onLocal.detail, actions: [] },
    },
    size,
  ).lines.join('\n');
  assert.match(terminal, /Enable.*-32600/);
  assert.match(terminal, /state database/);
  assert.match(terminal, /0\.144\.3/);
  assert.doesNotMatch(terminal, /Sessions unreported/);
}
const relayTable = formatStatus(localSnapshot).join('\n');
assert.match(relayTable, /same@example\.invalid · default +100%.*running/);
assert.match(
  relayTable,
  /same@example\.invalid · default · Relay · Unavailable · Enable \(-32600\).*state database/,
);
assert.match(relayTable, /same@example\.invalid · default · Sessions · Codex 0\.144\.3.*0\.168\.0/);
assert.doesNotMatch(relayTable, /\bmain\b/);
const accessOff = {
  ...legacy,
  server: { state: 'running', relay: 'disabled', management: 'external' },
};
const deliberatelyOff = {
  ...relayStatus,
  hosts: [{ host: 'fixture', status: { ...localSnapshot, accounts: [accessOff] } }],
};
const [offItem] = testProfiles(deliberatelyOff);
assert.equal(offItem.row.badge, 'running');
assert.match(
  offItem.detail.fields.find(({ label }) => label === 'Relay').value,
  /Remote access off.*Control this Mac/,
);
assert.match(
  offItem.detail.fields.find(({ label }) => label === 'Sessions').value,
  /2 live · 1 waiting/,
);
assert.deepEqual(dashboardProblems(machines(deliberatelyOff), new Map()), []);

const mixed = formatStatus({
  ...status,
  accounts: [
    ...status.accounts,
    account('dual', 'codex', {
      ...codex,
      fiveHour: { percent: 0, resetsAt: null },
    }),
  ],
});
const header = mixed.find((line) => line.startsWith('CODEX'));
const weeklyRow = mixed.find((line) => line.startsWith('weekly@example.invalid '));
assert.ok(header && weeklyRow && header.includes('5h used') && header.includes('7d used'));
assert.equal(weeklyRow.slice(header.indexOf('5h used'), header.indexOf('7d used')).trim(), '');
assert.match(
  mixed.find((line) => line.startsWith('dual@example.invalid ')),
  /0% +100%/,
);

const old = { ...codex, observedAt: new Date(Date.now() - 20 * 60_000).toISOString() };
const oldText = formatStatus({ ...status, accounts: [account('weekly', 'codex', old)] }).join('\n');
assert.match(oldText, /weekly@example\.invalid +100% \(old\)/);
console.log('PASS status marks readings older than 15 minutes as old');

const text = formatStatus(status).join('\n');
assert.doesNotMatch(text, /\(old\)/);
assert.match(text, /7d used/);
assert.match(text, /weekly@example\.invalid +100%/);
assert.doesNotMatch(text, /5h used|Unreported|weekly reported|7237\.752/);
assert.match(
  text,
  /drafts@example\.invalid · Run dojo usage refresh claude drafts@example\.invalid\./,
);
assert.equal(usageHint(hookMissing, true), 'Run dojo daemon install on this host.');
assert.equal(usageHint(noReading, false), undefined);
assert.equal(
  usageHint(
    {
      ...noReading,
      usageCollection: { state: 'waiting', message: 'Waiting for a native Claude usage report.' },
    },
    true,
  ),
  'No Dojo reading. See Claude Settings → Usage.',
);

assert.equal(
  items
    .find(({ row }) => row.title === 'drafts@example.invalid')
    .detail.fields.find(({ label }) => label === 'Usage').value,
  'No reading yet. Select Refresh Claude usage.',
);
const remoteItems = testProfiles(
  {
    ...hostStatus,
    hosts: [
      { host: status.host, status: { ...status, accounts: [] } },
      { host: 'peer', status: { ...status, accounts: [hookMissing] } },
    ],
  },
  'peer',
);
assert.equal(
  remoteItems[0].detail.fields.find(({ label }) => label === 'Usage').value,
  'Run dojo daemon install on this host.',
);

const reportedEmpty = account('empty', 'claude', {
  source: 'claude-usage-report',
  observedAt,
  fiveHour: null,
  sevenDay: null,
  reportedMeterCount: 0,
});
const emptyStatus = { ...status, accounts: [reportedEmpty] };
const [emptyItem] = testProfiles(
  { ...hostStatus, hosts: [{ host: status.host, status: emptyStatus }] },
  null,
);
assert.deepEqual(emptyItem.row.metrics, []);
assert.ok(
  emptyItem.detail.fields.some(
    ({ label, value }) => label === 'Quota windows' && value === 'None reported',
  ),
);
const emptyCli = formatStatus(emptyStatus).join('\n');
assert.match(emptyCli, /Claude reported no quota windows/);
assert.doesNotMatch(emptyCli, /(5h|7d) used|Unlimited/);
const nativeFailure = {
  ...hookMissing,
  usageCollection: {
    ...hookMissing.usageCollection,
    native: { state: 'unsupported', message: 'Update Claude Code.' },
  },
};
assert.equal(usageHint(nativeFailure, true, 'Refresh.'), 'Update Claude Code.');
const nativeChecking = {
  ...noReading,
  usageCollection: {
    state: 'waiting',
    native: { state: 'checking', message: 'Checking Claude usage…' },
  },
};
assert.equal(usageHint(nativeChecking, true, 'Refresh.'), 'Refresh.');
const checkingData = {
  ...hostStatus,
  hosts: [
    {
      host: status.host,
      status: { ...status, accounts: [{ ...nativeChecking, usage: nativeReport }] },
    },
  ],
};
const checkDetail = testProfiles(checkingData)[0].detail;
assert.ok(checkDetail.fields.some(({ label }) => label === 'Usage reading'));
assert.ok(!checkDetail.fields.some(({ value }) => value.includes('Checking Claude usage')));

const defaultClaude = { ...account('main', 'claude', nativeReport), email: 'same@example.invalid' };
const defaultCodex = { ...account('main', 'codex', codex), desktop: { available: true } };
const profileData = {
  ...hostStatus,
  hosts: [
    {
      host: status.host,
      status: { ...status, accounts: [defaultClaude, defaultCodex, noReading] },
    },
    { host: 'cloud.main', status: { ...status, accounts: [{ ...defaultClaude, name: 'work' }] } },
  ],
};
const localProfiles = testProfiles(profileData, undefined, true);
const localDefault = localProfiles.find(({ row }) => row.tool === 'claude' && row.defaultProfile);
assert.equal(localDefault.detail.title, 'same@example.invalid · default');
assert.equal(localDefault.row.title, 'same@example.invalid');
assert.match(
  localDefault.detail.fields.find(({ label }) => label === 'Profile').value,
  /profile on this machine/,
);
assert.match(
  localDefault.detail.fields.find(({ label }) => label === 'Desktop sign-in').value,
  /usual Claude Desktop profile/,
);
assert.match(
  localProfiles
    .find(({ row }) => row.title === 'drafts@example.invalid')
    .detail.fields.find(({ label }) => label === 'Desktop sign-in').value,
  /own sign-in.*first use/,
);
assert.match(
  localProfiles
    .find(({ row }) => row.tool === 'codex')
    .detail.fields.find(({ label }) => label === 'Desktop sign-in').value,
  /CLI login/,
);
const remoteProfile = testProfiles(profileData, 'cloud.main', true)[0];
assert.equal(remoteProfile.detail.title, 'same@example.invalid');
assert.ok(!remoteProfile.detail.fields.some(({ label }) => label === 'Desktop sign-in'));
const mixedDefault = accountItems(profileData, null, 'overview', new Map()).find(
  ({ row }) => row.tool === 'claude' && row.title === 'same@example.invalid',
);
assert.equal(mixedDefault.row.defaultProfile, true);
assert.equal(
  accountItems(profileData, 'cloud.main', 'overview', new Map())[0].row.defaultProfile,
  false,
);
assert.deepEqual(
  mixedDefault.entity.entries.map((p) => p.account.name),
  ['main', 'work'],
);
assert.equal(mixedDefault.row.subtitle, 'Signed in on 2 hosts');
const geometry = {
  ...model,
  rows: [localDefault.row],
  detail: { ...localDefault.detail, actions: [] },
  selected: localDefault.row.id,
  problems: { id: 'problems', label: 'Problems 0' },
};
const stripStyle = (line) => line.replace(/\x1b\[[0-9;]*m/g, '');
for (const [width, height] of [
  [38, 14],
  [57, 20],
  [64, 24],
  [80, 24],
  [94, 25],
  [108, 32],
]) {
  const dimensions = { width, height };
  const before = renderView(geometry, dimensions);
  const during = renderView({ ...geometry, activity: 1 }, dimensions);
  const changedCount = renderView(
    { ...geometry, problems: { id: 'problems', label: 'Problems 12' } },
    dimensions,
  );
  const initial = renderView({ ...geometry, rows: [], detail: undefined, summary: [] }, dimensions);
  assert.deepEqual(before.targets, during.targets);
  assert.deepEqual(before.targets, changedCount.targets);
  assert.deepEqual(before.lines.slice(0, -1), during.lines.slice(0, -1));
  assert.equal(
    stripStyle(before.lines.at(-1)).slice(20, width - 2),
    stripStyle(during.lines.at(-1)).slice(20, width - 2),
  );
  assert.deepEqual(initial.roster, before.roster);
}
assert.match(
  renderView(geometry, { width: 80, height: 24 }).lines.map(stripStyle).join('\n'),
  /same@example\.invalid/,
);

const projectFailure = {
  ...defaultClaude,
  rcProjects: [
    { folder: '/srv/main', primary: true, state: 'running' },
    {
      folder: '/srv/extra',
      primary: false,
      state: 'unavailable',
      message: 'The project directory is missing.',
    },
    { folder: '/srv/paused', primary: false, state: 'stopped' },
  ],
};
const projectHost = (daemon, server = projectFailure.server) =>
  machines({
    ...hostStatus,
    hosts: [
      {
        host: 'project-fixture',
        status: { ...status, daemon, accounts: [{ ...projectFailure, server }] },
      },
    ],
  });
const projectIssues = dashboardProblems(projectHost(status.daemon), new Map());
assert.equal(projectIssues.length, 1);
assert.equal(projectIssues[0].source, 'Remote Control project');
assert.equal(projectIssues[0].message, '/srv/extra · The project directory is missing.');
assert.equal(projectIssues[0].entry.account.name, 'main');
assert.equal(projectIssues[0].host.status.host, status.host);
assert.deepEqual(
  dashboardProblems(projectHost(null), new Map()).map(({ source }) => source),
  ['Daemon'],
);
projectFailure.rcProjects[0].state = 'unavailable';
assert.deepEqual(
  dashboardProblems(projectHost(status.daemon, { state: 'unavailable' }), new Map()).map(
    ({ source }) => source,
  ),
  ['Remote Control project', 'Remote Control project'],
);
assert.doesNotMatch(text, /signed-out · Run dojo usage refresh/);
assert.equal(status.accounts[2].usage.individualCreditLimit.used, '7237.752271056175');
console.log(
  'PASS 80- and 108-column quotas used, separate rounded credits, fixed-edge percentages and scoped missing-reading copy',
);
