import { open, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Context } from '../core/context.ts';
import { readJson } from '../core/files.ts';
import { claudeConfigDirectory } from './paths.ts';
import { inspectProcess, type Liveness } from './process.ts';
import { noStatusDetail, shellDetail } from './status.ts';
import { bestTitle, readTranscriptMeta, remoteControlArgs, sessionTitle } from './transcript.ts';
import type { RecentSession, Session, SessionStatus } from './types.ts';

export interface ClaudeSession extends Session {
  tool: 'claude';
  procStart: string;
  statusUpdatedAt: string | null;
}

export const recentDefaults = { limit: 20, days: 14 };

const registrySchema = z.object({
  pid: z.number().int().positive(),
  procStart: z.union([z.string(), z.number()]).transform(String).catch(''),
  sessionId: z.string().min(1),
  cwd: z.string().min(1),
  startedAt: z.number().optional(),
  updatedAt: z.number().optional(),
  statusUpdatedAt: z.number().optional(),
  tmux: z.string().optional(),
  name: z.string().optional(),
  status: z.string().optional(),
  waitingFor: z.string().optional(),
  bridgeSessionId: z.string().optional(),
});
type RegistryRecord = z.infer<typeof registrySchema>;
const historySchema = z.object({
  display: z.string(),
  project: z.string().optional(),
  sessionId: z.string().min(1),
});
const transcriptPattern =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const transcriptChunkBytes = 1 << 20;

export function claudeSessionLink(bridgeSessionId: string | undefined): string | null {
  if (!bridgeSessionId) return null;
  return `https://claude.ai/code/session_${bridgeSessionId.replace(/^session_/, '')}`;
}

export async function gitBranch(cwd: string): Promise<string | null> {
  try {
    let directory = resolve(cwd);
    let gitDirectory: string | undefined;
    for (let depth = 0; depth < 32 && !gitDirectory; depth++) {
      const candidate = join(directory, '.git');
      try {
        const info = await stat(candidate);
        if (info.isDirectory()) gitDirectory = candidate;
        else {
          const pointer = /^gitdir:\s*(.+)$/m.exec(await readFile(candidate, 'utf8'));
          if (!pointer) return null;
          gitDirectory = resolve(directory, pointer[1].trim());
        }
      } catch {
        const parent = dirname(directory);
        if (parent === directory) return null;
        directory = parent;
      }
    }
    if (!gitDirectory) return null;
    const head = (await readFile(join(gitDirectory, 'HEAD'), 'utf8')).trim();
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    return ref ? ref[1].trim() : null;
  } catch {
    return null;
  }
}

export function transcriptSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

export function remoteControlArgument(argv: readonly string[]): string | null {
  let value: string | undefined;
  for (let index = 1; index < argv.length; index++) {
    if (argv[index] === '--remote-control') value = argv[index + 1];
    else if (argv[index].startsWith('--remote-control='))
      value = argv[index].slice('--remote-control='.length);
  }
  return value && !value.startsWith('-') ? value : null;
}

export async function commandLine(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  if (platform !== 'linux') return [];
  try {
    const parts = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
    if (parts.at(-1) === '') parts.pop();
    return parts;
  } catch {
    return [];
  }
}

interface TranscriptScan {
  size: number;
  remoteName: string | null;
  tail: Buffer;
}

const transcriptScans = new Map<string, TranscriptScan>();

export async function transcriptRemoteName(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    const cached = transcriptScans.get(path);
    const scan =
      cached && cached.size <= info.size
        ? { ...cached }
        : { size: 0, remoteName: null, tail: Buffer.alloc(0) };
    if (scan.size < info.size) await scanAppended(path, scan, info.size);
    transcriptScans.set(path, scan);
    return scan.remoteName;
  } catch {
    return null;
  }
}

