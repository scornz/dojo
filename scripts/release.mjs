import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const defaultRepository = readFileSync('apps/cli/src/core/releases.ts', 'utf8').match(
  /defaultReleaseRepository = '([^']+)'/,
)?.[1];
const repository = process.env.DOJO_RELEASE_REPOSITORY ?? defaultRepository;
if (!repository || !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repository))
  throw new Error('DOJO_RELEASE_REPOSITORY must be a GitHub owner/repository.');
const { version, releaseStage } = JSON.parse(readFileSync('apps/cli/package.json', 'utf8'));
if (!['stable', 'prerelease'].includes(releaseStage)) throw new Error('Invalid release stage.');
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid release version.');
const tag = `v${version}`;
if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME !== tag)
  throw new Error(
    `Triggering tag ${process.env.GITHUB_REF_NAME ?? '(missing)'} does not match package version ${tag}.`,
  );
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const targets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const assets = {};
for (const target of targets) {
  const name = `dojo-${target}`;
  const binary = readFileSync(`dist/${name}`);
  assets[target] = { name, sha256: digest(binary), size: binary.length };
}
const hostTarget = `${process.platform}-${process.arch}`;
const smoke = spawnSync(resolve(`dist/dojo-${hostTarget}`), ['version'], {
  encoding: 'utf8',
  env: { ...process.env, DOJO_NO_UPDATE: '1' },
  timeout: 15_000,
});
if (smoke.status !== 0 || smoke.stdout.trim() !== version)
  throw new Error('The compiled executable does not match package.json version.');
const info = spawnSync(resolve(`dist/dojo-${hostTarget}`), ['--json', 'version'], {
  encoding: 'utf8',
  env: { ...process.env, DOJO_NO_UPDATE: '1' },
  timeout: 15_000,
});
const identity = info.status === 0 ? JSON.parse(info.stdout) : {};
if (identity.product !== 'dojo' || identity.version !== version || identity.stage !== releaseStage)
  throw new Error(
    'The compiled executable does not match this product, version and release stage.',
  );
const prerelease = releaseStage === 'prerelease';
let manifest = {
  schema: 1,
  product: 'dojo',
  stage: releaseStage,
  version,
  published_at: new Date().toISOString(),
  assets,
};
let installer = readFileSync('scripts/install.sh', 'utf8')
  .replaceAll('@VERSION@', version)
  .replaceAll('@REPOSITORY@', repository);
for (const target of targets) {
  const key = target.toUpperCase().replace('-', '_');
  installer = installer
    .replaceAll(`@${key}_SHA256@`, assets[target].sha256)
    .replaceAll(`@${key}_SIZE@`, String(assets[target].size));
}
writeFileSync('dist/install.sh', installer, { mode: 0o755 });
const writeManifest = () =>
  writeFileSync('dist/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
writeManifest();
if (process.argv.includes('--prepare-only')) {
  console.log(`Prepared Dojo ${version} manifest and GitHub release installer.`);
  process.exit(0);
}
function gh(args) {
  const result = spawnSync('gh', args, {
    encoding: 'utf8',
    env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' },
    timeout: 180_000,
    maxBuffer: 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}
function checked(args) {
  const result = gh(args);
  if (result.status !== 0)
    throw new Error(result.stderr.trim() || 'GitHub release command failed.');
  return result.stdout;
}
checked(['api', `repos/${repository}`, '--jq', '.full_name']);
const existing = gh([
  'release',
  'view',
  tag,
  '--repo',
  repository,
  '--json',
  'assets,isDraft,isPrerelease',
]);
let release;
if (existing.status === 0) release = JSON.parse(existing.stdout);
else if (!/release not found|404|Not Found/i.test(existing.stderr))
  throw new Error(existing.stderr.trim());
const latest = gh(['release', 'view', '--repo', repository, '--json', 'tagName']);
if (latest.status === 0) {
  const previous = JSON.parse(latest.stdout).tagName;
  if (!/^v\d+\.\d+\.\d+$/.test(previous))
    throw new Error('Latest release has an invalid version tag.');
  const left = version.split('.').map(Number);
  const right = previous.slice(1).split('.').map(Number);
  const changed = left.findIndex((part, index) => part !== right[index]);
  if (changed !== -1 && left[changed] < right[changed])
    throw new Error(`Refusing to publish ${tag}: latest is already ${previous}.`);
} else if (!/release not found|404|Not Found/i.test(latest.stderr))
  throw new Error(latest.stderr.trim());
const names = [...targets.map((target) => `dojo-${target}`), 'manifest.json', 'install.sh'];
const downloads = mkdtempSync(join(tmpdir(), 'dojo-publish-'));
try {
  if (release) {
    if (release.isPrerelease !== prerelease)
      throw new Error('A release with a different release stage already uses this tag.');
    const present = new Set(release.assets.map((asset) => asset.name));
    for (const name of names.filter((name) => present.has(name))) {
      checked([
        'release',
        'download',
        tag,
        '--repo',
        repository,
        '--pattern',
        name,
        '--dir',
        downloads,
      ]);
      if (name === 'manifest.json') {
        const previous = JSON.parse(readFileSync(join(downloads, name), 'utf8'));
        if (
          previous.product !== manifest.product ||
          previous.stage !== manifest.stage ||
          previous.version !== version ||
          JSON.stringify(previous.assets) !== JSON.stringify(assets)
        )
          throw new Error(
            `Version ${version} already contains different artifacts. Bump the version.`,
          );
        manifest = previous;
        writeManifest();
      }
      if (digest(readFileSync(join(downloads, name))) !== digest(readFileSync(`dist/${name}`)))
        throw new Error(
          `Immutable asset ${tag}/${name} already contains different bytes. Bump the version.`,
        );
    }
    const missing = names.filter((name) => !present.has(name));
    if (!release.isDraft && missing.length)
      throw new Error(
        `Published release ${tag} is incomplete. Bump the version; published assets are immutable.`,
      );
    if (!release.isDraft) {
      console.log(`Dojo ${version} is already published; no artifacts changed.`);
    }
    if (missing.length)
      checked([
        'release',
        'upload',
        tag,
        '--repo',
        repository,
        ...missing.map((name) => `dist/${name}`),
      ]);
  } else {
    writeFileSync(
      'dist/release-notes.md',
      `Dojo CLI ${version}.\n\nInstall with \`curl -fsSL https://github.com/${repository}/releases/latest/download/install.sh | sh\`, \`brew install scornz/tap/dojo\` or \`npm install -g @scornz/dojo\`.\n`,
    );
    checked([
      'release',
      'create',
      tag,
      '--repo',
      repository,
      '--verify-tag',
      '--draft',
      ...(prerelease ? ['--prerelease'] : []),
      '--title',
      `Dojo ${version}`,
      '--notes-file',
      'dist/release-notes.md',
      ...names.map((name) => `dist/${name}`),
    ]);
  }
  if (!release || release.isDraft) {
    checked([
      'release',
      'edit',
      tag,
      '--repo',
      repository,
      '--draft=false',
      prerelease ? '--latest=false' : '--latest',
    ]);
    console.log(
      `Published Dojo ${version} to https://github.com/${repository}/releases/tag/${tag}.`,
    );
  }
} finally {
  rmSync(downloads, { recursive: true, force: true });
}
