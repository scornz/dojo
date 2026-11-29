import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inTerminal } from './email-accounts.mjs';
export async function verifyUsage({ home, native, env, run, account }) {
  // Signing in sets up the usage status line.
  const signIn = async () =>
    assert.equal((await inTerminal(native, env, ['login', 'claude', account.name])).code, 0);
  const settings = join(home, '.claude', 'settings.json');
  const target = join(home, 'dotfiles', 'claude-settings.json');
  await mkdir(join(home, 'dotfiles'), { recursive: true, mode: 0o700 });
  const comment = '// preserved settings comment';
  const old = 'cat; echo custom-line >&2; exit 23';
  await writeFile(
    target,
    '{\n' +
      comment +
      '\n"statusLine":{"type":"command","command":' +
      JSON.stringify(old) +
      ',"padding":2},"unrelated":true\n}\n',
    { mode: 0o640 },
  );
  await symlink(target, settings);
  const q = (v) => "'" + v.replaceAll("'", "'\\''") + "'";
  await writeFile(join(home, '.local', 'bin', 'dojo'), '#!/bin/sh\nexec ' + q(native) + ' "$@"\n', {
    mode: 0o700,
  });
  await signIn();
  const changed = await readFile(target, 'utf8');
  assert.equal(await readlink(settings), target);
  assert.equal((await stat(target)).mode & 0o777, 0o640);
  assert.ok(changed.includes(comment));
  const doc = JSON.parse(changed.replace(comment, ''));
  assert.equal(doc.statusLine.padding, 2);
  assert.ok(doc.unrelated);
  await signIn();
  assert.equal(await readFile(target, 'utf8'), changed);
  const reset = Math.floor(Date.now() / 1000) + 7200;
  const input =
    ' \n' +
    JSON.stringify({
      rate_limits: {
        five_hour: { used_percentage: 0, resets_at: reset },
        seven_day: { used_percentage: 42, resets_at: reset + 604800 },
        spend_limit: {
          used_percentage: 112.5,
          used_usd: 45.01,
          limit_usd: 40,
          period: 'weekly',
          resets_at: reset + 604800,
        },
      },
      cost: { total_cost_usd: 456789 },
      extra: 'fixture-data-must-not-be-stored',
    }) +
    '\n';
  const shell = (cmd) =>
    spawnSync('/bin/sh', ['-c', cmd], {
      env: { ...env, CLAUDE_CONFIG_DIR: account.dir },
      cwd: home,
      input,
      encoding: 'utf8',
      timeout: 5000,
    });
  assert.equal(doc.statusLine.refreshInterval, undefined, 'Keep the user command’s cadence');
  const alias = join(home, 'named-claude-alias');
  await symlink(account.dir, alias);
  const emptyEvent = spawnSync('/bin/sh', ['-c', doc.statusLine.command], {
    env: { ...env, CLAUDE_CONFIG_DIR: alias },
    cwd: home,
    input: JSON.stringify({ model: { id: 'fixture' }, session_id: 'private-fixture-not-exported' }),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(emptyEvent.status, 23);
  let emptyRow;
  const emptyDeadline = Date.now() + 4000;
  do {
    emptyRow = (await run('status')).accounts.find(
      (a) => a.tool === 'claude' && a.name === account.name,
    );
    if (emptyRow?.usageCollection?.state === 'no_rate_fields') break;
    await pause(40);
  } while (Date.now() < emptyDeadline);
  assert.equal(emptyRow.usageCollection.state, 'no_rate_fields');
  assert.equal(emptyRow.usage, undefined);
  const mainEnv = { ...env };
  delete mainEnv.CLAUDE_CONFIG_DIR;
  const mainEvent = spawnSync('/bin/sh', ['-c', doc.statusLine.command], {
    env: mainEnv,
    cwd: home,
    input: JSON.stringify({ model: { id: 'fixture' } }),
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(mainEvent.status, 23);
  const mainReceiptPath = join(home, '.dojo/claude/main/status-line.json'),
    receiptEnd = Date.now() + 3500;
  while (!existsSync(mainReceiptPath) && Date.now() < receiptEnd) await pause(30);
  assert.equal(
    JSON.parse(await readFile(mainReceiptPath, 'utf8')).email,
    'claude-main@example.invalid',
  );
  const before = shell(old),
    after = shell(doc.statusLine.command);
  assert.deepEqual(
    [after.status, after.stdout, after.stderr],
    [before.status, before.stdout, before.stderr],
  );
  const second = join(home, 'another home'),
    bin = join(second, '.local', 'bin');
  await mkdir(bin, { recursive: true, mode: 0o700 });
  const inSecond = () =>
    spawnSync('/bin/sh', ['-c', doc.statusLine.command], {
      env: { ...env, HOME: second },
      cwd: second,
      input,
      encoding: 'utf8',
      timeout: 5000,
    });
  const missing = inSecond();
  assert.deepEqual(
    [missing.status, missing.stdout, missing.stderr],
    [before.status, before.stdout, before.stderr],
  );
  await writeFile(
    join(bin, 'dojo'),
    '#!/bin/sh\nprintf called > "$HOME/fixture-legacy-called"\nexit 1\n',
    { mode: 0o700 },
  );
  const legacy = inSecond();
  assert.deepEqual(
    [legacy.status, legacy.stdout, legacy.stderr],
    [before.status, before.stdout, before.stderr],
  );
  assert.ok(!existsSync(join(second, 'fixture-legacy-called')));
  await writeFile(
    join(bin, 'dojo'),
    '#!/bin/sh\nprintf ok > "$HOME/fixture-hook-ran"\nexec ' + q(native) + ' "$@"\n',
    { mode: 0o700 },
  );
  const control = join(second, '.dojo', 'daemon');
  await mkdir(control, { recursive: true, mode: 0o700 });
  let receipt, resolveReceipt;
  const received = new Promise((resolve) => {
    resolveReceipt = resolve;
  });
  const peers = new Set();
  const waiting = createServer({ allowHalfOpen: true }, (socket) => {
    peers.add(socket);
    socket.on('error', () => {});
    let message = '';
    socket.on('data', (chunk) => {
      message += chunk;
      if (message.includes('\n')) {
        receipt = JSON.parse(message.split('\n')[0]);
        resolveReceipt();
      }
    });
  });
  await new Promise((resolve, reject) => {
    waiting.once('error', reject);
    waiting.listen(join(control, 'control.sock'), resolve);
  });
  try {
    const child = spawn('/bin/sh', ['-c', doc.statusLine.command], {
      env: { ...env, HOME: second, CLAUDE_CONFIG_DIR: join(second, '.claude') },
      cwd: second,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 5000,
    });
    let output = '',
      errors = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      errors += chunk;
    });
    const closed = once(child, 'close');
    child.stdin.end(input);
    const [code] = await closed;
    await Promise.race([received, pause(1000)]);
    assert.equal(await readFile(join(second, 'fixture-hook-ran'), 'utf8'), 'ok');
    assert.equal(receipt?.method, 'usage/claude');
    assert.equal(receipt.params.usage.fiveHour.percent, 0);
    assert.ok(!JSON.stringify(receipt).includes('fixture-data-must-not-be-stored'));
    assert.deepEqual([code, output, errors], [before.status, before.stdout, before.stderr]);
  } finally {
    for (const peer of peers) peer.destroy();
    await new Promise((done) => waiting.close(done));
  }
  console.log(
    'PASS the existing status line completes while the daemon holds the usage notification without replying',
  );
  console.log(
    'PASS shared settings select the current home installation and preserve the existing command in uninstalled or legacy homes',
  );
  await writeFile(target, '{}\n');
  await signIn();
  const silent = JSON.parse(await readFile(target, 'utf8')).statusLine;
  assert.equal(silent.refreshInterval, 60);
  const silentCommand = silent.command;
  const installedSilent = shell(silentCommand);
  const absentSilent = spawnSync('/bin/sh', ['-c', silentCommand], {
    env: { ...env, HOME: join(home, 'uninstalled-home') },
    cwd: home,
    input,
    encoding: 'utf8',
    timeout: 5000,
  });
  for (const result of [installedSilent, absentSilent])
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, '', '']);
  await writeFile(target, changed);
  console.log('PASS default collection stays silent with or without Dojo in the current home');
  const { accounts } = await run('daemon', 'reconcile'),
    claude = accounts.find((a) => a.tool === 'claude' && a.name === account.name),
    codex = accounts.find((a) => a.tool === 'codex');
  assert.equal(claude.usage.source, 'claude-status-line');
  assert.equal(claude.usage.fiveHour.percent, 0);
  assert.equal(claude.usage.sevenDay.percent, 42);
  shell(doc.statusLine.command);
  const repeated = (await run('daemon', 'reconcile')).accounts.find(
    (a) => a.tool === 'claude' && a.name === account.name,
  );
  assert.equal(
    repeated.usage.observedAt,
    claude.usage.observedAt,
    'Idle status-line redraw must preserve the original observation time',
  );
  assert.equal(codex.usage.source, 'codex-app-server');
  assert.equal(codex.usage.fiveHour, null);
  assert.equal(codex.usage.sevenDay.percent, 27);
  assert.deepEqual(claude.usage.gatewaySpendLimit, {
    currency: 'USD',
    estimatedUsed: 45.01,
    limit: 40,
    usedPercent: 112.5,
    period: 'weekly',
    resetsAt: new Date((reset + 604800) * 1000).toISOString(),
  });
  assert.deepEqual(codex.usage.workspaceCredits, {
    unit: 'credits',
    hasCredits: true,
    unlimited: false,
    balance: '23.375',
  });
  assert.equal(codex.usage.individualCreditLimit.used, '1.125');
  assert.equal(codex.usage.individualCreditLimit.limit, '50.0');
  assert.equal(codex.usage.individualCreditLimit.period, 'monthly');
  assert.equal(codex.usage.workspaceName, 'Fixture workspace');
  assert.equal(codex.usage.availableResets, 0);
  assert.ok(Number.isFinite(Date.parse(claude.usage.observedAt)));
  assert.ok(Number.isFinite(Date.parse(codex.usage.observedAt)));
  assert.ok(
    !(await readFile(join(account.dir, '..', 'usage.json'), 'utf8')).includes(
      'fixture-data-must-not-be-stored',
    ),
  );
  const table = spawnSync(native, ['status'], { env, cwd: home, encoding: 'utf8', timeout: 5000 });
  assert.equal(table.status, 0);
  assert.ok(table.stdout.includes('Status line ·'));
  assert.ok(table.stdout.includes('App server ·'));
  assert.match(table.stdout, /Gateway spend \(USD\).*\$45\.01 estimated used/);
  assert.match(table.stdout, /Individual monthly credits.*1\.13 used \/ 50 limit/);
  assert.match(table.stdout, /Workspace credits.*23\.38 credits/);
  assert.ok(!table.stdout.includes('456789'));
  const primary = accounts.find((a) => a.tool === 'claude' && a.name === 'main');
  assert.equal(primary.usage.source, 'claude-usage-report');
  assert.equal(primary.usage.fiveHour, null);
  assert.equal(primary.usage.sevenDay.percent, 41.5);
  assert.equal(primary.usage.personalUsageCredits.usedMinor, 1234);
  assert.equal(primary.usage.personalUsageCredits.monthlyLimitMinor, 5000);
  assert.ok(!JSON.stringify(primary).includes('789012'));
  const nativeCache = await readFile(
    join(home, '.dojo', 'claude', 'main', 'native-usage.json'),
    'utf8',
  );
  assert.ok(!nativeCache.includes('private_fixture') && !nativeCache.includes('private model'));
  const countFile = join(home, '.claude', 'fixture-native-count'),
    beforeCount = Number(await readFile(countFile, 'utf8'));
  const manual = await run('usage', 'refresh', 'claude', 'main');
  assert.equal(manual.state, 'updated');
  const afterManual = Number(await readFile(countFile, 'utf8'));
  assert.ok(afterManual === beforeCount || afterManual === beforeCount + 1);
  await run('usage', 'refresh', 'claude', 'main');
  assert.equal(Number(await readFile(countFile, 'utf8')), afterManual);
  console.log(
    'PASS RC-only Claude account refreshes through a zero-prompt native control request; weekly quota, currency minor units and manual cooldown stay account-scoped',
  );
  await run('daemon', 'stop');
  const unsupported = join(home, '.codex', 'fixture-short-window'),
    observed = join(home, '.codex', 'fixture-short-window-read');
  await writeFile(unsupported, '');
  try {
    await run('daemon', 'start');
    const end = Date.now() + 20_000;
    let first;
    do {
      first = (await run('status')).accounts.find((a) => a.tool === 'codex');
      if (existsSync(observed) && first?.server.state === 'running') break;
      await pause(150);
    } while (Date.now() < end);
    assert.ok(existsSync(observed), 'The account returned the fixture quota response.');
    assert.deepEqual(first?.usage, codex.usage);
    const throttled = (await run('daemon', 'reconcile')).accounts.find((a) => a.tool === 'codex');
    assert.deepEqual(throttled.usage, codex.usage);
  } finally {
    await run('daemon', 'stop');
    await rm(unsupported, { force: true });
  }
  console.log(
    'PASS an unsupported quota window preserves the previous verified observation through cooldown',
  );
  const offline = join(home, '.codex', 'fixture-quotas-offline');
  const attempted = join(home, '.codex', 'fixture-quotas-attempt');
  await writeFile(offline, '');
  try {
    await run('daemon', 'start');
    const end = Date.now() + 20000;
    let last;
    do {
      last = (await run('status')).accounts.find((a) => a.tool === 'codex');
      if (existsSync(attempted) && last?.usage) break;
      await pause(100);
    } while (Date.now() < end);
    assert.ok(existsSync(attempted));
    assert.deepEqual(last?.usage, codex.usage);
  } finally {
    await run('daemon', 'stop');
    await rm(offline, { force: true });
  }
  console.log('PASS temporary provider failure keeps the original scoped credit observation time');
  const other = join(home, '.codex', 'fixture-other-workspace');
  await writeFile(other, '');
  await writeFile(offline, '');
  await rm(attempted, { force: true });
  try {
    await run('daemon', 'start');
    const end = Date.now() + 20000;
    let row;
    do {
      row = (await run('status')).accounts.find((a) => a.tool === 'codex');
      if (existsSync(attempted) && row?.server.state === 'running') break;
      await pause(100);
    } while (Date.now() < end);
    assert.ok(existsSync(attempted));
    assert.equal(row?.server.state, 'running');
    assert.equal(row.usage, undefined);
    assert.equal(
      (await run('daemon', 'reconcile')).accounts.find((a) => a.tool === 'codex').usage,
      undefined,
    );
  } finally {
    await run('daemon', 'stop');
    await rm(other, { force: true });
    await rm(offline, { force: true });
  }
  console.log(
    'PASS a workspace switch under the same email cannot reuse the old workspace balance',
  );
  await rm(join(home, '.dojo', 'codex', 'main', 'usage.json'));
  const refusal = join(home, '.codex', 'fixture-relay-refused');
  await writeFile(refusal, '');
  try {
    await run('daemon', 'start');
    let rejected;
    const deadline = Date.now() + 12_000;
    do {
      rejected = (await run('daemon', 'reconcile')).accounts.find((a) => a.tool === 'codex');
      if (rejected.server.relay === 'unavailable' && rejected.usage?.fiveHour) break;
      await pause(150);
    } while (Date.now() < deadline);
    assert.equal(rejected.server.state, 'running');
    assert.equal(rejected.server.relay, 'unavailable');
    assert.match(rejected.server.message, /Remote Control/);
    assert.deepEqual(rejected.server.relayIssue, {
      operation: 'enable',
      reason: 'rejected',
      code: -32600,
    });
    assert.ok(!rejected.server.message.includes('Private fixture'));
    for (const [mode, reason] of [
      ['policy', 'managed_policy'],
      ['database', 'state_database'],
    ]) {
      await writeFile(refusal, mode);
      const row = (await run('daemon', 'reconcile')).accounts.find((a) => a.tool === 'codex');
      assert.equal(row.server.state, 'running');
      assert.equal(row.server.relayIssue.reason, reason);
      assert.equal(row.server.relayIssue.code, -32600);
      assert.equal(row.usage.sevenDay.percent, 27);
    }
    assert.equal(rejected.auth, 'signed_in');
    assert.equal(rejected.usage.fiveHour.percent, 0);
    assert.equal(rejected.usage.sevenDay.percent, 27);
  } finally {
    await rm(refusal, { force: true });
    await run('daemon', 'reconcile');
  }
  console.log(
    'PASS weekly-only allowance and newly fetched two-window usage despite relay refusal',
  );
  console.log(
    'PASS both provider usage sources, window normalization, source/freshness reporting, idempotent settings preservation and byte-for-byte forwarding',
  );
}
