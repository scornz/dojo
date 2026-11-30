// An automatic update keeps the account servers running: the new daemon adopts them.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const native = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const root = await realpath(
  await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dojo-up-')),
);
const home = join(root, 'home');
const tools = join(root, 'tools');
const calls = join(root, 'systemctl-calls');
const ready = join(root, 'update-ready');
const installed = join(home, '.local', 'bin', 'dojo');
const daemonDir = join(home, '.dojo', 'daemon');
const unitFile = join(home, '.config', 'systemd', 'user', 'dojo.service');
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const env = {
  HOME: home,
  PATH: tools + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TEST_ONLY: '1',
  DOJO_TMUX_SOCKET: 'dojo-update-' + process.pid,
};
const json = async (...args) =>
  JSON.parse((await exec(native, ['--json', ...args], { env, timeout: 60_000 })).stdout);
const live = async (pid) => {
  const state = await exec('ps', ['-p', String(pid), '-o', 'stat='], { timeout: 3000 }).then(
    (r) => r.stdout.trim(),
    () => '',
  );
  return !!state && !state.startsWith('Z');
};
// Runs the daemon the way systemd does: with only the unit's environment.
const children = [];
async function service() {
  const unit = await readFile(unitFile, 'utf8');
  const environment = Object.fromEntries(
    [...unit.matchAll(/^Environment=(.*)$/gm)].map((m) => JSON.parse(m[1]).split(/=(.*)/s)),
  );
  const child = spawn(installed, ['daemon', 'run'], {
    env: { ...environment, DOJO_TEST_ONLY: '1', DOJO_TMUX_SOCKET: env.DOJO_TMUX_SOCKET },
    stdio: 'ignore',
  });
  children.push(child);
  return { pid: child.pid, exit: once(child, 'exit') };
}

