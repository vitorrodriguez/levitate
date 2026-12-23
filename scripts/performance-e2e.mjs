/**
 * Live performance: how much the agent waits for nothing, how many calls it spends and how many times it
 * hits the target. Each case shows a number and has a limit: without the improvement it measures, it fails.
 *
 *   npm run test:performance
 *   node scripts/performance-e2e.mjs --only=wait only the cases whose name starts like this
 *
 * Nothing leaves the computer: the test browser resolves any domain to the local server.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { evaluateIn, startLab } from './lab.mjs';

const SO = process.argv.find((a) => a.startsWith('--only='))?.slice(7) || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- pages

const casca = (titulo, corpo, script = '') =>
  `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${titulo}</title>
<style>body{margin:0;padding:20px;font:16px sans-serif}button,input,select{margin:6px;min-width:120px;height:30px}ul{list-style:none;padding:0;margin:0}li{padding:6px}.pop{position:absolute;background:#fff;border:1px solid #999;z-index:5}</style></head>
<body>${corpo}<script>window.__n={};const conta=(k)=>{window.__n[k]=(window.__n[k]||0)+1};const $=(s)=>document.querySelector(s);${script}</script></body></html>`;

/** Drop-down list in closed shadow DOM: the option text does not show to any selector. */
const LISTA_FECHADA = `
  customElements.define('x-lista', class extends HTMLElement {
    constructor() {
      super();
      const r = this.attachShadow({ mode: 'closed' });
      const b = document.createElement('button');
      b.setAttribute('role', 'combobox'); b.setAttribute('aria-label', this.getAttribute('rotulo')); b.textContent = 'Escolha';
      if (this.hasAttribute('expande')) b.setAttribute('aria-expanded', 'false');
      const c = document.createElement('div'); c.style.cssText = 'position:absolute;background:#fff';
      b.onclick = () => {
        conta('abre');
        const aberta = c.firstChild; c.replaceChildren();
        if (this.hasAttribute('expande')) b.setAttribute('aria-expanded', String(!aberta));
        if (aberta) return;
        const l = document.createElement('div'); l.setAttribute('role', 'listbox');
        for (const t of ['Vila Alfa', 'Vila Beta', 'Vila Gama']) {
          const o = document.createElement('div'); o.setAttribute('role', 'option'); o.textContent = t; o.style.padding = '6px';
          o.onclick = () => { this.valor = t; b.textContent = t; c.replaceChildren(); };
          l.append(o);
        }
        c.append(l);
      };
      r.append(b, c);
    }
  });`;

const LINHAS = `const linha=(r)=>'<tr><td>'+r+'</td><td><input name="qtd"></td><td><button type="button">Abrir</button></td></tr>';
  window.registros=['Item A','Item B','Item C'];
  window.desenha=()=>{ $('#t').innerHTML=registros.map(linha).join('');
    document.querySelectorAll('#t button').forEach((b,i)=>{const r=registros[i];b.onclick=()=>{window.__aberto=r}}); }; desenha();`;

const CALENDARIO = `
  const MES=['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro'];
  const p2=(n)=>String(n).padStart(2,'0');
  /** Calendário aberto por um campo: um mês por vez, com os dias vizinhos apagados. */
  window.calendario=(campo,celula,escreve)=>{ let v=new Date(2026,0,1); const c=document.createElement('div'); document.body.append(c);
    const fecha=()=>c.replaceChildren();
    const pinta=()=>{ c.innerHTML=celula.moldura(MES[v.getMonth()],v.getFullYear()); const g=c.querySelector('[data-grade]'); g.removeAttribute('data-grade');
      const ini=new Date(v.getFullYear(),v.getMonth(),1); ini.setDate(1-ini.getDay());
      for(let i=0;i<42;i++){ const d=new Date(ini.getFullYear(),ini.getMonth(),ini.getDate()+i); const e=celula.dia(d,d.getMonth()!==v.getMonth()); e.addEventListener('click',()=>{ campo.value=escreve(d); campo.escolhida=iso(d); campo.dispatchEvent(new Event('change',{bubbles:true})); fecha(); }); g.append(e); }
      c.querySelector('[data-ant]').onclick=()=>{ conta('mes'); v=new Date(v.getFullYear(),v.getMonth()-1,1); pinta(); };
      c.querySelector('[data-seg]').onclick=()=>{ conta('mes'); v=new Date(v.getFullYear(),v.getMonth()+1,1); pinta(); };
      for(const b of c.querySelectorAll('[data-ant],[data-seg]')){ b.removeAttribute('data-ant'); b.removeAttribute('data-seg'); } };
    campo.addEventListener('click',()=>{ if(!c.firstChild) pinta(); }); };
  const br=(d)=>p2(d.getDate())+'/'+p2(d.getMonth()+1)+'/'+d.getFullYear();
  const iso=(d)=>d.getFullYear()+'-'+p2(d.getMonth()+1)+'-'+p2(d.getDate());`;

