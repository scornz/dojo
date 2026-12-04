import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { hostname } from 'node:os';

const work = resolve('.sandbox');
mkdirSync(work, { recursive: true });
const test = mkdtempSync(join(work, 'codex-open-'));
const homes = mkdtempSync(join(realpathSync('/tmp'), 'dojo-open-'));
const home = join(homes, "ordinary user's home");
const binary = join(test, 'dojo');
const entry = join(test, 'mock-launchservices.ts');
const env = { HOME: home, PATH: process.env.PATH, DOJO_NO_UPDATE: '1' };

function run(command, args, childEnv = env) {
  const result = spawnSync(command, args, { env: childEnv, encoding: 'utf8', timeout: 30_000 });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}

try {
  mkdirSync(join(home, '.dojo'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, '.dojo/config.toml'),
    'hostFolder = "/example"\n' +
      ['codex/main', 'codex/work', 'claude/work', 'claude/main', 'claude/side']
        .map((key) => {
          const [tool, name] = key.split('/');
          const tracked = name === 'main' ? 'registered = true\n' : '';
          return `[[accounts]]\ntool = "${tool}"\nname = "${name}"\n${tracked}`;
        })
        .join(''),
  );
  for (const tool of ['claude', 'codex'])
    mkdirSync(join(home, '.dojo', tool, 'work', 'config'), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, '.dojo/claude/side/config'), { recursive: true, mode: 0o700 });
  for (const tool of ['claude', 'codex'])
    for (const name of ['work', 'side'])
      mkdirSync(join(home, '.dojo', tool, name, 'desktop'), { recursive: true, mode: 0o700 });
  mkdirSync(join(home, 'separate fixture profile'), { mode: 0o700 });

  const src = resolve('apps/cli/src');
  writeFileSync(
    entry,
    `
    import { NativeRunner } from ${JSON.stringify(join(src, 'core/runner.ts'))};
    import { fakeDesktopExecutable, fakeDesktopSelectors, fakeLaunch } from ${JSON.stringify(resolve('testing/fixtures/mac-launcher.mjs'))};
    import { parseDesktopSelectors } from ${JSON.stringify(join(src, 'core/darwin-process.ts'))};
    NativeRunner.prototype.spawn = fakeLaunch;
    NativeRunner.prototype.executablePath = fakeDesktopExecutable;
    NativeRunner.prototype.desktopSelectors = (pid) => fakeDesktopSelectors(pid, parseDesktopSelectors);
    if (process.env.FIXTURE_OTHER_OWNER) {
      const uid = process.getuid();
      process.getuid = () => uid + 1;
    }
    if (process.env.FIXTURE_REPEAT_DESKTOP) {
      const {createContext}=await import(${JSON.stringify(join(src, 'core/context.ts'))});
      const {openDesktop}=await import(${JSON.stringify(join(src, 'open/desktop.ts'))});
      const context=createContext();
      const account={tool:'claude',name:'work'};
      await openDesktop(context, account);
      await openDesktop(context, account);
    } else if (process.env.FIXTURE_STATUS_ACTION) {
      const { createContext }=await import(${JSON.stringify(join(src, 'core/context.ts'))});
      const { readDashboard }=await import(${JSON.stringify(join(src, 'tui/data.ts'))});
      const { createServer }=await import('node:net');
      const {mkdir}=await import('node:fs/promises');
      const {join}=await import('node:path');
      const context=createContext();const directory=join(context.paths.config,'daemon');
      await mkdir(directory,{recursive:true});
      const server=createServer(socket=>socket.once('data',()=>socket.end(JSON.stringify({ok:true,result:{schema:1,host:'fixture',updatedAt:new Date().toISOString(),daemon:{pid:42,version:context.version,product:'dojo'},accounts:[{tool:'codex',name:'main',email:'fixture@example.invalid',auth:'signed_in',server:{state:'unavailable'}}]}})+'\\n')));
      await new Promise(resolve=>server.listen(join(directory,'control.sock'),resolve));
      try { console.log(JSON.stringify((await readDashboard(context)).hosts[0].status.accounts[0].desktop)); }
      finally {server.close();}
    } else await import(${JSON.stringify(join(src, 'main.ts'))});
  `,
  );
  // Compile the normal entry and command tree with only the macOS platform and OS launcher simulated.
  run(resolve('apps/cli/node_modules/.bin/bun'), [
    'build',
    entry,
    '--compile',
    '--define',
    'process.platform="darwin"',
    '--outfile',
    binary,
  ]);

  const agent = join(home, 'private agent.sock');
  const shellEnv = {
    ...env,
    CODEX_HOME: '/unused/inherited-profile',
    CODEX_SQLITE_HOME: '/unused/inherited-state',
    SSH_AUTH_SOCK: agent,
  };
  const codexHome = join(home, '.dojo/codex/work/config');
  const namedArgs = [
    '/usr/bin/open',
    '-b',
    'com.openai.codex',
    '-n',
    '--env',
    'HOME=' + home,
    '--env',
    'CODEX_HOME=' + codexHome,
    '--env',
    'CODEX_SQLITE_HOME=' + codexHome,
  ];
  const dataArgs = ['--args', '--user-data-dir=' + join(home, '.dojo/codex/work/desktop')];
  const open = (name, childEnv) => JSON.parse(run(binary, ['open', name, 'codex'], childEnv));
  assert.deepEqual(open('work', shellEnv), {
    argv: [...namedArgs, '--env', 'SSH_AUTH_SOCK=' + agent, ...dataArgs],
    HOME: home,
    CODEX_HOME: codexHome,
    SSH_AUTH_SOCK: agent,
  });
  assert.deepEqual(open('work', env), {
    argv: [...namedArgs, ...dataArgs],
    HOME: home,
    CODEX_HOME: codexHome,
  });
  assert.deepEqual(open('main', shellEnv), {
    argv: ['/usr/bin/open', '-b', 'com.openai.codex'],
    HOME: home,
    CODEX_HOME: join(home, '.codex'),
    SSH_AUTH_SOCK: agent,
  });
  const terminalShell = join(test, 'test-shell');
  writeFileSync(
    terminalShell,
    '#!/bin/sh\n' +
      'test -z "${CLAUDE_CODE_OAUTH_TOKEN+x}${ANTHROPIC_API_KEY+x}${ANTHROPIC_AUTH_TOKEN+x}${OPENAI_API_KEY+x}${CODEX_API_KEY+x}${CODEX_SQLITE_HOME+x}" || exit 9\n' +
      'printf "%s\\n" "$CODEX_HOME" "$SSH_AUTH_SOCK" "$PWD"\n',
    { mode: 0o700 },
  );
  assert.deepEqual(
    run(binary, ['open', 'work', 'terminal', '--tool', 'codex'], {
      ...shellEnv,
      SHELL: terminalShell,
    })
      .trimEnd()
      .split('\n'),
    [codexHome, agent, process.cwd()],
  );
  if (process.platform === 'linux') {
    const native = resolve(`dist/dojo-linux-${process.arch}`);
    const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
    const command =
      'exec env SHELL=' +
      quote(terminalShell) +
      ' ' +
      quote(native) +
      ' open work terminal --tool codex';
    const output = run('script', ['-qefc', command, '/dev/null'], {
      ...shellEnv,
      SHELL: '/bin/sh',
      OPENAI_API_KEY: 'fixture',
    });
    assert.deepEqual(output.trimEnd().split(/\r?\n/), [codexHome, agent, process.cwd()]);
  }
  const refused = (args, message, overrides = {}) => {
    const result = spawnSync(binary, args, {
      env: { ...env, ...overrides },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  };
  const terminalArgs = ['open', 'work', 'terminal', '--tool', 'codex'];
  const checkRedirect = (path) => {
    renameSync(path, path + '-saved');
    symlinkSync(path + '-saved', path);
    try {
      refused(terminalArgs, /private account directory/);
    } finally {
      rmSync(path);
      renameSync(path + '-saved', path);
    }
  };
  checkRedirect(codexHome);
  checkRedirect(join(home, '.dojo/terminals'));
  const owned = /owned directory without group or other write access|not private|unsafe/;
  const desktopArgs = ['open', 'work', 'codex'];
  renameSync(codexHome, codexHome + '-absent');
  try {
    refused(desktopArgs, /registered provider profile is missing/);
    assert.equal(existsSync(codexHome), false);
  } finally {
    renameSync(codexHome + '-absent', codexHome);
  }
  for (const [path, args] of [
    [codexHome, terminalArgs],
    [join(codexHome, '../desktop'), desktopArgs],
  ]) {
    chmodSync(path, 0o770);
    try {
      refused(args, owned);
    } finally {
      chmodSync(path, 0o700);
    }
  }
  refused(desktopArgs, owned, { FIXTURE_OTHER_OWNER: '1' });
  console.log('PASS scoped terminal environment, SSH agent and owned account/launcher paths');
  const plain = join(homes, 'home');
  mkdirSync(join(plain, '.dojo/claude/work/config'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(plain, '.dojo/config.toml'),
    'hostFolder="/tmp"\n[[accounts]]\nname="work"\ntool="claude"\n',
  );
  const claude = (name, h, scenario) =>
    JSON.parse(
      run(binary, ['open', name, 'desktop'], { ...env, HOME: h, FIXTURE_MAC_DESKTOP: scenario }),
    );
  const launch = (h, main = false) => {
    const config = join(h, '.dojo/claude/work/config');
    return {
      argv: [
        '/usr/bin/open',
        '-b',
        'com.anthropic.claudefordesktop',
        ...(main
          ? []
          : [
              '-n',
              '--env',
              'HOME=' + h,
              '--env',
              'CLAUDE_CONFIG_DIR=' + config,
              '--env',
              'CLAUDE_CODE_REMOTE_MEMORY_DIR=' + join(h, '.claude'),
              '--args',
              '--user-data-dir=' + join(h, '.dojo/claude/work/desktop'),
            ]),
      ],
      HOME: h,
      ...(main ? {} : { CLAUDE_CONFIG_DIR: config }),
    };
  };
  assert.deepEqual(claude('main', home, 'ordinary'), [launch(home, true)]);
  for (const scenario of ['sole-default', 'sole-finder']) {
    const events = claude('main', home, scenario);
    assert.deepEqual(events, [{ pid: 22, flags: 2 }]);
  }
  const namedLockDir = join(home, '.dojo/claude/work/desktop');
  mkdirSync(namedLockDir, { mode: 0o700, recursive: true });
  const claim = join(namedLockDir, 'SingletonLock');
  symlinkSync(hostname() + '-22', claim);
  const conflict = spawnSync(binary, ['open', 'main', 'desktop'], {
    env: { ...env, FIXTURE_MAC_DESKTOP: 'sole-default' },
    encoding: 'utf8',
    timeout: 7000,
  });
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /named.*claims/i);
  assert.ok(!conflict.stdout.includes('"pid":22'));
  rmSync(claim);
  symlinkSync(hostname() + '-44', claim);
  const flags = spawnSync(binary, ['open', 'work', 'desktop'], {
    env: { ...env, FIXTURE_MAC_DESKTOP: 'conflicting-flags' },
    encoding: 'utf8',
    timeout: 7000,
  });
  assert.equal(flags.status, 1);
  assert.ok(!flags.stdout.includes('"pid":44'));
  rmSync(claim);

  const unrelated = spawnSync(binary, ['open', 'main', 'desktop'], {
    env: { ...env, FIXTURE_MAC_DESKTOP: 'sole-unknown-profile' },
    encoding: 'utf8',
    timeout: 7000,
  });
  assert.equal(unrelated.status, 1);
  assert.ok(!unrelated.stdout.includes('"pid":22'));
  assert.match(unrelated.stderr, /data folder.*could not be verified/);
  const mainArgs = ['open', 'main', 'desktop'];
  for (const [scenario, reason] of [
    ['duplicate-default', /Multiple Claude Desktop windows/],
    ['unreadable-default', /could not read the profile selectors/],
    ['unreadable-other', /could not read the profile selectors/],
    ['wrong-default-owner', /could not verify.*belongs to this user/],
    ['wrong-default-image', /executable.*could not be matched to the installed app/],
    ['incomplete-survey', /could not verify every running Claude Desktop instance/],
    ['conflicting-flags', /conflicting or incomplete profile selectors/],
    ['duplicate-profile', /conflicting or incomplete profile selectors/],
    ['profile-default-split', /conflicting or incomplete profile selectors/],
    ['root-split', /conflicting or incomplete profile selectors/],
    ['single-dash-root', /conflicting or incomplete profile selectors/],
    ['padded-root', /conflicting or incomplete profile selectors/],
    ['alternate-profile', /different subprofile in the default data folder/],
    ['args-changed', /different subprofile in the default data folder/],
    ['owner-changed', /could not verify.*belongs to this user/],
    ['reused', /changed or refused activation/],
  ]) {
    const refused = spawnSync(binary, mainArgs, {
      env: { ...env, FIXTURE_MAC_DESKTOP: scenario },
      encoding: 'utf8',
      timeout: 7000,
    });
    assert.equal(refused.status, 1, scenario);
    assert.match(refused.stderr, reason, scenario);
    assert.deepEqual(JSON.parse(refused.stdout), [], scenario);
  }

  console.log(
    'PASS one ordinary Claude app without an Electron lock is eligible while an unregistered custom data window stays separate',
  );

  const eligibility = (scenario) =>
    JSON.parse(
      run(binary, [], { ...env, FIXTURE_STATUS_ACTION: '1', FIXTURE_MAC_DESKTOP: scenario }),
    );
  assert.equal(eligibility('ordinary').available, true);
  assert.match(eligibility('missing').reason, /not installed/);
  assert.equal(eligibility('missing').available, false);
  for (const tool of ['claude', 'codex']) {
    const target = tool === 'claude' ? 'desktop' : 'codex';
    const support = join(
      home,
      'Library',
      'Application Support',
      tool === 'claude' ? 'Claude' : 'Codex',
    );
    mkdirSync(support, { recursive: true });
    const defaultLock = join(support, 'SingletonLock');
    symlinkSync(hostname() + '-22', defaultLock);
    const main = JSON.parse(
      run(binary, ['open', 'main', target], { ...shellEnv, FIXTURE_MAC_DESKTOP: 'matched' }),
    );
    assert.deepEqual(main, [{ pid: 22, flags: 2 }]);
    rmSync(defaultLock);
    const defaultAlias = join(home, 'default fixture alias');
    symlinkSync(support, defaultAlias);
    for (const scenario of [
      'matched',
      'unregistered-alongside',
      'unregistered-default-subprofile',
      'explicit-default',
      'profile-default',
      'literal-argument',
      'short-argv0',
    ]) {
      assert.deepEqual(
        JSON.parse(
          run(binary, ['open', 'main', target], {
            ...shellEnv,
            FIXTURE_MAC_DESKTOP: scenario,
          }),
        ),
        [{ pid: 22, flags: 2 }],
        scenario,
      );
    }
    refused(['open', 'main', target], /data folder.*could not be verified/, {
      FIXTURE_MAC_DESKTOP: 'default-alias',
    });
    rmSync(defaultAlias);
    if (tool === 'claude') {
      renameSync(support, support + '.saved');
      symlinkSync(join(home, '.dojo', 'claude', 'work', 'desktop'), support);
      try {
        refused(
          ['open', 'main', target],
          /usual Claude Desktop data folder could not be verified/,
          { FIXTURE_MAC_DESKTOP: 'sole-default' },
        );
        refused(
          ['open', 'main', target],
          /usual Claude Desktop data folder could not be verified/,
          { FIXTURE_MAC_DESKTOP: 'ordinary' },
        );
      } finally {
        rmSync(support);
        renameSync(support + '.saved', support);
      }
    }
    symlinkSync(hostname() + '-33', defaultLock);
    refused(['open', 'main', target], /separately scoped.*still claims the default data folder/, {
      FIXTURE_MAC_DESKTOP: 'matched',
    });
    rmSync(defaultLock);

    refused(['open', 'main', target], /not installed/, { FIXTURE_MAC_DESKTOP: 'missing' });
    refused(['open', 'main', target], /could not identify/, { FIXTURE_MAC_DESKTOP: 'unavailable' });
    const dir = join(home, '.dojo', tool, 'work', 'desktop');
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, 'SingletonLock');
    symlinkSync(hostname() + '-44', lock);
    assert.deepEqual(
      JSON.parse(
        run(binary, ['open', 'work', target], { ...shellEnv, FIXTURE_MAC_DESKTOP: 'matched' }),
      ),
      [{ pid: 44, flags: 2 }],
    );
    assert.deepEqual(
      JSON.parse(
        run(binary, ['open', 'work', target], { ...shellEnv, FIXTURE_MAC_DESKTOP: 'extra' }),
      ),
      [{ pid: 44, flags: 2 }],
    );
    assert.deepEqual(
      JSON.parse(
        run(binary, ['open', 'work', target], { ...shellEnv, FIXTURE_MAC_DESKTOP: 'short-argv0' }),
      ),
      [{ pid: 44, flags: 2 }],
    );
    refused(['open', 'work', target], /selected desktop profile changed/, {
      FIXTURE_MAC_DESKTOP: 'named-owner-changed',
    });
    refused(['open', 'work', target], /changed or refused/, { FIXTURE_MAC_DESKTOP: 'reused' });
    for (const scenario of ['named-only', 'unregistered-only']) {
      const launches = JSON.parse(
        run(binary, ['open', 'main', target], { ...shellEnv, FIXTURE_MAC_DESKTOP: scenario }),
      );
      assert.equal(launches.length, 1);
      assert.deepEqual(launches[0].argv, [
        '/usr/bin/open',
        '-b',
        tool === 'claude' ? 'com.anthropic.claudefordesktop' : 'com.openai.codex',
        '-n',
      ]);
    }
    rmSync(lock);
  }
  assert.deepEqual(claude('work', plain, 'matched'), [{ pid: 44, flags: 2 }]);
  for (const scenario of ['first-with-others', 'first-unreadable-unrelated']) {
    const events = claude('work', home, scenario);
    assert.deepEqual(events, [launch(home)]);
  }
  assert.deepEqual(
    JSON.parse(
      run(binary, [], {
        ...env,
        FIXTURE_MAC_DESKTOP: 'first-with-others',
        FIXTURE_REPEAT_DESKTOP: '1',
      }),
    ),
    [launch(home), { pid: 77, flags: 2 }],
  );
  for (const scenario of ['matched', 'extra', 'split-root'])
    assert.deepEqual(claude('work', home, scenario), [{ pid: 44, flags: 2 }]);
  symlinkSync('previous-host-44', claim);
  assert.deepEqual(claude('work', home, 'extra'), [{ pid: 44, flags: 2 }]);
  rmSync(claim);
  symlinkSync(hostname() + '-33', claim);
  refused(['open', 'work', 'desktop'], /Multiple desktop windows claim/, {
    FIXTURE_MAC_DESKTOP: 'extra',
  });
  rmSync(claim);
  refused(
    ['open', 'work', 'desktop'],
    /running window for this named profile could not be verified/,
    { FIXTURE_MAC_DESKTOP: 'unreadable-target' },
  );
  const dup = spawnSync(binary, ['open', 'work', 'desktop'], {
    env: { ...env, HOME: plain, FIXTURE_MAC_DESKTOP: 'duplicate' },
    encoding: 'utf8',
    timeout: 7000,
  });
  const flash = spawnSync(binary, ['open', 'main', 'codex'], {
    env: { ...env, FIXTURE_MAC_DESKTOP: 'flash' },
    encoding: 'utf8',
    timeout: 9500,
  });
  assert.equal(flash.status, 1);
  assert.match(flash.stderr, /accepted the launch.*could not be verified/);
  assert.equal(dup.status, 1);
  assert.match(dup.stderr, /Multiple desktop windows claim/);
  console.log(
    'PASS Claude and Codex verified default/named activation, missing app, ambiguous/reused instances, and independently scoped native launch',
  );
  console.log(
    'PASS compiled open routing, named Codex profile, native HOME and optional SSH agent, ordinary main window',
  );
} finally {
  rmSync(test, { recursive: true, force: true });
  rmSync(homes, { recursive: true, force: true });
}
