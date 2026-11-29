#!/usr/bin/env node
// Runs this platform's dojo binary. On first run it installs itself as ~/.local/bin/dojo and starts
// the daemon; after that every run hands off to that copy, which updates itself.
const { execFileSync } = require('node:child_process');

const target = `${process.platform}-${process.arch}`;
let binary;
try {
  binary = require.resolve(`@scornz/dojo-${target}/dojo`);
} catch {
  console.error(`dojo: no binary for ${target}. Dojo runs on macOS and Linux, on arm64 and x64.`);
  process.exit(1);
}
try {
  execFileSync(binary, process.argv.slice(2), {
    stdio: 'inherit',
    env: { ...process.env, DOJO_BOOTSTRAP: '1' },
  });
} catch (error) {
  if (typeof error.status !== 'number') console.error(`dojo: ${error.message}`);
  process.exit(error.status ?? 1);
}
