import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import {
  cleanStepTarget,
  countActions,
  describeToolCall,
  parseActionStep,
  stepHost,
  stepRows,
  TypedValues,
  type ActionStep,
} from '../src/index.js';

describe('target name of a step', () => {
  it('an ordinary name passes whole', () => {
    for (const nome of ['Entrar', 'CEP', 'Finalizar compra (2)', 'Salvar & sair', '日本語', '🛒']) {
      assert.equal(cleanStepTarget(nome), nome);
    }
  });

  it('a hostile name becomes short text, on one line, without invisible or reversed characters', () => {
    assert.equal(cleanStepTarget('Entrar\u202e\u0007\n agora\u200b\u2066'), 'Entrar agora');
    assert.equal(cleanStepTarget('a\u0301\u0301\u0301\u0301\u0301\u0301'), 'á\u0301\u0301');
    const longo = cleanStepTarget('palavra '.repeat(5_000))!;
    assert.ok([...longo].length <= 40 && longo.endsWith('…'), longo);
    // The cut does not split an emoji in half.
    assert.doesNotMatch(cleanStepTarget('🛒'.repeat(100))!, /\p{Cs}/u);
  });

  it('a name that is secret, empty or not text is not said', () => {
    for (const nome of ['Senha', 'Digite sua senha', 'password', 'Código CVV', '', '   ', '\u200b', '---', undefined, null, 7, {}]) {
      assert.equal(cleanStepTarget(nome), undefined, String(nome));
    }
  });

  it('a long number, which may be a card or document, is not said', () => {
    for (const numero of ['4111 1111 1111 1111', '123.456.789-09', '12.345.678/0001-95']) {
      assert.doesNotMatch(cleanStepTarget(`Usar ${numero}`) ?? '', /\d/, numero);
    }
    assert.equal(cleanStepTarget('Pedido 12345'), 'Pedido 12345');
  });
});

describe('site of a step', () => {
  it('domain only, without path, query or password', () => {
    assert.equal(stepHost('https://www.loja.com.br/conta?token=abc#x'), 'loja.com.br');
    assert.equal(stepHost('https://ana:segredo@loja.example/'), 'loja.example');
    assert.equal(stepHost('loja.com/ofertas'), 'loja.com');
  });
  it('a long domain loses the start, not the end, which says whose the site is', () => {
    const host = stepHost(`https://banco.com.br.${'a'.repeat(50)}.golpe.example/`)!;
    assert.ok(host.startsWith('…') && host.endsWith('.golpe.example') && host.length <= 40, host);
  });
  it('what is not from the web does not show', () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,oi', 'file:///C:/x', 'chrome://settings', '', 3, undefined]) {
      assert.equal(stepHost(url), undefined, String(url));
    }
  });
});

