import { installUsageHook } from '../usage/install.ts';
import { constants } from 'node:fs';
import { access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { z } from 'zod';
import { editConfig, prepareConfig, readConfig } from '../accounts/config.ts';
import { prepareProfile, profileExists } from '../accounts/layout.ts';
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
import { daemonPaths, readIdentity } from './state.ts';

type Backend = 'launchd' | 'systemd' | 'shell';
const service = 'dojo.service';
const label = 'local.dojo.daemon';
const modes = z.enum(['service', 'manual']);
export type DaemonMode = z.infer<typeof modes>;
export const notRunning = 'The Dojo daemon is not running. Start it with dojo daemon run.';

// In manual mode dojo installs no service and you run `dojo daemon run` yourself. Installers read
// DOJO_DAEMON_MODE first, and installDaemon saves the mode for later installs and updates.
export async function daemonMode(context: Context, installer = false): Promise<DaemonMode> {
  const chosen = installer ? context.env.DOJO_DAEMON_MODE : undefined;
  if (chosen && !modes.safeParse(chosen).success)
    throw new Error('DOJO_DAEMON_MODE must be service or manual.');
  return (chosen as DaemonMode) || ((await readConfig(context)).daemon?.mode ?? 'service');
}

// Says how to start the daemon when none is running.
export async function noteStoppedDaemon(context: Context, print = context.stderr): Promise<void> {
  if (!(await readIdentity(context, daemonPaths(context).pid))) print(notRunning);
}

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
  // Each dojo process adds its folders to PATH again. Drop repeats so the daemon a service runs
  // writes the same unit.
  const path = new Set((context.env.PATH ?? '/usr/bin:/bin').split(':'));
  return { HOME: context.paths.home, PATH: [...path].join(':') };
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
    // systemd signals only the daemon. Servers an update leaves running wait for the next daemon,
    // and the daemon stops them itself when the service stops.
    'KillMode=process',
    'Restart=always',
    'RestartSec=2',
    'UMask=0077',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

// An automatic update replaces only the binary, so the daemon it starts brings the systemd unit
// up to date. A reload applies it without restarting the daemon or its servers.
export async function refreshUnit(context: Context): Promise<void> {
  if ((await installedBackend(context)) !== 'systemd') return;
  const path = unitPath(context);
  const unit = systemdUnit(context);
  const existing = await readManagedFile(path);
  if (!existing || existing.text === unit) return;
  await writeManagedFile(path, unit, 0o644);
  await requireServiceCommand(
    context,
    ['systemctl', '--user', 'daemon-reload'],
    'reload user units',
  );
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

function unitPath(context: Context): string {
  return join(context.paths.home, '.config', 'systemd', 'user', service);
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

// In manual mode this only reports the daemon. When it is not running, it fails, or with required
// false it says how to start it.
export async function startInstalledDaemon(
  context: Context,
  required = true,
): ReturnType<typeof ensureDaemon> {
  if ((await daemonMode(context)) === 'manual') {
    const status = await daemonStatus(context);
    if (!status.daemon && required) throw new Error(notRunning);
    if (!status.daemon) context.stderr(notRunning);
    return status;
  }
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

async function stopService(context: Context, backend?: Backend): Promise<void> {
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
}

export async function stopInstalledDaemon(context: Context): Promise<void> {
  const release = await serviceLock(context);
  try {
    await stopService(context, await installedBackend(context));
  } finally {
    await release();
  }
}

// Stops a daemon that an installed service runs, then removes the service and the recovery hooks.
// A daemon you started yourself keeps running.
async function removeService(context: Context): Promise<void> {
  const backend = await installedBackend(context);
  if (backend) await stopService(context, backend);
  for (const edit of await planRecoveryHooks(context, false))
    await writeManagedFile(edit.path, edit.text, edit.mode);
  await rm(launchAgentPath(context), { force: true });
  await rm(unitPath(context), { force: true });
  if (backend === 'systemd')
    await serviceCommand(context, ['systemctl', '--user', 'daemon-reload']);
  await rm(installedMarker(context), { force: true });
}

export async function prepareInstalledAccounts(
  context: Context,
  newExecutable = true,
): Promise<void> {
  const firstInstall = newExecutable && !(await readManagedFile(installedMarker(context)));
  await prepareConfig(context, firstInstall);
  const { accounts } = await readConfig(context);
  // Accounts added by an older dojo also share what it shares now, such as plugins.
  for (const account of accounts)
    if (account.name !== 'main' && (await profileExists(context, account)))
      await prepareProfile(context, account).catch(() => {});
}

export async function installDaemon(
  context: Context,
  mode?: DaemonMode,
): Promise<Backend | 'manual'> {
  await access(context.paths.executable, constants.X_OK);
  const selected = mode ?? (await daemonMode(context, true));
  const release = await serviceLock(context);
  try {
    const backend = selected === 'service' ? await serviceBackend(context) : undefined;
    const edits = backend === 'shell' ? await planRecoveryHooks(context) : [];
    await prepareInstalledAccounts(context);
    await editConfig(context, (config) => {
      if (selected === 'manual' || config.daemon?.mode)
        config.daemon = { ...config.daemon, mode: selected };
    });
    try {
      await installUsageHook(context);
    } catch {
      context.stderr('Claude usage status-line setup could not be completed.');
    }
    if (!backend) {
      await removeService(context);
      await noteStoppedDaemon(context);
      return 'manual';
    }
    if (backend === 'systemd') {
      await requireServiceCommand(
        context,
        ['loginctl', 'enable-linger'],
        'enable systemd user lingering',
      );
      const path = unitPath(context);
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

// Stops the daemon and its account servers, then removes the service and the shell recovery hooks.
// A daemon you run yourself must stop first, or your restart loop would start it again.
export async function uninstallDaemon(context: Context): Promise<void> {
  if (
    (await daemonMode(context)) === 'manual' &&
    (await readIdentity(context, daemonPaths(context).pid))
  )
    throw new Error(
      'Stop the daemon you started with dojo daemon run, then run dojo uninstall again.',
    );
  const release = await serviceLock(context);
  try {
    await removeService(context);
    await stopDaemon(context);
  } finally {
    await release();
  }
}
