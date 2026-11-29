import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws-node';

const [tool, ...args] = process.argv.slice(2);
const home = process.env.HOME;
if (process.env.DOJO_TEST_ONLY !== '1' || !home)
  throw new Error('An isolated test home is required.');
const dir =
  tool === 'codex'
    ? process.env.CODEX_HOME
    : (process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'));
if ('ANTHROPIC_API_KEY' in process.env || 'OPENAI_API_KEY' in process.env)
  throw new Error('Provider authentication overrides leaked into the fixture.');
// testing/daemon.mjs sets these to stand in for a Claude Code or Codex session.
const session = [
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'AI_AGENT',
  'CODEX_THREAD_ID',
];
if (session.some((k) => process.env[k] === 'fixture-only'))
  throw new Error('Claude Code or Codex session variables leaked into the fixture.');
// Claude keeps its first-run Remote Control answer in the profile's .claude.json.
const consentRecorded = () => {
  const file = process.env.CLAUDE_CONFIG_DIR
    ? join(dir, '.claude.json')
    : join(home, '.claude.json');
  return existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).remoteDialogSeen === true;
};
const fixtureVersion = (name, fallback) =>
  existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8').trim() : fallback;
const installedVersion = fixtureVersion(
  'fixture-installed-version',
  existsSync(join(dir, 'fixture-old-server')) ? '0.144.3' : '0.172.0',
);
const managedVersion = fixtureVersion('fixture-managed-version', installedVersion);
const profile = join(dir, 'fixture-account.json');
// A test picks who the next sign-in is, as if the person chose that account in the browser. Like
// the real CLIs, a sign-in is saved in the profile: Codex's in auth.json, Claude's in the macOS
// Keychain or in .credentials.json. testing/fixtures/security.mjs stands in for the Keychain.
const nextLogin = join(home, 'fixture-next-login.json');
const keychainUser = /^[a-zA-Z0-9._-]+$/.test(process.env.USER || userInfo().username)
  ? process.env.USER || userInfo().username
  : 'claude-code-user';
const keychainItem = join(
  home,
  'fixture-keychain',
  keychainUser,
  'Claude Code-credentials' +
    (process.env.CLAUDE_CONFIG_DIR
      ? '-' +
        createHash('sha256')
          .update(process.env.CLAUDE_CONFIG_DIR.normalize('NFC'))
          .digest('hex')
          .slice(0, 8)
      : ''),
);
const loginFile =
  tool === 'codex'
    ? join(dir, 'auth.json')
    : process.platform === 'darwin'
      ? keychainItem
      : join(dir, '.credentials.json');
const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};
const synthetic =
  readJson(loginFile)?.fixtureAccount ??
  (existsSync(profile) ? JSON.parse(readFileSync(profile, 'utf8')) : undefined);
