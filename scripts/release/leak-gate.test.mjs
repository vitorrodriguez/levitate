// Plants a leak of each type and checks that the release gate fails without repeating what it found. The
// leaks are assembled in pieces so this file does not fail itself.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { verify } from './leak-gate.mjs';

const SCRIPT = fileURLToPath(new URL('./leak-gate.mjs', import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-teste-trava-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const j = (...parts) => parts.join('');
// Made-up list, for this test only.
const TERMS = ['Zulmira Quintanilha', 'Quasar Biscoitos', '=Uxu', 'Cidade de Brejópolis'];
const termsFile = path.join(root, 'termos.txt');
fs.writeFileSync(termsFile, `# lista de teste\n${TERMS.join('\n')}\n`);

let n = 0;
function folderWith(files) {
  const dir = path.join(root, `pasta${(n += 1)}`);
  for (const [name, content] of Object.entries({ 'LEIA.md': 'texto limpo\n', ...files })) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

function run(args, env = {}) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, LEVITATE_TERMS: '', ...env },
  });
  return { code: res.status, out: `${res.stdout}${res.stderr}` };
}

const check = (dir) => run(['--terms', termsFile, '--folder', dir]);

function assertCaught(result, rule, secret) {
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, rule);
  assert.ok(!result.out.toLowerCase().includes(secret.toLowerCase()), 'the output repeated what it found');
}

function crc(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

function png(extra) {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc(body), body.length + 4);
    return out;
  };
  const header = Buffer.from('000000010000000108020000 00'.replace(/ /g, ''), 'hex');
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    ...(extra ? [chunk(extra, Buffer.from('Author\0alguem'))] : []),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc(4))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** One-pixel GIF, with loop. `extra` goes in before the image; `pixels`, in place of its data. */
function gif({ extra = '', pixels = Buffer.from('024401', 'hex') } = {}) {
  return Buffer.concat([
    Buffer.from('474946383961010001008000000000 00ffffff'.replace(/ /g, ''), 'hex'),
    Buffer.from('21ff0b4e45545343415045322e300301000000', 'hex'),
    Buffer.from(extra, 'hex'),
    Buffer.from('21f9040000000000', 'hex'),
    Buffer.from('2c00000000010001000002', 'hex'),
    Buffer.from([pixels.length]),
    pixels,
    Buffer.from('003b', 'hex'),
  ]);
}
/** Header of a font and `body` bytes; `meta` declares the block where a font carries free text. */
const woff2 = ({ body = 4, meta = 0, extra = '' } = {}) => {
  const out = Buffer.concat([Buffer.alloc(48), Buffer.alloc(body, 1)]);
  out.write('wOF2');
  out.writeUInt32BE(out.length, 8);
  out.writeUInt32BE(meta, 28);
  return Buffer.concat([out, Buffer.from(extra)]);
};
const gifComment = (text) => `21fe${Buffer.from([text.length]).toString('hex')}${Buffer.from(text).toString('hex')}00`;

