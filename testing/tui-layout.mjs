import assert from 'node:assert/strict';
import { logo } from '../apps/cli/src/tui/brand.ts';
import { pages } from '../apps/cli/src/tui/screen.ts';
import { columns } from '../apps/cli/src/tui/view-canvas.ts';
import { renderView } from '../apps/cli/src/tui/view.ts';

const control = (id, label) => ({ id, label });
const names = ['MacBook', 'cloud.forest', 'cloud.harbor'];
const placement = names.map((name, i) => ({
  link: control('host:' + i, name),
  profile: control('profile:' + i, 'Manage profile'),
  subtitle: ['main · Default · Running', 'forest · Running', 'lab · Running'][i],
}));
const data = {
  page: 'overview',
  nav: pages.map((page) => control('nav:' + page, page)),
  scope: control('scope', 'All hosts'),
  refresh: control('refresh', 'Refresh'),
  back: control('back', 'Back'),
  detailOpen: false,
  detailScroll: 0,
  summary: [],
  actions: [],
  rows: [
    {
      id: 'one-login',
      title: 'designer@example.invalid',
      subtitle: 'Signed in on 3 hosts',
      compactSubtitle: '3 hosts',
      tool: 'claude',
      metrics: [{ label: '7d used', percent: 34, value: '34%' }],
    },
  ],
  selected: 'one-login',
  empty: '',
  busy: false,
  scroll: 0,
  animation: 1,
  color: false,
};
const account = {
  title: 'designer@example.invalid',
  subtitle: 'Claude',
  links: { title: 'Signed in on', rows: placement },
  fields: [{ label: 'Usage', value: 'One account reading' }],
  actions: [],
};
function text(frame) {
  return frame.lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');
}
function find(frame, id) {
  const item = frame.targets.find((target) => target.id === id);
  assert.ok(item, id);
  return item;
}

for (const size of [
  { width: 80, height: 24 },
  { width: 108, height: 32 },
]) {
  const roster = renderView({ ...data, detail: account }, size);
  assert.deepEqual(
    roster.targets.filter(({ id }) => id.startsWith('nav:')).map(({ id }) => id),
    ['nav:overview', 'nav:sessions', 'nav:hosts'],
  );
  assert.match(text(roster), /34%/);
  assert.equal((text(roster).match(/3 hosts/g) ?? []).length, 1);
  const inspected = renderView({ ...data, detail: account, detailOpen: true }, size);
  assert.match(text(inspected), /Signed in on/);
  assert.match(text(inspected), /main · Default · Running/);
  assert.equal(inspected.inspector.total, 5);
  for (const [i, name] of names.entries()) {
    assert.ok(text(inspected).includes(name));
    const link = find(inspected, 'host:' + i);
    const manage = find(inspected, 'profile:' + i);
    assert.equal(link.y, manage.y);
    assert.ok(link.x + link.width <= manage.x);
  }

  const host = {
    ...account,
    title: 'cloud.harbor',
    links: {
      title: 'Accounts on this host',
      rows: [
        {
          link: control('identity', 'designer@example.invalid'),
          profile: control('manage-proved', 'Manage profile'),
          subtitle: 'Claude · lab · Running',
        },
        {
          label: 'Codex CLI',
          profile: control('manage-unverified', 'Manage profile'),
          subtitle: 'main · Default · Signed out',
        },
      ],
    },
  };
  const inspectedHost = renderView(
    { ...data, page: 'hosts', detail: host, detailOpen: true },
    size,
  );
  assert.match(text(inspectedHost), /Accounts on this host/);
  assert.match(text(inspectedHost), /main · Default · Signed out/);
  find(inspectedHost, 'identity');
  find(inspectedHost, 'manage-unverified');
  assert.equal(inspectedHost.targets.filter(({ id }) => id.startsWith('identity')).length, 1);

  const profile = {
    title: 'lab',
    subtitle: 'Claude · cloud.harbor',
    fields: [{ label: 'CLI sign-in', value: 'Signed in' }],
    actions: [control('projects', 'Remote Control projects')],
  };
  const managed = renderView({ ...data, detail: profile, fullDetail: true }, size);
  find(managed, 'back');
  find(managed, 'projects');
  assert.match(text(managed), /\[Esc\] Back/);
  assert.equal(managed.roster, undefined);

  const many = {
    ...account,
    links: {
      ...account.links,
      rows: Array.from({ length: 18 }, (_, i) => ({
        link: control('scroll-host:' + i, 'fixture host ' + i),
        profile: control('scroll-profile:' + i, 'Manage profile'),
        subtitle: 'slot-' + i + ' · Running',
      })),
    },
  };
  const extended = renderView({ ...data, detail: many, detailOpen: true }, size);
  assert.equal(extended.inspector.total, 20);
  find(extended, 'detail:down');
  const scrolled = renderView({ ...data, detail: many, detailOpen: true, detailScroll: 4 }, size);
  assert.equal(scrolled.inspector.start, 4);
  find(scrolled, 'detail:up');
  assert.ok(!scrolled.targets.some(({ id }) => id === 'scroll-host:0'));
  find(scrolled, 'scroll-host:3');
}
console.log(
  'PASS three tabs, stable Identity/Host links and shared Profile Back geometry at 80x24 and 108x32',
);

