// dojo tracks a default account once it sees it signed in, or once the user signs in or adds an
// account for that tool with dojo. Until then, and after the user removes it, dojo shows no
// warnings and starts no server for it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { promisify } from 'node:util';
import { inTerminal } from './email-accounts.mjs';

const exec = promisify(execFile);
const native = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";

async function machine(name) {
  const home = await realpath(
    await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dojo-' + name + '-')),
  );
  const commands = join(home, '.local', 'bin');
  const env = {
    HOME: home,
    PATH: commands + ':/usr/bin:/bin',
    DOJO_NO_UPDATE: '1',
    DOJO_TEST_ONLY: '1',
    DOJO_TMUX_SOCKET: 'dojo-' + name + '-' + process.pid,
    USER: 'dojo-fixture',
  };
  const text = async (...args) => (await exec(native, args, { env, timeout: 30_000 })).stdout;
  const run = async (...args) => JSON.parse(await text('--json', ...args));
  const profile = (tool) => join(home, '.' + tool);
  const m = {
    home,
    env,
    text,
    run,
    async install(tool, script = resolve('testing/fixtures/remote-cli.mjs')) {
      await mkdir(commands, { recursive: true });
      const args = tool === 'security' ? '' : ' ' + tool;
      await writeFile(
        join(commands, tool),
        `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)}${args} "$@"\n`,
        { mode: 0o755 },
      );
    },
    // Codex keeps its login in auth.json.
    login: (tool) => join(profile(tool), tool === 'codex' ? 'auth.json' : 'fixture-account.json'),
    async signIn(tool) {
      await mkdir(profile(tool), { recursive: true });
      const account = { email: tool + '-main@example.invalid' };
      await writeFile(
        m.login(tool),
        JSON.stringify(tool === 'codex' ? { fixtureAccount: account } : account),
      );
      if (tool === 'claude')
        await writeFile(
          join(home, '.claude.json'),
          JSON.stringify({
            remoteDialogSeen: true,
            projects: { [home]: { hasTrustDialogAccepted: true } },
          }),
        );
    },
    async signOut(tool) {
      await rm(m.login(tool));
      await rm(join(profile(tool), 'fixture-account.json'), { force: true });
    },
    // Signs in a new account with dojo add.
    async add(tool, email) {
      await writeFile(join(home, 'fixture-next-login.json'), JSON.stringify({ email }));
      const added = await inTerminal(native, env, ['add', tool, '--no-pair']);
      await rm(join(home, 'fixture-next-login.json'));
      assert.equal(added.code, 0, added.out);
    },
    // dojo names the default account it does not track, and how to track it.
    async untracked(tool) {
      const Tool = tool[0].toUpperCase() + tool.slice(1);
      await assert.rejects(text('exec', 'main', '--tool', tool, '--', 'true'), (error) => {
        assert.equal(
          error.stderr.trim(),
          `dojo: Dojo does not track the default ${Tool} account on this machine. Run dojo login ${tool} to track it.`,
        );
        return true;
      });
    },
    // The default account's entry in config.toml.
    async registered(tool) {
      const config = await readFile(join(home, '.dojo', 'config.toml'), 'utf8');
      const entry = config
        .split('[[accounts]]')
        .find((part) => part.includes(`tool = "${tool}"`) && part.includes('name = "main"'));
      return entry?.match(/registered = (true|false)/)?.[1];
    },
    // What dojo reports and runs for a tool once the daemon has rechecked its accounts.
    async shown(tool) {
      const status = await run('daemon', 'reconcile');
      const children = join(home, '.dojo', 'daemon', 'children');
      return {
        rows: status.accounts.filter((a) => a.tool === tool),
        table: (await text('status')).split('\n').slice(1).join('\n'),
        gaps: (await run('session', 'list')).unavailable.filter((u) => u.tool === tool),
        servers: existsSync(children)
          ? (await readdir(children)).filter((f) => f.startsWith(tool + '.'))
          : [],
      };
    },
    async silent(tool) {
      const shown = await m.shown(tool);
      assert.deepEqual(shown.rows, []);
      assert.doesNotMatch(shown.table, new RegExp(tool, 'i'));
      assert.deepEqual(shown.gaps, []);
      assert.deepEqual(shown.servers, []);
      assert.equal(
        (await run('status')).accounts.some((a) => a.tool === tool),
        false,
      );
    },
    async wait(check) {
      const deadline = Date.now() + 25_000;
      let status;
      while (Date.now() < deadline) {
        status = await run('status');
        if (check(status)) return status;
        await pause(150);
      }
      throw new Error('Timed out waiting for status: ' + JSON.stringify(status));
    },
    async close() {
      await exec(native, ['daemon', 'stop', '--json'], { env, timeout: 30_000 }).catch(() => {});
      await rm(home, { recursive: true, force: true });
    },
  };
  // Keeps the real macOS Keychain out of reach.
  await m.install('security', resolve('testing/fixtures/security.mjs'));
  return m;
}

