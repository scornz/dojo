import {
  projectFolders,
  remoteControlApproval,
  remoteControlReady,
  type ProjectStatus,
} from './claude-projects.ts';
import { reconcileClaudeWorkers, stopClaudeWorkers } from './claude-workers.ts';
import { refreshRecords, sharedFolders, type Server } from './claude-resume.ts';
import { productId } from '../core/product.ts';
import { ClaudeUsageMonitor, type NativeUsageResult } from '../usage/native-claude.ts';
import {
  combineClaudeUsage,
  retainNativeMeasurements,
  savedUsage,
  saveUsage,
  UsagePoller,
} from '../usage/sources.ts';
import { currentReading, timeWindowsOnly, type UsageReading } from '../usage/reading.ts';
import {
  describeCollection,
  inspectUsageHook,
  noteCallback,
  readReceipt,
  type UsageCollection,
} from '../usage/collector.ts';
import { readdir, rm, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hostname } from 'node:os';
import {
  accountPaths,
  accountSchema,
  readConfig,
  registerDefault,
  unseenDefaults,
  type Account,
  type Tool,
} from '../accounts/config.ts';
import { ClaudeRefresh, expiryWarning } from '../accounts/expiry.ts';
import { accountLabel, loginCommand } from '../accounts/naming.ts';
import { ProfileMismatch, readAccountIdentity, readClaudeLogin } from '../accounts/identity.ts';
import type { Context } from '../core/context.ts';
import { writeJson } from '../core/files.ts';
import {
  CodexServiceError,
  stopOwnedCodex,
  enableCodex,
  startCodex,
  hasRemoteControlConsent,
} from './providers.ts';
import { checkCodexEndpoint } from './providers.ts';
import {
  inspectCodexRuntime,
  runtimeDetails,
  restartVerifiedCodex,
  type CodexManagement,
  CodexRestartError,
  type RestartResult,
} from './codex-runtime.ts';
import { acquireLock } from '../core/lock.ts';
import { daemonPaths, readIdentity, sameProcess, terminate } from './state.ts';

type State =
  | 'stopped'
  | 'starting'
  | 'running'
  | 'connecting'
  | 'signed_out'
  | 'identity_mismatch'
  | 'unavailable';
export interface ServerStatus {
  relay?: 'connected' | 'connecting' | 'disabled' | 'unavailable';
  relayIssue?: {
    operation: 'status' | 'enable';
    reason:
      | 'managed_policy'
      | 'state_database'
      | 'auth_changed'
      | 'auth_required'
      | 'api_key_auth'
      | 'account_pending'
      | 'no_relay'
      | 'unsupported'
      | 'rejected'
      | 'timeout'
      | 'transport'
      | 'reported_error'
      | 'still_disabled'
      | 'unknown_status';
    code?: number;
    managedPolicyBlocksRelay?: true;
  };
  providerVersion?: string;
  installedVersion?: string;
  managedVersion?: string;
  management?: CodexManagement;
  restartToken?: string;
  restartVersion?: string;
  restartHint?: string;
  state: State;
  pid?: number;
  environmentId?: string;
  message?: string;
}
export interface AccountStatus extends Account {
  rcProjects?: ProjectStatus[];
  // False until the user approves Remote Control for this account, and the home folder it serves
  // when no folder is chosen.
  rcConsent?: boolean;
  desktop?: { available: boolean; reason?: string };
  usage?: UsageReading;
  usageCollection?: UsageCollection;
  sessions?: { live: number; waiting: number };
  sessionIssue?: string;
  auth?: 'signed_in' | 'signed_out' | 'unknown' | 'identity_mismatch';
  server: ServerStatus;
  loginExpiresAt?: number;
  accessExpiresAt?: number;
  refreshExpiresAt?: number;
  warning?: string;
}
export interface DaemonStatus {
  schema: 1;
  host: string;
  daemon: { pid: number; version: string; product?: string } | null;
  accounts: AccountStatus[];
  updatedAt: string;
}

