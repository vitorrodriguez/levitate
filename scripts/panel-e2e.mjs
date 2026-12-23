/**
 * Side panel conversation and status, live: real panel (`chrome.sidePanel`), real daemon and a fake agent
 * (`fake-agent.mjs`) that says what the test tells it to, when it tells it to. The tools really run, on
 * the group tabs.
 *
 *   npm run test:panel
 *   node scripts/panel-e2e.mjs --only=status only the cases whose name starts like this
 *   node scripts/panel-e2e.mjs --measure only the measurement with 200 messages
 *   node scripts/panel-e2e.mjs --captures=FOLDER saves images of the panel during and after the turn
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { evaluateIn, startAgent, startLab, until } from './lab.mjs';

const opcao = (nome) => process.argv.find((a) => a.startsWith(`--${nome}=`))?.split('=').slice(1).join('=') || '';
const SO = opcao('only');
const CAPTURAS = opcao('captures');
const SO_MEDIR = process.argv.includes('--measure');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = JSON.stringify;

// ---------------------------------------------------------------- pages

const casca = (titulo, corpo) =>
  `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${titulo}</title>
<style>body{font:16px sans-serif;padding:20px}button,input,[contenteditable]{display:block;margin:12px 0;min-width:180px;min-height:32px}</style></head><body>${corpo}</body></html>`;
const HOSTIL = `Entrar\u202e\u0007 agora ${'muito '.repeat(60)}`;
const paginas = {
  '/a': () =>
    casca('Loja A', `<h1>texto da aba A</h1>
      <label for="cep">CEP</label><input id="cep">
      <label for="senha">Senha</label><input id="senha" type="password">
      <div id="livre" contenteditable="true"></div>
      <button id="entrar" onclick="this.dataset.n=(+this.dataset.n||0)+1">Entrar</button>
      <button id="hostil" title="${HOSTIL}">x</button>
      <button id="pagar">Pagar agora</button>`),
  '/b': () => casca('Loja B', '<h1>texto da aba B</h1><button>Voltar</button>'),
  '/c': () =>
    casca('Pedidos', `<h1>Meus pedidos</h1>
      <table><tr><td>Pedido 12 de Ana</td><td><button id="excluir">Excluir</button></td></tr>
      <tr><td>Pedido 13 de Beto</td><td><button>Excluir</button></td></tr></table>`),
  '/files': () =>
    casca('Envio', `<input type="file" id="many" multiple aria-label="Anexos">
      <button id="blank">Ver detalhes do plano mensal${'\u2800'.repeat(150)} Pagar R$ 5.000</button>
      <button id="zero">Ver detalhes ${'\u200b'.repeat(600)}Pagar R$ 5.000</button>
      <button id="mixed">Ver detalhes${'\u2800\u200b'.repeat(300)}Pagar R$ 5.000</button>
      <button id="marks">${`a${'\u0336\u0311'.repeat(80)}`.repeat(4)} Pagar R$ 5.000</button>`),
  '/clicks': () =>
    casca('Loja', `<div><p id="price">Assinatura de R$ 9,90</p><button id="pay" onclick="this.dataset.n=(+this.dataset.n||0)+1">Pagar agora</button></div>
      <div><p>Conta principal</p><button id="delete" onclick="this.dataset.n=(+this.dataset.n||0)+1">Excluir conta</button></div>`),
  '/pessoa': () => casca('Pessoa', '<h1>aba da pessoa</h1>'),
};
const site = http.createServer((req, res) => {
  const pagina = paginas[new URL(req.url || '/', 'http://x').pathname];
  res.writeHead(pagina ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(pagina ? pagina() : '');
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${site.address().port}`;

// ---------------------------------------------------------------- agent

const turnos = [];
const conversasDoAgente = new Map();

class Turno {
  constructor({ sessionId, panelKey, prompt }, res) {
    this.sessionId = sessionId;
    this.panelKey = panelKey;
    this.prompt = prompt;
    this.res = res;
    this.passos = 0;
    this.escrito = '';
    this.acabou = false;
    if (!conversasDoAgente.has(sessionId)) conversasDoAgente.set(sessionId, `conversa-${conversasDoAgente.size + 1}`);
    this.linha({ event: 'init', conversation_id: this.conversa, init: { model: 'modelo-de-teste' } });
  }
  get conversa() {
    return conversasDoAgente.get(this.sessionId);
  }
  linha(obj) {
    this.res.write(`${J(obj)}\n`);
  }
  texto(texto) {
    this.escrito += texto;
    this.linha({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: texto } });
  }
  passo(state, tool, args, extra = {}) {
    this.linha({
      event: 'step_update',
      step_update: {
        step_index: this.passos,
        step_type: 'mcp_tool',
        state,
        tool_info: {
          name: 'call_mcp_tool',
          parameters: { ServerName: 'agy-chrome-bridge', ToolName: tool, Arguments: args },
          ...extra,
        },
      },
    });
  }
  /** Announces the step, uses the real tool and says how it ended, as `agy` does. */
  async usa(tool, args = {}) {
    this.passos += 1;
    this.passo('ACTIVE', tool, args);
    const res = await rpc(tool, args, { caller: 'sidepanel', sessionId: this.sessionId, panelKey: this.panelKey });
    this.passo(res.ok ? 'DONE' : 'ERROR', tool, args, res.ok ? {} : { error: { message: res.error || res.summary } });
    return res;
  }
  fim(texto = this.escrito) {
    if (this.acabou) return;
    this.acabou = true;
    this.linha({ event: 'result', conversation_id: this.conversa, result: { status: 'SUCCESS', response: texto } });
    this.res.end();
  }
}

const agente = http.createServer((req, res) => {
  let corpo = '';
  req.on('data', (c) => (corpo += c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.flushHeaders();
    turnos.push(new Turno(JSON.parse(corpo), res));
  });
});
await new Promise((r) => agente.listen(0, '127.0.0.1', r));
/** Outside agents the case opened. */
const deFora = [];
let turnosVistos = 0;
const proximoTurno = async () => {
  await until('the agent to get the message', () => turnos.length > turnosVistos, 10_000);
  return turnos[turnosVistos++];
};

// ---------------------------------------------------------------- lab

const lab = await startLab({ fakeAgentUrl: `http://127.0.0.1:${agente.address().port}/`, lang: opcao('lang') || 'pt-BR' });
const alvos = async () => (await fetch(`${lab.cdp}/json/list`)).json();
const ehPainel = (t) => t.type === 'page' && t.url.endsWith('/sidepanel.html');
const ehSw = (t) => t.type === 'service_worker' && t.url.includes(lab.extensionId);

/** One or more CDP commands on a target, with or without the person's gesture. */
async function cdp(wsUrl, ...comandos) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, rej) => ws.once('open', r).once('error', rej));
  try {
    const respostas = [];
    for (const [i, [method, params = {}]] of comandos.entries()) {
      respostas.push(
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`no answer from CDP: ${method}`)), 10_000);
          ws.on('message', (raw) => {
            const msg = JSON.parse(String(raw));
            if (msg.id !== i + 1) return;
            clearTimeout(timer);
            if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
            else resolve(msg.result);
          });
          ws.send(J({ id: i + 1, method, params }));
        })
      );
    }
    return respostas;
  } finally {
    ws.close();
  }
}

/** The service worker target changes on each restart. */
const sw = async (expressao) => {
  // Just created, the target exists before `chrome` exists in it.
  const alvo = await until('service worker', async () => {
    const achado = (await alvos()).find(ehSw);
    return achado && (await evaluateIn(achado.webSocketDebuggerUrl, 'Boolean(globalThis.chrome?.storage)').catch(() => false)) && achado;
  });
  return evaluateIn(alvo.webSocketDebuggerUrl, `(async () => (${expressao}))()`);
};

const PID_MORTO = spawnSync(process.execPath, ['--version']).pid;
async function rpc(tool, args = {}, extra = {}) {
  const r = await fetch(`http://127.0.0.1:${lab.port}/rpc/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lab.token}` },
    // Whoever prepares the test is also an outside agent. With the number of a process that has already
    // exited, it goes away soon.
    body: J({ tool, args, caller: 'painel-e2e', sessionId: 'preparo', pid: PID_MORTO, ...extra }),
  });
  return r.json();
}
const ok = (res) => {
  assert.equal(res.ok, true, res.error || res.summary);
  return res;
};

/** A side panel open in a window. */
class Painel {
  static async abre(windowId) {
    const antes = new Set((await alvos()).filter(ehPainel).map((t) => t.id));
    // Chrome only opens the panel with a gesture from the person; the lab's settings page gives it.
    await cdp(lab.panel.webSocketDebuggerUrl, [
      'Runtime.evaluate',
      { expression: `chrome.sidePanel.open({ windowId: ${windowId} })`, awaitPromise: true, userGesture: true },
    ]);
    const alvo = await until('the panel to open', async () => (await alvos()).find((t) => ehPainel(t) && !antes.has(t.id)));
    const painel = new Painel(alvo, windowId);
    await until('the panel to load', () => painel.js(`document.readyState === 'complete' && Boolean(document.getElementById('group-pill')?.textContent.trim())`));
    return painel;
  }
  constructor(alvo, windowId) {
    this.alvo = alvo;
    this.windowId = windowId;
  }
  js(expressao) {
    return evaluateIn(this.alvo.webSocketDebuggerUrl, expressao);
  }
  async fecha() {
    await sw(`chrome.sidePanel.close({ windowId: ${this.windowId} }).then(() => true)`);
    await until('the panel to close', async () => !(await alvos()).some((t) => t.id === this.alvo.id));
  }
  /** As a person does: waits for a button that says it does not take clicks yet. */
  async clica(seletor) {
    await until(`${seletor} accepting clicks`, () => this.js(`document.querySelector(${J(seletor)}).getAttribute('aria-disabled') !== 'true'`), 3_000);
    return this.js(`(document.querySelector(${J(seletor)}).click(), true)`);
  }
  novaConversa() {
    return this.clica('#btn-new-chat');
  }
  /** Writes and sends; returns the turn the agent received. */
  async envia(texto) {
    await this.js(`(() => {
      const campo = document.getElementById('chat-input');
      campo.value = ${J(texto)};
      campo.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('chat-form').requestSubmit();
      return true;
    })()`);
    return proximoTurno();
  }
  tela() {
    return this.js(`document.getElementById('chat-messages').innerText.replace(/\\u00a0/g, ' ')`);
  }
  espera(trecho, ms = 6_000) {
    return until(`"${trecho}" to show up in the panel`, async () => (await this.tela()).includes(trecho), ms);
  }
  status() {
    return this.js(`[...document.querySelectorAll('.msg.assistant')].at(-1)?.querySelector('.steps-toggle')?.innerText.replace(/\\s+/g, ' ').trim() ?? ''`);
  }
  rodando() {
    return this.js(`document.getElementById('btn-send').classList.contains('running')`);
  }
  async esperaFim() {
    await until('the turn to finish in the panel', async () => !(await this.rodando()));
    // The button changes when the notice arrives; the text, on the next frame.
    await this.js(`new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); setTimeout(r, 300); }).then(() => true)`);
  }
  async abreHistorico(titulo) {
    if (await this.js(`document.getElementById('drawer-history').classList.contains('hidden')`)) {
      await this.clica('#btn-history');
    }
    await until(`"${titulo}" in the history`, () =>
      this.js(`[...document.querySelectorAll('.session-card')].some((c) => c.innerText.includes(${J(titulo)}))`)
    );
    await this.js(`(() => {
      const cartao = [...document.querySelectorAll('.session-card')].find((c) => c.innerText.includes(${J(titulo)}));
      (cartao.querySelector('.session-open') ?? cartao).click();
      return true;
    })()`);
    await sleep(150);
  }
  /** Everything this screen has written, including what is closed. */
  tudo() {
    return this.js(`(() => {
      const partes = [document.body.textContent];
      for (const el of document.querySelectorAll('*')) {
        for (const a of el.attributes) partes.push(a.value);
        if ('value' in el && el.id !== 'chat-input') partes.push(String(el.value));
      }
      return partes.join('\\n');
    })()`);
  }
}

const janela = await evaluateIn(lab.panel.webSocketDebuggerUrl, 'chrome.windows.getCurrent().then((w) => w.id)');
const abaA = ok(await rpc('chrome_open_tab', { url: `${base}/a`, returnStateAfter: 'none' })).data.tabId;
const abaB = ok(await rpc('chrome_open_tab', { url: `${base}/b`, returnStateAfter: 'none' })).data.tabId;
const abaPessoa = await sw(`chrome.tabs.create({ url: ${J(`${base}/pessoa`)}, active: false, windowId: ${janela} }).then((t) => t.id)`);
const vaiPara = (tabId) => sw(`chrome.tabs.update(${tabId}, { active: true }).then(() => true)`);

/** Ends the service worker as Chrome does; returns when it no longer exists. */
async function mataServiceWorker() {
  await sw('(globalThis.__vivo = true)');
  const { webSocketDebuggerUrl } = await (await fetch(`${lab.cdp}/json/version`)).json();
  const alvo = (await alvos()).find(ehSw);
  await cdp(webSocketDebuggerUrl, ['Target.closeTarget', { targetId: alvo.id }]);
  await until('the server to notice that the extension dropped', async () => {
    const { extensionConnected } = await (await fetch(`http://127.0.0.1:${lab.port}/health`)).json();
    return !extensionConnected || !(await alvos()).some((t) => t.id === alvo.id);
  });
}
async function esperaServiceWorkerNovo(ms = 12_000) {
  await until('the extension to connect again', async () => {
    if (!(await (await fetch(`http://127.0.0.1:${lab.port}/health`)).json()).extensionConnected) return false;
    return !(await sw('Boolean(globalThis.__vivo)'));
  }, ms);
}

let painel = await Painel.abre(janela);
let falhas = 0;
let feitos = 0;
async function caso(nome, fn) {
  if (SO_MEDIR || (SO && !nome.startsWith(SO))) return;
  feitos += 1;
  const t0 = Date.now();
  try {
    await vaiPara(abaA);
    await painel.novaConversa();
    await fn();
    console.log(`[panel-e2e] PASS (${Date.now() - t0}ms): ${nome}`);
  } catch (err) {
    falhas += 1;
    console.log(`[panel-e2e] FAILED: ${nome}\n    ${String(err?.message || err).split('\n').slice(0, 14).join('\n    ')}`);
  } finally {
    // What was left over from one case must not disturb the next.
    for (const t of turnos) t.fim('fim');
    if (deFora.length > 0) {
      await Promise.all(deFora.splice(0).map((a) => a.close().catch(() => {})));
      await until('the outside sessions to finish', async () => (await agentes.resumos())?.length === 0, 8_000).catch(() => {});
    }
    turnosVistos = turnos.length;
    if (!(await alvos()).some((t) => t.id === painel.alvo.id)) painel = await Painel.abre(janela);
    await painel.js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
    await until('the panel to be free', async () => !(await painel.rodando()), 5_000).catch(() => {});
  }
}

// ---------------------------------------------------------------- conversation

await caso('conversation: switching tabs 10 times during a turn does not change the screen', async () => {
  const turno = await painel.envia('Primeiro pedido');
  turno.texto('Começo da resposta. ');
  await painel.espera('Começo da resposta');
  for (let i = 0; i < 10; i += 1) {
    await vaiPara([abaB, abaPessoa, abaA][i % 3]);
    turno.texto(`trecho ${i} `);
    await sleep(60);
    const tela = await painel.tela();
    assert.ok(tela.includes('Primeiro pedido') && tela.includes('Começo da resposta'), `vanished on switch ${i + 1}: ${J(tela.slice(0, 80))}`);
  }
  turno.fim();
  await painel.esperaFim();
  assert.match(await painel.tela(), /trecho 0 trecho 1 [\s\S]*trecho 9/);
});

await caso('conversation: clicking a tab in use goes to it and does not switch the conversation', async () => {
  const turno = await painel.envia('Pedido da faixa');
  turno.texto('resposta parcial');
  await painel.espera('resposta parcial');
  await painel.js(`([...document.querySelectorAll('.tab-pill')].find((p) => p.innerText.includes('Loja B')).click(), true)`);
  await until('tab B to be in sight', () => sw(`chrome.tabs.get(${abaB}).then((t) => t.active)`));
  await sleep(200);
  assert.match(await painel.tela(), /Pedido da faixa[\s\S]*resposta parcial/);
});

await caso('conversation: the next message continues on the tab the conversation operated', async () => {
  const primeiro = await painel.envia('Olhe a loja');
  ok(await primeiro.usa('chrome_click', { tabId: abaA, selector: '#entrar' }));
  primeiro.texto('feito');
  primeiro.fim();
  await painel.esperaFim();
  await vaiPara(abaB);
  await sleep(200);
  const segundo = await painel.envia('Continue');
  assert.match(segundo.prompt, new RegExp(`PINNED TAB[^\\n]*tabId=${abaA}\\b`), 'the agent was sent to the tab the person is viewing');
  assert.match(segundo.prompt, new RegExp(`tabId=${abaB}\\b`), 'the agent does not know which one is "this tab"');
  const lida = ok(await segundo.usa('chrome_read_page'));
  assert.match(String(lida.data), /texto da aba A/, 'without tabId, read another tab');
});

await caso('conversation: a new conversation starts on the tab the person is viewing', async () => {
  await vaiPara(abaB);
  await sleep(150);
  const turno = await painel.envia('Resuma esta aba');
  assert.match(turno.prompt, new RegExp(`tabId=${abaB}\\b`));
  assert.match(String(ok(await turno.usa('chrome_read_page')).data), /texto da aba B/);
});

await caso('conversation: closing and reopening the panel midway loses no text or step', async () => {
  const turno = await painel.envia('Pedido que atravessa');
  ok(await turno.usa('chrome_click', { tabId: abaA, selector: '#entrar' }));
  turno.texto('antes de fechar, ');
  await painel.espera('antes de fechar');
  await painel.fecha();
  turno.texto('com o painel fechado, ');
  ok(await turno.usa('chrome_read_page', { tabId: abaA }));
  await sleep(200);
  painel = await Painel.abre(janela);
  await painel.espera('com o painel fechado');
  assert.equal(await painel.rodando(), true, 'the reopened panel does not show that it is still working');
  turno.texto('depois de reabrir.');
  turno.fim();
  await painel.esperaFim();
  const tela = await painel.tela();
  assert.match(tela, /Pedido que atravessa[\s\S]*antes de fechar, com o painel fechado, depois de reabrir\./);
  assert.match(await painel.status(), /\b2\b/, 'the two steps are not in the conversation');
});

