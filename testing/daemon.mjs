import { verifyCodexCompatibility } from './codex-compat.mjs';
import { verifyUsage } from './usage.mjs';
import { verifyAccountChanges } from './accounts.mjs';
import { existsSync, watch } from 'node:fs';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';

const exec = promisify(execFile);
const home = await realpath(
  await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dojo-d-')),
);
const native = resolve(`dist/dojo-${process.platform}-${process.arch}`);
const commands = join(home, '.local', 'bin');
const config = join(home, '.dojo');
const fixture = resolve('testing/fixtures/remote-cli.mjs');
const env = {
  HOME: home,
  PATH: commands + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TMUX_SOCKET: 'dojo-daemon-' + process.pid,
  // The stand-in Keychain files items under the user name, which bun and node look up differently.
  USER: 'dojo-fixture',
  DOJO_TEST_ONLY: '1',
  ANTHROPIC_API_KEY: 'fixture-only',
  OPENAI_API_KEY: 'fixture-only',
  // As if dojo were started from a Claude Code or Codex session.
  CLAUDECODE: 'fixture-only',
  CLAUDE_CODE_SESSION_ID: 'fixture-only',
  CLAUDE_CODE_MESSAGING_TOKEN: 'fixture-only',
  AI_AGENT: 'fixture-only',
  CODEX_THREAD_ID: 'fixture-only',
  // A Claude Code setting the user chose, which reaches claude.
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096',
};
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const run = async (...args) =>
  JSON.parse((await exec(native, ['--json', ...args], { env, timeout: 30_000 })).stdout);
