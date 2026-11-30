import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile),
  binary = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const home = await realpath(await mkdtemp('/tmp/dojo-rc-settings-')),
  config = join(home, '.dojo'),
  bin = join(home, '.local/bin'),
  repo = join(home, 'repo'),
  extra = join(home, 'extra');
const profiles = {
  main: join(home, '.claude'),
  work: join(config, 'claude/work/config'),
};
const emails = {
  main: 'main@example.invalid',
  work: 'work@example.invalid',
};
const env = {
  HOME: home,
  PATH: bin + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TEST_ONLY: '1',
  DOJO_TMUX_SOCKET: 'dojo-rc-settings-' + process.pid,
};
const fixture = resolve('testing/fixtures/remote-cli.mjs'),
  q = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const dojo = (...args) => exec(binary, args, { cwd: home, env, timeout: 25_000 });
const run = async (...args) => JSON.parse((await dojo('--json', ...args)).stdout);
const project = async (name, folder) =>
  (await run('status')).accounts
    .find((a) => a.tool === 'claude' && a.name === name)
    ?.rcProjects?.find((p) => p.folder === folder);
const launched = async (name, pid) =>
  JSON.parse(
    await readFile(join(profiles[name], 'fixture-rc-' + pid + '.json'), 'utf8').catch(() => 'null'),
  );
async function until(check, what) {
  const deadline = Date.now() + 15_000;
  do {
    const value = await check();
    if (value) return value;
    await pause(150);
  } while (Date.now() < deadline);
  throw Error('Timed out waiting for ' + what + '.');
}
const started = async (name, folder, other) => {
  const row = await until(
    async () => {
      const p = await project(name, folder);
      return p?.pid && p.pid !== other && (await launched(name, p.pid)) && p;
    },
    name + ' in ' + folder,
  );
  return { ...row, args: await launched(name, row.pid) };
};
try {
  for (const dir of [bin, join(repo, '.git'), join(extra, '.git'), ...Object.values(profiles)])
    await mkdir(dir, { recursive: true, mode: 0o700 });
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
      Object.entries(emails)
        .map(
          ([n, e]) =>
            '[[accounts]]\ntool="claude"\nname="' +
            n +
            '"\nemail="' +
            e +
            '"' +
            (n === 'main' ? '\nregistered=true' : ''),
        )
        .join('\n') +
      '\n',
  );
  for (const [name, dir] of Object.entries(profiles)) {
    await writeFile(join(dir, 'fixture-account.json'), JSON.stringify({ email: emails[name] }));
    const settings = join(name === 'main' ? home : dir, '.claude.json');
    await writeFile(
      settings,
      JSON.stringify({
        remoteDialogSeen: true,
        projects: { [home]: { hasTrustDialogAccepted: true } },
      }),
    );
  }

  // Options given with the folder apply from the first start.
  await run(
    'rc',
    'set-primary',
    repo,
    '--account',
    'work',
    '--spawn',
    'worktree',
    '--name',
    'alt',
    '--capacity',
    '4',
    '--yes',
  );
  await run('rc', 'add', extra, '--account', 'main', '--spawn', 'worktree', '--yes');
  await run('daemon', 'start');
  const work = await started('work', repo);
  assert.deepEqual(
    { spawn: work.args.spawn, capacity: work.args.capacity, prefix: work.args.prefix },
    { spawn: 'worktree', capacity: '4', prefix: 'alt' },
  );
  assert.equal(work.args.name, 'alt');
  assert.deepEqual(work.settings, { spawn: 'worktree', name: 'alt', capacity: 4 });
  assert.equal(work.pending, undefined);
  console.log(
    'PASS rc set-primary and rc add save spawn mode, name and capacity, and new servers start with them',
  );

  // Without a name, Claude picks its own session names.
  const main = await started('main', home);
  assert.deepEqual(
    [main.args.spawn, main.args.capacity, main.args.prefix, main.args.name],
    ['same-dir', null, null, null],
  );
  const mainExtra = await started('main', extra);
  assert.deepEqual(
    [mainExtra.args.spawn, mainExtra.args.prefix, mainExtra.args.name],
    ['worktree', null, null],
  );
  console.log('PASS primary and extra folders without a name pass no session naming flags');

  // A change waits for the next start and shows as pending until then.
  await run('rc', 'set', repo, '--account', 'work', '--spawn', 'same-dir', '--capacity', '2');
  const pending = await until(async () => {
    const p = await project('work', repo);
    return p?.pending && p;
  }, 'the pending change');
  assert.equal(pending.pid, work.pid);
  assert.deepEqual(pending.settings, { spawn: 'same-dir', name: 'alt', capacity: 2 });
  assert.match(
    (await dojo('rc', 'list', '--account', 'work')).stdout,
    /same-dir, name alt, capacity 2 · New settings apply when this server restarts\./,
  );
  assert.match(
    (await dojo('status')).stdout,
    new RegExp(
      'work@example\\.invalid · ' + repo + ' · New settings apply when this server restarts\\.',
    ),
  );
  assert.match(await readFile(join(config, 'config.toml'), 'utf8'), /capacity = 2/);
  process.kill(work.pid, 'SIGTERM');
  await run('daemon', 'reconcile');
  const restarted = await started('work', repo, work.pid);
  assert.deepEqual(
    [restarted.args.spawn, restarted.args.capacity, restarted.args.name],
    ['same-dir', '2', 'alt'],
  );
  assert.equal(restarted.pending, undefined);
  console.log('PASS rc set leaves the running server alone and shows the change as pending');

  await assert.rejects(
    dojo('rc', 'set', repo, '--account', 'work', '--spawn', 'session', '--capacity', '2'),
    /Capacity does not apply to --spawn session/,
  );
  await assert.rejects(
    dojo('rc', 'set', bin, '--account', 'work', '--spawn', 'worktree'),
    /Serve this folder first/,
  );
  await assert.rejects(dojo('rc', 'set', repo, '--account', 'work'), /Choose --spawn/);
  await assert.rejects(
    dojo('rc', 'set', '~', '--account', 'main', '--spawn', 'worktree'),
    /not in a git repository, which --spawn worktree needs/,
  );
  await assert.rejects(
    dojo('rc', 'add', bin, '--account', 'main', '--spawn', 'worktree', '--yes'),
    /not in a git repository/,
  );
  await assert.rejects(
    dojo('rc', 'set', repo, '--account', 'work', '--spawn', 'elsewhere'),
    /Allowed choices are same-dir, worktree, session/,
  );
  await run('rc', 'set', repo, '--account', 'work', '--spawn', 'session');
  assert.deepEqual((await project('work', repo)).settings, { spawn: 'session', name: 'alt' });
  await run('rc', 'set', repo, '--account', 'work', '--reset');
  assert.equal((await project('work', repo)).settings, undefined);
  await run('rc', 'set', '~', '--account', 'main', '--name', 'home');
  assert.deepEqual((await project('main', home)).settings, { name: 'home' });
  await run('rc', 'remove', extra, '--account', 'main', '--yes');
  assert.deepEqual((await project('main', home)).settings, { name: 'home' });
  await run('rc', 'set', repo, '--account', 'work', '--name', 'gone');
  await run('rc', 'set-primary', home, '--account', 'work', '--yes');
  assert.doesNotMatch(await readFile(join(config, 'config.toml'), 'utf8'), /gone/);
  console.log(
    'PASS rc set rejects bad options, unserved folders and worktrees outside git, drops capacity for session mode, resets, and settings leave with their folder',
  );
} finally {
  try {
    await dojo('daemon', 'stop');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
