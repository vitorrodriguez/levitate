// Plants one defect of each kind in a small set of documents and checks that it is reported.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkDocs, compareDecisions, slug } from './check-docs.mjs';

const CLEAN = {
  'README.md': [
    '# Demo',
    '## How it works',
    'See [the guide](docs/GUIDE.md#first-steps), [releases](../../releases) and [the site](https://demo.example/x).',
    '<picture><source srcset="docs/images/a-dark.png"><img src="docs/images/a.png" alt=""></picture>',
    'Edit `scripts/build.mjs`, `docs/images/*.png` and `packages/x/dist`.',
    '```bash',
    'npm ci # [not a link](nowhere.md)',
    '```',
  ].join('\n'),
  'README.pt-BR.md': '# Demo\n## Como funciona\n```bash\nnpm ci # [not a link](nowhere.md)\n```\n',
  'docs/GUIDE.md': '# Guide\n## First steps\nBack to [the start](../README.md#how-it-works).\n',
  'docs/images/a.png': '',
  'docs/images/a-dark.png': '',
  'scripts/build.mjs': '',
};
const run = (changes = {}) => {
  const files = Object.fromEntries(Object.entries({ ...CLEAN, ...changes }).filter(([, text]) => text !== null));
  return checkDocs(Object.keys(files), (name) => files[name], [['README.md', 'README.pt-BR.md']]);
};
const readmeWith = (text) => ({ 'README.md': CLEAN['README.md'].replace('Edit ', `${text}\n\nEdit `) });

describe('check-docs', () => {
  it('accepts documents in order', () => assert.deepEqual(run(), []));
  for (const [title, changes, expected] of [
    ['a link to a file that is not there', readmeWith('[x](docs/GONE.md)'), /broken link: docs\/GONE\.md/],
    ['a link with the wrong case', readmeWith('[x](docs/guide.md)'), /broken link: docs\/guide\.md/],
    ['a link definition', readmeWith('[x]: ./GONE.md'), /broken link: \.\/GONE\.md/],
    ['a heading that was renamed', { 'docs/GUIDE.md': '# Guide\n## Start here\n' }, /no such heading: docs\/GUIDE\.md#first-steps/],
    ['a missing image', { 'docs/images/a.png': null }, /broken link: docs\/images\/a\.png/],
    ['a missing image for the dark theme', { 'docs/images/a-dark.png': null }, /broken link: docs\/images\/a-dark\.png/],
    ['an internal file cited by name', readmeWith('Read `coordenacao/DIARIO.md`.'), /not public: coordenacao\/DIARIO\.md/],
    ['an internal document cited by name', readmeWith('Read `DECISOES.md`.'), /not public: DECISOES\.md/],
    ['a translation with a missing section', { 'README.pt-BR.md': '# Demo\n' }, /headings do not follow/],
    ['a translation with another command', { 'README.pt-BR.md': '# Demo\n## Como funciona\n```bash\nnpm install\n```\n' }, /code blocks differ/],
    ['a missing translation', { 'README.pt-BR.md': null }, /missing: README\.pt-BR\.md/],
  ]) {
    it(`reports ${title}`, () => {
      const problems = run(changes);
      assert.match(problems.join('\n'), expected);
    });
  }
  it('names headings as GitHub does', () => {
    assert.equal(slug('What it can do, and what it can’t'), 'what-it-can-do-and-what-it-cant');
    assert.equal(slug('Uploads (`chrome_upload_file`)'), 'uploads-chrome_upload_file');
    assert.equal(slug('Instalação'), 'instalação');
  });
});

describe('decisions', () => {
  const table = (...names) => names.map((n) => `| **${n}** | text |`).join('\n');

  it('accepts the same numbers', () => assert.deepEqual(compareDecisions(table('D1', 'D2'), table('D1', 'D2')), []));
  it('reports one that is missing', () => assert.match(compareDecisions(table('D1', 'D2'), table('D1')).join(), /D2 is missing/));
  it('reports one that was invented or repeated', () => assert.equal(compareDecisions(table('D1'), table('D1', 'D1', 'D3')).length, 2));
});
