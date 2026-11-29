import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';

const previousHelp = await readFile(
  new URL('./fixtures/dojo-1.2.1-help.txt', import.meta.url),
  'utf8',
);
const dist = resolve('dist');
const manifest = JSON.parse(await readFile(join(dist, 'manifest.json'), 'utf8'));
const version = JSON.parse(await readFile('apps/cli/package.json', 'utf8')).version;
const target =
  process.platform === 'darwin' && process.arch === 'arm64'
    ? 'darwin-arm64'
    : process.platform === 'linux' && process.arch === 'x64'
      ? 'linux-x64'
      : undefined;
assert.ok(target, 'Run on a supported native platform');
const name = `dojo-${target}`;
const native = join(dist, name);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
assert.equal(manifest.schema, 1);
assert.equal(manifest.product, 'dojo-next');
assert.equal(
  manifest.stage,
  JSON.parse(await readFile('apps/cli/package.json', 'utf8')).releaseStage,
);
assert.equal(manifest.version, version);
assert.ok(Number.isFinite(Date.parse(manifest.published_at)));
for (const os of ['darwin-arm64', 'linux-x64']) {
  const file = `dojo-${os}`;
  const bytes = await readFile(join(dist, file));
  assert.deepEqual(manifest.assets[os], { name: file, size: bytes.length, sha256: digest(bytes) });
}
console.log('PASS both final binaries match the versioned manifest');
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
  DOJO_NEXT_RELEASE_REPOSITORY: 'fixture/dojo',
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
  const profile = join(home, '.profile'),
    targetProfile = join(home, 'dotfiles', 'profile');
  if (process.platform === 'linux') {
    await mkdir(join(home, '.config', 'dojo'), { recursive: true });
    await mkdir(join(home, 'dotfiles'));
    await writeFile(
      targetProfile,
      'export USER_SETTING=keep\n# >>> dojo recovery >>>\nold-hook\n# <<< dojo recovery <<<\n',
    );
    await symlink('dotfiles/profile', profile);
  }
  if (process.platform === 'linux') {
    env.FIXTURE_TRANSPORT = 'gh';
    run('/bin/sh', [join(dist, 'install.sh'), '--replace-legacy'], 1);
    await assert.rejects(readFile(installed), { code: 'ENOENT' });
    await mkdir(join(home, '.local/bin'), { recursive: true });
    await writeFile(
      installed,
      `#!/bin/sh
case "$*" in
 version|'--json version') echo 1.2.1;;
 --help) printf '%s\\n' '${previousHelp.replaceAll("'", "'\\''")}';;
 *) exit 1;;
esac\n`,
      { mode: 0o700 },
    );
    run('/bin/sh', [join(dist, 'install.sh')], 1);
    assert.equal(run(installed, ['version']), '1.2.1');
  }
  for (const transport of ['gh', 'https']) {
    env.FIXTURE_TRANSPORT = transport;
    run('/bin/sh', [join(dist, 'install.sh'), '--replace-legacy']);
    assert.equal(run(installed, ['version']), version);
    const service =
      process.platform === 'darwin'
        ? join(home, 'Library/LaunchAgents/local.dojo.daemon.plist')
        : join(home, '.config/systemd/user/dojo.service');
    assert.match(await readFile(service, 'utf8'), /daemon/);
    console.log(`PASS ${transport} installer verifies and launches the native binary`);
  }
  if (process.platform === 'linux') {
    assert.equal(await readlink(profile), 'dotfiles/profile');
    assert.equal(await readFile(targetProfile, 'utf8'), 'export USER_SETTING=keep\n');
    console.log(
      'PASS repeated installer takeover preserves the linked profile and cleans its old hook',
    );
  }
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
    `#!/bin/sh\ncase "$*" in version) echo '${nextVersion}';; '--json version') echo '${JSON.stringify({ product: 'dojo-next', version: nextVersion, stage: 'stable' })}';; *) exit 1;; esac\n`,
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
} finally {
  await rm(root, { recursive: true, force: true });
}
