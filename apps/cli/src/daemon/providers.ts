import { createConnection } from 'node:net';
import { lstat, readFile, realpath, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { accountEnv, accountPaths, type Account } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { readManagedFile, writeManagedFile } from './managed-files.ts';
import { AppServer, CodexRpcError } from './appserver.ts';
import { setTimeout as pause } from 'node:timers/promises';
import type { ServerStatus } from './supervisor.ts';
import { ensureLaunchDirectory } from '../accounts/layout.ts';
import { accountCodexSocket, nativeCodexSocket, directCodexSocket } from './codex-socket.ts';
import { daemonPaths, processIdentity, sameProcess, type ProcessIdentity } from './state.ts';

async function claudeProjectSettings(context: Context, account: Account) {
  const file =
    account.name === 'main'
      ? join(context.paths.home, '.claude.json')
      : join(accountPaths(context, account).config, '.claude.json');
  const existing = await readManagedFile(file);
  return { file, doc: JSON.parse(existing?.text ?? '{}'), mode: existing?.mode ?? 0o600 };
}
export async function isClaudeProjectTrusted(
  context: Context,
  account: Account,
  folder: string,
): Promise<boolean> {
  const { doc } = await claudeProjectSettings(context, account);
  return doc.projects?.[folder]?.hasTrustDialogAccepted === true;
}
export async function ensureClaudeTrust(
  context: Context,
  account: Account,
  folder: string,
): Promise<string> {
  const cwd = await realpath(folder);
  if (cwd !== folder) throw new Error('The project path changed before trust was confirmed.');
  const { doc, file, mode } = await claudeProjectSettings(context, account);
  doc.projects ??= {};
  if (doc.projects[cwd]?.hasTrustDialogAccepted !== true) {
    doc.projects[cwd] = { ...doc.projects[cwd], hasTrustDialogAccepted: true };
    await writeManagedFile(file, JSON.stringify(doc, null, 2) + '\n', mode);
  }
  return cwd;
}
// Claude asks "Enable Remote Control?" once per profile and saves the answer here. Record it only
// after the user confirmed in dojo.
export async function hasRemoteControlConsent(context: Context, account: Account) {
  return (await claudeProjectSettings(context, account)).doc.remoteDialogSeen === true;
}
export async function recordRemoteControlConsent(context: Context, account: Account) {
  const { doc, file, mode } = await claudeProjectSettings(context, account);
  if (doc.remoteDialogSeen === true) return;
  doc.remoteDialogSeen = true;
  await writeManagedFile(file, JSON.stringify(doc, null, 2) + '\n', mode);
}

export async function startClaude(
  context: Context,
  account: Account,
  hostFolder: string,
  prefix: string,
  log: string,
  onExit: (code: number) => void,
): Promise<ProcessIdentity> {
  const cwd = await realpath(hostFolder);
  if (cwd !== hostFolder) throw new Error('The configured project directory changed.');
  const defaultFolder = join(context.paths.config, 'host');
  const ownedDefault = await lstat(defaultFolder).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (
    ownedDefault?.isDirectory() &&
    ownedDefault.uid === process.getuid?.() &&
    (ownedDefault.mode & 0o022) === 0 &&
    (await realpath(defaultFolder)) === cwd
  )
    await ensureClaudeTrust(context, account, cwd);
  else if (!(await isClaudeProjectTrusted(context, account, cwd)))
    throw new Error('This folder needs explicit Claude project trust.');
  await rm(log, { force: true });
  const child = context.runner.start(
    [
      'claude',
      'remote-control',
      '--spawn',
      'same-dir',
      '--remote-control-session-name-prefix',
      prefix,
      ...(prefix === account.name ? [] : ['--name', prefix]),
    ],
    { env: accountEnv(context, account), cwd, logFile: log, detached: true },
  );
  void child.completion.then((result) => onExit(result.code)).catch(() => {});
  try {
    if (!child.pid) await child.completion;
    const owned = child.pid && (await processIdentity(context, child.pid));
    if (!owned) throw new Error('Claude Remote Control exited during startup.');
    return owned;
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}

function codexRecordPath(context: Context, account: Account): string {
  return join(accountPaths(context, account).config, 'app-server-daemon', 'app-server.pid');
}

const nativeStartupTimeoutMs = 30_000;

interface NativeRecord {
  raw: string;
  pid?: number;
  processStartTime?: string;
}

async function readNativeRecord(path: string): Promise<NativeRecord | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { raw };
  }
  return {
    raw,
    pid: Number.isSafeInteger(data?.pid) && data.pid > 0 ? data.pid : undefined,
    processStartTime:
      typeof data?.processStartTime === 'string' && data.processStartTime
        ? data.processStartTime
        : undefined,
  };
}

