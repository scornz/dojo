import { z } from 'zod';
import type { Context } from '../core/context.ts';
import type { Account } from '../accounts/config.ts';
import { readAccountIdentity } from '../accounts/identity.ts';
import {
  accountCodexSocket,
  directCodexSocket,
  nativeCodexSocket,
} from '../daemon/codex-socket.ts';
import { AppServer, CodexRpcError } from '../daemon/appserver.ts';
import { codexApprovalDetail, inputNeededDetail } from './status.ts';
import { sessionTitle } from './transcript.ts';
import type { RecentSession, Session, SessionStatus } from './types.ts';

export const codexMemoMs = 5_000;
export const codexIdleLiveMs = 60 * 60_000;
export const threadListParams = {
  currentAccountOnly: true,
  sourceKinds: ['cli', 'vscode'],
  archived: false,
  sortKey: 'recency_at',
  sortDirection: 'desc',
  limit: 50,
} as const;

const threadSchema = z.object({
  id: z.string().min(1),
  cwd: z.string().nullable().optional(),
  name: z.string().nullable().optional(),
  preview: z.string().nullable().optional(),
  createdAt: z.number().nullable().optional(),
  updatedAt: z.number().nullable().optional(),
  recencyAt: z.number().nullable().optional(),
  status: z
    .union([
      z.object({
        type: z.string(),
        activeFlags: z.array(z.string()).nullable().optional(),
      }),
      z.string(),
    ])
    .nullable()
    .optional(),
  gitInfo: z.object({ branch: z.string().nullable().optional() }).nullable().optional(),
});
type Thread = z.infer<typeof threadSchema>;
const listSchema = z.object({ data: z.array(threadSchema) });
const loadedSchema = z.object({ data: z.array(z.string()) });

export interface CodexSessions {
  live: Session[];
  recent: RecentSession[];
  error: string | null;
}

export interface CodexOptions {
  machine: string;
  remoteHost: string | null;
  now?: () => number;
  maxAgeMs?: number;
}

function millis(value: number | null | undefined, fallback: number): number {
  const raw = value ?? fallback;
  return raw < 1e11 ? raw * 1000 : raw;
}

function isoTime(value: number | null | undefined, fallback: number): string {
  return new Date(millis(value, fallback)).toISOString();
}

function lastTurn(thread: Thread, now: number): number {
  return millis(thread.recencyAt ?? thread.updatedAt ?? thread.createdAt, now);
}

interface Liveness {
  status: SessionStatus;
  detail: string | null;
  waitingSince: string | null;
}

const blockedFlags: Record<string, string> = {
  waitingOnApproval: codexApprovalDetail,
  waitingOnUserInput: inputNeededDetail,
};

function threadStatus(thread: Thread): { type: string; activeFlags: readonly string[] } {
  const raw = thread.status;
  if (typeof raw === 'string') return { type: raw, activeFlags: [] };
  return { type: raw?.type ?? '', activeFlags: raw?.activeFlags ?? [] };
}

function threadLiveness(thread: Thread, now: number): Liveness | null {
  const { type, activeFlags } = threadStatus(thread);
  if (type === 'active') {
    const flag =
      Object.keys(blockedFlags).find((known) => activeFlags.includes(known)) ?? activeFlags[0];
    return flag === undefined
      ? { status: 'busy', detail: null, waitingSince: null }
      : {
          status: 'blocked',
          detail: blockedFlags[flag] ?? flag,
          waitingSince: new Date(lastTurn(thread, now)).toISOString(),
        };
  }
  if (type === 'idle' && now - lastTurn(thread, now) < codexIdleLiveMs)
    return { status: 'idle', detail: null, waitingSince: null };
  return null;
}

function threadTitle(thread: Thread): string {
  return sessionTitle(thread.name || thread.preview || thread.id);
}

