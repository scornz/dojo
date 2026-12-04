import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const binary = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const home = await realpath(await mkdtemp(join(tmpdir(), 'dojo-exec-')));
const config = join(home, '.dojo');
const work = join(config, 'claude', 'work', 'config');
const env = {
  HOME: home,
  CLAUDE_CODE_REMOTE_MEMORY_DIR: join(home, 'inherited'),
  PATH: '/usr/bin:/bin',
  DOJO_NO_UPDATE: '1',
  DOJO_TEST_ONLY: '1',
  ANTHROPIC_API_KEY: 'fixture-only',
};
const run = (...args) => promisify(execFile)(binary, args, { env, cwd: home, timeout: 15_000 });
const show =
  'printf "%s|%s|%s|%s" "${CLAUDE_CONFIG_DIR-unset}" "${CLAUDE_CODE_REMOTE_MEMORY_DIR-unset}" "${CODEX_HOME-unset}" "${ANTHROPIC_API_KEY-unset}"';
try {
  await mkdir(work, { recursive: true, mode: 0o700 });
  await writeFile(
    join(config, 'config.toml'),
    `hostFolder = ${JSON.stringify(join(config, 'host'))}\n\n` +
      ['claude', 'codex']
        .map(
          (tool) =>
            `[[accounts]]\ntool = "${tool}"\nname = "main"\nemail = "me@example.invalid"\nregistered = true\n`,
        )
        .join('\n') +
      '\n[[accounts]]\ntool = "claude"\nname = "work"\nemail = "me@work.example.invalid"\n',
  );
  assert.equal(
    (await run('exec', 'work', '--', 'sh', '-c', show)).stdout,
    work + '|' + join(home, '.claude') + '|unset|unset',
  );
  assert.equal(
    (await run('exec', 'main', '--tool', 'claude', '--', 'sh', '-c', show)).stdout,
    'unset|unset|unset|unset',
  );
  assert.equal(
    (await run('exec', 'me@example.invalid', '--tool', 'codex', '--', 'sh', '-c', show)).stdout,
    'unset|' + join(home, 'inherited') + '|' + join(home, '.codex') + '|unset',
  );
  await assert.rejects(run('exec', 'work', '--', 'sh', '-c', 'exit 7'), (error) => {
    assert.equal(error.code, 7);
    return true;
  });
  await assert.rejects(run('exec', 'main', '--', 'true'), /Add --tool claude or --tool codex/);
  await assert.rejects(
    run('exec', 'work', '--', 'no-such-command'),
    /no-such-command was not found/,
  );
  console.log(
    'PASS exec runs one command as the chosen account, with its Claude memory folder, without provider keys, and passes its exit code through',
  );
} finally {
  await rm(home, { recursive: true, force: true });
}
