import {
  productId,
  productVersion,
  identifyProduct,
  probeExecutable,
  installedEntry,
} from './product.ts';
import { automaticUpdates } from './update-policy.ts';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Context } from './context.ts';
import { platformTarget, platformTargets } from './env.ts';
import { readJson, writeJson } from './files.ts';
import { acquireLock } from './lock.ts';
import { downloadReleaseAsset, findRelease } from './releases.ts';

export const releaseVersionSchema = productVersion;
// Unauthenticated GitHub API calls are limited per IP, so check at most hourly.
const updateCheckIntervalMs = 60 * 60_000;
const assetSchema = z.object({
  name: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z
    .number()
    .int()
    .positive()
    .max(250 * 1024 * 1024),
});
export const manifestSchema = z
  .object({
    schema: z.literal(1),
    product: z.literal(productId),
    stage: z.enum(['prerelease', 'stable']),
    version: releaseVersionSchema,
    published_at: z.iso.datetime(),
    assets: z.object({
      'darwin-arm64': assetSchema,
      'darwin-x64': assetSchema,
      'linux-arm64': assetSchema,
      'linux-x64': assetSchema,
    }),
  })
  .superRefine((manifest, context) => {
    for (const target of platformTargets) {
      if (manifest.assets[target].name !== `dojo-${target}`) {
        context.addIssue({
          code: 'custom',
          path: ['assets', target, 'name'],
          message: 'Asset name must match its platform.',
        });
      }
    }
  });
export type Manifest = z.infer<typeof manifestSchema>;
export const updateStampSchema = z.object({
  checked_at: z.number().optional(),
  hint_shown_at: z.number().optional(),
  pinned_version: releaseVersionSchema.optional(),
  seen_version: releaseVersionSchema.optional(),
});
export type UpdateStamp = z.infer<typeof updateStampSchema>;
export interface UpdateOptions {
  force?: boolean;
  version?: string;
  latest?: boolean;
  reexec?: boolean;
  argv?: readonly string[];
  now?: () => number;
  timeoutMs?: number;
}
export interface UpdateResult {
  updated: boolean;
  version?: string;
}
async function readDownload(path: string, maxBytes: number): Promise<Buffer> {
  if ((await stat(path)).size > maxBytes)
    throw new Error('Release download exceeded its expected size.');
  return readFile(path);
}

export function verifyAsset(data: Uint8Array, asset: z.infer<typeof assetSchema>): void {
  if (data.byteLength !== asset.size) throw new Error('Release size verification failed.');
  if (createHash('sha256').update(data).digest('hex') !== asset.sha256)
    throw new Error('Release SHA-256 verification failed.');
}

