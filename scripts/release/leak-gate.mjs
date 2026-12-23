// Release gate against leaks: checks the public version folder and the installation zip. Any finding fails
// (exit 1). A usage or read error also fails (exit 2).
//
//   node scripts/release/leak-gate.mjs --terms <file> --folder <dir> --zip <file.zip>
//
// --terms (or LEVITATE_TERMS): list of personal terms, one per line, kept OUTSIDE any
//   repository. Without it the gate fails. --no-personal-terms exists only for the public CI, which
//   cannot have the list: never use it before publishing.
// The output shows file, line and rule. It never repeats what was found.
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const OWN_MODULE = /^app\/node_modules\/@agy-chrome\/shared\//;
const DEPENDENCY = /^app\/node_modules\/(?!@agy-chrome\/)/;

// ---------------------------------------------------------------- text

const fold = (text) =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[\s_.\-]+/g, ' ');

/**
 * Undoes the common escapes, so that a name with an accent written as \uXXXX, %XX or &#N; does not pass.
 */
function unescapeText(line) {
  return line
    .replace(/\\u\{?([0-9a-fA-F]{4})\}?/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d{2,5});/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-fA-F]{2,4});/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run;
      }
    });
}

/** Only letters and digits: how a name looks glued, split in two lines or with a mark in the middle. */
const squeeze = (text) => text.normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();