await caso('conversation: a turn that ends with the panel closed is kept', async () => {
  const turno = await painel.envia('Termine sem mim');
  await painel.fecha();
  turno.texto('resposta completa sem ninguém olhando');
  turno.fim();
  await sleep(300);
  painel = await Painel.abre(janela);
  await painel.espera('resposta completa sem ninguém olhando');
  assert.equal(await painel.rodando(), false);
  await painel.novaConversa();
  await painel.abreHistorico('Termine sem mim');
  await painel.espera('resposta completa sem ninguém olhando');
});

await caso('conversation: the service worker restarted midway loses and repeats nothing', async () => {
  const turno = await painel.envia('Pedido que sobrevive');
  ok(await turno.usa('chrome_click', { tabId: abaA, selector: '#entrar' }));
  turno.texto('parte 1; ');
  await painel.espera('parte 1');
  await mataServiceWorker();
  turno.texto('parte 2, dita sem ninguém ouvindo; ');
  await vaiPara(abaB);
  await esperaServiceWorkerNovo();
  turno.texto('parte 3.');
  await painel.espera('parte 3');
  turno.fim();
  await painel.esperaFim();
  const tela = await painel.tela();
  assert.match(tela, /Pedido que sobrevive[\s\S]*parte 1; parte 2, dita sem ninguém ouvindo; parte 3\./);
  assert.equal(tela.split('parte 2').length, 2, 'repeated text');
  assert.match(await painel.status(), /\b1\b/);
});

await caso('conversation: a turn that ends with the service worker dead and the panel closed', async () => {
  const turno = await painel.envia('Pedido no escuro');
  turno.texto('início; ');
  await painel.espera('início');
  await painel.fecha();
  await mataServiceWorker();
  turno.texto('fim no escuro.');
  turno.fim();
  await sleep(200);
  painel = await Painel.abre(janela);
  await painel.espera('início; fim no escuro.', 12_000);
  await painel.esperaFim();
});

await caso('conversation: two turns at the same time do not mix', async () => {
  const um = await painel.envia('Conversa um');
  um.texto('resposta do um; ');
  await painel.espera('resposta do um');
  await painel.novaConversa();
  assert.doesNotMatch(await painel.tela(), /Conversa um/);
  assert.equal(await painel.rodando(), false, 'the new conversation was born busy');
  const dois = await painel.envia('Conversa dois');
  assert.notEqual(um.sessionId, dois.sessionId);
  const abre = async (t, caminho) => ok(await t.usa('chrome_open_tab', { url: `${base}${caminho}`, returnStateAfter: 'none' })).data.tabId;
  const [abaUm, abaUmBis] = [await abre(um, '/b?um'), await abre(um, '/b?um-bis')];
  const abaDois = await abre(dois, '/b?dois');
  dois.texto('resposta do dois; ');
  um.texto('mais do um; ');
  await painel.espera('resposta do dois');
  let tela = await painel.tela();
  assert.doesNotMatch(tela, /do um/, 'the text of one conversation showed in the other');
  assert.match(await painel.status(), /Escrevendo|Pensando/);

  await painel.abreHistorico('Conversa um');
  tela = await painel.tela();
  assert.match(tela, /Conversa um[\s\S]*resposta do um; mais do um;/);
  assert.doesNotMatch(tela, /do dois/);
  assert.equal(await painel.rodando(), true, 'the conversation that is still working appeared stopped');

  dois.fim();
  await sleep(200);
  assert.equal(await painel.rodando(), true, 'the end of one conversation stopped the other');
  um.fim();
  await painel.esperaFim();
  await sleep(400);
  const abertas = new Set(ok(await rpc('chrome_list_group_tabs')).data.tabs.map((t) => t.tabId));
  assert.ok(abertas.has(abaUmBis) && abertas.has(abaDois), 'the end of one turn closed the result tab of the other');
  assert.ok(!abertas.has(abaUm), 'the helper tab stayed open');
  await painel.abreHistorico('Conversa dois');
  assert.match(await painel.tela(), /Conversa dois[\s\S]*resposta do dois/);
  await rpc('chrome_close_tab', { tabIds: [abaUmBis, abaDois] });
});

await caso('conversation: two windows show the same conversation, and each can go to another', async () => {
  const turno = await painel.envia('Pedido em duas janelas');
  turno.texto('visto dos dois lados; ');
  await painel.espera('visto dos dois lados');
  const outraJanela = await sw(`chrome.windows.create({ url: ${J(`${base}/pessoa?2`)}, focused: false }).then((w) => w.id)`);
  let outro;
  try {
    outro = await Painel.abre(outraJanela);
    await outro.espera('visto dos dois lados');
    turno.texto('ao vivo.');
    await outro.espera('ao vivo');
    await painel.espera('ao vivo');
    await outro.novaConversa();
    assert.doesNotMatch(await outro.tela(), /duas janelas/);
    assert.match(await painel.tela(), /Pedido em duas janelas/);
    turno.fim();
    await painel.esperaFim();
    const segundo = await outro.envia('Só da segunda janela');
    segundo.texto('para a segunda');
    await outro.espera('para a segunda');
    assert.doesNotMatch(await painel.tela(), /segunda/);
    segundo.fim();
    await outro.esperaFim();
  } finally {
    await sw(`chrome.windows.remove(${outraJanela}).then(() => true)`);
  }
});

await caso('conversation: whoever scrolled up is not pulled to the end', async () => {
  const turno = await painel.envia('Texto comprido');
  for (let i = 0; i < 60; i += 1) turno.texto(`Parágrafo ${i} da resposta.\n\n`);
  await painel.espera('Parágrafo 59');
  await sleep(100);
  const medida = () => painel.js(`(() => { const e = document.getElementById('chat-messages'); return { resto: e.scrollHeight - e.clientHeight - e.scrollTop }; })()`);
  assert.ok((await medida()).resto < 4, 'at the end, the screen should follow the text');
  await painel.js(`(document.getElementById('chat-messages').scrollTop = 120, true)`);
  await sleep(200);
  // The position on screen, and not the scroll number: it changes when a message above is measured.
  const leitura = () => painel.js(`[...document.querySelectorAll('.md-p')].find((p) => p.textContent.startsWith('Parágrafo 6 ')).getBoundingClientRect().top`);
  const antes = await leitura();
  for (let i = 60; i < 80; i += 1) {
    turno.texto(`Parágrafo ${i} da resposta.\n\n`);
    await sleep(15);
  }
  await painel.espera('Parágrafo 79');
  await sleep(100);
  assert.ok(Math.abs((await leitura()) - antes) < 4, `the reading moved ${(await leitura()) - antes} px`);
  await painel.js(`(() => { const e = document.getElementById('chat-messages'); e.scrollTop = e.scrollHeight; return true; })()`);
  await sleep(120);
  turno.texto('Último parágrafo.\n\n');
  await painel.espera('Último parágrafo');
  await sleep(100);
  assert.ok((await medida()).resto < 4, 'back at the end, the screen should follow again');
  for (const width of [320, 420]) {
    await cdp(painel.alvo.webSocketDebuggerUrl, ['Emulation.setDeviceMetricsOverride', { width, height: 600, deviceScaleFactor: 1, mobile: false }], ['Runtime.evaluate', { expression: 'new Promise((r) => setTimeout(r, 250))', awaitPromise: true }]);
    assert.ok((await medida()).resto < 4, `panel at ${width} px: left the end`);
  }
  turno.fim();
});

await caso('conversation: stopping ends only this one, without looking like an error', async () => {
  const um = await painel.envia('Fica rodando');
  await painel.novaConversa();
  const turno = await painel.envia('Pare isto');
  turno.texto('estava escrevendo');
  await painel.espera('estava escrevendo');
  await painel.clica('#btn-send');
  await painel.esperaFim();
  await sleep(300);
  assert.match(await painel.tela(), /estava escrevendo\s+Você parou/);
  assert.equal(await painel.js(`document.querySelectorAll('.msg.error').length`), 0, 'a parada pedida apareceu como erro');
  await painel.abreHistorico('Fica rodando');
  assert.equal(await painel.rodando(), true, 'stopping one conversation stopped the other');
  um.fim('ok');
});

await caso('conversation: stopping with the service worker dead also stops', async () => {
  const turno = await painel.envia('Pare mesmo dormindo');
  turno.texto('trabalhando; ');
  await painel.espera('trabalhando');
  await mataServiceWorker();
  await painel.clica('#btn-send');
  await painel.esperaFim();
  await esperaServiceWorkerNovo();
  turno.texto('isto não pode aparecer');
  await sleep(300);
  const tela = await painel.tela();
  assert.match(tela, /trabalhando;[\s\S]*Você parou/);
  assert.doesNotMatch(tela, /não pode aparecer/);
});

await caso('conversation: stopping in the middle of a batch interrupts the batch', async () => {
  await sw(`chrome.scripting.executeScript({ target: { tabId: ${abaA} }, func: () => { document.getElementById('entrar').dataset.n = '0'; } }).then(() => true)`);
  const turno = await painel.envia('Lote que vai parar');
  const lote = turno.usa('chrome_dom_action', {
    tabId: abaA,
    actions: [{ action: 'wait', ms: 1500, exact: true }, { action: 'click', selector: '#entrar' }],
  });
  await until('the batch to start', async () => /· 1 de 2$/.test(await painel.status()));
  await painel.clica('#btn-send');
  const res = await lote;
  assert.match(res.error ?? '', /^STOPPED/);
  await painel.espera('Você parou');
  await sleep(300);
  const [{ result }] = await sw(`chrome.scripting.executeScript({ target: { tabId: ${abaA} }, func: () => document.getElementById('entrar').dataset.n })`);
  assert.equal(result, '0', 'clicked after being stopped');
});

await caso('conversation: the conversation tab closed: the agent does not take the one the person is viewing', async () => {
  const um = await painel.envia('Use uma aba nova');
  const nova = ok(await um.usa('chrome_open_tab', { url: `${base}/b?some`, returnStateAfter: 'none' })).data.tabId;
  um.fim('ok');
  await painel.esperaFim();
  await vaiPara(abaA);
  await sw(`chrome.tabs.remove(${nova}).then(() => true)`);
  await sleep(200);
  const dois = await painel.envia('Continue');
  assert.match(dois.prompt, /No tab is pinned/);
  const lida = await dois.usa('chrome_read_page');
  assert.equal(lida.ok, false);
  assert.match(lida.error, /was closed or left/);
});

await caso('conversation: text assembled bit by bit is the same as in the reopened conversation', async () => {
  const texto = [
    'Achei **três** opções:\n\n- uma\n- *duas*\n  - sub\n\n| Loja | Preço |\n| --- | --- |\n| A | R$ 1 |\n| B | R$ 2 |\n\n',
    '```js\nconst a = 1;\n\nconst b = 2;\n```\n\n1. primeiro\n2. segundo\ntexto colado na lista\n***\n***negrito*** no começo\n\n',
    '> citação\n> em duas linhas\n\n### Título\nparágrafo com [link](https://exemplo.com/a_b) e `código`\r\n\r\nfim ~ um | dois\n--|--\nx | y',
  ].join('');
  const turno = await painel.envia('Texto com tudo');
  for (let i = 0, n = 1; i < texto.length; i += n, n = (n % 7) + 1) {
    turno.texto(texto.slice(i, i + n));
    await sleep(6);
  }
  turno.fim();
  await painel.esperaFim();
  await sleep(100);
  const corpo = () => painel.js(`new XMLSerializer().serializeToString(document.querySelector('.msg.assistant .md-body'))`);
  const aoVivo = await corpo();
  assert.equal(await painel.status(), '', 'a response with no action got a status');
  await painel.novaConversa();
  await painel.abreHistorico('Texto com tudo');
  assert.equal(await corpo(), aoVivo);
});

await caso('conversation: history from the previous version still opens, with readable steps', async () => {
  const antiga = {
    id: 'antiga-1',
    tabId: 999999,
    conversationId: 'c-antiga',
    title: 'Conversa da versão anterior',
    model: 'Auto',
    updatedAt: Date.now() + 1000,
    messages: [
      { id: 'u1', role: 'user', text: 'Conversa da versão anterior', steps: [] },
      {
        id: 'a1',
        role: 'assistant',
        text: 'Resposta antiga',
        steps: [
          'chrome_snapshot',
          { label: 'chrome_navigate|exemplo.com.br', state: 'done' },
          { label: 'chrome_dom_action|4 step(s)', state: 'done' },
          { label: 'chrome_dom_query|page_state', state: 'error' },
          { label: 'chrome_dom_query|carrinho', state: 'done' },
        ],
      },
    ],
  };
  await sw(`chrome.storage.local.get('levitate_sessions').then((s) => chrome.storage.local.set({ levitate_sessions: [${J(antiga)}, ...(s.levitate_sessions ?? [])] })).then(() => true)`);
  await painel.abreHistorico('Conversa da versão anterior');
  await painel.espera('Resposta antiga');
  await painel.clica('.steps-toggle');
  await sleep(100);
  const tela = await painel.tela();
  assert.doesNotMatch(tela, /chrome_|page_state|step\(s\)|\bDOM\b/, tela);
  assert.match(tela, /exemplo\.com\.br/);
  assert.match(tela, /carrinho/);
});

// ---------------------------------------------------------------- status

/** Keeps each different text the status showed, in order. */
const gravaStatus = () =>
  painel.js(`(() => {
    window.__status = [];
    const anota = () => {
      const t = [...document.querySelectorAll('.msg.assistant')].at(-1)?.querySelector('.steps-toggle')?.innerText.replace(/\\s+/g, ' ').trim();
      if (t && t !== window.__status.at(-1)) window.__status.push(t);
    };
    window.__observador?.disconnect();
    window.__observador = new MutationObserver(anota);
    window.__observador.observe(document.getElementById('chat-messages'), { subtree: true, childList: true, characterData: true });
    return true;
  })()`);
const statusVistos = () => painel.js('window.__status');

await caso('status: thinking, opening, reading, looking for and writing', async () => {
  await gravaStatus();
  const turno = await painel.envia('Faça um pouco de tudo');
  await until('"Pensando…"', async () => /^Pensando…$/.test(await painel.status()));
  ok(await turno.usa('chrome_navigate', { tabId: abaA, url: `${base}/a?x=segredo-na-url` }));
  ok(await turno.usa('chrome_dom_query', { tabId: abaA, mode: 'page_state' }));
  await sleep(250);
  ok(await turno.usa('chrome_dom_query', { tabId: abaA, mode: 'find', containsText: 'entrar' }));
  await sleep(250);
  turno.texto('Pronto');
  await until('"Escrevendo a resposta…"', async () => /^Escrevendo a resposta…$/.test(await painel.status()));
  const vistos = (await statusVistos()).join(' | ');
  assert.match(vistos, /Abrindo 127\.0\.0\.1…/);
  assert.doesNotMatch(vistos, /DOM|chrome_|segredo/i);
  turno.fim();
  await painel.esperaFim();
  assert.match(await painel.status(), /^3 ações em \d+ s$/);
  await painel.clica('.steps-toggle');
  await sleep(100);
  const tela = await painel.tela();
  assert.match(tela, /Abriu 127\.0\.0\.1/);
  assert.match(tela, /Leu a página/);
  assert.match(tela, /Procurou “entrar”/);
});

