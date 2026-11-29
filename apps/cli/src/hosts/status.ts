import { readConfig } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { daemonStatus } from '../daemon/control.ts';
import type { AccountStatus, DaemonStatus } from '../daemon/supervisor.ts';
import { currentReading, readingSchema } from '../usage/reading.ts';
import { HostError, remoteStatus } from './remote.ts';
import { parsePeerStatus } from './peer-status.ts';

// At most this many hosts are read at once, since a host's first read opens an SSH connection.
export const parallelHosts = 8;
// A host without a status is connecting until its first read returns, or could not be read.
export type HostState = 'connecting' | HostError['state'] | 'unavailable';
type HostStatus =
  | { host: string; status: DaemonStatus }
  | { host: string; state: HostState; error?: string };
type AccountPlacement = Pick<AccountStatus, 'name' | 'server' | 'warning' | 'sessions'> & {
  host: string;
};
type CombinedAccount = Pick<AccountStatus, 'tool' | 'name' | 'email' | 'usage' | 'sessions'> & {
  servers: AccountPlacement[];
  usageHost?: string;
};
export type CombinedStatus = { schema: 1; hosts: HostStatus[]; accounts: CombinedAccount[] };

function date(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : Number.NaN;
}

async function readPeer(context: Context, host: string): Promise<HostStatus> {
  try {
    return { host, status: parsePeerStatus(await remoteStatus(context, host)) };
  } catch (error) {
    context.signal.throwIfAborted();
    return error instanceof HostError
      ? { host, state: error.state, error: error.message }
      : { host, state: 'unavailable', error: 'Dojo did not answer.' };
  }
}

export function accountObservation(
  account: AccountStatus,
): Pick<AccountStatus, 'sessions' | 'usage'> {
  const counts = account.sessions;
  const parsed = readingSchema.safeParse(account.usage);
  return {
    sessions:
      counts &&
      Number.isSafeInteger(counts.live) &&
      Number.isSafeInteger(counts.waiting) &&
      counts.waiting >= 0 &&
      counts.live >= counts.waiting
        ? counts
        : undefined,
    usage: parsed.success ? currentReading(parsed.data) : undefined,
  };
}

export function combineAccounts(hosts: HostStatus[]): CombinedAccount[] {
  const accounts = new Map<string, CombinedAccount>();
  for (const [index, node] of hosts.entries()) {
    if (!('status' in node)) continue;
    for (const account of node.status.accounts) {
      const email = account.email?.trim().toLowerCase();
      const key = JSON.stringify(
        email ? [account.tool, email] : [account.tool, index, account.name],
      );
      let existing = accounts.get(key);
      if (!existing) {
        existing = {
          tool: account.tool,
          name: account.name,
          email: account.email,
          servers: [],
          sessions: { live: 0, waiting: 0 },
        };
        accounts.set(key, existing);
      }
      const { sessions, usage } = accountObservation(account);
      if (existing.sessions && sessions) {
        existing.sessions.live += sessions.live;
        existing.sessions.waiting += sessions.waiting;
      } else delete existing.sessions;
      existing.servers.push({
        host: node.host,
        name: account.name,
        server: account.server,
        sessions,
        warning: typeof account.warning === 'string' ? account.warning : undefined,
      });
      if (usage && (!existing.usage || date(usage.observedAt) > date(existing.usage.observedAt))) {
        existing.usage = usage;
        existing.usageHost = node.host;
      }
    }
  }
  return [...accounts.values()];
}

export async function statusAll(
  context: Context,
  onLocal?: (snapshot: CombinedStatus) => void,
  onPeer?: (snapshot: CombinedStatus) => void,
): Promise<CombinedStatus> {
  const [local, config] = await Promise.all([daemonStatus(context), readConfig(context)]);
  const peers: HostStatus[] = [];
  const snapshot = (): CombinedStatus => {
    const hosts = [
      { host: local.host, status: local },
      ...config.hosts.map((host, index) => peers[index] ?? { host, state: 'connecting' as const }),
    ];
    return { schema: 1, hosts, accounts: combineAccounts(hosts) };
  };
  if (config.hosts.length) onLocal?.(snapshot());
  const queue = config.hosts.entries();
  const poll = async () => {
    for (const [index, host] of queue) {
      context.signal.throwIfAborted();
      peers[index] = await readPeer(context, host);
      onPeer?.(snapshot());
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallelHosts, config.hosts.length) }, poll));
  return snapshot();
}
