import { infoArt, logo } from './brand.ts';
import { formatPercent } from '../usage/display.ts';
import type {
  Control,
  Detail,
  DetailLink,
  DashboardPanel,
  Frame,
  Guide,
  Metric,
  Modal,
  ScreenModel,
  ScreenRow,
  Tone,
  Viewport,
} from './screen.ts';
import { defaultThemes, type ThemePalette } from './theme.ts';
import { Canvas, columns, fit, paint, wrap } from './view-canvas.ts';

type Area = { x: number; y: number; w: number; h: number };
type Drawing = {
  canvas: Canvas;
  model: ScreenModel;
  palette: ThemePalette;
  showMeters: boolean;
  targets: Frame['targets'];
  inspector?: Frame['inspector'];
  roster?: Frame['roster'];
};

const titles = {
  overview: 'Account status',
  sessions: 'Session activity',
  hosts: 'Machines',
};

function tone(p: ThemePalette, value: Tone = 'normal'): string {
  return value === 'normal' ? p.text : p[value];
}

function target(d: Drawing, id: string, area: Area): void {
  if (area.w > 0 && area.h > 0)
    d.targets.push({ id, x: area.x, y: area.y, width: area.w, height: area.h });
}

function button(
  d: Drawing,
  control: Control,
  x: number,
  y: number,
  w: number,
  focus?: boolean,
): void {
  const p = d.palette;
  if (w < 3) return;
  const focused = focus ?? d.model.focus === control.id;
  const hovered = d.model.hover === control.id;
  const bg = focused ? p.selected : hovered ? p.lifted : p.panel;
  d.canvas.fill(x, y, w, 1, paint(p.text, bg, false, focused || hovered));
  d.canvas.text(
    x + 1,
    y,
    w - 2,
    control.label,
    paint(tone(p, control.tone), bg, focused || control.tone === 'accent', focused || hovered),
  );
  target(d, control.id, { x, y, w, h: 1 });
}

function buttonWidth(control: Control): number {
  return columns(control.label) + 2;
}

function buttons(d: Drawing, controls: Control[], area: Area): number {
  let x = area.x;
  let y = area.y;
  for (const control of controls) {
    const w = Math.min(buttonWidth(control), area.w);
    if (x + w > area.x + area.w) {
      x = area.x;
      y += 1;
    }
    if (y >= area.y + area.h) break;
    button(d, control, x, y, w);
    x += w + 1;
  }
  return controls.length ? y - area.y + 1 : 0;
}

function buttonLines(controls: Control[], width: number): number {
  if (width < 3 || !controls.length) return 0;
  let lines = 1;
  let used = 0;
  for (const control of controls) {
    const size = Math.min(width, buttonWidth(control));
    if (used + size > width) {
      lines++;
      used = 0;
    }
    used += size + 1;
  }
  return lines;
}

function progress(d: Drawing): number {
  return Math.max(0, Math.min(1, d.model.animation));
}

function chrome(d: Drawing): number {
  const { canvas: c, model: m, palette: p } = d;
  const navWidth = m.nav.reduce((sum, nav) => sum + buttonWidth(nav), 0);
  const refresh = c.width < 50 ? { ...m.refresh, label: '[r]' } : m.refresh;
  const refreshWidth = buttonWidth(refresh);
  const info = m.info && {
    ...m.info,
    label: (c.width >= 60 ? '(i) ' : '') + m.info.label,
  };
  const infoWidth = info ? buttonWidth(info) : 0;
  const infoX = c.width - infoWidth - 2;
  const settings = m.settings && {
    ...m.settings,
    label: (m.color && c.width >= 48 ? '⚙︎ ' : '') + m.settings.label,
  };
  const settingsWidth = settings ? buttonWidth(settings) : 0;
  const refreshX = infoX - refreshWidth - (infoWidth ? 1 : 0);
  const settingsX = refreshX - (settingsWidth ? settingsWidth + 1 : 0);
  const scopeWidth = Math.min(24, buttonWidth(m.scope), settingsX - 10);
  const scopeX = settingsX - scopeWidth - 1;
  const compact = scopeX - 12 < navWidth;
  const end = compact ? 3 : 2;
  c.fill(0, 0, c.width, end + 1, paint(p.text, p.chrome));
  c.text(2, 1, 7, 'Dojo', paint(p.text, p.chrome, true));
  if (scopeWidth >= 3) button(d, m.scope, scopeX, 1, scopeWidth);
  if (settings) button(d, settings, settingsX, 1, settingsWidth);
  button(d, refresh, refreshX, 1, refreshWidth);
  if (info) button(d, info, infoX, 1, infoWidth);

  c.text(0, end, c.width, '─'.repeat(c.width), paint(p.border, p.chrome));
  let x = compact ? 2 : 11;
  const total = (compact ? c.width - 2 : scopeX - 1) - x;
  for (const nav of m.nav) {
    const width =
      navWidth <= total
        ? buttonWidth(nav)
        : Math.min(buttonWidth(nav), Math.floor(total / Math.max(1, m.nav.length)));
    if (width < 3) break;
    const active = nav.id === 'nav:' + m.page;
    const marked = m.focus === nav.id || m.hover === nav.id;
    const bg = active ? p.selected : marked ? p.lifted : p.chrome;
    c.fill(x, end - 1, width, 1, paint(p.text, bg, false, active || marked));
    c.text(
      x + 1,
      end - 1,
      width - 2,
      nav.label,
      paint(active ? p.accent : p.muted, bg, active, active || marked),
    );
    if (active) c.text(x, end, width, '━'.repeat(width), paint(p.accent, p.chrome));
    target(d, nav.id, { x, y: end - 1, w: width, h: 1 });
    x += width;
  }
  return end + 1;
}

