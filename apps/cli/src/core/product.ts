import { realpath, stat } from 'node:fs/promises';
import { readJson } from './files.ts';
import { z } from 'zod';
import type { Context } from './context.ts';

export const productId = 'dojo-next';
export const productVersion = z.string().regex(/^\d+\.\d+\.\d+$/);
const identity = z.object({
  product: z.literal(productId),
  version: productVersion,
  stage: z.enum(['prerelease', 'stable']).optional(),
});
export type Lineage = 'current' | 'pilot' | 'legacy' | 'unknown';
export type ProductProbe = { lineage: Lineage; version?: string; stage?: 'prerelease' | 'stable' };

export function identifyProduct(output: string, help = ''): ProductProbe {
  try {
    const value = identity.safeParse(JSON.parse(output));
    if (value.success)
      return { lineage: 'current', version: value.data.version, stage: value.data.stage };
  } catch {
    /* Earlier binaries print only the semantic version. */
  }
  const parsed = productVersion.safeParse(output.trim());
  if (!parsed.success) return { lineage: 'unknown' };
  const version = parsed.data;
  if (
    version === '2.0.0' &&
    help.includes('A local launcher for Claude and Codex accounts.') &&
    /^\s+host\b/m.test(help) &&
    /^\s+session\b/m.test(help) &&
    /^\s+daemon\b/m.test(help)
  )
    return { lineage: 'pilot', version };
  if (
    version.startsWith('1.') &&
    help.includes('Open the dojo app, set up your laptop, and manage Kaizen devboxes.') &&
    /^\s+--no-open\s+Serve the dojo app from this command and print its URL$/m.test(help) &&
    /^\s+devbox\s+Create and manage your Coder devboxes$/m.test(help) &&
    /^\s+status\s+Show your setup and a table of your devboxes\b/m.test(help)
  )
    return { lineage: 'legacy', version };
  return { lineage: 'unknown', version };
}

export async function probeExecutable(context: Context, file: string): Promise<ProductProbe> {
  const run = async (args: string[]) => {
    const r = await context.runner.spawn([file, ...args], {
      env: { ...context.env, DOJO_NO_UPDATE: '1' },
      signal: context.signal,
      timeoutMs: 10_000,
    });
    return r.code === 0 ? r.stdout.trim() : '';
  };
  const raw = await run(['--json', 'version']);
  const preliminary = identifyProduct(raw);
  if (preliminary.lineage === 'current') return preliminary;
  const version = preliminary.version ?? (await run(['version']));
  return identifyProduct(
    version,
    productVersion.safeParse(version).success ? await run(['--help']) : '',
  );
}

// A missing destination is not a fresh installation when an earlier service can still launch it.
export const existingServiceEvidence = `[ -d "$HOME/.config/dojo" ] || [ -e "$HOME/.config/systemd/user/dojo.service" ] || [ -e "$HOME/Library/LaunchAgents/local.dojo.daemon.plist" ] || [ -e "$HOME/.dojo/daemon/installed" ] || [ -S "$HOME/.dojo/daemon/control.sock" ] || command -v dojo >/dev/null 2>&1 || {
  for hook in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.tmux.conf.local"; do
    if [ -f "$hook" ] && [ ! -L "$hook" ] && grep -Fqx '# >>> dojo recovery >>>' "$hook"; then exit 0; fi
  done
  exit 1
}`;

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
    if (installed.lineage !== 'current' || installed.version !== context.version) throw error();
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
