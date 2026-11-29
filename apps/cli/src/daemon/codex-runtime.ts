import { z } from 'zod';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { accountEnv, accountPaths, type Account } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { compareVersions } from '../core/update.ts';
import { nativeCodexSocket } from './codex-socket.ts';
import {
  nativeCodexOwner,
  nativeSocketInUse,
  startDirectCodex,
  checkCodexEndpoint,
} from './providers.ts';
import { sameProcess, terminate, type ProcessIdentity } from './state.ts';

const numericVersion = z.string().regex(/^\d+\.\d+\.\d+$/);
export const restartResultSchema = z.object({
  before: numericVersion.optional(),
  servingVersion: numericVersion,
  installedVersion: numericVersion.optional(),
  targetVersion: numericVersion.optional(),
  alreadyRestarted: z.boolean(),
});
export class CodexRestartError extends Error {}
export type RestartResult = z.infer<typeof restartResultSchema>;
export function restartSummary(account: string, result: RestartResult) {
  const actual = result.servingVersion;
  const before =
    result.before === actual
      ? ' (same version)'
      : result.before
        ? ' (was ' + result.before + ')'
        : '';
  const title = result.alreadyRestarted
    ? 'Restart already completed for Codex '
    : 'Restarted Codex ';
  const mismatch =
    result.targetVersion && result.targetVersion !== actual
      ? ' Expected restart version ' + result.targetVersion + ' was not observed.'
      : '';
  const installed =
    result.installedVersion && result.installedVersion !== actual
      ? ' Installed CLI ' + result.installedVersion + ' differs from this server.'
      : '';
  return title + account + '. Serving ' + actual + before + '.' + mismatch + installed;
}
export type CodexManagement = 'dojo-direct' | 'dojo-native' | 'codex-managed' | 'external';
type Versions = {
  installedVersion?: string;
  managedVersion?: string;
  managerServing?: string;
  managed: boolean;
};
export type CodexRuntime = Versions & { management: CodexManagement; identity?: ProcessIdentity };
const cache = new Map<string, { at: number; value: Versions }>();
const version = (value: unknown) =>
  typeof value === 'string'
    ? /^(?:codex(?:-cli)?\s+)?(\d+\.\d+\.\d+)$/.exec(value.trim())?.[1]
    : undefined;
export const identicalProcess = (a?: ProcessIdentity, b?: ProcessIdentity) =>
  !!a &&
  !!b &&
  a.pid === b.pid &&
  a.uid === b.uid &&
  a.startTicks === b.startTicks &&
  a.bootId === b.bootId;

async function matchesNativeSocket(expected: string, reported: unknown) {
  if (
    typeof reported !== 'string' ||
    !isAbsolute(reported) ||
    basename(reported) !== basename(expected)
  )
    return false;
  // Canonicalize the directory: opening a Unix socket as a regular file is unsupported on macOS.
  if ((await realpath(dirname(reported))) !== (await realpath(dirname(expected)))) return false;
  const node = await lstat(expected);
  return node.isSocket() && node.uid === process.getuid?.();
}

async function versions(
  c: Context,
  a: Account,
  probeNative: boolean,
  force: boolean,
): Promise<Versions> {
  const key = JSON.stringify([accountPaths(c, a).config, probeNative]);
  const saved = cache.get(key);
  if (!force && saved && Date.now() - saved.at < 30_000) return saved.value;
  const opts = { env: accountEnv(c, a), cwd: c.paths.home, signal: c.signal, timeoutMs: 3000 };
  const result: Versions = { managed: false };
  if (probeNative) {
    try {
      const reply = await c.runner.spawn(['codex', 'app-server', 'daemon', 'version'], opts);
      if (reply.code === 0) {
        const row = JSON.parse(reply.stdout);
        if (
          row.status === 'running' &&
          (await matchesNativeSocket(nativeCodexSocket(c, a), row.socketPath))
        ) {
          result.managed = row.backend === 'pid';
          result.managerServing = version(row.appServerVersion);
          result.managedVersion = version(row.managedCodexVersion);
          result.installedVersion = version(row.cliVersion);
        }
      }
    } catch {
      c.signal.throwIfAborted();
    }
  }
  if (!result.installedVersion) {
    try {
      const reply = await c.runner.spawn(['codex', '--version'], opts);
      if (reply.code === 0) result.installedVersion = version(reply.stdout);
    } catch {
      c.signal.throwIfAborted();
    }
  }
  cache.set(key, { at: Date.now(), value: result });
  return result;
}

