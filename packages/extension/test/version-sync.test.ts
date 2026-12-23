/** Extension and server on the same version: who fell behind, when to reload and what is carried over. */
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

const MIN = 60_000;
let local: Record<string, unknown> = {};
let sessao: Record<string, unknown> = {};
let recargas = 0;
let disco: () => Promise<unknown> = async () => ({ version: '0.8.0' });
let localCheio = false;

const area = (dados: () => Record<string, unknown>, cheia = () => false) => ({
  get: async (chave: string | null) => structuredClone(chave === null ? dados() : chave in dados() ? { [chave]: dados()[chave] } : {}),
  set: async (patch: Record<string, unknown>) => {
    if (cheia()) throw new Error('QUOTA_BYTES');
    Object.assign(dados(), structuredClone(patch));
  },
  remove: async (chave: string) => void delete dados()[chave],
});
Object.assign(globalThis, {
  fetch: async () => ({ json: () => disco() }),
  chrome: {
    runtime: {
      getURL: (nome: string) => `chrome-extension://x/${nome}`,
      getManifest: () => ({ version: '0.8.0' }),
      reload: () => void (recargas += 1),
    },
    storage: { local: area(() => local, () => localCheio), session: area(() => sessao) },
  },
});

let partida = 0;
/** The file restores the session on load: each load here is an extension that has just started. */
async function ligar(): Promise<typeof import('../src/background/version-sync.js')> {
  partida += 1;
  const modulo = (await import(`../src/background/version-sync.js?${partida}`)) as typeof import('../src/background/version-sync.js');
  await modulo.sessionReady;
  return modulo;
}

beforeEach(() => {
  local = {};
  sessao = {};
  recargas = 0;
  localCheio = false;
  disco = async () => ({ version: '0.8.0' });
});

describe('which one fell behind', () => {
  it('reloads the extension, restarts the server or promises nothing', async () => {
    const { chooseFix } = await ligar();
    const base = { own: '0.9.0', disk: '0.9.0', server: '0.9.0', refused: false, serverIsCurrent: false };
    const casos: Array<[Partial<Parameters<typeof chooseFix>[0]>, boolean, string | undefined]> = [
      [{}, false, undefined],
      [{ server: null }, false, undefined],
      [{ disk: null }, false, undefined],
      [{ disk: '1.0.0' }, true, 'reload'],
      [{ disk: '1.0.0', server: '1.0.0' }, true, 'reload'],
      [{ disk: '0.8.0', server: '0.8.0' }, true, 'reload'],
      [{ server: '0.8.0' }, true, 'restart'],
      [{ server: '0.10.0' }, true, undefined],
      [{ server: '0.8.0', serverIsCurrent: true }, true, undefined],
      [{ server: null, refused: true }, true, 'restart'],
      [{ server: null, refused: true, serverIsCurrent: true }, true, undefined],
      [{ server: null, refused: true, disk: '1.0.0' }, true, 'reload'],
    ];
    for (const [muda, mismatch, fix] of casos) {
      assert.deepEqual(chooseFix({ ...base, ...muda }), { mismatch, fix }, JSON.stringify(muda));
    }
  });

  it('disk version: `null` when the file is gone or has no version', async () => {
    const { readDiskVersion } = await ligar();
    assert.equal(await readDiskVersion(), '0.8.0');
    disco = async () => ({ version: 7 });
    assert.equal(await readDiskVersion(), null);
    disco = () => Promise.reject(new Error('sem arquivo'));
    assert.equal(await readDiskVersion(), null);
  });
});

describe('recarregar sozinha', () => {
  it('only with the person\'s request, only with another version on disk and once per request', async () => {
    const m = await ligar();
    assert.equal(await m.reloadIfAllowed('0.9.0'), false, 'no request');
    await m.allowReload();
    assert.equal(await m.reloadIfAllowed('0.8.0'), false, 'same version');
    assert.equal(await m.reloadIfAllowed(null), false, 'missing folder: reloading would disable the extension');
    assert.equal(await m.reloadIfAllowed('0.9.0'), true);
    assert.equal(await m.reloadIfAllowed('0.9.0'), false, 'segunda vez');
    assert.equal(recargas, 1);
  });

  it('an old or forgotten request does not count', async () => {
    const m = await ligar();
    local.levitate_update_reload = Date.now() - 11 * MIN;
    assert.equal(await m.reloadIfAllowed('0.9.0'), false);
    await m.allowReload();
    await m.forgetReload();
    assert.equal(await m.reloadIfAllowed('0.9.0'), false);
    assert.equal(recargas, 0);
  });
});

describe('what is carried over the reload', () => {
  const RASCUNHO = { 'levitate_draft:c1': 'ligar às 10h', levitate_turbo_session: true };

  it('draft and Turbo come back; the token fetch intervals do not; nothing stays stored', async () => {
    const antes = await ligar();
    sessao = { ...RASCUNHO, levitate_native_pairing: { tries: {} } };
    await antes.reloadExtension();
    assert.equal(recargas, 1);
    sessao = {};
    await ligar();
    assert.deepEqual(sessao, RASCUNHO);
    assert.deepEqual(local, {});
  });

  it('a reload that became another Chrome session does not revive Turbo', async () => {
    local.levitate_update_carry = { at: Date.now() - 3 * MIN, data: RASCUNHO };
    await ligar();
    assert.deepEqual([sessao, local], [{}, {}]);
    local.levitate_update_carry = { at: 'x', data: RASCUNHO };
    await ligar();
    assert.deepEqual([sessao, local], [{}, {}]);
  });

  it('no space to carry it, reloads anyway', async () => {
    const m = await ligar();
    sessao = { ...RASCUNHO };
    localCheio = true;
    await m.reloadExtension();
    assert.equal(recargas, 1);
  });
});
