import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { LATE_MS, OpenedTabs } from '../src/background/opened-tabs.js';

const AGENTE = 10;
const PESSOA = 20;
const NOVA = 30;
const JANELA = 1;

function cenario({ noGrupo = true, ativa = PESSOA, focoNoChrome = true } = {}) {
  const feito: string[] = [];
  const opened = new OpenedTabs({
    screen: async () => ({ active: [{ windowId: JANELA, tabId: ativa }], focusedWindowId: focoNoChrome ? JANELA : null }),
    returnTo: async (antes, nova) => void feito.push(`volta ${antes} da ${nova}`),
    leaveWindow: async (nova, antes) => void feito.push(`janela ${nova} para ${antes}`),
    inGroup: async () => noGrupo,
  });
  const usar = (restore = true) =>
    opened.watch(AGENTE, { restore, onOpened: (id) => void feito.push(`alvo ${id}`) });
  const nasce = (extra = {}) => {
    opened.onCreated({ id: NOVA, windowId: JANELA, url: '', openerTabId: ativa, ...extra });
    opened.onActivated(NOVA, JANELA);
  };
  return { opened, feito, usar, nasce };
}

describe('a tab the page opens during the agent\'s work', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
  afterEach(() => mock.timers.reset());

  for (const ordem of ['anúncio antes', 'aba antes']) {
    it(`the person goes back to their tab and the new one becomes the target (${ordem})`, async () => {
      const { opened, feito, usar, nasce } = cenario();
      const uso = await usar();
      if (ordem === 'aba antes') nasce();
      opened.onWindowOpen(AGENTE, 'https://a.test/');
      if (ordem === 'anúncio antes') nasce();
      assert.deepEqual(await uso.settle(), [NOVA]);
      assert.deepEqual(feito, [`volta ${PESSOA} da ${NOVA}`, `alvo ${NOVA}`]);
    });
  }

  it('without an announcement from the tab in use, the tab is the person\'s', async () => {
    const { opened, feito, usar, nasce } = cenario();
    const uso = await usar();
    opened.onWindowOpen(99, 'https://a.test/');
    nasce();
    assert.deepEqual(await uso.settle(), []);
    assert.deepEqual(feito, []);
  });

  it('a tab of the person at the same instant as the announcement is not touched', async () => {
    const { opened, feito, usar, nasce } = cenario({ noGrupo: false });
    const uso = await usar();
    opened.onWindowOpen(AGENTE, 'https://a.test/');
    nasce();
    assert.deepEqual(await uso.settle(), []);
    assert.deepEqual(feito, []);
  });

  it('separate window: only focus returns, to another program too', async () => {
    for (const focoNoChrome of [true, false]) {
      const { opened, feito, usar } = cenario({ noGrupo: false, focoNoChrome });
      const uso = await usar();
      opened.onWindowOpen(AGENTE, 'https://a.test/');
      opened.onCreated({ id: NOVA, windowId: 2, url: '', openerTabId: AGENTE });
      assert.deepEqual(await uso.settle(), []);
      assert.deepEqual(feito, [`janela 2 para ${focoNoChrome ? JANELA : null}`]);
    }
  });

  it('with follow mode on, the new tab stays in front', async () => {
    const { opened, feito, usar, nasce } = cenario();
    const uso = await usar(false);
    opened.onWindowOpen(AGENTE, 'https://a.test/');
    nasce();
    assert.deepEqual(await uso.settle(), [NOVA]);
    assert.deepEqual(feito, [`alvo ${NOVA}`]);
  });

  it('once the tool is done, the person\'s own click on the agent\'s tab is not undone', async () => {
    const { opened, feito, usar, nasce } = cenario({ ativa: AGENTE });
    (await usar()).end();
    opened.onWindowOpen(AGENTE, 'https://a.test/');
    nasce();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(feito, [`alvo ${NOVA}`]);
  });

  it('stops watching the tab after the deadline', async () => {
    const { opened, feito, usar, nasce } = cenario();
    (await usar()).end();
    mock.timers.tick(LATE_MS);
    opened.onWindowOpen(AGENTE, 'https://a.test/');
    nasce();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(feito, []);
  });
});