describe('valor digitado', () => {
  const VALOR = 'ZQX-7788-valor';
  const lote = {
    actions: [
      { action: 'fill', selector: '#cep', textMatch: 'CEP', value: VALOR },
      { action: 'choose_option', textMatch: 'UF', value: VALOR, filterText: `${VALOR}2` },
      { action: 'click', textMatch: VALOR },
      { action: 'press_key', key: 'Z' },
      { action: 'press_key', key: 'Enter' },
      { action: 'wait', textMatch: VALOR },
    ],
  };

  it('no step carries the value, selector or character-writing key', () => {
    const typed = new TypedValues();
    const passos = [
      describeToolCall('chrome_type', { selector: '#x', textMatch: 'Nome', text: VALOR }, typed),
      describeToolCall('chrome_dom_action', lote, typed),
      describeToolCall('chrome_dom_query', { mode: 'find', containsText: VALOR }, typed),
      describeToolCall('chrome_press_key', { key: 'Q' }, typed),
      describeToolCall('chrome_click', { textMatch: 'zqx 7788' }, typed),
    ];
    assert.doesNotMatch(JSON.stringify(passos), /ZQX|7788|valor|#|"Z"|"Q"/i);
    assert.deepEqual(passos[0], { kind: 'fill', target: 'Nome' });
    assert.deepEqual(passos[1]!.parts!.map((p) => [p.kind, p.target]), [
      ['fill', 'CEP'],
      ['choose', 'UF'],
      ['click', undefined],
      ['key', undefined],
      ['key', 'Enter'],
      ['wait', undefined],
    ]);
  });

  it('the field itself with the value inside does not become a name, not even with a mask', () => {
    const typed = new TypedValues();
    typed.addFrom('chrome_type', { text: '01001000' });
    assert.equal(typed.clean('01001-000'), undefined);
    assert.equal(typed.clean('CEP 01001-000'), undefined);
    assert.equal(typed.clean('CEP'), 'CEP');
  });

  it('the memory passes to an extension that has just been born, and the newest stays', () => {
    const servidor = new TypedValues();
    for (let i = 0; i < 1_000; i += 1) servidor.addFrom('chrome_type', { text: `antigo-${i}` });
    const nova = new TypedValues();
    nova.addFrom('chrome_type', { text: 'recente' });
    nova.restore(servidor.values());
    assert.equal(nova.clean('antigo-150'), undefined);
    assert.equal(nova.clean('recente'), undefined);
    assert.equal(nova.values().length, 1_000);
    nova.restore(undefined);
    nova.restore('texto');
    assert.equal(nova.values().length, 1_000);
  });

  it('a huge text takes little memory, and still does not show up', () => {
    v8.setFlagsFromString('--expose_gc');
    const collect = vm.runInNewContext('gc') as () => void;
    const heap = (): number => {
      collect();
      return process.memoryUsage().heapUsed / 1e6;
    };
    const typed = new TypedValues();
    typed.addFrom('chrome_type', { text: 'curto' });
    const before = heap();
    // Through JSON, as they come from the network: each one is a string of its own.
    for (let i = 0; i < 100; i += 1) {
      typed.addFrom('chrome_type', JSON.parse(JSON.stringify({ text: `${i} ${'segredo '.repeat(110_000)}` })) as Record<string, unknown>);
    }
    const grown = heap() - before;
    assert.ok(grown < 10, `100 texts of 900 KB keep ${Math.round(grown)} MB`);
    assert.equal(typed.values().length, 101, 'a long text made it forget a short one');
    assert.equal(typed.clean('curto'), undefined);

    const long = `Inicio ${'abc '.repeat(5_000)}FIM-SECRETO`;
    typed.addFrom('chrome_type', { text: long });
    const restored = new TypedValues();
    restored.restore(typed.values());
    for (const memory of [typed, restored]) {
      assert.equal(memory.clean(long), undefined);
      assert.equal(memory.clean(long.slice(0, 60)), undefined);
      // The end of the text is not remembered, so what comes after its beginning goes too.
      assert.equal(memory.redact(`Digitou ${long} no campo`), 'Digitou •••');
      assert.equal(memory.redact(`Digitou ${JSON.stringify(long)}`), 'Digitou "•••');
      assert.equal(memory.redact('Digitou Inicio no campo'), 'Digitou Inicio no campo');
    }
  });

  it('is removed from a sentence, even escaped', () => {
    const typed = new TypedValues();
    typed.addFrom('chrome_type', { text: 'linha "um"\nfim' });
    assert.equal(typed.redact('Digitou linha "um"\nfim no campo'), 'Digitou ••• no campo');
    assert.equal(typed.redact('value="linha \\"um\\"\\nfim"'), 'value="•••"');
  });
});

describe('reading and counting steps', () => {
  const lote: ActionStep = {
    id: 'x',
    kind: 'click',
    state: 'stopped',
    index: 3,
    total: 4,
    parts: [
      { kind: 'fill', target: 'CEP', state: 'done' },
      { kind: 'click', target: 'Entrar', state: 'error' },
      { kind: 'click', state: 'stopped' },
      { kind: 'wait' },
    ],
  };
  it('the batch counts what happened and lists how far it got', () => {
    assert.equal(countActions([lote, { id: 'y', kind: 'read', state: 'done' }]), 3);
    assert.equal(stepRows(lote).length, 3);
    assert.equal(countActions([{ id: '', kind: 'other', state: 'done', total: 4 }]), 4);
  });
  it('a step from outside is checked field by field', () => {
    assert.deepEqual(parseActionStep(structuredClone(lote)), lote);
    assert.equal(parseActionStep({ kind: 'toString', state: 'done' }), null);
    assert.equal(parseActionStep({ kind: 'click', state: 'voando' }), null);
    assert.equal(parseActionStep('click'), null);
    const lido = parseActionStep({ id: 1, kind: 'click', state: 'done', target: `Ok\u202e${'x'.repeat(500)}`, host: 'https://a.example/b?c=d', extra: 1 });
    assert.equal(lido!.host, 'a.example');
    assert.ok(lido!.target!.length <= 40 && !lido!.target!.includes('\u202e'));
    assert.deepEqual(Object.keys(lido!).sort(), ['host', 'id', 'kind', 'state', 'target']);
  });
});
