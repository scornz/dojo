import { readFileSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { signMac } from './mac-signature.mjs';

const cliPackage = JSON.parse(readFileSync('apps/cli/package.json', 'utf8'));
const version = process.env.DOJO_BUILD_VERSION ?? cliPackage.version;
if (!['stable', 'prerelease'].includes(cliPackage.releaseStage))
  throw new Error('Invalid release stage.');
if (!/^\d+\.\d+\.\d+$/.test(version))
  throw new Error('A release needs a numeric semantic version.');
const git = (args) => spawnSync('git', args, { encoding: 'utf8', timeout: 3000 });
const top = git(['rev-parse', '--show-toplevel']);
let revision;
if (top.status === 0 && resolve(top.stdout.trim()) === resolve('.')) {
  const head = git(['rev-parse', 'HEAD']);
  const changes = git([
    'status',
    '--porcelain',
    '--',
    'apps/cli',
    'scripts',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
  ]);
  if (
    head.status === 0 &&
    /^[0-9a-f]{40}$/.test(head.stdout.trim()) &&
    changes.status === 0 &&
    !changes.stdout.trim()
  )
    revision = head.stdout.trim();
}
const supported = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const targets = process.argv.slice(2);
if (!targets.length) targets.push(...supported);
mkdirSync('dist', { recursive: true });
for (const target of targets) {
  if (!supported.includes(target)) throw new Error(`Unsupported target: ${target}`);
  const build = spawnSync(
    'pnpm',
    [
      '--filter',
      '@dojo/cli',
      'exec',
      'bun',
      'build',
      'src/main.ts',
      '--compile',
      `--target=bun-${target}`,
      '--minify',
      '--define',
      'process.env.DEV="false"',
      '--define',
      'process.env.NODE_ENV="production"',
      '--define',
      `DOJO_VERSION=${JSON.stringify(version)}`,
      '--define',
      `DOJO_RELEASE_STAGE=${JSON.stringify(cliPackage.releaseStage)}`,
      '--define',
      `DOJO_BUILD_REVISION=${JSON.stringify(revision ?? null)}`,
      '--define',
      `DOJO_PREVIEW_BUILD=${process.env.DOJO_PREVIEW_BUILD === '1'}`,
      '--outfile',
      resolve(`dist/dojo-${target}`),
    ],
    { stdio: 'inherit' },
  );
  if (build.error) throw build.error;
  if (build.status !== 0) process.exit(build.status ?? 1);
  if (target.startsWith('darwin')) signMac(resolve(`dist/dojo-${target}`));
}
