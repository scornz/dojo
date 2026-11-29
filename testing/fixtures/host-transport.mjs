#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, copyFileSync, existsSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
const root = process.env.DOJO_HOST_FIXTURE;
assert.ok(root);
const events = join(root, 'events');
const releases = join(root, 'release');
const peers = new Set(['fresh', 'peer', 'missing', 'pinned', 'damaged', 'cancel', 'commands']);

function record(kind, host) {
  appendFileSync(events, kind + ' ' + host + '\n');
}

if (tool === 'gh') {
  assert.equal(args[0], 'release');
  assert.ok(args.includes('fixture/dojo'));
  const tag = args.find((part) => /^v\d+\.\d+\.\d+$/.test(part));
  assert.ok(tag);
  if (args[1] === 'view') {
    console.log(JSON.stringify({ tagName: tag, isDraft: false, isPrerelease: false }));
  } else {
    assert.equal(args[1], 'download');
    const name = args[args.indexOf('--pattern') + 1];
    assert.ok(name === 'manifest.json' || /^dojo-(darwin|linux)-(arm64|x64)$/.test(name));
    copyFileSync(join(releases, name), join(args[args.indexOf('--dir') + 1], name));
  }
} else if (tool === 'ssh') {
  // No shared connection is open to stop.
  if (args.includes('-O')) process.exit(255);
  const boundary = args.indexOf('--');
  assert.ok(boundary >= 0 && args.length === boundary + 3);
  const [host, command] = args.slice(boundary + 1);
  assert.ok(peers.has(host) && command.startsWith("sh -c '"));
  const home = join(root, 'peers', host);
  record('ssh', host);
  if (args.includes('-t')) {
    assert.equal(host, 'commands');
    assert.ok(command.includes('login') || command.includes('add'));
    record('tty', host);
  }
  if (existsSync(join(home, 'unavailable'))) process.exit(255);
  const answer = spawnSync('/bin/sh', ['-c', command], {
    env: {
      HOME: home,
      PATH: '/usr/local/bin:/usr/bin:/bin',
      DOJO_NO_UPDATE: '1',
      DOJO_HOST_NATIVE: process.env.DOJO_HOST_NATIVE,
    },
    stdio: 'inherit',
    timeout: 8_000,
  });
  process.exit(answer.status ?? 1);
} else if (tool === 'scp') {
  const boundary = args.indexOf('--');
  assert.ok(boundary >= 0 && args.length === boundary + 3);
  const [file, destination] = args.slice(boundary + 1);
  const match = /^([a-z-]+):\.local\/bin\/(\.dojo-remote\.[A-Za-z0-9]+)\/dojo$/.exec(destination);
  assert.ok(match && peers.has(match[1]));
  const [, host, directory] = match;
  record('scp', host);
  const staged = join(root, 'peers', host, '.local', 'bin', directory, 'dojo');
  if (host === 'damaged' || host === 'cancel') {
    writeFileSync(staged, 'partial fixture');
    if (host === 'cancel') {
      writeFileSync(join(root, 'copy-in-progress'), '');
      await new Promise((resolve) => setTimeout(resolve, 9_000));
    }
  } else copyFileSync(file, staged);
} else {
  assert.equal(tool, 'curl');
  process.exit(89);
}
