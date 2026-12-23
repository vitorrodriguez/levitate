import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { VERSION_MISMATCH_MESSAGE, type DaemonToExtMessage } from '@agy-chrome/shared';
import { WebSocket as WsWebSocket, WebSocketServer } from 'ws';

const EXT_ID = 'a'.repeat(32);
const TOKEN = 'f'.repeat(64);
let guardado: Record<string, unknown> = {};

Object.assign(globalThis, {
  chrome: {
    runtime: { id: EXT_ID, getManifest: () => ({ version: '9.9.9' }) },
    storage: {
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      local: {
        get: async () => guardado,
        set: async (patch: Record<string, unknown>) => void Object.assign(guardado, patch),
        remove: async () => {},
      },
    },
  },
  // The browser sets the origin on its own; in Node it goes by hand.
  WebSocket: class extends WsWebSocket {
    constructor(url: string) {
      super(url, { headers: { Origin: `chrome-extension://${EXT_ID}` } });
    }
  },
});

const { BridgeWsClient } = await import('../src/background/ws-client.js');
const { DEFAULT_EXTENSION_SETTINGS } = await import('../src/shared/storage.js');

const limpar: Array<() => unknown> = [];
afterEach(async () => {
  for (const f of limpar.splice(0).reverse()) await f();
  guardado = {};
});

async function ate(condicao: () => unknown, oque: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (condicao()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`não aconteceu: ${oque}`);
}

function criarCliente(port: number, token: string) {
  let settings = { ...DEFAULT_EXTENSION_SETTINGS, bridgePort: port, token };
  const recebidas: DaemonToExtMessage[] = [];
  const problemas: string[] = [];
  const client = new BridgeWsClient(async () => settings, {
    // Same as index.ts: every state change tries to send the group state.
    onStateChange: () =>
      void client.send({ type: 'extension:status', status: { titulo: 'ABA-PRIVADA' } as never }),
    onMessage: (msg) => recebidas.push(msg),
    onTrouble: (problema) => problemas.push(problema),
  });
  limpar.push(() => client.disconnect());
  return { client, recebidas, problemas, ajustar: (p: Partial<typeof settings>) => (settings = { ...settings, ...p }) };
}

/** Any program that took the port: keeps everything the extension sends. */
async function invasor(responder: (msg: Record<string, unknown>, enviar: (m: unknown) => void) => void) {
  const srv = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((r) => srv.once('listening', r));
  const ouvido: string[] = [];
  srv.on('connection', (ws) => {
    const enviar = (m: unknown) => ws.send(JSON.stringify(m));
    responder({ type: 'conexao' }, enviar);
    ws.on('message', (raw) => {
      ouvido.push(raw.toString());
      responder(JSON.parse(raw.toString()) as Record<string, unknown>, enviar);
    });
  });
  limpar.push(() => {
    for (const c of srv.clients) c.terminate();
    return new Promise((r) => srv.close(r));
  });
  return { port: (srv.address() as { port: number }).port, ouvido, srv };
}

const COMANDO = { type: 'rpc:request', requestId: '1', tool: 'chrome_open_tab', args: { url: 'https://a.example' }, source: 'mcp' };