for (const line of [...logo.wordmark, ...logo.scene(0)]) assert.equal(columns(line), logo.width);
assert.match(logo.scene(0)[1], /C X │─+│ {5}│/);
assert.match(logo.scene(logo.frames - 1)[1], /C X │─+│ C X │/);
assert.ok(
  Array.from({ length: logo.frames }, (_, frame) => logo.scene(frame)[1]).some((line) =>
    /─[cx]─/.test(line),
  ),
);
const guide = (step, extra = {}) => ({
  ...data,
  rows: [],
  selected: undefined,
  panel: {
    kind: 'welcome',
    title: 'Welcome to Dojo',
    fields: [],
    actions: [],
    guide: {
      step,
      total: 4,
      intro: 'Dojo shows your Claude and Codex accounts, usage and sessions across your machines.',
      rows: [
        { label: 'Account', value: 'One Claude or Codex sign-in, like you@work.com.' },
        { label: 'Profile', value: 'An account saved on one machine. main is the default.' },
        { label: 'Host', value: 'Another machine you reach over SSH.' },
      ],
      back: control('guide:back', 'Skip'),
      next: control('guide:next', 'Next'),
      ...extra,
    },
  },
});
// A step that fits keeps one blank row inside each edge and sits centered in the free rows.
function hugs(frame, size) {
  const lines = text(frame).split('\n');
  const top = lines.findIndex((line) => line.includes('╭'));
  const nav = find(frame, 'guide:next').y;
  const blank = (y) => /^ *│ +│ *$/.test(lines[y]);
  assert.ok(blank(top + 1) && !blank(top + 2), 'top padding at ' + size.width);
  assert.ok(blank(nav - 1) && !blank(nav - 2), 'bottom padding at ' + size.width);
  assert.match(lines[nav + 1], /╰/);
  const below = size.height - 6 - nav;
  assert.ok(below - (top - 2) === 0 || below - (top - 2) === 1, 'centered at ' + size.width);
}
for (const size of [
  { width: 100, height: 30 },
  { width: 80, height: 24 },
  { width: 60, height: 20 },
  { width: 40, height: 14 },
]) {
  const first = renderView(guide(0, { logo: 0 }), size);
  const screen = text(first);
  assert.ok(screen.split('\n').every((line) => columns(line) <= size.width));
  assert.match(screen, /Welcome to Dojo/);
  assert.match(screen, /1 of 4/);
  assert.match(screen, /\[Esc\] Close/);
  assert.equal(screen.includes('▄▀▀▀█ ▄▀▀▀▄'), size.height >= 24, 'logo at ' + size.width);
  assert.equal(screen.includes('Enlarge to see all'), size.height < 20);
  const back = find(first, 'guide:back');
  const next = find(first, 'guide:next');
  assert.equal(back.y, next.y);
  assert.ok(back.x + back.width < next.x);
  if (size.width >= 80) {
    assert.match(screen, /│ C X │|│ ● ● │/);
    const settled = text(renderView(guide(0, { logo: logo.frames }), size));
    assert.equal((settled.match(/●/g) ?? []).length, 4);
    assert.equal((screen.match(/●/g) ?? []).length, 2);
  }
  const accounts = renderView(
    guide(1, {
      back: control('guide:back', 'Back'),
      action: control('guide:action', 'Add account'),
      note: 'Have another sign-in, like work and personal? Choose Add account.',
    }),
    size,
  );
  const action = find(accounts, 'guide:action');
  const forward = find(accounts, 'guide:next');
  assert.ok(action.y === forward.y && action.x + action.width < forward.x);
  const done = renderView(
    guide(3, {
      columns: true,
      rows: [
        { label: '↑ ↓', value: 'Move' },
        { label: '1 2 3', value: 'Overview, Sessions, Hosts' },
        { label: 'Esc', value: 'Go back' },
        { label: 'q', value: 'Quit' },
      ],
    }),
    size,
  );
  const paired = text(done)
    .split('\n')
    .some((line) => line.includes('Move') && line.includes('Go back'));
  assert.equal(paired, size.width >= 80);
  if (size.height >= 24) {
    for (const frame of [first, accounts, done]) hugs(frame, size);
    assert.ok(find(accounts, 'guide:next').y < next.y, 'shorter step at ' + size.width);
  }
}
const narrow = renderView(
  guide(2, {
    back: control('guide:back', 'Back'),
    action: control('guide:action', 'Connect a host'),
  }),
  { width: 38, height: 14 },
);
assert.ok(find(narrow, 'guide:action').y < find(narrow, 'guide:next').y);
const hosts = {
  ...data,
  page: 'hosts',
  rows: [{ id: 'local', title: 'fixture · local', subtitle: '2 profiles' }],
  selected: 'local',
  hint: 'Press a to connect another machine over SSH.',
};
for (const size of [
  { width: 80, height: 24 },
  { width: 108, height: 32 },
])
  assert.match(text(renderView(hosts, size)), /Press a to connect another machine over SSH\./);
console.log(
  'PASS Get started guide layout, logo frames, content-fit steps and empty-page hints from 40x14 to 100x30',
);
