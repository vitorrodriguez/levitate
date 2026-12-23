/**
 * Real versions for the live update test: the same content that goes in the release zip, with another
 * number. Only the compiled copy changes: address, key, port, Chrome program name and the way out to the
 * network. The project code has no option, variable or file that does this.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { signPackage } from './release/sign-package.mjs';
import { collectApp, withFileList } from './release/build-test-package.mjs';
import { writeZip } from './release/zip.mjs';

const REPO = 'https://github.com/exemplo/levitate';
const SRC = 'packages/bridge/dist/src';
const SHARED = 'node_modules/@agy-chrome/shared';

/** Version the repository has today: it is the one the "installer" copies. */
export const { version: VERSAO_BASE, app: APP } = collectApp();

export function parDeChaves() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, publica: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

/**
 * In place of `update-transport.js`: talks to the fake release server. The address check, which is the
 * defense, comes before this and does not change.
 *
 * Also brings the crash: the server dies on its own, with `SIGKILL`, at the operation `queda.json` says.
 */
const saidaDeTeste = ({ porta, pasta, versao }) => `
import http from 'node:http';
import fs from 'node:fs';
import child_process from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
export const openUrl = (url, signal) => new Promise((resolve, reject) => {
  const options = { host: '127.0.0.1', port: ${porta}, path: url.pathname, signal, agent: false, headers: { Host: url.host } };
  http.request(options, resolve).on('error', reject).end();
});
const QUEDA = ${JSON.stringify(path.join(pasta, 'queda.json'))};
if (process.argv[2] === 'daemon') {
  fs.appendFileSync(${JSON.stringify(path.join(pasta, 'partidas.jsonl'))}, JSON.stringify({ pid: process.pid, versao: ${JSON.stringify(versao)}, em: Date.now() }) + '\\n');
  const ler = fs.readFileSync, apagar = fs.rmSync;
  let vezes = 0;
  const confere = (quando, op, args) => {
    let plano;
    try { plano = JSON.parse(ler(QUEDA, 'utf8')); } catch { return; }
    if (plano.op !== op || plano.quando !== quando) return;
    if (!args.flat().slice(0, 3).some((a) => typeof a === 'string' && a.replaceAll('\\\\', '/').includes(plano.contem))) return;
    vezes += 1;
    if (vezes < (plano.vez ?? 1)) return;
    apagar(QUEDA);
    if (plano.apaga) return apagar(plano.apaga);
    process.kill(process.pid, 'SIGKILL');
  };
  for (const [alvo, op] of [[fs, 'renameSync'], [fs, 'writeFileSync'], [fs.promises, 'open'], [child_process, 'spawn']]) {
    const real = alvo[op];
    alvo[op] = function (...args) {
      confere('antes', op, args);
      const saida = real.apply(this, args);
      confere('depois', op, args);
      return saida;
    };
  }
  syncBuiltinESMExports();
}
`;

/**
 * A replacement that does not find what to replace fails: without this the test would go out to GitHub or
 * to the port in use.
 */
function trocar(app, arquivo, ...trocas) {
  assert.ok(app.has(arquivo), `falta ${arquivo}`);
  let texto = app.get(arquivo).toString('utf8');
  for (const [de, para] of trocas) {
    assert.ok(texto.includes(de), `${arquivo}: could not find ${de}`);
    texto = texto.replaceAll(de, para);
  }
  app.set(arquivo, Buffer.from(texto));
}

/**
 * Program and extension of version `versao`. `muda(app, trocar)` breaks or alters what the case asks.
 * `retornoMs` and `partidaMs` shorten the wait for the new extension, which in the real program is three
 * minutes, and the deadline for one that does not answer, which is one.
 */
