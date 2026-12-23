/**
 * Live focus stealing: the person uses another tab or another window while the agent works, and nothing
 * changes on their screen because of the extension.
 *
 *   npm run test:focus without a window
 *   node scripts/focus-e2e.mjs --visible with real windows, outside the screen area
 *   node scripts/focus-e2e.mjs --on-screen includes the window covered by another; only with the consent of
 *                                              whoever is using the computer, because the windows appear
 *   node scripts/focus-e2e.mjs --measure=40 only measures the times on a background tab
 *   node scripts/focus-e2e.mjs --only=popup only the cases whose name starts like this
 *
 * Three watchers: the extension calls that change the screen (tabs.update, tabs.create, windows.update and
 * windows.create), Chrome events (onActivated and onFocusChanged) and the person's own page
 * (visibilitychange and blur).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { evaluateIn, startLab } from './lab.mjs';

// Off screen Windows does not treat a window as covered: that case only counts in view.
const NA_TELA = process.argv.includes('--on-screen');
const VISIVEL = NA_TELA || process.argv.includes('--visible');
const SO = process.argv.find((a) => a.startsWith('--only='))?.slice(7) || '';
const MEDIR = Number(process.argv.find((a) => a.startsWith('--measure'))?.split('=')[1] || (process.argv.includes('--measure') ? 40 : 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- pages

const casca = (titulo, corpo, script = '') =>
  `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${titulo}</title>
<style>body{margin:0;padding:20px;font:16px sans-serif;min-height:4000px}button,input,select{display:block;margin:12px 0;min-width:180px;height:32px}ul{list-style:none;padding:0}li{padding:6px}#painel{opacity:0;transition:opacity 120ms}#painel.aberto{opacity:1}</style></head>
<body>${corpo}<script>window.__n={};const conta=(k)=>{window.__n[k]=(window.__n[k]||0)+1};${script}</script></body></html>`;

const paginas = {
  '/pessoa': () =>
    casca('Pessoa', '<h1>Aba da pessoa</h1><input id="texto">', `window.__tela=[];
      document.addEventListener('visibilitychange',()=>__tela.push(document.visibilityState));
      addEventListener('blur',()=>__tela.push('blur'));`),
  // Only reacts when it believes it is visible, focused and painting: each button requires one of these
  // things.
  '/trabalho': () =>
    casca('Trabalho', `<h1>Trabalho</h1>
      <button id="comum" onclick="conta('comum')">Comum</button>
      <button id="foco" onclick="if(document.hasFocus())conta('foco')">Exige foco</button>
      <button id="visivel" onclick="if(document.visibilityState==='visible')conta('visivel')">Exige visível</button>
      <button id="quadro" onclick="requestAnimationFrame(()=>requestAnimationFrame(()=>conta('quadro')))">Exige quadro</button>
      <button id="abre" onclick="abrir()">Abrir menu</button>
      <div id="painel"></div>
      <label for="nome">Nome</label><input id="nome">
      <label for="cep">CEP</label><input id="cep" maxlength="9">
      <label for="uf">UF</label><select id="uf" onmousedown="conta('uf')" onclick="conta('ufclique')"><option>AA</option><option>BB</option><option>CC</option></select>
      <label><input type="checkbox" id="aceite" style="display:inline;min-width:0;height:auto"> Aceito</label>
      <button id="cb" role="combobox" aria-controls="lb" aria-expanded="false">Cidade</button><div id="cx"></div>
      <label for="arq">Arquivo</label><input id="arq" type="file" onchange="conta('arquivo')">
      <a id="link" href="/nova?de=link" target="_blank">Abrir em nova aba</a>
      <button id="janela" onclick="window.open('/nova?de=janela')">window.open</button>
      <button id="tardia" onclick="setTimeout(()=>window.open('/nova?de=tardia'),700)">window.open depois</button>
      <input id="dia" type="date" oncontextmenu="conta('contexto')" onmousedown="conta('dia')">
      <button id="anexa" onclick="document.getElementById('arq').click();conta('anexa')">Anexar</button>
      <button id="anexatarde" onclick="setTimeout(()=>document.getElementById('arq').click(),700)">Anexar depois</button>
      <a id="sai" href="/outra?saiu">Sair por link</a>
      <button id="pergunta" onclick="conta('antes');if(confirm('Continuar mesmo?'))conta('sim')">Pergunta</button>
      <button id="solta" onclick="window.open('/nova?de=solta','_blank','width=400,height=300')">janela solta</button>
      <div id="longe" style="margin-top:1800px"><button id="fim" onclick="conta('fim')">No fim</button></div>`,
      `document.getElementById('cep').addEventListener('input',e=>{const d=e.target.value.replace(/\\D/g,'').slice(0,8);e.target.value=d.length>5?d.slice(0,5)+'-'+d.slice(5):d});
       const abrir=()=>{const p=document.getElementById('painel');p.innerHTML='';requestAnimationFrame(()=>{p.className='aberto';p.addEventListener('transitionend',()=>{p.innerHTML='<button id="item" onclick="conta(\\'item\\')">Item do menu</button>'},{once:true})})};
       document.getElementById('cb').addEventListener('click',()=>{const c=document.getElementById('cx');requestAnimationFrame(()=>{c.innerHTML='<ul id="lb" role="listbox"><li role="option">Vila Alfa</li><li role="option">Vila Beta</li></ul>';for(const o of c.querySelectorAll('li'))o.onclick=()=>{document.getElementById('cb').textContent=o.textContent;c.innerHTML=''}})});
       addEventListener('mousemove',()=>conta('mousemove'));`),
  // Content that only appears on a painted frame: a tab opened in the background would come empty.
  '/preguicosa': () =>
    casca('Preguiçosa', '<div id="raiz"></div>', `requestAnimationFrame(()=>requestAnimationFrame(()=>{document.getElementById('raiz').innerHTML='<h2>Conteúdo desenhado</h2><button>Seguir</button>'}));`),
  '/nova': () => casca('Nova', '<h1>Aba nova</h1><button>Voltar</button>'),
  '/outra': () => casca('Outra', '<h1>Outra aba do grupo</h1><p>texto da outra aba</p>'),
};
const srv = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://x');
  const pagina = paginas[u.pathname];
  res.writeHead(pagina ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(pagina ? pagina() : '');
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${srv.address().port}`;

// ---------------------------------------------------------------- lab

const lab = await startLab({ visible: VISIVEL, onScreen: NA_TELA });
const rascunho = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-foco-'));
const alvos = async () => (await fetch(`${lab.cdp}/json/list`)).json();
const alvoSw = (await alvos()).find((t) => t.type === 'service_worker' && t.url.includes(lab.extensionId));
const sw = (expressao) => evaluateIn(alvoSw.webSocketDebuggerUrl, `(async () => (${expressao}))()`);
const mensagem = (msg) => evaluateIn(lab.panel.webSocketDebuggerUrl, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
const ajustar = (patch) => mensagem({ type: 'ui:save_settings', patch });

/** Reads or changes the page from outside the extension. */
async function naPagina(trecho, expressao) {
  const alvo = (await alvos()).find((t) => t.type === 'page' && t.url.includes(trecho));
  if (!alvo) throw new Error(`Page ${trecho} is not open.`);
  return evaluateIn(alvo.webSocketDebuggerUrl, expressao);
}
const contagem = (chave) => naPagina('/trabalho', `window.__n[${JSON.stringify(chave)}]||0`);

