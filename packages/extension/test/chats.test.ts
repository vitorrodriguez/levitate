import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ActionStep, ChatStreamEvent } from '@agy-chrome/shared';
import type { ChatPatch, Conversation } from '../src/shared/conversation.js';

let local: Record<string, unknown> = {};
let sessao: Record<string, unknown> = {};
const area = (dados: () => Record<string, unknown>) => ({
  get: async (k: string | null) => structuredClone(k === null ? dados() : { [k]: dados()[k] }),
  set: async (patch: Record<string, unknown>) => void Object.assign(dados(), structuredClone(patch)),
  remove: async (k: string) => void delete dados()[k],
});
Object.assign(globalThis, {
  chrome: { storage: { local: area(() => local), session: area(() => sessao) }, i18n: { getUILanguage: () => 'pt-BR' } },
});
const { Chats } = await import('../src/background/chats.js');
const { applyPatch, readSteps } = await import('../src/shared/conversation.js');

const JANELA = 1;
const vira = () => new Promise((r) => setTimeout(r, 0));

function cenario() {
  const patches: ChatPatch[] = [];
  const fins: string[] = [];
  const chats = new Chats({ onPatch: (p) => void patches.push(structuredClone(p)), onEnd: (id, como) => void fins.push(`${id} ${como}`) });
  const comeca = (sessionId: string, turnId = `t-${sessionId}`) =>
    chats.begin({ sessionId, turnId, prompt: `pergunta ${sessionId}`, modelLabel: 'Auto' });
  const chega = (sessionId: string, seq: number, evento: Record<string, unknown>) =>
    chats.onEvent({ turnId: `t-${sessionId}`, sessionId, seq, ...evento } as ChatStreamEvent);
  const texto = (sessionId: string, seq: number, text: string) => chega(sessionId, seq, { type: 'text_delta', text });
  const passo = (sessionId: string, seq: number, id: string, state: string, extra = {}) =>
    chega(sessionId, seq, { type: 'step', tool: 'chrome_click', step: { id, kind: 'click', state, ...extra } });
  const abre = async (sessionId?: string, windowId = JANELA) => (await chats.view({ windowId, sessionId })).conversation;
  return { chats, patches, fins, comeca, chega, texto, passo, abre };
}
const resposta = (c: Conversation) => c.messages.at(-1)!;

beforeEach(() => {
  local = {};
  sessao = {};
});

