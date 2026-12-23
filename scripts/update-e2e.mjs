/**
 * One-button update, live: `npm run test:update`. Windows only.
 *
 * Installs a version in a temporary folder, with the same content as the release zip, registers the Chrome
 * program under its own name in the Chromium key, opens the side panel and clicks "Update". The server, the
 * launcher, Chrome and the extension are the real ones; GitHub is fake. Then repeats with the process
 * crashing at each stage and with versions that do not work.
 *
 *   node scripts/update-e2e.mjs --only=crash only the cases whose name starts like this (and those that
 *   prepare them)
 *   node scripts/update-e2e.mjs --keep does not delete the temporary folder
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { APP, instalar, montarVersao, parDeChaves, publicarVersao, servidorDeRelease, VERSAO_BASE } from './update-versions.mjs';
import { evaluateIn, startLab, until } from './lab.mjs';

if (process.platform !== 'win32') {
  console.log('[update-e2e] Windows only; skipped.');
  process.exit(0);
}

const SO = process.argv.find((a) => a.startsWith('--only='))?.slice(7) ?? '';
const MANTER = process.argv.includes('--keep');
const J = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BASE = VERSAO_BASE;
// Counted from the version in the repository: a fixed number stops being newer when that one goes up.
const [MAIOR, MENOR] = BASE.split('.').map(Number);
const NOVA = `${MAIOR}.${MENOR + 1}.0`;
const OUTRA = `${MAIOR + 1}.0.0`;
/** Name for this test only: another lab running at the same time would delete a key with the same name. */
const HOST = 'com.levitate.bridge.lab4d';
const REGISTRO = 'HKCU\\Software\\Chromium\\NativeMessagingHosts';
const CHAVE = `${REGISTRO}\\${HOST}`;
const RETORNO_MS = 25_000;
/** Longer than the 20 s the old server waits for the new one. */
const PARTIDA_MS = 24_000;

const existe = (chave) => spawnSync('reg.exe', ['query', chave], { windowsHide: true }).status === 0;
/** Folders of the key that did not exist: they are ours, and are removed if left empty. */
const criadas = [REGISTRO, 'HKCU\\Software\\Chromium'].filter((chave) => !existe(chave));
function apagarChave() {
  spawnSync('reg.exe', ['delete', CHAVE, '/f'], { windowsHide: true });
  for (const chave of criadas) {
    const query = spawnSync('reg.exe', ['query', chave], { windowsHide: true, encoding: 'utf8' });
    if (query.status === 0 && !query.stdout.trim()) spawnSync('reg.exe', ['delete', chave, '/f'], { windowsHide: true });
  }
}
process.on('exit', apagarChave);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

// ---------------------------------------------------------------- fake agent

const turnos = [];
const agente = http.createServer((req, res) => {
  req.resume().on('end', () => {
    const linha = (obj) => res.write(`${J(obj)}\n`);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    linha({ event: 'init', conversation_id: 'conversa-1', init: { model: 'modelo-de-teste' } });
    turnos.push({
      fim(texto) {
        linha({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: texto } });
        linha({ event: 'result', conversation_id: 'conversa-1', result: { status: 'SUCCESS', response: texto } });
        res.end();
      },
    });
  });
});
await new Promise((r) => agente.listen(0, '127.0.0.1', r));
const fakeAgentUrl = `http://127.0.0.1:${agente.address().port}/`;
// The server restarted by Chrome inherits the browser's environment, which inherits this process's.
process.env.LEVITATE_FAKE_AGENT = fakeAgentUrl;
process.env.LEVITATE_LAB = '1';

// ---------------------------------------------------------------- installation

const { privateKey, publica } = parDeChaves();
let lab;
let raiz;
let pasta;
let opcoes;
let carregar;
let apps = {};
const versoes = {};
let release;

/** Builds and publishes a version only once; `muda` breaks it. */
async function publicar(versao, muda) {
  apps[versao] ??= montarVersao(versao, { ...opcoes, muda });
  versoes[versao] ??= await publicarVersao(versao, apps[versao], privateKey);
  release.atual = versoes[versao];
}

