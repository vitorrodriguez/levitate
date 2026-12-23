import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const read = (file: string): string => fs.readFileSync(path.resolve(file), 'utf8').replace(/\r\n/g, '\n');
const noComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|(?<!:)\/\/.*$/gm, '');

const TOKENS = noComments(read('src/sidepanel/tokens.css'));
const STYLES = noComments(read('src/sidepanel/styles.css') + read('src/sidepanel/model-picker.css'));

/** `--nome: valor` declarations of the block that opens with this selector. */
function block(css: string, selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  assert.ok(start >= 0, `bloco ausente: ${selector}`);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  return Object.fromEntries(Array.from(body.matchAll(/(--[\w-]+):\s*([^;]+);/g), (m) => [m[1]!, m[2]!.trim()]));
}

const dark = block(TOKENS, ":root,\n:root[data-theme='dark']");
const light = block(TOKENS, ":root[data-theme='light']");
const contrast = TOKENS.slice(TOKENS.indexOf('@media (prefers-contrast: more)'));
const THEMES = {
  escuro: dark,
  claro: light,
  'escuro com mais contraste': { ...dark, ...block(contrast, ":root:not([data-theme='light'])") },
  'claro com mais contraste': { ...light, ...block(contrast, ":root[data-theme='light']") },
};

