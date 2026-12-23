/**
 * The swap on disk: happy path, crash at each operation, repair on startup and return to the previous
 * version.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, mock } from 'node:test';
import type { UpdateState } from '@agy-chrome/shared';
import {
  abandonCurrent,
  chooseAfterFailure,
  chooseProgram,
  currentVersion,
  findInstallRoot,
  hasMark,
  launcherOf,
  mainOf,
  programOf,
  readPointer,
  setMark,
  storeOf,
  versionsDir,
  writePointer,
} from '../src/install-versions.js';
import { UpdateError } from '../src/update-error.js';
import { sealEnvelope } from '../src/update-manifest.js';
import { keepBaseExtension, placeExtension, selfCheck, settleInstall, storeVersion, switchTo, unpackVersion } from '../src/update-swap.js';
import { createUpdater, type Updater, type UpdaterDeps } from '../src/updater.js';
import { pathToFileURL } from 'node:url';
import {
  abrir,
  diferencas,
  instalar,
  manifesto,
  pacote,
  parDeChaves,
  programa,
  publicar,
  REPO,
  servidorDeRelease,
} from './update-helpers.js';
import { esperar } from './helpers.js';

const VELHA = '0.8.0';
const NOVA = '0.9.0';
const sinal = () => new AbortController().signal;
type Instalacao = ReturnType<typeof instalar>;

/**
 * The crash here is of the process, and the test disk loses nothing: without this, the suite takes three
 * times as long.
 */
fs.fsyncSync = () => {};

/** `fs.cpSync` of Node 22.24 fails on Windows when the path has an accent, as this one has on purpose. */
function copyTree(from: string, to: string): void {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const [source, target] = [path.join(from, entry.name), path.join(to, entry.name)];
    if (entry.isDirectory()) copyTree(source, target);
    else fs.copyFileSync(source, target);
  }
}

async function comInstalacao(run: (i: Instalacao) => Promise<void>, modelo?: Instalacao): Promise<void> {
  const i = instalar(VELHA);
  if (modelo) copyTree(modelo.root, i.root);
  try {
    await run(i);
  } finally {
    mock.restoreAll();
    i.apagar();
  }
}

const zipNovo = pacote(NOVA);
async function guardar(root: string, version = NOVA, zip = zipNovo): Promise<void> {
  const staging = await unpackVersion(root, abrir(zip, version), sinal());
  await keepBaseExtension(root);
  await storeVersion(root, staging, version);
}

/** What the next server does: picks the version, takes the port and checks. Repeats like `main.ts`. */
async function subir(root: string): Promise<string> {
  for (let i = 0; i < 6; i += 1) {
    const dir = chooseProgram(root, 'daemon');
    if (await settleInstall(root, dir)) return dir;
  }
  throw new Error('o servidor recomeça sem parar');
}

/** Program and extension whole and of the same version, which is the one `current.json` says. */
function assertInteira(root: string, dir: string, esperadas: string[], quando: string): void {
  const version = currentVersion(root);
  assert.ok(esperadas.includes(version), `${quando}: stayed on ${version}`);
  assert.equal(dir, programOf(root, version), quando);
  assert.deepEqual(diferencas(dir, version), [], `${quando}: mixed program`);
  assert.deepEqual(diferencas(root, version, 'extension/'), [], `${quando}: mixed extension`);
  assert.equal(fs.readdirSync(path.join(root, 'extension')).length, 4, quando);
}

/**
 * Killed process: disk operation number `n` fails, and all the following ones too, including the cleanup
 * ones. Returns how many happened, and whether the crash actually occurred.
 */
async function comQueda(n: number, run: () => Promise<unknown>): Promise<{ caiu: boolean; operacoes: number }> {
  let operacoes = 0;
  const morre = () => {
    if (operacoes >= n) throw Object.assign(new Error('processo morto'), { code: 'MORTO' });
    operacoes += 1;
  };
  const alvos = ['openSync', 'writeFileSync', 'renameSync', 'rmSync', 'mkdirSync', 'appendFileSync'] as const;
  for (const nome of alvos) {
    const real = fs[nome] as (...args: unknown[]) => unknown;
    mock.method(fs, nome, (...args: unknown[]) => {
      // Reading does not count: it changes nothing.
      if (nome !== 'openSync' || args[1] !== 'r') morre();
      return real.apply(fs, args);
    });
  }
  const abrirReal = fs.promises.open;
  mock.method(fs.promises, 'open', async (...args: Parameters<typeof abrirReal>) => {
    morre();
    return abrirReal(...args);
  });
  let caiu = false;
  await run().catch((err: unknown) => {
    caiu = true;
    if (!/processo morto/.test(String(err))) throw err;
  });
  mock.restoreAll();
  return { caiu, operacoes };
}

