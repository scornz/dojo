import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import qr from 'qrcode';
import { z } from 'zod';
import { accountPaths, readConfig } from '../accounts/config.ts';
import { matchAccount } from './naming.ts';
import type { Context } from '../core/context.ts';
import { acquireLock } from '../core/lock.ts';
import { daemonStatus } from '../daemon/control.ts';
import { connectForPairing, verifyPairingPeer } from './pairing.ts';
import { runRegisteredOnHost, sshAlias } from '../hosts/remote.ts';

export type PairDevice = 'phone' | 'desktop';
export interface PairingDisplay {
  display: string;
  expiresAt: number;
}
export const pairDeviceSchema = z.enum(['phone', 'desktop']);
export type PairingTarget = { account: string; host?: string; device: PairDevice };
const issues = {
  account: 'Sign in to the registered Codex account and refresh first.',
  busy: 'An account change is in progress. Try pairing after it completes.',
  relay:
    'This account’s remote-control relay must be connected before pairing. Check the host’s relay status.',
  changed: 'The active Codex profile or relay changed. Refresh and select the intended host again.',
  manual:
    'The provider did not supply a desktop pairing code. Check the Codex version or use the native pairing flow.',
  expired: 'The provider pairing code expired. Request a new code when ready.',
  source: 'Codex could not complete this pairing request. Check the account and relay, then retry.',
} as const;
type Issue = keyof typeof issues;
export class PairingIssue extends Error {
  constructor(readonly issue: Issue) {
    super(issues[issue]);
  }
}
const duration = 15000;
const manual = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 -]{1,63}$/);
const phoneCode = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[\x21-\x7e]+$/);
const wire = z.object({ code: z.string().min(1).max(512), expiresAt: z.number().int().positive() });
export async function localPairingCode(c: Context, target: PairingTarget) {
  const device = pairDeviceSchema.parse(target.device);
  const unlock = await acquireLock(join(c.paths.config, 'account-changes.lock'));
  if (!unlock) throw new PairingIssue('busy');
  try {
    let row;
    try {
      row = matchAccount((await daemonStatus(c)).accounts, target.account, 'codex');
    } catch {
      throw new PairingIssue('account');
    }
    const name = row.name;
    const registration = (await readConfig(c)).accounts.find(
      (a) => a.tool === 'codex' && a.name === name,
    );
    if (
      !registration ||
      registration.changePending ||
      row?.auth !== 'signed_in' ||
      !row.email ||
      (registration.email && registration.email.toLowerCase() !== row.email.toLowerCase()) ||
      (name !== 'main' && !registration.email)
    )
      throw new PairingIssue('account');
    if (row.server.relay !== 'connected' || !row.server.environmentId)
      throw new PairingIssue('relay');
    const account = { ...registration, email: row.email },
      peer = await connectForPairing(c, account);
    try {
      if (
        !peer.client.codexHome ||
        (await realpath(peer.client.codexHome)) !==
          (await realpath(accountPaths(c, account).config)) ||
        peer.environmentId !== row.server.environmentId
      )
        throw new PairingIssue('changed');
      const data = (await peer.client.request('remoteControl/pairing/start', {
        manualCode: device === 'desktop',
      })) as {
        pairingCode?: unknown;
        manualPairingCode?: unknown;
        environmentId?: unknown;
        expiresAt?: unknown;
      };
      if (data?.environmentId !== peer.environmentId) throw new PairingIssue('changed');
      const code =
        device === 'desktop'
          ? manual.safeParse(data.manualPairingCode).data
          : phoneCode.safeParse(data.pairingCode).data;
      if (!code) throw new PairingIssue(device === 'desktop' ? 'manual' : 'source');
      const at = typeof data.expiresAt === 'number' ? data.expiresAt : 0;
      const expiresAt = at < 1e10 ? at * 1000 : at;
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())
        throw new PairingIssue('expired');
      if ((await verifyPairingPeer(peer.client, account)) !== peer.environmentId)
        throw new PairingIssue('changed');
      c.signal.throwIfAborted();
      return { code, expiresAt };
    } finally {
      peer.client.close();
    }
  } catch (error) {
    c.signal.throwIfAborted();
    throw error instanceof PairingIssue ? error : new PairingIssue('source');
  } finally {
    await unlock();
  }
}
export async function requestDashboardPairing(
  context: Context,
  target: PairingTarget,
  signal?: AbortSignal,
): Promise<PairingDisplay> {
  const device = pairDeviceSchema.parse(target.device);
  const c = {
    ...context,
    signal: AbortSignal.any([
      context.signal,
      AbortSignal.timeout(duration),
      ...(signal ? [signal] : []),
    ]),
  };
  let value: { code: string; expiresAt: number };
  if (target.host !== undefined) {
    const peer = sshAlias(target.host);
    const reply = await runRegisteredOnHost(
      c,
      peer,
      ['_pair-display', '--', target.account, device],
      false,
    );
    if (reply.code !== 0)
      throw new Error(
        'The peer could not return a pairing result. Check its Dojo version and signed-in relay.',
      );
    let response;
    try {
      response = JSON.parse(reply.stdout);
    } catch {
      throw new PairingIssue('source');
    }
    if (!response?.ok)
      throw new PairingIssue(Object.hasOwn(issues, response?.issue) ? response.issue : 'source');
    const checked = wire.safeParse(response.value);
    if (!checked.success) throw new PairingIssue('source');
    value = checked.data;
  } else value = await localPairingCode(c, target);
  c.signal.throwIfAborted();
  if (value.expiresAt <= Date.now()) throw new PairingIssue('expired');
  const expiresAt = Math.min(value.expiresAt, Date.now() + 120_000);
  if (device === 'desktop') {
    const valid = manual.safeParse(value.code);
    if (!valid.success) throw new PairingIssue('manual');
    return { display: valid.data, expiresAt };
  }
  if (!phoneCode.safeParse(value.code).success) throw new PairingIssue('source');
  const display = await qr.toString(
    'https://chatgpt.com/codex/pair?pairing_code=' + encodeURIComponent(value.code),
    { type: 'utf8', margin: 4, errorCorrectionLevel: 'M' },
  );
  return { display: display.replace(/\n$/, ''), expiresAt };
}