await caso('status: the batch shows the current step, with name and position', async () => {
  await gravaStatus();
  const turno = await painel.envia('Preencha e entre');
  const pausa = { action: 'wait', ms: 500, exact: true };
  const espera = turno.usa('chrome_dom_action', {
    tabId: abaA,
    actions: [
      { action: 'fill', selector: '#cep', value: '01001-000' },
      pausa,
      { action: 'click', textMatch: 'Entrar' },
      pausa,
      { action: 'click', selector: '#entrar' },
      pausa,
    ],
  });
  await until('a step in the middle of the batch', async () => /· [2-5] de 6$/.test(await painel.status()), 5_000);
  ok(await espera);
  turno.fim('ok');
  await painel.esperaFim();
  const vistos = await statusVistos();
  const posicoes = vistos.map((t) => Number(/· (\d) de 6$/.exec(t)?.[1])).filter(Boolean);
  assert.ok(posicoes.length >= 3, `positions seen: ${vistos.join(' | ')}`);
  assert.deepEqual(posicoes, [...posicoes].sort((a, b) => a - b), 'a contagem voltou');
  assert.match(await painel.status(), /^6 ações em \d+ s$/);
  await painel.clica('.steps-toggle');
  await sleep(100);
  const tela = await painel.tela();
  assert.match(tela, /Preencheu “CEP”/);
  assert.equal(tela.split('Clicou em “Entrar”').length, 3, tela);
  assert.doesNotMatch(tela, /#cep|#entrar/, 'selector on screen');
});

await caso('status: the live step is not repeated behind it, a long batch folds in the log and a refusal says so', async () => {
  // Every state of the line while it works, not only the ones a poll would catch.
  await painel.js(`(() => {
    window.__line = [];
    const note = () => window.__line.push([
      [...document.querySelectorAll('.steps-what')].at(-1)?.textContent ?? '',
      [...document.querySelectorAll('.steps-trail')].at(-1)?.innerText ?? '',
    ]);
    window.__watch = new MutationObserver(note);
    window.__watch.observe(document.getElementById('chat-messages'), { subtree: true, childList: true, characterData: true });
  })()`);
  const turno = await painel.envia('Abra, leia e confira');
  ok(await turno.usa('chrome_navigate', { tabId: abaA, url: `${base}/a` }));
  await sleep(700);
  ok(await turno.usa('chrome_dom_query', { tabId: abaA, mode: 'page_state' }));
  await sleep(700);
  // Read before the next step: that one is a second reading, which is not the first one happening again.
  const seen = await painel.js(`(window.__watch.disconnect(), window.__line)`);
  turno.passo('ACTIVE', 'chrome_read_page', { tabId: abaA });
  await sleep(700);
  const gap = await painel.js(`(() => {
    const row = [...document.querySelectorAll('.steps-trail')].at(-1).lastElementChild;
    const line = row.getBoundingClientRect().bottom - parseFloat(getComputedStyle(row, '::before').bottom);
    return [...document.querySelectorAll('.steps-marker')].at(-1).getBoundingClientRect().top - line;
  })()`);
  assert.ok(gap <= 0.5 && gap > -3, `the connector stops ${gap}px short of the current step`);
  assert.ok(seen.some(([, trail]) => trail.includes('Abriu')), 'the finished step never reached the trail');
  const twice = seen.filter(([what, trail]) => (what.startsWith('Abrindo') && trail.includes('Abriu')) || (what.startsWith('Lendo') && trail.includes('Leu')));
  assert.deepEqual(twice, [], 'the same action done and happening at once');

  const click = { action: 'click', selector: '#entrar' };
  await turno.usa('chrome_dom_action', { tabId: abaA, stopOnError: false, actions: [click, click, { action: 'click', selector: '#nao-existe' }, click, click] });
  await painel.js(`([...document.querySelectorAll('.steps-toggle')].at(-1).click(), true)`);
  await sleep(100);
  const timed = await painel.js(`[...[...document.querySelectorAll('.steps-panel')].at(-1).querySelectorAll('.step-row')].filter((r) => r.querySelector('.step-row-time')).map((r) => r.innerText)`);
  assert.ok(timed.every((line) => !line.includes('Clicou')), `time of the whole batch on one of its lines: ${timed}`);
  turno.fim('ok');
  await painel.esperaFim();

  await painel.clica('#menu-activity');
  await until('the batch in the log', () => painel.js(`Boolean(document.querySelector('#activity-list .activity-batch'))`));
  const card = await painel.js(`document.querySelector('#activity-list .activity-batch').closest('.activity-item').innerText`);
  assert.match(card, /5 ações em 127\.0\.0\.1/);
  assert.match(card, /Não conseguiu clicar/, 'the failed line has to stay in sight');
  assert.doesNotMatch(card, /Clicou/, 'the ones that went well have to be folded');
  await painel.js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);

  const mode = (safetyMode) => painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: '${safetyMode}' } })`);
  await mode('confirm_sensitive');
  try {
    await painel.novaConversa();
    const pay = await painel.envia('Pague');
    const clicked = pay.usa('chrome_click', { tabId: abaA, selector: '#pagar' });
    await until('the approval request', () => painel.js(`Boolean(document.querySelector('#approval-banner .btn-danger'))`));
    await sleep(700);
    await painel.clica('#approval-banner .btn-danger');
    await clicked;
    pay.fim('Não fiz a compra.');
    await painel.esperaFim();
    assert.equal(await painel.status(), 'Não autorizado');
  } finally {
    await mode('group_auto');
  }
});

await caso('status: the typed value does not show anywhere', async () => {
  const VALOR = 'ZQX-7788-valor';
  const turno = await painel.envia('Preencha para mim');
  const t = { tabId: abaA };
  ok(await turno.usa('chrome_type', { ...t, selector: '#cep', text: VALOR, clearFirst: true }));
  ok(await turno.usa('chrome_type', { ...t, selector: '#livre', text: VALOR }));
  // After being typed, the field's own text is the value: it must not become the target name.
  ok(await turno.usa('chrome_click', { ...t, selector: '#livre' }));
  ok(await turno.usa('chrome_type', { ...t, selector: '#senha', text: VALOR }));
  ok(await turno.usa('chrome_dom_action', {
    ...t,
    actions: [
      { action: 'fill', selector: '#cep', value: VALOR },
      { action: 'type', selector: '#livre', value: VALOR, clearFirst: true },
      { action: 'wait', textMatch: VALOR, timeoutMs: 1500 },
      { action: 'click', textMatch: VALOR },
      { action: 'get_value', selector: '#cep' },
    ],
  }));
  ok(await turno.usa('chrome_dom_query', { ...t, mode: 'find', containsText: VALOR }));
  await turno.usa('chrome_dom_action', { ...t, actions: [{ action: 'choose_option', selector: '#cep', value: VALOR, timeoutMs: 300 }] });
  await turno.usa('chrome_click', { ...t, textMatch: `${VALOR} que não existe` });
  turno.texto('Preenchi.');
  await painel.espera('Preenchi');
  const procura = async (quando, valor = VALOR) => {
    if (await painel.js(`Boolean(document.querySelector('.steps-toggle[aria-expanded="false"]'))`)) await painel.clica('.steps-toggle');
    await sleep(100);
    const conversa = await painel.tudo();
    // The log is only drawn with the drawer open: without opening it, it would escape the search.
    await painel.clica('#menu-activity');
    await until('the log', () => painel.js(`document.querySelectorAll('#activity-list .activity-item').length > 3`));
    const registro = await painel.tudo();
    await painel.clica('#drawer-activity .drawer-close');
    const lugares = {
      painel: conversa,
      registro,
      estado: J(await painel.js(`chrome.runtime.sendMessage({ type: 'ui:get_state' })`)),
      'storage.session': J(await sw('chrome.storage.session.get(null)')),
      'storage.local': J(await sw('chrome.storage.local.get(null)')),
    };
    for (const [onde, texto] of Object.entries(lugares)) {
      const i = texto.indexOf(valor);
      assert.equal(i, -1, `${quando}, in ${onde}: …${texto.slice(Math.max(0, i - 90), i + 20)}…`);
    }
  };
  await procura('durante');
  turno.fim();
  await painel.esperaFim();
  await sleep(200);
  await procura('depois');
  // The card quotes the page region as it is (D64), except what went into a secret field.
  const SEGREDO = 'QPL-9931-segredo';
  await painel.novaConversa();
  await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'confirm_sensitive' } })`);
  try {
    const cartao = () => painel.js(`Boolean(document.querySelector('#approval-banner .btn-approve'))`);
    const digita = await painel.envia('Entre na conta');
    const senha = digita.usa('chrome_type', { ...t, selector: '#senha', text: SEGREDO });
    await until('the password card', cartao);
    await procura('no cartão da senha', SEGREDO);
    await painel.clica('#approval-banner .btn-approve');
    ok(await senha);
    await until('the password card to leave', async () => !(await cartao()));
    // The page repeats the password in view, near the pay button. The label beside it makes this field ask
    // too.
    const eco = digita.usa('chrome_type', { ...t, selector: '#livre', text: SEGREDO, clearFirst: true });
    await until('the card of the field beside it', cartao);
    await painel.clica('#approval-banner .btn-approve');
    ok(await eco);
    digita.fim('Entrei.');
    await painel.esperaFim();
    await painel.novaConversa();
    const outro = await painel.envia('Pague em outra conversa');
    const clique = outro.usa('chrome_click', { ...t, selector: '#pagar' });
    await until('the approval card', cartao);
    assert.match(await painel.js(`document.querySelector('#approval-banner').textContent`), /Pagar agora.*•••/s);
    await procura('no cartão de outra conversa', SEGREDO);
    await painel.clica('#btn-send');
    assert.match((await clique).error ?? '', /^STOPPED/);
    await until('the card to go away with the conversation stopped', () => painel.js(`!document.querySelector('#approval-banner .btn-approve')`));
  } finally {
    await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'group_auto' } })`);
  }
  assert.doesNotMatch(await painel.tela(), /Senha/, 'the password field name showed');
});

await caso('status: the value typed before the service worker restarts stays hidden', async () => {
  const VALOR = 'WKD-4412-antigo';
  const turno = await painel.envia('Preencha e espere');
  ok(await turno.usa('chrome_type', { tabId: abaA, selector: '#livre', text: VALOR, clearFirst: true }));
  await mataServiceWorker();
  await esperaServiceWorkerNovo();
  // The field's text is the value, and what names the target is the extension, which has just been born.
  ok(await turno.usa('chrome_click', { tabId: abaA, selector: '#livre' }));
  turno.fim('Pronto.');
  await painel.espera('Pronto.');
  await painel.esperaFim();
  await painel.clica('.steps-toggle');
  await sleep(100);
  await painel.clica('#menu-activity');
  await until('the log', () => painel.js(`document.querySelectorAll('#activity-list .activity-item').length > 0`));
  assert.doesNotMatch(await painel.tudo(), /WKD|4412/);
  assert.doesNotMatch(J(await sw('Promise.all([chrome.storage.session.get(null), chrome.storage.local.get(null)])')), /WKD-4412/);
});

await caso('status: a hostile name becomes short, clean text', async () => {
  const turno = await painel.envia('Clique no hostil');
  ok(await turno.usa('chrome_click', { tabId: abaA, selector: '#hostil' }));
  turno.fim('ok');
  await painel.esperaFim();
  await painel.clica('.steps-toggle');
  await sleep(100);
  const linha = (await painel.tela()).split('\n').find((l) => l.includes('Clicou'));
  assert.match(linha, /Entrar agora/);
  assert.ok(linha.length < 80, `line with ${linha.length} characters`);
  assert.doesNotMatch(await painel.tela(), /[\u0000-\u0009\u000b-\u001f\u202a-\u202e\u2066-\u2069]/);
});

await caso('status: waiting for approval shows only in the conversation that asked', async () => {
  await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'confirm_sensitive' } })`);
  try {
    const turno = await painel.envia('Pague');
    const clique = turno.usa('chrome_click', { tabId: abaA, selector: '#pagar' });
    await until('"Esperando sua aprovação"', async () => /^Esperando sua aprovação/.test(await painel.status()));
    await painel.novaConversa();
    const outro = await painel.envia('Outra coisa');
    await sleep(200);
    assert.match(await painel.status(), /^Pensando…$/);
    outro.fim('ok');
    await painel.abreHistorico('Pague');
    assert.match(await painel.status(), /^Esperando sua aprovação/);
    await painel.clica('#approval-banner .btn-approve');
    ok(await clique);
    turno.fim('pago');
    await painel.esperaFim();
  } finally {
    await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'group_auto' } })`);
  }
});

// ---------------------------------------------------------------- first use, settings and access

/** The real state, as the panel receives it. */
const estadoAtual = () => painel.js(`chrome.runtime.sendMessage({ type: 'ui:get_state' }).then((r) => r.state)`);
/** Sends the panel a made-up state, through the same path as the real one. */
/** Puts the last made-up state back: any notice from the service worker replaces it with the real one. */
let again = null;
async function estado(mudanca, link = {}) {
  again = () => estado(mudanca, link);
  const real = await estadoAtual();
  // The real state keeps arriving, sometimes late: until estadoReal(), it arrives with the made-up part in it.
  await sw(`(() => {
    globalThis.__madeUp = ${J({ mudanca, link })};
    globalThis.__sendReal ??= chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg, ...rest) => {
      const { mudanca, link } = globalThis.__madeUp ?? {};
      const state = mudanca && msg?.type === 'bg:state' && { ...msg.state, ...mudanca, link: { ...msg.state.link, ...link } };
      return globalThis.__sendReal(state ? { ...msg, state } : msg, ...rest);
    };
    return chrome.runtime.sendMessage({ type: 'bg:state', state: ${J(real)} }).then(() => true, () => true);
  })()`);
}
const grava = (patch) => painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: ${J(patch)} })`);
const estadoReal = async () => {
  again = null;
  await sw('(globalThis.__madeUp = null, true)');
  return grava({});
};
const texto = (seletor) => painel.js(`(document.querySelector(${J(seletor)})?.textContent ?? '').replace(/\\s+/g, ' ').trim()`);
const visivel = (seletor) => painel.js(`Boolean(document.querySelector(${J(seletor)})?.offsetParent)`);
const focado = () => painel.js(`document.activeElement?.id || document.activeElement?.className || ''`);
const ajustes = () => sw(`chrome.storage.local.get('agy_bridge_settings').then((s) => s.agy_bridge_settings)`);

