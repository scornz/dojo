import { accountNameSchema } from '../accounts/config.ts';
import type { DaemonStatus } from '../daemon/supervisor.ts';

export function parsePeerStatus(raw: string): DaemonStatus {
  const status = JSON.parse(raw) as DaemonStatus;
  if (
    !status ||
    status.schema !== 1 ||
    typeof status.host !== 'string' ||
    !Number.isFinite(
      typeof status.updatedAt === 'string' ? Date.parse(status.updatedAt) : Number.NaN,
    ) ||
    !Array.isArray(status.accounts) ||
    (status.daemon !== null &&
      (!status.daemon ||
        !Number.isInteger(status.daemon.pid) ||
        typeof status.daemon.version !== 'string'))
  )
    throw new Error('Unexpected daemon status schema.');
  for (const account of status.accounts) {
    if (
      !account ||
      (account.tool !== 'claude' && account.tool !== 'codex') ||
      !accountNameSchema.safeParse(account.name).success ||
      typeof account.server?.state !== 'string' ||
      (account.email !== undefined && typeof account.email !== 'string')
    )
      throw new Error('Unexpected account status schema.');
  }
  return status;
}