const paginas = {
  '/enter': () =>
    casca('Enter', `
      <form id="f1"><input id="a" aria-label="Busca A"><button>Buscar</button></form>
      <form id="f2"><input id="b" aria-label="Busca B"></form>
      <input id="c" aria-label="Busca C">
      <form id="f4"><input id="d" aria-label="Busca D"><button>Buscar</button></form>`,
      `for(const f of ['f1','f2'])document.getElementById(f).addEventListener('submit',e=>{e.preventDefault();conta(f)});
       $('#c').addEventListener('keydown',e=>{if(e.key==='Enter')conta('c')});
       const f4=$('#f4');f4.addEventListener('submit',e=>{e.preventDefault();conta('f4')});
       $('#d').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();conta('f4')}});`),
  '/espera': () =>
    casca('Espera', `<button id="buscar">Buscar</button><button id="outro">Outro</button><label for="cod">Código</label><input id="cod"><div id="saida">vazio</div><div id="nota"></div>`,
      `const q=new URLSearchParams(location.search);
       const dados=(ms,texto)=>fetch('/dados?ms='+ms).then(()=>{$('#saida').textContent=texto});
       if(q.has('metrica0'))fetch('http://api.demdex.net/track?ms=12000').catch(()=>{});
       if(q.has('fluxo'))new EventSource('/fluxo');
       if(q.has('escuta')){const ouvir=()=>{window.__ouvindoDesde=Date.now();fetch('/dados?canal=1&ms=2600').then(ouvir,()=>{})};ouvir();}
       $('#buscar').onclick=()=>{ if(q.has('metrica'))fetch('http://api.demdex.net/track?ms=12000').catch(()=>{});
         $('#saida').textContent='Um momento'; dados(Number(q.get('ms')||300),'Pronto'); };
       $('#outro').onclick=()=>{$('#nota').textContent='outro clicado'};
       $('#cod').addEventListener('blur',()=>dados(1500,'Código achado'));`),
  '/tabela': () =>
    casca('Tabela', `<label for="f">Filtro</label><input id="f"><button id="ir">Filtrar</button><div id="r"></div><nav>${Array.from({ length: 40 }, (_, i) => `<a href="#s${i}">Seção ${i}</a> `).join('')}</nav>`,
      `$('#ir').onclick=()=>{setTimeout(()=>{$('#r').innerHTML='<table><tr><th>Peça</th><th>Preço</th></tr>'+Array.from({length:12},(_,i)=>'<tr><td>Peça '+$('#f').value+' '+i+'</td><td>'+(i*10)+'</td></tr>').join('')+'</table><button>Levar ao carrinho</button>'},150)};`),
  '/listas': () =>
    casca('Listas', `
      <x-lista id="fechada" rotulo="Cidade um"></x-lista>
      <x-lista id="expande" rotulo="Cidade dois" expande></x-lista>
      <button id="interna" role="combobox" aria-label="Cidade três" aria-expanded="false">Escolha</button><div id="pi" class="pop"></div>
      <button id="cores" role="combobox" aria-label="Cor" aria-expanded="false">Escolha</button><div id="pc" class="pop"></div>
      <button id="lenta" role="combobox" aria-label="Cidade lenta" aria-expanded="false">Escolha</button><div id="pl" class="pop"></div>
      <button id="presa" role="combobox" aria-label="Cidade presa" aria-expanded="false">Escolha</button><div id="pp" class="pop"></div>
      <div style="margin-top:160px"><select id="nativa" size="3" aria-label="Outra lista"><option>Vila Alfa</option><option>Vila Beta</option></select></div>
      <div id="cheia"></div>`,
      `${LISTA_FECHADA}
       customElements.define('x-opcao', class extends HTMLElement{ constructor(){super();this.attachInternals().role='option'} });
       customElements.define('x-caixa', class extends HTMLElement{ constructor(){super();this.attachInternals().role='listbox'} });
       const abre=(b,p,faz)=>b.onclick=()=>{conta('abre');const aberta=p.firstChild;p.replaceChildren();b.setAttribute('aria-expanded',String(!aberta));if(!aberta)faz(p,(t)=>{b.dataset.valor=t;p.replaceChildren();b.setAttribute('aria-expanded','false')})};
       abre($('#interna'),$('#pi'),(p,escolhe)=>{const l=document.createElement('x-caixa');for(const t of ['Vila Alfa','Vila Beta']){const o=document.createElement('x-opcao');o.textContent=t;o.style.cssText='display:block;padding:6px';o.onclick=()=>escolhe(t);l.append(o)}p.append(l)});
       abre($('#cores'),$('#pc'),(p,escolhe)=>{const l=document.createElement('div');l.setAttribute('role','listbox');for(const t of ['Azul','Verde']){const o=document.createElement('div');o.setAttribute('role','option');o.setAttribute('aria-label',t);o.style.cssText='width:40px;height:24px;background:'+(t==='Azul'?'blue':'green');o.onclick=()=>escolhe(t);l.append(o)}p.append(l)});
       abre($('#lenta'),$('#pl'),(p,escolhe)=>{setTimeout(()=>{const l=document.createElement('ul');l.setAttribute('role','listbox');for(const t of ['Vila Alfa','Vila Beta']){const o=document.createElement('li');o.setAttribute('role','option');o.textContent=t;o.onclick=()=>escolhe(t);l.append(o)}p.append(l)},1100)});
       abre($('#presa'),$('#pp'),(p,escolhe)=>{const l=document.createElement('div');l.setAttribute('role','listbox');for(const t of ['Vila Alfa','Vila Beta']){const o=document.createElement('div');o.setAttribute('role','option');o.textContent=t;if(t==='Vila Beta')o.className='ng-option-disabled';o.onclick=()=>escolhe(t);l.append(o)}p.append(l)});
       if(location.search.includes('baixo'))document.body.style.padding='3000px 20px';
       if(location.search.includes('cheia'))$('#cheia').innerHTML=Array.from({length:4000},(_,i)=>'<p>Parágrafo <a href="#'+i+'">número '+i+'</a></p>').join('');`),
  '/refs': () =>
    casca('Refs', `<div id="s"></div><table><tbody id="t"></tbody></table><div id="c"></div><div id="f"></div>`,
      `window.campos=()=>{$('#s').innerHTML='<input placeholder="Rua"><input placeholder="Número"><input aria-label="Nome" placeholder="Titular"><input aria-label="Nome" placeholder="Dependente"><div role="listitem" tabindex="0" class="cartao">Cartão azul</div>'};campos();
       window.produtos=['Caneta','Caderno','Régua'];
       window.cartoes=()=>{$('#c').innerHTML=produtos.map((p)=>'<div class="cartao"><div><h4>'+p+'</h4></div><div><button type="button">Ver</button></div></div>').join('');document.querySelectorAll('#c button').forEach((b,i)=>{const p=produtos[i];b.onclick=()=>{window.__aberto=p}})};cartoes();
       window.vence=(aviso='')=>{$('#f').innerHTML='<div class="g"><label for="v1">Vencimento'+(aviso&&' *')+'</label><input id="v1" name="venc">'+aviso+'</div><div class="g"><label for="v2">Emissão</label><input id="v2" name="emis"></div>'};vence();${LINHAS}`),
  '/datas': () =>
    casca('Datas', `
      <label for="nativa">Nativa</label><input id="nativa" type="date"><br>
      <label for="hora">Com hora</label><input id="hora" type="datetime-local"><br>
      <label for="mes">Mês</label><input id="mes" type="month"><br>
      <label for="br">Nascimento</label><input id="br" placeholder="dd/mm/aaaa" maxlength="10"><br>
      <label for="us">Date</label><input id="us" placeholder="MM/DD/YYYY"><br>
      <label for="muda">Vencimento</label><input id="muda"><br>
      <label for="leve">Entrega</label><input id="leve" class="flatpickr-input" readonly><br>
      <label for="ant">Coleta</label><div class="ant-picker"><input id="ant" readonly placeholder="Selecione a data"></div>
      <label for="grade">Retorno</label><input id="grade" readonly aria-haspopup="dialog"><br>
      <label for="teimosa">Prazo</label><input id="teimosa" placeholder="dd/mm/aaaa" value="01/01/2026">
      <div id="agenda" style="position:absolute;right:10px;top:10px;width:260px"><b>janeiro de 2026</b><button aria-label="Próximo mês" onclick="conta('agenda')">›</button><div>${Array.from({ length: 31 }, (_, i) => `<button style="min-width:30px;margin:0" onclick="conta('agenda')">${i + 1}</button>`).join('')}</div></div>`,
      `if(location.search.includes('en'))document.documentElement.lang='en';
       if(location.search.includes('foco'))setTimeout(()=>$('#grade').focus());
       $('#teimosa').addEventListener('blur',()=>setTimeout(()=>{$('#teimosa').value='01/01/2026'},50));
       $('#br').addEventListener('input',e=>{const d=e.target.value.replace(/\\D/g,'').slice(0,8);e.target.value=[d.slice(0,2),d.slice(2,4),d.slice(4)].filter(Boolean).join('/')});
       ${CALENDARIO}
       const el=(t,c,x)=>{const e=document.createElement(t);e.className=c;e.textContent=x;return e};
       calendario($('#leve'),{moldura:(m,a)=>'<div class="flatpickr-calendar open pop"><span class="flatpickr-prev-month" data-ant>&lt;</span><span class="cur-month">'+m+'</span> <input class="numInput cur-year" type="number" value="'+a+'"><span class="flatpickr-next-month" data-seg>&gt;</span><div class="dayContainer" data-grade style="width:220px"></div></div>',
         dia:(d,fora)=>{const e=el('span','flatpickr-day'+(fora?(d.getDate()>15?' prevMonthDay':' nextMonthDay'):''),d.getDate());e.setAttribute('aria-label',MES[d.getMonth()]+' '+d.getDate()+', '+d.getFullYear());e.style.cssText='display:inline-block;width:30px';return e}},br);
       calendario($('#ant'),{moldura:(m,a)=>'<div class="ant-picker-dropdown pop"><div class="ant-picker-header"><button class="ant-picker-header-super-prev-btn">«</button><button class="ant-picker-header-prev-btn" data-ant>‹</button><div class="ant-picker-header-view"><button class="ant-picker-month-btn">'+m.slice(0,3)+'</button><button class="ant-picker-year-btn">'+a+'</button></div><button class="ant-picker-header-next-btn" data-seg>›</button><button class="ant-picker-header-super-next-btn">»</button></div><div data-grade class="ant-picker-body" style="width:280px"></div></div>',
         dia:(d,fora)=>{const e=el('div','ant-picker-cell'+(fora?'':' ant-picker-cell-in-view'),'');e.title=iso(d);e.append(el('div','ant-picker-cell-inner',d.getDate()));e.style.cssText='display:inline-block;width:34px';return e}},iso);
       calendario($('#grade'),{moldura:(m,a)=>'<div role="dialog" aria-label="Escolha a data" class="pop"><button aria-label="Mês anterior" data-ant>‹</button><span aria-live="polite">'+m+' de '+a+'</span><button aria-label="Próximo mês" data-seg>›</button><div role="grid" data-grade style="width:260px"></div></div>',
         dia:(d,fora)=>{const e=el('button','',d.getDate());e.setAttribute('role','gridcell');e.style.cssText='min-width:30px;margin:0';if(fora)e.disabled=true;return e}},br);`),
};