async function socketIsListening(context: Context, path: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({
      path,
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(3_000)]),
    });
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ECONNREFUSED') resolve(false);
      else reject(error);
    });
  });
}

async function codexIdentity(
  context: Context,
  account: Account,
  record: NativeRecord | undefined,
): Promise<ProcessIdentity | undefined> {
  if (!record?.pid) return;
  const identity = await processIdentity(context, record.pid);
  if (!identity) return;
  const env = accountEnv(context, account);
  const argv = ['ps', '-ww', '-p', String(record.pid), '-o', 'lstart=', '-o', 'args='];
  const inspect = (environment: NodeJS.ProcessEnv) =>
    context.runner.spawn(argv, { env: environment, timeoutMs: 3_000, signal: context.signal });
  const start = record.processStartTime && record.processStartTime + ' ';
  const appServer = /(^|\s)app-server(\s|$)/;
  let report = await inspect(env);
  // Native records use the writer's locale. Also recognize stamps created by a C-locale service.
  if (
    report.code === 0 &&
    appServer.test(report.stdout) &&
    start &&
    !report.stdout.trim().startsWith(start) &&
    env.LC_ALL !== 'C'
  )
    report = await inspect({ ...env, LC_ALL: 'C' });
  if (!(await sameProcess(context, identity))) return;
  if (report.code !== 0)
    throw new CodexServiceError('Cannot inspect the live process in the Codex PID record.');
  const line = report.stdout.trim();
  if (!appServer.test(line)) return;
  if (!start || !line.startsWith(start))
    throw new CodexServiceError('Cannot verify the start time of the live Codex app-server.');
  return identity;
}

export async function nativeCodexOwner(c: Context, a: Account) {
  return codexIdentity(c, a, await readNativeRecord(codexRecordPath(c, a)));
}
export function nativeSocketInUse(c: Context, a: Account) {
  return socketIsListening(c, nativeCodexSocket(c, a));
}
export class CodexServiceError extends Error {}

