import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';

// Two Claude logins serve one folder and share one projects folder, as dojo sets them up. The
// fake claude keeps Claude's per-folder record of the environment its server registered.
const exec = promisify(execFile),
  binary = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const home = await realpath(await mkdtemp('/tmp/dojo-rc-resume-')),
  config = join(home, '.dojo'),
  bin = join(home, '.local/bin'),
  repo = join(home, 'repo');
const profiles = { main: join(home, '.claude'), work: join(config, 'claude/work/config') };
const env = {
  HOME: home,
  PATH: bin + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TEST_ONLY: '1',
  DOJO_TMUX_SOCKET: 'dojo-rc-resume-' + process.pid,
};
const fixture = resolve('testing/fixtures/remote-cli.mjs'),
  q = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const dojo = (...args) => exec(binary, args, { cwd: home, env, timeout: 60_000 });
const run = async (...args) => JSON.parse((await dojo('--json', ...args)).stdout);
const server = async (name) =>
  (await run('status')).accounts
    .find((a) => a.tool === 'claude' && a.name === name)
    ?.rcProjects?.find((p) => p.folder === repo);
const copy = (name) =>
  join(
    config,
    'daemon/rc-records',
    name + '.' + createHash('sha256').update(repo).digest('hex') + '.json',
  );
const events = async () =>
  (await readFile(join(home, 'fixture-rc-events.log'), 'utf8').catch(() => ''))
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [at, email, ...rest] = line.split(' ');
      return { at: Number(at), who: email.split('@')[0], text: rest.join(' ') };
    });
let seen = 0;
const fresh = async () => {
  const all = await events();
  const next = all.slice(seen);
  seen = all.length;
  return next;
};
async function until(check, what, ms = 30_000) {
  const deadline = Date.now() + ms;
  do {
    const value = await check();
    if (value) return value;
    await pause(150);
  } while (Date.now() < deadline);
  throw Error('Timed out waiting for ' + what + '.');
}
const both = () =>
  until(async () => {
    const [main, work] = [await server('main'), await server('work')];
    return main?.pid && work?.pid && main.state === 'running' && { main, work };
  }, 'both servers');
const environment = (log, who, verb) =>
  log.find((e) => e.who === who && e.text.startsWith(verb + ' '))?.text.split(' ')[1];