function summary(d: Drawing, area: Area): void {
  const p = d.palette;
  const metrics = d.model.summary.slice(0, Math.max(1, Math.floor(area.w / 16)));
  if (!metrics.length) return;
  const { canvas: c, model: m } = d;
  const width = Math.floor((area.w - metrics.length + 1) / metrics.length);
  for (const [i, metric] of metrics.entries()) {
    const x = area.x + i * (width + 1);
    const w = i === metrics.length - 1 ? area.x + area.w - x : width;
    const active = metric.id && (m.focus === metric.id || m.hover === metric.id);
    const bg = active ? p.selected : metric.id ? p.panel : p.surface;
    c.fill(x, area.y, w, area.h, paint(p.text, bg, false, Boolean(active)));
    const label = paint(active ? p.accent : p.subtle, bg, false, Boolean(active));
    const value = paint(tone(p, metric.tone), bg, true, Boolean(active));
    if (area.h === 2) {
      c.text(x + 2, area.y, w - 4, metric.label, label);
      c.text(x + 2, area.y + 1, w - 4, metric.value, value);
    } else {
      const labelWidth = Math.min(columns(metric.label), Math.floor(w / 2) - 1);
      c.text(x + 1, area.y, labelWidth, metric.label, label);
      c.text(x + labelWidth + 2, area.y, w - labelWidth - 3, metric.value, value);
    }
    if (metric.id) {
      c.text(x + w - 2, area.y, 1, '›', paint(active ? p.accent : p.subtle, bg, true));
      target(d, metric.id, { x, y: area.y, w, h: area.h });
    }
  }
}

function providerTint(p: ThemePalette, tool?: ScreenRow['tool']): string {
  return tool === 'claude' ? p.claude : tool === 'codex' ? p.codex : p.accent;
}

function showBar(
  d: Drawing,
  x: number,
  y: number,
  w: number,
  metric: Metric,
  bg: string,
  accent: string,
): void {
  const p = d.palette;
  if (w < 2 || metric.percent === undefined || !Number.isFinite(metric.percent)) return;
  const ratio = Math.max(0, Math.min(100, metric.percent)) / 100;
  const from = Number.isFinite(metric.fromPercent)
    ? Math.max(0, Math.min(100, metric.fromPercent ?? 0)) / 100
    : 0;
  const filled = (from + (ratio - from) * progress(d)) * w;
  const whole = Math.floor(filled);
  const part = Math.floor((filled - whole) * 8);
  const glyph = part > 0 ? '▏▎▍▌▋▊▉'[part - 1] : '';
  const track = '░'.repeat(w - whole - glyph.length);
  const tint =
    metric.tone && metric.tone !== 'accent'
      ? tone(p, metric.tone)
      : ratio >= 0.85
        ? p.warn
        : accent;
  d.canvas.text(x, y, w, track, paint(p.border, bg), true);
  d.canvas.text(x, y, w, '█'.repeat(whole) + glyph, paint(tint, bg));
}

function rowMetric(
  d: Drawing,
  metric: Metric,
  x: number,
  y: number,
  w: number,
  h: number,
  bg: string,
  accent: string,
): void {
  const p = d.palette;
  const value = metric.percent === undefined ? metric.value : formatPercent(metric.percent);
  const label = metric.label.replace(/ used$/, '');
  if (h === 1) {
    if (w < 13 || metric.percent === undefined) {
      d.canvas.text(x, y, w, label + ' ' + value, paint(tone(p, metric.tone), bg));
    } else {
      d.canvas.text(x, y, 3, label, paint(p.subtle, bg));
      d.canvas.text(x + 3, y, 6, value, paint(tone(p, metric.tone), bg, true), true);
      showBar(d, x + 10, y, w - 10, metric, bg, accent);
    }
    return;
  }
  d.canvas.text(x, y, Math.max(1, w - 6), label, paint(p.subtle, bg));
  d.canvas.text(
    x + Math.max(1, w - 6),
    y,
    Math.min(6, w - 1),
    value,
    paint(tone(p, metric.tone), bg, true),
    true,
  );
  showBar(d, x, y + 1, w, metric, bg, accent);
}

function meterWidth(inner: number, height: number): number {
  return height === 1 && inner >= 60 ? 17 : inner >= 53 ? 13 : 9;
}

function row(d: Drawing, item: ScreenRow, area: Area): void {
  const p = d.palette;
  const { canvas: c, model: m } = d;
  const selected = m.selected === item.id;
  const focused = m.focus === item.id;
  const hovered = m.hover === item.id;
  const bg = selected || focused ? p.selected : hovered ? p.lifted : p.surface;
  const x = area.x + 2;
  const inner = area.w - 4;
  const metrics =
    item.metrics?.filter((metric) => Number.isFinite(metric.percent)).slice(0, 2) ?? [];
  const metricWidth = meterWidth(inner, area.h);
  const metricSpace = d.showMeters && item.metrics && inner >= 36 ? 2 * (metricWidth + 2) : 0;
  const badge = item.badge
    ? inner - metricSpace >= 26
      ? '● ' + item.badge
      : item.badge
    : area.h === 1
      ? item.compactSubtitle
      : undefined;
  const defaultName = item.defaultProfile && item.title === 'main';
  const nameRoom = defaultName
    ? Math.min(14, inner - metricSpace)
    : Math.max(8, Math.min(m.page === 'overview' && item.tool ? 19 : 12, columns(item.title)));
  const badgeLimit = m.page === 'sessions' ? 21 : item.badge?.startsWith('relay ') ? 19 : 15;
  const badgeWidth =
    badge && inner - metricSpace >= 20
      ? Math.max(0, Math.min(columns(badge), inner - metricSpace - nameRoom - 2, badgeLimit))
      : 0;
  const titleWidth = Math.max(1, inner - metricSpace - (badgeWidth ? badgeWidth + 2 : 0));
  if (bg !== p.surface)
    c.fill(area.x + 1, area.y, area.w - 2, area.h, paint(p.text, bg, false, selected));
  const accent = providerTint(p, item.tool);
  if (selected || focused)
    for (let i = 0; i < area.h; i++)
      c.text(area.x + 1, area.y + i, 1, '▌', paint(accent, bg, true, selected));
  const title = defaultName
    ? titleWidth >= 22
      ? 'main · Default profile'
      : titleWidth >= 14
        ? 'main · Default'
        : 'main'
    : item.title;
  c.text(x, area.y, titleWidth, title, paint(p.text, bg, selected || focused, selected));
  if (area.h === 2)
    c.text(
      x,
      area.y + 1,
      Math.max(1, inner - metricSpace),
      item.subtitle,
      paint(p.muted, bg, false, selected),
    );
  if (badgeWidth && badge) {
    const color = !item.badge
      ? p.muted
      : bg !== p.surface && item.tone === 'bad'
        ? p.text
        : tone(p, item.tone);
    c.text(x + titleWidth + 1, area.y, badgeWidth, badge, paint(color, bg), true);
  }
  if (metricSpace && metrics.length) {
    const first = x + inner - metricSpace + 2;
    const width = metrics.length === 1 ? metricSpace - 2 : metricWidth;
    for (const [index, metric] of metrics.entries())
      rowMetric(d, metric, first + index * (metricWidth + 2), area.y, width, area.h, bg, accent);
  }
  target(d, item.id, { x: area.x + 1, y: area.y, w: area.w - 2, h: area.h });
}