const key = (a: Account) => a.tool + '.' + a.name;
export class Supervisor {
  private stopping = false;
  private lastHostFolder?: string;
  private sharedFolders = new Set<string>();
  private readonly usage = new UsagePoller();
  private readonly nativeUsage = new ClaudeUsageMonitor();
  private readonly refresh = new ClaudeRefresh();
  private readonly rows = new Map<string, AccountStatus>();
  private readonly paused = new Set<string>();
  private readonly next = new Map<string, number>();
  private readonly looked = new Map<Tool, number>();
  private pending = Promise.resolve();
  private updatedAt = new Date().toISOString();
  constructor(
    private readonly ctx: Context,
    private readonly lifecycle: Context = ctx,
  ) {}

  setSessions(
    live: { account: string; tool: string; status: string; processRole?: 'rc-server' }[],
    unavailable: { tool: string; account: string; reason?: string }[],
  ): void {
    for (const a of this.rows.values()) {
      const gap = unavailable.find((s) => s.tool === a.tool && s.account === a.name);
      if (gap) {
        a.sessionIssue = gap.reason ?? 'Session list unavailable.';
        delete a.sessions;
        continue;
      }
      delete a.sessionIssue;
      const own = live.filter(
        (s) => s.account === a.name && s.tool === a.tool && s.processRole !== 'rc-server',
      );
      a.sessions = {
        live: own.length,
        waiting: own.filter((s) => s.status === 'waiting' || s.status === 'blocked').length,
      };
    }
  }

  snapshot(): DaemonStatus {
    return {
      schema: 1,
      host: hostname(),
      daemon: { pid: process.pid, version: this.ctx.version, product: productId },
      accounts: [...this.rows.values()].map((row) => {
        const usage = row.usage && currentReading(row.usage);
        const c = row.usageCollection;
        return {
          ...row,
          ...(row.tool === 'claude' &&
            !row.rcProjects && {
              rcProjects: projectFolders(row, this.lastHostFolder ?? this.ctx.paths.home).map(
                (p) => ({
                  ...p,
                  state:
                    row.server.state === 'starting' ? ('starting' as const) : ('stopped' as const),
                }),
              ),
            }),
          usage,
          ...(c && {
            usageCollection: describeCollection(
              c.hook,
              c.lastCallbackAt,
              c.lastReadingAt,
              usage,
              this.nativeUsage.status(row),
              c.lastCallbackHadLimits,
            ),
          }),
        };
      }),
      updatedAt: this.updatedAt,
    };
  }

