import './usage-render.mjs';
import './dashboard-identities.mjs';
import './tui-layout.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  claudeNativeReading,
  claudeReading,
  codexReading,
  currentReading,
} from '../apps/cli/src/usage/reading.ts';
import { withUsageHook, withoutUsageHook } from '../apps/cli/src/usage/install.ts';
import { billingDetails } from '../apps/cli/src/usage/display.ts';
import { combineClaudeUsage, cachedUsage, UsagePoller } from '../apps/cli/src/usage/sources.ts';
import { createContext } from '../apps/cli/src/core/context.ts';
import { readDashboard, readDashboardSessions } from '../apps/cli/src/tui/data.ts';
import { runDashboardAction } from '../apps/cli/src/tui/actions.ts';

const managed = JSON.parse(withUsageHook('{}'));
delete managed.statusLine.refreshInterval;
assert.equal(JSON.parse(withUsageHook(JSON.stringify(managed))).statusLine.refreshInterval, 60);
managed.statusLine.refreshInterval = 17;
assert.equal(withUsageHook(JSON.stringify(managed)), JSON.stringify(managed));
assert.equal(
  JSON.parse(
    withUsageHook(
      JSON.stringify({ statusLine: { type: 'command', command: 'cat', refreshInterval: 29 } }),
    ),
  ).statusLine.refreshInterval,
  29,
);
const settings = '{\n  "theme": "dark"\n}\n';
assert.deepEqual(JSON.parse(withoutUsageHook(withUsageHook(settings))), { theme: 'dark' });
assert.equal(withoutUsageHook(settings), settings);
const capture = new Date('2026-01-01T00:00:00Z'),
  later = capture.getTime() + 16 * 60_000;