/** Minimal zip, with "\" in names as Compress-Archive writes. */
function zipWith(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name.replace(/\//g, '\\'));
    const data = Buffer.from(content);
    const packed = zlib.deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    local.copy(entry, 10, 8, 10);
    local.copy(entry, 16, 14, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, packed);
    central.push(entry, nameBuf);
    offset += 30 + nameBuf.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const file = path.join(root, `pacote${(n += 1)}.zip`);
  fs.writeFileSync(file, Buffer.concat([...locals, directory, end]));
  return file;
}

describe('leak gate: clean case', () => {
  it('finds a term however it is written: glued, split, marked, encoded or in another order', () => {
    const [name, shop] = TERMS;
    const [first, last] = name.split(' ');
    const base64 = (text, encoding = 'utf8') => Buffer.from(text, encoding).toString('base64');
    const ways = {
      glued: `const x = "${first}${last}"`,
      site: `https://${shop.replace(' ', '').toLowerCase()}.example`,
      'two-lines': `one\n// made for ${first}\n// ${last} in 2026`,
      bold: `${first} **${last}**`,
      tag: `${first} <b class="x">${last}</b>`,
      order: `${last}, ${first}`,
      invisible: `${first.slice(0, 3)}\u200b${first.slice(3)}\u00ad ${last}`,
      entity: `${first}&nbsp;${last}`,
      slash: `${first}/${last}`,
      escaped: `"${first}\\n${last}"`,
      base64: `x = "${base64(`author: ${name}`)}"`,
      'base64-lines': base64(`${'filling '.repeat(9)}${name}${' end'.repeat(20)}`).replace(/.{76}/g, '$&\n'),
      'base64-utf16': base64(name, 'utf16le'),
      'base64-inside': `data:text/plain;base64,${base64(`a${name}`)}`,
    };
    for (const [way, text] of Object.entries(ways)) {
      const result = check(folderWith({ [`${way}.md`]: text }));
      assertCaught(result, new RegExp(`${way}\\.md[^\\n]*personal term \\(line \\d`), first);
      assert.ok(!result.out.toLowerCase().includes(last.toLowerCase()), way);
      if (way === 'two-lines') assert.match(result.out, /two-lines\.md:2:/, 'the line where it begins');
    }
    assertCaught(check(folderWith({ [`${first}${last}.md`]: 'x' })), /path omitted.*personal term in the name/, first);
  });

  it('the harder reading does not accuse common text', () => {
    const clean = check(folderWith({
      // A short term glued by chance, the words of a term far apart, and base64 of something else.
      'a.md': `luxuoso, buxuda. ${TERMS[0].split(' ')[0]} e outra pessoa, ${TERMS[0].split(' ')[1]} depois.`,
      'b.md': Buffer.from('nothing of anyone in here, only a long text').toString('base64'),
      'c.md': '-8.76 e -63.90; "d": "M-1.5,-2.5L-3.1234,-4.5678"; 1769999991234; 0.69999991234; v1.69.99999',
    }));
    assert.equal(clean.code, 0, clean.out);
  });

  it('the folder of a company in OneDrive', () => {
    assertCaught(check(folderWith({ 'a.md': j('em OneDrive', ' - Padaria Aurora\\Notas') })), /a\.md:1: user path/, 'aurora');
    const clean = check(folderWith({ 'a.md': 'OneDrive - <empresa>\nOneDrive - Personal\nOneDrive, -1' }));
    assert.equal(clean.code, 0, clean.out);
  });

  it('phone glued, with no word before it, and coordinates', () => {
    assertCaught(check(folderWith({ 'a.md': j('ligue 699', '99991234 hoje') })), /a\.md:1: phone/, '99991234');
    assertCaught(check(folderWith({ 'a.md': j('local: -8.76', '1234, -63.90', '1234') })), /a\.md:1: coordinates/, '761234');
  });

  it('passes with text, examples and image without metadata', () => {
    const dir = folderWith({
      'a.ts': j("const p = 'C:\\\\Users\\\\u\\\\doc.pdf'; // /home/user/x e pessoa", '@', 'example.com\n'),
      'icone.png': png(),
      'respaldo.md': 'respaldo, uxuriante, pacote@1.2.3\n',
    });
    const res = check(dir);
    assert.equal(res.code, 0, res.out);
  });
});

describe('leak gate: the name of the author', () => {
  const authorFile = path.join(root, 'author.json');
  fs.writeFileSync(authorFile, JSON.stringify({ name: 'Zulmira Quintanilha', files: ['LICENSE'] }));
  const found = (files) => verify({ folders: [folderWith(files)], termsFile, authorFile }).findings.map((f) => f.where);

  it('passes in the file the author signs, and only there', () => {
    assert.deepEqual(found({ LICENSE: 'Copyright Zulmira Quintanilha and others\n' }), []);
    assert.deepEqual(found({ LICENSE: 'ok\n', 'a.md': 'by Zulmira Quintanilha\n' }), ['a.md:1']);
  });

  it('written another way, or beside another term, still counts', () => {
    assert.deepEqual(found({ LICENSE: 'ok\nzulmira.quintanilha\n' }), ['LICENSE:2']);
    assert.deepEqual(found({ LICENSE: 'Zulmira Quintanilha, Quasar Biscoitos\n' }), ['LICENSE:1']);
  });
});

describe('leak gate: images', () => {
  it('the two fonts of the panel pass, and neither one byte off nor any other font does', () => {
    const dir = fileURLToPath(new URL('../../packages/extension/public/fonts', import.meta.url));
    const fonts = fs.readdirSync(dir).filter((name) => name.endsWith('.woff2'));
    assert.equal(fonts.length, 2);
    for (const name of fonts) {
      const font = fs.readFileSync(path.join(dir, name));
      const clean = check(folderWith({ [name]: font }));
      assert.equal(clean.code, 0, clean.out);
      font[font.length - 9] ^= 1;
      assertCaught(check(folderWith({ [name]: font })), /not one of the known ones/, 'zzzz');
    }
    assertCaught(check(folderWith({ 'schibsted-grotesk-latin.woff2': woff2() })), /not one of the known ones/, 'zzzz');
  });

  it('a clean GIF passes, and what looks like a term inside the pixels does not count', () => {
    const res = check(folderWith({ 'a.gif': gif(), 'b.gif': gif({ pixels: Buffer.from(' uxu ') }) }));
    assert.equal(res.code, 0, res.out);
  });
  it('a GIF cut in the middle fails', () => assertCaught(check(folderWith({ 'a.gif': gif().subarray(0, 40) })), /does not match its extension/, 'zzzz'));
  it('webp still has no reader', () => assertCaught(check(folderWith({ 'a.webp': 'RIFF0000WEBP' })), /cannot check/, 'zzzz'));
});

describe('release gate: without a list it fails', () => {
  const dir = folderWith({});
  it('without --terms', () => assert.equal(run(['--folder', dir]).code, 2));
  it('list that does not exist', () => assert.equal(run(['--terms', path.join(root, 'nao-ha'), '--folder', dir]).code, 2));
  it('empty list', () => {
    const empty = path.join(root, 'vazia.txt');
    fs.writeFileSync(empty, '# nada\n');
    assert.equal(run(['--terms', empty, '--folder', dir]).code, 2);
  });
  it('list inside a repository', () => {
    const repo = folderWith({ 'termos.txt': 'Zulmira\n' });
    fs.mkdirSync(path.join(repo, '.git'));
    assert.equal(run(['--terms', path.join(repo, 'termos.txt'), '--folder', dir]).code, 2);
  });
  it('list through environment variable counts', () => assert.equal(run(['--folder', dir], { LEVITATE_TERMS: termsFile }).code, 0));
});

const SECRET = j('a1b2c3d4', 'e5f6a7b8'.repeat(7));
const NAME = 'Zulmira Quintanilha';
const CASES = [
  ['term with another separator', 'a.md', 'por zulmira_quintanilha', /personal term/, 'quintanilha'],
  ['term without accents', 'a.md', 'mora na cidade de brejopolis', /personal term/, 'brejopolis'],
  ['term with a decomposed accent', 'a.md', 'Cidade de Brejópolis'.normalize('NFD'), /personal term/, 'brej'],
  ['term with an escape', 'a.json', '{"c":"Cidade de Brej\\u00f3polis"}', /personal term/, 'polis'],
  ['short term as a word', 'a.md', 'loja uxu aqui', /personal term/, ' uxu '],
  ['term in UTF-16', 'a.txt', Buffer.from(NAME, 'utf16le'), /personal term/, 'quintanilha'],
  ['term inside a binary', 'b.png', Buffer.concat([png(), Buffer.from(NAME)]), /personal term/, 'quintanilha'],
  ['term in the file name', 'docs/Quasar-Biscoitos.md', 'ok', /personal term in the name/, 'quasar'],
  ['private key', 'a.txt', j('-----BEGIN RSA PRIVATE', ' KEY-----'), /private key/, 'RSA PRIVATE'],
  ['Levitate token', 'a.ts', `const t = '${SECRET}';`, /64 hexadecimal/, SECRET],
  ['GitHub token', 'a.ts', j('ghp', '_', 'Ab3'.repeat(12)), /GitHub token/, 'Ab3Ab3'],
  ['Google key', 'a.ts', j('AI', 'za', 'Sy0'.repeat(12).slice(0, 35)), /Google key/, 'Sy0Sy0'],
  ['AWS key', 'a.ts', j('AK', 'IA', 'ABCDEFGH12345678'), /AWS key/, 'ABCDEFGH'],
  ['sk- key', 'a.ts', j('sk', '-ant-', 'abc123'.repeat(6)), /sk- key/, 'abc123abc'],
  ['JWT', 'a.ts', j('ey', 'Jhbbbbbbbbbb.ey', 'Jzdccccccccc.sigddddddddd'), /JWT/, 'sigdddd'],
  ['assigned secret', 'a.ts', j('api_key', ': "', 'q1w2e3r4t5'.repeat(3), '"'), /assigned secret/, 'q1w2e3r4t5'],
  ['.env', '.env', 'X=1', /\.env file/, 'X=1'],
  ['config.json', 'x/config.json', '{}', /configuration with a token/, '{}'],
  ['audit.jsonl', 'audit.jsonl', '{}', /activity log/, '{}'],
  ['rotated audit log', 'audit.jsonl.1', '{}', /activity log/, '{}'],
  ['model list', 'models-cache.json', '{}', /model list/, '{}'],
  ['exported conversation', 'levitate-backup-1.json', '{}', /exported conversation/, '{}'],
  ['diary', 'coordenacao/DIARIO.md', 'x', /internal diary or coordination/, 'xx'],
  ['dist', 'packages/a/dist/i.js', 'x', /generated folder/, 'xx'],
  ['release in the root', 'release/a.txt', 'x', /generated folder/, 'xx'],
  ['source map', 'a.js.map', '{}', /source map/, '{}'],
  ['embedded source map', 'a.js', j('//# sourceMapping', 'URL=data:application/json;base64,e30='), /embedded source map/, 'e30='],
  ['Windows path', 'a.js', j('C:\\', 'Users\\', 'Zeferino Prado\\proj'), /user path/, 'Zeferino'],
  ['escaped Windows path', 'a.json', j('"c:\\\\', 'users\\\\', 'zeferino\\\\x"'), /user path/, 'zeferino'],
  ['macOS path', 'a.js', j('/Us', 'ers/zeferino/proj'), /user path/, 'zeferino'],
  ['Linux path', 'a.js', j('file:///ho', 'me/zeferino/proj'), /user path/, 'zeferino'],
  ['path inside a binary', 'b.png', Buffer.concat([png(), Buffer.from(j('C:\\', 'Users\\', 'zeferino\\a'))]), /user path/, 'zeferino'],
  ['Git Bash path', 'a.sh', j('cd /c/Us', 'ers/zeferino/proj'), /user path/, 'zeferino'],
  ['WSL path', 'a.sh', j('/mnt/c/Us', 'ers/zeferino/proj'), /user path/, 'zeferino'],
  ['PNG metadata', 'i.png', png('tEXt'), /metadado de imagem/, 'alguem'],
  ['comment in a GIF', 'i.gif', gif({ extra: gifComment('feito por alguem') }), /metadado de imagem \(GIF\)/, 'alguem'],
  ['term in a GIF comment', 'i.gif', gif({ extra: gifComment(NAME) }), /personal term/, 'quintanilha'],
  ['data after the GIF', 'i.gif', Buffer.concat([gif(), Buffer.from(NAME)]), /data after the end/, 'quintanilha'],
  ['EXIF JPEG', 'f.jpg', Buffer.from('ffd8ffe100064578696600ffd9'.replace('00ffd9', 'ffd9'), 'hex'), /metadado de imagem/, 'Exif'],
  ['font metadata', 'f.woff2', woff2({ meta: 48 }), /font metadata/, 'zzzz'],
  ['data after the font', 'f.woff2', woff2({ extra: NAME }), /data after the end of the font/, 'quintanilha'],
  ['binary with the name of a font', 'f.woff2', Buffer.from([1, 0, 2]), /does not match its extension/, 'zzzz'],
  ['font with another name', 'f.bin', woff2(), /unknown binary/, 'zzzz'],
  ['unknown binary', 'a.bin', Buffer.from([1, 0, 2]), /unknown binary/, 'zzzz'],
  ['e-mail', 'a.md', j('fale com zeferino', '@', 'provedor.com.br'), /e-mail/, 'zeferino'],
  ['CPF', 'a.md', j('123.456', '.789-09'), /CPF/, '789-09'],
  ['CNPJ', 'a.md', j('12.345.678', '/0001-95'), /CNPJ/, '0001-95'],
  ['CPF without dots', 'a.md', j('cpf: ', '123456', '78909'), /CPF/, '78909'],
  ['phone', 'a.md', j('(11) 9', '9999-1234'), /phone/, '1234'],
  ['international phone', 'a.md', j('+55 11 9', '9999-1234'), /phone/, '9999'],
];

describe('release gate: leak planted in the folder', () => {
  for (const [title, name, content, rule, secret] of CASES) {
    it(title, () => assertCaught(check(folderWith({ [name]: content })), rule, secret));
  }
});

describe('release gate: an exception is per file, rule and value', () => {
  const value = j('123.456', '.789-09');
  const file = 'packages/bridge/test/audit.test.ts';
  it('the test value passes in its file', () => {
    const res = check(folderWith({ [file]: value }));
    assert.equal(res.code, 0, res.out);
  });
  it('and fails in another file', () => assertCaught(check(folderWith({ 'outro.ts': value })), /CPF/, value));
  it('another value fails in the same file', () => {
    const other = j('987.654', '.321-00');
    assertCaught(check(folderWith({ [file]: other })), /CPF/, other);
  });
  it('the exception does not apply to a personal term', () => {
    assertCaught(check(folderWith({ [file]: 'Zulmira Quintanilha' })), /personal term/, 'quintanilha');
  });
});

describe('release gate: git history', () => {
  const repo = (email, message, files = {}) => {
    const dir = folderWith(files);
    const git = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.name', 'Teste');
    git('config', 'user.email', email);
    git('config', 'core.autocrlf', 'false');
    git('add', '-A');
    git('commit', '-q', '--no-verify', '-m', message);
    return { dir, git };
  };
  const noreply = '1+x@users.noreply.github.com';

  it('commit with noreply passes', () => {
    const res = check(repo(noreply, 'inicial').dir);
    assert.equal(res.code, 0, res.out);
  });
  it('author with personal e-mail', () => {
    assertCaught(check(repo(j('zeferino', '@', 'provedor.com'), 'inicial').dir), /commit author/, 'zeferino');
  });
  it('the file\'s exception applies in its history', () => {
    const files = { 'packages/bridge/test/audit.test.ts': j('123.456', '.789-09') };
    const res = check(repo(noreply, 'inicial', files).dir);
    assert.equal(res.code, 0, res.out);
  });
  it('forbidden file that exists only in history', () => {
    const { dir, git } = repo(noreply, 'inicial', { 'config.json': '{}' });
    git('rm', '-q', 'config.json');
    git('commit', '-q', '--no-verify', '-m', 'apaga');
    assertCaught(check(dir), /configuration with a token/, '{}');
  });
  it('term in the message', () => assertCaught(check(repo(noreply, `por ${NAME}`).dir), /personal term/, 'quintanilha'));
  it('deleted file that stayed in history', () => {
    const { dir, git } = repo(noreply, 'inicial', { 'velho.md': `${NAME}\n` });
    git('rm', '-q', 'velho.md');
    git('commit', '-q', '--no-verify', '-m', 'apaga');
    assertCaught(check(dir), /git blob/, 'quintanilha');
  });
});

describe('leak gate: zip', () => {
  const checkZip = (files) => run(['--terms', termsFile, '--zip', zipWith(files)]);
  const inside = (name) => `Levitate-9.9.9-test/${name}`;

  it('clean zip passes, with dist', () => {
    const res = checkZip({ [inside('app/packages/a/dist/i.js')]: 'export {};' });
    assert.equal(res.code, 0, res.out);
  });
  for (const [title, name, content, rule, secret] of CASES.filter((c) => !['dist', 'release in the root'].includes(c[0]))) {
    it(title, () => assertCaught(checkZip({ [inside(name)]: content }), rule, secret));
  }
  it('junk in place of the zip fails', () => {
    const file = path.join(root, 'quebrado.zip');
    fs.writeFileSync(file, 'isto não é um zip');
    assert.equal(run(['--terms', termsFile, '--zip', file]).code, 2);
  });
});
