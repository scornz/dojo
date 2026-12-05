import { servingClaudePids } from '../daemon/claude-workers.ts';
import { ensureClaudeTrust } from '../daemon/providers.ts';
import { realpath, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import {
  accountEnv,
  accountPaths,
  claudeMemoryVariable,
  readConfig,
  type Account,
} from '../accounts/config.ts';
import { readAccountIdentity } from '../accounts/identity.ts';
import { readJson, writeJson } from '../core/files.ts';
import type { Context } from '../core/context.ts';
import { terminateVerified } from '../daemon/state.ts';
import { processLiveness } from './process.ts';
import { readClaudeRegistry, readClaudeRecent, type ClaudeSession } from './claude.ts';
import { readCodexSessions } from './codex.ts';
import { readResumeTarget, resumeSessionName, uniqueSessionName } from './resume.ts';
import { Tmux, claudeResumeCommand, loginShellCommand, shellQuote } from './tmux.ts';
import { type RecentSession, type Session } from './types.ts';
import { WaitingTracker } from './waiting.ts';

export type SessionAction = 'resume' | 'continue' | 'close';
export interface SessionReport {
  host: string;
  unavailable: { tool: 'codex'; account: string; reason?: string }[];
  live: (Session & { account: string })[];
  recent: (RecentSession & { account?: string })[];
}
export class SessionError extends Error {}
const tmuxSession = (name: string) => 'dojo-claude-' + name;

function requireReadyAccount(accounts: Account[], expected: Account) {
  const current = accounts.find((a) => a.tool === expected.tool && a.name === expected.name);
  if (!current || current.changePending || current.email !== expected.email)
    throw new SessionError(
      'Claude account ' +
        expected.name +
        ' changed or has an account change in progress. Retry when it finishes.',
    );
}

export class SessionController {
  private readonly trackers = new Map<string, WaitingTracker>();
  private operations = Promise.resolve();
  private observations = Promise.resolve();
  constructor(
    private readonly ctx: Context,
    private readonly mainCodexEmail?: () => string | undefined,
  ) {}
  private scope(a: Account): Context {
    return { ...this.ctx, env: accountEnv(this.ctx, a) };
  }
  private ownerFile(): string {
    return join(this.ctx.paths.config, 'daemon', 'session-owners.json');
  }
  private async owners(): Promise<Record<string, string>> {
    return ((await readJson(this.ownerFile())) as Record<string, string>) ?? {};
  }
  private track(account: Account) {
    const key = account.tool + '-' + account.name;
    let tracker = this.trackers.get(key);
    if (!tracker) {
      tracker = new WaitingTracker(
        join(this.ctx.paths.config, 'daemon', 'sessions', key + '.json'),
      );
      this.trackers.set(key, tracker);
    }
    return tracker;
  }
  private async claudeLive(account: Account): Promise<ClaudeSession[]> {
    const rows = await readClaudeRegistry(this.scope(account), { machine: hostname() });
    if (!rows.length) return rows;
    const servers = await servingClaudePids(
      this.ctx,
      account,
      rows.map((r) => r.pid),
    );
    for (const row of rows) {
      if (!row.pid || !servers.has(row.pid)) continue;
      if (!servers.get(row.pid)) {
        row.processVerified = false;
        row.processReason = 'The account service could not establish ownership of this process.';
      } else {
        row.processRole = 'rc-server';
        if (row.registrationMatched) {
          row.processVerified = true;
          delete row.processReason;
        }
      }
    }
    return rows;
  }
  list(withRecent = true): Promise<SessionReport> {
    const result = this.observations.then(() => this.observe(withRecent));
    this.observations = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  private async observe(withRecent: boolean): Promise<SessionReport> {
    const config = await readConfig(this.ctx);
    const report: SessionReport = { host: hostname(), unavailable: [], live: [], recent: [] };
    const owners = await this.owners();
    let changed = false;
    const recentIds = new Set<string>();
    for (const a of config.accounts) {
      const scope = this.scope(a);
      if (a.tool === 'claude') {
        const rows = await this.claudeLive(a);
        for (const row of rows)
          if (
            row.processVerified === true &&
            row.processRole !== 'rc-server' &&
            owners[row.id] !== a.name
          ) {
            owners[row.id] = a.name;
            changed = true;
          }
        report.live.push(
          ...(await this.track(a).track(rows, Date.now())).map((s) => ({ ...s, account: a.name })),
        );
        if (withRecent) {
          for (const row of await readClaudeRecent(scope, {
            machine: report.host,
            exclude: new Set(rows.map((r) => r.id)),
          })) {
            if (!recentIds.has(row.id)) {
              report.recent.push({ ...row, account: owners[row.id] });
              recentIds.add(row.id);
            }
          }
        }
      } else {
        const rows = await readCodexSessions(
          scope,
          a,
          { machine: report.host, remoteHost: null },
          a.name === 'main' ? this.mainCodexEmail?.() : undefined,
        );
        if (rows.error)
          report.unavailable.push({ tool: 'codex', account: a.name, reason: rows.error });
        const tracked = await this.track(a).track(
          rows.live,
          Date.now(),
          new Set(rows.error ? ['codex'] : []),
        );
        report.live.push(...tracked.map((s) => ({ ...s, account: a.name })));
        if (withRecent) report.recent.push(...rows.recent.map((s) => ({ ...s, account: a.name })));
      }
    }
    if (changed) await writeJson(this.ownerFile(), owners);
    const liveIds = new Set(report.live.filter((r) => r.tool === 'claude').map((r) => r.id));
    report.recent = report.recent.filter((r) => r.tool !== 'claude' || !liveIds.has(r.id));
    return report;
  }
  private async closeLive(account: Account, expected: ClaudeSession, destination?: Account) {
    const tmux = new Tmux(this.scope(account));
    const group = tmuxSession(account.name);
    const target = expected.tmux?.session === group ? expected.tmux.target : undefined;
    const panePid = target && (await tmux.panePid(target));
    const row = (await this.claudeLive(account)).find(
      (item) =>
        item.id === expected.id &&
        item.pid === expected.pid &&
        item.procStart === expected.procStart,
    );
    const pid = row?.pid;
    if (!row || !pid)
      throw new SessionError('Could not verify the live Claude session before closing it.');
    const stillOwned = async () => {
      const serving = (await servingClaudePids(this.ctx, account, [pid])).get(pid);
      if (serving === false)
        throw new SessionError('Could not verify whether a project server owns this process.');
      if (row.processRole === 'rc-server' || serving === true)
        throw new SessionError(
          'This is the account Remote Control server. Close an individual session instead.',
        );
      const state = await processLiveness(pid, row.procStart, this.ctx);
      if (state === 'unknown')
        throw new SessionError('Could not verify the live Claude session before closing it.');
      if (state === 'live' && destination) {
        const { accounts } = await readConfig(this.ctx);
        requireReadyAccount(accounts, account);
        requireReadyAccount(accounts, destination);
      }
      return state === 'live';
    };
    if (!(await stillOwned()))
      throw new SessionError('Could not verify the live Claude session before closing it.');
    const managedPane = target && row.tmux?.target === target && panePid === pid;
    await terminateVerified(this.ctx, pid, stillOwned);
    if (await stillOwned()) throw new SessionError('The live Claude session did not close.');
    if (managedPane && !(await tmux.closeDeadPane(target, pid)))
      throw new SessionError('Could not close the source session pane.');
  }

  private async checkSharedProjects(accounts: Account[]): Promise<void> {
    const shared = await realpath(join(this.ctx.paths.home, '.claude', 'projects')).catch(
      () => undefined,
    );
    for (const account of accounts) {
      const projects = join(accountPaths(this.ctx, account).config, 'projects');
      if (!shared || (await realpath(projects).catch(() => undefined)) !== shared)
        throw new SessionError(
          'Continuation requires a shared Claude projects directory on this machine.',
        );
    }
  }

  mutate(action: SessionAction, account: string, value: string, folder?: string): Promise<unknown> {
    const result = this.operations.then(() => this.run(action, account, value, folder));
    this.operations = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  private async run(action: SessionAction, name: string, value: string, folder?: string) {
    if (action === 'continue' && folder !== undefined)
      throw new SessionError('Continuation uses the session’s original working directory.');
    const config = await readConfig(this.ctx);
    const account = config.accounts.find((a) => a.tool === 'claude' && a.name === name);
    if (!account) throw new SessionError('Unknown Claude account ' + name + '.');
    if (action !== 'close') requireReadyAccount(config.accounts, account);
    const scope = this.scope(account);
    const tmux = new Tmux(scope);
    const group = tmuxSession(name);
    const live = await this.claudeLive(account);
    if (action === 'close') {
      await this.list(false);
      const row = live.find((s) => s.id === value || s.name === value || s.remoteName === value);
      if (!row) return { closed: false };
      await this.closeLive(account, row);
      return { closed: true, id: row.id, account: name };
    }
    const email = await readAccountIdentity(this.ctx, account);
    if (
      !email ||
      (account.email && email !== account.email.toLowerCase()) ||
      (name !== 'main' && !account.email)
    )
      throw new SessionError(
        'Sign in to the registered Claude account before launching a session.',
      );

    const names = await tmux.windowNames(group);
    let handoff: { account: Account; row: ClaudeSession } | undefined;
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value))
      throw new SessionError('A Claude session ID is required.');
    const report = await this.list(false);
    const writers = report.live.filter((s) => s.tool === 'claude' && s.id === value);
    if (writers.length > 1)
      throw new SessionError('More than one live Claude session has this ID.');
    const active = writers[0];
    if (active?.processRole === 'rc-server')
      throw new SessionError(
        'This is the account Remote Control server. Select an individual session instead.',
      );
    if (action === 'resume' && active)
      throw new SessionError('This session is still live under ' + active.account + '.');
    const pending: { account: string; id: string; target: string }[] = [];
    for (const candidate of config.accounts.filter((a) => a.tool === 'claude')) {
      for (const target of await tmux.resumePanes(tmuxSession(candidate.name), value)) {
        if (active?.account !== candidate.name || active.tmux?.target !== target)
          pending.push({ account: candidate.name, id: value, target });
      }
    }
    if (pending.length) {
      if (action === 'continue' && !active && pending.length === 1 && pending[0].account === name)
        return pending[0];
      throw new SessionError('This session is already starting.');
    }
    if (action === 'continue' && active?.account === name) {
      const row = live.find((item) => item.id === value && item.pid === active.pid);
      if (!row?.pid || (await processLiveness(row.pid, row.procStart, scope)) !== 'live')
        throw new SessionError('Could not verify the live Claude session.');
      return {
        account: name,
        id: value,
        name: active.remoteName ?? active.name,
        target: active.tmux?.target ?? null,
      };
    }
    const sourceName = active?.account ?? (await this.owners())[value];
    const switching = sourceName !== undefined && sourceName !== name;
    if (action === 'continue' || switching) {
      const source = config.accounts.find((a) => a.tool === 'claude' && a.name === sourceName);
      await this.checkSharedProjects(
        source && source.name !== name ? [source, account] : [account],
      );
      if (active) {
        const row =
          source &&
          (await this.claudeLive(source)).find((s) => s.id === value && s.pid === active.pid);
        if (!source || !row) throw new SessionError('Could not verify the live source session.');
        requireReadyAccount(config.accounts, source);
        handoff = { account: source, row };
      }
    }
    const history = await readResumeTarget(scope, value, active?.cwd);
    folder ??= active?.cwd ?? history.cwd ?? undefined;
    if (!folder)
      throw new SessionError(
        action === 'continue'
          ? 'The original working directory is unavailable.'
          : 'Supply the original working folder with --folder.',
      );
    const windowName = uniqueSessionName(resumeSessionName(history), new Set(names));
    const requested = folder;
    const cwd = await realpath(
      requested === '~'
        ? this.ctx.paths.home
        : requested.startsWith('~/')
          ? join(this.ctx.paths.home, requested.slice(2))
          : resolve(requested),
    );
    if (!(await stat(cwd)).isDirectory())
      throw new SessionError('A working directory is required.');
    requireReadyAccount((await readConfig(this.ctx)).accounts, account);
    await ensureClaudeTrust(this.ctx, account, cwd);
    if (handoff) await this.closeLive(handoff.account, handoff.row, account);
    if ((await this.list(false)).live.some((s) => s.tool === 'claude' && s.id === value))
      throw new SessionError('A Claude session is still writing this transcript.');
    requireReadyAccount((await readConfig(this.ctx)).accounts, account);
    await tmux.ensureSession(group);
    const args = claudeResumeCommand('claude', windowName, value);
    const lane =
      name === 'main'
        ? ['-u', 'CLAUDE_CONFIG_DIR', '-u', claudeMemoryVariable]
        : [
            'CLAUDE_CONFIG_DIR=' + accountPaths(this.ctx, account).config,
            claudeMemoryVariable + '=' + accountEnv(this.ctx, account)[claudeMemoryVariable],
          ];
    const unset = [
      'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'OPENAI_API_KEY',
      'CODEX_API_KEY',
    ].flatMap((k) => ['-u', k]);
    const env = [
      'env',
      ...unset,
      ...lane,
      'DOJO_RESUME_SESSION_ID=' + value,
      'HOME=' + this.ctx.paths.home,
      'PATH=' + scope.env.PATH,
    ]
      .map(shellQuote)
      .join(' ');
    requireReadyAccount((await readConfig(this.ctx)).accounts, account);
    const target = await tmux.newWindow({
      session: group,
      cwd,
      name: windowName,
      command: loginShellCommand(scope.env, 'exec ' + env + ' ' + args),
    });
    return { account: name, name: windowName, target };
  }
}