export async function inspectCodexRuntime(
  c: Context,
  a: Account,
  owned: ProcessIdentity | undefined,
  force = false,
): Promise<CodexRuntime> {
  if (owned?.codexTransport === 'direct' && (await sameProcess(c, owned)))
    return { ...(await versions(c, a, false, force)), management: 'dojo-direct', identity: owned };
  const native = await nativeCodexOwner(c, a).catch(() => {
    c.signal.throwIfAborted();
    return undefined;
  });
  const detected = await versions(c, a, !!native, force);
  if (identicalProcess(owned, native))
    return { ...detected, management: 'dojo-native', identity: native };
  if (native && detected.managed && detected.managerServing)
    return { ...detected, management: 'codex-managed', identity: native };
  return { ...detected, management: 'external' };
}
export function runtimeDetails(
  a: Account,
  r: CodexRuntime,
  serving?: string,
  peerPid?: number,
): {
  management: CodexManagement;
  installedVersion?: string;
  managedVersion?: string;
  restartToken?: string;
  restartHint?: string;
  restartVersion?: string;
} {
  const common = {
    management: r.management,
    installedVersion: r.installedVersion,
    managedVersion: r.managedVersion,
  };
  if (r.management === 'external' || !r.identity || r.identity.pid !== peerPid)
    return {
      ...common,
      management: 'external',
      restartHint:
        'This app-server is owned by another client. Fully quit and reopen that client. On macOS, use Codex Settings → Connections → Control this Mac for host access.',
    };
  const target = r.management === 'dojo-direct' ? r.installedVersion : r.managedVersion;
  if (!serving || !target || (r.managerServing && r.managerServing !== serving))
    return {
      ...common,
      restartHint:
        'The serving process or restart version could not be verified. Refresh Codex status before restarting.',
    };
  if (compareVersions(target, serving) < 0)
    return {
      ...common,
      restartHint:
        'The available restart binary is older than the serving app-server. Update the Codex installation first.',
    };
  const token = createHash('sha256')
    .update(
      JSON.stringify([
        a.name,
        a.email?.toLowerCase(),
        r.management,
        r.identity.uid,
        r.identity.pid,
        r.identity.bootId,
        r.identity.startTicks,
        serving,
        target,
        r.installedVersion,
      ]),
    )
    .digest('hex');
  const hint =
    r.management !== 'dojo-direct' && r.installedVersion !== target
      ? 'The native manager will load ' +
        target +
        '; update its standalone package to use the installed CLI version.'
      : undefined;
  return { ...common, restartToken: token, restartHint: hint, restartVersion: target };
}
export async function restartVerifiedCodex(
  c: Context,
  a: Account,
  owned: ProcessIdentity | undefined,
  expected: string,
  checkActive: () => void,
) {
  const peer = await checkCodexEndpoint(c, a),
    before = peer.version;
  const runtime = await inspectCodexRuntime(c, a, owned, true);
  if (!before)
    throw new CodexRestartError(
      'Cannot verify the serving Codex version. Refresh the account first.',
    );
  const info = runtimeDetails(a, runtime, before, peer.pid);
  if (!info.restartToken || !info.restartVersion)
    throw new CodexRestartError(
      info.restartHint ?? 'This app-server is not verifiably restartable.',
    );
  if (info.restartToken !== expected || !runtime.identity)
    throw new CodexRestartError(
      'The Codex process or installation changed. Refresh and confirm the current account again.',
    );
  const env = accountEnv(c, a);
  let launched: ProcessIdentity;
  if (runtime.management === 'dojo-direct') {
    if (await nativeSocketInUse(c, a))
      throw new CodexRestartError(
        'Another app-server is using the native socket for this account. Close its owner before restarting the Dojo worker.',
      );
    if (!(await sameProcess(c, runtime.identity)))
      throw new CodexRestartError('The Dojo worker changed before restart. Refresh the account.');
    checkActive();
    await terminate(c, runtime.identity);
    checkActive();
    launched = await startDirectCodex(c, a, true);
  } else {
    if (
      !identicalProcess(await nativeCodexOwner(c, a), runtime.identity) ||
      !(await sameProcess(c, runtime.identity))
    )
      throw new CodexRestartError('Codex ownership changed before restart. Refresh and retry.');
    checkActive();
    const run = await c.runner.spawn(['codex', 'app-server', 'daemon', 'restart'], {
      cwd: c.paths.home,
      env,
      signal: c.signal,
      timeoutMs: 35_000,
    });
    let reply;
    try {
      reply = JSON.parse(run.stdout);
    } catch {}
    const current = await nativeCodexOwner(c, a);
    if (
      run.code !== 0 ||
      reply?.status !== 'restarted' ||
      !current ||
      current.pid !== reply.pid ||
      identicalProcess(current, runtime.identity)
    )
      throw new CodexRestartError(
        'Codex did not confirm a replacement process. Refresh its status before retrying.',
      );
    launched = current;
  }
  return {
    before,
    expectedVersion: info.restartVersion!,
    installedVersion: runtime.installedVersion,
    launched,
    replacement: runtime.management === 'codex-managed' ? undefined : launched,
  };
}
