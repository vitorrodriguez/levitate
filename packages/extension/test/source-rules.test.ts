import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const files = [path.resolve('src'), path.resolve('../shared/src')].flatMap((dir) =>
  (fs.readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.ts'))
    .map((f) => ({ name: f.replace(/\\/g, '/'), text: fs.readFileSync(path.join(dir, f), 'utf8') }))
);
/** Without the comments, which may mention what is forbidden. */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '');

describe('extension code rules', () => {
  it('no text becomes code or HTML', () => {
    assert.ok(files.length > 20);
    const banned =
      /\beval\s*\(|new\s+Function\b|\.(?:inner|outer)HTML\b|insertAdjacentHTML|document\.write|Runtime\.(?:evaluate|callFunctionOn)/;
    for (const { name, text } of files) assert.doesNotMatch(code(text), banned, name);
  });

  it('the manifest only lets the extension run its own files', () => {
    const manifest = JSON.parse(fs.readFileSync(path.resolve('public/manifest.json'), 'utf8'));
    assert.equal(manifest.content_security_policy.extension_pages, "script-src 'self'; object-src 'self';");
  });

  it('only three places change what the person sees in Chrome', () => {
    // showTab, the person's return in opened-tabs and their click in the panel (index).
    const shows = files.flatMap(({ name, text }) =>
      Array.from(
        code(text).matchAll(/chrome\.(?:tabs|windows)\.(?:update|create)\([^;]*?\b(?:active|focused): true/g),
        () => name
      )
    );
    assert.deepEqual([...new Set(shows)].sort(), [
      'background/index.ts',
      'background/opened-tabs.ts',
      'background/tab-group.ts',
    ]);
  });

  it('only two places click: the guard and, in Turbo, whatever acts on the page', () => {
    const clicks = files.flatMap(({ name, text }) =>
      Array.from(code(text).matchAll(/\)\.click\(\)|\b\w+\.click\(\)/g), () => name)
    );
    assert.deepEqual(clicks.sort(), ['background/dom-actions.ts', 'page/guard.ts']);
  });
});
