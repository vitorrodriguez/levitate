/**
 * Pairing through Chrome, live in the lab's Chromium: `npm run test:pairing`.
 *
 * Windows only. Registers the program under its own name (`com.levitate.bridge.lab`) in the Chromium key in
 * HKCU and deletes that key at the end, including when it fails. Never uses the Google Chrome key or the
 * name of the real installation.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { copyTree } from './copy-tree.mjs';
import { LAB_HOST, evaluateIn, startLab, until } from './lab.mjs';

if (process.platform !== 'win32') {
  console.log('[pairing-e2e] Windows only; skipped.');
  process.exit(0);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY_ROOT = 'HKCU\\Software\\Chromium\\NativeMessagingHosts';
const KEY = `${REGISTRY_ROOT}\\${LAB_HOST}`;
assert.ok(LAB_HOST.endsWith('.lab'));

const load = (file) => import(pathToFileURL(path.join(ROOT, 'packages/bridge/dist/src', file)).href);
const { createRealContext } = await load('install-context.js');
const { runSetup } = await load('setup.js');
const { runUninstall } = await load('uninstall.js');
const { runDoctor } = await load('doctor.js');
const { requestDaemon } = await load('daemon-client.js');
const { encodeMessage } = await load('native-host.js');

const keyExists = () => spawnSync('reg.exe', ['query', KEY], { windowsHide: true }).status === 0;
/** Folders of the key that did not exist: they are ours, and are removed if left empty. */
const createdParents = [REGISTRY_ROOT, 'HKCU\\Software\\Chromium'].filter(
  (k) => spawnSync('reg.exe', ['query', k], { windowsHide: true }).status !== 0
);
function removeKey() {
  spawnSync('reg.exe', ['delete', KEY, '/f'], { windowsHide: true });
  for (const parent of createdParents) {
    const query = spawnSync('reg.exe', ['query', parent], { windowsHide: true, encoding: 'utf8' });
    if (query.status === 0 && !query.stdout.trim()) spawnSync('reg.exe', ['delete', parent, '/f'], { windowsHide: true });
  }
}
process.on('exit', removeKey);
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

const results = [];
async function scenario(name, run) {
  const start = Date.now();
  try {
    await run();
    results.push(true);
    console.log(`[pairing-e2e] PASS (${Date.now() - start}ms): ${results.length}. ${name}`);
  } catch (err) {
    results.push(false);
    console.error(`[pairing-e2e] FAILED: ${results.length}. ${name}\n`, err);
  }
}

let ctx;
let lab;
let otherDir;
const target = () => ({ host: '127.0.0.1', port: lab.port, token: config().token });
const configFile = () => path.join(ctx.configDir, 'config.json');
const config = () => JSON.parse(fs.readFileSync(configFile(), 'utf8'));

async function stopDaemon(signedBy = target()) {
  await requestDaemon(signedBy, { method: 'POST', path: '/rpc/shutdown', timeoutMs: 3_000 }).catch(() => {});
  await until('porta livre', async () => !(await fetch(`http://127.0.0.1:${lab.port}/health`).catch(() => null)));
}
const daemonStatus = async () =>
  (await requestDaemon(target(), { method: 'GET', path: '/rpc/status', timeoutMs: 2_000 })).data;
const connected = (timeoutMs) =>
  until('the extension to connect', async () => (await daemonStatus().catch(() => null))?.extensionConnected === true, timeoutMs);

/** Extension page opened as a tab. */
async function openPage(extensionId, file = 'sidepanel.html') {
  const url = `chrome-extension://${extensionId}/${file}`;
  const page = await (await fetch(`${lab.cdp}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
  await until('the extension page', () => evaluateIn(page.webSocketDebuggerUrl, 'Boolean(globalThis.chrome?.runtime?.id)'));
  return page;
}
const send = (page, message) =>
  evaluateIn(page.webSocketDebuggerUrl, `chrome.runtime.sendMessage(${JSON.stringify(message)})`);

function callHost(launcher, origin, message) {
  const res = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${launcher}" ${origin} --parent-window=0"`], {
    input: message,
    windowsHide: true,
    windowsVerbatimArguments: true,
    timeout: 20_000,
  });
  const size = res.stdout.length >= 4 ? res.stdout.readUInt32LE(0) : 0;
  assert.equal(res.stdout.length, 4 + size, 'the program may only write the response');
  assert.equal(res.stderr.toString(), '');
  return JSON.parse(res.stdout.subarray(4).toString('utf8'));
}