  recordClaudeUsage(
    configDirectory: string,
    observedAt: string,
    reading?: UsageReading,
  ): Promise<void> {
    return this.enqueue(async () => {
      const age = Date.now() - Date.parse(observedAt);
      if (
        this.stopping ||
        !Number.isFinite(age) ||
        age < -60_000 ||
        age > 120_000 ||
        (reading && reading.observedAt !== observedAt)
      )
        return;
      const config = await readConfig(this.ctx);
      const registrations = await Promise.all(
        config.accounts
          .filter((a) => a.tool === 'claude')
          .map(async (account) => {
            const path = resolve(accountPaths(this.ctx, account).config);
            return { account, path, canonical: await realpath(path).catch(() => path) };
          }),
      );
      const source = registrations.find(
        (r) => r.path === configDirectory || r.canonical === configDirectory,
      );
      if (!source || registrations.some((r) => r !== source && r.canonical === source.canonical))
        return;
      const a = source.account,
        row = this.rows.get(key(a));
      if (a.changePending || this.paused.has(key(a))) return;
      // A local callback can arrive between opening the socket and the first daemon reconciliation.
      const email =
        !row || (row.server.state === 'starting' && !row.auth)
          ? (await readClaudeLogin(this.ctx, a)).email
          : row.auth === 'signed_in'
            ? row.email
            : undefined;
      if (
        !email ||
        (a.name !== 'main' && !a.email) ||
        (a.email && a.email.toLowerCase() !== email.toLowerCase())
      )
        return;
      const verified = { ...a, email };
      let last = await savedUsage(this.ctx, verified);
      if (last && last.observedAt > observedAt) return;
      const incoming = reading && currentReading(reading);
      if (incoming && incoming.source === 'claude-status-line') {
        const facts = (r: UsageReading) =>
          JSON.stringify([
            r.fiveHour,
            r.sevenDay,
            r.source === 'claude-status-line' ? r.gatewaySpendLimit : null,
          ]);
        if (!last || facts(last) !== facts(incoming)) {
          if (await saveUsage(this.ctx, verified, incoming)) last = incoming;
        }
      }
      const receipt = await noteCallback(this.ctx, verified, observedAt, !!incoming);
      if (row?.auth === 'signed_in' && row.email?.toLowerCase() === email.toLowerCase()) {
        const native = await savedUsage(this.ctx, verified, true);
        const usage = combineClaudeUsage(last, native);
        const hook = row.usageCollection?.hook ?? (await inspectUsageHook(this.ctx, verified));
        this.rows.set(key(a), {
          ...row,
          usage,
          usageCollection: describeCollection(
            hook,
            receipt?.observedAt,
            [last?.observedAt, native?.observedAt].filter(Boolean).sort().at(-1),
            usage,
            undefined,
            receipt?.hadLimits,
          ),
        });
        this.updatedAt = new Date().toISOString();
      }
    });
  }

  refreshClaudeUsage(name: string, manual = true, background = false): Promise<NativeUsageResult> {
    const row = this.rows.get('claude.' + name);
    if (
      this.stopping ||
      !row ||
      row.auth !== 'signed_in' ||
      !row.email ||
      row.changePending ||
      this.paused.has(key(row))
    )
      return Promise.resolve({
        state: 'unavailable',
        message: 'Sign in to the selected Claude account first.',
      });
    const work = this.nativeUsage.poll(this.ctx, row, manual, async (reading, signal) => {
      let accepted = false;
      await this.enqueue(async () => {
        signal.throwIfAborted();
        const current = this.rows.get(key(row)),
          registrations = (await readConfig(this.ctx)).accounts;
        const registration = registrations.find((a) => a.tool === 'claude' && a.name === name);
        if (
          this.stopping ||
          !registration ||
          registration.changePending ||
          this.paused.has(key(row)) ||
          !current ||
          current.auth !== 'signed_in' ||
          current.email !== row.email ||
          (registration.email && registration.email.toLowerCase() !== row.email?.toLowerCase())
        )
          return;
        signal.throwIfAborted();
        const measured = retainNativeMeasurements(await savedUsage(this.ctx, row, true), reading);
        if (!(await saveUsage({ ...this.ctx, signal }, row, measured))) return;
        accepted = true;
        const usage = combineClaudeUsage(await savedUsage(this.ctx, row), measured);
        const c = current.usageCollection;
        this.rows.set(key(row), {
          ...current,
          usage,
          usageCollection: describeCollection(
            c?.hook ?? (await inspectUsageHook(this.ctx, row)),
            c?.lastCallbackAt,
            usage?.observedAt,
            usage,
            undefined,
            c?.lastCallbackHadLimits,
          ),
        });
        this.updatedAt = new Date().toISOString();
      });
      return accepted;
    });
    const pending = this.nativeUsage.status(row);
    return background && pending?.state === 'checking' ? Promise.resolve(pending) : work;
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const result = this.pending.then(work);
    this.pending = result.catch(() => {});
    return result;
  }

  private path(account: Account): string {
    return join(daemonPaths(this.ctx).children, key(account) + '.json');
  }

