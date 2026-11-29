import { realpath, stat } from 'node:fs/promises';
import { readJson } from './files.ts';
import { z } from 'zod';
import type { Context } from './context.ts';

export const productId = 'dojo';
// The internal build before the public release. It used the same paths and services, so installing
// Dojo replaces it.
export const predecessorId = 'dojo-next';
export const productVersion = z.string().regex(/^\d+\.\d+\.\d+$/);
const identity = z.object({
  product: z.enum([productId, predecessorId]),
  version: productVersion,
  stage: z.enum(['prerelease', 'stable']).optional(),
});
export type ProductIdentity = z.infer<typeof identity>;

// Returns the identity a current Dojo prints for `--json version`, or nothing for any other program.
export function identifyProduct(
  output: string,
  product: string = productId,
): ProductIdentity | undefined {
  try {
    const value = identity.safeParse(JSON.parse(output));
    if (value.success && value.data.product === product) return value.data;
  } catch {
    /* Another program. */
  }
  return undefined;
}

export async function probeExecutable(
  context: Context,
  file: string,
  product: string = productId,
): Promise<ProductIdentity | undefined> {
  const r = await context.runner.spawn([file, '--json', 'version'], {
    env: { ...context.env, DOJO_NO_UPDATE: '1' },
    signal: context.signal,
    timeoutMs: 10_000,
  });
  return r.code === 0 ? identifyProduct(r.stdout.trim(), product) : undefined;
}

// A missing destination is not a fresh installation when an earlier service can still launch it.
export const existingServiceEvidence = `[ -e "$HOME/.config/systemd/user/dojo.service" ] || [ -e "$HOME/Library/LaunchAgents/local.dojo.daemon.plist" ] || [ -e "$HOME/.dojo/daemon/installed" ] || [ -S "$HOME/.dojo/daemon/control.sock" ]`;

export async function installedEntry(context: Context): Promise<boolean> {
  try {
    return (await realpath(context.paths.executable)) === (await realpath(process.execPath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
async function ownsDrainingDaemon(context: Context): Promise<boolean> {
  const { daemonPaths, readIdentity, sameProcess } = await import('../daemon/state.ts');
  const path = daemonPaths(context).pid;
  const raw = (await readJson(path)) as
    | { product?: unknown; version?: unknown; pid?: unknown; startTicks?: unknown }
    | undefined;
  if (raw?.product !== productId || raw.version !== context.version) return false;
  const owner = await readIdentity(context, path);
  if (!owner || owner.pid !== raw.pid || owner.startTicks !== raw.startTicks) return false;
  try {
    if (process.platform === 'linux') {
      const [a, b] = await Promise.all([
        stat('/proc/self/exe'),
        stat('/proc/' + owner.pid + '/exe'),
      ]);
      if (a.dev !== b.dev || a.ino !== b.ino) return false;
    } else if (process.platform === 'darwin') {
      const file = context.runner.executablePath?.(owner.pid);
      if (!file || (await realpath(file)) !== (await realpath(process.execPath))) return false;
    } else return false;
    return await sameProcess(context, owner);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}
export async function guardAlternateService(context: Context, drainingStop = false): Promise<void> {
  if (await installedEntry(context)) return;
  const error = () =>
    new Error(
      'The installed or running Dojo belongs to a different product or version. Install this build intentionally before managing the service.',
    );
  try {
    const installed = await probeExecutable(context, context.paths.executable);
    if (installed?.version !== context.version) throw error();
  } catch (failure) {
    if ((failure as NodeJS.ErrnoException).code !== 'ENOENT') throw failure;
    const { daemonStatus } = await import('../daemon/control.ts');
    const draining = drainingStop && (await ownsDrainingDaemon(context));
    try {
      const running = (await daemonStatus(context)).daemon;
      if (running && (running.product !== productId || running.version !== context.version))
        throw error();
    } catch (e) {
      if (draining && ['EPIPE', 'ECONNRESET'].includes((e as NodeJS.ErrnoException).code ?? ''))
        return;
      throw e;
    }
  }
}