describe('panel conversations in the service worker', () => {
  it('two turns at the same time do not mix, and the panel reaches the same state through the notices', async () => {
    const { chats, patches, comeca, texto, abre } = cenario();
    const painel = await abre('a');
    await comeca('a');
    await comeca('b');
    texto('a', 1, 'um ');
    texto('b', 1, 'dois ');
    texto('a', 2, 'mais um');
    for (const p of patches) if (p.sessionId === 'a') applyPatch(painel, p);
    assert.deepEqual(painel, await abre('a'));
    assert.equal(resposta(painel).text, 'um mais um');
    assert.equal(resposta(await abre('b')).text, 'dois ');
    assert.deepEqual(chats.running(), ['a', 'b']);
    assert.deepEqual(patches.filter((p) => p.sessionId === 'a').map((p) => p.rev), [1, 2, 3]);
  });

  it('a conversation works on only one thing at a time', async () => {
    const { comeca } = cenario();
    const [um, dois] = await Promise.all([comeca('a', 't1'), comeca('a', 't2')]);
    assert.ok(um);
    assert.equal(dois, null);
  });

  it('a repeated, late or finished-turn event changes nothing', async () => {
    const { comeca, texto, chega, abre, fins } = cenario();
    await comeca('a');
    texto('a', 1, 'x');
    texto('a', 1, 'x');
    chega('a', 2, { type: 'result', conversationId: 'c1', status: 'SUCCESS', response: '' });
    texto('a', 3, 'tarde');
    chega('a', 4, { type: 'error', message: 'cancelado' });
    const conversa = await abre('a');
    assert.equal(resposta(conversa).text, 'x');
    assert.equal(conversa.messages.length, 2);
    assert.equal(conversa.turn, null);
    assert.deepEqual(fins, ['a result']);
  });

  it('the service worker restarts: comes back from what it stored and says how far it received', async () => {
    const antes = cenario();
    await antes.abre('a');
    await antes.comeca('a');
    antes.texto('a', 1, 'parte 1; ');
    antes.passo('a', 2, 'p1', 'active', { target: 'Entrar' });
    await vira();

    const depois = cenario();
    await depois.chats.ready;
    assert.deepEqual(depois.chats.resumePoints(), [{ turnId: 't-a', sessionId: 'a', seq: 2 }]);
    const conversa = await depois.abre();
    assert.equal(conversa.id, 'a', 'the window lost the conversation it was showing');
    assert.deepEqual(conversa.messages.map((m) => m.role), ['user', 'assistant']);
    depois.passo('a', 2, 'p1', 'active', { target: 'Entrar' });
    depois.passo('a', 3, 'p1', 'done', { target: 'Entrar' });
    depois.texto('a', 4, 'parte 2');
    depois.chega('a', 5, { type: 'result', conversationId: 'c1', status: 'SUCCESS', response: '' });
    const fim = await depois.abre('a');
    assert.equal(resposta(fim).text, 'parte 1; parte 2');
    assert.deepEqual(resposta(fim).steps, [{ id: 'p1', kind: 'click', target: 'Entrar', state: 'done' }]);
    assert.equal(fim.conversationId, 'c1');
    await vira();
    assert.ok(!Object.keys(sessao).some((k) => k.startsWith('levitate_turn_')), 'a turn was left in memory');
  });

  it('stopping marks the reply, without an error message, and closes the open steps', async () => {
    const { chats, comeca, texto, passo, abre, fins } = cenario();
    await comeca('a');
    texto('a', 1, 'metade');
    passo('a', 2, 'p1', 'active');
    assert.equal(chats.stop('a'), 't-a');
    assert.equal(chats.stop('a'), null);
    const conversa = await abre('a');
    assert.equal(conversa.messages.length, 2);
    assert.deepEqual([resposta(conversa).stopped, resposta(conversa).steps[0]!.state], [true, 'stopped']);
    assert.deepEqual(fins, ['a stopped']);
    assert.ok(await comeca('a', 't2'), 'could not continue after stopping');
  });

  it('an error without a reply becomes the error message; with a reply, comes after it', async () => {
    const { comeca, texto, chega, abre } = cenario();
    await comeca('a');
    chega('a', 1, { type: 'error', message: 'sem cota' });
    assert.deepEqual((await abre('a')).messages.map((m) => [m.role, m.text]), [['user', 'pergunta a'], ['error', 'sem cota']]);
    await comeca('b');
    texto('b', 1, 'até aqui');
    chega('b', 2, { type: 'error', message: 'x', code: 'lost' });
    const b = await abre('b');
    assert.deepEqual(b.messages.map((m) => m.role), ['user', 'assistant', 'error']);
    assert.match(b.messages[2]!.text, /reiniciou no meio/);
  });

  it('each window remembers its own; a new window shows the last one; reading again does not switch', async () => {
    const { chats, comeca, abre } = cenario();
    await comeca('a');
    await comeca('b');
    await abre('a', 1);
    await abre('b', 2);
    assert.equal((await abre(undefined, 1)).id, 'a');
    assert.equal((await abre(undefined, 3)).id, 'a');
    await chats.view({ windowId: 1, sessionId: 'b', refresh: true });
    assert.equal((await abre(undefined, 1)).id, 'a');
  });

  it('clearing the history spares the one working; deleting notifies the panels', async () => {
    const { chats, patches, comeca, chega } = cenario();
    await comeca('pronta');
    chega('pronta', 1, { type: 'result', conversationId: 'c', status: 'SUCCESS', response: 'ok' });
    await comeca('ocupada');
    await chats.clear();
    assert.deepEqual((await chats.list()).map((c) => c.id), ['ocupada']);
    assert.deepEqual(patches.filter((p) => p.deleted).map((p) => p.sessionId), ['pronta']);
  });
});

