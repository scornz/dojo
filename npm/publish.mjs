// Publishes @scornz/dojo and one binary package per platform from dist/. The launcher package lists
// the binary packages as optional dependencies, so npm installs only the one for the machine.
// Pass --dry-run to build and check the packages without publishing.
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { version, releaseStage } = JSON.parse(readFileSync('apps/cli/package.json', 'utf8'));
const targets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];
const dryRun = process.argv.includes('--dry-run');
const common = {
  version,
  license: 'MIT',
  homepage: 'https://github.com/scornz/dojo',
  repository: { type: 'git', url: 'git+https://github.com/scornz/dojo.git' },
};
const root = 'dist/npm';
rmSync(root, { recursive: true, force: true });

function write(name, manifest, files) {
  const dir = join(root, name.split('/')[1]);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name, ...common, ...manifest }, null, 2),
  );
  copyFileSync('LICENSE', join(dir, 'LICENSE'));
  // npm doesn't serve the repo's files, so point README images at GitHub.
  const readme = readFileSync('README.md', 'utf8');
  writeFileSync(
    join(dir, 'README.md'),
    readme.replace(
      /(src|srcset)="media\//g,
      '$1="https://raw.githubusercontent.com/scornz/dojo/main/media/',
    ),
  );
  for (const [from, to] of Object.entries(files)) copyFileSync(from, join(dir, to));
  return { name, dir };
}

const packages = targets.map((target) => {
  const [os, cpu] = target.split('-');
  const binary = write(
    `@scornz/dojo-${target}`,
    { description: `The dojo binary for ${target}.`, os: [os], cpu: [cpu], files: ['dojo'] },
    { [`dist/dojo-${target}`]: 'dojo' },
  );
  chmodSync(join(binary.dir, 'dojo'), 0o755);
  return binary;
});
const launcher = write(
  '@scornz/dojo',
  {
    description: 'A terminal dashboard for Claude Code and Codex accounts across your machines.',
    bin: { dojo: 'dojo.js' },
    files: ['dojo.js'],
    optionalDependencies: Object.fromEntries(packages.map(({ name }) => [name, version])),
  },
  { 'npm/dojo.js': 'dojo.js' },
);

// Publish the binaries before the launcher that depends on them.
for (const { name, dir } of [...packages, launcher]) {
  const published = spawnSync('npm', ['view', `${name}@${version}`, 'version'], {
    encoding: 'utf8',
  });
  if (published.stdout.trim() === version) {
    console.log(`${name}@${version} is already published.`);
    continue;
  }
  const result = spawnSync(
    'npm',
    [
      'publish',
      dir,
      '--access',
      'public',
      '--tag',
      releaseStage === 'stable' ? 'latest' : 'next',
      ...(dryRun ? ['--dry-run'] : ['--provenance']),
    ],
    { stdio: 'inherit' },
  );
  if (result.status !== 0) process.exit(result.status ?? 1);
}
