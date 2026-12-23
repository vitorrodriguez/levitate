import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { parseExtensionIds } from '../src/config.js';
import type { InstallContext } from '../src/install-context.js';
import { answerNativeRequest, encodeMessage, readRequest } from '../src/native-host.js';
import { EXT_ID, TOKEN, comDaemon } from './helpers.js';

const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-host é '));
after(() => fs.rmSync(pasta, { recursive: true, force: true }));

const ORIGEM = `chrome-extension://${EXT_ID}/`;
const PEDIDO = { type: 'connect' };

function contexto(config: unknown, aoLigar: () => void = () => assert.fail('was not supposed to start the daemon')): InstallContext {
  fs.writeFileSync(path.join(pasta, 'config.json'), JSON.stringify(config));
  return { configDir: pasta, spawnDaemon: aoLigar } as unknown as InstallContext;
}

const quadro = (texto: string, tamanho = Buffer.byteLength(texto)) => {
  const cabecalho = Buffer.alloc(4);
  cabecalho.writeUInt32LE(tamanho);
  return Buffer.concat([cabecalho, Buffer.from(texto)]);
};

describe('Native Messaging host', () => {
  it('only hands the token to the origin in the list and to the right request', async () => {
    await comDaemon(async ({ port }) => {
      const config = { token: TOKEN, port, allowedExtensionId: ['b'.repeat(32), EXT_ID] };
      assert.deepEqual(await answerNativeRequest(contexto(config), ORIGEM, PEDIDO), {
        ok: true,
        token: TOKEN,
        port,
        server: 'running',
      });
      const antigo = contexto({ ...config, allowedExtensionId: EXT_ID });
      assert.equal((await answerNativeRequest(antigo, ORIGEM, PEDIDO)).ok, true);

      for (const origem of [undefined, '', EXT_ID, `chrome-extension://${EXT_ID}`, `${ORIGEM}x`, `chrome-extension://${'c'.repeat(32)}/`]) {
        const resposta = await answerNativeRequest(contexto(config), origem, PEDIDO);
        assert.deepEqual(resposta, { ok: false, error: 'origin' }, String(origem));
      }
      for (const lista of [undefined, '', [], ['abc'], 'abc', { 0: EXT_ID }]) {
        const resposta = await answerNativeRequest(contexto({ ...config, allowedExtensionId: lista }), ORIGEM, PEDIDO);
        assert.deepEqual(resposta, { ok: false, error: 'origin' }, JSON.stringify(lista));
      }
      for (const pedido of [null, 'connect', {}, { type: 'token' }, { ...PEDIDO, comando: 'x' }, [PEDIDO]]) {
        const resposta = await answerNativeRequest(contexto(config), ORIGEM, pedido);
        assert.deepEqual(resposta, { ok: false, error: 'request' }, JSON.stringify(pedido));
      }
    });
  });

  it('port with another program: reports, without starting the daemon', async () => {
    await comDaemon(async ({ port }) => {
      const config = { token: 'e'.repeat(64), port, allowedExtensionId: EXT_ID };
      const resposta = await answerNativeRequest(contexto(config), ORIGEM, PEDIDO);
      assert.equal(resposta.ok && resposta.server, 'busy');
    });
  });

  it('a missing, invalid or tokenless configuration does not become a reply with a token', async () => {
    for (const config of [[], { allowedExtensionId: EXT_ID }, { token: TOKEN, allowedExtensionId: EXT_ID, port: '80' }]) {
      const resposta = await answerNativeRequest(contexto(config), ORIGEM, PEDIDO);
      assert.deepEqual(resposta, { ok: false, error: 'config' }, JSON.stringify(config));
    }
    const vazia = { configDir: path.join(pasta, 'nao-existe') } as InstallContext;
    assert.deepEqual(await answerNativeRequest(vazia, ORIGEM, PEDIDO), { ok: false, error: 'config' });
    assert.equal(fs.existsSync(vazia.configDir), false);
  });

  it('reads a message in pieces and refuses wrong size and format', async () => {
    const ler = (partes: Buffer[]) => {
      const entrada = new PassThrough();
      const lido = readRequest(entrada, 200);
      partes.forEach((p) => entrada.write(p));
      return lido;
    };
    const bom = quadro(JSON.stringify(PEDIDO));
    assert.deepEqual(await ler([bom.subarray(0, 3), bom.subarray(3, 9), bom.subarray(9)]), PEDIDO);
    assert.equal(await ler([quadro('{', 0xffffffff)]), null);
    assert.equal(await ler([quadro('x'.repeat(1025))]), null);
    assert.equal(await ler([quadro('{x')]), null);
    assert.equal(await ler([quadro('', 0)]), null);
    assert.equal(await ler([quadro('{}', 10)]), null, 'a message that never ends');
    const resposta = encodeMessage({ ok: false, error: 'origin' });
    assert.equal(resposta.readUInt32LE(0), resposta.length - 4);
  });

  it('ID list: old format, repeats and invalid value', () => {
    assert.deepEqual(parseExtensionIds(` ${EXT_ID} `), [EXT_ID]);
    assert.deepEqual(parseExtensionIds([EXT_ID, EXT_ID, 'x', 1]), [EXT_ID]);
    assert.deepEqual(parseExtensionIds('x'), []);
    assert.equal(parseExtensionIds(undefined), undefined);
    assert.equal(parseExtensionIds(''), undefined);
  });
});
