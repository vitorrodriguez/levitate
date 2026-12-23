/**
 * Isolated Levitate lab.
 *
 * Starts a daemon and a test Chromium separate from the installation in use: port, configuration folder,
 * token, profile and copy of the extension belong to the lab only.
 *
 *   node scripts/lab.mjs pilot runs the E2E pilot and exits
 *   node scripts/lab.mjs run -- <cmd...> runs a command with the lab up
 *   node scripts/lab.mjs start stays up until Ctrl+C
 *
 * Options: --visible, --on-screen, --safety=<mode>, --no-build-check
 *   --visible browser with a window, outside the screen area. It does not appear, but may take the
 *   keyboard.
 *   --on-screen window in view: disturbs whoever is using the computer, so only with their consent.
 * Environment: LEVITATE_LAB_CHROME, LEVITATE_LAB_PORT, LEVITATE_LAB_CDP_PORT, LEVITATE_LAB_DIR,
 *   LEVITATE_LAB_AGY (fake program in place of the agent), LEVITATE_LAB_LANG (browser language)
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { copyTree } from './copy-tree.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_PORT = 27841;
const REAL_HOST = 'com.levitate.bridge';
export const LAB_HOST = `${REAL_HOST}.lab`;
const PORT = Number(process.env.LEVITATE_LAB_PORT || 27851);
const CDP_PORT = Number(process.env.LEVITATE_LAB_CDP_PORT || 27861);

/** A fake `agy`, to test the panel. The real one would spend the person's quota. */
function labAgent() {
  const fake = process.env.LEVITATE_LAB_AGY;
  if (!fake) return 'agy-desligado-no-laboratorio';
  if (/^agy(\.exe|\.cmd)?$/i.test(path.basename(fake))) {
    throw new Error('[lab] LEVITATE_LAB_AGY cannot be the real agy.');
  }
  return path.resolve(fake);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(label, fn, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await sleep(150);
  }
  throw new Error(`[lab] Timed out: ${label}${last ? ` (${last.message})` : ''}`);
}

function findChromium() {
  const override = process.env.LEVITATE_LAB_CHROME;
  if (override) return override;
  const base =
    process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA || '', 'ms-playwright')
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')
        : path.join(os.homedir(), '.cache', 'ms-playwright');
  const candidates = [
    'chrome-win64/chrome.exe',
    'chrome-win/chrome.exe',
    'chrome-linux64/chrome',
    'chrome-linux/chrome',
    'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
    'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  ];
  const dirs = fs.existsSync(base)
    ? fs.readdirSync(base).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse()
    : [];
  for (const dir of dirs) {
    for (const rel of candidates) {
      const exe = path.join(base, dir, rel);
      if (fs.existsSync(exe)) return exe;
    }
  }
  throw new Error(
    '[lab] Test Chromium not found. Run `npx playwright install chromium` or set LEVITATE_LAB_CHROME.'
  );
}

/**
 * Copies the extension replacing the default port and the Native Messaging program name, so it never looks
 * for the real daemon or receives the token of the installation in use.
 */
function copyExtension(src, dest) {
  copyTree(src, dest);
  const swaps = [
    [String(REAL_PORT), String(PORT)],
    [REAL_HOST, LAB_HOST],
  ];
  const missing = new Set(swaps.map(([from]) => from));
  for (const file of fs.readdirSync(dest, { recursive: true })) {
    const full = path.join(dest, String(file));
    if (!/\.(js|html)$/.test(full)) continue;
    let text = fs.readFileSync(full, 'utf8');
    for (const [from, to] of swaps) {
      if (!text.includes(from)) continue;
      text = text.replaceAll(from, to);
      missing.delete(from);
    }
    fs.writeFileSync(full, text);
  }
  if (missing.size > 0) throw new Error(`[lab] Not found in the built extension: ${[...missing].join(', ')}`);
}