// The default account's row. Rows follow the order the daemon first saw each account.
const main = (shown) => shown.rows.find((r) => r.name === 'main');
const running = (tool) => (s) =>
  s.accounts.some((a) => a.tool === tool && a.name === 'main' && a.server.state === 'running');

// Claude is signed in. Codex is installed but never signed in.
const a = await machine('claude');
try {
  await a.install('claude');
  await a.install('codex');
  await a.signIn('claude');
  // Codex would answer signed in if asked, but has no auth.json, so dojo does not ask.
  await mkdir(join(a.home, '.codex'));
  await writeFile(
    join(a.home, '.codex', 'fixture-account.json'),
    JSON.stringify({ email: 'codex-main@example.invalid' }),
  );
  await a.run('daemon', 'start');
  await a.wait(running('claude'));
  await a.silent('codex');
  assert.equal(await a.registered('claude'), 'true');
  assert.equal(await a.registered('codex'), undefined);
  await a.untracked('codex');
  console.log('PASS a Codex login never signed in shows no warnings and starts no server');

  await a.signIn('codex');
  const seen = await a.shown('codex');
  assert.equal(main(seen)?.server.state, 'running');
  assert.deepEqual(seen.servers, ['codex.main.json']);
  assert.equal(await a.registered('codex'), 'true');
  console.log('PASS dojo tracks a default login once it sees it signed in');

  await a.signOut('codex');
  const out = await a.shown('codex');
  assert.equal(main(out)?.server.state, 'signed_out');
  assert.match(out.table, /^! The default account is signed out\. Run dojo login codex\.$/m);
  console.log('PASS a tracked default login that signs out shows a warning');

  await a.signIn('codex');
  assert.equal(main(await a.shown('codex'))?.server.state, 'running');
  assert.match(await a.text('remove', 'codex', 'main'), /Codex stays signed in\./);
  assert.ok(existsSync(a.login('codex')));
  assert.equal(await a.registered('codex'), 'false');
  await a.silent('codex');
  await a.run('daemon', 'stop');
  await a.run('daemon', 'start');
  await a.wait(running('claude'));
  await a.silent('codex');
  console.log('PASS removing a signed-in default login silences it, also after a daemon restart');

  await a.add('codex', 'codex-work@example.invalid');
  const work = await a.shown('codex');
  assert.deepEqual(
    work.rows.map((r) => [r.name, r.email]),
    [['account-2', 'codex-work@example.invalid']],
  );
  assert.doesNotMatch(work.table, /signed out|^! /m);
  assert.equal(await a.registered('codex'), 'false');
  await a.untracked('codex');
  console.log('PASS dojo add leaves a removed default login removed');

  const login = await inTerminal(native, a.env, ['login', 'codex', '--no-pair']);
  assert.equal(login.code, 0, login.out);
  assert.equal(await a.registered('codex'), 'true');
  assert.equal(main(await a.shown('codex'))?.server.state, 'running');
  console.log('PASS dojo login tracks a removed default login again');
} finally {
  await a.close();
}

// Codex is signed in. The Claude CLI is not installed.
const b = await machine('codex');
try {
  await b.install('codex');
  await b.signIn('codex');
  await b.run('daemon', 'start');
  await b.wait(running('codex'));
  await b.silent('claude');
  console.log('PASS a missing Claude CLI shows no warnings and starts no Remote Control');

  await b.install('claude');
  await b.add('claude', 'claude-work@example.invalid');
  const shown = await b.shown('claude');
  assert.deepEqual(
    shown.rows.map((r) => [r.name, r.email]),
    [['account-2', 'claude-work@example.invalid']],
  );
  assert.doesNotMatch(shown.table, /signed out|^! /m);
  assert.equal(await b.registered('claude'), undefined);
  await b.untracked('claude');
  console.log('PASS dojo add leaves a default login it has not seen untracked and silent');
} finally {
  await b.close();
}