export function compareVersions(a: string, b: string): number {
  const left = releaseVersionSchema.parse(a).split('.').map(Number);
  const right = releaseVersionSchema.parse(b).split('.').map(Number);
  for (let index = 0; index < left.length; index++) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

export async function readUpdateStamp(context: Pick<Context, 'paths'>): Promise<UpdateStamp> {
  const parsed = updateStampSchema.safeParse(await readJson(context.paths.updateStamp));
  return parsed.success ? parsed.data : {};
}

export async function writeUpdateStamp(
  context: Pick<Context, 'paths'>,
  stamp: UpdateStamp,
): Promise<void> {
  await writeJson(context.paths.updateStamp, stamp);
}

async function runUpdate(context: Context, options: UpdateOptions = {}): Promise<UpdateResult> {
  if (options.version && options.latest) throw new Error('Choose --version or --latest, not both.');
  if (options.version) releaseVersionSchema.parse(options.version);
  if (context.env.DOJO_REEXEC === '1' || context.version === '0.0.0-dev') return { updated: false };
  if (!options.force && (context.env.DOJO_NO_UPDATE === '1' || !(await automaticUpdates(context))))
    return { updated: false };
  if (!(await installedEntry(context))) {
    if (options.force)
      throw new Error(
        'Run update from the installed executable of this product, or use the verified installer.',
      );
    return { updated: false };
  }
  const now = options.now?.() ?? Date.now();
  const deadline = Date.now() + (options.timeoutMs ?? (options.force ? 120_000 : 30_000));
  const remaining = (maximum: number): number => {
    const duration = Math.min(maximum, deadline - Date.now());
    if (duration <= 0) throw new Error('Update check timed out.');
    return duration;
  };
  let stamp = await readUpdateStamp(context);
  if (!options.force && stamp.checked_at && now - stamp.checked_at < updateCheckIntervalMs)
    return { updated: false };
  const release = await acquireLock(context.paths.updateLock);
  if (!release) {
    if (options.force) throw new Error('Another Dojo process is checking for updates. Try again.');
    return { updated: false };
  }
  let result: UpdateResult = { updated: false };
  let temporary: string | undefined;
  let downloads: string | undefined;
  let failure: unknown;
  try {
    stamp = await readUpdateStamp(context);
    if (!options.force && stamp.checked_at && now - stamp.checked_at < updateCheckIntervalMs)
      return result;
    stamp.checked_at = now;
    await writeJson(context.paths.updateStamp, stamp);
    const desired = options.version ?? (options.latest ? undefined : stamp.pinned_version);
    const releaseInfo = await findRelease(
      context,
      desired ? `v${desired}` : undefined,
      remaining(15_000),
    );
    const releasedVersion = releaseInfo.tagName.slice(1);
    if (desired && releasedVersion !== desired)
      throw new Error('Release tag does not match the requested version.');
    const change = compareVersions(releasedVersion, context.version);
    if (change < 0 && !desired)
      throw new Error(
        'The latest release is older than this installation; use --version for an intentional rollback.',
      );
    if (change === 0) {
      result.version = releasedVersion;
    } else {
      downloads = await mkdtemp(join(tmpdir(), 'dojo-release-'));
      const manifestPath = await downloadReleaseAsset(
        context,
        releaseInfo,
        'manifest.json',
        downloads,
        remaining(15_000),
      );
      const manifest = manifestSchema.parse(
        JSON.parse((await readDownload(manifestPath, 64 * 1024)).toString('utf8')),
      );
      if (manifest.stage !== releaseInfo.stage)
        throw new Error('Release manifest identifies a different release stage.');
      if (manifest.version !== releasedVersion)
        throw new Error('Release manifest version does not match the requested version.');
      const target = platformTarget();
      const asset = manifest.assets[target];
      const available = remaining(120_000);
      // Leave time to hash, write and launch the candidate before the update deadline.
      const verificationReserve = Math.min(20_000, Math.ceil(available / 4));
      if (available <= verificationReserve) throw new Error('Update check timed out.');
      const assetPath = await downloadReleaseAsset(
        context,
        releaseInfo,
        asset.name,
        downloads,
        available - verificationReserve,
      );
      const data = await readDownload(assetPath, asset.size);
      verifyAsset(data, asset);
      context.signal.throwIfAborted();
      await mkdir(context.paths.bin, { recursive: true });
      temporary = `${context.paths.bin}/.dojo.tmp-${randomUUID()}`;
      await writeFile(temporary, data, { mode: 0o700 });
      const smoke = await context.runner.spawn([temporary, '--json', 'version'], {
        env: { ...context.env, DOJO_NO_UPDATE: '1' },
        timeoutMs: remaining(15_000),
        signal: context.signal,
      });
      const candidate = identifyProduct(smoke.stdout);
      if (
        smoke.code !== 0 ||
        candidate?.version !== manifest.version ||
        candidate.stage !== manifest.stage
      )
        throw new Error(
          'The downloaded Dojo binary failed its launch check; the installed binary was preserved.',
        );
      await chmod(temporary, 0o755);
      context.signal.throwIfAborted();
      const incumbent = await probeExecutable(context, context.paths.executable);
      if (incumbent?.version !== context.version)
        throw new Error(
          'The installed executable does not match the running product and version. Use the verified installer.',
        );
      await rename(temporary, context.paths.executable);
      temporary = undefined;
      result = { updated: true, version: manifest.version };
      context.stderr(`dojo ${context.version} → ${manifest.version}`);
    }
    if (options.version) stamp.pinned_version = options.version;
    if (options.latest) delete stamp.pinned_version;
    await writeJson(context.paths.updateStamp, stamp);
  } catch (error) {
    context.signal.throwIfAborted();
    failure = error;
    if (options.force || !stamp.hint_shown_at || now - stamp.hint_shown_at >= 24 * 60 * 60_000) {
      context.stderr(`dojo update: ${error instanceof Error ? error.message : String(error)}`);
      stamp.hint_shown_at = now;
      await writeJson(context.paths.updateStamp, stamp);
    }
  } finally {
    if (temporary) await rm(temporary, { force: true });
    if (downloads) await rm(downloads, { recursive: true, force: true });
    await release();
  }
  if (failure && options.force)
    throw new Error('Dojo could not update; the command can be retried with dojo update.');
  if (result.updated && options.reexec !== false)
    await runInstalled(context, options.argv ?? process.argv.slice(2), {
      ...context.env,
      DOJO_REEXEC: '1',
    });
  return result;
}

// Runs the installed executable with this command line and exits with its status.
export async function runInstalled(
  context: Context,
  argv: readonly string[],
  env = context.env,
): Promise<never> {
  // The terminal already delivers Ctrl-C to the child. SIGTERM cancels this context, which stops it.
  context.interrupt = () => {};
  const child = context.runner.start([context.paths.executable, ...argv], {
    stdio: 'inherit',
    env,
  });
  process.exit((await child.completion).code);
}

export async function checkForUpdate(
  context: Context,
  options: UpdateOptions = {},
): Promise<UpdateResult> {
  try {
    return await runUpdate(context, options);
  } catch (error) {
    context.signal.throwIfAborted();
    if (options.force) throw error;
    return { updated: false };
  }
}