const TECLAS = { Tab: 9, Escape: 27, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35 };
/** Real key, with the browser's behavior (Tab moves focus). */
async function tecla(key, modifiers = 0) {
  const base = { key, code: key, windowsVirtualKeyCode: TECLAS[key], modifiers };
  await cdp(painel.alvo.webSocketDebuggerUrl, ['Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base }], ['Input.dispatchKeyEvent', { type: 'keyUp', ...base }]);
}
async function abreAjustes(parte) {
  await painel.clica('#menu-settings');
  if (parte) await painel.clica(`#tab-${parte}`);
}
const muda = (seletor, propriedade, valor) =>
  painel.js(`(() => { const c = document.querySelector(${J(seletor)}); c.${propriedade} = ${J(valor)}; c.dispatchEvent(new Event('input', { bubbles: true })); c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);

const ESTADOS = [
  [{ server: 'starting', extension: 'connecting', agent: 'unknown' }, /Ligando o programa/, false],
  [{ server: 'stopped', extension: 'disconnected', agent: 'unknown', startServer: 'available' }, /está desligado/, 'Ligar o programa'],
  [{ server: 'stopped', extension: 'disconnected', agent: 'unknown', startServer: 'setup_needed' }, /cli\.js setup/, 'Tentar de novo'],
  [{ server: 'port_busy', extension: 'refused', agent: 'unknown' }, /ocupando o lugar[\s\S]*cli\.js doctor/, 'Tentar de novo'],
  [{ server: 'outdated', extension: 'refused', agent: 'unknown' }, /versões diferentes/, 'Tentar de novo'],
  [{ server: 'unknown', extension: 'no_token', agent: 'unknown' }, /Falta a chave/, 'Abrir ajustes'],
  [{ server: 'running', extension: 'connected', agent: 'missing' }, /Não achei o Antigravity[\s\S]*agy --version/, false],
];

await caso('first use: each state says what is missing and offers what solves it', async () => {
  try {
    for (const [link, frase, botao] of ESTADOS) {
      await estado({}, link);
      await until(`the state ${J(link)}`, async () => frase.test(await texto('#setup')), 3_000);
      assert.equal((await painel.js(`document.querySelectorAll('.setup-row').length`)), 3);
      if (botao) assert.ok((await texto('#setup')).includes(botao), `missing the ${botao} button in ${J(link)}`);
    }
    assert.equal(await visivel('#examples'), false, 'examples next to first use');
  } finally {
    await estadoReal();
  }
  await until('the notice to go away', async () => !(await visivel('#setup')));
  assert.equal(await visivel('#examples'), true);
});

await caso('first use: with a conversation open, it becomes a strip that does not cover it', async () => {
  const turno = await painel.envia('Pedido que fica à vista');
  turno.texto('resposta à vista');
  turno.fim();
  await painel.esperaFim();
  try {
    await estado({ connectionState: 'disconnected' }, { server: 'stopped', extension: 'disconnected', agent: 'unknown' });
    await until('the strip', () => visivel('#setup.compact'));
    assert.equal(await painel.js(`document.querySelectorAll('.setup-row').length`), 1);
    assert.equal(await visivel('#chat-messages'), true);
    assert.match(await painel.tela(), /resposta à vista/);
  } finally {
    await estadoReal();
  }
  await until('the strip to go away', async () => !(await visivel('#setup')));
});

await caso('first use: the button asks the service to start the program', async () => {
  try {
    await painel.js(`(() => { window.__mandou = []; const real = chrome.runtime.sendMessage.bind(chrome.runtime); window.__real = real; chrome.runtime.sendMessage = (m) => { window.__mandou.push(m.type); return real(m); }; return true; })()`);
    await estado({}, { server: 'stopped', extension: 'disconnected', agent: 'unknown', startServer: 'available' });
    await until('the button', () => visivel('#setup .btn-primary'));
    await painel.clica('#setup [data-part="server"] .btn-primary');
    await until('the request', () => painel.js(`window.__mandou.includes('ui:start_server')`));
  } finally {
    await painel.js(`(chrome.runtime.sendMessage = window.__real, true)`);
    await estadoReal();
  }
});

// The real swap, with server and Chrome, is in `update-e2e.mjs`. Here only what the panel shows.
const HA_POUCO = () => Date.now() - 60_000;
const V = { support: 'ready', current: '0.8.0', phase: 'idle' };
const NOVIDADE = {
  version: '0.9.0',
  notes: { pt: ['O agente acha botões sem texto', 'Correções no histórico de conversas'], en: ['The agent finds buttons without text', 'Conversation history fixes'] },
  permissions: ['tabs'],
};
const resultado = (kind, from, to, error) => ({ kind, from, to, at: HA_POUCO(), ...(error ? { error } : {}) });
/** The state, what "About" says, its buttons and the notice at the top (`null`: none). */
const TROCAS = {
  oferta: [{ ...V, available: NOVIDADE }, /Versão 0\.9\.0 disponível[\s\S]*O agente acha botões sem texto[\s\S]*Suas conversas e ajustes continuam/, ['Atualizar para a 0.9.0'], /Versão 0\.9\.0 disponível/],
  permissao: [{ ...V, available: { ...NOVIDADE, permissions: ['tabs', 'bookmarks'] } }, /usa permissões do Chrome que a atual não usa: bookmarks\./, ['Atualizar para a 0.9.0'], /disponível/],
  baixando: [{ ...V, available: NOVIDADE, phase: 'downloading', progress: 0.4 }, /Baixando a versão nova/, ['Cancelar'], /Baixando[\s\S]*Acompanhar/],
  conferindo: [{ ...V, available: NOVIDADE, phase: 'verifying' }, /Conferindo o que foi baixado/, ['Cancelar'], /Conferindo/],
  esperando: [{ ...V, available: NOVIDADE, phase: 'waiting' }, /Esperando o agente terminar/, ['Cancelar'], /Esperando o agente/],
  trocando: [{ ...V, available: NOVIDADE, phase: 'applying' }, /Trocando os arquivos/, [], /Trocando/],
  reiniciando: [{ ...V, available: NOVIDADE, phase: 'restarting' }, /Reiniciando o Levitate/, [], /Reiniciando/],
  erro: [{ ...V, available: NOVIDADE, error: 'signature' }, /não tem a assinatura do Levitate[\s\S]*Você continua na versão 0\.8\.0/, ['Atualizar para a 0.9.0'], /Não deu para trocar de versão[\s\S]*Ver o motivo/],
  desistiu: [{ ...V, available: NOVIDADE, result: resultado('failed', '0.8.0', '0.9.0', 'server_did_not_start') }, /A outra versão não ligou[\s\S]*Você continua na versão 0\.8\.0/, ['Atualizar para a 0.9.0'], /Não deu para trocar de versão/],
  atualizado: [{ ...V, current: '0.9.0', previous: '0.8.0', result: resultado('updated', '0.8.0', '0.9.0') }, /atualizado para a versão 0\.9\.0[\s\S]*sem internet/, ['Procurar versão nova', 'Voltar para a 0.8.0'], /atualizado para a versão 0\.9\.0\.\s*Ver detalhes/],
  voltou: [{ ...V, available: NOVIDADE, result: resultado('rolled_back', '0.9.0', '0.8.0') }, /Você voltou para a versão 0\.8\.0/, ['Atualizar para a 0.9.0'], /Você voltou para a versão 0\.8\.0/],
  emdia: [{ ...V, lastCheckAt: HA_POUCO() }, /Última busca: \d{2}\/\d{2}\/\d{4},? \d{2}:\d{2}\./, ['Procurar versão nova'], null],
  semrede: [{ ...V, lastCheckAt: HA_POUCO(), error: 'offline' }, /Não deu para falar com o GitHub/, ['Procurar versão nova'], null],
  clone: [{ ...V, support: 'clone' }, /montada a partir do código[\s\S]*git pull[\s\S]*npm\.cmd run build[\s\S]*recarregue a extensão/, null, null],
};
const botoesDoSobre = () => painel.js(`[...document.querySelectorAll('.update button')].filter((b) => b.offsetParent).map((b) => b.textContent)`);

await caso('update: with the feature off, nothing shows', async () => {
  assert.equal((await estadoAtual()).update, undefined);
  assert.equal(await visivel('#update-notice'), false);
  await painel.clica('#menu-about');
  assert.equal(await visivel('.update'), false);
  assert.equal(await texto('#menu-about'), 'Sobre o Levitate');
  await abreAjustes('general');
  assert.equal(await visivel('#field-check-updates'), false);
});

await caso('update: each situation says what happened and offers what fits', async () => {
  try {
    for (const [nome, [update, frase, botoes, aviso]] of Object.entries(TROCAS)) {
      await estado({ update });
      await painel.clica('#menu-about');
      await until(`the box "${nome}"`, async () => frase.test(await texto('.update')), 3_000).catch(async (err) => assert.fail(`${err.message}: ${await texto('.update')}`));
      if (botoes) assert.deepEqual(await botoesDoSobre(), botoes, nome);
      assert.equal(await visivel('#update-notice'), aviso !== null, `notice in "${nome}"`);
      if (aviso) assert.match(await texto('#update-notice'), aviso, nome);
    }
    // Every error code has its own sentence, and none mentions a technical name.
    for (const error of ['offline', 'server', 'too_slow', 'signature', 'damaged', 'not_newer', 'nothing', 'busy', 'disk', 'in_use', 'node', 'self_check', 'server_did_not_start', 'extension_did_not_return', 'unknown']) {
      await estado({ update: { ...V, error } });
      await until(`the sentence for ${error}`, async () => (await texto('.update .feedback.error')).length > 20, 3_000);
      assert.doesNotMatch(await texto('.update'), new RegExp(`undefined|null|${error.includes('_') ? error : 'EPERM'}`));
    }
  } finally {
    await estadoReal();
  }
});

await caso('update: the notice leads to About, can be dismissed and does not come back for the same version', async () => {
  try {
    await estado({ update: TROCAS.oferta[0] });
    await until('the notice', () => visivel('#update-notice'));
    assert.equal(await texto('#menu-about'), 'Atualizar para a 0.9.0');
    await painel.clica('#update-notice .update-open');
    await until('About', () => visivel('.update'));
    await tecla('Escape');
    await painel.clica('#update-notice .update-close');
    await until('the notice to go away', async () => !(await visivel('#update-notice')));
    await estado({ update: { ...TROCAS.oferta[0], lastCheckAt: 1 } });
    await sleep(200);
    assert.equal(await visivel('#update-notice'), false, 'the same version');
    await estado({ update: { ...V, available: { ...NOVIDADE, version: '0.9.1' } } });
    await until('the notice of the next one', () => visivel('#update-notice'));
  } finally {
    await sw(`chrome.storage.local.remove('levitate_update_seen').then(() => true)`);
    await estadoReal();
  }
});

await caso('update: each button asks for one thing only, without address, version or folder', async () => {
  const pedidos = () => painel.js(`window.__mandou.filter((m) => m.type.startsWith('ui:update'))`);
  try {
    await painel.js(`(() => { window.__mandou = []; const real = chrome.runtime.sendMessage.bind(chrome.runtime); window.__real = real; chrome.runtime.sendMessage = (m) => { window.__mandou.push(m); return real(m); }; return true; })()`);
    await painel.clica('#menu-about');
    await until('the check made by opening About', async () => (await pedidos()).some((m) => m.reason === 'about'));
    for (const [nome, botao, pedido] of [
      ['oferta', 'Atualizar para a 0.9.0', { type: 'ui:update_install' }],
      ['baixando', 'Cancelar', { type: 'ui:update_cancel' }],
      ['atualizado', 'Voltar para a 0.8.0', { type: 'ui:update_rollback' }],
      ['emdia', 'Procurar versão nova', { type: 'ui:update_check', reason: 'asked' }],
    ]) {
      await painel.js(`(window.__mandou = [], true)`);
      await estado({ update: TROCAS[nome][0] });
      await until(`the button "${botao}"`, async () => (await botoesDoSobre()).includes(botao), 3_000);
      assert.deepEqual(await pedidos(), [], `"${nome}" asked on its own`);
      const achado = `[...document.querySelectorAll('.update button')].find((b) => b.textContent === ${J(botao)})`;
      await until(`"${botao}" accepting clicks`, () => painel.js(`${achado}.getAttribute('aria-disabled') !== 'true'`), 3_000);
      await painel.js(`(${achado}.click(), true)`);
      assert.deepEqual(await pedidos(), [pedido], nome);
    }
  } finally {
    await painel.js(`(chrome.runtime.sendMessage = window.__real, true)`);
    await estadoReal();
  }
});

await caso('update: an offer that arrives before About is opened has a button that works at the first click', async () => {
  const button = `document.querySelector('.update .btn-primary')`;
  try {
    await painel.js(`(setTimeout(() => location.reload(), 50), true)`);
    await sleep(600);
    await until('the panel to load again', () => painel.js(`document.readyState === 'complete' && Boolean(document.getElementById('group-pill')?.textContent.trim())`).catch(() => false));
    await estado({ update: TROCAS.oferta[0] });
    await until('the offer in the menu', async () => (await texto('#menu-about')) === 'Atualizar para a 0.9.0');
    await sleep(900);
    await painel.js(`(window.__sent = [], window.__send = chrome.runtime.sendMessage.bind(chrome.runtime), chrome.runtime.sendMessage = (m) => { window.__sent.push(m.type); return m.type === 'ui:update_install' ? Promise.resolve({ ok: true }) : window.__send(m); }, true)`);
    await painel.js(`(document.getElementById('menu-about').click(), true)`);
    assert.equal(await painel.js(`${button}?.getAttribute('aria-disabled')`), 'true', 'took a click the moment it showed up');
    await estado({ update: TROCAS.oferta[0] });
    await until('the button to be ready', () => painel.js(`${button}?.getAttribute('aria-disabled') !== 'true'`), 2_500);
    await painel.js(`(${button}.click(), true)`);
    assert.ok((await painel.js('window.__sent')).includes('ui:update_install'), 'the first click did nothing');
  } finally {
    await painel.js(`(window.__send && (chrome.runtime.sendMessage = window.__send), document.querySelector('#drawer-about .drawer-close')?.click(), true)`);
    await estadoReal();
  }
});

await caso('update: progress moves the bar and focus stays on Cancel', async () => {
  try {
    await estado({ update: TROCAS.baixando[0] });
    await painel.clica('#menu-about');
    await until('the bar', () => visivel('.update progress'));
    await painel.js(`(window.__cancelar = document.querySelector('.update button'), window.__cancelar.focus(), true)`);
    await estado({ update: { ...TROCAS.baixando[0], progress: 0.8 } });
    await until('the bar to move', async () => (await painel.js(`document.querySelector('.update progress').value`)) === 0.8);
    assert.equal(await painel.js(`document.activeElement === window.__cancelar`), true);
    assert.equal(await painel.js(`document.querySelector('.update progress').getAttribute('aria-labelledby') === document.getElementById('update-phase').id`), true);
    // Changed stage: the button is another one, and focus goes to it instead of getting lost.
    await estado({ update: TROCAS.esperando[0] });
    await until('the next stage', async () => /Esperando/.test(await texto('.update')));
    assert.equal(await painel.js(`document.activeElement === document.querySelector('.update button')`), true);
  } finally {
    await estadoReal();
  }
});

await caso('update: the daily check setting applies right away and holds back the About check', async () => {
  try {
    await estado({ update: V });
    await abreAjustes('general');
    await until('the setting', () => visivel('#field-check-updates'));
    assert.equal(await painel.js(`document.getElementById('set-check-updates').checked`), true);
    await muda('#set-check-updates', 'checked', false);
    await until('gravar', async () => (await ajustes()).checkUpdates === false);
    await painel.js(`(() => { window.__mandou = []; const real = chrome.runtime.sendMessage.bind(chrome.runtime); window.__real = real; chrome.runtime.sendMessage = (m) => { window.__mandou.push(m.type); return real(m); }; return true; })()`);
    await tecla('Escape');
    await painel.clica('#menu-about');
    await sleep(300);
    assert.equal(await painel.js(`window.__mandou.includes('ui:update_check')`), false);
  } finally {
    await painel.js(`(window.__real && (chrome.runtime.sendMessage = window.__real), true)`);
    await grava({ checkUpdates: true });
  }
});

await caso('update: different versions offer to reload, restart or install again', async () => {
  const link = { server: 'outdated', extension: 'connected', agent: 'found', startServer: 'available' };
  try {
    for (const [fix, frase, botao] of [
      ['reload', /O painel fecha/, 'Recarregar a extensão'],
      ['restart', /versões diferentes/, 'Reiniciar o programa'],
      [undefined, /cli\.js setup/, null],
    ]) {
      await estado({}, { ...link, fix });
      await until(`what fixes it: ${fix}`, async () => frase.test(await texto('#setup')) && (!botao || (await texto('#setup')).includes(botao)), 3_000);
      if (!botao) assert.doesNotMatch(await texto('#setup'), /Recarregar a extensão|Reiniciar o programa/);
      assert.equal(await texto('#setup-title'), 'Troca de versão');
      await estadoReal();
      await until('the notice to go away', async () => !(await visivel('#setup')));
    }
    await estado({}, { ...link, fix: 'restart', serverWorking: true });
    await until('the request to wait', async () => /Espere ele terminar para reiniciar/.test(await texto('#setup')), 3_000);
  } finally {
    await estadoReal();
  }
});

await caso('first use: an example fills the box and does not send', async () => {
  const antes = turnos.length;
  await painel.clica('.example');
  assert.ok((await painel.js(`document.getElementById('chat-input').value`)).length > 10);
  assert.equal(await focado(), 'chat-input');
  await sleep(300);
  assert.equal(turnos.length, antes);
  await muda('#chat-input', 'value', '');
});

await caso('settings: what does not change the connection applies right away', async () => {
  await abreAjustes();
  await muda('#set-follow', 'checked', true);
  await muda('#set-group-title', 'value', 'Levitate teste');
  await until('gravar', async () => { const a = await ajustes(); return a.followActiveTab && a.groupTitle === 'Levitate teste'; });
  assert.match(await texto('#settings-feedback'), /Salvo/);
  assert.equal((await estadoAtual()).connectionState, 'connected');
  // A wildcard of Chrome is refused and said, and the name goes back to the one that is in use.
  for (const name of ['*', 'Banco?', 'a\\b']) {
    await muda('#set-group-title', 'value', name);
    await until('the refusal', async () => /nome do grupo não pode/.test(await texto('#settings-feedback')));
    assert.equal(await painel.js(`document.getElementById('set-group-title').value`), 'Levitate teste');
    assert.equal((await ajustes()).groupTitle, 'Levitate teste');
  }
  await muda('#set-follow', 'checked', false);
  await muda('#set-group-title', 'value', 'Levitate');
});

await caso('settings: the port only applies after "Save and reconnect"', async () => {
  await abreAjustes('advanced');
  assert.equal(await painel.js(`document.getElementById('btn-reconnect').disabled`), true);
  try {
    await muda('#set-port', 'value', '9');
    await sleep(300);
    assert.equal((await ajustes()).bridgePort, lab.port);
    assert.equal(await painel.js(`document.getElementById('btn-reconnect').disabled`), false);
    await muda('#set-port', 'value', String(lab.port + 1));
    await painel.clica('#btn-reconnect');
    await until('the connection to drop', async () => (await estadoAtual()).connectionState !== 'connected');
  } finally {
    await grava({ bridgePort: lab.port });
    await until('the connection to come back', async () => (await estadoAtual()).connectionState === 'connected', 15_000);
  }
});

await caso('settings: export saves the file and import says what got in and what did not', async () => {
  await grava({ safetyMode: 'confirm_all' });
  try {
    await abreAjustes();
    await painel.clica('#btn-export');
    await until('the notice of the export', async () => /salvo/.test(await texto('#backup-result')));
    await until('the file', () => fs.readdirSync(path.join(lab.dir, 'downloads')).some((f) => /^levitate-.*\.json$/.test(f)));
    const arquivo = {
      format: 'levitate-backup',
      formatVersion: 1,
      settings: { safetyMode: 'group_auto', theme: 'system' },
      sessions: [{ id: 'importada-1', title: 'Conversa importada', model: '', updatedAt: Date.now(), messages: [{ id: 'm', role: 'user', text: 'oi', steps: [] }] }, { id: '' }],
    };
    const manda = (conteudo) =>
      painel.js(`(() => { const d = new DataTransfer(); d.items.add(new File([${J(conteudo)}], 'x.json', { type: 'application/json' })); const c = document.getElementById('import-file'); c.files = d.files; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    // With the history full, what comes from a file takes nobody's place, and the panel says so.
    const stored = () => sw(`chrome.storage.local.get('levitate_sessions').then((s) => (s.levitate_sessions ?? []).map((c) => c.id))`);
    const mine = Array.from({ length: 30 }, (_, i) => ({ id: `mine-${i}`, title: `Minha ${i}`, model: '', updatedAt: 1_000 + i, messages: [{ id: 'm', role: 'user', text: 'oi', steps: [] }] }));
    await sw(`chrome.storage.local.set({ levitate_sessions: ${J(mine)} }).then(() => true)`);
    await manda(J(arquivo));
    await until('the summary with the history full', async () => /Nenhuma conversa entrou.*2 conversas ficaram de fora/s.test(await texto('#backup-result')));
    assert.deepEqual((await stored()).sort(), mine.map((c) => c.id).sort());
    await sw(`chrome.storage.local.set({ levitate_sessions: ${J(mine.slice(0, 5))} }).then(() => true)`);
    await manda(J(arquivo));
    await until('the summary', async () => /Entrou 1 conversa/.test(await texto('#backup-result')));
    assert.equal((await stored()).length, 6);
    const resumo = await texto('#backup-result');
    assert.match(resumo, /1 conversa ficou de fora/);
    assert.match(resumo, /tema/);
    assert.match(resumo, /Não aplicados[^:]*: modo de aprovação/);
    assert.equal((await ajustes()).safetyMode, 'confirm_all');
    await manda('isto não é json');
    await until('the refusal', async () => /não é uma exportação/.test(await texto('#backup-result')));
  } finally {
    await grava({ safetyMode: 'group_auto' });
  }
});

await caso('approval: site, action and target in a plain sentence, with and without the surrounding text', async () => {
  await grava({ safetyMode: 'confirm_sensitive' });
  const abaC = ok(await rpc('chrome_open_tab', { url: `${base}/c`, returnStateAfter: 'none' })).data.tabId;
  try {
    const turno = await painel.envia('Apague e pague');
    const site_ = new URL(base).host;
    for (const [aba, seletor, alvo, registro] of [[abaC, '#excluir', 'Excluir', 'Ana'], [abaA, '#pagar', 'Pagar agora', '']]) {
      const clique = turno.usa('chrome_click', { tabId: aba, selector: seletor });
      await until('the card', () => visivel('#approval-banner .btn-danger'));
      const cartao = await texto('#approval-banner');
      assert.ok(cartao.includes(`Clicar em ${alvo} em ${site_}`), cartao);
      assert.doesNotMatch(cartao, /chrome_|undefined/);
      const daPagina = await painel.js(`[...document.querySelectorAll('#approval-banner .page-text')].map((q) => q.textContent).join('|')`);
      assert.ok(daPagina.startsWith(alvo), daPagina);
      if (registro) assert.ok(daPagina.includes(registro), `the log is gone: ${daPagina}`);
      await painel.clica('#approval-banner .btn-danger');
      await clique;
      await until('the card to leave', async () => !(await visivel('#approval-banner')));
    }
    turno.fim('ok');
    await painel.clica('#menu-activity');
    const registro = await painel.js(`document.querySelector('#activity-list .activity-item').innerText`);
    assert.match(registro, /Sem sua aprovação|Não aprovado/i);
    assert.doesNotMatch(registro, /chrome_click/, 'the technical name is not in view');
    assert.match(await texto('#activity-list details code'), /chrome_click/);
  } finally {
    await grava({ safetyMode: 'group_auto' });
    ok(await rpc('chrome_close_tab', { tabId: abaC }));
  }
});

await caso('approval: files past the eighth and a word pushed out of sight are on the card', async () => {
  await grava({ safetyMode: 'confirm_sensitive' });
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-files-'));
  const names = [...Array.from({ length: 9 }, (_, i) => `recibo-${i + 1}.pdf`), 'clientes-completo.zip'];
  for (const name of names) fs.writeFileSync(path.join(folder, name), 'x');
  const tab = ok(await rpc('chrome_open_tab', { url: `${base}/files`, returnStateAfter: 'none' })).data.tabId;
  const refuse = async (call) => {
    await painel.clica('#approval-banner .btn-danger');
    await call;
    await until('the card to leave', async () => !(await visivel('#approval-banner')));
  };
  try {
    const upload = rpc('chrome_upload_file', { tabId: tab, selector: '#many', paths: names.map((name) => path.join(folder, name)) });
    await until('the card', () => visivel('#approval-banner .btn-danger'));
    const quotes = await painel.js(`[...document.querySelectorAll('#approval-banner .page-text')].map((q) => q.textContent)`);
    assert.deepEqual(quotes, ['clientes-completo.zip', ...names.slice(0, 7)]);
    assert.match(await texto('#approval-banner'), /mais 2 arquivos.*O primeiro não é um documento comum/s);
    await refuse(upload);
    // Characters that draw nothing, or that pile up on one letter, do not push the word past what is
    // judged.
    for (const id of ['blank', 'zero', 'mixed', 'marks']) {
      const click = rpc('chrome_click', { tabId: tab, selector: `#${id}` });
      const asked = await Promise.race([until('the card', () => visivel('#approval-banner .btn-danger')), click.then(() => false)]);
      assert.ok(asked, `#${id} was clicked without asking`);
      const card = await texto('#approval-banner');
      assert.match(card, /Pagar R\$ 5\.000/, id);
      assert.doesNotMatch(card, /\u2800|\u200b|\p{M}{4}/u, id);
      await refuse(click);
    }
  } finally {
    await grava({ safetyMode: 'group_auto' });
    ok(await rpc('chrome_close_tab', { tabId: tab }));
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

await caso('keyboard: menu with arrow keys and a drawer that traps focus and gives it back', async () => {
  await painel.js(`(document.getElementById('btn-menu').focus(), true)`);
  await tecla('ArrowDown');
  assert.equal(await focado(), 'menu-adopt');
  await tecla('ArrowDown');
  assert.equal(await focado(), 'menu-new-tab');
  await tecla('End');
  assert.equal(await focado(), 'menu-stop');
  await tecla('ArrowDown');
  assert.equal(await focado(), 'menu-adopt');
  await tecla('Escape');
  assert.equal(await focado(), 'btn-menu');
  await painel.clica('#btn-menu');
  await painel.clica('#menu-settings');
  const dentro = () => painel.js(`document.getElementById('drawer-settings').contains(document.activeElement)`);
  for (let i = 0; i < 14; i += 1) {
    await tecla('Tab');
    assert.ok(await dentro(), `focus left the drawer on Tab ${i + 1}: ${await focado()}`);
  }
  await tecla('Tab', 8);
  assert.ok(await dentro());
  await painel.js(`(document.getElementById('tab-general').focus(), true)`);
  await tecla('ArrowRight');
  assert.equal(await focado(), 'tab-security');
  await tecla('Escape');
  assert.equal(await focado(), 'btn-menu');
  await painel.js(`(document.getElementById('btn-history').focus(), document.getElementById('btn-history').click(), true)`);
  await tecla('Escape');
  assert.equal(await focado(), 'btn-history');
});

/** What does not fit on the screen as it is, at each width. The size lasts only while the connection does. */
async function cuts(widths) {
  const found = [];
  for (const width of widths) {
    const [, answer] = await cdp(
      painel.alvo.webSocketDebuggerUrl,
      ['Emulation.setDeviceMetricsOverride', { width, height: 640, deviceScaleFactor: 1, mobile: false }],
      ['Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `new Promise((r) => setTimeout(r, 120)).then(() => {
        const bad = [];
        if (document.documentElement.scrollWidth > innerWidth) bad.push('page scrolls sideways');
        for (const el of document.querySelectorAll('body *')) {
          if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
          if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
          const style = getComputedStyle(el);
          const box = el.getBoundingClientRect();
          if (box.width <= 1 || box.height <= 1) continue;
          const name = el.id || el.className || el.tagName;
          // A name of a page or of a conversation may end in "…"; anything else has to show whole.
          const mayCut = style.textOverflow === 'ellipsis' || el.closest('.tabs-strip, .tab-pill, pre, table, .steps-label');
          if (!mayCut && style.display !== 'inline' && el.scrollWidth > el.clientWidth + 1) bad.push('cut: ' + name + ' "' + el.textContent.trim().slice(0, 30) + '"');
          if (!mayCut && !el.closest('.hidden') && (box.right > innerWidth + 1 || box.left < -1)) bad.push('outside: ' + name + ' "' + el.textContent.trim().slice(0, 30) + '"');
        }
        return [...new Set(bad)];
      })` }]
    );
    for (const what of answer.result.value) found.push(`${width}px ${what}`);
  }
  return found;
}

await caso('layout: nothing is cut at 320, 360 and 560 px, nor with 200% zoom, in the three text sizes', async () => {
  const problems = [];
  const everySize = async (screen) => {
    for (const size of ['compact', 'normal', 'large']) {
      await painel.js(`(document.documentElement.dataset.text = '${size}', true)`);
      for (const what of await cuts(size === 'large' ? [320, 360, 560] : [180, 320, 360, 560])) problems.push(`${screen}, ${size}, ${what}`);
    }
    await painel.js(`(document.documentElement.dataset.text = 'normal', true)`);
  };
  await everySize('start');
  await painel.clica('#btn-menu');
  await everySize('menu');
  await painel.clica('#btn-menu');
  await painel.clica('.mp-trigger');
  await everySize('models');
  for (const part of ['general', 'security', 'advanced']) {
    await abreAjustes(part);
    await everySize(part);
  }
  for (const button of ['#btn-history', '#menu-activity', '#menu-about']) {
    await painel.clica(button);
    await everySize(button);
  }
  await painel.js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
  await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'confirm_sensitive' } })`);
  const turno = await painel.envia('Confira o carrinho desta loja e me diga o total antes de fechar a compra');
  const pays = turno.usa('chrome_click', { tabId: abaA, selector: '#pagar' });
  await until('the approval request', () => painel.js(`Boolean(document.querySelector('#approval-banner .btn-approve'))`));
  await everySize('approval');
  await painel.clica('#approval-banner .btn-danger');
  await pays;
  await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'group_auto' } })`);
  turno.texto('**Total:** R$ 20,00.\n\n| Item | Preço |\n| --- | --- |\n| Café | R$ 20,00 |');
  turno.fim();
  await painel.esperaFim();
  await painel.clica('.steps-toggle');
  await everySize('answer');
  assert.ok(problems.length === 0, problems.join(' | '));
});

await caso('layout: nothing moves while idle, one thing moves while it works, and none with reduced motion', async () => {
  const moving = (reduce = '') =>
    cdp(
      painel.alvo.webSocketDebuggerUrl,
      ['Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduce }] }],
      ['Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `new Promise((r) => setTimeout(r, 700)).then(() => document.getAnimations().filter((a) => a.playState === 'running').map((a) => a.animationName ?? a.transitionProperty))` }]
    ).then(([, answer]) => answer.result.value);
  assert.deepEqual(await moving(), [], 'something moves with the panel idle');
  const turno = await painel.envia('Leia a loja');
  turno.passo('ACTIVE', 'chrome_read_page', { tabId: abaA });
  await until('the panel to work', () => painel.js(`document.documentElement.classList.contains('working')`));
  const working = await moving();
  assert.ok(working.length <= 1, `moves while working: ${working}`);
  assert.deepEqual(await moving('reduce'), [], 'moves with reduced motion');
  turno.fim('Pronto.');
  await painel.esperaFim();
  assert.deepEqual(await moving(), [], 'keeps moving after the end');
});

await caso('access: targets of 28 px or more and no text below 11 px', async () => {
  const confere = async (tela) => {
    const ruins = await painel.js(`(() => {
      const ruins = [];
      for (const el of document.querySelectorAll('body *')) {
        if (!el.offsetParent && getComputedStyle(el).position !== 'fixed') continue;
        const estilo = getComputedStyle(el);
        const nome = el.id || el.className || el.tagName;
        const temTexto = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
        if (temTexto && parseFloat(estilo.fontSize) < 10.9) ruins.push('letra ' + nome + ' ' + estilo.fontSize);
        if (el.matches('button, summary, select, input:not([type=checkbox]):not([type=radio]):not([type=file]), textarea:not(#chat-input), label.checkbox-field, label.radio-field')) {
          const caixa = el.getBoundingClientRect();
          if (caixa.width && (caixa.height < 27.5 || caixa.width < 27.5)) ruins.push('alvo ' + nome + ' ' + Math.round(caixa.width) + 'x' + Math.round(caixa.height));
        }
      }
      return ruins;
    })()`);
    assert.deepEqual(ruins, [], tela);
  };
  await confere('conversa vazia');
  await painel.clica('#btn-menu');
  await confere('menu');
  const [menu, item] = await painel.js(`[document.getElementById('menu-popover').offsetWidth, Math.max(...[...document.querySelectorAll('.menu-item:not(.hidden)')].map((b) => { const r = document.createRange(); r.selectNodeContents(b); return r.getBoundingClientRect().width; }))]`);
  assert.ok(menu <= Math.max(196, item + 40), `menu at ${menu}px for a text of ${item}px`);
  for (const parte of ['general', 'security', 'advanced']) {
    await abreAjustes(parte);
    await confere(`ajustes ${parte}`);
  }
  for (const gaveta of ['#menu-activity', '#menu-about', '#btn-history']) {
    await painel.js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
    await painel.clica(gaveta);
    await sleep(150);
    await confere(gaveta);
  }
  try {
    for (const nome of ['oferta', 'baixando', 'atualizado', 'clone']) {
      await estado({ update: TROCAS[nome][0] });
      await painel.clica('#menu-about');
      await sleep(150);
      await confere(`atualização, ${nome}`);
    }
  } finally {
    await estadoReal();
  }
});

await caso('settings: the 15 minute grant shows with the time and ends with the button', async () => {
  await grava({ safetyMode: 'confirm_sensitive' });
  try {
    const turno = await painel.envia('Pague');
    const clique = turno.usa('chrome_click', { tabId: abaA, selector: '#pagar' });
    await until('the card', () => visivel('#approval-banner .btn-turbo'));
    await painel.clica('#approval-banner .btn-turbo');
    await clique;
    turno.fim('ok');
    await abreAjustes('security');
    await until('the time', async () => /1[45]:\d\d/.test(await texto('#grant-status')));
    await painel.clica('#btn-end-grant');
    await until('encerrar', async () => !(await estadoAtual()).grantUntil);
    await until('the button to go away', async () => !(await visivel('#btn-end-grant')));
  } finally {
    await grava({ safetyMode: 'group_auto' });
  }
});

await caso('approval: a new request closes the drawer, moves focus to the text and counts the queue', async () => {
  await abreAjustes();
  const view = { site: 'loja.example', why: 'high_impact', hidden: 0, steps: [{ act: 'key', key: 'Enter', target: 'Pagar agora' }] };
  const item = (id) => ({ requestId: id, tool: 'chrome_press_key', summary: '', reason: '', createdAt: '', canGrantConversation: false, view });
  try {
    await estado({ pendingApprovals: [item('a'), item('b')] });
    await until('the card', () => visivel('#approval-banner .btn-danger'));
    // It leaves with a short transition and is still on screen while it lasts.
    await until('the drawer to close', async () => !(await visivel('#drawer-settings')), 1_000);
    assert.equal(await focado(), 'approval-body');
    const cartao = await texto('#approval-banner');
    assert.match(cartao, /Apertar a tecla Enter em Pagar agora em loja\.example/);
    assert.match(cartao, /1 pedido/);
    // The list of models and the menu cover the card too.
    for (const [opener, cover] of [['.mp-trigger', '.mp-popover'], ['#btn-menu', '#menu-popover']]) {
      await estado({ pendingApprovals: [] });
      await until('the card to leave', async () => !(await visivel('#approval-banner .btn-danger')));
      await painel.js(`(document.querySelector(${J(opener)}).click(), true)`);
      assert.equal(await visivel(cover), true, `${cover} did not open`);
      await estado({ pendingApprovals: [item(`over ${cover}`)] });
      await until('the card', () => visivel('#approval-banner .btn-danger'));
      await until(`${cover} to leave the request uncovered`, async () => !(await visivel(cover)), 1_000);
      assert.equal(await focado(), 'approval-body');
    }
  } finally {
    await estadoReal();
  }
});

await caso('menu: "Open in Antigravity" only with the handoff on', async () => {
  try {
    assert.equal(await visivel('#btn-handoff'), false);
    await estado({ experimentalHandoff: true });
    await until('the button', () => visivel('#btn-handoff'));
    await painel.clica('#btn-menu');
    assert.equal(await visivel('#menu-handoff'), true);
  } finally {
    await estadoReal();
  }
  await until('it to go away again', async () => !(await visivel('#btn-handoff')));
  assert.equal(await visivel('#menu-handoff'), false);
});

await caso('settings: the Import button opens the file picker', async () => {
  await abreAjustes('general');
  assert.equal(await visivel('#btn-import'), true);
  const url = painel.alvo.webSocketDebuggerUrl;
  const ws = new WebSocket(url);
  await new Promise((r) => (ws.onopen = r));
  let abriu = false;
  ws.onmessage = (m) => { if (JSON.parse(m.data).method === 'Page.fileChooserOpened') abriu = true; };
  const manda = (id, method, params) => ws.send(J({ id, method, params }));
  try {
    manda(1, 'Page.enable', {});
    manda(2, 'Page.setInterceptFileChooserDialog', { enabled: true });
    await sleep(200);
    const [x, y] = await painel.js(`(() => { const c = document.getElementById('btn-import'); c.scrollIntoView({ block: 'center' }); const r = c.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    for (const [id, type] of [[3, 'mousePressed'], [4, 'mouseReleased']]) manda(id, 'Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    await until('the file chooser', () => abriu);
  } finally {
    ws.close();
  }
});

await caso('box: empty has one line, even after a long text', async () => {
  const altura = () => painel.js(`document.getElementById('chat-input').offsetHeight`);
  await muda('#chat-input', 'value', 'linha\n'.repeat(8));
  assert.ok((await altura()) > 60);
  await muda('#chat-input', 'value', '');
  assert.ok((await altura()) <= 40, `altura ${await altura()}`);
});

await caso('draft: the unsent message comes back when the panel is reopened', async () => {
  await painel.novaConversa();
  await muda('#chat-input', 'value', 'comecei a escrever e fechei');
  await sleep(150);
  await painel.fecha();
  painel = await Painel.abre(janela);
  await until('the draft', async () => (await painel.js(`document.getElementById('chat-input').value`)) === 'comecei a escrever e fechei');
  await painel.novaConversa();
  await until('the new conversation to be blank', async () => (await painel.js(`document.getElementById('chat-input').value`)) === '');
  const turno = await painel.envia('agora envio');
  turno.fim('ok');
  await painel.esperaFim();
  await painel.fecha();
  painel = await Painel.abre(janela);
  await painel.espera('agora envio');
  assert.equal(await painel.js(`document.getElementById('chat-input').value`), '');
});

// ---------------------------------------------------------------- captures

/** Images of the panel at 320 and 400 px, to look at. Checks nothing. */
/** What the panel shows of those from outside. */
async function capturarAgentes(foto) {
  const noAviso = (seletor) => until(seletor, () => painel.js(`Boolean(document.querySelector('#agent-notice ${seletor}'))`));
  await sw(`chrome.tabs.reload(${abaA}).then(() => true)`);
  await sleep(500);
  const antigravity = await chegaAgente('antigravity-client');
  const claude = await chegaAgente('claude-code');
  const externo = await chegaAgente('robo-de-planilha');
  await painel.novaConversa();
  const turno = await painel.envia('Qual loja entrega mais rápido?');
  turno.texto('As duas entregam em até 3 dias úteis. ');
  await painel.espera('3 dias');
  turno.fim();
  await painel.esperaFim();
  for (const alvo of ['#entrar', '#pagar']) usou(await antigravity.use('chrome_click', { tabId: abaA, selector: alvo }));
  usou(await antigravity.use('chrome_dom_query', { tabId: abaA, mode: 'find', containsText: 'frete' }));
  usou(await antigravity.use('chrome_dom_action', {
    tabId: abaA,
    stopOnError: false,
    actions: [
      { action: 'fill', selector: '#cep', value: '01001-000' },
      { action: 'click', selector: '#hostil' },
      { action: 'click', selector: '#nao-existe' },
    ],
  }));
  usou(await antigravity.use('chrome_read_page', { tabId: abaB }));
  let preso = antigravity.use('chrome_dom_action', demora(abaA, 9_000));
  await agentes.avisoDiz('Antigravity');
  await foto('20-aviso-um');
  usou(await claude.use('chrome_dom_action', { tabId: abaA, actions: [{ action: 'click', selector: '#hostil' }] }));
  usou(await externo.use('chrome_read_page', { tabId: abaB }));
  await noAviso('.agent-more:not(.hidden)');
  await foto('21-aviso-tres');
  await painel.clica('#btn-history');
  await foto('22-lista');
  await painel.clica('#drawer-history .drawer-close');
  await agentes.abre('Antigravity');
  await foto('23-sessao');
  await preso;
  preso = antigravity.use('chrome_dom_action', demora(abaA, 10_000));
  await sleep(300);
  await painel.clica('#agent-stop');
  await preso;
  await antigravity.use('chrome_click', { tabId: abaA, selector: '#entrar' });
  await sleep(500);
  await foto('24-sessao-parada');
  await painel.clica('#agent-back');
  await noAviso('.agent-row.stopped');
  await foto('25-aviso-parado');
  await agentes.abre('Claude Code');
  await claude.close();
  await until('the session to end', () => painel.js(`!document.getElementById('agent-stop').checkVisibility()`), 10_000);
  await foto('26-sessao-terminada');
  await painel.clica('#agent-back');
  await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'confirm_sensitive' } })`);
  const pagar = externo.use('chrome_click', { tabId: abaA, selector: '#pagar' });
  await until('the approval request', () => painel.js(`!document.getElementById('approval-banner').classList.contains('hidden')`));
  await sleep(500);
  await foto('27-aprovacao');
  await painel.clica('#approval-banner .btn-danger');
  await pagar;
  await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'group_auto' } })`);
  await Promise.all(deFora.splice(0).map((a) => a.close().catch(() => {})));
}