try {
  await mkdir(tools, { recursive: true });
  const fixture = resolve('testing/fixtures/remote-cli.mjs');
  for (const tool of ['claude', 'codex'])
    await writeFile(
      join(tools, tool),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} ${tool} "$@"\n`,
      { mode: 0o755 },
    );
  // Records each call. Stopping the unit signals only the daemon, as KillMode=process does.
  await writeFile(
    join(tools, 'systemctl'),
    `#!/bin/sh
echo "$*" >> ${quote(calls)}
if [ "$*" = '--user disable --now dojo.service' ]; then
  pid=$(sed -n 's/.*"pid": *\\([0-9]*\\).*/\\1/p' "$HOME/.dojo/daemon/pid.json")
  kill -TERM "$pid" || exit 1
  while kill -0 "$pid" 2>/dev/null; do sleep 0.1; done
fi
`,
    { mode: 0o755 },
  );
  await mkdir(join(home, '.dojo'), { recursive: true });
  let toml = `hostFolder = ${JSON.stringify(home)}\n`;
  for (const tool of ['claude', 'codex']) {
    const email = tool + '@example.invalid';
    await mkdir(join(home, '.' + tool), { recursive: true });
    await writeFile(join(home, '.' + tool, 'fixture-account.json'), JSON.stringify({ email }));
    toml += `\n[[accounts]]\ntool = "${tool}"\nname = "main"\nemail = "${email}"\nregistered = true\n`;
  }
  // Claude already approved Remote Control in the home folder.
  await writeFile(
    join(home, '.claude.json'),
    JSON.stringify({
      remoteDialogSeen: true,
      projects: { [home]: { hasTrustDialogAccepted: true } },
    }),
  );
  // The daemon below runs without DOJO_NO_UPDATE, so keep its update checks offline.
  await writeFile(join(home, '.dojo', 'config.toml'), toml + '\n[updates]\nautomatic = false\n');
  // The installed command reports a new version once, as if dojo had just updated itself.
  await mkdir(join(home, '.local', 'bin'), { recursive: true });
  await writeFile(
    installed,
    `#!/bin/sh\nif [ "$*" = version ] && [ -e ${quote(ready)} ]; then rm -f ${quote(ready)}; echo 9.9.9; exit 0; fi\nexec ${quote(native)} "$@"\n`,
    { mode: 0o755 },
  );

  // A daemon of another version is still running just after an update.
  await mkdir(daemonDir, { recursive: true, mode: 0o700 });
  let shutdown = false;
  const old = createServer((peer) =>
    peer.once('data', (data) => {
      shutdown ||= JSON.parse(data).method === 'shutdown';
      const daemon = { product: 'dojo', version: '0.0.1', pid: process.pid };
      peer.end(JSON.stringify({ ok: true, result: { schema: 1, daemon, accounts: [] } }) + '\n');
    }),
  );
  await new Promise((resolve) => old.listen(join(daemonDir, 'control.sock'), resolve));
  try {
    assert.equal((await json('daemon', 'ensure')).daemon.version, '0.0.1');
    assert.equal(shutdown, false, 'dojo stopped a daemon that exits by itself after an update');
  } finally {
    await new Promise((resolve) => old.close(resolve));
  }
  console.log('PASS starting the daemon leaves one of another version running until it exits');

  // A unit from dojo 0.1.0, without KillMode, which made systemd stop every server with the daemon.
  const servicePath = [join(home, '.local', 'bin'), join(home, '.bun', 'bin'), tools, '/usr/bin'];
  await mkdir(join(home, '.config', 'systemd', 'user'), { recursive: true });
  await writeFile(
    unitFile,
    [
      '[Unit]',
      'Description=Dojo daemon',
      '[Service]',
      'Type=exec',
      `ExecStart=${JSON.stringify(':' + installed)} daemon run`,
      `Environment=${JSON.stringify('HOME=' + home)}`,
      `Environment=${JSON.stringify('PATH=' + [...servicePath, ...servicePath, '/bin'].join(':'))}`,
      'Restart=always',
      'RestartSec=2',
      'UMask=0077',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
  );
  await writeFile(join(daemonDir, 'installed'), 'systemd\n');
  await writeFile(ready, '');
  const [code] = await (await service()).exit;
  assert.equal(code, 0);
  const unit = await readFile(unitFile, 'utf8');
  assert.match(unit, /^KillMode=process$/m);
  assert.ok(unit.includes(`PATH=${servicePath.join(':')}:/bin:`), unit);
  assert.match(await readFile(calls, 'utf8'), /^--user daemon-reload$/m);
  assert.doesNotMatch(await readFile(calls, 'utf8'), /stop|restart/);
  console.log('PASS the daemon an update starts brings the systemd unit up to date and reloads it');

  const servers = {};
  for (const tool of ['claude', 'codex']) {
    const { pid } = JSON.parse(await readFile(join(daemonDir, 'children', tool + '.main.json')));
    assert.ok(await live(pid), tool + ' server stopped with the daemon');
    servers[tool] = pid;
  }
  await rm(calls);
  const restarted = await service();
  let status;
  for (let i = 0; i < 150; i++) {
    status = await json('status');
    if (status.daemon && status.accounts.every((a) => a.server.state === 'running')) break;
    await pause(200);
  }
  assert.equal(status.daemon?.pid, restarted.pid);
  for (const account of status.accounts) assert.equal(account.server.pid, servers[account.tool]);
  assert.equal(await readFile(calls, 'utf8').catch(() => ''), '', 'the unit changed again');
  console.log('PASS after an update systemd restarts the daemon and it adopts the running servers');

  await json('daemon', 'stop');
  await restarted.exit;
  for (const pid of Object.values(servers)) assert.equal(await live(pid), false);
  console.log('PASS dojo daemon stop still stops the servers when systemd signals only the daemon');
} finally {
  await exec(native, ['daemon', 'stop'], { env, timeout: 30_000 }).catch(() => {});
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  await rm(root, { recursive: true, force: true });
}
