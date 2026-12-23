/**
 * What arrives from the network: signature, address, size, time and hostile zip. Each attack has its case.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type http from 'node:http';
import https from 'node:https';
import { describe, it, mock } from 'node:test';
import type { UpdateErrorCode } from '@agy-chrome/shared';
import { compareVersions, VERSION_FORMAT } from '@agy-chrome/shared';
import { assertAllowedUrl, download, isRepositoryUrl } from '../src/update-download.js';
import { UpdateError } from '../src/update-error.js';
import { assertPackageBytes, ENVELOPE_FORMAT, openEnvelope, sealEnvelope } from '../src/update-manifest.js';
import { openUrl } from '../src/update-transport.js';
import { crc32, readZip } from '../src/update-zip.js';
import {
  abrir,
  arquivosDoPacote,
  manifesto,
  pacote,
  parDeChaves,
  programa,
  REPO,
  servidorDeRelease,
  writeZip,
  type Arquivo,
} from './update-helpers.js';

const recusa = (code: UpdateErrorCode, detail?: RegExp) => (err: unknown) => {
  assert.ok(err instanceof UpdateError, String(err));
  assert.equal(err.code, code, err.message);
  if (detail) assert.match(err.detail, detail);
  return true;
};

describe('update: signature', () => {
  const dono = parDeChaves();
  const outro = parDeChaves();
  const texto = manifesto('0.9.0', Buffer.from('zip'));
  const abre = (envelope: string, keys = [dono.publicKey]) => openEnvelope(envelope, keys);

  it('accepts the owner\'s, and that of the backup key', () => {
    assert.equal(abre(sealEnvelope(texto, dono.privateKey)).version, '0.9.0');
    assert.equal(abre(sealEnvelope(texto, outro.privateKey), [dono.publicKey, outro.publicKey]).version, '0.9.0');
  });

  it('refuses that of another key, and any when there is no key', () => {
    assert.throws(() => abre(sealEnvelope(texto, outro.privateKey)), recusa('signature'));
    assert.throws(() => abre(sealEnvelope(texto, dono.privateKey), []), recusa('signature'));
  });

  it('refuses a manifest changed after signing', () => {
    const envelope = JSON.parse(sealEnvelope(texto, dono.privateKey)) as Record<string, string>;
    envelope.manifest = envelope.manifest!.replace('0.9.0', '0.9.1');
    assert.throws(() => abre(JSON.stringify(envelope)), recusa('signature'));
  });

  it('refuses a signature made for another purpose, without the context', () => {
    const signature = crypto.sign(null, Buffer.from(texto), dono.privateKey).toString('base64');
    assert.throws(() => abre(JSON.stringify({ format: ENVELOPE_FORMAT, manifest: texto, signature })), recusa('signature'));
  });

  it('refuses text that is not an envelope', () => {
    for (const lixo of ['', 'null', '[]', '<html>', '{"format":"outro"}', '{"format":"levitate-update-1","manifest":{}}']) {
      assert.throws(() => abre(lixo), recusa('signature'), lixo);
    }
  });

  it('even signed, the manifest must be in the format', () => {
    const zip = Buffer.from('zip');
    const ok = JSON.parse(manifesto('0.9.0', zip)) as { package: Record<string, unknown> };
    const ruins = [
      manifesto('0.9', zip),
      manifesto('0.9.0-beta', zip),
      manifesto('../../x', zip),
      manifesto('0.9.0', zip, { package: { ...ok.package, name: '../../levitate.zip' } }),
      manifesto('0.9.0', zip, { package: { ...ok.package, size: 10 ** 9 } }),
      manifesto('0.9.0', zip, { package: { ...ok.package, sha256: 'x' } }),
      manifesto('0.9.0', zip, { minNode: '20' }),
      manifesto('0.9.0', zip, { notes: { pt: ['x'.repeat(5_000)], en: [] } }),
    ];
    for (const ruim of ruins) assert.throws(() => abre(sealEnvelope(ruim, dono.privateKey)), recusa('damaged'), ruim);
  });

  it('the zip has to be the signed one, byte by byte', () => {
    const zip = Buffer.from('conteúdo');
    const { package: esperado } = abre(sealEnvelope(manifesto('0.9.0', zip), dono.privateKey));
    assertPackageBytes(zip, esperado);
    assert.throws(() => assertPackageBytes(Buffer.from('conteúdO'), esperado), recusa('damaged'));
    assert.throws(() => assertPackageBytes(Buffer.concat([zip, zip]), esperado), recusa('damaged'));
  });

  it('compares versions by number, not by text', () => {
    assert.ok(compareVersions('0.10.0', '0.9.9') > 0);
    assert.ok(compareVersions('0.8.0', '0.8.1') < 0);
    assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
    for (const ruim of ['1.2', '1.2.3.4', 'v1.2.3', '01.2.3', '1.2.3 ', '999999.0.0']) assert.ok(!VERSION_FORMAT.test(ruim), ruim);
  });
});

describe('update: network', () => {
  const limites = { maxBytes: 1_000, totalMs: 3_000, idleMs: 300 };
  const com = async (handler: http.RequestListener, run: (get: (o?: object) => Promise<Buffer>, pedidos: string[]) => Promise<void>) => {
    const server = await servidorDeRelease(handler);
    try {
      await run((o = {}) => download(`${REPO}/x`, { ...limites, transport: server.transport, ...o }), server.pedidos);
    } finally {
      await server.fechar();
    }
  };
  const manda = (destino: string): http.RequestListener => (_req, res) => void res.writeHead(302, { Location: destino }).end();

  it('follows the path GitHub uses and reports progress', async () => {
    const vistos: number[] = [];
    await com(
      (req, res) => {
        if (req.headers.host === 'github.com' && req.url === '/exemplo/levitate/x') manda('/exemplo/levitate/y')(req, res);
        else if (req.headers.host === 'github.com') manda('https://release-assets.githubusercontent.com/z?sig=1')(req, res);
        else res.end('corpo');
      },
      async (get) => assert.equal((await get({ onProgress: (n: number) => vistos.push(n) })).toString(), 'corpo')
    );
    assert.deepEqual(vistos, [5]);
  });

  it('does not leave GitHub\'s servers or HTTPS', async () => {
    const fora = [
      'http://github.com/exemplo/levitate/x',
      'https://github.com.exemplo.test/x',
      'https://exemplo.test/x',
      'https://127.0.0.1/x',
      'https://github.com:8443/x',
      'https://a:b@github.com/x',
      'https://raw.githubusercontent.com/x',
      'file:///etc/passwd',
    ];
    for (const destino of fora) {
      assert.throws(() => assertAllowedUrl(new URL(destino)), recusa('server', /address refused/), destino);
      await com(manda(destino), async (get, pedidos) => {
        await assert.rejects(get(), recusa('server', /address refused/), destino);
        assert.equal(pedidos.length, 1, 'the destination must not even receive the request');
      });
    }
  });

  it('gives up on a redirect that is endless, has no destination or is invalid', async () => {
    await com(manda('/exemplo/levitate/x'), async (get, pedidos) => {
      await assert.rejects(get(), recusa('server', /too many redirects/));
      assert.equal(pedidos.length, 6);
    });
    await com((_req, res) => void res.writeHead(302).end(), async (get) => assert.rejects(get(), recusa('server', /without a destination/)));
    await com(manda('https://['), async (get) => assert.rejects(get(), recusa('server', /invalid/)));
  });

  it('an error response does not become a package', async () => {
    await com((_req, res) => void res.writeHead(404).end('nada'), async (get) => assert.rejects(get(), recusa('server', /404/)));
  });

  it('stops at the size cap, announced or not', async () => {
    const grande = Buffer.alloc(5_000);
    await com((_req, res) => void res.writeHead(200, { 'Content-Length': 5_000 }).end(grande), async (get) =>
      assert.rejects(get(), recusa('damaged', /larger/))
    );
    let enviados = 0;
    await com(
      (_req, res) => {
        const timer = setInterval(() => res.write(Buffer.alloc(400)) && (enviados += 1), 5);
        res.on('close', () => clearInterval(timer));
      },
      async (get) => assert.rejects(get(), recusa('damaged', /larger/))
    );
    assert.ok(enviados < 20, `continuou recebendo: ${enviados}`);
  });

  it('stops when the response stalls, trickles or is cut off', async () => {
    // Silent, whether or not it has started answering, it gives up before the total deadline, which is 3 s
    // here.
    for (const comeca of [(res: http.ServerResponse) => res.write('a'), (res: http.ServerResponse) => res.flushHeaders()]) {
      const inicio = Date.now();
      await com((_req, res) => void comeca(res), async (get) => assert.rejects(get(), recusa('too_slow')));
      assert.ok(Date.now() - inicio < 1_500, 'waited for the whole time limit');
    }
    await com(() => {}, async (get) => assert.rejects(get({ totalMs: 200 }), recusa('too_slow')));
    await com(
      (_req, res) => {
        const timer = setInterval(() => res.write('a'), 50);
        res.on('close', () => clearInterval(timer));
      },
      async (get) => assert.rejects(get({ totalMs: 400 }), recusa('too_slow'))
    );
    await com(
      (_req, res) => {
        res.writeHead(200, { 'Content-Length': 100 }).write('a');
        setTimeout(() => res.destroy(), 50);
      },
      async (get) => assert.rejects(get(), recusa('offline'))
    );
  });

  it('sends nothing that identifies the person or the version', async () => {
    const request = mock.method(https, 'request', () => {
      throw new Error('sem rede no teste');
    });
    await assert.rejects(openUrl(new URL(`${REPO}/x`), AbortSignal.timeout(1_000)));
    request.mock.restore();
    const [url, options] = request.mock.calls[0]!.arguments as unknown as [URL, { method: string; headers: object }];
    assert.equal(url.href, `${REPO}/x`);
    assert.equal(options.method, 'GET');
    assert.deepEqual(options.headers, { 'User-Agent': 'Levitate', Accept: '*/*' });
  });

  it('only accepts a GitHub repository address', () => {
    assert.ok(isRepositoryUrl(REPO));
    for (const ruim of ['', 'http://github.com/a/b', 'https://github.com/a', `${REPO}/`, 'https://github.com/a/..', `${REPO}?x`, 'https://exemplo.test/a/b']) {
      assert.ok(!isRepositoryUrl(ruim), ruim);
    }
  });
});