  private async stop(account: Account, context = this.ctx): Promise<void> {
    if (account.tool === 'claude') await stopClaudeWorkers(context, account);
    else {
      const path = this.path(account);
      const child = await readIdentity(context, path);
      if (child) {
        try {
          if (child.codexTransport !== 'direct') await stopOwnedCodex(context, account, child);
        } catch {
          context.signal.throwIfAborted();
        } finally {
          await terminate(context, child);
        }
      }
      await rm(path, { force: true });
    }
    this.rows.set(key(account), { ...account, server: { state: 'stopped' } });
    this.next.delete(key(account));
  }

  private readonly restarted = new Map<string, { from: string; to: string }>();
  async restartCodex(name: string, expected: string): Promise<RestartResult> {
    let result: RestartResult | undefined;
    await this.enqueue(async () => {
      if (this.stopping) throw new CodexRestartError('The Dojo daemon is stopping.');
      const release = await acquireLock(join(this.ctx.paths.config, 'account-changes.lock'));
      if (!release)
        throw new CodexRestartError(
          'An account change is in progress. Try again after it finishes.',
        );
      try {
        const config = await readConfig(this.ctx),
          a = config.accounts.find((a) => a.tool === 'codex' && a.name === name);
        const row = this.rows.get('codex.' + name);
        if (
          !a ||
          a.changePending ||
          this.paused.has(key(a)) ||
          row?.auth !== 'signed_in' ||
          !row.email ||
          (a.email && a.email.toLowerCase() !== row.email.toLowerCase()) ||
          (a.name !== 'main' && !a.email)
        )
          throw new CodexRestartError(
            'A verified, unchanged Codex account is required for restart.',
          );
        const profile = { ...a, email: row.email };
        const live = await readAccountIdentity(this.ctx, a);
        if (live !== row.email.toLowerCase())
          throw new CodexRestartError('The Codex login changed. Refresh before restarting.');
        const record = await readIdentity(this.ctx, this.path(a));
        const previous = this.restarted.get(name);
        if (
          previous?.from === expected &&
          previous.to === row.server.restartToken &&
          row.server.providerVersion
        ) {
          const current = await inspectCodexRuntime(this.ctx, profile, record, true);
          const peer = await checkCodexEndpoint(this.ctx, profile),
            serving = peer.version;
          if (
            serving &&
            runtimeDetails(profile, current, serving, peer.pid).restartToken === previous.to
          ) {
            result = {
              alreadyRestarted: true,
              servingVersion: serving,
              installedVersion: current.installedVersion,
            };
            return;
          }
        }
        const restarted = await restartVerifiedCodex(
          this.lifecycle,
          profile,
          record,
          expected,
          () => {
            this.ctx.signal.throwIfAborted();
            if (this.stopping) throw new CodexRestartError('The Dojo daemon is stopping.');
          },
        );
        if (restarted.replacement) {
          try {
            await writeJson(this.path(a), restarted.replacement);
          } catch (error) {
            await terminate(this.lifecycle, restarted.replacement);
            throw error;
          }
        }
        if (this.stopping) throw new CodexRestartError('The Dojo daemon is stopping.');
        this.next.delete(key(a));
        await this.step(a, config.hostFolder, true);
        this.updatedAt = new Date().toISOString();
        const after = this.rows.get(key(a))?.server;
        const attached = await checkCodexEndpoint(this.ctx, profile);
        if (
          !after?.providerVersion ||
          attached.version !== after.providerVersion ||
          attached.pid !== restarted.launched.pid ||
          !(await sameProcess(this.ctx, restarted.launched))
        )
          throw new CodexRestartError(
            'Codex restarted, but its replacement version or process could not be verified. Check status.',
          );
        if (after.restartToken)
          this.restarted.set(name, { from: expected, to: after.restartToken });
        else this.restarted.delete(name);
        const actual = after.providerVersion;
        result = {
          before: restarted.before,
          servingVersion: actual,
          installedVersion: after.installedVersion,
          targetVersion: restarted.expectedVersion,
          alreadyRestarted: false,
        };
      } finally {
        await release();
      }
    });
    if (!result) throw new CodexRestartError('Could not verify the restart outcome.');
    return result;
  }

