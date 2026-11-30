import type { Context } from '../core/context.ts';
import { readConfig, type Account, type Tool } from './config.ts';
import { readAccountIdentity } from './identity.ts';

type Named = Pick<Account, 'tool' | 'name' | 'email'>;
const provider = (tool: Tool) => (tool === 'claude' ? 'Claude' : 'Codex');
const lower = (email?: string) => email?.trim().toLowerCase();

export class NoAccount extends Error {}

// Accounts are shown by email. The folder name is an internal id, shown only for an account that
// has no email yet.
export function accountLabel(account: Pick<Account, 'name' | 'email'>): string {
  if (account.name === 'main') return (account.email ?? 'signed out') + ' · default';
  return account.email ?? 'signed out · ' + account.name;
}

export function accountArgument(account: Named): string {
  return account.name === 'main' ? 'main' : (account.email ?? account.name);
}

export function loginCommand(account: Named): string {
  return (
    'dojo login ' + account.tool + (account.name === 'main' ? '' : ' ' + accountArgument(account))
  );
}

// Finds one account by its email, a unique part of it, main or default, or its internal id.
export function matchAccount<T extends Named>(
  accounts: readonly T[],
  query: string,
  tool?: Tool,
): T {
  const wanted = query.trim().toLowerCase();
  const pool = accounts.filter((a) => !tool || a.tool === tool);
  let found = ['main', 'default'].includes(wanted)
    ? pool.filter((a) => a.name === 'main')
    : pool.filter((a) => lower(a.email) === wanted || a.name === wanted);
  if (!found.length && wanted) found = pool.filter((a) => lower(a.email)?.includes(wanted));
  if (found.length === 1) return found[0];
  const kind = tool ? provider(tool) + ' account' : 'account';
  if (!found.length) throw new NoAccount(`No ${kind} matches ${query}.`);
  const tools = new Set(found.map((a) => a.tool));
  if (tools.size > 1 && found.length === tools.size)
    throw new Error(
      `${query} matches a Claude and a Codex account. Add --tool claude or --tool codex.`,
    );
  const names = found.map((a) => (tool ? '' : provider(a.tool) + ' ') + accountLabel(a));
  throw new Error(`${query} matches more than one ${kind}: ${names.join(', ')}.`);
}

// A default profile signed in outside dojo has no recorded email, so ask its provider.
export async function findAccount(context: Context, query: string, tool?: Tool): Promise<Account> {
  const { accounts } = await readConfig(context);
  const wanted = query.trim().toLowerCase();
  if (
    ['main', 'default'].includes(wanted) &&
    !accounts.some((a) => a.name === 'main' && (!tool || a.tool === tool))
  )
    throw new NoAccount(
      tool
        ? `Dojo does not track the default ${provider(tool)} account on this machine. Run dojo login ${tool} to track it.`
        : 'Dojo does not track a default account on this machine. Run dojo login claude or dojo login codex to track one.',
    );
  const exact =
    ['main', 'default'].includes(wanted) ||
    accounts.some(
      (a) => (!tool || a.tool === tool) && (a.name === wanted || lower(a.email) === wanted),
    );
  const known = exact
    ? accounts
    : await Promise.all(
        accounts.map(async (a) =>
          a.email || a.name !== 'main' || (tool && a.tool !== tool)
            ? a
            : { ...a, email: await readAccountIdentity(context, a).catch(() => undefined) },
        ),
      );
  return accounts[known.indexOf(matchAccount(known, query, tool))];
}
