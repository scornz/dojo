import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocketServer } from 'ws-node';
import { accountEnv } from '../apps/cli/src/accounts/config.ts';
import { createContext } from '../apps/cli/src/core/context.ts';
import { enableCodex } from '../apps/cli/src/daemon/providers.ts';
import { nativeCodexSocket } from '../apps/cli/src/daemon/codex-socket.ts';

const home = await mkdtemp('/tmp/d-relay-'),
  account = { tool: 'codex', name: 'main', email: 'relay@example.invalid' };
const context = createContext({
  env: { HOME: home, DOJO_NO_UPDATE: '1', CODEX_SQLITE_HOME: join(home, 'alternate') },
});
const named = accountEnv(context, { ...account, name: 'work' }),
  main = accountEnv(context, account);
assert.equal(named.CODEX_SQLITE_HOME, undefined);
assert.equal(main.CODEX_SQLITE_HOME, join(home, 'alternate'));
assert.notEqual(named.CODEX_HOME, main.CODEX_HOME);
await mkdir(join(home, '.codex', 'app-server-control'), { recursive: true, mode: 0o700 });
const server = createServer(),
  wss = new WebSocketServer({ server });
const config = join(home, '.codex'),
  owner = { pid: process.pid, uid: process.getuid(), bootId: 'fixture', startTicks: '1' };
let status = 'disabled',
  accepted = 'connecting',
  failure,
  policy = null,
  requests = [],
  secondRead;
wss.on('connection', (peer) => {
  let enabledHere = false;
  peer.on('message', (raw) => {
    const { id, method, params } = JSON.parse(raw);
    if (method === 'initialized') return;
    requests.push(method);
    let result;
    if (method === 'initialize') {
      assert.equal(params.capabilities.experimentalApi, true);
      result = { userAgent: 'dojo/0.144.3', codexHome: config };
    } else if (method === 'account/read')
      result = { account: { type: 'chatgpt', email: account.email } };
    else if (method === 'remoteControl/status/read') {
      if (enabledHere && secondRead === 'fail') {
        peer.close();
        return;
      }
      const report = enabledHere && secondRead === 'stale' ? 'disabled' : status;
      result = {
        status: report,
        environmentId: report === 'connected' ? 'fixture-environment' : null,
      };
    } else if (method === 'remoteControl/enable') {
      assert.equal(params.ephemeral, true);
      enabledHere = true;
      if (failure) {
        peer.send(JSON.stringify({ id, error: { code: -32600, message: failure } }));
        return;
      }
      status = accepted;
      result = { status, environmentId: status === 'connected' ? 'fixture-environment' : null };
    } else if (method === 'configRequirements/read')
      result = { requirements: policy === null ? null : { allowRemoteControl: policy } };
    else throw Error('Unexpected fixture method: ' + method);
    peer.send(JSON.stringify({ id, result }));
  });
});
try {
  server.listen(nativeCodexSocket(context, account));
  await once(server, 'listening');
  for (const [delivered, followup] of [
    ['connecting', 'fail'],
    ['connected', 'stale'],
  ]) {
    status = 'disabled';
    accepted = delivered;
    secondRead = followup;
    requests = [];
    const got = await enableCodex(context, account, owner, true);
    assert.equal(got.relay, delivered);
    assert.equal(requests.filter((x) => x === 'remoteControl/status/read').length, 1);
    assert.equal(requests.filter((x) => x === 'remoteControl/enable').length, 1);
  }
  requests = [];
  status = 'connected';
  assert.equal((await enableCodex(context, account, owner)).relay, 'connected');
  assert.ok(!requests.includes('remoteControl/enable'));
  status = 'disabled';
  requests = [];
  assert.equal((await enableCodex(context, account, undefined)).relay, 'disabled');
  assert.ok(!requests.includes('remoteControl/enable'));
  status = 'errored';
  requests = [];
  const errored = await enableCodex(context, account, owner);
  assert.equal(errored.relayIssue.reason, 'reported_error');
  assert.ok(!requests.includes('remoteControl/enable'));
  status = 'disabled';
  failure = 'provider-specific internal text';
  policy = false;
  const denied = await enableCodex(context, account, owner, true);
  assert.deepEqual(denied.relayIssue, {
    operation: 'enable',
    reason: 'rejected',
    code: -32600,
    managedPolicyBlocksRelay: true,
  });
  assert.ok(!denied.message.includes(failure));
  requests = [];
  assert.deepEqual(await enableCodex(context, account, owner), denied);
  assert.ok(
    !requests.includes('remoteControl/enable') && !requests.includes('configRequirements/read'),
  );
  policy = true;
  const unknown = await enableCodex(context, account, owner, true);
  assert.equal(unknown.relayIssue.reason, 'rejected');
  assert.equal(unknown.relayIssue.managedPolicyBlocksRelay, undefined);
  failure = 'remote control requires ChatGPT authentication; API key auth is not supported';
  const auth = await enableCodex(context, account, owner, true);
  assert.equal(auth.relayIssue.reason, 'api_key_auth');
  status = 'connected';
  requests = [];
  assert.equal((await enableCodex(context, account, owner)).relay, 'connected');
  assert.ok(!requests.includes('remoteControl/enable'));
  console.log(
    'PASS native relay enable response wins over a failing or stale follow-up; transient ownership, policy evidence, cooldown, recovery and named SQLite scope',
  );
} finally {
  for (const peer of wss.clients) peer.terminate();
  wss.close();
  await new Promise((done) => server.close(done));
  await rm(home, { recursive: true, force: true });
}
