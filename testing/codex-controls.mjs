import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const binary = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const home = await realpath(
  await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dojo-c-')),
);
const app = join(home, '.dojo'),
  bin = join(home, 'bin'),
  fixture = resolve('testing/fixtures/remote-cli.mjs');
const main = join(home, '.codex'),
  other = join(app, 'codex', 'work', 'config'),
  machine = join(app, 'host');
const env = {
  HOME: home,
  PATH: bin + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TMUX_SOCKET: 'dojo-c-' + process.pid,
  DOJO_TEST_ONLY: '1',
  SHELL: '/bin/sh',
};
const native = (...args) => exec(binary, args, { cwd: home, env, timeout: 25000 });
const json = async (...args) => JSON.parse((await native('--json', ...args)).stdout);
const rows = async () => (await json('daemon', 'status')).accounts;
const by = (rows, name) => rows.find((a) => a.name === name && a.tool === 'codex')?.server;
const quote = (x) => "'" + x.replaceAll("'", "'\\''") + "'";
const runVendor = (...args) =>
  exec(process.execPath, [fixture, 'codex', 'app-server', 'daemon', ...args], {
    cwd: home,
    env: { ...env, CODEX_HOME: other },
    timeout: 7000,
  });
async function ready(test) {
  const deadline = Date.now() + 14000;
  do {
    const result = await rows();
    if (test(result)) return result;
    await pause(100);
  } while (Date.now() < deadline);
  const details = (await rows()).map(({ name, auth, server: s }) => ({
    name,
    auth,
    state: s.state,
    management: s.management,
    serving: s.providerVersion,
    installed: s.installedVersion,
    managed: s.managedVersion,
    hint: s.restartHint,
    reason: s.message,
  }));
  throw new Error('Fixture account status did not settle: ' + JSON.stringify(details));
}
const otherRecord = join(other, 'app-server-daemon', 'app-server.pid'),
  directFlag = join(main, 'fixture-missing-standalone');
