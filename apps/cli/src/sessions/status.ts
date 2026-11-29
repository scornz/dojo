import type { Session, SessionStatus } from './types.ts';

export const statusRank: Record<SessionStatus, number> = {
  blocked: 0,
  waiting: 1,
  busy: 2,
  idle: 3,
  unknown: 4,
};

export const shellDetail = 'shell task running';
export const noStatusDetail = 'no status reported';
export const codexApprovalDetail = 'approval';
export const inputNeededDetail = 'input needed';

export function needsAttention(status: SessionStatus): boolean {
  return status === 'blocked' || status === 'waiting';
}

const blockedPhrases: Record<string, string> = {
  'permission prompt': 'needs approval',
  [codexApprovalDetail]: 'needs approval',
  [inputNeededDetail]: 'needs input',
};

export function statusPhrase(session: Pick<Session, 'status' | 'detail'>): string {
  switch (session.status) {
    case 'blocked':
      return session.detail ? (blockedPhrases[session.detail] ?? session.detail) : 'needs you';
    case 'unknown':
      return session.detail ?? 'status unknown';
    default:
      return session.status;
  }
}

const blockedTitles: Record<string, string> = {
  'permission prompt': 'Claude is waiting for you to allow or deny a tool call.',
  [codexApprovalDetail]: 'Codex is waiting for you to approve a command or a patch.',
  [inputNeededDetail]: 'The session asked you a question and is waiting for the answer.',
  'dialog open': 'A dialog is open in the session and needs you.',
  'sandbox request': 'A sandboxed command is asking for network access.',
  'worker request': 'A worker is waiting for your decision.',
};

export function statusTitle(
  session: Pick<Session, 'tool' | 'status' | 'detail'>,
): string | undefined {
  switch (session.status) {
    case 'blocked':
      return (
        (session.detail ? blockedTitles[session.detail] : undefined) ??
        'The session stopped to ask you something.'
      );
    case 'busy':
      return session.detail === shellDetail
        ? 'The turn is over but a shell command it started is still running.'
        : undefined;
    case 'unknown': {
      const tool = session.tool === 'codex' ? 'Codex' : 'Claude';
      if (session.detail === noStatusDetail)
        return session.tool === 'codex'
          ? 'Codex reports no status for this thread.'
          : 'This Claude process never writes a status (an SDK or background entrypoint).';
      if (session.detail !== null)
        return `${tool} reports a status this dojo does not know: ${session.detail}.`;
      return session.tool === 'codex'
        ? 'Codex has not said whether this thread is busy or idle.'
        : 'Claude has not said whether it is busy or idle.';
    }
    default:
      return undefined;
  }
}
