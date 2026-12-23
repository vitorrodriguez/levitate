import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFamilies,
  findModel,
  idFor,
  nearestEffort,
  pushRecent,
  vanished,
  type Family,
} from '../src/sidepanel/model-catalog.js';

const MODELS = fs
  .readFileSync(path.resolve('../bridge/test/agy-models.txt'), 'utf8')
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => {
    const [id, label] = line.split('\t');
    return { id: id!, label: label! };
  });
const families = buildFamilies(MODELS);
const family = (name: string): Family => families.find((f) => f.name === name) ?? assert.fail(name);

describe('model catalog', () => {
  it('the real list becomes 8 families with the levels that exist', () => {
    const all = ['low', 'medium', 'high', 'xhigh'];
    assert.deepEqual(
      families.map((f) => [f.group, f.name, all.filter((e) => e in f.levels).join(' ')]),
      [
        ['gemini', 'Neon', 'low medium high xhigh'],
        ['gemini', 'Carbon', 'low medium high'],
        ['gemini', 'Helium', 'low medium high xhigh'],
        ['gemini', 'Hydrogen', 'low medium high xhigh'],
        ['orchestrator', 'Orchestrator (Neon)', ''],
        ['orchestrator', 'Orchestrator (Carbon)', ''],
        ['claude', 'Opus 5.5', 'low medium high'],
        ['claude', 'Sonnet 5.5', 'low medium high'],
      ]
    );
  });

  it('each list line is reachable, with the id exactly as it came', () => {
    const reachable = families.flatMap((f) => (f.id ? [f.id] : Object.values(f.levels)));
    assert.deepEqual(reachable.sort(), MODELS.map((m) => m.id).sort());
    assert.equal(family('Helium').levels.xhigh, 'gemini-helium-xhigh');
    assert.equal(findModel(families, 'claude-opus-5-5-low')?.effort, 'low');
    assert.equal(findModel(families, 'gemini-pro-orchestrator')?.effort, undefined);
    assert.equal(findModel(families, 'gemini-4-neon'), null);
  });

  it('an unknown format goes to Outros with the label that came', () => {
    const [a, b] = buildFamilies([
      { id: 'grok-9-high', label: 'Grok 9 (High)' },
      { id: 'novo', label: '<img src=x>' },
    ]);
    assert.deepEqual(a, { key: 'grok-9-high', group: 'other', name: 'Grok 9 (High)', levels: {}, id: 'grok-9-high' });
    assert.equal(b!.name, '<img src=x>');
    assert.equal(idFor(b!, 'high'), 'novo');
  });

  it('equal names on screen get the id to tell them apart', () => {
    const names = buildFamilies([
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { id: 'gemini-5-neon-high', label: 'Gemini Neon (High)' },
    ]).map((f) => f.name);
    assert.deepEqual(names, ['Neon (gemini-4-neon)', 'Neon (gemini-5-neon)']);
  });

  it('switching family keeps the effort or goes to the closest, and on a tie to the lower one', () => {
    assert.equal(idFor(family('Neon'), 'xhigh'), 'gemini-4-neon-xhigh');
    assert.equal(idFor(family('Opus 5.5'), 'xhigh'), 'claude-opus-5-5-high');
    const gaps = buildFamilies([
      { id: 'gemini-x-low', label: 'X (Low)' },
      { id: 'gemini-x-high', label: 'X (High)' },
    ])[0]!;
    assert.equal(nearestEffort(gaps, 'medium'), 'low');
    assert.equal(nearestEffort(gaps, 'xhigh'), 'high');
    assert.equal(nearestEffort(family('Orchestrator (Neon)'), 'high'), undefined);
  });

  it('only the current list proves the saved model is gone', () => {
    assert.equal(vanished('gemini-3.8-flash-low', MODELS, 'current'), true);
    assert.equal(vanished('gemini-3.8-flash-low', MODELS, 'saved'), false);
    assert.equal(vanished('gemini-3.8-flash-low', [], 'none'), false);
    assert.equal(vanished('gemini-4-neon-high', MODELS, 'current'), false);
    assert.equal(vanished('', MODELS, 'current'), false);
  });

  it('recent: newest first, without repeats, and Automatic does not get in', () => {
    assert.deepEqual(pushRecent(['a', 'b', 'c', 'd'], 'c'), ['c', 'a', 'b', 'd']);
    assert.deepEqual(pushRecent(['a'], ''), ['a']);
  });
});