export function mapThreads(
  threads: readonly Thread[],
  loaded: ReadonlySet<string>,
  options: CodexOptions,
  now: number,
): Pick<CodexSessions, 'live' | 'recent'> {
  const live: Session[] = [];
  const recent: RecentSession[] = [];
  for (const thread of threads) {
    const updatedAt = new Date(lastTurn(thread, now)).toISOString();
    const liveness = loaded.has(thread.id) ? threadLiveness(thread, now) : null;
    if (liveness) {
      live.push({
        tool: 'codex',
        id: thread.id,
        name: threadTitle(thread),
        remoteName: null,
        cwd: thread.cwd ?? '',
        branch: thread.gitInfo?.branch ?? null,
        status: liveness.status,
        detail: liveness.detail,
        waitingSince: liveness.waitingSince,
        startedAt: isoTime(thread.createdAt ?? thread.recencyAt, now),
        updatedAt,
        pid: null,
        tmux: null,
        link: null,
        linkKind: 'codex-remote',
        remoteHost: options.remoteHost,
        machine: options.machine,
      });
    } else {
      recent.push({
        tool: 'codex',
        id: thread.id,
        title: threadTitle(thread),
        remoteName: null,
        cwd: thread.cwd ?? '',
        updatedAt,
        resume: `codex resume ${thread.id}`,
        machine: options.machine,
      });
    }
  }
  return { live, recent };
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/ENOENT|ECONNREFUSED/.test(message))
    return 'Codex app-server is not running, so its threads are unavailable.';
  if (error instanceof CodexRpcError)
    return (
      'Codex rejected the session list request (' +
      error.code +
      '). Check this account in Codex and refresh.'
    );
  if (/timed out/.test(message))
    return 'Codex session listing timed out. Check the local app-server, then refresh.';
  return 'Codex could not provide an account-scoped session list. Check this profile’s local app-server.';
}

const subscription = z.object({
  account: z.object({ type: z.literal('chatgpt'), email: z.string().trim().min(1) }),
});
const memo = new Map<string, { email: string; at: number; result: CodexSessions }>();

export function invalidateCodexSessions(context: Context, account: Account) {
  memo.delete(nativeCodexSocket(context, account));
  memo.delete(directCodexSocket(context, account));
}

export async function readCodexSessions(
  context: Context,
  account: Account,
  options: CodexOptions,
  verifiedMainEmail?: string,
): Promise<CodexSessions> {
  const socket = await accountCodexSocket(context, account);
  const now = options.now?.() ?? Date.now();
  const expected = (account.email ?? (account.name === 'main' ? verifiedMainEmail : undefined))
    ?.trim()
    .toLowerCase();
  const unavailable = { live: [], recent: [], error: 'The Codex account could not be verified.' };
  if (account.changePending)
    return {
      ...unavailable,
      error: 'A Codex account change is in progress. Refresh after sign-in finishes.',
    };
  if (!expected && account.name !== 'main')
    return {
      ...unavailable,
      error: 'The named Codex login has not been verified. Sign in to this account.',
    };
  const cached = memo.get(socket);
  if (expected && cached?.email === expected && now - cached.at < (options.maxAgeMs ?? codexMemoMs))
    return cached.result;
  try {
    const client = await AppServer.connect(socket, context.version, {
      signal: context.signal,
      timeoutMs: 4000,
    });
    try {
      const accountResult = await client.request('account/read', { refreshToken: false });
      if ((accountResult as { account?: unknown })?.account === null)
        return {
          ...unavailable,
          error: 'Codex is signed out in this profile. Sign in to view its sessions.',
        };
      const current = subscription.safeParse(accountResult);
      if (!current.success) return unavailable;
      const email = current.data.account.email.toLowerCase();
      // Adopted main may have no registered email when the daemon is stopped.
      if (email !== (expected ?? (await readAccountIdentity(context, account))))
        return {
          ...unavailable,
          error:
            'The app-server identity does not match this account. Check the selected Codex profile.',
        };
      const [major, minor] = client.providerVersion?.split('.').map(Number) ?? [];
      if (major === undefined || (major === 0 && minor < 168))
        return {
          ...unavailable,
          error:
            (client.providerVersion ? 'Codex ' + client.providerVersion : 'This Codex app-server') +
            ' cannot confirm an account-only thread list. Update Codex to 0.168.0 or later and restart its app-server.',
        };
      const loaded = new Set(loadedSchema.parse(await client.request('thread/loaded/list')).data);
      const threads = listSchema.parse(await client.request('thread/list', threadListParams)).data;
      const result = { ...mapThreads(threads, loaded, options, now), error: null };
      memo.set(socket, { email, at: now, result });
      return result;
    } finally {
      client.close();
    }
  } catch (error) {
    context.signal.throwIfAborted();
    return { live: [], recent: [], error: describe(error) };
  }
}
