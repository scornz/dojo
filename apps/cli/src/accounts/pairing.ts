import { createInterface } from 'node:readline';
import { accountCodexSocket } from '../daemon/codex-socket.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import qrcode from 'qrcode';
import { z } from 'zod';
import type { Context } from '../core/context.ts';
import { AppServer } from '../daemon/appserver.ts';
import type { Account } from './config.ts';
import { accountArgument } from './naming.ts';

const remoteStatus = z.object({ status: z.string(), environmentId: z.string().nullable() });
const signedIn = z.object({
  account: z.object({ type: z.literal('chatgpt'), email: z.string() }).nullable(),
});
const pageSchema = z.object({
  data: z.array(
    z.object({
      deviceType: z.string().nullable().optional(),
      platform: z.string().nullable().optional(),
    }),
  ),
  nextCursor: z.string().nullish(),
});
const codeSchema = z.object({
  pairingCode: z.string(),
  manualPairingCode: z.string().nullable(),
  expiresAt: z.number(),
});

async function paired(
  client: AppServer,
  environmentId: string,
): Promise<{ phone: boolean; desktop: boolean }> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  const result = { phone: false, desktop: false };
  do {
    const page = pageSchema.parse(
      await client.request('remoteControl/client/list', { environmentId, cursor, limit: 100 }),
    );
    for (const device of page.data) {
      const label = (device.deviceType ?? '') + ' ' + (device.platform ?? '');
      result.phone ||= /iphone|ipad|ios|android|mobile|phone|tablet/i.test(label);
      result.desktop ||=
        /mac|darwin|windows|win32|linux|desktop|laptop/i.test(label) && !/android/i.test(label);
    }
    if (result.phone && result.desktop) break;
    cursor = page.nextCursor ?? undefined;
    if (cursor) {
      if (seen.has(cursor) || seen.size >= 20)
        throw new Error('Codex returned an invalid client list.');
      seen.add(cursor);
    }
  } while (cursor);
  return result;
}

export async function connectForPairing(
  context: Context,
  account: Account,
): Promise<{ client: AppServer; environmentId: string }> {
  const client = await AppServer.connect(
    await accountCodexSocket(context, account),
    context.version,
    { signal: context.signal, timeoutMs: 2500 },
  );
  try {
    return { client, environmentId: await verifyPairingPeer(client, account) };
  } catch (error) {
    client.close();
    throw error;
  }
}

export async function verifyPairingPeer(client: AppServer, account: Account): Promise<string> {
  const remote = remoteStatus.parse(await client.request('remoteControl/status/read'));
  if (remote.status !== 'connected' || !remote.environmentId)
    throw new Error('Codex Remote Control is not connected.');
  const identity = signedIn.parse(
    await client.request('account/read', { refreshToken: false }),
  ).account;
  if (!identity || identity.email.trim().toLowerCase() !== account.email?.trim().toLowerCase())
    throw new Error('Codex pairing did not confirm the registered account.');
  return remote.environmentId;
}

export async function pairAccount(context: Context, account: Account): Promise<void> {
  if (!process.stdin.isTTY || !process.stderr.isTTY || context.json) return;
  context.stderr('Checking optional Codex device pairing…');
  const { client, environmentId } = await connectForPairing(context, account);
  const abort = () => client.close();
  context.signal.addEventListener('abort', abort, { once: true });
  let terminal: ReturnType<typeof createInterface> | undefined;
  let skipped = false;
  try {
    let roles = await paired(client, environmentId);
    if (roles.phone && roles.desktop) return;
    terminal = createInterface({ input: process.stdin, terminal: false });
    terminal.once('line', () => {
      skipped = true;
    });
    let code: z.infer<typeof codeSchema> | undefined;
    const deadline = Date.now() + 5 * 60_000;
    while (!skipped && Date.now() < deadline) {
      context.signal.throwIfAborted();
      if (!code || Date.now() >= code.expiresAt - 15_000) {
        code = codeSchema.parse(
          await client.request('remoteControl/pairing/start', { manualCode: true }),
        );
        if (code.expiresAt < 10_000_000_000) code.expiresAt *= 1000;
        context.stderr('Pair Codex for ' + account.name + '. Press Enter to skip.');
        if (!roles.phone) {
          const url =
            'https://chatgpt.com/codex/pair?pairing_code=' + encodeURIComponent(code.pairingCode);
          context.stderr('Scan this QR code with your phone.');
          context.stderr(await qrcode.toString(url, { type: 'terminal', small: true }));
        }
        if (!roles.desktop && code.manualPairingCode)
          context.stderr(
            'ChatGPT desktop → Settings → Connections → Control other devices. Enter ' +
              code.manualPairingCode +
              '.',
          );
      }
      await sleep(1500, undefined, { signal: context.signal });
      if (skipped) break;
      const next = await paired(client, environmentId);
      if (next.phone && next.desktop) {
        context.stderr('Phone and desktop paired.');
        return;
      }
      if (next.phone !== roles.phone || next.desktop !== roles.desktop) code = undefined;
      roles = next;
    }
    context.stderr(
      'Pairing can be continued with dojo pair codex ' +
        accountArgument(account) +
        ' --device phone.',
    );
  } finally {
    terminal?.close();
    context.signal.removeEventListener('abort', abort);
    client.close();
  }
}