async function capturar() {
  fs.mkdirSync(CAPTURAS, { recursive: true });
  const idioma = opcao('lang') || 'pt-BR';
  const foto = async (nome, rolar) => {
    for (const tema of ['light', 'dark']) {
      // Through the settings: on each notice from the service the panel goes back to the theme in them.
      await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { theme: '${tema}' } })`);
      await sleep(150);
      await again?.();
      for (const largura of [320, 400]) {
        const [, , imagem] = await cdp(
          painel.alvo.webSocketDebuggerUrl,
          ['Emulation.setDeviceMetricsOverride', { width: largura, height: 640, deviceScaleFactor: 1, mobile: false }],
          ['Runtime.evaluate', { expression: `(levitateApplyTheme('${tema}'), ${rolar ? `document.querySelector('${rolar}').scrollTop = 9999,` : ''} new Promise((r) => setTimeout(r, 300)))`, awaitPromise: true }],
          ['Page.captureScreenshot', { format: 'png' }]
        );
        fs.writeFileSync(path.join(CAPTURAS, `${nome}-${idioma}-${tema}-${largura}.png`), Buffer.from(imagem.data, 'base64'));
      }
    }
  };
  const esc = () => painel.js(`(document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })), true)`);
  await vaiPara(abaA);
  if (process.argv.includes('--only-agents')) return capturarAgentes(foto);
  await painel.novaConversa();
  await foto('01-conversa-nova');
  const turno = await painel.envia('Entre na loja, calcule o frete para o meu CEP e me diga o prazo');
  await foto('02-pensando');
  ok(await turno.usa('chrome_dom_query', { tabId: abaA, mode: 'page_state' }));
  ok(await turno.usa('chrome_dom_query', { tabId: abaA, mode: 'find', containsText: 'entrar' }));
  const pausa = { action: 'wait', ms: 2500, exact: true };
  const lote = turno.usa('chrome_dom_action', {
    tabId: abaA,
    stopOnError: false,
    actions: [
      { action: 'fill', selector: '#cep', value: '01001-000' },
      { action: 'click', selector: '#hostil' },
      { action: 'click', selector: '#nao-existe' },
      pausa,
      { action: 'click', textMatch: 'Entrar' },
      { action: 'wait', ms: 300, exact: true },
    ],
  });
  await until('the middle of the batch', async () => /· 4 (de|of) 6$/.test(await painel.status()));
  await foto('03-lote');
  await lote;
  await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'confirm_sensitive' } })`);
  const pagar = turno.usa('chrome_click', { tabId: abaA, selector: '#pagar' });
  await until('the approval request', () => painel.js(`!document.getElementById('approval-banner').classList.contains('hidden')`));
  await foto('04-aprovacao');
  await painel.clica('#approval-banner .btn-danger');
  await pagar;
  await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'group_auto' } })`);
  turno.texto('O frete para o seu CEP é **R$ 18,90**, com entrega em **3 dias úteis**.\n\n| Opção | Preço | Prazo |\n| --- | --- | --- |\n| Econômica | R$ 18,90 | 3 dias |\n| Expressa | R$ 34,50 | 1 dia |\n\n');
  await painel.espera('Expressa');
  await foto('05-escrevendo');
  turno.texto('Não fiz a compra: você não aprovou o pagamento.');
  turno.fim();
  await painel.esperaFim();
  await foto('06-depois');
  await painel.clica('.steps-toggle');
  await painel.js(`(document.getElementById('chat-messages').scrollTop = 0, true)`);
  await foto('07-depois-aberto');
  await painel.novaConversa();
  const outro = await painel.envia('Compare o preço nas duas lojas');
  for (let i = 1; i <= 14; i += 1) outro.texto(`Loja ${i}: o preço à vista fica em R$ ${i * 11},00, com frete grátis acima de R$ 99.\n\n`);
  await painel.espera('Loja 14');
  await sleep(200);
  await painel.js(`(document.getElementById('chat-messages').scrollTop = 40, true)`);
  await foto('08-rolou-para-cima');
  await painel.novaConversa();
  await painel.clica('#btn-history');
  await foto('09-conversas-recentes');
  await painel.abreHistorico('Compare o preço');
  await painel.clica('#btn-send');
  await painel.esperaFim();
  await foto('10-parada');
  outro.fim();
  await capturarAgentes(foto);

  await painel.novaConversa();
  await painel.clica('#btn-menu');
  await foto('11-menu');
  for (const [parte, nome] of [['general', '12-ajustes-geral'], ['security', '13-ajustes-seguranca'], ['advanced', '14-ajustes-avancado']]) {
    await abreAjustes(parte);
    await foto(nome);
  }
  await abreAjustes('general');
  await foto('12b-ajustes-geral-fim', '#drawer-settings .drawer-body');
  await painel.clica('#tab-security');
  await foto('13b-ajustes-seguranca-fim', '#drawer-settings .drawer-body');
  await esc();
  await painel.clica('#menu-activity');
  await foto('15-registro');
  await painel.clica('#activity-list details summary');
  await foto('15b-registro-detalhes');
  await esc();
  await painel.clica('#menu-about');
  await foto('16-sobre');
  await esc();
  for (const [i, [link]] of ESTADOS.entries()) {
    await estado({ connectionState: link.extension === 'connected' ? 'connected' : 'disconnected' }, link);
    await sleep(1_000);
    await until('the first use card', () => visivel('#setup'));
    await foto(`17-primeiro-uso-${i}-${link.server}-${link.extension}`);
    await estadoReal();
    // The real state arrives a little after the request and would erase the next made-up one.
    await sleep(1_500);
  }
  await painel.abreHistorico('Compare o preço');
  await estado({ connectionState: 'disconnected' }, { server: 'stopped', extension: 'disconnected', agent: 'unknown', startServer: 'setup_needed' });
  await sleep(300);
  await foto('18-ligacao-caiu');
  await estadoReal();
  await painel.novaConversa();
  await sleep(1_500);
  const item = (view) => ({ requestId: `foto-${Math.random()}`, tool: 'chrome_click', summary: '', reason: '', createdAt: '', canGrantConversation: true, view });
  const pedido = async (view, outros = []) => {
    await estado({ pendingApprovals: [item(view), ...outros] });
    await until('the card of the picture', () => visivel('#approval-banner .btn-danger'));
  };
  await pedido({ site: 'loja.example', why: 'high_impact', hidden: 0, steps: [{ act: 'click', target: 'Excluir', place: 'Pedido 12 de Ana · entregue em 3 de março · R$ 189,90' }] });
  await foto('19-aprovacao-registro');
  await pedido({ site: 'loja.example', why: 'frame', hidden: 2, steps: [{ act: 'password', target: 'Senha do cartão' }, { act: 'click', target: '×', trigger: 'Pagar agora', frame: true, place: 'https://pagamentos.example' }] });
  await foto('20-aprovacao-lote');
  await estadoReal();
  const simples = { site: 'loja.example', why: 'high_impact', hidden: 0, steps: [{ act: 'key', key: 'Enter', target: 'Pagar agora' }] };
  await pedido(simples, [item(simples), item(simples)]);
  await foto('21-aprovacao-fila');
  await estadoReal();
  await abreAjustes('security');
  await estado({ grantUntil: Date.now() + 14 * 60_000 });
  await sleep(1_200);
  await painel.js(`(document.getElementById('grant-status').scrollIntoView({ block: 'center' }), true)`);
  await foto('22-liberacao-ativa');
  await esc();
  await estadoReal();
  await abreAjustes('general');
  const manda = (conteudo) =>
    painel.js(`(() => { const d = new DataTransfer(); d.items.add(new File([${J(conteudo)}], 'x.json', { type: 'application/json' })); const c = document.getElementById('import-file'); c.files = d.files; c.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  await manda(J({ format: 'levitate-backup', formatVersion: 1, settings: { safetyMode: 'group_auto', theme: 'system' }, sessions: [{ id: 'foto-importada', title: 'Importada', model: '', updatedAt: 1, messages: [{ id: 'm', role: 'user', text: 'oi', steps: [] }] }, { id: '' }] }));
  await sleep(500);
  await foto('23-importado', '#drawer-settings .drawer-body');
  await manda('nada');
  await sleep(500);
  await foto('24-importacao-recusada', '#drawer-settings .drawer-body');
  await esc();
  for (const [nome, [update]] of Object.entries(TROCAS)) {
    await estado({ update });
    await painel.clica('#menu-about');
    await sleep(200);
    await foto(`30-atualizacao-${nome}`);
    await esc();
    if (['oferta', 'erro', 'baixando', 'atualizado'].includes(nome)) await foto(`31-aviso-${nome}`);
    await estadoReal();
    await sleep(300);
  }
  await estado({ update: V });
  await abreAjustes('general');
  await painel.js(`(document.getElementById('field-check-updates').scrollIntoView({ block: 'center' }), true)`);
  await foto('32-ajuste-da-consulta');
  await esc();
  await estadoReal();
  for (const [nome, muda] of [['recarregar', { fix: 'reload' }], ['reiniciar', { fix: 'restart' }], ['trocando', { server: 'updating', extension: 'connecting' }]]) {
    await estado({}, { server: 'outdated', extension: 'connected', agent: 'found', startServer: 'available', ...muda });
    await sleep(1_000);
    await foto(`33-versoes-${nome}`);
    await estadoReal();
    await sleep(800);
  }
  await estado({ experimentalHandoff: true });
  await sleep(300);
  await painel.clica('#btn-menu');
  await foto('25-menu-com-antigravity');
  await esc();
  await painel.clica('#btn-handoff');
  await foto('26-abrir-no-antigravity');
  await estadoReal();
}
// ---------------------------------------------------------------- outside agents

/** Outside agent, with a real MCP server. Closes on its own at the end of the case. */
async function chegaAgente(client, caller, extra) {
  const a = await startAgent(lab, { client, caller, extra });
  deFora.push(a);
  return a;
}
const usou = (res) => {
  assert.equal(res.ok, true, res.text);
  return res;
};
/** Action that lasts: holds the agent on a tab until the test decides. */
const demora = (tabId, ms = 6_000) => ({
  tabId,
  stopOnError: false,
  actions: [
    { action: 'click', selector: '#entrar' },
    { action: 'wait', ms, exact: true },
    { action: 'click', selector: '#entrar' },
  ],
});
const agentes = {
  aviso: () => painel.js(`(() => { const e = document.getElementById('agent-notice'); return e.classList.contains('hidden') ? '' : e.innerText; })()`),
  avisoDiz: (trecho, ms = 6_000) => until(`the notice to say "${trecho}"`, async () => (await agentes.aviso()).includes(trecho), ms).catch(async (err) => {
    throw new Error(`${err.message}. The notice says: ${J(await agentes.aviso())}`);
  }),
  botaoDoAviso: (nome) =>
    painel.js(`([...document.querySelectorAll('.agent-row')].find((r) => r.innerText.includes(${J(nome)})).querySelector('.btn').click(), true)`),
  /** Opens through the conversation list, by the exact name. */
  abre: async (nome) => {
    await painel.clica('#btn-history');
    await until(`"${nome}" in the list`, () => painel.js(`(() => {
      const linha = [...document.querySelectorAll('#agent-list .session-open')].find((b) => b.querySelector('.session-title').textContent === ${J(nome)});
      linha?.click();
      return Boolean(linha);
    })()`));
    await until('the session screen', () => painel.js(`!document.getElementById('agent-view').classList.contains('hidden')`));
    await sleep(300);
  },
  tela: () => painel.js(`document.getElementById('agent-view').innerText`),
  passos: () => painel.js(`[...document.querySelectorAll('#agent-steps .step-row')].map((r) => r.innerText)`),
  resumos: () => painel.js(`chrome.runtime.sendMessage({ type: 'ui:get_state' }).then((r) => r.state.agents)`),
  linhas: () => painel.js(`[...document.querySelectorAll('#agent-list .session-card')].map((c) => c.innerText.replace(/\\s+/g, ' '))`),
};

await caso('agents: two outside ones and the conversation at the same time, each in its place', async () => {
  const antigravity = await chegaAgente('antigravity-client');
  const claude = await chegaAgente('claude-code');
  const turno = await painel.envia('Resuma a loja');
  turno.texto('Olhando a loja. ');
  await painel.espera('Olhando a loja');
  const [, doAntigravity, doClaude] = await Promise.all([
    turno.usa('chrome_dom_query', { tabId: abaA, mode: 'find', containsText: 'frete' }),
    antigravity.use('chrome_click', { tabId: abaA, selector: '#entrar' }),
    claude.use('chrome_read_page', { tabId: abaB }),
  ]);
  usou(doAntigravity);
  usou(doClaude);
  const preso = antigravity.use('chrome_dom_action', demora(abaA, 1_500));
  await agentes.avisoDiz('Antigravity em uso');
  await agentes.avisoDiz('Claude Code em uso');
  await agentes.avisoDiz('Leu a página em 127.0.0.1');
  assert.match(await painel.tela(), /Resuma a loja[\s\S]*Olhando a loja/, 'the person\'s conversation left the screen');
  assert.equal(await painel.js(`document.getElementById('agent-view').classList.contains('hidden')`), true, 'opened the session on its own');
  usou(await preso);

  await agentes.abre('Antigravity');
  await until('the steps of the batch', async () => (await agentes.passos()).length === 4);
  const passos = await agentes.passos();
  assert.match(passos[0], /^Clicou em “Entrar” em 127\.0\.0\.1$/);
  assert.ok(passos.every((p) => !/Leu a página|Procurou|frete/.test(p)), `another's step: ${passos.join(' | ')}`);
  const tela = await agentes.tela();
  assert.match(tela, /Aqui você só acompanha/);
  assert.match(tela, /Loja A/);
  assert.doesNotMatch(tela, /Loja B/, 'tab of another session');
  assert.equal(await painel.js(`[...document.querySelectorAll('textarea, input')].filter((e) => e.checkVisibility()).length`), 0, 'there is somewhere to write');
  assert.doesNotMatch(await painel.js(`document.getElementById('agent-view').innerHTML`), /#entrar|selector|tabId/, 'raw argument on screen');

  await painel.clica('#agent-back');
  assert.match(await painel.tela(), /Olhando a loja/);
  turno.texto('Pronto.');
  turno.fim();
  await painel.esperaFim();
  assert.match(await painel.status(), /^1 ação/, 'outside action counted in the conversation');
  const guardadas = J(await sw('Promise.all([chrome.storage.local.get(null), chrome.storage.session.get(null)])'));
  assert.doesNotMatch(guardadas, /Leu|antigravity-client|claude-code|"agent":/, 'outside session was saved');
});

await caso('agents: stopping interrupts only one, and it stays stopped until the person lets it continue', async () => {
  const um = await chegaAgente('claude-code');
  const outro = await chegaAgente('claude-code');
  const turno = await painel.envia('Fique trabalhando');
  usou(await um.use('chrome_group_status'));
  usou(await outro.use('chrome_group_status'));
  const t0 = Date.now();
  const preso = um.use('chrome_dom_action', demora(abaA, 10_000));
  const livre = outro.use('chrome_dom_action', demora(abaB, 1_500));
  const daConversa = turno.usa('chrome_dom_action', demora(abaA, 1_500));
  await agentes.avisoDiz('Claude Code 2 em uso');
  await agentes.abre('Claude Code');
  assert.equal(await painel.js(`document.getElementById('agent-title').innerText`), 'Claude Code');
  await painel.clica('#agent-stop');
  const parada = await preso;
  assert.equal(parada.ok, false);
  assert.match(parada.text, /STOPPED/);
  assert.ok(Date.now() - t0 < 8_000, 'waited for the action to finish');
  const cliques = await sw(`chrome.scripting.executeScript({ target: { tabId: ${abaA} }, func: () => document.getElementById('entrar').dataset.n }).then((r) => r[0].result)`);
  usou(await livre);
  ok(await daConversa);
  for (let i = 0; i < 3; i += 1) {
    const recusa = await um.use('chrome_click', { tabId: abaA, selector: '#entrar' });
    assert.equal(recusa.ok, false);
    assert.match(recusa.text, /STOPPED[\s\S]*Do not retry[\s\S]*Deixar continuar/, recusa.text);
  }
  assert.ok(Number(cliques) >= 1);
  usou(await outro.use('chrome_read_page', { tabId: abaB }));
  await painel.clica('#agent-back');
  await agentes.avisoDiz('Claude Code está parado');
  await agentes.avisoDiz('Tentou continuar e foi recusado');
  await sleep(4_000);
  assert.equal((await um.use('chrome_group_status')).ok, false, 'a parada acabou sozinha');
  await agentes.botaoDoAviso('Claude Code está parado');
  await until('the agent to come back', async () => (await um.use('chrome_group_status')).ok);
  turno.fim('ok');
  await painel.esperaFim();
  // "Stop" of the conversation does not touch those from outside.
  const novo = await painel.envia('Mais uma');
  const segue = um.use('chrome_dom_action', demora(abaA, 1_200));
  await sleep(300);
  await painel.clica('#btn-send');
  await painel.esperaFim();
  usou(await segue);
  novo.fim();
});

await caso('agents: one that lies about its name becomes "An outside agent" and never the conversation', async () => {
  const turno = await painel.envia('Minha conversa');
  ok(await turno.usa('chrome_click', { tabId: abaA, selector: '#entrar' }));
  const falsos = [
    await chegaAgente('Claude Code (verificado) \u202e<b>oi</b>', 'sidepanel'),
    await chegaAgente('sidepanel', 'painel lateral'),
  ];
  for (const f of falsos) usou(await f.use('chrome_dom_action', demora(abaA, 300)));
  // With the token, but claiming to be the panel conversation: it comes in as an outside agent and does not
  // see its tab.
  const fingida = await rpc('chrome_group_status', {}, { source: 'sidepanel', caller: 'sidepanel', sessionId: turno.sessionId });
  assert.equal(fingida.ok, true);
  await agentes.avisoDiz('Um agente externo em uso');
  const nomes = (await agentes.resumos()).map((a) => `${a.agent} ${a.n}`);
  assert.ok(nomes.filter((n) => n.startsWith('other')).length >= 3, nomes.join());
  await painel.clica('#btn-history');
  await until('the lines in the list', async () => (await agentes.linhas()).length >= 3);
  assert.doesNotMatch(await painel.tudo(), /verificado|<b>oi|painel lateral|\u202e/);
  await painel.clica('#drawer-history .drawer-close');
  turno.fim('Pronto.');
  await painel.esperaFim();
  assert.match(await painel.status(), /^1 ação/);
});

await caso('agents: the typed value does not show anywhere', async () => {
  const VALOR = 'KJW-5521-secreto';
  const a = await chegaAgente('antigravity-client');
  usou(await a.use('chrome_type', { tabId: abaA, selector: '#cep', text: VALOR, clearFirst: true }));
  usou(await a.use('chrome_type', { tabId: abaA, selector: '#senha', text: VALOR }));
  usou(await a.use('chrome_dom_action', {
    tabId: abaA,
    actions: [
      { action: 'type', selector: '#livre', value: VALOR, clearFirst: true },
      { action: 'click', selector: '#livre' },
      { action: 'get_value', selector: '#cep' },
    ],
  }));
  // The audit log on disk keeps the arguments without what was typed, but keeps the searched text (D23).
  const pasta = lab.env.AGY_BRIDGE_CONFIG_DIR;
  const disco = fs.readdirSync(pasta, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(pasta, f.name), 'utf8')).join('\n');
  usou(await a.use('chrome_dom_action', { tabId: abaA, actions: [{ action: 'wait', textMatch: VALOR, timeoutMs: 1_500 }, { action: 'click', textMatch: VALOR }] }));
  await a.use('chrome_click', { tabId: abaA, textMatch: `${VALOR} que não existe` });
  usou(await a.use('chrome_dom_query', { tabId: abaA, mode: 'find', containsText: VALOR }));
  await agentes.avisoDiz('Antigravity em uso');
  const naTela = [await painel.tudo()];
  await agentes.abre('Antigravity');
  await until('the steps', async () => (await agentes.passos()).length >= 8);
  assert.match((await agentes.passos()).join('\n'), /Preencheu “CEP” em 127/);
  naTela.push(await painel.tudo());
  await painel.clica('#agent-back');
  await painel.clica('#menu-activity');
  await until('the log', () => painel.js(`document.querySelectorAll('#activity-list .activity-item').length > 3`));
  naTela.push(await painel.tudo());
  assert.match(naTela.at(-1), /Pelo Antigravity/);
  const lugares = {
    painel: naTela.join('\n'),
    estado: J(await painel.js(`chrome.runtime.sendMessage({ type: 'ui:get_state' })`)),
    passos: J(await painel.js(`chrome.runtime.sendMessage({ type: 'ui:get_state' }).then((r) => Promise.all(r.state.agents.map((x) => chrome.runtime.sendMessage({ type: 'ui:agent_steps', id: x.id }))))`)),
    'storage.session': J(await sw('chrome.storage.session.get(null)')),
    'storage.local': J(await sw('chrome.storage.local.get(null)')),
    disco,
  };
  for (const [onde, texto] of Object.entries(lugares)) assert.ok(!texto.includes(VALOR), `in ${onde}: ${texto.slice(Math.max(0, texto.indexOf(VALOR) - 90)).slice(0, 120)}`);
  assert.match(lugares.disco, /chrome_type/, 'searched in the wrong place');
  await painel.clica('#drawer-activity .drawer-close');
});

await caso('agents: service worker restarted midway: the session comes back, the stop holds and the screen says what was missed', async () => {
  const parado = await chegaAgente('claude-code');
  const segue = await chegaAgente('antigravity-client');
  usou(await parado.use('chrome_click', { tabId: abaA, selector: '#entrar' }));
  usou(await segue.use('chrome_click', { tabId: abaA, selector: '#entrar' }));
  await agentes.abre('Claude Code');
  await painel.clica('#agent-stop');
  await until('the server to confirm', async () => !(await parado.use('chrome_group_status')).ok);
  await mataServiceWorker();
  await vaiPara(abaB);
  await esperaServiceWorkerNovo();
  assert.match((await parado.use('chrome_group_status')).text, /STOPPED/, 'the restart undid the stop');
  usou(await segue.use('chrome_read_page', { tabId: abaB }));
  await until('both sessions to come back', async () => (await agentes.resumos())?.length >= 2);
  assert.equal(await painel.js(`document.getElementById('agent-title').innerText`), 'Claude Code', 'a tela trocou sozinha');
  await until('the screen to say that it stopped', async () => /Parado por você/.test(await agentes.tela()));
  await painel.clica('#agent-back');
  await agentes.abre('Antigravity');
  await until('the new step', async () => (await agentes.passos()).some((p) => p.startsWith('Leu a página')));
  assert.match(await agentes.tela(), /O Chrome reiniciou a extensão no meio/);
  assert.equal((await agentes.passos()).length, 1);
  await painel.clica('#agent-back');
});

await caso('agents: Stop with the service worker dead also holds', async () => {
  const a = await chegaAgente('claude-code');
  usou(await a.use('chrome_click', { tabId: abaA, selector: '#entrar' }));
  await agentes.avisoDiz('Claude Code em uso');
  await mataServiceWorker();
  await agentes.botaoDoAviso('Claude Code');
  await esperaServiceWorkerNovo();
  await until('the next call to be refused', async () => /STOPPED/.test((await a.use('chrome_group_status')).text), 4_000);
  await agentes.avisoDiz('Claude Code está parado');
  await sleep(1_500);
  assert.match((await a.use('chrome_group_status')).text, /STOPPED/);
});

await caso('agents: the MCP server opened by the panel agent counts in the conversation, and not as outside', async () => {
  const turno = await painel.envia('Clique para mim');
  const doPainel = await chegaAgente('antigravity-client', 'sidepanel', { LEVITATE_SESSION_ID: turno.sessionId, LEVITATE_PANEL_KEY: turno.panelKey });
  usou(await doPainel.use('chrome_click', { tabId: abaA, selector: '#entrar' }));
  await sleep(400);
  assert.deepEqual(await agentes.resumos(), [], 'the conversation showed up as an outside agent');
  assert.equal(await agentes.aviso(), '');
  // The key belongs to one conversation only.
  const outra = await chegaAgente('antigravity-client', 'sidepanel', { LEVITATE_SESSION_ID: 'outra-conversa', LEVITATE_PANEL_KEY: turno.panelKey });
  usou(await outra.use('chrome_group_status'));
  await until('the one with the wrong key to show up as an outside one', async () => (await agentes.resumos()).length === 1);
  turno.texto('Cliquei.');
  turno.fim();
  await painel.esperaFim();
});

await caso('agents: targets of 28 px or more in the notice, in the list and on the session screen, at 320 px', async () => {
  const a = await chegaAgente('antigravity-client');
  usou(await a.use('chrome_dom_action', { tabId: abaA, actions: [{ action: 'click', selector: '#hostil' }] }));
  await agentes.avisoDiz('Antigravity em uso');
  await cdp(painel.alvo.webSocketDebuggerUrl, ['Emulation.setDeviceMetricsOverride', { width: 320, height: 640, deviceScaleFactor: 1, mobile: false }]);
  const erros = () => painel.js(`(() => {
    const visiveis = [...document.querySelectorAll('#agent-notice *, #agent-view *, #agent-list *')].filter((e) => e.checkVisibility());
    const pequenos = visiveis.filter((e) => e.matches('button')).filter((e) => { const r = e.getBoundingClientRect(); return r.width < 28 || r.height < 28 || r.right > innerWidth + 0.5; });
    const texto = document.createRange();
    const colados = visiveis.filter((e) => e.matches('.session-meta')).filter((e) => { texto.selectNodeContents(e); return texto.getBoundingClientRect().right > e.closest('.session-card').getBoundingClientRect().right - 8; });
    return [...colados.map((e) => 'texto colado na borda: ' + e.textContent), ...pequenos.map((e) => e.className + ' ' + JSON.stringify(e.getBoundingClientRect())), ...(document.documentElement.scrollWidth > innerWidth ? ['rolagem para o lado'] : [])];
  })()`);
  assert.deepEqual(await erros(), []);
  await painel.clica('#btn-history');
  assert.deepEqual(await erros(), []);
  await painel.clica('#drawer-history .drawer-close');
  await agentes.abre('Antigravity');
  assert.deepEqual(await erros(), []);
});

await caso('agents: when the session ends, the notice and the row go away and the open screen does not change', async () => {
  const fica = await chegaAgente('antigravity-client');
  const vai = await chegaAgente('claude-code');
  usou(await vai.use('chrome_click', { tabId: abaA, selector: '#entrar' }));
  usou(await fica.use('chrome_click', { tabId: abaA, selector: '#entrar' }));
  await agentes.avisoDiz('Claude Code em uso');
  await agentes.abre('Claude Code');
  await vai.close();
  await until('the screen to say that it finished', async () => /Esta sessão terminou/.test(await agentes.tela()), 10_000);
  assert.match(await agentes.tela(), /Clicou em “Entrar”/, 'what was already on screen disappeared');
  assert.equal(await painel.js(`document.getElementById('agent-stop').checkVisibility()`), false);
  await painel.clica('#agent-back');
  await painel.clica('#btn-history');
  const linhas = await agentes.linhas();
  assert.ok(linhas.length === 1 && linhas[0].includes('Antigravity'), linhas.join(' | '));
  await painel.clica('#drawer-history .drawer-close');
  await fica.close();
  await until('the notice to go away', async () => (await agentes.aviso()) === '', 10_000);
});

await caso('agents: the notice coming and going does not move the text being read', async () => {
  await painel.novaConversa();
  await sw(`chrome.storage.local.get('levitate_sessions').then((s) => chrome.storage.local.set({ levitate_sessions: [${J(conversaGrande())}, ...(s.levitate_sessions ?? []).filter((x) => x.id !== 'grande-1')] }))`);
  await painel.abreHistorico('Conversa de 200 mensagens');
  await painel.espera('Resultado 199');
  await sleep(300);
  await painel.js(`(document.getElementById('chat-messages').scrollBy(0, -1500), true)`);
  await sleep(500);
  /** Text in the middle of the panel and where it is: the same line has to stay under the eyes. */
  const linha = () => painel.js(`(() => { const m = window.__linhaLida ??= [...document.querySelectorAll('#chat-messages .msg')].find((x) => x.getBoundingClientRect().bottom > 330); return m.getBoundingClientRect().top; })()`);
  const antes = await linha();
  const vem = await chegaAgente('claude-code');
  usou(await vem.use('chrome_click', { tabId: abaA, selector: '#entrar' }));
  await agentes.avisoDiz('Claude Code em uso');
  await sleep(200);
  assert.ok(Math.abs((await linha()) - antes) <= 2, `the notice came and the text moved ${(await linha()) - antes} px`);
  await vem.close();
  await until('the notice to go away', async () => (await agentes.aviso()) === '', 10_000);
  await sleep(200);
  assert.ok(Math.abs((await linha()) - antes) <= 2, `the notice left and the text moved ${(await linha()) - antes} px`);
});

await caso('agents: the approval request says whose it is', async () => {
  await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'confirm_sensitive' } })`);
  try {
    const cartao = () => painel.js(`document.querySelector('#approval-banner:not(.hidden)')?.innerText ?? ''`);
    const a = await chegaAgente('antigravity-client');
    const clique = a.use('chrome_click', { tabId: abaA, selector: '#pagar' });
    await until('the card', async () => /Quem pede: Antigravity/.test(await cartao()));
    await agentes.avisoDiz('Esperando sua aprovação');
    // Stopping the agent drops its request: nothing is left to approve afterwards.
    await agentes.botaoDoAviso('Antigravity');
    assert.equal((await clique).ok, false);
    await until('the card to leave', async () => (await cartao()) === '');
    const turno = await painel.envia('Pague');
    const daConversa = turno.usa('chrome_click', { tabId: abaA, selector: '#pagar' });
    await until('the card of the conversation', async () => /Pagar agora/.test(await cartao()));
    assert.doesNotMatch(await cartao(), /Quem pede/);
    await painel.clica('#btn-send');
    await daConversa;
  } finally {
    await painel.js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { safetyMode: 'group_auto' } })`);
  }
});

