#!/usr/bin/env node
// Offline ssh stand-in. A file at the control path stands in for a host's shared connection.
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.DOJO_SSH_FIXTURE;
const args = process.argv.slice(2);
const boundary = args.indexOf('--');
const [host, command] = args.slice(boundary + 1);
const options = args.slice(0, boundary);
const option = (name) =>
  options
    .find((value, i) => options[i - 1] === '-o' && value.startsWith(name + '='))
    ?.slice(name.length + 1);
const socket = option('ControlPath')
  ?.replace(/^"(.*)"$/, '$1')
  .replace('%C', host);
const shared = socket && existsSync(socket) ? readFileSync(socket, 'utf8') : undefined;
const fail = (message) => {
  console.error(message);
  process.exit(255);
};
appendFileSync(join(root, 'calls'), JSON.stringify(args) + '\n');

if (options.includes('-O')) {
  if (shared === undefined) fail('Control socket connect: No such file or directory');
  rmSync(socket);
  console.error('Stop listening request sent.');
  process.exit(0);
}
if (host === 'down') fail('ssh: Could not resolve hostname down: Name or service not known');
if (shared === 'broken') fail('mux_client_read_packet: read header failed: Broken pipe');
if (shared === undefined) {
  if (host === 'locked' && option('BatchMode') === 'yes')
    fail('user@locked: Permission denied (publickey,password).');
  if (socket && option('ControlMaster') === 'auto') writeFileSync(socket, 'open');
}
if (command === 'true') process.exit(0);
const answer = spawnSync('/bin/sh', ['-c', command], {
  env: { HOME: join(root, 'peer'), PATH: '/usr/bin:/bin' },
  stdio: 'inherit',
  timeout: 8_000,
});
process.exit(answer.status ?? 1);
