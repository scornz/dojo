import assert from 'node:assert/strict';
import {
  accountItems,
  accountKey,
  identityKey,
  identityPlacements,
  machines,
  metrics,
  placements,
  profileItem,
  verifiedIdentity,
} from '../apps/cli/src/tui/presentation.ts';
import { DashboardController } from '../apps/cli/src/tui/controller.ts';
const now = Date.now(),
  time = (n) => new Date(now + n).toISOString(),
  mail = 'shared@example.invalid';
const usage = (source, minutes, pct, other = {}) => ({
  source,
  observedAt: time(-minutes * 60000),
  fiveHour: null,
  sevenDay: { percent: pct, resetsAt: time(86400000) },
  ...other,
});
const account = (tool, name, email, reading, auth = 'signed_in') => ({
  tool,
  name,
  email,
  usage: reading,
  auth,
  server: { state: 'running' },
});
const machine = (host, accounts, online = true) => ({
  host,
  status: {
    schema: 1,
    host,
    daemon: online ? { pid: 42, version: '0.1.0', product: 'dojo' } : null,
    updatedAt: time(0),
    accounts,
  },
});
const claudeA = account(
  'claude',
  'main',
  'SHARED@EXAMPLE.INVALID',
  usage('claude-status-line', 3, 16, {
    fiveHour: { percent: 70, resetsAt: time(3600000) },
    gatewaySpendLimit: {
      currency: 'USD',
      period: 'weekly',
      usedPercent: null,
      estimatedUsed: 7,
      limit: 20,
      resetsAt: null,
    },
  }),
);
const claudeB = account(
  'claude',
  'team',
  ' shared@example.invalid ',
  usage('claude-usage-report', 2, 40),
);
const claudeC = account('claude', 'main', mail, usage('claude-usage-report', 1, 0));
const credits = (balance) => ({ unit: 'credits', hasCredits: true, unlimited: false, balance });
const codexA = account(
  'codex',
  'main',
  mail,
  usage('codex-app-server', 2, 10, {
    workspaceName: 'First workspace',
    workspaceCredits: credits('70'),
  }),
);
const codexB = account(
  'codex',
  'studio',
  mail,
  usage('codex-app-server', 1, 85, {
    workspaceName: 'Second workspace',
    workspaceCredits: credits('5'),
  }),
);
const data = {
  schema: 1,
  accounts: [],
  hosts: [
    machine('laptop', [
      claudeA,
      codexA,
      account('claude', 'unused', mail, claudeA.usage, 'signed_out'),
    ]),
    machine('peer-one', [claudeB, codexB, { ...claudeA, name: 'changing', changePending: true }]),
    machine('peer-two', [claudeC, account('codex', 'unconfirmed', mail, codexB.usage, 'unknown')]),
    machine('stopped', [claudeA], false),
    { host: 'offline', state: 'unavailable', error: 'Dojo did not answer.' },
  ],
};
const overview = (input) => accountItems(input, null, 'overview', new Map());
const [claude, codex] = overview(data);
assert.equal(overview(data).length, 2);
assert.equal(claude.row.id, identityKey('claude', mail));
assert.equal(codex.row.id, identityKey('codex', mail));
assert.equal(claude.row.title, mail);
assert.equal(claude.row.defaultProfile, true);
assert.equal(claude.row.subtitle, 'Signed in on 3 hosts');
assert.deepEqual(
  claude.row.metrics.map((m) => [m.label, m.value]),
  [['7d used', '0%']],
);
assert.match(claude.detail.fields.find((m) => m.label === 'Usage reading').value, /peer-two$/);
assert.ok(!claude.detail.fields.some((m) => m.label.includes('USD')));
assert.equal(claude.entity.entries.length, 3);
assert.deepEqual(
  identityPlacements(data, 'claude', mail).map(accountKey),
  claude.entity.entries.map(accountKey),
);
const localProfile = profileItem(claude.entity.entries[0]);
assert.equal(localProfile.detail.title, claudeA.email + ' · default');
assert.ok(localProfile.detail.fields.some((m) => m.label.includes('USD')));
assert.equal(codex.row.subtitle, 'Signed in on 2 hosts');
const field = (item, label) => item.detail.fields.find((m) => m.label === label)?.value;
assert.deepEqual(
  codex.row.metrics.map((m) => [m.label, m.value]),
  [['7d used', '85%']],
);
assert.equal(codex.row.badge, undefined);
assert.equal(field(codex, 'Workspace'), 'Second workspace');
assert.equal(field(codex, 'Workspace credits'), '5 credits');
assert.match(field(codex, 'Usage reading'), /peer-one$/);
assert.deepEqual(
  codex.entity.entries.map((p) => field(profileItem(p), 'Workspace credits')),
  ['70 credits', '5 credits'],
);
console.log('PASS the dashboard shows Codex usage per account from the freshest host');
assert.equal(claude.detail.title, mail + ' · default');
const scoped = (alias) => accountItems(data, alias, 'overview', new Map());
assert.deepEqual(
  scoped('peer-one').map((i) => [i.row.defaultProfile, i.detail.title]),
  [
    [false, mail],
    [false, mail],
  ],
);
assert.equal(scoped('peer-two')[0].detail.title, mail + ' · default');
console.log('PASS the Overview marks the default account of the host in scope');
const oneObservation = {
  ...data,
  hosts: [data.hosts[0], machine('peer-one', [{ ...codexB, usage: undefined }])],
};
const picked = overview(oneObservation).find((r) => r.row.tool === 'codex');
assert.deepEqual(
  picked.row.metrics.map((m) => m.value),
  ['10%'],
);
assert.equal(picked.detail.fields.find((m) => m.label === 'Workspace credits').value, '70 credits');
assert.match(
  picked.detail.fields.find((m) => m.label === 'Usage reading').value,
  /laptop · local$/,
);
const stale = overview({
  ...data,
  hosts: [machine('laptop', [{ ...claudeA, usage: usage('claude-status-line', 20, 1) }])],
})[0];
assert.deepEqual(
  stale.row.metrics.map((m) => [m.value, m.tone]),
  [['1%', 'muted']],
);
assert.match(field(stale, 'Usage reading'), /\(old\)/);
assert.doesNotMatch(field(claude, 'Usage reading'), /\(old\)/);
console.log('PASS readings older than 15 minutes look old in the dashboard');
const slots = placements(machines(data));
assert.ok(slots.some((p) => p.account.name === 'unused'));
assert.equal(slots.filter((p) => verifiedIdentity(p)).length, 5);
const offline = slots.find((p) => p.host.alias === 'stopped');
assert.equal(verifiedIdentity(offline), undefined);
assert.deepEqual(profileItem(offline).row.metrics, []);
assert.equal(
  profileItem(offline).detail.fields.find((f) => f.label === 'CLI sign-in').value,
  'unreported',
);
const pending = slots.find((p) => p.account.changePending);
assert.equal(
  profileItem(pending).detail.fields.find((f) => f.label === 'CLI sign-in').value,
  'setup in progress',
);
assert.equal(metrics(data, null).find((m) => m.id === 'summary:accounts').value, '2');
const local = accountItems(data, undefined, 'overview', new Map());
assert.equal(local[0].row.subtitle, 'Signed in on 3 hosts');
const unavailableOnly = {
  ...data,
  hosts: [
    machine('laptop', [{ ...claudeA, auth: 'signed_out' }]),
    machine('peer-one', [claudeB], false),
    { host: 'peer-two', state: 'unavailable', error: 'Dojo did not answer.' },
  ],
};
assert.equal(overview(unavailableOnly).length, 0);
assert.equal(accountItems(unavailableOnly, null, 'hosts', new Map()).length, 3);
assert.equal(placements(machines(unavailableOnly)).length, 2);
console.log(
  'PASS dashboard groups verified provider identities across host aliases and keeps unsigned profiles scoped',
);

