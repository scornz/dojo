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
assert.equal(claude.row.defaultProfile, undefined);
assert.equal(claude.row.subtitle, 'Signed in on 3 hosts');
assert.deepEqual(
  claude.row.metrics.map((m) => [m.label, m.value]),
  [['7d used', '0%']],
);
assert.match(
  claude.detail.fields.find((m) => m.label === 'Usage reading').value,
  /peer-two \/ main/,
);
assert.ok(!claude.detail.fields.some((m) => m.label.includes('USD')));
assert.equal(claude.entity.entries.length, 3);
assert.deepEqual(
  identityPlacements(data, 'claude', mail).map(accountKey),
  claude.entity.entries.map(accountKey),
);
const localProfile = profileItem(claude.entity.entries[0]);
assert.equal(localProfile.detail.title, 'main · Default profile');
assert.ok(localProfile.detail.fields.some((m) => m.label.includes('USD')));
assert.equal(codex.row.subtitle, 'Signed in on 2 hosts');
assert.deepEqual(codex.row.metrics, []);
assert.match(codex.detail.fields[0].value, /workspace usage/i);
assert.deepEqual(
  codex.entity.entries.map(
    (p) => profileItem(p).detail.fields.find((m) => m.label === 'Workspace credits').value,
  ),
  ['70 credits', '5 credits'],
);
const sameDisplayName = {
  ...data,
  hosts: [
    data.hosts[0],
    machine('peer-one', [
      { ...codexB, usage: { ...codexB.usage, workspaceName: 'First workspace' } },
    ]),
  ],
};
const sameName = overview(sameDisplayName).find((r) => r.row.tool === 'codex');
assert.deepEqual(sameName.row.metrics, []);
assert.equal(sameName.row.badge, 'Usage by profile');
assert.ok(!sameName.detail.fields.some((f) => f.label === 'Workspace credits'));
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
  /laptop · local \/ main/,
);
const missingWorkspace = {
  ...data,
  hosts: [
    data.hosts[0],
    machine('peer-one', [{ ...codexB, usage: { ...codexB.usage, workspaceName: undefined } }]),
  ],
};
assert.deepEqual(overview(missingWorkspace).find((r) => r.row.tool === 'codex').row.metrics, []);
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
  'PASS dashboard groups verified provider identities across host aliases and keeps workspace readings and unsigned profiles scoped',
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
