import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const read = (file: string): string => fs.readFileSync(path.resolve(file), 'utf8').replace(/\r\n/g, '\n');
const noComments = (text: string): string => text.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->|(?<!:)\/\/.*$/gm, '');

const TOKENS = noComments(read('src/sidepanel/tokens.css'));
const CSS_FILES = fs.readdirSync(path.resolve('src/sidepanel')).filter((f) => f.endsWith('.css') && f !== 'tokens.css');
const STYLES = noComments(CSS_FILES.map((f) => read(`src/sidepanel/${f}`)).join('\n'));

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
/** Three families of color, each in light and in dark, with and without more contrast. */
const THEMES: Record<string, Record<string, string>> = {};
for (const hue of ['signal', 'bottle', 'plum']) {
  for (const [name, base, more] of [
    ['dark', dark, ":root:root:root:not([data-theme='light'])"],
    ['light', light, ":root:root:root[data-theme='light']"],
  ] as const) {
    const theme = { ...base, ...(hue === 'signal' ? {} : block(TOKENS, `:root[data-hue='${hue}'][data-theme='${name}']`)) };
    THEMES[`${hue} ${name}`] = theme;
    THEMES[`${hue} ${name} with more contrast`] = { ...theme, ...block(contrast, more) };
  }
}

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

/** The stage background, with and without the wash at the top. */
const STAGE = ['bg', 'bg wash'];
/** Translucent layer directly over the stage: also where the wash falls. */
const onStage = (...layers: string[]): string[] => STAGE.flatMap((under) => layers.map((l) => `${under} ${l}`));
const TEXT: Record<string, string[]> = {
  text: [...STAGE, 'card', 'menu', 'field', 'code-bg', 'table-bg', 'table-bg hover', 'card hover', 'card hover-strong',
    'card agent-soft', 'menu hover-strong', 'warn-bg', 'info-bg', 'card accent-soft', ...onStage('hover', 'hover-strong', 'accent-soft')],
  'text-strong': [...STAGE, 'card', 'info-bg', 'table-bg hover', 'card hover-strong', 'info-bg hover-strong'],
  'text-secondary': [...STAGE, 'card', 'menu', 'field', 'card hover', 'card hover-strong', 'menu hover-strong', 'warn-bg', 'info-bg', ...onStage('hover', 'hover-strong', 'accent-soft')],
  'text-muted': [...STAGE, 'card', 'field'],
  accent: [...STAGE, 'card', 'menu', 'table-bg', ...onStage('accent-soft')],
  'accent-hover': [...STAGE, 'table-bg'],
  'code-inline': [...STAGE, 'code-bg', 'table-bg', 'card'],
  success: [...STAGE, ...onStage('success-soft'), 'card success-soft'],
  warn: ['card', 'card hover', 'warn-bg', 'info-bg'],
  danger: [...STAGE, 'menu', 'menu hover-strong', 'bg danger-soft', 'card danger-soft'],
  'danger-text': [...onStage('danger-soft'), 'card', 'card danger-soft'],
  'on-fill': ['accent', 'accent-hover'],
};
/** Icon, status mark, field border and focus. */
const SHAPE: Record<string, string[]> = {
  'field-line': [...STAGE, 'card', 'field'],
  accent: [...STAGE, 'card', 'menu', 'field'],
  'text-secondary': ['card hover'],
  'text-muted': [...onStage('hover'), 'card'],
  // Amber alone does not reach 3 on a light background: what does is its outline.
  'agent-edge': [...STAGE, 'card', 'card hover', 'menu', 'info-bg', 'warn-bg'],
  'agent-line': [],
  success: ['card', ...onStage('hover')],
  warn: [...STAGE, 'card'],
  danger: [...STAGE, 'card', ...onStage('hover')],
  idle: [...STAGE, 'card'],
  'swatch-signal': STAGE,
  'swatch-bottle': STAGE,
  'swatch-plum': STAGE,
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

  it('amber is the agent and is never text; the same in every family', () => {
    assert.doesNotMatch(STYLES, /(?<![-\w])color:\s*var\(--agent/);
    for (const [name, theme] of Object.entries(THEMES)) {
      const base = name.includes('dark') ? dark : light;
      for (const role of ['agent', 'agent-edge', 'agent-soft', 'agent-line']) assert.equal(theme[`--${role}`], base[`--${role}`], name);
    }
  });

  it('three corner radii, and half of the smallest for the marks', () => {
    const radii = Array.from(STYLES.matchAll(/--r-\w+:\s*([^;]+);/g), (m) => m[1]!);
    assert.deepEqual(radii, ['4px', '8px', '12px']);
    for (const [, value] of STYLES.matchAll(/border-radius:\s*([^;]+);/g)) {
      assert.match(value!, /^(?:0|50%|var\(--r-\w+\)|calc\(var\(--r-mark\) \/ 2\))$/);
    }
  });

  it('type: five sizes, three weights', () => {
    for (const [, value] of STYLES.matchAll(/font-size:\s*([^;]+);/g)) assert.match(value!, /^(?:var\(--fs-\w+\)|0\.93em|(?:81\.25|87\.5|100)%)$/);
    for (const [, value] of STYLES.matchAll(/font-weight:\s*([^;]+);/g)) assert.match(value!, /^(?:400|600|700|400 900)$/);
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
      for (const one of value!.split(/,\s*(?![^(]*\))/)) {
        assert.match(one, /^(?:(?:transform|opacity) var\(--dur[\w-]*\) var\(--ease-crit\)|display var\(--dur-press\) allow-discrete)$/);
      }
    }
    for (const [, value] of STYLES.matchAll(/(?<![-\w])animation:\s*([^;]+);/g)) {
      // The symbol is the only thing that keeps moving, and only while the agent works.
      if (value !== 'none' && !value!.startsWith('float ')) assert.doesNotMatch(value!, /infinite/);
    }
    const frames = Array.from(STYLES.matchAll(/@keyframes [\w-]+ \{((?:[^{}]*\{[^{}]*\})*)\s*\}/g), (m) => m[1]!);
    assert.ok(frames.length >= 3);
    for (const body of frames) {
      for (const [, property] of body.matchAll(/([\w-]+):/g)) assert.match(property!, /^(opacity|transform)$/);
    }
  });
});

