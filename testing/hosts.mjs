import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  access,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const native = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const version = JSON.parse(await readFile('apps/cli/package.json', 'utf8')).version;
const root = await mkdtemp(join(tmpdir(), 'dojo-host-test-'));
const home = join(root, 'home');
const tools = join(root, 'tools');
const releases = join(root, 'release');
const peers = join(root, 'peers');
const env = {
  HOME: home,
  LANG: 'en_US.UTF-8',
  PATH: tools + ':' + process.env.PATH,
  DOJO_NO_UPDATE: '1',
  DOJO_HOST_FIXTURE: root,
  DOJO_HOST_NATIVE: native,
  DOJO_RELEASE_REPOSITORY: 'fixture/dojo',
};
const run = (...args) => exec(native, args, { env, timeout: 15000 });
const json = async (...args) => JSON.parse((await run('--json', ...args)).stdout);
const installed = (host) => join(peers, host, '.local', 'bin', 'dojo');
const stamps = async () => (await readFile(join(root, 'events'), 'utf8')).trimEnd().split('\n');
const countCopies = async (host) =>
  (await stamps()).filter((line) => line === 'scp ' + host).length;
const noStage = async (host) =>
  assert.ok(
    (await readdir(join(peers, host, '.local', 'bin'))).every(
      (name) => !name.startsWith('.dojo-remote.'),
    ),
  );

