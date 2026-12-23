import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { pickAxOption } from '../src/background/ax-options.js';

const lista = (...nomes: string[]) => nomes.map((name, i) => ({ backendNodeId: i + 1, name }));
const escolhida = (nomes: string[], valor: string, indice?: number) => {
  const pick = pickAxOption(lista(...nomes), valor, indice);
  return pick && 'option' in pick ? pick.option.name : pick && 'same' in pick ? pick.same.length : null;
};

describe('option found through the accessibility tree', () => {
  it('prefers the equal name, then the one starting with the text, then the one containing it', () => {
    assert.equal(escolhida(['Nova Vila Beta', 'Vila Beta Sul', 'vila  béta'], 'Vila Beta'), 'vila  béta');
    assert.equal(escolhida(['Nova Vila Beta', 'Vila Beta Sul'], 'Vila Beta'), 'Vila Beta Sul');
    assert.equal(escolhida(['Nova Vila Beta', 'Outra'], 'Vila Beta'), 'Nova Vila Beta');
    assert.equal(escolhida(['3x4 (azul)', 'Outra'], '3x4 azul'), '3x4 (azul)');
  });

  it('does not choose between two equal ones, unless the agent says which', () => {
    assert.equal(escolhida(['Vila Beta', 'Vila Beta'], 'Vila Beta'), 2);
    assert.equal(escolhida(['Vila Beta', 'Vila Beta'], 'Vila Beta', 1), 'Vila Beta');
    assert.equal(escolhida(['Vila Beta'], 'Vila Beta', 3), null);
  });

  it('without a similar name, nothing; and empty text does not match everything', () => {
    assert.equal(escolhida(['Vila Alfa'], 'Vila Beta'), null);
    assert.equal(escolhida(['Vila Alfa'], ''), null);
    assert.equal(escolhida([], 'Vila Beta'), null);
  });
});