  stopAccount(account: Account): Promise<void> {
    if (account.tool === 'claude') this.nativeUsage.cancel(account);
    return this.enqueue(async () => {
      const pending = (await readConfig(this.ctx)).accounts.some(
        (a) => a.tool === account.tool && a.name === account.name && a.changePending,
      );
      // Account mutations use the persisted pause so a canceled CLI cannot strand a second pause in memory.
      if (pending) this.paused.delete(key(account));
      else this.paused.add(key(account));
      if (account.tool === 'claude') this.refresh.forget(account.name);
      await this.stop(account);
    });
  }

  private async step(account: Account, hostFolder: string, force: boolean): Promise<void> {
    const id = key(account);
    const last = this.rows.get(id);
    if (this.paused.has(id)) return;
    let child = await readIdentity(this.ctx, this.path(account));
    if (account.changePending) {
      if (child || account.tool === 'claude') await this.stop(account);
      this.rows.set(id, {
        ...account,
        server: { state: 'stopped', message: 'An account change is pending.' },
      });
      return;
    }
    if (
      !force &&
      Date.now() < (this.next.get(id) ?? 0) &&
      (!last?.server.pid || last.server.pid === child?.pid)
    )
      return;
    let verified: Omit<AccountStatus, 'server'> = {
      ...account,
      auth: 'unknown',
      ...(account.tool === 'claude' && {
        rcProjects: projectFolders(account, hostFolder).map((p) => ({
          ...p,
          state: 'stopped' as const,
        })),
      }),
    };
    let usage: UsageReading | undefined;
    try {
      let auth =
        account.tool === 'claude'
          ? await readClaudeLogin(this.ctx, account)
          : { email: await readAccountIdentity(this.ctx, account) };
      if (account.tool === 'claude') {
        const checked = await this.refresh.check(this.ctx, account, auth);
        auth = checked.auth;
        if (checked.restart) {
          await this.stop(account);
          child = undefined;
        }
      }
      const email = auth.email;
      const timing = {
        auth: 'signed_in' as const,
        loginExpiresAt: auth.loginExpiresAt,
        accessExpiresAt: auth.accessExpiresAt,
        refreshExpiresAt: auth.refreshExpiresAt,
        warning: expiryWarning(account, auth),
      };
      if (
        !email ||
        (account.name !== 'main' && !account.email) ||
        (account.email && account.email.toLowerCase() !== email)
      ) {
        if (child || account.tool === 'claude') await this.stop(account);
        const mismatch = email && account.email;
        this.rows.set(id, {
          ...account,
          ...timing,
          // Someone signed this profile in to another account outside dojo.
          warning: mismatch
            ? `${accountLabel(account)}: signed in as ${email} instead. Run ${loginCommand(account)}.`
            : timing.warning,
          ...(account.tool === 'claude' && {
            rcProjects: projectFolders(account, hostFolder).map((p) => ({
              ...p,
              state: 'stopped' as const,
            })),
          }),
          auth: mismatch ? 'identity_mismatch' : 'signed_out',
          server: { state: mismatch ? 'identity_mismatch' : 'signed_out' },
        });
        this.next.set(id, Date.now() + 60_000);
        return;
      }
      verified = { ...account, ...timing, email };
      try {
        const saved = await savedUsage(this.ctx, { ...account, email });
        const valid = saved && currentReading(saved);
        usage = account.tool === 'codex' ? timeWindowsOnly(valid) : valid;
        if (account.tool === 'claude') {
          const report = await savedUsage(this.ctx, { ...account, email }, true);
          usage = combineClaudeUsage(saved, report);
          const hook = await inspectUsageHook(this.ctx, account);
          const receipt = await readReceipt(this.ctx, { ...account, email });
          verified.usageCollection = describeCollection(
            hook,
            receipt?.observedAt,
            [saved?.observedAt, report?.observedAt].filter(Boolean).sort().at(-1),
            usage,
            undefined,
            receipt?.hadLimits,
          );
        }
      } catch {
        this.ctx.signal.throwIfAborted();
      }
      if (account.tool === 'claude') {
        this.ctx.signal.throwIfAborted();
        // Without consent Claude would stop at its first-run question, so start nothing.
        const rcConsent = await remoteControlReady(this.ctx, account);
        const rcProjects = (
          await reconcileClaudeWorkers(
            this.lifecycle,
            account,
            hostFolder,
            await hasRemoteControlConsent(this.ctx, account),
            () => {
              this.ctx.signal.throwIfAborted();
              if (this.stopping) throw new Error('The Dojo daemon is stopping.');
            },
            { folders: this.sharedFolders, servers: () => this.claudeServers() },
          )
        ).map((p) =>
          p.state === 'stopped'
            ? { ...p, state: 'unavailable' as const, message: remoteControlApproval(account) }
            : p,
        );
        this.ctx.signal.throwIfAborted();
        const primary = rcProjects[0];
        this.rows.set(id, {
          ...verified,
          usage,
          rcProjects,
          rcConsent,
          server: { state: primary.state, pid: primary.pid, message: primary.message },
        });
        this.next.set(
          id,
          Date.now() + (rcProjects.some((p) => p.state === 'unavailable') ? 10_000 : 60_000),
        );
        return;
      }
      if (!child) {
        this.ctx.signal.throwIfAborted();
        child = await startCodex(this.lifecycle, account);
        if (child) {
          try {
            await writeJson(this.path(account), child);
          } catch (error) {
            await terminate(this.lifecycle, child);
            throw error;
          }
        }
        this.ctx.signal.throwIfAborted();
      }
      if (account.tool === 'codex') {
        try {
          usage = await this.usage.read(this.ctx, { ...account, email });
        } catch {
          this.ctx.signal.throwIfAborted();
        }
      }
      let status: ServerStatus = { state: 'running' };
      if (account.tool === 'codex') {
        const profile = { ...account, email };
        const runtime = await inspectCodexRuntime(this.ctx, profile, child, force);
        const ours = runtime.management === 'dojo-direct' || runtime.management === 'dojo-native';
        const { peerPid, ...relay } = await enableCodex(
          this.ctx,
          profile,
          ours ? child : undefined,
          force,
          runtime.managerServing,
        );
        status = {
          ...relay,
          ...runtimeDetails(profile, runtime, relay.providerVersion, peerPid),
          ...(ours && child && child.pid === peerPid ? { pid: child.pid } : {}),
        };
      } else if (child) status.pid = child.pid;
      this.rows.set(id, { ...verified, usage, server: status });
      this.next.set(id, Date.now() + (status.relay === 'connecting' ? 3_000 : 60_000));
    } catch (error) {
      this.ctx.signal.throwIfAborted();
      if (error instanceof ProfileMismatch) {
        if (child || account.tool === 'claude') await this.stop(account);
        this.rows.set(id, {
          ...account,
          auth: 'identity_mismatch',
          server: { state: 'identity_mismatch', message: 'Provider profile directory mismatch.' },
        });
        this.next.set(id, Date.now() + 60_000);
        return;
      }
      this.rows.set(id, {
        ...verified,
        usage,
        server: {
          state: 'unavailable',
          ...(child ? { pid: child.pid } : {}),
          message:
            (error as NodeJS.ErrnoException)?.code === 'ENOENT' && account.tool === 'codex'
              ? 'The Codex CLI or its local profile is missing from the daemon environment. Check the installation and restart Dojo.'
              : error instanceof CodexServiceError
                ? error.message
                : account.tool === 'codex'
                  ? verified.auth === 'signed_in'
                    ? 'Codex is signed in, but the local app-server could not be reached. Inspect its installation and retry.'
                    : 'Could not verify the Codex login. Check codex login status or sign in again.'
                  : 'Could not verify or start Claude Remote Control.',
        },
      });
      this.next.set(id, Date.now() + 10_000);
    }
  }

