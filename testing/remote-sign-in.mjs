import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createContext } from '../apps/cli/src/core/context.ts';
import { registeredLoginSession } from '../apps/cli/src/hosts/remote.ts';
import { runDashboardAction } from '../apps/cli/src/tui/actions.ts';

const exec = promisify(execFile),
  binary = resolve(process.argv[2]);
const root = await realpath(await mkdtemp('/tmp/dojo-login-'));
const home = join(root, 'controller'),
  peer = join(root, 'peer'),
  tools = join(home, '.local/bin'),
  bin = join(peer, '.local/bin');
const account = 'work',
  host = 'selected.invalid',
  candidate = join(bin, 'dojo'),
  config = join(root, 'ssh-config');
const env = {
  HOME: home,
  PATH: tools + ':/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TEST_ROOT: root,
  DOJO_TMUX_SOCKET: 'dojo-login-' + process.pid,
};
const c = createContext({ env });
const fixture = await readFile(
  new URL('./fixtures/dashboard-provider.py', import.meta.url),
  'utf8',
);
const mode = async (name, strict = 'no') => {
  await writeFile(join(root, 'mode'), name);
  await writeFile(
    config,
    'Host ' +
      host +
      '\n  HostName selected.invalid\n  BatchMode yes\n  StrictHostKeyChecking ' +
      strict +
      '\n  UserKnownHostsFile /dev/null\n  ProxyCommand /usr/bin/false\n',
  );
};
const login = async (success = false) => {
  let controls;
  const messages = [];
  let submitted = false;
  const work = runDashboardAction(
    c,
    { kind: 'login', tool: 'claude', account, host },
    {
      ready(value) {
        controls = value;
        assert.throws(() => controls.send('NEVER-PREAUTH'));
      },
      update(prompt) {
        messages.push(prompt);
        if (!existsSync(join(peer, 'provider-started')))
          assert.ok(
            !prompt.canOpen && !prompt.canPaste && !prompt.deviceCode,
            'Pre-authentication banner escaped',
          );
        if (prompt.canPaste && !submitted) {
          submitted = true;
          controls.send('SYNTHETIC_DOJO_BROWSER_RETURN');
        }
      },
    },
  );
  try {
    await work;
    assert.ok(success);
    assert.ok(submitted);
    return '';
  } catch (error) {
    if (success) throw error;
    return error.message;
  } finally {
    assert.ok(!JSON.stringify(messages).includes('UNTRUSTED_PRIVATE_SENTINEL'));
  }
};
try {
  for (const dir of [tools, bin, join(home, '.dojo'), join(peer, '.dojo/claude/work/config')])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(home, '.dojo/config.toml'),
    'hostFolder="/tmp"\nhosts=["selected.invalid"]\n',
  );
  await writeFile(
    join(peer, '.dojo/config.toml'),
    'hostFolder=' +
      JSON.stringify(join(peer, '.dojo/host')) +
      '\n[[accounts]]\nname="work"\ntool="claude"\nemail="work@example.invalid"\n',
  );
  await copyFile(binary, candidate);
  await chmod(candidate, 0o700);
  await writeFile(
    join(tools, 'ssh'),
    '#!/usr/bin/env python3\n' +
      (await readFile(new URL('./fixtures/login-ssh.py', import.meta.url), 'utf8')),
    { mode: 0o700 },
  );
  for (const tool of ['claude', 'codex'])
    await writeFile(join(bin, tool), '#!/usr/bin/env python3\n' + fixture, { mode: 0o700 });
  await writeFile(join(peer, 'older-claude'), '1');
  await mode('success');
  // The installed ssh binary evaluates a synthetic config with -G only; no connection or key files are opened.
  const legacyArgs = [
    '-o',
    'ConnectTimeout=10',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=yes',
    '-t',
    '--',
    host,
    'test-previous-guided-policy',
  ];
  await assert.rejects(
    exec(join(tools, 'ssh'), legacyArgs, { env, cwd: home }),
    /Host key verification failed/,
  );
  for (const [setting, expected] of [
    ['strict', 'SSH could not verify'],
    ['changed', 'SSH could not verify'],
    ['denied', 'SSH authentication was refused'],
    ['timeout', 'timed out'],
    ['unreachable', 'could not reach'],
    ['closed', 'SSH stopped before'],
    ['no-tty', 'interactive terminal'],
  ]) {
    await mode(setting, setting === 'strict' ? 'yes' : 'no');
    const result = await login();
    assert.ok(result.includes(expected), result);
    assert.ok(result.includes('ssh ' + host), result);
    assert.ok(
      !result.includes('UNTRUSTED_PRIVATE_SENTINEL') && !result.includes('work@example.invalid'),
    );
    assert.ok(!existsSync(join(peer, 'provider-started')));
  }
  await mode('success');
  await rename(candidate, candidate + '.saved');
  assert.match(await login(), /Dojo is missing/);
  await writeFile(candidate, '#!/bin/sh\necho 2.0.0\n', { mode: 0o700 });
  assert.match(await login(), /compatible Dojo/);
  await rename(candidate + '.saved', candidate);
  const peerEnv = { HOME: peer, PATH: '/usr/bin:/bin', DOJO_NO_UPDATE: '1' };
  await assert.rejects(
    exec(candidate, ['login', 'claude', account, '--no-pair'], { env: peerEnv, cwd: peer }),
    /interactive terminal/,
  );
  await rename(join(bin, 'claude'), join(bin, 'claude.saved'));
  assert.match(await login(), /Claude Code was not found/);
  await rename(join(bin, 'claude.saved'), join(bin, 'claude'));
  await writeFile(join(peer, 'unsupported-help'), '1');
  assert.match(await login(), /does not offer auth login/);
  await rm(join(peer, 'unsupported-help'));
  const lock = join(peer, '.dojo/account-changes.lock');
  await writeFile(lock, JSON.stringify({ pid: process.pid, token: 'test', host: hostname() }));
  assert.equal(
    await login(),
    'Another account change is in progress on selected.invalid. Retry after it finishes.',
  );
  await rm(lock);
  await login(true);
  assert.ok(existsSync(join(peer, 'provider-started')));
  // Claude Code 2.1 prints a packed sign-in link.
  await rm(join(peer, 'older-claude'));
  await login(true);
  // A dropped SSH session ends a sign-in, which removes its half-made account and unlocks.
  const session = await registeredLoginSession(c, host, ['add', 'claude']);
  const hangup = new URL('./fixtures/hangup.py', import.meta.url).pathname;
  await exec('python3', [hangup, 'Paste code here if prompted', ...session.argv], {
    env,
    cwd: home,
  });
  for (let wait = 0; existsSync(lock) && wait < 100; wait++) await delay(100);
  assert.ok(!existsSync(lock), 'A dropped sign-in kept the account lock');
  assert.ok(
    !existsSync(join(peer, '.dojo/claude/account-2')),
    'A dropped sign-in left its account',
  );
  const peerConfig = await readFile(join(peer, '.dojo/config.toml'), 'utf8');
  assert.ok(
    !peerConfig.includes('SYNTHETIC_DOJO_BROWSER_RETURN') &&
      !/dojo-login-[0-9a-f-]{36}/i.test(peerConfig),
  );
  console.log(
    'PASS configured OpenSSH policy and BatchMode, strict/changed key refusal, typed transport/peer/TTY/provider errors, pre-auth banner isolation, older optional email hint and confirmed remote sign-in via the compiled CLI.',
  );
  console.log(
    'PASS remote sign-in uses its own SSH connection, accepts packed Claude links, names a host whose account lock is held, and cleans up and unlocks when its SSH session drops.',
  );
} finally {
  if (existsSync(candidate))
    await exec(candidate, ['daemon', 'stop'], {
      env: { HOME: peer, PATH: bin + ':/usr/bin:/bin', DOJO_NO_UPDATE: '1' },
      cwd: peer,
      timeout: 10000,
    }).catch(() => {});
  await rm(root, { recursive: true, force: true });
}
