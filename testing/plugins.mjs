import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { prepareProfile } from '../apps/cli/src/accounts/layout.ts';
import { createContext } from '../apps/cli/src/core/context.ts';
import { prepareInstalledAccounts } from '../apps/cli/src/daemon/install.ts';

const home = await realpath(await mkdtemp(join(tmpdir(), 'dojo-plugins-')));
const context = createContext({ env: { HOME: home } });
const shared = join(home, '.claude', 'plugins');
const plugins = (name) => join(home, '.dojo', 'claude', name, 'config', 'plugins');
const write = async (path, value) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value));
};
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const prepare = (name) => prepareProfile(context, { tool: 'claude', name });
try {
  await write(join(shared, 'known_marketplaces.json'), { official: { source: {} } });
  await write(join(shared, 'installed_plugins.json'), {
    version: 2,
    plugins: { 'docs@official': [{ scope: 'user' }] },
  });

  await prepare('account-2');
  await prepare('account-2');
  assert.equal(await readlink(plugins('account-2')), shared);
  assert.ok(
    (await read(join(plugins('account-2'), 'installed_plugins.json'))).plugins['docs@official'],
  );
  console.log('PASS a new Claude account uses the default profile’s plugins');

  // An account from before plugins were shared made its own, empty plugins folder.
  await write(join(plugins('work'), 'installed_plugins.json'), { version: 2, plugins: {} });
  await write(join(plugins('work'), 'known_marketplaces.json'), { official: {} });
  await prepare('work');
  assert.equal(await readlink(plugins('work')), shared);
  const aside = (await readdir(dirname(plugins('work')))).filter((n) =>
    n.startsWith('plugins.old-'),
  );
  assert.equal(aside.length, 1);
  assert.ok(existsSync(join(dirname(plugins('work')), aside[0], 'known_marketplaces.json')));

  // One with its own plugins or marketplaces keeps them, and still shares everything else.
  for (const [name, file, value] of [
    ['own', 'installed_plugins.json', { version: 2, plugins: { 'mine@official': [{}] } }],
    ['market', 'known_marketplaces.json', { official: {}, mine: {} }],
  ]) {
    await write(join(plugins(name), file), value);
    await prepare(name);
    assert.ok((await lstat(plugins(name))).isDirectory());
    assert.deepEqual(await read(join(plugins(name), file)), value);
    assert.equal(
      await readlink(join(dirname(plugins(name)), 'skills')),
      join(home, '.claude', 'skills'),
    );
  }
  console.log(
    'PASS an older account’s empty plugins folder is set aside for the shared one, and one with plugins is kept',
  );

  // Installing or updating dojo shares plugins with accounts it added before.
  await mkdir(join(home, '.dojo', 'claude', 'legacy', 'config'), { recursive: true });
  await writeFile(
    join(home, '.dojo', 'config.toml'),
    `hostFolder = ${JSON.stringify(join(home, '.dojo', 'host'))}\n\n[[accounts]]\ntool = "claude"\nname = "legacy"\nemail = "legacy@example.invalid"\n`,
  );
  await prepareInstalledAccounts(context, false);
  assert.equal(await readlink(plugins('legacy')), shared);
  console.log('PASS installing dojo shares plugins with accounts added by an older version');
} finally {
  await rm(home, { recursive: true, force: true });
}
