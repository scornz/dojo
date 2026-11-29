import { providerSpawnFailure, SignInError } from './sign-in-errors.ts';
import { resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import type { Context } from '../core/context.ts';
import type { RunningProcess } from '../core/runner.ts';
import { accountEnv, accountPaths, type Account } from './config.ts';

export class ProfileMismatch extends Error {}

export interface ClaudeLogin {
  email?: string;
  loginExpiresAt?: number;
  accessExpiresAt?: number;
  refreshExpiresAt?: number;
}

function timestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0)
    return value < 1e11 ? value * 1000 : value;
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value)) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

export async function readClaudeLogin(
  context: Context,
  account: Account,
  cwd?: string,
): Promise<ClaudeLogin> {
  const options = {
    cwd,
    env: accountEnv(context, account),
    timeoutMs: 15_000,
    signal: context.signal,
  };
  const statusCommand = (args: string[]) =>
    context.runner
      .spawn(['claude', 'auth', 'status', ...args], options)
      .catch((error) => providerSpawnFailure(error, 'claude'));
  let result = await statusCommand(['--json']);
  if (
    result.code !== 0 &&
    /(?:unknown|unrecognized|unexpected) (?:option|argument)[^\n]*--json/i.test(result.stderr)
  )
    result = await statusCommand([]); // Official auth status defaults to JSON.
  let status;
  try {
    status = JSON.parse(result.stdout);
  } catch {
    throw new SignInError('claudeStatus');
  }
  if (
    status?.configDirectory !== undefined &&
    !(account.name === 'main' && status.configDirectory === null)
  ) {
    const expected = accountPaths(context, account).config;
    if (typeof status.configDirectory !== 'string' || !status.configDirectory)
      throw new ProfileMismatch('Claude reported a different profile directory.');
    if (resolve(status.configDirectory) !== expected) {
      const actual = await realpath(status.configDirectory).catch(() => undefined);
      if (!actual || actual !== (await realpath(expected).catch(() => undefined)))
        throw new ProfileMismatch('Claude reported a different profile directory.');
    }
  }
  if (status?.loggedIn === false) return {};
  if (status?.authMethod !== 'claude.ai')
    throw new Error('Claude did not report a subscription account.');
  if (
    result.code !== 0 ||
    status?.loggedIn !== true ||
    typeof status.email !== 'string' ||
    !status.email.trim()
  )
    throw new Error('Claude could not confirm its account identity.');
  return {
    email: status.email.trim().toLowerCase(),
    loginExpiresAt: timestamp(status.loginExpiresAt),
    accessExpiresAt: timestamp(status.expiresAt),
    refreshExpiresAt: timestamp(status.refreshTokenExpiresAt),
  };
}

export async function readAccountIdentity(
  context: Context,
  account: Account,
): Promise<string | undefined> {
  if (account.tool === 'claude') return (await readClaudeLogin(context, account)).email;
  const env = accountEnv(context, account);
  let child: RunningProcess;
  let answered = false;
  let email: string | undefined;
  const send = (message: unknown) => child.stdin?.write(JSON.stringify(message) + '\n');
  child = context.runner.start(['codex', 'app-server', '--listen', 'stdio://'], {
    cwd: context.paths.home,
    env,
    signal: context.signal,
    timeoutMs: 15_000,
    onLine(line, stream) {
      if (stream !== 'stdout') return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.id === 1 && !msg.error) {
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'account/read', params: { refreshToken: false } });
      } else if (msg.id === 2 || msg.error) {
        answered = msg.id === 2 && !msg.error;
        const info = msg.result?.account;
        if (info?.type === 'chatgpt' && typeof info.email === 'string')
          email = info.email.trim().toLowerCase();
        child.stdin?.end();
      }
    },
  });
  send({
    id: 1,
    method: 'initialize',
    params: {
      clientInfo: { name: 'dojo', version: context.version },
      capabilities: { experimentalApi: true },
    },
  });
  const result = await child.completion;
  if (result.code !== 0 || !answered) throw new Error('Codex could not report its login status.');
  return email;
}
