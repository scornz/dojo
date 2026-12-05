import { ProjectError } from '../daemon/claude-projects.ts';
import { runSignIn, type SignInEvents } from './sign-in.ts';
import { restartResultSchema, restartSummary } from '../daemon/codex-runtime.ts';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountNameSchema, type Tool, toolSchema } from '../accounts/config.ts';
import { loginCommand } from '../accounts/naming.ts';
import type { Context } from '../core/context.ts';
import { registeredLoginSession, runRegisteredOnHost, sshAlias } from '../hosts/remote.ts';

export {
  requestDashboardPairing,
  type PairingDisplay,
  type PairingTarget,
} from '../accounts/explicit-pairing.ts';
export { checkDashboardRcFolder } from '../cli/rc.ts';
export type DashboardAction =
  | {
      kind: 'set-rc-primary' | 'add-rc-project' | 'remove-rc-project';
      account: string;
      folder: string;
      host?: string;
      expectedProjects: string;
    }
  | {
      kind: 'restart-codex';
      account: string;
      label?: string;
      host?: string;
      expectedProcess: string;
    }
  | { kind: 'enable-rc'; account: string; host?: string }
  // dojo picks a new account's id. It and the rest of the sign-in answer are filled in once the
  // account is signed in. remoteControl is unset when the host's dojo does not report it.
  | {
      kind: 'add-account';
      tool: Tool;
      host?: string;
      account?: string;
      email?: string;
      remoteControl?: boolean;
    }
  | {
      kind: 'login';
      tool: Tool;
      account: string;
      email?: string;
      host?: string;
      remoteControl?: boolean;
    }
  | { kind: 'remove-account' | 'desktop' | 'terminal'; tool: Tool; account: string }
  | {
      kind: 'add-host';
      host: string;
      fromDir?: string;
      expectedHost?: string;
      mode?: 'connect' | 'install' | 'start';
    }
  | { kind: 'remove-host' | 'connect-host'; host: string }
  | { kind: 'start-daemon' }
  | { kind: 'refresh-claude-usage'; account: string }
  | {
      kind: 'resume' | 'continue' | 'close';
      account: string;
      id: string;
      folder?: string;
      host?: string;
    };

export type SignInAction = Extract<DashboardAction, { kind: 'add-account' | 'login' }>;

// The command a person can run in a terminal instead.
export function signInCommand(action: SignInAction): string {
  const words =
    action.kind === 'add-account'
      ? ['add', action.tool]
      : loginCommand({ tool: action.tool, name: action.account, email: action.email })
          .split(' ')
          .slice(1);
  return words.join(' ');
}

export function interactiveAction(action: DashboardAction): boolean {
  return action.kind === 'terminal' || action.kind === 'connect-host';
}

