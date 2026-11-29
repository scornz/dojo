import type { Tool } from './config.ts';

export const signInIssues = {
  claudeMissing: 'Claude Code was not found on this machine. Check its CLI installation and PATH.',
  codexMissing: 'Codex was not found on this machine. Check its CLI installation and PATH.',
  claudeLogin:
    'This Claude Code CLI does not offer auth login. Update the official CLI on this machine.',
  claudeStatus: 'Claude Code could not report its account status as JSON.',
  codexDevice:
    'This Codex CLI does not support device sign-in. Update the official CLI on this machine.',
  tty: 'Provider sign-in needs an interactive terminal.',
  hostKey: 'SSH could not verify the selected host key.',
  sshAuth: 'SSH authentication was refused for the selected host.',
  timeout: 'The SSH connection to the selected host timed out.',
  unreachable: 'SSH could not reach the selected host.',
  transport: 'SSH stopped before the remote sign-in was ready.',
  disconnected: 'The SSH connection closed during sign-in.',
  peerMissing: 'Dojo is missing from the selected host.',
  incompatible: 'The selected host could not confirm a compatible Dojo installation.',
  identity: 'The signed-in identity does not match the registered account.',
  alreadyRegistered: 'This provider identity already belongs to another registered account.',
  unknownAccount: 'This account is not registered on the selected machine.',
} as const;

export type SignInIssue = keyof typeof signInIssues;

export class SignInError extends Error {
  constructor(readonly issue: SignInIssue) {
    super(signInIssues[issue]);
  }
}

export function providerSpawnFailure(error: unknown, tool: Tool): never {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
    throw new SignInError(tool === 'claude' ? 'claudeMissing' : 'codexMissing');
  throw error;
}

export function sshSignInIssue(text: string): SignInIssue | undefined {
  if (
    /host key verification failed|remote host identification has changed|you have requested strict checking/i.test(
      text,
    )
  )
    return 'hostKey';
  if (
    /permission denied\s*\([^)]*\)|too many authentication failures|no supported authentication methods available/i.test(
      text,
    )
  )
    return 'sshAuth';
  if (/connection timed out|operation timed out/i.test(text)) return 'timeout';
  if (
    /could not resolve hostname|connection refused|no route to host|network is unreachable/i.test(
      text,
    )
  )
    return 'unreachable';
  if (/pty allocation request failed|pseudo-terminal will not be allocated/i.test(text))
    return 'tty';
}
