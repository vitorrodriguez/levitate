import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { FOCUS_IDLE_MS, FRAMES_IDLE_MS, TabWaker } from '../src/background/tab-wake.js';

const ABA = 7;

function cenario() {
  const comandos: string[] = [];
  const estado = { ligacoes: 0, recusar: false };
  const waker = new TabWaker({
    attach: async () => {
      estado.ligacoes += 1;
      if (estado.recusar) throw new Error('Cannot attach to this target.');
    },
    send: async (_tabId, method, params) => {
      comandos.push(method === 'Emulation.setFocusEmulationEnabled' ? `foco ${params?.enabled}` : method.slice(5));
    },
  });
  return { waker, comandos, estado };
}

describe('tab kept awake in the background', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
  afterEach(() => mock.timers.reset());

  it('turns on focus and frames once, even with two tools at the same time', async () => {
    const { waker, comandos, estado } = cenario();
    const [a, b] = await Promise.all([waker.hold(ABA), waker.hold(ABA)]);
    assert.deepEqual([a.ok, b.ok, estado.ligacoes], [true, true, 1]);
    assert.deepEqual(comandos, ['foco true', 'startScreencast']);
    a.release();
    a.release();
    mock.timers.tick(FOCUS_IDLE_MS);
    assert.equal(comandos.length, 2, 'went to sleep with the other tool in progress');
    b.release();
    mock.timers.tick(FOCUS_IDLE_MS);
    assert.deepEqual(comandos.slice(2), ['stopScreencast', 'foco false']);
  });

  it('stops painting soon; focus stays and the next tool only turns the frames back on', async () => {
    const { waker, comandos } = cenario();
    (await waker.hold(ABA)).release();
    mock.timers.tick(FRAMES_IDLE_MS);
    assert.deepEqual(comandos, ['foco true', 'startScreencast', 'stopScreencast']);
    (await waker.hold(ABA)).release();
    assert.deepEqual(comandos.slice(3), ['startScreencast']);
  });

  it('if Chrome does not allow it, says it failed and tries again next time', async () => {
    const { waker, comandos, estado } = cenario();
    estado.recusar = true;
    const falhou = await waker.hold(ABA);
    assert.equal(falhou.ok, false);
    falhou.release();
    estado.recusar = false;
    assert.equal((await waker.hold(ABA)).ok, true);
    assert.deepEqual(comandos, ['foco true', 'startScreencast']);
  });

  it('debugger that left the tab: nothing more is sent to it', async () => {
    const { waker, comandos } = cenario();
    const uso = await waker.hold(ABA);
    waker.forget(ABA);
    uso.release();
    mock.timers.tick(FOCUS_IDLE_MS);
    await waker.redraw(ABA);
    assert.deepEqual(comandos, ['foco true', 'startScreencast']);
  });
});
