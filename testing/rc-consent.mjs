import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { inTerminal } from './email-accounts.mjs';

const exec = promisify(execFile),
  binary = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const home = await realpath(await mkdtemp('/tmp/dojo-rc-consent-')),
  config = join(home, '.dojo'),
  bin = join(home, '.local/bin'),
  // The empty folder older versions served by default, and a folder chosen by hand.
  oldFolder = join(config, 'host'),
  repo = join(home, 'repo');
// main is new. work serves a folder it chose. old was set up by an older version.
const profiles = {
  main: join(home, '.claude'),
  work: join(config, 'claude/work/config'),
  old: join(config, 'claude/old/config'),
};
const settings = Object.fromEntries(
  Object.entries(profiles).map(([n, dir]) => [n, join(n === 'main' ? home : dir, '.claude.json')]),
);
const env = {
  HOME: home,
  PATH: bin + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TEST_ONLY: '1',
  DOJO_TMUX_SOCKET: 'dojo-rc-consent-' + process.pid,
};
const fixture = resolve('testing/fixtures/remote-cli.mjs'),
  q = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const dojo = (...args) => exec(binary, args, { cwd: home, env, timeout: 25_000 });
const run = async (...args) => JSON.parse((await dojo('--json', ...args)).stdout);
const row = async (name) =>
  (await run('status')).accounts.find((a) => a.tool === 'claude' && a.name === name);
async function until(check, what) {
  const deadline = Date.now() + 15_000;
  do {
    const value = await check();
    if (value) return value;
    await pause(150);
  } while (Date.now() < deadline);
  throw Error('Timed out waiting for ' + what + '.');
}
const trusted = async (name, folder) =>
  JSON.parse(await readFile(settings[name], 'utf8')).projects?.[folder]?.hasTrustDialogAccepted ===
  true;
const launched = async (name, pid) =>
  JSON.parse(await readFile(join(profiles[name], 'fixture-rc-' + pid + '.json'), 'utf8'));