const profiles = [
  { tool: 'claude', name: 'main', dir: join(home, '.claude') },
  { tool: 'codex', name: 'main', dir: join(home, '.codex') },
  { tool: 'codex', name: 'work', dir: join(config, 'codex/work/config') },
];
const wait = async (check) => {
  const deadline = Date.now() + 25_000;
  let status;
  while (Date.now() < deadline) {
    status = await run('status');
    if (await check(status)) return status;
    await pause(150);
  }
  throw new Error('Timed out waiting for fixture status: ' + JSON.stringify(status));
};
async function configure(accounts) {
  let toml = 'hosts = []\nhostFolder = ' + JSON.stringify(join(config, 'host')) + '\n';
  for (const a of accounts) {
    const email = a.tool + '-' + a.name + '@example.invalid';
    await mkdir(a.dir, { recursive: true });
    // dojo shares one projects folder between Claude logins.
    if (a.tool === 'claude' && a.name !== 'main' && !existsSync(join(a.dir, 'projects'))) {
      await mkdir(join(home, '.claude', 'projects'), { recursive: true });
      await symlink(join(home, '.claude', 'projects'), join(a.dir, 'projects'));
    }
    await writeFile(join(a.dir, 'fixture-account.json'), JSON.stringify({ email }));
    // These accounts already approved Remote Control in the home folder.
    const settings = join(a.name === 'main' ? home : a.dir, '.claude.json');
    if (a.tool === 'claude' && !existsSync(settings))
      await writeFile(
        settings,
        JSON.stringify({
          remoteDialogSeen: true,
          projects: { [home]: { hasTrustDialogAccepted: true } },
        }),
      );
    toml +=
      '\n[[accounts]]\ntool = "' + a.tool + '"\nname = "' + a.name + '"\nemail = "' + email + '"\n';
    if (a.name === 'main') toml += 'registered = true\n';
  }
  await writeFile(join(config, 'config.toml'), toml);
}
const owned = new Set();
let ambiguousChild;
try {
  if (process.platform === 'darwin') {
    const { stdout } = await exec(
      resolve('apps/cli/node_modules/.bin/bun'),
      ['testing/mac-session-identity.mjs'],
      { env, timeout: 15_000 },
    );
    process.stdout.write(stdout);
  }
  await mkdir(commands, { recursive: true });
  await mkdir(config, { recursive: true });
  for (const tool of ['claude', 'codex'])
    await writeFile(
      join(commands, tool),
      '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + ' ' + tool + ' "$@"\n',
      { mode: 0o755 },
    );
  // Keeps the real macOS Keychain out of reach.
  await writeFile(
    join(commands, 'security'),
    '#!/bin/sh\nexec ' +
      quote(process.execPath) +
      ' ' +
      quote(resolve('testing/fixtures/security.mjs')) +
      ' "$@"\n',
    { mode: 0o755 },
  );
  await configure(profiles);
  await writeFile(
    join(profiles[0].dir, 'fixture-native-usage'),
    JSON.stringify({
      subscription_type: 'fixture',
      rate_limits_available: true,
      session: { total_cost_usd: 789012, model_usage: { private_fixture_scoped_data: {} } },
      rate_limits: {
        limits: [
          {
            kind: 'weekly_all',
            group: 'weekly',
            percent: 41.5,
            resets_at: new Date(Date.now() + 48 * 3600000).toISOString(),
            severity: 'normal',
            is_active: true,
          },
          {
            kind: 'weekly_scoped',
            group: 'weekly',
            percent: 99,
            resets_at: null,
            scope: { model: { display_name: 'Fixture private model' } },
          },
        ],
        extra_usage: {
          is_enabled: true,
          monthly_limit: 5000,
          used_credits: 1234,
          utilization: 24.68,
          currency: 'USD',
        },
      },
      behaviors: { unused_private_fixture_field: true },
    }),
  );
  const ambiguousDir = join(profiles[1].dir, 'app-server-daemon');
  await mkdir(ambiguousDir, { recursive: true });
  ambiguousChild = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', 'app-server'], {
    env,
    stdio: 'ignore',
  });
  const ambiguousRecord = join(ambiguousDir, 'app-server.pid');
  const original = JSON.stringify({
    pid: ambiguousChild.pid,
    processStartTime: 'unverified localized stamp',
  });
  await writeFile(ambiguousRecord, original);
  await writeFile(join(profiles[2].dir, 'fixture-canonical-stamp'), '');
  await writeFile(
    join(commands, 'ps'),
    [
      '#!/bin/sh',
      'set -eu',
      'case " $* " in',
      '  *" -o lstart="*)',
      '    if [ "${LC_ALL:-}" != C ]; then',
      '      /bin/ps "$@" | sed -E "s/^([[:space:]]*)[^[:space:]]+[[:space:]]+[^[:space:]]+/\\1FixtureDay FixtureMonth/"',
      '      exit',
      '    fi ;;',
      'esac',
      'exec /bin/ps "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const staleDir = join(profiles[2].dir, 'app-server-daemon');
  await mkdir(staleDir, { recursive: true });
  await writeFile(
    join(staleDir, 'app-server.pid'),
    JSON.stringify({ pid: process.pid, processStartTime: 'a previous boot' }),
  );
  const first = await run('daemon', 'start');
  await wait((s) =>
    s.accounts.some(
      (a) => a.tool === 'codex' && a.name === 'main' && a.server.state === 'unavailable',
    ),
  );
  assert.equal(await readFile(ambiguousRecord, 'utf8'), original);
  assert.equal(ambiguousChild.exitCode, null);
  assert.equal(ambiguousChild.signalCode, null);
  await rm(ambiguousRecord);
  ambiguousChild.kill('SIGTERM');
  await run('daemon', 'reconcile');
  assert.equal((await run('daemon', 'start')).daemon.pid, first.daemon.pid);
  const healthy = await wait(
    (s) => s.accounts.length === 3 && s.accounts.every((a) => a.server.state === 'running'),
  );
  const codexWork = (s) => s.accounts.find((a) => a.tool === 'codex' && a.name === 'work');
  await wait((s) => codexWork(s)?.sessions?.live === 0);
  const foreignSocket = join(profiles[2].dir, 'fixture-foreign-socket');
  await writeFile(foreignSocket, '');
  try {
    await wait((s) => codexWork(s)?.server.state === 'running' && !codexWork(s).sessions);
    const list = await run('session', 'list', '--account', 'work');
    assert.equal(list.unavailable.length, 1);
    assert.equal(list.unavailable[0].account, 'work');
    assert.equal(list.unavailable[0].tool, 'codex');
    assert.match(list.unavailable[0].reason, /identity does not match/);
    assert.deepEqual([...list.live, ...list.recent], []);
    assert.equal(existsSync(join(profiles[2].dir, 'fixture-foreign-thread-read')), false);
  } finally {
    await rm(foreignSocket, { force: true });
  }
  const recovered = await wait((s) => codexWork(s)?.sessions?.live === 0);
  assert.deepEqual(codexWork(recovered).sessions, { live: 0, waiting: 0 });
  console.log(
    'PASS foreign Codex sockets expose no threads or counts and a verified empty listing restores zero',
  );
  for (const a of healthy.accounts) owned.add(a.server.pid);
  assert.equal(owned.size, 3);
  console.log(
    'PASS localized and C-locale native stamps are adopted and uncertain live PID records are preserved',
  );
  for (const a of healthy.accounts.filter((a) => a.tool === 'codex'))
    assert.equal(a.server.environmentId, a.email);
  const { cwd, pid, maxOutputTokens } = JSON.parse(
    await readFile(join(profiles[0].dir, 'fixture-rc.json'), 'utf8'),
  );
  assert.equal(cwd, home);
  assert.equal(maxOutputTokens, '4096');
  process.kill(pid, 'SIGTERM');
  const restarted = await wait((s) =>
    s.accounts.some(
      (a) => a.tool === 'claude' && a.server.state === 'running' && a.server.pid !== pid,
    ),
  );
  owned.add(restarted.accounts.find((a) => a.tool === 'claude').server.pid);
  console.log('PASS three account-local servers, idempotent start and owned child restart');
  await writeFile(
    join(profiles[2].dir, 'fixture-account.json'),
    JSON.stringify({ email: 'different@example.invalid' }),
  );
  await run('daemon', 'reconcile');
  const mismatch = await wait((s) =>
    s.accounts.some((a) => a.name === 'work' && a.server.state === 'identity_mismatch'),
  );
  assert.equal(mismatch.accounts.filter((a) => a.server.state === 'running').length, 2);
  console.log('PASS switching a named login stops its server while peer accounts remain live');
  const namedClaude = { tool: 'claude', name: 'work', dir: join(config, 'claude/work/config') };
  const claudes = [profiles[0], namedClaude];
  await configure([...claudes, profiles[1]]);
  await run('daemon', 'reconcile');
  const sharedFolder = home;
  const pair = await wait(async ({ accounts }) => {
    if (accounts.length !== 3 || !accounts.every((a) => a.server.state === 'running')) return false;
    for (const profile of claudes) {
      const row = accounts.find((a) => a.tool === 'claude' && a.name === profile.name);
      const record = join(profile.dir, 'fixture-rc.json');
      if (!row || !existsSync(record)) return false;
      const launch = JSON.parse((await readFile(record, 'utf8')) || 'null');
      if (launch?.pid !== row.server.pid) return false;
      assert.equal(launch.cwd, sharedFolder);
      const settings = join(profile.name === 'main' ? home : profile.dir, '.claude.json');
      const trust = JSON.parse(await readFile(settings, 'utf8'));
      assert.equal(trust.projects[sharedFolder].hasTrustDialogAccepted, true);
    }
    return true;
  });
  assert.equal(new Set(pair.accounts.map((a) => a.server.pid)).size, 3);
  const mainCodex = (a) => a.tool === 'codex' && a.name === 'main';
  assert.equal(
    pair.accounts.find(mainCodex).server.pid,
    healthy.accounts.find(mainCodex).server.pid,
  );
  console.log(
    'PASS two distinct Claude RC servers share the home folder with account-local login and trust beside one Codex server',
  );
  await writeFile(join(profiles[0].dir, 'fixture-slow-exit'), '');
  await writeFile(join(profiles[1].dir, 'fixture-stop-fails'), '');
  await run('daemon', 'stop');
  assert.equal((await run('status')).daemon, null);
  await rm(join(profiles[1].dir, 'fixture-stop-fails'));
  assert.ok(!existsSync(join(profiles[1].dir, 'fixture-disabled')));
  const last = JSON.parse(await readFile(join(profiles[0].dir, 'fixture-rc.json'), 'utf8'));
  const processState = await exec('ps', ['-p', String(last.pid), '-o', 'stat='], {
    env,
    timeout: 3000,
  }).then(
    (r) => r.stdout.trim(),
    () => '',
  );
  assert.ok(
    !processState || processState.startsWith('Z'),
    'A queued reconciliation restarted a worker during shutdown',
  );
  console.log('PASS daemon shutdown leaves a slow child stopped and returns offline status');
  await run('daemon', 'start');
  const managed = await wait(
    (s) => s.accounts.filter((a) => a.server.state === 'running').length === 3,
  );
  const endpoint = join(config, 'daemon', 'control.sock');
  await rm(endpoint);
  let interrupted = false;
  const closingSocket = createServer((peer) => {
    interrupted = true;
    process.kill(managed.daemon.pid, 'SIGTERM');
    peer.destroy();
  });
  try {
    await new Promise((resolve, reject) => {
      closingSocket.once('error', reject);
      closingSocket.listen(endpoint, resolve);
    });
    await run('daemon', 'stop');
    assert.ok(interrupted);
  } finally {
    await new Promise((resolve) => closingSocket.close(resolve));
  }
  const live = async (pid) => {
    const result = await exec('ps', ['-p', String(pid), '-o', 'stat='], {
      env,
      timeout: 3000,
    }).then(
      (r) => r.stdout.trim(),
      () => '',
    );
    return !!result && !result.startsWith('Z');
  };
  const deadline = Date.now() + 20_000;
  while ((await live(managed.daemon.pid)) && Date.now() < deadline) await pause(100);
  assert.equal(await live(managed.daemon.pid), false, 'Daemon did not finish service shutdown.');
  for (const row of managed.accounts)
    if (row.server.pid)
      assert.equal(await live(row.server.pid), false, 'A service child survived SIGTERM.');
  console.log(
    'PASS service-manager SIGTERM during a reset shutdown connection cleans up every owned worker',
  );
  await writeFile(join(profiles[1].dir, 'fixture-slow-start'), '');
  const starting = await run('daemon', 'start');
  const until = Date.now() + 12_000;
  let nativePid;
  while (Date.now() < until && !nativePid) {
    const text = await readFile(join(profiles[1].dir, 'fixture-starting'), 'utf8').catch(
      () => undefined,
    );
    if (text) nativePid = Number(text);
    else await pause(50);
  }
  assert.ok(nativePid, 'Fixture native startup never reached its handoff.');
  process.kill(starting.daemon.pid, 'SIGTERM');
  await run('daemon', 'stop');
  const stoppedAt = Date.now() + 20_000;
  while ((await live(starting.daemon.pid)) && Date.now() < stoppedAt) await pause(100);
  assert.equal(await live(starting.daemon.pid), false);
  assert.equal(await live(nativePid), false, 'An in-flight native child escaped shutdown.');
  console.log(
    'PASS public stop waits for an already-draining native startup and leaves no detached child',
  );
  await rm(join(profiles[1].dir, 'fixture-slow-start'));
  await run('daemon', 'start');
  const abandoned = await wait(
    (s) => s.accounts.filter((a) => a.server.state === 'running').length === 3,
  );
  process.kill(abandoned.daemon.pid, 'SIGKILL');
  const crashDeadline = Date.now() + 3_000;
  while ((await live(abandoned.daemon.pid)) && Date.now() < crashDeadline) await pause(50);
  await run('daemon', 'stop');
  for (const row of abandoned.accounts)
    if (row.server.pid)
      assert.equal(await live(row.server.pid), false, 'An owned worker survived offline stop.');
  console.log('PASS explicit stop reclaims verified workers left by a daemon crash');
  const pausedHome = join(home, 'paused');
  const pausedDir = join(pausedHome, '.dojo', 'daemon');
  await mkdir(pausedDir, { recursive: true });
  await writeFile(join(pausedDir, 'recovery-stopped'), '1\n');
  let advertised = false;
  const watcher = watch(pausedDir, (_, path) => {
    if (path === 'control.sock') advertised = true;
  });
  try {
    await exec(native, ['daemon', 'run'], {
      env: { ...env, HOME: pausedHome, DOJO_RECOVERY: '1' },
      timeout: 5000,
    });
    await pause(100);
    assert.equal(advertised, false, 'A paused watchdog daemon advertised a service socket.');
  } finally {
    watcher.close();
  }
  console.log(
    'PASS a late watchdog spawn exits before advertising the socket or starting providers',
  );
  await verifyUsage({ home, native, env, run, account: namedClaude });
  await verifyCodexCompatibility({ native, home, env, run, wait, live });
  await verifyAccountChanges({ home, config, run, native, env, account: namedClaude });
} finally {
  ambiguousChild?.kill('SIGTERM');
  await exec(native, ['daemon', 'stop', '--json'], { env, timeout: 15_000 }).catch(() => {});
  await rm(home, { recursive: true, force: true });
}

if (process.platform === 'linux') await import('./sessions.mjs');
await import('./desktop.mjs');
for (const [program, args] of [
  [resolve('apps/cli/node_modules/.bin/bun'), ['testing/codex-relay.mjs']],
  [resolve('apps/cli/node_modules/.bin/bun'), ['testing/claude-cold-usage.mjs']],
  [process.execPath, ['testing/codex-controls.mjs', native]],
  [process.execPath, ['testing/rc-cli.mjs', native]],
  [process.execPath, ['testing/uninstall.mjs', native]],
  [process.execPath, ['testing/cli.mjs', native]],
  [process.execPath, ['testing/shared-ssh.mjs', native]],
  [process.execPath, ['testing/claude-projects.mjs', native]],
  [process.execPath, ['testing/rc-consent.mjs', native]],
  [process.execPath, ['testing/manual-daemon.mjs', native]],
  [process.execPath, ['testing/default-accounts.mjs', native]],
  [process.execPath, ['testing/daemon-update.mjs', native]],
  [process.execPath, ['testing/rc-settings.mjs', native]],
  [process.execPath, ['testing/rc-resume.mjs', native]],
  [process.execPath, ['testing/exec.mjs', native]],
  [resolve('apps/cli/node_modules/.bin/bun'), ['testing/tui-data.mjs']],
  [resolve('apps/cli/node_modules/.bin/bun'), ['testing/plugins.mjs']],
  [resolve('apps/cli/node_modules/.bin/bun'), ['testing/remote-sign-in.mjs', native]],
  [resolve('apps/cli/node_modules/.bin/bun'), ['testing/sign-in-flow.mjs']],
  [process.execPath, ['testing/tui-theme.mjs']],
  [process.execPath, ['testing/mac-signature.mjs']],
  ['python3', ['testing/tui-pty.py', native]],
]) {
  const result = await exec(program, args, { timeout: 180_000 });
  if (result.stdout.trim()) console.log(result.stdout.trim());
}
