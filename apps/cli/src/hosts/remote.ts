import { randomUUID } from 'node:crypto';
import { identifyProduct, existingServiceEvidence, type Lineage } from '../core/product.ts';
import { parsePeerStatus } from './peer-status.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  localBundle,
  rememberBundle,
  readBundleManifest,
  verifyBundleFile,
  type LocalBundle,
} from '../core/bundle.ts';
import { editConfig, readConfig } from '../accounts/config.ts';
import { createContext, type Context } from '../core/context.ts';
import type { PlatformTarget } from '../core/env.ts';
import { downloadReleaseAsset, findRelease } from '../core/releases.ts';
import type { RunResult } from '../core/runner.ts';
import { compareVersions, releaseVersionSchema } from '../core/update.ts';

const executable = '"$HOME/.local/bin/dojo"';
// Version is side-effect-free even on earlier Dojo builds. Only a positively identified current binary receives operational commands.
const currentProductGuard = `info=$(DOJO_NO_UPDATE=1 ${executable} --json version 2>/dev/null) || exit 1
case "$info" in '{"product":"dojo-next","version":"'*) ;; *) exit 1;; esac`;
const connectionOptions = ['-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes'];

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export function sshAlias(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value))
    throw new Error(
      'Use a configured SSH alias containing letters, digits, dots, underscores, or hyphens.',
    );
  return value;
}

function noUpdateEnv(context: Context): string {
  return context.env.DOJO_NO_UPDATE === '1' ? 'export DOJO_NO_UPDATE=1; ' : '';
}

function ssh(
  context: Context,
  host: string,
  script: string,
  timeoutMs: number,
  interactive = false,
): Promise<RunResult> {
  const options = interactive ? ['-o', 'ConnectTimeout=10', '-t'] : [...connectionOptions, '-T'];
  return context.runner.spawn(
    ['ssh', ...options, '--', sshAlias(host), `sh -c ${shellQuote(script)}`],
    {
      env: context.env,
      signal: context.signal,
      timeoutMs,
      stdio: interactive ? 'inherit' : 'pipe',
    },
  );
}

async function checkedSsh(
  context: Context,
  host: string,
  script: string,
  timeoutMs: number,
  action: string,
  localBundle = false,
): Promise<string> {
  const result = await ssh(context, host, script, timeoutMs);
  if (
    result.code !== 0 &&
    localBundle &&
    result.stderr.includes('release pin conflicts with this preview')
  )
    throw new Error(
      `The Dojo release pin on ${host} conflicts with this preview. Its binary was preserved.`,
    );
  if (result.code !== 0) throw new Error(`Dojo could not ${action} on ${host}.`);
  return result.stdout.trim();
}

async function inspectVersion(
  context: Context,
  host: string,
): Promise<{ target: PlatformTarget; version?: string; lineage?: Lineage }> {
  const script = `set -eu
uname -sm
if [ ! -e ${executable} ] && [ ! -L ${executable} ]; then
  if ( ${existingServiceEvidence} ); then echo unknown; else echo missing; fi
  exit 0
fi
if [ ! -f ${executable} ] || [ ! -x ${executable} ] || [ -L ${executable} ]; then echo unknown; exit 0; fi
export DOJO_NO_UPDATE=1
info=$(${executable} --json version 2>/dev/null) || info=''
if [ -z "$info" ]; then info=$(${executable} version 2>/dev/null) || info=unknown; fi
printf '%s\\n' "$info"
case "$info" in '{'*) ;; *) ${executable} --help 2>/dev/null || : ;; esac`;
  const [machine, raw = '', ...help] = (
    await checkedSsh(context, host, script, 20_000, 'inspect the remote installation')
  ).split(/\r?\n/);
  const target =
    machine === 'Linux x86_64'
      ? 'linux-x64'
      : machine === 'Darwin arm64'
        ? 'darwin-arm64'
        : undefined;
  if (!target) throw new Error(`${host} must be Linux x86_64 or macOS arm64.`);
  return raw === 'missing' ? { target } : { target, ...identifyProduct(raw, help.join('\n')) };
}

