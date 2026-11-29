import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const dist = resolve('dist');
const manifest = JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8'));
const version = JSON.parse(await readFile('apps/cli/package.json', 'utf8')).version;
const targets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const target = `${process.platform}-${process.arch}`;
assert.ok(targets.includes(target), 'Run on a supported native platform');
const name = `dojo-${target}`;
const native = join(dist, name);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
assert.equal(manifest.schema, 1);
assert.equal(manifest.product, 'dojo');
assert.equal(
  manifest.stage,
  JSON.parse(await readFile('apps/cli/package.json', 'utf8')).releaseStage,
);
assert.equal(manifest.version, version);
assert.ok(Number.isFinite(Date.parse(manifest.published_at)));
for (const os of targets) {
  const file = `dojo-${os}`;
  const bytes = await readFile(join(dist, file));
  assert.deepEqual(manifest.assets[os], { name: file, size: bytes.length, sha256: digest(bytes) });
}
console.log('PASS all final binaries match the versioned manifest');
const sandbox = resolve('.sandbox');
await mkdir(sandbox, { recursive: true });
const root = await mkdtemp(join(sandbox, 'release-test-'));
const home = join(root, 'home');
const commands = join(root, 'commands');
const assets = join(root, 'assets');
const env = {
  ...process.env,
  HOME: home,
  DOJO_NO_UPDATE: '1',
  DOJO_RELEASE_REPOSITORY: 'fixture/dojo',
  PATH: commands + ':/usr/local/bin:/usr/bin:/bin',
  FIXTURE_ASSETS: assets,
  FIXTURE_VERSION: version,
  FIXTURE_PRERELEASE: 'false',
};
function run(file, args, expected = 0) {
  const r = spawnSync(file, args, { env, timeout: 30_000, encoding: 'utf8' });
  assert.ifError(r.error);
  assert.equal(r.status, expected, `${file} ${args.join(' ')}\n${r.stderr}`);
  return r.stdout.trim();
}
try {
  for (const d of [home, commands, assets]) await mkdir(d);
  await writeFile(
    join(commands, 'systemctl'),
    `#!/bin/sh
case "$*" in
  '--user show --property=Version --value'|'--user daemon-reload'|'--user enable --now dojo.service') exit 0;;
  *) exit 1;;
esac
`,
    { mode: 0o755 },
  );
  await writeFile(join(commands, 'loginctl'), '#!/bin/sh\n[ "$*" = enable-linger ]\n', {
    mode: 0o755,
  });
  await writeFile(
    join(commands, 'launchctl'),
    '#!/bin/sh\ncase "$1" in enable) exit 0;; bootstrap) [ -f "$3" ];; *) exit 1;; esac\n',
    { mode: 0o755 },
  );
  await writeFile(
    join(commands, 'gh'),
    `#!/bin/sh
set -eu
if [ "$FIXTURE_TRANSPORT" = stalled ]; then exec sleep 40; fi
if [ "$FIXTURE_TRANSPORT" = stalled-asset ] && [ "$2" = download ] && [ "$7" = manifest.json ]; then exec sleep 40; fi
[ "$1" = release ] || exit 1
case "$FIXTURE_TRANSPORT" in gh|stalled-asset) :;; *) exit 1;; esac
case "$2" in
  view) printf 'lookup\\n' >> "$HOME/fixture-queries"; printf '{"tagName":"v%s","isDraft":false,"isPrerelease":%s}\\n' "$FIXTURE_VERSION" "$FIXTURE_PRERELEASE";;
  download)
    [ "$3" = "v$FIXTURE_VERSION" ] && [ "$4" = --repo ] && [ "$5" = fixture/dojo ] && [ "$6" = --pattern ] && [ "$8" = --dir ]
    cp "$FIXTURE_ASSETS/$7" "$9/$7";;
  *) exit 1;;
esac
`,
    { mode: 0o755 },
  );
  await writeFile(
    join(commands, 'curl'),
    `#!/bin/sh
set -eu
case "$FIXTURE_TRANSPORT" in https|stalled|stalled-asset) :;; *) exit 1;; esac
case " $* " in *" --proto =https "*) :;; *) exit 1;; esac
case " $* " in *" --proto-redir =https "*) :;; *) exit 1;; esac
case " $* " in *" --location "*) :;; *) exit 1;; esac
case " $* " in *" --max-redirs 5 "*) :;; *) exit 1;; esac
while [ "$#" -gt 1 ]; do
  if [ "$1" = --output ]; then out="$2"; shift; fi
  shift
done
case "$1" in
  "https://api.github.com/repos/fixture/dojo/releases/latest") printf '{"tag_name":"v%s","draft":false,"prerelease":false}\\n' "$FIXTURE_VERSION";;
  "https://github.com/fixture/dojo/releases/download/v$FIXTURE_VERSION/"*) cp "$FIXTURE_ASSETS/$(basename "$1")" "$out";;
  *) exit 1;;
esac
`,
    { mode: 0o755 },
  );
  run(native, []);
  await assert.rejects(readFile(join(home, '.dojo', 'release-state.json')), { code: 'ENOENT' });
  console.log('PASS automatic update suppression leaves a fresh home untouched');
  await symlink(native, join(assets, name));
  await copyFile(join(dist, 'manifest.json'), join(assets, 'manifest.json'));
  const installed = join(home, '.local/bin/dojo');
  for (const transport of ['gh', 'https']) {
    env.FIXTURE_TRANSPORT = transport;
    run('/bin/sh', [join(dist, 'install.sh')]);
    assert.equal(run(installed, ['version']), version);
    const service =
      process.platform === 'darwin'
        ? join(home, 'Library/LaunchAgents/local.dojo.daemon.plist')
        : join(home, '.config/systemd/user/dojo.service');
    assert.match(await readFile(service, 'utf8'), /daemon/);
    console.log(`PASS ${transport} installer verifies and launches the native binary`);
  }
  // With the daemon in manual mode, installs and updates add no service.
  const manual = async (base) => {
    for (const file of [
      'Library/LaunchAgents/local.dojo.daemon.plist',
      '.config/systemd/user/dojo.service',
      '.dojo/daemon/installed',
    ])
      await assert.rejects(readFile(join(base, file)), { code: 'ENOENT' });
    assert.match(await readFile(join(base, '.dojo/config.toml'), 'utf8'), /mode = "manual"/);
  };
  const manualHome = join(root, 'manual-home');
  await mkdir(manualHome);
  const manualInstall = spawnSync('/bin/sh', [join(dist, 'install.sh'), '--manual-daemon'], {
    env: { ...env, HOME: manualHome },
    timeout: 30_000,
    encoding: 'utf8',
  });
  assert.equal(manualInstall.status, 0, manualInstall.stderr);
  assert.match(manualInstall.stdout, /Start it with dojo daemon run/);
  await manual(manualHome);
  console.log('PASS the installer option sets up a manual daemon with no service');
  env.FIXTURE_TRANSPORT = 'gh';
  env.FIXTURE_PRERELEASE = 'true';
  run(installed, ['update', '--latest'], 1);
  run(installed, ['update', '--version', version]);
  env.FIXTURE_PRERELEASE = 'false';
  run(installed, ['update', '--latest']);
  console.log('PASS named prerelease opt-in and stable-only latest lookup');
  const configPath = join(home, '.dojo/config.toml');
  const configBefore = await readFile(configPath, 'utf8');
  const stampPath = join(home, '.dojo/release-state.json');
  await rm(stampPath, { force: true });
  await writeFile(configPath, configBefore + '\n[updates]\nautomatic = false\n');
  delete env.DOJO_NO_UPDATE;
  await rm(join(home, 'fixture-queries'), { force: true });
  run(installed, ['status']);
  await assert.rejects(readFile(join(home, 'fixture-queries')), { code: 'ENOENT' });
  await assert.rejects(readFile(stampPath), { code: 'ENOENT' });
  await writeFile(configPath, configBefore + '\n[updates]\nautomatic = true\n');
  env.FIXTURE_TRANSPORT = 'gh';
  run(installed, ['status']);
  assert.ok(JSON.parse(await readFile(stampPath, 'utf8')).checked_at > 0);
  assert.match(await readFile(join(home, 'fixture-queries'), 'utf8'), /lookup/);
  await writeFile(configPath, configBefore + '\n[updates]\nautomatic = false\n');
  env.DOJO_NO_UPDATE = '1';
  console.log(
    'PASS live machine update policy disables automatic lookup, rereads changes and allows intentional operator updates',
  );
  const shortInstaller = join(root, 'install.sh');
  const template = (await readFile(join(dist, 'install.sh'), 'utf8')).replace(
    /bounded (?:120|15) /g,
    'bounded 1 ',
  );
  await writeFile(shortInstaller, template);
  env.FIXTURE_TRANSPORT = 'stalled';
  run('/bin/sh', [shortInstaller]);
  assert.equal(run(installed, ['version']), version);
  console.log('PASS a stalled private download falls back to HTTPS');
  await rm(join(assets, name));
  const stalled = Buffer.from("#!/bin/sh\nprintf '%s\\n' '" + version + "'\nexec sleep 40\n");
  await writeFile(join(assets, name), stalled);
  const published = manifest.assets[target];
  await writeFile(
    shortInstaller,
    template
      .replace(published.sha256, digest(stalled))
      .replace("size='" + published.size + "'", "size='" + stalled.length + "'"),
  );
  env.FIXTURE_TRANSPORT = 'gh';
  run('/bin/sh', [shortInstaller], 1);
  assert.equal(run(installed, ['version']), version);
  console.log('PASS a stalled version probe fails without replacing the installation');
  const nextVersion = version
    .split('.')
    .map((n, i) => (i === 2 ? Number(n) + 1 : n))
    .join('.');
  env.FIXTURE_VERSION = nextVersion;
  const next = structuredClone(manifest);
  next.version = nextVersion;
  next.stage = 'stable';
  const script = Buffer.from(
    `#!/bin/sh\ncase "$*" in version) echo '${nextVersion}';; '--json version') echo '${JSON.stringify({ product: 'dojo', version: nextVersion, stage: 'stable' })}';; *) exit 1;; esac\n`,
  );
  await writeFile(join(assets, name), script);
  const metadata = { name, size: script.length, sha256: digest(script) };
  for (const problem of ['size', 'checksum', 'launch']) {
    const candidate = Buffer.from(script);
    if (problem === 'launch') candidate.fill(32);
    await writeFile(join(assets, name), candidate);
    next.assets[target] = {
      ...metadata,
      size: metadata.size + (problem === 'size' ? 1 : 0),
      sha256: problem === 'checksum' ? '0'.repeat(64) : digest(candidate),
    };
    await writeFile(join(assets, 'manifest.json'), JSON.stringify(next));
    run(installed, ['update'], 1);
    assert.equal(run(installed, ['version']), version);
  }
  console.log('PASS size, SHA-256 and launch failures preserve the installed executable');
  next.assets[target] = metadata;
  await writeFile(
    join(assets, 'manifest.json'),
    JSON.stringify({ ...next, product: 'another-cli' }),
  );
  run(installed, ['update'], 1);
  assert.equal(run(installed, ['version']), version);
  await writeFile(join(assets, name), script);
  await writeFile(join(assets, 'manifest.json'), JSON.stringify(next));
  for (const transport of ['https', 'gh', 'stalled', 'stalled-asset']) {
    env.FIXTURE_TRANSPORT = transport;
    await copyFile(native, installed);
    await chmod(installed, 0o755);
    run(installed, ['update']);
    assert.equal(run(installed, ['version']), nextVersion);
    console.log(`PASS explicit update installs the verified ${transport} release`);
  }
  const manualUpdate = spawnSync(join(manualHome, '.local/bin/dojo'), ['update'], {
    env: { ...env, HOME: manualHome, FIXTURE_TRANSPORT: 'gh' },
    timeout: 30_000,
    encoding: 'utf8',
  });
  assert.equal(manualUpdate.status, 0, manualUpdate.stderr);
  assert.match(manualUpdate.stdout, new RegExp(`dojo ${nextVersion} installed`));
  await manual(manualHome);
  console.log('PASS an update keeps manual daemon mode and adds no service');
  // A Homebrew or npm copy sets itself up on first run and then always defers to the managed copy.
  const packagedHome = join(root, 'packaged-home');
  const packaged = join(root, 'packaged', 'dojo');
  await mkdir(dirname(packaged), { recursive: true });
  await mkdir(packagedHome);
  await copyFile(native, packaged);
  const launch = (args, extra = {}) => {
    const r = spawnSync(packaged, args, {
      env: { ...env, HOME: packagedHome, DOJO_NO_UPDATE: undefined, DOJO_BOOTSTRAP: '1', ...extra },
      timeout: 30_000,
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return r;
  };
  const first = launch(['--json', 'version']);
  assert.equal(JSON.parse(first.stdout).version, version);
  assert.match(first.stderr, /Installed dojo/);
  const managed = join(packagedHome, '.local/bin/dojo');
  assert.equal(digest(await readFile(managed)), digest(await readFile(native)));
  const identity = JSON.stringify({ product: 'dojo', version, stage: manifest.stage });
  await writeFile(
    managed,
    `#!/bin/sh\nif [ "$*" = "--json version" ]; then echo '${identity}'; else echo "managed $*"; fi\n`,
  );
  assert.equal(launch(['status']).stdout.trim(), 'managed status');
  assert.equal(launch(['--version']).stdout.trim(), 'managed version');
  assert.equal(launch(['version'], { DOJO_NO_UPDATE: '1' }).stdout.trim(), version);
  console.log('PASS a package-manager copy installs the managed copy once, then hands off to it');
  const packagedManual = join(root, 'packaged-manual');
  await mkdir(packagedManual);
  const manualFirst = launch(['version'], { HOME: packagedManual, DOJO_DAEMON_MODE: 'manual' });
  assert.match(manualFirst.stderr, /Start it with dojo daemon run/);
  await manual(packagedManual);
  console.log('PASS DOJO_DAEMON_MODE=manual sets up a package-manager install with no service');
  const freshHome = join(root, 'fresh-home');
  await mkdir(freshHome);
  launch(['uninstall', '--yes'], { HOME: freshHome });
  await assert.rejects(readFile(join(freshHome, '.local/bin/dojo')), { code: 'ENOENT' });
  console.log('PASS a package-manager copy uninstalls without installing the managed copy first');
  // dojo-next, the internal build before the public release, is replaced like an older version.
  const nextHome = join(root, 'next-home');
  const nextManaged = join(nextHome, '.local/bin/dojo');
  await mkdir(dirname(nextManaged), { recursive: true });
  const nextIdentity = JSON.stringify({ product: 'dojo-next', version, stage: 'prerelease' });
  await writeFile(nextManaged, `#!/bin/sh\necho '${nextIdentity}'\n`, { mode: 0o755 });
  const nextReceipt = join(nextHome, '.dojo/preview-source.json');
  await mkdir(dirname(nextReceipt));
  await writeFile(nextReceipt, '{}');
  const nextConfig = join(nextHome, '.dojo/config.toml');
  const nextFolder = JSON.stringify(join(nextHome, '.dojo/host'));
  await writeFile(nextConfig, `hostFolder = ${nextFolder}\n\n[updates]\nautomatic = false\n`);
  assert.equal(launch(['version'], { HOME: nextHome }).stdout.trim(), version);
  assert.equal(digest(await readFile(nextManaged)), digest(await readFile(native)));
  await assert.rejects(readFile(nextReceipt), { code: 'ENOENT' });
  assert.doesNotMatch(await readFile(nextConfig, 'utf8'), /automatic/);
  console.log('PASS a package-manager copy replaces an installed dojo-next');
} finally {
  await rm(root, { recursive: true, force: true });
}
