import { join } from 'node:path';
import { accountPaths, type Account } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';
import { daemonPaths, readIdentity } from './state.ts';

export const nativeCodexSocket = (context: Context, account: Account) =>
  join(accountPaths(context, account).config, 'app-server-control', 'app-server-control.sock');
export const directCodexSocket = (context: Context, account: Account) =>
  join(daemonPaths(context).root, 'codex-' + account.name + '.sock');

export async function accountCodexSocket(context: Context, account: Account): Promise<string> {
  const record = await readIdentity(
    context,
    join(daemonPaths(context).children, 'codex.' + account.name + '.json'),
  );
  return record?.codexTransport === 'direct'
    ? directCodexSocket(context, account)
    : nativeCodexSocket(context, account);
}