describe('the same step reported by the agent and by whoever runs it', () => {
  const pagina = (id: string, state: ActionStep['state'], extra: Partial<ActionStep> = {}): ActionStep => ({ id, kind: 'click', state, ...extra });
  const passos = async (c: ReturnType<typeof cenario>) => resposta(await c.abre('a')).steps;

  for (const ordem of ['agente antes', 'página antes']) {
    it(`a single step, with the name and progress from the page (${ordem})`, async () => {
      const c = cenario();
      await c.comeca('a');
      const daPagina = () => c.chats.onStep('a', 'chrome_click', pagina('u1', 'active', { target: 'Entrar' }));
      if (ordem === 'página antes') daPagina();
      c.passo('a', 1, 'p1', 'active');
      if (ordem === 'agente antes') daPagina();
      c.chats.onStep('a', 'chrome_click', pagina('u1', 'waiting', { target: 'Entrar' }));
      assert.equal((await passos(c))[0]!.state, 'waiting');
      c.chats.onStep('a', 'chrome_click', pagina('u1', 'denied', { target: 'Entrar' }));
      c.passo('a', 2, 'p1', 'error');
      const lista = await passos(c);
      assert.equal(lista.length, 1);
      assert.deepEqual([lista[0]!.target, lista[0]!.state], ['Entrar', 'denied']);
    });
  }

  it('two clicks in a row are two steps, each with its pair', async () => {
    const c = cenario();
    await c.comeca('a');
    for (const [i, nome] of ['Um', 'Dois'].entries()) {
      c.passo('a', i * 2 + 1, `p${i}`, 'active');
      c.chats.onStep('a', 'chrome_click', pagina(`u${i}`, 'active', { target: nome }));
      c.chats.onStep('a', 'chrome_click', pagina(`u${i}`, 'done', { target: nome }));
      c.passo('a', i * 2 + 2, `p${i}`, 'done');
    }
    assert.deepEqual((await passos(c)).map((s) => [s.target, s.state]), [['Um', 'done'], ['Dois', 'done']]);
  });

  it('the agent gave up before the page answered: the step ends with an error', async () => {
    const c = cenario();
    await c.comeca('a');
    c.passo('a', 1, 'p1', 'active');
    c.chats.onStep('a', 'chrome_click', pagina('u1', 'active', { parts: [{ kind: 'click', state: 'done' }, { kind: 'wait', state: 'active' }], index: 2, total: 2 }));
    c.passo('a', 2, 'p1', 'error');
    const [passo] = await passos(c);
    assert.equal(passo!.state, 'error');
    assert.deepEqual(passo!.parts!.map((p) => p.state), ['done', 'error']);
  });
});

describe('steps saved by an old version', () => {
  it('become the new format; what is not recognized is left out', () => {
    const lidos = readSteps([
      'chrome_snapshot',
      { label: 'chrome_navigate|exemplo.com.br', state: 'done' },
      { label: 'chrome_dom_action|4 step(s)', state: 'done' },
      { label: 'chrome_dom_action|click', state: 'error' },
      { label: 'chrome_dom_query|page_state', state: 'done' },
      { label: 'chrome_dom_query|carrinho|cart...', state: 'done' },
      { label: 'chrome_dom_query|.preco', state: 'done' },
      { label: 'ferramenta_desconhecida|x', state: 'active' },
      { id: 'n', kind: 'click', state: 'done', target: 'Entrar' },
      null,
      7,
      { nada: 1 },
    ]);
    assert.deepEqual(
      lidos.map(({ kind, host, target, total, state }) => [kind, host ?? target ?? total, state]),
      [
        ['read', undefined, 'done'],
        ['open', 'exemplo.com.br', 'done'],
        ['other', 4, 'done'],
        ['click', undefined, 'error'],
        ['read', undefined, 'done'],
        ['find', 'carrinho', 'done'],
        ['read', undefined, 'done'],
        ['other', undefined, 'done'],
        ['click', 'Entrar', 'done'],
      ]
    );
    assert.deepEqual(readSteps(undefined), []);
  });
});
