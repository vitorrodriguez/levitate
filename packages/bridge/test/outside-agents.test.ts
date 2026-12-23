import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentSessionInfo } from '@agy-chrome/shared';
import type { WebSocket } from 'ws';
import { AgentSessions, MAX_STOPPED } from '../src/agent-sessions.js';
import { createAgySessionManager } from '../src/agy-runner.js';
import { comDaemon, conectar, esperar, TOKEN } from './helpers.js';

/** Registry with a fake clock and fake processes. */
function cenario() {
  const avisos: AgentSessionInfo[][] = [];
  const vivos = new Set<number>();
  const relogio = { agora: 1_000 };
  const sessoes = new AgentSessions(TOKEN, (lista) => void avisos.push(lista), (pid) => vivos.has(pid), () => relogio.agora);
  const usa = (claim: Parameters<AgentSessions['begin']>[0]) => {
    const id = sessoes.begin(claim);
    sessoes.finish(id);
    return id;
  };
  return { sessoes, avisos, vivos, relogio, usa };
}

describe('outside agent sessions', () => {
  it('the name only counts if it equals a known one, and what the agent said does not show', () => {
    const { sessoes, usa } = cenario();
    usa({ client: 'claude-code', sessionId: 'a' });
    usa({ client: 'antigravity-client', sessionId: 'b' });
    usa({ client: 'desconhecido', caller: 'claude', sessionId: 'c' });
    for (const [i, client] of ['Claude Code', 'antigravity-client (verificado)', 'сlaude', 'levitate', 'sidepanel', '__proto__', ' '].entries()) {
      usa({ client, caller: 'sidepanel', sessionId: `x${i}` });
    }
    const lista = sessoes.list();
    assert.deepEqual(lista.map((s) => `${s.agent} ${s.n}`).slice(0, 4), ['claude 1', 'antigravity 1', 'claude 2', 'other 1']);
    assert.ok(lista.slice(3).every((s) => s.agent === 'other'));
    assert.doesNotMatch(JSON.stringify(lista), /verificado|sidepanel|levitate|desconhecido/i);
    sessoes.dispose();
  });

  it('the id is not what the agent said, separates those who said the same and stays equal after a restart', () => {
    const conversa = '7f0c1f5e-0000-4000-8000-000000000001';
    const { sessoes } = cenario();
    const um = sessoes.idOf({ client: 'claude-code', sessionId: conversa });
    assert.match(um, /^agent-[0-9a-f]{32}$/);
    assert.notEqual(um, sessoes.idOf({ client: 'antigravity-client', sessionId: conversa }));
    assert.equal(um, cenario().sessoes.idOf({ client: 'claude-code', sessionId: conversa }));
    assert.notEqual(um, new AgentSessions('e'.repeat(64), () => {}).idOf({ client: 'claude-code', sessionId: conversa }));
  });

  it('ends when the process ends; without a process, after 10 minutes without a call', () => {
    const { sessoes, avisos, vivos, relogio, usa } = cenario();
    vivos.add(11);
    usa({ client: 'claude-code', sessionId: 'a', pid: 11 });
    usa({ sessionId: 'script' });
    relogio.agora += 9 * 60_000;
    sessoes.sweep();
    assert.equal(sessoes.list().length, 2);
    relogio.agora += 2 * 60_000;
    sessoes.sweep();
    assert.deepEqual(sessoes.list().map((s) => s.agent), ['claude']);
    const ocupada = sessoes.begin({ client: 'claude-code', sessionId: 'a', pid: 11 });
    vivos.clear();
    sessoes.sweep();
    assert.equal(sessoes.list().length, 1, 'vanished with an action in progress');
    sessoes.finish(ocupada);
    sessoes.sweep();
    assert.deepEqual(avisos.at(-1), []);
    sessoes.dispose();
  });

  it('a made-up process number is not looked up', () => {
    const consultados: number[] = [];
    const sessoes = new AgentSessions(TOKEN, () => {}, (pid) => (consultados.push(pid), true));
    for (const pid of [0, -1, 1.5, Number.NaN, 2 ** 40]) sessoes.finish(sessoes.begin({ sessionId: 's', pid }));
    sessoes.sweep();
    assert.deepEqual(consultados, []);
    sessoes.dispose();
  });

  it('stop applies to only one, does not end on its own and stays if the session disappears and comes back', () => {
    const { sessoes, avisos, vivos, relogio, usa } = cenario();
    vivos.add(1);
    const a = { client: 'claude-code', sessionId: 'a', pid: 1 };
    const b = { client: 'claude-code', sessionId: 'b', pid: 1 };
    const id = usa(a);
    usa(b);
    sessoes.stop(id);
    const recusa = sessoes.refusal(a)!;
    assert.equal(recusa.error, 'STOPPED');
    assert.match(recusa.summary, /Do not retry[\s\S]*Deixar continuar/);
    assert.equal(sessoes.refusal(b), null);
    relogio.agora += 24 * 60 * 60_000;
    vivos.clear();
    sessoes.sweep();
    assert.deepEqual(sessoes.list(), []);
    assert.equal(sessoes.refusal(a)!.ok, false, 'a parada acabou sozinha');
    assert.deepEqual(avisos.at(-1)!.map((s) => [s.id, s.stopped, s.refusedAt]), [[id, true, relogio.agora]], 'the person does not see whose refusal it is');
    sessoes.allow(id);
    assert.equal(sessoes.refusal(a), null);
    assert.equal(avisos.at(-1)![0]!.refusedAt, undefined);
    sessoes.dispose();
  });

  it('insisting after being stopped, or opening endless sessions, does not flood the extension', () => {
    const { sessoes, avisos, relogio, usa } = cenario();
    const id = usa({ sessionId: 'a' });
    sessoes.stop(id);
    relogio.agora += 5_000;
    const antes = avisos.length;
    for (let i = 0; i < 1_000; i += 1) sessoes.refusal({ sessionId: 'a' });
    assert.equal(avisos.length - antes, 1);
    for (let i = 0; i < 500; i += 1) usa({ sessionId: `n${i}` });
    assert.equal(sessoes.list().length, 20);
    sessoes.remember(Array.from({ length: 1_000 }, (_, i) => `agent-${i}`));
    assert.equal(sessoes.refusal({ sessionId: 'a' }), null, 'the stopped list has no limit');
    assert.ok(MAX_STOPPED >= 200);
    sessoes.dispose();
  });
});

