import { open, stat } from 'node:fs/promises';
import { z } from 'zod';
const truncate = (text: string, width: number): string =>
  text.length > width ? text.slice(0, Math.max(0, width - 1)) + '…' : text;

export const titleLimit = 80;
const promptLimit = 200;
const windowBytes = 256 * 1024;
const chunkBytes = 1 << 20;
const cacheLimit = 200;

const localCommandSchema = z.object({
  commandRun: z.object({ command: z.string(), args: z.string().optional() }).optional(),
  content: z.string().optional(),
});
const remoteControlCommands = /^(remote-control|rc)$/;
const remoteControlContent = /<command-name>\/(?:remote-control|rc)<\/command-name>/;
const commandArgsContent = /<command-args>([^<]*)<\/command-args>/;

const lineSchema = z.object({
  type: z.string(),
  sessionId: z.string().optional(),
  cwd: z.string().optional(),
  gitBranch: z.string().optional(),
  aiTitle: z.string().optional(),
  customTitle: z.string().optional(),
  agentName: z.string().optional(),
  lastPrompt: z.string().optional(),
  bridgeSessionId: z.string().optional(),
  isMeta: z.boolean().optional(),
  message: z.object({ content: z.unknown() }).optional().catch(undefined),
});
const typePattern = /"type"\s*:\s*"([A-Za-z-]+)"/;
const metaTypes = new Set([
  'system',
  'ai-title',
  'custom-title',
  'agent-name',
  'last-prompt',
  'bridge-session',
]);

export function sessionTitle(text: string, limit = titleLimit): string {
  const line =
    text
      .split(/\r?\n/)
      .map((candidate) => candidate.trim())
      .find(Boolean) ?? '';
  return truncate(line, limit);
}

export function remoteControlArgs(line: string): string | undefined {
  if (!line.includes('local_command')) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return undefined;
  }
  const parsed = localCommandSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const { commandRun, content } = parsed.data;
  if (commandRun)
    return remoteControlCommands.test(commandRun.command)
      ? commandRun.args?.trim() || undefined
      : undefined;
  if (!content || !remoteControlContent.test(content)) return undefined;
  return commandArgsContent.exec(content)?.[1].trim() || undefined;
}

export interface TranscriptMeta {
  sessionId: string | null;
  cwd: string | null;
  gitBranch: string | null;
  aiTitle: string | null;
  customTitle: string | null;
  agentName: string | null;
  firstPrompt: string | null;
  lastPrompt: string | null;
  bridgeSessionId: string | null;
  remoteName: string | null;
}

export function emptyTranscriptMeta(): TranscriptMeta {
  return {
    sessionId: null,
    cwd: null,
    gitBranch: null,
    aiTitle: null,
    customTitle: null,
    agentName: null,
    firstPrompt: null,
    lastPrompt: null,
    bridgeSessionId: null,
    remoteName: null,
  };
}

export function bestTitle(meta: TranscriptMeta, fallback: string): string {
  return sessionTitle(
    meta.customTitle ?? meta.agentName ?? meta.aiTitle ?? meta.firstPrompt ?? fallback,
  );
}

function trimmed(value: string | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

function promptText(content: unknown): string | null {
  if (typeof content !== 'string') return null;
  const text = content.trim();
  if (!text || text.startsWith('<')) return null;
  return text.slice(0, promptLimit);
}

export function transcriptLineType(line: string): string | undefined {
  if (!line.startsWith('{')) return undefined;
  return typePattern.exec(line)?.[1];
}

export function applyTranscriptLine(meta: TranscriptMeta, line: string): void {
  const type = transcriptLineType(line);
  if (!type) return;
  const user = type === 'user';
  if (!user && !metaTypes.has(type)) return;
  if (user && meta.firstPrompt !== null) return;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return;
  }
  const parsed = lineSchema.safeParse(raw);
  if (!parsed.success) return;
  const entry = parsed.data;
  meta.sessionId = trimmed(entry.sessionId) ?? meta.sessionId;
  meta.cwd = trimmed(entry.cwd) ?? meta.cwd;
  meta.gitBranch = trimmed(entry.gitBranch) ?? meta.gitBranch;
  meta.aiTitle = trimmed(entry.aiTitle) ?? meta.aiTitle;
  meta.customTitle = trimmed(entry.customTitle) ?? meta.customTitle;
  meta.agentName = trimmed(entry.agentName) ?? meta.agentName;
  meta.lastPrompt = trimmed(entry.lastPrompt) ?? meta.lastPrompt;
  meta.bridgeSessionId = trimmed(entry.bridgeSessionId) ?? meta.bridgeSessionId;
  meta.remoteName = remoteControlArgs(line) ?? meta.remoteName;
  if (user && !entry.isMeta) meta.firstPrompt = promptText(entry.message?.content);
}

