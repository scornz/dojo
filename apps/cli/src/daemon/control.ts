import { projectFolders } from './claude-projects.ts';
import { productId } from '../core/product.ts';
import { CodexRestartError } from './codex-runtime.ts';
import { CodexServiceError } from './providers.ts';
import { claudeReportSchema } from '../usage/reading.ts';
import { invalidateCodexSessions } from '../sessions/codex.ts';
import { SessionController, SessionError, type SessionAction } from '../sessions/controller.ts';
import { createConnection, createServer, type Socket } from 'node:net';
import { chmod, readdir, rm } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { accountSchema, readConfig } from '../accounts/config.ts';
import { createContext, type Context } from '../core/context.ts';
import { writeJson } from '../core/files.ts';
import { acquireLock } from '../core/lock.ts';
import {
  daemonPaths,
  prepareDirectory,
  processIdentity,
  readIdentity,
  sameProcess,
  type ProcessIdentity,
} from './state.ts';
import { Supervisor, type DaemonStatus } from './supervisor.ts';
import { hostname } from 'node:os';
import { recoveryStopped } from './recovery.ts';
import { checkForUpdate, releaseVersionSchema } from '../core/update.ts';

type Method =
  | 'status'
  | 'reconcile'
  | 'account/stop'
  | 'account/restart'
  | 'shutdown'
  | 'handover'
  | 'usage/refresh'
  | 'sessions/list'
  | `sessions/${SessionAction}`;
export async function daemonRequest(
  context: Context,
  method: Method,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(daemonPaths(context).socket);
    const timer = setTimeout(
      () => socket.destroy(new Error('Dojo daemon ' + method + ' timed out.')),
      method === 'status' ? 5_000 : method === 'usage/refresh' ? 45_000 : 120_000,
    );
    const abort = () => socket.destroy(new Error('Cancelled.'));
    context.signal.addEventListener('abort', abort, { once: true });
    if (context.signal.aborted) abort();
    let content = '';
    socket.setEncoding('utf8');
    socket.once('error', reject);
    socket.once('close', () => {
      clearTimeout(timer);
      context.signal.removeEventListener('abort', abort);
      if (!content.includes('\n'))
        reject(
          Object.assign(new Error('Dojo daemon closed the connection before responding.'), {
            code: 'ECONNRESET',
          }),
        );
    });
    socket.once('connect', () =>
      socket.write(JSON.stringify({ schema: 1, method, params }) + '\n'),
    );
    socket.on('data', (part: string) => {
      content += part;
      if (content.length > 1024 * 1024) {
        socket.destroy(new Error('Dojo daemon response exceeded the size limit.'));
        return;
      }
      const end = content.indexOf('\n');
      if (end < 0) return;
      try {
        const response = JSON.parse(content.slice(0, end));
        if (!response.ok) throw new Error(response.error ?? 'Dojo daemon request failed.');
        resolve(response.result);
      } catch (error) {
        reject(error);
      } finally {
        socket.destroy();
      }
    });
  });
}

function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ECONNREFUSED';
}

export async function daemonStatus(context: Context): Promise<DaemonStatus> {
  try {
    return (await daemonRequest(context, 'status')) as DaemonStatus;
  } catch (error) {
    if (!absent(error)) throw error;
  }
  const config = await readConfig(context);
  return {
    schema: 1,
    host: hostname(),
    daemon: null,
    accounts: config.accounts.map((a) => ({
      ...(a.tool === 'claude' && {
        rcProjects: projectFolders(a, config.hostFolder).map((p) => ({
          ...p,
          state: 'stopped' as const,
        })),
      }),
      ...a,
      server: { state: 'stopped' },
    })),
    updatedAt: new Date().toISOString(),
  };
}

async function waitLock(context: Context, path: string): Promise<() => Promise<void>> {
  for (let i = 0; i < 100; i++) {
    const lock = await acquireLock(path);
    if (lock) return lock;
    await pause(100, undefined, { signal: context.signal });
  }
  throw new Error('Another process is managing the Dojo daemon. Try again.');
}

export async function ensureDaemon(context: Context): Promise<DaemonStatus> {
  await prepareDirectory(context);
  const release = await waitLock(context, daemonPaths(context).startLock);
  try {
    const old = await daemonStatus(context);
    if (old.daemon && old.daemon.product !== productId)
      throw new Error(
        'Another Dojo product owns this service. Use the verified installer for a deliberate replacement.',
      );
    // A daemon of another version exits once it sees the updated binary and leaves its servers
    // for the next daemon. Stopping it here would stop them too.
    if (old.daemon) return old;
    const child = context.runner.start([process.execPath, 'daemon', 'run'], {
      env: context.env,
      cwd: context.paths.home,
      stdio: 'ignore',
      detached: true,
    });
    void child.completion.catch(() => {});
    if (!child.pid) await child.completion;
    for (let i = 0; i < 100; i++) {
      const status = await daemonStatus(context);
      if (status.daemon?.product === productId && status.daemon.version === context.version)
        return status;
      await pause(100, undefined, { signal: context.signal });
    }
    throw new Error('Dojo daemon did not start.');
  } finally {
    await release();
  }
}

