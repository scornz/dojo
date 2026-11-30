import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import {
  mkdtemp,
  realpath,
  mkdir,
  writeFile,
  readFile,
  rename,
  symlink,
  rm,
  link,
  copyFile,
} from 'node:fs/promises';
import { inTerminal } from './email-accounts.mjs';
const exec = promisify(execFile);
const binary = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const root = await realpath(
  await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dojo-rc-cli-')),
);
const home = join(root, 'local'),
  peer = join(root, 'peer'),
  bin = join(root, 'bin'),
  fixture = resolve('testing/fixtures/remote-cli.mjs');
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const env = {
  HOME: home,
  PATH: bin + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TEST_ONLY: '1',
  DOJO_TMUX_SOCKET: 'dojo-rc-test-' + process.pid,
};
const command = (...args) => exec(binary, args, { cwd: home, env, timeout: 15000 });
const remote = (...args) => command('--json', 'rc', ...args);
const json = async (...args) => JSON.parse((await remote(...args)).stdout);
const work = join(peer, "first project's directory"),
  extra = join(peer, 'extra project'),
  trap = join(peer, 'different directory');
try {
  for (const dir of [bin, work, extra, trap, home])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  const shim = join(bin, 'claude');
  await writeFile(
    shim,
    '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + ' claude "$@"\n',
    { mode: 0o700 },
  );
  const ssh = join(bin, 'ssh');
  await writeFile(
    ssh,
    '#!/bin/sh\nset -eu\nwhile [ "$1" != -- ]; do shift; done\n[ "$2" = testbox ]\nshift 2\nHOME=' +
      quote(peer) +
      '; export HOME\ncd "$HOME"\nexec /bin/sh -c "$1"\n',
    { mode: 0o700 },
  );
  for (const h of [home, peer]) {
    await mkdir(join(h, '.dojo'), { recursive: true, mode: 0o700 });
    await mkdir(join(h, '.local', 'bin'), { recursive: true, mode: 0o700 });
    const installed = join(h, '.local', 'bin', 'dojo');
    await link(binary, installed).catch((e) => {
      if (e.code !== 'EXDEV') throw e;
      return copyFile(binary, installed);
    });
    await mkdir(join(h, '.claude'), { mode: 0o700 });
    await writeFile(
      join(h, '.claude', 'fixture-account.json'),
      JSON.stringify({ email: 'test@example.invalid' }),
    );
    await writeFile(
      join(h, '.dojo', 'config.toml'),
      'hosts=' +
        JSON.stringify(h === home ? ['testbox'] : []) +
        '\nhostFolder=' +
        JSON.stringify(join(h, '.dojo', 'host')) +
        '\n[[accounts]]\ntool="claude"\nname="main"\nregistered=true\n',
    );
  }
  const at = ['--account', 'main', '--host', 'testbox'];
  const prior = await json('list', ...at);
  assert.equal(prior.daemon, 'offline');
  assert.equal(prior.projects[0].folder, peer);
  assert.equal(prior.projects[0].state, 'unreported');
  // The host asks, since only it knows the account serves its home folder.
  const asked = await inTerminal(binary, env, ['rc', 'enable', ...at]);
  assert.equal(asked.code, 0, asked.out);
  assert.match(asked.out, /in your home folder \(~\)\? \[y\/N\]/);
  assert.match(asked.out, /Remote Control unchanged\./);
  const raw = "~/first project's directory";
  const plan = await json('set-primary', raw, ...at, '--preview');
  assert.equal(plan.folder, work);
  assert.equal(plan.change, true);
  assert.equal(plan.remoteControl, false);
  assert.equal(existsSync(join(peer, '.claude.json')), false);
  await assert.rejects(remote('set-primary', raw, ...at), /require confirmation/);
  await json(
    'set-primary',
    plan.folder,
    ...at,
    '--yes',
    '--expected-projects',
    plan.expectedProjects,
  );
  const unchanged = await json('set-primary', raw, ...at, '--preview');
  assert.equal(unchanged.change, false);
  assert.equal((await json('list', ...at)).projects[0].folder, work);
  assert.equal((await json('list')).projects[0].folder, home);
  await assert.rejects(remote('remove', raw, ...at, '--yes'), /primary/);
  const one = await json('add', 'extra project', ...at, '--preview');
  await rename(extra, extra + ' original');
  await symlink(trap, extra);
  await assert.rejects(
    remote('add', extra, ...at, '--yes', '--expected-projects', one.expectedProjects),
    /changed/,
  );
  const settings = JSON.parse(await readFile(join(peer, '.claude.json'), 'utf8'));
  assert.equal(settings.remoteDialogSeen, true);
  const trust = settings.projects;
  assert.equal(trust[work].hasTrustDialogAccepted, true);
  assert.equal(trust[trap], undefined);
  assert.equal(existsSync(join(home, '.claude.json')), false);
  await assert.rejects(remote('enable', '--account', 'main'), /requires confirmation/);
  assert.deepEqual(await json('enable', ...at, '--yes'), { account: 'main', enabled: true });
  assert.equal(existsSync(join(home, '.claude.json')), false);
  await rm(extra);
  await rename(extra + ' original', extra);
  await json('add', extra, ...at, '--yes', '--expected-projects', one.expectedProjects);
  assert.equal((await json('add', extra, ...at)).change, false);
  await writeFile(join(extra, 'kept.txt'), 'retained');
  await rename(extra, extra + ' moved');
  await json('remove', extra, ...at, '--yes');
  assert.equal(await readFile(join(extra + ' moved', 'kept.txt'), 'utf8'), 'retained');
  assert.equal((await json('list', ...at)).projects.length, 1);
  await assert.rejects(remote('list', '--host', 'unregistered'), /was removed|not registered/);
  assert.equal(existsSync(join(peer, '.dojo', 'daemon', 'control.sock')), false);
  console.log(
    'PASS Claude RC CLI asks and previews on the registered host; confirms exact paths, records trust and Remote Control consent, preserves files, rejects stale confirmation and keeps stopped servers stopped',
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