const srv = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://x');
  if (u.pathname === '/dados' || u.pathname === '/track') {
    const t = setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
      res.end('{}');
    }, Number(u.searchParams.get('ms') || 0));
    res.on('close', () => clearTimeout(t));
    return;
  }
  if (u.pathname === '/fluxo') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(': aberto\n\n');
    return;
  }
  const pagina = paginas[u.pathname];
  res.writeHead(pagina ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(pagina ? pagina() : '');
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const porta = srv.address().port;
const base = `http://127.0.0.1:${porta}`;

// ---------------------------------------------------------------- lab

const lab = await startLab({
  chromeArgs: [`--host-resolver-rules=MAP * 127.0.0.1:${porta}, EXCLUDE 127.0.0.1, EXCLUDE localhost`, '--disable-features=HttpsUpgrades,HttpsFirstBalancedMode,HttpsFirstBalancedModeAutoEnable'],
});
const sessao = `desempenho-${Date.now()}`;
let gasto = { chamadas: 0, letras: 0, ms: 0 };
async function rpc(tool, args = {}) {
  const pedido = JSON.stringify(args);
  const t0 = performance.now();
  const r = await fetch(`http://127.0.0.1:${lab.port}/rpc/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lab.token}` },
    body: JSON.stringify({ tool, args, caller: 'desempenho-e2e', sessionId: sessao }),
  });
  const texto = await r.text();
  gasto = { chamadas: gasto.chamadas + 1, letras: gasto.letras + pedido.length + texto.length, ms: gasto.ms + performance.now() - t0 };
  return JSON.parse(texto);
}
/** CDP time of the last call. The public response does not carry it; the daemon audit log does. */
const cdpDaUltima = () => {
  const linhas = fs.readFileSync(path.join(lab.dir, 'config', 'audit.jsonl'), 'utf8').trim().split('\n');
  return JSON.parse(linhas.at(-1)).telemetry?.cdpMs ?? 0;
};
const ok = async (tool, args) => {
  const res = await rpc(tool, args);
  assert.equal(res.ok, true, `${tool}: ${res.error || res.summary}`);
  return res;
};
const lote = (actions, resto = {}) => rpc('chrome_dom_action', { tabId, actions, ...resto });
async function naPagina(expressao) {
  const alvos = await (await fetch(`${lab.cdp}/json/list`)).json();
  const alvo = alvos.find((t) => t.type === 'page' && !t.url.startsWith('chrome') && t.url !== 'about:blank');
  return evaluateIn(alvo.webSocketDebuggerUrl, expressao);
}
let tabId;
async function ir(caminho, origem = base) {
  const url = `${origem}${caminho}`;
  const res = await ok(tabId === undefined ? 'chrome_open_tab' : 'chrome_navigate', { ...(tabId === undefined ? {} : { tabId }), url, returnStateAfter: 'none' });
  tabId ??= res.data.tabId;
  for (let i = 0; i < 100 && (await naPagina('document.readyState').catch(() => '')) !== 'complete'; i += 1) await sleep(30);
}

