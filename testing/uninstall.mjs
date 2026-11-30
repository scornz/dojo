import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const binary = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const home = await realpath(
  await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dojo-un-')),
);
const tools = join(home, 'tools');
const installed = join(home, '.local', 'bin', 'dojo');
const spare = join(home, 'dojo-copy');
const config = join(home, '.dojo');
const env = {
  HOME: home,
  PATH: tools + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TEST_ONLY: '1',
  DOJO_TMUX_SOCKET: 'dojo-uninstall-' + process.pid,
};
const run = (file, ...args) => exec(file, args, { env, timeout: 60_000 });
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const live = async (pid) => {
  const state = await exec('ps', ['-p', String(pid), '-o', 'stat='], { timeout: 3000 }).then(
    (r) => r.stdout.trim(),
    () => '',
  );
  return !!state && !state.startsWith('Z');
};
// Files dojo must leave exactly as they are, and startup files with dojo's hooks to remove.
const kept = {
  '.claude/history.jsonl': '{"display":"keep"}\n',
  '.codex/sessions/keep.jsonl': '{}\n',
  '.claude/settings.json':
    '{\n  "theme": "dark",\n  "statusLine": {\n    "type": "command",\n    "command": "echo mine"\n  }\n}\n',
};
const startup = {
  '.zshenv': 'export EDITOR=vi\n',
  '.profile': 'umask 022\n',
  '.tmux.conf.local': 'set -g mouse on\n',
};
let bystander;
try {
  await mkdir(tools, { recursive: true });
  await mkdir(join(home, '.claude'));
  await mkdir(join(home, '.codex', 'sessions'), { recursive: true });
  await mkdir(config, { recursive: true });
  for (const [path, text] of Object.entries(kept)) await writeFile(join(home, path), text);
  for (const [path, text] of Object.entries(startup))
    await writeFile(
      join(home, path),
      text + '# >>> dojo daemon recovery >>>\ntrue\n# <<< dojo daemon recovery <<<\n',
    );
  let toml = `hostFolder = ${JSON.stringify(join(config, 'host'))}\n`;
  for (const tool of ['claude', 'codex']) {
    const email = tool + '@example.invalid';
    await writeFile(join(home, '.' + tool, 'fixture-account.json'), JSON.stringify({ email }));
    toml += `\n[[accounts]]\ntool = "${tool}"\nname = "main"\nemail = "${email}"\nregistered = true\n`;
  }
  // The main Claude account already approved Remote Control in the home folder.
  await writeFile(
    join(home, '.claude.json'),
    JSON.stringify({
      remoteDialogSeen: true,
      projects: { [home]: { hasTrustDialogAccepted: true } },
    }),
  );
  // A reinstall below starts a daemon without DOJO_NO_UPDATE, so turn off its update checks.
  await writeFile(join(config, 'config.toml'), toml + '\n[updates]\nautomatic = false\n');
  const fixture = resolve('testing/fixtures/remote-cli.mjs');
  for (const tool of ['claude', 'codex'])
    await writeFile(
      join(tools, tool),
      `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} ${tool} "$@"\n`,
      { mode: 0o755 },
    );
  // Without systemd, Linux uses the shell backend with its recovery hooks. launchctl only records.
  await writeFile(join(tools, 'systemctl'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await writeFile(
    join(tools, 'launchctl'),
    `#!/bin/sh\necho "$*" >> ${quote(join(home, 'launchctl.log'))}\n[ "$1" != print ]\n`,
    { mode: 0o755 },
  );
  await mkdir(join(home, '.local', 'bin'), { recursive: true });
  await copyFile(binary, installed);
  await copyFile(binary, spare);
  await run(installed, 'daemon', 'install');
  await run(installed, 'daemon', 'ensure');
  let status;
  for (let i = 0; i < 150; i++) {
    status = JSON.parse((await run(installed, '--json', 'status')).stdout);
    if (status.accounts.every((a) => a.server.state === 'running')) break;
    await pause(200);
  }
  const owned = [status.daemon.pid, ...status.accounts.map((a) => a.server.pid)];
  for (const pid of owned) assert.ok(await live(pid), 'dojo or an account server did not start');
  const recovery = join(config, 'daemon', 'recovery.pid.json');
  if (existsSync(recovery)) owned.push(JSON.parse(await readFile(recovery, 'utf8')).pid);
  bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'claude'], {
    stdio: 'ignore',
  });
  await assert.rejects(run(installed, 'uninstall'), (error) => /--yes/.test(error.stderr));
  assert.ok(existsSync(installed));
  console.log('PASS uninstall asks for confirmation and needs --yes without a terminal');
  const { stdout } = await run(installed, 'uninstall', '--yes');
  assert.ok(stdout.includes(config));
  assert.match(stdout, /brew uninstall dojo/);
  assert.match(stdout, /npm rm -g @scornz\/dojo/);
  for (const pid of owned) assert.equal(await live(pid), false, `dojo process ${pid} survived`);
  assert.ok(await live(bystander.pid), 'uninstall stopped a process dojo does not own');
  for (const path of [
    installed,
    join(config, 'daemon', 'installed'),
    join(home, 'Library', 'LaunchAgents', 'local.dojo.daemon.plist'),
    join(home, '.config', 'systemd', 'user', 'dojo.service'),
  ])
    assert.equal(existsSync(path), false, path);
  for (const [path, text] of Object.entries({ ...kept, ...startup }))
    assert.equal(await readFile(join(home, path), 'utf8'), text, path);
  assert.ok(existsSync(join(config, 'config.toml')));
  if (process.platform === 'darwin')
    assert.match(await readFile(join(home, 'launchctl.log'), 'utf8'), /^disable /m);
  console.log(
    'PASS uninstall stops only dojo processes, removes its service, hooks, status line and command, and keeps ~/.dojo and history',
  );
  await run(spare, 'bootstrap-install');
  assert.ok(existsSync(installed));
  await run(spare, 'uninstall', '--yes');
  assert.equal(existsSync(installed), false);
  console.log('PASS dojo installs again after an uninstall, and another copy can uninstall it');
} finally {
  bystander?.kill();
  await exec(spare, ['uninstall', '--yes'], { env, timeout: 60_000 }).catch(() => {});
  await rm(home, { recursive: true, force: true });
}