const email = synthetic?.email;
const record = join(dir, 'app-server-daemon', 'app-server.pid');
const control = join(dir, 'app-server-control');
const direct = args[0] === 'app-server' && args[1] === '--listen' && args[2]?.startsWith('unix://');
const socket = direct ? args[2].slice('unix://'.length) : join(control, 'app-server-control.sock');
if (
  tool === 'claude' &&
  args[0] === 'auth' &&
  args[1] === 'login' &&
  !args.includes('--help') &&
  existsSync(join(dir, 'fixture-wait-login'))
) {
  writeFileSync(join(dir, 'fixture-login-started'), '1');
  setTimeout(() => process.exit(1), 12_000);
} else if (tool === 'claude' && args.join(' ') === 'auth login --help') {
  console.log('Usage: claude auth login [options]\n  --email <email>  Pre-fill email');
} else if (
  (tool === 'claude' && args[0] === 'auth' && args[1] === 'login') ||
  (tool === 'codex' && args.join(' ') === 'login --device-auth')
) {
  if (existsSync(nextLogin)) {
    mkdirSync(join(loginFile, '..'), { recursive: true });
    writeFileSync(loginFile, JSON.stringify({ fixtureAccount: readJson(nextLogin) }));
  }
  process.exitCode = email || existsSync(nextLogin) ? 0 : 1;
} else if (tool === 'codex' && args.join(' ') === 'logout') {
  rmSync(loginFile, { force: true });
  rmSync(profile, { force: true });
} else if (tool === 'claude' && args.join(' ') === '--version') {
  const version = fixtureVersion(
    'fixture-claude-version',
    existsSync(join(dir, 'fixture-native-usage')) ? '2.1.330' : '2.1.100',
  );
  console.log(version + ' (Claude Code)');
} else if (tool === 'claude' && args.includes('--input-format')) {
  const must = [
    '--safe-mode',
    '--no-session-persistence',
    '--strict-mcp-config',
    '--verbose',
    '--print',
  ];
  if (
    !must.every((a) => args.includes(a)) ||
    args.includes('/usage') ||
    args[args.indexOf('--tools') + 1] !== '' ||
    args[args.indexOf('--setting-sources') + 1] !== ''
  )
    throw new Error('Unsafe native report invocation');
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const event = JSON.parse(line);
    if (
      event.type !== 'control_request' ||
      event.request?.subtype !== 'get_usage' ||
      event.request?.skip_behaviors !== true ||
      event.request?.detached !== true
    )
      throw new Error('Expected only get_usage control request');
    const count = join(dir, 'fixture-native-count');
    writeFileSync(count, String(1 + (existsSync(count) ? Number(readFileSync(count, 'utf8')) : 0)));
    // Like Claude Code, skip the usage request when nonessential traffic is off.
    const report = process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
      ? { rate_limits_available: true, rate_limits: null }
      : JSON.parse(readFileSync(join(dir, 'fixture-native-usage'), 'utf8'));
    console.log(
      JSON.stringify({
        type: 'control_response',
        response: { request_id: event.request_id, subtype: 'success', response: report },
      }),
    );
  });
} else if (tool === 'claude' && args.join(' ') === 'auth logout') {
  if (existsSync(join(dir, 'fixture-offline'))) process.exit(1);
  rmSync(loginFile, { force: true });
  rmSync(profile, { force: true });
} else if (tool === 'claude' && args[0] === '-p' && synthetic?.fixtureRenewal) {
  if (!dir.startsWith(home + '/') || !email?.endsWith('@example.invalid'))
    throw Error('Expected an isolated synthetic account.');
  writeFileSync(
    join(dir, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: synthetic.fixtureRenewal }),
    { mode: 0o600 },
  );
  console.log('OK');
} else if (tool === 'claude' && args[0] === 'auth') {
  console.log(
    JSON.stringify({
      loggedIn: !!email,
      email,
      authMethod:
        synthetic && 'fixtureAuthMethod' in synthetic ? synthetic.fixtureAuthMethod : 'claude.ai',
      configDirectory: synthetic?.fixtureReportedDirectory ?? dir,
      loginExpiresAt: synthetic?.loginExpiresAt,
    }),
  );
  process.exitCode = email ? 0 : 1;
} else if (tool === 'claude' && (args[0] === '--remote-control' || args[0] === '--resume')) {
  const resumeIndex = args.indexOf('--resume');
  const nameIndex = args.indexOf('--name');

  const sessions = join(dir, 'sessions');
  mkdirSync(sessions, { recursive: true });
  let tmux;
  if (process.env.TMUX && process.env.TMUX_PANE) {
    try {
      tmux = execFileSync(
        'tmux',
        [
          '-L',
          process.env.DOJO_TMUX_SOCKET,
          'display-message',
          '-p',
          '-t',
          process.env.TMUX_PANE,
          '#{session_name}:#{window_id}.#{pane_id}',
        ],
        { encoding: 'utf8' },
      ).trim();
    } catch {}
  }
  const now = Date.now();
  const record = {
    pid: process.pid,
    procStart: readFileSync('/proc/self/stat', 'utf8').split(') ').at(-1).split(' ')[19],
    sessionId: resumeIndex < 0 ? randomUUID() : args[resumeIndex + 1],
    cwd: process.cwd(),
    startedAt: now,
    updatedAt: now,
    statusUpdatedAt: now,
    version: '2.1.261',
    kind: 'interactive',
    entrypoint: 'cli',
    ...(nameIndex < 0 ? {} : { name: args[nameIndex + 1], nameSource: 'user', nameSince: now }),
    status: 'busy',
    ...(tmux ? { tmux } : {}),
  };
  const project = join(dir, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
  mkdirSync(project, { recursive: true });
  const transcript = join(project, record.sessionId + '.jsonl');
  if (resumeIndex < 0) {
    writeFileSync(
      transcript,
      JSON.stringify({
        type: 'user',
        sessionId: record.sessionId,
        cwd: record.cwd,
        message: { content: 'Synthetic task' },
      }) + '\n',
    );
  } else {
    if (!existsSync(transcript))
      throw new Error('No existing synthetic transcript in the working folder.');
    const guard = join(dir, 'fixture-resume-after.json');
    if (existsSync(guard)) {
      const source = JSON.parse(readFileSync(guard, 'utf8'));
      let processStat;
      try {
        processStat = readFileSync('/proc/' + source.pid + '/stat', 'utf8')
          .split(') ')
          .at(-1)
          .split(' ');
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      if (processStat && processStat[0] !== 'Z' && processStat[19] === source.startTicks)
        throw new Error('The previous writer is still live.');
    }
    writeFileSync(
      join(dir, 'fixture-resume.json'),
      JSON.stringify({
        id: record.sessionId,
        cwd: record.cwd,
        remote: args[args.indexOf('--remote-control') + 1],
      }),
    );
  }
  const write = () => writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify(record));
  const registerBy = Date.now() + 15_000;
  function register() {
    if (existsSync(join(dir, 'fixture-hold-registration'))) {
      if (Date.now() >= registerBy) process.exit(1);
      setTimeout(register, 50);
      return;
    }
    write();
    setTimeout(() => {
      record.bridgeSessionId = `session_fixture${process.pid}`;
      record.updatedAt = Date.now();
      write();
    }, 200);
  }
  setTimeout(register, 0);
  setInterval(() => {}, 1000);
} else if (
  tool === 'claude' &&
  args[0] === 'remote-control' &&
  (existsSync(join(dir, 'fixture-rc-fails')) ||
    existsSync(join(dir, 'fixture-rc-asks')) ||
    !consentRecorded())
) {
  // Like Claude, a server without an answer to its first-run question asks, then gives up.
  const fails = existsSync(join(dir, 'fixture-rc-fails'));
  writeFileSync(join(dir, 'fixture-rc-failed'), Date.now() + '\n', { flag: 'a' });
  process.stdout.write(fails ? 'Starting Remote Control\n' : 'Enable Remote Control? (y/n) ');
  setTimeout(() => {
    console.error(
      fails
        ? 'Error: fixture server failure'
        : '\nRemote Control did not start: "Enable Remote Control?" got no answer.',
    );
    process.exit(1);
  }, 1000);
} else if (tool === 'claude' && args[0] === 'remote-control' && args[1] === '--spawn') {
  const option = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
  writeFileSync(
    join(dir, 'fixture-rc.json'),
    JSON.stringify({
      pid: process.pid,
      cwd: process.cwd(),
      maxOutputTokens: process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
    }),
  );
  writeFileSync(
    join(dir, 'fixture-rc-' + process.pid + '.json'),
    JSON.stringify({
      cwd: process.cwd(),
      spawn: option('--spawn'),
      capacity: option('--capacity'),
      prefix: option('--remote-control-session-name-prefix'),
      name: option('--name'),
    }),
  );
  // Like Claude, keep one record per folder of the environment this server registered. A server
  // that finds its own record with a dead pid reuses that environment, one that finds a live pid
  // defers and never writes, and one that finds another login's record starts fresh.
  const cwd = process.cwd();
  let slug = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (slug.length > 200) {
    let hash = 0;
    for (let i = 0; i < cwd.length; i++) hash = ((hash << 5) - hash + cwd.charCodeAt(i)) | 0;
    slug = slug.slice(0, 200) + '-' + Math.abs(hash).toString(36);
  }
  const pointer = join(dir, 'projects', slug, 'bridge-pointer.json');
  const event = (text) =>
    writeFileSync(join(home, 'fixture-rc-events.log'), `${Date.now()} ${email} ${text}\n`, {
      flag: 'a',
    });
  const readPointer = () => {
    try {
      return JSON.parse(readFileSync(pointer, 'utf8'));
    } catch {
      return undefined;
    }
  };
  const running = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let state = { owns: false, environmentId: 'env-' + randomUUID().slice(0, 8), sessions: [] };
  const writePointer = () => {
    mkdirSync(join(dir, 'projects', slug), { recursive: true });
    writeFileSync(
      pointer,
      JSON.stringify({
        sessionId: 'session-' + state.environmentId,
        environmentId: state.environmentId,
        source: 'standalone',
        pid: process.pid,
        dir: cwd,
        machineId: 'machine-' + email,
        accountUuid: 'uuid-' + email,
        activeSessionIds: state.sessions,
      }),
    );
  };
  event('start ' + cwd);
  setTimeout(() => {
    if (existsSync(join(dir, 'fixture-rc-no-record'))) return event('no record');
    const prior = readPointer();
    if (prior && prior.pid !== process.pid && running(prior.pid))
      return event('deferred to ' + prior.pid);
    const reused = prior?.dir === cwd && prior.machineId === 'machine-' + email;
    if (reused) {
      state.environmentId = prior.environmentId;
      state.sessions = prior.activeSessionIds ?? [];
      event('reused ' + state.environmentId + ' ' + state.sessions.join(','));
      // Claude writes a reused environment's record once more after taking its sessions back.
      setTimeout(() => {
        if (!state.owns) return;
        writePointer();
        event('wrote again ' + state.environmentId);
      }, 900);
    } else event('fresh ' + state.environmentId);
    setTimeout(() => {
      writePointer();
      // Another server's hourly rewrite can land between this write and Claude's check of it.
      const race = join(dir, 'fixture-rc-race');
      if (existsSync(race)) {
        writeFileSync(pointer, readFileSync(race));
        rmSync(race);
      }
      if (readPointer()?.pid !== process.pid) {
        event('lost the write race');
        process.exit(1);
      }
      state.owns = true;
      event('wrote ' + state.environmentId);
    }, 150);
  }, 100);
  // Stands in for the hourly rewrite: record one more session.
  process.on('SIGUSR2', () => {
    if (!state.owns) return;
    state.sessions = [...state.sessions, 'session-' + state.sessions.length];
    writePointer();
    event('rewrote ' + state.environmentId + ' ' + state.sessions.join(','));
  });
  process.once('SIGTERM', () => {
    event((state.owns ? 'kept ' : 'archived ') + state.environmentId);
    if (existsSync(join(dir, 'fixture-slow-exit'))) setTimeout(() => process.exit(0), 3200);
    else process.exit(0);
  });
  setInterval(() => {}, 1000);
} else if (tool === 'codex' && args.join(' ') === '--version') {
  console.log('codex-cli ' + installedVersion);
} else if (tool === 'codex' && args.join(' ') === 'app-server daemon version') {
  if (!existsSync(socket) || !existsSync(record)) process.exit(1);
  console.log(
    JSON.stringify({
      status: 'running',
      backend: 'pid',
      socketPath: socket,
      cliVersion: installedVersion,
      managedCodexVersion: managedVersion,
      appServerVersion: fixtureVersion('fixture-serving-version', managedVersion),
    }),
  );
} else if (tool === 'codex' && args.includes('stdio://')) {
  const lines = createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    const { id, method } = JSON.parse(line);
    if (method === 'initialize') console.log(JSON.stringify({ id, result: {} }));
    if (method === 'account/read')
      console.log(
        JSON.stringify({ id, result: { account: email ? { type: 'chatgpt', email } : null } }),
      );
  });
} else if (tool === 'codex' && args.join(' ') === 'app-server daemon disable-remote-control') {
  writeFileSync(join(dir, 'fixture-disabled'), '1');
} else if (tool === 'codex' && args.join(' ') === 'app-server daemon stop') {
  writeFileSync(join(dir, 'fixture-native-stop'), '1');
  if (existsSync(join(dir, 'fixture-stop-fails'))) process.exit(1);
  const { pid } = JSON.parse(readFileSync(record, 'utf8'));
  process.kill(pid, 'SIGTERM');
  rmSync(record, { force: true });
} else if (
  tool === 'codex' &&
  ['app-server daemon start', 'app-server daemon restart'].includes(args.join(' '))
) {
  const restarting = args[2] === 'restart';
  if (restarting) {
    const previous = JSON.parse(readFileSync(record, 'utf8'));
    process.kill(previous.pid, 'SIGTERM');
    for (let i = 0; i < 100 && existsSync(socket); i++)
      await new Promise((done) => setTimeout(done, 10));
    rmSync(record, { force: true });
  }
  if (existsSync(join(dir, 'fixture-missing-standalone'))) {
    console.error('managed standalone Codex install not found under this profile');
    process.exit(1);
  }
  if (existsSync(record)) throw new Error('Stale Codex PID record prevented native start.');
  mkdirSync(join(dir, 'app-server-daemon'), { recursive: true });
  mkdirSync(control, { recursive: true });
  const child = spawn(process.execPath, [import.meta.filename, 'codex', 'app-server', 'serve'], {
    detached: true,
    env: process.env,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const ready = once(child, 'message', { signal: AbortSignal.timeout(5000) });
  child.unref();
  if (existsSync(join(dir, 'fixture-slow-start'))) {
    writeFileSync(join(dir, 'fixture-starting'), String(child.pid));
    await new Promise((done) => setTimeout(done, 1700));
  }
  const processStartTime = execFileSync('ps', ['-p', String(child.pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: existsSync(join(dir, 'fixture-canonical-stamp'))
      ? { ...process.env, LC_ALL: 'C' }
      : process.env,
  }).trim();
  writeFileSync(record, JSON.stringify({ pid: child.pid, processStartTime }));
  try {
    assert.equal((await ready)[0], 'listening');
  } finally {
    if (child.connected) child.disconnect();
  }
  console.log(JSON.stringify({ status: restarting ? 'restarted' : 'started', pid: child.pid }));
} else if (tool === 'codex' && (direct || args.join(' ') === 'app-server serve')) {
  rmSync(socket, { force: true });
  const server = createServer();
  const ws = new WebSocketServer({ server });
  const serving = direct ? installedVersion : managedVersion;
  writeFileSync(join(dir, 'fixture-serving-version'), serving);
  let status = 'disabled';
  ws.on('connection', (connection) => {
    let initialized = false;
    let foreignSession = false;
    connection.on('message', (raw) => {
      const { id, method, params } = JSON.parse(raw);
      if (method === 'initialized') {
        initialized = true;
        return;
      }
      let result = {};
      if (method === 'initialize') {
        if (!params.capabilities.experimentalApi)
          throw new Error('Experimental handshake missing.');
        result = {
          userAgent: 'dojo/' + serving,
          codexHome: dir,
        };
      } else if (!initialized) throw new Error('Initialized notification missing.');
      else if (method === 'remoteControl/enable') {
        if (params.ephemeral !== true) throw new Error('Dojo must only request a runtime relay.');
        if (existsSync(join(dir, 'fixture-relay-refused'))) {
          connection.send(
            JSON.stringify({
              id,
              error: {
                code: -32600,
                message:
                  {
                    policy: 'remote control is disabled by managed requirements',
                    database:
                      'remote control cannot be enabled because sqlite state db is unavailable',
                  }[readFileSync(join(dir, 'fixture-relay-refused'), 'utf8')] ??
                  'Private fixture reason must not be displayed',
              },
            }),
          );
          return;
        }
        status = 'connected';
        result = { status, environmentId: email };
      } else if (method === 'configRequirements/read') result = { requirements: null };
      else if (method === 'remoteControl/status/read')
        result = { status, environmentId: status === 'connected' ? email : null };
      else if (method === 'remoteControl/pairing/start') {
        assert.equal(status, 'connected');
        writeFileSync(join(dir, 'fixture-pair-called'), params.manualCode ? 'desktop' : 'phone');
        result = {
          environmentId: email,
          pairingCode: 'SYNTHETIC-PHONE-CODE',
          manualPairingCode: params.manualCode ? 'DEMO-ONLY' : null,
          expiresAt: Math.floor(Date.now() / 1000) + 90,
        };
      } else if (method === 'remoteControl/client/list')
        result = { data: [{ deviceType: 'desktop' }, { deviceType: 'phone' }], nextCursor: null };
      else if (method === 'account/read') {
        foreignSession = existsSync(join(dir, 'fixture-foreign-socket'));
        result = {
          account: email
            ? {
                type: 'chatgpt',
                email: foreignSession ? 'other@example.invalid' : email,
                workspaceName: existsSync(join(dir, 'fixture-other-workspace'))
                  ? 'Other fixture workspace'
                  : 'Fixture workspace',
              }
            : null,
        };
      } else if (method === 'account/rateLimits/read') {
        const now = Math.floor(Date.now() / 1000),
          weekly = { usedPercent: 27, windowDurationMins: 10080, resetsAt: now + 604800 };
        if (existsSync(join(dir, 'fixture-quotas-offline'))) {
          writeFileSync(join(dir, 'fixture-quotas-attempt'), '1');
          connection.send(
            JSON.stringify({
              id,
              error: { code: -32000, message: 'Synthetic rate limits unavailable' },
            }),
          );
          return;
        }
        if (existsSync(join(dir, 'fixture-short-window'))) {
          writeFileSync(join(dir, 'fixture-short-window-read'), '1');
          result = {
            rateLimits: {
              primary: { usedPercent: 50, windowDurationMins: 15, resetsAt: now + 900 },
              secondary: null,
            },
          };
        } else {
          result = {
            rateLimits: existsSync(join(dir, 'fixture-relay-refused'))
              ? {
                  primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: now + 7200 },
                  secondary: weekly,
                }
              : {
                  primary: weekly,
                  secondary: null,
                  credits: { hasCredits: true, unlimited: false, balance: '23.375' },
                  individualLimit: {
                    used: '1.125',
                    limit: '50.0',
                    remainingPercent: 98,
                    resetsAt: now + 604800,
                  },
                  spendControlReached: false,
                },
            rateLimitResetCredits: { availableCount: 0, credits: [] },
          };
        }
      } else if (method === 'thread/list' || method === 'thread/loaded/list') {
        if (existsSync(join(dir, 'fixture-old-server')))
          writeFileSync(join(dir, 'fixture-unsafe-legacy-list'), '1');
        if (foreignSession) writeFileSync(join(dir, 'fixture-foreign-thread-read'), '1');
        result = { data: [], nextCursor: null };
      } else throw new Error('Unexpected fixture RPC');
      connection.send(JSON.stringify({ id, result }));
    });
  });
  server.listen(socket, () => process.send?.('listening'));
} else process.exitCode = 2;