function command(action: DashboardAction): string[] {
  if ('account' in action) accountNameSchema.parse(action.account);
  if ('tool' in action) toolSchema.parse(action.tool);
  switch (action.kind) {
    case 'refresh-claude-usage':
      return ['usage', 'refresh', 'claude', action.account, '--background'];
    case 'enable-rc':
      return ['rc', 'enable', '--account', action.account, '--yes'];
    case 'set-rc-primary':
    case 'add-rc-project':
    case 'remove-rc-project': {
      if (!/^[a-f0-9]{64}$/.test(action.expectedProjects))
        throw new Error('Review the selected Claude project before confirming.');
      const verb =
        action.kind === 'set-rc-primary'
          ? 'set-primary'
          : action.kind === 'add-rc-project'
            ? 'add'
            : 'remove';
      return [
        'rc',
        verb,
        '--account',
        action.account,
        '--yes',
        '--expected-projects',
        action.expectedProjects,
        '--',
        action.folder,
      ];
    }
    case 'restart-codex':
      if (!/^[a-f0-9]{64}$/.test(action.expectedProcess))
        throw new Error('Refresh the selected Codex process.');
      return [
        '--json',
        'daemon',
        'restart',
        'codex',
        action.account,
        '--yes',
        '--expected-process',
        action.expectedProcess,
      ];
    case 'start-daemon':
      return ['daemon', 'start'];
    case 'add-host':
      return [
        'host',
        'add',
        sshAlias(action.host),
        ...(action.mode === 'connect'
          ? ['--connect-only']
          : action.mode === 'install'
            ? ['--install']
            : action.mode === 'start'
              ? ['--start']
              : []),
        ...(action.fromDir ? ['--from-dir', action.fromDir] : []),
        ...(action.expectedHost ? ['--expected-host', action.expectedHost] : []),
      ];
    case 'remove-host':
      return ['host', 'remove', sshAlias(action.host)];
    case 'connect-host':
      return ['host', 'connect', sshAlias(action.host)];
    // JSON output: the dashboard never answers questions a terminal would ask.
    case 'add-account':
      return ['--json', 'add', action.tool];
    case 'login':
      return ['--json', 'login', action.tool, action.account];
    case 'remove-account':
      return ['remove', action.tool, action.account];
    case 'desktop':
    case 'terminal':
      if (action.kind === 'desktop' && process.platform !== 'darwin')
        throw new Error('Opening a desktop app requires macOS.');
      return [
        'open',
        action.account,
        action.kind === 'terminal' ? 'terminal' : action.tool === 'claude' ? 'desktop' : 'codex',
        '--tool',
        action.tool,
      ];
    case 'resume':
    case 'continue':
    case 'close': {
      if ((action.kind === 'close' || action.kind === 'continue') && action.folder !== undefined)
        throw new Error('Only session resume accepts a folder.');
      return [
        'session',
        action.kind,
        '--account',
        action.account,
        ...(action.folder ? ['--folder', action.folder] : []),
        '--',
        action.id,
      ];
    }
  }
}

export async function runDashboardAction(
  context: Context,
  action: DashboardAction,
  auth?: SignInEvents,
): Promise<string | void> {
  context.signal.throwIfAborted();
  const args = command(action);
  const interactive = interactiveAction(action);
  const remote =
    'host' in action && !['add-host', 'remove-host', 'connect-host'].includes(action.kind)
      ? action.host
      : undefined;
  const launcher = [process.execPath];
  if (
    ['bun', 'bun.exe'].includes(basename(process.execPath)) &&
    !import.meta.url.includes('/$bunfs/')
  ) {
    launcher.push(fileURLToPath(new URL('../main.ts', import.meta.url)));
  }
  if (action.kind === 'add-account' || action.kind === 'login') {
    if (!auth) throw new Error('Sign-in needs an active dashboard dialog.');
    const session =
      remote === undefined ? undefined : await registeredLoginSession(context, remote, args);
    const answer = await runSignIn(
      context,
      action.tool,
      session?.argv ?? [...launcher, ...args],
      auth,
      session && { marker: session.marker, host: session.host, command: signInCommand(action) },
    );
    if (action.kind === 'add-account') action.account = answer?.name;
    action.email = answer?.email ?? action.email;
    action.remoteControl = answer?.remoteControl;
    return;
  }
  const result =
    remote === undefined
      ? await context.runner.spawn([...launcher, ...args], {
          env: { ...context.env, DOJO_NO_UPDATE: '1' },
          signal: context.signal,
          stdio: interactive ? 'inherit' : 'pipe',
          timeoutMs: interactive ? undefined : 150_000,
        })
      : await runRegisteredOnHost(context, remote, args, interactive);
  if (result.code !== 0) {
    const message =
      action.kind === 'connect-host'
        ? `SSH could not connect to ${action.host}.`
        : interactive
          ? ''
          : result.stderr
              .trim()
              .split('\n')
              .at(-1)
              ?.replace(/^dojo: /, '');
    if (
      action.kind === 'set-rc-primary' ||
      action.kind === 'add-rc-project' ||
      action.kind === 'remove-rc-project'
    )
      throw (
        ProjectError.fromMessage(message) ??
        new Error(
          'The host could not confirm the Claude project change. Check the selected account and folder.',
        )
      );
    throw new Error(message || 'Command exited with status ' + result.code + '.');
  }
  if (action.kind === 'restart-codex') {
    try {
      return restartSummary(
        action.label ?? action.account,
        restartResultSchema.parse(JSON.parse(result.stdout)),
      );
    } catch {
      throw new Error('The host could not verify its serving Codex version after restart.');
    }
  }
}
