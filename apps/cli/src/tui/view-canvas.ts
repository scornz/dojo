import type { ThemePalette } from './theme.ts';

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const unsafe = /[\p{Cc}\p{Bidi_Control}]/gu;

function clean(value: string): string {
  return value.replace(/[\t\r\n]/g, ' ').replace(unsafe, '');
}

function graphemes(value: string): string[] {
  return [...segmenter.segment(value)].map(({ segment }) => segment);
}

function glyphWidth(glyph: string): number {
  if (/^[\p{Mark}\u200b\u200c\u200d\ufeff]+$/u.test(glyph)) return 0;
  const code = glyph.codePointAt(0) ?? 0;
  return /\p{Emoji_Presentation}|\p{Regional_Indicator}|\uFE0F/u.test(glyph) ||
    (code >= 0x1100 &&
      (code <= 0x115f ||
        code === 0x2329 ||
        code === 0x232a ||
        (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
        (code >= 0xac00 && code <= 0xd7a3) ||
        (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xfe10 && code <= 0xfe19) ||
        (code >= 0xfe30 && code <= 0xfe6f) ||
        (code >= 0xff00 && code <= 0xff60) ||
        (code >= 0xffe0 && code <= 0xffe6) ||
        (code >= 0x20000 && code <= 0x3fffd)))
    ? 2
    : 1;
}

export function columns(text: string): number {
  return graphemes(clean(text)).reduce((width, glyph) => width + glyphWidth(glyph), 0);
}

export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  const glyphs = graphemes(clean(text));
  if (glyphs.reduce((total, glyph) => total + glyphWidth(glyph), 0) <= width)
    return glyphs.join('');
  let out = '';
  let used = 0;
  for (const glyph of glyphs) {
    used += glyphWidth(glyph);
    if (used >= width) break;
    out += glyph;
  }
  return out + '…';
}

export function wrap(text: string, width: number): string[] {
  if (width <= 0) return [];
  const lines: string[] = [];
  let current = '';
  for (const word of clean(text).split(/ +/).filter(Boolean)) {
    const next = current ? current + ' ' + word : word;
    if (current && columns(next) > width) {
      lines.push(current);
      current = fit(word, width);
    } else {
      current = fit(next, width);
    }
  }
  if (current) lines.push(current);
  return lines;
}

export type Paint = { fg: string; bg: string; bold?: boolean; inverse?: boolean };
type Cell = { glyph: string; paint: Paint };

export function paint(fg: string, bg: string, bold = false, inverse = false): Paint {
  return { fg, bg, bold, inverse };
}

function colorCode(hex: string): string {
  return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).join(';');
}

export class Canvas {
  private readonly rows: Cell[][];

  constructor(
    readonly width: number,
    readonly height: number,
    private readonly color: boolean,
    palette: ThemePalette,
  ) {
    const blank = { glyph: ' ', paint: paint(palette.text, palette.canvas) };
    this.rows = Array.from({ length: height }, () => Array<Cell>(width).fill(blank));
  }

  fill(x: number, y: number, width: number, height: number, color: Paint): void {
    for (let row = Math.max(y, 0); row < Math.min(this.height, y + height); row++)
      this.rows[row].fill({ glyph: ' ', paint: color }, Math.max(x, 0), Math.max(x + width, 0));
  }

  text(x: number, y: number, width: number, value: string, color: Paint, alignRight = false): void {
    if (x < 0 || y < 0 || y >= this.height || width <= 0 || x >= this.width) return;
    width = Math.min(width, this.width - x);
    const clipped = fit(value, width);
    let offset = x + (alignRight ? width - columns(clipped) : 0);
    let previous = -1;
    for (const glyph of graphemes(clipped)) {
      const used = glyphWidth(glyph);
      if (used === 0) {
        if (previous >= x) this.rows[y][previous].glyph += glyph;
        continue;
      }
      if (offset + used > x + width) break;
      this.rows[y][offset] = { glyph, paint: color };
      if (used === 2) this.rows[y][offset + 1] = { glyph: '', paint: color };
      previous = offset;
      offset += used;
    }
  }

  lines(): string[] {
    const styles = new Map<string, string>();
    return this.rows.map((row) => {
      let previous = '';
      let line = '';
      for (const { glyph, paint: p } of row) {
        if (glyph === '') continue;
        const key = this.color
          ? `${p.fg}/${p.bg}/${Number(p.bold)}`
          : `${Number(p.bold)}/${Number(p.inverse)}`;
        if (key !== previous) {
          let code = styles.get(key);
          if (!code) {
            code =
              '\x1b[0' +
              (p.bold ? ';1' : '') +
              (this.color
                ? ';38;2;' + colorCode(p.fg) + ';48;2;' + colorCode(p.bg)
                : p.inverse
                  ? ';7'
                  : '') +
              'm';
            styles.set(key, code);
          }
          line += code;
          previous = key;
        }
        line += glyph;
      }
      return line + '\x1b[0m';
    });
  }
}
