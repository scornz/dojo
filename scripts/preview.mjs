import { finalizeMacPreview } from './preview-signature.mjs';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  openSync,
  readSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createReadStream } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');
function command(binary, args, cwd = root, env = process.env, timeout = 120_000) {
  const result = spawnSync(binary, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(result.stderr.trim() || result.stdout.trim() || binary + ' failed.');
  return result.stdout.trim();
}
async function sha256(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}
const commit = command('git', ['rev-parse', 'HEAD']);
const paths = [
  'LICENSE',
  'apps/cli',
  'scripts',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'package.json',
];
function assertSource() {
  if (
    command('git', ['rev-parse', 'HEAD']) !== commit ||
    command('git', ['status', '--porcelain', '--', ...paths])
  )
    throw new Error(
      'The preview must identify a committed build. Commit the build inputs before packaging.',
    );
}
assertSource();
const name = 'dojo-preview-' + commit.slice(0, 12),
  archive = name + '.tar.gz';
const dist = join(root, 'dist');
mkdirSync(dist, { recursive: true });
const stage = mkdtempSync(join(dist, '.preview-')),
  folder = join(stage, name),
  home = join(stage, 'home');
mkdirSync(folder);
mkdirSync(home, { mode: 0o700 });
const env = { ...process.env, HOME: home, DOJO_NO_UPDATE: '1', DOJO_PREVIEW_BUILD: '1' };
delete env.DOJO_BUILD_VERSION;
if (!env.BUN_INSTALL_CACHE_DIR && process.env.HOME)
  env.BUN_INSTALL_CACHE_DIR = join(process.env.HOME, '.bun', 'install', 'cache');
try {
  command('pnpm', ['compile'], root, env);
  const darwin = join(dist, 'dojo-darwin-arm64');
  if (process.platform === 'darwin') {
    const verify = () => command('/usr/bin/codesign', ['--verify', '--strict', darwin], root, env);
    try {
      verify();
    } catch {
      command(
        '/usr/bin/codesign',
        [
          '--force',
          '--sign',
          '-',
          '--preserve-metadata=identifier,entitlements',
          '--timestamp=none',
          darwin,
        ],
        root,
        env,
      );
      verify();
    }
  } else finalizeMacPreview(darwin);
  command(process.execPath, ['scripts/release.mjs', '--prepare-only'], root, env);
  // Mach-O CPU types and ELF machine numbers for each target.
  const machines = {
    'darwin-arm64': 0x0100000c,
    'darwin-x64': 0x01000007,
    'linux-arm64': 183,
    'linux-x64': 62,
  };
  for (const [target, machine] of Object.entries(machines)) {
    const file = openSync(join(dist, 'dojo-' + target), 'r');
    const header = Buffer.alloc(20);
    try {
      const count = readSync(file, header, 0, header.length, 0);
      const valid = target.startsWith('darwin')
        ? header.readUInt32LE(0) === 0xfeedfacf && header.readUInt32LE(4) === machine
        : header.readUInt32BE(0) === 0x7f454c46 &&
          header[4] === 2 &&
          header[5] === 1 &&
          header.readUInt16LE(18) === machine;
      if (count !== header.length || !valid)
        throw new Error('Unexpected executable architecture for ' + target + '.');
    } finally {
      closeSync(file);
    }
  }
  const files = [
    ...Object.keys(machines).map((target) => 'dojo-' + target),
    'manifest.json',
    'install.sh',
  ];
  for (const file of files) copyFileSync(join(dist, file), join(folder, file));
  const guide = readFileSync(join(root, 'scripts/preview-guide.md'), 'utf8')
    .replaceAll('@COMMIT@', commit)
    .replaceAll('@ARCHIVE@', archive)
    .replaceAll('@DIRECTORY@', name);
  writeFileSync(join(folder, 'README.md'), guide);
  copyFileSync(join(root, 'LICENSE'), join(folder, 'LICENSE'));
  const entries = [];
  for (const file of [...files, 'README.md', 'LICENSE'])
    entries.push((await sha256(join(folder, file))) + '  ' + file);
  writeFileSync(join(folder, 'SHA256SUMS'), entries.join('\n') + '\n');
  assertSource();
  const packed = join(stage, archive);
  command('tar', ['-czf', packed, name], stage, { ...env, COPYFILE_DISABLE: '1' }, 180_000);
  chmodSync(packed, 0o600);
  const digest = await sha256(packed);
  const sidecar = join(stage, randomUUID());
  writeFileSync(sidecar, digest + '  ' + archive + '\n');
  renameSync(packed, join(dist, archive));
  renameSync(sidecar, join(dist, archive + '.sha256'));
  console.log('Prepared ' + join(dist, archive) + '\nSHA-256 ' + digest + '\nSource ' + commit);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
