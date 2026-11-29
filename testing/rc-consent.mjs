import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile),
  binary = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const home = await realpath(await mkdtemp('/tmp/dojo-rc-consent-')),
  config = join(home, '.dojo'),
  bin = join(home, '.local/bin');
const profiles = { main: join(home, '.claude'), work: join(config, 'claude/work/config') };
const settings = { main: join(home, '.claude.json'), work: join(profiles.work, '.claude.json') };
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
const failures = async () =>
  (await readFile(join(profiles.work, 'fixture-rc-failed'), 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean).length;
try {
  for (const dir of [bin, join(config, 'host'), ...Object.values(profiles)])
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
      Object.keys(profiles)
        .map(
          (n) => '[[accounts]]\ntool="claude"\nname="' + n + '"\nemail="' + n + '@example.invalid"',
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
  await writeFile(settings.work, JSON.stringify({ remoteDialogSeen: true }));

  await run('daemon', 'start');
  const waiting = await until(async () => {
    const main = await row('main');
    return main?.rcConsent === false && (await row('work'))?.server.pid && main;
  }, 'the account without consent');
  assert.equal(waiting.server.state, 'unavailable');
  assert.equal(waiting.server.pid, undefined);
  assert.match(waiting.server.message, /Run dojo rc enable --account main\.$/);
  assert.equal(existsSync(join(profiles.main, 'fixture-rc-failed')), false);
  assert.match((await dojo('status')).stdout, /main · .*dojo rc enable --account main/);
  assert.match((await dojo('rc', 'list')).stdout, /unavailable · .*dojo rc enable --account main/);
  await assert.rejects(dojo('rc', 'enable'), /requires confirmation/);
  assert.equal(JSON.parse(await readFile(settings.main, 'utf8')).remoteDialogSeen, undefined);
  assert.deepEqual(await run('rc', 'enable', '--yes'), { account: 'main', enabled: true });
  const saved = JSON.parse(await readFile(settings.main, 'utf8'));
  assert.equal(saved.remoteDialogSeen, true);
  assert.equal(saved.keep, 'yes');
  assert.equal((await stat(settings.main)).mode & 0o777, 0o640);
  const enabled = await until(async () => {
    const main = await row('main');
    return main?.server.state === 'running' && main;
  }, 'the approved server');
  assert.equal(enabled.rcConsent, true);
  console.log(
    'PASS a Claude account without Remote Control consent starts nothing and names the fix; rc enable records it and starts the server',
  );

  // Adding an account asks at a terminal and only explains the fix elsewhere.
  const added = async (name) => {
    const dir = join(config, 'claude', name, 'config');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(dir, 'fixture-account.json'),
      JSON.stringify({ email: name + '@example.invalid' }),
    );
    return join(dir, '.claude.json');
  };
  const quiet = await added('quiet');
  assert.match(
    (await dojo('--json', 'add', 'claude', 'quiet')).stderr,
    /Run dojo rc enable --account quiet to turn it on\./,
  );
  assert.equal(existsSync(quiet), false);
  if (process.platform === 'linux') {
    const asked = await added('asked');
    const child = spawn('script', ['-qefc', q(binary) + ' add claude asked', '/dev/null'], {
      cwd: home,
      env: { ...env, SHELL: '/bin/sh', TERM: 'xterm' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '',
      answered = false;
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (answered || !output.includes('Enable Remote Control for Claude asked? [y/N]')) return;
      answered = true;
      child.stdin.write('y\r');
    });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, output);
    assert.match(output, /claude\.ai\/code/);
    assert.equal(JSON.parse(await readFile(asked, 'utf8')).remoteDialogSeen, true);
  }
  console.log(
    'PASS signing in asks to enable Remote Control at a terminal and prints the fix otherwise',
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