const connections = new Map();
/** Long enough to serve a test that asks in a loop, short enough not to keep a service worker alive. */
const IDLE_MS = 150;

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  const link = { ws, waiting: new Map(), lastId: 0, idle: undefined };
  link.ready = new Promise((res, rej) => {
    ws.once('open', res);
    ws.once('error', rej);
  });
  const end = () => {
    if (connections.get(wsUrl) === link) connections.delete(wsUrl);
    for (const { rej, what } of link.waiting.values()) rej(new Error(`The page closed before answering: ${what}`));
    link.waiting.clear();
  };
  ws.on('close', end);
  ws.on('error', () => {}); // `ready` tells it, and `close` always comes after
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    const asked = link.waiting.get(msg.id);
    if (!asked) return;
    link.waiting.delete(msg.id);
    if (msg.error || msg.result?.exceptionDetails) {
      asked.rej(new Error(JSON.stringify(msg.error || msg.result.exceptionDetails)));
    } else {
      asked.res(msg.result.result.value);
    }
  });
  return link;
}

/**
 * Questions close together share the connection: with one for each, the longest suite uses up the network
 * ports of Windows on a fast machine.
 */
export async function evaluateIn(wsUrl, expression) {
  let link = connections.get(wsUrl);
  if (!link || link.ws.readyState > WebSocket.OPEN) {
    link = connect(wsUrl);
    connections.set(wsUrl, link);
  }
  clearTimeout(link.idle);
  const what = expression.replace(/\s+/g, ' ').slice(0, 120);
  const id = (link.lastId += 1);
  let timer;
  try {
    return await new Promise((res, rej) => {
      link.waiting.set(id, { res, rej, what });
      link.ready.then(() => {
        timer = setTimeout(() => rej(new Error(`No answer from CDP: ${what}`)), 8_000);
        link.ws.send(
          JSON.stringify({
            id,
            method: 'Runtime.evaluate',
            params: { expression, awaitPromise: true, returnByValue: true },
          })
        );
      }, rej);
    });
  } finally {
    clearTimeout(timer);
    link.waiting.delete(id);
    if (link.waiting.size === 0) {
      clearTimeout(link.idle);
      link.idle = setTimeout(() => {
        if (connections.get(wsUrl) === link) connections.delete(wsUrl);
        link.ws.close();
      }, IDLE_MS);
    }
  }
}

/**
 * `beforeBrowser` is the pairing test mode: the lab does not start the daemon or write the token into the
 * extension. The function receives the folders, prepares what it wants before Chromium and may return other
 * extensions to load.
 *
 * `fakeAgentUrl` puts `fake-agent.mjs` in place of the agent, which repeats whatever that address
 * answers. `lang` is the browser language. `chromeArgs` are extra Chromium options.
 *
 * `extensionIn` is the folder, inside the lab's, from which Chromium loads the extension. The update test
 * puts it inside the fake installation, which is what replaces it.
 */
