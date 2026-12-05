import { infoArt, logo } from './brand.ts';
import { dashboardProblems, type Problem } from './problems.ts';
import type { SignInControls, SignInEvents, SignInPrompt } from './sign-in.ts';
import { join, resolve } from 'node:path';
import { defaultThemes, type ThemeSettings } from './theme.ts';
import type { CombinedStatus } from '../hosts/status.ts';
import type { Tool } from '../accounts/config.ts';
import { accountLabel, loginCommand } from '../accounts/naming.ts';
import { HostError, hostObservation, sshAlias, type HostInspection } from '../hosts/remote.ts';
import { signInCommand, type DashboardAction, type SignInAction } from './actions.ts';
import { describeSettings, pendingNotice, remoteControlNotice } from '../daemon/claude-projects.ts';
import {
  accountItems,
  accountKey,
  identityKey,
  verifiedIdentity,
  identityPlacements,
  profileItem,
  type Item,
  id,
  machines,
  needsMacProfile,
  metrics,
  sessionGaps,
  placements,
  usable,
  type Entity,
  type Machine,
  type Placement,
  type Scope,
  type SessionItem,
  type SessionLoad,
} from './presentation.ts';
import {
  pages,
  type Control,
  type Detail,
  type DashboardPanel,
  type Frame,
  type Guide,
  type Metric,
  type Modal,
  type Page,
  type ScreenModel,
  type Tone,
} from './screen.ts';
import type { Input } from './input.ts';

type ProfileRef = { tool: Tool; name: string; host?: string; proof: string };
type DetailRoute =
  | { kind: 'identity'; tool: Tool; email: string }
  | { kind: 'host'; host?: string }
  | { kind: 'profile' | 'profile-sessions'; ref: ProfileRef };
interface NavigationState {
  address?: string;
  route?: DetailRoute;
  page: Page;
  scope: Scope;
  selected?: string;
  focus?: string;
  scroll: number;
  detailScroll: number;
  detailOpen: boolean;
  sessionMode?: 'live' | 'waiting';
  filter?: { tool: string; name: string; host?: string };
}
const profileProof = (p: Placement) =>
  JSON.stringify([
    p.account.email?.trim().toLowerCase() ?? null,
    verifiedIdentity(p) ?? null,
    p.account.auth ?? null,
  ]);
const profileRef = (p: Placement): ProfileRef => ({
  tool: p.account.tool,
  name: p.account.name,
  host: p.host.alias,
  proof: profileProof(p),
});
function routeAddress(route: DetailRoute): string {
  if (route.kind === 'identity') return identityKey(route.tool, route.email);
  if (route.kind === 'host') return id('host', route.host ?? null);
  return id(route.kind, route.ref.host ?? null, route.ref.tool, route.ref.name, route.ref.proof);
}
type InspectedHost = HostInspection & { savedBundle?: boolean };
type RcOperation = 'set-primary' | 'add' | 'remove';
type RcReview = {
  folder: string;
  primary: string;
  change: boolean;
  remoteControl?: boolean;
  expectedProjects: string;
};
const rcActions = {
  'set-primary': 'set-rc-primary',
  add: 'add-rc-project',
  remove: 'remove-rc-project',
} as const;

type Choice = { value: string; label: string };
type Field = {
  id: string;
  label: string;
  value: string;
  cursor: number;
  choices?: Choice[];
  placeholder?: string;
  readOnly?: boolean;
};
type Sheet = {
  title: string;
  description?: string;
  fields: Field[];
  submit: string;
  confirm?: boolean;
  quickChoice?: boolean;
  settings?: boolean;
  themePreview?: boolean;
  error?: string;
  alternate?: { label: string; act: () => void };
  // The cancel button's label, when it is not Cancel.
  dismiss?: string;
  cancel?: () => void;
  apply: () => void;
};
type Hooks = {
  paint: (animate?: boolean) => void;
  refresh: () => void;
  saveTheme: (id: string) => void;
  saveReducedMotion: (value: boolean) => void;
  loadSessions: () => void;
  saveWelcome?: () => void;
  checkRcFolder?: (
    input: { account: string; folder: string; host?: string; action: RcOperation },
    signal: AbortSignal,
  ) => Promise<RcReview>;

  saveAutomaticUpdates?: (enabled: boolean) => void;
  inspectHost?: (host: string, signal: AbortSignal, needBundle?: boolean) => Promise<InspectedHost>;
  openAuthor?: () => void;
  pairDevice?: (
    entry: Placement,
    device: 'phone' | 'desktop',
    signal: AbortSignal,
  ) => Promise<{ display: string; expiresAt: number }>;
  execute: (action: DashboardAction) => void;
  quit: () => void;
};
const title = (s: string) => s[0].toUpperCase() + s.slice(1);
const choice = (id: string, label: string, options: Choice[], value?: string): Field => ({
  id,
  label,
  choices: options,
  value: value ?? options[0]?.value ?? '',
  cursor: 0,
});
const text = (id: string, label: string, placeholder?: string): Field => ({
  id,
  label,
  value: '',
  cursor: 0,
  placeholder,
});
const textChars = (s: string) => Array.from(s);
const localOr = (host?: string) => host ?? 'This machine';
const safeText = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/gu, '');
const projectPath = (value: string) =>
  value.replace(
    /[\p{Cc}\p{Bidi_Control}]/gu,
    (character) => '\\u' + character.codePointAt(0)!.toString(16).padStart(4, '0'),
  );
const scopeValue = (alias?: string) => JSON.stringify(alias ?? null);
const decodeHost = (s: string): string | undefined => JSON.parse(s) ?? undefined;
export class DashboardController {
  data?: CombinedStatus;
  themes: ThemeSettings = defaultThemes;
  sessions = new Map<string | undefined, SessionLoad>();
  page: Page = 'overview';
  scope: Scope = null;
  private preferredScope: Scope = null;
  focus?: string;
  hover?: string;
  scroll = 0;
  busy = false;
  refreshing = false;
  animation = 1;
  notice?: { text: string; tone: Tone };
  progress?: string;
  problem?: Problem;
  activity?: number;
  art?: number;
  logoFrame?: number;
  private panel?: DashboardPanel['kind'];
  private panelReturn?: { focus?: string; scroll: number };
  private welcomeChecked = false;
  private guide = 0;
  private guideResume?: number;
  private hostInspection?: AbortController;
  sshAliases: string[] = [];
  automaticUpdates?: boolean;
  updatesOverridden = false;
  bundleFolder?: string;
  private projectCheck?: AbortController;
  private projects?: Placement;
  private projectMutation?: Placement;
  private rcOffer?: { host?: string; account: string };
  private pairing?: {
    entry: Placement;
    request?: AbortController;
    progress?: string;
    message?: string;
    code?: DashboardPanel['code'];
  };
  private selected?: string;
  private sessionMode?: 'live' | 'waiting';
  private filter?: { tool: string; name: string; host?: string };
  private detailOpen = false;
  private route?: DetailRoute;
  private trail: NavigationState[] = [];
  private detailScroll = 0;
  private sheet?: Sheet;
  private auth?: {
    prompt: SignInPrompt;
    command: string;
    browserFailed?: boolean;
    copied?: string;
    tool: Tool;
    field: Field;
    controls?: SignInControls;
    cancel: () => void;
    canceling: boolean;
  };

  private picker?: Field;
  private returnFocus?: string;
  private ops = new Map<string, () => void>();
  private rows: string[] = [];
  private frame?: Frame;
  constructor(
    private readonly hooks: Hooks,
    private readonly color: boolean,
    private readonly home: string,
    private readonly instance?: {
      version: string;
      revision?: string;
      installed: boolean;
      preview?: boolean;
    },
  ) {}