describe('update: swap on disk', () => {
  it('leaves the new one in use, the old one stored and the base untouched', () =>
    comInstalacao(async ({ root }) => {
      await guardar(root);
      assertInteira(root, await subir(root), [VELHA], 'stored, not in use yet');
      await guardar(root);
      await switchTo(root, NOVA, 'updated');
      assertInteira(root, await subir(root), [NOVA], 'after the change');
      assert.deepEqual(diferencas(root, VELHA).filter((name) => !name.startsWith('extension/')), []);
      assert.equal(readPointer(root)?.previous, VELHA);
    }));

  it('a process killed at any operation leaves the old one whole or the new one whole', async () => {
    let quedas = 0;
    const finais = new Set<string>();
    for (let n = 0; ; n += 1) {
      let acabou = false;
      await comInstalacao(async ({ root }) => {
        const { caiu } = await comQueda(n, async () => {
          await guardar(root);
          await switchTo(root, NOVA, 'updated');
        });
        acabou = !caiu;
        const dir = await subir(root);
        assertInteira(root, dir, [VELHA, NOVA], `crash at operation ${n}`);
        assert.deepEqual(fs.readdirSync(root).filter((name) => /^extension\.|\.tmp$/.test(name)), [], `leftover at ${n}`);
        finais.add(currentVersion(root));
      });
      if (acabou) break;
      quedas += 1;
    }
    assert.ok(quedas > 40, `too few operations: ${quedas}`);
    assert.deepEqual([...finais].sort(), [VELHA, NOVA]);
  });

  // Half a minute: only runs with LEVITATE_TESTE_LONGO=1.
  it('withstands another crash in the middle of the repair', { skip: !process.env.LEVITATE_TESTE_LONGO }, async () => {
    const modelo = instalar(VELHA);
    await guardar(modelo.root);
    let consertos = 0;
    for (let n = 0; ; n += 1) {
      let acabou = false;
      for (let m = 0; ; m += 1) {
        let consertou = false;
        await comInstalacao(async ({ root }) => {
          acabou = !(await comQueda(n, () => switchTo(root, NOVA, 'updated'))).caiu;
          const conserto = await comQueda(m, () => subir(root));
          consertou = !conserto.caiu;
          consertos += Number(conserto.caiu);
          assertInteira(root, await subir(root), [VELHA, NOVA], `crash at ${n} and at ${m} of the repair`);
        }, modelo);
        if (consertou) break;
      }
      if (acabou) break;
    }
    modelo.apagar();
    assert.ok(consertos > 40, `poucos consertos interrompidos: ${consertos}`);
  });

  it('a crash while going back also leaves one of the two whole', async () => {
    const modelo = instalar(VELHA);
    await guardar(modelo.root);
    await switchTo(modelo.root, NOVA, 'updated');
    await subir(modelo.root);
    for (let n = 0; ; n += 1) {
      let acabou = false;
      await comInstalacao(async ({ root }) => {
        acabou = !(await comQueda(n, () => switchTo(root, VELHA, 'rolled_back'))).caiu;
        assertInteira(root, await subir(root), [VELHA, NOVA], `crash at operation ${n} of the way back`);
      }, modelo);
      if (acabou) break;
    }
    modelo.apagar();
  });

  it('a file zeroed by a power cut brings back the previous version', () =>
    comInstalacao(async ({ root }) => {
      for (const name of ['packages/bridge/dist/src/main.js', 'node_modules/@agy-chrome/shared/dist/src/index.js', 'extension/background.js', 'files.json']) {
        await guardar(root);
        await switchTo(root, NOVA, 'updated');
        const file = path.join(storeOf(root, NOVA), name);
        fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size));
        assertInteira(root, await subir(root), [VELHA], name);
        assert.equal(readPointer(root)?.result?.error, 'damaged');
      }
      fs.writeFileSync(path.join(root, 'current.json'), Buffer.alloc(80));
      assertInteira(root, await subir(root), [VELHA], 'current.json zerado');
    }));

  it('a copy that reached the disk damaged is refused before becoming current', () =>
    comInstalacao(async ({ root }) => {
      const staging = await unpackVersion(root, abrir(zipNovo, NOVA), sinal());
      fs.writeFileSync(path.join(staging, 'node_modules/ws/LICENSE'), 'XXX');
      await assert.rejects(storeVersion(root, staging, NOVA), (err: UpdateError) => err.code === 'damaged');
      assertInteira(root, await subir(root), [VELHA], 'recusada');
    }));

  it('extension folder held by another program: undoes and says why', () =>
    comInstalacao(async ({ root }) => {
      await guardar(root);
      const real = fs.renameSync;
      const target = path.join(root, 'extension');
      let presas = 0;
      mock.timers.enable({ apis: ['Date'], now: Date.now() });
      mock.method(fs, 'renameSync', (from: string, to: string) => {
        if (from === target) {
          presas += 1;
          mock.timers.tick(2_000);
          throw Object.assign(new Error('preso'), { code: 'EBUSY' });
        }
        real(from, to);
      });
      await assert.rejects(switchTo(root, NOVA, 'updated'), /preso/);
      mock.timers.reset();
      mock.restoreAll();
      assert.ok(presas > 1, 'antivirus releases in seconds: it must keep trying');
      assertInteira(root, await subir(root), [VELHA], 'pasta presa');
    }));

  it('a disk without space refuses before writing', () =>
    comInstalacao(async ({ root }) => {
      mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 100 }));
      await assert.rejects(unpackVersion(root, abrir(zipNovo, NOVA), sinal()), (err: UpdateError) => err.code === 'disk');
      assert.ok(!fs.existsSync(versionsDir(root)));
    }));

  it('a version that does not load is refused by the self-test', () =>
    comInstalacao(async ({ root }) => {
      await guardar(root);
      const dir = storeOf(root, NOVA);
      await selfCheck(dir, NOVA);
      const script = path.join(path.dirname(mainOf(dir)), 'self-check.js');
      for (const ruim of ["import './nao-existe.js'", "process.stdout.write('0.0.1')", 'process.exit(3)']) {
        fs.writeFileSync(script, ruim);
        await assert.rejects(selfCheck(dir, NOVA), (err: UpdateError) => err.code === 'self_check', ruim);
      }
    }));
});

