import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

export async function verifyAccountChanges({ home, config, run, account, native, env }) {
  const email = 'claude-work@example.invalid',
    now = Date.now();
  const login = now + 2 * 86_400_000,
    access = now + 7_200_000,
    refresh = now + 7 * 86_400_000;
  const file = join(account.dir, '.credentials.json'),
    identity = join(account.dir, 'fixture-account.json');
  const decoy = 'DOJO fixture: "\\"expiresAt\\": 2" in an unrelated string';
  const writeTiming = (a, r) =>
    writeFile(
      file,
      JSON.stringify({
        unrelated: decoy,
        elsewhere: { expiresAt: 23 },
        claudeAiOauth: { expiresAt: a, refreshTokenExpiresAt: r },
      }),
      { mode: 0o600 },
    );
  const current = async () =>
    (await run('daemon', 'reconcile')).accounts.find(
      (a) => a.tool === 'claude' && a.name === account.name,
    );
  await writeFile(
    identity,
    JSON.stringify({ email, loginExpiresAt: new Date(login).toISOString() }),
  );
  await writeTiming(access, refresh);
  assert.equal((await run('add', 'claude', account.name)).email, email);
  await writeFile(join(account.dir, 'projects', 'fixture-keep.txt'), 'keep');
  const first = await current();
  assert.equal(first.loginExpiresAt, login);
  assert.match(first.warning, /dojo login claude work/);
  assert.equal(first.accessExpiresAt, process.platform === 'linux' ? access : undefined);
  assert.equal(first.refreshExpiresAt, process.platform === 'linux' ? refresh : undefined);
  assert.ok(!JSON.stringify(first).includes(decoy));
  await run('add', 'claude', account.name);
  assert.equal((await current()).server.pid, first.server.pid);
  const duplicate = join(config, 'claude', 'duplicate', 'config');
  await mkdir(duplicate, { recursive: true });
  await writeFile(join(duplicate, 'fixture-account.json'), JSON.stringify({ email }));
  await assert.rejects(run('add', 'claude', 'duplicate'), /already belongs/);
  assert.ok(!(await run('status')).accounts.some((a) => a.name === 'duplicate'));
  await assert.rejects(run('remove', 'claude', 'main'), /cannot be removed/);
  await run('remove', 'claude', 'duplicate');
  if (process.platform === 'linux') {
    await writeFile(
      identity,
      JSON.stringify({
        email,
        loginExpiresAt: new Date(login).toISOString(),
        fixtureRenewal: { expiresAt: access + 3_600_000, refreshTokenExpiresAt: refresh },
      }),
    );
    await writeTiming(now + 60_000, refresh);
    const renewed = await current();
    assert.equal(renewed.accessExpiresAt, access + 3_600_000);
    assert.notEqual(renewed.server.pid, first.server.pid);
    await rm(file);
    for (const contents of [
      null,
      '{"broken',
      JSON.stringify({
        unrelated: decoy,
        elsewhere: { expiresAt: 23 },
        claudeAiOauth: { expiresAt: 'invalid', refreshTokenExpiresAt: false },
      }),
    ]) {
      if (contents !== null) await writeFile(file, contents, { mode: 0o600 });
      const missing = await current();
      assert.equal(missing.loginExpiresAt, login);
      assert.equal(missing.accessExpiresAt, undefined);
      assert.equal(missing.refreshExpiresAt, undefined);
    }
    const other = join(home, 'fixture-timing-target');
    await writeFile(
      other,
      JSON.stringify({ claudeAiOauth: { expiresAt: access, refreshTokenExpiresAt: refresh } }),
      { mode: 0o600 },
    );
    await rm(file);
    await symlink(other, file);
    const unsafe = await current();
    assert.equal(unsafe.accessExpiresAt, undefined);
    assert.equal(unsafe.refreshExpiresAt, undefined);
    console.log(
      'PASS separate public and Linux expiry metadata, confirmed renewal, decoy fields, missing or invalid data, and unsafe links',
    );
  }
  await writeFile(
    identity,
    JSON.stringify({ email, fixtureReportedDirectory: join(home, '.claude') }),
  );
  const mismatch = await current();
  assert.equal(mismatch.server.state, 'identity_mismatch');
  assert.equal(mismatch.server.pid, undefined);
  await writeFile(identity, JSON.stringify({ email, fixtureAuthMethod: null }));
  assert.equal((await current()).server.state, 'unavailable');
  await writeFile(
    identity,
    JSON.stringify({ email, loginExpiresAt: new Date(login).toISOString() }),
  );
  await current();
  if (process.platform === 'linux')
    await interruptedLogin({ home, config, run, account, native, env });
  await run('daemon', 'stop');
  const socket = join(config, 'daemon', 'control.sock');
  let restored = false;
  const refusal = createServer((peer) =>
    peer.once('data', (raw) => {
      const req = JSON.parse(raw);
      restored ||=
        req.method === 'reconcile' &&
        req.params.tool === 'claude' &&
        req.params.name === account.name;
      peer.end(
        JSON.stringify(
          req.method === 'account/stop'
            ? { ok: false, error: 'Synthetic stop refusal' }
            : { ok: true, result: {} },
        ) + '\n',
      );
    }),
  );
  await new Promise((accept, reject) => {
    refusal.once('error', reject);
    refusal.listen(socket, accept);
  });
  try {
    await assert.rejects(run('remove', 'claude', account.name), /Synthetic stop refusal/);
    assert.ok(restored);
    assert.ok(!(await readFile(join(config, 'config.toml'), 'utf8')).includes('changePending'));
  } finally {
    await new Promise((done) => refusal.close(done));
  }
  console.log('PASS rejected profile directory, unsupported login and failed-stop rollback');
  await writeFile(join(account.dir, 'fixture-offline'), '');
  assert.equal((await run('remove', 'claude', account.name)).removed, true);
  assert.equal((await run('remove', 'claude', account.name)).removed, false);
  assert.equal(
    await readFile(join(home, '.claude', 'projects', 'fixture-keep.txt'), 'utf8'),
    'keep',
  );
  console.log(
    'PASS idempotent account operations, duplicate and main protection, offline removal and shared project survival',
  );
}

