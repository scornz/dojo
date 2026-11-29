import { linuxExpiry } from './linux-expiry.ts';
import type { Context } from '../core/context.ts';
import { accountEnv, type Account } from './config.ts';
import { readClaudeLogin, type ClaudeLogin } from './identity.ts';
import { accountLabel, loginCommand } from './naming.ts';

const skew = 10 * 60_000;
const isContended = /another process.{0,80}refresh|refresh.{0,80}(in progress|locked)/i;
const isRevoked = /\binvalid_grant\b|refresh token.{0,40}(revoked|expired)|not logged in/i;

async function withTiming(ctx: Context, account: Account, auth: ClaudeLogin): Promise<ClaudeLogin> {
  if (auth.accessExpiresAt !== undefined && auth.refreshExpiresAt !== undefined) return auth;
  const local = await linuxExpiry(ctx, account);
  return {
    ...auth,
    accessExpiresAt: auth.accessExpiresAt ?? local.accessExpiresAt,
    refreshExpiresAt: auth.refreshExpiresAt ?? local.refreshExpiresAt,
  };
}

export class ClaudeRefresh {
  private readonly attempts = new Map<
    string,
    { expiry: number; after: number; state: 'ok' | 'unavailable' | 'revoked' }
  >();
  forget(name: string): void {
    this.attempts.delete(name);
  }

  async check(
    context: Context,
    account: Account,
    auth: ClaudeLogin,
  ): Promise<{ auth: ClaudeLogin; restart: boolean }> {
    if (
      !auth.email ||
      (account.name !== 'main' && !account.email) ||
      (account.email && auth.email !== account.email.toLowerCase())
    )
      return { auth, restart: false };
    auth = await withTiming(context, account, auth);
    const unchanged = { auth, restart: false };
    const now = Date.now();
    if (auth.refreshExpiresAt !== undefined && auth.refreshExpiresAt <= now)
      return { auth: { ...auth, email: undefined }, restart: false };
    const expiry = auth.accessExpiresAt;
    if (expiry === undefined || expiry - now > skew) return unchanged;
    const last = this.attempts.get(account.name);
    if (last?.expiry === expiry && last.after > now) {
      if (last.state === 'revoked') return { auth: { ...auth, email: undefined }, restart: false };
      if (last.state === 'unavailable')
        throw new Error('Claude has not confirmed the last refresh.');
      return unchanged;
    }
    this.attempts.set(account.name, { expiry, after: now + 5 * 60_000, state: 'unavailable' });
    const result = await context.runner.spawn(
      ['claude', '-p', 'Reply with the single word OK', '--model', 'haiku', '--tools', ''],
      {
        env: accountEnv(context, account),
        cwd: context.paths.home,
        timeoutMs: 60_000,
        signal: context.signal,
      },
    );
    if (result.code !== 0) {
      const text = result.stdout + ' ' + result.stderr;
      if (isRevoked.test(text)) {
        this.attempts.set(account.name, { expiry, after: Infinity, state: 'revoked' });
        return { auth: { ...auth, email: undefined }, restart: false };
      }
      if (isContended.test(text))
        this.attempts.set(account.name, { expiry, after: now + 30_000, state: 'unavailable' });
      throw new Error('Claude could not confirm a refresh. Its login status is unknown.');
    }
    const next = await readClaudeLogin(context, account);
    const updated = next.email === auth.email ? await withTiming(context, account, next) : next;
    // A successful turn may run before Claude itself renews. Allow one more check at expiry.
    this.attempts.set(account.name, {
      expiry,
      after: expiry > now ? expiry : Number.POSITIVE_INFINITY,
      state: 'ok',
    });
    const restart =
      updated.email === auth.email &&
      updated.accessExpiresAt !== undefined &&
      updated.accessExpiresAt > expiry;
    return { auth: updated, restart };
  }
}

export function expiryWarning(
  account: Account,
  auth: Pick<ClaudeLogin, 'email' | 'loginExpiresAt' | 'refreshExpiresAt'>,
  now = Date.now(),
): string | undefined {
  const at = Math.min(auth.loginExpiresAt ?? Infinity, auth.refreshExpiresAt ?? Infinity);
  if (!Number.isFinite(at) || at - now > 3 * 86_400_000) return;
  const days = Math.max(0, Math.ceil((at - now) / 86_400_000));
  const kind = at === auth.loginExpiresAt ? 'reported login' : 'refresh token';
  const when =
    days === 0
      ? kind + ' deadline has passed'
      : kind + ' expires in ' + days + ' day' + (days === 1 ? '' : 's');
  const who = account.email ?? auth.email ?? accountLabel(account);
  return who + ' ' + when + '. Run ' + loginCommand(account) + '.';
}