export async function eachTranscriptLine(
  path: string,
  size: number,
  onLine: (line: string) => void,
): Promise<void> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(chunkBytes);
    let read = 0;
    let rest = Buffer.alloc(0);
    while (read < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(chunkBytes, size - read), read);
      if (bytesRead === 0) break;
      read += bytesRead;
      const data = Buffer.concat([rest, buffer.subarray(0, bytesRead)]);
      const cut = data.lastIndexOf(10);
      if (cut < 0) {
        rest = data;
        continue;
      }
      for (const line of data.subarray(0, cut).toString('utf8').split('\n')) onLine(line);
      rest = data.subarray(cut + 1);
    }
    if (rest.length > 0) onLine(rest.toString('utf8'));
  } finally {
    await handle.close();
  }
}

function scanWhole(path: string, meta: TranscriptMeta, size: number): Promise<void> {
  return eachTranscriptLine(path, size, (line) => applyTranscriptLine(meta, line));
}

async function scanWindow(
  path: string,
  meta: TranscriptMeta,
  start: number,
  length: number,
  partial: 'head' | 'tail',
): Promise<void> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    let data = buffer.subarray(0, bytesRead);
    // The tail read starts one byte early, so a window that already begins on a line boundary
    // finds that byte's newline at index 0 and keeps its first line instead of discarding it.
    const cut = partial === 'head' ? data.lastIndexOf(10) : data.indexOf(10);
    if (cut < 0) return;
    data = partial === 'head' ? data.subarray(0, cut) : data.subarray(cut + 1);
    for (const line of data.toString('utf8').split('\n')) applyTranscriptLine(meta, line);
  } finally {
    await handle.close();
  }
}

async function scan(path: string, size: number): Promise<TranscriptMeta> {
  const meta = emptyTranscriptMeta();
  if (size <= windowBytes * 2) {
    await scanWhole(path, meta, size);
    return meta;
  }
  const tailStart = size - windowBytes - 1;
  await scanWindow(path, meta, 0, windowBytes, 'head');
  await scanWindow(path, meta, tailStart, size - tailStart, 'tail');
  if (meta.aiTitle !== null) return meta;
  const full = emptyTranscriptMeta();
  await scanWhole(path, full, size);
  return full;
}

interface CachedMeta {
  size: number;
  mtimeMs: number;
  meta: TranscriptMeta;
}

const cache = new Map<string, CachedMeta>();

export async function readTranscriptMeta(path: string): Promise<TranscriptMeta> {
  let info;
  try {
    info = await stat(path);
  } catch {
    return emptyTranscriptMeta();
  }
  if (!info.isFile()) return emptyTranscriptMeta();
  const cached = cache.get(path);
  if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
    cache.delete(path);
    cache.set(path, cached);
    return { ...cached.meta };
  }
  let meta: TranscriptMeta;
  try {
    meta = await scan(path, info.size);
  } catch {
    return emptyTranscriptMeta();
  }
  cache.delete(path);
  cache.set(path, { size: info.size, mtimeMs: info.mtimeMs, meta });
  for (const key of cache.keys()) {
    if (cache.size <= cacheLimit) break;
    cache.delete(key);
  }
  return { ...meta };
}