async function interruptedLogin({ home, config, run, account, native, env }) {
  const q = (v) => "'" + v.replaceAll("'", "'\\''") + "'";
  const script = ['-qefc', 'exec ' + q(native) + ' login claude ' + q(account.name), '/dev/null'];
  const ttyEnv = { ...env, SHELL: '/bin/sh', TERM: 'xterm' };
  const marker = join(account.dir, 'fixture-wait-login'),
    started = join(account.dir, 'fixture-login-started');
  const active = async () => {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      const row = (await run('status')).accounts.find(
        (a) => a.name === account.name && a.tool === 'claude',
      );
      if (row?.server.state === 'running' && !row.changePending) return;
      await delay(200);
    }
    throw Error('A failed login left the account paused.');
  };
  await writeFile(marker, '');
  const child = spawn('script', script, {
    env: ttyEnv,
    cwd: home,
    stdio: ['pipe', 'ignore', 'ignore'],
    timeout: 20000,
  });
  const complete = once(child, 'close');
  try {
    const deadline = Date.now() + 8000;
    while (!existsSync(started) && Date.now() < deadline) await delay(100);
    assert.ok(existsSync(started), 'The interactive fixture reached its own login prompt.');
    child.stdin.write('\u0003');
    const [code, signal] = await complete;
    assert.ok(
      code === 130 || signal === 'SIGINT',
      'Private login terminal did not observe cancellation.',
    );
    await active();
  } finally {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await rm(marker, { force: true });
  }
  const lock = join(config, 'install.lock');
  await writeFile(
    lock,
    JSON.stringify({ pid: process.pid, host: hostname(), token: 'fixture-account-test' }),
    { flag: 'wx', mode: 0o600 },
  );
  try {
    await assert.rejects(
      promisify(execFile)('script', script, { env: ttyEnv, cwd: home, timeout: 16000 }),
      (error) => error.code === 1 && String(error.stdout).includes('changing the daemon service'),
    );
    await active();
  } finally {
    await rm(lock, { force: true });
  }
  console.log(
    'PASS canceled interactive login and failed post-login activation resume the verified account',
  );
}
