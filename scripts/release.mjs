import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkMacSignature } from './mac-signature.mjs';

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
const ref = process.env.GITHUB_REF_NAME ?? '(missing)';
// An rc tag, such as v0.2.0-rc.1, tests the signed binaries of the version in package.json.
if (process.env.GITHUB_REF_TYPE === 'tag' && ref !== tag && !ref.startsWith(`${tag}-rc.`))
  throw new Error(`Triggering tag ${ref} does not match package version ${tag}.`);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const targets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const assets = {};
for (const target of targets) {
  const name = `dojo-${target}`;
  const binary = readFileSync(`dist/${name}`);
  if (target.startsWith('darwin')) checkMacSignature(binary, name);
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
const manifest = {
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
writeFileSync('dist/manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
// The draft's starting notes: the commits since the last tag, grouped by Conventional Commit type.
// AGENTS.md says how to turn them into the final notes.
function draftNotes() {
  const git = (...args) => spawnSync('git', args, { encoding: 'utf8' }).stdout?.trim() ?? '';
  const previous = git('describe', '--tags', '--abbrev=0', '--match', 'v*', 'HEAD^');
  const subjects = git('log', '--format=%s', previous ? `${previous}..HEAD` : 'HEAD');
  const groups = { Features: [], Fixes: [], Other: [] };
  for (const subject of subjects.split('\n').filter(Boolean)) {
    const [, type, text] = /^(\w+)(?:\([^)]*\))?!?: (.+)$/.exec(subject) ?? [];
    if (type === 'feat' || type === 'fix')
      groups[type === 'feat' ? 'Features' : 'Fixes'].push(text[0].toUpperCase() + text.slice(1));
    else groups.Other.push(subject);
  }
  const sections = Object.entries(groups)
    .filter(([, lines]) => lines.length)
    .map(([title, lines]) => `### ${title}\n\n${lines.map((line) => `- ${line}`).join('\n')}\n`);
  const header = `## dojo ${version}\n\nOne or two sentences on what this release does.\n`;
  return [header, ...sections].join('\n');
}
writeFileSync('dist/release-notes.md', draftNotes());
if (process.argv.includes('--prepare-only')) {
  console.log(`Prepared Dojo ${version} manifest, GitHub release installer and draft notes.`);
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
  'isDraft,isPrerelease',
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
const files = [
  ...targets.map((target) => `dist/dojo-${target}`),
  'dist/manifest.json',
  'dist/install.sh',
];
if (release) {
  if (!release.isDraft)
    throw new Error(`Dojo ${version} is already published. Bump the version to release again.`);
  if (release.isPrerelease !== prerelease)
    throw new Error('A draft with a different release stage already uses this tag.');
  // Nobody can download a draft's assets, so a re-run replaces them and keeps the notes.
  checked(['release', 'upload', tag, '--repo', repository, '--clobber', ...files]);
  console.log(`Replaced the assets of the Dojo ${version} draft.`);
} else {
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
    tag,
    '--notes-file',
    'dist/release-notes.md',
    ...files,
  ]);
  console.log(`Drafted Dojo ${version}. Edit its notes before the publish job is approved.`);
}
