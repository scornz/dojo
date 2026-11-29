import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

const scenario = process.env.FIXTURE_MAC_DESKTOP;
const events = [];
if (scenario && !process.env.FIXTURE_STATUS_ACTION)
  process.on('exit', () => process.stdout.write(JSON.stringify(events)));
const claudeId = 'com.anthropic.claudefordesktop';
const codexId = 'com.openai.codex';
let bundleId = claudeId;
let launched;
let surveyed = new Map();
let surveys = 0;

export function fakeDesktopExecutable(pid) {
  return scenario === 'wrong-default-image' && pid === 22
    ? '/bin/sleep'
    : surveyed.get(pid)?.executable;
}

export function fakeDesktopSelectors(pid, parseSelectors) {
  const app = surveyed.get(pid);
  if (
    !app ||
    (['first-unreadable-unrelated', 'unreadable-default'].includes(scenario) && pid === 22) ||
    (scenario === 'unreadable-other' && pid === 33) ||
    scenario === 'unreadable-target'
  )
    return;
  const { executable, args } = app;
  const count = Buffer.alloc(4);
  count.writeInt32LE(args.length);
  const content = Buffer.from(
    executable + '\0\0' + args.join('\0') + '\0TEST_ENV=--user-data-dir=/irrelevant\0',
  );
  return parseSelectors(Buffer.concat([count, content]));
}

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

