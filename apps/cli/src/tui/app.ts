import { loadThemes, saveReducedMotion, saveTheme, saveWelcomeSeen } from './theme.ts';
import { infoArt, logo } from './brand.ts';
import { localBundle, rememberedBundle } from '../core/bundle.ts';
import { automaticUpdates, setAutomaticUpdates } from '../core/update-policy.ts';
import { listSshAliases } from '../hosts/aliases.ts';
import { inspectHost } from '../hosts/remote.ts';
import type { Context } from '../core/context.ts';
import { buildRevision, isPreviewBuild } from '../core/env.ts';
import { combineAccounts, type CombinedStatus } from '../hosts/status.ts';
import {
  checkDashboardRcFolder,
  interactiveAction,
  requestDashboardPairing,
  runDashboardAction,
  type DashboardAction,
} from './actions.ts';
import { DashboardController } from './controller.ts';
import { readDashboard, readDashboardSessions } from './data.ts';
import { InputDecoder } from './input.ts';
import type { Metric } from './screen.ts';
import { renderView } from './view.ts';

const enterScreen = '\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[2J';
const leaveScreen = '\x1b[0m\x1b[?2004l\x1b[?1006l\x1b[?1003l\x1b[?7h\x1b[?25h\x1b[?1049l';
const success: Record<DashboardAction['kind'], string> = {
  'add-account': 'Account added.',
  login: 'Sign-in completed.',
  'remove-account': 'Account removed.',
  desktop: 'Desktop opened.',
  terminal: 'Terminal returned.',
  'add-host': 'Host added.',
  'remove-host': 'Host forgotten.',
  'start-daemon': 'Daemon started.',
  'restart-codex': 'Codex app-server restarted.',
  'set-rc-primary': 'Primary Remote Control project updated.',
  'add-rc-project': 'Remote Control project added.',
  'remove-rc-project': 'Remote Control project removed.',
  'enable-rc': 'Remote Control enabled.',
  'refresh-claude-usage': 'Claude usage check requested.',
  resume: 'Session resumed.',
  continue: 'Session continued.',
  close: 'Session closed.',
};

