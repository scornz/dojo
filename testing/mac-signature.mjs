import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { checkMacSignature, signMac } from '../scripts/mac-signature.mjs';

// Bun signs its Mac builds in ways codesign rejects. Build a small program for each Mac target,
// check that the release check refuses it, then repair it as scripts/compile.mjs does.
const bun = resolve('apps/cli/node_modules/.bin/bun');
await mkdir('.sandbox', { recursive: true });
const root = await mkdtemp(join(resolve('.sandbox'), 'mac-signature-'));
function run(file, args) {
  const r = spawnSync(file, args, { cwd: root, encoding: 'utf8', timeout: 120_000 });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return r.stdout.trim();
}
try {
  await writeFile(join(root, 'main.js'), 'console.log("signed");\n');
  for (const target of ['darwin-arm64', 'darwin-x64']) {
    const file = join(root, target);
    run(bun, ['build', 'main.js', '--compile', `--target=bun-${target}`, '--outfile', file]);
    // When this stops throwing for both targets, Bun is fixed and compile.mjs can stop repairing.
    const raw = await readFile(file);
    assert.throws(() => checkMacSignature(raw, target), /code signature/);
    signMac(file);
    checkMacSignature(await readFile(file), target);
    if (process.platform === 'darwin') {
      run('/usr/bin/codesign', ['--verify', '--strict', file]);
      if (target === `darwin-${process.arch}`) assert.equal(run(file, []), 'signed');
    }
    console.log(`PASS a ${target} build gets a code signature that matches every page`);
    if (process.platform === 'darwin') {
      // A release signs with codesign, which hashes 16 KiB pages on arm64.
      run('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', 'dojo', file]);
      checkMacSignature(await readFile(file), target);
      console.log(`PASS the release check reads codesign's signature of a ${target} build`);
    }
    await rm(file);
  }
} finally {
  await rm(root, { recursive: true, force: true });
}