export function montarVersao(versao, { porta, portaRelease, pasta, host, publica, retornoMs, partidaMs, muda }) {
  const app = new Map(APP);
  const daVersao = [`"version": "${VERSAO_BASE}"`, `"version": "${versao}"`];
  for (const nome of ['package.json', 'packages/bridge/package.json', `${SHARED}/package.json`, 'extension/manifest.json']) {
    trocar(app, nome, daVersao);
  }
  trocar(app, `${SHARED}/dist/src/protocol.js`, [`BRIDGE_VERSION = '${VERSAO_BASE}'`, `BRIDGE_VERSION = '${versao}'`], ['27841', String(porta)], ['com.levitate.bridge', host]);
  trocar(app, `${SHARED}/dist/src/release.js`, ["REPOSITORY_URL = ''", `REPOSITORY_URL = '${REPO}'`], ['UPDATE_PUBLIC_KEYS = []', `UPDATE_PUBLIC_KEYS = ['${publica}']`]);
  trocar(app, `${SRC}/install-context.js`, ['HKCU\\\\Software\\\\Google\\\\Chrome\\\\', 'HKCU\\\\Software\\\\Chromium\\\\']);
  trocar(app, `${SRC}/updater.js`, ['returnMs: 3 * 60_000', `returnMs: ${retornoMs}`]);
  trocar(app, `${SRC}/cli.js`, ['START_LIMIT_MS = 60_000', `START_LIMIT_MS = ${partidaMs}`]);
  app.set(`${SRC}/update-transport.js`, Buffer.from(saidaDeTeste({ porta: portaRelease, pasta, versao })));
  const daExtensao = [...app.keys()].filter((nome) => /^extension\/.*\.js$/.test(nome) && app.get(nome).includes('27841'));
  assert.equal(daExtensao.length, 1, 'the default port is in a single extension file');
  trocar(app, daExtensao[0], ['27841', String(porta)], ['com.levitate.bridge', host]);
  muda?.(app, (nome, ...trocas) => trocar(app, nome, ...trocas));
  for (const [nome, dados] of app) {
    if (nome.startsWith('node_modules/') && !nome.startsWith(SHARED)) continue;
    if (/\.(js|json|html)$/.test(nome)) assert.ok(!dados.includes('27841'), `${nome} still mentions the port in use`);
  }
  return app;
}

/** Copies to `raiz` as `install.ps1` does with the zip's `app` folder. */
export function instalar(raiz, app) {
  fs.rmSync(raiz, { recursive: true, force: true });
  for (const [nome, dados] of app) {
    fs.mkdirSync(path.dirname(path.join(raiz, nome)), { recursive: true });
    fs.writeFileSync(path.join(raiz, nome), dados);
  }
}

/** Zip and signature, by the same scripts the owner uses. */
export async function publicarVersao(versao, app, privateKey, notas = { pt: ['Novidade de exemplo'], en: ['Sample change'] }) {
  const name = `Levitate-${versao}.zip`;
  const zip = writeZip(withFileList(versao, app).map((file) => ({ ...file, name: `Levitate-${versao}/${file.name}` })));
  const { envelope } = await signPackage({ zip, name, notes: notas, privateKey });
  return { versao, zip, envelope };
}

/** The fake GitHub. `atual` is the version marked as the newest; `segura` makes the zip stop midway. */
export async function servidorDeRelease(porta) {
  const estado = { atual: null, segura: null, pedidos: [] };
  const server = http.createServer((req, res) => {
    estado.pedidos.push(`${req.headers.host}${req.url}`);
    const { atual } = estado;
    if (atual && req.url === '/exemplo/levitate/releases/latest/download/levitate-update.json') return res.end(atual.envelope);
    if (atual && req.url === `/exemplo/levitate/releases/download/v${atual.versao}/Levitate-${atual.versao}.zip`) {
      // GitHub sends you to get the file from another server of its own.
      return res.writeHead(302, { Location: `https://release-assets.githubusercontent.com/arquivo/${atual.versao}` }).end();
    }
    if (atual && req.headers.host === 'release-assets.githubusercontent.com') {
      res.writeHead(200, { 'Content-Length': atual.zip.length });
      if (!estado.segura) return res.end(atual.zip);
      const metade = Math.floor(atual.zip.length / 2);
      return res.write(atual.zip.subarray(0, metade), () => estado.segura?.(() => res.end(atual.zip.subarray(metade))));
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(porta, '127.0.0.1', resolve));
  return Object.assign(estado, {
    fechar: () => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))),
  });
}