type Rgba = [number, number, number, number];
function parse(value: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)).concat(1) as Rgba;
  const rgb = /^rgba?\(([^)]+)\)$/.exec(value);
  assert.ok(rgb, `color the test does not read: ${value}`);
  const [r, g, b, a = 1] = rgb[1]!.split(',').map(Number);
  return [r!, g!, b!, a];
}
/** A surface is a stack of tokens, bottom to top: `bg accent-soft`. */
function paint(theme: Record<string, string>, stack: string): Rgba {
  return stack.split(' ').reduce<Rgba>(
    (under, name) => {
      const [r, g, b, a] = parse(theme[`--${name}`] ?? assert.fail(`token ausente: --${name}`));
      return [r * a + under[0] * (1 - a), g * a + under[1] * (1 - a), b * a + under[2] * (1 - a), 1];
    },
    [0, 0, 0, 1]
  );
}
function ratio(a: Rgba, b: Rgba): number {
  const lum = ([r, g, bl]: Rgba) => {
    const [x, y, z] = [r, g, bl].map((c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * x! + 0.7152 * y! + 0.0722 * z!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((m, n) => n - m);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** The stage background, counting the peak of each glow (the peaks do not overlap). */
const STAGE = ['bg', 'bg glow-accent', 'bg glow-lavender'];
/** Translucent layer directly over the stage: wherever the glow falls. */
const onStage = (...layers: string[]): string[] => STAGE.flatMap((under) => layers.map((l) => `${under} ${l}`));
const TEXT: Record<string, string[]> = {
  text: [...STAGE, 'card', 'menu', 'field', 'code-bg', 'table-bg', 'table-bg hover', 'table-bg accent-soft',
    'card hover', 'card hover-strong', 'menu hover-strong', 'menu accent-soft', 'warn-bg', 'info-bg', ...onStage('hover', 'hover-strong', 'accent-soft')],
  'text-strong': [...STAGE, 'table-bg accent-soft'],
  'text-secondary': [...STAGE, 'card', 'menu', 'field', 'card hover', 'menu hover-strong', 'warn-bg', 'info-bg', ...onStage('hover', 'hover-strong', 'accent-soft')],
  'text-muted': [...STAGE, 'card', 'field'],
  accent: [...STAGE, 'menu', 'menu hover-strong', 'table-bg', 'table-bg hover', ...onStage('accent-soft')],
  'accent-hover': [...STAGE, 'table-bg'],
  lavender: ['card lavender-soft', 'warn-bg lavender-soft', 'info-bg lavender-soft'],
  'code-inline': [...onStage('lavender-soft', 'accent-soft lavender-soft'), 'table-bg lavender-soft', 'card lavender-soft'],
  success: [...onStage('success-soft'), 'card success-soft'],
  warn: ['card', 'card hover', 'warn-bg', 'card warn-soft', 'info-bg'],
  danger: ['menu', 'menu hover-strong', 'card danger-soft'],
  'danger-text': [...onStage('danger-soft'), 'card danger-soft'],
  'on-fill': ['accent', 'accent-hover', 'success', 'danger'],
};
/** Icon, status dot, field border and focus. */
const SHAPE: Record<string, string[]> = {
  'field-line': [...STAGE, 'card', 'field'],
  accent: [...STAGE, 'card', 'menu', 'field'],
  'text-secondary': ['card hover'],
  'text-muted': [...onStage('hover'), 'card'],
  success: ['card', ...onStage('hover')],
  warn: ['card'],
  danger: ['card', ...onStage('hover')],
  idle: ['card'],
};
/** Drawing without information. */
const DECORATIVE = ['line-strong'];

describe('color tokens', () => {
  it('both themes define the same roles', () => {
    assert.deepEqual(Object.keys(light).sort(), Object.keys(dark).sort());
  });

  for (const [name, theme] of Object.entries(THEMES)) {
    it(`contrast in the ${name} theme: text 4.5 and shapes 3`, () => {
      const low: string[] = [];
      for (const [table, min] of [[TEXT, 4.5], [SHAPE, 3]] as const) {
        for (const [color, surfaces] of Object.entries(table)) {
          for (const surface of surfaces) {
            const got = ratio(paint(theme, `${surface} ${color}`), paint(theme, surface));
            if (got < min) low.push(`${color} sobre "${surface}": ${got.toFixed(2)} < ${min}`);
          }
        }
      }
      assert.deepEqual(low, []);
    });
  }

  it('every CSS text color is in the contrast table', () => {
    const used = Array.from(STYLES.matchAll(/(?<![-\w])color:\s*var\(--([\w-]+)\)/g), (m) => m[1]!);
    assert.deepEqual(used.filter((c) => !TEXT[c] && !SHAPE[c] && !DECORATIVE.includes(c)), []);
  });

  it('no var() points to a token that does not exist', () => {
    const defined = new Set(Array.from((TOKENS + STYLES).matchAll(/(--[\w-]+):/g), (m) => m[1]!));
    assert.deepEqual(Array.from(STYLES.matchAll(/var\((--[\w-]+)/g), (m) => m[1]!).filter((v) => !defined.has(v)), []);
  });

  it('no hardcoded color outside tokens.css', () => {
    const files = ['sidepanel.html', 'public/theme-boot.js'].concat(
      (fs.readdirSync(path.resolve('src/sidepanel'), { recursive: true }) as string[])
        .filter((f) => !f.endsWith('tokens.css'))
        .map((f) => `src/sidepanel/${f}`)
    );
    const literal = /(?<!&)#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3,4})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(/i;
    const named = /(?:color|background|border[\w-]*|outline|shadow|fill|stroke)\s*[:=]\s*["']?[^;"'\n]*\b(?:white|black|red|green|blue|yellow|orange|purple|gr[ae]y|silver)\b/i;
    for (const file of files) {
      const text = noComments(read(file));
      assert.doesNotMatch(text, literal, file);
      assert.doesNotMatch(text, named, file);
    }
  });
});

describe('control font', () => {
  it('no `font` shorthand with `inherit` in the middle, which Chrome discards entirely', () => {
    assert.doesNotMatch(STYLES, /(?<![-\w])font:\s*[^;{}]+\sinherit\s*;/);
  });
});

describe('efeitos', () => {
  it('no permanent blur or mask on the scrolling area', () => {
    assert.doesNotMatch(STYLES, /backdrop-filter|mask-image/);
  });

  it('transition and entrance animate only transform and opacity, between 150 and 220 ms', () => {
    const vars = Object.fromEntries(Array.from(STYLES.matchAll(/(--dur[\w-]*):\s*(\d+)ms/g), (m) => [m[1]!, Number(m[2])]));
    for (const ms of Object.values(vars)) assert.ok(ms >= 150 && ms <= 220);
    for (const [, value] of STYLES.matchAll(/(?<![-\w])transition:\s*([^;]+);/g)) {
      if (value === 'none') continue;
      assert.match(value!, /^(transform|opacity) var\(--dur[\w-]*\) var\(--ease-crit\)$/);
    }
    const frames = Array.from(STYLES.matchAll(/@keyframes [\w-]+ \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g), (m) => m[1]!);
    assert.ok(frames.length >= 3);
    for (const body of frames) {
      for (const [, property] of body.matchAll(/([\w-]+):/g)) assert.match(property!, /^(opacity|transform)$/);
    }
  });
});

describe('theme choice', () => {
  function boot({ stored, systemLight = false }: { stored?: string; systemLight?: boolean }) {
    const html = { dataset: {} as Record<string, string> };
    const saved = new Map(stored ? [['levitate_theme', stored]] : []);
    let systemChanged = () => {};
    const media = { matches: systemLight, addEventListener: (_: string, fn: () => void) => void (systemChanged = fn) };
    const context = vm.createContext({
      matchMedia: () => media,
      document: { documentElement: html },
      localStorage: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) },
      addEventListener: () => {},
    });
    vm.runInContext(read('public/theme-boot.js'), context);
    return {
      theme: () => html.dataset.theme,
      apply: (choice: string) => (context as { levitateApplyTheme: (c: string) => void }).levitateApplyTheme(choice),
      system: (isLight: boolean) => ((media.matches = isLight), systemChanged()),
      saved,
    };
  }

  it('Sistema acompanha o computador; Claro e Escuro ignoram', () => {
    const panel = boot({ systemLight: true });
    assert.equal(panel.theme(), 'light');
    panel.system(false);
    assert.equal(panel.theme(), 'dark');
    panel.apply('light');
    assert.equal(panel.theme(), 'light');
    assert.equal(panel.saved.get('levitate_theme'), 'light');
    panel.system(true);
    panel.apply('dark');
    assert.equal(panel.theme(), 'dark');
    panel.apply('system');
    assert.equal(panel.theme(), 'light');
  });

  it('on reopening, the saved copy applies before the first paint', () => {
    assert.equal(boot({ stored: 'light' }).theme(), 'light');
    assert.equal(boot({ stored: 'dark', systemLight: true }).theme(), 'dark');
    assert.equal(boot({ stored: 'lixo', systemLight: true }).theme(), 'light');
    const html = read('sidepanel.html');
    assert.ok(html.indexOf('theme-boot.js') > 0 && html.indexOf('theme-boot.js') < html.indexOf('rel="stylesheet"'));
  });

  it('the setting starts as System and an unknown value goes back to it', async () => {
    const local: Record<string, unknown> = {};
    const area = { get: async (k: string) => ({ [k]: local[k] }), set: async () => {}, remove: async () => {} };
    Object.assign(globalThis, { chrome: { storage: { local: area, session: area } } });
    const { loadExtensionSettings } = await import('../src/shared/storage.js');
    assert.equal((await loadExtensionSettings()).theme, 'system');
    local.agy_bridge_settings = { theme: 'rosa' };
    assert.equal((await loadExtensionSettings()).theme, 'system');
    local.agy_bridge_settings = { theme: 'light' };
    assert.equal((await loadExtensionSettings()).theme, 'light');
  });

  it('every variable used in the CSS exists (one that does not disappears silently)', () => {
    const fs = process.getBuiltinModule('node:fs');
    const css = fs
      .readdirSync('src/sidepanel')
      .filter((name) => name.endsWith('.css'))
      .map((name) => fs.readFileSync(`src/sidepanel/${name}`, 'utf8'))
      .join('\n')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const defined = new Set(Array.from(css.matchAll(/(--[\w-]+)\s*:/g), (m) => m[1]!));
    const missing = Array.from(css.matchAll(/var\((--[\w-]+)\s*\)/g), (m) => m[1]!).filter((name) => !defined.has(name));
    assert.deepEqual([...new Set(missing)], []);
  });
});
