import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { intentOf, needsApproval, sameText, sensitivityContext, triggerNote, whereNote, type TargetInfo } from '../src/page/target.js';
import { approvalReason } from '../src/background/approval-policy.js';

const alvo = (p: Partial<TargetInfo> = {}): TargetInfo => ({
  label: p.labels?.[0] ?? '',
  labels: [],
  secret: null,
  checkable: false,
  activation: [],
  opaque: false,
  fingerprint: 'f1',
  ...p,
});

describe('S5/S3: decision about the target at the instant of the action', () => {
  const casos: Array<[string, Parameters<typeof needsApproval>, boolean]> = [
    ['clique em rótulo comum', ['click', alvo({ labels: ['Continuar'] }), []], false],
    ['clique em rótulo de alto impacto', ['click', alvo({ labels: ['Pagar'] }), []], true],
    ['aria-label inocente não esconde o texto', ['click', alvo({ labels: ['Continuar', 'Pagar agora'] }), []], true],
    ['alvo já aprovado', ['click', alvo({ labels: ['Pagar'] }), ['f1']], false],
    ['aprovação de outro alvo não serve', ['click', alvo({ labels: ['Pagar R$ 9.999'], fingerprint: 'f2' }), ['f1']], true],
    ['quadro de outra origem', ['click', alvo({ opaque: true }), []], true],
    ['preencher campo comum', ['fill', alvo({ labels: ['Cidade'] }), []], false],
    ['preencher campo chamado Pagar', ['fill', alvo({ labels: ['Pagar a'] }), []], false],
    ['preencher senha sem nome que a denuncie', ['fill', alvo({ secret: 'password', labels: ['Campo 1'] }), []], true],
    ['preencher CVV', ['fill', alvo({ secret: 'cvv', labels: ['Verso'] }), []], true],
    ['preencher e apertar Enter em formulário de pagamento', ['fill', alvo({ labels: ['Obs'], activation: ['Pagar'] }), []], true],
    ['Enter que aciona Excluir', ['key', alvo({ activation: ['Excluir'] }), []], true],
    ['Enter em busca', ['key', alvo({ labels: ['Pagar'], activation: ['Buscar'] }), []], false],
    ['Enter em quadro que não dá para ver', ['key', alvo({ opaque: true }), []], true],
    ['opção Excluir conta, escolhida com um clique', ['click', alvo({ labels: ['Excluir conta'] }), []], true],
    ['caixa de verdade Pagar com cartão', ['check', alvo({ checkable: true, labels: ['Pagar com cartão'] }), []], false],
    ['caixa de verdade Excluir conta', ['check', alvo({ checkable: true, labels: ['Excluir conta'] }), []], true],
    ['rolar até Excluir', ['none', alvo({ labels: ['Excluir'] }), []], false],
  ];
  for (const [nome, args, esperado] of casos) {
    it(`${nome}: ${esperado ? 'asks' : 'does not ask'}`, () => {
      assert.equal(needsApproval(...args), esperado);
      // SafetyGate, which asks the question, must agree with the guard, which blocks the action.
      if (args[2].length > 0) return;
      for (const tool of ['chrome_dom_action', 'chrome_click', 'chrome_type', 'chrome_press_key']) {
        const doVigia = args[0];
        const cabe =
          tool === 'chrome_dom_action' ||
          (tool === 'chrome_click' && doVigia === 'click') ||
          (tool === 'chrome_type' && (doVigia === 'fill' || doVigia === 'key')) ||
          (tool === 'chrome_press_key' && (doVigia === 'fill' || doVigia === 'key'));
        if (!cabe) continue;
        const motivo = approvalReason({
          tool,
          args: {},
          mode: 'confirm_sensitive',
          context: sensitivityContext(doVigia, args[1]),
        });
        assert.equal(motivo !== null, esperado, tool);
      }
    });
  }

  it('filling a checkbox is checking it, not typing', () => {
    assert.equal(intentOf('fill', { checkable: true }), 'check');
    assert.equal(intentOf('fill', { checkable: false }), 'fill');
    assert.equal(intentOf('set_date', { checkable: false }), 'fill');
    assert.equal(intentOf('hover', { checkable: false }), 'none');
  });

  it('checking what is not a real checkbox is clicking', () => {
    assert.equal(intentOf('check', { checkable: true }), 'check');
    assert.equal(intentOf('check', { checkable: false }), 'click');
  });
});

describe('S5: the approved target is that of the same record', () => {
  const casos: Array<[string, string, number, boolean]> = [
    ['Ana', 'Ana', 9000, true],
    ['Ana', 'NOVO', 1000, false],
    ['Cliente 1', 'Cliente 2', 1000, false],
    ['Agora: 12:03:58', 'Agora: 12:04:03', 5000, true],
    ['Termina em 09:58', 'Termina em 09:28', 30_000, true],
    ['Faltam 1h 02m 10s', 'Faltam 1h 01m 55s', 15_000, true],
    // Another scheduled time, not the clock that moved
    ['Acesso 10:22:31', 'Acesso 10:40:02', 5000, false],
    ['Visita 14:00', 'Visita 15:30', 5000, false],
    // The clock moved, but the name next to it changed along
    ['Ana 12:00:01', 'Bia 12:00:03', 2000, false],
    ['Total 10', 'Total 9999', 1000, false],
  ];
  for (const [antes, agora, ms, igual] of casos) {
    it(`"${antes}" and "${agora}" after ${ms / 1000} s: ${igual ? 'igual' : 'outro'}`, () =>
      assert.equal(sameText(antes, agora, ms), igual));
  }

  it('in a row, hour and minute are the record name, not a clock', () => {
    for (const [antes, agora, ms] of [['Horário 09:00', 'Horário 09:15', 15_000], ['Visita 14h00', 'Visita 14h30', 30_000]] as const) {
      assert.equal(sameText(antes, agora, ms, true), false, `${antes} and ${agora}`);
    }
    assert.equal(sameText('Leilão 01:02:10', 'Leilão 01:01:55', 15_000, true), true);
    assert.equal(sameText('Horário 09:00', 'Horário 09:00', 15_000, true), true);
  });

  it('the request says what is activated, when the target name does not tell', () => {
    assert.equal(triggerNote(alvo({ label: 'Excluir conta' }), 'click "×"'), ' (triggers "Excluir conta")');
    assert.equal(triggerNote(alvo({ label: 'Obs', activation: ['Buscar', 'Pagar'] }), 'fill "Obs"'), ' (triggers "Pagar")');
    assert.equal(triggerNote(alvo({ label: 'Excluir' }), 'click "Excluir"'), '');
    assert.equal(triggerNote(alvo({ label: 'Continuar' }), 'click "×"'), '');
    assert.equal(triggerNote(undefined, 'click "×"'), '');
  });

  it('the request says where the target is, with the page text marked', () => {
    const marca = (t: string) => `<${t}>`;
    assert.equal(whereNote(alvo({ place: 'Ana 12/03' }), marca), ' in "<Ana 12/03>"');
    assert.equal(whereNote(alvo(), marca), '');
    assert.equal(whereNote(undefined, marca), '');
    assert.match(whereNote(alvo({ opaque: true }), marca), /unknown address.*every step of this call in that frame/);
    assert.match(whereNote(alvo({ opaque: true, place: 'https://loja.example' }), marca), /opened from <https:\/\/loja\.example>, may show another page now/);
  });
});