function panel(d: Drawing, area: Area): void {
  const p = d.palette;
  const { canvas: c } = d;
  c.fill(area.x, area.y, area.w, area.h, paint(p.text, p.surface));
  const border = paint(p.border, p.surface);
  c.text(area.x, area.y, area.w, '╭' + '─'.repeat(area.w - 2) + '╮', border);
  c.text(area.x, area.y + area.h - 1, area.w, '╰' + '─'.repeat(area.w - 2) + '╯', border);
  for (let y = area.y + 1; y < area.y + area.h - 1; y++) {
    c.text(area.x, y, 1, '│', border);
    c.text(area.x + area.w - 1, y, 1, '│', border);
  }
}

function rows(d: Drawing, area: Area, compact: boolean): Frame['list'] {
  const p = d.palette;
  d.roster = { x: area.x, y: area.y, width: area.w, height: area.h };
  panel(d, area);
  const { canvas: c, model: m } = d;
  const inner = area.w - 4;
  const section =
    m.page === 'hosts' ? 'SSH hosts' : m.page === 'sessions' ? 'Sessions' : 'Accounts';
  c.text(area.x + 2, area.y, inner, ' ' + section + ' ', paint(p.muted, p.surface, true));
  if (inner >= 36 && d.showMeters) {
    const slot = 2 * (meterWidth(inner, compact ? 1 : 2) + 2);
    c.text(
      area.x + inner - slot + 3,
      area.y,
      slot - 2,
      ' Quota used ',
      paint(p.muted, p.surface, true),
    );
  }
  if (!m.rows.length) {
    const lines = wrap(m.empty, inner - 2);
    const y = area.y + Math.max(1, Math.floor((area.h - lines.length) / 2));
    for (const [index, line] of lines.slice(0, Math.max(0, area.h - 2)).entries())
      c.text(area.x + 2, y + index, inner, line, paint(p.muted, p.surface));
    return { start: 0, count: 0 };
  }

  const available = area.h - 2;
  const rowHeight = compact ? 1 : 2;
  const group = (index: number) => m.rows[index]?.tool;
  const startFor = (index: number) => {
    let used = rowHeight + Number(Boolean(group(index)));
    while (index > 0) {
      const previous = group(index - 1);
      const extra = rowHeight + Number(Boolean(previous && previous !== group(index)));
      if (used + extra > available) break;
      used += extra;
      index--;
    }
    return index;
  };
  const last = startFor(m.rows.length - 1);
  let start = Math.max(0, Math.min(last, m.scroll));
  const selected = m.rows.findIndex((item) => item.id === m.selected);
  if (selected >= 0) {
    // Group headings consume slots. Keep the selected record in the actual drawable window.
    start = Math.min(last, selected, Math.max(start, startFor(selected)));
  }
  let y = area.y + 1;
  let count = 0;
  let previous: ScreenRow['tool'];
  for (const item of m.rows.slice(start)) {
    const header = item.tool && item.tool !== previous;
    if (y + rowHeight + Number(Boolean(header)) >= area.y + area.h) break;
    if (header) {
      const label = item.tool === 'claude' ? 'CLAUDE' : 'CODEX';
      const barWidth = Math.max(0, inner - label.length - 2);
      c.text(
        area.x + 2,
        y,
        label.length,
        label,
        paint(providerTint(p, item.tool), p.surface, true),
      );
      c.text(
        area.x + label.length + 4,
        y++,
        barWidth,
        '─'.repeat(barWidth),
        paint(p.border, p.surface),
      );
    }
    row(d, item, { x: area.x, y, w: area.w, h: rowHeight });
    previous = item.tool;
    count++;
    y += rowHeight;
  }
  if (!count) {
    c.text(area.x + 2, area.y + 1, inner, 'Resize to show rows.', paint(p.muted, p.surface));
  } else if (start > 0 || start + count < m.rows.length) {
    const label = ' ' + (start + 1) + '–' + (start + count) + ' of ' + m.rows.length + ' ';
    c.text(area.x + 2, area.y + area.h - 1, inner, label, paint(p.muted, p.surface), true);
  } else if (m.hint && y + 1 < area.y + area.h - 1) {
    c.text(area.x + 2, y + 1, inner, m.hint, paint(p.muted, p.surface));
  }
  return { start, count };
}