const sessao = `foco-${Date.now()}`;
async function rpc(tool, args = {}, extra = {}) {
  const r = await fetch(`http://127.0.0.1:${lab.port}/rpc/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lab.token}` },
    body: JSON.stringify({ tool, args, caller: 'foco-e2e', sessionId: sessao, ...extra }),
  });
  return r.json();
}
const ok = async (tool, args, extra) => {
  const res = await rpc(tool, args, extra);
  assert.equal(res.ok, true, `${tool}: ${res.error || res.summary}`);
  return res;
};
const auditoria = () =>
  fs.readFileSync(path.join(lab.dir, 'config', 'audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.caller === 'foco-e2e');

// The spies live in the service worker. `original` are the real functions, used by the person.
await sw(`(() => {
  const g = globalThis;
  g.__original = { update: chrome.tabs.update.bind(chrome.tabs), create: chrome.tabs.create.bind(chrome.tabs), winUpdate: chrome.windows.update.bind(chrome.windows), winCreate: chrome.windows.create.bind(chrome.windows), attach: chrome.debugger.attach.bind(chrome.debugger) };
  g.__chamadas = []; g.__eventos = [];
  chrome.tabs.update = (...a) => { const p = a.at(-1); if (p && p.active) g.__chamadas.push('tabs.update active ' + a[0]); return g.__original.update(...a); };
  chrome.tabs.create = (p) => { if (!p || p.active !== false) g.__chamadas.push('tabs.create active'); return g.__original.create(p); };
  chrome.windows.update = (id, p) => { if (p && (p.focused || p.state)) g.__chamadas.push('windows.update ' + id + ' ' + JSON.stringify(p)); return g.__original.winUpdate(id, p); };
  chrome.windows.create = (p) => { if (!p || p.focused !== false) g.__chamadas.push('windows.create focused'); return g.__original.winCreate(p); };
  chrome.tabs.onActivated.addListener((i) => g.__eventos.push('ativou ' + i.tabId));
  chrome.windows.onFocusChanged.addListener((w) => g.__eventos.push('janela ' + w));
  return true;
})()`);

/**
 * Start and end of a panel turn without a real agent: the extension reconnects with a WebSocket that does
 * not forward the conversation request and that accepts messages from the test as if they were from the
 * daemon.
 */
async function preparaTurno() {
  if (await sw('Boolean(globalThis.__socket)')) return;
  await sw(`(() => {
    const Real = globalThis.WebSocket;
    globalThis.WebSocket = class extends Real {
      constructor(...a) { super(...a); globalThis.__socket = this; }
      send(texto) {
        const msg = JSON.parse(texto);
        if (msg.type === 'chat:send') globalThis.__turnId = msg.turnId;
        else if (globalThis.__respostas?.has(msg.requestId)) globalThis.__respostas.get(msg.requestId)(msg.result);
        else super.send(texto);
      }
    };
    return true;
  })()`);
  await mensagem({ type: 'ui:reconnect' });
  for (let i = 0; i < 100; i += 1) {
    if ((await mensagem({ type: 'ui:get_state' })).state.connectionState === 'connected') return;
    await sleep(50);
  }
  throw new Error('the extension did not connect again');
}
/** Tool used by the conversation. The server would only accept it from the agent it opened itself. */
async function usaNoTurno(tool, args) {
  const pedido = { type: 'rpc:request', tool, args, source: 'sidepanel', caller: 'sidepanel', sessionId: 'painel-1' };
  const res = await sw(`new Promise((resolve) => {
    const requestId = crypto.randomUUID();
    (globalThis.__respostas ??= new Map()).set(requestId, resolve);
    __socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ ...${JSON.stringify(pedido)}, requestId }) }));
  })`);
  assert.equal(res.ok, true, `${tool}: ${res.error || res.summary}`);
}
const fimDoTurno = () =>
  sw(`__socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'chat:event', event: { type: 'result', turnId: __turnId, sessionId: 'painel-1', conversationId: 'c1', status: 'SUCCESS', response: 'pronto', durationMs: 1 } }) }))`);

const abasDoGrupo = async () => (await ok('chrome_list_group_tabs')).data.tabs;
const ativaDa = (windowId) => sw(`(await chrome.tabs.query({ active: true, windowId: ${windowId} }))[0]?.id`);

let pessoa; // { id, windowId }
async function esperaAba(id) {
  for (let i = 0; i < 100; i += 1) {
    if ((await sw(`(await chrome.tabs.get(${id})).status`)) === 'complete') return;
    await sleep(50);
  }
}
/** The person goes back to their tab; from here on any switch is our fault. */
async function pessoaNaAba() {
  if (!pessoa) {
    pessoa = await sw(`__original.create({ url: ${JSON.stringify(`${base}/pessoa`)}, active: true }).then((t) => ({ id: t.id, windowId: t.windowId }))`);
    await esperaAba(pessoa.id);
  }
  await sw(`__original.update(${pessoa.id}, { active: true }).then(() => __original.winUpdate(${pessoa.windowId}, { focused: true })).then(() => true)`);
  await zera();
}
async function zera() {
  await sleep(150);
  await naPagina('/pessoa', '(window.__tela=[],true)');
  await sw('(__chamadas.length = 0, __eventos.length = 0, true)');
}
async function semTroca(rotulo, { eventos = true } = {}) {
  await sleep(200);
  const [chamadas, evs] = await sw('[[...__chamadas], [...__eventos]]');
  const tela = await naPagina('/pessoa', 'window.__tela');
  assert.deepEqual({ chamadas, eventos: eventos ? evs : [], tela }, { chamadas: [], eventos: [], tela: [] }, `${rotulo}: the person's screen changed`);
}

let tabId;
async function trabalho(caminho = '/trabalho') {
  if (tabId === undefined || !(await abasDoGrupo()).some((t) => t.tabId === tabId)) {
    tabId = (await ok('chrome_open_tab', { url: `${base}${caminho}`, returnStateAfter: 'none' })).data.tabId;
  } else {
    await ok('chrome_navigate', { tabId, url: `${base}${caminho}`, returnStateAfter: 'none' });
  }
  await esperaAba(tabId);
  return tabId;
}
async function fechaExtras() {
  const extras = (await abasDoGrupo()).map((t) => t.tabId).filter((id) => id !== tabId);
  if (extras.length) await ok('chrome_close_tab', { tabIds: extras });
}

let falhas = 0;
let feitos = 0;
async function caso(nome, fn) {
  if (SO && !nome.startsWith(SO)) return;
  feitos += 1;
  const t0 = Date.now();
  try {
    await fn();
    console.log(`[focus-e2e] PASS (${Date.now() - t0}ms): ${nome}`);
  } catch (err) {
    falhas += 1;
    console.log(`[focus-e2e] FAILED: ${nome}\n    ${String(err?.message || err).split('\n').slice(0, 25).join('\n    ')}`);
  }
}

/** The script's batch of 10 steps, with click, keyboard, list, wait, scroll and read. */
const LOTE_10 = [
  { action: 'click', selector: '#comum' },
  { action: 'click', selector: '#quadro', realClick: true },
  { action: 'click', selector: '#foco', realClick: true },
  { action: 'click', selector: '#visivel' },
  { action: 'fill', selector: '#nome', value: 'Maria' },
  { action: 'type', selector: '#cep', value: '12345678', charByChar: true },
  { action: 'select', selector: '#uf', value: 'BB' },
  { action: 'check', selector: '#aceite', checked: true },
  { action: 'choose_option', selector: '#cb', value: 'Vila Beta' },
  { action: 'click', selector: '#fim', realClick: true },
];
async function confereLote() {
  for (const k of ['comum', 'quadro', 'foco', 'visivel', 'fim']) {
    assert.equal(await contagem(k), 1, `the "${k}" button did not receive a click`);
  }
  assert.deepEqual(
    await naPagina('/trabalho', `[nome.value, cep.value, uf.value, aceite.checked, cb.textContent]`),
    ['Maria', '12345-678', 'BB', true, 'Vila Beta']
  );
}

// ---------------------------------------------------------------- measurement

async function medir(n) {
  const linhas = [];
  const amostra = async (nome, vezes, fn) => {
    const ms = [];
    const antes = auditoria().length;
    for (let i = 0; i < vezes; i += 1) {
      const preparo = await fn.antes?.(i);
      await sw(`__original.update(${pessoa.id}, { active: true }).then(() => true)`);
      await sleep(60);
      const t0 = performance.now();
      await fn.faz(preparo);
      ms.push(performance.now() - t0);
      await fn.depois?.(preparo);
    }
    const cdp = auditoria().slice(antes).filter((r) => fn.ferramenta === r.tool).map((r) => r.telemetry?.cdpMs ?? 0);
    const o = [...ms].sort((a, b) => a - b);
    const p = (q) => Math.round(o[Math.min(o.length - 1, Math.floor(q * o.length))]);
    const lentos = cdp.filter((v) => v >= 350).length;
    linhas.push(`| ${nome} | ${vezes} | ${p(0.5)} | ${p(0.9)} | ${Math.round(o.at(-1))} | ${lentos}/${cdp.length} (${((100 * lentos) / Math.max(1, cdp.length)).toFixed(1)}%) |`);
  };
  await trabalho();
  await pessoaNaAba();
  await amostra('`chrome_click`, tab already used', n, {
    ferramenta: 'chrome_click',
    faz: () => ok('chrome_click', { tabId, selector: '#comum' }),
  });
  await amostra('batch of 5 (1 real click)', n, {
    ferramenta: 'chrome_dom_action',
    faz: () => ok('chrome_dom_action', { tabId, actions: [LOTE_10[0], LOTE_10[1], LOTE_10[4], LOTE_10[6], LOTE_10[7]] }),
  });
  await amostra('`chrome_screenshot`', n, {
    ferramenta: 'chrome_screenshot',
    faz: () => ok('chrome_screenshot', { tabId }),
  });
  await amostra('`chrome_click`, first of the tab', Math.min(n, 12), {
    ferramenta: 'chrome_click',
    antes: async () => (await ok('chrome_open_tab', { url: `${base}/trabalho?fria=${Math.random()}`, returnStateAfter: 'none' })).data.tabId,
    faz: (id) => ok('chrome_click', { tabId: id, selector: '#comum' }),
    depois: (id) => ok('chrome_close_tab', { tabId: id }),
  });
  await amostra('`chrome_open_tab` with summary', Math.min(n, 12), {
    ferramenta: 'chrome_open_tab',
    faz: () => ok('chrome_open_tab', { url: `${base}/trabalho?abre=${Math.random()}` }),
    depois: fechaExtras,
  });
  console.log(['| Background tab | n | p50 ms | p90 ms | max ms | cdp >= 350 ms |', '| :--- | ---: | ---: | ---: | ---: | ---: |', ...linhas].join('\n'));
}

// ---------------------------------------------------------------- cases

/** The same cases hold with the person on another tab of the window and on another window. */
async function bateria(onde) {
  await caso(`${onde}: open a tab, and the next tool without tabId acts on it`, async () => {
    await trabalho('/outra');
    await pessoaNaAba();
    const res = await ok('chrome_open_tab', { url: `${base}/preguicosa` });
    assert.match(String(res.data.afterState), /Conteúdo desenhado/, 'the page opened in the background came empty');
    assert.equal(res.data.active, false);
    assert.equal((await ok('chrome_wait', { text: 'Conteúdo desenhado', timeoutMs: 1500 })).ok, true);
    const lida = await ok('chrome_read_page');
    assert.match(String(lida.data), /Conteúdo desenhado/, 'without tabId the read went to another tab');
    await semTroca('abrir aba');
    await ok('chrome_open_tab', { url: `${base}/preguicosa` });
    await semTroca('abrir endereço já aberto');
    await fechaExtras();
    await semTroca('fechar aba');
  });

  await caso(`${onde}: batch of 10 steps`, async () => {
    await trabalho();
    await pessoaNaAba();
    const res = await ok('chrome_dom_action', { tabId, actions: LOTE_10, returnStateAfter: 'diff' });
    assert.equal(res.data.steps.length, 10);
    await semTroca('lote');
    await confereLote();
  });

  await caso(`${onde}: click, type, press keys, scroll and wait`, async () => {
    await trabalho();
    await pessoaNaAba();
    for (const id of ['quadro', 'foco', 'visivel']) await ok('chrome_click', { tabId, selector: `#${id}` });
    await ok('chrome_type', { tabId, selector: '#nome', text: 'Ana' });
    await ok('chrome_press_key', { tabId, key: 'b' });
    await ok('chrome_click', { tabId, selector: '#abre' });
    await ok('chrome_dom_action', { tabId, actions: [{ action: 'wait', selector: '#item', timeoutMs: 1500 }] });
    await ok('chrome_click', { tabId, selector: '#item' });
    // Hidden, the animated scroll got lost now and then if the page jumped right before.
    for (let i = 0; i < 15 && onde === 'outra aba'; i += 1) {
      await naPagina('/trabalho', 'scrollTo({top:0,behavior:"instant"})');
      await ok('chrome_scroll', { tabId, direction: 'down', amount: 600 });
      assert.equal(await naPagina('/trabalho', 'Math.round(scrollY)'), 600, `the page did not scroll on attempt ${i + 1}`);
    }
    // Without a window, Chrome says all have focus: with the tab active in its own, the scroll is animated.
    const antes = await naPagina('/trabalho', 'Math.round(scrollY)');
    await ok('chrome_scroll', { tabId, direction: 'down', amount: 300 });
    await sleep(700);
    assert.equal(await naPagina('/trabalho', 'Math.round(scrollY)'), antes + 300, 'the page did not scroll');
    await semTroca('ferramentas soltas');
    for (const k of ['quadro', 'foco', 'visivel', 'item']) assert.equal(await contagem(k), 1, `"${k}" did not react`);
    assert.equal(await naPagina('/trabalho', 'nome.value'), 'Anab');
  });

  await caso(`${onde}: selecting a tab sets the target without showing anything`, async () => {
    await trabalho();
    const outra = (await ok('chrome_open_tab', { url: `${base}/outra`, returnStateAfter: 'none' })).data.tabId;
    await pessoaNaAba();
    await ok('chrome_select_tab', { tabId });
    assert.match(String((await ok('chrome_read_page')).data), /Exige foco/);
    await ok('chrome_select_tab', { tabId: outra });
    assert.match(String((await ok('chrome_read_page')).data), /texto da outra aba/);
    await semTroca('selecionar aba');
    await fechaExtras();
  });

  await caso(`${onde}: take a picture`, async () => {
    await trabalho();
    await pessoaNaAba();
    const simples = await ok('chrome_screenshot', { tabId });
    assert.ok(simples.image?.base64?.length > 5000, 'imagem vazia');
    const marcada = await ok('chrome_screenshot', { tabId, annotate: true });
    assert.match(String(marcada.data.somLegend), /Comum/);
    const inteira = await ok('chrome_screenshot', { tabId, fullPage: true });
    assert.ok(!inteira.data.fallbackViewport, 'the whole page fell into the fallback capture');
    // Without a change on the page Chrome does not paint, and the capture waited 4.5 s for a frame.
    for (let i = 0; i < 6; i += 1) {
      const t0 = Date.now();
      await ok('chrome_screenshot', { tabId, annotate: i % 2 === 0 });
      assert.ok(Date.now() - t0 < 1500, `captura ${i} levou ${Date.now() - t0} ms`);
    }
    await semTroca('captura');
  });

  await caso(`${onde}: attach a file`, async () => {
    await trabalho();
    await pessoaNaAba();
    const arquivo = path.join(rascunho, 'nota.txt');
    fs.writeFileSync(arquivo, 'conteúdo');
    await ok('chrome_upload_file', { tabId, selector: '#arq', paths: [arquivo] });
    await semTroca('anexo');
    assert.equal(await contagem('arquivo'), 1);
    assert.equal(await naPagina('/trabalho', 'arq.files[0].name'), 'nota.txt');
  });

  await caso(`${onde}: end of the panel turn`, async () => {
    await preparaTurno();
    await trabalho();
    await pessoaNaAba();
    const envio = await mensagem({ type: 'ui:chat_send', sessionId: 'painel-1', windowId: pessoa.windowId, prompt: 'teste', modelLabel: 'Auto' });
    assert.equal(envio.ok, true, envio.error);
    for (const c of ['/outra?1', '/outra?2']) await usaNoTurno('chrome_open_tab', { url: `${base}${c}`, returnStateAfter: 'none' });
    await fimDoTurno();
    let abas;
    for (let i = 0; i < 60; i += 1) {
      abas = (await abasDoGrupo()).filter((t) => t.url.includes('/outra?'));
      if (abas.length === 1) break;
      await sleep(100);
    }
    assert.deepEqual(abas.map((t) => t.url), [`${base}/outra?2`], 'the turn did not close the helper tab');
    await semTroca('fim do turno');
    await fechaExtras();
  });
}

/** A tab the page itself opens: Chrome shows it; the person must go back to theirs right away. */
async function abasAbertasPelaPagina() {
  for (const [nome, id] of [['link em nova aba', 'link'], ['window.open', 'janela'], ['window.open atrasado', 'tardia']]) {
    await caso(`popup: ${nome} joins the group and the person goes back to their tab`, async () => {
      await trabalho();
      await pessoaNaAba();
      const res = await ok('chrome_click', { tabId, selector: `#${id}` });
      if (id === 'tardia') await sleep(1300);
      else assert.match(res.summary, /The page opened tab \d+/);
      await sleep(300);
      const nova = (await abasDoGrupo()).find((t) => t.url.includes(`de=${id}`));
      assert.ok(nova, 'the new tab stayed outside the group');
      assert.equal(await ativaDa(pessoa.windowId), pessoa.id, 'the person did not go back to their tab');
      const [chamadas, eventos] = await sw('[[...__chamadas], [...__eventos]]');
      assert.deepEqual(chamadas, [`tabs.update active ${pessoa.id}`]);
      assert.deepEqual(eventos, [`ativou ${nova.tabId}`, `ativou ${pessoa.id}`]);
      assert.match(String((await ok('chrome_read_page')).data), /Aba nova/, 'the next read did not go to the new tab');
      await fechaExtras();
    });
  }
  await caso('popup: a separate window does not keep the person\'s focus', async () => {
    await trabalho();
    await pessoaNaAba();
    await ok('chrome_click', { tabId, selector: '#solta' });
    await sleep(500);
    const janelas = await sw(`(await chrome.windows.getAll({ windowTypes: ['popup'], populate: true })).map((w) => ({ id: w.id, focused: w.focused }))`);
    assert.equal(janelas.length, 1);
    // Without a window on screen Chrome says all have focus: the extension's request is what counts.
    assert.deepEqual(await sw('[...__chamadas]'), [`windows.update ${pessoa.windowId} {"focused":true}`]);
    if (VISIVEL) assert.equal(await sw(`(await chrome.windows.getLastFocused()).id`), pessoa.windowId, 'focus stayed on the separate window');
    assert.equal(await ativaDa(pessoa.windowId), pessoa.id);
    await sw(`chrome.windows.remove(${janelas[0].id}).then(() => true)`);
  });
  await caso('popup: a tab the person opens during the work stays with them', async () => {
    await trabalho();
    await pessoaNaAba();
    const lote = ok('chrome_dom_action', { tabId, actions: [LOTE_10[1], { action: 'wait', ms: 900, exact: true }] });
    await sleep(350);
    const dela = await sw(`__original.create({ url: ${JSON.stringify(`${base}/nova?da=pessoa`)}, active: true }).then((t) => t.id)`);
    await lote;
    await sleep(300);
    assert.equal(await ativaDa(pessoa.windowId), dela);
    assert.ok(!(await abasDoGrupo()).some((t) => t.tabId === dela), 'the person\'s tab went into the group');
    await sw(`chrome.tabs.remove(${dela}).then(() => true)`);
  });
}

/** Chrome does not let the debugger attach (happens with a frame from another extension on the page). */
async function semDepurador(fn) {
  await trabalho();
  await sw(`chrome.debugger.detach({ tabId: ${tabId} }).then(() => true, () => true)`);
  await ok('chrome_close_tab', { tabId });
  await sw(`(chrome.debugger.attach = () => Promise.reject(new Error('Cannot access a chrome-extension:// URL of different extension')), true)`);
  try {
    await trabalho();
    await fn();
  } finally {
    await sw('(chrome.debugger.attach = __original.attach, true)');
    await ok('chrome_close_tab', { tabId }).catch(() => {});
    tabId = undefined;
  }
}

async function limites() {
  await caso('limit: without background mode and with the person\'s tab in front, warns and does not switch', async () => {
    await semDepurador(async () => {
      await pessoaNaAba();
      const res = await ok('chrome_dom_action', { tabId, actions: [LOTE_10[0]] });
      assert.match(res.summary, /did not let tab \d+ keep working in the background.*Follow the tab in use/);
      assert.equal(auditoria().at(-1).telemetry.backgroundFallback, 'person_tab');
      const clique = await rpc('chrome_click', { tabId, selector: '#comum' });
      assert.equal(clique.ok, false);
      assert.match(clique.summary, /Follow the tab in use/);
      await semTroca('aviso');
    });
  });

  await caso('limit: without background mode and with another group tab in front, switches only inside the window', async () => {
    await semDepurador(async () => {
      const outra = (await ok('chrome_open_tab', { url: `${base}/outra`, returnStateAfter: 'none' })).data.tabId;
      await pessoaNaAba();
      await sw(`__original.update(${outra}, { active: true }).then(() => true)`);
      await sleep(150);
      await sw('(__chamadas.length = 0, true)');
      const res = await ok('chrome_dom_action', { tabId, actions: [LOTE_10[0]] });
      assert.doesNotMatch(res.summary, /Follow the tab/);
      assert.equal(auditoria().at(-1).telemetry.backgroundFallback, 'shown');
      assert.deepEqual(await sw('[...__chamadas]'), [`tabs.update active ${tabId}`]);
      await ok('chrome_close_tab', { tabId: outra });
    });
  });

  await caso('limit: confirm() in a hidden tab answers soon and stops the batch', async () => {
    await trabalho();
    const outra = (await ok('chrome_open_tab', { url: `${base}/outra`, returnStateAfter: 'none' })).data.tabId;
    for (const passo of [{ action: 'click', selector: '#pergunta' }, { action: 'click', selector: '#pergunta', realClick: true }]) {
      await trabalho();
      await pessoaNaAba();
      const t0 = Date.now();
      const res = await rpc('chrome_dom_action', { tabId, actions: [passo, LOTE_10[0]] });
      assert.equal(res.error, 'DIALOG_OPEN', res.summary);
      assert.match(res.summary, /confirm box .*Continuar mesmo/s);
      assert.ok(Date.now() - t0 < 2000, `levou ${Date.now() - t0} ms`);
      await semTroca('confirm');
      // While the dialog waits, the other tools must not get stuck on it either.
      const t1 = Date.now();
      await rpc('chrome_navigate', { tabId: outra, url: `${base}/outra?livre`, returnStateAfter: 'none' });
      assert.ok(Date.now() - t1 < 2000, 'the other tab got stuck');
      // The person answers; the rest of the batch must not go on by itself after that.
      await sw(`chrome.debugger.sendCommand({ tabId: ${tabId} }, 'Page.handleJavaScriptDialog', { accept: true }).then(() => true)`);
      await sleep(400);
      assert.deepEqual([await contagem('antes'), await contagem('sim'), await contagem('comum')], [1, 1, 0]);
    }
    await pessoaNaAba();
    assert.equal((await rpc('chrome_click', { tabId, selector: '#pergunta' })).error, 'DIALOG_OPEN');
    const t0 = Date.now();
    await ok('chrome_close_tab', { tabIds: [tabId, outra] });
    assert.ok(Date.now() - t0 < 2000, `closing took ${Date.now() - t0} ms with the dialog open`);
    await semTroca('fechar com a caixa aberta');
    tabId = undefined;
  });

  await caso('limit: right-click menu and file window do not open; the page receives the click', async () => {
    await trabalho();
    await pessoaNaAba();
    // A site's own menu usually gives up if the event already arrives canceled: the page comes first.
    await naPagina('/trabalho', `window.__menu=[];for(const [tipo,id] of [['contextmenu','dia'],['mousedown','uf']])addEventListener(tipo,(e)=>{if(e.target.id!==id)return;const antes=e.defaultPrevented;setTimeout(()=>__menu.push(tipo,e.isTrusted,antes,e.defaultPrevented))});true`);
    await ok('chrome_click', { tabId, selector: '#uf' });
    await ok('chrome_press_key', { tabId, key: 'ArrowDown' });
    assert.deepEqual([await contagem('uf'), await contagem('ufclique')], [1, 1]);
    assert.equal(await naPagina('/trabalho', 'uf.value'), 'BB', 'the clicked list did not keep focus');
    await ok('chrome_click', { tabId, selector: '#dia', button: 'right' });
    assert.equal(await contagem('contexto'), 1);
    await sleep(100);
    assert.deepEqual(await naPagina('/trabalho', '__menu'), ['mousedown', true, false, false, 'contextmenu', true, false, true]);
    for (const passo of [{ selector: '#anexa' }, { selector: '#arq' }]) {
      const res = await ok('chrome_click', { tabId, ...passo });
      assert.match(res.summary, /asked for a file.*chrome_upload_file/, passo.selector);
    }
    // Request made after the tool has already answered: the next tool reports it.
    await ok('chrome_click', { tabId, selector: '#anexatarde' });
    await sleep(1000);
    assert.match((await ok('chrome_click', { tabId, selector: '#comum' })).summary, /asked for a file/, 'pedido tardio');
    await semTroca('menus');
  });

  await caso('limit: a page with unsaved changes does not come to the front', async () => {
    const SAIR = {
      addEventListener: `window.__prende=true;addEventListener('beforeunload',(e)=>{if(__prende)e.preventDefault()});true`,
      onbeforeunload: `window.__prende=true;window.onbeforeunload=()=>__prende?'x':undefined;true`,
    };
    for (const [nome, script] of Object.entries(SAIR)) {
      await trabalho();
      await pessoaNaAba();
      await ok('chrome_click', { tabId, selector: '#comum' });
      await naPagina('/trabalho', script);
      for (const [tool, args] of [['chrome_navigate', { tabId, url: `${base}/outra` }], ['chrome_close_tab', { tabId }]]) {
        const t0 = Date.now();
        const res = await rpc(tool, args);
        assert.equal(res.error, 'UNSAVED_CHANGES', `${nome}, ${tool}: ${res.summary}`);
        assert.ok(Date.now() - t0 < 1500, `${tool} levou ${Date.now() - t0} ms`);
      }
      await semTroca(nome);
      // Leaving through a click on the page: Chrome shows the tab, and the person goes back right away.
      const res = await rpc('chrome_dom_action', { tabId, actions: [{ action: 'click', selector: '#sai', realClick: true }, { action: 'wait', ms: 1500, exact: true }] });
      assert.equal(res.error, 'UNSAVED_CHANGES', `${nome}, click: ${res.summary}`);
      assert.equal(await ativaDa(pessoa.windowId), pessoa.id, 'the person did not go back to their tab');
      assert.equal(await contagem('comum'), 1, 'the page moved from its place');
      await naPagina('/trabalho', '(window.__prende=false,true)');
    }
  });

  await caso('limit: group window minimized', async () => {
    await trabalho();
    await pessoaNaAba();
    await sw(`__original.winUpdate(${pessoa.windowId}, { state: 'minimized' }).then(() => true)`);
    await zera();
    await ok('chrome_dom_action', { tabId, actions: LOTE_10 });
    await confereLote();
    assert.ok((await ok('chrome_screenshot', { tabId })).image?.base64?.length > 5000);
    assert.equal(await sw(`(await chrome.windows.get(${pessoa.windowId})).state`), 'minimized');
    assert.deepEqual(await sw('[...__chamadas]'), []);
    await sw(`__original.winUpdate(${pessoa.windowId}, { state: 'normal' }).then(() => true)`);
  });

  await caso('follow: on, the tab in use appears and the window does not come to the front', async () => {
    assert.equal((await mensagem({ type: 'ui:get_state' })).state.settings.followActiveTab, false, 'on by default');
    await trabalho();
    await ajustar({ followActiveTab: true });
    try {
      await pessoaNaAba();
      await ok('chrome_click', { tabId, selector: '#comum' });
      assert.equal(await ativaDa(pessoa.windowId), tabId);
      const outra = (await ok('chrome_open_tab', { url: `${base}/outra`, returnStateAfter: 'none' })).data;
      assert.equal(outra.active, true);
      await ok('chrome_select_tab', { tabId });
      assert.equal(await ativaDa(pessoa.windowId), tabId);
      assert.ok((await sw('[...__chamadas]')).every((c) => c.startsWith('tabs.update active')), 'the window was brought to the front');
    } finally {
      await ajustar({ followActiveTab: false });
      await fechaExtras();
    }
  });

  await caso('show: chrome_select_tab with focusWindow brings the tab and the window', async () => {
    await trabalho();
    await pessoaNaAba();
    await ok('chrome_select_tab', { tabId, focusWindow: true });
    assert.deepEqual(await sw('[...__chamadas]'), [`tabs.update active ${tabId}`, `windows.update ${pessoa.windowId} {"focused":true}`]);
    assert.equal(await ativaDa(pessoa.windowId), tabId);
  });
}

/**
 * Group window hidden behind another. Only exists with a window on screen, and Windows only treats it as
 * covered a few moments later: an ordinary tab in the same window says when that happened.
 */
async function janelaCoberta() {
  await caso('covered: the group window behind another', async () => {
    const lugar = { left: 60, top: 60, width: 640, height: 520 };
    await trabalho();
    await pessoaNaAba();
    const grupo = pessoa.windowId;
    await sw(`__original.winUpdate(${grupo}, ${JSON.stringify({ state: 'normal', ...lugar })}).then(() => true)`);
    const capa = await sw(`__original.winCreate({ url: ${JSON.stringify(`${base}/nova?capa`)}, focused: true, ...${JSON.stringify(lugar)} }).then((w) => w.id)`);
    try {
      let coberta = false;
      for (let i = 0; i < 60 && !coberta; i += 1) {
        await sleep(100);
        coberta = (await naPagina('/pessoa', 'document.visibilityState')) === 'hidden';
      }
      assert.ok(coberta, 'Windows did not treat the window as covered: the proof does not count');
      await sw(`__original.update(${tabId}, { active: true }).then(() => true)`);
      await zera();
      const t0 = Date.now();
      await ok('chrome_dom_action', { tabId, actions: LOTE_10 });
      await confereLote();
      const lote = Date.now() - t0;
      const cliques = [];
      for (let i = 0; i < 10; i += 1) {
        const t = Date.now();
        await ok('chrome_click', { tabId, selector: '#comum' });
        cliques.push(Date.now() - t);
      }
      assert.ok((await ok('chrome_screenshot', { tabId })).image?.base64?.length > 5000);
      assert.equal(await sw(`(await chrome.windows.getLastFocused()).id`), capa, 'the group window came to the front');
      assert.deepEqual(await sw('[[...__chamadas], [...__eventos]]'), [[], []]);
      console.log(`[focus-e2e] covered: batch of 10 in ${lote} ms; chrome_click in ${cliques.join(', ')} ms`);
      // The agent's tab is the window's active one, but nobody sees it: a browser dialog must not wait.
      const depressa = async (codigo, tool, args) => {
        const t = Date.now();
        const res = await rpc(tool, args);
        assert.equal(res.error, codigo, `${tool}: ${res.summary}`);
        assert.ok(Date.now() - t < 2500, `${tool} levou ${Date.now() - t} ms`);
        await sleep(300);
        assert.equal(await sw(`(await chrome.windows.getLastFocused()).id`), capa, `${tool}: the group window came to the front`);
      };
      for (const alvo of ['#uf', '#comum']) {
        await ok('chrome_click', { tabId, selector: alvo, button: alvo === '#uf' ? 'left' : 'right' });
        await sleep(300);
        await ok('chrome_press_key', { tabId, key: 'Escape' });
      }
      assert.equal(await sw(`(await chrome.windows.getLastFocused()).id`), capa, 'the menu brought the group window');
      await depressa('DIALOG_OPEN', 'chrome_click', { tabId, selector: '#pergunta' });
      await sw(`chrome.debugger.sendCommand({ tabId: ${tabId} }, 'Page.handleJavaScriptDialog', { accept: false }).then(() => true)`);
      await sleep(200);
      await naPagina('/trabalho', `window.__prende=true;addEventListener('beforeunload',(e)=>{if(__prende)e.preventDefault()});true`);
      await depressa('UNSAVED_CHANGES', 'chrome_navigate', { tabId, url: `${base}/outra` });
      await depressa('UNSAVED_CHANGES', 'chrome_close_tab', { tabId });
      await depressa('UNSAVED_CHANGES', 'chrome_dom_action', { tabId, actions: [{ action: 'click', selector: '#sai', realClick: true }, { action: 'wait', ms: 1500, exact: true }] });
      await naPagina('/trabalho', '(window.__prende=false,true)');
    } finally {
      await sw(`chrome.windows.remove(${capa}).then(() => true)`);
    }
  });
}

try {
  if (MEDIR) {
    await medir(MEDIR);
  } else {
    await trabalho();
    await pessoaNaAba();
    await bateria('outra aba');
    await abasAbertasPelaPagina();
    await limites();
    if (NA_TELA) await janelaCoberta();
    await trabalho();
    await pessoaNaAba();

    // The person goes to another window. In the group window a group tab stays active.
    await sw(`__original.update(${tabId}, { active: true }).then(() => true)`);
    const janelaDoGrupo = pessoa.windowId;
    pessoa = undefined;
    const nova = await sw(`__original.winCreate({ url: ${JSON.stringify(`${base}/pessoa?2`)}, focused: true }).then((w) => ({ id: w.tabs[0].id, windowId: w.id }))`);
    for (const id of await sw(`(await chrome.tabs.query({})).filter((t) => t.url.endsWith('/pessoa')).map((t) => t.id)`)) await sw(`chrome.tabs.remove(${id}).then(() => true)`);
    pessoa = nova;
    await esperaAba(nova.id);
    await zera();
    await bateria('outra janela');
    assert.notEqual(janelaDoGrupo, nova.windowId);
  }
} finally {
  await lab.stop();
  srv.close();
  fs.rmSync(rascunho, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
if (!MEDIR) console.log(`[focus-e2e] ${feitos - falhas}/${feitos}`);
process.exit(falhas ? 1 : 0);
