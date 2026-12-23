// Checks the public documents: every relative link, image, heading anchor and file name they cite must
// exist in the public repository, and each translation must follow the original section by section.
//
//   node scripts/check-docs.mjs this repository (runs in `npm test`)
//   node scripts/check-docs.mjs <folder> any other copy, such as the one that is about to be published
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { posix } = path;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** English is the reference. The translation has the same headings and the same commands. */
const TRANSLATIONS = [
  ['README.md', 'README.pt-BR.md'],
  ['docs/WARNINGS.md', 'docs/WARNINGS.pt-BR.md'],
  ['docs/AGENTS_AND_MODELS.md', 'docs/AGENTS_AND_MODELS.pt-BR.md'],
];
/** Pages of the repository that are not files: GitHub resolves `../../releases` from the README. */
const GITHUB_PAGE = /^\.\.\/\.\.\/(?:releases|issues|pulls|discussions|security)(?:\/|$)/;
/** File names that belong to the agent's work folder, not to this repository. */
const NOT_OURS = new Set(['GEMINI.md']);
/** Folders that only exist after `npm run build`. */
const BUILT = /(?:^|\/)(?:dist|node_modules)(?:\/|$)/;
/** A name in backticks that can only be a file of this repository. */
const CITED_FILE = /^(?:(?:packages|scripts|docs|\.github|\.claude|\.agents|coordenacao)\/[^\s`<>]*|[A-Z][A-Z_a-z-]+(?:\.[a-zA-Z-]+)?\.md)$/;

const withoutFences = (text) => text.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, '');
const fences = (text) => [...text.matchAll(/^```[^\n]*\n([\s\S]*?)^```[ \t]*$/gm)].map((m) => m[1]);
const headings = (text) => [...withoutFences(text).matchAll(/^(#{1,6})\s+(.+?)\s*#*$/gm)].map((m) => ({ level: m[1].length, title: m[2] }));

/** The anchor GitHub gives to a heading. */
export function slug(title) {
  return title
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

function anchors(text) {
  const seen = new Map();
  return new Set(
    headings(text).map(({ title }) => {
      const base = slug(title);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      return n ? `${base}-${n}` : base;
    })
  );
}

/** Everything a page points to: Markdown links and images, link definitions, and HTML attributes. */
function targets(text) {
  const prose = withoutFences(text).replace(/(`+)(?!`)[\s\S]*?\1/g, '');
  const found = [];
  for (const m of prose.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) found.push(m[1]);
  for (const m of prose.matchAll(/^\s*\[[^\]]+\]:\s*(\S+)/gm)) found.push(m[1]);
  for (const m of prose.matchAll(/\s(?:src|href)="([^"]*)"/g)) found.push(m[1]);
  for (const m of prose.matchAll(/\ssrcset="([^"]*)"/g)) found.push(...m[1].split(',').map((part) => part.trim().split(/\s+/)[0]));
  return found;
}

/** `files`: every public path. `read`: the text of one of them. Returns the list of problems. */
export function checkDocs(files, read, translations = TRANSLATIONS) {
  const known = new Set(files);
  const exists = (name) => known.has(name) || files.some((f) => f.startsWith(`${name.replace(/\/$/, '')}/`));
  const problems = [];
  const pages = files.filter((f) => /\.md$|^\.github\/ISSUE_TEMPLATE\//i.test(f));

  for (const page of pages) {
    const text = read(page);
    for (const target of targets(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const [file, anchor] = target.split('#');
      const name = file ? posix.normalize(posix.join(posix.dirname(page), decodeURIComponent(file))) : page;
      if (GITHUB_PAGE.test(name)) continue;
      if (!exists(name)) problems.push(`${page}: broken link: ${target}`);
      else if (anchor && /\.md$/i.test(name) && !anchors(read(name)).has(decodeURIComponent(anchor))) {
        problems.push(`${page}: no such heading: ${target}`);
      }
    }
    for (const [, cited] of withoutFences(text).matchAll(/`([^`\n]+)`/g)) {
      if (!CITED_FILE.test(cited) || NOT_OURS.has(cited) || BUILT.test(cited)) continue;
      const pattern = new RegExp(`^${cited.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
      if (!exists(cited) && !exists(posix.join(posix.dirname(page), cited)) && !files.some((f) => pattern.test(f))) {
        problems.push(`${page}: cites a file that is not public: ${cited}`);
      }
    }
  }

  for (const [original, translation] of translations) {
    for (const name of [original, translation]) if (!known.has(name)) problems.push(`missing: ${name}`);
    if (!known.has(original) || !known.has(translation)) continue;
    const [a, b] = [read(original), read(translation)];
    const levels = (text) => headings(text).map((h) => h.level).join(' ');
    if (levels(a) !== levels(b)) problems.push(`${translation}: its headings do not follow ${original}`);
    if (fences(a).join('\0') !== fences(b).join('\0')) problems.push(`${translation}: its code blocks differ from ${original}`);
  }
  return problems;
}

function walk(dir, base = '') {
  return readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap((entry) => {
    const name = base ? `${base}/${entry.name}` : entry.name;
    if (/^(?:\.git|node_modules|dist|release)$/.test(entry.name) && entry.isDirectory()) return /^scripts\//.test(name) ? walk(dir, name) : [];
    return entry.isDirectory() ? walk(dir, name) : [name];
  });
}

/** A folder as it is: the public repository, a downloaded ZIP or the copy about to be published. */
export function checkFolder(folder) {
  return checkDocs(walk(folder), (name) => readFileSync(path.join(folder, name), 'utf8'));
}

/** The original decisions stay in the development repository. The public summary has to follow their numbers. */
export function compareDecisions(original, summary) {
  const numbers = (text) => [...text.matchAll(/^\|\s*\*\*(D\d+)\*\*/gm)].map((m) => m[1]);
  const [a, b] = [numbers(original), numbers(summary)];
  return [
    ...a.filter((n) => !b.includes(n)).map((n) => `docs/DECISIONS.md: ${n} is missing`),
    ...b.filter((n, i) => !a.includes(n) || b.indexOf(n) !== i).map((n) => `docs/DECISIONS.md: ${n} does not exist in the original, or is repeated`),
  ];
}

/** The development repository: only what public-files.json sends out, with its replacements. */
function checkDevelopment(list) {
  const git = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  const tracked = new Set(git.split('\0').filter(Boolean));
  const source = (name) => list.substituir[name] ?? name;
  const files = list.include.filter((name) => tracked.has(source(name)) && existsSync(path.join(ROOT, source(name))));
  const read = (name) => readFileSync(path.join(ROOT, name), 'utf8');
  return [...checkDocs(files, (name) => read(source(name))), ...compareDecisions(read('DECISOES.md'), read('docs/DECISIONS.md'))];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const list = path.join(ROOT, 'scripts/release/public-files.json');
  const folder = process.argv[2] && path.resolve(process.argv[2]);
  const problems = folder ? checkFolder(folder) : existsSync(list) ? checkDevelopment(JSON.parse(readFileSync(list, 'utf8'))) : checkFolder(ROOT);
  if (problems.length) {
    console.error(`check-docs: ${problems.length} problem(s)\n- ${problems.join('\n- ')}`);
    process.exitCode = 1;
  } else console.log('check-docs: ok.');
}
