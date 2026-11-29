#!/usr/bin/env node
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.env.DOJO_PREVIEW_FIXTURE,
  home = process.env.HOME;
assert.ok(root && (home === join(root, 'local') || home === join(root, 'peer')));
const tool = basename(process.argv[1]),
  args = process.argv.slice(2);
const log = (event) => appendFileSync(join(root, 'events'), event + '\n');
function run(cmd, args, env = process.env) {
  const r = spawnSync(cmd, args, { env, stdio: 'inherit', timeout: 25_000 });
  process.exit(r.status ?? 1);
}
const record = join(home, '.dojo/daemon/pid.json');
const pid = () => (existsSync(record) ? JSON.parse(readFileSync(record, 'utf8')).pid : 0);
if (tool === 'ssh') {
  const i = args.indexOf('--');
  assert.ok(i >= 0 && args[i + 1] === 'peer' && args.length === i + 3);
  run('/bin/sh', ['-c', args[i + 2]], {
    ...process.env,
    HOME: join(root, 'peer'),
    PATH: [join(root, 'tools'), dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
  });
} else if (tool === 'scp') {
  const i = args.indexOf('--');
  assert.ok(i >= 0 && args.length === i + 3);
  const dest = /^peer:(\.local\/bin\/\.dojo-remote\.[A-Za-z0-9]+\/dojo)$/.exec(args[i + 2]);
  assert.ok(dest);
  log('copy');
  copyFileSync(args[i + 1], join(root, 'peer', dest[1]));
} else if (['gh', 'curl', 'bun', 'pnpm'].includes(tool)) {
  log('unexpected ' + tool);
  process.exit(99);
} else if (tool === 'claude' || tool === 'codex') process.exit(1);
else if (tool === 'loginctl') assert.deepEqual(args, ['enable-linger']);
else if (tool === 'systemctl') {
  assert.equal(args[0], '--user');
  if (args.includes('--property=MainPID')) console.log(pid());
  else if (args.includes('--property=Version')) console.log('fixture');
  else if (args.includes('is-active')) process.exit(pid() ? 0 : 3);
  else if (args.includes('enable')) run(join(home, '.local/bin/dojo'), ['daemon', 'ensure']);
  else assert.ok(args.includes('daemon-reload') || args.includes('disable'));
} else if (tool === 'launchctl') {
  if (args[0] === 'print') {
    if (!pid()) process.exit(3);
    console.log('pid = ' + pid());
  } else if (args[0] === 'bootstrap') run(join(home, '.local/bin/dojo'), ['daemon', 'ensure']);
  else assert.ok(['enable', 'disable', 'bootout'].includes(args[0]));
} else throw new Error('Unexpected fixture tool.');
