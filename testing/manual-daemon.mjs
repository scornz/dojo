// Manual daemon mode: dojo installs no service and the user runs `dojo daemon run` themselves.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { inTerminal } from './email-accounts.mjs';

const exec = promisify(execFile);
const native = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const target = `${process.platform}-${process.arch}`;
const { version, releaseStage } = JSON.parse(await readFile('apps/cli/package.json', 'utf8'));
const root = await realpath(
  await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dojo-m-')),
);
const home = join(root, 'home');
const peer = join(root, 'peer');
const tools = join(root, 'tools');
const calls = join(root, 'service-calls');
const installed = join(home, '.local', 'bin', 'dojo');
const config = join(home, '.dojo', 'config.toml');
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const env = {
  HOME: home,
  PATH: tools + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TEST_ONLY: '1',
  DOJO_TMUX_SOCKET: 'dojo-manual-' + process.pid,
  FIXTURE_TOOLS: tools,
  FIXTURE_PEER: peer,
  SERVICE_CALLS: calls,
};
const run = (args, extra = {}) =>
  exec(native, args, { env: { ...env, ...extra }, timeout: 60_000 });
const json = async (...args) => JSON.parse((await run(['--json', ...args])).stdout);
const live = async (pid) => {
  const state = await exec('ps', ['-p', String(pid), '-o', 'stat='], { timeout: 3000 }).then(
    (r) => r.stdout.trim(),
    () => '',
  );
  return !!state && !state.startsWith('Z');
};
// Service, unit and hook files that manual mode must never leave behind, and no service commands.
async function noService(base = home) {
  for (const file of [
    'Library/LaunchAgents/local.dojo.daemon.plist',
    '.config/systemd/user/dojo.service',
    '.dojo/daemon/installed',
  ])
    assert.equal(existsSync(join(base, file)), false, file + ' exists');
  for (const file of ['.zshenv', '.profile', '.tmux.conf.local'])
    assert.doesNotMatch(await readFile(join(base, file), 'utf8').catch(() => ''), /dojo/);
  assert.equal(existsSync(calls), false, 'A service command ran');
}
const profiles = {
  claude: join(home, '.claude'),
  codex: join(home, '.codex'),
  work: join(home, '.dojo', 'claude', 'work', 'config'),
};
const children = [];