  private async recordedAccounts(): Promise<Account[]> {
    const accounts: Account[] = [];
    for (const file of await readdir(daemonPaths(this.ctx).children)) {
      const parts = file.split('.');
      if (
        !(parts.length === 3 && parts[2] === 'json') &&
        !(
          parts.length === 4 &&
          parts[0] === 'claude' &&
          /^[a-f0-9]{64}$/.test(parts[2]) &&
          parts[3] === 'json'
        )
      )
        continue;
      const account = accountSchema.safeParse({ tool: parts[0], name: parts[1] });
      if (account.success && !accounts.some((a) => key(a) === key(account.data)))
        accounts.push(account.data);
    }
    return accounts;
  }

  private claudeServers(): Server[] {
    return [...this.rows.values()].flatMap((account) =>
      account.tool === 'claude'
        ? (account.rcProjects ?? []).flatMap(({ folder, pid }) =>
            pid ? [{ account, folder, pid }] : [],
          )
        : [],
    );
  }

  // A default account dojo has not seen yet is tracked once it is signed in. Until then dojo
  // starts nothing for it and reports nothing about it, not even a missing CLI.
  private async lookForDefaults(force: boolean): Promise<void> {
    for (const tool of await unseenDefaults(this.ctx)) {
      if (!force && Date.now() < (this.looked.get(tool) ?? 0)) continue;
      this.looked.set(tool, Date.now() + 60_000);
      const main: Account = { tool, name: 'main' };
      // Codex keeps its login in auth.json. Without one, asking codex would only say signed out.
      const login = join(accountPaths(this.ctx, main).config, 'auth.json');
      if (tool === 'codex' && !(await stat(login).catch(() => undefined))) continue;
      const email = await readAccountIdentity(this.ctx, main).catch(() => {
        this.ctx.signal.throwIfAborted();
      });
      if (email) await registerDefault(this.ctx, tool, true);
    }
  }