export async function startDirectCodex(
  context: Context,
  account: Account,
  replacing = false,
): Promise<ProcessIdentity> {
  const socket = directCodexSocket(context, account);
  await ensureLaunchDirectory(context.paths.config);
  await ensureLaunchDirectory(daemonPaths(context).root);
  if (Buffer.byteLength(socket) >= 104)
    throw new CodexServiceError(
      'The private Codex socket path is too long. Use a shorter local home or account name.',
    );
  try {
    const info = await lstat(socket);
    if (!info.isSocket() || info.uid !== process.getuid?.())
      throw new CodexServiceError(
        'The private Codex socket path is occupied by an unexpected file. Check the Dojo daemon directory.',
      );
    // A terminating process can lose its verifiable identity shortly before its listener closes.
    const deadline = Date.now() + (replacing ? 2000 : 0);
    while (await socketIsListening(context, socket)) {
      if (Date.now() >= deadline)
        throw new CodexServiceError(
          'The private Codex socket is already in use. Check the existing app-server before restarting Dojo.',
        );
      await pause(50, undefined, { signal: context.signal });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const child = context.runner.start(['codex', 'app-server', '--listen', 'unix://' + socket], {
    cwd: context.paths.home,
    env: accountEnv(context, account),
    stdio: 'ignore',
    detached: true,
  });
  let ended = false;
  void child.completion
    .finally(() => {
      ended = true;
    })
    .catch(() => {});
  try {
    if (!child.pid) await child.completion;
    const identity = child.pid && (await processIdentity(context, child.pid));
    if (!identity)
      throw new CodexServiceError('The account-scoped Codex app-server exited before startup.');
    const deadline = Date.now() + 6000;
    while (!ended && Date.now() < deadline) {
      context.signal.throwIfAborted();
      let client: AppServer | undefined;
      try {
        client = await AppServer.connect(socket, context.version, {
          signal: context.signal,
          timeoutMs: 800,
        });
      } catch {
        context.signal.throwIfAborted();
      }
      if (client) {
        try {
          if (
            !client.codexHome ||
            (await realpath(client.codexHome)) !==
              (await realpath(accountPaths(context, account).config))
          )
            throw new CodexServiceError(
              'The new app-server could not confirm its selected Codex profile.',
            );
          if (client.peerPid !== identity.pid)
            throw new CodexServiceError(
              'The new Codex process could not verify ownership of its private socket.',
            );
          return { ...identity, codexTransport: 'direct' };
        } finally {
          client.close();
        }
      }
      await pause(100, undefined, { signal: context.signal });
    }
    throw new CodexServiceError(
      'The account-scoped Codex app-server did not open its private socket. Check the Codex installation and profile configuration.',
    );
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
}

export async function startCodex(
  context: Context,
  account: Account,
): Promise<ProcessIdentity | undefined> {
  const path = codexRecordPath(context, account);
  const record = await readNativeRecord(path);
  const existing = await codexIdentity(context, account, record);
  if (existing) return undefined; // Existing native services remain owned by their launcher.
  if (record) {
    // An incomplete new record can precede its server socket during native startup.
    if (!record.pid && Date.now() - (await stat(path)).mtimeMs < nativeStartupTimeoutMs)
      throw new CodexServiceError('Codex has a new incomplete process record. Try again shortly.');
    if (await socketIsListening(context, nativeCodexSocket(context, account)))
      throw new CodexServiceError('Codex has a live control socket with an unverified PID record.');
  }
  if (record?.raw !== (await readNativeRecord(path))?.raw)
    throw new CodexServiceError('The native Codex process record changed during startup.');
  if (record) await rm(path, { force: true });
  else if (await socketIsListening(context, nativeCodexSocket(context, account))) return undefined;
  const result = await context.runner.spawn(['codex', 'app-server', 'daemon', 'start'], {
    env: accountEnv(context, account),
    cwd: context.paths.home,
    timeoutMs: nativeStartupTimeoutMs,
    signal: context.signal,
  });
  if (result.code !== 0) {
    if (
      /managed standalone Codex install not found|requires the standalone install managed by the Codex installer/i.test(
        result.stderr,
      )
    )
      return startDirectCodex(context, account);
    throw new CodexServiceError(
      'Codex could not start its local app-server. Check this profile with codex app-server daemon version, then retry.',
    );
  }
  const identity = await codexIdentity(context, account, await readNativeRecord(path));
  if (!identity)
    throw new CodexServiceError(
      'Codex did not report a verifiable native app-server. Check codex app-server daemon version.',
    );
  let lifecycle;
  try {
    lifecycle = JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
  return lifecycle?.status === 'started' && lifecycle.pid === identity.pid ? identity : undefined;
}

export async function stopOwnedCodex(
  context: Context,
  account: Account,
  expected: ProcessIdentity,
): Promise<void> {
  const current = await codexIdentity(
    context,
    account,
    await readNativeRecord(codexRecordPath(context, account)),
  );
  if (
    !current ||
    current.pid !== expected.pid ||
    current.uid !== expected.uid ||
    current.bootId !== expected.bootId ||
    current.startTicks !== expected.startTicks ||
    !(await sameProcess(context, expected))
  )
    return;
  const stopped = await context.runner.spawn(['codex', 'app-server', 'daemon', 'stop'], {
    env: accountEnv(context, account),
    cwd: context.paths.home,
    timeoutMs: 30_000,
    signal: context.signal,
  });
  if (stopped.code !== 0) throw new Error('Codex could not stop its app-server.');
}

type RelayReply = {
  status: 'disabled' | 'connecting' | 'connected' | 'errored';
  environmentId?: string;
};
function relayReply(value: unknown): RelayReply | undefined {
  if (!value || typeof value !== 'object' || !('status' in value)) return;
  const { status } = value;
  if (
    status !== 'disabled' &&
    status !== 'connecting' &&
    status !== 'connected' &&
    status !== 'errored'
  )
    return;
  const environmentId = 'environmentId' in value ? value.environmentId : null;
  if (environmentId != null && typeof environmentId !== 'string') return;
  return { status, ...(typeof environmentId === 'string' && { environmentId }) };
}

const relayRetry = new Map<string, { owner: string; until: number; result: ServerStatus }>();
function relayFailure(
  error: unknown,
  operation: 'status' | 'enable',
): Pick<ServerStatus, 'relayIssue' | 'message'> {
  const rpc = error instanceof CodexRpcError ? error : undefined;
  const reason =
    rpc?.reason ??
    (rpc?.code === -32601
      ? 'unsupported'
      : rpc
        ? 'rejected'
        : error instanceof Error && error.message.endsWith('timed out.')
          ? 'timeout'
          : 'transport');
  const code = rpc?.code;
  const suffix = code === undefined ? '' : ' (' + code + ')';
  const messages = {
    managed_policy:
      'Codex Remote Control is disabled by managed requirements' +
      suffix +
      '. Check workspace policy.',
    state_database:
      'Codex Remote Control cannot use its local state database' +
      suffix +
      '. Restart the Codex app-server.',
    auth_changed:
      'Codex Remote Control authentication changed' + suffix + '. Check the active Codex account.',
    auth_required:
      'The relay could not obtain ChatGPT authentication' +
      suffix +
      '. Check the account selected in Codex.',
    api_key_auth:
      'The relay received API-key authentication' +
      suffix +
      '. In Codex, select your ChatGPT subscription account.',
    account_pending:
      'The relay is waiting for Codex to finish selecting its ChatGPT account' + suffix + '.',
    no_relay:
      'Remote Control is unavailable in this Codex app-server' +
      suffix +
      '. Check the Codex installation.',
    unsupported:
      'This Codex app-server does not support the Remote Control method' +
      suffix +
      '. Update Codex if device access is needed.',
    rejected:
      'Codex rejected the Remote Control ' +
      operation +
      ' request' +
      suffix +
      '. Check Remote Control in Codex.',
    timeout:
      'The local Codex Remote Control ' + operation + ' request timed out. Retry from Codex.',
    transport:
      'The local app-server could not complete the Remote Control ' +
      operation +
      ' request. Retry from Codex.',
  };
  return {
    relayIssue: { operation, reason, ...(code === undefined ? {} : { code }) },
    message: messages[reason],
  };
}
async function verifyCodexPeer(client: AppServer, context: Context, account: Account) {
  const identity = (await client.request('account/read', { refreshToken: false })) as {
    account?: { type?: string; email?: string };
  };
  if (
    identity.account?.type !== 'chatgpt' ||
    !account.email ||
    identity.account.email?.trim().toLowerCase() !== account.email.trim().toLowerCase()
  ) {
    throw new CodexServiceError(
      'The local app-server reports a different or signed-out account. Check the selected Codex profile.',
    );
  }
  if (
    client.codexHome &&
    (await realpath(client.codexHome)) !== (await realpath(accountPaths(context, account).config))
  ) {
    throw new CodexServiceError(
      'The local app-server reported a different Codex profile directory.',
    );
  }
}
export async function checkCodexEndpoint(context: Context, account: Account) {
  const client = await AppServer.connect(
    await accountCodexSocket(context, account),
    context.version,
    { signal: context.signal, timeoutMs: 3500 },
  );
  try {
    await verifyCodexPeer(client, context, account);
    if (!client.codexHome)
      throw new Error('The serving app-server could not confirm its selected profile directory.');
    return { version: client.providerVersion, pid: client.peerPid };
  } finally {
    client.close();
  }
}

export async function enableCodex(
  context: Context,
  account: Account,
  owned: ProcessIdentity | undefined,
  force = false,
  managerServing?: string,
): Promise<ServerStatus & { peerPid?: number }> {
  const client = await AppServer.connect(
    await accountCodexSocket(context, account),
    context.version,
    { signal: context.signal, timeoutMs: 3500 },
  );
  try {
    await verifyCodexPeer(client, context, account);
    if (
      (managerServing && client.providerVersion !== managerServing) ||
      (owned && (!client.codexHome || owned.pid !== client.peerPid))
    )
      owned = undefined;
    const metadata = {
      state: 'running' as const,
      providerVersion: client.providerVersion,
      peerPid: client.codexHome ? client.peerPid : undefined,
    };
    let operation: 'status' | 'enable' = 'status';
    const cacheKey = accountPaths(context, account).config,
      owner = JSON.stringify([account.email, owned?.pid, owned?.startTicks]);
    try {
      let status = relayReply(await client.request('remoteControl/status/read'));
      if (status?.status === 'disabled' && owned) {
        const recent = relayRetry.get(cacheKey);
        if (!force && recent?.owner === owner && recent.until > Date.now()) return recent.result;
        operation = 'enable';
        // The native enable reply carries the accepted state. The next poll observes later transitions.
        status = relayReply(await client.request('remoteControl/enable', { ephemeral: true }));
      }
      relayRetry.delete(cacheKey);
      if (status?.status === 'connected')
        return {
          ...metadata,
          relay: 'connected',
          ...(status.environmentId ? { environmentId: status.environmentId } : {}),
        };
      if (status?.status === 'connecting')
        return {
          ...metadata,
          relay: 'connecting',
          message: 'Local app-server is ready; Codex Remote Control is connecting.',
        };
      if (status?.status === 'disabled' && !owned)
        return {
          ...metadata,
          relay: 'disabled',
          message:
            'Remote access is off in the existing Codex app-server. On the host Mac, open Settings → Connections → Control this Mac.',
        };
      const result: ServerStatus = {
        ...metadata,
        relay: 'unavailable',
        relayIssue: {
          operation,
          reason:
            status?.status === 'errored'
              ? 'reported_error'
              : status?.status === 'disabled'
                ? 'still_disabled'
                : 'unknown_status',
        },
        message:
          status?.status === 'disabled'
            ? 'Codex left Remote Control disabled. Check Remote Control in Codex.'
            : status?.status === 'errored'
              ? 'Codex reported a Remote Control error without a cause. Check Remote Control in Codex.'
              : 'Codex returned an unknown Remote Control status. Check the installed CLI.',
      };
      if (status?.status === 'disabled')
        relayRetry.set(cacheKey, { owner, until: Date.now() + 5 * 60_000, result });
      return result;
    } catch (error) {
      context.signal.throwIfAborted();
      const result: ServerStatus = {
        ...metadata,
        relay: 'unavailable',
        ...relayFailure(error, operation),
      };
      if (result.relayIssue?.reason === 'rejected' && result.relayIssue.code === -32600) {
        try {
          const reply = (await client.request('configRequirements/read', {}, 750)) as {
            requirements?: { allowRemoteControl?: boolean } | null;
          } | null;
          if (reply?.requirements?.allowRemoteControl === false) {
            result.relayIssue.managedPolicyBlocksRelay = true;
            result.message =
              'Codex rejected the Remote Control ' +
              operation +
              ' request (-32600). Managed requirements explicitly disable Remote Control.';
          }
        } catch {
          context.signal.throwIfAborted();
        }
      }
      if (operation === 'enable')
        relayRetry.set(cacheKey, { owner, until: Date.now() + 5 * 60_000, result });
      return result;
    }
  } finally {
    client.close();
  }
}
