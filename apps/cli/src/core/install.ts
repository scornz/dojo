import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { chmod, copyFile, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { createContext, type Context } from './context.ts';
import { readJson } from './files.ts';
import {
  fileDigest,
  localBundle,
  readBundleManifest,
  rememberBundle,
  verifyBundleFile,
} from './bundle.ts';
import { existingServiceEvidence, probeExecutable } from './product.ts';
import { platformTarget } from './env.ts';
import { defaultPreviewUpdates } from './update-policy.ts';
import { acquireLock } from './lock.ts';
import { compareVersions, releaseVersionSchema } from './update.ts';

export async function installBootstrap(
  context: Context,
  source = process.execPath,
  manifestPath?: string,
  rememberSource = false,
  replaceLegacy = false,
): Promise<void> {
  releaseVersionSchema.parse(context.version);
  const sourceBundle =
    rememberSource && manifestPath ? await localBundle(context, dirname(manifestPath)) : undefined;
  const manifest =
    sourceBundle?.manifest ??
    (manifestPath ? await readBundleManifest(manifestPath, context.version) : undefined);
  const asset = manifest?.assets[platformTarget()];
  if (asset) await verifyBundleFile(source, asset);
  let release: (() => Promise<void>) | undefined;
  for (let attempt = 0; attempt < 60; attempt++) {
    release = await acquireLock(context.paths.updateLock);
    if (release) break;
    await setTimeout(500, undefined, { signal: context.signal });
  }
  if (!release) throw new Error('Another Dojo process is installing an update. Try again.');
  let temporary: string | undefined;
  let installed: string | undefined;
  let legacyUnlock: (() => Promise<void>) | undefined;
  try {
    const existing = await lstat(context.paths.executable).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (existing && !existing.isFile())
      throw new Error(
        'The installed path is not a regular Dojo executable. Its files were preserved.',
      );
    if (!existing) {
      const evidence = await context.runner.spawn(['/bin/sh', '-c', existingServiceEvidence], {
        env: { ...context.env, HOME: context.paths.home },
        signal: context.signal,
        timeoutMs: 5000,
      });
      if (evidence.code !== 1)
        throw new Error(
          'Dojo service or installation evidence remains, but its expected executable is missing. Restore the previous executable or retire the earlier service before installing.',
        );
    }
    const previous = existing
      ? await probeExecutable(context, context.paths.executable)
      : undefined;
    installed = previous?.version;
    if (existing && (!installed || previous?.lineage === 'unknown'))
      throw new Error(
        'The existing executable could not be identified as Dojo. Its files were preserved.',
      );
    const earlier = previous?.lineage === 'pilot' || previous?.lineage === 'legacy';
    if (earlier && !replaceLegacy)
      throw new Error(
        'An earlier Dojo installation occupies this path. Use --replace-legacy to intentionally replace it; active connections may disconnect.',
      );
    if (
      previous?.lineage === 'legacy' &&
      (await lstat(join(context.paths.home, '.config', 'dojo')).catch(
        (e: NodeJS.ErrnoException) => {
          if (e.code !== 'ENOENT') throw e;
        },
      ))
    ) {
      legacyUnlock = await acquireLock(join(context.paths.home, '.config', 'dojo', 'update.lock'));
      if (!legacyUnlock)
        throw new Error(
          'The earlier Dojo updater is active. Retry the replacement when it finishes.',
        );
    }
    const inheritedStamp =
      previous?.lineage === 'legacy'
        ? join(context.paths.home, '.config', 'dojo', 'update-stamp.json')
        : previous?.lineage === 'pilot'
          ? join(context.paths.config, 'update-stamp.json')
          : undefined;
    for (const path of [context.paths.updateStamp, ...(inheritedStamp ? [inheritedStamp] : [])]) {
      const stamp = (await readJson(path)) as { pinned_version?: unknown } | undefined;
      if (
        typeof stamp?.pinned_version === 'string' &&
        (path === inheritedStamp || stamp.pinned_version !== context.version)
      )
        throw new Error(
          'The installed release pin conflicts with this preview. No binary was replaced.',
        );
    }
    if (
      previous?.lineage === 'current' &&
      installed &&
      compareVersions(installed, context.version) > 0
    )
      throw new Error('A newer Dojo version is installed. No binary was replaced.');
    const replace =
      !installed ||
      earlier ||
      (asset
        ? (await fileDigest(context.paths.executable)) !== asset.sha256
        : installed !== context.version);
    if (replace) {
      await mkdir(context.paths.bin, { recursive: true });
      temporary = `${context.paths.bin}/.dojo-install-${randomUUID()}`;
      await copyFile(source, temporary);
      await chmod(temporary, 0o755);
      if (asset) await verifyBundleFile(temporary, asset);
      context.signal.throwIfAborted();
      const current = await lstat(context.paths.executable).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (
        current?.dev !== existing?.dev ||
        current?.ino !== existing?.ino ||
        current?.mtimeMs !== existing?.mtimeMs
      )
        throw new Error(
          'The installed executable changed during verification. Retry before replacing it.',
        );
      let stopped = false;
      if (previous?.lineage === 'legacy') {
        const { retireLegacyService } = await import('../daemon/install.ts');
        await retireLegacyService(context);
      }
      if (installed && previous?.lineage !== 'legacy') {
        const { daemonStatus } = await import('../daemon/control.ts');
        if ((await daemonStatus(context)).daemon) {
          const { stopInstalledDaemon } = await import('../daemon/install.ts');
          await stopInstalledDaemon(context);
          stopped = true;
        }
      }
      try {
        context.signal.throwIfAborted();
        await rename(temporary, context.paths.executable);
      } catch (error) {
        if (stopped) {
          const { startInstalledDaemon } = await import('../daemon/install.ts');
          await startInstalledDaemon(
            createContext({ paths: context.paths, env: context.env, version: context.version }),
          );
        }
        throw error;
      }
      temporary = undefined;
      installed = context.version;
    }
    const { prepareInstalledAccounts } = await import('../daemon/install.ts');
    await prepareInstalledAccounts(context, !existing);
    if (asset && (rememberSource || replace)) await defaultPreviewUpdates(context);
  } finally {
    if (temporary) await rm(temporary, { force: true });
    try {
      await legacyUnlock?.();
    } finally {
      await release();
    }
  }
  const result = await context.runner.spawn([context.paths.executable, 'daemon', 'install'], {
    cwd: context.paths.home,
    // The installer suppresses its own checks. The registered service follows this machine’s setting.
    env: { ...context.env, DOJO_NO_UPDATE: undefined },
    signal: context.signal,
    timeoutMs: 90_000,
  });
  if (result.code !== 0)
    throw new Error(result.stderr.trim() || 'Dojo could not install its daemon.');
  if (asset) await verifyBundleFile(context.paths.executable, asset);
  if (sourceBundle) await rememberBundle(context, sourceBundle);
  context.stdout(`Installed dojo ${installed} in ${context.paths.bin}.`);
}