  hosts(): Machine[] {
    return machines(this.data);
  }
  sessionHosts(): Machine[] {
    if (this.page !== 'sessions') return [];
    return this.hosts().filter(
      (h) =>
        h.status &&
        (this.scope === null || h.alias === this.scope) &&
        (!this.filter || this.filter.host === h.alias),
    );
  }
  setFrame(frame: Frame) {
    this.frame = frame;
  }
  message(value: string, tone: Tone = 'normal') {
    this.notice = { text: value, tone };
    if (tone === 'warn' || tone === 'bad')
      this.problem = { message: value, tone, source: 'Dashboard', host: this.hosts()[0] };
    this.hooks.paint();
  }
  animatedPanel() {
    if (this.panel === 'info' || (this.panel === 'welcome' && !this.guide)) return this.panel;
  }
  pairingBusy() {
    return !!this.pairing?.request;
  }
  pairingExpiry() {
    return this.pairing?.code?.expiresAt;
  }
  welcomeIfNew() {
    if (this.welcomeChecked || !this.data) return;
    const hosts = this.hosts();
    const local = hosts[0]?.status;
    if (!local) return;
    this.welcomeChecked = true;
    if (
      this.themes.welcomeSeen ||
      this.page !== 'overview' ||
      this.sheet ||
      this.panel ||
      this.busy
    )
      return;
    // A pre-existing registry without the first-install flag is an established Dojo configuration.
    if (
      !this.themes.welcomePending &&
      (this.themes.configExists || hosts.length !== 1 || local.accounts.length)
    )
      return;
    this.openGuide();
  }
  private openGuide(step = 0) {
    this.guide = step;
    this.openPanel('welcome');
  }
  private guideTo(step: number) {
    this.guide = Math.max(0, Math.min(3, step));
    this.focus = 'guide:next';
    this.hover = undefined;
    this.hooks.paint();
  }
  // A form opened from the guide returns to the same step when it is canceled or its action ends.
  private guideAction(open: () => void) {
    const step = this.guide;
    this.closePanel();
    this.guideResume = step;
    open();
  }
  resumeGuide() {
    const step = this.guideResume;
    if (step === undefined || this.sheet || this.busy || this.panel) return;
    this.guideResume = undefined;
    this.openGuide(step);
  }
  private openPanel(kind: DashboardPanel['kind']) {
    if (this.sheet || (this.busy && kind !== 'info' && kind !== 'problems')) return;
    this.panelReturn = { focus: this.focus, scroll: this.detailScroll };
    this.panel = kind;
    this.detailScroll = 0;
    this.focus = kind === 'welcome' ? 'guide:next' : 'panel:close';
    this.hover = undefined;
    this.hooks.paint(true);
  }
  private closePanel() {
    if (this.panel === 'welcome') {
      this.themes = { ...this.themes, welcomeSeen: true, welcomePending: false };
      this.hooks.saveWelcome?.();
    }
    this.pairing?.request?.abort();
    this.pairing = undefined;
    this.projects = undefined;
    this.panel = undefined;
    this.detailScroll = this.panelReturn?.scroll ?? 0;
    this.focus = this.panelReturn?.focus;
    this.panelReturn = undefined;
    this.hover = undefined;
    this.hooks.paint(true);
  }
  private visitProblem(problem: Problem) {
    this.closePanel();
    if (problem.entry) {
      const entry = this.checkPlacement(problem.entry, true);
      if (problem.source === 'Sessions') this.viewSessions(entry);
      else if (problem.source === 'Remote Control project') {
        this.showPlacement(entry);
        this.viewProjects(entry);
      } else this.showPlacement(entry);
    } else if (problem.host) this.visit({ kind: 'host', host: problem.host.alias });
    this.hooks.paint(true);
  }
  private button(id: string, label: string, act: () => void, tone?: Tone, hint?: string): Control {
    this.ops.set(id, act);
    return { id, label, tone, hint };
  }
  private pageTo(page: Page, sessionMode?: 'live' | 'waiting') {
    this.route = undefined;
    this.trail = [];
    this.scope = this.preferredScope;
    this.sessionMode = sessionMode;
    this.page = page;
    this.detailScroll = 0;
    this.detailOpen = false;
    this.scroll = 0;
    this.selected = undefined;
    this.focus = undefined;
    this.hover = undefined;
    this.filter = undefined;
    this.notice = undefined;
    this.hooks.paint(true);
    this.hooks.loadSessions();
  }
  private capture(): NavigationState {
    const address = this.route
      ? routeAddress(this.route)
      : this.detailOpen || !this.frame?.compact
        ? this.page === 'overview' && this.scope !== null
          ? id('scoped', this.scope, this.selected)
          : this.selected
        : undefined;
    return {
      address,
      page: this.page,
      route: this.route,
      scope: this.scope,
      selected: this.selected,
      focus: this.focus,
      scroll: this.scroll,
      detailScroll: this.detailScroll,
      detailOpen: this.detailOpen,
      sessionMode: this.sessionMode,
      filter: this.filter,
    };
  }
  private restore(state: NavigationState) {
    this.route = state.route;
    this.page = state.page;
    this.scope = state.scope;
    this.selected = state.selected;
    this.focus = state.focus;
    this.scroll = state.scroll;
    this.detailScroll = state.detailScroll;
    this.detailOpen = state.detailOpen;
    this.sessionMode = state.sessionMode;
    this.filter = state.filter;
    this.hover = undefined;
    this.hooks.paint(true);
    this.hooks.loadSessions();
  }
  private visit(route: DetailRoute) {
    const address = routeAddress(route),
      current = this.capture();
    if (current.address === address) return;
    const prior = this.trail.findIndex((location) => location.address === address);
    if (prior >= 0) {
      this.restore(this.trail.splice(prior)[0]);
      return;
    }
    this.trail.push(current);
    this.route = route;
    if (route.kind === 'host') this.page = 'hosts';
    if (route.kind === 'identity') this.page = 'overview';
    if (route.kind === 'profile-sessions') this.page = 'sessions';
    this.scope = route.kind === 'profile-sessions' ? route.ref.host : null;
    this.filter =
      route.kind === 'profile-sessions'
        ? { tool: route.ref.tool, name: route.ref.name, host: route.ref.host }
        : undefined;
    this.scroll = 0;
    this.selected = route.kind === 'profile-sessions' ? undefined : address;
    this.focus = 'back';
    this.detailScroll = 0;
    this.detailOpen = route.kind !== 'profile-sessions';
    this.sessionMode = undefined;
    this.hover = undefined;
    this.hooks.paint(true);
    this.hooks.loadSessions();
  }
  private filterLabel() {
    const f = this.filter;
    const p = placements(this.hosts()).find(
      (x) => x.host.alias === f?.host && x.account.tool === f?.tool && x.account.name === f?.name,
    );
    return p ? accountLabel(p.account) : 'this account';
  }
  private activeProfile(ref: ProfileRef) {
    return placements(this.hosts()).find(
      (p) =>
        p.host.alias === ref.host &&
        p.account.tool === ref.tool &&
        p.account.name === ref.name &&
        profileProof(p) === ref.proof,
    );
  }
  private viewSessions(p: Placement) {
    this.visit({ kind: 'profile-sessions', ref: profileRef(this.checkPlacement(p, true)) });
  }
  private showPlacement(p: Placement) {
    this.visit({ kind: 'profile', ref: profileRef(this.checkPlacement(p, true)) });
  }
  private back() {
    if (this.route?.kind === 'profile-sessions' && this.detailOpen && this.frame?.compact) {
      this.detailOpen = false;
      this.focus = this.selected;
    } else if (this.trail.length) {
      this.restore(this.trail.pop()!);
      return;
    } else {
      this.detailOpen = false;
      this.focus = this.selected;
    }
    this.hover = undefined;
    this.hooks.paint(true);
  }
  private relationLinks(e: Entity): Detail['links'] {
    if (!this.data || (e.kind !== 'group' && e.kind !== 'host')) return;
    const lead = e.kind === 'group' ? e.entries[0] : undefined;
    const email = lead && verifiedIdentity(lead);
    const entries =
      e.kind === 'host'
        ? placements([e.host])
        : lead && email
          ? identityPlacements(this.data, lead.account.tool, email)
          : [];
    return {
      title: e.kind === 'host' ? 'Accounts on this host' : 'Signed in on',
      rows: entries.map((p) => {
        const scope = accountKey(p),
          account = verifiedIdentity(p),
          asHost = e.kind === 'group';
        const identity = () => {
          const now = this.checkPlacement(p, true),
            value = verifiedIdentity(now);
          if (!value || value !== account)
            throw new Error('This account changed. Refresh and select it again.');
          this.visit({ kind: 'identity', tool: now.account.tool, email: value });
        };
        const tag = asHost
          ? p.host.label
          : (account ?? title(p.account.tool) + ' ' + accountLabel(p.account));
        const relay = p.account.server.relay;
        const status = !p.host.status?.daemon
          ? 'Daemon offline'
          : !account
            ? (p.account.auth ?? 'unreported').replaceAll('_', ' ')
            : p.account.server.state === 'running' && relay && relay !== 'connected'
              ? 'Relay ' + relay
              : p.account.server.state.replaceAll('_', ' ');
        const state = p.account.changePending
          ? 'Setup in progress'
          : status[0].toUpperCase() + status.slice(1);
        return {
          label: tag,
          link: asHost
            ? this.button('detail:host:' + scope, tag, () =>
                this.visit({ kind: 'host', host: this.checkPlacement(p, true).host.alias }),
              )
            : account
              ? this.button('detail:identity:' + scope, tag, identity)
              : undefined,
          profile: this.button('detail:profile:' + scope, 'Manage profile', () =>
            this.showPlacement(p),
          ),
          subtitle:
            (asHost ? '' : title(p.account.tool) + ' · ') +
            (p.account.name === 'main' ? 'Default · ' : '') +
            state,
          tone:
            p.account.changePending || p.account.auth === 'identity_mismatch'
              ? ('warn' as const)
              : undefined,
        };
      }),
    };
  }
  private cancelSheet() {
    this.hostInspection?.abort();
    this.projectCheck?.abort();
    if (this.sheet?.cancel) this.sheet.cancel();
    else this.closeSheet();
    this.resumeGuide();
  }
  private closeSheet() {
    this.sheet = undefined;
    this.picker = undefined;
    this.focus = this.returnFocus;
    this.returnFocus = undefined;
    this.hover = undefined;
    this.hooks.paint(true);
  }
  private openSheet(sheet: Sheet) {
    if (this.busy) return;
    this.returnFocus = this.focus;
    this.sheet = sheet;
    this.hover = undefined;
    this.focus = sheet.confirm
      ? 'cancel'
      : sheet.fields.length
        ? 'field:' + sheet.fields[0].id
        : 'submit';
    this.hooks.paint(true);
  }
  private checkPlacement(p: Placement, allowPending = false) {
    const now = placements(this.hosts()).find((q) => accountKey(q) === accountKey(p));
    if (
      !now ||
      profileProof(now) !== profileProof(p) ||
      (!allowPending && now.account.changePending)
    )
      throw new Error('This account changed. Refresh and select it again.');
    return now;
  }
  private run(action: DashboardAction, refs: Placement[] = []) {
    if (this.busy) return;
    for (const p of refs) {
      const current = this.checkPlacement(p, action.kind === 'close');
      if (action.kind === 'desktop' && current.account.desktop?.available !== true)
        throw new Error(
          current.account.desktop?.reason ?? 'Desktop availability changed. Refresh this account.',
        );
    }
    if (
      'host' in action &&
      action.host &&
      action.kind !== 'add-host' &&
      action.kind !== 'connect-host' &&
      !this.hosts().some((h) => h.alias === action.host)
    )
      throw new Error('This host changed. Refresh and select it again.');
    if (this.sheet) this.closeSheet();
    this.hooks.execute(action);
  }
  private confirm(
    label: string,
    description: string,
    action: DashboardAction,
    refs: Placement[] = [],
    session?: SessionItem,
  ) {
    this.openSheet({
      title: label,
      description,
      fields: [],
      submit: label,
      confirm: true,
      apply: () => {
        if (session) this.checkSession(session);
        this.run(action, refs);
      },
    });
  }
  private choose(field: Field) {
    if (!field.choices?.length) return;
    this.picker = field;
    const index = field.choices.findIndex((c) => c.value === field.value);
    this.focus = 'pick:' + Math.max(0, index);
    this.hover = undefined;
    this.hooks.paint(true);
  }
  private dismissPicker() {
    if (this.sheet?.themePreview && this.returnFocus === 'settings:theme') {
      this.closeSheet();
      this.settings();
      return;
    }
    if (this.sheet?.quickChoice) {
      this.cancelSheet();
      return;
    }
    this.focus = 'field:' + this.picker?.id;
    this.picker = undefined;
    this.hover = undefined;
    this.hooks.paint(true);
  }
  private movePicker(delta: number) {
    const options = this.picker?.choices;
    if (!options?.length) return;
    const current = Number(this.focus?.split(':')[1]) || 0;
    this.focus = 'pick:' + Math.max(0, Math.min(options.length - 1, current + delta));
    this.hooks.paint();
  }
  private checkSession(s: SessionItem) {
    if (!s.live) return;
    const live = this.sessions.get(s.host.alias)?.report?.live;
    if (
      !live?.some(
        (r) =>
          r.processVerified === true &&
          r.processRole !== 'rc-server' &&
          r.id === s.row.id &&
          r.tool === s.row.tool &&
          r.account === s.row.account &&
          'pid' in s.row &&
          r.pid === s.row.pid,
      )
    )
      throw new Error('The session changed. Refresh and select its current owner.');
  }
  beginSignIn(action: SignInAction, cancel: () => void): SignInEvents {
    const field = text('return-code', 'Browser return code', 'Paste the code from your browser');
    this.auth = {
      field,
      tool: action.tool,
      command:
        (action.host ? 'ssh ' + action.host + ', then "$HOME/.local/bin/dojo" ' : 'dojo ') +
        signInCommand(action),
      cancel,
      canceling: false,
      prompt: { message: 'Starting the official sign-in…', canOpen: false, canPaste: false },
    };
    this.returnFocus = this.focus;
    this.sheet = {
      title:
        (action.kind === 'add-account'
          ? 'Add ' + title(action.tool) + ' account'
          : title(action.tool) +
            ' sign-in · ' +
            accountLabel({ name: action.account, email: action.email })) +
        (action.host ? ' on ' + action.host : ''),
      fields: [],
      submit: 'Submit code',
      apply: () => {
        const auth = this.auth;
        if (!auth?.controls || !auth.prompt.canPaste) return;
        auth.controls.send(field.value);
        field.value = '';
        field.cursor = 0;
      },
    };
    this.focus = 'cancel';
    this.hover = undefined;
    this.hooks.paint(true);
    return {
      ready: (controls) => {
        if (this.auth) this.auth.controls = controls;
      },
      update: (prompt) => {
        const auth = this.auth;
        if (!auth || auth.canceling || !this.sheet) return;
        const newlyPaste = prompt.canPaste && !auth.prompt.canPaste;
        auth.prompt = prompt;
        this.sheet.fields = prompt.canPaste ? [field] : [];
        if (newlyPaste) this.focus = 'field:' + field.id;
        if (!prompt.canPaste) {
          field.value = '';
          field.cursor = 0;
        }
        this.hooks.paint();
      },
    };
  }
  private cancelSignIn() {
    const auth = this.auth;
    if (!auth || auth.canceling) return;
    auth.canceling = true;
    auth.field.value = '';
    auth.field.cursor = 0;
    auth.prompt = { message: 'Canceling sign-in…', canOpen: false, canPaste: false };
    if (this.sheet) this.sheet.fields = [];
    auth.cancel();
    this.hooks.paint();
  }
  endSignIn() {
    if (!this.auth) return;
    this.auth.field.value = '';
    this.auth = undefined;
    this.closeSheet();
  }
  private settings() {
    if (this.busy) return;
    this.openSheet({
      title: 'Settings',
      settings: true,
      fields: [],
      submit: 'Back',
      apply: () => this.closeSheet(),
    });
    this.focus = 'settings:theme';
    this.hooks.paint(true);
  }
  private chooseTheme() {
    if (this.busy) return;
    const nested = this.focus === 'settings:theme';
    const field = choice(
      'theme',
      'Theme',
      this.themes.options.map((t) => ({ value: t.id, label: t.label })),
      this.themes.selected.id,
    );
    this.openSheet({
      title: 'Choose theme',
      fields: [field],
      submit: 'Use theme',
      quickChoice: true,
      themePreview: true,
      apply: () => {
        this.closeSheet();
        if (nested) this.settings();
        this.hooks.saveTheme(field.value);
      },
    });
    this.choose(field);
  }
  private themePalette() {
    if (this.sheet?.themePreview && this.picker) {
      const target = this.hover?.startsWith('pick:') ? this.hover : this.focus;
      const index = Number(target?.split(':')[1]);
      const id = this.picker.choices?.[index]?.value;
      return this.themes.options.find((t) => t.id === id)?.palette ?? this.themes.selected.palette;
    }
    return this.themes.selected.palette;
  }
  private chooseScope() {
    const all = [
      { value: 'all', label: 'All hosts' },
      ...this.hosts().map((h) => ({ value: scopeValue(h.alias), label: h.label })),
    ];
    const target = choice(
      'scope',
      'Host',
      all,
      this.scope === null ? 'all' : scopeValue(this.scope),
    );
    this.openSheet({
      title: 'Choose host scope',
      quickChoice: true,
      fields: [target],
      submit: 'Apply',
      apply: () => {
        this.route = undefined;
        this.trail = [];
        this.detailOpen = false;
        this.detailScroll = 0;
        this.scope = target.value === 'all' ? null : decodeHost(target.value);
        this.preferredScope = this.scope;
        this.filter = undefined;
        this.selected = undefined;
        this.scroll = 0;
        this.closeSheet();
        this.focus = undefined;
        this.hooks.loadSessions();
        this.hooks.paint(true);
      },
    });
    if (this.sheet?.quickChoice) this.choose(target);
  }
  // With firstSignIn, signs in the machine's default profile instead of adding another account.
  private addAccount(host?: string, firstSignIn = false, fixedHost = false) {
    const targets = this.hosts()
      .filter((h) => h.status)
      .map((h) => ({ value: scopeValue(h.alias), label: h.label }));
    if (!targets.length) targets.push({ value: scopeValue(), label: 'This machine' });
    const destination = choice('host', 'Host', targets, scopeValue(host)),
      tool = choice('tool', 'Provider', [
        { value: 'claude', label: 'Claude' },
        { value: 'codex', label: 'Codex' },
      ]);
    this.openSheet({
      title: fixedHost
        ? 'Add profile on ' + (this.hosts().find((h) => h.alias === host)?.label ?? localOr(host))
        : 'Add account',
      fields: fixedHost ? [tool] : [tool, destination],
      submit: 'Add account',
      apply: () =>
        this.run(
          firstSignIn
            ? {
                kind: 'login',
                tool: tool.value as Tool,
                account: 'main',
                host: decodeHost(destination.value),
              }
            : {
                kind: 'add-account',
                tool: tool.value as Tool,
                host: decodeHost(destination.value),
              },
        ),
    });
  }
  private addHost(
    existing?: Extract<DashboardAction, { kind: 'add-host' }>,
    error?: string,
    connected = false,
  ) {
    const alias = text('alias', 'SSH host alias', 'e.g. devbox');
    alias.value = existing?.host ?? '';
    alias.cursor = alias.value.length;
    const form: Sheet = {
      title: 'Add SSH host',
      description: 'Use an alias already configured for SSH.',
      fields: [alias],
      error,
      submit: 'Check host',
      apply: () => this.checkHost(sshAlias(alias.value.trim()), form, existing?.fromDir),
    };
    if (this.sshAliases.length)
      form.alternate = {
        label: 'Choose alias…',
        act: () => {
          const options = this.sshAliases.map((value) => ({ value, label: value }));
          const field = choice('known-host', 'SSH alias', options, alias.value || undefined);
          const back = () => {
            this.closeSheet();
            this.openSheet(form);
          };
          this.openSheet({
            title: 'Choose SSH alias',
            fields: [field],
            submit: 'Choose',
            quickChoice: true,
            cancel: back,
            apply: () => {
              alias.value = field.value;
              alias.cursor = alias.value.length;
              back();
            },
          });
          this.choose(field);
        },
      };
    this.openSheet(form);
    if (connected && existing) this.checkHost(existing.host, form, undefined, false, true);
  }
  private checkHost(
    host: string,
    form: Sheet,
    previousFolder?: string,
    replace = false,
    connected = false,
  ) {
    if (!this.hooks.inspectHost || this.hostInspection) return;
    const request = new AbortController();
    this.hostInspection = request;
    this.progress = 'Checking ' + host + '…';
    form.error = undefined;
    this.hooks.paint();
    void this.hooks
      .inspectHost(host, request.signal, replace)
      .then(
        (result) => {
          if (!request.signal.aborted && this.sheet === form)
            this.confirmHost(host, result, form, previousFolder, replace);
        },
        (error) => {
          if (request.signal.aborted) return;
          // SSH needs to ask for a password, so open the connection in the terminal once.
          if (!connected && error instanceof HostError && error.state === 'sign_in_needed')
            this.run({ kind: 'connect-host', host });
          else
            form.error = error instanceof Error ? error.message : 'Could not check this SSH host.';
        },
      )
      .finally(() => {
        if (this.hostInspection !== request) return;
        this.hostInspection = undefined;
        this.progress = undefined;
        this.hooks.paint();
      });
  }
  private confirmHost(
    host: string,
    result: InspectedHost,
    form: Sheet,
    previousFolder?: string,
    replace = false,
  ) {
    if (result.state === 'incompatible') {
      form.error =
        'Dojo could not verify this host’s executable or status. Check the installed program before retrying.';
      return;
    }
    const mode = replace
      ? 'install'
      : result.state === 'ready'
        ? 'connect'
        : result.state === 'stopped'
          ? 'start'
          : 'install';
    const label = {
      connect: 'Connect',
      start: 'Start and connect',
      install: 'Install and connect',
    }[mode];
    const bundle = text('bundle', 'Local release folder', 'Choose extracted bundle');
    bundle.value = previousFolder ?? '';
    bundle.cursor = bundle.value.length;
    const installed = result.version ? 'Dojo ' + result.version : 'Dojo';
    const saved = result.savedBundle ?? Boolean(this.bundleFolder);
    const requireFolder =
      mode === 'install' && !saved && (this.instance?.preview || !!this.bundleFolder);
    const source = saved
      ? 'Uses the saved local release.'
      : requireFolder
        ? 'Choose the extracted preview folder.'
        : 'Uses the published release unless you choose a folder.';
    const sheet: Sheet = {
      title: label + ' · ' + host,
      description:
        mode === 'connect'
          ? installed + ' is running. Add this alias to the dashboard.'
          : mode === 'start'
            ? installed + ' is installed. Start its daemon and add this alias.'
            : (result.state === 'missing'
                ? 'Dojo will be installed and started on this host. '
                : '') + source,
      fields: mode === 'install' && (bundle.value || requireFolder) ? [bundle] : [],
      submit: label,
      confirm: mode !== 'connect',
      cancel: () => {
        this.closeSheet();
        this.openSheet(form);
      },
      apply: () => {
        const path = mode === 'install' ? bundle.value.trim() : '';
        if (requireFolder && !path) throw new Error('Choose the extracted preview folder.');
        if (path.startsWith('~') && path !== '~' && !path.startsWith('~/'))
          throw new Error('Use ~, ~/folder, or a local path.');
        const fromDir = !path
          ? undefined
          : path === '~'
            ? this.home
            : path.startsWith('~/')
              ? join(this.home, path.slice(2))
              : resolve(path);
        this.run({
          kind: 'add-host',
          host,
          fromDir,
          mode,
          expectedHost: hostObservation(result),
        });
      },
    };
    if (mode === 'connect')
      sheet.alternate = {
        label: 'Install another build…',
        act: () => this.checkHost(host, sheet, previousFolder, true),
      };
    if (mode === 'install' && !requireFolder)
      sheet.alternate = {
        label: 'Change release source…',
        act: () => {
          if (!sheet.fields.includes(bundle)) sheet.fields.push(bundle);
          this.focus = 'field:bundle';
          this.hooks.paint();
        },
      };
    this.openSheet(sheet);
    if (requireFolder && this.sheet === sheet) {
      this.focus = 'field:bundle';
      this.hooks.paint();
    }
  }
  actionFailed(action: DashboardAction, message: string) {
    this.returnToProjects(action);
    const alias = 'host' in action ? action.host : undefined;
    const host = this.hosts().find((h) => h.alias === alias);
    const tool =
      'tool' in action ? action.tool : action.kind === 'restart-codex' ? 'codex' : undefined;
    const entry =
      host && tool && 'account' in action
        ? placements([host]).find(
            (p) => p.account.tool === tool && p.account.name === action.account,
          )
        : undefined;
    if (action.kind === 'add-host') this.addHost(action, message);
    else if (action.kind === 'connect-host' && !host)
      this.addHost({ kind: 'add-host', host: action.host }, message);
    this.problem = {
      source:
        action.kind === 'add-host' || action.kind === 'connect-host'
          ? 'SSH · ' + action.host
          : action.kind === 'login' || action.kind === 'add-account'
            ? 'Sign-in'
            : 'Dashboard',
      host,
      entry,
      tone: 'bad',
      message,
    };
  }
  actionSucceeded(action: DashboardAction) {
    this.returnToProjects(action);
    if (action.kind === 'login' || action.kind === 'add-account') {
      this.showSignedIn(action);
      const { account, host } = action;
      if (action.tool !== 'claude' || !account) return;
      // A Claude sign-in goes straight on to Remote Control. When the host's dojo does not say
      // whether it is on, ask once the account's status arrives.
      if (action.remoteControl === undefined) this.rcOffer = { host, account };
      else if (!action.remoteControl) {
        const known = placements(this.hosts()).find(
          (p) => p.host.alias === host && p.account.tool === 'claude' && p.account.name === account,
        );
        const primary = known?.account.rc?.primary;
        this.remoteControlStep({ account, email: action.email, host, primary }, [], true);
      }
      return;
    }
    if (action.kind === 'add-host') this.visit({ kind: 'host', host: action.host });
    if (action.kind === 'connect-host' && !this.hosts().some((h) => h.alias === action.host))
      this.addHost({ kind: 'add-host', host: action.host }, undefined, true);
  }
  private showSignedIn(action: SignInAction) {
    const selected =
      this.route?.kind === 'profile' ? this.activeProfile(this.route.ref) : undefined;
    if (action.kind === 'login' && selected && verifiedIdentity(selected)) return;
    if (
      this.route?.kind === 'profile' &&
      this.route.ref.host === action.host &&
      this.route.ref.tool === action.tool &&
      action.kind === 'login' &&
      this.route.ref.name === action.account &&
      this.trail.length
    )
      this.restore(this.trail.pop()!);
    this.visit({ kind: 'host', host: action.host });
  }
  // After a Claude sign-in on a host that does not report Remote Control, ask once its status arrives.
  offerRemoteControl() {
    const offer = this.rcOffer;
    if (!offer || this.busy) return;
    const p = placements(this.hosts()).find(
      (q) =>
        q.host.alias === offer.host &&
        q.account.tool === 'claude' &&
        q.account.name === offer.account,
    );
    if (!p) return;
    this.rcOffer = undefined;
    if (p.account.rcConsent === false && !this.sheet && !this.panel) this.enableRemoteControl(p);
  }
  private enableRemoteControl(p: Placement) {
    const { account, host } = p;
    this.remoteControlStep(
      {
        account: account.name,
        email: account.email,
        host: host.alias,
        primary: account.rc?.primary,
      },
      [p],
    );
  }
  // Turns on Remote Control for the folder it serves. Any other folder is checked on its machine
  // first, and shown as the exact folder before it is trusted.
  private remoteControlStep(
    target: { account: string; email?: string; host?: string; primary?: string },
    refs: Placement[],
    afterSignIn = false,
  ) {
    const base = { account: target.account, host: target.host };
    const initial = target.primary ? projectPath(target.primary) : '~';
    const folder = text('folder', 'Folder');
    folder.value = initial;
    folder.cursor = textChars(initial).length;
    const describe = (exact = false) =>
      'Claude ' +
      accountLabel({ name: target.account, email: target.email }) +
      ' on ' +
      (target.host ?? 'this machine') +
      '. ' +
      remoteControlNotice +
      ' They can edit any file in this folder.' +
      (exact ? ' This is the exact folder to trust.' : '');
    let reviewed: RcReview | undefined;
    const enable = (review?: RcReview) =>
      this.run(
        review?.change
          ? {
              kind: 'set-rc-primary',
              ...base,
              folder: review.folder,
              expectedProjects: review.expectedProjects,
            }
          : { kind: 'enable-rc', ...base },
        refs,
      );
    const form: Sheet = {
      title: 'Enable Remote Control',
      description: describe(),
      fields: [folder],
      submit: 'Enable Remote Control',
      confirm: true,
      dismiss: afterSignIn ? 'Not now' : undefined,
      apply: () => {
        const value = folder.value.trim();
        if (value === initial) return enable();
        if (reviewed && value === projectPath(reviewed.folder)) return enable(reviewed);
        const check = this.hooks.checkRcFolder;
        if (!value) throw new Error('Enter a folder on the selected machine.');
        if (!check || this.projectCheck) return;
        const request = new AbortController();
        const settle = () => {
          if (this.projectCheck !== request) return;
          this.projectCheck = undefined;
          this.progress = undefined;
          this.hooks.paint();
        };
        this.projectCheck = request;
        this.progress = 'Checking folder…';
        form.error = undefined;
        this.hooks.paint();
        void check({ ...base, folder: value, action: 'set-primary' }, request.signal)
          .then((review) => {
            if (request.signal.aborted || this.sheet !== form) return;
            reviewed = review;
            settle();
            if (folder.value.trim() === projectPath(review.folder)) return enable(review);
            folder.value = projectPath(review.folder);
            folder.cursor = textChars(folder.value).length;
            form.description = describe(true);
          })
          .catch((error) => {
            if (!request.signal.aborted && this.sheet === form)
              form.error =
                error instanceof Error ? error.message : 'Could not check the project folder.';
          })
          .finally(settle);
      },
    };
    this.openSheet(form);
    if (this.sheet === form) this.focus = 'field:' + folder.id;
    this.hooks.paint();
  }
  private viewProjects(p: Placement) {
    const target = this.checkPlacement(p);
    if (target.account.tool !== 'claude' || !target.account.rcProjects || !this.hooks.checkRcFolder)
      throw new Error('Remote Control projects are unavailable for this account.');
    this.projects = target;
    this.openPanel('projects');
  }
  private returnToProjects(action: DashboardAction) {
    if (!('expectedProjects' in action)) return;
    const entry = this.projectMutation;
    this.projectMutation = undefined;
    if (!entry) return;
    try {
      this.viewProjects(entry);
    } catch {
      // A changed registration should not reopen a drawer attached to the old identity.
    }
  }
  private projectForm(entry: Placement, operation: RcOperation) {
    const target = this.checkPlacement(entry);
    const projects = target.account.rcProjects ?? [];
    const extras = projects.filter((project) => !project.primary);
    if (operation === 'remove' && !extras.length) return;
    const label = { 'set-primary': 'Change primary', add: 'Add project', remove: 'Remove extra' }[
      operation
    ];
    const folder =
      operation === 'remove'
        ? choice(
            'folder',
            'Additional project',
            extras.map((project) => ({
              value: project.folder,
              label: projectPath(project.folder),
            })),
          )
        : text('folder', 'Project folder', 'e.g. ~/projects/example');
    const back = () => {
      this.closeSheet();
      this.viewProjects(target);
    };
    this.notice = undefined;
    this.closePanel();
    const form: Sheet = {
      title: label,
      description:
        'Claude ' +
        accountLabel(target.account) +
        ' on ' +
        (target.host.alias ?? 'this machine') +
        '.',
      fields: [folder],
      submit: 'Check folder',
      cancel: back,
      apply: () => this.reviewProject(target, operation, folder, form),
    };
    this.openSheet(form);
  }
  private reviewProject(entry: Placement, operation: RcOperation, input: Field, form: Sheet) {
    const check = this.hooks.checkRcFolder;
    if (!check || this.projectCheck) return;
    this.checkPlacement(entry);
    const requested = input.value;
    if (!requested.trim()) throw new Error('Enter a project folder on the selected machine.');
    const request = new AbortController();
    this.projectCheck = request;
    this.progress = 'Checking folder…';
    form.error = undefined;
    this.hooks.paint();
    void check(
      { account: entry.account.name, folder: requested, host: entry.host.alias, action: operation },
      request.signal,
    )
      .then((review) => {
        if (request.signal.aborted || this.sheet !== form) return;
        if (requested !== input.value) {
          form.error = 'Folder changed. Check it again before confirming.';
          return;
        }
        this.checkPlacement(entry);
        if (!review.change) {
          this.closeSheet();
          this.viewProjects(entry);
          this.message('No change needed for this folder.', 'muted');
          return;
        }
        this.confirmProject(entry, operation, review, form.cancel);
      })
      .catch((error) => {
        if (!request.signal.aborted && this.sheet === form)
          form.error =
            error instanceof Error ? error.message : 'Could not check the project folder.';
      })
      .finally(() => {
        if (this.projectCheck !== request) return;
        this.projectCheck = undefined;
        this.progress = undefined;
        this.hooks.paint();
      });
  }
  private confirmProject(
    entry: Placement,
    operation: RcOperation,
    review: RcReview,
    cancel?: () => void,
  ) {
    const confirmed = text('confirmed', 'Exact folder');
    confirmed.value = projectPath(review.folder);
    confirmed.readOnly = true;
    const label = {
      'set-primary': 'Trust and set primary',
      add: 'Trust and add project',
      remove: 'Remove project server',
    }[operation];
    const consequence =
      operation === 'add'
        ? 'Trust this folder for a new Remote Control server.'
        : operation === 'remove'
          ? 'Stops this server and may disconnect clients. Files and history stay.'
          : 'Trust this folder and replace the primary server. Clients may disconnect.';
    this.openSheet({
      title: label,
      description:
        'Claude ' +
        accountLabel(entry.account) +
        ' on ' +
        (entry.host.alias ?? 'this machine') +
        '. ' +
        consequence +
        (review.remoteControl === false && operation !== 'remove'
          ? ' This also enables Remote Control. ' + remoteControlNotice
          : ''),
      fields: [confirmed],
      submit: label,
      confirm: true,
      cancel,
      apply: () => {
        this.checkPlacement(entry);
        this.projectMutation = entry;
        this.run(
          {
            kind: rcActions[operation],
            account: entry.account.name,
            folder: review.folder,
            host: entry.host.alias,
            expectedProjects: review.expectedProjects,
          },
          [entry],
        );
      },
    });
  }
  private canPair(entry: Placement): boolean {
    const a = entry.account;
    return (
      !!this.hooks.pairDevice &&
      a.tool === 'codex' &&
      !!verifiedIdentity(entry) &&
      a.server.relay === 'connected' &&
      !!a.server.environmentId
    );
  }
  private beginPairing(entry: Placement) {
    if (!this.canPair(this.checkPlacement(entry))) return;
    this.pairing = { entry };
    this.openPanel('pairing');
  }
  private pair(device: 'phone' | 'desktop') {
    const pair = this.pairing;
    if (!pair || pair.request || !this.canPair(this.checkPlacement(pair.entry))) return;
    const request = new AbortController();
    pair.request = request;
    pair.message = undefined;
    pair.code = undefined;
    pair.progress = 'Requesting pairing…';
    this.hooks.paint();
    void this.hooks
      .pairDevice?.(pair.entry, device, request.signal)
      .then(
        (code) => {
          if (this.pairing !== pair || request.signal.aborted) return;
          pair.code = { ...code, qr: device === 'phone' };
        },
        (error) => {
          if (this.pairing !== pair || request.signal.aborted) return;
          pair.message = error instanceof Error ? error.message : 'Could not start pairing.';
        },
      )
      .finally(() => {
        if (this.pairing !== pair) return;
        pair.request = undefined;
        pair.progress = undefined;
        this.hooks.paint();
      });
  }
  private sessionForm(
    kind: 'resume' | 'continue',
    machine?: Machine,
    source?: SessionItem,
    preferred?: Placement,
  ) {
    let entries = placements(this.hosts()).filter(
      (p) =>
        p.account.tool === 'claude' &&
        usable(p) &&
        (!machine || p.host.alias === machine.alias) &&
        (machine || this.scope === null || p.host.alias === this.scope),
    );
    if (kind === 'continue' && source?.row.account)
      entries = entries.filter((p) => p.account.name !== source.row.account);
    const utilization = (p: Placement) => {
      const u = p.account.usage;
      const windows = [u?.fiveHour?.percent, u?.sevenDay?.percent].filter(
        (n): n is number => n !== undefined,
      );
      return windows.length ? Math.max(...windows) : 101;
    };
    entries.sort(
      (a, b) =>
        Number(b.account.auth === 'signed_in') - Number(a.account.auth === 'signed_in') ||
        utilization(a) - utilization(b) ||
        a.account.name.localeCompare(b.account.name),
    );
    if (!entries.length) {
      this.message(
        kind === 'continue'
          ? 'No other ready Claude account on this host.'
          : 'Add or sign in to a Claude account on this host first.',
        'warn',
      );
      return;
    }
    const picker = choice(
      'account',
      'Claude account',
      entries.map((p) => ({
        value: accountKey(p),
        label:
          accountLabel(p.account) +
          ' · ' +
          p.host.label +
          (p.account.usage?.fiveHour
            ? ' · ' + Math.round(p.account.usage.fiveHour.percent) + '%'
            : ''),
      })),
      preferred && entries.some((p) => accountKey(p) === accountKey(preferred))
        ? accountKey(preferred)
        : undefined,
    );
    const folder = text('folder', 'Folder (optional)', 'Use the configured folder');
    const label = kind === 'continue' ? 'Continue on another account' : title(kind) + ' session';
    this.openSheet({
      title: label,
      description:
        kind === 'continue' && source?.live
          ? 'The current writer will close before the destination opens in the original folder.'
          : undefined,
      fields: kind === 'resume' ? [picker, folder] : [picker],
      submit: kind === 'continue' && source?.live ? 'Close & continue' : title(kind),
      confirm: kind === 'continue' && source?.live,
      apply: () => {
        const p = entries.find((a) => accountKey(a) === picker.value);
        if (!p) throw new Error('Choose a Claude account.');
        if (source) {
          this.checkSession(source);
          this.run(
            {
              kind,
              id: source.row.id,
              account: p.account.name,
              host: p.host.alias,
              ...(kind === 'resume' && folder.value ? { folder: folder.value } : {}),
            },
            [p],
          );
        }
      },
    });
  }
  private actionsFor(e: Entity): Control[] {
    const btn = (key: string, label: string, fn: () => void, t?: Tone) =>
      this.button('detail:' + key, label, fn, t);
    // Desktop apps open only on this Mac, for profiles whose app check passed.
    const desktop = (entries: Placement[]) => {
      const ready = entries.filter(
        (p) =>
          process.platform === 'darwin' && !p.host.alias && p.account.desktop?.available === true,
      );
      return ready.map((p) =>
        btn(
          'desktop:' + p.account.name,
          'Open desktop app' + (ready.length > 1 ? ' · ' + accountLabel(p.account) : ''),
          () => this.run({ kind: 'desktop', tool: p.account.tool, account: p.account.name }, [p]),
        ),
      );
    };
    if (e.kind === 'group')
      return needsMacProfile(e.entries, this.hosts())
        ? [
            btn('mac-sign-in', 'Sign in on this Mac', () =>
              this.run({ kind: 'add-account', tool: e.entries[0].account.tool }),
            ),
          ]
        : desktop(e.entries);
    if (e.kind === 'host') {
      const h = e.host,
        out: Control[] = [];
      if (h.status)
        out.push(btn('add', 'Add profile', () => this.addAccount(h.alias, false, true)));
      if (h.alias && (h.state === 'sign_in_needed' || h.state === 'unreachable'))
        out.push(
          btn('connect', 'Reconnect', () => this.run({ kind: 'connect-host', host: h.alias! })),
        );
      if (h.alias)
        out.push(
          btn(
            'remove',
            'Forget host',
            () =>
              this.confirm('Forget host', 'Remove ' + h.alias + ' from this machine’s host list?', {
                kind: 'remove-host',
                host: h.alias!,
              }),
            'warn',
          ),
        );
      else if (!h.status?.daemon)
        out.push(btn('daemon', 'Start daemon', () => this.run({ kind: 'start-daemon' })));
      return out;
    }
    if (e.kind === 'session') {
      const s = e.entry,
        r = s.row;
      if (
        r.tool !== 'claude' ||
        (s.live &&
          (!('processVerified' in r) ||
            r.processVerified !== true ||
            r.processRole === 'rc-server'))
      )
        return [];
      const p = placements([s.host]).find(
        (x) => x.account.tool === 'claude' && x.account.name === r.account,
      );
      const out: Control[] = [];
      if (!s.live)
        out.push(btn('resume', 'Resume', () => this.sessionForm('resume', s.host, s, p)));
      if (
        placements([s.host]).some(
          (x) => x.account.tool === 'claude' && x.account.name !== r.account && usable(x),
        )
      )
        out.push(btn('continue', 'Continue on…', () => this.sessionForm('continue', s.host, s)));
      if (s.live && p)
        out.push(
          btn(
            'close',
            'Close session',
            () =>
              this.confirm(
                'Close session',
                'Close ' + ('name' in r ? r.name : r.title) + ' on ' + s.host.label + '?',
                { kind: 'close', account: p.account.name, id: r.id, host: s.host.alias },
                [p],
                s,
              ),
            'warn',
          ),
        );
      return out;
    }
    const p = e.entry,
      a = p.account,
      local = !p.host.alias;
    const out = [
      btn('sessions', 'Sessions', () => this.viewSessions(p)),
      btn('login', a.auth === 'signed_in' ? 'Sign in to CLI again' : 'Sign in to CLI', () =>
        this.run(
          {
            kind: 'login',
            tool: a.tool,
            account: a.name,
            email: verifiedIdentity(p) ?? a.email,
            host: p.host.alias,
          },
          [p],
        ),
      ),
    ];
    if (a.tool === 'claude' && a.rcConsent === false && !a.changePending)
      out.push(btn('enable-rc', 'Enable Remote Control', () => this.enableRemoteControl(p)));
    if (a.tool === 'claude' && a.rcProjects && this.hooks.checkRcFolder && !a.changePending)
      out.push(btn('projects', 'Remote Control projects', () => this.viewProjects(p)));
    if (this.canPair(p)) out.push(btn('pair', 'Pair device', () => this.beginPairing(p)));
    if (a.tool === 'codex' && a.server.restartToken && verifiedIdentity(p)) {
      const expectedProcess = a.server.restartToken;
      out.push(
        btn('restart-codex', 'Restart app-server', () =>
          this.confirm(
            'Restart Codex app-server',
            'Restart Codex ' +
              accountLabel(a) +
              ' on ' +
              p.host.label +
              '? Active Codex connections may be interrupted.',
            {
              kind: 'restart-codex',
              account: a.name,
              label: accountLabel(a),
              host: p.host.alias,
              expectedProcess,
            },
            [p],
          ),
        ),
      );
    }
    if (local) {
      if (a.tool === 'claude' && verifiedIdentity(p))
        out.push(
          btn('usage', 'Refresh Claude usage', () =>
            this.run({ kind: 'refresh-claude-usage', account: a.name }, [p]),
          ),
        );
      out.push(
        btn('terminal', 'Open terminal', () =>
          this.run({ kind: 'terminal', tool: a.tool, account: a.name }, [p]),
        ),
      );
      out.push(...desktop([p]));
      out.push(
        btn(
          'remove',
          'Remove profile',
          () =>
            this.confirm(
              'Remove profile',
              a.name === 'main'
                ? 'Stop tracking the default ' +
                    title(a.tool) +
                    ' profile on ' +
                    p.host.label +
                    '? ' +
                    title(a.tool) +
                    ' stays signed in.'
                : 'Sign out and remove ' +
                    title(a.tool) +
                    ' ' +
                    accountLabel(a) +
                    ' from ' +
                    p.host.label +
                    '?',
              { kind: 'remove-account', tool: a.tool, account: a.name },
              [p],
            ),
          'warn',
        ),
      );
    }
    return out;
  }
  private modalModel(): Modal | undefined {
    const s = this.sheet;
    if (!s) return;
    if (s.settings)
      return {
        title: s.title,
        description: 'Preferences for this machine.',
        fields: [],
        options: [
          this.button('settings:theme', 'Theme · ' + this.themes.selected.label, () => {
            this.closeSheet();
            this.focus = 'settings:theme';
            this.chooseTheme();
          }),
          this.button(
            'settings:motion',
            'Reduced motion · ' + (this.themes.reducedMotion ? 'On' : 'Off'),
            () => this.hooks.saveReducedMotion(!this.themes.reducedMotion),
          ),
          ...(this.automaticUpdates === undefined
            ? []
            : [
                this.button(
                  'settings:updates',
                  'Automatic updates · ' +
                    (this.automaticUpdates ? 'On' : 'Off') +
                    (this.automaticUpdates && this.updatesOverridden
                      ? ' (paused for this run)'
                      : ''),
                  () => this.hooks.saveAutomaticUpdates?.(!this.automaticUpdates),
                ),
              ]),
          this.button('settings:welcome', 'Get started', () => {
            this.closeSheet();
            this.openGuide();
          }),
        ],
        actions: [this.button('cancel', 'Back', () => this.closeSheet())],
      };
    const picker = this.picker;
    if (picker?.choices)
      return {
        title: s.quickChoice ? s.title : picker.label,
        themePreview: s.themePreview,
        fields: [],
        options: picker.choices.map((o, i) =>
          this.button('pick:' + i, o.label, () => {
            picker.value = o.value;
            s.error = undefined;
            this.picker = undefined;
            this.focus = 'field:' + picker.id;
            if (s.quickChoice) s.apply();
            else this.hooks.paint(true);
          }),
        ),
        actions: [this.button('cancel', 'Cancel', () => this.dismissPicker())],
      };
    const fields = s.fields.map((f) => {
      this.ops.set('field:' + f.id, () => {
        this.focus = 'field:' + f.id;
        if (f.choices) this.choose(f);
        else this.hooks.paint();
      });
      return {
        id: 'field:' + f.id,
        label: f.label,
        value: this.auth
          ? '•'.repeat(textChars(f.value).length)
          : (f.choices?.find((c) => c.value === f.value)?.label ?? f.value),
        secret: !!this.auth,
        kind: f.choices ? ('choice' as const) : ('text' as const),
        placeholder: f.placeholder,
        cursor: f.choices ? undefined : f.cursor,
      };
    });
    if (this.auth) {
      const auth = this.auth;
      return {
        title: s.title,
        description:
          auth.prompt.nativeHelp || auth.browserFailed
            ? 'For native sign-in, cancel and run ' +
              auth.command +
              ' in a browser-capable terminal.'
            : auth.prompt.message + (auth.copied ? ' ' + auth.copied : ''),
        deviceCode: auth.prompt.deviceCode,
        fields,
        error: s.error,
        actions: [
          ...(auth.prompt.canOpen
            ? [
                this.button(
                  'open-browser',
                  'Open browser',
                  () => {
                    void auth.controls?.open().catch(() => {
                      if (this.auth === auth && this.sheet) {
                        auth.browserFailed = true;
                        this.sheet.error = 'A browser could not be opened here.';
                        this.hooks.paint();
                      }
                    });
                  },
                  'accent',
                ),
              ]
            : []),
          ...(auth.prompt.deviceCode || (auth.prompt.canOpen && auth.tool === 'claude')
            ? [
                this.button(
                  'copy-auth',
                  auth.prompt.deviceCode ? 'Copy code' : 'Copy sign-in link',
                  () => {
                    void auth.controls
                      ?.copy()
                      .then((outcome) => {
                        if (this.auth !== auth || !this.sheet) return;
                        this.sheet.error = undefined;
                        auth.copied =
                          outcome === 'copied'
                            ? 'Copied.'
                            : 'Clipboard requested from this terminal.';
                        this.hooks.paint();
                      })
                      .catch(() => {
                        if (this.auth === auth && this.sheet) {
                          this.sheet.error = 'Clipboard unavailable.';
                          this.hooks.paint();
                        }
                      });
                  },
                ),
              ]
            : []),
          ...(auth.prompt.canPaste
            ? [this.button('submit', 'Submit code', s.apply, 'accent')]
            : []),
          this.button('cancel', 'Cancel', () => this.cancelSignIn()),
        ],
      };
    }
    return {
      title: s.title,
      description: s.description,
      fields,
      error: s.error,
      actions: [
        this.button('cancel', s.dismiss ?? 'Cancel', () => this.cancelSheet()),
        ...(s.alternate ? [this.button('alternate', s.alternate.label, s.alternate.act)] : []),
        this.button('submit', s.submit, () => s.apply(), s.confirm ? 'warn' : 'accent'),
      ],
    };
  }
  private guideModel(): DashboardPanel {
    const step = this.guide;
    const local = this.hosts()[0];
    const found = local?.status?.accounts ?? [];
    const peers = this.hosts().slice(1);
    const page = (title: string, guide: Omit<Guide, 'step' | 'total' | 'back' | 'next'>) => ({
      kind: 'welcome' as const,
      title,
      fields: [],
      actions: [],
      guide: {
        step,
        total: 4,
        back: step
          ? this.button('guide:back', 'Back', () => this.guideTo(step - 1))
          : this.button('guide:back', 'Skip', () => this.closePanel()),
        next:
          step < 3
            ? this.button('guide:next', 'Next', () => this.guideTo(step + 1), 'accent')
            : this.button(
                'guide:next',
                'Go to dashboard',
                () => {
                  this.closePanel();
                  this.pageTo('overview');
                },
                'accent',
              ),
        ...guide,
      },
    });
    if (step === 0)
      return page('Welcome to Dojo', {
        logo: this.logoFrame ?? logo.frames,
        intro:
          'Dojo shows your Claude and Codex accounts, usage and sessions across your machines.',
        rows: [
          { label: 'Account', value: 'One Claude or Codex sign-in, like you@work.com.' },
          {
            label: 'Profile',
            value: 'One account on one machine. Your existing sign-in is the default.',
          },
          { label: 'Host', value: 'Another machine you reach over SSH.' },
        ],
      });
    if (step === 1) {
      const state = (a: (typeof found)[number]) =>
        a.changePending
          ? 'Setting up'
          : a.auth === 'signed_in'
            ? 'Signed in' + (a.email ? ' as ' + a.email : '')
            : a.auth === 'signed_out'
              ? 'Signed out'
              : a.auth === 'identity_mismatch'
                ? 'Needs a new sign-in'
                : 'Status unknown';
      // Remote Control comes first: a signed-in Claude account serves nothing until it is enabled.
      const waiting = placements(local ? [local] : []).find(
        (p) => p.account.tool === 'claude' && p.account.rcConsent === false,
      );
      return page('Accounts on this machine', {
        intro: !local?.status
          ? local?.error
            ? 'Dojo could not check this machine.'
            : 'Checking this machine…'
          : found.length
            ? 'Dojo found these sign-ins:'
            : 'Dojo found no Claude or Codex sign-ins here yet.',
        rows: found.map((a) => ({
          label: title(a.tool),
          value:
            state(a) +
            (a.name === 'main' ? ' · default' : '') +
            (a.rcConsent === false ? ' · Remote Control off' : ''),
          tone: a.auth === 'signed_in' && a.rcConsent !== false ? undefined : 'warn',
        })),
        note: waiting
          ? 'Enable Remote Control to reach Claude ' +
            accountLabel(waiting.account) +
            ' from your phone or browser.'
          : found.length
            ? 'Have another sign-in, like work and personal? Choose Add account.'
            : 'Add account signs in with the official Claude Code or Codex CLI.',
        action: waiting
          ? this.button(
              'guide:action',
              'Enable Remote Control',
              () => this.guideAction(() => this.enableRemoteControl(waiting)),
              'accent',
            )
          : this.button(
              'guide:action',
              'Add account',
              () => this.guideAction(() => this.addAccount(undefined, !found.length)),
              found.length ? undefined : 'accent',
            ),
      });
    }
    if (step === 2) {
      const known = this.sshAliases.slice(0, 6).join(', ');
      const more = this.sshAliases.length - 6;
      return page('Other machines', {
        intro:
          'Hosts are other machines you reach over SSH. Connect one to see its accounts and sessions here too.',
        rows: [
          {
            label: 'Connected',
            value: peers.length ? peers.map((host) => host.label).join(', ') : 'None yet',
          },
          ...(known
            ? [{ label: 'SSH config', value: known + (more > 0 ? ' and ' + more + ' more' : '') }]
            : []),
        ],
        note: 'No other machines? You can add one later from Hosts.',
        action: this.button('guide:action', 'Connect a host', () =>
          this.guideAction(() => this.addHost()),
        ),
      });
    }
    return page('You’re ready', {
      intro: 'Keys you will use most:',
      columns: true,
      rows: [
        { label: '↑ ↓', value: 'Move' },
        { label: 'Enter', value: 'Open' },
        { label: '1 2 3', value: 'Overview, Sessions, Hosts' },
        { label: 'Tab', value: 'Move between buttons' },
        { label: 'Esc', value: 'Go back' },
        { label: 's', value: 'Settings' },
        { label: '?', value: 'All keys' },
        { label: 'q', value: 'Quit' },
      ],
      note: 'The mouse works too. Settings → Get started replays this guide.',
    });
  }
  private panelModel(problems: Problem[]): DashboardPanel | undefined {
    const kind = this.panel;
    if (!kind) return;
    if (kind === 'welcome') return this.guideModel();
    const close = this.button('panel:close', 'Back', () => this.closePanel(), undefined, 'Esc');
    if (kind === 'problems') {
      const errors = problems.filter((problem) => problem.tone === 'bad').length;
      const warnings = problems.length - errors;
      const describe = (count: number, word: string) =>
        count ? count + ' ' + word + (count === 1 ? '' : 's') : '';
      return {
        kind,
        title: 'Problems',
        subtitle: [describe(errors, 'error'), describe(warnings, 'warning')]
          .filter(Boolean)
          .join(' · '),
        fields: problems.length
          ? problems.map((problem, index) => {
              const id = 'panel:problem:' + index;
              const owner = problem.entry
                ? title(problem.entry.account.tool) + ' ' + accountLabel(problem.entry.account)
                : undefined;
              const label = [problem.source, owner, problem.host?.label]
                .filter(Boolean)
                .join(' · ');
              if (problem.entry || problem.host) this.ops.set(id, () => this.visitProblem(problem));
              return {
                id: problem.entry || problem.host ? id : undefined,
                label,
                value: problem.message,
                tone: problem.tone,
              };
            })
          : [{ label: 'Status', value: 'No problems reported.' }],
        actions: [close],
      };
    }
    if (kind === 'projects') {
      const target = this.projects;
      const entry =
        target &&
        placements(this.hosts()).find(
          (p) =>
            accountKey(p) === accountKey(target) &&
            p.account.email === target.account.email &&
            !p.account.changePending,
        );
      const projects = entry?.account.rcProjects;
      const observed = Boolean(entry?.host.status?.daemon);
      return {
        kind,
        title: 'Remote Control projects',
        subtitle: target && 'Claude ' + accountLabel(target.account) + ' · ' + target.host.label,
        fields: [
          ...(projects && !observed
            ? [{ label: 'Daemon offline', value: 'Server states unreported.' }]
            : []),
          ...(projects?.map(
            (project): Metric => ({
              label:
                (project.primary ? 'Primary' : 'Extra') + (observed ? ' · ' + project.state : ''),
              value: [
                projectPath(project.folder),
                describeSettings(project.settings),
                observed && project.message,
                observed && project.pending && pendingNotice,
                observed && project.warning,
              ]
                .filter(Boolean)
                .join(' · '),
              tone:
                observed && project.state === 'running'
                  ? 'good'
                  : observed && project.state === 'unavailable'
                    ? 'warn'
                    : 'normal',
            }),
          ) ?? [{ label: 'Status', value: 'Project status is unavailable for this account.' }]),
        ],
        actions:
          entry && projects
            ? [
                this.button('panel:rc-primary', 'Change primary', () =>
                  this.projectForm(entry, 'set-primary'),
                ),
                this.button(
                  'panel:rc-add',
                  'Add project',
                  () => this.projectForm(entry, 'add'),
                  'accent',
                ),
                ...(projects.some((project) => !project.primary)
                  ? [
                      this.button(
                        'panel:rc-remove',
                        'Remove extra',
                        () => this.projectForm(entry, 'remove'),
                        'warn',
                      ),
                    ]
                  : []),
                close,
              ]
            : [close],
      };
    }
    if (kind === 'pairing') {
      const pair = this.pairing;
      if (!pair) return;
      const code = pair.code && pair.code.expiresAt > Date.now() ? pair.code : undefined;
      return {
        kind,
        title: 'Pair a device',
        subtitle: 'Codex ' + accountLabel(pair.entry.account) + ' · ' + pair.entry.host.label,
        description: code
          ? code.qr
            ? 'Scan this code with the ChatGPT app.'
            : 'Enter this code in ChatGPT under Control other devices.'
          : 'Choose how to authorize another controller in ChatGPT.',
        code,
        fields: pair.message
          ? [{ label: 'Pairing', value: pair.message, tone: 'bad' }]
          : pair.code && !code
            ? [{ label: 'Pairing', value: 'Code expired. Request a new one.' }]
            : [],
        actions: pair.request
          ? [close]
          : [
              this.button('panel:phone', 'Phone QR', () => this.pair('phone'), 'accent'),
              this.button('panel:desktop', 'Desktop code', () => this.pair('desktop')),
              close,
            ],
      };
    }
    const frame = this.art;
    const art =
      frame === undefined
        ? infoArt.still
        : frame < infoArt.intro.length
          ? infoArt.intro[frame]
          : infoArt.loop[(frame - infoArt.intro.length) % infoArt.loop.length];
    const local = this.hosts()[0];
    const scope = this.hosts().find((host) => host.alias === this.scope);
    const daemon = (host?: Machine) =>
      host?.error
        ? host.error
        : host?.status?.daemon
          ? 'Running · ' + host.status.daemon.version
          : host?.status
            ? 'Stopped'
            : 'Checking';
    const installed = this.instance?.installed
      ? 'Installed for this user'
      : 'Running from a local build';
    return {
      kind,
      title: 'About Dojo',
      art,
      fields: [
        { label: 'Dojo', value: this.instance?.version ?? 'Unknown version' },
        { label: 'Build', value: this.instance?.revision?.slice(0, 12) ?? 'Development build' },
        { label: 'Machine', value: local?.label ?? 'This machine' },
        {
          label: 'Scope',
          value: this.scope === null ? 'All hosts' : (scope?.label ?? localOr(this.scope)),
        },
        { label: 'Install', value: installed },
        { label: 'Local daemon', value: daemon(local) },
        ...(scope?.alias ? [{ label: 'Scope daemon', value: daemon(scope) }] : []),
        { label: 'Made by', value: 'scornz' },
      ],
      actions: [
        this.button('panel:author', 'x.com/mikescornz', () => this.hooks.openAuthor?.()),
        close,
      ],
    };
  }
  model(): ScreenModel {
    this.ops.clear();
    const nav = pages.map((p, i) =>
      this.button('nav:' + p, title(p), () => this.pageTo(p), undefined, String(i + 1)),
    );
    const scope = this.button(
      'scope',
      this.scope === null ? 'All hosts' : localOr(this.scope),
      () => this.chooseScope(),
    );
    const settings = this.button('settings', 'Settings', () => this.settings(), undefined, 's');
    const info = this.button('info', 'Info', () => this.openPanel('info'), undefined, 'i');
    const problems = dashboardProblems(this.hosts(), this.sessions, this.problem);
    if (this.themes.warning && !problems.some((problem) => problem.message === this.themes.warning))
      problems.push({ source: 'Settings', message: this.themes.warning, tone: 'warn' });
    const problemButton = this.button(
      'problems',
      'Problems ' + (problems.length >= 100 ? '99+' : problems.length),
      () => this.openPanel('problems'),
      problems.some((problem) => problem.tone === 'bad')
        ? 'bad'
        : problems.length
          ? 'warn'
          : 'muted',
      'p',
    );
    const refresh = this.button('refresh', 'Refresh', this.hooks.refresh, undefined, 'r');
    let items = this.data
      ? accountItems(this.data, this.scope, this.page, this.sessions, this.filter)
      : [];
    if (this.page === 'overview')
      items.sort((a, b) => (a.row.tool ?? '').localeCompare(b.row.tool ?? ''));
    if (this.page === 'sessions' && this.sessionMode) {
      items = items.filter(
        (i) =>
          i.entity.kind === 'session' &&
          i.entity.entry.live &&
          (this.sessionMode !== 'waiting' ||
            ('status' in i.entity.entry.row &&
              ['waiting', 'blocked'].includes(i.entity.entry.row.status))),
      );
    }
    const nested = this.route && this.route.kind !== 'profile-sessions' ? this.route : undefined;
    const lostFilter =
      this.route?.kind === 'profile-sessions' && !this.activeProfile(this.route.ref);
    if (lostFilter) items = [];
    let nestedItem: Item | undefined;
    if (nested?.kind === 'profile') {
      const p = this.activeProfile(nested.ref);
      if (p) nestedItem = profileItem(p);
    } else if (nested) nestedItem = items.find((it) => it.row.id === routeAddress(nested));
    if (nested) items = [];
    this.rows = items.map((e) => e.row.id);
    if (!nested && (!this.selected || !this.rows.includes(this.selected))) {
      if (this.selected && !this.sheet) {
        this.focus = undefined;
        this.detailOpen = false;
      }
      this.selected = this.rows[0];
    }
    for (const it of items)
      this.ops.set(it.row.id, () => {
        if (this.selected !== it.row.id) this.detailScroll = 0;
        this.selected = it.row.id;
        this.detailOpen = Boolean(this.frame?.compact);
        this.focus = this.detailOpen ? 'back' : it.row.id;
        this.hooks.paint(true);
      });
    const item = nestedItem ?? items.find((e) => e.row.id === this.selected);
    const actions: Control[] = [];
    const scoped = this.scope != null && this.hosts().find((h) => h.alias === this.scope);
    const unavailableScope = scoped && !scoped.status;
    if (!nested && !unavailableScope && this.page === 'overview')
      actions.push(
        this.button(
          'add-account',
          'Add account',
          () => this.addAccount(this.scope ?? undefined),
          'accent',
          'a',
        ),
      );
    if (this.page === 'sessions') {
      if (this.filter || this.sessionMode)
        actions.push(
          this.button('clear-filter', this.sessionMode ? 'All sessions' : 'All accounts', () => {
            this.route = undefined;
            this.trail = [];
            this.filter = undefined;
            this.sessionMode = undefined;
            this.scroll = 0;
            this.hooks.paint(true);
          }),
        );
    }
    if (!nested && this.page === 'hosts')
      actions.push(this.button('add-host', 'Add host', () => this.addHost(), 'accent', 'a'));
    if (
      this.page === 'overview' &&
      this.scope == null &&
      this.hosts()[0]?.status?.daemon === null &&
      this.hosts()[0]?.status?.accounts.length
    )
      actions.push(
        this.button('start-daemon', 'Start local daemon', () => this.run({ kind: 'start-daemon' })),
      );
    if (!nested && this.page === 'overview' && this.data && !items.length)
      actions.push(this.button('view-hosts', 'View hosts', () => this.pageTo('hosts')));
    const detail: Detail | undefined = item
      ? {
          ...item.detail,
          links: this.relationLinks(item.entity),
          actions: this.actionsFor(item.entity),
        }
      : nested
        ? {
            title:
              nested.kind === 'profile'
                ? 'Profile unavailable'
                : nested.kind === 'host'
                  ? 'Host unavailable'
                  : 'Account unavailable',
            subtitle: 'Refresh or go back to select another entry.',
            fields: [],
            actions: [],
          }
        : undefined;
    if (this.route?.kind === 'profile-sessions')
      actions.unshift(this.button('return-origin', 'Back', () => this.back()));

    const back = this.button('back', 'Back', () => this.back(), undefined, 'Esc');
    this.ops.set('detail:up', () =>
      this.moveDetails(-Math.max(1, this.frame?.inspector?.count ?? 1)),
    );
    this.ops.set('detail:down', () =>
      this.moveDetails(Math.max(1, this.frame?.inspector?.count ?? 1)),
    );
    this.ops.set('summary:accounts', () => this.pageTo('overview'));
    this.ops.set('summary:live', () => this.pageTo('sessions', 'live'));
    this.ops.set('summary:waiting', () => this.pageTo('sessions', 'waiting'));
    this.ops.set('summary:hosts', () => this.pageTo('hosts'));
    if (!this.sheet && !this.panel && (!this.focus || !this.ops.has(this.focus)))
      this.focus = nested ? 'back' : (this.selected ?? actions[0]?.id ?? 'nav:' + this.page);
    const modal = this.modalModel();
    const panel = this.panelModel(problems);
    const errors = sessionGaps(this.sessionHosts(), this.sessions, this.filter);
    const waiting = this.sessionHosts().some((h) => !this.sessions.has(h.alias));
    const empty = !this.data
      ? 'Reading status…'
      : lostFilter
        ? 'This profile is no longer available on the selected host.'
        : unavailableScope && this.page !== 'hosts'
          ? (scoped.error ?? 'Connecting to ' + this.scope + '…')
          : this.page === 'sessions'
            ? waiting
              ? 'Reading sessions…'
              : errors.length
                ? errors.join(' ')
                : this.filter
                  ? 'No sessions for ' + this.filterLabel() + '.'
                  : 'No sessions yet. Run Claude or Codex to start one.'
            : this.page === 'hosts'
              ? 'No hosts yet. Press a to connect one over SSH.'
              : 'No signed-in accounts yet. Press a to add one.';
    return {
      page: this.page,
      settings,
      info,
      problems: problemButton,
      panel,
      progress: this.progress ?? this.pairing?.progress,
      activity: this.activity,
      palette: this.themePalette(),
      nav,
      scope,
      refresh,
      back,
      detailOpen: this.detailOpen,
      fullDetail: !!nested,
      detailScroll: this.detailScroll,
      summary: this.data ? metrics(this.data, this.scope) : [],
      rows: items.map((i) => i.row),
      selected: this.selected,
      detail,
      actions,
      empty,
      hint:
        this.page === 'hosts' && !nested && this.hosts().length === 1
          ? 'Press a to connect another machine over SSH.'
          : undefined,
      focus: this.focus,
      hover: this.hover,
      modal,
      notice: this.notice,
      busy: this.busy || this.refreshing,
      scroll: this.scroll,
      animation: this.animation,
      color: this.color,
    };
  }
  private cycle(f: Field, d: number) {
    if (!f.choices?.length) return;
    const opts = f.choices;
    const i = opts.findIndex((c) => c.value === f.value);
    f.value = opts[(i + d + opts.length) % opts.length].value;
    if (this.sheet) this.sheet.error = undefined;
    this.hooks.paint();
  }
  private press(target?: string) {
    if (!target) return;
    const op = this.ops.get(target);
    if (!op) return;
    try {
      op();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (this.sheet) {
        this.sheet.error = msg;
        this.hooks.paint();
      } else this.message(msg, 'bad');
    }
  }
  private tab(direction: number) {
    const ids = [...new Set(this.frame?.targets.map((t) => t.id) ?? [])];
    if (!ids.length) return;
    const i = ids.indexOf(this.focus ?? '');
    this.focus = ids[(i + direction + ids.length) % ids.length];
    if (!this.sheet && !this.panel && this.rows.includes(this.focus)) this.selected = this.focus;
    this.hooks.paint();
  }
  private moveDetails(n: number) {
    const view = this.frame?.inspector;
    if (!view) return;
    const next = Math.max(0, Math.min(view.total - 1, view.start + n));
    if (next === view.start) return;
    this.detailScroll = next;
    this.hooks.paint();
  }
  private move(n: number) {
    if (!this.rows.length) return;
    const old = this.rows.indexOf(this.selected ?? '');
    const index = Math.max(0, Math.min(this.rows.length - 1, old + n));
    if (index === old && this.focus === this.selected) return;
    if (this.selected !== this.rows[index]) this.detailScroll = 0;
    this.selected = this.focus = this.rows[index];
    const capacity = Math.max(1, this.frame?.list.count ?? 1),
      first = this.frame?.list.start ?? 0;
    this.scroll = index < first ? index : index >= first + capacity ? index - capacity + 1 : first;
    this.hooks.paint(index !== old);
  }
  input(event: Input) {
    if ('mouse' in event) {
      const t = this.frame?.targets.findLast(
        (b) =>
          event.x >= b.x && event.x < b.x + b.width && event.y >= b.y && event.y < b.y + b.height,
      );
      if (event.mouse === 'move') {
        if (this.hover !== t?.id) {
          this.hover = t?.id;
          this.hooks.paint();
        }
        return;
      }
      if (event.mouse === 'wheel') {
        const area = this.frame?.inspector;
        if (
          !this.sheet &&
          area &&
          event.x >= area.x &&
          event.x < area.x + area.width &&
          event.y >= area.y &&
          event.y < area.y + area.height
        ) {
          this.moveDetails(event.delta);
          return;
        }
        if (this.picker) {
          this.movePicker(event.delta);
          return;
        }
        const roster = this.frame?.roster;
        if (
          !this.sheet &&
          !this.panel &&
          roster &&
          event.x >= roster.x &&
          event.x < roster.x + roster.width &&
          event.y >= roster.y &&
          event.y < roster.y + roster.height
        )
          this.move(event.delta);
        return;
      }
      if (t) {
        this.focus = t.id;
        this.press(t.id);
        this.hooks.paint();
      }
      return;
    }
    if ('key' in event && event.key === 'interrupt') {
      if (this.auth) this.cancelSignIn();
      else this.hooks.quit();
      return;
    }
    if (this.panel === 'welcome' && 'key' in event) {
      const moves: Partial<Record<typeof event.key, () => void>> = {
        left: () => this.guideTo(this.guide - 1),
        right: () => this.guideTo(this.guide + 1),
        up: () => this.tab(-1),
        down: () => this.tab(1),
      };
      const move = moves[event.key];
      if (move) {
        move();
        return;
      }
    }
    if (this.panel) {
      if ('key' in event) {
        switch (event.key) {
          case 'escape':
            this.closePanel();
            break;
          case 'enter':
            this.press(this.focus);
            break;
          case 'up':
            this.moveDetails(-1);
            break;
          case 'down':
            this.moveDetails(1);
            break;
          case 'pageUp':
            this.moveDetails(-(this.frame?.inspector?.count || 1));
            break;
          case 'pageDown':
            this.moveDetails(this.frame?.inspector?.count || 1);
            break;
          case 'tab':
            this.tab(1);
            break;
          case 'backTab':
            this.tab(-1);
            break;
        }
      } else if (!event.paste && event.text === ' ') this.press(this.focus);
      return;
    }
    if (this.picker) {
      if ('key' in event) {
        if (event.key === 'escape') {
          this.dismissPicker();
          return;
        }
        if (event.key === 'enter') {
          this.press(
            this.sheet?.themePreview && this.hover?.startsWith('pick:') ? this.hover : this.focus,
          );
          return;
        }
        if (event.key === 'tab' || event.key === 'backTab') {
          this.dismissPicker();
          this.tab(event.key === 'tab' ? 1 : -1);
          return;
        }
        this.hover = undefined;
        const moves: Partial<Record<typeof event.key, number>> = {
          up: -1,
          left: -1,
          down: 1,
          right: 1,
          home: -10000,
          end: 10000,
          pageUp: -5,
          pageDown: 5,
        };
        if (moves[event.key] !== undefined) this.movePicker(moves[event.key]!);
      }
      return;
    }
    if ('key' in event && (event.key === 'tab' || event.key === 'backTab')) {
      this.tab(event.key === 'tab' ? 1 : -1);
      return;
    }
    const sheet = this.sheet;
    if (sheet) {
      const f = sheet.fields.find((f) => 'field:' + f.id === this.focus);
      if ('text' in event) {
        if (f?.choices && event.text === ' ' && !event.paste) {
          this.choose(f);
          return;
        }
        if (!f || f.choices || f.readOnly) return;
        const chars = textChars(f.value),
          insert = textChars(safeText(event.text)).slice(
            0,
            Math.max(0, (this.auth ? 2048 : 512) - chars.length),
          );
        chars.splice(f.cursor, 0, ...insert);
        f.cursor += insert.length;
        f.value = chars.join('');
        sheet.error = undefined;
        this.hooks.paint();
        return;
      }
      if (event.key === 'escape') {
        if (this.auth) this.cancelSignIn();
        else this.cancelSheet();
        return;
      }
      if (event.key === 'enter') {
        if (f?.choices) {
          this.choose(f);
          return;
        }
        this.press(
          this.auth || sheet.settings
            ? f
              ? 'submit'
              : this.focus
            : this.focus === 'cancel' || this.focus === 'alternate'
              ? this.focus
              : 'submit',
        );
        return;
      }
      if (event.key === 'up' || event.key === 'down') {
        this.tab(event.key === 'up' ? -1 : 1);
        return;
      }
      if (f?.choices && (event.key === 'left' || event.key === 'right')) {
        this.cycle(f, event.key === 'left' ? -1 : 1);
        return;
      }
      if (f && !f.choices) {
        const chars = textChars(f.value);
        switch (event.key) {
          case 'left':
            f.cursor = Math.max(0, f.cursor - 1);
            break;
          case 'right':
            f.cursor = Math.min(chars.length, f.cursor + 1);
            break;
          case 'home':
            f.cursor = 0;
            break;
          case 'end':
            f.cursor = chars.length;
            break;
          case 'backspace':
            if (f.readOnly) return;
            if (f.cursor) chars.splice(--f.cursor, 1);
            break;
          case 'delete':
            if (f.readOnly) return;
            chars.splice(f.cursor, 1);
            break;
          default:
            return;
        }
        f.value = chars.join('');
        sheet.error = undefined;
        this.hooks.paint();
        return;
      }
      if (event.key === 'left' || event.key === 'right') this.tab(event.key === 'left' ? -1 : 1);
      return;
    }
    if ('text' in event) {
      if (event.paste) return;
      const c = event.text.toLowerCase();
      if (c === 'q') this.hooks.quit();
      else if (c === 't') this.chooseTheme();
      else if (c === 's') this.settings();
      else if (c === 'i') this.openPanel('info');
      else if (c === 'p') this.openPanel('problems');
      else if (c === 'r') this.hooks.refresh();
      else if (/^[1-3]$/.test(c)) this.pageTo(pages[Number(c) - 1]);
      else if (c === 'j' || c === 'k') this.move(c === 'j' ? 1 : -1);
      else if (c === 'a') this.press(this.page === 'hosts' ? 'add-host' : 'add-account');
      else if (c === '?')
        this.openSheet({
          title: 'Keyboard controls',
          description:
            '[1–3] Page · [↑/↓] Select · [Enter] Open · [Tab] Focus · [a] Add · [r] Refresh · [s] Settings · [p] Problems · [i] Info · [Esc] Back · [q] Quit.',
          fields: [],
          submit: 'Done',
          apply: () => this.closeSheet(),
        });
      else if (c === ' ') this.press(this.focus);
      return;
    }
    switch (event.key) {
      case 'up':
      case 'down':
        if (this.detailOpen && (this.route || this.frame?.compact)) {
          this.tab(event.key === 'up' ? -1 : 1);
          break;
        }
        this.move(event.key === 'up' ? -1 : 1);
        break;
      case 'home':
      case 'end':
        this.move(event.key === 'home' ? -this.rows.length : this.rows.length);
        break;
      case 'pageUp':
      case 'pageDown':
        if (this.frame?.inspector && (this.detailOpen || this.focus?.startsWith('detail:'))) {
          this.moveDetails((this.frame.inspector.count || 1) * (event.key === 'pageUp' ? -1 : 1));
          break;
        }
        this.move((this.frame?.list.count ?? 5) * (event.key === 'pageUp' ? -1 : 1));
        break;
      case 'left':
      case 'right':
        this.pageTo(
          pages[
            (pages.indexOf(this.page) + (event.key === 'left' ? pages.length - 1 : 1)) %
              pages.length
          ],
        );
        break;
      case 'enter':
        if (this.focus && this.rows.includes(this.focus)) {
          if (this.frame?.compact && !this.detailOpen) {
            this.press(this.focus);
            break;
          }
          const first = this.frame?.targets.find((t) => t.id.startsWith('detail:'));
          if (first) {
            this.focus = first.id;
            this.hooks.paint();
          }
        } else this.press(this.focus);
        break;
      case 'escape':
        if (this.detailOpen || this.trail.length) this.back();
        else if (this.page !== 'overview') this.pageTo('overview');
        else this.hooks.quit();
        break;
    }
  }
}