type Msg = Record<string, unknown>;

/** Fake extension that answers everything and keeps what it received. */
async function extensao(port: number, responde: (msg: Msg) => boolean = () => true) {
  const recebidas: Msg[] = [];
  const ws: WebSocket = await conectar(port, TOKEN, (msg, s) => {
    recebidas.push(msg);
    if (msg.type === 'rpc:request' && responde(msg)) {
      s.send(JSON.stringify({ type: 'rpc:response', requestId: msg.requestId, result: { ok: true, summary: 'feito' } }));
    }
  });
  const pedidos = () => recebidas.filter((m) => m.type === 'rpc:request');
  const lista = () => recebidas.filter((m) => m.type === 'agents:list').at(-1)!.sessions as AgentSessionInfo[];
  const manda = async (msg: Msg) => {
    ws.send(JSON.stringify(msg));
    await esperar(60);
  };
  return { ws, pedidos, lista, manda };
}
const chama = async (port: number, corpo: Msg, rota = '/rpc/tool') => {
  const res = await fetch(`http://127.0.0.1:${port}${rota}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ tool: 'chrome_group_status', args: {}, ...corpo }),
  });
  return { status: res.status, ...((await res.json()) as { ok: boolean; error?: string; summary?: string }) };
};

describe('outside agent on the server', () => {
  it('saying it is the panel is not enough: it becomes an outside session, with another id', async () => {
    await comDaemon(async ({ port }) => {
      const { ws, pedidos, lista } = await extensao(port);
      const conversa = 'conversa-da-pessoa';
      for (const panelKey of [undefined, '', '0'.repeat(64), TOKEN]) {
        await chama(port, { source: 'sidepanel', caller: 'sidepanel', sessionId: conversa, panelKey });
      }
      assert.equal(pedidos().length, 4);
      for (const p of pedidos()) {
        assert.equal(p.source, 'mcp');
        assert.equal(p.caller, 'other');
        assert.match(String(p.sessionId), /^agent-/);
      }
      assert.deepEqual(lista().map((s) => [s.agent, s.stopped]), [['other', false]]);
      ws.close();
    });
  });

  it('the panel key is valid only for its own conversation and only on this server', () => {
    const um = createAgySessionManager();
    assert.equal(um.isPanelCall('c1', undefined), false);
    assert.equal(um.isPanelCall(undefined, 'x'), false);
    assert.equal(um.isPanelCall('c1', 'f'.repeat(64)), false);
  });

  it('stopped by the extension: refuses without reaching it, says whose it is and only the extension undoes it', async () => {
    await comDaemon(async ({ port }) => {
      const { ws, pedidos, lista, manda } = await extensao(port);
      const a = { client: 'antigravity-client', sessionId: 'a' };
      assert.equal((await chama(port, a)).ok, true);
      assert.equal((await chama(port, { ...a, sessionId: 'b' })).ok, true);
      const [primeira, segunda] = lista();
      assert.deepEqual([primeira!.agent, primeira!.n, segunda!.n], ['antigravity', 1, 2]);
      await manda({ type: 'agent:stop', sessionId: primeira!.id });
      const antes = pedidos().length;
      const recusa = await chama(port, a);
      assert.deepEqual([recusa.ok, recusa.error], [false, 'STOPPED']);
      assert.equal(pedidos().length, antes, 'the refused call reached the extension');
      assert.equal((await chama(port, { ...a, sessionId: 'b' })).ok, true, 'stopped the other session');
      for (const rota of ['/rpc/agent', '/rpc/allow', '/rpc/agent/allow']) {
        assert.equal((await chama(port, { type: 'agent:allow', sessionId: primeira!.id }, rota)).status, 404);
      }
      await manda({ type: 'agent:allow', sessionId: primeira!.id, extra: 1 });
      assert.equal((await chama(port, a)).ok, false, 'a message with an extra field was accepted');
      await manda({ type: 'agent:allow', sessionId: primeira!.id });
      assert.equal((await chama(port, a)).ok, true);
      ws.close();
    });
  });

  it('stop ends the call in progress even if the extension does not answer', async () => {
    await comDaemon(async ({ port }) => {
      const { ws, lista, manda } = await extensao(port, () => false);
      const presa = chama(port, { sessionId: 'a' });
      const outra = chama(port, { sessionId: 'b' });
      await esperar(100);
      const t0 = Date.now();
      await manda({ type: 'agent:stop', sessionId: lista()[0]!.id });
      const res = await presa;
      assert.match(res.error!, /^STOPPED/);
      assert.ok(Date.now() - t0 < 3_000);
      assert.equal(await Promise.race([outra.then(() => 'acabou'), esperar(50).then(() => 'segue')]), 'segue');
      ws.close();
      await outra;
    });
  });

  it('a restarted server learns from the extension what was stopped, and /rpc/status does not tell who is using it', async () => {
    await comDaemon(async ({ port, daemon }) => {
      const { ws, lista, manda } = await extensao(port);
      const claim = { client: 'claude-code', sessionId: 'a' };
      const id = new AgentSessions(TOKEN, () => {}).idOf(claim);
      await manda({ type: 'agent:stopped', sessionIds: [id] });
      assert.deepEqual(lista(), [], 'a stop without a session showed up in the list');
      assert.equal((await chama(port, claim)).error, 'STOPPED');
      assert.deepEqual(lista().map((s) => [s.id, s.stopped]), [[id, true]]);
      assert.doesNotMatch(JSON.stringify(daemon.getStatus()), /agent-|claude/);
      ws.close();
    });
  });
});