describe('theme choice', () => {
  function boot({ stored, look = {}, systemLight = false }: { stored?: string; look?: Record<string, string>; systemLight?: boolean }) {
    const html = { dataset: {} as Record<string, string> };
    const saved = new Map([...(stored ? [['levitate_theme', stored] as const] : []), ...Object.entries(look)]);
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
      look: () => [html.dataset.hue, html.dataset.text],
      apply: (...choice: string[]) => (context as { levitateApplyTheme: (...c: string[]) => void }).levitateApplyTheme(...choice),
      system: (isLight: boolean) => ((media.matches = isLight), systemChanged()),
      saved,
    };
  }

  it('System follows the computer; Light and Dark ignore it', () => {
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

  it('color and text size apply before the first paint, and a strange value falls back', () => {
    assert.deepEqual(boot({}).look(), ['signal', 'normal']);
    assert.deepEqual(boot({ look: { levitate_hue: 'plum', levitate_text: 'large' } }).look(), ['plum', 'large']);
    assert.deepEqual(boot({ look: { levitate_hue: 'x', levitate_text: 'y' } }).look(), ['signal', 'normal']);
    const panel = boot({ stored: 'light' });
    panel.apply('light', 'bottle', 'compact');
    assert.deepEqual(panel.look(), ['bottle', 'compact']);
    // A change of the theme alone keeps the rest.
    panel.apply('dark');
    assert.deepEqual([panel.theme(), ...panel.look()], ['dark', 'bottle', 'compact']);
    assert.equal(panel.saved.get('levitate_hue'), 'bottle');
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
