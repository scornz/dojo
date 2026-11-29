import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Runs dojo in a terminal. Each [y/N] question gets the next answer, or "n".
export async function inTerminal(native, env, args, answers = []) {
  try {
    const { stdout } = await exec(
      'python3',
      [resolve('testing/fixtures/tty.py'), native, ...args],
      {
        env: { ...env, DOJO_TTY_ANSWERS: answers.join(',') },
        timeout: 60_000,
      },
    );
    return { code: 0, out: stdout };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, out: error.stdout };
  }
}

// Accounts are named by email. Runs against testing/daemon.mjs's home, where claude main and
// work (an account from before email-first ids) are signed in.
export async function verifyEmailAccounts({ home, config, run, native, env }) {
  const terminal = (args, answers) => inTerminal(native, env, args, answers);
  const plain = (args) => exec(native, args, { env, timeout: 30_000 });
  const fail = (args, pattern) =>
    assert.rejects(plain(args), (error) => {
      assert.match(error.stderr, pattern);
      return true;
    });
  const next = (email) =>
    writeFile(join(home, 'fixture-next-login.json'), JSON.stringify({ email }));
  const claude = async () => (await run('status')).accounts.filter((a) => a.tool === 'claude');
  // The email a profile is serving, or its state when it serves none.
  const serving = async (name) => {
    const row = (await run('daemon', 'reconcile')).accounts.find(
      (a) => a.tool === 'claude' && a.name === name,
    );
    return row.auth === 'signed_in' ? row.email : row.server.state;
  };

  for (const command of ['add', 'login'])
    for (const args of [[command], [command, 'gemini']])
      await fail(
        args,
        new RegExp(`Name the tool: dojo ${command} claude or dojo ${command} codex\\.`),
      );
  console.log('PASS add and login without a known tool ask for one');

  const listed = async (query) => (await run('rc', 'list', '--account', query)).account;
  assert.deepEqual(
    (await claude()).map((a) => [a.name, a.email]),
    [
      ['main', 'claude-main@example.invalid'],
      ['work', 'claude-work@example.invalid'],
    ],
  );
  const table = (await plain(['status'])).stdout;
  assert.match(table, /^claude-main@example\.invalid · default /m);
  assert.match(table, /^claude-work@example\.invalid /m);
  assert.doesNotMatch(table, /^work /m);
  assert.equal(await listed('CLAUDE-WORK@example.INVALID'), 'work');
  assert.equal(await listed('work@'), 'work');
  assert.equal(await listed('claude-main'), 'main');
  assert.equal(await listed('main'), 'main');
  assert.equal(await listed('default'), 'main');
  assert.equal(await listed('work'), 'work');
  await fail(
    ['rc', 'list', '--account', 'claude-'],
    /claude- matches more than one Claude account: claude-main@example\.invalid · default, claude-work@example\.invalid\./,
  );
  await fail(['rc', 'list', '--account', 'nobody'], /No Claude account matches nobody\./);
  await fail(
    ['open', 'main', 'terminal'],
    /main matches a Claude and a Codex account\. Add --tool claude or --tool codex\./,
  );
  console.log(
    'PASS existing accounts keep their folders, show by email and resolve by email, part, main or default',
  );

  await next('new@example.invalid');
  let result = await terminal(['add', 'claude']);
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /Added Claude account new@example\.invalid\./);
  assert.match(result.out, /Run dojo rc enable --account new@example\.invalid to turn it on\./);
  assert.equal((await claude()).find((a) => a.email === 'new@example.invalid').name, 'account-2');
  assert.equal(await serving('account-2'), 'new@example.invalid');
  const third = join(config, 'claude', 'account-3');
  await next('claude-work@example.invalid');
  result = await terminal(['add', 'claude']);
  assert.equal(result.code, 1);
  assert.match(
    result.out,
    /claude-work@example\.invalid is already on this machine\. To sign it in again, run dojo login claude claude-work@example\.invalid\./,
  );
  assert.equal(existsSync(third), false);
  await rm(join(home, 'fixture-next-login.json'));
  result = await terminal(['add', 'claude']);
  assert.equal(result.code, 1);
  assert.match(result.out, /The provider sign-in did not complete\./);
  assert.equal(existsSync(third), false);
  assert.equal((await claude()).length, 3);
  console.log('PASS add names a new account by its email and leaves nothing behind otherwise');

  // Everything a sign-in saves: the credentials file, or the stand-in Keychain on macOS.
  const keychain = join(home, 'fixture-keychain');
  const saved = async () => {
    const files = [join(config, 'claude', 'account-2', 'config', '.credentials.json')];
    if (existsSync(keychain))
      for (const entry of await readdir(keychain, { recursive: true, withFileTypes: true }))
        if (entry.isFile()) files.push(join(entry.parentPath, entry.name));
    return JSON.stringify(
      await Promise.all(files.map((f) => readFile(f, 'utf8').catch(() => null))),
    );
  };
  await next('new@example.invalid');
  result = await terminal(['login', 'claude', 'NEW@']);
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /Claude new@example\.invalid is signed in\./);
  const before = await saved();
  await next('other@example.invalid');
  result = await terminal(['login', 'claude', 'new@example.invalid']);
  assert.equal(result.code, 1);
  assert.match(
    result.out,
    /You signed in as other@example\.invalid, not new@example\.invalid\. new@example\.invalid is unchanged\. To add other@example\.invalid, run dojo add claude\./,
    result.out +
      (await readFile(join(home, 'fixture-keychain.log'), 'utf8').catch(
        () => 'no Keychain calls',
      )) +
      (await saved()),
  );
  assert.equal(await serving('account-2'), 'new@example.invalid');
  assert.equal(await saved(), before);
  await next('claude-work@example.invalid');
  result = await terminal(['login', 'claude', 'new@']);
  assert.equal(result.code, 1);
  assert.match(
    result.out,
    /claude-work@example\.invalid is already on this machine\. new@example\.invalid is unchanged\. To sign it in again, run dojo login claude claude-work@example\.invalid\./,
  );
  assert.equal(await serving('account-2'), 'new@example.invalid');
  assert.equal(await saved(), before);
  console.log('PASS login puts an account’s own sign-in back when someone else signs in');

  await next('switch@example.invalid');
  result = await terminal(['login', 'claude'], ['n']);
  assert.equal(result.code, 1);
  assert.match(
    result.out,
    /The default account is claude-main@example\.invalid\. Make switch@example\.invalid the default instead\? claude-main@example\.invalid will no longer be signed in on this machine\./,
  );
  assert.match(result.out, /claude-main@example\.invalid is unchanged\./);
  assert.equal(await serving('main'), 'claude-main@example.invalid');
  result = await terminal(['--json', 'login', 'claude']);
  assert.equal(result.code, 1);
  assert.match(
    result.out,
    /To make switch@example\.invalid the default, run dojo login claude --yes\./,
  );
  assert.equal(await serving('main'), 'claude-main@example.invalid');
  await next('new@example.invalid');
  result = await terminal(['login', 'claude', '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.out, /new@example\.invalid is already on this machine\./);
  assert.equal(await serving('main'), 'claude-main@example.invalid');
  await next('switch@example.invalid');
  result = await terminal(['login', 'claude'], ['y']);
  assert.equal(result.code, 0, result.out);
  assert.equal(await serving('main'), 'switch@example.invalid');
  const toml = join(config, 'config.toml');
  await writeFile(
    toml,
    (await readFile(toml, 'utf8')).replace('email = "switch@example.invalid"\n', ''),
  );
  await next('fresh@example.invalid');
  result = await terminal(['login', 'claude', 'default']);
  assert.equal(result.code, 0, result.out);
  assert.doesNotMatch(result.out, /\[y\/N\]/);
  assert.equal(await serving('main'), 'fresh@example.invalid');
  console.log(
    'PASS the default account changes email only when confirmed, and takes any new email until it has one',
  );

  // Someone signs a profile in to another account outside dojo.
  await next('drift@example.invalid');
  const outside = { HOME: home, PATH: env.PATH, USER: env.USER, DOJO_TEST_ONLY: '1' };
  await exec(join(home, '.local', 'bin', 'claude'), ['auth', 'login'], {
    env: { ...outside, CLAUDE_CONFIG_DIR: join(config, 'claude', 'account-2', 'config') },
  });
  assert.equal(await serving('account-2'), 'identity_mismatch');
  const drifted = (await run('status')).accounts.find((a) => a.name === 'account-2');
  assert.equal(
    drifted.warning,
    'new@example.invalid: signed in as drift@example.invalid instead. Run dojo login claude new@example.invalid.',
  );
  assert.match(
    (await plain(['status'])).stdout,
    /! new@example\.invalid: signed in as drift@example\.invalid instead\. Run dojo login claude new@example\.invalid\./,
  );
  await run('remove', 'claude', 'new@');
  await rm(join(home, 'fixture-next-login.json'));
  console.log('PASS the daemon names both emails and the login command for a drifted profile');
}
