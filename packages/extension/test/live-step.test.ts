import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { TypedValues, type ActionStep, type StepState } from '@agy-chrome/shared';
import { LiveStep, refName } from '../src/background/live-step.js';
import { textsFor } from '../src/shared/texts.js';
import { endedRefused, foldBatch, trailRows, type ChatMessage } from '../src/shared/conversation.js';

const pt = textsFor('pt-BR').step;
const en = textsFor('en-US').step;

function cenario(tool: string, args: Record<string, unknown>, nomes: Record<string, string> = {}) {
  const vistos: ActionStep[] = [];
  const passo = new LiveStep('id', tool, args, new TypedValues(), (ref) => nomes[ref], (s) => void vistos.push(s));
  return { passo, vistos, agora: () => pt.now(vistos.at(-1)!).join(' · ') };
}

describe('progress of a call', () => {
  const actions = [
    { action: 'fill', selector: '#cep', value: '01001-000' },
    { action: 'click', ref: 'd7' },
    { action: 'click', selector: '#sair' },
  ];
  const feito = (index: number, label: string, ok = true, error?: string) => ({ index, ok, label, error });

  it('the batch says the current step, with the name given by the page and never the selector', () => {
    const { passo, vistos, agora } = cenario('chrome_dom_action', { actions }, { d7: 'Entrar' });
    assert.equal(agora(), 'Preenchendo um campo · 1 de 3');
    passo.part(0, [], actions);
    passo.part(1, [feito(0, 'CEP')], actions);
    assert.equal(agora(), 'Clicando em “Entrar” · 2 de 3');
    const antes = vistos.length;
    passo.part(1, [feito(0, 'CEP')], actions);
    assert.equal(vistos.length, antes, 'repeating the same part notified again');
    passo.part(2, [feito(0, 'CEP'), feito(1, 'd7')], actions);
    assert.equal(agora(), 'Clicando · 3 de 3');
    passo.results([feito(0, 'CEP'), feito(1, 'Entrar'), feito(2, '#sair', false, 'APPROVAL_DENIED: x')], actions);
    passo.end(false, 'APPROVAL_DENIED: x');
    const fim = vistos.at(-1)!;
    assert.deepEqual(fim.parts!.map((p) => pt.row(p as never)), ['Preencheu “CEP”', 'Clicou em “Entrar”', 'Sem sua aprovação: clicar']);
    assert.doesNotMatch(JSON.stringify(vistos), /#|01001|"d7"/);
  });

  it('waiting for approval appears and disappears; stopping midway is not an error', () => {
    const { passo, vistos, agora } = cenario('chrome_click', { selector: '#x' });
    passo.named('Pagar agora', { selector: '#x' });
    passo.waiting(true);
    assert.equal(agora(), 'Esperando sua aprovação');
    passo.waiting(false);
    assert.equal(agora(), 'Clicando em “Pagar agora”…');
    passo.end(false, 'STOPPED: the user pressed Stop.');
    assert.equal(vistos.at(-1)!.state, 'stopped');
  });

  it('a reference name comes from the right column, never from the value column', () => {
    const linhas = [
      '[INPUTS (1)]',
      '# | ref | tag | name | label | value | state',
      '1 | d1 | input | cpf | Documento | 999-segredo | enabled',
      '[BUTTONS (1)]',
      '1 | d2 | Entrar | enabled',
    ];
    assert.equal(refName(linhas, 'd1'), 'Documento');
    assert.equal(refName(linhas, 'd2'), 'Entrar');
    assert.equal(refName(linhas, 'd9'), undefined);
  });
});

describe('status texts', () => {
  it('the table\'s sentences, in both languages', () => {
    const passos: Array<[Partial<ActionStep> & { kind: ActionStep['kind'] }, string, string]> = [
      [{ kind: 'open', host: 'mercadolivre.com.br' }, 'Abrindo mercadolivre.com.br…', 'Opening mercadolivre.com.br…'],
      [{ kind: 'read' }, 'Lendo a página…', 'Reading the page…'],
      [{ kind: 'find', target: 'carrinho' }, 'Procurando “carrinho”…', 'Looking for “carrinho”…'],
      [{ kind: 'click', target: 'Entrar' }, 'Clicando em “Entrar”…', 'Clicking “Entrar”…'],
      [{ kind: 'fill', target: 'CEP' }, 'Preenchendo “CEP”…', 'Filling in “CEP”…'],
      [{ kind: 'choose' }, 'Escolhendo uma opção…', 'Choosing an option…'],
      [{ kind: 'wait' }, 'Esperando a página…', 'Waiting for the page…'],
      [{ kind: 'look' }, 'Olhando a tela…', 'Looking at the screen…'],
      [{ kind: 'upload' }, 'Enviando um arquivo…', 'Uploading a file…'],
      [{ kind: 'click', state: 'waiting' }, 'Esperando sua aprovação', 'Waiting for your approval'],
      [{ kind: 'click', target: 'Entrar', index: 3, total: 6 }, 'Clicando em “Entrar” · 3 de 6', 'Clicking “Entrar” · 3 of 6'],
    ];
    for (const [passo, emPt, emEn] of passos) {
      assert.equal(pt.now(passo).join(' · '), emPt);
      assert.equal(en.now(passo).join(' · '), emEn);
    }
  });

  it('turn summary', () => {
    const { status } = textsFor('pt');
    assert.equal(status.summary(6, 12_400), '6 ações em 12 s');
    assert.equal(status.summary(1, 200), '1 ação em 1 s');
    assert.equal(status.summary(3, undefined), '3 ações');
    assert.equal(status.summary(40, 125_000), '40 ações em 2 min 5 s');
    assert.equal(textsFor('en').status.summary(6, 12_400), '6 actions in 12 s');
  });
});

const done = (id: string, state: StepState, extra: Partial<ActionStep> = {}): ActionStep => ({ id, kind: 'click', state, ...extra });
const reply = (steps: ActionStep[], extra: Partial<ChatMessage> = {}): ChatMessage => ({ id: 'r', role: 'assistant', text: '', steps, ...extra });

describe('line of actions', () => {
  it('the step still shown as current stays out of the trail, and only that one', () => {
    const steps = [done('a', 'done'), done('b', 'done')];
    const keys = (live?: string) => trailRows(steps, live).map((line) => line.key);
    assert.deepEqual(keys(), ['a:0', 'b:0']);
    assert.deepEqual(keys('b'), ['a:0'], 'the same action read as done and as happening');
  });

  it('of a batch only the line on the live line stays out', () => {
    const batch = done('a', 'done', { parts: [{ kind: 'fill', state: 'done' }, { kind: 'click', state: 'done' }] });
    assert.deepEqual(trailRows([batch], 'a').map((line) => line.key), ['a:0']);
  });

  it('"not approved" only when the refusal is all there was', () => {
    assert.equal(endedRefused(reply([done('a', 'denied')])), true);
    assert.equal(endedRefused(reply([done('a', 'done'), done('b', 'denied')])), false);
    assert.equal(endedRefused(reply([done('a', 'error'), done('b', 'denied')])), false);
    assert.equal(endedRefused(reply([done('a', 'denied')], { stopped: true })), false);
    assert.equal(endedRefused(reply([])), false);
  });
});

describe('action log', () => {
  const rows = (...states: StepState[]) => states.map((state) => ({ state }));

  it('up to three lines show whole', () => {
    assert.deepEqual(foldBatch(rows('done', 'done', 'done')), { inSight: rows('done', 'done', 'done'), folded: [], total: 0 });
  });

  it('a longer batch folds what went well and nothing else', () => {
    const got = foldBatch(rows('done', 'error', 'done', 'denied', 'stopped', 'waiting'));
    assert.deepEqual(got.inSight, rows('error', 'denied', 'stopped', 'waiting'));
    assert.equal(got.folded.length, 2);
    assert.equal(got.total, 6);
  });
});
