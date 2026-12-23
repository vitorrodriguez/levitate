// Checks docs/CODE_MAP.md against the repository files. Coverage: the first cell of each table, when it is
// a path in backticks (accepts "*").
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const DOC = 'docs/CODE_MAP.md';

// In the development repository, scripts/release/public-files.json says what is internal and does not go into
// the tree. In the public repository the file does not exist, and everything there must appear.
const LIST = new URL('../scripts/release/public-files.json', import.meta.url);
const INTERNAL = existsSync(LIST) ? JSON.parse(readFileSync(LIST, 'utf8')).internal : [];
const isException = (file) =>
  INTERNAL.some((e) => (e.endsWith('/') ? file.startsWith(e) : file === e));

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    .split('\0')
    .filter(Boolean);
}

let all;
try {
  all = [...git('ls-files', '-z'), ...git('ls-files', '-z', '--others', '--exclude-standard')];
} catch {
  console.log('check-code-map: no git repository (downloaded as a ZIP?); check skipped.');
  process.exit(0);
}
// A file deleted and not yet recorded in git does not count as existing.
const files = [...new Set(all)].filter((f) => existsSync(posix.join(root.replace(/\\/g, '/'), f)));
const publicFiles = files.filter((f) => !isException(f));

const toRegex = (pattern) =>
  new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
const matches = (pattern, list) => list.filter((f) => toRegex(pattern).test(f));

/** Cited paths: those in the first cell of each table, and all the others. */
function readTree(text) {
  const rows = new Set();
  const mentions = new Set();
  for (const line of text.replace(/^```[\s\S]*?^```/gm, '').split(/\r?\n/)) {
    const row = /^\|\s*`([^`]+)`((?:\s*,\s*`[^`]+`)*)\s*\|/.exec(line);
    if (row) for (const m of `\`${row[1]}\`${row[2]}`.matchAll(/`([^`]+)`/g)) rows.add(m[1]);
    for (const m of line.matchAll(/`([^`\s]+)`/g)) {
      if (/^(packages|scripts|docs)\/|^[A-Z][\w.-]*\.(md|json)$/.test(m[1])) mentions.add(m[1]);
    }
    for (const m of line.matchAll(/\]\((?!https?:)([^)#\s]+)/g)) mentions.add(posix.join(posix.dirname(DOC), m[1]));
  }
  return { rows, mentions };
}

const problems = [];
if (!existsSync(new URL(`../${DOC}`, import.meta.url))) problems.push(`${DOC}: file does not exist`);
else {
  const { rows, mentions } = readTree(readFileSync(posix.join(root.replace(/\\/g, '/'), DOC), 'utf8'));
  // Every first cell in backticks in the tree must be a file path.
  const covered = new Set([...rows].flatMap((r) => matches(r, publicFiles)));
  for (const f of publicFiles) if (!covered.has(f)) problems.push(`${DOC}: missing in the map: ${f}`);
  for (const cited of new Set([...rows, ...mentions])) {
    const found = matches(cited, files);
    if (found.length === 0) problems.push(`${DOC}: cita arquivo inexistente: ${cited}`);
    else if (found.every(isException)) problems.push(`${DOC}: names a file that is not public: ${cited}`);
  }
}

if (problems.length > 0) {
  console.error(`check-code-map: ${problems.length} problema(s)\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log(`check-code-map: ok (${publicFiles.length} files).`);