/** What separates two words without being space: tags, entities and escapes written in the text. */
const withoutMarkup = (text) =>
  text.replace(/<\/?[a-z][^<>]{0,200}>/gi, ' ').replace(/&(?:[a-z]{2,8}|#\d{1,6}|#x[\da-f]{1,5});/gi, ' ').replace(/\\[nrtsbf]/g, ' ');

/** Long base64 inside a text, opened. Line breaks do not matter, nor where in the block the text starts. */
function* openBase64(text) {
  const joined = text.replace(/([A-Za-z0-9+/]{40,})\r?\n(?=[A-Za-z0-9+/])/g, '$1');
  for (const run of joined.matchAll(/[A-Za-z0-9+/_-]{20,}/g)) {
    for (let start = 0; start < 4; start += 1) yield Buffer.from(run[0].slice(start), 'base64').toString('utf8');
  }
}

/** The possible readings of a file. The first gives the line number. */
function readings(buffer) {
  const utf8 = buffer.toString('utf8');
  const list = [{ text: utf8, lines: true }];
  const binary = buffer.includes(0);
  if (binary || utf8.includes('�')) list.push({ text: buffer.toString('latin1'), lines: !binary });
  if (binary) {
    list.push({ text: buffer.toString('utf16le') }, { text: buffer.subarray(1).toString('utf16le') });
    const swapped = Buffer.from(buffer.subarray(0, buffer.length - (buffer.length % 2))).swap16();
    list.push({ text: swapped.toString('utf16le') });
  }
  return list;
}

// ---------------------------------------------------------------- personal terms

export function parseTerms(text) {
  const terms = [];
  text.replace(/^﻿/, '').split(/\r?\n/).forEach((raw, index) => {
    let line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const whole = line.startsWith('=');
    if (whole) line = line.slice(1);
    const value = fold(line).trim();
    if (value.length < 3) return;
    const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // A short term only counts as a whole word: a short acronym is inside many words.
    const bounded = whole || value.length <= 4;
    const re = new RegExp(bounded ? `(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])` : escaped, 'u');
    // A short name, glued, is inside many words. "Surname, Name" is the same name.
    const words = value.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const glued = whole || squeeze(value).length < 6 ? [] : words.map((_, i) => squeeze([...words.slice(i), ...words.slice(0, i)].join('')));
    terms.push({ line: index + 1, re, glued: [...new Set(glued)] });
  });
  return terms;
}

// ---------------------------------------------------------------- secrets and people's data

const SECRET_RULES = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ['AWS key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g],
  ['Google key', /\bAIza[0-9A-Za-z_-]{35}/g],
  ['Google OAuth token', /\bya29\.[0-9A-Za-z_-]{30,}/g],
  ['sk- key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/g],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g],
  // The Levitate token is 32 bytes in hexadecimal.
  ['64 hexadecimal digits (token format)', /(?<![0-9a-fA-F])[0-9a-fA-F]{64}(?![0-9a-fA-F])/g],
  ['Bearer literal', /\bBearer\s+[A-Za-z0-9._~+/-]{30,}/g],
  [
    'assigned secret',
    /(?:token|secret|senha|password|passwd|api[_-]?key|authorization)["'`]?\s*[:=]\s*["'`](?=[A-Za-z0-9+/_=-]*\d)[A-Za-z0-9+/_=-]{20,}["'`]/gi,
  ],
];

const SAFE_EMAIL = /^(noreply@anthropic\.com|[^@]+@users\.noreply\.github\.com)$|@(?:[a-z0-9-]+\.)*(?:example\.(?:com|org|net)|example|test|invalid)$/i;
const NOREPLY_AUTHOR = /^(?:[^@]+@users\.noreply\.github\.com|noreply@[a-z0-9.-]+)$/i;
const GENERIC_USERS = new Set([
  'u', 'user', 'username', 'usuario', 'you', 'voce', 'seu-usuario', 'name', 'nome', 'test', 'teste',
  'runner', 'public', 'default', 'all users', 'pessoa', 'fulano', 'personal', 'pessoal', '...', '*',
]);

function userPaths(line) {
  const found = [];
  const patterns = [
    /(?:[A-Za-z]:|%SystemDrive%)[\\/]+(?:Users|Documents and Settings)[\\/]+([^\\/"'`<>:|?\r\n]+)/gi,
    // Git Bash, Cygwin and WSL: /c/Users/nome, /mnt/c/Users/nome.
    /(?<![A-Za-z0-9_.])(?:\/mnt|\/cygdrive)?\/[a-z]\/Users\/([^\\/"'`<>:|?\r\n]+)/gi,
    /(?<![A-Za-z0-9_.])\/(?:Users|home)\/([^\\/"'`<>:|?\s)\]},;]+)/g,
    /(?<![A-Za-z0-9])[A-Za-z]--Users-([A-Za-z0-9-]+)/g,
    // The name of the company, in the folder of a work account.
    /\bOneDrive - ([^\\/"'`:|?\r\n]+)/gi,
  ];
  for (const re of patterns) {
    for (const m of line.matchAll(re)) {
      const name = m[1].trim().toLowerCase();
      // "<you>", "%USERNAME%" and "${nome}" are placeholders, not names.
      if (/^[%$<{[]/.test(name) || GENERIC_USERS.has(name.replace(/[.,;]+$/, ''))) continue;
      found.push(m[0]);
    }
  }
  return found;
}

function personalData(line) {
  const found = [];
  for (const m of line.matchAll(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g)) {
    const email = m[0].replace(/\.+$/, '');
    const tld = email.slice(email.lastIndexOf('.') + 1);
    // "pacote@1.2.3" and "icone@2x.png" are not e-mail.
    if (!/^[a-z]{2,}$/i.test(tld) || /^(png|jpe?g|svg|gif|webp|css|js|mjs|ts)$/i.test(tld)) continue;
    if (!SAFE_EMAIL.test(email)) found.push(['e-mail', email]);
  }
  for (const m of line.matchAll(/(?<!\d)\d{3}\.\d{3}\.\d{3}-\d{2}(?!\d)/g)) found.push(['CPF', m[0]]);
  for (const m of line.matchAll(/(?<!\d)\d{2}\.?\d{3}\.?\d{3}\/\d{4}-\d{2}(?!\d)/g)) found.push(['CNPJ', m[0]]);
  for (const m of line.matchAll(/\b(?:cpf|cnpj)\b\D{0,12}?(\d{14}|\d{11})(?!\d)/gi)) found.push(['CPF/CNPJ without dots', m[1]]);
  const phones = [
    /(?<!\d)\(\d{2}\)\s?9?\d{4}[-\s.]?\d{4}(?!\d)/g,
    /\+55[\s.-]?\(?\d{2}\)?[\s.-]?9?\d{4}[\s.-]?\d{4}(?!\d)/g,
    /(?<![\d.])\d{2}\s9\d{4}[-\s]\d{4}(?!\d)/g,
    /(?<![\w.])55[1-9]\d9\d{8}(?![\w.])/g,
    // Mobile number glued, with no word before it: two digits of the area, 9 and eight more.
    /(?<![\w.,-])[1-9][1-9]9[6-9]\d{7}(?![\w.,-]*\d)/g,
    /(?:telefone|whats(?:app)?|celular|\bfone\b|wa\.me\/)\D{0,8}(\d{10,13})(?!\d)/gi,
  ];
  for (const m of line.matchAll(/(?<![\d.])-\d{1,2}\.\d{4,}\s*[,;]\s*-\d{2}\.\d{4,}(?!\d)/g)) found.push(['coordinates', m[0]]);
  for (const re of phones) for (const m of line.matchAll(re)) found.push(['phone', m[1] ?? m[0]]);
  return found;
}

// ---------------------------------------------------------------- file names and images

const FORBIDDEN_NAMES = [
  ['.env file', /(^|\/)\.env(\..*)?$/i],
  ['configuration with a token', /(^|\/)config\.json$/i],
  ['activity log or exported conversation', /\.jsonl(\.\d+)?$|(^|\/)audit\b[^/]*\.(log|json)|levitate-(backup|conversa)[^/]*\.json$/i],
  ['model list of the account', /(^|\/)models-cache\.json$/i],
  ['key or vault', /\.(pem|key|pfx|p12|kdbx|ppk|keystore)$|(^|\/)(id_rsa|id_ed25519|credentials\.json)$/i],
  ['internal diary or coordination', /(^|\/)(coordenacao|\.claude|\.agents)\/|(^|\/)(DIARIO|QUADRO|GEMINI|DECISOES|PROGRESSO[^/]*|PLANO[^/]*|MELHORIAS)\.md$|(^|\/)reservas\.json$/i],
  ['source map', /\.map$/i],
  ['log, database or system file', /\.(log|sqlite|db|tsbuildinfo)$|(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i],
  ['generated folder', /(^|\/)(node_modules|\.tmp|\.git)\//],
  ['zip inside the package', /\.(zip|7z|rar|tar|tgz|gz)$/i],
];

/** Only in source code: in the installation package `dist` is expected. */
const FORBIDDEN_IN_SOURCE = [['generated folder', /(^|\/)dist\/|^release\//]];

/** Binaries with a reader here. Any other fails. */
const IMAGE = /\.(png|jpe?g|gif|webp|ico|woff2)$/i;

const BROKEN_IMAGE = 'image whose content does not match its extension';

function inspectPng(buffer) {
  const problems = [];
  const rest = [];
  const safe = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'sBIT', 'bKGD', 'pHYs', 'hIST', 'sPLT', 'acTL', 'fcTL', 'fdAT']);
  let at = 8;
  while (at + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(at);
    const type = buffer.toString('latin1', at + 4, at + 8);
    if (!safe.has(type)) problems.push('metadado de imagem (PNG)');
    if (!/^(?:IDAT|fdAT)$/.test(type)) rest.push(buffer.subarray(at, at + 12 + length));
    at += 12 + length;
    if (type === 'IEND') break;
  }
  if (at !== buffer.length) problems.push('data after the end of the image');
  return { problems, rest: Buffer.concat(rest) };
}

/** GIF: only header, colors, frame timing, loop and pixels. Any other block fails. */
function inspectGif(buffer) {
  const problems = [];
  const rest = [buffer.subarray(0, 13)];
  let at = 13;
  const byte = () => {
    if (at >= buffer.length) throw new Error('fim');
    return buffer[(at += 1) - 1];
  };
  const skipColors = (flags) => {
    if (flags & 0x80) at += 3 * 2 ** ((flags & 7) + 1);
  };
  const blocks = () => {
    const list = [];
    for (let size = byte(); size > 0; size = byte()) {
      list.push(buffer.subarray(at, at + size));
      at += size;
    }
    return list;
  };
  try {
    skipColors(buffer[10]);
    for (;;) {
      const start = at;
      const kind = byte();
      if (kind === 0x3b) break;
      if (kind === 0x2c) {
        at += 8;
        skipColors(byte());
        byte();
        blocks();
        continue;
      }
      if (kind !== 0x21) throw new Error('bloco');
      const label = byte();
      const parts = blocks();
      const timing = label === 0xf9 && parts.length === 1 && parts[0].length === 4;
      const loop = label === 0xff && parts.length === 2 && parts[0].toString('latin1') === 'NETSCAPE2.0' && parts[1].length === 3;
      if (!timing && !loop) problems.push('metadado de imagem (GIF)');
      rest.push(buffer.subarray(start, at));
    }
    if (at !== buffer.length) problems.push('data after the end of the image');
  } catch {
    problems.push(BROKEN_IMAGE);
  }
  return { problems, rest: Buffer.concat(rest) };
}

/**
 * SHA-256, in base64, of the fonts of the public version. The text of a font (names, author) is compressed and has no
 * reader here: only these two, already looked at, pass. A new one means looking at it and changing this list.
 */
const FONTS = new Set([
  'TIuT9DHUYsaW4SudagM/6zOU025m54E1fElrldinXgU=', // schibsted-grotesk-latin
  '7p7rIyzB/nl52tgTpXD0sZ8etEltr1bJTsneY6vbKTY=', // schibsted-grotesk-latin-ext
]);

/** Font: one of the known ones, with no extended metadata, no private block and nothing after the end. */
function inspectWoff2(buffer) {
  const problems = [];
  if (!FONTS.has(crypto.createHash('sha256').update(buffer).digest('base64'))) problems.push('font that is not one of the known ones');
  if (buffer.length < 48 || buffer.readUInt32BE(8) !== buffer.length) problems.push('data after the end of the font');
  else if (buffer.subarray(28, 48).some(Boolean)) problems.push('font metadata');
  return { problems, rest: buffer.subarray(0, 48) };
}

/** Image problems and, if it is in order, what is left outside the pixels. */
function inspectImage(name, buffer) {
  let found = { problems: [], rest: buffer };
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    found = inspectPng(buffer);
  } else if (/^GIF8[79]a$/.test(buffer.toString('latin1', 0, 6)) && /\.gif$/i.test(name)) {
    found = inspectGif(buffer);
  } else if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let at = 2;
    while (at + 4 <= buffer.length && buffer[at] === 0xff && buffer[at + 1] !== 0xda) {
      const marker = buffer[at + 1];
      if ((marker >= 0xe1 && marker <= 0xed) || marker === 0xef || marker === 0xfe) found.problems.push('metadado de imagem (JPEG)');
      at += 2 + buffer.readUInt16BE(at + 2);
    }
    if (buffer.subarray(-2).toString('hex') !== 'ffd9') found.problems.push('data after the end of the image');
  } else if (buffer.toString('latin1', 0, 4) === 'wOF2' && /\.woff2$/i.test(name)) {
    found = inspectWoff2(buffer);
  } else if (/\.(webp|ico)$/i.test(name)) {
    // Format without a reader here: failing is safer than assuming there is no metadata.
    found.problems.push('image format that the gate cannot check');
  } else {
    found.problems.push(BROKEN_IMAGE);
  }
  return { problems: [...new Set(found.problems)], rest: found.problems.length ? buffer : found.rest };
}

// ---------------------------------------------------------------- check

/** `author`: the full name, written exactly so, in the files that the author signs. Nowhere else, and nothing else of theirs. */
function createScanner({ terms, exceptions, author }) {
  const findings = [];
  const seen = new Set();
  const usedExceptions = new Set();
  const termsIn = (line) => {
    const folded = fold(line);
    const again = fold(unescapeText(line));
    return terms.filter((t) => t.re.test(folded) || (again !== folded && t.re.test(again)));
  };
  /** For a short text, such as a name of file or branch: also in the glued form. */
  const termsInName = (name) => {
    const glued = squeeze(unescapeText(name));
    const direct = termsIn(name);
    return [...direct, ...terms.filter((t) => !direct.includes(t) && t.glued.some((g) => glued.includes(g)))];
  };
  const add = (where, rule) => {
    const key = `${where} ${rule}`;
    if (!seen.has(key)) findings.push({ where, rule });
    seen.add(key);
  };
  /** A path that already contains a term must not show in the output. */
  const shown = (label, file) =>
    termsInName(file).length ? `${label}<path omitted ${crypto.createHash('sha256').update(file).digest('hex').slice(0, 8)}>` : `${label}${file}`;
  const excused = (file, rule, value) => {
    const hash = crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
    const hit = exceptions.some((e) => e.file === file && e.rule === rule && e.sha256 === hash);
    if (hit) usedExceptions.add(`${file} ${rule} ${hash}`);
    return hit;
  };

  function content(where, file, buffer) {
    let data = buffer;
    // npm integrity hashes are long base64, where any three-letter acronym shows up.
    if (/(^|\/)package-lock\.json$/.test(file)) {
      data = Buffer.from(buffer.toString('utf8').replace(/("integrity":\s*")sha\d+-[A-Za-z0-9+/=]+"/g, '$1"'));
    } else if (/(^|\/)app\/files\.json$/.test(file)) {
      data = Buffer.from(buffer.toString('utf8').replace(/"[A-Za-z0-9+/]{43}="/g, '""'));
    } else if (IMAGE.test(file)) {
      // In the compressed pixels of a large image, any short acronym shows up by chance.
      data = inspectImage(file, buffer).rest;
    } else if (author?.files.includes(file)) {
      data = Buffer.from(buffer.toString('utf8').replaceAll(author.name, ''));
    }
    for (const reading of readings(data)) {
      reading.text.split(/\r\n|\r|\n/).forEach((line, i) => {
        const at = reading.lines ? `${where}:${i + 1}` : `${where} (binary)`;
        for (const t of termsIn(line)) add(at, `personal term (line ${t.line} of the list)`);
        for (const [rule, re] of SECRET_RULES) {
          for (const m of line.matchAll(re)) if (!excused(file, rule, m[0])) add(at, rule);
        }
        for (const value of userPaths(line)) if (!excused(file, 'user path', value)) add(at, 'user path');
        for (const [rule, value] of personalData(line)) if (!excused(file, rule, value)) add(at, rule);
        if (/sourceMappingURL=data[:]/.test(line)) add(at, 'embedded source map');
      });
      gluedTerms(where, reading);
    }
  }

  /**
   * The whole file at once, in the glued form. Says in which line it begins, unless the line by line
   * reading has already said it.
   */
  function gluedTerms(where, { text, lines }) {
    const report = (term, at) => add(at, `personal term (line ${term.line} of the list)`);
    const plain = unescapeText(text);
    for (const version of new Set([text, plain, withoutMarkup(text), withoutMarkup(plain)])) {
      const glued = squeeze(version);
      for (const term of terms) {
        const at = term.glued.map((name) => glued.indexOf(name)).filter((i) => i >= 0);
        if (at.length === 0) continue;
        if (!lines) report(term, `${where} (binary)`);
        else if (!seenIn(where, term)) report(term, `${where}:${lineOf(version, Math.min(...at))}`);
      }
    }
    for (const opened of openBase64(text)) {
      const glued = squeeze(opened);
      for (const term of terms) if (term.glued.some((name) => glued.includes(name))) report(term, `${where} (base64)`);
    }
  }

  const seenIn = (where, term) =>
    findings.some((f) => f.where.startsWith(`${where}:`) && f.rule === `personal term (line ${term.line} of the list)`);

  /** Line of the letter that is number `index` in the glued form. */
  function lineOf(text, index) {
    let count = 0;
    const list = text.split(/\r\n|\r|\n/);
    const found = list.findIndex((line) => (count += squeeze(line).length) > index);
    return (found < 0 ? list.length - 1 : found) + 1;
  }

  function file(label, name, buffer, { source }) {
    const where = shown(label, name);
    for (const t of termsInName(name)) add(where, `personal term in the name (line ${t.line} of the list)`);
    for (const [rule, re] of source ? [...FORBIDDEN_NAMES, ...FORBIDDEN_IN_SOURCE] : FORBIDDEN_NAMES) {
      if (re.test(name)) add(where, rule);
    }
    if (IMAGE.test(name)) for (const rule of inspectImage(name, buffer).problems) add(where, rule);
    else if (buffer.includes(0)) add(where, 'unknown binary file');
    content(where, name, buffer);
  }

  return { findings, add, file, content, termsIn, termsInName, shown, usedExceptions };
}

// ---------------------------------------------------------------- folder, git and zip

function walk(dir, base = '') {
  const out = [];
  for (const entry of fs.readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (rel === '.git') continue;
    if (entry.isSymbolicLink()) out.push({ rel, link: true });
    else if (entry.isDirectory()) out.push(...walk(dir, rel));
    else out.push({ rel });
  }
  return out;
}

function scanGit(scanner, dir) {
  const git = (args, input) =>
    execFileSync('git', ['-C', dir, ...args], { input, maxBuffer: 1024 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
  const objects = git(['cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)'])
    .toString()
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split(' '));
  if (objects.length === 0) return;
  const out = git(['cat-file', '--batch'], objects.map((o) => o[0]).join('\n') + '\n');
  // Each blob's path gives its file's exception. A loose object, without a path, has no exception.
  const paths = new Map();
  for (const line of git(['-c', 'core.quotepath=false', 'rev-list', '--objects', '--all']).toString().split('\n')) {
    const space = line.indexOf(' ');
    if (space > 0) paths.set(line.slice(0, space), line.slice(space + 1));
  }
  // A forbidden name also applies to a file that existed only in history.
  const everPresent = git(['-c', 'core.quotepath=false', 'log', '--all', '--name-only', '--format=']).toString();
  for (const name of new Set(everPresent.split('\n').filter(Boolean))) {
    for (const t of scanner.termsInName(name)) scanner.add('git history', `personal term in a file name (line ${t.line} of the list)`);
    for (const [rule, re] of [...FORBIDDEN_NAMES, ...FORBIDDEN_IN_SOURCE]) {
      if (re.test(name)) scanner.add(scanner.shown('git history: ', name), rule);
    }
  }
  let at = 0;
  for (const [id, type] of objects) {
    const end = out.indexOf(10, at);
    const size = Number(out.toString('latin1', at, end).split(' ')[2]);
    const body = out.subarray(end + 1, end + 1 + size);
    at = end + 2 + size;
    const where = `git ${type} ${id.slice(0, 10)}`;
    if (type === 'tree') {
      for (const t of scanner.termsIn(body.toString('utf8'))) scanner.add(where, `personal term in a name of the history (line ${t.line} of the list)`);
      continue;
    }
    scanner.content(where, paths.get(id) ?? `.git/${type}`, body);
    if (type === 'commit' || type === 'tag') {
      for (const m of body.toString('utf8').matchAll(/^(?:author|committer|tagger) .*<([^>]*)>/gm)) {
        if (!NOREPLY_AUTHOR.test(m[1])) scanner.add(where, 'commit author without a noreply e-mail');
      }
    }
  }
  for (const ref of git(['for-each-ref', '--format=%(refname)']).toString().split('\n')) {
    for (const t of scanner.termsInName(ref)) scanner.add('git ref', `personal term in a branch or tag (line ${t.line} of the list)`);
  }
}

export function readZip(buffer) {
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('zip without a central directory');
  const count = buffer.readUInt16LE(end + 10);
  let at = buffer.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) throw new Error('zip64 is not checked');
  const comments = [buffer.subarray(end + 22)];
  const entries = [];
  let firstLocal = Infinity;
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('invalid central directory');
    const flags = buffer.readUInt16LE(at + 8);
    const method = buffer.readUInt16LE(at + 10);
    const packed = buffer.readUInt32LE(at + 20);
    const nameLength = buffer.readUInt16LE(at + 28);
    const extraLength = buffer.readUInt16LE(at + 30);
    const commentLength = buffer.readUInt16LE(at + 32);
    const local = buffer.readUInt32LE(at + 42);
    // PowerShell 5.1's Compress-Archive writes "\" in names.
    const name = buffer.toString('utf8', at + 46, at + 46 + nameLength).replace(/\\/g, '/');
    comments.push(buffer.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength + commentLength));
    at += 46 + nameLength + extraLength + commentLength;
    if (flags & 1) throw new Error('zip with a password is not checked');
    firstLocal = Math.min(firstLocal, local);
    if (name.endsWith('/')) continue;
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    comments.push(buffer.subarray(local + 30 + buffer.readUInt16LE(local + 26), start));
    const raw = buffer.subarray(start, start + packed);
    if (method !== 0 && method !== 8) throw new Error('unknown zip compression');
    entries.push({ name, data: method === 8 ? zlib.inflateRawSync(raw) : raw });
  }
  if (count > 0 && firstLocal !== 0) throw new Error('zip with data before the first file');
  return { entries, extras: Buffer.concat(comments) };
}

/** If gitleaks is installed, it also gives its opinion. Without it our own rules apply. */
function runGitleaks(scanner, dir, label) {
  if (spawnSync('gitleaks', ['version'], { stdio: 'ignore' }).error) return false;
  const config = path.join(SCRIPT_DIR, '..', '..', '.gitleaks.toml');
  const args = ['dir', dir, '--no-banner', '--redact', ...(fs.existsSync(config) ? ['--config', config] : [])];
  const res = spawnSync('gitleaks', args, { stdio: 'ignore' });
  if (res.status !== 0) scanner.add(label, `gitleaks reported something or failed (exit ${res.status})`);
  return true;
}

export function insideRepository(file) {
  let dir = path.dirname(file);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const up = path.dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
}

export function verify({ folders = [], zips = [], termsFile, withoutTerms = false, exceptionsFile, authorFile }) {
  if (folders.length + zips.length === 0) throw new Error('nothing to check: use --folder or --zip');
  let terms = [];
  if (!withoutTerms) {
    if (!termsFile) throw new Error('the list of terms is missing (--terms or LEVITATE_TERMS)');
    const resolved = fs.realpathSync(path.resolve(termsFile));
    if (insideRepository(resolved)) throw new Error('the term list is inside a git repository');
    terms = parseTerms(fs.readFileSync(resolved, 'utf8'));
    if (terms.length === 0) throw new Error('the term list is empty');
  }
  const exceptionsPath = exceptionsFile ?? path.join(SCRIPT_DIR, 'leak-gate-exceptions.json');
  const exceptions = fs.existsSync(exceptionsPath) ? JSON.parse(fs.readFileSync(exceptionsPath, 'utf8')) : [];
  const author = JSON.parse(fs.readFileSync(authorFile ?? path.join(SCRIPT_DIR, 'leak-gate-author.json'), 'utf8'));
  const scanner = createScanner({ terms, exceptions, author });
  let files = 0;
  let gitleaks = false;

  for (const folder of folders) {
    const label = folders.length > 1 ? `${path.basename(folder)}/` : '';
    const list = walk(folder);
    if (list.length === 0) throw new Error('empty folder');
    for (const item of list) {
      if (item.link) scanner.add(scanner.shown(label, item.rel), 'symbolic link');
      else scanner.file(label, item.rel, fs.readFileSync(path.join(folder, item.rel)), { source: true });
      files += 1;
    }
    if (fs.existsSync(path.join(folder, '.git'))) scanGit(scanner, folder);
    gitleaks = runGitleaks(scanner, folder, `${label}folder`) || gitleaks;
  }

  for (const zip of zips) {
    const { entries, extras } = readZip(fs.readFileSync(zip));
    if (entries.length === 0) throw new Error('zip vazio');
    scanner.content('zip (comments and extra fields)', 'zip', extras);
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-trava-'));
    try {
      for (const { name, data } of entries) {
        // The package's first folder carries the version in its name; the exceptions apply without it.
        const rel = name.replace(/^Levitate-[^/]+\//, '');
        files += 1;
        if (DEPENDENCY.test(rel)) {
          // Public code by others, full of author and example e-mail: instead of looking for personal data
          // in it, the release gate requires it to be what npm installed here, byte for byte.
          const installed = path.join(ROOT, rel.slice('app/'.length));
          const same = !rel.split('/').includes('..') && fs.existsSync(installed) && fs.readFileSync(installed).equals(data);
          if (!same) scanner.add(scanner.shown('zip:', rel), 'dependency different from the one npm installed');
          continue;
        }
        // The `shared` package is ours and goes in node_modules, where Node looks for it.
        scanner.file('zip:', rel.replace(OWN_MODULE, 'app/packages/shared/'), data, { source: false });
        if (!rel.split('/').includes('..') && !path.isAbsolute(rel)) {
          const target = path.join(temp, rel);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, data);
        }
      }
      gitleaks = runGitleaks(scanner, temp, 'zip') || gitleaks;
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }

  return { findings: scanner.findings, files, terms: terms.length, gitleaks };
}

function main(argv) {
  const folders = [];
  const zips = [];
  let termsFile = process.env.LEVITATE_TERMS?.trim() || undefined;
  let withoutTerms = false;
  for (let i = 0; i < argv.length; i += 1) {
    const value = () => {
      if (!argv[i + 1]) throw new Error(`${argv[i]} needs a value`);
      return argv[(i += 1)];
    };
    if (argv[i] === '--folder') folders.push(path.resolve(value()));
    else if (argv[i] === '--zip') zips.push(path.resolve(value()));
    else if (argv[i] === '--terms') termsFile = value();
    else if (argv[i] === '--no-personal-terms') withoutTerms = true;
    else throw new Error(`unknown option: ${argv[i]}`);
  }
  const result = verify({ folders, zips, termsFile, withoutTerms });
  if (withoutTerms) console.warn('WARNING: personal terms were NOT checked. This does not clear a publication.');
  console.log(`gitleaks: ${result.gitleaks ? 'used' : 'not installed, only the built-in rules'}.`);
  if (result.findings.length === 0) {
    console.log(`leak-gate: no findings (${result.files} files, ${result.terms} personal terms).`);
    return 0;
  }
  console.error(`leak-gate: FAILED, ${result.findings.length} finding(s)`);
  for (const f of result.findings) console.error(`- ${f.where}: ${f.rule}`);
  return 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    // Only our own message: the system error may carry a path or content.
    console.error(`leak-gate: FAILED, could not check (${err.code ?? err.message})`);
    process.exitCode = 2;
  }
}
