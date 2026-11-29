import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const home = await mkdtemp(join(tmpdir(), 'dojo-theme-test-'));
const config = join(home, '.dojo', 'config.toml');
const cli = resolve('apps/cli');
const bun = join(cli, 'node_modules', '.bin', 'bun');
const env = { HOME: home, PATH: process.env.PATH, DOJO_NO_UPDATE: '1' };
const init = `
  import { createContext } from './src/core/context.ts';
  import { editConfig, readConfig } from './src/accounts/config.ts';
  import { loadThemes, saveTheme, saveReducedMotion } from './src/tui/theme.ts';
  import { readFile } from 'node:fs/promises';
  import { parse } from 'smol-toml';
  const context = createContext();
  const emit = (data) => console.log(JSON.stringify(data));
`;
function run(statement) {
  return JSON.parse(
    execFileSync(bun, ['-e', init + statement], { env, cwd: cli, encoding: 'utf8', timeout: 8000 }),
  );
}
const saved = () => run('emit(await loadThemes(context));');
const pick = (id) => run(`emit(await saveTheme(context, ${JSON.stringify(id)}));`);

function luminance(rgb) {
  return [0.2126, 0.7152, 0.0722].reduce((sum, weight, i) => {
    const value = Number.parseInt(rgb.slice(i * 2, i * 2 + 2), 16) / 255;
    return sum + weight * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
}
function contrast(a, b) {
  const values = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (values[1] + 0.05) / (values[0] + 0.05);
}

try {
  assert.equal(saved().selected.id, 'monokai-pro:ce');
  assert.equal(saved().reducedMotion, false);
  assert.equal(pick('light').selected.id, 'light');
  assert.equal(saved().selected.id, 'light');
  await mkdir(join(home, '.dojo'), { recursive: true });
  await writeFile(
    config,
    'hostFolder = "/example"\nhosts = ["buildbox"]\n' +
      '[[accounts]]\ntool = "claude"\nname = "work"\nchangePending = true\nnotes = "keep"\n' +
      '[operator]\nmode = "manual"\n' +
      '[tui]\nlabel = "keep me"\ntheme = "dark"\n' +
      '[tui.themes.sunrise]\nbase = "light"\ncanvas = "#EFE3DB"\n' +
      '[tui.themes.monokai-pro]\ncanvas = "#22232A"\n' +
      '[tui.themes.invalid]\naccent = "\\u001b[31m"\n',
    { mode: 0o600 },
  );
  const choices = saved();
  assert.deepEqual(
    choices.options.map((item) => item.id),
    ['monokai-pro:ce', 'dark', 'light', 'high-contrast', 'monokai-pro', 'sunrise'],
  );
  assert.equal(choices.selected.id, 'dark');
  assert.equal(pick('monokai-pro').selected.palette.canvas, '22232a');
  assert.equal(saved().selected.palette.surface, choices.options[1].palette.surface);
  for (const { id, palette } of choices.options.slice(0, 4)) {
    for (const [foreground, background] of [
      ['text', 'canvas'],
      ['text', 'selected'],
      ['accent', 'selected'],
      ['muted', 'lifted'],
      ['good', 'surface'],
      ['warn', 'surface'],
      ['bad', 'surface'],
      ['claude', 'surface'],
      ['codex', 'surface'],
    ]) {
      assert.ok(
        contrast(palette[foreground], palette[background]) >= 4.5,
        id + ' ' + foreground + '/' + background,
      );
    }
  }
  assert.equal(pick('light').selected.id, 'light');
  assert.equal(saved().selected.id, 'light');
  const custom = pick('sunrise');
  assert.equal(custom.selected.palette.canvas, 'efe3db');
  assert.equal(
    custom.selected.palette.text,
    choices.options.find((preset) => preset.id === 'light').palette.text,
  );
  assert.equal(saved().selected.id, 'sunrise');
  assert.equal(run('emit(await saveReducedMotion(context, true));').reducedMotion, true);
  assert.equal(saved().reducedMotion, true);
  assert.equal(saved().selected.id, 'sunrise');
  const before = await readFile(config, 'utf8');
  const rejected = spawnSync(bun, ['-e', init + "await saveTheme(context, 'invalid');"], {
    env,
    cwd: cli,
    encoding: 'utf8',
    timeout: 8000,
  });
  assert.equal(rejected.status, 1);
  assert.equal(await readFile(config, 'utf8'), before);

  const after = run(`
    await editConfig(context, (c) => {
      c.hosts = ['another-host'];
      delete c.accounts[0].changePending;
      c.accounts.push({tool:'codex',name:'personal'});
    });
    const decoded = await readConfig(context);
    const document = parse(await readFile(context.paths.config + '/config.toml','utf8'));
    emit({document, parsedAccount:decoded.accounts[0], theme: (await loadThemes(context)).selected});
  `);
  assert.deepEqual(after.document.hosts, ['another-host']);
  assert.equal(after.document.accounts[0].notes, 'keep');
  assert.equal(after.document.accounts[0].changePending, undefined);
  assert.equal(after.parsedAccount.notes, undefined);
  assert.equal(after.document.operator.mode, 'manual');
  assert.equal(after.document.tui.label, 'keep me');
  assert.equal(after.theme.id, 'sunrise');
  const readBack = await readFile(config, 'utf8');
  await writeFile(config, readBack.replace('"#EFE3DB"', '"#F4E7DC"'));
  assert.equal(saved().selected.palette.canvas, 'f4e7dc');

  await writeFile(
    config,
    (await readFile(config, 'utf8')).replace('[tui.themes.sunrise]', '[tui.themes.old-sunrise]'),
  );
  const unavailable = saved();
  assert.equal(unavailable.selected.id, 'monokai-pro:ce');
  assert.equal(unavailable.reducedMotion, true);
  assert.match(unavailable.warning, /sunrise.+Using Monokai Pro/);
  assert.match(await readFile(config, 'utf8'), /theme = "sunrise"/);
  console.log(
    'PASS default Monokai, prior theme compatibility, cross-process theme/motion saves, strict RGB, fallback and unrelated TOML preservation',
  );
} finally {
  await rm(home, { recursive: true, force: true });
}
