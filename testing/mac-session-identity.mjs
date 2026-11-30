import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir, type as kernelType } from 'node:os';
import { realpath } from 'node:fs/promises';
import { darwinDesktopSelectors, darwinExecutable } from '../apps/cli/src/core/darwin-process.ts';
import { join } from 'node:path';
import { createContext } from '../apps/cli/src/core/context.ts';
import { SessionController } from '../apps/cli/src/sessions/controller.ts';
import { inspectProcess, processLiveness } from '../apps/cli/src/sessions/process.ts';

const home = await mkdtemp(join(tmpdir(), 'dojo-mac-id-'));
const bin = join(home, '.local/bin');
const pid = 43127,
  uid = process.getuid();
const stamp = 'Fri May  1 19:04:26 2026';
const row = (exe = 'claude', kernel = 'claude', start = stamp) =>
  ` ${pid} ${uid} S+ ${kernel}  ${start}    ${exe}\n`;
let sample = () => row();
let inspected = 0;
let nodeCommand;
let image;
const localStamp = 'Fri May  1 12:04:26 2026';
const runner = {
  executablePath: () => image,
  async spawn(argv, options) {
    if (argv[0] === '/usr/bin/pgrep') {
      assert.deepEqual(argv.slice(0, 4), ['/usr/bin/pgrep', '-U', String(uid), '-f']);
      const yes = new RegExp(argv[4].replaceAll('[[:space:]]', '\\s')).test(nodeCommand ?? '');
      return { code: yes ? 0 : 1, stdout: yes ? String(pid) : '', stderr: '' };
    }
    if (argv[0] === 'ps') {
      assert.deepEqual(argv, ['ps', '-p', String(pid), '-o', 'uid=,stat=,lstart=']);
      return { code: 0, stdout: uid + ' S ' + localStamp, stderr: '' };
    }
    assert.deepEqual(argv, [
      '/bin/ps',
      '-ww',
      '-p',
      String(pid),
      '-o',
      'pid=,uid=,stat=,ucomm=,lstart=,comm=',
    ]);
    assert.equal(options.env.LC_ALL, 'C');
    inspected++;
    const stdout = sample(options.env);
    return { code: stdout ? 0 : 1, stdout, stderr: '' };
  },
};
const ctx = createContext({
  env: { HOME: home, PATH: bin, LC_ALL: 'fr_FR.UTF-8', TZ: 'America/Los_Angeles' },
  runner,
});
const signals = [];
const nativeKill = process.kill;
process.kill = (target, signal) => {
  assert.equal(target, pid);
  if (signal !== 0) signals.push(signal);
  return true;
};
const check = (start) => processLiveness(pid, start, ctx, 'darwin');
try {
  if (kernelType() === 'Darwin') {
    assert.equal(await realpath(darwinExecutable(process.pid)), await realpath(process.execPath));
    const directory = join(await realpath(home), 'fixture desktop data');
    const child = Bun.spawn(
      [
        '/bin/sh',
        '-c',
        'printf ready; read -r hold',
        'dojo-owned-fixture',
        '--user-data-dir=' + directory,
        '--profile-directory=Default',
      ],
      {
        cwd: home,
        env: { HOME: home, PATH: '/usr/bin:/bin', FIXTURE_ENV: '--user-data-dir=/ignored' },
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'ignore',
      },
    );
    const reader = child.stdout.getReader();
    let limit;
    try {
      const ready = await Promise.race([
        reader.read(),
        new Promise((_, reject) => {
          limit = setTimeout(() => reject(new Error('Darwin argv fixture did not start.')), 2000);
        }),
      ]);
      assert.equal(Buffer.from(ready.value ?? []).toString(), 'ready');
      assert.deepEqual(darwinDesktopSelectors(child.pid), {
        directories: [directory],
        count: 1,
        profile: 'default',
      });
      const peers = [process.pid, child.pid].sort((a, b) => a - b);
      const owners = execFileSync('/bin/ps', ['-p', peers.join(','), '-o', 'pid=,ruid='], {
        encoding: 'utf8',
        timeout: 2000,
        env: { HOME: home, PATH: '/usr/bin:/bin' },
      });
      assert.deepEqual(
        owners
          .trim()
          .split('\n')
          .map((row) => row.trim().split(/\s+/).map(Number))
          .sort(([a], [b]) => a - b),
        peers.map((pid) => [pid, uid]),
      );
      console.log('PASS native Darwin UID and argv projection for the owned synthetic process');
    } finally {
      clearTimeout(limit);
      child.stdin.end();
      child.kill();
      await child.exited;
    }
  }
  await mkdir(bin, { recursive: true });
  const version = join(home, 'versions/2.1.261');
  await mkdir(join(home, 'versions'));
  await writeFile(version, '', { mode: 0o700 });
  await symlink(version, join(bin, 'claude'));
  image = version;
  // Claude stores Darwin lstart in UTC. BSD ps in this service timezone would report PDT.
  sample = (env) => row(version, '2.1.261', env.TZ === 'UTC' ? stamp : 'Fri May  1 12:04:26 2026');

  assert.equal(await check('Fri May 01 19:04:26 2026'), 'live');
  assert.equal((await inspectProcess(pid, stamp, ctx, 'darwin')).registrationMatched, true);
  const historical = join(home, '.local/share/claude/versions', '2.1.260');
  await mkdir(join(home, '.local/share/claude/versions'), { recursive: true, mode: 0o700 });
  await writeFile(historical, '', { mode: 0o700 });
  image = historical;
  sample = () => row('claude', '2.1.260');
  assert.equal(await check(stamp), 'live');
  image = '/bin/sleep';
  sample = () => row('claude', 'claude');
  assert.equal(await check(stamp), 'unknown');
  image = undefined;
  assert.equal(await check(stamp), 'unknown');
  const npm = join(home, 'node_modules/@anthropic-ai/claude-code/cli.js');
  await mkdir(join(home, 'node_modules/@anthropic-ai/claude-code'), { recursive: true });
  await writeFile(npm, '', { mode: 0o700 });
  await rm(join(bin, 'claude'));
  await symlink(npm, join(bin, 'claude'));
  const node = join(bin, 'node');
  await writeFile(node, '', { mode: 0o700 });
  image = node;
  sample = () => row(node, 'node');
  const script = await realpath(npm);
  nodeCommand = node + ' ' + script;
  assert.equal(await check(stamp), 'live');
  nodeCommand = node + ' ' + script + '-other arg';
  assert.equal((await inspectProcess(pid, stamp, ctx, 'darwin')).state, 'unknown');
  nodeCommand = node + ' unrelated.js ' + script;
  assert.equal(await check(stamp), 'unknown');
  nodeCommand = node + ' ' + script + ' --extra';
  assert.equal(await check(stamp), 'unknown');
  nodeCommand = undefined;
  image = version;
  await rm(join(bin, 'claude'));
  await symlink(version, join(bin, 'claude'));
  sample = (env) => row(version, '2.1.261', env.TZ === 'UTC' ? stamp : localStamp);

  assert.equal(await check('Fri May 1 19:04:26 2026'), 'live');
  assert.equal(await check('ven. mai 1 19:04:26 2026'), 'unknown');
  assert.equal(await check('Fri May 1 18:04:26 2026'), 'unknown');
  image = '/bin/sleep';
  sample = () => row('/bin/sleep', 'sleep');
  assert.equal(await check('Fri May 1 19:04:25 2026'), 'dead');
  image = '/usr/bin/node';
  sample = () => row('/usr/bin/node', 'node');
  assert.equal(await check(stamp), 'unknown');
  sample = () => row().replace(` ${uid} S+`, ` ${uid + 1} S+`);
  assert.equal(await check(stamp), 'dead');
  sample = () => row().replace(String(pid), String(pid + 1));
  assert.equal(await check(stamp), 'unknown');
  sample = () => '';
  assert.equal(await check(stamp), 'unknown');
  assert.deepEqual(signals, []);

  const root = join(home, '.claude/sessions');
  await mkdir(root, { recursive: true });
  await mkdir(join(home, '.dojo'));
  await writeFile(
    join(home, '.dojo/config.toml'),
    'hostFolder="/tmp"\n[[accounts]]\ntool="claude"\nname="main"\nregistered=true\n',
  );
  const id = '25b54165-7e20-4871-a3b3-d354715dd24e';
  await writeFile(
    join(root, pid + '.json'),
    JSON.stringify({ pid, procStart: stamp, sessionId: id, cwd: home, status: 'busy' }),
  );
  const close = () => new SessionController(ctx).mutate('close', 'main', id);
  const childDir = join(home, '.dojo/daemon/children');
  await mkdir(childDir, { recursive: true });
  const serverFile = join(childDir, 'claude.main.json');
  await writeFile(
    serverFile,
    JSON.stringify({ pid, uid, bootId: 'darwin', startTicks: localStamp }),
  );
  image = '/usr/bin/node';
  sample = () => row('/usr/bin/node', 'node');
  const service = (await new SessionController(ctx).list(false)).live[0];
  assert.equal(service.processRole, 'rc-server');
  assert.equal(service.processVerified, true);
  await assert.rejects(close(), /Remote Control server/);
  assert.deepEqual(signals, []);
  await writeFile(
    serverFile,
    JSON.stringify({ pid, uid, bootId: 'darwin', startTicks: 'Fri May 1 12:04:25 2026' }),
  );
  image = version;
  sample = () => row();
  const conflicted = (await new SessionController(ctx).list(false)).live[0];
  assert.equal(conflicted.processVerified, false);
  assert.match(conflicted.processReason, /account service/);
  await assert.rejects(close(), /Remote Control server|Could not verify/);
  assert.deepEqual(signals, []);
  await rm(serverFile);
  image = '/usr/bin/node';
  sample = () => row('/usr/bin/node', 'node');
  const tentative = (await new SessionController(ctx).list(false)).live[0];
  assert.equal(tentative.processRole, undefined);
  assert.equal(tentative.processVerified, false);
  assert.equal(tentative.registrationMatched, true);
  assert.match(tentative.processReason, /executable/);

  image = '/usr/bin/node';
  sample = () => row('/usr/bin/node', 'node');
  await assert.rejects(close(), /Could not verify/);
  assert.deepEqual(signals, []);

  inspected = 0;
  sample = () => {
    image = inspected < 5 ? version : '/usr/bin/node';
    return inspected < 5 ? row() : row('/usr/bin/node', 'node');
  };
  await assert.rejects(close(), /Could not verify/);
  assert.deepEqual(signals, []);
  sample = () => {
    image = signals.length ? '/usr/bin/node' : version;
    return signals.length ? row('/usr/bin/node', 'node') : row();
  };
  await assert.rejects(close(), /Could not verify/);
  assert.deepEqual(signals, ['SIGTERM']);
  signals.length = 0;
  image = version;
  sample = () => (signals.length ? row().replace(' S+', ' Z') : row());
  assert.deepEqual(await close(), { closed: true, id, account: 'main' });
  assert.deepEqual(signals, ['SIGTERM']);
  console.log(
    'PASS UTC registry birth across Pacific DST, native and scoped npm images, read-only RC host protection and per-signal identity rechecks',
  );
} finally {
  process.kill = nativeKill;
  await rm(home, { recursive: true, force: true });
}