export async function fakeLaunch(argv, options) {
  const { HOME, CODEX_HOME, CLAUDE_CONFIG_DIR, SSH_AUTH_SOCK } = options.env;
  if (
    argv[0] === join(HOME, '.local/bin/dojo') &&
    argv.length === 3 &&
    argv[1] === '--json' &&
    argv[2] === 'version' &&
    !existsSync(argv[0])
  )
    throw Object.assign(new Error('Fixture installation is missing.'), { code: 'ENOENT' });

  if (argv[0] === '/usr/bin/open' && argv[2] === 'Terminal') {
    const terminal = spawnSync('/bin/sh', [argv[3]], {
      env: {
        PATH: '/usr/bin:/bin',
        CLAUDE_CODE_OAUTH_TOKEN: 'fixture',
        ANTHROPIC_API_KEY: 'fixture',
        ANTHROPIC_AUTH_TOKEN: 'fixture',
        CODEX_SQLITE_HOME: '/unused/terminal-state',
        OPENAI_API_KEY: 'fixture',
        CODEX_API_KEY: 'fixture',
      },
      encoding: 'utf8',
      timeout: 5_000,
    });
    assert.equal(
      terminal.status,
      0,
      'The account terminal kept an inherited authentication override.',
    );
    process.stdout.write(terminal.stdout);
    return ok();
  }
  if (argv[0] === '/usr/bin/open') {
    const launch = { argv, HOME, CODEX_HOME, CLAUDE_CONFIG_DIR, SSH_AUTH_SOCK };
    launched = {
      dir: argv.find((a) => a.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length),
    };
    if (scenario) events.push(launch);
    else process.stdout.write(JSON.stringify(launch));
    return ok();
  }
  if (argv[0] === '/usr/bin/osascript') {
    assert.ok(argv[5] === claudeId || argv[5] === codexId);
    bundleId = argv[5];
    if (argv.length === 6) surveys++;
  }
  if (scenario === 'unavailable') return { code: 1, stdout: '', stderr: '' };
  const codex = bundleId === codexId;
  const exec = codex
    ? '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
    : '/Applications/Claude.app/Contents/MacOS/Claude';
  const data = join(HOME, '.dojo', codex ? 'codex' : 'claude', 'work/desktop');
  const defaultDir = join(HOME, 'Library', 'Application Support', codex ? 'Codex' : 'Claude');
  const other = [
    'unregistered-alongside',
    'unregistered-only',
    'unregistered-default-subprofile',
  ].includes(scenario)
    ? join(HOME, 'separate fixture profile')
    : join(HOME, '.dojo', codex ? 'codex' : 'claude', 'side/desktop');
  const apps = [
    { pid: 22, start: 100, argv: [exec] },
    { pid: 33, start: 103, argv: [exec, '--user-data-dir=' + other] },
    { pid: 44, start: 104, argv: [exec, '--user-data-dir=' + data] },
  ];
  if (scenario === 'short-argv0') {
    apps[0].argv[0] = codex ? 'ChatGPT' : 'Claude';
    apps[2].argv[0] = 'retitled-fixture';
  }
  if (scenario === 'unregistered-default-subprofile')
    apps[1].argv.push('--profile-directory=Default');
  if (scenario === 'explicit-default')
    apps[0].argv.push('--user-data-dir=' + defaultDir, '--profile-directory=Default');
  if (scenario === 'default-alias')
    apps[0].argv.push('--user-data-dir=' + join(HOME, 'default fixture alias'));
  if (scenario === 'profile-default') apps[0].argv.push('--profile-directory=Default', '--lang=en');
  if (scenario === 'literal-argument') apps[0].argv.push('--', '--user-data-dir=' + other);
  if (scenario === 'profile-default-split') apps[0].argv.push('--profile-directory', 'Default');
  if (scenario === 'root-split') apps[0].argv.push('--user-data-dir', defaultDir);
  if (scenario === 'single-dash-root') apps[0].argv.push('-user-data-dir=' + defaultDir);
  if (scenario === 'padded-root') apps[0].argv.push(' --user-data-dir=' + defaultDir + ' ');

  if (scenario === 'alternate-profile' || (scenario === 'args-changed' && surveys >= 2))
    apps[0].argv.push('--profile-directory=Profile 1');
  if (scenario === 'duplicate-profile')
    apps[0].argv.push('--profile-directory=Default', '--profile-directory=Profile 1');
  if (scenario === 'duplicate-default') apps.push({ pid: 55, start: 106, argv: [exec] });
  if (scenario === 'unregistered-only') apps.splice(0, apps.length, apps[1]);
  if (scenario === 'extra')
    apps[2].argv.push('--debug', '--profile-directory=Default', '--lang=en');
  if (scenario === 'split-root')
    apps[2].argv = [exec, '--user-data-dir', data, '--profile-directory', 'Default'];
  if (!scenario || scenario === 'ordinary') apps.length = 0;
  if (scenario === 'named-only') apps.splice(0, 2);
  if (scenario === 'first-with-others' || scenario === 'first-unreadable-unrelated') apps.splice(2);
  if (scenario === 'sole-default' || scenario === 'sole-finder') {
    apps.splice(1);
    if (scenario === 'sole-finder') apps[0].argv.push('-psn_0_456');
  }
  if (scenario === 'sole-unknown-profile') {
    apps.splice(1);
    apps[0].argv.push('--user-data-dir=' + join(HOME, 'unregistered data'));
  }
  if (launched && scenario !== 'flash')
    apps.push({
      pid: 77,
      start: 110,
      argv: launched.dir ? [exec, '--user-data-dir=' + launched.dir, '--lang=en'] : [exec],
    });
  if (scenario === 'flash') apps.length = 0;
  if (scenario === 'conflicting-flags') apps[2].argv.push('--user-data-dir=' + other);
  if (scenario === 'duplicate') apps.push({ ...apps[2], pid: 55 });
  if (argv[0] === '/usr/bin/osascript' && argv.length === 6)
    surveyed = new Map(apps.map((app) => [app.pid, { executable: exec, args: app.argv }]));
  if (argv[0] === '/bin/ps') {
    assert.equal(argv.length, 5);
    assert.deepEqual(argv.slice(0, 2), ['/bin/ps', '-p']);
    assert.deepEqual(argv.slice(3), ['-o', 'pid=,ruid=']);
    const wanted = argv[2].split(',').map(Number);
    assert.ok(
      wanted.every((pid) => surveyed.has(pid)),
      'Only AppKit-surveyed PIDs may be queried.',
    );
    const uid = process.getuid();
    const foreignDefault =
      scenario === 'wrong-default-owner' || (scenario === 'owner-changed' && surveys >= 2);
    const foreignNamed = scenario === 'named-owner-changed' && wanted.length === 1;
    return ok(
      wanted
        .map(
          (pid) =>
            ' ' +
            pid +
            ' ' +
            (uid + Number((pid === 22 && foreignDefault) || (pid === 44 && foreignNamed))),
        )
        .join('\n') + '\n',
    );
  }
  if (argv[0] === '/usr/bin/pgrep') {
    assert.deepEqual(argv.slice(0, 4), ['/usr/bin/pgrep', '-U', String(process.getuid()), '-f']);
    assert.match(argv[4], /--user-data-dir/, 'Flattened arguments are only a negative claim hint.');
    const re = new RegExp(argv[4].replaceAll('[[:space:]]', '\\s'));
    const pids = apps.filter((a) => re.test(a.argv.join(' '))).map((a) => a.pid);
    return pids.length ? ok(pids.join('\n') + '\n') : { code: 1, stdout: '', stderr: '' };
  }
  assert.deepEqual(argv.slice(0, 4), ['/usr/bin/osascript', '-l', 'JavaScript', '-e']);
  const entries = apps.map((a) => ({
    isTerminated: false,
    executableURL: {
      path: { js: scenario === 'incomplete-survey' && a.pid === 33 ? '/other/Claude' : exec },
    },
    processIdentifier: a.pid,
    launchDate: {
      timeIntervalSince1970: a.start + (argv.length > 6 && scenario === 'reused' ? 1 : 0),
    },
    activateWithOptions(flags) {
      events.push({ pid: a.pid, flags });
      return true;
    },
  }));
  const appkit = {
    NSWorkspace: {
      sharedWorkspace: {
        URLForApplicationWithBundleIdentifier() {
          return {
            path: {
              js:
                scenario === 'missing'
                  ? undefined
                  : codex
                    ? '/Applications/ChatGPT.app'
                    : '/Applications/Claude.app',
            },
          };
        },
      },
    },
    NSBundle: {
      bundleWithURL() {
        return { executableURL: { path: { js: exec } } };
      },
    },
    NSRunningApplication: {
      runningApplicationsWithBundleIdentifier(id) {
        assert.equal(id, bundleId);
        return { count: entries.length, objectAtIndex: (i) => entries[i] };
      },
    },
  };
  const run = runInNewContext(argv[4] + ';run;', { ObjC: { import() {} }, $: appkit });
  return ok(run(argv.slice(5)));
}
