import assert from 'node:assert/strict';
import { pages } from '../apps/cli/src/tui/screen.ts';
import { renderView } from '../apps/cli/src/tui/view.ts';

const control = (id, label) => ({ id, label });
const names = ['MacBook', 'coder.forest', 'coder.harbor'];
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
    title: 'coder.harbor',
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
    subtitle: 'Claude · coder.harbor',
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
