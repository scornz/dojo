import { createConnection } from 'node:net';
import { resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import type { Context } from '../core/context.ts';
import { accountPaths } from '../accounts/config.ts';
import { daemonPaths } from '../daemon/state.ts';
import { claudeReading, type UsageReading } from './reading.ts';

function notifyDaemon(
  context: Context,
  configDirectory: string,
  observedAt: string,
  usage?: UsageReading,
): Promise<void> {
  return new Promise((done) => {
    const socket = createConnection({
      path: daemonPaths(context).socket,
      signal: AbortSignal.any([context.signal, AbortSignal.timeout(100)]),
    });
    const finish = () => {
      socket.destroy();
      done();
    };
    socket.once('error', finish);
    socket.once('connect', () => {
      // A status-line render waits only for the local write, never the daemon's queue or cache I/O.
      socket.end(
        JSON.stringify({
          schema: 1,
          method: 'usage/claude',
          params: { configDirectory, observedAt, usage },
        }) + '\n',
        finish,
      );
    });
  });
}

export async function captureStatusLine(context: Context, forward: boolean): Promise<void> {
  const chunks: Buffer[] = [];
  let size = 0;
  if (forward) process.stdout.on('error', () => {});
  for await (const raw of process.stdin) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (forward) process.stdout.write(chunk);
    size += chunk.length;
    if (size <= 1024 * 1024) chunks.push(chunk);
  }
  if (size > 1024 * 1024) return;
  try {
    const input = JSON.parse(Buffer.concat(chunks).toString());
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      !['rate_limits', 'session_id', 'model', 'version'].some((key) => Object.hasOwn(input, key))
    )
      return;
    const now = new Date();
    const usage = claudeReading(input, now);
    const configDirectory = resolve(
      context.env.CLAUDE_CONFIG_DIR ||
        accountPaths(context, { tool: 'claude', name: 'main' }).config,
    );
    await notifyDaemon(
      context,
      await realpath(configDirectory).catch(() => configDirectory),
      now.toISOString(),
      usage,
    );
  } catch {
    /* Optional collection must keep the user's status line usable. */
  }
}
