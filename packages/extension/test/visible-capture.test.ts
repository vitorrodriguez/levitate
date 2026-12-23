import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  captureVisibleTabGuarded,
  VisibleCaptureRefusedError,
  type VisibleCaptureDeps,
  type VisibleCaptureTab,
} from '../src/background/visible-capture.js';

const ALVO = 7;

function cenario(inicial: VisibleCaptureTab) {
  let aba = { ...inicial };
  let avisar: (() => void) | null = null;
  const estado = {
    capturas: 0,
    observando: () => avisar !== null,
    mudar: (patch: Partial<VisibleCaptureTab>) => {
      aba = { ...aba, ...patch };
    },
    ativarOutra: () => avisar?.(),
    foraDoGrupo: false,
    durante: () => {},
  };
  const deps: VisibleCaptureDeps = {
    assertTab: async () => {
      if (estado.foraDoGrupo) throw new Error('Security violation blocked');
      return { ...aba };
    },
    capture: async () => {
      estado.capturas += 1;
      estado.durante();
      return 'data:image/jpeg;base64,AAAA';
    },
    watchActivation: (_w, cb) => {
      avisar = cb;
      return () => {
        avisar = null;
      };
    },
  };
  return { deps, estado };
}

const ativa: VisibleCaptureTab = { active: true, windowId: 1, url: 'http://a.test/' };

describe('S1: the fallback capture only photographs the group tab', () => {
  it('tab active and in the group: captures', async () => {
    const { deps, estado } = cenario(ativa);
    assert.equal(await captureVisibleTabGuarded(ALVO, deps), 'data:image/jpeg;base64,AAAA');
    assert.equal(estado.observando(), false);
  });

  it('tab in the background: refuses without capturing and says what to do', async () => {
    const { deps, estado } = cenario({ ...ativa, active: false });
    await assert.rejects(captureVisibleTabGuarded(ALVO, deps), (err: Error) => {
      assert.ok(err instanceof VisibleCaptureRefusedError);
      assert.match(err.message, /SCREENSHOT_TAB_NOT_VISIBLE.*chrome_dom_query.*Follow the tab in use/);
      return true;
    });
    assert.equal(estado.capturas, 0);
  });

  it('tab outside the group: refuses without capturing', async () => {
    const { deps, estado } = cenario(ativa);
    estado.foraDoGrupo = true;
    await assert.rejects(captureVisibleTabGuarded(ALVO, deps), /Security violation/);
    assert.equal(estado.capturas, 0);
  });

  const mudancas: Array<[string, (e: ReturnType<typeof cenario>['estado']) => void]> = [
    ['outra aba ficou ativa', (e) => e.mudar({ active: false })],
    ['outra aba ficou ativa e voltou', (e) => e.ativarOutra()],
    ['a aba navegou', (e) => e.mudar({ url: 'http://b.test/' })],
    ['a aba mudou de janela', (e) => e.mudar({ windowId: 2 })],
    ['a aba saiu do grupo', (e) => { e.foraDoGrupo = true; }],
  ];
  for (const [nome, mudar] of mudancas) {
    it(`discards the image if, during the capture, ${nome}`, async () => {
      const { deps, estado } = cenario(ativa);
      estado.durante = () => mudar(estado);
      await assert.rejects(captureVisibleTabGuarded(ALVO, deps));
      assert.equal(estado.capturas, 1);
      assert.equal(estado.observando(), false);
    });
  }
});
