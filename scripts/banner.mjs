// Regenerate the README banners in media/ with: node scripts/banner.mjs
import { writeFileSync } from 'node:fs';

// Monokai Pro (CE) tokens from apps/cli/src/tui/theme.ts, and the TUI light theme for light mode.
const themes = {
  dark: {
    bg: '#2d2a2e',
    ink: '#fcfcfa',
    screen: '#221f22',
    line: '#727072',
    track: '#403e41',
    led: '#a9dc76',
    claude: '#fc9867',
    codex: '#78dce8',
    glyph: '#2d2a2e',
  },
  light: {
    bg: '#f3f0ea',
    ink: '#2d2a2e',
    screen: '#fffcf7',
    line: '#a69b8e',
    track: '#e2dcd2',
    led: '#135b46',
    claude: '#983f24',
    codex: '#146358',
    glyph: '#fffcf7',
  },
};

const TITLE = 'dojo: Claude and Codex accounts moving between a laptop and two servers';
const W = 1200;
const H = 300;
const LOOP = 9.6; // seconds; one account hops every LOOP / 6
const GLIDE = 'cubic-bezier(.65,0,.35,1)';
// With x on GLIDE, these keep y on a parabola over the hop.
const UP = 'cubic-bezier(.71,0,.75,1)';
const DOWN = 'cubic-bezier(.25,0,.29,1)';
const FILL = 'cubic-bezier(.3,.3,.2,1)';
const n = (v) => +v.toFixed(2);

// The lowercase "dojo" of the old banner as paths, in that 1200x300 PNG's coordinates. Its bowls
// are slightly square ellipses: k sets the curve handles (0.55 would be a true ellipse).
function squircle(cx, a, b, k, clockwise) {
  const [s, ka, kb] = [clockwise ? 1 : -1, k * a, k * b];
  const p = (dx, dy) => `${n(cx + s * dx)} ${n(154 + dy)}`;
  return (
    `M${p(0, -b)}C${p(ka, -b)} ${p(a, -kb)} ${p(a, 0)}C${p(a, kb)} ${p(ka, b)} ${p(0, b)}` +
    `C${p(-ka, b)} ${p(-a, kb)} ${p(-a, 0)}C${p(-a, -kb)} ${p(-ka, -b)} ${p(0, -b)}Z`
  );
}
// A counter winds against its bowl so it cuts a hole even where the d's stem overlaps.
const bowl = (cx, a, hole, holeA) =>
  squircle(cx, a, 59, 0.64, true) + squircle(hole, holeA, 41, 0.61);
const wordmark = [
  bowl(431, 48, 435.5, 31) + 'M469 54L489 49V211H469Z', // d
  bowl(568.5, 55, 568.5, 33.5), // o
  'M662 97H684V214C684 239 668 260 646 260L639.5 242C652 242 662 229 662 214Z', // j
  'M662 60L684 55V75L662 80Z', // j dot
  bowl(761.5, 55, 761.5, 33.5), // o
].join('');

// The scene: a laptop and two servers. Two accounts take turns hopping into the free machine,
// and each machine's meter shows the usage of the account it holds.
const machines = [600, 830, 1060];
const SLOT = 123;
const METER = { w: 112, h: 8, y: 220 };
const accounts = {
  claude: { start: 0, path: [0, 1, 2], levels: [0.68, 0.52, 0.8] },
  codex: { start: LOOP / 6, path: [2, 0, 1], levels: [0.44, 0.7, 0.36] },
};

const slot = (x, c) =>
  `<rect x="${x - 47}" y="${SLOT - 15}" width="94" height="30" rx="15" fill="none" stroke="${c.line}" stroke-width="2" stroke-dasharray="5 5" opacity=".6"/>`;
const laptop = (x, c) =>
  `<rect x="${x - 68}" y="77" width="136" height="92" rx="9" fill="${c.screen}" stroke="${c.line}" stroke-width="2.5"/>` +
  `<path d="M${x - 84} 177H${x + 84}l-6 9H${x - 78}Z" fill="${c.line}"/>` +
  slot(x, c);
const server = (x, c, i) =>
  `<rect x="${x - 64}" y="69" width="128" height="128" rx="10" fill="${c.screen}" stroke="${c.line}" stroke-width="2.5"/>` +
  `<path d="M${x - 64} 177H${x + 64}M${x - 48} 187H${x + 8}" stroke="${c.line}" stroke-width="2.5" stroke-linecap="round"/>` +
  `<circle class="led" cx="${x + 44}" cy="187" r="4" fill="${c.led}"${i ? ` style="animation-delay:-${n(LOOP / 6)}s"` : ''}/>` +
  slot(x, c);