const failures = async () =>
  (await readFile(join(profiles.work, 'fixture-rc-failed'), 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean).length;
try {
  for (const dir of [bin, oldFolder, repo, ...Object.values(profiles)])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(bin, 'claude'),
    '#!/bin/sh\nexec ' + q(process.execPath) + ' ' + q(fixture) + ' claude "$@"\n',
    { mode: 0o700 },
  );
  const folders = {
    work: '\n[accounts.rc]\nprimary=' + JSON.stringify(repo),
    old:
      '\n[accounts.rc]\nprimary=' +
      JSON.stringify(oldFolder) +
      '\n[accounts.rc.settings.' +
      JSON.stringify(oldFolder) +
      ']\nname="kept"',
  };
  await writeFile(
    join(config, 'config.toml'),
    'hostFolder=' +
      JSON.stringify(oldFolder) +
      '\n' +
      Object.keys(profiles)
        .map(
          (n) =>
            '[[accounts]]\ntool="claude"\nname="' +
            n +
            '"\nemail="' +
            n +
            '@example.invalid"' +
            (folders[n] ?? ''),
        )
        .join('\n') +
      '\n',
  );
  for (const [name, dir] of Object.entries(profiles))
    await writeFile(
      join(dir, 'fixture-account.json'),
      JSON.stringify({ email: name + '@example.invalid' }),
    );
  await writeFile(settings.main, JSON.stringify({ keep: 'yes' }), { mode: 0o640 });
  const approved = (folder) => ({
    remoteDialogSeen: true,
    projects: { [folder]: { hasTrustDialogAccepted: true } },
  });
  await writeFile(settings.work, JSON.stringify(approved(repo)));
  // An older version trusted its own folder without asking.
  await writeFile(settings.old, JSON.stringify(approved(oldFolder)));

  await run('daemon', 'start');
  const { main: waiting, old } = await until(async () => {
    const [main, old, work] = [await row('main'), await row('old'), await row('work')];
    return (
      main?.rcConsent === false && old?.rcConsent === false && work?.server.pid && { main, old }
    );
  }, 'the accounts without approval');
  for (const [name, account] of Object.entries({ main: waiting, old })) {
    assert.equal(account.server.state, 'unavailable');
    assert.equal(account.server.pid, undefined);
    assert.equal(account.rcProjects[0].folder, home);
    assert.equal(await trusted(name, home), false);
    assert.equal(existsSync(join(profiles[name], 'fixture-rc-failed')), false);
  }
  assert.match(waiting.server.message, /Run dojo rc enable\.$/);
  assert.match(old.server.message, /Run dojo rc enable --account old@example\.invalid\.$/);
  assert.deepEqual(old.rcProjects[0].settings, { name: 'kept' });
  assert.equal(await trusted('old', oldFolder), true);
  const work = await row('work');
  assert.equal(work.rcConsent, true);
  assert.equal((await launched('work', work.server.pid)).cwd, repo);
  assert.equal(await trusted('work', home), false);
  console.log(
    'PASS the home folder is the default and waits for approval, for new accounts and ones an older version set up; a chosen folder runs as before',
  );
  assert.match(
    (await dojo('status')).stdout,
    /main@example\.invalid · default · .*Run dojo rc enable\./,
  );
  assert.match((await dojo('rc', 'list')).stdout, /unavailable · .*Run dojo rc enable\./);
  await assert.rejects(dojo('rc', 'enable'), /requires confirmation/);
  assert.deepEqual(JSON.parse(await readFile(settings.main, 'utf8')), { keep: 'yes' });
  const question = await inTerminal(binary, env, ['rc', 'enable'], ['y']);
  assert.equal(question.code, 0, question.out);
  assert.ok(
    question.out
      .replace(/\s+/g, ' ')
      .includes(
        'claude.ai/code while they run on this machine. They can edit any file in your home folder. To use another folder, run dojo rc set-primary <folder>. Enable Remote Control for main@example.invalid in your home folder (~)? [y/N]',
      ),
    question.out,
  );
  assert.equal(question.out.split('[y/N]').length, 2);
  const saved = JSON.parse(await readFile(settings.main, 'utf8'));
  assert.equal(saved.remoteDialogSeen, true);
  assert.equal(saved.projects[home].hasTrustDialogAccepted, true);
  assert.equal(saved.keep, 'yes');
  assert.equal((await stat(settings.main)).mode & 0o777, 0o640);
  assert.deepEqual(await run('rc', 'enable', '--account', 'old', '--yes'), {
    account: 'old',
    enabled: true,
  });
  for (const name of ['main', 'old']) {
    const enabled = await until(async () => {
      const account = await row(name);
      return account?.server.state === 'running' && account;
    }, 'the approved server');
    assert.equal(enabled.rcConsent, true);
    const server = await launched(name, enabled.server.pid);
    assert.equal(server.cwd, home);
    assert.equal(server.name, name === 'old' ? 'kept' : null);
    assert.equal(await trusted(name, home), true);
  }
  assert.equal(await trusted('old', oldFolder), true);
  console.log(
    'PASS rc enable asks once to serve the home folder, records the approval and folder trust, and serves it; --yes does the same',
  );

  // Adding an account asks at a terminal, and only explains the fix to the dashboard.
  const add = async (email, args, answers) => {
    await writeFile(join(home, 'fixture-next-login.json'), JSON.stringify({ email }));
    const result = await inTerminal(binary, env, args, answers);
    assert.equal(result.code, 0, result.out);
    return result.out;
  };
  // Signing in also removes the old folder, once it is empty.
  await writeFile(join(oldFolder, 'notes.txt'), 'mine');
  const quiet = await add('quiet@example.invalid', ['--json', 'add', 'claude']);
  assert.match(quiet, /Run dojo rc enable --account quiet@example\.invalid to turn it on\./);
  assert.doesNotMatch(quiet, /\[y\/N\]/);
  assert.equal(existsSync(join(config, 'claude/account-2/config/.claude.json')), false);
  assert.equal(await readFile(join(oldFolder, 'notes.txt'), 'utf8'), 'mine');
  await rm(join(oldFolder, 'notes.txt'));
  const prompted = await add('asked@example.invalid', ['add', 'claude'], ['y']);
  assert.match(prompted, /claude\.ai\/code/);
  assert.ok(
    prompted
      .replace(/\s+/g, ' ')
      .includes('Enable Remote Control for asked@example.invalid in your home folder (~)? [y/N]'),
    prompted,
  );
  const answered = JSON.parse(
    await readFile(join(config, 'claude/account-3/config/.claude.json'), 'utf8'),
  );
  assert.equal(answered.remoteDialogSeen, true);
  assert.equal(answered.projects[home].hasTrustDialogAccepted, true);
  assert.equal(existsSync(oldFolder), false);
  console.log(
    'PASS signing in asks to enable Remote Control in the home folder at a terminal and prints the fix otherwise; the empty old folder goes',
  );

  // Claude might rename its setting. Its question in the server output still points at the fix.
  await writeFile(join(profiles.work, 'fixture-rc-asks'), '');
  process.kill((await row('work')).server.pid, 'SIGTERM');
  const asked = await until(async () => {
    const work = await row('work');
    return work?.server.message?.includes('dojo rc enable --account work') && work;
  }, 'the failed start');
  assert.equal(asked.server.state, 'unavailable');
  assert.equal(asked.rcConsent, true);
  const attempts = await failures();
  for (let i = 0; i < 3; i++) {
    await pause(500);
    assert.equal((await row('work')).server.state, 'unavailable');
  }
  assert.ok((await failures()) - attempts <= 1, 'A failing server restarted without a pause.');
  console.log('PASS a server that asks for consent shows as failing with the fix and backs off');

  await until(async () => !(await row('work')).server.pid, 'the pause between attempts');
  await rm(join(profiles.work, 'fixture-rc-asks'));
  await writeFile(join(profiles.work, 'fixture-rc-fails'), '');
  await run('daemon', 'reconcile');
  const failed = await until(async () => {
    const work = await row('work');
    return work?.server.message === 'Remote Control stopped: Error: fixture server failure' && work;
  }, 'the server error');
  assert.equal(failed.server.state, 'unavailable');
  await rm(join(profiles.work, 'fixture-rc-fails'));
  await run('daemon', 'reconcile');
  const retried = await until(async () => {
    const work = await row('work');
    return work?.server.pid && work;
  }, 'the retried server');
  assert.equal(retried.server.state, 'unavailable');
  assert.ok(existsSync(join(profiles.work, 'fixture-rc-' + retried.server.pid + '.json')));
  console.log(
    'PASS a server that exits with an error reports its last output and stays failing until it settles',
  );
} finally {
  try {
    await dojo('daemon', 'stop');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