const weekly = claudeReading(
  { rate_limits: { seven_day: { used_percentage: 0 } }, cost: { total_cost_usd: 599 } },
  capture,
);
assert.equal(weekly.fiveHour, null);
assert.equal(weekly.sevenDay.percent, 0);
assert.equal(weekly.gatewaySpendLimit, undefined);
assert.equal(claudeReading({ cost: { total_cost_usd: 599 } }, capture), undefined);
const gateway = claudeReading({ rate_limits: { spend_limit: { used_percentage: 101 } } }, capture);
assert.equal(gateway.gatewaySpendLimit.estimatedUsed, null);
assert.equal(gateway.gatewaySpendLimit.limit, null);
assert.equal(gateway.gatewaySpendLimit.usedPercent, 101);
assert.equal(currentReading(gateway, later), undefined);
const credits = codexReading(
  {
    rateLimits: {
      primary: null,
      secondary: null,
      credits: { hasCredits: true, unlimited: true, balance: null },
      individualLimit: {
        used: '0',
        limit: '5',
        remainingPercent: 100,
        resetsAt: capture.getTime() / 1000 + 3600,
      },
    },
  },
  capture,
  'Fixture',
);
assert.equal(credits.fiveHour, null);
assert.equal(credits.workspaceCredits.unlimited, true);
assert.ok(
  billingDetails('codex', credits).some(
    (f) => f.label === 'Workspace credits' && f.value === 'Unlimited',
  ),
);
assert.equal(credits.individualCreditLimit.used, '0');
const restricted = codexReading(
  { rateLimits: { individualLimit: { remainingPercent: 56 } } },
  capture,
);
assert.deepEqual(restricted.individualCreditLimit, {
  unit: 'credits',
  period: 'monthly',
  remainingPercent: 56,
  used: null,
  limit: null,
  resetsAt: null,
});
const zero = codexReading(
  { rateLimits: { credits: { hasCredits: false, unlimited: false, balance: '0' } } },
  capture,
);
const hidden = codexReading(
  { rateLimits: { credits: { hasCredits: true, unlimited: false, balance: null } } },
  capture,
);
assert.equal(zero.workspaceCredits.balance, '0');
assert.equal(hidden.workspaceCredits.balance, null);
assert.ok(billingDetails('codex', hidden).some((f) => f.value === 'Available'));
assert.equal(
  currentReading(
    {
      source: 'claude-status-line',
      observedAt: capture.toISOString(),
      fiveHour: null,
      sevenDay: { percent: 10, resetsAt: null },
    },
    capture.getTime(),
  ).sevenDay.percent,
  10,
);
const spendOnly = claudeReading(
  { rate_limits: { spend_limit: { used_usd: 0, limit_usd: 0, period: 'monthly' } } },
  capture,
);
assert.equal(spendOnly.fiveHour, null);
assert.equal(spendOnly.sevenDay, null);
assert.equal(spendOnly.gatewaySpendLimit.limit, 0);
assert.equal(spendOnly.gatewaySpendLimit.estimatedUsed, 0);
assert.equal(currentReading(credits, later), undefined);
const unrelated = codexReading(
  {
    rateLimits: { limitId: 'other', credits: { hasCredits: true, unlimited: true, balance: null } },
  },
  capture,
);
assert.equal(unrelated, undefined);
const nowForReport = new Date();
const row = (kind, percent) => ({
  kind,
  percent,
  resets_at: new Date(+nowForReport + 3600_000).toISOString(),
});
const raw = (limits) => ({
  rate_limits_available: true,
  session: { total_cost_usd: 123456 },
  rate_limits: { limits },
});
const explicitEmpty = claudeNativeReading(raw([]), nowForReport);
assert.equal(explicitEmpty.reportedMeterCount, 0);
assert.equal(claudeNativeReading(raw([null]), nowForReport), undefined);
assert.equal(claudeNativeReading(raw([row('weekly_scoped', 99)]), nowForReport), undefined);
assert.equal(claudeNativeReading(raw([row('weekly_all', 1000)]), nowForReport), undefined);
const paid = claudeNativeReading(
  {
    ...raw([]),
    rate_limits: {
      extra_usage: { is_enabled: true, used_credits: 0, monthly_limit: null, currency: 'JPY' },
    },
  },
  nowForReport,
);
assert.equal(paid.personalUsageCredits.usedMinor, 0);
assert.equal(paid.personalUsageCredits.monthlyLimitMinor, null);
assert.equal(paid.personalUsageCredits.currency, 'JPY');
const oldTerm = claudeReading(
  {
    rate_limits: {
      five_hour: { used_percentage: 74 },
      seven_day: { used_percentage: 90 },
      spend_limit: { used_usd: 7 },
    },
  },
  new Date(+nowForReport - 1000),
);
const weeklyOnly = claudeNativeReading(
  raw([row('weekly_scoped', 99), row('weekly_all', 0)]),
  nowForReport,
);
const picked = combineClaudeUsage(oldTerm, weeklyOnly);
assert.equal(picked.fiveHour, null);
assert.equal(picked.sevenDay.percent, 0);
assert.equal(picked.gatewaySpendLimit.estimatedUsed, 7);
assert.equal(picked.gatewaySpendLimit.observedAt, oldTerm.observedAt);
assert.equal(combineClaudeUsage(oldTerm, explicitEmpty).fiveHour, null);
assert.equal(combineClaudeUsage(oldTerm, paid).fiveHour.percent, 74);
const home = await mkdtemp('/tmp/dojo-ui-');
try {
  const bin = join(home, 'bin'),
    peer = join(home, 'peer'),
    config = join(home, '.dojo');
  await Promise.all([
    mkdir(bin),
    mkdir(config),
    mkdir(join(peer, '.local/bin'), { recursive: true }),
  ]);
  await writeFile(
    join(config, 'config.toml'),
    'hosts=["test-host"]\nhostFolder="/tmp"\n[[accounts]]\ntool="claude"\nname="work"\n',
  );
  await writeFile(
    join(bin, 'ssh'),
    [
      '#!/bin/sh',
      'set -eu',
      'for arg do cmd=$arg; done',
      'export HOME="$TEST_PEER"',
      'case " $* " in *" -t "*) echo interactive > "$HOME/stdio";; *) echo captured > "$HOME/stdio";; esac',
      'exec /bin/sh -c "$cmd"',
    ].join('\n'),
    { mode: 0o700 },
  );
  await writeFile(
    join(peer, '.local/bin/dojo'),
    [
      '#!/bin/sh',
      'set -eu',
      `if [ "$1 $2" = "--json version" ]; then echo '{"product":"dojo","version":"0.1.0"}'; exit; fi`,
      'if [ "$1 $2" = "--json status" ]; then cat "$HOME/status.json"; exit; fi',
      'if [ "$1 $2" = "--json session" ]; then cat "$HOME/sessions.json"; exit; fi',
      'printf "%s\\0" "$@" > "$HOME/args"',
    ].join('\n'),
    { mode: 0o700 },
  );
  const context = createContext({
    env: { HOME: home, PATH: bin + ':/usr/bin:/bin', DOJO_NO_UPDATE: '1', TEST_PEER: peer },
  });
  for (const fromDir of [undefined, "/example/Jane's local release"]) {
    let call;
    const recorder = {
      ...context,
      runner: {
        ...context.runner,
        spawn: async (args) => {
          call = args.slice(args.indexOf('host'));
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    };
    await runDashboardAction(recorder, { kind: 'add-host', host: 'preview', fromDir });
    assert.deepEqual(call, ['host', 'add', 'preview', ...(fromDir ? ['--from-dir', fromDir] : [])]);
  }
  let usageCall;
  await runDashboardAction(
    {
      ...context,
      runner: {
        ...context.runner,
        spawn: async (argv) => {
          usageCall = argv.slice(argv.indexOf('usage'));
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    },
    { kind: 'refresh-claude-usage', account: 'main' },
  );
  assert.deepEqual(usageCall, ['usage', 'refresh', 'claude', 'main', '--background']);
  const now = new Date().toISOString();
  const legacy = join(config, 'codex', 'legacy');
  await mkdir(legacy, { recursive: true });
  await writeFile(
    join(legacy, 'usage.json'),
    JSON.stringify({
      email: 'legacy@example.invalid',
      usage: {
        source: 'codex-app-server',
        observedAt: now,
        fiveHour: null,
        sevenDay: { percent: 14, resetsAt: null },
      },
    }),
  );
  const oldCache = await cachedUsage(context, {
    tool: 'codex',
    name: 'legacy',
    email: 'legacy@example.invalid',
  });
  assert.equal(oldCache.sevenDay.percent, 14);
  assert.equal(oldCache.workspaceCredits, undefined);
  const unverified = {
    ...oldCache,
    workspaceName: 'Prior workspace',
    workspaceCredits: { unit: 'credits', hasCredits: true, unlimited: true, balance: null },
  };
  await writeFile(
    join(legacy, 'usage.json'),
    JSON.stringify({ email: 'legacy@example.invalid', usage: unverified }),
  );
  const stopped = await new UsagePoller().read(context, {
    tool: 'codex',
    name: 'legacy',
    email: 'legacy@example.invalid',
  });
  assert.equal(stopped.sevenDay.percent, 14);
  assert.equal(stopped.workspaceCredits, undefined);
  assert.equal(
    currentReading(
      {
        ...oldCache,
        fiveHour: { percent: 48, resetsAt: '2099-01-01T00:00:00.000Z' },
        sevenDay: null,
      },
      Date.parse(now) + 6 * 3600000,
    ),
    undefined,
  );
  assert.equal(
    await cachedUsage(context, {
      tool: 'codex',
      name: 'legacy',
      email: 'different@example.invalid',
    }),
    undefined,
  );
  const account = {
    name: 'work',
    tool: 'claude',
    server: { state: 'running' },
    sessions: { live: 0, waiting: 0 },
    usage: {
      source: 'claude-status-line',
      observedAt: now,
      fiveHour: { percent: 10, resetsAt: '2000-01-01T00:00:00.000Z' },
      sevenDay: { percent: 12, resetsAt: null },
    },
  };
  await writeFile(
    join(peer, 'status.json'),
    JSON.stringify({
      schema: 1,
      host: 'remote-machine',
      daemon: { pid: 42, version: '0.1.0', product: 'dojo' },
      updatedAt: now,
      accounts: [account],
    }),
  );
  const report = { host: 'remote-machine', unavailable: [], live: [], recent: [] };
  await writeFile(join(peer, 'sessions.json'), JSON.stringify(report));
  let local;
  const data = await readDashboard(context, (partial) => {
    local = partial;
  });
  assert.deepEqual(local.hosts[1], { host: 'test-host', state: 'connecting' });
  assert.equal(local.hosts[0].status.daemon, null);
  assert.equal(local.hosts[0].status.accounts[0].sessions, undefined);
  assert.equal(data.hosts[1].host, 'test-host');
  const observed = data.hosts[1].status.accounts[0];
  assert.equal(observed.usage.fiveHour, null);
  assert.equal(observed.usage.sevenDay.percent, 12);
  assert.deepEqual(observed.sessions, { live: 0, waiting: 0 });
  let refreshing;
  await readDashboard(context, (partial) => (refreshing ??= partial), undefined, {
    previous: data,
  });
  assert.equal(refreshing.hosts[1].status, data.hosts[1].status);
  assert.deepEqual(await readDashboardSessions(context, 'test-host'), report);

  const cachedDesktop = structuredClone(data);
  cachedDesktop.hosts[0].status.accounts[0].desktop = { available: true };
  const inspectDesktop = async (_, tool) =>
    tool === 'claude'
      ? new Map([
          ['work', { kind: 'blocked', reason: 'The selected window could not be verified.' }],
        ])
      : new Map();
  for (const sameIdentity of [true, false]) {
    const previous = structuredClone(cachedDesktop);
    if (!sameIdentity) previous.hosts[0].status.accounts[0].email = 'different@example.invalid';
    let initial;
    const done = await readDashboard(context, (snapshot) => (initial = snapshot), undefined, {
      previous,
      inspectDesktop,
    });
    assert.deepEqual(
      initial.hosts[0].status.accounts[0].desktop,
      sameIdentity ? { available: true } : undefined,
    );
    assert.deepEqual(done.hosts[0].status.accounts[0].desktop, {
      available: false,
      reason: 'The selected window could not be verified.',
    });
    assert.equal(done.hosts[1].status.accounts[0].desktop, undefined);
  }
  await runDashboardAction(context, {
    kind: 'resume',
    account: 'work',
    host: 'test-host',
    id: 'sample',
    folder: "~/Jane's work",
  });
  assert.deepEqual((await readFile(join(peer, 'args'), 'utf8')).split('\0'), [
    'session',
    'resume',
    '--account',
    'work',
    '--folder',
    "~/Jane's work",
    '--',
    'sample',
    '',
  ]);
  const auth = { ready() {}, update() {} };
  // The dashboard asks for JSON, so dojo leaves its follow-up questions to the dashboard.
  for (const [action, args] of [
    [{ kind: 'add-account', tool: 'codex', host: 'test-host' }, ['add', 'codex']],
    [
      { kind: 'login', tool: 'codex', account: 'work', host: 'test-host' },
      ['login', 'codex', 'work'],
    ],
  ]) {
    await runDashboardAction(context, action, auth);
    assert.deepEqual((await readFile(join(peer, 'args'), 'utf8')).split('\0'), [
      '--json',
      ...args,
      '',
    ]);
    assert.equal((await readFile(join(peer, 'stdio'), 'utf8')).trim(), 'interactive');
  }
  for (const kind of ['resume', 'continue', 'close']) {
    await runDashboardAction(context, {
      kind,
      account: 'work',
      host: 'test-host',
      id: 'sample-id',
    });
    assert.deepEqual((await readFile(join(peer, 'args'), 'utf8')).split('\0'), [
      'session',
      kind,
      '--account',
      'work',
      '--',
      'sample-id',
      '',
    ]);
    assert.equal((await readFile(join(peer, 'stdio'), 'utf8')).trim(), 'captured');
  }
  const registry = join(config, 'config.toml');
  const savedRegistry = await readFile(registry, 'utf8');
  await runDashboardAction(context, { kind: 'remove-host', host: 'test-host' });
  assert.ok(!(await readFile(registry, 'utf8')).includes('test-host'));
  await writeFile(registry, savedRegistry);
  await assert.rejects(readDashboardSessions(context, 'removed-host'), /removed/);
  await assert.rejects(
    runDashboardAction(
      context,
      {
        kind: 'login',
        tool: 'claude',
        account: 'work',
        host: 'removed-host',
      },
      auth,
    ),
    /removed/,
  );
  const file = join(config, 'config.toml');
  const previous = await readFile(file, 'utf8');
  await writeFile(file, previous.replace('["test-host"]', '["slow","test-host","off","another"]'));
  let releaseSlow;
  const slow = new Promise((resolve) => {
    releaseSlow = resolve;
  });
  let running = 0,
    peak = 0,
    early = false;
  const network = {
    ...context,
    runner: {
      start: context.runner.start.bind(context.runner),
      async spawn(args, options) {
        // Desktop inspection can run locally alongside the SSH reads on macOS.
        if (args[0] !== 'ssh') return { code: 1, stdout: '', stderr: '' };
        const host = args[args.indexOf('--') + 1];
        running++;
        peak = Math.max(peak, running);
        try {
          if (host === 'slow') await slow;
          if (host === 'off') return { code: 1, stdout: '', stderr: '' };
          return await context.runner.spawn(args, options);
        } finally {
          running--;
        }
      },
    },
  };
  const fallback = setTimeout(() => releaseSlow(), 5000);
  try {
    await readDashboard(network, undefined, (partial) => {
      if (
        !early &&
        partial.hosts.some((h) => h.host === 'off' && h.state === 'unavailable' && h.error) &&
        partial.hosts.some((h) => h.host === 'test-host' && h.status)
      ) {
        early = partial.hosts.some((h) => h.host === 'slow' && h.state === 'connecting');
        releaseSlow();
      }
    });
  } finally {
    clearTimeout(fallback);
  }
  assert.ok(early, 'Healthy and unavailable peers should both arrive before a slow peer');
  assert.ok(peak > 2, 'Hosts should be read in parallel');
  const crowd = Array.from({ length: 10 }, (_, i) => 'held-' + i);
  await writeFile(file, previous.replace('["test-host"]', JSON.stringify(crowd)));
  // Hold every read long enough for any host beyond the cap to start.
  const gate = new Promise((resolve) => setTimeout(resolve, 500));
  running = 0;
  peak = 0;
  await readDashboard({
    ...context,
    runner: {
      start: context.runner.start.bind(context.runner),
      async spawn(args) {
        if (args[0] !== 'ssh') return { code: 1, stdout: '', stderr: '' };
        peak = Math.max(peak, ++running);
        await gate;
        running--;
        return { code: 1, stdout: '', stderr: '' };
      },
    },
  });
  assert.equal(peak, 8);
  await writeFile(file, previous);
  assert.ok((await readDashboard(context)).hosts[1].status);
  await writeFile(
    join(peer, '.local/bin/dojo'),
    `#!/bin/sh
if [ "$1 $2" = "--json version" ]; then echo 2.0.0; exit; fi
touch "$HOME/unexpected-command"
exit 2\n`,
  );
  assert.ok((await readDashboard(context)).hosts[1].error);
  await assert.rejects(readFile(join(peer, 'unexpected-command')), { code: 'ENOENT' });
  console.log(
    'PASS local-first dashboard, bounded incremental peer reads, scoped commands, real zero, expiry and read-only unrecognized hosts',
  );
} finally {
  await rm(home, { recursive: true, force: true });
}
