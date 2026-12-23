import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ActionStep, AgentSessionInfo, StepPart } from '@agy-chrome/shared';
import { Agents, MAX_ROWS } from '../src/background/agents.js';
import { ConversationGrants } from '../src/background/approval-policy.js';

const sessao = (id: string, extra: Partial<AgentSessionInfo> = {}): AgentSessionInfo => ({
  id,
  agent: 'claude',
  n: 1,
  startedAt: Date.now() + 1_000,
  stopped: false,
  ...extra,
});
const passo = (id: string, state: ActionStep['state'], extra: Partial<ActionStep> = {}): ActionStep => ({ id, kind: 'click', state, ...extra });
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

function cenario(...lista: AgentSessionInfo[]) {
  let avisos = 0;
  const agentes = new Agents(() => void (avisos += 1));
  agentes.sync(lista);
  return { agentes, avisos: () => avisos, de: (id: string) => agentes.summaries()!.find((s) => s.id === id)! };
}

describe('outside agents in the service worker', () => {
  it('without the server list it is unknown whether there is anyone; with it empty, there is none', () => {
    const agentes = new Agents(() => {});
    assert.equal(agentes.summaries(), null);
    agentes.onStep('a', passo('1', 'active'));
    agentes.sync([]);
    assert.deepEqual(agentes.summaries(), []);
    assert.equal(agentes.steps('a', undefined), null);
  });

  it('each session has its own steps, tabs and count', () => {
    const { agentes, de } = cenario(sessao('a'), sessao('b', { agent: 'antigravity' }));
    agentes.onStep('a', passo('1', 'active', { target: 'Entrar' }));
    agentes.onStep('a', passo('1', 'active', { target: 'Entrar', tabId: 7, host: 'loja.example' }));
    assert.equal(de('a').busy, true);
    agentes.onStep('a', passo('1', 'done', { target: 'Entrar', tabId: 7, host: 'loja.example' }));
    agentes.onStep('b', passo('2', 'done', { tabId: 9 }));
    agentes.onStep('a', passo('3', 'done', { tabId: 8 }));
    agentes.onStep('a', passo('4', 'error', { tabId: 7 }));
    agentes.onStep('desconhecida', passo('5', 'done'));
    agentes.onStep(undefined, passo('6', 'done'));
    assert.deepEqual([de('a').actions, de('a').tabs, de('a').tabId, de('a').busy], [3, [8, 7], 7, false]);
    assert.deepEqual([de('b').actions, de('b').tabs], [1, [9]]);
    assert.deepEqual(agentes.steps('a', undefined)!.steps.map((s) => s.step.id), ['1', '3', '4']);
  });

  it('the panel fetches only what changed, and everything again if the service worker is another one', () => {
    const { agentes } = cenario(sessao('a'));
    agentes.onStep('a', passo('1', 'done'));
    agentes.onStep('a', passo('2', 'active'));
    const { epoch, rev } = agentes.steps('a', undefined)!;
    agentes.onStep('a', passo('2', 'done'));
    assert.deepEqual(agentes.steps('a', epoch, rev)!.steps.map((s) => [s.n, s.step.state]), [[2, 'done']]);
    assert.equal(agentes.steps('a', 'outro', rev)!.steps.length, 2);
  });

  it('a session that disappears and returns with the same id starts from zero in the panel', () => {
    const { agentes } = cenario(sessao('a'));
    for (const id of ['1', '2', '3']) agentes.onStep('a', passo(id, 'done'));
    const { epoch, rev } = agentes.steps('a', undefined)!;
    agentes.sync([]);
    agentes.sync([sessao('a')]);
    agentes.onStep('a', passo('4', 'done'));
    const volta = agentes.steps('a', epoch, rev)!;
    assert.notEqual(volta.epoch, epoch);
    assert.deepEqual(volta.steps.map((s) => s.step.id), ['4']);
  });

  it('stopping before the list arrives holds and is reported to the server', () => {
    const agentes = new Agents(() => {});
    assert.equal(agentes.mayHave('a'), true);
    agentes.ask('a', true);
    assert.deepEqual([agentes.isStopped('a'), agentes.stoppedIds()], [true, ['a']]);
    agentes.sync([sessao('a')]);
    assert.equal(agentes.isStopped('a'), true, 'the earlier list undid the stop');
  });

  it('thousands of actions: keeps the last ones, says how many left and notifies few times', async () => {
    const { agentes, avisos, de } = cenario(sessao('a'));
    const antes = avisos();
    const parts: StepPart[] = Array.from({ length: 25 }, () => ({ kind: 'click', state: 'done' }));
    for (let i = 0; i < 2_000; i += 1) {
      agentes.onStep('a', passo(`p${i}`, 'active'));
      agentes.onStep('a', passo(`p${i}`, 'done', i % 10 === 0 ? { parts } : {}));
    }
    await espera(200);
    assert.ok(avisos() - antes <= 3, `${avisos() - antes} notices`);
    const visto = agentes.steps('a', undefined)!;
    const linhas = visto.steps.reduce((soma, { step }) => soma + (step.parts?.length ?? 1), 0);
    assert.ok(linhas <= MAX_ROWS && linhas > MAX_ROWS - 25, `${linhas} linhas`);
    assert.equal(de('a').actions, 1_800 + 200 * 25);
    assert.equal(visto.dropped + linhas, de('a').actions);
    assert.equal(visto.first, visto.steps[0]!.n);
  });

  it('the session the server no longer mentions disappears; the one that existed before this service worker is partial', () => {
    const { agentes, de } = cenario(sessao('a', { startedAt: Date.now() - 60_000 }), sessao('b'));
    assert.deepEqual([agentes.steps('a', undefined)!.partial, agentes.steps('b', undefined)!.partial], [true, false]);
    agentes.sync([sessao('b')]);
    assert.equal(de('a'), undefined);
    assert.deepEqual([agentes.mayHave('a'), agentes.mayHave('b')], [false, true]);
  });

  it('stop takes effect at once and is not undone by a list sent earlier', () => {
    const { agentes, de } = cenario(sessao('a'), sessao('b'));
    agentes.ask('a', true);
    agentes.sync([sessao('a'), sessao('b')]);
    assert.deepEqual([agentes.isStopped('a'), agentes.isStopped('b'), agentes.isStopped(undefined)], [true, false, false]);
    agentes.sync([sessao('a', { stopped: true, refusedAt: 5 }), sessao('b')]);
    assert.equal(de('a').refusedAt, 5);
    agentes.ask('a', false);
    agentes.sync([sessao('a', { stopped: true }), sessao('b')]);
    assert.equal(agentes.isStopped('a'), false, 'the late list stopped it again');
    agentes.sync([sessao('a'), sessao('b')]);
    assert.deepEqual(agentes.stoppedIds(), []);
  });

  it('a server restarted in the middle of a stop learns of it', () => {
    const { agentes } = cenario(sessao('a', { stopped: true }));
    assert.deepEqual(agentes.stoppedIds(), [], 'the server already knows');
    agentes.disconnected();
    agentes.sync([]);
    assert.deepEqual(agentes.stoppedIds(), ['a']);
    assert.equal(agentes.isStopped('a'), true);
    agentes.sync([sessao('a', { stopped: true })]);
    assert.deepEqual(agentes.stoppedIds(), []);
  });

  it('stopping an agent ends its grant, not the others\'', () => {
    const liberacoes = new ConversationGrants();
    for (const escopo of ['claude|agent-1', 'claude|agent-2', 'sidepanel|c1']) liberacoes.grant(escopo);
    liberacoes.revoke('|agent-1');
    assert.deepEqual(['claude|agent-1', 'claude|agent-2', 'sidepanel|c1'].map((e) => liberacoes.isActive(e)), [false, true, true]);
  });
});
