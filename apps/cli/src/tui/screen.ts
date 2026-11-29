import type { ThemePalette } from './theme.ts';
export type Page = 'overview' | 'sessions' | 'hosts';
export const pages: Page[] = ['overview', 'sessions', 'hosts'];
export type Tone = 'normal' | 'muted' | 'good' | 'warn' | 'bad' | 'accent';
export interface Control {
  id: string;
  label: string;
  hint?: string;
  tone?: Tone;
}
export interface Metric {
  id?: string;
  label: string;
  value: string;
  tone?: Tone;
  percent?: number;
  fromPercent?: number;
}
export interface ScreenRow {
  id: string;
  title: string;
  defaultProfile?: boolean;
  subtitle: string;
  compactSubtitle?: string;
  badge?: string;
  tone?: Tone;
  tool?: 'claude' | 'codex';
  metrics?: Metric[];
}
export interface DetailLink {
  link?: Control;
  label?: string;
  profile: Control;
  subtitle: string;
  tone?: Tone;
}
export interface Detail {
  title: string;
  subtitle?: string;
  fields: Metric[];
  links?: { title: string; rows: DetailLink[] };
  actions: Control[];
}
export interface FormField {
  secret?: boolean;
  id: string;
  label: string;
  value: string;
  kind: 'text' | 'choice';
  placeholder?: string;
  cursor?: number;
}
export interface Modal {
  deviceCode?: string;
  themePreview?: boolean;
  options?: Control[];
  title: string;
  description?: string;
  fields: FormField[];
  actions: Control[];
  error?: string;
}
export interface DashboardPanel extends Detail {
  kind: 'problems' | 'info' | 'welcome' | 'pairing' | 'projects';
  description?: string;
  art?: readonly string[];
  welcomeStep?: number;
  code?: { display: string; expiresAt: number; qr?: boolean };
}
export interface ScreenModel {
  settings?: Control;
  info?: Control;
  problems?: Control;
  panel?: DashboardPanel;
  activity?: number;
  progress?: string;
  palette?: ThemePalette;
  page: Page;
  nav: Control[];
  scope: Control;
  refresh: Control;
  back: Control;
  detailOpen: boolean;
  fullDetail?: boolean;
  detailScroll: number;
  summary: Metric[];
  actions: Control[];
  rows: ScreenRow[];
  selected?: string;
  detail?: Detail;
  empty: string;
  modal?: Modal;
  focus?: string;
  hover?: string;
  notice?: { text: string; tone: Tone };
  busy: boolean;
  scroll: number;
  animation: number;
  color: boolean;
}
export interface Viewport {
  width: number;
  height: number;
}
export interface Target {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface Frame {
  roster?: { x: number; y: number; width: number; height: number };
  compact: boolean;
  inspector?: {
    x: number;
    y: number;
    width: number;
    height: number;
    start: number;
    count: number;
    total: number;
  };
  lines: string[];
  targets: Target[];
  list: { start: number; count: number };
}