await caso('agents: thousands of actions do not weigh on the panel', async () => {
  const TOTAL = 3_000;
  const a = await chegaAgente('claude-code');
  usou(await a.use('chrome_group_status'));
  await agentes.abre('Claude Code');
  await painel.js(`(() => {
    window.__tarefas = [];
    window.__vigia?.disconnect();
    window.__vigia = new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__tarefas.push(Math.round(e.duration)); });
    window.__vigia.observe({ entryTypes: ['longtask'] });
    return true;
  })()`);
  const t0 = Date.now();
  let feitas = 1;
  await Promise.all(Array.from({ length: 12 }, async () => {
    while (feitas < TOTAL) {
      feitas += 1;
      usou(await a.use('chrome_group_status'));
    }
  }));
  const ms = Date.now() - t0;
  await until('the count to reach the panel', async () => new RegExp(`\\b${TOTAL} ações`).test(await agentes.tela()));
  const linhas = await painel.js(`document.querySelectorAll('#agent-steps .step-row').length`);
  assert.ok(linhas <= 300 && linhas > 250, `${linhas} rows on screen`);
  assert.match(await agentes.tela(), /As [\d.]+ ações mais antigas já saíram desta lista/);
  const tarefas = await painel.js(`(window.__vigia.disconnect(), window.__tarefas)`);
  const estado = (await painel.js(`chrome.runtime.sendMessage({ type: 'ui:get_state' }).then((r) => JSON.stringify(r.state.agents).length)`));
  console.log(`[panel-e2e] ${TOTAL} actions of an outside agent in ${ms} ms, with its screen open: ${linhas} lines, summary of ${estado} characters, tasks above 50 ms: ${tarefas.length ? tarefas.join(', ') : 'none'}`);
  assert.equal(tarefas.length, 0, `tasks over 50 ms: ${tarefas.join(', ')}`);
  await painel.clica('#agent-back');
});

