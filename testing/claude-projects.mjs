import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile),
  binary = resolve(process.argv[2]);
const home = await realpath(await mkdtemp('/tmp/dojo-projects-')),
  config = join(home, '.dojo'),
  bin = join(home, '.local/bin');
const defaultDir = home,
  extra = join(home, "Client's repo"),
  next = join(home, 'next project'),
  alias = join(home, 'linked project');
const profiles = { main: join(home, '.claude'), work: join(config, 'claude/work/config') };
const env = {
  HOME: home,
  PATH: bin + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TEST_ONLY: '1',
  DOJO_TMUX_SOCKET: 'dojo-projects-' + process.pid,
};
const fixture = resolve('testing/fixtures/remote-cli.mjs'),
  q = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
const run = async (...args) =>
  JSON.parse((await exec(binary, ['--json', ...args], { cwd: home, env, timeout: 25_000 })).stdout);
const mutate = (op, name, folder) => run('rc', op, '--account', name, '--yes', '--', folder);
async function rows() {
  const status = await run('status');
  return Object.fromEntries(
    status.accounts.filter((a) => a.tool === 'claude').map((a) => [a.name, a.rcProjects]),
  );
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(fn) {
  const deadline = Date.now() + 12000;
  do {
    const v = await fn();
    if (v) return v;
    await pause(100);
  } while (Date.now() < deadline);
  throw Error('Private project fixture did not settle.');
}
try {
  for (const dir of [bin, defaultDir, next, extra, ...Object.values(profiles)])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  await symlink(extra, alias);
  await writeFile(
    join(bin, 'claude'),
    '#!/bin/sh\nexec ' + q(process.execPath) + ' ' + q(fixture) + ' claude "$@"\n',
    { mode: 0o700 },
  );
  const accounts = Object.keys(profiles)
    .map((n) => '[[accounts]]\ntool="claude"\nname="' + n + '"\nemail="' + n + '@example.invalid"')
    .join('\n');
  await writeFile(
    join(config, 'config.toml'),
    'hostFolder=' + JSON.stringify(defaultDir) + '\n' + accounts + '\n',
  );
  const identity = (n, email = n + '@example.invalid') =>
    writeFile(join(profiles[n], 'fixture-account.json'), JSON.stringify(email ? { email } : {}));
  await identity('main');
  await identity('work');
  for (const file of [join(home, '.claude.json'), join(profiles.work, '.claude.json')])
    await writeFile(
      file,
      JSON.stringify({
        remoteDialogSeen: true,
        projects: { [home]: { hasTrustDialogAccepted: true } },
      }),
    );
  await run('daemon', 'start');
  const original = await until(async () => {
    const s = await rows();
    return s.main?.[0]?.pid && s.work?.[0]?.pid && s;
  });
  const originalMain = original.main[0].pid;
  let workPid = original.work[0].pid;
  // A legacy primary record is adopted only with independent proof of its running cwd.
  const primaryRecord = join(config, 'daemon/children/claude.main.json');
  const legacy = JSON.parse(await readFile(primaryRecord, 'utf8'));
  for (const key of ['projectFolder', 'projectAccount', 'projectDirectory']) delete legacy[key];
  await writeFile(primaryRecord, JSON.stringify(legacy));
  await run('daemon', 'reconcile');
  assert.equal((await rows()).main[0].pid, originalMain);
  const before = await run('rc', 'add', '--account', 'main', '--preview', '--', alias);
  assert.equal(before.folder, extra);
  assert.equal((await rows()).main.length, 1);
  assert.equal(JSON.parse(await readFile(join(home, '.claude.json'))).projects[extra], undefined);
  await mutate('add', 'main', alias);
  let s = await rows(),
    id = s.main.find((p) => p.folder === extra).pid;
  assert.equal(s.main.find((p) => p.primary).pid, originalMain);
  assert.equal(s.work[0].pid, workPid);
  assert.ok(id && id !== originalMain);
  const launched = await until(async () =>
    JSON.parse(
      await readFile(join(profiles.main, 'fixture-rc-' + id + '.json'), 'utf8').catch(() => 'null'),
    ),
  );
  assert.equal(launched.cwd, extra);
  assert.match(launched.prefix, /main-.*[a-f0-9]{8}$/);
  assert.equal(launched.name, launched.prefix);
  const children = join(config, 'daemon/children');
  const extraFile = (await readdir(children)).find((n) =>
    /^claude\.main\.[a-f0-9]{64}\.json$/.test(n),
  );
  assert.ok(extraFile);
  const extraPath = join(children, extraFile),
    validRecord = await readFile(extraPath, 'utf8');
  const ambiguous = JSON.parse(validRecord);
  delete ambiguous.startTicks;
  await writeFile(extraPath, JSON.stringify(ambiguous));
  await run('daemon', 'reconcile');
  const guarded = (await rows()).main.find((p) => p.folder === extra);
  assert.equal(guarded.state, 'unavailable');
  assert.equal(guarded.pid, undefined);
  assert.ok(alive(id));
  assert.equal(await readFile(extraPath, 'utf8'), JSON.stringify(ambiguous));
  const linkTarget = join(home, 'other-record');
  await writeFile(linkTarget, validRecord);
  await rm(extraPath);
  await symlink(linkTarget, extraPath);
  await run('daemon', 'reconcile');
  assert.equal((await rows()).main.find((p) => p.folder === extra).state, 'unavailable');
  assert.equal(await readFile(linkTarget, 'utf8'), validRecord);
  assert.ok(alive(id));
  await rm(extraPath);
  await writeFile(extraPath, validRecord);
  await run('daemon', 'reconcile');
  assert.equal((await rows()).main.find((p) => p.folder === extra).pid, id);

  assert.equal(
    JSON.parse(await readFile(join(home, '.claude.json'))).projects[extra].hasTrustDialogAccepted,
    true,
  );
  assert.equal(
    JSON.parse(await readFile(join(profiles.work, '.claude.json'))).projects[extra],
    undefined,
  );
  await mutate('set-primary', 'work', extra);
  const shared = (await rows()).work[0].pid;
  assert.notEqual(shared, id);
  assert.equal((await rows()).main.find((p) => p.folder === extra).pid, id);
  const sharedRecord = await until(async () =>
    JSON.parse(
      await readFile(join(profiles.work, 'fixture-rc-' + shared + '.json'), 'utf8').catch(
        () => 'null',
      ),
    ),
  );
  assert.equal(sharedRecord.cwd, extra);
  await mutate('set-primary', 'work', defaultDir);
  workPid = (await rows()).work[0].pid;
  await mutate('add', 'main', extra);
  assert.equal((await rows()).main.find((p) => p.folder === extra).pid, id);
  // A renamed alias points somewhere new. Its old preview can never authorize the new root.
  await rm(alias);
  await symlink(next, alias);
  await assert.rejects(
    run(
      'rc',
      'add',
      '--account',
      'main',
      '--yes',
      '--expected-projects',
      before.expectedProjects,
      '--',
      alias,
    ),
  );
  assert.equal(JSON.parse(await readFile(join(home, '.claude.json'))).projects[next], undefined);
  if (process.platform === 'linux') {
    const session = '4c825120-2ec5-4633-b82d-e072fee10e8f';
    const info = await readFile('/proc/' + id + '/stat', 'utf8');
    await mkdir(join(profiles.main, 'sessions'), { recursive: true });
    await writeFile(
      join(profiles.main, 'sessions', id + '.json'),
      JSON.stringify({
        pid: id,
        procStart: info.slice(info.lastIndexOf(')') + 2).split(' ')[19],
        sessionId: session,
        cwd: extra,
        status: 'busy',
      }),
    );
    const listing = await run('session', 'list', '--account', 'main');
    assert.ok(listing.live.some((r) => r.id === session && r.processRole === 'rc-server'));
    await assert.rejects(
      run('session', 'close', session, '--account', 'main'),
      /Remote Control server|Could not verify/,
    );
    assert.ok(alive(id));
  }
  await mutate('set-primary', 'main', extra);
  s = await rows();
  assert.equal(s.main.length, 1);
  assert.equal(s.main[0].pid, id);
  assert.equal(s.main[0].primary, true);
  assert.equal(s.work[0].pid, workPid);
  await until(() => !alive(originalMain));
  await mutate('add', 'main', next);
  const secondary = (await rows()).main.find((p) => p.folder === next).pid;
  const prior = (await run('status')).daemon.pid;
  assert.ok(prior > 1);
  process.kill(prior, 'SIGKILL');
  await until(() =>
    run('status').then(
      (result) => result.daemon === null,
      () => false,
    ),
  );
  await run('daemon', 'start');
  const restored = await until(async () => {
    const list = await rows();
    return list.main?.every((p) => p.pid) && list.main?.length === 2 && list.work?.[0]?.pid && list;
  });
  assert.equal(restored.main.find((p) => p.primary).pid, id);
  assert.equal(restored.main.find((p) => p.folder === next).pid, secondary);
  assert.equal(restored.work[0].pid, workPid);
  await rename(next, next + ' moved');
  await run('daemon', 'reconcile');
  const partial = await rows();
  assert.equal(partial.main.find((p) => p.folder === next).state, 'unavailable');
  assert.equal(partial.main.find((p) => p.folder === extra).pid, id);
  assert.equal(partial.work[0].pid, workPid);
  await mutate('remove', 'main', next);
  s = await rows();
  assert.equal(s.main.length, 1);
  assert.equal(s.main[0].pid, id);
  await until(() => !alive(secondary));
  assert.equal(s.work[0].pid, workPid);
  await assert.rejects(mutate('remove', 'main', extra), /primary/);
  await mutate('add', 'main', next + ' moved');
  const last = (await rows()).main.map((p) => p.pid);
  const priorMain = (await rows()).main.find((p) => p.primary).pid;
  const legacyAgain = JSON.parse(await readFile(primaryRecord, 'utf8'));
  for (const key of ['projectFolder', 'projectAccount', 'projectDirectory'])
    delete legacyAgain[key];
  await writeFile(primaryRecord, JSON.stringify(legacyAgain));
  await run('daemon', 'reconcile');
  const withProof = await rows();
  assert.notEqual(withProof.main.find((p) => p.primary).pid, priorMain);
  assert.equal(withProof.work[0].pid, workPid);
  await until(() => !alive(priorMain));
  await identity('main', null);
  await run('daemon', 'reconcile');
  s = await rows();
  assert.ok(s.main.every((p) => !p.pid));
  assert.equal(s.work[0].pid, workPid);
  await until(() => last.every((pid) => !alive(pid)));
  await run('daemon', 'stop');
  await until(() => !alive(workPid));
  console.log(
    'PASS compiled per-account Claude project consent, isolated cwd/profile/name, idempotence, selected handoff/removal, crash adoption, RC close protection and scoped stop.',
  );
} finally {
  try {
    await run('daemon', 'stop');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
