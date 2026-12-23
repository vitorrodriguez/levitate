import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODELS_CACHE_FILE, listAgyModels, parseAgyModels } from '../src/models.js';

const SAMPLE = fs.readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../test/agy-models.txt'),
  'utf8'
);

describe('reading the output of `agy models`', () => {
  it('reads the 23 models in order, with the id intact', () => {
    const models = parseAgyModels(SAMPLE);
    assert.equal(models.length, 23);
    assert.deepEqual(models[0], { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' });
  });

  it('ignores a malformed line, a dangerous id and a repeat, and limits the label', () => {
    const models = parseAgyModels(
      [
        'Available models:',
        'sem-rotulo\t',
        '\tsem id',
        '--sandbox=false\tFlag disfarçada',
        'com espaço\tRuim',
        'bom-1\tBom\u202e<b>\u0007 nome',
        'bom-1\tRepetido',
        `longo\t${'x'.repeat(500)}`,
      ].join('\r\n')
    );
    assert.deepEqual(
      models.map((m) => m.id),
      ['bom-1', 'longo']
    );
    assert.equal(models[0]!.label, 'Bom <b> nome');
    assert.equal(models[1]!.label.length, 60);
  });
});

describe('last good list', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-modelos-'));
  const cache = path.join(dir, MODELS_CACHE_FILE);
  const previousCwd = process.cwd();
  const previousConfig = process.env.AGY_BRIDGE_CONFIG_DIR;
  /* `node models` runs the `models` file of the current folder: a fake `agy` without its own program. */
  const agy = (body: string) => fs.writeFileSync(path.join(dir, 'models'), body);
  const list = () => listAgyModels(process.execPath, 5_000);

  before(() => {
    process.env.AGY_BRIDGE_CONFIG_DIR = dir;
    process.chdir(dir);
  });
  after(() => {
    process.chdir(previousCwd);
    if (previousConfig === undefined) delete process.env.AGY_BRIDGE_CONFIG_DIR;
    else process.env.AGY_BRIDGE_CONFIG_DIR = previousConfig;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('without the program and without a saved list, invents none', async () => {
    assert.deepEqual(await listAgyModels('agy-que-nao-existe'), { models: [], source: 'none' });
  });

  it('the current list is saved and returned after each kind of failure', async () => {
    agy(`process.stdout.write('a-low\\tA (Low)\\n');`);
    assert.deepEqual(await list(), { models: [{ id: 'a-low', label: 'A (Low)' }], source: 'current' });

    for (const broken of [
      `process.stdout.write('parcial\\tParcial\\n'); process.exitCode = 1;`,
      `console.log('nada que sirva');`,
      `setTimeout(() => {}, 60000);`,
    ]) {
      agy(broken);
      const result = await listAgyModels(process.execPath, 1_500);
      assert.equal(result.source, 'saved', broken);
      assert.deepEqual(result.models, [{ id: 'a-low', label: 'A (Low)' }]);
      assert.ok(result.savedAt! > 0);
    }
  });

  it('a damaged or tampered saved file is checked again', async () => {
    fs.writeFileSync(cache, '{quebrado');
    assert.equal((await listAgyModels('agy-que-nao-existe')).source, 'none');
    fs.writeFileSync(cache, JSON.stringify({ models: [null, { id: '-x', label: 'x' }, { id: 'ok', label: 'Ok' }] }));
    assert.deepEqual((await listAgyModels('agy-que-nao-existe')).models, [{ id: 'ok', label: 'Ok' }]);
  });

  it('simultaneous requests run the program once', async () => {
    agy(`require('node:fs').appendFileSync('vezes', 'x'); process.stdout.write('a\\tA\\n');`);
    await Promise.all([list(), list(), list()]);
    assert.equal(fs.readFileSync(path.join(dir, 'vezes'), 'utf8'), 'x');
  });
});
