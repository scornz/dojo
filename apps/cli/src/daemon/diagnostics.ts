import type { AccountStatus, ServerStatus } from './supervisor.ts';

const reasons: Record<NonNullable<ServerStatus['relayIssue']>['reason'], string> = {
  managed_policy: 'Disabled by managed requirements.',
  state_database: 'The local state database is unavailable.',
  auth_required: 'The relay requires ChatGPT authentication.',
  api_key_auth: 'Remote Control does not accept API-key authentication.',
  account_pending: 'Codex is still selecting the ChatGPT account.',
  auth_changed: 'The active Codex authentication changed.',
  no_relay: 'This app-server cannot provide Remote Control.',
  unsupported: 'This app-server does not support the Remote Control method.',
  rejected: 'Codex refused the request. Cause not reported.',
  timeout: 'The request timed out.',
  transport: 'The local app-server could not complete the request.',
  reported_error: 'Codex reported an error without a cause.',
  still_disabled: 'Codex left Remote Control disabled.',
  unknown_status: 'Codex returned an unknown Remote Control status.',
};

export function diagnosticText(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  return value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, ' ').trim() || undefined;
}

export function relayDiagnostic(server: ServerStatus): string | undefined {
  if (server.relay === 'connecting') return 'Connecting';
  if (server.relay === 'connected') return 'Connected';
  const message = diagnosticText(server.message);
  if (server.relay === 'disabled')
    return 'Remote access off. Enable Remote Control in Codex if needed. On a Mac, choose Control this Mac under Connections.';
  if (server.relay !== 'unavailable') return;
  const issue = server.relayIssue;
  const operation =
    issue?.operation === 'enable' ? 'Enable' : issue?.operation === 'status' ? 'Status check' : '';
  const code = Number.isSafeInteger(issue?.code) ? '(' + issue?.code + ')' : '';
  const reason = issue && Object.hasOwn(reasons, issue.reason) ? reasons[issue.reason] : undefined;
  const context = [operation, code && !message?.includes(code) ? code : '']
    .filter(Boolean)
    .join(' ');
  return ['Unavailable', context, message ?? reason ?? 'Cause not reported.']
    .filter(Boolean)
    .join(' · ');
}

export function sessionDiagnostic(account: AccountStatus): string | undefined {
  if (account.tool !== 'codex' || account.sessions) return;
  return diagnosticText(account.sessionIssue);
}

// A host's messages name commands to run on that host. Add --host so they also work from here.
export function onHost(message: string, host?: string): string {
  return host
    ? message.replace(
        /\bdojo rc enable --account [a-z][a-z0-9-]*/g,
        (cmd) => cmd + ' --host ' + host,
      )
    : message;
}
