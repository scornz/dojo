import type { Context } from '../core/context.ts';
import { daemonRequest } from '../daemon/control.ts';
import { SessionController, type SessionReport } from './controller.ts';

export async function readLocalSessions(context: Context): Promise<SessionReport> {
  try {
    return (await daemonRequest(context, 'sessions/list')) as SessionReport;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error;
    return new SessionController(context).list();
  }
}