describe('update: launcher', () => {
  it('the fixed path also holds for code running from inside a version', () =>
    comInstalacao(async ({ root }) => {
      await guardar(root);
      const url = (dir: string) => pathToFileURL(mainOf(dir)).href;
      assert.equal(findInstallRoot(url(root)), root);
      assert.equal(findInstallRoot(url(storeOf(root, NOVA))), root);
      assert.ok(launcherOf(root).startsWith(root) && !launcherOf(root).includes('versions'));
    }));

  it('a version that never serves loses its turn on the fourth start, and only the server counts', () =>
    comInstalacao(async ({ root }) => {
      await guardar(root);
      await switchTo(root, NOVA, 'updated');
      for (let i = 0; i < 9; i += 1) assert.equal(chooseProgram(root, 'mcp'), storeOf(root, NOVA));
      const partida = () => {
        const dir = chooseProgram(root, 'daemon');
        const conta = path.join(storeOf(root, NOVA), 'attempts');
        const antes = new Date(Date.now() - 60_000);
        fs.utimesSync(conta, antes, antes);
        return dir;
      };
      for (let i = 0; i < 9; i += 1) assert.equal(chooseProgram(root, 'daemon'), storeOf(root, NOVA), 'starts at the same instant');
      fs.rmSync(path.join(storeOf(root, NOVA), 'attempts'));
      for (let i = 0; i < 3; i += 1) assert.equal(partida(), storeOf(root, NOVA));
      assert.equal(partida(), root);
      assert.equal(readPointer(root)?.result?.error, 'server_did_not_start');
      assertInteira(root, await subir(root), [VELHA], 'after giving up');
    }));

  it('a version that has already served does not lose its turn for restarting a lot', () =>
    comInstalacao(async ({ root }) => {
      await guardar(root);
      await switchTo(root, NOVA, 'updated');
      await subir(root);
      for (let i = 0; i < 9; i += 1) assert.equal(chooseProgram(root, 'daemon'), storeOf(root, NOVA));
    }));

  it('a version that does not even load, even after having served, does not trap the server in a loop', () =>
    comInstalacao(async ({ root }) => {
      await guardar(root);
      await switchTo(root, NOVA, 'updated');
      await subir(root);
      assert.equal(chooseAfterFailure(root, 'mcp'), root);
      assert.equal(currentVersion(root), NOVA, 'only the server switches the version');
      assert.equal(chooseAfterFailure(root, 'daemon'), root);
      assertInteira(root, await subir(root), [VELHA], 'after not loading');
      fs.rmSync(versionsDir(root), { recursive: true });
      writePointer(root, { version: NOVA, previous: '0.8.9' });
      assert.equal(await subir(root).then(() => currentVersion(root)), VELHA, 'folders deleted by hand');
    }));

  it('a strange `current.json` does not pick a folder outside `versions`', () =>
    comInstalacao(async ({ root }) => {
      for (const version of ['../../x', '..', '/tmp', 'C:\\x', '1.2', 7]) {
        fs.writeFileSync(path.join(root, 'current.json'), JSON.stringify({ version }));
        assert.equal(chooseProgram(root, 'daemon'), root, String(version));
      }
    }));
});