try {
  await mkdir(tools, { recursive: true });
  await mkdir(peer);
  const fixture = resolve('testing/fixtures/remote-cli.mjs');
  for (const tool of ['claude', 'codex'])
    await writeFile(
      join(tools, tool),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} ${tool} "$@"\n`,
      { mode: 0o755 },
    );
  // Service managers record each call. Without systemd, Linux falls back to shell startup hooks.
  for (const tool of ['systemctl', 'launchctl', 'loginctl'])
    await writeFile(
      join(tools, tool),
      `#!/bin/sh\necho "${tool} $*" >> "$SERVICE_CALLS"\n` +
        (tool === 'launchctl' ? '[ "$1" != print ]\n' : tool === 'systemctl' ? 'exit 1\n' : ''),
      { mode: 0o755 },
    );
  // SSH runs each command in the peer's home with a clean environment.
  await writeFile(
    join(tools, 'ssh'),
    `#!/bin/sh
while [ "$1" != -- ]; do [ "$1" = -O ] && exit 255; shift; done
shift
if [ "$(basename "$0")" = scp ]; then exec cp "$1" "$FIXTURE_PEER/\${2#*:}"; fi
exec env -i HOME="$FIXTURE_PEER" PATH="$FIXTURE_TOOLS:/usr/bin:/bin" SERVICE_CALLS="$SERVICE_CALLS" /bin/sh -c "$2"
`,
    { mode: 0o755 },
  );
  await copyFile(join(tools, 'ssh'), join(tools, 'scp'));
  await exec('chmod', ['755', join(tools, 'scp')]);
  for (const [name, dir] of Object.entries(profiles)) {
    await mkdir(dir, { recursive: true });
    const tool = name === 'codex' ? 'codex' : 'claude';
    const email = tool + '-' + name + '@example.invalid';
    // Codex keeps its login in auth.json.
    await writeFile(
      join(dir, tool === 'codex' ? 'auth.json' : 'fixture-account.json'),
      JSON.stringify(tool === 'codex' ? { fixtureAccount: { email } } : { email }),
    );
    if (tool === 'claude')
      await writeFile(
        join(name === 'work' ? dir : home, '.claude.json'),
        JSON.stringify({
          remoteDialogSeen: true,
          projects: { [home]: { hasTrustDialogAccepted: true } },
        }),
      );
  }

  const first = await run(['bootstrap-install'], { DOJO_DAEMON_MODE: 'manual' });
  assert.match(first.stdout, /Installed dojo/);
  assert.match(first.stdout, /Start it with dojo daemon run/);
  assert.match(await readFile(config, 'utf8'), /\[daemon\]\nmode = "manual"/);
  assert.equal((await json('status')).daemon, null);
  await noService();
  await assert.rejects(run(['daemon', 'start']), /Start it with dojo daemon run/);
  assert.deepEqual(await json('daemon', 'mode'), { mode: 'manual' });
  console.log('PASS a manual install saves the mode, adds no service and starts no daemon');

  // An account from an older dojo, signed in again.
  await writeFile(
    config,
    (await readFile(config, 'utf8')).replace('accounts = []\n', '') +
      '\n[[accounts]]\ntool = "claude"\nname = "work"\nemail = "claude-work@example.invalid"\n',
  );
  const signedIn = await inTerminal(native, env, ['--json', 'login', 'claude', 'work']);
  assert.equal(signedIn.code, 0, signedIn.out);
  assert.match(signedIn.out, /"email":"claude-work@example\.invalid"/);
  assert.match(signedIn.out, /not running\. Start it with dojo daemon run/);
  assert.equal((await json('status')).daemon, null);
  await noService();
  console.log('PASS signing in with a manual daemon says the daemon is off instead of starting it');

  const bundle = join(root, 'bundle');
  await mkdir(bundle);
  await copyFile(native, join(bundle, 'dojo-' + target));
  const bytes = await readFile(native);
  const assets = {};
  for (const platform of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'])
    assets[platform] =
      platform === target
        ? {
            name: 'dojo-' + platform,
            size: bytes.length,
            sha256: createHash('sha256').update(bytes).digest('hex'),
          }
        : { name: 'dojo-' + platform, size: 1, sha256: '0'.repeat(64) };
  await writeFile(
    join(bundle, 'manifest.json'),
    JSON.stringify({
      schema: 1,
      product: 'dojo',
      stage: releaseStage,
      version,
      published_at: new Date().toISOString(),
      assets,
    }),
  );
  const hostAdd = await exec(installed, ['host', 'add', 'box', '--from-dir', bundle], {
    env: { ...env, DOJO_DAEMON_MODE: 'manual' },
    timeout: 120_000,
  });
  assert.match(
    hostAdd.stderr,
    /daemon on box is not running\. Start it there with dojo daemon run/,
  );
  assert.match(await readFile(join(peer, '.dojo', 'config.toml'), 'utf8'), /mode = "manual"/);
  assert.ok(existsSync(join(peer, '.local', 'bin', 'dojo')));
  await noService(peer);
  console.log('PASS dojo host add passes the manual mode on and adds no service on the host');

  assert.deepEqual(await json('daemon', 'mode', 'service'), { mode: 'service' });
  assert.match(await readFile(config, 'utf8'), /mode = "service"/);
  assert.ok(existsSync(join(home, '.dojo', 'daemon', 'installed')));
  if (process.platform === 'darwin')
    assert.ok(existsSync(join(home, 'Library/LaunchAgents/local.dojo.daemon.plist')));
  else {
    assert.match(await readFile(join(home, '.profile'), 'utf8'), /dojo daemon recovery/);
    assert.ok((await json('status')).daemon);
  }
  assert.deepEqual(await json('daemon', 'mode', 'manual'), { mode: 'manual' });
  assert.match(await readFile(config, 'utf8'), /mode = "manual"/);
  assert.equal((await json('status')).daemon, null);
  await rm(calls, { force: true });
  await noService();
  console.log('PASS dojo daemon mode installs the service and hooks, then removes them again');

  // The installed command reports a new version once, as if dojo had just updated itself.
  const ready = join(root, 'update-ready');
  await writeFile(
    installed,
    `#!/bin/sh\nif [ "$*" = version ] && [ -e ${quote(ready)} ]; then rm -f ${quote(ready)}; echo 9.9.9; exit 0; fi\nexec ${quote(native)} "$@"\n`,
  );
  await writeFile(config, (await readFile(config, 'utf8')) + '\n[updates]\nautomatic = false\n');
  await writeFile(ready, '');
  // A terminal's environment: a Claude Code setting it keeps, and session variables and provider
  // keys it drops.
  const terminal = { ...env, PATH: join(home, '.local', 'bin') + ':' + env.PATH };
  delete terminal.DOJO_NO_UPDATE;
  Object.assign(terminal, {
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192',
    CLAUDECODE: 'fixture-only',
    CLAUDE_CODE_SESSION_ID: 'fixture-only',
    CODEX_THREAD_ID: 'fixture-only',
    ANTHROPIC_API_KEY: 'fixture-only',
    OPENAI_API_KEY: 'fixture-only',
  });
  const daemonRun = () => {
    const child = spawn('dojo', ['daemon', 'run'], { env: terminal, stdio: 'ignore' });
    children.push(child);
    return { pid: child.pid, exit: once(child, 'exit') };
  };
  const [code] = await daemonRun().exit;
  assert.equal(code, 0);
  assert.equal(existsSync(ready), false);
  const launches = async () =>
    (await Promise.all([profiles.claude, profiles.work].map((dir) => readdir(dir))))
      .flat()
      .filter((name) => /^fixture-rc-\d+\.json$/.test(name)).length;
  const before = await launches();
  const servers = {};
  for (const name of ['claude.main', 'claude.work', 'codex.main']) {
    const record = join(home, '.dojo', 'daemon', 'children', name + '.json');
    const { pid } = JSON.parse(await readFile(record, 'utf8'));
    assert.ok(await live(pid), name + ' stopped with the daemon');
    servers[name.replace('.', '/')] = pid;
  }
  for (const [name, dir] of [
    ['claude/main', profiles.claude],
    ['claude/work', profiles.work],
  ]) {
    let launch;
    for (let i = 0; i < 50 && launch?.pid !== servers[name]; i++) {
      launch = JSON.parse(await readFile(join(dir, 'fixture-rc.json'), 'utf8').catch(() => '{}'));
      await pause(100);
    }
    assert.equal(launch.pid, servers[name]);
    assert.equal(launch.maxOutputTokens, '8192');
  }
  console.log(
    'PASS servers keep the terminal environment without session variables or provider keys',
  );

  const restarted = daemonRun();
  let status;
  for (let i = 0; i < 150; i++) {
    status = await json('status');
    if (status.daemon && status.accounts.every((a) => a.server.state === 'running')) break;
    await pause(200);
  }
  assert.equal(status.daemon?.pid, restarted.pid);
  for (const account of status.accounts)
    assert.equal(account.server.pid, servers[account.tool + '/' + account.name]);
  assert.equal(await launches(), before);
  console.log('PASS after an update the daemon exits and its restart adopts the running servers');

  await assert.rejects(run(['daemon', 'mode', 'service']), /Stop the daemon you started/);
  await writeFile(
    installed,
    `#!/bin/sh\ncase "$*" in '--json version') echo '{"product":"dojo","version":"0.0.1"}';; version) echo 0.0.1;; *) exit 1;; esac\n`,
  );
  const update = await run(['bootstrap-install']);
  assert.doesNotMatch(update.stdout, /dojo daemon run/);
  assert.equal((await exec(installed, ['version'], { env })).stdout.trim(), version);
  assert.equal((await json('status')).daemon?.pid, restarted.pid);
  for (const pid of Object.values(servers)) assert.ok(await live(pid));
  await noService();
  console.log('PASS installing over a running manual daemon keeps it and its servers running');

  await assert.rejects(run(['uninstall', '--yes']), /Stop the daemon you started/);
  assert.ok(existsSync(installed));
  await run(['daemon', 'stop']);
  await restarted.exit;
  for (const pid of Object.values(servers)) assert.equal(await live(pid), false);
  await run(['uninstall', '--yes']);
  assert.equal(existsSync(installed), false);
  await noService();
  console.log('PASS uninstall waits for a daemon you run yourself to stop, then removes dojo');
} finally {
  await exec(native, ['daemon', 'stop'], { env, timeout: 30_000 }).catch(() => {});
  for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
  await rm(root, { recursive: true, force: true });
}
