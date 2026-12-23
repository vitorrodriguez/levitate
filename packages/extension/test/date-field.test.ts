import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { monthIn, parseWanted, saysDate, writeAs } from '../src/page/date-field.js';

const abril = parseWanted('2026-04-03')!;

describe('set_date: reading and writing dates', () => {
  it('accepts only a date that exists, in the requested format', () => {
    assert.equal(parseWanted('2026-02-30'), null);
    assert.equal(parseWanted('03/04/2026'), null);
    assert.equal(parseWanted('2026-13'), null);
    assert.equal(parseWanted('2024-02-29')?.day, 29);
    assert.equal(parseWanted('2026-04-03T08:30')?.time, '08:30');
  });

  it('writes in the format the field describes', () => {
    for (const [dica, texto] of [
      ['dd/mm/aaaa', '03/04/2026'],
      ['MM/DD/YYYY', '04/03/2026'],
      ['Ex.: DD-MM-YYYY', '03-04-2026'],
      ['yyyy-mm-dd', '2026-04-03'],
      ['TT.MM.JJJJ', '03.04.2026'],
      ['JJ/MM/AAAA', '03/04/2026'],
      ['d/m/yy', '3/4/26'],
      ['Vencimento (dd/mm/aaaa)', '03/04/2026'],
    ] as const) assert.equal(writeAs(dica, abril), texto, dica);
    assert.equal(writeAs('dd/mm/aaaa hh:mm', parseWanted('2026-04-03T08:30')!), '03/04/2026 08:30');
    for (const dica of ['', 'Selecione a data', 'mm/mm/aaaa', 'add/mm/aaaax', '31/12/2026']) assert.equal(writeAs(dica, abril), null, dica);
  });

  it('03/04 and 04/03 are not confused', () => {
    assert.equal(saysDate('04/03/2026', abril), false);
    assert.equal(saysDate('03/04/2026', abril), false, 'with numbers only there is no way to know the order');
    assert.equal(saysDate('03/04/2026', abril, '', true), true);
    assert.equal(saysDate('03/05/2026', abril, '', true), false);
    assert.equal(saysDate('2026-04-03', abril), true);
    assert.equal(saysDate('2026-03-04', abril), false);
    assert.equal(saysDate('3 de abr. de 2026', abril), true);
    assert.equal(saysDate('April 3, 2026', abril), true);
    assert.equal(saysDate('4 de março de 2026', abril), false);
    assert.equal(saysDate('April 13, 2026', abril), false);
  });

  it('finds the month by name, in the page\'s language too', () => {
    assert.equal(monthIn('Março 2026'), 3);
    assert.equal(monthIn('sept. 2026', 'fr'), 9);
    assert.equal(monthIn('Dezember 2026', 'de'), 12);
    assert.equal(monthIn('Escolha a data'), null);
  });
});