  reconcile(force = false, resume?: Account): Promise<void> {
    return this.enqueue(async () => {
      if (this.stopping) return;
      if (resume) this.paused.delete(key(resume));
      await this.lookForDefaults(force);
      const config = await readConfig(this.ctx);
      this.lastHostFolder = config.hostFolder;
      this.sharedFolders = sharedFolders(
        config.accounts,
        await realpath(config.hostFolder).catch(() => config.hostFolder),
      );
      const ids = new Set(config.accounts.map(key));
      for (const account of await this.recordedAccounts())
        if (!ids.has(key(account))) await this.stop(account);
      for (const id of this.rows.keys())
        if (!ids.has(id)) {
          this.rows.delete(id);
          this.next.delete(id);
          this.paused.delete(id);
          if (id.startsWith('claude.')) this.refresh.forget(id.slice(7));
        }
      for (const account of config.accounts) {
        if (!this.rows.has(key(account)))
          this.rows.set(key(account), { ...account, server: { state: 'starting' } });
        if (!resume || key(resume) === key(account))
          await this.step(account, config.hostFolder, force);
      }
      await refreshRecords(this.ctx, this.claudeServers(), this.sharedFolders).catch(() =>
        this.ctx.signal.throwIfAborted(),
      );
      for (const account of this.rows.values())
        if (account.tool === 'claude' && account.auth === 'signed_in')
          void this.refreshClaudeUsage(account.name, false);
      this.updatedAt = new Date().toISOString();
    });
  }

  stopAll(context = this.ctx): Promise<void> {
    this.stopping = true;
    const cancelled = this.nativeUsage.cancel();
    return this.enqueue(async () => {
      let failed = false;
      for (const account of await this.recordedAccounts()) {
        try {
          await this.stop(account, context);
        } catch {
          failed = true;
        }
      }
      if (failed) throw new Error('Some account servers could not be stopped.');
    }).finally(async () => {
      await cancelled;
    });
  }
}