const alvo = () => ({ host: '127.0.0.1', port: lab.port, token: lab.token });
let requestDaemon;
const status = async () => (await requestDaemon(alvo(), { method: 'GET', path: '/rpc/status', timeoutMs: 2_000 })).data;
const ferramenta = async (tool, args = {}) =>
  (await requestDaemon(alvo(), { method: 'POST', path: '/rpc/tool', body: { tool, args, caller: 'atualizacao-e2e' }, timeoutMs: 20_000 })).data;
const lerJson = (arquivo) => JSON.parse(fs.readFileSync(arquivo, 'utf8'));
const ponteiro = () => lerJson(path.join(raiz, 'current.json'));
const noDisco = () => lerJson(path.join(raiz, 'extension', 'manifest.json')).version;
const vivo = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const partidas = () =>
  fs.existsSync(path.join(pasta, 'partidas.jsonl'))
    ? fs.readFileSync(path.join(pasta, 'partidas.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
const servidores = () => partidas().filter((p) => vivo(p.pid));
const ligarServidor = () =>
  spawn(process.execPath, [path.join(raiz, 'packages/bridge/dist/src/cli.js'), 'daemon'], {
    env: lab.env,
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
  }).unref();

/** An outside agent: the installation's `mcp`, opened before the swap and still open after it. */
function abrirAgente() {
  const filho = spawn(process.execPath, [path.join(raiz, 'packages/bridge/dist/src/cli.js'), 'mcp'], {
    env: { ...lab.env, LEVITATE_CALLER: 'agente-de-fora' },
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const esperando = new Map();
  let resto = '';
  filho.stdout.on('data', (dados) => {
    const linhas = (resto + dados).split('\n');
    resto = linhas.pop();
    for (const linha of linhas.filter(Boolean)) {
      const msg = JSON.parse(linha);
      esperando.get(msg.id)?.(msg.result ?? msg.error);
      esperando.delete(msg.id);
    }
  });
  let id = 0;
  const pede = (method, params) =>
    new Promise((resolve, reject) => {
      id += 1;
      esperando.set(id, resolve);
      setTimeout(() => reject(new Error(`the outside agent got no answer: ${method}`)), 40_000).unref();
      filho.stdin.write(`${J({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return {
    async comeca() {
      await pede('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'teste', version: '1' } });
      filho.stdin.write(`${J({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    },
    async usa(name, args = {}) {
      const res = await pede('tools/call', { name, arguments: args });
      return { ok: res.isError !== true, texto: res.content?.map((c) => c.text ?? '').join('\n') ?? J(res) };
    },
    fecha: () => filho.kill(),
  };
}

/** Files in `dir` different from the version's, only within `prefixo`. */
function diferencas(dir, versao, prefixo = '') {
  return [...apps[versao]]
    .filter(([nome]) => nome.startsWith(prefixo) && !(prefixo === '' && nome.startsWith('extension/')))
    .filter(([nome, dados]) => {
      const arquivo = path.join(dir, nome);
      return !fs.existsSync(arquivo) || !fs.readFileSync(arquivo).equals(dados);
    })
    .map(([nome]) => nome);
}

/** Server, extension in memory and disk on the same version, whole, and only one server. */
async function assentar(versao, ms = 60_000) {
  let visto;
  await until(`everything on ${versao}`, async () => {
    visto = await status().catch((err) => ({ erro: err.message }));
    return visto.bridgeVersion === versao && visto.extensionConnected && visto.extensionVersion === versao;
  }, ms).catch((err) => {
    const { bridgeVersion, extensionVersion, extensionConnected, erro } = visto;
    throw new Error(`${err.message} ${J({ bridgeVersion, extensionVersion, extensionConnected, erro, disco: tentar(noDisco), ponteiro: tentar(ponteiro), servidores: servidores() })}`);
  });
  assert.equal(noDisco(), versao);
  assert.deepEqual(diferencas(raiz, versao, 'extension/'), [], 'mixed extension');
  assert.deepEqual(diferencas(versao === BASE ? raiz : path.join(raiz, 'versions', versao), versao), [], 'programa misturado');
  assert.deepEqual(diferencas(raiz, BASE), [], 'what the installer copied does not change');
  await until('only one server', () => servidores().length === 1, PARTIDA_MS + 10_000);
  const sobras = fs.readdirSync(raiz).filter((nome) => /^extension\.|\.tmp$/.test(nome));
  assert.deepEqual(sobras, []);
}
const tentar = (fn) => {
  try {
    return fn();
  } catch (err) {
    return err.message;
  }
};

// ---------------------------------------------------------------- browser

const alvos = async () => (await fetch(`${lab.cdp}/json/list`)).json();
const fechaAlvo = (id) => fetch(`${lab.cdp}/json/close/${id}`).catch(() => {});
async function novaAba(url) {
  return (await fetch(`${lab.cdp}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
}

async function modoDesenvolvedor() {
  const pagina = await novaAba('chrome://extensions');
  await until('chrome://extensions', () =>
    evaluateIn(
      pagina.webSocketDebuggerUrl,
      'chrome.developerPrivate ? chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }).then(() => true) : false'
    )
  );
  await fechaAlvo(pagina.id);
}

const sw = async (expressao) => {
  const alvoSw = await until('the extension service worker', async () => {
    const achado = (await alvos()).find((t) => t.type === 'service_worker' && t.url.includes(lab.extensionId));
    return achado && (await evaluateIn(achado.webSocketDebuggerUrl, 'Boolean(globalThis.chrome?.storage)').catch(() => false)) && achado;
  });
  return evaluateIn(alvoSw.webSocketDebuggerUrl, `(async () => (${expressao}))()`);
};
/** The fetch through the Chrome program has a 30 s interval; the test does not wait for it. */
const semIntervalo = () => sw(`chrome.storage.session.remove('levitate_native_pairing').then(() => true)`).catch(() => {});

async function comGesto(wsUrl, expression) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, rej) => ws.once('open', r).once('error', rej));
  await new Promise((r) => {
    ws.once('message', r);
    ws.send(J({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, userGesture: true } }));
  });
  ws.close();
}

/** Evaluates in the isolated world the extension has inside the page, as whoever took it over would. */
async function noMundoDaExtensao(wsUrl, expression) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, rej) => ws.once('open', r).once('error', rej));
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the page does not have the extension code')), 8_000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(String(raw));
        const contexto = msg.method === 'Runtime.executionContextCreated' && msg.params.context;
        if (contexto && contexto.origin === `chrome-extension://${lab.extensionId}`) {
          ws.send(J({ id: 2, method: 'Runtime.evaluate', params: { expression, contextId: contexto.id, awaitPromise: true, returnByValue: true } }));
        }
        if (msg.id !== 2) return;
        clearTimeout(timer);
        resolve(msg.result?.result?.value);
      });
      ws.send(J({ id: 1, method: 'Runtime.enable' }));
    });
  } finally {
    ws.close();
  }
}

let painel;
const js = (expressao) => evaluateIn(painel.webSocketDebuggerUrl, expressao);
const ehPainel = (t) => t.type === 'page' && t.url.endsWith('/sidepanel.html');
/** The real side panel, with the gesture Chrome requires. */
async function abrirPainel() {
  const url = `chrome-extension://${lab.extensionId}/sidepanel.html`;
  const ajuda = await until('the extension page', async () => {
    const aba = await novaAba(url);
    // Right after the extension reloads, the tab may stay blank: then another one is needed.
    const pronta = until('chrome in the page', () => evaluateIn(aba.webSocketDebuggerUrl, 'Boolean(globalThis.chrome?.sidePanel)'), 4_000);
    if (await pronta.catch(() => false)) return aba;
    await fechaAlvo(aba.id);
    return null;
  });
  const antes = new Set((await alvos()).filter(ehPainel).map((t) => t.id));
  const janela = await evaluateIn(ajuda.webSocketDebuggerUrl, 'chrome.windows.getCurrent().then((w) => w.id)');
  await comGesto(ajuda.webSocketDebuggerUrl, `chrome.sidePanel.open({ windowId: ${janela} })`);
  painel = await until('the panel to open', async () => (await alvos()).find((t) => ehPainel(t) && !antes.has(t.id)));
  await until('the panel to load', () => js(`document.readyState === 'complete' && Boolean(document.getElementById('group-pill')?.textContent.trim())`));
  await fechaAlvo(ajuda.id);
}
const painelAberto = async () => painel && (await alvos()).some((t) => t.id === painel.id);
const clica = (seletor) => js(`(document.querySelector(${J(seletor)}).click(), true)`);
/** A button that gives permission only accepts a click after 700 ms on screen (D75): waits like a person. */
async function clicaTexto(texto) {
  for (let i = 0; i < 30; i += 1) {
    const clicked = await js(`(() => { const b = [...document.querySelectorAll('button')].find((b) => b.textContent.includes(${J(texto)}) && b.offsetParent); if (!b || b.getAttribute('aria-disabled') === 'true') return false; b.click(); return true; })()`);
    if (clicked) return true;
    await sleep(100);
  }
  return false;
}
const estado = async () => (await js(`chrome.runtime.sendMessage({ type: 'ui:get_state' })`)).state;
const textoDe = (seletor) => js(`document.querySelector(${J(seletor)})?.innerText.replace(/\\u00a0/g, ' ') ?? ''`);

/** Opens "About" the way the person does and waits for the version to be offered. */
async function verOferta(versao) {
  if (!(await painelAberto())) await abrirPainel();
  await until(`${versao} to be offered`, async () => {
    const { update } = await estado();
    if (update?.available?.version === versao) return true;
    await js(`chrome.runtime.sendMessage({ type: 'ui:update_check', reason: 'asked' })`);
    await sleep(800);
    return false;
  }, 25_000);
  await clica('#menu-about');
  await until('the update button', () => js(`[...document.querySelectorAll('.update .btn-primary')].some((b) => b.offsetParent && b.textContent.includes(${J(versao)}))`));
}
async function clicarAtualizar(versao) {
  await publicar(versao);
  await verOferta(versao);
  assert.equal(await clicaTexto(`Atualizar para a ${versao}`), true);
}
const fase = async () => (await estado()).update?.phase;

// ---------------------------------------------------------------- cases

let falhas = 0;
let feitos = 0;
async function caso(nome, fn, { sempre = false } = {}) {
  if (SO && !sempre && !nome.startsWith(SO)) return;
  feitos += 1;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`[update-e2e] PASS (${((Date.now() - t0) / 1000).toFixed(1)}s): ${feitos}. ${nome}`);
  } catch (err) {
    falhas += 1;
    console.log(`[update-e2e] FAILED (${((Date.now() - t0) / 1000).toFixed(1)}s): ${feitos}. ${nome}\n    ${String(err?.stack || err).split('\n').slice(0, 14).join('\n    ')}`);
    fs.rmSync(path.join(pasta, 'queda.json'), { force: true });
    release.segura = null;
    for (const t of turnos.splice(0)) t.fim('fim');
    // What was left over from one case must not fail the next.
    const { bridgeVersion } = await status().catch(() => ({}));
    for (const { pid, versao } of servidores()) if (versao !== bridgeVersion) tentar(() => process.kill(pid, 'SIGKILL'));
  }
}

/** Leaves the installation on `NOVA`, with `BASE` kept, whatever point the previous case stopped at. */
async function prepararNova() {
  await semIntervalo();
  const { bridgeVersion } = await until('the server to answer', () => status(), 45_000);
  if (bridgeVersion === NOVA) return assentar(NOVA);
  if (bridgeVersion !== BASE && ponteiro().previous === NOVA) {
    await voltar(NOVA);
    return assentar(NOVA);
  }
  await clicarAtualizar(NOVA);
  await assentar(NOVA);
}
async function voltar(versao) {
  if (!(await painelAberto())) await abrirPainel();
  await clica('#menu-about');
  await until('the button to go back', () => clicaTexto(`Voltar para a ${versao}`));
}

/** Message for the server to die on its own at the requested operation, or delete a file in it. */
const armarQueda = (plano) => fs.writeFileSync(path.join(pasta, 'queda.json'), J(plano));
const caiu = () => !fs.existsSync(path.join(pasta, 'queda.json'));
const matarServidor = () => {
  for (const { pid } of servidores()) process.kill(pid, 'SIGKILL');
};
async function enviar(texto) {
  await js(`(() => { const c = document.getElementById('chat-input'); c.value = ${J(texto)}; c.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('chat-form').requestSubmit(); return true; })()`);
  await until('the agent to get it', () => turnos.length > 0);
  return turnos.shift();
}

let deFora;
const conversa = 'Qual é o prazo do pedido 12?';
const rascunho = 'Rascunho que não foi enviado: ligar para a loja às 10h';

try {
  apagarChave();
  lab = await startLab({
    fakeAgentUrl,
    lang: 'pt-BR',
    extensionIn: 'Programas do João/Levitate/extension',
    beforeBrowser: async ({ dir, configDir, extDir, env, port }) => {
      pasta = dir;
      raiz = path.dirname(extDir);
      const portaRelease = Number(process.env.LEVITATE_LAB_RELEASE_PORT || port + 1);
      release = await servidorDeRelease(portaRelease);
      opcoes = { porta: port, portaRelease, pasta: dir, host: HOST, publica, retornoMs: RETORNO_MS, partidaMs: PARTIDA_MS };
      apps[BASE] = montarVersao(BASE, opcoes);
      instalar(raiz, apps[BASE]);
      // The `setup` is the installation's own. Nothing from the person's profile: agents, autostart and
      // scheduled task are left out.
      process.env.AGY_BRIDGE_CONFIG_DIR = configDir;
      carregar = (arquivo) => import(pathToFileURL(path.join(raiz, 'packages/bridge/dist/src', arquivo)).href);
      const { createRealContext } = await carregar('install-context.js');
      const { runSetup } = await carregar('setup.js');
      ({ requestDaemon } = await carregar('daemon-client.js'));
      const real = createRealContext({}, env);
      assert.equal(real.nativeHost.name, HOST);
      assert.equal(real.nativeHost.registryRoot, REGISTRO);
      const perfil = path.join(dir, 'perfil da pessoa');
      const ctx = {
        ...real,
        homeDir: perfil,
        claudeJsonPath: path.join(perfil, '.claude.json'),
        agyConfigPath: path.join(perfil, 'mcp_config.json'),
        startupDir: path.join(perfil, 'Inicializar'),
        findProgram: (name) => (['agy', 'claude', 'schtasks'].includes(name) ? null : real.findProgram(name)),
      };
      assert.equal(ctx.extensionDir, extDir);
      const setup = await runSetup(ctx, { noAutostart: true, noDaemon: true });
      assert.equal(setup.ok, true, setup.lines.join('\n'));
      assert.equal(lerJson(path.join(configDir, 'config.json')).port, port);
    },
  });
  console.log(`[update-e2e] Folder ${lab.dir}, port ${lab.port}, ${APP.size} files per version`);
  await modoDesenvolvedor();

  await caso('happy path: notice, click, swap, and the extension comes back with conversation, settings, draft and Turbo', async () => {
    await publicar(NOVA);
    await assentar(BASE);
    await abrirPainel();
    await js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'group_auto', blockedDomains: ['banco.exemplo'] } })`);
    deFora = abrirAgente();
    await deFora.comeca();
    (await enviar(conversa)).fim('O prazo é sexta-feira.');
    await until('the answer', async () => (await textoDe('#chat-messages')).includes('sexta-feira'));
    await until('the turn to end', () => js(`!document.getElementById('btn-send').classList.contains('running')`));
    await js(`(() => { const c = document.getElementById('chat-input'); c.value = ${J(rascunho)}; c.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);

    // The notice comes from the check the panel does on its own on opening.
    await until('the notice at the top', async () => (await textoDe('#update-notice')).includes(`Versão ${NOVA} disponível`));
    await clica('#update-notice .update-open');
    await until('the box in About', async () => (await textoDe('.update')).includes('Novidade de exemplo'));
    assert.equal(await clicaTexto(`Atualizar para a ${NOVA}`), true);

    const fases = new Set();
    const inicio = Date.now();
    while (await painelAberto()) {
      const texto = await textoDe('#update-phase').catch(() => '');
      if (texto) fases.add(texto);
      if (Date.now() - inicio > 90_000) break;
      await sleep(60);
    }
    console.log(`[update-e2e]   from the click to the panel closing: ${((Date.now() - inicio) / 1000).toFixed(1)}s; stages seen: ${[...fases].join(' | ')}`);
    await assentar(NOVA);
    console.log(`[update-e2e]   from the click to everything on the new version: ${((Date.now() - inicio) / 1000).toFixed(1)}s`);
    assert.ok(fases.size >= 2, [...fases].join());
    const ligou = partidas().findLast((p) => p.versao === NOVA).em;
    const atendeu = fs.statSync(path.join(raiz, 'versions', NOVA, 'booted')).mtimeMs;
    console.log(`[update-e2e]   the new server took ${((atendeu - ligou) / 1000).toFixed(1)}s to check itself and answer (the old one waits 20s)`);

    await abrirPainel();
    await until('the conversation', async () => (await textoDe('#chat-messages')).includes('sexta-feira'));
    assert.ok((await textoDe('#chat-messages')).includes(conversa));
    await until('the draft', () => js(`document.getElementById('chat-input').value === ${J(rascunho)}`));
    const { settings, update } = await estado();
    assert.equal(settings.safetyMode, 'group_auto', 'session Turbo');
    assert.deepEqual(settings.blockedDomains, ['banco.exemplo']);
    assert.equal(settings.token, lab.token);
    assert.equal(update.result.kind, 'updated');
    assert.equal(update.previous, BASE);
    await until('the notice of updated', async () => (await textoDe('#update-notice')).includes(`atualizado para a versão ${NOVA}`));
    assert.equal(ponteiro().version, NOVA);
    assert.deepEqual(release.pedidos.map((p) => p.replace(/^[^/]*/, (h) => (h === 'github.com' ? h : 'outro'))), [
      'github.com/exemplo/levitate/releases/latest/download/levitate-update.json',
      `github.com/exemplo/levitate/releases/download/v${NOVA}/Levitate-${NOVA}.zip`,
      `outro/arquivo/${NOVA}`,
    ]);
    const uso = await deFora.usa('chrome_group_status');
    assert.equal(uso.ok, true, `agent open before the swap: ${uso.texto}`);
  }, { sempre: true });

  await caso('agent working: waits, can be canceled, and swaps when it finishes', async () => {
    await prepararNova();
    if (!(await painelAberto())) await abrirPainel();
    const turno = await enviar('Um pedido demorado');
    await clicarAtualizar(OUTRA);
    await until('the wait for the agent', async () => (await textoDe('#update-phase')).includes('Esperando o agente terminar'), 40_000);
    const durante = await deFora.usa('chrome_group_status');
    assert.equal(durante.ok, true, `while it waits, the agent carries on: ${durante.texto}`);
    assert.equal(await clicaTexto('Cancelar'), true);
    await until('the cancel', async () => (await fase()) === 'idle');
    assert.equal(ponteiro().version, NOVA);

    await clicarAtualizar(OUTRA);
    await until('the wait for the agent', async () => (await fase()) === 'waiting', 40_000);
    await sleep(1_500);
    assert.equal((await status()).bridgeVersion, NOVA, 'does not swap with the agent in the middle of work');
    turno.fim('Pronto, acabei.');
    // The outside agent keeps trying during the swap: every call gets an answer, and none is left halfway.
    const respostas = [];
    let trocou = false;
    const insistir = (async () => {
      await until('the change to start', async () => ponteiro().version === OUTRA, 40_000);
      while (!trocou) {
        respostas.push(await deFora.usa('chrome_group_status'));
        await sleep(300);
      }
    })();
    await assentar(OUTRA);
    trocou = true;
    await insistir;
    const recusas = respostas.filter((r) => !r.ok).map((r) => r.texto.split('\n').at(-1));
    console.log(`[update-e2e]   outside calls during the change: ${respostas.length}, refused: ${J([...new Set(recusas)])}`);
    for (const texto of recusas) assert.match(texto, /UPDATING|EXTENSION_DISCONNECTED|DAEMON_UNREACHABLE|BRIDGE_RPC_FAILED|disconnected|shutting down/i);
    assert.equal((await deFora.usa('chrome_group_status')).ok, true);
    await abrirPainel();
    await until('the answer that ended before the change', async () => (await textoDe('#chat-messages')).includes('Pronto, acabei.'));
  });

  await caso('going back: uses the copy on this computer, without network, and the extension goes back too', async () => {
    if ((await status()).bridgeVersion !== OUTRA) {
      await prepararNova();
      await clicarAtualizar(OUTRA);
      await assentar(OUTRA);
    }
    const pedidos = release.pedidos.length;
    if (!(await painelAberto())) await abrirPainel();
    await js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { checkUpdates: false } })`);
    await voltar(NOVA);
    await assentar(NOVA);
    assert.equal(release.pedidos.length, pedidos, 'going back does not use the network');
    await abrirPainel();
    const { update, settings } = await estado();
    assert.equal(update.result.kind, 'rolled_back');
    assert.equal(settings.safetyMode, 'group_auto');
    await until('the conversation', async () => (await textoDe('#chat-messages')).includes('Pronto, acabei.'));
    await js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { checkUpdates: true } })`);
  });

  await caso('request from inside a page: the extension code running in it cannot update', async () => {
    await prepararNova();
    await publicar(OUTRA);
    await verOferta(OUTRA);
    const site = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>Loja</title><button>Comprar</button>'));
    await new Promise((r) => site.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${site.address().port}/`;
      assert.equal((await ferramenta('chrome_open_tab', { url })).ok, true);
      const pagina = await until('the page', async () => (await alvos()).find((t) => t.url === url));
      const pedidos = release.pedidos.length;
      for (const type of ['ui:update_install', 'ui:update_rollback', 'ui:reload_extension', 'ui:restart_server']) {
        assert.equal(await noMundoDaExtensao(pagina.webSocketDebuggerUrl, `chrome.runtime.sendMessage({ type: ${J(type)} }).then((r) => r ?? 'ignorado', () => 'ignorado')`), 'ignorado', type);
      }
      await sleep(2_500);
      assert.equal(await fase(), 'idle');
      assert.equal(release.pedidos.length, pedidos);
      assert.deepEqual([ponteiro().version, (await status()).extensionVersion], [NOVA, NOVA]);
      // The same message, from the panel, works: what blocked was the origin.
      await js(`chrome.runtime.sendMessage({ type: 'ui:update_install' })`);
      await until('the request of the panel to move', async () => (await fase()) !== 'idle');
      await js(`chrome.runtime.sendMessage({ type: 'ui:update_cancel' })`);
      await until('the cancel', async () => (await fase()) === 'idle');
    } finally {
      site.closeAllConnections();
      site.close();
    }
  });

  const quedas = [
    ['half way through the download', NOVA, null],
    ['while writing the staging folder', NOVA, { quando: 'antes', op: 'open', contem: '.staging-', vez: 300 }],
    ['with the new version stored, not in use', NOVA, { quando: 'depois', op: 'renameSync', contem: '.staging-' }],
    ['while waiting for the agent', NOVA, 'esperando'],
    ['with the extension folder out of its place', NOVA, { quando: 'antes', op: 'renameSync', contem: 'extension.new-' }],
    ['with the new extension in place and the old server in use', NOVA, { quando: 'antes', op: 'renameSync', contem: 'current.json' }],
    ['with the new version already in use', OUTRA, { quando: 'depois', op: 'renameSync', contem: 'current.json' }],
    ['with the port free and no new server', OUTRA, { quando: 'antes', op: 'spawn', contem: 'cli.js' }],
    ['with the new server up and the extension still old', OUTRA, { quando: 'depois', op: 'writeFileSync', contem: '/booted' }],
  ];
  for (const [quando, esperada, plano] of quedas) {
    await caso(`crash ${quando}: stays on the ${esperada === NOVA ? 'previous version' : 'new version'}, whole`, async () => {
      await prepararNova();
      if (!(await painelAberto())) await abrirPainel();
      const turno = plano === 'esperando' ? await enviar('Outro pedido demorado') : null;
      if (plano && plano !== 'esperando') armarQueda(plano);
      if (!plano) release.segura = () => {};
      await clicarAtualizar(OUTRA);
      if (!plano) {
        await until('the download half way', async () => release.pedidos.at(-1).includes('/arquivo/') && (await fase()) === 'downloading');
        await sleep(400);
        matarServidor();
        release.segura = null;
      } else if (plano === 'esperando') {
        await until('the wait for the agent', async () => (await fase()) === 'waiting', 40_000);
        matarServidor();
        turno.fim('tarde demais');
      } else {
        await until('the crash', caiu, 40_000);
      }
      await sleep(500);
      await semIntervalo();
      await assentar(esperada);
      if (!(await painelAberto())) await abrirPainel();
      await until('the panel free', async () => (await fase()) === 'idle');
      await until('the conversation', async () => (await textoDe('#chat-messages')).includes(conversa) || (await textoDe('#chat-messages')).length > 0);
    });
  }

  const daemonRuim = (corpo) => (app, trocar) =>
    trocar('packages/bridge/dist/src/main.js', ['async function runDaemon() {', `async function runDaemon() { ${corpo}`]);
  const ruins = [
    ['1.0.1', 'that exits at once', 'server_did_not_start', daemonRuim('process.exit(7);')],
    ['1.0.2', 'that hangs without answering', 'server_did_not_start', daemonRuim('setInterval(() => {}, 1000); return new Promise(() => {});')],
    ['1.0.3', 'with a file deleted after it was stored', 'damaged', undefined],
  ];
  for (const [versao, defeito, erro, muda] of ruins) {
    await caso(`bad version, ${defeito}: goes back to the previous one, not to the installer's`, async () => {
      await prepararNova();
      await publicar(versao, muda);
      if (erro === 'damaged') {
        // A file the program does not load: what notices it is gone is the first start check.
        const apaga = path.join(raiz, 'versions', versao, 'extension/sidepanel.html');
        armarQueda({ quando: 'antes', op: 'spawn', contem: 'cli.js', apaga });
      }
      const inicio = Date.now();
      await clicarAtualizar(versao);
      await until('the change to start', () => ponteiro().version === versao || ponteiro().result?.to === versao, 40_000);
      await until('giving up', () => ponteiro().version !== versao, 45_000);
      // Whoever gave up first must not be undone again by the old server, which is still waiting.
      await sleep(Math.max(0, 24_000 - (Date.now() - inicio)));
      await semIntervalo();
      await assentar(NOVA, 60_000);
      assert.equal(ponteiro().version, NOVA);
      assert.equal(ponteiro().result.kind, 'failed');
      assert.equal(ponteiro().result.error, erro);
      if (!(await painelAberto())) await abrirPainel();
      await until('the reason in the panel', async () => {
        await clica('#menu-about');
        return (await textoDe('.update')).includes(`Você continua na versão ${NOVA}`);
      });
    });
  }

  await caso('broken new extension: server and disk go back on their own; Chrome, when reopened', async () => {
    await prepararNova();
    const quebrada = '1.0.4';
    await publicar(quebrada, (app) => app.set('extension/background.js', Buffer.from('throw new Error("quebrada");')));
    await clicarAtualizar(quebrada);
    await until('the server of the broken one', async () => (await status()).bridgeVersion === quebrada, 40_000);
    await until('the server to come back', async () => (await status()).bridgeVersion === NOVA, RETORNO_MS + 40_000);
    assert.equal(noDisco(), NOVA);
    assert.equal(ponteiro().result.error, 'extension_did_not_return');
    await sleep(2_000);
    assert.equal((await status()).extensionConnected, false, 'without reopening Chrome, the broken extension stays in memory');
    await lab.restartBrowser();
    await assentar(NOVA);
  });
} finally {
  if (lab && MANTER) process.env.LEVITATE_LAB_DIR ??= lab.dir;
  deFora?.fecha();
  // First the browser and the registry: with both in place, the extension would start the server again.
  if (lab) {
    process.env.LEVITATE_LAB_DIR ??= lab.dir;
    await lab.stop();
  }
  apagarChave();
  if (lab) {
    for (let i = 0; i < 20 && servidores().length > 0; i += 1) {
      for (const { pid } of servidores()) tentar(() => process.kill(pid, 'SIGKILL'));
      await sleep(250);
    }
    if (servidores().length > 0) {
      falhas += 1;
      console.error('[update-e2e] Server left behind:', servidores());
    }
    await release?.fechar();
    if (!MANTER) fs.rmSync(lab.dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 300 });
  }
  agente.closeAllConnections();
  agente.close();
  if (existe(CHAVE)) {
    falhas += 1;
    console.error(`[update-e2e] Key left behind: ${CHAVE}`);
  }
}

console.log(`[update-e2e] ${feitos - falhas}/${feitos}`);
process.exit(falhas === 0 && feitos > 0 ? 0 : 1);