function detailLink(d: Drawing, entry: DetailLink, area: Area): void {
  const { canvas: c, model: m, palette: p } = d;
  const { x, y, w, h } = area;
  const manage = w < 44 ? { ...entry.profile, label: 'Manage' } : entry.profile;
  const manageWidth = buttonWidth(manage);
  const labelWidth = w - manageWidth - 1;
  const label = entry.link?.label ?? entry.label ?? '';
  const linkActive = !!entry.link && (m.focus === entry.link.id || m.hover === entry.link.id);
  const bg = linkActive ? p.lifted : p.surface;
  if (linkActive) c.fill(x, y, labelWidth, 1, paint(p.text, bg));
  c.text(
    x,
    y,
    labelWidth - (entry.link ? 2 : 0),
    label,
    paint(entry.link ? p.accent : p.text, bg, linkActive, linkActive),
  );
  if (entry.link) {
    c.text(x + labelWidth - 1, y, 1, '›', paint(p.accent, bg, linkActive, linkActive));
    target(d, entry.link.id, { x, y, w: labelWidth, h: 1 });
  }
  button(d, manage, x + w - manageWidth, y, manageWidth);
  if (h > 1 && entry.subtitle)
    c.text(x, y + 1, w, entry.subtitle, paint(tone(p, entry.tone ?? 'muted'), p.surface));
}

function detail(
  d: Drawing,
  data: Detail,
  area: Area,
  compact: boolean,
  drawer = false,
  bordered = true,
): void {
  const p = d.palette;
  const { canvas: c, model: m } = d;
  const accent = providerTint(p, m.rows.find((item) => item.id === m.selected)?.tool);
  if (bordered) panel(d, area);
  const x = area.x + 2;
  const w = area.w - 4;
  const titleY = area.y + 1;
  if (bordered)
    c.text(
      x,
      area.y,
      w,
      drawer ? ' ' + data.title + ' ' : ' Details ',
      paint(p.muted, p.surface, true),
    );
  if (!drawer) c.text(x, titleY, w, data.title, paint(p.text, p.surface, true));
  let y = titleY + Number(!drawer);
  if (data.subtitle && y < area.y + area.h - 2) {
    c.text(x, y++, w, data.subtitle, paint(p.muted, p.surface));
  }
  if (!compact) y++;
  const fieldSpace = data.fields.length || data.links?.rows.length ? 7 : 4;
  const controlRows = Math.min(buttonLines(data.actions, w), Math.max(0, area.h - fieldSpace));
  const actionY = area.y + area.h - 1 - controlRows;
  const labelWidth = Math.min(13, Math.floor(w * 0.36));
  const fields = data.fields.map((field) => {
    const percentage = field.percent === undefined ? '' : formatPercent(field.percent);
    const value =
      percentage && !field.value.includes(percentage)
        ? percentage + (field.value ? ' · ' + field.value : '')
        : field.value;
    const bar = !!percentage && !compact;
    const caption = field.value && field.value !== percentage ? field.value : '';
    const label = columns(field.label);
    const room = w - columns(value) - 2;
    const keyWidth = room >= label ? Math.min(room, Math.max(labelWidth, label)) : labelWidth;
    const wrapped =
      label > keyWidth || room < keyWidth || (drawer && field.id)
        ? wrap(value, w).slice(0, drawer ? Math.max(2, area.h - 7) : 2)
        : [];
    const size = bar ? 2 + Number(Boolean(caption)) : 1 + wrapped.length;
    return {
      kind: 'metric' as const,
      field,
      value,
      percentage,
      caption,
      bar,
      wrapped,
      keyWidth,
      size,
    };
  });
  const items = data.links?.rows.length
    ? [
        { kind: 'heading' as const, label: data.links.title, size: 1 },
        ...data.links.rows.map((entry) => ({
          kind: 'link' as const,
          entry,
          size: entry.subtitle ? 2 : 1,
        })),
        ...fields,
      ]
    : fields;
  const available = Math.max(0, actionY - y);
  let last = Math.max(0, items.length - 1);
  let tail = items[last]?.size ?? 0;
  while (last > 0 && tail + items[last - 1].size <= available) tail += items[--last].size;
  const start = Math.min(last, Math.max(0, m.detailScroll));
  let count = 0;
  for (const item of items.slice(start)) {
    const left = actionY - y;
    if (left <= 0 || (count > 0 && item.size > left)) break;
    if (item.kind === 'heading') {
      if (left < 2 && count > 0) break;
      c.text(x, y++, w, item.label, paint(p.text, p.surface, true));
      count++;
      continue;
    }
    if (item.kind === 'link') {
      const height = Math.min(left, item.size);
      detailLink(d, item.entry, { x, y, w, h: height });
      y += height;
      count++;
      continue;
    }
    const { field, value, percentage, caption, bar, wrapped, keyWidth } = item;
    const startY = y;
    const active = field.id && (field.id === m.focus || field.id === m.hover);
    const bg = active ? p.lifted : p.surface;
    if (active) c.fill(x, y, w, Math.min(left, item.size), paint(p.text, bg));
    if (bar && left > 1) {
      c.text(x, y, Math.floor(w / 2), field.label, paint(p.muted, p.surface));
      c.text(
        x + Math.floor(w / 2),
        y++,
        Math.ceil(w / 2),
        percentage,
        paint(tone(p, field.tone), p.surface, true),
        true,
      );
      showBar(d, x, y++, w, field, p.surface, accent);
      if (caption && y < actionY) c.text(x, y++, w, caption, paint(p.subtle, p.surface));
    } else if (wrapped.length && left > 1) {
      c.text(x, y++, w, field.label, paint(p.subtle, bg, !!active));
      for (const line of wrapped.slice(0, actionY - y))
        c.text(x, y++, w, line, paint(tone(p, field.tone), bg));
    } else {
      c.text(x, y, keyWidth, field.label, paint(p.subtle, p.surface));
      c.text(x + keyWidth + 2, y++, w - keyWidth - 2, value, paint(tone(p, field.tone), p.surface));
    }
    if (field.id) target(d, field.id, { x, y: startY, w, h: y - startY });
    count++;
  }
  if (controlRows) buttons(d, data.actions, { x, y: actionY, w, h: controlRows });
  d.inspector = {
    x: area.x,
    y: area.y,
    width: area.w,
    height: area.h,
    start,
    count,
    total: items.length,
  };
  const scroll: Control[] = [];
  if (start > 0) scroll.push({ id: 'detail:up', label: '↑ Earlier' });
  if (start + count < items.length && available)
    scroll.push({ id: 'detail:down', label: '↓ More' });
  if (scroll.length) buttons(d, scroll, { x, y: area.y + area.h - 1, w, h: 1 });
}