export async function startLab({
  visible = false,
  onScreen = false,
  safety = 'group_auto',
  log = console.log,
  beforeBrowser,
  fakeAgentUrl,
  lang = process.env.LEVITATE_LAB_LANG,
  chromeArgs = [],
  extensionIn = 'extension',
} = {}) {
  if (PORT === REAL_PORT) throw new Error(`[lab] Port ${REAL_PORT} belongs to the installation in use.`);
  // With another lab up, the test would talk to its daemon and fail without saying why.
  const free = () => fetch(`http://127.0.0.1:${PORT}/health`).then(() => false, () => true);
  if (!(await free())) {
    log(`[lab] Another lab is using port ${PORT}; waiting for it to finish.`);
    await until(`port ${PORT} to be free`, free, 300_000);
  }
  const cli = path.join(ROOT, 'packages/bridge/dist/src/cli.js');
  const extDist = path.join(ROOT, 'packages/extension/dist');
  for (const p of [cli, extDist]) {
    if (!fs.existsSync(p)) throw new Error(`[lab] Missing ${path.relative(ROOT, p)}. Run npm run build.`);
  }

  const dir = process.env.LEVITATE_LAB_DIR
    ? path.resolve(process.env.LEVITATE_LAB_DIR)
    : fs.mkdtempSync(path.join(os.tmpdir(), beforeBrowser ? 'levitate-lab ação ' : 'levitate-lab-'));
  const configDir = path.join(dir, 'config');
  const extDir = path.join(dir, extensionIn);
  const profileDir = path.join(dir, 'profile');
  for (const d of [configDir, profileDir]) fs.mkdirSync(d, { recursive: true });
  fs.rmSync(extDir, { recursive: true, force: true });
  copyExtension(extDist, extDir);
  // Test downloads stay in the lab, never in the person's downloads folder.
  const downloadsDir = path.join(dir, 'downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });
  fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
  const prefsFile = path.join(profileDir, 'Default', 'Preferences');
  if (!fs.existsSync(prefsFile)) {
    fs.writeFileSync(
      prefsFile,
      JSON.stringify({ download: { default_directory: downloadsDir, prompt_for_download: false } })
    );
  }

  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify(
      {
        port: PORT,
        token,
        workspaceDir: path.join(configDir, 'workspace'),
        autoLaunchChrome: false,
        // The lab never calls the real agent, which would spend the person's quota.
        agyBinary: fakeAgentUrl ? path.join(ROOT, 'scripts/fake-agent.mjs') : labAgent(),
      },
      null,
      2
    )
  );
  const env = {
    ...process.env,
    AGY_BRIDGE_CONFIG_DIR: configDir,
    LEVITATE_LAB: '1',
    ...(fakeAgentUrl ? { LEVITATE_FAKE_AGENT: fakeAgentUrl } : {}),
  };

  const children = [];
  const endChild = async (child) => {
    if (child.exitCode !== null) return;
    if (process.platform === 'win32') {
      await new Promise((r) => spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).once('exit', r));
    } else {
      child.kill('SIGTERM');
    }
  };
  const stop = async () => {
    for (const child of children.reverse()) await endChild(child);
    await sleep(300);
    if (!process.env.LEVITATE_LAB_DIR) {
      // With the computer busy the browser takes a while to release the files: this does not fail a test.
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 300 });
      } catch (err) {
        console.error(`[lab] Temporary folder not deleted: ${dir} (${err.code})`);
      }
    }
  };

  try {
    const extensionDirs = [extDir];
    if (beforeBrowser) {
      extensionDirs.push(...((await beforeBrowser({ dir, configDir, extDir, env, port: PORT, token })) ?? []));
    } else {
      const daemonLog = fs.openSync(path.join(dir, 'daemon.log'), 'w');
      children.push(spawn(process.execPath, [cli, 'daemon'], { env, stdio: ['ignore', daemonLog, daemonLog] }));
      await until('lab daemon', async () => (await fetch(`http://127.0.0.1:${PORT}/health`)).ok);
    }

    const chrome = findChromium();
    if (/[\\/]Google[\\/]Chrome[\\/]Application[\\/]/i.test(chrome)) {
      throw new Error('[lab] Use a test Chromium, not the installed Chrome.');
    }
    const openBrowser = () =>
      spawn(
        chrome,
        [
          `--user-data-dir=${profileDir}`,
          `--load-extension=${extensionDirs.join(',')}`,
          `--disable-extensions-except=${extensionDirs.join(',')}`,
          `--remote-debugging-port=${CDP_PORT}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--window-size=1280,900',
          ...(lang ? [`--lang=${lang}`] : []),
          ...chromeArgs,
          ...(onScreen ? [] : [visible ? '--window-position=-4000,-4000' : '--headless=new']),
          'about:blank',
        ],
        { stdio: 'ignore' }
      );
    let browser = openBrowser();
    children.push(browser);
    const cdp = `http://127.0.0.1:${CDP_PORT}`;
    // Chromium brings internal extensions with the same file name; the manifest says which one is ours.
    const extensionName = JSON.parse(fs.readFileSync(path.join(extDist, 'manifest.json'), 'utf8')).name;
    const findWorker = async () => {
      const targets = await (await fetch(`${cdp}/json/list`)).json();
      for (const t of targets) {
        if (t.type !== 'service_worker' || !t.url.startsWith('chrome-extension://')) continue;
        // The internal ones go to sleep while they are being asked, and must not hide ours.
        const name = await evaluateIn(
          t.webSocketDebuggerUrl,
          'chrome.runtime?.getManifest ? (chrome.storage ? chrome.runtime.getManifest().name : "") : ""'
        ).catch(() => '');
        if (name === extensionName) return t;
      }
      return null;
    };
    const worker = await until('extension service worker', findWorker);
    const extensionId = new URL(worker.url).host;
    /** Closes and opens the browser on the same profile, as when someone restarts Chrome. */
    const restartBrowser = async () => {
      await endChild(browser);
      await sleep(500);
      browser = openBrowser();
      children.push(browser);
      await until('the browser to come back', () => fetch(`${cdp}/json/version`).then((r) => r.ok));
    };
    if (beforeBrowser) return { dir, env, port: PORT, cdp, token, extensionId, stop, evaluateIn, restartBrowser };
    const settings = { bridgePort: PORT, token, safetyMode: safety, brandMigrated: true };
    // Settings go in through the panel page, the same path a person uses.
    const page = await (
      await fetch(`${cdp}/json/new?${encodeURIComponent(`chrome-extension://${extensionId}/sidepanel.html`)}`, {
        method: 'PUT',
      })
    ).json();
    await until('settings saved in the extension', () =>
      evaluateIn(
        page.webSocketDebuggerUrl,
        `(async () => {
          if (!globalThis.chrome?.storage?.local) return false;
          await chrome.runtime.sendMessage({ type: 'ui:save_settings', patch: ${JSON.stringify(settings)} });
          return true;
        })()`
      )
    );
    await until('extension connected to the daemon', async () => {
      const health = await (await fetch(`http://127.0.0.1:${PORT}/health`)).json();
      return health.extensionConnected === true;
    });
    log(`[lab] Up: daemon ${PORT}, CDP ${CDP_PORT}, extension ${extensionId}${onScreen ? ', window on the screen' : visible ? ', window off the screen' : ', no window'}.`);
    return { dir, env, port: PORT, cdp, token, extensionId, panel: page, stop, evaluateIn };
  } catch (err) {
    const logFile = path.join(dir, 'daemon.log');
    if (fs.existsSync(logFile)) console.error(fs.readFileSync(logFile, 'utf8').slice(-2000));
    await stop();
    throw err;
  }
}