async function scanAppended(path: string, scan: TranscriptScan, size: number): Promise<void> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(transcriptChunkBytes);
    while (scan.size < size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, size - scan.size),
        scan.size,
      );
      if (bytesRead === 0) break;
      scan.size += bytesRead;
      const data = Buffer.concat([scan.tail, buffer.subarray(0, bytesRead)]);
      const cut = data.lastIndexOf(10);
      if (cut < 0) {
        scan.tail = data;
        continue;
      }
      for (const line of data.subarray(0, cut).toString('utf8').split('\n'))
        scan.remoteName = remoteControlArgs(line) ?? scan.remoteName;
      scan.tail = data.subarray(cut + 1);
    }
  } finally {
    await handle.close();
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export async function transcriptPath(
  root: string,
  record: Pick<RegistryRecord, 'sessionId' | 'cwd'>,
): Promise<string | null> {
  const projects = join(root, 'projects');
  const file = `${record.sessionId}.jsonl`;
  const derived = join(projects, transcriptSlug(record.cwd), file);
  if (await isFile(derived)) return derived;
  let slugs: string[];
  try {
    slugs = await readdir(projects);
  } catch {
    return null;
  }
  for (const slug of slugs.sort()) {
    const candidate = join(projects, slug, file);
    if (await isFile(candidate)) return candidate;
  }
  return null;
}

async function claudeRemoteName(
  context: Pick<Context, 'env' | 'paths'>,
  record: Pick<RegistryRecord, 'pid' | 'sessionId' | 'cwd'>,
  platform: NodeJS.Platform = process.platform,
): Promise<{ remoteName: string | null; transcript: string | null }> {
  const transcript = await transcriptPath(claudeConfigDirectory(context), record);
  const fromTranscript = transcript ? await transcriptRemoteName(transcript) : null;
  return {
    remoteName: fromTranscript ?? remoteControlArgument(await commandLine(record.pid, platform)),
    transcript,
  };
}

interface RecordStatus {
  status: SessionStatus;
  detail: string | null;
  waitingSince: string | null;
}

// Claude writes busy, shell (the turn is over but a shell task it started still runs), idle, and
// waiting (blocked on the user, with waitingFor saying on what); sdk and background entrypoints
// write no status at all.
export function recordStatus(
  record: Pick<RegistryRecord, 'status' | 'waitingFor' | 'statusUpdatedAt' | 'updatedAt'>,
  liveness: Liveness,
  now: number,
): RecordStatus {
  const none = { detail: null, waitingSince: null };
  if (liveness === 'unknown') return { status: 'unknown', ...none };
  switch (record.status) {
    case 'busy':
    case 'idle':
      return { status: record.status, ...none };
    case 'shell':
      return { status: 'busy', detail: shellDetail, waitingSince: null };
    case 'waiting':
      return {
        status: 'blocked',
        detail: record.waitingFor ?? null,
        waitingSince: new Date(record.statusUpdatedAt ?? record.updatedAt ?? now).toISOString(),
      };
    case undefined:
      return { status: 'unknown', detail: noStatusDetail, waitingSince: null };
    default:
      return { status: 'unknown', detail: record.status, waitingSince: null };
  }
}

function toSession(
  record: RegistryRecord,
  liveness: Liveness,
  branch: string | null,
  remoteName: string | null,
  machine: string,
  now: number,
): ClaudeSession {
  const startedAt = record.startedAt ?? record.updatedAt ?? now;
  const updatedAt = record.updatedAt ?? record.statusUpdatedAt ?? startedAt;
  const separator = record.tmux?.indexOf(':') ?? -1;
  return {
    tool: 'claude',
    id: record.sessionId,
    name: record.name ?? record.sessionId.slice(0, 8),
    remoteName,
    cwd: record.cwd,
    branch,
    ...recordStatus(record, liveness, now),
    startedAt: new Date(startedAt).toISOString(),
    updatedAt: new Date(updatedAt).toISOString(),
    pid: record.pid,
    processVerified: liveness === 'live',
    tmux: record.tmux
      ? {
          target: record.tmux,
          session: separator > 0 ? record.tmux.slice(0, separator) : record.tmux,
        }
      : null,
    link: claudeSessionLink(record.bridgeSessionId),
    linkKind: record.bridgeSessionId ? 'claude-session' : null,
    remoteHost: null,
    machine,
    procStart: record.procStart,
    statusUpdatedAt: record.statusUpdatedAt ? new Date(record.statusUpdatedAt).toISOString() : null,
  };
}

export interface ClaudeRegistryOptions {
  machine: string;
  platform?: NodeJS.Platform;
  now?: () => number;
}

export async function readClaudeRegistry(
  context: Context,
  options: ClaudeRegistryOptions,
): Promise<ClaudeSession[]> {
  const directory = join(claudeConfigDirectory(context), 'sessions');
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const branches = new Map<string, Promise<string | null>>();
  const transcripts = new Set<string>();
  const sessions: ClaudeSession[] = [];
  for (const name of names.filter((entry) => entry.endsWith('.json')).sort()) {
    const parsed = registrySchema.safeParse(
      await readJson(join(directory, name)).catch(() => undefined),
    );
    if (!parsed.success) continue;
    const record = parsed.data;
    if (name !== record.pid + '.json') record.procStart = '';
    const identity = await inspectProcess(record.pid, record.procStart, context, options.platform);
    if (identity.state === 'dead') continue;
    let branch = branches.get(record.cwd);
    if (!branch) {
      branch = gitBranch(record.cwd);
      branches.set(record.cwd, branch);
    }
    const remote = await claudeRemoteName(context, record, options.platform);
    if (remote.transcript) transcripts.add(remote.transcript);
    sessions.push({
      ...toSession(
        record,
        identity.state,
        await branch,
        remote.remoteName,
        options.machine,
        options.now?.() ?? Date.now(),
      ),
      registrationMatched: identity.registrationMatched,
      ...(identity.reason
        ? {
            processReason:
              name === record.pid + '.json'
                ? identity.reason
                : 'The registration filename and PID disagree.',
          }
        : {}),
    });
  }
  for (const path of transcriptScans.keys())
    if (!transcripts.has(path)) transcriptScans.delete(path);
  return sessions;
}

export function plainSessions(sessions: readonly ClaudeSession[]): Session[] {
  return sessions.map(
    ({ procStart: _procStart, statusUpdatedAt: _statusUpdatedAt, ...session }) => session,
  );
}

export interface HistoryEntry {
  title: string;
  cwd: string | null;
}

export function parseHistory(text: string): Map<string, HistoryEntry> {
  const entries = new Map<string, HistoryEntry>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = historySchema.safeParse(raw);
    if (!parsed.success || entries.has(parsed.data.sessionId)) continue;
    entries.set(parsed.data.sessionId, {
      title: sessionTitle(parsed.data.display),
      cwd: parsed.data.project ?? null,
    });
  }
  return entries;
}