async function daemonReal(overrides: Record<string, unknown> = {}) {
  // Path built at runtime: the extension package does not depend on the bridge.
  const url = pathToFileURL(path.resolve('../bridge/dist/src/daemon.js')).href;
  const { createBridgeDaemon } = (await import(url)) as {
    createBridgeDaemon: (c: unknown, o: unknown) => {
      start(): Promise<number>;
      stop(): Promise<void>;
      getStatus(): { extensionConnected: boolean; extensionVersion: string | null };
    };
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-wsc-'));
  const daemon = createBridgeDaemon(
    { host: '127.0.0.1', port: 0, token: TOKEN, workspaceDir: dir, agyBinary: 'agy-inexistente', useSandbox: true, autoLaunchChrome: false, ...overrides },
    { auditFilePath: path.join(dir, 'audit.jsonl') }
  );
  const port = await daemon.start();
  limpar.push(async () => {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { daemon, port };
}

describe('extension handshake with the daemon', () => {
  it('connects to the real daemon and only then delivers and sends messages', async () => {
    const { daemon, port } = await daemonReal();
    const { client, recebidas } = criarCliente(port, TOKEN);
    await client.connect();
    await ate(() => client.getState().state === 'connected', 'conectar');
    await ate(() => recebidas.length === 2, 'lista de agentes de fora');
    assert.deepEqual(recebidas.map((m) => m.type), ['auth:ok', 'agents:list']);
    assert.equal(daemon.getStatus().extensionVersion, '9.9.9');
    assert.equal(client.send({ type: 'ping', ts: 1 }), true);
    await ate(() => recebidas.some((m) => m.type === 'pong'), 'resposta ao ping');
  });

  it('without a token does not try the port and asks for the fetch; with the token that came from it, connects', async () => {
    const { port, daemon } = await daemonReal();
    const inv = await invasor((_msg, enviar) => enviar({ type: 'auth:paired', token: 'e'.repeat(64) }));
    const { client, problemas, ajustar } = criarCliente(inv.port, '');
    await client.connect();
    assert.equal(client.getState().state, 'auth_error');
    assert.match(client.getState().error ?? '', /Pairing token missing/);
    assert.deepEqual(problemas, ['no_token']);
    assert.equal(inv.srv.clients.size, 0, 'not even the connection may be opened');

    ajustar({ token: TOKEN, bridgePort: port });
    await client.connect(true);
    await ate(() => client.getState().state === 'connected', 'conectar');
    assert.equal(daemon.getStatus().extensionConnected, true);
  });

  it('refusal is not forever: tries again on its own, more slowly, and comes back when the port is freed', async () => {
    const inv = await invasor((msg, enviar) => {
      if (msg.type === 'auth:hello') enviar({ type: 'auth:challenge', protocolVersion: '2.0.0', serverNonce: 'b'.repeat(64), proof: 'a'.repeat(64) });
    });
    const passo = async (condicao: () => unknown) => {
      while (!condicao()) await new Promise((r) => setImmediate(r));
    };
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const { client, problemas } = criarCliente(inv.port, TOKEN);
      await client.connect();
      await passo(() => problemas.length === 1);
      assert.equal(client.getState().state, 'auth_error');

      mock.timers.tick(9_900);
      await new Promise((r) => setImmediate(r));
      assert.equal(inv.ouvido.length, 1, 'not time yet');
      mock.timers.tick(100);
      await passo(() => inv.ouvido.length === 2);
      assert.equal(client.getState().state, 'auth_error', 'the notice does not disappear while nobody answers');
      await passo(() => problemas.length === 2);
      assert.deepEqual(problemas, ['untrusted', 'untrusted']);

      for (const c of inv.srv.clients) c.terminate();
      await new Promise((r) => inv.srv.close(r));
      await daemonReal({ port: inv.port });
      mock.timers.tick(20_000);
      await passo(() => client.getState().state === 'connected');
      assert.equal(client.getState().error, null);
      client.disconnect();
    } finally {
      mock.timers.reset();
    }
  });

  it('what takes the port receives no token or data, does not change the token and runs no command', async () => {
    const falso = { type: 'auth:challenge', protocolVersion: '2.0.0', serverNonce: 'b'.repeat(64) };
    const ok = { type: 'auth:ok', protocolVersion: '2.0.0', extensionId: 'x' };
    let nonce = '';
    const ataques: Record<string, unknown[] | (() => unknown[])> = {
      'só comando': [COMANDO],
      'auth:ok forjado': [ok, COMANDO],
      'token trocado': [{ type: 'auth:paired', token: 'e'.repeat(64) }, ok, COMANDO],
      'desafio com prova inventada': [{ ...falso, proof: 'a'.repeat(64) }, ok, COMANDO],
      'desafio sem prova': [falso, ok, COMANDO],
      'prova não textual': [{ ...falso, proof: { length: 64 } }, ok, COMANDO],
      'nonce da extensão devolvido': () => [{ ...falso, serverNonce: nonce, proof: nonce }, ok, COMANDO],
      'mensagens malformadas': [null, 1, [], {}, { type: 5 }, ok, COMANDO],
    };
    for (const [nome, msgs] of Object.entries(ataques)) {
      const inv = await invasor((msg, enviar) => {
        if (msg.type === 'conexao') return enviar(COMANDO);
        nonce = String(msg.clientNonce);
        for (const m of typeof msgs === 'function' ? msgs() : msgs) enviar(m);
      });
      const { client, recebidas } = criarCliente(inv.port, TOKEN);
      await client.connect();
      await ate(() => client.getState().state === 'auth_error', `${nome}: recusar`);
      await new Promise((r) => setTimeout(r, 50));

      assert.deepEqual(recebidas, [], nome);
      assert.deepEqual(guardado, {}, nome);
      assert.ok(inv.ouvido.length <= 1, `${nome}: only the hello may have gone out`);
      assert.ok(!/ABA-PRIVADA|f{64}|proof/.test(inv.ouvido.join()), `${nome}: ${inv.ouvido.join()}`);
      assert.equal(client.send({ type: 'ping', ts: 1 }), false, nome);
    }
  });

  it('old daemon: shows the update message and does not send the token', async () => {
    const respostas: unknown[][] = [
      [{ type: 'auth:error', message: 'Invalid pairing token' }],
      [{ type: 'auth:paired', token: 'e'.repeat(64) }, { type: 'auth:ok', protocolVersion: '1.0.0', extensionId: 'x' }],
      [{ type: 'auth:ok', protocolVersion: '1.0.0', extensionId: 'x' }],
    ];
    for (const msgs of respostas) {
      const inv = await invasor((msg, enviar) => {
        if (msg.type === 'auth:hello') for (const m of msgs) enviar(m);
      });
      const { client } = criarCliente(inv.port, TOKEN);
      await client.connect();
      await ate(() => client.getState().state === 'auth_error', 'recusar');
      assert.equal(client.getState().error, VERSION_MISMATCH_MESSAGE);
      assert.deepEqual(guardado, {});
      assert.ok(!inv.ouvido.join().includes(TOKEN));
    }
  });

  it('what takes the port and stays silent is abandoned at the deadline', async () => {
    let chegou = false;
    const inv = await invasor((msg) => {
      if (msg.type === 'auth:hello') chegou = true;
    });
    let fechou = false;
    inv.srv.on('connection', (ws) => ws.on('close', () => (fechou = true)));
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const { client } = criarCliente(inv.port, TOKEN);
      await client.connect();
      while (!chegou) await new Promise((r) => setImmediate(r));
      mock.timers.tick(6_000);
      while (!fechou) await new Promise((r) => setImmediate(r));
    } finally {
      mock.timers.reset();
    }
  });
});
