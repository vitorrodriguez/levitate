import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatStreamEvent } from '@agy-chrome/shared';
import { ChatTurns } from '../src/chat-turns.js';
import { buildFollowUpPrompt, TurnSteps } from '../src/agy-runner.js';

const texto = (turnId: string, text: string): ChatStreamEvent => ({ type: 'text_delta', turnId, text });
const fim = (turnId: string): ChatStreamEvent => ({ type: 'result', turnId, conversationId: 'c', status: 'SUCCESS', response: '' });

function cenario() {
  const saiu: ChatStreamEvent[] = [];
  const turnos = new ChatTurns((event) => void saiu.push(event));
  const lidos = () => saiu.splice(0).map((e) => `${e.turnId}:${e.seq ?? '-'}:${e.type === 'text_delta' ? e.text : e.type}`);
  return { turnos, lidos };
}

describe('panel turn with the extension dropping and coming back', () => {
  it('sends only what was missed, in order, and then continues live', () => {
    const { turnos, lidos } = cenario();
    turnos.begin('t', 's');
    turnos.record(texto('t', 'a'));
    turnos.record(texto('t', 'b'));
    assert.deepEqual(lidos(), ['t:1:a', 't:2:b']);
    turnos.pause();
    turnos.record(texto('t', 'c'));
    assert.deepEqual(lidos(), [], 'spoke before knowing what it already had');
    assert.deepEqual(turnos.resume([{ turnId: 't', sessionId: 's', seq: 1 }]), []);
    assert.deepEqual(lidos(), ['t:2:b', 't:3:c']);
    turnos.record(texto('t', 'd'));
    assert.deepEqual(lidos(), ['t:4:d']);
  });

  it('a turn that ended while it was away is still delivered', () => {
    const { turnos, lidos } = cenario();
    turnos.begin('t', 's');
    turnos.pause();
    turnos.record(fim('t'));
    turnos.record(texto('t', 'atrasado'));
    turnos.resume([{ turnId: 't', sessionId: 's', seq: 0 }]);
    assert.deepEqual(lidos(), ['t:1:result']);
  });

  it('a turn the server does not know is ended, so the panel does not wait forever', () => {
    const saiu: ChatStreamEvent[] = [];
    const turnos = new ChatTurns((event) => void saiu.push(event));
    turnos.resume([{ turnId: 'velho', sessionId: 's', seq: 9 }]);
    assert.equal(saiu.length, 1);
    assert.ok(saiu[0]!.type === 'error' && saiu[0]!.code === 'lost' && saiu[0]!.sessionId === 's');
  });

  it('a turn the extension does not know is returned to be canceled', () => {
    const { turnos } = cenario();
    turnos.begin('a', 'sa');
    turnos.begin('b', 'sb');
    turnos.begin('pronto', 'sc');
    turnos.record(fim('pronto'));
    assert.deepEqual(turnos.resume([{ turnId: 'a', sessionId: 'sa', seq: 0 }]), ['sb']);
  });
});

describe('agy notices become steps', () => {
  const aviso = (state: string, extra: Record<string, unknown> = {}, args: unknown = { textMatch: 'Entrar' }) =>
    ({ state, tool_info: { name: 'call_mcp_tool', parameters: { ToolName: 'chrome_click', Arguments: args } }, ...extra }) as never;

  it('the same tool use is the same step, with or without step_index', () => {
    const passos = new TurnSteps();
    const a = passos.read(aviso('ACTIVE', { step_index: 4 }))!;
    const b = passos.read(aviso('DONE', { step_index: 4 }))!;
    assert.equal(a.step.id, b.step.id);
    assert.deepEqual([a.step.state, b.step.state, b.step.target, b.tool], ['active', 'done', 'Entrar', 'chrome_click']);
    const c = passos.read(aviso('ACTIVE'))!;
    const d = passos.read(aviso('ERROR'))!;
    assert.notEqual(c.step.id, a.step.id);
    assert.equal(d.step.id, c.step.id);
    assert.equal(d.step.state, 'error');
  });

  it('the end without the arguments keeps the description from the start', () => {
    const passos = new TurnSteps();
    passos.read(aviso('ACTIVE', { step_index: 1 }));
    const fim = passos.read({ state: 'DONE', step_index: 1 } as never)!;
    assert.deepEqual([fim.tool, fim.step.target, fim.step.state], ['chrome_click', 'Entrar', 'done']);
  });

  it('arguments given as text are read; what is not a tool does not become a step', () => {
    const passos = new TurnSteps();
    assert.equal(passos.read(aviso('ACTIVE', {}, '{"textMatch":"Sair"}'))!.step.target, 'Sair');
    assert.equal(passos.read(aviso('ACTIVE', {}, 'quebrado'))!.step.target, undefined);
    assert.equal(passos.read({ state: 'ACTIVE', step_index: 9 } as never), null);
  });
});

describe('conversation tab and the tab the person is viewing', () => {
  const aba = (tabId: number, url: string) => ({ tabId, url, title: 't', active: true, windowId: 1 }) as never;
  it('the agent stays on its tab and knows which one "this tab" is', () => {
    const prompt = buildFollowUpPrompt('Continue', 'w', aba(1, 'https://a.example/x?segredo'), aba(2, 'https://b.example/y?segredo'));
    assert.match(prompt, /PINNED TAB: tabId=1\b/);
    assert.match(prompt, /looking at another tab of the group: .*tabId=2\b.*Keep working in the pinned tab/);
    assert.doesNotMatch(prompt, /segredo/);
  });
  it('without its tab, it does not take the person\'s', () => {
    const prompt = buildFollowUpPrompt('Continue', 'w', null, aba(2, 'https://b.example/'));
    assert.match(prompt, /No tab is pinned/);
    assert.match(prompt, /do not take over that one/);
  });
  it('person outside the group: nothing about their tab is told', () => {
    assert.match(buildFollowUpPrompt('Continue', 'w', aba(1, 'https://a.example/'), 'outside'), /outside the Levitate group, which you cannot see/);
  });
});