const historyCache = new Map<
  string,
  { mtimeMs: number; size: number; entries: Map<string, HistoryEntry> }
>();

export async function historyEntries(path: string): Promise<Map<string, HistoryEntry>> {
  let info;
  try {
    info = await stat(path);
  } catch {
    return new Map();
  }
  const cached = historyCache.get(path);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.entries;
  const entries = parseHistory(await readFile(path, 'utf8'));
  historyCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, entries });
  return entries;
}

export interface ClaudeRecentOptions {
  machine: string;
  limit?: number;
  days?: number;
  exclude?: ReadonlySet<string>;
  now?: () => number;
}

export async function readClaudeRecent(
  context: Context,
  options: ClaudeRecentOptions,
): Promise<RecentSession[]> {
  const root = claudeConfigDirectory(context);
  const now = options.now?.() ?? Date.now();
  const cutoff = now - (options.days ?? recentDefaults.days) * 86_400_000;
  const projects = join(root, 'projects');
  let slugs: string[];
  try {
    slugs = await readdir(projects);
  } catch {
    return [];
  }
  const newest = new Map<string, { mtimeMs: number; path: string }>();
  for (const slug of slugs) {
    let files: string[];
    try {
      files = await readdir(join(projects, slug));
    } catch {
      continue;
    }
    for (const file of files) {
      const id = transcriptPattern.exec(file)?.[1];
      if (!id || options.exclude?.has(id)) continue;
      const path = join(projects, slug, file);
      let info;
      try {
        info = await stat(path);
      } catch {
        continue;
      }
      if (!info.isFile() || info.size === 0 || info.mtimeMs < cutoff) continue;
      const mtimeMs = Math.round(info.mtimeMs);
      if ((newest.get(id)?.mtimeMs ?? 0) < mtimeMs) newest.set(id, { mtimeMs, path });
    }
  }
  const picked = [...newest.entries()]
    .sort((a, b) => b[1].mtimeMs - a[1].mtimeMs)
    .slice(0, options.limit ?? recentDefaults.limit);
  const titles = picked.length ? await historyEntries(join(root, 'history.jsonl')) : new Map();
  const recent: RecentSession[] = [];
  for (const [id, { mtimeMs, path }] of picked) {
    const entry = titles.get(id);
    const meta = await readTranscriptMeta(path);
    recent.push({
      tool: 'claude',
      id,
      title: bestTitle(meta, entry?.title || id.slice(0, 8)),
      remoteName: meta.remoteName,
      cwd: entry?.cwd || meta.cwd || '',
      updatedAt: new Date(mtimeMs).toISOString(),
      resume: `claude --resume ${id}`,
      machine: options.machine,
    });
  }
  return recent;
}
