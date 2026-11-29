import { editConfig, readConfigState } from '../accounts/config.ts';
import type { Context } from '../core/context.ts';

const dark = {
  canvas: '101722',
  chrome: '0b111b',
  surface: '151f2e',
  panel: '182434',
  lifted: '25354c',
  selected: '253c5a',
  inset: '111b29',
  border: '30445f',
  text: 'edf4ff',
  muted: 'a6b8cf',
  subtle: '9baec8',
  accent: 'a7c5ff',
  good: '8be2be',
  warn: 'f0cb91',
  bad: 'ff9fae',
  claude: 'f4b795',
  codex: '83dfd3',
};

export type ThemePalette = typeof dark;
export interface ThemeOption {
  id: string;
  label: string;
  palette: ThemePalette;
}
export interface ThemeSettings {
  selected: ThemeOption;
  options: ThemeOption[];
  reducedMotion: boolean;
  welcomeSeen?: boolean;
  welcomePending?: boolean;
  configExists?: boolean;
  warning?: string;
}

const light: ThemePalette = {
  canvas: 'f3f0ea',
  chrome: 'e9e4db',
  surface: 'fffcf7',
  panel: 'f4eee5',
  lifted: 'ebe5dc',
  selected: 'dbe6f6',
  inset: 'f2ece4',
  border: 'a69b8e',
  text: '242b38',
  muted: '465168',
  subtle: '525d6d',
  accent: '28518c',
  good: '135b46',
  warn: '78420c',
  bad: '9f2c43',
  claude: '983f24',
  codex: '146358',
};

const contrast: ThemePalette = {
  canvas: '080b11',
  chrome: '05070b',
  surface: '0d131b',
  panel: '121d29',
  lifted: '203149',
  selected: '254869',
  inset: '070c12',
  border: '8ca4c2',
  text: 'ffffff',
  muted: 'e4edff',
  subtle: 'c4d5ef',
  accent: 'c2e2ff',
  good: 'a2f4c8',
  warn: 'ffe09a',
  bad: 'ffbbc8',
  claude: 'ffd3b2',
  codex: 'a1f5ed',
};

// Monokai Pro (CE) color values are MIT licensed. See LICENSE and CONTRIBUTING.md.
const monokai: ThemePalette = {
  canvas: '2d2a2e',
  chrome: '221f22',
  surface: '302d31',
  panel: '403e41',
  lifted: '454245',
  selected: '4c494c',
  inset: '221f22',
  border: '727072',
  text: 'fcfcfa',
  muted: 'c1c0c0',
  subtle: 'adaaad',
  accent: 'ffd866',
  good: 'a9dc76',
  warn: 'ffd866',
  bad: 'ff6188',
  claude: 'fc9867',
  codex: '78dce8',
};

const builtins: ThemeOption[] = [
  { id: 'monokai-pro:ce', label: 'Monokai Pro (Community)', palette: monokai },
  { id: 'dark', label: 'Dark', palette: dark },
  { id: 'light', label: 'Light', palette: light },
  { id: 'high-contrast', label: 'High contrast', palette: contrast },
];
export const defaultThemes: ThemeSettings = {
  selected: builtins[0],
  options: builtins,
  reducedMotion: false,
};

function table(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === null || prototype === Object.prototype) return value as Record<string, unknown>;
}

function themeName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value);
}

function customTheme(id: string, current: unknown): ThemeOption | undefined {
  if (!themeName(id) || builtins.some((option) => option.id === id)) return;
  const input = table(current);
  if (!input) return;
  const base = builtins.find((preset) => preset.id === (input.base ?? 'dark'));
  if (!base) return;
  const palette = { ...base.palette };
  for (const [name, value] of Object.entries(input)) {
    if (name === 'base') continue;
    if (!Object.hasOwn(palette, name) || typeof value !== 'string') return;
    const rgb = value.replace(/^#/, '');
    if (rgb.length !== 6 || !/^[0-9a-f]{6}$/i.test(rgb)) return;
    palette[name as keyof ThemePalette] = rgb.toLowerCase();
  }
  const label = id
    .split('-')
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');
  return { id, label, palette };
}

function settings(raw: unknown, configExists = true): ThemeSettings {
  const input = table(raw) ?? {};
  const custom = Object.entries(table(input.themes) ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([id, value]) => {
      const theme = customTheme(id, value);
      return theme ? [theme] : [];
    });
  const options = [...builtins, ...custom];
  const fallback = defaultThemes.selected;
  const selected = options.find((theme) => theme.id === (input.theme ?? fallback.id));
  const reducedMotion = input.reducedMotion === true;
  const welcomeSeen = input.welcomeSeen === true;
  const welcomePending = input.welcomePending === true;
  const preferences = { options, reducedMotion, welcomeSeen, welcomePending, configExists };
  if (selected) return { selected, ...preferences };
  const name = themeName(input.theme) ? ' “' + input.theme + '”' : '';
  return {
    selected: fallback,
    ...preferences,
    warning: 'Theme' + name + ' is unavailable. Using ' + fallback.label + '.',
  };
}

export async function loadThemes(context: Context): Promise<ThemeSettings> {
  const { config, exists } = await readConfigState(context);
  return settings(config.tui, exists);
}

export async function saveTheme(context: Context, id: string): Promise<ThemeSettings> {
  const config = await editConfig(context, (current) => {
    if (!settings(current.tui).options.some((option) => option.id === id))
      throw new Error('This theme is no longer available.');
    current.tui = { ...table(current.tui), theme: id };
  });
  return settings(config.tui);
}

export async function saveReducedMotion(
  context: Context,
  reducedMotion: boolean,
): Promise<ThemeSettings> {
  const config = await editConfig(context, (current) => {
    current.tui = { ...table(current.tui), reducedMotion };
  });
  return settings(config.tui);
}

export async function saveWelcomeSeen(context: Context): Promise<void> {
  await editConfig(context, (config) => {
    const preferences = { ...table(config.tui) };
    delete preferences.welcomePending;
    config.tui = { ...preferences, welcomeSeen: true };
  });
}
