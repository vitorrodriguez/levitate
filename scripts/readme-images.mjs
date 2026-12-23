/**
 * Draws the images of the README, in the isolated lab: `node scripts/readme-images.mjs`.
 *
 * The shop is invented and served from this file. The agent is scripted (`fake-agent.mjs`), so the
 * words are written here, but the panel, the approval request and every click are the real program
 * working on a real page. The tab and the panel are captured separately and placed side by side,
 * because Chrome does not let anyone capture its side panel together with the page.
 *
 *   --only=demo|stills   part of the work
 *   --out=<folder>       default: docs/images
 *   --keep=<folder>      also keeps the frames of the animation
 * Needs `ffmpeg` in the PATH, only for the animation.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { evaluateIn, startAgent, startLab, until } from './lab.mjs';

const option = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=').slice(1).join('=') || '';
const ONLY = option('only');
const OUT = path.resolve(option('out') || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'images'));
const KEEP = option('keep');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const J = JSON.stringify;

const SITE = 'pinekettle.example';
/** Sizes in the final picture. GitHub shows a README about 840 px wide. */
const PAGE = { width: 552, height: 560 };
const PANEL = { width: 360, height: 560 };
/** Pixels for each point, so that the text stays sharp on dense screens. */
const SCALE = 2;

// ---------------------------------------------------------------- the shop

const COFFEES = [
  ['Morning Fog', 'Light roast', 13.5, '#d9a566'],
  ['Night Owl', 'Dark roast', 11, '#5b3a29'],
  ['Red Barn', 'Medium roast', 12.75, '#a4552f'],
  ['Deep Harbor', 'Dark roast', 14.25, '#3a2a25'],
];
const money = (value) => `$${value.toFixed(2)}`;
const bag = (color) =>
  `<svg viewBox="0 0 60 76" width="54" height="68" aria-hidden="true"><path d="M8 14h44l4 58a3 3 0 0 1-3 3H7a3 3 0 0 1-3-3z" fill="${color}"/><path d="M8 14l3-11h38l3 11z" fill="${color}" opacity=".72"/><rect x="15" y="32" width="30" height="24" rx="3" fill="#fbf6ec"/><path d="M30 37c5 3 5 11 0 14-5-3-5-11 0-14z" fill="${color}"/></svg>`;