export interface HostInspection {
  target: PlatformTarget;
  lineage?: Lineage;
  state: 'missing' | 'legacy' | 'ready' | 'stopped' | 'incompatible';
  version?: string;
}

export function hostObservation(host: HostInspection): string {
  return [host.target, host.state, host.version ?? '-', host.lineage ?? '-'].join(':');
}

export async function inspectHost(context: Context, value: string): Promise<HostInspection> {
  const host = sshAlias(value);
  const found = await inspectVersion(context, host);
  if (!found.lineage) return { ...found, state: 'missing' };
  if (found.lineage === 'unknown' || !found.version) return { ...found, state: 'incompatible' };
  if (found.lineage !== 'current') return { ...found, state: 'legacy' };
  const major = Number(found.version.split('.')[0]);
  try {
    const status = parsePeerStatus(await remoteStatus(context, host));
    if (status.daemon === null) return { ...found, state: 'stopped' };
    if (
      !Number.isSafeInteger(status.daemon?.pid) ||
      status.daemon.pid <= 1 ||
      !releaseVersionSchema.safeParse(status.daemon?.version).success ||
      Number(status.daemon.version.split('.')[0]) !== major
    )
      return { ...found, state: 'incompatible' };
    return { ...found, state: 'ready' };
  } catch {
    context.signal.throwIfAborted();
    return { ...found, state: 'incompatible' };
  }
}

const hashFunction = `digest() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d ' ' -f 1
  else shasum -a 256 "$1" | cut -d ' ' -f 1; fi
}`;

async function shipRelease(
  context: Context,
  host: string,
  target: PlatformTarget,
  bundle?: LocalBundle,
  installed?: string,
  alreadyReady = false,
  replaceLegacy = false,
): Promise<void> {
  const version = releaseVersionSchema.parse(context.version);
  const fromDir = bundle?.directory;
  const directory = fromDir ?? (await mkdtemp(join(tmpdir(), 'dojo-host-')));
  let remoteDirectory: string | undefined;
  try {
    const release =
      fromDir === undefined ? await findRelease(context, `v${version}`, 20_000) : undefined;
    if (release && release.tagName !== `v${version}`)
      throw new Error('Release tag does not match the requested version.');
    const manifestPath = release
      ? await downloadReleaseAsset(context, release, 'manifest.json', directory, 20_000)
      : join(directory, 'manifest.json');
    const manifest = bundle?.manifest ?? (await readBundleManifest(manifestPath, version));
    if (release && manifest.stage !== release.stage)
      throw new Error('Release asset stage does not match the selected tag.');
    const asset = manifest.assets[target];
    const localPath = release
      ? await downloadReleaseAsset(context, release, asset.name, directory, 120_000)
      : join(directory, asset.name);
    await verifyBundleFile(localPath, asset);
    if (fromDir && installed === version) {
      const current = await checkedSsh(
        context,
        host,
        `${hashFunction}\ndigest ${executable}`,
        20_000,
        'verify installed preview',
      );
      if (current === asset.sha256) {
        if (alreadyReady) return;
        await checkedSsh(
          context,
          host,
          `set -eu
umask 077
manifest=$(mktemp "$HOME/.local/bin/.dojo-manifest.XXXXXX")
trap 'rm -f "$manifest"' EXIT
printf '%s\\n' ${shellQuote(JSON.stringify(manifest))} > "$manifest"
DOJO_NO_UPDATE=1 ${executable} bootstrap-install --manifest "$manifest"`,
          120_000,
          'verify and install its binary',
          true,
        );
        return;
      }
    }
    const staging = await checkedSsh(
      context,
      host,
      `set -eu
umask 077
mkdir -p "$HOME/.local/bin"
directory=$(mktemp -d "$HOME/.local/bin/.dojo-remote.XXXXXX")
basename "$directory"`,
      20_000,
      'create a staging directory',
    );
    if (!/^\.dojo-remote\.[A-Za-z0-9]+$/.test(staging))
      throw new Error(`Dojo could not verify the staging directory on ${host}.`);
    remoteDirectory = `.local/bin/${staging}`;
    const copy = await context.runner.spawn(
      ['scp', ...connectionOptions, '--', localPath, `${host}:${remoteDirectory}/dojo`],
      { env: context.env, signal: context.signal, timeoutMs: fromDir ? 180_000 : 60_000 },
    );
    if (copy.code !== 0) throw new Error(`Dojo could not copy its binary to ${host}.`);
    const install = `set -eu
${noUpdateEnv(context)}candidate="$HOME/${remoteDirectory}/dojo"
test "$(wc -c < "$candidate" | tr -d '[:space:]')" = ${asset.size}
${hashFunction}
test "$(digest "$candidate")" = ${shellQuote(asset.sha256)}
chmod 700 "$candidate"
test "$(DOJO_NO_UPDATE=1 "$candidate" version)" = ${shellQuote(version)}
identity=$(DOJO_NO_UPDATE=1 "$candidate" --json version)
case "$identity" in ${shellQuote('{"product":"dojo-next","version":"' + version + '"')}*) ;; *) exit 1;; esac
${
  fromDir
    ? `manifest="$HOME/${remoteDirectory}/manifest.json"
printf '%s\\n' ${shellQuote(JSON.stringify(manifest))} > "$manifest"
DOJO_NO_UPDATE=1 "$candidate" bootstrap-install --manifest "$manifest"${replaceLegacy ? ' --replace-legacy' : ''}
test "$(digest ${executable})" = ${shellQuote(asset.sha256)}`
    : `exec "$candidate" bootstrap-install${replaceLegacy ? ' --replace-legacy' : ''}`
}`;
    await checkedSsh(
      context,
      host,
      install,
      fromDir ? 180_000 : 120_000,
      'verify and install its binary',
      fromDir !== undefined,
    );
  } finally {
    if (remoteDirectory) {
      const cleanup = createContext({
        paths: context.paths,
        env: context.env,
        version: context.version,
      });
      await ssh(
        cleanup,
        host,
        `rm -f "$HOME/${remoteDirectory}/dojo" "$HOME/${remoteDirectory}/manifest.json"; rmdir "$HOME/${remoteDirectory}"`,
        15_000,
      ).catch(() => undefined);
    }
    if (fromDir === undefined) await rm(directory, { recursive: true, force: true });
  }
}