/** Writes a zip with the requested defect. The project's one does not know how to get it wrong. */
function zipTorto(
  files: Array<{ name: string; data?: Buffer; size?: number; mode?: number; flags?: number; method?: number; localName?: string; extra?: number }>,
  { sobra = 0, comentario = 0 } = {}
): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let at = 0;
  for (const f of files) {
    const data = f.data ?? Buffer.from('x');
    const name = Buffer.from(f.name, 'latin1');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(f.flags ?? 0, 6);
    local.writeUInt16LE(f.method ?? 0, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(f.size ?? data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50);
    local.copy(head, 8, 6, 30);
    head.writeUInt16LE(f.extra ?? 0, 30);
    head.writeUInt32LE(((f.mode ?? 0o100644) * 0x10000) >>> 0, 38);
    head.writeUInt32LE(at, 42);
    const extra = Buffer.alloc(f.extra ?? 0);
    locals.push(local, Buffer.from(f.localName ?? f.name, 'latin1'), data);
    central.push(head, name, extra);
    at += 30 + name.length + data.length;
  }
  const index = Buffer.concat(central);
  const end = Buffer.alloc(22 + comentario);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(at + sobra, 16);
  end.writeUInt16LE(comentario, 20);
  return Buffer.concat([...locals, Buffer.alloc(sobra), index, end]);
}

