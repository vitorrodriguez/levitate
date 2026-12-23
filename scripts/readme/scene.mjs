/** The scripted agent, and the lab with one tab and the real side panel beside it. */
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { WebSocket } from 'ws';
import { evaluateIn, startLab, until } from '../lab.mjs';
import { J, SCALE, sleep } from './common.mjs';
import { MARKET, SITE, shop } from './shop.mjs';

/** Sizes in the final picture. GitHub shows a README about 840 px wide. */
export const PAGE = { width: 552, height: 560 };
export const PANEL = { width: 360, height: 560 };

// ---------------------------------------------------------------- the scripted agent

export const turns = [];
let seen = 0;
const expected = [];
/** The next message of the person, without the delay of asking again and again. */
export const nextTurn = () => new Promise((r) => (turns.length > seen ? r(turns[seen++]) : expected.push(r)));
export const agent = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.flushHeaders();
    turns.push(new Turn(JSON.parse(body), res));
    if (expected.length) expected.shift()(turns[seen++]);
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
export async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((r, rej) => ws.once('open', r).once('error', rej));
  const waiting = new Map();
  const on = {};
  let id = 0;
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.method) on[msg.method]?.(msg.params);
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
    on,
    size: ({ width, height }) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: SCALE, mobile: false }),
    shot: async (params = {}) => (await send('Page.captureScreenshot', { format: 'png', ...params })).data,
    close: () => ws.close(),
  };
}

export let lab;
/** Asked once: starting a process for each call would count as time of the browser. */
const pid = spawnSync(process.execPath, ['--version']).pid;
export const targets = async () => (await fetch(`${lab.cdp}/json/list`)).json();
const isPanel = (t) => t.type === 'page' && t.url.endsWith('/sidepanel.html') && t.id !== lab.panel.id;
export async function rpc(tool, args = {}, extra = {}) {
  const res = await fetch(`http://127.0.0.1:${lab.port}/rpc/tool`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lab.token}` },
    body: J({ tool, args, caller: 'readme-images', sessionId: 'prepare', pid, ...extra }),
  });
  return res.json();
}

/** The lab, one tab with the shop and the real side panel beside it. */
export async function open(lang, { page: pageSize = PAGE, panel: panelSize = PANEL, start = `http://${SITE}/` } = {}) {
  lab = await startLab({
    fakeAgentUrl: `http://127.0.0.1:${agent.address().port}/`,
    lang,
    safety: 'confirm_sensitive',
    chromeArgs: [
      `--host-resolver-rules=${[SITE, MARKET].map((host) => `MAP ${host} 127.0.0.1:${shop.address().port}`).join(',')}`,
      '--disable-features=HttpsUpgrades,HttpsFirstBalancedMode,HttpsFirstBalancedModeAutoEnable',
      '--hide-scrollbars',
      `--force-device-scale-factor=${SCALE}`,
      '--screen-info={4000x3000}',
    ],
  });
  const opened = await rpc('chrome_open_tab', { url: start, returnStateAfter: 'none' });
  if (!opened.ok) throw new Error(opened.error || opened.summary);
  const tabId = opened.data.tabId;
  const setup = (code) => evaluateIn(lab.panel.webSocketDebuggerUrl, code);
  const windowId = await setup(`chrome.tabs.update(${tabId}, { active: true }).then((t) => t.windowId)`);
  const lever = await connect(lab.panel.webSocketDebuggerUrl);
  await lever.send('Runtime.evaluate', { expression: `chrome.sidePanel.open({ windowId: ${windowId} })`, awaitPromise: true, userGesture: true });
  lever.close();
  const panelTarget = await until('the panel', async () => (await targets()).find(isPanel));
  const js = (code) => evaluateIn(panelTarget.webSocketDebuggerUrl, code);
  await until('the panel to load', () => js(`Boolean(document.getElementById('group-pill')?.textContent.trim())`));
  const tabTarget = await until('the shop', async () => (await targets()).find((t) => t.url.startsWith(start)));
  const [tab, panel] = [await connect(tabTarget.webSocketDebuggerUrl), await connect(panelTarget.webSocketDebuggerUrl)];
  await panel.size(panelSize);
  // The tab gets its size from the window: with an emulated one, real mouse clicks land elsewhere.
  for (let i = 0; i < 4; i += 1) {
    const [w, h] = await evaluateIn(tabTarget.webSocketDebuggerUrl, '[innerWidth, innerHeight]');
    if (w === pageSize.width && h === pageSize.height) break;
    await setup(`chrome.windows.get(${windowId}).then((x) => chrome.windows.update(${windowId}, { width: x.width + ${pageSize.width - w}, height: x.height + ${pageSize.height - h} })).then(() => true)`);
    await sleep(500);
  }
  const input = (text) => js(`(() => { const f = document.getElementById('chat-input'); f.value = ${J(text)}; f.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  return {
    tabId, tab, panel, js, setup, windowId,
    pageSize, panelSize,
    /** Runs code in the page of the tab, not in the panel. */
    inTab: (code) => evaluateIn(tabTarget.webSocketDebuggerUrl, code),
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