const glyphs = { claude: 'M-8 0H8M-4-6.9L4 6.9M-4 6.9L4-6.9', codex: 'M-7-6L-1 0L-7 6M2 6H9' };
const badge = (tool, c) =>
  `<rect x="-50" y="-18" width="100" height="36" rx="18" fill="${c[tool]}"/>` +
  `<path d="${glyphs[tool]}" transform="translate(-27 0)" fill="none" stroke="${c.glyph}" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>` +
  `<rect x="-10" y="-3.5" width="40" height="7" rx="3.5" fill="${c.glyph}" opacity=".6"/>`;
const pill = (x, fill = '', cls = '') =>
  `<rect${cls && ` class="${cls}"`} x="${x - METER.w / 2}" y="${METER.y}" width="${METER.w}" height="${METER.h}" rx="${METER.h / 2}"${fill && ` fill="${fill}"`}/>`;

// One CSS animation per element. Frames are [seconds, value, easing to the next frame] in the
// element's own time, which starts at a still moment; `start` shifts it into the shared loop.
function animate(name, start, frames, transform) {
  const body = [...frames, [LOOP, frames.at(-1)[1]]]
    .map(
      ([t, v, ease]) =>
        `${n((t / LOOP) * 100)}%{transform:${transform(v)}${ease ? `;animation-timing-function:${ease}` : ''}}`,
    )
    .join('');
  const delay = start % LOOP ? `${n((start % LOOP) - LOOP)}s ` : '';
  return `@keyframes ${name}{${body}}.${name}{animation:${name} ${LOOP}s linear ${delay}infinite}`;
}

function svg(c) {
  const css = [];
  const meters = [];
  const badges = [];
  for (const [tool, { start, path, levels }] of Object.entries(accounts)) {
    // The hop back across the middle machine is twice as long, so it takes longer and arcs higher.
    const hops = path.map((from, i) => {
      const to = path[(i + 1) % 3];
      const far = Math.abs(to - from) > 1;
      return { t: (i * LOOP) / 3, from, to, time: far ? 1.3 : 1, lift: far ? 78 : 40 };
    });
    const x0 = machines[path[0]];
    const xs = hops.flatMap(({ t, from, to, time }) => [
      [t, machines[from] - x0, GLIDE],
      [t + time, machines[to] - x0],
    ]);
    const ys = hops.flatMap(({ t, time, lift }) => [
      [t, 0, UP],
      [t + time / 2, -lift, DOWN],
      [t + time, 0],
    ]);
    css.push(animate(`${tool}-x`, start, xs, (v) => `translateX(${v}px)`));
    css.push(animate(`${tool}-y`, start, ys, (v) => `translateY(${v}px)`));
    badges.push(
      `<g transform="translate(${x0} ${SLOT})"><g class="${tool}-x"><g class="${tool}-y">${badge(tool, c)}</g></g></g>`,
    );

    // A meter fills as the account lands, creeps up while it works, and drains when it leaves.
    machines.forEach((x, m) => {
      const arrive = hops.find((hop) => hop.to === m);
      const land = arrive.t + arrive.time - 0.1;
      const stay = (hops.find((hop) => hop.from === m).t - land + LOOP) % LOOP;
      const shift = (v) => `translateX(${(-METER.w * (1 - v)).toFixed(1)}px)`;
      const name = `${tool}-m${m}`;
      css.push(
        animate(
          name,
          start + land,
          [
            [0, 0, FILL],
            [0.9, levels[m], 'linear'],
            [stay, levels[m] + 0.06, GLIDE],
            [stay + 0.7, 0],
          ],
          shift,
        ),
        `.${name}{transform:${shift(m === path[0] ? levels[m] : 0)}}`,
      );
      meters.push(pill(x, c[tool], name));
    });
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${TITLE}">
<title>${TITLE}</title>
<style>
${css.join('\n')}
.led{animation:led ${n(LOOP / 3)}s ease-in-out infinite}@keyframes led{50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){*{animation:none!important}}
</style>
<rect width="${W}" height="${H}" fill="${c.bg}"/>
<path d="${wordmark}" fill="${c.ink}" transform="translate(${80 - 383 * 0.75} ${150 - 154.5 * 0.75}) scale(.75)"/>
${laptop(machines[0], c)}
${server(machines[1], c, 0)}
${server(machines[2], c, 1)}
<clipPath id="track">${machines.map((x) => pill(x)).join('')}</clipPath>
${machines.map((x) => pill(x, c.track)).join('')}
<g clip-path="url(#track)">${meters.join('')}</g>
${badges.join('\n')}
</svg>
`;
}

for (const [name, palette] of Object.entries(themes))
  writeFileSync(new URL(`../media/banner-${name}.svg`, import.meta.url), svg(palette));