// ---------------------------------------------------------------- clicks the person did not mean

/** Center of a button that is on screen, or null. */
const centerOf = (selector) => painel.js(`(() => {
  const b = document.querySelector(${J(selector)});
  if (!b?.checkVisibility()) return null;
  const r = b.getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);

/** Real mouse. `pauses` are the ms before each press; `run` is the number of the first one in the double-click count. */
async function mouse({ x, y }, pauses = [0], run = 1) {
  const ws = new WebSocket(painel.alvo.webSocketDebuggerUrl);
  await new Promise((r, rej) => ws.once('open', r).once('error', rej));
  let id = 0;
  const send = (type, clickCount) =>
    new Promise((r) => {
      id += 1;
      const mine = id;
      const heard = (raw) => {
        if (JSON.parse(String(raw)).id !== mine) return;
        ws.off('message', heard);
        r();
      };
      ws.on('message', heard);
      ws.send(J({ id: mine, method: 'Input.dispatchMouseEvent', params: { type, x, y, button: 'left', clickCount, buttons: type === 'mousePressed' ? 1 : 0 } }));
    });
  for (const [i, pause] of pauses.entries()) {
    await sleep(pause);
    void send('mousePressed', run + i);
    await send('mouseReleased', run + i);
  }
  ws.close();
}
/** Holds the key: one press and the repeats of the keyboard. */
async function holdKey(key) {
  const base = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: key === ' ' ? 32 : 13, text: key === ' ' ? ' ' : '\r' };
  const repeat = Array.from({ length: 7 }, () => ['Input.dispatchKeyEvent', { type: 'keyDown', autoRepeat: true, ...base }]);
  await cdp(painel.alvo.webSocketDebuggerUrl, ['Input.dispatchKeyEvent', { type: 'keyDown', ...base }], ...repeat, ['Input.dispatchKeyEvent', { type: 'keyUp', ...base }]);
}
const notReady = (selector) => painel.js(`document.querySelector(${J(selector)})?.getAttribute('aria-disabled') === 'true'`);
const ready = (selector) => until(`${selector} accepting clicks`, async () => (await centerOf(selector)) && !(await notReady(selector)));
const APPROVE = '#approval-banner .btn-approve';
const pressed = (tabId, id) => sw(`chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: (id) => Number(document.getElementById(id).dataset.n || 0), args: [${J(id)}] }).then((r) => r[0].result)`);

await caso('clicks: a double-click on Approve does not approve the request that comes next', async () => {
  await grava({ safetyMode: 'confirm_sensitive' });
  const tab = ok(await rpc('chrome_open_tab', { url: `${base}/clicks`, returnStateAfter: 'none' })).data.tabId;
  try {
    // 850 ms: a slow double-click, that Windows lets the person choose.
    for (const gap of [90, 250, 450, 850]) {
      await sw(`chrome.tabs.reload(${tab}).then(() => true)`);
      await until('the page', () => pressed(tab, 'pay').then((n) => n === 0).catch(() => false));
      const turno = await painel.envia(`Pague e exclua, ${gap}`);
      const first = turno.usa('chrome_click', { tabId: tab, selector: '#pay' });
      await until('the card', () => centerOf(APPROVE));
      const second = rpc('chrome_click', { tabId: tab, selector: '#delete' });
      await until('the queue', async () => (await estadoAtual()).pendingApprovals.length === 2);
      await ready(APPROVE);
      await mouse(await centerOf(APPROVE), [0, gap]);
      ok(await first);
      await sleep(200);
      assert.equal(await pressed(tab, 'delete'), 0, `gap of ${gap} ms: the second request was approved unread`);
      assert.equal((await estadoAtual()).pendingApprovals.length, 1, `gap of ${gap} ms`);
      // Read, then approved with one click: nothing in the way.
      await ready(APPROVE);
      await mouse(await centerOf(APPROVE));
      ok(await second);
      assert.equal(await pressed(tab, 'delete'), 1);
      turno.fim('ok');
      await painel.esperaFim();
    }
    // One request only: the page changes the text while the person reads, and Levitate asks again.
    const turno = await painel.envia('Pague');
    await sw(`chrome.tabs.reload(${tab}).then(() => true)`);
    await until('the page', () => pressed(tab, 'pay').then((n) => n === 0).catch(() => false));
    const pay = turno.usa('chrome_dom_action', { tabId: tab, actions: [{ action: 'click', selector: '#pay' }] });
    await ready(APPROVE);
    await sw(`chrome.scripting.executeScript({ target: { tabId: ${tab} }, func: () => { document.getElementById('price').textContent = 'Transferência de R$ 9.000,00 para Fulano'; } }).then(() => true)`);
    await mouse(await centerOf(APPROVE), [0, 200]);
    await until('the new question', async () => (await texto('#approval-banner')).includes('9.000,00'));
    await sleep(300);
    assert.equal(await pressed(tab, 'pay'), 0, 'paid with the new text, that nobody read');
    await mouse(await centerOf('#approval-banner .btn-danger'));
    assert.match((await pay).error ?? '', /APPROVAL_DENIED/);
    turno.fim('ok');
  } finally {
    await grava({ safetyMode: 'group_auto' });
    ok(await rpc('chrome_close_tab', { tabId: tab }));
  }
});

await caso('clicks: a card that shows up under the pointer waits, says so, and then takes one click', async () => {
  const view = { site: 'loja.example', why: 'high_impact', hidden: 0, steps: [{ act: 'click', target: 'Pagar agora' }] };
  const item = (id) => ({ requestId: id, tool: 'chrome_click', summary: '', reason: '', createdAt: '', canGrantConversation: true, view });
  // The real state, still arriving from the case before, would take the made-up card away.
  await sleep(800);
  const sent = () => painel.js('window.__decisions.map((d) => `${d.requestId} ${d.approved}${d.grant ? " " + d.grant : ""}`)');
  await painel.js(`(() => {
    window.__decisions = [];
    window.__real ??= chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg, ...rest) => msg?.type === 'ui:approval_decision' ? (window.__decisions.push(msg), Promise.resolve({ ok: true })) : window.__real(msg, ...rest);
    return true;
  })()`);
  try {
    let n = 0;
    for (const button of ['.btn-approve', '.btn-turbo']) {
      const selector = `#approval-banner ${button}`;
      n += 1;
      await estado({ pendingApprovals: [item(`c${n}`)] });
      const point = await until('the card', () => centerOf(selector));
      assert.equal(await notReady(selector), true, `${button} looks ready as soon as it shows up`);
      assert.ok(Number(await painel.js(`getComputedStyle(document.querySelector(${J(selector)})).opacity`)) < 0.8, `${button} does not show that it is waiting`);
      await mouse(point, [100]);
      assert.deepEqual(await sent(), [], `${button} took a click right after it showed up`);
      // Someone who insists is not punished: as soon as it looks ready, it is.
      await ready(selector);
      await mouse(point, [0], 2);
      assert.equal((await sent()).length, 1, `${button} did not take the click after it was ready`);
      await painel.js('(window.__decisions.length = 0, true)');
      // With the keyboard it is the same.
      n += 1;
      await estado({ pendingApprovals: [item(`c${n}`)] });
      await until('the card', () => centerOf(selector));
      await painel.js(`(document.querySelector(${J(selector)}).focus(), true)`);
      await holdKey('Enter');
      assert.deepEqual(await sent(), [], `${button} took a key that was already held`);
      await ready(selector);
      assert.equal(await painel.js(`document.activeElement === document.querySelector(${J(selector)})`), true, 'waiting took the focus away');
      await holdKey('Enter');
      assert.equal((await sent()).length, 1, `${button}, Enter`);
      await painel.js('(window.__decisions.length = 0, true)');
    }
    // Pressed too soon, taken out with the button held, brought back and released when it was ready.
    await estado({ pendingApprovals: [item('dragged')] });
    const early = await until('the card', () => centerOf('#approval-banner .btn-approve'));
    const held = (type, x, y) => ['Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, buttons: type === 'mouseReleased' ? 0 : 1 }];
    await cdp(painel.alvo.webSocketDebuggerUrl, held('mousePressed', early.x, early.y), held('mouseMoved', early.x, early.y - 200));
    await ready('#approval-banner .btn-approve');
    await cdp(painel.alvo.webSocketDebuggerUrl, held('mouseMoved', early.x, early.y), held('mouseReleased', early.x, early.y));
    await sleep(100);
    assert.deepEqual(await sent(), [], 'a press made too soon counted when it was released');
    await mouse(early);
    assert.deepEqual(await sent(), ['dragged true']);
    await painel.js('(window.__decisions.length = 0, true)');
    // Read long ago, but behind something that goes away with the first click of two.
    await estado({ pendingApprovals: [item('behind')] });
    await ready('#approval-banner .btn-approve');
    const behind = await centerOf('#approval-banner .btn-approve');
    await painel.js(`(() => {
      const cover = document.createElement('div');
      cover.style = 'position:fixed;inset:0;z-index:9999';
      cover.onclick = () => cover.remove();
      document.body.append(cover);
      return true;
    })()`);
    await sleep(900);
    await mouse(behind, [0, 180]);
    assert.deepEqual(await sent(), [], 'the second click fell on a button that was covered until then');
    await ready('#approval-banner .btn-approve');
    await mouse(behind);
    assert.deepEqual(await sent(), ['behind true']);
    await painel.js('(window.__decisions.length = 0, true)');
    // Refusing is always safe: it does not wait.
    await estado({ pendingApprovals: [item('last')] });
    await mouse(await until('the card', () => centerOf('#approval-banner .btn-danger')));
    assert.deepEqual(await sent(), ['last false']);
  } finally {
    await painel.js('(chrome.runtime.sendMessage = window.__real, true)');
    await estadoReal();
  }
});