const reading = {
  ...data,
  hosts: [
    ...data.hosts,
    { host: 'later', state: 'connecting' },
    {
      host: 'locked',
      state: 'sign_in_needed',
      error: 'Sign-in needed. Run dojo host connect locked.',
    },
  ],
};
assert.equal(overview(reading)[0].row.subtitle, 'Signed in on 3 hosts · 1 connecting');
assert.equal(metrics(reading, null).find((m) => m.id === 'summary:accounts').value, '2+');
const roster = new Map(
  accountItems(reading, null, 'hosts', new Map()).map((item) => [item.row.title, item.row]),
);
assert.deepEqual(
  ['later', 'locked', 'offline'].map((host) => [roster.get(host).badge, roster.get(host).subtitle]),
  [
    ['connecting', 'SSH host'],
    ['sign in needed', 'Sign-in needed. Run dojo host connect locked.'],
    ['unavailable', 'Dojo did not answer.'],
  ],
);
console.log(
  'PASS dashboard marks hosts still connecting and keeps account counts open until every host answers',
);

const notInstalled = 'Codex is not installed for this Mac user. Install it, then refresh.';
const mac = {
  ...data,
  hosts: [
    machine('laptop', [
      { ...claudeA, desktop: { available: true } },
      { ...codexA, desktop: { available: false, reason: notInstalled } },
    ]),
    data.hosts[1],
  ],
};
const executed = [];
const dashboard = () => {
  const noop = () => {};
  const hooks = { paint: noop, refresh: noop, saveTheme: noop, saveReducedMotion: noop };
  const c = new DashboardController(
    { ...hooks, loadSessions: noop, quit: noop, execute: (a) => executed.push(a) },
    false,
    '/unused',
  );
  c.data = mac;
  return c;
};
const press = (c, id) => {
  c.model();
  c.focus = id;
  c.input({ key: 'enter' });
};
const labels = (c) => c.model().detail.actions.map((a) => a.label);
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const runOn = (value) => Object.defineProperty(process, 'platform', { value });
try {
  runOn('linux');
  assert.deepEqual(labels(dashboard()), []);
  runOn('darwin');
  const c = dashboard();
  const [open] = c.model().detail.actions;
  assert.equal(open.label, 'Open desktop app');
  press(c, open.id);
  assert.deepEqual(executed, [{ kind: 'desktop', tool: 'claude', account: 'main' }]);
  c.input({ text: 'j' });
  const codexDetail = c.model().detail;
  assert.equal(codexDetail.title, mail + ' · default');
  assert.deepEqual(codexDetail.actions, []);
  assert.deepEqual(codexDetail.fields.at(-1), {
    label: 'Desktop',
    value: notInstalled,
    tone: 'warn',
  });
  c.input({ text: 'k' });
  const local = placements(machines(mac))[0];
  press(c, 'detail:profile:' + accountKey(local));
  assert.equal(c.model().detail.title, claudeA.email + ' · default');
  assert.ok(labels(c).includes('Open desktop app'));
  const elsewhere = 'away@example.invalid';
  const away = dashboard();
  away.data = {
    ...mac,
    hosts: [mac.hosts[0], machine('peer-one', [account('claude', 'work', elsewhere, undefined)])],
  };
  const remoteOnly = away.model().detail;
  assert.equal(remoteOnly.title, elsewhere);
  assert.deepEqual(remoteOnly.fields.at(-1), {
    label: 'Desktop',
    value: 'Sign in to this account on this Mac first.',
  });
  assert.deepEqual(labels(away), ['Sign in on this Mac']);
  press(away, remoteOnly.actions[0].id);
  assert.deepEqual(executed.at(-1), { kind: 'add-account', tool: 'claude' });
  runOn('linux');
  assert.deepEqual(labels(away), []);
  assert.ok(!away.model().detail.fields.some((m) => m.label === 'Desktop'));
} finally {
  Object.defineProperty(process, 'platform', platform);
}
console.log(
  'PASS overview accounts open the local desktop app on macOS, show why it is unavailable or needs a Mac sign-in, and keep the profile button',
);

const hosts = dashboard();
hosts.data = { ...reading, hosts: [reading.hosts[0], ...reading.hosts.slice(-2)] };
hosts.page = 'hosts';
hosts.model();
hosts.input({ text: 'j' });
assert.deepEqual(labels(hosts), ['Forget host']);
hosts.input({ text: 'j' });
assert.deepEqual(labels(hosts), ['Reconnect', 'Forget host']);
press(hosts, 'detail:connect');
assert.deepEqual(executed.at(-1), { kind: 'connect-host', host: 'locked' });
console.log('PASS a host that needs sign-in offers Reconnect, which opens SSH in the terminal');