const note = (dir, file, value = '') => writeFile(join(dir, file), value);
try {
  for (const p of [bin, machine, main, other]) await mkdir(p, { recursive: true, mode: 0o700 });
  for (const p of [main, other])
    await note(
      p,
      'fixture-account.json',
      JSON.stringify({ email: (p === main ? 'main' : 'work') + '@example.invalid' }),
    );
  await writeFile(
    join(app, 'config.toml'),
    'hostFolder = ' +
      JSON.stringify(machine) +
      '\nhosts=[]\n' +
      ['main', 'work']
        .map(
          (name) =>
            '[[accounts]]\nname="' +
            name +
            '"\ntool="codex"\nemail="' +
            name +
            '@example.invalid"\n' +
            (name === 'main' ? 'registered = true\n' : ''),
        )
        .join(''),
  );
  await writeFile(
    join(bin, 'codex'),
    '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + ' codex "$@"\n',
    { mode: 0o700 },
  );
  for (const tool of ['tmux', 'ssh', 'claude', 'systemctl', 'launchctl', 'gh'])
    await writeFile(join(bin, tool), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await note(main, 'fixture-missing-standalone');
  await note(main, 'fixture-old-server');
  await note(other, 'fixture-managed-version', '0.168.0');
  await runVendor('start');
  await json('daemon', 'start');
  let initial = await ready((r) => by(r, 'main')?.restartToken && by(r, 'work')?.restartToken);
  let before = by(initial, 'main'),
    external = by(initial, 'work');
  assert.match((await native('status')).stdout, /^main@example\.invalid · default /m);
  assert.equal(initial.find((a) => a.name === 'main').name, 'main');
  assert.equal(before.management, 'dojo-direct');
  assert.equal(before.providerVersion, '0.144.3');
  assert.equal(external.management, 'codex-managed');
  assert.equal(external.pid, undefined);
  assert.equal(external.relay, 'disabled');
  assert.equal(external.providerVersion, '0.168.0');
  assert.equal((await json('_pair-display', 'work', 'desktop')).issue, 'relay');
  assert.equal(existsSync(join(other, 'fixture-pair-called')), false);
  await assert.rejects(native('daemon', 'restart', 'codex', 'main'), /requires confirmation/);
  const unchangedExternal = await readFile(otherRecord, 'utf8');
  await note(main, 'fixture-installed-version', '0.172.0');
  await json('daemon', 'reconcile');
  let installed = by(await rows(), 'main');
  assert.equal(installed.pid, before.pid);
  assert.equal(installed.providerVersion, '0.144.3');
  assert.equal(installed.installedVersion, '0.172.0');
  assert.notEqual(before.restartToken, installed.restartToken);
  const restart = (name, token) =>
    json('daemon', 'restart', 'codex', name, '--yes', '--expected-process', token);
  await assert.rejects(restart('main', before.restartToken), /changed/);
  await rm(join(main, 'fixture-old-server'));
  const result = await restart('main', installed.restartToken);
  assert.deepEqual(
    [result.before, result.servingVersion, result.alreadyRestarted],
    ['0.144.3', '0.172.0', false],
  );
  const after = by(await rows(), 'main');
  assert.notEqual(after.pid, before.pid);
  assert.equal((await restart('main', installed.restartToken)).alreadyRestarted, true);
  assert.equal(by(await rows(), 'main').pid, after.pid);
  assert.equal(await readFile(otherRecord, 'utf8'), unchangedExternal);
  for (const role of ['desktop', 'phone']) {
    const answer = await json('_pair-display', 'main', role);
    assert.equal(answer.ok, true);
    assert.equal(answer.value.code, role === 'desktop' ? 'DEMO-ONLY' : 'SYNTHETIC-PHONE-CODE');
    assert.ok(answer.value.expiresAt > Date.now());
    assert.equal(await readFile(join(main, 'fixture-pair-called'), 'utf8'), role);
  }
  assert.ok(!JSON.stringify(await rows()).includes('DEMO-ONLY'));
  await assert.rejects(
    native('pair', 'codex', 'main', '--device', 'desktop'),
    /interactive terminal/,
  );
  await assert.rejects(
    native('pair', 'codex', 'main', '--device', 'phone', '--host', 'unknown'),
    /interactive terminal/,
  );
  const receipt = await restart('work', external.restartToken);
  assert.deepEqual(
    [receipt.targetVersion, receipt.servingVersion, receipt.installedVersion],
    ['0.168.0', '0.168.0', '0.172.0'],
  );
  external = by(await rows(), 'work');
  assert.equal(external.management, 'codex-managed');
  assert.equal(external.pid, undefined);
  assert.equal(external.relay, 'disabled');
  assert.notEqual(await readFile(otherRecord, 'utf8'), unchangedExternal);
  assert.equal(by(await rows(), 'main').pid, after.pid);
  const validRecord = await readFile(otherRecord, 'utf8');
  try {
    await rm(otherRecord);
    await json('daemon', 'reconcile');
    const readOnly = by(await rows(), 'work');
    assert.equal(readOnly.management, 'external');
    assert.equal(readOnly.restartToken, undefined);
    await assert.rejects(
      native('daemon', 'restart', 'codex', 'work', '--yes'),
      /owned by another client/,
    );
  } finally {
    await writeFile(otherRecord, validRecord);
  }
  await json('daemon', 'stop');
  assert.ok(existsSync(otherRecord));
  assert.equal(existsSync(join(other, 'fixture-native-stop')), false);
  assert.equal(existsSync(join(other, 'fixture-disabled')), false);
  console.log(
    'PASS: direct scoped update, fresh version verification, stale confirmation, retry, external native-manager restart, read-only external attachment and bounded explicit pairing',
  );
} finally {
  try {
    await json('daemon', 'stop');
  } catch {}
  if (existsSync(otherRecord)) await runVendor('stop').catch(() => {});
  await rm(home, { recursive: true, force: true });
}