try {
  for (const dir of [home, tools, releases, peers]) await mkdir(dir);
  const command = join(tools, 'fixture-transport.mjs');
  await copyFile('testing/fixtures/host-transport.mjs', command);
  await chmod(command, 0o700);
  for (const kind of ['ssh', 'scp', 'gh', 'curl']) await symlink(command, join(tools, kind));
  for (const host of ['fresh', 'peer', 'missing', 'pinned', 'damaged', 'cancel', 'commands'])
    await mkdir(join(peers, host));
  const artifact = Buffer.from(
    '#!/bin/sh\nset -eu\ncase "$*" in\n' +
      `  version) printf '%s\\n' '${version}' ;;\n` +
      `  "--json version") echo '${JSON.stringify({ product: 'dojo', version })}' ;;\n` +
      '  bootstrap-install)\n' +
      '    [ ! -f "$HOME/pin" ] || exit 0\n' +
      '    cp "$0" "$HOME/.local/bin/dojo"\n' +
      '    chmod 700 "$HOME/.local/bin/dojo" ;;\n' +
      '  "daemon install") : ;;\n' +
      '  "--json status") cat "$HOME/status.json" ;;\n' +
      '  *) exit 3 ;;\nesac\n',
  );
  const assets = {};
  for (const platform of ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']) {
    const name = 'dojo-' + platform;
    await writeFile(join(releases, name), artifact);
    assets[platform] = {
      name,
      size: artifact.length,
      sha256: createHash('sha256').update(artifact).digest('hex'),
    };
  }
  await writeFile(
    join(releases, 'manifest.json'),
    JSON.stringify({
      schema: 1,
      product: 'dojo',
      stage: 'stable',
      version,
      published_at: '2026-11-27T00:00:00Z',
      assets,
    }),
  );
  const seedVersion = async (host, source) => {
    const path = installed(host);
    await mkdir(join(peers, host, '.local', 'bin'), { recursive: true });
    await writeFile(path, source, { mode: 0o700 });
  };
  for (const host of ['peer', 'missing']) await seedVersion(host, artifact);
  await seedVersion(
    'pinned',
    `#!/bin/sh\nif [ "$*" = "--json version" ]; then echo '{"product":"dojo","version":"0.0.1"}'; else echo 0.0.1; fi\n`,
  );
  await writeFile(join(peers, 'pinned', 'pin'), 'fixture');

  const help = (await run('--help')).stdout;
  assert.match(help, /\bhost\b/);
  assert.match(help, /^\s{2}add\b/m);
  assert.match(help, /^\s{2}login\b/m);
  await assert.rejects(run('host', 'add', '--', '-oProxyCommand=unsafe'), /configured SSH alias/);
  assert.deepEqual(await json('host', 'add', 'fresh'), { host: 'fresh' });
  assert.deepEqual(await readFile(installed('fresh')), artifact);
  await run('host', 'add', 'fresh');
  assert.equal(await countCopies('fresh'), 1);
  await noStage('fresh');
  await assert.rejects(
    run('host', 'add', 'pinned', '--install'),
    /still reports an older or unavailable version/,
  );
  await assert.rejects(
    run('host', 'add', 'damaged', '--install'),
    /could not verify and install its binary/,
  );
  await noStage('pinned');
  await noStage('damaged');
  console.log(
    'PASS compiled host add verifies local and staged assets, is idempotent, and rejects corrupted or pinned-old installs',
  );

  for (const host of ['peer', 'missing']) await run('host', 'add', host, '--install');
  await writeFile(join(peers, 'missing', 'unavailable'), 'fixture');
  const known = 'reader@example.invalid';
  const snapshot = (host, observation, percent, state) => ({
    schema: 1,
    host,
    daemon: { pid: 23, version, product: 'dojo' },
    updatedAt: observation,
    accounts: [
      {
        tool: 'codex',
        name: 'reader',
        email: host === 'fresh' ? known.toUpperCase() : known,
        server: { state },
        usage: {
          source: 'codex-app-server',
          observedAt: observation,
          fiveHour: { percent, resetsAt: null },
          sevenDay: null,
        },
        sessions: { live: 1, waiting: 1 },
      },
      { tool: 'claude', name: 'unknown', server: { state: 'signed_out' } },
    ],
  });
  const fresh = snapshot('fresh', new Date(Date.now() - 2000).toISOString(), 25, 'running');
  const peer = snapshot('peer', new Date().toISOString(), 67, 'unavailable');
  for (const [host, data] of [
    ['fresh', fresh],
    ['peer', peer],
  ])
    await writeFile(join(peers, host, 'status.json'), JSON.stringify(data));
  const ordinary = await json('status');
  assert.equal(ordinary.schema, 1);
  assert.ok(!Object.hasOwn(ordinary, 'hosts'));
  const report = await json('status', '--all');
  assert.equal(report.hosts.length, 4);
  assert.ok(report.hosts.some((entry) => entry.host === 'missing' && entry.error));
  assert.equal(report.accounts.filter((account) => account.name === 'unknown').length, 2);
  const merged = report.accounts.find((account) => account.name === 'reader');
  assert.deepEqual(merged.usage, peer.accounts[0].usage);
  assert.equal(merged.servers.length, 2);
  const screen = (await run('status', '--all')).stdout;
  assert.match(screen, /67%/);
  assert.match(screen, /App server/);
  assert.match(screen, /Sessions/);
  assert.match(screen, /2 live · 2 waiting/);
  assert.deepEqual(merged.sessions, { live: 2, waiting: 2 });
  assert.match(screen, /dojo login claude unknown --host fresh/);
  assert.deepEqual(
    report.hosts.find((entry) => entry.host === 'fresh').status.accounts[0].sessions,
    { live: 1, waiting: 1 },
  );
  const weekly = structuredClone(peer);
  weekly.accounts[0].usage = {
    source: 'codex-app-server',
    observedAt: new Date().toISOString(),
    fiveHour: null,
    sevenDay: { percent: 100, resetsAt: null },
    workspaceCredits: { unit: 'credits', hasCredits: true, unlimited: false, balance: null },
    individualCreditLimit: {
      unit: 'credits',
      period: 'monthly',
      used: '7237.752271056175',
      limit: '20000',
      remainingPercent: 64,
      resetsAt: new Date(Date.now() + 3600_000).toISOString(),
    },
  };
  await writeFile(join(peers, 'peer', 'status.json'), JSON.stringify(weekly));
  const weeklyText = (await run('status', '--all')).stdout;
  assert.match(weeklyText, /7d used/);
  assert.match(weeklyText, /reader@example\.invalid +100%/i);
  assert.doesNotMatch(weeklyText, /5h used|balance unreported|weekly reported/);
  assert.match(weeklyText, /^  reader@example\.invalid · Workspace credits · Available$/im);
  assert.doesNotMatch(weeklyText, / on peer/);
  assert.match(weeklyText, /7,237\.75 used \/ 20,000 limit · 64% remaining/);
  assert.match(weeklyText, /Monthly credit reset/);
  const weeklyJson = (await json('status', '--all')).accounts.find(
    (entry) => entry.name === 'reader',
  );
  assert.equal(weeklyJson.usage.fiveHour, null);
  assert.equal(weeklyJson.usage.sevenDay.percent, 100);
  assert.equal(weeklyJson.usage.individualCreditLimit.used, '7237.752271056175');

  delete peer.accounts[0].sessions;
  peer.accounts[0].server = {
    state: 'running',
    relay: 'unavailable',
    relayIssue: { operation: 'enable', reason: 'state_database', code: -32600 },
  };
  peer.accounts[0].sessionIssue = 'This Codex version cannot verify an account-only thread list.';
  await writeFile(join(peers, 'peer', 'status.json'), JSON.stringify(peer));
  const partial = (await json('status', '--all')).accounts.find((a) => a.name === 'reader');
  const partialText = (await run('status', '--all')).stdout;
  assert.match(
    partialText,
    /peer · reader@example\.invalid · Relay · Unavailable · Enable \(-32600\).*state database/,
  );
  assert.match(partialText, /peer · reader@example\.invalid · Sessions · This Codex version/);
  assert.doesNotMatch(partialText, /fresh · reader@example\.invalid · (Relay|Sessions) ·/i);
  assert.equal(
    partial.servers.find((s) => s.host === 'peer').server.relayIssue.reason,
    'state_database',
  );
  assert.equal(partial.sessions, undefined);
  assert.deepEqual(partial.servers.find((s) => s.host === 'fresh').sessions, {
    live: 1,
    waiting: 1,
  });
  console.log(
    'PASS all-host status sums verified session counts and preserves unknown totals for older or unavailable readings',
  );
  const before = await stamps();
  await run('host', 'remove', 'peer');
  assert.deepEqual(await stamps(), before);
  assert.deepEqual(await readFile(installed('peer')), artifact);
  console.log(
    'PASS compiled status preserves local JSON, displays newest usage across available hosts, accepts additive fields, and removes hosts locally',
  );

  const beforeInvalid = await stamps();
  await assert.rejects(run('remove', 'claude', 'unknown', '--host', 'commands'), /unknown option/);
  await assert.rejects(run('add', 'claude', 'extra', '--host', 'commands'), /too many arguments/);
  assert.deepEqual(await stamps(), beforeInvalid);
  await seedVersion(
    'commands',
    [
      '#!/bin/sh',
      'if [ "$*" = "daemon install" ]; then exit 0; fi',
      'exec "$DOJO_HOST_NATIVE" "$@"',
      '',
    ].join('\n'),
  );
  await assert.rejects(
    run('--json', 'login', 'claude', 'absent', '--host', 'commands'),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /No Claude account matches absent\./);
      return true;
    },
  );
  const remoteHome = join(peers, 'commands');
  await mkdir(join(remoteHome, '.dojo'), { recursive: true });
  await symlink(remoteHome, join(remoteHome, '.dojo', 'claude'));
  await assert.rejects(run('add', 'claude', '--host', 'commands'), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /private account directory/);
    return true;
  });
  assert.equal((await stamps()).filter((line) => line === 'tty commands').length, 2);
  assert.ok((await readFile(join(home, '.dojo/config.toml'), 'utf8')).includes('commands'));
  await assert.rejects(access(join(home, '.dojo', 'claude')));
  console.log(
    'PASS compiled add/login reach the real peer CLI using SSH TTY, preserve exit status, and keep local profiles untouched',
  );

  const child = spawn(native, ['host', 'add', 'cancel', '--install'], { env, stdio: 'ignore' });
  const complete = once(child, 'close');
  try {
    const deadline = Date.now() + 6_000;
    while (true) {
      if (
        await access(join(root, 'copy-in-progress')).then(
          () => true,
          () => false,
        )
      )
        break;
      if (Date.now() >= deadline || child.exitCode !== null)
        throw Error('Fixture upload never started');
      await delay(50);
    }
    child.kill('SIGINT');
    const [code] = await complete;
    assert.equal(code, 130);
    await noStage('cancel');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await complete;
  }
  console.log('PASS canceled compiled host add cleans the owned remote staging path');
} finally {
  await rm(root, { recursive: true, force: true });
}