function optionList(d: Drawing, data: Modal, options: Control[]): void {
  const p = d.palette;
  const { canvas: c, model: m } = d;
  const w = Math.min(62, c.width - 4);
  const x = Math.floor((c.width - w) / 2);
  const inner = w - 6;
  const description = data.description ? wrap(data.description, inner).slice(0, 2) : [];
  const actionRows = Math.min(2, buttonLines(data.actions, inner));
  const sampleRows = data.themePreview ? 2 : 0;
  const count = Math.min(
    options.length,
    Math.max(1, c.height - 8 - description.length - actionRows - sampleRows),
  );
  const selected = Math.max(
    0,
    options.findIndex((option) => option.id === m.focus),
  );
  const start = Math.max(0, Math.min(options.length - count, selected - Math.floor(count / 2)));
  const height = 4 + description.length + count + actionRows + sampleRows;
  const y = Math.floor((c.height - height) / 2);
  if (!data.themePreview) c.fill(0, 0, c.width, c.height - 2, paint(p.subtle, p.chrome));
  panel(d, { x, y, w, h: height });
  c.text(x + 2, y, w - 4, ' ' + data.title + ' ', paint(p.accent, p.surface, true));
  let line = y + 2;
  for (const item of description) c.text(x + 3, line++, inner, item, paint(p.muted, p.surface));
  if (data.themePreview) {
    c.text(x + 3, line, 7, 'Text', paint(p.text, p.surface, true));
    c.text(x + 11, line, 9, ' Focus ', paint(p.accent, p.selected, true, true));
    c.text(x + 21, line, 8, 'Warning', paint(p.warn, p.surface, true));
    line += sampleRows;
  }
  const previewed = options.some((option) => option.id === m.hover) ? m.hover : m.focus;
  for (const option of options.slice(start, start + count))
    button(
      d,
      option,
      x + 3,
      line++,
      inner,
      data.themePreview ? option.id === previewed : undefined,
    );
  if (options.length > count)
    c.text(
      x + 3,
      line,
      inner,
      start + 1 + '–' + (start + count) + ' of ' + options.length,
      paint(p.subtle, p.surface),
      true,
    );
  buttons(d, data.actions, { x: x + 3, y: y + height - 1 - actionRows, w: inner, h: actionRows });
}

function modal(d: Drawing, data: Modal): void {
  const p = d.palette;
  d.targets.length = 0;
  d.inspector = undefined;
  d.roster = undefined;
  if (data.options?.length) {
    optionList(d, data, data.options);
    return;
  }
  const { canvas: c, model: m } = d;
  const w = Math.min(62, c.width - 4);
  const x = Math.floor((c.width - w) / 2);
  const inner = w - 6;
  const actionRows = Math.min(2, buttonLines(data.actions, inner));
  const fieldHeight = c.height >= 24 ? 2 : 1;
  const codeRows = data.deviceCode ? 2 : 0;
  const controls =
    5 + data.fields.length * fieldHeight + actionRows + codeRows + Number(Boolean(data.error));
  const description = data.description
    ? wrap(data.description, inner).slice(0, Math.min(5, Math.max(0, c.height - 4 - controls)))
    : [];
  const height = Math.min(c.height - 4, controls + description.length);
  const y = Math.floor((c.height - height) / 2);
  c.fill(0, 0, c.width, c.height - 2, paint(p.subtle, p.chrome));
  panel(d, { x, y, w, h: height });
  c.text(x + 2, y, w - 4, ' ' + data.title + ' ', paint(p.accent, p.surface, true));
  let line = y + 2;
  const end = y + height - 2 - actionRows;
  for (const item of description) {
    if (line >= end) break;
    c.text(x + 3, line++, inner, item, paint(p.muted, p.surface));
  }
  if (data.deviceCode && line < end) {
    c.fill(x + 3, line, inner, 1, paint(p.text, p.panel));
    c.text(x + 4, line, 11, 'Device code', paint(p.muted, p.panel));
    c.text(x + 17, line++, inner - 15, data.deviceCode, paint(p.accent, p.panel, true));
    if (line < end) line++;
  }
  for (const field of data.fields) {
    if (line + fieldHeight > end) break;
    const focused = m.focus === field.id;
    const bg = focused || m.hover === field.id ? p.selected : p.inset;
    const vx = fieldHeight === 2 ? x + 3 : x + 3 + Math.min(12, Math.floor(inner / 3));
    const wv = x + w - 3 - vx;
    c.text(x + 3, line, vx - (x + 3) || inner, field.label, paint(p.muted, p.surface));
    if (fieldHeight === 2) line++;
    c.fill(vx, line, wv, 1, paint(p.text, bg, false, focused));
    const input = field.secret ? '•'.repeat(Array.from(field.value).length) : field.value;
    const value = input || field.placeholder || '';
    const characters = Array.from(input);
    const cursor = field.cursor ?? characters.length;
    const tail = Math.max(1, wv - 4);
    let start = cursor;
    while (start > 0 && columns(characters.slice(start - 1, cursor).join('')) < tail) start--;
    const visible =
      focused && field.kind === 'text' && input
        ? fit(characters.slice(start).join(''), tail)
        : fit(value, tail);
    const padding = focused && field.kind === 'text' && !input ? 2 : 1;
    c.text(
      vx + padding,
      line,
      wv - padding - 1,
      visible,
      paint(input ? p.text : p.subtle, bg, focused, focused),
    );
    if (field.kind === 'choice')
      c.text(vx + wv - 2, line, 1, '▾', paint(p.accent, bg, true, focused));
    else if (focused) {
      const caret = Math.min(wv - 2, 1 + columns(characters.slice(start, cursor).join('')));
      c.text(vx + caret, line, 1, '▏', paint(p.accent, bg, true, focused));
    }
    target(d, field.id, { x: vx, y: line++, w: wv, h: 1 });
  }
  if (data.error) c.text(x + 3, end, inner, data.error, paint(p.bad, p.surface, true));
  buttons(d, data.actions, { x: x + 3, y: y + height - 1 - actionRows, w: inner, h: actionRows });
}