export async function addHost(
  context: Context,
  value: string,
  fromDir?: string,
  mode: 'auto' | 'connect' | 'start' | 'install' = fromDir === undefined ? 'auto' : 'install',
  expectedHost?: string,
  replaceLegacy = false,
): Promise<void> {
  const host = sshAlias(value);
  const found = await inspectHost(context, host);
  if (expectedHost !== undefined && expectedHost !== hostObservation(found))
    throw new Error(
      'The remote installation changed after the check. Check the host and confirm the current state.',
    );
  if (found.lineage === 'unknown')
    throw new Error(
      'The remote executable could not be identified as Dojo. Its files were preserved.',
    );
  if (found.state === 'legacy' && !replaceLegacy)
    throw new Error(
      'An earlier Dojo installation is present. Use --install --replace-legacy to intentionally replace it; active connections may disconnect.',
    );
  let bundle: LocalBundle | undefined;
  if (found.state === 'ready' && mode !== 'install') {
    // Registration alone leaves the peer's service, installed bytes, release pin and update preference intact.
  } else if (mode === 'connect') {
    throw new Error(
      'The host has no compatible running Dojo daemon. Inspect it in Add host before installing or starting it.',
    );
  } else if (mode === 'start') {
    if (found.state !== 'stopped')
      throw new Error('Only a compatible stopped daemon can be started on this host.');
    await checkedSsh(context, host, `exec ${executable} daemon start`, 60_000, 'start its daemon');
    if ((await inspectHost(context, host)).state !== 'ready')
      throw new Error('The remote daemon did not become ready.');
  } else {
    if (
      found.lineage === 'current' &&
      found.version &&
      compareVersions(found.version, context.version) > 0
    )
      throw new Error(`A newer Dojo version is installed on ${host}. Nothing was replaced.`);
    bundle = await localBundle(context, fromDir);
    if (
      bundle ||
      found.state === 'legacy' ||
      !found.version ||
      compareVersions(found.version, context.version) < 0
    ) {
      await shipRelease(
        context,
        host,
        found.target,
        bundle,
        found.version,
        found.state === 'ready',
        replaceLegacy,
      );
    } else {
      await checkedSsh(
        context,
        host,
        `${noUpdateEnv(context)}exec ${executable} daemon install`,
        60_000,
        'install its daemon',
      );
    }
    const checked = await inspectVersion(context, host);
    const installed = checked.lineage === 'current' ? checked.version : undefined;
    if (
      !installed ||
      (bundle ? installed !== context.version : compareVersions(installed, context.version) < 0)
    )
      throw new Error(
        `Dojo on ${host} still reports an older or unavailable version. Update its installation or release pin before adding it.`,
      );
  }
  await editConfig(context, (config) => {
    if (!config.hosts.includes(host)) config.hosts.push(host);
  });
  if (fromDir !== undefined && bundle) await rememberBundle(context, bundle);
}