try {
  removeKey();
  lab = await startLab({
    beforeBrowser: async ({ dir, configDir, extDir, env, port }) => {
      // Node, CLI and configuration in folders with accent and space. The junction avoids copying
      // node_modules.
      const nodePath = path.join(dir, 'Programas não oficiais', 'node.exe');
      fs.mkdirSync(path.dirname(nodePath), { recursive: true });
      fs.copyFileSync(process.execPath, nodePath, fs.constants.COPYFILE_FICLONE);
      const install = path.join(dir, 'Instalação do João 100%');
      fs.symlinkSync(ROOT, install, 'junction');

      const real = createRealContext({}, env);
      // Nothing from the person's profile: agents, autostart and scheduled task are left out.
      const profile = path.join(dir, 'João da Silva');
      ctx = {
        ...real,
        homeDir: profile,
        claudeJsonPath: path.join(profile, '.claude.json'),
        agyConfigPath: path.join(profile, 'mcp_config.json'),
        startupDir: path.join(profile, 'Inicializar'),
        extensionDir: extDir,
        findProgram: (name) => (['agy', 'claude', 'schtasks'].includes(name) ? null : real.findProgram(name)),
        configDir,
        nodePath,
        cliPath: path.join(install, 'packages', 'bridge', 'dist', 'src', 'cli.js'),
        nativeHost: { name: LAB_HOST, registryRoot: REGISTRY_ROOT },
      };
      const setup = await runSetup(ctx, { noAutostart: true, noDaemon: true });
      assert.equal(setup.ok, true, setup.lines.join('\n'));
      assert.equal(config().port, port);
      const check = (await runDoctor(ctx)).checks.find((c) => c.id === 'native-host');
      assert.equal(check?.level, 'ok', check?.message);

      // The same extension with another key: another ID, which the program does not know.
      otherDir = path.join(dir, 'outra extensão');
      copyTree(extDir, otherDir);
      const manifest = JSON.parse(fs.readFileSync(path.join(otherDir, 'manifest.json'), 'utf8'));
      const { publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      manifest.key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
      manifest.name = 'Outra extensão';
      fs.writeFileSync(path.join(otherDir, 'manifest.json'), JSON.stringify(manifest));
      return [otherDir];
    },
  });
  console.log(`[pairing-e2e] Folder: ${path.basename(lab.dir)}, port ${lab.port}, extension ${lab.extensionId}`);
  let page;

  await scenario('extension without token and server stopped: connects on its own, in a folder with accent and space', async () => {
    const { extensionId } = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/release/extension-key.json'), 'utf8'));
    assert.equal(lab.extensionId, extensionId, 'ID fixed by the public key');
    assert.deepEqual(config().allowedExtensionId, [extensionId]);
    await connected(25_000);
    page = await openPage(lab.extensionId);
    const { link } = await send(page, { type: 'ui:get_link_status' });
    assert.equal(link.server, 'running');
    assert.equal(link.extension, 'connected');
  });

  await scenario('a stopped server is started by the extension', async () => {
    await stopDaemon();
    await connected(25_000);
  });

  await scenario('config.json cut by a power failure: Chrome opens, the file is kept and made again, and the extension connects', async () => {
    const before = target();
    // The port stays in the file: without it the default one would be used, which may be of a real installation.
    const cut = `{"host":"127.0.0.1","port":${lab.port},"token":"${before.token.slice(0, 20)}`;
    fs.writeFileSync(configFile(), cut);
    // As when Chrome opens: the interval between two searches starts again.
    await evaluateIn(page.webSocketDebuggerUrl, `chrome.storage.session.remove('levitate_native_pairing')`);
    await stopDaemon(before);
    await connected(25_000);
    assert.equal(config().port, lab.port);
    assert.notEqual(config().token, before.token);
    assert.deepEqual(config().allowedExtensionId, [lab.extensionId]);
    const dir = path.join(ctx.configDir, 'unreadable-config');
    assert.deepEqual(fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')), [cut]);
    const { checks } = await runDoctor(ctx);
    assert.equal(checks.find((c) => c.id === 'config-kept')?.level, 'warn');
    assert.equal(checks.find((c) => c.id === 'config')?.level, 'ok');
  });

  await scenario('a fetch in progress and "start the server" do not drop an agent\'s action', async () => {
    const tool = async (name, args) =>
      (await requestDaemon(target(), { method: 'POST', path: '/rpc/tool', body: { tool: name, args }, timeoutMs: 20_000 })).data;
    const opened = await tool('chrome_open_tab', { returnStateAfter: 'none' });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    // The server comes back through another path while the Chrome program is still working.
    const memory = 'levitate_native_pairing';
    await evaluateIn(page.webSocketDebuggerUrl, `chrome.storage.session.remove('${memory}')`);
    await stopDaemon();
    const env = { ...process.env, AGY_BRIDGE_CONFIG_DIR: ctx.configDir };
    spawn(process.execPath, [ctx.cliPath, 'daemon'], { env, stdio: 'ignore', detached: true, windowsHide: true }).unref();
    await connected(40_000);
    const tries = await evaluateIn(page.webSocketDebuggerUrl, `chrome.storage.session.get('${memory}').then((d) => d['${memory}']?.tries)`);
    assert.ok(tries?.offline, 'a busca precisa ter sido feita');
    const waiting = tool('chrome_wait', { ms: 4_000, exact: true });
    await new Promise((r) => setTimeout(r, 500));
    const start = await send(page, { type: 'ui:start_server' });
    assert.equal(start.ok, true);
    const result = await waiting;
    assert.equal(result.ok, true, JSON.stringify(result));
  });

  await scenario('token changed with the server already restarted: the proof fails and the extension fetches the new one', async () => {
    const before = config().token;
    const env = { ...process.env, AGY_BRIDGE_CONFIG_DIR: ctx.configDir };
    execFileSync(process.execPath, [ctx.cliPath, 'rotate-token'], { env, stdio: 'ignore' });
    assert.notEqual(config().token, before);
    spawn(process.execPath, [ctx.cliPath, 'daemon'], { env, stdio: 'ignore', detached: true, windowsHide: true }).unref();
    await connected(40_000);
    const { state } = await send(page, { type: 'ui:get_state' });
    assert.equal(state.settings.token, config().token);
  });

  await scenario('a fake program on the port neither receives nor hands over a token, and the extension comes back when it leaves', async () => {
    const secret = config().token;
    const heard = [];
    const server = http.createServer((req, res) => {
      heard.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)}`);
      res.end(JSON.stringify({ ok: true, serverNonce: 'a'.repeat(64), proof: 'b'.repeat(64), token: 'e'.repeat(64) }));
    });
    const wss = new WebSocketServer({ server });
    wss.on('connection', (ws, req) => {
      heard.push(JSON.stringify(req.headers));
      ws.on('message', (raw) => {
        heard.push(String(raw));
        ws.send(JSON.stringify({ type: 'auth:paired', token: 'e'.repeat(64) }));
        ws.send(JSON.stringify({ type: 'auth:challenge', protocolVersion: '2.0.0', serverNonce: 'c'.repeat(64), proof: 'd'.repeat(64) }));
        ws.send(JSON.stringify({ type: 'auth:ok', protocolVersion: '2.0.0', extensionId: lab.extensionId }));
      });
    });
    wss.on('error', () => {});
    await stopDaemon();
    // The extension restarts the server on its own: it insists until the port belongs to the fake program.
    await until('the fake program on the port', async () => {
      if (server.listening) return true;
      await new Promise((resolve) => {
        const done = () => resolve();
        server.once('listening', done);
        server.once('error', done);
        server.listen(lab.port, '127.0.0.1');
      });
      if (!server.listening) await stopDaemon().catch(() => {});
      return server.listening;
    });
    try {
      await until('the extension to introduce itself', () => heard.some((h) => h.includes('auth:hello')), 25_000);
      // Without a saved token, the fetch through Chrome comes with the fake program still on the port.
      await send(page, { type: 'ui:save_settings', patch: { token: '' } });
      const start = await send(page, { type: 'ui:start_server' });
      assert.equal(start.ok, false);
      assert.equal(start.link.server, 'port_busy');
      await until('nova recusa', () => heard.filter((h) => h.includes('auth:hello')).length >= 2, 25_000);
      const { state } = await send(page, { type: 'ui:get_state' });
      assert.equal(state.settings.token, secret, 'the token only comes from Chrome');
      assert.notEqual(state.connectionState, 'connected');
      assert.ok(heard.every((h) => !h.includes(secret)), 'the fake program must not see the token');
    } finally {
      for (const c of wss.clients) c.terminate();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
    // Nobody clicks anything: the return is the extension's own doing. Up to one minute, by the alarm.
    spawn(process.execPath, [ctx.cliPath, 'daemon'], {
      env: { ...process.env, AGY_BRIDGE_CONFIG_DIR: ctx.configDir },
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    }).unref();
    await connected(75_000);
  });

  await scenario('a forged origin on the WebSocket does not receive a token', async () => {
    for (const origin of [lab.extensionId, 'b'.repeat(32)]) {
      const got = [];
      await new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${lab.port}/ws`, { headers: { Origin: `chrome-extension://${origin}` } });
        ws.on('open', () =>
          ws.send(JSON.stringify({ type: 'auth:hello', protocolVersion: '2.0.0', clientNonce: 'a'.repeat(64), pairing: true }))
        );
        ws.on('message', (raw) => got.push(String(raw)));
        ws.on('unexpected-response', (_q, res) => (got.push(`HTTP ${res.statusCode}`), resolve()));
        ws.on('error', () => {});
        ws.on('close', resolve);
        setTimeout(() => ws.terminate(), 1_000);
      });
      assert.ok(!got.join().includes(config().token) && !got.join().includes('auth:paired'), got.join());
      assert.match(got.join(), origin === lab.extensionId ? /auth:challenge/ : /HTTP 403/);
    }
    await connected();
  });

  await scenario('another extension ID is refused by Chrome and by the program itself', async () => {
    const targets = await (await fetch(`${lab.cdp}/json/list`)).json();
    let other;
    for (const t of targets.filter((x) => x.type === 'service_worker')) {
      const name = await evaluateIn(t.webSocketDebuggerUrl, 'chrome.runtime?.getManifest?.().name ?? ""');
      if (name === 'Outra extensão') other = new URL(t.url).host;
    }
    assert.ok(other && other !== lab.extensionId, 'the other extension needs to be loaded');
    const otherPage = await openPage(other);
    const error = await evaluateIn(
      otherPage.webSocketDebuggerUrl,
      `chrome.runtime.sendNativeMessage(${JSON.stringify(LAB_HOST)}, { type: 'connect' }).then(() => '', (e) => e.message)`
    );
    assert.match(error, /forbidden/i);
    const { state } = await send(otherPage, { type: 'ui:get_state' });
    assert.equal(state.settings.token, '');
    assert.equal(state.link.startServer, 'setup_needed');

    const launcher = path.join(ctx.configDir, 'native-host', 'levitate-host.bat');
    const ask = encodeMessage({ type: 'connect' });
    assert.deepEqual(callHost(launcher, `chrome-extension://${other}/`, ask), { ok: false, error: 'origin' });
    assert.equal(callHost(launcher, `chrome-extension://${lab.extensionId}/`, ask).ok, true);
    assert.deepEqual(callHost(launcher, `chrome-extension://${lab.extensionId}/`, encodeMessage({ type: 'token' })), {
      ok: false,
      error: 'request',
    });
  });

  await scenario('uninstall with the extension open: the server stops and the extension does not start it again', async () => {
    const res = await runUninstall(ctx, {});
    assert.equal(res.ok, true, res.lines.join('\n'));
    assert.equal(keyExists(), false);
    const start = await send(page, { type: 'ui:start_server' });
    assert.equal(start.ok, false);
    assert.equal(start.link.startServer, 'setup_needed');
    assert.equal(await fetch(`http://127.0.0.1:${lab.port}/health`).catch(() => null), null);
  });
} finally {
  // First the browser and the registry: with both in place, the extension would start the server again.
  if (lab) {
    process.env.LEVITATE_LAB_DIR ??= lab.dir; // the folder is still useful to stop the daemon
    await lab.stop();
  }
  removeKey();
  if (lab) {
    await stopDaemon().catch((err) => console.error('[pairing-e2e] The lab daemon did not stop:', err.message));
    fs.rmSync(lab.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  }
  if (keyExists()) {
    results.push(false);
    console.error(`[pairing-e2e] Key left behind: ${KEY}`);
  }
}

const ok = results.filter(Boolean).length;
console.log(`[pairing-e2e] ${ok}/${results.length}`);
process.exit(ok === results.length && ok > 0 ? 0 : 1);