function detailPage(d: Drawing, data: Detail, y: number, gutter: number, width: number): void {
  const p = d.palette;
  const { canvas: c, model: m } = d;
  d.targets.length = 0;
  c.fill(0, 0, c.width, c.height - 2, paint(p.text, p.canvas));
  const backWidth = buttonWidth(m.back);
  button(d, m.back, gutter, 1, backWidth);
  c.text(
    gutter + backWidth + 2,
    1,
    width - backWidth - 2,
    titles[m.page],
    paint(p.subtle, p.canvas),
  );
  const area = { x: gutter, y, w: width, h: c.height - y - 3 };
  detail(d, data, area, c.height < 21);
}

function brandedArt(d: Drawing, lines: readonly string[], x: number, y: number): void {
  const { canvas: c, palette: p } = d;
  const [wire, ink, disc] =
    p === defaultThemes.selected.palette
      ? infoArt.colors.map((value) => value.replace(/^#/, ''))
      : [p.border, p.text, p.bad];
  for (const [row, line] of lines.entries())
    for (const [column, glyph] of [...line].entries()) {
      if (glyph === ' ') continue;
      c.text(
        x + column,
        y + row,
        1,
        glyph,
        paint(glyph === '@' || glyph === 'o' ? disc : glyph === '.' ? wire : ink, p.surface),
      );
    }
}

function logoRow(d: Drawing, frame: number, row: number, x: number, y: number, w: number): void {
  const { canvas: c, palette: p } = d;
  const both = logo.width * 2 + logo.gap;
  const scene = w >= both;
  const start = x + Math.floor((w - (scene ? both : logo.width)) / 2);
  c.text(start, y, logo.width, logo.wordmark[row], paint(p.text, p.surface, true));
  const line = scene ? logo.scene(frame)[row] : undefined;
  for (const [column, glyph] of [...(line ?? '')].entries()) {
    if (glyph === ' ') continue;
    const badge = /[cx]/i.test(glyph);
    const tint = !badge ? p.border : /c/i.test(glyph) ? p.claude : p.codex;
    const shown = !badge ? glyph : glyph === glyph.toLowerCase() ? '•' : '●';
    c.text(start + both - logo.width + column, y, 1, shown, paint(tint, p.surface, badge));
  }
}

function guide(d: Drawing, title: string, data: Guide, space: Area): void {
  const { canvas: c, palette: p } = d;
  const inner = space.w - 6;
  const x = space.x + 3;
  const width = (control: Control) => Math.min(buttonWidth(control), inner);
  const [back, next] = [width(data.back), width(data.next)];
  const action = data.action && width(data.action);
  const shared = !action || back + action + next + 2 <= inner;

  type Block = { lines: ((y: number) => void)[] };
  const paragraph = (value: string, color: string): Block => ({
    lines: wrap(value, inner).map(
      (line) => (y) => c.text(x, y, inner, line, paint(color, p.surface)),
    ),
  });
  const labels = Math.min(12, Math.max(0, ...data.rows.map((row) => columns(row.label))));
  const cell = (row: Metric, cx: number, w: number, y: number, value = row.value, label = true) => {
    if (label) c.text(cx, y, labels, row.label, paint(p.subtle, p.surface, true));
    c.text(cx + labels + 2, y, w - labels - 2, value, paint(tone(p, row.tone), p.surface));
  };
  const half = Math.floor((inner - 4) / 2);
  const pairs = data.columns && data.rows.every((row) => labels + 2 + columns(row.value) <= half);
  const depth = Math.ceil(data.rows.length / 2);
  const rows: Block = {
    lines: pairs
      ? data.rows.slice(0, depth).map((row, index) => (y) => {
          cell(row, x, half, y);
          const right = data.rows[index + depth];
          if (right) cell(right, x + half + 4, half, y);
        })
      : data.rows.flatMap((row) =>
          wrap(row.value, inner - labels - 2).map(
            (value, index) => (y: number) => cell(row, x, inner, y, value, !index),
          ),
        ),
  };
  const frame = data.logo;
  const art: Block = {
    lines:
      frame !== undefined && inner >= logo.width
        ? logo.wordmark.map((_, row) => (y: number) => logoRow(d, frame, row, x, y, inner))
        : [],
  };
  const note = paragraph(data.note ?? '', p.muted);
  let blocks = [art, paragraph(data.intro, p.text), rows, note].filter(
    (block) => block.lines.length,
  );
  const drop = (block: Block) => {
    blocks = blocks.filter((item) => item !== block);
  };
  // Each step is as tall as its content, centered in the space the drawer leaves.
  // Small terminals lose the logo, then spacing, then the closing note, then clip from the end.
  const chrome = 3 + Number(!shared);
  const most = space.h - chrome;
  const lines = () => blocks.reduce((sum, block) => sum + block.lines.length, 0);
  if (lines() + blocks.length + 1 > most) drop(art);
  if (lines() > most) drop(note);
  const room = Math.min(most, lines() + blocks.length + 1);
  const area = { ...space, y: space.y + Math.floor((most - room) / 2), h: room + chrome };
  panel(d, area);
  const step = ' ' + (data.step + 1) + ' of ' + data.total + ' ';
  const titleWidth = inner - columns(step) - 1;
  c.text(x, area.y, titleWidth, ' ' + title + ' ', paint(p.accent, p.surface, true));
  c.text(x, area.y, inner, step, paint(p.muted, p.surface), true);

  // Back stays bottom left and Next bottom right on every step.
  const nav = area.y + area.h - 2;
  button(d, data.back, x, nav, Math.min(back, inner - next - 1));
  button(d, data.next, x + inner - next, nav, next);
  if (data.action && action)
    button(
      d,
      data.action,
      shared ? x + inner - next - action - 1 : x,
      nav - Number(!shared),
      action,
    );
  const bottom = nav - Number(!shared);
  const spare = room - lines();
  const padded = spare >= blocks.length + 1;
  let gaps = padded ? blocks.length - 1 : spare;
  let y = area.y + 1 + Number(padded);
  for (const [index, block] of blocks.entries()) {
    if (index && gaps-- > 0) y++;
    for (const draw of block.lines) if (y < bottom) draw(y++);
  }
  if (spare < 0) {
    const label = ' Enlarge to see all ';
    c.text(x, area.y + area.h - 1, inner, label, paint(p.muted, p.surface), true);
  }
}

function drawer(d: Drawing, data: DashboardPanel): void {
  const { canvas: c, palette: p } = d;
  d.targets.length = 0;
  d.inspector = undefined;
  d.roster = undefined;
  c.fill(0, 2, c.width, c.height - 4, paint(p.text, p.canvas));
  const wide = data.kind === 'problems' || data.kind === 'projects';
  const w = Math.min(c.width - 4, data.guide ? 76 : wide ? 90 : 84);
  const qr = data.code?.qr === true;
  if (qr) c.fill(0, 1, c.width, 1, paint(p.text, p.canvas));
  const info = data.kind === 'info';
  const available = c.height - (qr ? 4 : 6);
  const h = info ? Math.min(available, 19) : available;
  const area = {
    x: Math.floor((c.width - w) / 2),
    y: qr ? 1 : info ? Math.max(2, Math.floor((c.height - 2 - h) / 2)) : 2,
    w,
    h,
  };
  if (data.kind === 'problems' || data.kind === 'projects') {
    detail(d, data, area, true, true);
    return;
  }
  if (data.guide) {
    guide(d, data.title, data.guide, area);
    return;
  }
  if (data.kind === 'info') {
    if (data.art && w >= 67 && area.h >= infoArt.height + 3) {
      panel(d, area);
      c.text(area.x + 3, area.y, area.w - 6, ' About Dojo ', paint(p.accent, p.surface, true));
      brandedArt(d, data.art, area.x + 3, area.y + Math.floor((area.h - infoArt.height) / 2));
      detail(
        d,
        data,
        { x: area.x + 31, y: area.y + 1, w: area.w - 32, h: area.h - 2 },
        true,
        true,
        false,
      );
    } else detail(d, data, area, true, true);
    return;
  }
  panel(d, area);
  const inner = w - 6;
  const x = area.x + 3;
  const actions = Math.min(2, buttonLines(data.actions, inner));
  const actionY = area.y + area.h - 1 - actions;
  let y = area.y + 1;
  c.text(x, area.y, inner, ' ' + data.title + ' ', paint(p.accent, p.surface, true));
  if (qr && data.code) {
    const lines = data.code.display.split('\n');
    const qrWidth = Math.max(...lines.map(columns));
    if (d.model.color && lines.length <= actionY - y && qrWidth + 22 < inner) {
      const ink = paint('000000', 'ffffff');
      c.fill(x, y, qrWidth, lines.length, ink);
      for (const [row, line] of lines.entries()) c.text(x, y + row, qrWidth, line, ink);
      const side = inner - qrWidth - 3;
      const captions = [data.subtitle, data.description].flatMap((value) =>
        value ? wrap(value, side) : [],
      );
      for (const line of captions.slice(0, actionY - y))
        c.text(x + qrWidth + 3, y++, side, line, paint(p.text, p.surface));
    } else {
      c.text(x, y, inner, 'Resize or use a desktop code.', paint(p.warn, p.surface));
    }
    buttons(d, data.actions, { x, y: actionY, w: inner, h: actions });
    return;
  }

  if (data.subtitle) c.text(x, y++, inner, data.subtitle, paint(p.muted, p.surface));
  if (data.description)
    for (const line of wrap(data.description, inner).slice(0, Math.max(0, actionY - y)))
      c.text(x, y++, inner, line, paint(p.text, p.surface));
  if (data.code) {
    const lines = data.code.display.split('\n');
    const fits = lines.length <= actionY - y && lines.every((line) => columns(line) <= inner);
    if (fits) for (const line of lines) c.text(x, y++, inner, line, paint(p.text, p.surface, true));
    else
      c.text(
        x,
        Math.min(y, actionY - 1),
        inner,
        'Resize the terminal to see the full code.',
        paint(p.warn, p.surface),
      );
  }
  for (const field of data.fields)
    for (const line of wrap(field.value, inner).slice(0, Math.max(0, actionY - y)))
      c.text(x, y++, inner, line, paint(tone(p, field.tone), p.surface));
  buttons(d, data.actions, { x, y: actionY, w: inner, h: actions });
}

function footer(d: Drawing, compactDetail: boolean): void {
  const { palette: p, canvas: c, model: m } = d;
  const y = c.height - 2;
  c.fill(0, y, c.width, 2, paint(p.text, p.chrome));
  c.text(0, y, c.width, '─'.repeat(c.width), paint(p.border, p.chrome));
  const signIn = Boolean(m.modal?.deviceCode || m.modal?.fields.some((field) => field.secret));
  const hints = m.panel
    ? m.panel.kind === 'problems' || m.panel.kind === 'projects'
      ? '[↑/↓] Scroll   [Tab] Focus   [Enter] Open   [Esc] Back'
      : m.panel.guide
        ? '[←/→] Back / Next   [Esc] Close   [Tab] Focus   [Enter] Select'
        : '[Tab] Focus   [Enter] Select   [Esc] Back'
    : m.modal?.options?.length
      ? m.modal.themePreview
        ? '[↑/↓] Preview   [Enter] Save   [Esc] Back'
        : '[↑/↓] Browse   [Enter] Select   [Esc] Back'
      : m.modal
        ? signIn
          ? '[Tab] Focus   [Enter] Select   [Esc] Cancel'
          : m.modal.fields.some((field) => field.kind === 'choice')
            ? '[↑/↓] Fields   [←/→] Value   [Enter] Choose / apply   [Esc] Back'
            : '[Tab] Focus   [Enter] Apply   [Esc] Back'
        : compactDetail
          ? '[Tab] Focus   [Enter] Open   [Esc] Back'
          : '[Tab] Focus   [s] Settings   [i] Info   [q] Quit';
  let start = 2;
  if (!m.modal && !m.panel && m.problems) {
    const label = c.width >= 64 ? '[p] ' + m.problems.label : m.problems.label;
    const control = { ...m.problems, label };
    const width = c.width >= 64 ? 18 : 14;
    button(d, control, start, y + 1, width);
    start += width + 2;
  }
  const room = c.width - start - 4;
  const show = hints.split(/ {3}/).reduce((shown, hint) => {
    const next = shown ? shown + '   ' + hint : hint;
    return columns(next) <= room ? next : shown;
  }, '');
  c.text(start, y + 1, room, show, paint(p.subtle, p.chrome));
  if (m.activity !== undefined) {
    const spinner = ['|', '/', '-', '\\'];
    c.text(
      c.width - 2,
      y + 1,
      1,
      m.activity < 0 ? '*' : spinner[m.activity % spinner.length],
      paint(p.accent, p.chrome, true),
    );
  }
  if (!signIn) {
    const status = !m.panel || m.panel.kind === 'projects' || m.panel.guide ? m.notice : undefined;
    if (status)
      c.text(2, y - 1, c.width - 4, status.text, paint(tone(p, status.tone), p.canvas), true);
    if (m.progress && m.activity !== undefined) {
      const room = Math.min(20, c.width - 4);
      c.text(c.width - room - 2, y - 1, room, m.progress, paint(p.accent, p.canvas), true);
    }
  }
}

export function renderView(model: ScreenModel, size: Viewport): Frame {
  const width = Math.max(0, Math.floor(size.width));
  const height = Math.max(0, Math.floor(size.height));
  const p = model.palette ?? defaultThemes.selected.palette;
  const canvas = new Canvas(width, height, model.color, p);
  const d: Drawing = {
    canvas,
    model,
    palette: p,
    targets: [],
    showMeters: model.rows.some((row) => row.metrics?.some((m) => Number.isFinite(m.percent))),
  };
  let list = { start: 0, count: 0 };
  const compact = width < 94 || height < 25;
  if (width < 38 || height < 14) {
    canvas.text(1, 1, width - 2, 'Dojo', paint(p.text, p.canvas, true));
    canvas.text(1, 3, width - 2, 'Resize to use the dashboard.', paint(p.muted, p.canvas));
    canvas.text(1, height - 1, width - 2, '[Ctrl+C] Quit', paint(p.subtle, p.canvas));
    return { lines: canvas.lines(), targets: [], list, compact };
  }

  const wide = !compact;
  const gutter = wide ? 3 : 2;
  const body = width - gutter * 2;
  if ((model.fullDetail || (compact && model.detailOpen)) && model.detail) {
    detailPage(d, model.detail, 3, gutter, body);
    if (model.info) {
      const info = {
        ...model.info,
        label: (width >= 60 ? '(i) ' : '') + model.info.label,
      };
      button(d, info, width - gutter - buttonWidth(info), 1, buttonWidth(info));
    }
    if (model.panel) drawer(d, model.panel);
    else if (model.modal) modal(d, model.modal);
    footer(d, true);
    return {
      lines: canvas.lines(),
      targets: d.targets,
      list,
      compact,
      inspector: d.inspector,
      roster: d.roster,
    };
  }
  let y = chrome(d) + 1;
  const actionWidth = Math.min(
    Math.floor(body * 0.58),
    model.actions.reduce((total, c) => total + buttonWidth(c) + 1, 0),
  );
  const actionsHeight = Math.min(2, buttonLines(model.actions, actionWidth));
  canvas.text(gutter, y, body - actionWidth, titles[model.page], paint(p.text, p.canvas, true));
  if (actionsHeight)
    buttons(d, model.actions, {
      x: width - gutter - actionWidth,
      y,
      w: actionWidth,
      h: actionsHeight,
    });
  y += Math.max(1, actionsHeight) + 1;
  if (height >= 19) {
    const h = height >= 22 ? 2 : 1;
    summary(d, { x: gutter, y, w: body, h });
    y += h + 1;
  }

  const usable = height - y - 3;
  if (usable >= 3) {
    if (wide) {
      const left = Math.floor(body * 0.62);
      list = rows(d, { x: gutter, y, w: left, h: usable }, false);
      if (model.detail)
        detail(d, model.detail, { x: gutter + left + 2, y, w: body - left - 2, h: usable }, false);
    } else {
      list = rows(d, { x: gutter, y, w: body, h: usable }, compact);
    }
  }
  if (model.panel) drawer(d, model.panel);
  else if (model.modal) modal(d, model.modal);
  footer(d, false);
  d.targets.sort((a, b) => a.y - b.y || a.x - b.x);
  return {
    lines: canvas.lines(),
    targets: d.targets,
    list,
    compact,
    inspector: d.inspector,
    roster: d.roster,
  };
}
