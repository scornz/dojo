import { providerSpawnFailure, SignInError } from './sign-in-errors.ts';
import { readClaudeLogin } from './identity.ts';
import type { Context } from '../core/context.ts';
import { accountEnv, type Account } from './config.ts';

export async function providerLoginArgs(context: Context, account: Account): Promise<string[]> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY)
    throw new SignInError('tty');
  const env = accountEnv(context, account);
  let argv: string[];
  if (account.tool === 'claude') {
    const help = account.email
      ? await context.runner
          .spawn(['claude', 'auth', 'login', '--help'], {
            env,
            cwd: context.paths.home,
            signal: context.signal,
            timeoutMs: 5000,
          })
          .catch((error) => {
            context.signal.throwIfAborted();
            if ((error as NodeJS.ErrnoException).code === 'ENOENT')
              providerSpawnFailure(error, 'claude');
            return undefined;
          })
      : undefined;
    if (
      help &&
      help.code !== 0 &&
      /(?:unknown|unrecognized|unsupported) command\s+['"]?(?:auth|login)\b/i.test(help.stderr)
    )
      throw new SignInError('claudeLogin');
    // Email is only a browser prefill hint. Identity is verified against the registration after login.
    const hasEmail = help?.code === 0 && /^\s*--email(?:[ =]|$)/m.test(help.stdout);
    argv = [
      'claude',
      'auth',
      'login',
      ...(account.email && hasEmail ? ['--email', account.email] : []),
    ];
  } else argv = ['codex', 'login', '--device-auth'];
  return argv;
}

export async function loginProvider(
  context: Context,
  account: Account,
  argv: string[],
): Promise<void> {
  const result = await context.runner
    .spawn(argv, {
      env: accountEnv(context, account),
      stdio: 'inherit',
      timeoutMs: 10 * 60_000,
      signal: context.signal,
    })
    .catch((error) => providerSpawnFailure(error, account.tool));
  if (result.code !== 0)
    throw new Error(
      'The provider sign-in did not complete. Try again with dojo login ' +
        account.tool +
        ' ' +
        account.name +
        '.',
    );
}

export async function logoutProvider(context: Context, account: Account): Promise<boolean> {
  const argv = account.tool === 'claude' ? ['claude', 'auth', 'logout'] : ['codex', 'logout'];
  try {
    if (account.tool === 'claude' && !(await readClaudeLogin(context, account)).email) return true;
    const result = await context.runner.spawn(argv, {
      env: accountEnv(context, account),
      stdio: 'ignore',
      timeoutMs: 15_000,
      signal: context.signal,
    });
    return result.code === 0;
  } catch {
    context.signal.throwIfAborted();
    return false;
  }
}
