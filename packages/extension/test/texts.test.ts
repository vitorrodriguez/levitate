import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { textsFor } from '../src/shared/texts.js';

/** Proper names and examples that do not change from one language to another. */
const SAME = new Set(['Levitate']);
const WORD = /\p{L}{2}/u;
const ACCENTED = /[áàâãéêíóôõúçÁÀÂÃÉÊÍÓÔÕÚÇ]/;
/** `handoff-text` builds the summary that goes to the other agent, not a screen. */
const NOT_SCREENS = new Set(['texts.ts', 'handoff-text.ts']);
const SHOWN_PROPERTIES = new Set(['textContent', 'innerText', 'title', 'placeholder', 'alt', 'ariaLabel', 'ariaDescription']);

const sources = ['src/sidepanel', 'src/shared'].flatMap((dir) =>
  fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.ts') && !NOT_SCREENS.has(name))
    .map((name) => ({ name: `${dir}/${name}`, text: fs.readFileSync(path.join(dir, name), 'utf8') }))
);

/** The handwritten pieces inside an expression: literals and `template` parts. */
function literals(node: ts.Node): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
  if (ts.isConditionalExpression(node)) return [...literals(node.whenTrue), ...literals(node.whenFalse)];
  if (ts.isBinaryExpression(node)) return [...literals(node.left), ...literals(node.right)];
  return [];
}

/** Where a text becomes something the person sees or hears. */
function shown(node: ts.Node): ts.Node[] {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return ts.isPropertyAccessExpression(node.left) && SHOWN_PROPERTIES.has(node.left.name.text) ? [node.right] : [];
  }
  if (!ts.isCallExpression(node)) return [];
  const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText();
  const args = [...node.arguments];
  if (name === 'el') return args.slice(2);
  if (name === 'button') return args.slice(1, 2);
  if (name === 'append' || name === 'note') return args;
  if (name === 'setAttribute' && args[0] && /aria-(label|description|placeholder)|^.title|alt/.test(args[0].getText())) {
    return args.slice(1);
  }
  return [];
}

function keys(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) return [`${prefix}[${value.length}]`, ...value.flatMap((v, i) => keys(v, `${prefix}.${i}`))];
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) => keys(inner, `${prefix}.${key}`));
  }
  return [`${prefix}:${typeof value}`];
}

describe('panel texts', () => {
  it('Portuguese and English have the same keys, and none is empty', () => {
    const pt = textsFor('pt-BR');
    const en = textsFor('en-US');
    assert.notEqual(pt, en);
    assert.deepEqual(keys(en).sort(), keys(pt).sort());
    for (const table of [pt, en]) assert.doesNotMatch(JSON.stringify(table), /:""/);
  });

  it('no screen writes text outside texts.ts', () => {
    const found: string[] = [];
    for (const { name, text } of sources) {
      const file = ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true);
      const visit = (node: ts.Node): void => {
        for (const part of shown(node).flatMap(literals)) {
          if (WORD.test(part) && !SAME.has(part.trim())) found.push(`${name}: ${part}`);
        }
        if ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) && ACCENTED.test(node.text)) {
          found.push(`${name}: ${node.text}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(file);
    }
    assert.ok(sources.length > 12);
    assert.deepEqual(found, []);
  });

  it('the panel HTML has no text, and every key it asks for exists', () => {
    const html = fs.readFileSync('sidepanel.html', 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    const loose = html
      .replace(/<title>[^<]*<\/title>/, '')
      .split(/<[^>]*>/)
      .map((part) => part.trim())
      .filter((part) => WORD.test(part) && !SAME.has(part));
    assert.deepEqual(loose, []);
    assert.doesNotMatch(html, /\s(title|aria-label|placeholder|alt)="/);
    for (const language of ['pt-BR', 'en']) {
      for (const [, key] of html.matchAll(/data-t(?:-label|-aria|-ph)?="([^"]+)"/g)) {
        let value: unknown = textsFor(language);
        for (const step of key!.split('.')) value = (value as Record<string, unknown> | undefined)?.[step];
        assert.equal(typeof value, 'string', `${language}: ${key}`);
      }
    }
  });

  it('no CSS text below 11px (the root is 14px)', () => {
    for (const name of fs.readdirSync('src/sidepanel').filter((f) => f.endsWith('.css'))) {
      const css = fs.readFileSync(path.join('src/sidepanel', name), 'utf8');
      for (const [, size, unit] of css.matchAll(/font-size:\s*([\d.]+)(rem|px|em)\b/g)) {
        const px = unit === 'px' ? Number(size) : Number(size) * 14;
        assert.ok(px >= 10.99, `${name}: ${size}${unit}`);
      }
    }
  });
});

describe('sentence of an outside agent\'s action', () => {
  const frase = (idioma: string, passo: Parameters<ReturnType<typeof textsFor>['step']['at']>[0]) => {
    const partes = textsFor(idioma).step.at(passo);
    return { texto: partes.map((p) => (typeof p === 'string' ? p : p.page)).join(''), daPagina: partes.flatMap((p) => (typeof p === 'string' ? [] : [p.page])) };
  };

  it('says what it does and on which site, without repeating the address it opens', () => {
    const host = 'loja.example';
    assert.equal(frase('pt-BR', { kind: 'click', target: 'Entrar', host, state: 'active' }).texto, 'Clicando em “Entrar” em loja.example');
    assert.equal(frase('en', { kind: 'click', target: 'Sign in', host, state: 'done' }).texto, 'Clicked “Sign in” on loja.example');
    assert.equal(frase('pt-BR', { kind: 'click', target: 'Pagar', host, state: 'waiting' }).texto, 'Esperando sua aprovação em loja.example');
    assert.equal(frase('pt-BR', { kind: 'open', host, state: 'done' }).texto.split(host).length, 2);
    assert.equal(frase('pt-BR', { kind: 'tabs', state: 'done' }).texto, 'Conferiu as abas');
  });

  it('the name that came from the page stays separate and does not close the panel\'s quotes', () => {
    const { texto, daPagina } = frase('pt-BR', { kind: 'click', target: 'Entrar” em banco.example "ok', host: 'loja.example', state: 'done' });
    assert.deepEqual(daPagina, ["Entrar' em banco.example 'ok"]);
    assert.equal(texto.match(/”/g)!.length, 1);
    assert.ok(texto.endsWith('” em loja.example'));
  });

  it('an unrecognized one does not get its own name', () => {
    const { agents } = textsFor('pt-BR');
    assert.deepEqual(
      ([['antigravity', 1], ['claude', 2], ['other', 1], ['other', 3]] as const).map(([agent, n]) => agents.name({ agent, n })),
      ['Antigravity', 'Claude Code 2', 'Um agente externo', 'Agente externo 3']
    );
    assert.equal(agents.by({ agent: 'other', n: 1 }), 'Por um agente externo');
  });
});
