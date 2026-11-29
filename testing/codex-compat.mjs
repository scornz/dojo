import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

export async function verifyCodexCompatibility({ native, home, env, run, wait, live }) {
  const dir = join(home, '.codex'),
    flags = ['fixture-old-server', 'fixture-missing-standalone', 'fixture-relay-refused'];
  const account = (s) => s.accounts.find((a) => a.tool === 'codex' && a.name === 'main');
  await run('daemon', 'stop');
  for (const flag of flags) await writeFile(join(dir, flag), '');
  let pid;
  try {
    await run('daemon', 'start');
    const status = await wait(
      (s) =>
        account(s)?.server.relay === 'unavailable' && account(s)?.usage && account(s)?.sessionIssue,
    );
    const row = account(status);
    pid = row.server.pid;
    assert.equal(row.auth, 'signed_in');
    assert.equal(row.server.state, 'running');
    assert.ok(pid);
    assert.equal(row.server.providerVersion, '0.144.3');
    assert.equal(row.usage.sevenDay.percent, 27);
    assert.equal(row.sessions, undefined);
    assert.equal(row.server.relayIssue.code, -32600);
    assert.match(row.sessionIssue, /0\.144\.3.*0\.168\.0/);
    const record = JSON.parse(
      await readFile(join(home, '.dojo/daemon/children/codex.main.json'), 'utf8'),
    );
    assert.equal(record.codexTransport, 'direct');
    assert.equal(record.pid, pid);
    assert.ok(!existsSync(join(dir, 'app-server-daemon/app-server.pid')));
    const list = await run('session', 'list', '--account', 'main');
    assert.match(list.unavailable.find((a) => a.tool === 'codex').reason, /0\.144\.3.*0\.168\.0/);
    assert.ok(!existsSync(join(dir, 'fixture-unsafe-legacy-list')));
    assert.equal(account(await run('daemon', 'reconcile')).server.pid, pid);
    if (process.platform === 'linux') {
      const command = "exec '" + native.replaceAll("'", "'\\''") + "' login codex";
      const result = await promisify(execFile)('script', ['-qefc', command, '/dev/null'], {
        env: { ...env, SHELL: '/bin/sh' },
        timeout: 20000,
      });
      assert.match(result.stdout, /Codex codex-main@example\.invalid · default is signed in\./);
      assert.match(result.stdout, /Optional device pairing skipped/);
    }
  } finally {
    await run('daemon', 'stop');
    await Promise.all(flags.map((f) => rm(join(dir, f), { force: true })));
  }
  assert.equal(await live(pid), false);
  await run('daemon', 'start');
  const normal = account(await wait((s) => account(s)?.server.pid));
  const replaced = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', 'app-server'], {
    env,
    stdio: 'ignore',
  });
  const nativeRecord = join(dir, 'app-server-daemon', 'app-server.pid'),
    stopCalled = join(dir, 'fixture-native-stop');
  try {
    const stamp = (
      await promisify(execFile)('ps', ['-p', String(replaced.pid), '-o', 'lstart='], {
        env,
        timeout: 3000,
      })
    ).stdout.trim();
    await writeFile(nativeRecord, JSON.stringify({ pid: replaced.pid, processStartTime: stamp }));
    await rm(stopCalled, { force: true });
    await run('daemon', 'stop');
    assert.equal(await live(normal.server.pid), false);
    assert.equal(await live(replaced.pid), true);
    assert.ok(!existsSync(stopCalled));
    assert.ok(!existsSync(join(dir, 'fixture-disabled')));
  } finally {
    replaced.kill('SIGTERM');
    await rm(nativeRecord, { force: true });
  }
  console.log('PASS rotated native PID record never disables or stops the replacement process');
  console.log(
    'PASS legacy Codex uses one owned private Unix server, preserves verified usage after relay refusal, skips optional pairing and never sends an unscoped thread request',
  );
}
