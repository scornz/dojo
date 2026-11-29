import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const binary = resolve(process.argv[2] ?? `dist/dojo-${process.platform}-${process.arch}`);
const home = await realpath(await mkdtemp(join(tmpdir(), 'dojo-cli-')));
const run = async (...args) =>
  (
    await exec(binary, args, {
      env: { HOME: home, PATH: '/usr/bin:/bin', DOJO_NO_UPDATE: '1' },
      timeout: 15_000,
    })
  ).stdout;
try {
  const version = (await run('version')).trim();
  assert.match(version, /^\d+\.\d+\.\d+/);
  for (const flag of ['--version', '-v']) assert.equal((await run(flag)).trim(), version);
  assert.equal(JSON.parse(await run('--version', '--json')).version, version);
  console.log('PASS --version and -v print the version');
  // Walk the command tree one level at a time, checking each level's commands in parallel.
  let level = [[]];
  while (level.length) {
    const next = await Promise.all(
      level.map(async (path) => {
        const [help, short] = await Promise.all([run(...path, '--help'), run(...path, '-h')]);
        assert.equal(help, short);
        assert.equal(help.split('\n')[0].split(' [')[0], ['Usage: dojo', ...path].join(' '));
        const commands = help.split('\nCommands:\n')[1] ?? '';
        return [...commands.matchAll(/^ {2}([a-z-]+)/gm)]
          .filter(([, name]) => name !== 'help')
          .map(([, name]) => [...path, name]);
      }),
    );
    level = next.flat();
  }
  console.log('PASS --help and -h print the same help for every command');
} finally {
  await rm(home, { recursive: true, force: true });
}
