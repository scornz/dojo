import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';

const bundle = resolve(process.argv[2] ?? 'dist');
const base = resolve('.sandbox');
await mkdir(base, { recursive: true });
const root = await mkdtemp(join(base, 'p-'));
const local = join(root, 'local'),
  peer = join(root, 'peer'),
  tools = join(root, 'tools'),
  files = join(root, 'preview files');
const previousHelp = await readFile(
  new URL('./fixtures/dojo-1.2.1-help.txt', import.meta.url),
  'utf8',
);
const nativeTarget = process.platform === 'darwin' ? 'darwin-arm64' : 'linux-x64';
const manifest = JSON.parse(await readFile(join(bundle, 'manifest.json'), 'utf8'));
const name = 'dojo-' + nativeTarget,
  version = manifest.version,
  digest = manifest.assets[nativeTarget].sha256;
const policy = (home) => readFile(join(home, '.dojo/config.toml'), 'utf8');
const receipt = (home) => join(home, '.dojo/preview-source.json');
const installed = (home) => join(home, '.local/bin/dojo');
const env = {
  HOME: local,
  PATH: [tools, dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  DOJO_NO_UPDATE: '1',
  DOJO_PREVIEW_FIXTURE: root,
  DOJO_TMUX_SOCKET: 'dojo-preview-' + process.pid,
};
function run(file, args, success = true, home = local) {
  const r = spawnSync(file, args, {
    env: { ...env, HOME: home },
    cwd: home,
    encoding: 'utf8',
    timeout: 45_000,
  });
  if (r.error) throw r.error;
  if (success) assert.equal(r.status, 0, r.stderr || r.stdout);
  else assert.notEqual(r.status, 0);
  return r;
}
const hash = async (file) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
const install = () => run('/bin/sh', [join(files, 'install.sh'), '--from-dir', files]);
const add = (success = true, dir = files, replaceLegacy = false) =>
  run(
    installed(local),
    ['host', 'add', 'peer', '--from-dir', dir, ...(replaceLegacy ? ['--replace-legacy'] : [])],
    success,
  );
const status = (home) =>
  JSON.parse(run(installed(local), ['--no-update', '--json', 'status'], true, home).stdout).daemon
    .pid;
const events = async () =>
  (await readFile(join(root, 'events'), 'utf8')).trim().split('\n').filter(Boolean);
async function replace(home, reported, lineage = 'current') {
  const path = installed(home) + '.fixture';
  const reply =
    lineage === 'current'
      ? JSON.stringify({ product: 'dojo-next', version: reported, stage: 'prerelease' })
      : reported;
  const help =
    lineage === 'legacy'
      ? previousHelp
      : lineage === 'near-miss'
        ? previousHelp.replace('Create and manage your Coder devboxes', 'List compatible hosts')
        : lineage === 'pilot'
          ? 'A local launcher for Claude and Codex accounts.\n  host\n  session\n  daemon'
          : 'another program';
  await writeFile(
    path,
    `#!/bin/sh
case "$*" in
  version) echo '${reported}' ;;
  '--json version') echo '${reply}' ;;
  --help) printf '%s\\n' '${help.replaceAll("'", "'\\''")}' ;;
  *) exit 1 ;;
esac\n`,
    { mode: 0o700 },
  );
  await rename(path, installed(home));
}
try {
  for (const d of [local, peer, tools, files]) await mkdir(d, { mode: 0o700 });
  for (const n of ['install.sh', 'manifest.json', 'dojo-linux-x64', 'dojo-darwin-arm64']) {
    try {
      await link(join(bundle, n), join(files, n));
    } catch {
      await copyFile(join(bundle, n), join(files, n));
    }
  }
  const script = join(tools, 'fixture.mjs');
  await copyFile('testing/fixtures/preview-transport.mjs', script);
  await chmod(script, 0o700);
  for (const t of [
    'systemctl',
    'loginctl',
    'launchctl',
    'gh',
    'curl',
    'bun',
    'pnpm',
    'ssh',
    'scp',
    'claude',
    'codex',
  ])
    await symlink(script, join(tools, t));
  await writeFile(join(root, 'events'), '');
  const otherBinary = join(root, 'other-product');
  const invoked = join(root, 'unexpected-execution');
  await writeFile(otherBinary, `#!/bin/sh\ntouch '${invoked}'\nexit 1\n`, { mode: 0o700 });
  await mkdir(dirname(installed(local)), { recursive: true });
  await symlink(otherBinary, installed(local));
  assert.match(
    run('/bin/sh', [join(files, 'install.sh'), '--from-dir', files, '--replace-legacy'], false)
      .stderr,
    /regular Dojo executable/,
  );
  await assert.rejects(readFile(invoked), { code: 'ENOENT' });
  await rm(installed(local));
  const orphanUnit = join(local, '.config/systemd/user/dojo.service');
  await mkdir(dirname(orphanUnit), { recursive: true });
  await writeFile(orphanUnit, 'old fixture unit');
  assert.match(
    run('/bin/sh', [join(files, 'install.sh'), '--from-dir', files, '--replace-legacy'], false)
      .stderr,
    /expected executable is missing/,
  );
  assert.equal(await readFile(orphanUnit, 'utf8'), 'old fixture unit');
  await rm(orphanUnit);
  install();
  const first = status(local);
  const firstConfig = await policy(local);
  assert.match(firstConfig, /welcomePending\s*=\s*true/);
  assert.match(firstConfig, /automatic\s*=\s*false/);
  assert.equal(JSON.parse(await readFile(receipt(local), 'utf8')).directory, files);
  const definition =
    process.platform === 'darwin'
      ? join(local, 'Library/LaunchAgents/local.dojo.daemon.plist')
      : join(local, '.config/systemd/user/dojo.service');
  assert.doesNotMatch(await readFile(definition, 'utf8'), /DOJO_NO_UPDATE/);
  assert.equal(await hash(installed(local)), digest);
  const localConfig = join(local, '.dojo/config.toml');
  await writeFile(localConfig, firstConfig.replace('welcomePending = true', 'welcomeSeen = true'));
  install();
  assert.equal(status(local), first);
  assert.match(await policy(local), /welcomeSeen\s*=\s*true/);
  assert.doesNotMatch(await policy(local), /welcomePending/);
  await writeFile(localConfig, (await policy(local)).replace('[tui]\nwelcomeSeen = true\n', ''));
  await replace(local, version);
  install();
  assert.notEqual(status(local), first);
  assert.doesNotMatch(await policy(local), /welcomePending/);
  assert.equal(await hash(installed(local)), digest);
  console.log(
    'PASS portable local installer verifies the native asset, replaces equal-version different bytes, and preserves the daemon on repeat',
  );
  // Leave automatic checks enabled in the CLI shell to prove explicit --from-dir does not query GitHub.
  delete env.DOJO_NO_UPDATE;
  run(installed(local), ['host', 'add', 'peer', '--connect-only'], false);
  assert.equal((await events()).filter((e) => e === 'copy').length, 0);
  run(installed(local), ['host', 'add', 'peer', '--install']);
  assert.match(await policy(peer), /automatic\s*=\s*false/);
  await assert.rejects(readFile(receipt(peer)), { code: 'ENOENT' });
  const peerFirst = status(peer);
  const stale = run(
    installed(local),
    ['host', 'add', 'peer', '--install', '--expected-host', nativeTarget + ':missing:-'],
    false,
  );
  assert.match(stale.stderr, /changed after the check/);
  assert.equal(status(peer), peerFirst);
  assert.equal(await hash(installed(peer)), digest);
  const copies = (await events()).filter((e) => e === 'copy').length;
  add();
  assert.equal(status(peer), peerFirst);
  assert.equal((await events()).filter((e) => e === 'copy').length, copies);
  const marker = join(peer, '.dojo/daemon/installed'),
    oldConfig = join(peer, '.config/dojo');
  await mkdir(oldConfig, { recursive: true });
  await writeFile(join(oldConfig, 'recovery.json'), '{}');
  await rename(marker, marker + '.saved');
  const peerBinary = installed(peer);
  await rename(peerBinary, peerBinary + '.saved');
  await writeFile(
    peerBinary,
    `#!/bin/sh
case "$*" in
 version|'--json version') echo 2.0.0 ;;
 --help) printf 'A local launcher for Claude and Codex accounts.\\n  host\\n  session\\n  daemon\\n' ;;
 *) touch "$HOME/unwanted-probe"; exit 3 ;;
esac\n`,
    { mode: 0o700 },
  );
  run(installed(local), ['host', 'add', 'peer', '--connect-only'], false);
  await assert.rejects(readFile(join(peer, 'unwanted-probe')), { code: 'ENOENT' });
  await rename(peerBinary + '.saved', peerBinary);
  await rename(marker + '.saved', marker);
  await rm(join(oldConfig, 'recovery.json'));
  const moved = files + ' moved';
  await rename(files, moved);
  const policyBefore = await policy(peer);
  run(installed(local), ['host', 'add', 'peer', '--connect-only']);
  run(installed(local), ['host', 'add', 'peer']);
  assert.equal(status(peer), peerFirst);
  assert.equal(await policy(peer), policyBefore);
  assert.match(
    run(installed(local), ['host', 'add', 'peer', '--install'], false).stderr,
    /saved local preview/,
  );
  await rename(moved, files);
  const rawManifest = await readFile(join(files, 'manifest.json'), 'utf8');
  await rename(join(files, 'manifest.json'), join(files, 'manifest.saved'));
  await writeFile(
    join(files, 'manifest.json'),
    JSON.stringify({ ...manifest, published_at: '2021-02-02T00:00:00.000Z' }),
  );
  assert.match(
    run(installed(local), ['host', 'add', 'peer', '--install'], false).stderr,
    /saved local preview/,
  );
  add();
  assert.equal(JSON.parse(await readFile(receipt(local), 'utf8')).directory, files);
  await rename(join(files, 'manifest.saved'), join(files, 'manifest.json'));
  assert.equal(await readFile(join(files, 'manifest.json'), 'utf8'), rawManifest);
  add();
  run(installed(peer), ['daemon', 'stop'], true, peer);
  run(installed(local), ['host', 'add', 'peer', '--connect-only'], false);
  assert.equal(
    JSON.parse(run(installed(peer), ['--json', 'status'], true, peer).stdout).daemon,
    null,
  );
  run(installed(local), ['host', 'add', 'peer', '--start']);
  assert.ok(status(peer) > 1);
  await replace(peer, '1.2.1', 'legacy');
  await mkdir(join(peer, '.config/dojo'), { recursive: true });
  await writeFile(join(peer, '.config/dojo/fixture-preserved'), 'original');
  assert.match(add(false).stderr, /replace-legacy/);
  add(true, files, true);
  assert.notEqual(status(peer), peerFirst);
  assert.equal(await readFile(join(peer, '.config/dojo/fixture-preserved'), 'utf8'), 'original');
  const upgraded = status(peer);
  await writeFile(
    join(peer, '.dojo/config.toml'),
    (await policy(peer)).replace(/automatic\s*=\s*false/, 'automatic = true'),
  );
  await writeFile(
    join(peer, '.dojo/release-state.json'),
    JSON.stringify({ checked_at: Date.now() }),
  );
  await replace(peer, version);
  add();
  assert.match(await policy(peer), /automatic\s*=\s*true/);
  await writeFile(
    join(peer, '.dojo/config.toml'),
    (await policy(peer)).replace(/automatic\s*=\s*true/, 'automatic = false'),
  );
  assert.notEqual(status(peer), upgraded);
  assert.equal(await hash(installed(peer)), digest);
  console.log(
    'PASS explicit offline host add handles missing, older and equal-version builds and keeps the verified daemon PID and transfer count stable on repeat',
  );

  const corrupt = join(root, 'corrupt');
  await mkdir(corrupt);
  await copyFile(join(files, 'manifest.json'), join(corrupt, 'manifest.json'));
  await writeFile(join(corrupt, name), 'corrupt');
  const missingDirs = await events();
  assert.notEqual(add(false, join(root, 'missing path')).status, 0);
  assert.deepEqual(
    (await events()).filter((e) => e === 'copy'),
    missingDirs.filter((e) => e === 'copy'),
  );
  const before = await hash(installed(peer));
  add(false, corrupt);
  assert.equal(await hash(installed(peer)), before);
  await replace(
    peer,
    version.replace(/\d+$/, (patch) => String(Number(patch) + 1)),
  );
  assert.match(add(false).stderr, /newer Dojo version/);
  await replace(peer, '1.2.1', 'legacy');
  const older = await hash(installed(peer));
  const legacyStamp = join(peer, '.config/dojo/update-stamp.json');
  await writeFile(legacyStamp, JSON.stringify({ pinned_version: '1.2.1' }));
  assert.match(add(false, files, true).stderr, /release pin/);
  assert.equal(await hash(installed(peer)), older);
  await rm(legacyStamp);
  await writeFile(
    join(peer, '.dojo/release-state.json'),
    JSON.stringify({ pinned_version: '1.2.1' }),
  );
  assert.match(add(false, files, true).stderr, /release pin/);
  assert.equal(await hash(installed(peer)), older);
  await rm(join(peer, '.dojo/release-state.json'));
  await replace(peer, '2.0.0', 'pilot');
  await writeFile(
    join(peer, '.dojo/update-stamp.json'),
    JSON.stringify({ pinned_version: '2.0.0' }),
  );
  assert.match(add(false, files, true).stderr, /release pin/);
  await rm(join(peer, '.dojo/update-stamp.json'));
  await replace(peer, '1.2.1', 'near-miss');
  const nearMiss = await hash(installed(peer));
  assert.match(add(false, files, true).stderr, /could not be identified/);
  assert.equal(await hash(installed(peer)), nearMiss);
  await replace(peer, '1.2.1', 'unknown');
  assert.match(add(false, files, true).stderr, /could not be identified/);
  await rm(installed(peer));
  assert.match(add(false, files, true).stderr, /could not be identified/);
  assert.ok(
    !(await events()).some((e) => e.startsWith('unexpected')),
    'Explicit preview mode contacted a release transport',
  );
  console.log(
    'PASS local mode rejects corrupt assets, downgrades and conflicting pins without a release download',
  );
} finally {
  env.DOJO_NO_UPDATE = '1';
  // Use the verified candidate even when a case leaves an intentional placeholder installed.
  for (const home of [local, peer])
    spawnSync(join(bundle, name), ['daemon', 'stop'], {
      env: { ...env, HOME: home },
      timeout: 15_000,
      stdio: 'ignore',
    });
  await rm(root, { recursive: true, force: true });
}
