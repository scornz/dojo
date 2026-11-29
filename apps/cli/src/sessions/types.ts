import { z } from 'zod';

export const sessionToolSchema = z.enum(['claude', 'codex']);
export type SessionTool = z.infer<typeof sessionToolSchema>;
export const sessionStatusSchema = z.enum(['busy', 'blocked', 'waiting', 'idle', 'unknown']);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;
export const linkKindSchema = z.enum(['claude-session', 'codex-remote']);
export type LinkKind = z.infer<typeof linkKindSchema>;

export const sessionSchema = z.object({
  tool: sessionToolSchema,
  id: z.string(),
  name: z.string(),
  remoteName: z.string().nullable().default(null),
  cwd: z.string(),
  branch: z.string().nullable(),
  status: sessionStatusSchema,
  detail: z.string().nullable().default(null),
  waitingSince: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
  pid: z.number().int().nullable(),
  processVerified: z.boolean().optional(),
  registrationMatched: z.boolean().optional(),
  processReason: z.string().optional(),
  processRole: z.literal('rc-server').optional(),
  tmux: z.object({ target: z.string(), session: z.string() }).nullable(),
  link: z.string().nullable(),
  linkKind: linkKindSchema.nullable(),
  remoteHost: z.string().nullable(),
  machine: z.string(),
});
export type Session = z.infer<typeof sessionSchema>;

export const recentSessionSchema = z.object({
  tool: sessionToolSchema,
  id: z.string(),
  title: z.string(),
  remoteName: z.string().nullable().default(null),
  cwd: z.string(),
  updatedAt: z.string(),
  resume: z.string(),
  machine: z.string(),
});
export type RecentSession = z.infer<typeof recentSessionSchema>;

export const sessionNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