let falhas = 0;
let feitos = 0;
/** `fn` returns the measured number and, if it went over the limit, the reason. */
async function caso(nome, fn) {
  if (SO && !nome.startsWith(SO)) return;
  feitos += 1;
  gasto = { chamadas: 0, letras: 0, ms: 0 };
  try {
    const { numero, problema } = await fn();
    if (problema) falhas += 1;
    console.log(`[performance-e2e] ${problema ? 'FAILED' : 'PASS'}: ${nome}: ${numero}${problema ? `\n    ${problema}` : ''}`);
  } catch (err) {
    falhas += 1;
    console.log(`[performance-e2e] FAILED: ${nome}\n    ${String(err?.message || err).split('\n').slice(0, 12).join('\n    ')}`);
  }
}
const mediana = (l) => [...l].sort((a, b) => a - b)[Math.floor(l.length / 2)];

// ---------------------------------------------------------------- cases

/**
 * Clicks Buscar and waits up to 4 s. Returns how long it waited and whether the result was already on
 * screen.
 */
async function espera(caminho, { antes = 2000, vezes = 5, passos, prepara, pronto = 'Pronto' } = {}) {
  const ms = [];
  const motivos = [];
  let cedo = 0;
  for (let i = 0; i < vezes; i += 1) {
    await ir(caminho);
    await sleep(antes);
    await prepara?.();
    const res = await lote(passos ?? [{ action: 'click', selector: '#buscar' }, { action: 'wait', ms: 4000 }], { returnStateAfter: 'text' });
    assert.equal(res.ok, true, res.error || res.summary);
    ms.push(res.telemetry?.waitedMs ?? Number(/(\d+)ms/.exec(String(res.data.steps.at(-1).value))?.[1]));
    motivos.push(/settled/.test(String(res.data.steps.at(-1).value)) ? 'settled' : 'ceiling');
    if (!String(res.data.afterText).includes(pronto)) cedo += 1;
  }
  return { ms: mediana(ms), cedo, vezes, texto: `waited ${mediana(ms)} ms (${motivos.join(', ')}); result on screen in ${vezes - cedo} of ${vezes}` };
}
const curta = (limite) => async (caminho, opcoes) => {
  const e = await espera(caminho, opcoes);
  return { numero: e.texto, problema: e.cedo ? 'came back before the result' : e.ms > limite ? `took over ${limite} ms` : '' };
};

