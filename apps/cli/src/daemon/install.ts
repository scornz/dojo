import { installUsageHook } from '../usage/install.ts';
import { constants } from 'node:fs';
import { access, lstat, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { adoptMain } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { acquireLock } from '../core/lock.ts';
import { daemonStatus, ensureDaemon, stopDaemon } from './control.ts';
import { readManagedFile, writeManagedFile } from './managed-files.ts';
import {
  ensureRecovery,
  installRecoveryLauncher,
  planRecoveryHooks,
  resumeRecovery,
  stopRecovery,
} from './recovery.ts';
import { daemonPaths, readIdentity, sameProcess, terminate } from './state.ts';

type Backend = 'launchd' | 'systemd' | 'shell';
const service = 'dojo.service';
const label = 'local.dojo.daemon';

function installedMarker(context: Context): string {
  return join(context.paths.config, 'daemon', 'installed');
}

async function installedBackend(context: Context): Promise<Backend | undefined> {
  const backend = (await readManagedFile(installedMarker(context)))?.text.trim();
  if (backend === 'shell' || backend === 'systemd' || backend === 'launchd') return backend;
  if (backend === '1') return serviceBackend(context);
  return undefined;
}

async function serviceLock(context: Context): Promise<() => Promise<void>> {
  const release = await acquireLock(join(context.paths.config, 'install.lock'));
  if (!release) throw new Error('Another Dojo process is changing the daemon service.');
  return release;
}

function serviceEnv(context: Context): Record<string, string> {
  return {
    HOME: context.paths.home,
    PATH: context.env.PATH ?? '/usr/bin:/bin',
  };
}

function plistString(value: string): string {
  return `<string>${value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</string>`;
}

export function launchAgent(context: Context): string {
  const log = join(context.paths.config, 'daemon.log');
  const environment = Object.entries(serviceEnv(context)).map(
    ([key, value]) => `    <key>${key}</key>${plistString(value)}`,
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0"><dict>',
    `  <key>Label</key>${plistString(label)}`,
    `  <key>ProgramArguments</key><array>${plistString(context.paths.executable)}<string>daemon</string><string>run</string></array>`,
    '  <key>RunAtLoad</key><true/>',
    '  <key>KeepAlive</key><true/>',
    '  <key>EnvironmentVariables</key><dict>',
    ...environment,
    '  </dict>',
    `  <key>StandardOutPath</key>${plistString(log)}`,
    `  <key>StandardErrorPath</key>${plistString(log)}`,
    '</dict></plist>',
    '',
  ].join('\n');
}

function systemdString(value: string): string {
  return JSON.stringify(value.replaceAll('%', '%%'));
}

export function systemdUnit(context: Context): string {
  return [
    '[Unit]',
    'Description=Dojo daemon',
    '[Service]',
    'Type=exec',
    `ExecStart=${systemdString(`:${context.paths.executable}`)} daemon run`,
    ...Object.entries(serviceEnv(context)).map(
      ([key, value]) => `Environment=${systemdString(`${key}=${value}`)}`,
    ),
    'Restart=always',
    'RestartSec=2',
    'UMask=0077',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

async function serviceResult(context: Context, argv: string[]) {
  try {
    return await context.runner.spawn(argv, {
      cwd: context.paths.home,
      env: context.env,
      signal: context.signal,
      timeoutMs: 15_000,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function serviceCommand(context: Context, argv: string[]): Promise<boolean> {
  return (await serviceResult(context, argv))?.code === 0;
}

async function serviceBackend(context: Context): Promise<Backend> {
  if (process.platform === 'darwin') return 'launchd';
  if (process.platform !== 'linux')
    throw new Error('Dojo service installation supports macOS and Linux.');
  const hasSystemd = await serviceCommand(context, [
    'systemctl',
    '--user',
    'show',
    '--property=Version',
    '--value',
  ]);
  return hasSystemd ? 'systemd' : 'shell';
}

async function requireServiceCommand(
  context: Context,
  argv: string[],
  description: string,
): Promise<void> {
  if (!(await serviceCommand(context, argv))) throw new Error(`Dojo could not ${description}.`);
}

function launchDomain(): string {
  return `gui/${process.getuid?.()}`;
}

function launchAgentPath(context: Context): string {
  return join(context.paths.home, 'Library', 'LaunchAgents', `${label}.plist`);
}

async function writeLaunchAgent(context: Context): Promise<void> {
  const path = launchAgentPath(context);
  const target = `${launchDomain()}/${label}`;
  const current = await readManagedFile(path);
  const agent = launchAgent(context);
  const loaded = await serviceCommand(context, ['launchctl', 'print', target]);
  const replace = loaded && current?.text !== agent;
  if (replace) {
    await requireServiceCommand(
      context,
      ['launchctl', 'bootout', target],
      'unload its old launch agent',
    );
  }
  await writeManagedFile(path, agent, 0o644);
}

async function stopStandalone(context: Context, backend: 'launchd' | 'systemd'): Promise<void> {
  const daemon = await readIdentity(context, daemonPaths(context).pid);
  if (!daemon) return;
  const result = await serviceResult(
    context,
    backend === 'launchd'
      ? ['launchctl', 'print', `${launchDomain()}/${label}`]
      : ['systemctl', '--user', 'show', '--property=MainPID', '--value', service],
  );
  if (!result || (backend === 'systemd' && result.code !== 0)) {
    throw new Error('Dojo could not verify ownership of the installed daemon service.');
  }
  const owner =
    result.code === 0 &&
    Number(
      backend === 'launchd'
        ? result.stdout.match(/^\s*pid = (\d+)\s*$/m)?.[1]
        : result.stdout.trim(),
    );
  if (owner !== daemon.pid) await stopDaemon(context);
}

async function startBackend(context: Context, backend: Backend): Promise<void> {
  if (backend !== 'shell') await stopStandalone(context, backend);
  if (backend === 'launchd') {
    const domain = launchDomain();
    const target = `${domain}/${label}`;
    await requireServiceCommand(
      context,
      ['launchctl', 'enable', target],
      'enable its launch agent',
    );
    if (await serviceCommand(context, ['launchctl', 'print', target])) return;
    await requireServiceCommand(
      context,
      ['launchctl', 'bootstrap', domain, launchAgentPath(context)],
      'load its launch agent',
    );
  } else if (backend === 'systemd') {
    await requireServiceCommand(
      context,
      ['systemctl', '--user', 'enable', '--now', service],
      'start its user unit',
    );
  } else {
    await resumeRecovery(context);
    await ensureDaemon(context);
    await ensureRecovery(context);
  }
}

export async function startInstalledDaemon(context: Context): ReturnType<typeof ensureDaemon> {
  const release = await serviceLock(context);
  try {
    const backend = await installedBackend(context);
    if (!backend) return await ensureDaemon(context);
    await startBackend(context, backend);
    for (let attempt = 0; attempt < 100; attempt++) {
      const status = await daemonStatus(context);
      if (status.daemon) return status;
      await pause(100, undefined, { signal: context.signal });
    }
    throw new Error('Dojo daemon service did not start.');
  } finally {
    await release();
  }
}

export async function stopInstalledDaemon(context: Context): Promise<void> {
  const release = await serviceLock(context);
  try {
    const backend = await installedBackend(context);
    if (backend === 'launchd') {
      const target = `${launchDomain()}/${label}`;
      await requireServiceCommand(
        context,
        ['launchctl', 'disable', target],
        'disable its launch agent',
      );
      if (await serviceCommand(context, ['launchctl', 'print', target])) {
        await requireServiceCommand(
          context,
          ['launchctl', 'bootout', target],
          'unload its launch agent',
        );
      }
    } else if (backend === 'systemd') {
      await requireServiceCommand(
        context,
        ['systemctl', '--user', 'disable', '--now', service],
        'stop its user unit',
      );
    } else if (backend === 'shell') await stopRecovery(context);
    await stopDaemon(context);
  } finally {
    await release();
  }
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function oldProcess(context: Context, path: string, expected: string[]) {
  try {
    if (!(await lstat(path)).isFile())
      throw new Error(`Unexpected old Dojo process record at ${path}.`);
    const identity = await readIdentity(context, path);
    if (!identity) return undefined;
    const command = await readFile(`/proc/${identity.pid}/cmdline`, 'utf8');
    const args = command.split('\0').filter(Boolean);
    if (!(await sameProcess(context, identity))) return undefined;
    if (
      args.length !== expected.length ||
      !args.every((value, index) => value === expected[index])
    ) {
      throw new Error(`Could not verify ownership of the old Dojo process in ${path}.`);
    }
    return identity;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function stopOldDojo(context: Context, directory: string): Promise<void> {
  const executable = context.paths.executable;
  const recovery = await oldProcess(context, join(directory, 'recovery.pid.json'), [
    executable,
    '--no-update',
    '--json',
    'daemon',
    'recovery',
    'run',
  ]);
  const daemonArgs = [executable, 'daemon', 'run'];
  // Check both records before stopping either service, then recheck the daemon once the watchdog is gone.
  await oldProcess(context, join(directory, 'pid.json'), daemonArgs);
  // The old recovery process can start another daemon until it has stopped.
  if (recovery) {
    await terminate(context, recovery);
    if (await sameProcess(context, recovery))
      throw new Error('The old Dojo recovery process is still running.');
  }
  const daemon = await oldProcess(context, join(directory, 'pid.json'), daemonArgs);
  if (daemon) {
    await terminate(context, daemon);
    if (await sameProcess(context, daemon))
      throw new Error('The old Dojo daemon is still running.');
  }
}

export async function retireLegacyService(context: Context): Promise<void> {
  if (process.platform !== 'linux') return;
  const oldDirectory = join(context.paths.home, '.config', 'dojo', 'daemon');
  const edits = await planRecoveryHooks(context, false, true);
  await stopOldDojo(context, oldDirectory);
  for (const edit of edits) await writeManagedFile(edit.path, edit.text, edit.mode);
}

export async function prepareInstalledAccounts(
  context: Context,
  newExecutable = true,
): Promise<void> {
  const firstInstall =
    newExecutable &&
    !(await readManagedFile(installedMarker(context))) &&
    !(await directoryExists(join(context.paths.home, '.config', 'dojo')));
  await adoptMain(context, firstInstall);
}

export async function installDaemon(context: Context): Promise<Backend> {
  await access(context.paths.executable, constants.X_OK);
  const release = await serviceLock(context);
  try {
    const backend = await serviceBackend(context);
    const home = context.paths.home;
    const edits = backend === 'shell' ? await planRecoveryHooks(context, true) : [];
    await prepareInstalledAccounts(context);
    try {
      await installUsageHook(context);
    } catch {
      context.stderr('Claude usage status-line setup could not be completed.');
    }
    if (backend === 'systemd') {
      await requireServiceCommand(
        context,
        ['loginctl', 'enable-linger'],
        'enable systemd user lingering',
      );
      const path = join(home, '.config', 'systemd', 'user', service);
      const unit = systemdUnit(context);
      const existing = await readManagedFile(path);
      if (
        existing?.text !== unit &&
        (await serviceCommand(context, ['systemctl', '--user', 'is-active', '--quiet', service]))
      ) {
        // Stop before replacing so a failed reload can be retried without leaving the old unit active.
        await requireServiceCommand(
          context,
          ['systemctl', '--user', 'stop', service],
          'stop its changed user unit',
        );
      }
      await writeManagedFile(path, unit, 0o644);
      await requireServiceCommand(
        context,
        ['systemctl', '--user', 'daemon-reload'],
        'reload user units',
      );
    }
    for (const edit of edits) await writeManagedFile(edit.path, edit.text, edit.mode);
    if (backend === 'launchd') await writeLaunchAgent(context);
    else if (backend === 'shell') await installRecoveryLauncher(context);
    await startBackend(context, backend);
    await writeManagedFile(installedMarker(context), backend + '\n', 0o600);
    return backend;
  } finally {
    await release();
  }
}
