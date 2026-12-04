import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  accountEnv,
  claudeMemoryVariable,
  providerAuthOverrides,
  type Account,
} from '../accounts/config.ts';
import { checkProfileRoot, ensureLaunchDirectory } from '../accounts/layout.ts';
import type { Context } from '../core/context.ts';

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export function terminalCommand(context: Context, account: Account, directory: string): string {
  const env = accountEnv(context, account);
  const shell = env.SHELL || '/bin/sh';
  const providerVariable = account.tool === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
  const keys = ['HOME', 'PATH', providerVariable];
  if (account.tool === 'claude') keys.push(claudeMemoryVariable);
  if (account.tool === 'codex' && account.name !== 'main') keys.push('CODEX_SQLITE_HOME');
  if (env.SSH_AUTH_SOCK) keys.push('SSH_AUTH_SOCK');
  if (env.DOJO_NO_UPDATE === '1') keys.push('DOJO_NO_UPDATE');
  return [
    '#!/bin/sh',
    'unset ' + providerAuthOverrides.join(' '),
    ...keys.map((key) => {
      const value = env[key];
      return value === undefined ? `unset ${key}` : `export ${key}=${shellQuote(value)}`;
    }),
    'rm -f "$0"',
    `cd ${shellQuote(directory)} || exit 1`,
    `exec ${shellQuote(shell)} -i`,
    '',
  ].join('\n');
}

export async function openTerminal(
  context: Context,
  account: Account,
  directory = process.cwd(),
): Promise<number> {
  if (process.platform !== 'linux' && process.platform !== 'darwin')
    throw new Error('Opening an account terminal requires macOS or Linux.');
  await checkProfileRoot(context, account, { owned: true });
  if (process.platform !== 'darwin') {
    if (!process.stdin.isTTY || !process.stdout.isTTY)
      throw new Error('Run dojo open terminal from an interactive terminal on Linux.');
    const env = accountEnv(context, account);
    const shell = env.SHELL || '/bin/sh';
    const shellResult = await context.runner.spawn([shell, '-i'], {
      cwd: directory,
      env,
      signal: context.signal,
      stdio: 'inherit',
    });
    return shellResult.code;
  }

  const launchers = join(context.paths.config, 'terminals');
  const launcher = join(launchers, `${randomUUID()}.command`);
  for (const path of [context.paths.config, launchers]) await ensureLaunchDirectory(path);
  await writeFile(launcher, terminalCommand(context, account, directory), {
    mode: 0o700,
    flag: 'wx',
  });
  try {
    const result = await context.runner.spawn(['/usr/bin/open', '-a', 'Terminal', launcher], {
      env: accountEnv(context, account),
      signal: context.signal,
      timeoutMs: 15_000,
    });
    if (result.code !== 0) throw new Error('Could not open Terminal.');
    return 0;
  } catch (error) {
    await rm(launcher, { force: true });
    throw error;
  }
}

// Runs one command with the account's environment, as if typed in its terminal.
export async function runAs(context: Context, account: Account, argv: string[]): Promise<number> {
  await checkProfileRoot(context, account, { owned: true });
  // Ctrl-C reaches the command from the terminal, and the command decides when to stop.
  const interrupt = context.interrupt;
  context.interrupt = () => {};
  try {
    const result = await context.runner.spawn(argv, {
      env: accountEnv(context, account),
      signal: context.signal,
      stdio: 'inherit',
    });
    return result.code;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(argv[0] + ' was not found.');
    throw error;
  } finally {
    context.interrupt = interrupt;
  }
}
