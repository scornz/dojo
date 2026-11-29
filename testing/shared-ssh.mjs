import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const native = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const version = JSON.parse(await readFile('apps/cli/package.json', 'utf8')).version;
// Keep the control socket path short enough for macOS.
const root = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dojo-ssh-'));
const home = join(root, 'h');
const tools = join(root, 'tools');
const peer = join(root, 'peer');
const sockets = join(home, '.dojo', 'ssh');
const env = {
  HOME: home,
  PATH: tools + ':' + process.env.PATH,
  DOJO_NO_UPDATE: '1',
  DOJO_SSH_FIXTURE: root,
};
const run = (...args) => exec(native, args, { env, timeout: 30_000 });
const json = async (...args) => JSON.parse((await run('--json', ...args)).stdout);
const calls = async () =>
  (await readFile(join(root, 'calls'), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
const reads = (list, host) =>
  list.filter((args) => args.includes(host) && args.at(-1).startsWith('sh -c '));

try {
  await mkdir(tools, { recursive: true });
  await mkdir(join(peer, '.local', 'bin'), { recursive: true });
  await mkdir(sockets, { recursive: true, mode: 0o755 });
  await copyFile('testing/fixtures/shared-ssh.mjs', join(tools, 'ssh'));
  await chmod(join(tools, 'ssh'), 0o700);
  await writeFile(
    join(peer, '.local', 'bin', 'dojo'),
    [
      '#!/bin/sh',
      'case "$*" in',
      `  "--json version") echo '{"product":"dojo","version":"${version}"}' ;;`,
      '  "--json status") cat "$HOME/status.json" ;;',
      '  *) exit 3 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  await writeFile(
    join(peer, 'status.json'),
    JSON.stringify({
      schema: 1,
      host: 'peer',
      daemon: { pid: 23, version, product: 'dojo' },
      updatedAt: new Date().toISOString(),
      accounts: [],
    }),
  );
  await writeFile(
    join(home, '.dojo', 'config.toml'),
    'hostFolder = ' +
      JSON.stringify(join(home, '.dojo', 'host')) +
      '\nhosts = ["keyed", "locked", "stale", "down"]\n',
  );
  // A shared connection whose network went away answers every client with an error.
  await writeFile(join(sockets, 'stale'), 'broken');

  const report = await json('status', '--all');
  const state = (host) => report.hosts.find((entry) => entry.host === host);
  assert.ok(state('keyed').status);
  assert.ok(state('stale').status);
  assert.deepEqual(state('locked'), {
    host: 'locked',
    state: 'sign_in_needed',
    error: 'Sign-in needed. Run dojo host connect locked.',
  });
  assert.deepEqual(state('down'), {
    host: 'down',
    state: 'unreachable',
    error: 'Unreachable. Check that ssh down works.',
  });
  const first = await calls();
  for (const args of first) {
    assert.ok(args.includes('ControlMaster=auto'), args.join(' '));
    assert.ok(args.includes(`ControlPath="${sockets}/%C"`), args.join(' '));
    assert.ok(args.includes('ControlPersist=10m'), args.join(' '));
    assert.ok(args.includes('BatchMode=yes'), args.join(' '));
  }
  assert.equal((await stat(sockets)).mode & 0o777, 0o700);
  assert.equal(await readFile(join(sockets, 'keyed'), 'utf8'), 'open');
  assert.equal(await readFile(join(sockets, 'stale'), 'utf8'), 'open');
  assert.equal(reads(first, 'keyed').length, 1);
  assert.equal(reads(first, 'stale').length, 2);
  assert.equal(reads(first, 'locked').length, 1);
  assert.equal(reads(first, 'down').length, 1);
  console.log(
    'PASS host reads share one SSH connection per host, replace a broken one without failing, and report sign-in and unreachable hosts',
  );

  const text = (await run('status', '--all')).stdout;
  assert.match(text, /^locked · Sign-in needed\. Run dojo host connect locked\.$/m);
  assert.match(text, /^down · Unreachable\. Check that ssh down works\.$/m);
  await assert.rejects(run('host', 'add', 'locked'), /Sign-in needed\. Run dojo host connect/);
  const before = (await calls()).length;
  assert.equal((await run('host', 'connect', 'locked')).stdout.trim(), 'Connected to locked.');
  const [connect] = (await calls()).slice(before);
  assert.ok(connect.includes('ControlMaster=auto') && !connect.includes('BatchMode=yes'));
  assert.deepEqual(connect.slice(-3), ['--', 'locked', 'true']);
  assert.ok((await json('status', '--all')).hosts.find((entry) => entry.host === 'locked').status);
  await assert.rejects(run('host', 'connect', 'down'), /SSH could not connect to down/);
  console.log(
    'PASS host connect opens the shared connection without BatchMode so later background reads reach a password host',
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