describe('update: hostile zip', () => {
  const limites = { maxFiles: 10, maxFileBytes: 1_000, maxTotalBytes: 2_000 };
  const ler = (zip: Buffer) => readZip(zip, limites).map((e) => [e.name, e.read().toString()]);

  it('reads what the packer writes, and the crooked zip with no defect', () => {
    const files = [{ name: 'a/b.js', data: Buffer.from('aaaa'.repeat(50)) }, { name: 'c.js', data: Buffer.alloc(0) }];
    assert.deepEqual(ler(writeZip(files)), files.map((f) => [f.name, f.data.toString()]));
    assert.deepEqual(ler(zipTorto([{ name: 'a.js' }, { name: 'b.js' }])), [['a.js', 'x'], ['b.js', 'x']]);
  });

  const nomes: Array<[string, string, RegExp]> = [
    ['caminho absoluto', '/etc/passwd', /name not allowed/],
    ['letra de unidade', 'C:/x.js', /name not allowed/],
    ['`..` no começo', '../x.js', /name not allowed/],
    ['`..` no meio', 'a/../../x.js', /name not allowed/],
    ['barra invertida', 'a\\..\\x.js', /name not allowed/],
    ['fluxo alternativo do NTFS', 'a.js:oculto', /name not allowed/],
    ['nome vazio no meio', 'a//x.js', /name not allowed/],
    ['pasta', 'a/', /name not allowed/],
    ['byte nulo', 'a.js\0.png', /name not allowed/],
    ['acento, que muda de forma entre sistemas', 'a\xe9.js', /name not allowed/],
    ['aparelho do Windows', 'nul', /reserved name/],
    ['aparelho com extensão', 'a/COM1.js', /reserved name/],
    ['ponto no fim', 'a.js.', /reserved name/],
    ['espaço no fim', 'a.js ', /reserved name/],
  ];
  for (const [titulo, name, motivo] of nomes) {
    it(`recusa ${titulo}`, () => assert.throws(() => ler(zipTorto([{ name }])), recusa('damaged', motivo)));
  }

  it('refuses a symbolic link and a special file', () => {
    for (const mode of [0o120777, 0o040755, 0o020644, 0o010644]) {
      assert.throws(() => ler(zipTorto([{ name: 'a.js', mode }])), recusa('damaged', /link/));
    }
  });

  it('refuses a repeated name, also in another case, and a file in place of a folder', () => {
    assert.throws(() => ler(zipTorto([{ name: 'a.js' }, { name: 'a.js' }])), recusa('damaged', /repeated name/));
    assert.throws(() => ler(zipTorto([{ name: 'a.js' }, { name: 'A.JS' }])), recusa('damaged', /repeated name/));
    assert.throws(() => ler(zipTorto([{ name: 'a' }, { name: 'a/b.js' }])), recusa('damaged', /place of a folder/));
    assert.throws(() => ler(zipTorto([{ name: 'a/b.js' }, { name: 'a' }])), recusa('damaged', /repeated name/));
  });

  it('refuses a bomb: by the announced size and by what actually comes out', () => {
    const bomba = writeZip([{ name: 'a.js', data: Buffer.alloc(100_000) }]);
    assert.throws(() => ler(bomba), recusa('damaged', /too large/));
    // Lies that it is small, in both headers.
    const mentirosa = Buffer.from(bomba);
    mentirosa.writeUInt32LE(500, 22);
    mentirosa.writeUInt32LE(500, mentirosa.readUInt32LE(mentirosa.length - 6) + 24);
    assert.throws(() => ler(mentirosa), recusa('damaged', /decompression/));
    const muitos = Array.from({ length: 5 }, (_, i) => ({ name: `${i}.js`, data: Buffer.alloc(900, 'a') }));
    assert.throws(() => ler(writeZip(muitos)), recusa('damaged', /too large/));
    assert.throws(() => ler(zipTorto(Array.from({ length: 11 }, (_, i) => ({ name: `${i}.js` })))), recusa('damaged', /number of files/));
  });

  it('refuses what two readers would read differently', () => {
    assert.throws(() => ler(zipTorto([{ name: 'a.js', localName: 'b.js' }])), recusa('damaged', /index differs/));
    assert.throws(() => ler(zipTorto([{ name: 'a.js', size: 2 }])), recusa('damaged', /content differs/));
    assert.throws(() => ler(zipTorto([{ name: 'a.js', flags: 1 }])), recusa('damaged', /password/));
    assert.throws(() => ler(zipTorto([{ name: 'a.js', flags: 8 }])), recusa('damaged', /password or data descriptor/));
    assert.throws(() => ler(zipTorto([{ name: 'a.js', method: 12 }])), recusa('damaged', /unknown compression/));
    assert.throws(() => ler(zipTorto([{ name: 'a.js', extra: 4 }])), recusa('damaged', /extra field/));
    assert.throws(() => ler(zipTorto([{ name: 'a.js' }], { sobra: 3 })), recusa('damaged', /extra bytes/));
    assert.throws(() => ler(zipTorto([{ name: 'a.js' }], { comentario: 3 })), recusa('damaged', /data after it/));
    const zip = zipTorto([{ name: 'a.js' }, { name: 'b.js' }]);
    assert.throws(() => ler(Buffer.concat([Buffer.from('MZ'), zip])), recusa('damaged', /out of place/));
    assert.throws(() => ler(Buffer.alloc(0)), recusa('damaged'));
    assert.throws(() => ler(Buffer.from('isto não é um zip, só um texto qualquer')), recusa('damaged'));
    const trocado = Buffer.from(zip);
    trocado[34] = 121;
    assert.throws(() => ler(trocado), recusa('damaged', /content differs/));
  });
});

