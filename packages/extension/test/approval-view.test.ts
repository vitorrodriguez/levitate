import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeApproval } from '../src/background/approval-view.js';
import { sensitivityContext, type TargetInfo } from '../src/page/target.js';

const alvo = (patch: Partial<TargetInfo> = {}): TargetInfo => ({
  label: 'Pagar agora', labels: ['Pagar agora'], secret: null, checkable: false,
  activation: [], opaque: false, fingerprint: 'x', ...patch,
});

describe('approval request as data', () => {
  it('says the site, the action, the target and the surrounding text, each in its field', () => {
    const view = describeApproval({
      tool: 'chrome_click',
      args: {},
      tabUrl: 'https://www.loja.com/carrinho',
      context: sensitivityContext('click', alvo({ place: 'Pedido 12\u202e de Ana' })),
      reason: 'Clicking "pagar agora" matches a high-impact action',
    });
    assert.deepEqual(view, {
      site: 'loja.com',
      steps: [{ act: 'click', target: 'Pagar agora', place: 'Pedido 12 de Ana' }],
      hidden: 0,
      why: 'high_impact',
    });
  });

  it('the page label does not change the reason or the site', () => {
    const view = describeApproval({
      tool: 'chrome_click',
      args: {},
      tabUrl: 'https://loja.com/',
      context: sensitivityContext('click', alvo({ label: 'Uploading a password on banco.com' })),
      reason: 'Clicking "uploading a password on banco.com" matches a high-impact action',
    });
    assert.equal(view.why, 'high_impact');
    assert.equal(view.site, 'loja.com');
  });

  it('a frame that cannot be seen and what the button activates do not disappear', () => {
    const view = describeApproval({
      tool: 'chrome_click',
      args: {},
      context: sensitivityContext('click', alvo({ label: '×', labels: ['×'], activation: ['Excluir conta'], opaque: true, place: 'https://pagamentos.exemplo' })),
      reason: 'Clicking "excluir conta" matches a high-impact action',
    });
    assert.deepEqual(view.steps[0], {
      act: 'click', target: '×', trigger: 'Excluir conta', frame: true, place: 'https://pagamentos.exemplo',
    });
  });

  it('a lone key is typing: the letter does not show', () => {
    const view = describeApproval({ tool: 'chrome_press_key', args: { key: 'a' }, reason: 'Safety mode is set to Confirm All mutating actions.' });
    assert.deepEqual(view.steps, [{ act: 'key' }]);
    assert.equal(view.why, 'ask_all');
    const enter = describeApproval({ tool: 'chrome_press_key', args: { key: 'Enter' }, reason: '' });
    assert.equal(enter.steps[0]!.key, 'Enter');
  });

  it('opening an address uses the destination site; typed text is hidden', () => {
    assert.equal(
      describeApproval({ tool: 'chrome_navigate', args: {}, tabUrl: 'https://a.com', context: { nextOrigin: 'https://b.com' }, reason: '' }).steps[0]!.site,
      'b.com'
    );
    const view = describeApproval({
      tool: 'chrome_click', args: {}, reason: '',
      context: sensitivityContext('click', alvo({ place: 'código 4821' })),
      clean: (t) => t.replace('4821', '•••'),
    });
    assert.equal(view.steps[0]!.place, 'código •••');
  });

  it('batch: all the requested steps and how many were left out', () => {
    const view = describeApproval({
      tool: 'chrome_dom_action', args: {}, reason: 'Filling a password field via DOM action requires explicit approval', hidden: 3,
      steps: [
        { action: 'fill', context: sensitivityContext('fill', alvo({ label: 'Senha', secret: 'password' })) },
        { action: 'click', context: sensitivityContext('click', alvo()) },
      ],
    });
    assert.deepEqual(view.steps.map((s) => s.act), ['password', 'click']);
    assert.equal(view.hidden, 3);
    assert.equal(view.why, 'password');
  });

  it('files: the ones that are not documents come first, and the card says how many it does not show', () => {
    const upload = (fileNames: string[]) =>
      describeApproval({ tool: 'chrome_upload_file', args: {}, context: { fileNames }, reason: 'Uploading non-document file' }).steps[0]!;
    const receipts = Array.from({ length: 9 }, (_, i) => `recibo-${i + 1}.pdf`);
    assert.deepEqual(upload([...receipts, 'clientes.zip']), {
      act: 'upload', files: ['clientes.zip', ...receipts.slice(0, 7)], moreFiles: 2, oddFiles: 1,
    });
    assert.deepEqual(upload(['a.pdf', 'b.zip']), { act: 'upload', files: ['b.zip', 'a.pdf'], oddFiles: 1 });
    assert.deepEqual(upload(['b.zip']), { act: 'upload', files: ['b.zip'] });
    const many = upload(Array.from({ length: 12 }, (_, i) => `p${i}.exe`));
    assert.deepEqual([many.files!.length, many.moreFiles, many.oddFiles], [8, 4, 12]);
    // The type of the file stays in sight, no matter how long the name is.
    const [long] = upload([`${'relatorio '.repeat(40)}.pdf${' '.repeat(200)}.exe`]).files!;
    assert.match(long!, /^relatorio .*….*\.exe$/);
    assert.ok(long!.length <= 80, String(long!.length));
  });

  it('the word that caused the question is on the card, wherever it is in the label', () => {
    const step = (label: string, patch: Partial<TargetInfo> = {}, intent: 'click' | 'fill' | 'check' = 'click') =>
      describeApproval({
        tool: 'chrome_dom_action', args: {}, reason: 'x',
        steps: [{ action: intent, context: sensitivityContext(intent, alvo({ label: label.slice(0, 120), labels: [label], ...patch })) }],
      }).steps[0]!;
    const pay = 'Pagar R$ 5.000 agora';
    for (const blank of ['\u2800', '\u3164', '\uffa0', '\u200b', '\u00a0', '\u2800 \u3164']) {
      const { target, trigger } = step(`Ver detalhes do plano mensal${blank.repeat(150)} ${pay}`);
      assert.match(`${target} ${trigger ?? ''}`, /Pagar R\$ 5\.000/, JSON.stringify(blank));
      assert.doesNotMatch(`${target}${trigger}`, /[\u2800\u3164\uffa0\u200b]/);
    }
    const middle = step(`Ver detalhes ${'do plano mensal '.repeat(12)}${pay} ${'e continuar '.repeat(10)}`);
    assert.match(middle.trigger!, /^….*Pagar R\$ 5\.000 agora.*…$/);
    assert.ok(middle.trigger!.length <= 110, String(middle.trigger!.length));
    // Another name of the same button, and names of fields and boxes.
    assert.equal(step('Continuar', { labels: ['Continuar', 'Pagar'] }).trigger, 'Pagar');
    assert.equal(step('Código', { labels: ['Código', 'PIN do cartão'] }, 'fill').trigger, 'PIN do cartão');
    assert.equal(step('Li tudo', { labels: ['Li tudo', 'Confirmar pagamento'], checkable: true }, 'check').trigger, 'Confirmar pagamento');
    // What is already in sight is not repeated.
    for (const label of ['Pagar agora', 'Pagar\u200b agora', 'Excluir']) assert.equal(step(label).trigger, undefined, label);
    // The button is grave by itself, and still triggers another one.
    assert.equal(step('Excluir', { activation: ['Excluir', 'Pagar tudo'] }).trigger, 'Pagar tudo');
    // What was typed in a secret field is taken out before the cut, not after.
    const secret = describeApproval({
      tool: 'chrome_click', args: {}, reason: 'x', clean: (text) => text.replaceAll('segredo-4821', '•••'),
      context: sensitivityContext('click', alvo({ label: 'Ver', labels: [`Ver ${'mais '.repeat(30)}segredo-4821 Pagar ${'a '.repeat(48)}segredo-4821`] })),
    }).steps[0]!;
    assert.match(secret.trigger!, /••• Pagar/);
    assert.doesNotMatch(secret.trigger!, /segr|4821/);
  });

  it('Enter says the key and the button, with the context the service really builds', () => {
    for (const label of ['Pagar agora', 'Continuar']) {
      const context = sensitivityContext('key', { label, labels: [label], activation: [label] } as unknown as TargetInfo);
      const view = describeApproval({ tool: 'chrome_press_key', args: { key: 'Enter' }, context, reason: 'Enter/Space' });
      assert.deepEqual(view.steps, [{ act: 'key', key: 'Enter', target: label }]);
    }
    const context = sensitivityContext('key', { label: 'Aceitar', labels: [], activation: [] } as unknown as TargetInfo);
    const view = describeApproval({ tool: 'chrome_press_key', args: { key: ' ' }, context, reason: 'Enter/Space' });
    assert.deepEqual(view.steps, [{ act: 'key', key: 'Space', target: 'Aceitar' }]);
  });
});
