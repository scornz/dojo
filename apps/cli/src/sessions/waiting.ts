import { z } from 'zod';
import { readJson, writeJson } from '../core/files.ts';
import type { Session, SessionTool } from './types.ts';

export const activityFile = 'sessions-activity.json';

export interface TrackedSession extends Session {
  procStart?: string;
  statusUpdatedAt?: string | null;
}

const activitySchema = z.object({
  schema: z.literal(1),
  seen: z.record(z.string(), z.object({ generation: z.string(), activeAt: z.number() })),
});
type Activity = z.infer<typeof activitySchema>;

interface Seen {
  generation: string;
  activeAt: number | null;
}

function identity(session: TrackedSession): { key: string; generation: string } | null {
  if (session.tool === 'claude')
    return session.pid === null
      ? null
      : { key: `claude:${session.pid}`, generation: session.procStart ?? '' };
  return { key: `codex:${session.id}`, generation: '' };
}

function plain(session: TrackedSession): Session {
  const { procStart: _procStart, statusUpdatedAt: _statusUpdatedAt, ...rest } = session;
  return rest;
}

export class WaitingTracker {
  private readonly seen = new Map<string, Seen>();
  private loading: Promise<void> | undefined;
  private dirty = false;

  constructor(private readonly path: string | null = null) {}

  load(): Promise<void> {
    this.loading ??= this.read();
    return this.loading;
  }

  private async read(): Promise<void> {
    if (this.path === null) return;
    const parsed = activitySchema.safeParse(await readJson(this.path).catch(() => undefined));
    if (!parsed.success) return;
    for (const [key, entry] of Object.entries(parsed.data.seen))
      if (!this.seen.has(key))
        this.seen.set(key, { generation: entry.generation, activeAt: entry.activeAt });
  }

  // A tool whose read failed lists no sessions at all, so its entries are kept rather than pruned;
  // dropping them would read every thread as never having worked once the app-server is back.
  apply(
    sessions: readonly TrackedSession[],
    now: number,
    unavailable: ReadonlySet<SessionTool> = new Set(),
  ): Session[] {
    const present = new Set<string>();
    const result = sessions.map((session): Session => {
      const id = identity(session);
      if (!id) return plain(session);
      present.add(id.key);
      let entry = this.seen.get(id.key);
      if (!entry || entry.generation !== id.generation) {
        entry = { generation: id.generation, activeAt: null };
        this.seen.set(id.key, entry);
        this.dirty = true;
      }
      if (session.status === 'busy' || session.status === 'blocked') {
        if (entry.activeAt === null) this.dirty = true;
        entry.activeAt = now;
      }
      if (session.status === 'idle' && entry.activeAt !== null)
        return {
          ...plain(session),
          status: 'waiting',
          detail: null,
          waitingSince: session.statusUpdatedAt ?? session.updatedAt,
        };
      return plain(session);
    });
    for (const key of [...this.seen.keys()])
      if (!present.has(key) && !unavailable.has(key.slice(0, key.indexOf(':')) as SessionTool)) {
        this.seen.delete(key);
        this.dirty = true;
      }
    return result;
  }

  async save(): Promise<void> {
    if (this.path === null || !this.dirty) return;
    this.dirty = false;
    const seen: Activity['seen'] = {};
    for (const [key, entry] of this.seen)
      if (entry.activeAt !== null)
        seen[key] = { generation: entry.generation, activeAt: entry.activeAt };
    try {
      await writeJson(this.path, { schema: 1, seen } satisfies Activity);
    } catch {
      this.dirty = true;
    }
  }

  async track(
    sessions: readonly TrackedSession[],
    now: number,
    unavailable?: ReadonlySet<SessionTool>,
  ): Promise<Session[]> {
    await this.load();
    const result = this.apply(sessions, now, unavailable);
    await this.save();
    return result;
  }

  get size(): number {
    return this.seen.size;
  }
}
