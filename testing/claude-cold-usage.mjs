import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createContext } from '../apps/cli/src/core/context.ts';
import { ClaudeUsageMonitor } from '../apps/cli/src/usage/native-claude.ts';
import { retainNativeMeasurements } from '../apps/cli/src/usage/sources.ts';
import { claudeNativeReading } from '../apps/cli/src/usage/reading.ts';
import { usageHint } from '../apps/cli/src/usage/display.ts';

const root = await mkdtemp(join(tmpdir(), 'dojo-claude-warm-'));
const profile = join(root, '.claude'),
  bin = join(root, 'bin'),
  answer = join(profile, 'fixture-native-usage');
const account = { tool: 'claude', name: 'main', email: 'cold@example.invalid' };
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const realClock = Date.now;
try {
  await mkdir(profile, { mode: 0o700 });
  await mkdir(bin, { mode: 0o700 });
  await writeFile(join(profile, 'fixture-account.json'), JSON.stringify({ email: account.email }));
  await writeFile(
    join(bin, 'claude'),
    '#!/bin/sh\nexec ' +
      quote(process.execPath) +
      ' ' +
      quote(resolve('testing/fixtures/remote-cli.mjs')) +
      ' claude "$@"\n',
    { mode: 0o700 },
  );
  const ctx = createContext({
    env: { HOME: root, PATH: bin + ':/usr/bin:/bin', DOJO_NO_UPDATE: '1', DOJO_TEST_ONLY: '1' },
  });
  const monitor = new ClaudeUsageMonitor();
  let observed,
    clock = realClock();
  Date.now = () => clock;
  const poll = (manual = false) =>
    monitor.poll(ctx, account, manual, async (reading) => {
      observed = reading;
      return true;
    });
  const count = async () => Number(await readFile(join(profile, 'fixture-native-count'), 'utf8'));
  await writeFile(join(profile, 'fixture-claude-version'), '2.1.326');
  const old = await poll();
  assert.equal(old.state, 'unsupported');
  assert.match(old.message, /needs Claude Code 2\.1\.330 or later.*Found 2\.1\.326\./);
  await writeFile(join(profile, 'fixture-claude-version'), '2.1.332');
  clock += 59_999;
  assert.equal((await poll()).state, 'unsupported');
  clock += 1;
  await writeFile(answer, JSON.stringify({ rate_limits: null, session: { total_cost_usd: 99 } }));
  const blank = await poll();
  assert.equal(blank.state, 'unreported');
  assert.equal(blank.message, 'Claude returned no usage numbers. Retrying in 5 min.');
  console.log('PASS an updated Claude Code clears the version message within a minute');
  for (const [i, minutes] of [5, 10, 20, 30].entries()) {
    clock += minutes * 60_000 - 1;
    assert.equal((await poll()).state, 'unreported');
    assert.equal(await count(), i + 1);
    clock += 1;
    if (i === 0) await writeFile(answer, JSON.stringify({ session: {} }));
    const retried = await poll();
    assert.equal(retried.state, 'unreported');
    assert.match(retried.message, new RegExp('Retrying in ' + [10, 20, 30, 30][i] + ' min'));
    assert.equal(await count(), i + 2);
  }
  assert.equal(observed, undefined);
  console.log('PASS replies without usage numbers back off from 5 to 30 minutes');
  const row = {
    ...account,
    auth: 'signed_in',
    server: { state: 'running' },
    usageCollection: { state: 'waiting', message: '', native: monitor.status(account) },
  };
  const hint = usageHint(row, true);
  const empty = { rate_limits_available: true, rate_limits: { limits: [] } };
  await writeFile(answer, JSON.stringify(empty));
  clock += 30000;
  const pending = poll(true);
  assert.equal(
    usageHint(
      { ...row, usageCollection: { ...row.usageCollection, native: monitor.status(account) } },
      true,
    ),
    hint,
  );
  assert.equal((await pending).state, 'empty');
  assert.equal(observed.reportedMeterCount, 0);
  assert.equal(observed.fiveHour, null);
  const weekly = {
    kind: 'weekly_all',
    percent: 0,
    resets_at: new Date(realClock() + 24 * 3600000).toISOString(),
  };
  await writeFile(answer, JSON.stringify({ rate_limits: { limits: [weekly] } }));
  clock += 30000;
  assert.equal((await poll(true)).state, 'updated');
  assert.equal(observed.sevenDay.percent, 0);
  const prior = observed;
  const creditOnly = claudeNativeReading(
    {
      rate_limits: {
        limits: null,
        extra_usage: { is_enabled: true, currency: 'USD', used_credits: 0 },
      },
    },
    new Date(realClock() + 1000),
  );
  const combined = retainNativeMeasurements(prior, creditOnly);
  assert.equal(combined.observedAt, prior.observedAt);
  assert.equal(combined.sevenDay.percent, 0);
  assert.equal(combined.personalUsageCredits.usedMinor, 0);
  assert.equal(combined.personalUsageCredits.observedAt, creditOnly.observedAt);
  assert.equal(retainNativeMeasurements(combined, claudeNativeReading(empty)).sevenDay, null);
  await writeFile(answer, JSON.stringify({ rate_limits_available: false, rate_limits: null }));
  clock += 300000;
  const limited = await poll();
  assert.equal(limited.state, 'unreported');
  assert.match(limited.message, /Settings → Usage/);
  assert.equal(observed, prior);
  console.log(
    'PASS cold Claude usage retries without prompts, waits for a measured window, and keeps its previous observation if the provider omits data',
  );
  // Claude answers with its saved copy when it cannot reach its usage service.
  const fetchedAtMs = realClock() - 40 * 60_000;
  const window = { utilization: 12, resets_at: new Date(realClock() + 86400000).toISOString() };
  const copy = (utilization, accountUuid = 'fixture-uuid') => ({
    oauthAccount: { accountUuid: 'fixture-uuid' },
    cachedUsageUtilization: { accountUuid, fetchedAtMs, utilization },
  });
  const state = join(root, '.claude.json');
  await writeFile(state, JSON.stringify(copy({ five_hour: null, seven_day: window })));
  const before = await readFile(state, 'utf8');
  await writeFile(answer, JSON.stringify({ rate_limits: { five_hour: null, seven_day: window } }));
  clock += 30000;
  const saved = await poll(true);
  assert.equal(saved.state, 'updated');
  assert.match(saved.message, /^Claude returned its saved usage from /);
  assert.equal(observed.observedAt, new Date(fetchedAtMs).toISOString());
  assert.equal(observed.sevenDay.percent, 12);
  assert.equal(await readFile(state, 'utf8'), before);
  for (const other of [
    copy({ five_hour: null, seven_day: { ...window, utilization: 11 } }),
    copy({ five_hour: null, seven_day: window }, 'another-login'),
  ]) {
    await writeFile(state, JSON.stringify(other));
    clock += 30000;
    assert.equal((await poll(true)).state, 'updated');
    assert.ok(Date.parse(observed.observedAt) > realClock() - 60_000);
  }
  console.log('PASS a reply from Claude’s saved copy keeps the copy’s time');
} finally {
  Date.now = realClock;
  await rm(root, { recursive: true, force: true });
}