describe('update: what the package may contain', () => {
  const V = '0.9.0';
  const comApp = (mudar: (app: Map<string, Buffer>) => void, versao = V) => {
    const app = programa(versao);
    mudar(app);
    return () => {
      const pack = abrir(pacote(versao, app), V);
      for (const file of pack.files) file.read();
      return pack;
    };
  };
  const comArquivos = (mudar: (files: Arquivo[]) => Arquivo[]) => () => {
    const pack = abrir(writeZip(mudar(arquivosDoPacote(V))), V);
    for (const file of pack.files) file.read();
  };

  it('accepts the right package', () => assert.equal(comApp(() => {})().files.length, programa(V).size));

  it('accepts the font of the panel and its license', () => {
    const fonts = ['extension/fonts/schibsted-grotesk-latin.woff2', 'extension/fonts/OFL.txt'];
    const pack = comApp((app) => fonts.forEach((name) => app.set(name, Buffer.from('x'))))();
    assert.ok(fonts.every((name) => pack.files.some((file) => file.path === name)));
  });

  it('refuses a file outside the expected list', () => {
    for (const name of ['extra.js', 'extension/x.exe', 'node_modules/ws/build/addon.node', 'packages/bridge/run.cmd', 'node_modules/ws/x.dll', 'extension/x.svg', 'extension/x.woff2', 'extension/fonts/x.txt', 'extension/fonts/a/x.woff2', 'node_modules/ws/x.woff2']) {
      assert.throws(comApp((app) => app.set(name, Buffer.from('x'))), recusa('damaged', /not in the list/), name);
    }
    const raiz = `Levitate-${V}-test`;
    for (const name of [`${raiz}/outro.ps1`, `${raiz}/sub/install.ps1`]) {
      assert.throws(comArquivos((files) => [...files, { name, data: Buffer.from('x') }]), recusa('damaged', /not in the list/), name);
    }
    assert.throws(comArquivos((files) => [...files, { name: 'Outra/x.js', data: Buffer.from('x') }]), recusa('damaged', /another version/));
  });

  it('refuses a file the internal list does not know, that is missing or that changed', () => {
    const alvo = '/app/extension/background.js';
    const novo = { name: `Levitate-${V}-test/app/extension/a-mais.js`, data: Buffer.from('x') };
    assert.throws(comArquivos((files) => [...files, novo]), recusa('damaged', /not in the list/));
    assert.throws(comArquivos((files) => files.filter((f) => !f.name.endsWith(alvo))), recusa('damaged', /not in the list/));
    const troca = (data: Buffer) => comArquivos((files) => files.map((f) => (f.name.endsWith(alvo) ? { ...f, data } : f)));
    assert.throws(troca(Buffer.from('curto')), recusa('damaged', /size differs/));
    assert.throws(troca(Buffer.alloc(programa(V).get('extension/background.js')!.length)), recusa('damaged', /content/));
    assert.throws(comArquivos((files) => files.filter((f) => !f.name.endsWith('files.json'))), recusa('damaged', /file list/));
  });

  it('refuses a package without a required piece', () => {
    for (const name of ['packages/bridge/dist/src/main.js', 'packages/bridge/dist/src/self-check.js', 'extension/background.js']) {
      assert.throws(comApp((app) => app.delete(name)), recusa('damaged', /missing/), name);
    }
  });

  it('refuses a version different from the signed one, outside and inside', () => {
    assert.throws(comApp(() => {}, '0.8.5'), recusa('damaged', /another version/));
    const velha = programa('0.8.5');
    assert.throws(comApp((app) => app.set('extension/manifest.json', velha.get('extension/manifest.json')!)), recusa('damaged', /extension version/));
    assert.throws(comApp((app) => app.set('package.json', velha.get('package.json')!)), recusa('damaged', /program version/));
  });

  it('refuses an extension with another identity or with a permission the signed manifest does not announce', () => {
    const manifest = (extra: object) => (app: Map<string, Buffer>) => {
      const atual = JSON.parse(app.get('extension/manifest.json')!.toString()) as object;
      app.set('extension/manifest.json', Buffer.from(JSON.stringify({ ...atual, ...extra })));
    };
    assert.throws(comApp(manifest({ key: 'outra' })), recusa('damaged', /extension identity/));
    assert.throws(comApp(manifest({ key: undefined })), recusa('damaged', /extension identity/));
    assert.throws(comApp(manifest({ permissions: ['tabs', 'cookies'] })), recusa('damaged', /permission/));
    assert.throws(comApp(manifest({ optional_host_permissions: ['<all_urls>'] })), recusa('damaged', /permission/));
    assert.throws(comApp((app) => app.set('extension/manifest.json', Buffer.from('{'))), recusa('damaged', /JSON/));
  });
});