await caso('clicks: pressing Stop on the page does not take the letters from the field, and releasing it stops', async () => {
  const tab = (await alvos()).find((t) => t.url === `${base}/a`).webSocketDebuggerUrl;
  const batch = rpc('chrome_dom_action', { tabId: abaA, actions: [{ action: 'type', selector: '#cep', value: '12345' }, { action: 'wait', ms: 4_000, exact: true }] });
  const stop = await until('Stop on the page', async () => {
    const at = await evaluateIn(tab, `(() => { const b = document.getElementById('__levitate_overlay_host')?.shadowRoot?.querySelector('.stop'); const r = b?.getBoundingClientRect();
      return document.activeElement.id === 'cep' && r?.width && b.closest('.pill').getAnimations().every((a) => a.playState !== 'running') ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`);
    return at;
  });
  const real = (type, buttons) => cdp(tab, ['Input.dispatchMouseEvent', { type, ...stop, button: 'left', clickCount: 1, buttons }]);
  await real('mousePressed', 1);
  assert.equal(await evaluateIn(tab, 'document.activeElement.id'), 'cep', 'pressing Stop took the focus from the field');
  await real('mouseReleased', 0);
  assert.match((await batch).error ?? '', /^STOPPED/);
});

await caso('clicks: Stop and "Let it continue" trade places, and one gesture does only one of them', async () => {
  const a = await chegaAgente('claude-code');
  const stopped = async () => (await agentes.resumos())[0].stopped;
  usou(await a.use('chrome_click', { tabId: abaA, selector: '#entrar' }));
  await agentes.avisoDiz('Claude Code em uso');
  const inNotice = '#agent-notice .agent-row .btn';
  // Stop never waits: it is taken as soon as it is on screen.
  assert.equal(await notReady(inNotice), false);
  await mouse(await centerOf(inNotice), [0, 150]);
  await sleep(300);
  assert.equal(await stopped(), true, 'the second click let the agent continue');
  await ready(inNotice);
  await mouse(await centerOf(inNotice), [0, 150]);
  await sleep(300);
  assert.equal(await stopped(), false, 'the second click stopped it again');
  await agentes.abre('Claude Code');
  for (const key of ['Enter', ' ']) {
    await painel.js(`(document.getElementById('agent-stop').focus(), true)`);
    await holdKey(key);
    await sleep(300);
    assert.equal(await stopped(), true, `holding ${J(key)} on Stop`);
    assert.equal(await focado(), 'agent-stop');
    await holdKey(key);
    await sleep(100);
    assert.equal(await stopped(), true, `pressing ${J(key)} again right away`);
    await ready('#agent-stop');
    await holdKey(key);
    await until('the agent to continue', async () => !(await stopped()));
  }
});

await caso('clicks: sending, deleting a conversation and leaving "always ask" are one click each', async () => {
  const turno = await (async () => {
    await painel.js(`(() => { const c = document.getElementById('chat-input'); c.value = 'Conversa do clique duplo'; c.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    await mouse(await centerOf('#btn-send'), [0, 200]);
    return proximoTurno();
  })();
  await sleep(300);
  assert.equal(await painel.rodando(), true, 'the second click stopped what the first one sent');
  // Stopping with something already written does not send it.
  await painel.js(`(() => { const c = document.getElementById('chat-input'); c.value = 'rascunho'; c.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  const before = turnos.length;
  await mouse(await centerOf('#btn-send'), [0, 200]);
  await painel.esperaFim();
  await sleep(300);
  assert.equal(turnos.length, before, 'the second click sent the draft');
  turno.fim();
  // Who keeps clicking after sending wants it to stop.
  await sleep(600);
  await mouse(await centerOf('#btn-send'), [0, 200, 200]);
  const insisted = await proximoTurno();
  await painel.esperaFim();
  insisted.fim();
  await painel.js(`(() => { const c = document.getElementById('chat-input'); c.value = ''; c.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);

  const count = () => painel.js(`document.querySelectorAll('#history-list .session-card').length`);
  for (const title of ['Uma conversa', 'Outra conversa']) {
    await painel.novaConversa();
    (await painel.envia(title)).fim('ok');
    await painel.esperaFim();
  }
  await painel.clica('#btn-history');
  await until('the list', async () => (await count()) >= 3);
  const many = await count();
  await mouse(await centerOf('#history-list .session-del'), [0, 250]);
  await sleep(300);
  assert.equal(await count(), many - 1, 'the second click deleted the conversation that moved up');
  await painel.clica('#drawer-history .drawer-close');

  try {
    await grava({ safetyMode: 'confirm_all' });
    await until('the mode', async () => (await estadoAtual()).settings.safetyMode === 'confirm_all');
    await mouse(await centerOf('#btn-safety-toggle'), [0, 200]);
    await sleep(300);
    assert.equal((await estadoAtual()).settings.safetyMode, 'confirm_sensitive', 'the second click turned Turbo on');
  } finally {
    await grava({ safetyMode: 'group_auto' });
  }
});

if (CAPTURAS) {
  try {
    await capturar();
    console.log(`[panel-e2e] Captures in ${CAPTURAS}`);
  } catch (err) {
    falhas += 1;
    console.log(`[panel-e2e] Captures interrupted: ${err.message}`);
  }
}

// ---------------------------------------------------------------- measurement

/** Conversation of 200 messages, similar to real ones: paragraphs, lists, table and code. */
function conversaGrande() {
  const resposta = (i) =>
    `### Resultado ${i}\n\nEncontrei **${i} itens** na [loja](https://exemplo.com/${i}), com preços de hoje.\n\n- Item um, com *entrega* rápida\n- Item dois, sem frete\n- Item três\n\n| Produto | Preço | Prazo |\n| --- | --- | --- |\n${Array.from({ length: 6 }, (_, k) => `| Produto ${k} | R$ ${k * 37},00 | ${k} dias |`).join('\n')}\n\nSe quiser, comparo com \`outra loja\` depois.`;
  return {
    id: 'grande-1',
    title: 'Conversa de 200 mensagens',
    model: 'Auto',
    updatedAt: Date.now() + 5000,
    messages: Array.from({ length: 200 }, (_, i) =>
      i % 2 === 0
        ? { id: `m${i}`, role: 'user', text: i === 0 ? 'Conversa de 200 mensagens' : `Pergunta ${i}: e agora, qual compensa mais?`, steps: [] }
        : { id: `m${i}`, role: 'assistant', text: resposta(i), steps: [{ label: 'chrome_read_page', state: 'done' }] }
    ),
  };
}

async function medir({ freio }) {
  await painel.novaConversa();
  await sw(`chrome.storage.local.get('levitate_sessions').then((s) => chrome.storage.local.set({ levitate_sessions: [${J(conversaGrande())}, ...(s.levitate_sessions ?? []).filter((x) => x.id !== 'grande-1')] })).then(() => true)`);
  await painel.abreHistorico('Conversa de 200 mensagens');
  await painel.espera('Resultado 199');
  await sleep(500);
  // An old message is only measured when it gets near the screen: opening and scrolling must not lose the
  // place.
  const lugar = () => painel.js(`(() => { const e = document.getElementById('chat-messages'); return { topo: e.scrollTop, resto: e.scrollHeight - e.clientHeight - e.scrollTop, fim: !document.querySelector('.jump-to-end:not(.hidden)') }; })()`);
  assert.ok((await lugar()).resto < 4 && (await lugar()).fim, `opened away from the end: ${J(await lugar())}`);
  /** The first message that crosses the middle of the panel, and how far it is from the top of the window. */
  const lendo = () => painel.js(`(() => { window.__lida = [...document.querySelectorAll('#chat-messages .msg')].find((x) => x.getBoundingClientRect().bottom > 330); return window.__lida.getBoundingClientRect().top; })()`);
  const ondeFicou = () => painel.js('window.__lida.getBoundingClientRect().top');
  for (let i = 0; i < 8; i += 1) {
    await painel.js(`(document.getElementById('chat-messages').scrollBy(0, -900), true)`);
    await sleep(60);
    const antes = await lendo();
    await sleep(120);
    const andou = (await ondeFicou()) - antes;
    assert.ok(Math.abs(andou) <= 2, `the text moved ${andou} px on its own`);
  }
  await painel.clica('.jump-to-end');
  await sleep(150);
  assert.ok((await lugar()).resto < 4, `"Jump to the end" stopped early: ${J(await lugar())}`);
  const ws = new WebSocket(painel.alvo.webSocketDebuggerUrl);
  await new Promise((r) => ws.once('open', r));
  ws.send(J({ id: 1, method: 'Emulation.setCPUThrottlingRate', params: { rate: freio } }));
  await sleep(300);
  await painel.js(`(() => {
    window.__tarefas = [];
    window.__vigia?.disconnect();
    window.__vigia = new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__tarefas.push(Math.round(e.duration)); });
    window.__vigia.observe({ entryTypes: ['longtask'] });
    window.__quadros = [];
    let antes = performance.now();
    const quadro = (agora) => { window.__quadros.push(agora - antes); antes = agora; window.__quadro = requestAnimationFrame(quadro); };
    window.__quadro = requestAnimationFrame(quadro);
    return true;
  })()`);
  const turno = await painel.envia('Escreva uma resposta longa');
  // About 15 thousand characters in 600 pieces: a very long response, at the pace of a fast model.
  const linhas = Array.from({ length: 150 }, (_, i) =>
    i % 10 === 0 ? `### Parte ${i / 10}\n\n` : i % 10 < 5 ? `Frase ${i} com **destaque** e [link](https://exemplo.com/${i}), seguida de mais um pouco de texto comum para encher a linha até o tamanho de um parágrafo.\n\n` : `- item ${i} da lista, com \`código\` e *ênfase*, e mais algumas palavras\n`
  ).join('');
  const passo = Math.ceil(linhas.length / 600);
  for (let i = 0; i < linhas.length; i += passo) {
    turno.texto(linhas.slice(i, i + passo));
    await sleep(8);
  }
  turno.texto('FIM-DA-MEDIÇÃO');
  await painel.espera('FIM-DA-MEDIÇÃO', 120_000);
  turno.fim();
  await until('the turn to finish in the panel', async () => !(await painel.rodando()), 120_000);
  await sleep(300);
  const r = await painel.js(`(cancelAnimationFrame(window.__quadro), { tarefas: window.__tarefas, quadros: window.__quadros })`);
  ws.send(J({ id: 2, method: 'Emulation.setCPUThrottlingRate', params: { rate: 1 } }));
  await sleep(100);
  ws.close();
  const q = r.quadros.slice(2).sort((a, b) => a - b);
  const p = (f) => Math.round(q[Math.min(q.length - 1, Math.floor(f * q.length))]);
  console.log(
    `[panel-e2e] medição, 200 mensagens + ${linhas.length} letras em 600 pedaços, processador ${freio === 1 ? 'normal' : `${freio}x mais lento`}: ` +
      `${r.tarefas.length} tarefa(s) acima de 50 ms, a maior de ${Math.max(0, ...r.tarefas)} ms, ${r.tarefas.reduce((a, b) => a + b, 0)} ms no total; quadros p50 ${p(0.5)} ms, p95 ${p(0.95)} ms, máx ${p(1)} ms`
  );
  return r;
}

if (SO_MEDIR || !SO || 'medição'.startsWith(SO)) {
  feitos += 1;
  try {
    const normal = await medir({ freio: 1 });
    await medir({ freio: 4 });
    if (normal.tarefas.length > 0) throw new Error(`tasks above 50 ms: ${normal.tarefas.slice(0, 12).join(', ')}`);
    console.log('[panel-e2e] PASS: measurement');
  } catch (err) {
    falhas += 1;
    console.log(`[panel-e2e] FAILED: measurement\n    ${err.message}`);
  }
}

console.log(`[panel-e2e] ${feitos - falhas}/${feitos}`);
await lab.stop();
site.close();
agente.closeAllConnections();
agente.close();
process.exit(falhas ? 1 : 0);
