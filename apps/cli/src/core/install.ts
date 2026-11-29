import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { chmod, copyFile, lstat, mkdir, rename, rm } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { createContext, type Context } from './context.ts';
import { readJson } from './files.ts';
import {
  fileDigest,
  forgetBundle,
  localBundle,
  readBundleManifest,
  rememberBundle,
  verifyBundleFile,
} from './bundle.ts';
import {
  existingServiceEvidence,
  installedEntry,
  predecessorId,
  probeExecutable,
} from './product.ts';
import { isPreviewBuild, platformTarget } from './env.ts';
import { defaultPreviewUpdates, forgetPreviewUpdates } from './update-policy.ts';
import { acquireLock } from './lock.ts';
import { compareVersions, releaseVersionSchema, runInstalled } from './update.ts';

export async function installBootstrap(
  context: Context,
  source = process.execPath,
  manifestPath?: string,
  rememberSource = false,
): Promise<void> {
  releaseVersionSchema.parse(context.version);
  const sourceBundle =
    rememberSource && manifestPath ? await localBundle(context, dirname(manifestPath)) : undefined;
  const manifest =
    sourceBundle?.manifest ??
    (manifestPath ? await readBundleManifest(manifestPath, context.version) : undefined);
  const asset = manifest?.assets[platformTarget()];
  if (asset) await verifyBundleFile(source, asset);
  const { daemonMode, noteStoppedDaemon } = await import('../daemon/install.ts');
  // A daemon you run yourself sees the new version and exits for your restart loop.
  const manual = (await daemonMode(context, true)) === 'manual';
  let release: (() => Promise<void>) | undefined;
  for (let attempt = 0; attempt < 60; attempt++) {
    release = await acquireLock(context.paths.updateLock);
    if (release) break;
    await setTimeout(500, undefined, { signal: context.signal });
  }
  if (!release) throw new Error('Another Dojo process is installing an update. Try again.');
  let temporary: string | undefined;
  let installed: string | undefined;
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
    const predecessor =
      existing &&
      !installed &&
      (await probeExecutable(context, context.paths.executable, predecessorId));
    if (existing && !installed && !predecessor)
      throw new Error(
        'The existing executable could not be identified as Dojo. Its files were preserved.',
      );
    const stamp = (await readJson(context.paths.updateStamp)) as
      | { pinned_version?: unknown }
      | undefined;
    if (typeof stamp?.pinned_version === 'string' && stamp.pinned_version !== context.version)
      throw new Error(
        'The installed release pin conflicts with this preview. No binary was replaced.',
      );
    if (installed && compareVersions(installed, context.version) > 0)
      throw new Error('A newer Dojo version is installed. No binary was replaced.');
    const replace =
      !installed ||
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
      if (existing && !manual) {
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
      if (predecessor) {
        await forgetBundle(context);
        await forgetPreviewUpdates(context);
      }
    }
    const { prepareInstalledAccounts } = await import('../daemon/install.ts');
    await prepareInstalledAccounts(context, !existing);
    // Unpublished preview builds keep automatic updates off; releases leave them on.
    if (isPreviewBuild) await defaultPreviewUpdates(context);
  } finally {
    if (temporary) await rm(temporary, { force: true });
    await release();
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
  if (manual) await noteStoppedDaemon(context, context.stdout);
}

// Removes the daemon service, dojo's startup hooks and status line, and the installed command.
// ~/.dojo stays, with the added accounts' sign-ins and the settings.
export async function uninstall(context: Context): Promise<void> {
  const { uninstallDaemon } = await import('../daemon/install.ts');
  await uninstallDaemon(context);
  const { removeUsageHook } = await import('../usage/install.ts');
  try {
    await removeUsageHook(context);
  } catch {
    context.stderr("dojo could not remove its status line from Claude's settings.json.");
  }
  await rm(context.paths.executable, { force: true });
}

// Homebrew and npm launch their copy with DOJO_BOOTSTRAP=1. On first run it installs itself as
// ~/.local/bin/dojo with the daemon; every run then hands off to that copy, which updates itself.
export async function handOff(context: Context, argv: readonly string[]): Promise<void> {
  if (context.env.DOJO_NO_UPDATE === '1' || (await installedEntry(context))) return;
  const installed = await probeExecutable(context, context.paths.executable).catch((error) => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
  // Keep stdout for the handed-off command, such as --json output.
  if (!installed) await installBootstrap({ ...context, stdout: context.stderr });
  await runInstalled(context, argv);
}