/**
 * Outside agent in the lab: an MCP client connected to the real `agy-chrome-bridge`, over stdio. `client`
 * is the name it claims in `initialize`; `caller`, the `LEVITATE_CALLER` of its registration; `extra`,
 * whatever else is in the environment.
 */
export async function startAgent(lab, { client = 'agente-de-teste', caller, extra = {} } = {}) {
  // Without this folder the server would read the configuration of the installation in use and could start
  // its daemon.
  if (!lab.env?.AGY_BRIDGE_CONFIG_DIR) throw new Error('[lab] agent without the lab folder.');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const env = Object.fromEntries(Object.entries(lab.env).filter(([name]) => !/^LEVITATE_(CALLER|SESSION_ID|PANEL_KEY)$/.test(name)));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'packages/bridge/dist/src/cli.js'), 'mcp'],
    env: { ...env, ...(caller ? { LEVITATE_CALLER: caller } : {}), ...extra },
    stderr: 'ignore',
  });
  const mcp = new Client({ name: client, version: '1.0.0' });
  await mcp.connect(transport);
  return {
    pid: transport.pid,
    /** The response as the agent reads it. `options` are those of the SDK: `signal` and `timeout` give up. */
    async use(tool, args = {}, options) {
      const res = await mcp.callTool({ name: tool, arguments: args }, undefined, options).catch((err) => ({ isError: true, content: [{ text: err.message }] }));
      return { ok: res.isError !== true, text: res.content.map((part) => part.text ?? '').join('\n') };
    },
    close: () => mcp.close(),
  };
}

function runChild(cmd, args, env) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: 'inherit', cwd: ROOT });
    child.once('exit', (code) => resolve(code ?? 1));
    child.once('error', (err) => {
      console.error(`[lab] ${err.message}`);
      resolve(1);
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const split = argv.indexOf('--');
  const own = split >= 0 ? argv.slice(0, split) : argv;
  const rest = split >= 0 ? argv.slice(split + 1) : [];
  const mode = own.find((a) => !a.startsWith('--')) || 'pilot';
  const lab = await startLab({
    visible: own.includes('--visible'),
    onScreen: own.includes('--on-screen'),
    safety: own.find((a) => a.startsWith('--safety='))?.split('=')[1] || 'group_auto',
  });
  let code = 0;
  try {
    if (mode === 'pilot') {
      code = await runChild(process.execPath, ['scripts/pilot-e2e.mjs', '--require-live'], lab.env);
    } else if (mode === 'run' && rest.length > 0) {
      code = await runChild(rest[0], rest.slice(1), lab.env);
    } else if (mode === 'start') {
      console.log('[lab] Ctrl+C to stop.');
      await new Promise((r) => process.once('SIGINT', r));
    } else {
      console.error('[lab] Uso: lab.mjs pilot | run -- <cmd> | start');
      code = 2;
    }
  } finally {
    await lab.stop();
  }
  process.exit(code);
}