/** The cart sits on the left: on the right, the notice that Levitate draws on the page would cover it. */
const page = (title, body, script = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><link rel="icon" href="data:,">
<style>*{box-sizing:border-box}body{margin:0;font:15px/1.45 "Segoe UI",system-ui,sans-serif;color:#2b2622;background:#fbf7f0}
header{display:flex;align-items:center;gap:10px;padding:14px 22px;background:#fff;border-bottom:1px solid #e9dfd0}
header b{font:600 19px Georgia,serif;letter-spacing:.01em;margin-right:10px}header a{color:#2b2622;text-decoration:none;font-weight:600;border:1px solid #d9cbb5;border-radius:999px;padding:6px 14px}
main{padding:20px 22px}h1{font:600 23px Georgia,serif;margin:0 0 14px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}.item{display:flex;gap:14px;background:#fff;border:1px solid #ece2d3;border-radius:12px;padding:14px}
.item h2{font-size:16px;margin:0}.item p{margin:1px 0 6px;color:#6f6459}.item strong{display:block;margin-bottom:8px;font-size:16px}
button{font:600 14px "Segoe UI",system-ui,sans-serif;color:#fff;background:#2f6b4f;border:0;border-radius:8px;padding:8px 14px}
.cart{background:#fff;border:1px solid #ece2d3;border-radius:12px;padding:6px 18px 18px;max-width:430px}.row{display:flex;justify-content:space-between;padding:12px 0;border-bottom:1px solid #f0e8db}
.total{font-weight:700;border:0;font-size:17px}.cart button{width:100%;padding:11px;margin-top:4px}</style></head><body>
<header><b>Pine &amp; Kettle</b><a href="/cart" id="cart">Cart (<span id="n">0</span>)</a></header><main>${body}</main>
<script>const n=()=>JSON.parse(localStorage.cart||'{}');const show=()=>{document.getElementById('n').textContent=Object.values(n()).reduce((a,b)=>a+b,0)};show();
function add(id){const c=n();c[id]=(c[id]||0)+1;localStorage.cart=JSON.stringify(c);show()}${script}</script></body></html>`;
const PAGES = {
  '/': () =>
    page('Coffee · Pine & Kettle', `<h1>Whole bean coffee, 12 oz</h1><div class="grid">${COFFEES.map(([name, roast, price, color], i) =>
      `<article class="item">${bag(color)}<div><h2>${name}</h2><p>${roast}</p><strong>${money(price)}</strong><button onclick="add(${i})" aria-label="Add ${name} to cart">Add to cart</button></div></article>`).join('')}</div>`),
  '/cart': () =>
    page('Your cart · Pine & Kettle', '<h1>Your cart</h1><div class="cart" id="c"></div>',
      `const all=${J(COFFEES.map(([name, , price]) => [name, price]))};const m=(v)=>'$'+v.toFixed(2);let t=0;
       document.getElementById('c').innerHTML=Object.entries(n()).map(([i,q])=>{t+=q*all[i][1];return '<div class="row"><span>'+q+' × '+all[i][0]+'</span><span>'+m(q*all[i][1])+'</span></div>'}).join('')
       +'<div class="row"><span>Shipping</span><span>Free</span></div><div class="row total"><span>Total</span><span>'+m(t)+'</span></div><button id="order">Place order</button>';`),
};
const shop = http.createServer((req, res) => {
  const found = PAGES[new URL(req.url || '/', 'http://x').pathname];
  res.writeHead(found ? 200 : 404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(found ? found() : '');
});
await new Promise((r) => shop.listen(0, '127.0.0.1', r));

// ---------------------------------------------------------------- the scripted agent

const turns = [];
let seen = 0;
const agent = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.flushHeaders();
    turns.push(new Turn(JSON.parse(body), res));
  });
});
await new Promise((r) => agent.listen(0, '127.0.0.1', r));

/** One message of the person and what the agent does about it, in the format the `agy` uses. */
class Turn {
  constructor({ sessionId, panelKey }, res) {
    Object.assign(this, { sessionId, panelKey, res, steps: 0, said: '' });
    this.line({ event: 'init', conversation_id: `talk-${sessionId}`, init: { model: 'demo' } });
  }
  line(data) {
    this.res.write(`${J(data)}\n`);
  }
  async say(text) {
    for (const piece of text.match(/\*\*.+?\*\*\S*\s*|\S+\s*|\s+/g)) {
      this.said += piece;
      this.line({ event: 'step_update', step_update: { step_type: 'agent_response', state: 'ACTIVE', text_delta: piece } });
      await sleep(35);
    }
  }
  /** Uses the tool for real and tells the panel how it went. `mayFail`: the person can say no. */
  async use(tool, args, mayFail = false) {
    this.steps += 1;
    const step = (state, extra = {}) =>
      this.line({
        event: 'step_update',
        step_update: {
          step_index: this.steps,
          step_type: 'mcp_tool',
          state,
          tool_info: { name: 'call_mcp_tool', parameters: { ServerName: 'agy-chrome-bridge', ToolName: tool, Arguments: args }, ...extra },
        },
      });
    step('ACTIVE');
    const res = await rpc(tool, args, { caller: 'sidepanel', sessionId: this.sessionId, panelKey: this.panelKey });
    step(res.ok ? 'DONE' : 'ERROR', res.ok ? {} : { error: { message: res.error || res.summary } });
    if (!res.ok && !mayFail) throw new Error(`${tool}: ${res.error || res.summary}`);
    return res;
  }
  end() {
    this.line({ event: 'result', conversation_id: `talk-${this.sessionId}`, result: { status: 'SUCCESS', response: this.said } });
    this.res.end();
  }
}

// ---------------------------------------------------------------- browser

/** A CDP connection that stays open: the emulated size lasts only while it does. */
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, rej) => ws.once('open', r).once('error', rej));
  const waiting = new Map();
  let id = 0;
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    waiting.get(msg.id)?.(msg);
    waiting.delete(msg.id);
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const n = (id += 1);
      const timer = setTimeout(() => reject(new Error(`no answer: ${method}`)), 15_000);
      waiting.set(n, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`${method}: ${msg.error.message}`));
        else resolve(msg.result);
      });
      ws.send(J({ id: n, method, params }));
    });
  return {
    send,
    size: ({ width, height }) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: SCALE, mobile: false }),
    shot: async (params = {}) => (await send('Page.captureScreenshot', { format: 'png', ...params })).data,
    close: () => ws.close(),
  };
}

let lab;
const targets = async () => (await fetch(`${lab.cdp}/json/list`)).json();
const isPanel = (t) => t.type === 'page' && t.url.endsWith('/sidepanel.html') && t.id !== lab.panel.id;
async function rpc(tool, args = {}, extra = {}) {
  const res = await fetch(`http://127.0.0.1:${lab.port}/rpc/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lab.token}` },
    body: J({ tool, args, caller: 'readme-images', sessionId: 'prepare', pid: spawnSync(process.execPath, ['--version']).pid, ...extra }),
  });
  return res.json();
}

/** The lab, one tab with the shop and the real side panel beside it. */
async function open(lang) {
  lab = await startLab({
    fakeAgentUrl: `http://127.0.0.1:${agent.address().port}/`,
    lang,
    safety: 'confirm_sensitive',
    chromeArgs: [
      `--host-resolver-rules=MAP ${SITE} 127.0.0.1:${shop.address().port}`,
      '--disable-features=HttpsUpgrades,HttpsFirstBalancedMode,HttpsFirstBalancedModeAutoEnable',
      '--hide-scrollbars',
      `--force-device-scale-factor=${SCALE}`,
      '--screen-info={4000x3000}',
    ],
  });
  const opened = await rpc('chrome_open_tab', { url: `http://${SITE}/`, returnStateAfter: 'none' });
  if (!opened.ok) throw new Error(opened.error || opened.summary);
  const tabId = opened.data.tabId;
  const setup = (code) => evaluateIn(lab.panel.webSocketDebuggerUrl, code);
  const windowId = await setup(`chrome.tabs.update(${tabId}, { active: true }).then((t) => t.windowId)`);
  const lever = await connect(lab.panel.webSocketDebuggerUrl);
  await lever.send('Runtime.evaluate', { expression: `chrome.sidePanel.open({ windowId: ${windowId} })`, awaitPromise: true, userGesture: true });
  lever.close();
  const panelTarget = await until('the panel', async () => (await targets()).find(isPanel));
  const js = (code) => evaluateIn(panelTarget.webSocketDebuggerUrl, code);
  await until('the panel to load', () => js(`Boolean(document.getElementById('group-pill')?.textContent.includes('Levitate'))`));
  const tabTarget = await until('the shop', async () => (await targets()).find((t) => t.url.startsWith(`http://${SITE}/`)));
  const [tab, panel] = [await connect(tabTarget.webSocketDebuggerUrl), await connect(panelTarget.webSocketDebuggerUrl)];
  await panel.size(PANEL);
  // The tab gets its size from the window: with an emulated one, real mouse clicks land elsewhere.
  for (let i = 0; i < 4; i += 1) {
    const [w, h] = await evaluateIn(tabTarget.webSocketDebuggerUrl, '[innerWidth, innerHeight]');
    if (w === PAGE.width && h === PAGE.height) break;
    await setup(`chrome.windows.get(${windowId}).then((x) => chrome.windows.update(${windowId}, { width: x.width + ${PAGE.width - w}, height: x.height + ${PAGE.height - h} })).then(() => true)`);
    await sleep(500);
  }
  const input = (text) => js(`(() => { const f = document.getElementById('chat-input'); f.value = ${J(text)}; f.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  return {
    tabId, tab, panel, js, setup,
    click: (selector) => js(`(document.querySelector(${J(selector)}).click(), true)`),
    theme: async (name) => {
      await js(`chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: { theme: '${name}' } })`);
      await js(`(levitateApplyTheme('${name}'), new Promise((r) => setTimeout(() => r(true), 300)))`);
    },
    async type(text) {
      for (let i = 3; i < text.length; i += 3) {
        await input(text.slice(0, i));
        await sleep(40);
      }
      await input(text);
      await sleep(350);
    },
    async send(text) {
      await input(text);
      await js(`(document.getElementById('chat-form').requestSubmit(), true)`);
      await until('the agent to get the message', () => turns.length > seen);
      return turns[seen++];
    },
    approval: () => until('the approval request', () => js(`!document.getElementById('approval-banner').classList.contains('hidden')`)),
    idle: () => until('the end of the turn', async () => !(await js(`document.getElementById('btn-send').classList.contains('running')`))),
    /** Empties the cart and goes back to the shelf. */
    async restart() {
      await evaluateIn(tabTarget.webSocketDebuggerUrl, `(localStorage.clear(), location.href = '/', true)`);
      await js(`(document.getElementById('btn-new-chat').click(), true)`);
      await sleep(700);
    },
    async close() {
      tab.close();
      panel.close();
      await lab.stop();
    },
  };
}

// ---------------------------------------------------------------- the animation

const CHROME = {
  light: { bar: '#dfe3ea', tab: '#ffffff', text: '#1f2328', muted: '#5b6370', field: '#eef1f5', line: '#cfd5de', chip: '#2f62c9' },
  dark: { bar: '#1b1c20', tab: '#33353c', text: '#ececec', muted: '#a8adba', field: '#24262c', line: '#3a3d45', chip: '#8fb4f8' },
};
const BAR = 72;
const FRAME = { width: PAGE.width + PANEL.width + 1, height: PAGE.height + BAR };

/** A drawn browser window around the two captures. */
function stage(theme) {
  const c = CHROME[theme];
  return `<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box}body{margin:0;width:${FRAME.width}px;height:${FRAME.height}px;overflow:hidden;background:${c.bar};color:${c.text};font:13px "Segoe UI",system-ui,sans-serif}
  .tabs{height:36px;display:flex;align-items:flex-end;gap:7px;padding:0 12px}.chip{background:${c.chip};color:${theme === 'light' ? '#fff' : '#151619'};border-radius:7px;padding:3px 9px;font-weight:600;margin-bottom:5px}
  .tab{background:${c.tab};border-radius:9px 9px 0 0;padding:7px 16px;box-shadow:inset 0 2px ${c.chip}}.bar{height:36px;background:${c.tab};display:flex;align-items:center;gap:14px;padding:0 14px;color:${c.muted};border-bottom:1px solid ${c.line}}
  .url{flex:1;background:${c.field};border-radius:999px;padding:4px 14px;color:${c.text}}.body{display:flex}.body img{display:block}#panel{border-left:1px solid ${c.line};box-sizing:content-box}</style>
  <div class="tabs"><span class="chip">Levitate</span><span class="tab" id="title"></span></div><div class="bar"><span>←</span><span>→</span><span>↻</span><span class="url" id="url"></span></div>
  <div class="body"><img id="page" width="${PAGE.width}" height="${PAGE.height}"><img id="panel" width="${PANEL.width}" height="${PANEL.height}"></div>`;
}

/** Captures both sides as fast as they come, with the time of each frame. */
function record(scene) {
  const frames = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const at = Date.now();
      const [page, panel, place] = await Promise.all([
        scene.tab.shot(),
        scene.panel.shot(),
        scene.tab.send('Runtime.evaluate', { expression: 'JSON.stringify([document.title, location.host + location.pathname])', returnByValue: true }),
      ]).catch(() => []);
      if (panel) frames.push({ at, page, panel, place: JSON.parse(place.result.value) });
      await sleep(Math.max(0, 100 - (Date.now() - at)));
    }
  })();
  return {
    frames,
    stop: async () => {
      running = false;
      await loop;
    },
  };
}

const ASK = 'Find the cheapest dark roast here and put two bags in my cart.';
const ORDER = 'Great. Now place the order.';

/** The same short story in every picture: compare, fill the cart, and stop to ask before paying. */
async function story(scene, { typing = false } = {}) {
  if (typing) await scene.type(ASK);
  const turn = await scene.send(ASK);
  await sleep(700);
  await turn.use('chrome_dom_query', { tabId: scene.tabId, mode: 'page_state' });
  await sleep(500);
  const add = { action: 'click', textMatch: 'Add Night Owl to cart' };
  await turn.use('chrome_dom_action', {
    tabId: scene.tabId,
    actions: [add, { action: 'wait', ms: 700, exact: true }, add, { action: 'wait', ms: 700, exact: true }],
  });
  await turn.use('chrome_click', { tabId: scene.tabId, selector: '#cart' });
  await until('the cart', async () => (await targets()).some((t) => t.url === `http://${SITE}/cart`));
  await sleep(400);
  await turn.say('**Night Owl** is the cheapest dark roast.\n\n| Dark roast | Price |\n| --- | --- |\n| Night Owl | $11.00 |\n| Deep Harbor | $14.25 |\n\nTwo bags are in your cart: **$22.00**, free shipping. I have not ordered anything.');
  turn.end();
  await scene.idle();
}

async function orderAndWait(scene, { typing = false, words = ORDER } = {}) {
  if (typing) await scene.type(words);
  const turn = await scene.send(words);
  await sleep(500);
  const click = turn.use('chrome_click', { tabId: scene.tabId, selector: '#order' }, true);
  await scene.approval();
  return { turn, click };
}

/** Answers no, so that every picture starts from the same place. */
async function refuse(scene, { turn, click }) {
  await scene.click('#approval-banner .btn-danger');
  await click;
  await turn.say('Nothing was ordered.');
  turn.end();
  await scene.idle();
}

async function compose(frames, theme, folder) {
  // A window of its own: in the one of the shop, the picture would be cut at the size of the tab.
  const browser = await connect((await (await fetch(`${lab.cdp}/json/version`)).json()).webSocketDebuggerUrl);
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', newWindow: true, width: FRAME.width + 40, height: FRAME.height + 160 });
  const view = await connect((await targets()).find((t) => t.id === targetId).webSocketDebuggerUrl);
  await view.size(FRAME);
  const run = (expression) => view.send('Runtime.evaluate', { expression, awaitPromise: true });
  await run(`(document.open(), document.write(${J(stage(theme))}), document.close())`);
  const list = [];
  let before = '';
  for (const [i, { at, page, panel, place }] of frames.entries()) {
    const until = frames[i + 1]?.at ?? at + 100;
    if (page + panel === before) {
      list.at(-1).ms += until - at;
      continue;
    }
    before = page + panel;
    await run(`(async () => { const put = (id, data) => { const e = document.getElementById(id); e.src = 'data:image/png;base64,' + data; return e.decode(); };
      document.getElementById('title').textContent = ${J(place[0])}; document.getElementById('url').textContent = ${J(place[1].replace(/\/$/, ''))};
      await Promise.all([put('page', ${J(page)}), put('panel', ${J(panel)})]);
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))); })()`);
    // The first picture of a new window can still have the old size, with the scene cut and repeated.
    if (!list.length) for (let n = 0; n < 3; n += 1) await view.shot().then(() => sleep(150));
    const file = `${String(i).padStart(4, '0')}.png`;
    fs.writeFileSync(path.join(folder, file), Buffer.from(await view.shot(), 'base64'));
    list.push({ file, ms: until - at });
  }
  await browser.send('Target.closeTarget', { targetId });
  view.close();
  browser.close();
  return list;
}

function writeGif(folder, list, file) {
  const text = list.map(({ file: name, ms }) => `file '${name}'\nduration ${(ms / 1000).toFixed(3)}`).join('\n');
  // ffmpeg ignores the time of the last picture unless it is named again.
  fs.writeFileSync(path.join(folder, 'frames.txt'), `${text}\nfile '${list.at(-1).file}'\n`);
  const res = spawnSync(
    'ffmpeg',
    ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', 'frames.txt', '-vf',
      'fps=10,mpdecimate=hi=1:lo=1:frac=0,split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle',
      '-fps_mode', 'vfr', '-map_metadata', '-1', '-fflags', '+bitexact', '-loop', '0', 'demo.gif'],
    { cwd: folder, encoding: 'utf8' }
  );
  if (res.status !== 0) throw new Error(`ffmpeg: ${res.error?.message ?? res.stderr}`);
  fs.copyFileSync(path.join(folder, 'demo.gif'), file);
  console.log(`${path.basename(file)}: ${list.length} frames, ${(list.reduce((a, f) => a + f.ms, 0) / 1000).toFixed(1)} s, ${(fs.statSync(file).size / 1e6).toFixed(2)} MB`);
}

async function demo(scene, theme) {
  await scene.restart();
  await scene.theme(theme);
  const film = record(scene);
  await sleep(500);
  await story(scene, { typing: true });
  await sleep(2_200);
  const waiting = await orderAndWait(scene, { typing: true });
  await sleep(4_000);
  await film.stop();
  await refuse(scene, waiting);
  const folder = KEEP ? path.resolve(KEEP, theme) : fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-readme-'));
  fs.mkdirSync(folder, { recursive: true });
  try {
    writeGif(folder, await compose(film.frames, theme, folder), path.join(OUT, `demo-${theme}.gif`));
  } finally {
    if (!KEEP) fs.rmSync(folder, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- the still pictures

async function still(scene, name, height, themes = ['light', 'dark']) {
  await scene.panel.size({ width: 380, height });
  if (await scene.js(`!document.getElementById('agent-view').classList.contains('hidden')`)) await scene.js('(document.activeElement.blur(), true)');
  for (const theme of themes) {
    await scene.theme(theme);
    const file = path.join(OUT, themes.length > 1 ? `${name}-${theme}.png` : `${name}.png`);
    fs.writeFileSync(file, Buffer.from(await scene.panel.shot(), 'base64'));
    console.log(`${path.basename(file)}: ${(fs.statSync(file).size / 1e3).toFixed(0)} KB`);
  }
  await scene.panel.size(PANEL);
}

async function stills(scene) {
  await scene.restart();
  await still(scene, 'ready', 480);
  await story(scene);
  const waiting = await orderAndWait(scene);
  await still(scene, 'approval', 560);
  await refuse(scene, waiting);

  await scene.restart();
  const claude = await startAgent(lab, { client: 'claude-code' });
  const go = async (tool, args) => {
    const res = await claude.use(tool, { tabId: scene.tabId, ...args });
    if (!res.ok) throw new Error(res.text);
  };
  await go('chrome_dom_query', { mode: 'page_state' });
  await go('chrome_dom_query', { mode: 'find', containsText: 'dark roast' });
  await go('chrome_dom_action', { actions: [{ action: 'click', textMatch: 'Add Deep Harbor to cart' }] });
  await go('chrome_click', { selector: '#cart' });
  await go('chrome_read_page', {});
  await scene.click('#btn-history');
  await until('the agent in the list', () => scene.js(`Boolean(document.querySelector('#agent-list .session-open'))`));
  await scene.click('#agent-list .session-open');
  await until('its screen', () => scene.js(`!document.getElementById('agent-view').classList.contains('hidden')`));
  const busy = go('chrome_dom_action', { actions: [{ action: 'wait', ms: 6_000, exact: true }] });
  await sleep(600);
  await still(scene, 'other-agent', 480);
  await busy;
  await claude.close();
}

/** The one picture in Portuguese, for README.pt-BR.md. */
async function portuguese(scene) {
  await scene.restart();
  const ask = 'Ache a torra escura mais barata e ponha dois pacotes no carrinho.';
  const turn = await scene.send(ask);
  await turn.use('chrome_dom_query', { tabId: scene.tabId, mode: 'page_state' });
  const add = { action: 'click', textMatch: 'Add Night Owl to cart' };
  await turn.use('chrome_dom_action', { tabId: scene.tabId, actions: [add, add] });
  await turn.use('chrome_click', { tabId: scene.tabId, selector: '#cart' });
  await turn.say('A torra escura mais barata é a **Night Owl**, a US$ 11,00. Os dois pacotes estão no carrinho: **US$ 22,00**, com frete grátis. Não fiz o pedido.');
  turn.end();
  await scene.idle();
  const waiting = await orderAndWait(scene, { words: 'Ótimo. Agora faça o pedido.' });
  await still(scene, 'approval.pt-BR', 560, ['light']);
  await refuse(scene, waiting);
}

// ---------------------------------------------------------------- run

fs.mkdirSync(OUT, { recursive: true });
let failed = false;
for (const [lang, work] of [
  ['en-US', async (scene) => {
    if (ONLY !== 'stills') for (const theme of ['light', 'dark']) await demo(scene, theme);
    if (ONLY !== 'demo') await stills(scene);
  }],
  ['pt-BR', ONLY === 'demo' ? null : portuguese],
]) {
  if (!work) continue;
  let scene;
  try {
    scene = await open(lang);
    await work(scene);
  } catch (err) {
    failed = true;
    console.error(err);
  } finally {
    if (scene) await scene.close();
    else await lab?.stop();
  }
}
shop.close();
agent.closeAllConnections();
agent.close();
process.exit(failed ? 1 : 0);