async function signalRecordedDaemon(context: Context, original: ProcessIdentity): Promise<void> {
  if (!(await sameProcess(context, original))) return;
  const report = await context.runner.spawn(
    ['ps', '-ww', '-p', String(original.pid), '-o', 'args='],
    { env: context.env, timeoutMs: 3000 },
  );
  if (!(await sameProcess(context, original))) return;
  const command = report.stdout.trim();
  if (
    report.code !== 0 ||
    ![context.paths.executable, process.execPath, 'dojo'].some(
      (exe) => command === exe + ' daemon run',
    )
  )
    throw new Error('Could not verify the daemon process after its socket disappeared.');
  try {
    process.kill(original.pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

async function stopRecordedWorkers(context: Context): Promise<void> {
  const paths = daemonPaths(context);
  try {
    if (!(await readdir(paths.children)).length) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  // A crash can leave detached workers. Claim the daemon run lock before reclaiming them.
  const release = await waitLock(context, paths.lock);
  try {
    await new Supervisor(context).stopAll();
  } finally {
    await release();
  }
}

// With handOver, the daemon exits and leaves its servers for the next daemon to adopt, as after an
// automatic update. Then it returns false if no daemon took the request, as an older one cannot.
export async function stopDaemon(context: Context, handOver = false): Promise<boolean> {
  const original = await readIdentity(context, daemonPaths(context).pid);
  let acknowledged = false;
  try {
    await daemonRequest(context, handOver ? 'handover' : 'shutdown');
    acknowledged = true;
  } catch (error) {
    if (handOver) return false;
    const code = (error as NodeJS.ErrnoException).code;
    if (!absent(error) && code !== 'ECONNRESET' && code !== 'EPIPE') throw error;
    if (original) await signalRecordedDaemon(context, original);
  }
  if (original) {
    const deadline = Date.now() + 60_000;
    while (await sameProcess(context, original)) {
      if (Date.now() >= deadline) throw new Error('The daemon did not stop.');
      await pause(100, undefined, { signal: context.signal });
    }
  }
  if (!acknowledged) await stopRecordedWorkers(context);
  return true;
}

export async function runDaemon(context: Context): Promise<void> {
  await prepareDirectory(context);
  const paths = daemonPaths(context);
  const release = await acquireLock(paths.lock);
  if (!release) throw new Error('A Dojo daemon is already running.');
  // Child registration and teardown must both finish if a service signal cancels the daemon.
  const lifecycle = createContext({
    paths: context.paths,
    env: context.env,
    version: context.version,
  });
  const supervisor = new Supervisor(context, lifecycle);
  const sessions = new SessionController(
    context,
    () =>
      supervisor
        .snapshot()
        .accounts.find((a) => a.tool === 'codex' && a.name === 'main' && a.auth === 'signed_in')
        ?.email,
  );
  const done = new AbortController();
  const signal = AbortSignal.any([context.signal, done.signal]);
  const peers = new Set<Socket>();
  const terminate = () => context.cancel();
  process.on('SIGTERM', terminate);
  async function dispatch(msg: {
    schema?: unknown;
    method?: unknown;
    params?: unknown;
  }): Promise<unknown> {
    signal.throwIfAborted();
    if (msg.schema !== 1) throw new Error('Unsupported request schema.');
    switch (msg.method) {
      case 'status':
        return supervisor.snapshot();
      case 'usage/refresh': {
        const account = accountSchema.parse(msg.params);
        if (account.tool !== 'claude')
          throw new Error('Only Claude supports a native usage refresh.');
        return supervisor.refreshClaudeUsage(
          account.name,
          true,
          (msg.params as { background?: boolean })?.background === true,
        );
      }
      case 'usage/claude': {
        const report = claudeReportSchema.parse(msg.params);
        await supervisor.recordClaudeUsage(
          report.configDirectory,
          report.observedAt ?? report.usage!.observedAt,
          report.usage,
        );
        return {};
      }
      case 'account/restart': {
        const account = accountSchema.parse(msg.params);
        const expected = (msg.params as { expectedProcess?: unknown }).expectedProcess;
        if (
          account.tool !== 'codex' ||
          typeof expected !== 'string' ||
          !/^[a-f0-9]{64}$/.test(expected)
        )
          throw new Error('Invalid account restart request.');
        const outcome = await supervisor.restartCodex(account.name, expected);
        invalidateCodexSessions(context, account);
        return outcome;
      }
      case 'account/stop':
        await supervisor.stopAccount(accountSchema.parse(msg.params));
        return supervisor.snapshot();
      case 'reconcile': {
        const a =
          msg.params && Object.keys(msg.params).length
            ? accountSchema.parse(msg.params)
            : undefined;
        await supervisor.reconcile(true, a);
        return supervisor.snapshot();
      }
      case 'sessions/list':
        return sessions.list();
      case 'sessions/resume':
      case 'sessions/continue':
      case 'sessions/close': {
        const params = msg.params as { account?: unknown; value?: unknown; folder?: unknown };
        if (
          typeof params?.account !== 'string' ||
          typeof params?.value !== 'string' ||
          (params.folder !== undefined && typeof params.folder !== 'string')
        )
          throw new SessionError('Invalid session arguments.');
        return sessions.mutate(
          msg.method.slice('sessions/'.length) as SessionAction,
          params.account,
          params.value,
          params.folder,
        );
      }
      case 'shutdown':
        await supervisor.stopAll();
        return { stopped: true };
      // The daemon exits below and leaves its servers running, as after an update.
      case 'handover':
        return {};
      default:
        throw new Error('Unknown daemon request.');
    }
  }
  const server = createServer((socket) => {
    peers.add(socket);
    socket.once('close', () => peers.delete(socket));
    socket.on('error', () => {});
    socket.setTimeout(5_000, () => socket.destroy());
    socket.setEncoding('utf8');
    let text = '';
    const receive = (part: string) => {
      text += part;
      if (text.length > 64 * 1024) {
        socket.destroy();
        return;
      }
      const end = text.indexOf('\n');
      if (end < 0) return;
      socket.off('data', receive);
      socket.setTimeout(0);
      void (async () => {
        try {
          const msg = JSON.parse(text.slice(0, end)) as Parameters<typeof dispatch>[0];
          const result = await dispatch(msg);
          if (msg.method === 'usage/claude') {
            socket.end();
            return;
          }
          socket.end(JSON.stringify({ ok: true, result }) + '\n', () => {
            if (msg.method === 'shutdown' || msg.method === 'handover') done.abort();
          });
        } catch (error) {
          if (signal.aborted) socket.destroy();
          else
            socket.end(
              JSON.stringify({
                ok: false,
                error:
                  error instanceof SessionError ||
                  error instanceof CodexRestartError ||
                  error instanceof CodexServiceError
                    ? error.message
                    : 'Daemon request failed.',
              }) + '\n',
            );
        }
      })();
    };
    socket.on('data', receive);
  });
  try {
    await rm(paths.socket, { force: true });
    const identity = await processIdentity(context, process.pid);
    if (!identity) throw new Error('Cannot identify the daemon process.');
    await writeJson(paths.pid, { ...identity, product: productId, version: context.version });
    if (context.env.DOJO_RECOVERY === '1' && (await recoveryStopped(context))) return;
    if (signal.aborted) return;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(paths.socket, resolve);
    });
    await chmod(paths.socket, 0o600);
    let nextUpdate = 0;
    while (!signal.aborted) {
      try {
        await supervisor.reconcile();
        const report = await sessions.list(false);
        supervisor.setSessions(report.live, report.unavailable);
      } catch {
        if (!signal.aborted) context.stderr('Dojo could not reconcile its configuration.');
      }
      if (!signal.aborted && context.env.DOJO_NO_UPDATE !== '1' && Date.now() >= nextUpdate) {
        nextUpdate = Date.now() + 120_000;
        // After an update the daemon exits and leaves its servers running. The service or your
        // restart loop starts the new version, which adopts them.
        const changed = await checkForUpdate(context, { reexec: false });
        if (changed.updated) break;
        const installed = await context.runner
          .spawn([context.paths.executable, 'version'], {
            env: { ...context.env, DOJO_NO_UPDATE: '1' },
            signal,
            timeoutMs: 5_000,
          })
          .catch(() => undefined);
        if (
          installed?.code === 0 &&
          releaseVersionSchema.safeParse(installed.stdout.trim()).success &&
          installed.stdout.trim() !== context.version
        )
          break;
      }
      try {
        await pause(2_000, undefined, { signal });
      } catch {
        if (!signal.aborted) throw new Error('Daemon timer failed.');
      }
    }
  } finally {
    for (const peer of peers) peer.destroy();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      if (context.signal.aborted) await supervisor.stopAll(lifecycle);
    } finally {
      process.off('SIGTERM', terminate);
      await rm(paths.pid, { force: true });
      await rm(paths.socket, { force: true });
      await release();
    }
  }
}