try {
  for (const acao of ['type', 'fill']) {
    await caso(`enter: ${acao} with pressEnter submits once, with and without a button, and with a key handled by the page`, async () => {
      await ir('/enter');
      for (const id of ['a', 'b', 'c', 'd']) await lote([{ action: acao, selector: `#${id}`, value: 'parafuso', pressEnter: true }]);
      await sleep(200);
      const n = await naPagina('window.__n');
      const certos = ['f1', 'f2', 'c', 'f4'].filter((k) => n[k] === 1).length;
      return { numero: `${certos} of 4 sent once (${JSON.stringify(n)})`, problema: certos < 4 ? 'answered ok without sending' : '' };
    });
  }

  await caso('wait: with nothing open besides the click request', () => curta(1100)('/espera'));
  await caso('wait: hanging analytics request', () => curta(1100)('/espera?metrica'));
  await caso('wait: event connection open with the page', () => curta(1100)('/espera?fluxo'));
  await caso('wait: long poll that reopens in the middle of the wait', () =>
    curta(1300)('/espera?escuta&ms=700', {
      antes: 0,
      prepara: async () => {
        for (;;) {
          const idade = await naPagina('Date.now() - window.__ouvindoDesde');
          if (idade > 1900 && idade < 2200) return;
          await sleep(25);
        }
      },
    }));
  await caso('wait: navigating to a page with hanging analytics', async () => {
    const ms = [];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      await ok('chrome_navigate', { tabId, url: `${base}/espera?metrica0&v=${i}` });
      ms.push(Math.round(performance.now() - t0));
    }
    return { numero: `${mediana(ms)} ms (${ms.join(', ')})`, problema: mediana(ms) > 700 ? 'took over 700 ms' : '' };
  });
  for (const [nome, caminho, opcoes] of [
    ['answer of 1.5 s with a notice on screen', '/espera?ms=1500&metrica&fluxo', {}],
    ['query opened by an earlier step of the batch', '/espera', {
      pronto: 'Código achado',
      passos: [{ action: 'fill', selector: '#cod', value: '12', blur: true }, { action: 'click', selector: '#outro' }, { action: 'wait', ms: 4000 }],
    }],
    ['request of another call, made just before', '/espera?ms=1500', { prepara: () => lote([{ action: 'click', selector: '#buscar' }]), passos: [{ action: 'click', selector: '#outro' }, { action: 'wait', ms: 4000 }] }],
    ['batch that only waits for the request of the previous call', '/espera?ms=1500', { prepara: () => lote([{ action: 'click', selector: '#buscar' }]), passos: [{ action: 'wait', ms: 4000 }] }],
  ]) {
    await caso(`does not return early: ${nome}`, async () => {
      const e = await espera(caminho, { vezes: 3, ...opcoes });
      // With the CPU full, 2 in 100 return early: Chrome delays the request notice, or the page is late
      // showing the response. A real defect fails in all of them.
      return { numero: e.texto, problema: e.cedo > 1 ? 'came back before the result' : '' };
    });
  }
  await caso('does not return early: the page itself belongs to an analytics service', async () => {
    await ir('/espera?ms=1500', 'http://app.demdex.net');
    await sleep(300);
    const res = await lote([{ action: 'click', selector: '#buscar' }, { action: 'wait', ms: 4000 }], { returnStateAfter: 'text' });
    return { numero: String(res.data.steps[1].value), problema: String(res.data.afterText).includes('Pronto') ? '' : 'came back before the result' };
  });

  for (const [modo, texto, args] of [
    ['tables', 'Peça roda 3', { mode: 'tables' }],
    ['find', 'Levar ao carrinho', { mode: 'find', containsText: 'carrinho|cart' }],
  ]) {
    const acoes = [{ action: 'fill', selector: '#f', value: 'roda' }, { action: 'click', selector: '#ir' }, { action: 'wait', ms: 1500 }];
    await caso(`read: action and ${modo}, in two calls (reference)`, async () => {
      await ir('/tabela');
      gasto = { chamadas: 0, letras: 0, ms: 0 };
      await lote(acoes);
      const res = await ok('chrome_dom_query', { tabId, ...args });
      return { numero: `${gasto.chamadas} calls, ${Math.round(gasto.ms)} ms, ${gasto.letras} characters`, problema: String(res.data).includes(texto) ? '' : 'not found' };
    });
    await caso(`read: action and ${modo}, in one call`, async () => {
      await ir('/tabela');
      gasto = { chamadas: 0, letras: 0, ms: 0 };
      const res = await lote(acoes, { returnStateAfter: modo, ...(args.containsText ? { afterStateContainsText: args.containsText } : {}) });
      const achou = String(res.data?.afterState).includes(texto);
      return { numero: `${gasto.chamadas} call, ${Math.round(gasto.ms)} ms, ${gasto.letras} characters`, problema: achou ? '' : `did not come in the answer: ${String(res.error || res.summary).replace(/\s+/g, ' ').slice(0, 160)}` };
    });
  }

  for (const [nome, seletor, valor, lido] of [
    ['closed shadow DOM', '#fechada', 'Vila Beta', `$('#fechada').valor`],
    ['closed shadow DOM that says it opened', '#expande', 'Vila Beta', `$('#expande').valor`],
    ['option role given by ElementInternals', '#interna', 'Vila Beta', `$('#interna').dataset.valor`],
    ['options without text, only with aria-label', '#cores', 'Verde', `$('#cores').dataset.valor`],
    ['common list that arrives in 1.1 s', '#lenta', 'Vila Beta', `$('#lenta').dataset.valor`],
  ]) {
    for (const cheia of nome.startsWith('common list') || nome === 'closed shadow DOM' ? ['', '?cheia', '?baixo'] : ['']) {
      await caso(`list: ${nome}${cheia === '?cheia' ? ', page with 12 thousand elements' : cheia ? ', in the middle of a scrolled page' : ''}`, async () => {
        const ms = [];
        const cdp = [];
        let cliques = 0;
        let certos = 0;
        let erro = '';
        for (let i = 0; i < 3; i += 1) {
          await ir(`/listas${cheia}`);
          const t0 = performance.now();
          const res = await lote([{ action: 'choose_option', selector: seletor, value: valor }]);
          ms.push(Math.round(performance.now() - t0));
          cdp.push(cdpDaUltima());
          if (!res.ok) erro = String(res.error);
          cliques += await naPagina('window.__n.abre || 0');
          if ((await naPagina(lido)) === valor && (await naPagina(`$('#nativa').value`)) === '') certos += 1;
          else erro ||= 'answered ok without choosing';
        }
        return { numero: `${certos} of 3, ${mediana(ms)} ms (cdp ${mediana(cdp)} ms), ${cliques} clicks on controls`, problema: certos < 3 ? erro.slice(0, 200) : '' };
      });
    }
  }

  await caso('list: an option disabled only by class is not chosen', async () => {
    await ir('/listas');
    const res = await lote([{ action: 'choose_option', selector: '#presa', value: 'Vila Beta' }]);
    const escolhida = await naPagina(`$('#presa').dataset.valor || ''`);
    return { numero: `${res.ok ? 'answered ok' : 'error'}, chosen "${escolhida}"`, problema: res.ok || escolhida ? 'chose the disabled option' : '' };
  });

  await caso('reference: redrawn element, the right one, another similar one or none', async () => {
    const campo = (i) => `[...document.querySelectorAll('#s input')].map((e)=>e.value).join('|') === ${JSON.stringify(['', '', '', ''].map((v, k) => (k === i ? 'x' : v)).join('|'))}`;
    const qtd = (i) => `[...document.querySelectorAll('#t input')].map((e)=>e.value).join('|') === ${JSON.stringify(['', '', ''].map((v, k) => (k === i ? 'x' : v)).join('|'))}`;
    const nada = `[...document.querySelectorAll('input')].every((e)=>!e.value) && !window.__aberto`;
    const fill = (ref) => ({ action: 'fill', ref, value: 'x' });
    const click = (ref) => ({ action: 'click', ref });
    // Target, what the page does before the action, the action and what must be true afterwards.
    const situacoes = [
      ['only a placeholder', (l) => l.includes('Número'), 'campos()', fill, campo(1)],
      ['same label, another placeholder', (l) => l.includes('Dependente') || l.split(' | ')[4] === 'Nome', 'campos()', fill, campo(3), true],
      ['field with the same name on line 3', (l) => l.includes('| qtd |'), 'desenha()', fill, qtd(2), true],
      ['button with the same name on line 2', (l) => l.includes('Abrir'), 'desenha()', click, `window.__aberto==='Item B'`, 1],
      ['list in another order', (l) => l.includes('Abrir'), `registros=['Item C','Item B','Item A'].reverse().slice(1).concat('Item A');desenha()`, click, `window.__aberto==='Item B'`, 1],
      ['line above deleted', (l) => l.includes('Abrir'), `registros=['Item B','Item C'];desenha()`, click, `window.__aberto==='Item B'`, 1],
      ['its own line deleted: must not click another', (l) => l.includes('Abrir'), `registros=['Item A','Item C'];desenha()`, click, nada, 1],
      ['<div> card in another order', (l) => l.includes('Ver'), `produtos=['Régua','Caneta','Caderno'];cartoes()`, click, `window.__aberto==='Caderno'`, 1],
      ['<div> card replaced: must not click', (l) => l.includes('Ver'), `produtos=['Caneta','Borracha','Régua'];cartoes()`, click, nada, 1],
      ['field that gained an asterisk and an error', (l) => l.includes('Vencimento'), `vence('<p>Preencha a data</p>')`, fill, `document.querySelector('#v1').value==='x' && document.querySelector('#v2').value===''`],
      ['record replaced in the same position: must not click', (l) => l.includes('Abrir'), `registros=['Item A','Item D','Item C'];desenha()`, click, nada, 1],
    ];
    const placar = { certo: 0, errado: [], 'não achou': [] };
    for (const [nome, acha, muda, acao, certo, qual] of situacoes) {
      await ir('/refs');
      const estado = String((await ok('chrome_dom_query', { tabId, mode: 'page_state' })).data).split('\n').filter((l) => /^\d+ \| d\d+/.test(l) && acha(l));
      const linha = qual === true ? estado.at(-1) : estado[qual ?? 0];
      assert.ok(linha, `${nome}: the target did not show in the read`);
      await naPagina(`(()=>{${muda};return true})()`);
      const res = await lote([acao(linha.split(' | ')[1])]);
      if (await naPagina(certo)) placar.certo += 1;
      else if (res.ok) placar.errado.push(nome);
      else placar['não achou'].push(nome);
    }
    return {
      numero: `${placar.certo} of ${situacoes.length} right; acted on another element: ${placar.errado.length}; not found: ${placar['não achou'].length}`,
      problema: placar.certo < situacoes.length ? JSON.stringify({ wrong: placar.errado, 'not found': placar['não achou'] }) : '',
    };
  });

  const DATAS = [
    ['native', '#nativa', '2026-04-03', '2026-04-03'],
    ['native, date that does not exist', '#nativa', '2026-02-30', ''],
    ['date and time', '#hora', '2026-04-03T08:30', '2026-04-03T08:30'],
    ['month', '#mes', '2026-04', '2026-04'],
    ['dd/mm/yyyy text with a mask', '#br', '2026-04-03', '03/04/2026'],
    ['MM/DD/YYYY text', '#us', '2026-04-03', '04/03/2026'],
    ['text without a visible format, pt-BR page', '#muda', '2026-04-03', '03/04/2026'],
    ['text without a visible format, "en" page: does not guess', '#muda', '2026-04-03', '', '?en'],
    ['calendar like flatpickr', '#leve', '2026-04-03', '03/04/2026', '', true],
    ['calendar like Ant Design', '#ant', '2026-04-03', '2026-04-03', '', true],
    ['calendar with role=grid', '#grade', '2026-04-03', '03/04/2026', '', true],
    ['calendar, two years earlier', '#grade', '2024-02-29', '29/02/2024', '', true],
    ['calendar of a field that already had the focus', '#grade', '2026-04-03', '03/04/2026', '?foco', true],
    ['time in a field that only shows the date: does not lose it silently', '#br', '2026-04-03T08:30', ''],
    ['field that undoes the date after leaving', '#teimosa', '2026-04-03', null],
  ];
  for (const acao of ['fill', 'set_date']) {
    await caso(`date: ${acao} with ISO date${acao === 'fill' ? ' (reference)' : ''}`, async () => {
      const errados = [];
      const t0 = performance.now();
      for (const [nome, seletor, valor, certo, pagina = '', calendario = false] of DATAS) {
        await ir(`/datas${pagina}`);
        const res = await lote([{ action: acao, selector: seletor, value: valor }]);
        const lido = await naPagina(`$('${seletor}').value`);
        // On a calendar, writing over the field does not count: the component is what holds the date. null:
        // the page does not accept it, and what matters is not answering ok.
        const feito = (certo === null || lido === certo) && Boolean(certo) === res.ok && (!calendario || (await naPagina(`$('${seletor}').escolhida || ''`)) === valor);
        if (await naPagina('window.__n.agenda || 0')) errados.push(`${nome}: clicou na agenda da página`);
        else if (!feito) errados.push(`${nome}: ${res.ok ? 'answered ok' : 'error'}, left "${lido}"${res.ok ? '' : ` (${String(res.error).replace(/\s+/g, ' ').slice(0, 90)})`}`);
      }
      const numero = `${DATAS.length - errados.length} of ${DATAS.length} right in ${Math.round(performance.now() - t0)} ms`;
      return { numero: `${numero}${errados.length ? `\n    ${errados.join('\n    ')}` : ''}`, problema: acao === 'set_date' && errados.length ? 'wrong date or not written' : '' };
    });
  }
} finally {
  await lab.stop();
  srv.closeAllConnections?.();
  srv.close();
}
console.log(`[performance-e2e] ${feitos - falhas}/${feitos} within the limit`);
process.exit(falhas ? 1 : 0);
