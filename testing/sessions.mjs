import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';

const exec = promisify(execFile);
const peerHome = await mkdtemp('/tmp/dojo-rs-');
const home = await mkdtemp(join(tmpdir(), 'dojo-s-'));
const native = resolve(`dist/dojo-${process.platform}-${process.arch}`);
const commands = join(home, '.local', 'bin');
const config = join(home, '.dojo');
const fixture = resolve('testing/fixtures/remote-cli.mjs');
const env = {
  HOME: home,
  PATH: commands + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TMUX_SOCKET: 'dojo-sessions-' + process.pid,
  DOJO_TEST_ONLY: '1',
};
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const run = async (...args) =>
  JSON.parse((await exec(native, ['--json', ...args], { env, timeout: 30_000 })).stdout);

const one = join(home, '.claude'),
  two = join(config, 'claude', 'work', 'config'),
  hostFolder = join(config, 'host'),
  folder = join(home, "original session's folder");
const wait = async (test) => {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const list = await run('session', 'list');
    const hit = test(list);
    if (hit) return hit;
    await pause(200);
  }
  throw new Error('Timed out waiting for fixture session');
};
let seed;
try {
  for (const d of [commands, one, two, folder, hostFolder]) await mkdir(d, { recursive: true });
  await mkdir(join(one, 'projects'));
  await symlink(join(one, 'projects'), join(two, 'projects'), 'dir');
  const actualTmux = (
    await exec('/bin/sh', ['-c', 'command -v tmux'], {
      env: { PATH: '/usr/bin:/bin:/opt/homebrew/bin' },
      timeout: 3000,
    })
  ).stdout.trim();
  await writeFile(
    join(commands, 'tmux'),
    [
      '#!/bin/sh',
      'set -eu',
      'case " $* " in *" -L $DOJO_TMUX_SOCKET "*) :;; *) exit 3;; esac',
      'case " $* " in *" display-message "*)',
      '  if [ -f "$HOME/pending-at-close" ]; then mv "$HOME/pending-at-close" "$HOME/.dojo/config.toml"; fi',
      '  if [ -f "$HOME/hide-source-registry" ]; then',
      '    IFS= read -r registry < "$HOME/hide-source-registry"',
      '    rm "$HOME/hide-source-registry"',
      '    mv "$registry" "$registry.fixture-hidden"',
      '  fi;; esac',
      'case " $* " in *" kill-pane "*) test ! -f "$HOME/refuse-pane-close" || exit 1;; esac',
      'exec ' + quote(actualTmux) + ' "$@"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  await writeFile(
    join(commands, 'claude'),
    '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + ' claude "$@"\n',
    { mode: 0o755 },
  );
  await writeFile(
    join(one, 'fixture-account.json'),
    JSON.stringify({ email: 'main@example.invalid' }),
  );
  await writeFile(
    join(two, 'fixture-account.json'),
    JSON.stringify({ email: 'work@example.invalid' }),
  );
  await writeFile(
    join(config, 'config.toml'),
    'hosts = ["preview-host"]\nhostFolder = ' +
      JSON.stringify(hostFolder) +
      '\n[[accounts]]\ntool = "claude"\nname = "main"\n[[accounts]]\ntool = "claude"\nname = "work"\nemail = "work@example.invalid"\n',
  );
  const peerBin = join(peerHome, '.local/bin');
  await mkdir(peerBin, { recursive: true });
  await writeFile(
    join(peerBin, 'dojo'),
    [
      '#!/bin/sh',
      `if [ "$1 $2" = "--json session" ]; then printf '%s\\0' "$@" > "$HOME/session-argv"; fi`,
      'exec ' + quote(native) + ' "$@"',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  await mkdir(join(peerHome, '.dojo'), { recursive: true });
  await writeFile(
    join(peerHome, '.dojo/config.toml'),
    'hostFolder = ' + JSON.stringify(peerHome) + '\naccounts = []\n',
  );
  await writeFile(
    join(commands, 'ssh'),
    [
      '#!/bin/sh',
      'set -eu',
      'case " $* " in *" -t "*) :;; *) exit 3;; esac',
      'while [ "$1" != "--" ]; do shift; done',
      'shift',
      '[ "$1" = preview-host ]',
      'shift',
      'export HOME=' + quote(peerHome),
      'export DOJO_TMUX_SOCKET=' + quote(env.DOJO_TMUX_SOCKET + '-peer'),
      'exec /bin/sh -c "$1"',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  await run('daemon', 'start');
  await assert.rejects(run('session', 'start', 'removed'), /unknown command/);
  seed = spawn(
    process.execPath,
    [fixture, 'claude', '--remote-control', 'sample', '--name', 'sample'],
    {
      cwd: folder,
      env: { ...env, CLAUDE_CONFIG_DIR: two },
      stdio: 'ignore',
    },
  );
  const live = await wait((r) =>
    r.live.find((s) => s.account === 'work' && s.name === 'sample' && s.link),
  );
  assert.equal(live.cwd, folder);
  assert.equal(live.status, 'busy');
  const registry = join(two, 'sessions', live.pid + '.json');
  const record = JSON.parse(await readFile(registry, 'utf8'));
  record.status = 'idle';
  await writeFile(registry, JSON.stringify(record));
  await wait((r) => r.live.find((s) => s.id === live.id && s.status === 'waiting'));
  const sessionCounts = async () => {
    const status = await run('status');
    return status.accounts.find((a) => a.tool === 'claude' && a.name === 'work')?.sessions;
  };
  const countsBy = Date.now() + 10_000;
  while ((await sessionCounts())?.waiting !== 1 && Date.now() < countsBy) await pause(100);
  assert.deepEqual(await sessionCounts(), { live: 1, waiting: 1 });
  const text = (await exec(native, ['status'], { env, timeout: 5000 })).stdout;
  assert.match(text, /1 live · 1 waiting/);
  await run('session', 'close', live.id, '--account', 'work');
  const closed = await wait((r) => r.recent.find((s) => s.id === live.id));
  assert.equal(closed.account, 'work');
  const inactive = await run('session', 'resume', live.id, '--account', 'main');
  assert.ok(inactive.target.startsWith('dojo-claude-main:'));
  const elsewhere = await wait((r) => r.live.find((s) => s.id === live.id && s.account === 'main'));
  assert.equal(elsewhere.cwd, folder);
  await assert.rejects(
    run('session', 'resume', live.id, '--account', 'work'),
    /still live under main/,
  );
  await run('session', 'close', live.id, '--account', 'main');
  await rm(join(one, 'fixture-resume.json'));
  console.log(
    'PASS plain resume can open inactive shared history but does not interrupt a live owner',
  );
  const resumed = await run('session', 'resume', live.id, '--account', 'work');
  assert.ok(resumed.target.startsWith('dojo-claude-work:'));
  const reopened = await wait((r) =>
    r.live.find((s) => s.id === live.id && s.account === 'work' && s.link),
  );
  assert.equal(reopened.cwd, folder);
  assert.notEqual(reopened.pid, live.pid);
  console.log(
    'PASS provider-created Remote Control discovery, busy → waiting, close and same-account resume in the original folder',
  );
  const transcript = join(
    one,
    'projects',
    folder.replace(/[^A-Za-z0-9]/g, '-'),
    live.id + '.jsonl',
  );
  await writeFile(
    transcript,
    JSON.stringify({ type: 'custom-title', customTitle: 'Fix login bug', sessionId: live.id }) +
      '\n',
    { flag: 'a' },
  );
  const original = await readFile(transcript);
  await exec('tmux', ['-L', env.DOJO_TMUX_SOCKET, 'kill-session', '-t', '=dojo-claude-main'], {
    env,
    timeout: 3000,
  });
  const noDestination = () =>
    assert.rejects(
      exec('tmux', ['-L', env.DOJO_TMUX_SOCKET, 'has-session', '-t', '=dojo-claude-main'], {
        env,
        timeout: 3000,
      }),
    );
  const accountFile = join(config, 'config.toml');
  const accounts = await readFile(accountFile, 'utf8');
  const withPending = (name) =>
    accounts.replace('name = "' + name + '"', 'name = "' + name + '"\nchangePending = true');
  try {
    await writeFile(accountFile, withPending('main'));
    await assert.rejects(
      run('session', 'resume', live.id, '--account', 'main'),
      /account change in progress/,
    );
    await writeFile(accountFile, accounts);
    await writeFile(join(home, 'pending-at-close'), withPending('work'));
    await assert.rejects(
      run('session', 'continue', live.id, '--account', 'main'),
      /account change in progress/,
    );
    assert.ok(process.kill(reopened.pid, 0));
    await noDestination();
  } finally {
    await rm(join(home, 'pending-at-close'), { force: true });
    await writeFile(accountFile, accounts);
  }
  console.log(
    'PASS an account change blocks a new destination and a pending source is kept alive during handoff',
  );
  const currentRegistry = join(two, 'sessions', reopened.pid + '.json');
  await writeFile(join(home, 'hide-source-registry'), currentRegistry + '\n');
  try {
    await assert.rejects(
      run('session', 'continue', live.id, '--account', 'main'),
      /Could not verify the live Claude session/,
    );
    assert.ok(process.kill(reopened.pid, 0), 'An unverified source was signaled.');
    await noDestination();
    await assert.rejects(readFile(join(one, 'fixture-resume.json')), { code: 'ENOENT' });
  } finally {
    await rename(currentRegistry + '.fixture-hidden', currentRegistry).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    await rm(join(home, 'hide-source-registry'), { force: true });
  }
  console.log(
    'PASS losing the verified source registration leaves its live process intact and prevents destination launch',
  );
  const sourceTarget = reopened.tmux.target;
  const pane = await exec(
    'tmux',
    ['-L', env.DOJO_TMUX_SOCKET, 'display-message', '-p', '-t', sourceTarget, '#{pane_pid}'],
    { env, timeout: 3000 },
  );
  assert.equal(Number(pane.stdout.trim()), reopened.pid);
  await exec(
    'tmux',
    ['-L', env.DOJO_TMUX_SOCKET, 'set-option', '-w', '-t', sourceTarget, 'remain-on-exit', 'on'],
    { env, timeout: 3000 },
  );
  await writeFile(join(home, 'refuse-pane-close'), '1');
  await assert.rejects(
    run('session', 'continue', live.id, '--account', 'main'),
    /Could not close the source session pane/,
  );
  await assert.rejects(readFile(join(one, 'fixture-resume.json')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(transcript), original);
  await noDestination();
  await rm(join(home, 'refuse-pane-close'));
  await exec('tmux', ['-L', env.DOJO_TMUX_SOCKET, 'kill-pane', '-t', sourceTarget], {
    env,
    timeout: 3000,
  });
  console.log('PASS a failed managed-pane close prevents launching the destination');
  await exec(
    'tmux',
    [
      '-L',
      env.DOJO_TMUX_SOCKET,
      'new-session',
      '-d',
      '-s',
      'dojo-claude-main',
      '-n',
      'Fix-login-bug',
      'sleep 600',
    ],
    { env, timeout: 3000 },
  );
  const idle = await run('session', 'continue', live.id, '--account', 'main');
  assert.ok(idle.target.startsWith('dojo-claude-main:'));
  assert.equal(idle.name, 'Fix-login-bug-2');
  const fromMain = await wait((r) => r.live.find((s) => s.id === live.id && s.account === 'main'));
  const source = JSON.parse(await readFile(join(one, 'sessions', fromMain.pid + '.json'), 'utf8'));
  await writeFile(
    join(two, 'fixture-resume-after.json'),
    JSON.stringify({ pid: fromMain.pid, startTicks: source.procStart }),
  );
  const switched = await run('session', 'continue', live.id, '--account', 'work');
  const dest = await wait((r) => r.live.find((s) => s.id === live.id && s.account === 'work'));
  assert.notEqual(dest.pid, fromMain.pid);
  assert.equal(dest.cwd, folder);
  assert.equal(dest.tmux.target, switched.target);
  assert.equal(switched.name, 'Fix-login-bug');
  assert.deepEqual(JSON.parse(await readFile(join(two, 'fixture-resume.json'), 'utf8')), {
    id: live.id,
    cwd: folder,
    remote: switched.name,
  });
  assert.equal((await run('session', 'list')).live.filter((s) => s.id === live.id).length, 1);
  assert.equal(
    (await run('session', 'continue', live.id, '--account', 'work')).target,
    switched.target,
  );
  assert.deepEqual(await readFile(transcript), original);
  console.log(
    'PASS inactive and live Claude sessions continue across accounts in their original folder with one writer and preserved history',
  );
  console.log('PASS a continued conversation keeps a unique name from its title, not the account');
  await run('session', 'close', live.id, '--account', 'work');
  await writeFile(join(one, 'fixture-hold-registration'), '1');
  const pending = await run('session', 'continue', live.id, '--account', 'main');
  await run('daemon', 'stop');
  await run('daemon', 'start');
  assert.equal(
    (await run('session', 'continue', live.id, '--account', 'main')).target,
    pending.target,
  );
  await assert.rejects(
    run('session', 'continue', live.id, '--account', 'work'),
    /already starting/,
  );
  await rm(join(one, 'fixture-hold-registration'));
  await wait((r) => r.live.find((s) => s.id === live.id && s.account === 'main' && s.link));
  await writeFile(accountFile, withPending('main'));
  try {
    assert.equal((await run('session', 'close', live.id, '--account', 'main')).closed, true);
  } finally {
    await writeFile(accountFile, accounts);
  }
  console.log(
    'PASS daemon restart preserves pending resume ownership until the provider registers',
  );
  await run('daemon', 'stop');
  assert.ok((await run('session', 'list')).recent.some((row) => row.id === live.id));
  assert.equal((await run('status')).daemon, null);
  console.log('PASS session listing preserves an intentionally stopped backend');
  await assert.rejects(
    run('session', 'list', '--account', 'work', '--host', 'preview-host'),
    /No account matches work\./,
  );
  const peerFolder = "relative peer's folder";
  await assert.rejects(
    run(
      'session',
      'resume',
      live.id,
      '--account',
      'work',
      '--folder',
      peerFolder,
      '--host',
      'preview-host',
    ),
    /No Claude account matches work\./,
  );
  assert.deepEqual((await readFile(join(peerHome, 'session-argv'), 'utf8')).split('\0'), [
    '--json',
    'session',
    'resume',
    '--account',
    'work',
    '--folder',
    peerFolder,
    '--',
    live.id,
    '',
  ]);
  assert.equal((await run('status')).daemon, null);
  console.log(
    'PASS SSH session dispatch reaches the peer CLI, forwards JSON and the account, and propagates a peer error',
  );
} finally {
  if (seed && seed.exitCode === null && seed.signalCode === null) seed.kill('SIGTERM');
  await exec(native, ['daemon', 'stop', '--json'], { env, timeout: 15_000 }).catch(() => {});
  await exec('tmux', ['-L', env.DOJO_TMUX_SOCKET, 'kill-server'], { env, timeout: 3000 }).catch(
    () => {},
  );
  await exec(native, ['daemon', 'stop'], {
    env: { ...env, HOME: peerHome, DOJO_TMUX_SOCKET: env.DOJO_TMUX_SOCKET + '-peer' },
    timeout: 15_000,
  }).catch(() => {});
  await rm(peerHome, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
}