const dono = parDeChaves();
interface Bancada {
  updater: Updater;
  estados: UpdateState[];
  pedidos: string[];
  presos: boolean[];
  reinicios: Array<() => Promise<void>>;
  ocupado(on: boolean): void;
}

async function comUpdater(
  { root, configDir }: Instalacao,
  run: (b: Bancada) => Promise<void>,
  { version = NOVA, zip = zipNovo, texto, deps = {} }: { version?: string; zip?: Buffer; texto?: string; deps?: Partial<UpdaterDeps> } = {}
): Promise<void> {
  const server = await servidorDeRelease(publicar(version, zip, dono.privateKey, texto));
  const estados: UpdateState[] = [];
  const presos: boolean[] = [];
  const reinicios: Array<() => Promise<void>> = [];
  let ocupado = false;
  const updater = createUpdater({
    root,
    configDir,
    isBusy: () => ocupado,
    hold: (on) => void presos.push(on),
    notify: (state) => void estados.push(state),
    restart: async (undo) => void reinicios.push(undo),
    log: () => {},
    repositoryUrl: REPO,
    publicKeys: [dono.publicKey],
    transport: server.transport,
    timings: { busyMs: 400, returnMs: 200, pollMs: 10 },
    ...deps,
  });
  assert.ok(updater);
  try {
    await run({ updater, estados, presos, reinicios, pedidos: server.pedidos, ocupado: (on) => (ocupado = on) });
  } finally {
    updater.dispose();
    await server.fechar();
  }
}

