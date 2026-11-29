import { join } from 'node:path';
import type { Context } from '../core/context.ts';
import { claudeConfigDirectory } from './paths.ts';
import { historyEntries, transcriptPath } from './claude.ts';
import { bestTitle, readTranscriptMeta } from './transcript.ts';
import { sessionNamePattern } from './types.ts';

export const resumeNameLimit = 40;
export const resumeNameFallback = 'claude';

export interface ResumeTarget {
  sessionId: string;
  transcript: string;
  cwd: string | null;
  remoteName: string | null;
  title: string;
}

export function slugSessionName(text: string): string {
  const slug = text
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, resumeNameLimit)
    .replace(/[^A-Za-z0-9]+$/, '');
  return sessionNamePattern.test(slug) ? slug : resumeNameFallback;
}

export function resumeSessionName(target: Pick<ResumeTarget, 'remoteName' | 'title'>): string {
  return slugSessionName(target.remoteName ?? target.title);
}

export function uniqueSessionName(base: string, taken: ReadonlySet<string>): string {
  let candidate = base;
  for (let attempt = 2; taken.has(candidate); attempt++) {
    const suffix = `-${attempt}`;
    candidate = `${base.slice(0, resumeNameLimit - suffix.length)}${suffix}`;
  }
  return candidate;
}

export async function readResumeTarget(
  context: Pick<Context, 'env' | 'paths'>,
  sessionId: string,
  sourceFolder = '',
): Promise<ResumeTarget> {
  const root = claudeConfigDirectory(context);
  const transcript = await transcriptPath(root, { sessionId, cwd: sourceFolder });
  if (!transcript)
    throw new Error(
      `No Claude transcript for session ${sessionId} on this machine; dojo session list --json lists the sessions it can resume.`,
    );
  const meta = await readTranscriptMeta(transcript);
  const entry = (await historyEntries(join(root, 'history.jsonl'))).get(sessionId);
  return {
    sessionId,
    transcript,
    cwd: meta.cwd ?? entry?.cwd ?? null,
    remoteName: meta.remoteName,
    title: bestTitle(meta, entry?.title || sessionId.slice(0, 8)),
  };
}