export async function runTui(context: Context): Promise<void> {
  const input = process.stdin,
    output = process.stdout;
  if (!input.isTTY || !output.isTTY || !input.setRawMode)
    throw new Error('The dashboard requires an interactive terminal.');
  const raw = Boolean(input.isRaw),
    lifetime = new AbortController(),
    reads = new Set<Promise<void>>();
  let visible = false,
    stopped = false,
    last: string[] = [],
    paintTimer: ReturnType<typeof setTimeout> | undefined;
  let previous = new Map<string, number>(),
    displayed = new Map<string, number>(),
    readingKey = '';
  let started = performance.now(),
    panelStarted = performance.now(),
    lastPanel: 'info' | 'welcome' | undefined,
    activitySince: number | undefined,
    dashboard: AbortController | undefined,
    refreshAgain = false;
  const pending = new Map<string | undefined, AbortController>();
  const observed = new Map<string | undefined, number>();
  let queue: (string | undefined)[] = [];
  let themeGeneration = 0;
  let settingsReady = false;
  let foreground: Promise<void> | undefined, poll: ReturnType<typeof setInterval> | undefined;
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const forceReduced = context.env.DOJO_REDUCED_MOTION === '1' || context.env.TERM === 'dumb';
  const ui = new DashboardController(
    {
      paint,
      refresh: () => refresh(true),
      saveTheme: (id) => storeSettings(() => saveTheme(scoped(lifetime.signal), id)),
      saveReducedMotion: (value) =>
        storeSettings(() => saveReducedMotion(scoped(lifetime.signal), value)),

      loadSessions: () => loadSessions(false),
      saveWelcome: () =>
        track(
          saveWelcomeSeen(context).catch(() => {
            if (!stopped) ui.message('Could not save onboarding progress.', 'warn');
          }),
        ),
      checkRcFolder: (target, signal) => checkDashboardRcFolder(scoped(signal), target),
      inspectHost: async (host, signal, needBundle) => {
        const read = scoped(signal);
        const found = await inspectHost(read, host);
        if (!needBundle && (found.state === 'ready' || found.state === 'stopped')) return found;
        const savedBundle = await localBundle(read).then(Boolean, () => false);
        read.signal.throwIfAborted();
        return { ...found, savedBundle };
      },
      saveAutomaticUpdates: (enabled) => {
        if (ui.busy || stopped) return;
        themeGeneration++;
        ui.busy = true;
        paint();
        track(
          setAutomaticUpdates(scoped(lifetime.signal), enabled)
            .then(() => {
              ui.automaticUpdates = enabled;
            })
            .catch((error) => {
              if (!stopped)
                ui.message(
                  error instanceof Error ? error.message : 'Could not save automatic updates.',
                  'bad',
                );
            })
            .finally(() => {
              ui.busy = false;
              paint();
            }),
        );
      },
      openAuthor: () => {
        const command = process.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open';
        track(
          context.runner
            .spawn([command, 'https://x.com/mikescornz'], {
              cwd: context.paths.home,
              env: context.env,
              signal: lifetime.signal,
              timeoutMs: 5_000,
            })
            .then((result) => {
              if (result.code) throw new Error();
            })
            .catch(() => {
              if (!stopped) ui.message('Could not open the author link in a browser.', 'warn');
            }),
        );
      },
      pairDevice: (entry, device, signal) =>
        requestDashboardPairing(scoped(signal), {
          account: entry.account.name,
          host: entry.host.alias,
          device,
        }),
      execute,
      quit: stop,
    },
    context.env.NO_COLOR === undefined && context.env.TERM !== 'dumb',
    context.paths.home,
    {
      version: context.version,
      revision: buildRevision,
      preview: isPreviewBuild,
      installed: process.execPath === context.paths.executable,
    },
  );
  ui.updatesOverridden = context.env.DOJO_NO_UPDATE === '1';

  function storeSettings(save: () => ReturnType<typeof saveTheme>) {
    if (ui.busy || stopped) return;
    themeGeneration++;
    ui.busy = true;
    track(
      (async () => {
        try {
          const settings = await save();
          if (!stopped) {
            ui.themes = settings;
            ui.message(settings.warning ?? 'Settings saved.', settings.warning ? 'warn' : 'good');
          }
        } catch (error) {
          if (!stopped)
            ui.message(
              error instanceof Error ? error.message : 'Settings could not be saved.',
              'bad',
            );
        } finally {
          ui.busy = false;
          paint();
        }
      })(),
    );
  }
  const decoder = new InputDecoder((event) => {
    if (!stopped && visible) ui.input(event);
  });
  const take = (chunk: Buffer | string) => decoder.feed(chunk);
  const onResize = () => {
    if (visible) {
      last = [];
      output.write('\x1b[2J');
      paint();
    }
  };
  function enter() {
    if (visible || stopped) return;
    visible = true;
    last = [];
    input.setRawMode(true);
    output.write(enterScreen);
    input.on('data', take);
    input.resume();
    output.on('resize', onResize);
    paint(true);
  }
  function leave() {
    if (!visible) return;
    visible = false;
    clearTimeout(paintTimer);
    paintTimer = undefined;
    activitySince = undefined;
    decoder.reset();
    input.off('data', take);
    input.pause();
    output.off('resize', onResize);
    try {
      if (!input.destroyed) input.setRawMode(raw);
    } catch {
      // The controlling terminal may have disconnected before cleanup.
    } finally {
      if (!output.destroyed) output.write(leaveScreen);
    }
  }
  function paint(animate = false) {
    if (stopped || !visible) return;
    try {
      if (animate) {
        started = performance.now();
        previous = displayed;
      }
      const now = performance.now();
      const reduced = forceReduced || !settingsReady || ui.themes.reducedMotion;
      const progress = reduced ? 1 : Math.min(1, (now - started) / 180);
      ui.animation = 1 - (1 - progress) ** 3;
      const active =
        ui.busy || ui.refreshing || pending.size > 0 || ui.pairingBusy() || !!ui.progress;
      activitySince = active ? (activitySince ?? now) : undefined;
      const elapsed = activitySince === undefined ? -1 : now - activitySince;
      const activityDelay = 160;
      const activityFrame = 105;
      ui.activity =
        elapsed >= activityDelay
          ? reduced
            ? -1
            : Math.floor((elapsed - activityDelay) / activityFrame)
          : undefined;
      const width = output.columns || 80,
        height = output.rows || 24;
      const panel = ui.animatedPanel();
      if (panel !== lastPanel) {
        lastPanel = panel;
        panelStarted = now;
      }
      const infoVisible = panel === 'info' && width >= 71 && height >= infoArt.height + 9;
      const logoVisible = panel === 'welcome' && width >= 48 && height >= 18;
      const logoFrame = Math.floor((now - panelStarted) / logo.intervalMs);
      ui.art =
        infoVisible && !reduced ? Math.floor((now - panelStarted) / infoArt.intervalMs) : undefined;
      ui.logoFrame = logoVisible && !reduced && logoFrame < logo.frames - 1 ? logoFrame : undefined;
      const model = ui.model();
      displayed = new Map();
      const meter = (key: string, metric: Metric) => {
        if (metric.percent === undefined) return;
        metric.fromPercent = previous.get(key) ?? 0;
        displayed.set(
          key,
          metric.fromPercent + (metric.percent - metric.fromPercent) * ui.animation,
        );
      };
      for (const row of model.rows)
        for (const m of row.metrics ?? []) meter(row.id + ':' + m.label, m);
      for (const m of model.detail?.fields ?? [])
        meter('detail:' + model.selected + ':' + m.label, m);
      const frame = renderView(model, {
        width,
        height,
      });
      ui.setFrame(frame);
      let change = '';
      for (let i = 0; i < Math.max(last.length, frame.lines.length); i++) {
        const line = frame.lines[i] ?? '';
        if (last[i] !== line) change += '\x1b[' + (i + 1) + ';1H' + line + '\x1b[0m\x1b[K';
      }
      if (change) output.write(change);
      last = frame.lines;
      const expiry = (ui.pairingExpiry() ?? 0) - Date.now();
      const activityTick =
        elapsed < 0
          ? Infinity
          : elapsed < activityDelay
            ? Math.ceil(activityDelay - elapsed)
            : reduced
              ? Infinity
              : activityFrame;
      const delay = Math.min(
        progress < 1 ? 24 : Infinity,
        ui.art !== undefined ? infoArt.intervalMs : Infinity,
        ui.logoFrame !== undefined ? logo.intervalMs : Infinity,
        activityTick,
        expiry > 0 ? expiry + 1 : Infinity,
      );
      clearTimeout(paintTimer);
      paintTimer = Number.isFinite(delay)
        ? setTimeout(() => {
            paintTimer = undefined;
            paint();
          }, delay)
        : undefined;
    } catch {
      stop();
      context.stderr('Dashboard rendering failed.');
    }
  }
  function scoped(signal: AbortSignal): Context {
    return { ...context, signal: AbortSignal.any([context.signal, lifetime.signal, signal]) };
  }
  function track(task: Promise<void>) {
    reads.add(task);
    void task.then(
      () => reads.delete(task),
      () => {
        reads.delete(task);
        if (!stopped && !ui.busy) ui.message('An update could not be completed.', 'bad');
      },
    );
  }
  function cancelReads() {
    dashboard?.abort();
    for (const request of pending.values()) request.abort();
    queue = [];
    dashboard = undefined;
    refreshAgain = false;
    ui.refreshing = false;
  }
  function refresh(force: boolean) {
    if (stopped || ui.busy) return;
    // The running read may predate the change that prompted this request, so run once more.
    if (dashboard) {
      refreshAgain ||= force;
      return;
    }
    const request = new AbortController(),
      began = Date.now();
    dashboard = request;
    ui.refreshing = true;
    paint();
    const valid = () => !stopped && !request.signal.aborted && dashboard === request;
    const themeRead = ++themeGeneration;
    const settingsRead = (async () => {
      try {
        const read = scoped(request.signal);
        const [settings, folder, aliases, updates] = await Promise.all([
          loadThemes(read),
          rememberedBundle(read).catch(() => undefined),
          listSshAliases(read).catch(() => []),
          automaticUpdates(read).catch(() => undefined),
        ]);
        if (valid()) {
          ui.bundleFolder = folder;
          ui.sshAliases = aliases;
        }
        if (valid() && themeRead === themeGeneration) {
          settingsReady = true;
          ui.automaticUpdates = updates;
          const previousWarning = ui.themes.warning;
          ui.themes = settings;
          if (settings.warning && settings.warning !== previousWarning)
            ui.message(settings.warning, 'warn');
          else paint();
        }
      } catch (error) {
        if (valid())
          ui.message(error instanceof Error ? error.message : 'Theme could not be read.', 'warn');
      }
    })();
    track(settingsRead);
    const update = (data: CombinedStatus) => {
      if (valid()) {
        ui.data = data;
        const key = JSON.stringify(
          data.hosts.map((h) =>
            'status' in h
              ? h.status.accounts.map((a) => [
                  a.tool,
                  a.name,
                  a.usage?.fiveHour?.percent,
                  a.usage?.sevenDay?.percent,
                ])
              : h.error,
          ),
        );
        const changed = key !== readingKey;
        readingKey = key;
        paint(changed);
        loadSessions(false);
      }
    };
    track(
      (async () => {
        try {
          const partial = (snapshot: CombinedStatus) => {
            const peers = new Map((ui.data?.hosts.slice(1) ?? []).map((node) => [node.host, node]));
            for (const node of snapshot.hosts.slice(1)) peers.set(node.host, node);
            const hosts = [snapshot.hosts[0], ...peers.values()];
            update({ ...snapshot, hosts, accounts: combineAccounts(hosts) });
          };
          const all = await readDashboard(scoped(request.signal), partial, partial, {
            previous: ui.data,
          });
          update(all);
          await settingsRead;
          if (valid() && settingsReady) ui.welcomeIfNew();
          if (valid()) ui.offerRemoteControl();
          if (force || ui.page === 'sessions') loadSessions(true, began);
        } catch (error) {
          if (valid())
            ui.message(error instanceof Error ? error.message : 'Status unavailable.', 'bad');
        } finally {
          if (valid()) {
            dashboard = undefined;
            ui.refreshing = false;
            if (refreshAgain) {
              refreshAgain = false;
              refresh(true);
            } else paint();
          }
        }
      })(),
    );
  }
  function loadSessions(force: boolean, began = Date.now()) {
    if (stopped || ui.busy) return;
    const wanted = new Set(ui.sessionHosts().map((host) => host.alias));
    for (const [host, request] of pending) if (!wanted.has(host)) request.abort();
    queue = queue.filter((host) => wanted.has(host));
    for (const host of wanted) {
      const request = pending.get(host);
      const deadline = force ? began : Date.now() - 15_000;
      if (
        (!request || request.signal.aborted) &&
        !queue.includes(host) &&
        (observed.get(host) ?? 0) < deadline
      )
        queue.push(host);
    }
    drainSessions();
  }
  function drainSessions() {
    while (!stopped && !ui.busy && pending.size < 2 && queue.length) {
      const i = queue.findIndex((h) => !pending.has(h));
      if (i < 0) return;
      const [host] = queue.splice(i, 1),
        request = new AbortController();
      pending.set(host, request);
      paint();
      track(
        (async () => {
          try {
            const report = await readDashboardSessions(scoped(request.signal), host);
            if (!request.signal.aborted) ui.sessions.set(host, { report });
          } catch (error) {
            if (!request.signal.aborted)
              ui.sessions.set(host, {
                error: error instanceof Error ? error.message : 'Sessions unavailable.',
              });
          } finally {
            pending.delete(host);
            if (!request.signal.aborted) observed.set(host, Date.now());
            drainSessions();
            paint();
          }
        })(),
      );
    }
  }
  function execute(action: DashboardAction) {
    if (stopped || ui.busy) return;
    ui.busy = true;
    cancelReads();
    ui.notice = undefined;
    ui.progress =
      action.kind === 'add-host'
        ? (action.mode === 'connect' ? 'Connecting to ' : 'Adding ') + action.host + '…'
        : action.kind === 'restart-codex'
          ? 'Restarting Codex ' + action.account + '…'
          : 'expectedProjects' in action
            ? 'Updating projects…'
            : undefined;
    paint();
    const interactive = interactiveAction(action);
    const actionController = new AbortController();
    const previousInterrupt = context.interrupt;
    const signIn =
      action.kind === 'login' || action.kind === 'add-account'
        ? ui.beginSignIn(action, () => actionController.abort(new Error('Sign-in canceled.')))
        : undefined;
    if (signIn) context.interrupt = () => actionController.abort(new Error('Sign-in canceled.'));
    foreground = (async () => {
      let failure: string | undefined;
      let completed: string | void = undefined;
      try {
        await Promise.allSettled([...reads]);
        if (stopped) return;
        if (interactive) {
          context.interrupt = () => actionController.abort(new Error('Command canceled.'));
          leave();
        }
        completed = await runDashboardAction(scoped(actionController.signal), action, signIn);
      } catch (error) {
        failure = error instanceof Error ? error.message : 'The command failed.';
        if (!stopped) ui.message(failure, actionController.signal.aborted ? 'normal' : 'bad');
      } finally {
        if (interactive || signIn) context.interrupt = previousInterrupt;
        if (signIn) ui.endSignIn();
        if (!stopped) {
          ui.busy = false;
          ui.progress = undefined;
          if (failure && !actionController.signal.aborted) ui.actionFailed(action, failure);
          else if (!failure) {
            ui.problem = undefined;
            ui.actionSucceeded(action);
            ui.message(
              completed ||
                (action.kind === 'add-host'
                  ? action.host + ' added. Choose an account on this host.'
                  : success[action.kind]),
              'good',
            );
          }
          ui.resumeGuide();
          if (interactive) enter();
          paint(true);
          refresh(true);
        }
      }
    })();
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(poll);
    cancelReads();
    lifetime.abort();
    leave();
    resolveDone();
  }
  const cleanup = () => leave();
  context.signal.addEventListener('abort', stop, { once: true });
  input.on('end', stop);
  input.on('error', stop);
  output.on('error', stop);
  process.on('exit', cleanup);
  process.on('uncaughtExceptionMonitor', cleanup);
  process.on('SIGHUP', stop);
  try {
    context.signal.throwIfAborted();
    enter();
    refresh(true);
    poll = setInterval(() => refresh(false), 15_000);
    await done;
    await Promise.allSettled([...reads, ...(foreground ? [foreground] : [])]);
  } finally {
    stop();
    context.signal.removeEventListener('abort', stop);
    input.off('end', stop);
    input.off('error', stop);
    output.off('error', stop);
    process.off('exit', cleanup);
    process.off('uncaughtExceptionMonitor', cleanup);
    process.off('SIGHUP', stop);
  }
}