try {
  for (const dir of [bin, join(repo, '.git'), ...Object.values(profiles)])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  await mkdir(join(profiles.main, 'projects'), { mode: 0o700 });
  await symlink(join(profiles.main, 'projects'), join(profiles.work, 'projects'));
  await writeFile(
    join(bin, 'claude'),
    '#!/bin/sh\nexec ' + q(process.execPath) + ' ' + q(fixture) + ' claude "$@"\n',
    { mode: 0o700 },
  );
  await writeFile(
    join(config, 'config.toml'),
    'hostFolder=' +
      JSON.stringify(join(config, 'host')) +
      '\n' +
      Object.keys(profiles)
        .map(
          (n) =>
            '[[accounts]]\ntool="claude"\nname="' +
            n +
            '"\nemail="' +
            n +
            '@x.invalid"' +
            (n === 'main' ? '\nregistered=true' : ''),
        )
        .join('\n') +
      '\n',
  );
  for (const [name, dir] of Object.entries(profiles)) {
    await writeFile(
      join(dir, 'fixture-account.json'),
      JSON.stringify({ email: name + '@x.invalid' }),
    );
    await writeFile(
      join(name === 'main' ? home : dir, '.claude.json'),
      JSON.stringify({ remoteDialogSeen: true }),
    );
  }
  for (const name of Object.keys(profiles))
    await run('rc', 'set-primary', repo, '--account', name, '--spawn', 'worktree', '--yes');

  await run('daemon', 'start');
  await both();
  let log = await fresh();
  const first = {
    main: environment(log, 'main', 'fresh'),
    work: environment(log, 'work', 'fresh'),
  };
  assert.ok(first.main && first.work && first.main !== first.work, JSON.stringify(log));
  assert.ok(!log.some((e) => e.text.startsWith('deferred')), JSON.stringify(log));
  const wrote = log.find((e) => e.who === 'main' && e.text.startsWith('wrote')).at;
  const started = log.find((e) => e.who === 'work' && e.text.startsWith('start')).at;
  assert.ok(started >= wrote, 'work started before main wrote its record');
  for (const name of Object.keys(profiles))
    assert.equal(JSON.parse(await readFile(copy(name), 'utf8')).environmentId, first[name]);
  console.log(
    'PASS servers sharing a folder start one at a time and each registers its own environment',
  );

  await run('daemon', 'stop');
  await run('daemon', 'start');
  await both();
  log = await fresh();
  for (const name of Object.keys(profiles)) {
    assert.equal(environment(log, name, 'kept'), first[name], JSON.stringify(log));
    assert.equal(environment(log, name, 'reused'), first[name], JSON.stringify(log));
  }
  assert.ok(!log.some((e) => e.text.startsWith('deferred')), JSON.stringify(log));
  console.log('PASS after a restart, every login reuses its own environment');

  // A running server rewrites its record. dojo keeps that copy for the next start.
  const { main, work } = await both();
  process.kill(main.pid, 'SIGUSR2');
  await until(
    async () =>
      JSON.parse(await readFile(copy('main'), 'utf8')).activeSessionIds?.includes('session-0'),
    'the refreshed copy',
  );
  process.kill(work.pid, 'SIGUSR2');
  await until(
    async () =>
      JSON.parse(await readFile(copy('work'), 'utf8')).activeSessionIds?.includes('session-0'),
    'the refreshed copy',
  );
  await run('daemon', 'stop');
  await run('daemon', 'start');
  await both();
  log = await fresh();
  for (const name of Object.keys(profiles))
    assert.ok(
      log.some((e) => e.who === name && e.text === 'reused ' + first[name] + ' session-0'),
      JSON.stringify(log),
    );
  console.log('PASS dojo keeps each copy current as its server rewrites the record');

  // Another server's rewrite lands just after this one writes. It exits, and dojo starts it again.
  const before = await both();
  await writeFile(join(profiles.work, 'fixture-rc-race'), await readFile(copy('main')));
  process.kill(before.work.pid, 'SIGTERM');
  await run('daemon', 'reconcile');
  const after = await until(async () => {
    const row = await server('work');
    return row?.pid !== before.work.pid && row?.state === 'running' && row;
  }, 'the restarted server');
  log = await fresh();
  assert.ok(log.some((e) => e.who === 'work' && e.text === 'lost the write race'));
  assert.equal(log.filter((e) => e.who === 'work' && e.text === 'wrote ' + first.work).length, 1);
  assert.equal(after.warning, undefined);
  assert.equal((await server('main')).pid, before.main.pid);
  console.log('PASS a server that loses the record to another server is started once more');

  // Claude may keep the record somewhere else. The server still runs, with a warning.
  await writeFile(join(profiles.work, 'fixture-rc-no-record'), '');
  process.kill(after.pid, 'SIGTERM');
  await run('daemon', 'reconcile');
  const warned = await until(async () => {
    const row = await server('work');
    return row?.warning && row;
  }, 'the warning');
  assert.equal(warned.state, 'running');
  assert.equal(
    warned.warning,
    'work@x.invalid won’t keep its sessions across restarts in ' + repo + '.',
  );
  assert.equal((await server('main')).warning, undefined);
  assert.match(
    (await dojo('status')).stdout,
    /! work@x.invalid won’t keep its sessions across restarts/,
  );
  assert.match((await dojo('rc', 'list', '--account', 'work')).stdout, /won’t keep its sessions/);
  console.log(
    'PASS a server whose record is missing still runs, and status says it may not resume',
  );
} finally {
  try {
    await dojo('daemon', 'stop');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