export async function removeHost(context: Context, value: string): Promise<void> {
  const host = sshAlias(value);
  await editConfig(context, (config) => {
    config.hosts = config.hosts.filter((candidate) => candidate !== host);
  });
}

export async function runOnHost(
  context: Context,
  value: string,
  argv: readonly ['add' | 'login' | 'session', ...string[]],
): Promise<number> {
  const host = sshAlias(value);
  if (!(await readConfig(context)).hosts.includes(host)) await addHost(context, host);
  const args = context.json ? ['--json', ...argv] : argv;
  const command = `${currentProductGuard}; ${noUpdateEnv(context)}exec ${executable} ${args.map(shellQuote).join(' ')}`;
  const result = await ssh(context, host, command, 5 * 60_000, true);
  return result.code;
}

async function remoteObservation(
  context: Context,
  host: string,
  command: 'status' | 'session list',
): Promise<string> {
  const preflight = currentProductGuard;
  return checkedSsh(
    context,
    host,
    `${preflight}; export DOJO_NO_UPDATE=1; exec ${executable} --json ${command}`,
    15_000,
    'read ' + command,
  );
}

export function remoteStatus(context: Context, host: string): Promise<string> {
  return remoteObservation(context, host, 'status');
}

export function remoteSessions(context: Context, host: string): Promise<string> {
  return remoteObservation(context, host, 'session list');
}

async function registeredCommand(
  context: Context,
  host: string,
  args: readonly string[],
): Promise<string> {
  if (!(await readConfig(context)).hosts.includes(host)) throw new Error('This host was removed.');
  return `${currentProductGuard}; export DOJO_NO_UPDATE=1; exec ${executable} ${args.map(shellQuote).join(' ')}`;
}

// BatchMode leaves SSH trust with the configured alias. Only the validated remote shell can start
// the provider phase on this connection. The dashboard ignores prompts and withholds input until then.
export async function registeredLoginSession(
  context: Context,
  value: string,
  args: readonly string[],
) {
  const host = sshAlias(value);
  if (!(await readConfig(context)).hosts.includes(host)) throw new Error('This host was removed.');
  const marker = 'dojo-login-' + randomUUID();
  const script = `export DOJO_NO_UPDATE=1
if [ ! -x ${executable} ]; then printf '%s\\n' '${marker}:missing'; exit 1; fi
if ! ( ${currentProductGuard} ); then printf '%s\\n' '${marker}:incompatible'; exit 1; fi
if ! { [ -t 0 ] && [ -t 1 ] && [ -t 2 ]; }; then printf '%s\\n' '${marker}:tty'; exit 1; fi
printf '%s\\n' '${marker}:ready'
exec ${executable} ${args.map(shellQuote).join(' ')}`;
  return {
    host,
    marker,
    argv: ['ssh', ...connectionOptions, '-t', '--', host, `sh -c ${shellQuote(script)}`],
  };
}

export async function runRegisteredOnHost(
  context: Context,
  value: string,
  args: readonly string[],
  interactive: boolean,
): Promise<RunResult> {
  const host = sshAlias(value);
  const command = await registeredCommand(context, host, args);
  return ssh(context, host, command, 5 * 60_000, interactive);
}