describe('update: from the notice to going back', () => {
  it('happy path, in order, only with the expected addresses', () =>
    comInstalacao((i) =>
      comUpdater(i, async ({ updater, estados, pedidos, presos, reinicios }) => {
        await updater.check('asked');
        assert.deepEqual(updater.state().available, {
          version: NOVA,
          notes: { pt: ['Novidade de exemplo'], en: ['Sample change'] },
          permissions: ['tabs', 'storage'],
        });
        assert.equal(currentVersion(i.root), VELHA, 'checking does not install');
        await updater.install();
        const fases = estados.map((s) => s.phase).filter((f, n, all) => f !== all[n - 1]);
        assert.deepEqual(fases, ['checking', 'idle', 'downloading', 'verifying', 'waiting', 'applying', 'restarting']);
        assert.deepEqual(pedidos, [
          'github.com/exemplo/levitate/releases/latest/download/levitate-update.json',
          `github.com/exemplo/levitate/releases/download/v${NOVA}/Levitate-${NOVA}-test.zip`,
        ]);
        assert.deepEqual([presos, reinicios.length], [[true], 1]);
        assertInteira(i.root, await subir(i.root), [NOVA], 'instalada');
        const { result, previous, available } = updater.state();
        assert.deepEqual([result?.kind, result?.from, result?.to, previous, available?.version], ['updated', VELHA, NOVA, VELHA, NOVA]);
      })
    ));

  it('goes back to the previous one without using the network, and deletes the one that left', () =>
    comInstalacao(async (i) => {
      await guardar(i.root);
      await switchTo(i.root, NOVA, 'updated');
      await subir(i.root);
      setMark(i.root, NOVA, 'confirmed');
      await comUpdater(i, async ({ updater, pedidos, reinicios }) => {
        assert.equal(updater.state().previous, VELHA);
        await updater.rollback();
        assert.deepEqual([pedidos.length, reinicios.length], [0, 1]);
        assertInteira(i.root, await subir(i.root), [VELHA], 'volta');
        assert.equal(updater.state().result?.kind, 'rolled_back');
        assert.equal(updater.state().previous, undefined, 'does not offer to go back to the one the person has just left');
        assert.ok(!fs.existsSync(storeOf(i.root, NOVA)));
      });
    }));

  it('updates twice in a row and keeps only the previous one', () =>
    comInstalacao(async (i) => {
      const passar = async (version: string) => {
        await comUpdater(i, async ({ updater }) => {
          await updater.check('asked');
          await updater.install();
          assertInteira(i.root, await subir(i.root), [version], version);
          updater.extensionConnected(version);
        }, { version, zip: pacote(version) });
        await subir(i.root);
        fs.rmSync(path.join(i.configDir, 'update-check.json'));
      };
      await passar('0.9.0');
      await passar('0.10.0');
      await passar('0.11.0');
      assert.deepEqual(fs.readdirSync(versionsDir(i.root)).sort(), ['0.10.0', '0.11.0', VELHA].sort());
      assert.equal(readPointer(i.root)?.previous, '0.10.0');
    }));

  it('does not offer or install an equal or older version, even signed', () =>
    comInstalacao(async (i) => {
      for (const version of [VELHA, '0.7.9', '0.1.0']) {
        await comUpdater(i, async ({ updater, pedidos }) => {
          await updater.check('asked');
          assert.equal(updater.state().available, undefined, version);
          await updater.install();
          assert.equal(updater.state().error, 'nothing');
          assert.equal(pedidos.length, 1, 'the zip must not be requested');
        }, { version, zip: pacote(version) });
        fs.rmSync(path.join(i.configDir, 'update-check.json'));
      }
      // Offered before, and the installation moved on by another path in between.
      await comUpdater(i, async ({ updater }) => {
        await updater.check('asked');
        fs.writeFileSync(path.join(i.root, 'package.json'), JSON.stringify({ version: '0.9.5' }));
        await updater.install();
        assert.equal(updater.state().error, 'not_newer');
      });
    }));

  const ataques: Array<[string, string, object, string]> = [
    ['a zip changed on the server', 'damaged', { zip: pacote(NOVA, programa(NOVA).set('node_modules/ws/LICENSE', Buffer.from('NÃO'))), texto: manifesto(NOVA, zipNovo) }, NOVA],
    ['a zip of another version with the name of this one', 'damaged', { zip: pacote('0.9.1'), texto: manifesto(NOVA, pacote('0.9.1')) }, NOVA],
    ['a Node newer than the installed one', 'node', { texto: manifesto(NOVA, zipNovo, { minNode: 900 }) }, NOVA],
    ['a program that does not load', 'self_check', (() => {
      const zip = pacote(NOVA, programa(NOVA).set('packages/bridge/dist/src/self-check.js', Buffer.from('process.exit(1)')));
      return { zip, texto: manifesto(NOVA, zip) };
    })(), NOVA],
  ];
  for (const [titulo, codigo, opcoes, version] of ataques) {
    it(`refuses ${titulo} and stays as it was`, () =>
      comInstalacao((i) =>
        comUpdater(i, async ({ updater, reinicios, presos }) => {
          await updater.check('asked');
          assert.equal(updater.state().available?.version, version);
          await updater.install();
          assert.deepEqual([updater.state().error, updater.state().phase], [codigo, 'idle']);
          assert.deepEqual([reinicios.length, presos.at(-1)], [0, false]);
          assertInteira(i.root, await subir(i.root), [VELHA], titulo);
          const pasta = versionsDir(i.root);
          assert.deepEqual(fs.existsSync(pasta) ? fs.readdirSync(pasta).filter((n) => n !== VELHA) : [], []);
        }, opcoes)
      ));
  }

  it('an envelope saved on disk goes through the same signature check', () =>
    comInstalacao(async (i) => {
      const file = path.join(i.configDir, 'update-check.json');
      const guarda = (key: Parameters<typeof sealEnvelope>[1]) =>
        fs.writeFileSync(file, JSON.stringify({ lastCheckAt: Date.now(), envelope: sealEnvelope(manifesto(NOVA, zipNovo), key) }));
      guarda(dono.privateKey);
      await comUpdater(i, async ({ updater, pedidos }) => {
        assert.equal(updater.state().available?.version, NOVA);
        assert.equal(pedidos.length, 0);
      });
      guarda(parDeChaves().privateKey);
      await comUpdater(i, async ({ updater }) => assert.equal(updater.state().available, undefined));
    }));

  it('checks at most once a day on its own, and stays quiet if it fails', () =>
    comInstalacao(async (i) => {
      let agora = Date.now();
      await comUpdater(i, async ({ updater, pedidos }) => {
        await updater.check('auto');
        await updater.check('auto');
        agora += 23 * 3_600_000;
        await updater.check('auto');
        assert.equal(pedidos.length, 1);
        await updater.check('about');
        assert.equal(pedidos.length, 2);
        agora += 5 * 60_000;
        await updater.check('about');
        assert.equal(pedidos.length, 2, 'opening and closing "About" does not repeat');
        agora += 24 * 3_600_000;
        await updater.check('auto');
        assert.equal(pedidos.length, 3);
      }, { deps: { now: () => agora } });
      agora += 48 * 3_600_000;
      const semRede = { now: () => agora, transport: () => Promise.reject(new Error('sem rede')) };
      await comUpdater(i, async ({ updater }) => {
        await updater.check('auto');
        assert.equal(updater.state().error, undefined);
        assert.equal(updater.state().available?.version, NOVA, 'what was already known stays');
        agora += 60_000;
        await updater.check('asked');
        assert.equal(updater.state().error, 'offline');
      }, { deps: semRede });
    }));

  it('waits for the agent to finish; if it takes too long, gives up and explains', () =>
    comInstalacao((i) =>
      comUpdater(i, async ({ updater, ocupado, estados, presos }) => {
        await updater.check('asked');
        ocupado(true);
        await updater.install();
        assert.equal(updater.state().error, 'busy');
        assertInteira(i.root, await subir(i.root), [VELHA], 'ocupado');
        const instalando = updater.install();
        while (estados.at(-1)?.phase !== 'waiting') await esperar(5);
        assert.deepEqual(presos, [false], 'while it waits, the agent goes on');
        ocupado(false);
        await instalando;
        assertInteira(i.root, await subir(i.root), [NOVA], 'ficou livre');
      })
    ));

  it('cancel works until the swap starts', () =>
    comInstalacao((i) =>
      comUpdater(i, async ({ updater, ocupado, estados, reinicios }) => {
        await updater.check('asked');
        ocupado(true);
        const instalando = updater.install();
        while (estados.at(-1)?.phase !== 'waiting') await esperar(5);
        updater.cancel();
        await instalando;
        assert.deepEqual([updater.state().phase, updater.state().error, reinicios.length], ['idle', undefined, 0]);
        assertInteira(i.root, await subir(i.root), [VELHA], 'cancelada');
      })
    ));

  it('two clicks install only once', () =>
    comInstalacao((i) =>
      comUpdater(i, async ({ updater, reinicios, pedidos }) => {
        await updater.check('asked');
        await Promise.all([updater.install(), updater.install(), updater.rollback()]);
        assert.deepEqual([reinicios.length, pedidos.length], [1, 2]);
      })
    ));

  it('new server that does not come up: the old one undoes and returns', () =>
    comInstalacao((i) =>
      comUpdater(i, async ({ updater, reinicios }) => {
        await updater.check('asked');
        await updater.install();
        await reinicios[0]!();
        assertInteira(i.root, await subir(i.root), [VELHA], 'desfeita');
        assert.equal(readPointer(i.root)?.result?.error, 'server_did_not_start');
      })
    ));

  it('a new version that gives up on its own is not undone twice; one that does not come up is, and the older way back stays', async () => {
    for (const sozinha of [true, false]) {
      await comInstalacao(async (i) => {
        await guardar(i.root);
        await switchTo(i.root, NOVA, 'updated');
        await subir(i.root);
        setMark(i.root, NOVA, 'confirmed');
        await comUpdater(i, async ({ updater, reinicios }) => {
          await updater.check('asked');
          await updater.install();
          if (sozinha) {
            fs.rmSync(path.join(storeOf(i.root, '1.0.0'), 'packages/bridge/dist/src/cli.js'));
            assertInteira(i.root, await subir(i.root), [NOVA], 'the new one gave up');
          }
          await reinicios[0]!();
          assertInteira(i.root, await subir(i.root), [NOVA], 'after the old server undid it');
          assert.equal(readPointer(i.root)?.result?.error, sozinha ? 'damaged' : 'server_did_not_start');
          if (!sozinha) assert.equal(updater.state().previous, VELHA);
        }, { version: '1.0.0', zip: pacote('1.0.0') });
      });
    }
  });

  it('previous version server that does not come up: stays on the current one, and going back is still possible', () =>
    comInstalacao(async (i) => {
      await guardar(i.root);
      await switchTo(i.root, NOVA, 'updated');
      await subir(i.root);
      setMark(i.root, NOVA, 'confirmed');
      await comUpdater(i, async ({ updater, reinicios }) => {
        await updater.rollback();
        await reinicios[0]!();
        assertInteira(i.root, await subir(i.root), [NOVA], 'going back was undone');
        const { result, previous } = updater.state();
        assert.deepEqual([result?.kind, result?.error, previous], ['failed', 'server_did_not_start', VELHA]);
      });
    }));

  it('new extension that does not connect: the server goes back on its own; if it connects, it stays', () =>
    comInstalacao(async (i) => {
      await guardar(i.root);
      await switchTo(i.root, NOVA, 'updated');
      await subir(i.root);
      await comUpdater(i, async ({ updater, reinicios, presos }) => {
        updater.extensionConnected(VELHA);
        assert.deepEqual(presos, [true], 'no work starts in the extension that is going to reload');
        await esperar(350);
        assert.equal(reinicios.length, 1);
        assertInteira(i.root, await subir(i.root), [VELHA], 'without the new extension');
        assert.equal(readPointer(i.root)?.result?.error, 'extension_did_not_return');
      });
      await guardar(i.root);
      await switchTo(i.root, NOVA, 'updated');
      await subir(i.root);
      await comUpdater(i, async ({ updater, reinicios, presos }) => {
        updater.extensionConnected(NOVA);
        assert.deepEqual(presos, [true, false]);
        await esperar(350);
        assert.equal(reinicios.length, 0);
        assert.ok(hasMark(i.root, NOVA, 'confirmed'));
      });
    }));

  it('disabled without an address or without a valid key', () =>
    comInstalacao(async (i) => {
      const deps = { ...i, isBusy: () => false, hold() {}, notify() {}, restart: async () => {} };
      assert.equal(createUpdater(deps), null, 'the constants in the code are still empty');
      assert.equal(createUpdater({ ...deps, repositoryUrl: REPO, publicKeys: [] }), null);
      assert.equal(createUpdater({ ...deps, repositoryUrl: REPO, publicKeys: ['lixo'] }), null);
      assert.equal(createUpdater({ ...deps, repositoryUrl: '', publicKeys: [dono.publicKey] }), null);
      assert.ok(createUpdater({ ...deps, repositoryUrl: REPO, publicKeys: [dono.publicKey] }));
    }));

  it('a copy with `.git`, folder or file, does not update or check', () =>
    comInstalacao(async (i) => {
      for (const criar of [() => fs.mkdirSync(path.join(i.root, '.git')), () => fs.writeFileSync(path.join(i.root, '.git'), 'gitdir: x')]) {
        fs.rmSync(path.join(i.root, '.git'), { recursive: true, force: true });
        criar();
        await comUpdater(i, async ({ updater, pedidos, reinicios }) => {
          assert.equal(updater.state().support, 'clone');
          await updater.check('asked');
          await updater.install();
          await updater.rollback();
          assert.deepEqual([pedidos.length, reinicios.length], [0, 0]);
        });
      }
    }));

  it('giving up on a version saves the reason for the panel to show later', () =>
    comInstalacao(async ({ root }) => {
      await guardar(root);
      await switchTo(root, NOVA, 'updated');
      abandonCurrent(root, 'unknown');
      const { at, ...result } = readPointer(root)!.result!;
      assert.ok(Date.now() - at < 5_000);
      assert.deepEqual(result, { kind: 'failed', from: VELHA, to: NOVA, error: 'unknown' });
      await placeExtension(root, VELHA);
    }));
});
