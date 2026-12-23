/** Who can ask for the update, and what the server refuses while switching version. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BRIDGE_VERSION, BrowserToolNames, type UpdateState } from '@agy-chrome/shared';
import type { WebSocket } from 'ws';
import type { BridgeConfig } from '../src/config.js';
import { createBridgeDaemon, type BridgeDaemonOptions } from '../src/daemon.js';
import { requestDaemon } from '../src/daemon-client.js';
import type { InstallContext } from '../src/install-context.js';
import { answerNativeRequest } from '../src/native-host.js';
import type { Updater, UpdaterDeps } from '../src/updater.js';
import { conectar, esperar, EXT_ID, TOKEN } from './helpers.js';

type Ganchos = Pick<UpdaterDeps, 'isBusy' | 'hold' | 'notify'>;
const ESTADO: UpdateState = { support: 'ready', current: BRIDGE_VERSION, phase: 'idle' };

/** Fake updater that records what reached it. */
function falso() {
  const pedidos: string[] = [];
  let ganchos: Ganchos | undefined;
  const updater = {
    state: () => ESTADO,
    check: async (reason: string) => void pedidos.push(`check:${reason}`),
    install: async () => void pedidos.push('install'),
    cancel: () => void pedidos.push('cancel'),
    rollback: async () => void pedidos.push('rollback'),
    extensionConnected: (version: string | null) => void pedidos.push(`connected:${version}`),
    dispose() {},
  } as unknown as Updater;
  const updates = (hooks: Ganchos) => {
    ganchos = hooks;
    return updater;
  };
  return { pedidos, updates, ganchos: () => ganchos! };
}

async function comServidor(
  options: BridgeDaemonOptions,
  run: (ctx: { port: number; config: BridgeConfig; mensagens: Array<Record<string, unknown>>; ws: WebSocket }) => Promise<void>
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-troca-'));
  const config: BridgeConfig = {
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    workspaceDir: path.join(dir, 'workspace'),
    agyBinary: 'agy-inexistente',
    useSandbox: true,
    autoLaunchChrome: false,
  };
  const daemon = createBridgeDaemon(config, { auditFilePath: path.join(dir, 'audit.jsonl'), quietMs: 150, ...options });
  const port = await daemon.start();
  const mensagens: Array<Record<string, unknown>> = [];
  const ws = await conectar(port, TOKEN, (msg) => void mensagens.push(msg));
  try {
    await run({ port, config: { ...config, port }, mensagens, ws });
  } finally {
    ws.terminate();
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const ferramenta = (config: BridgeConfig, tool: string) =>
  requestDaemon(config, { method: 'POST', path: '/rpc/tool', body: { tool, args: {} }, timeoutMs: 3_000 });

describe('update: who can ask', () => {
  it('disabled, the server says nothing about updates and ignores the request', () =>
    comServidor({ updates: () => null }, async ({ mensagens, ws }) => {
      for (const type of ['install', 'rollback', 'cancel']) ws.send(JSON.stringify({ type: `update:${type}` }));
      await esperar(100);
      assert.deepEqual(mensagens.filter((m) => String(m.type).startsWith('update')), []);
      assert.equal(mensagens.find((m) => m.type === 'auth:ok')?.bridgeVersion, BRIDGE_VERSION);
    }));

  it('the authenticated extension gets the state and asks; the request carries no address, version or folder', () => {
    const f = falso();
    return comServidor({ updates: f.updates }, async ({ mensagens, ws }) => {
      await esperar(50);
      assert.deepEqual(mensagens.filter((m) => m.type === 'update:state'), [{ type: 'update:state', state: ESTADO }]);
      for (const extra of [{ url: 'https://exemplo.test' }, { version: '9.9.9' }, { path: 'C:/x' }]) {
        ws.send(JSON.stringify({ type: 'update:install', ...extra }));
        ws.send(JSON.stringify({ type: 'update:rollback', ...extra }));
      }
      ws.send(JSON.stringify({ type: 'update:check', reason: 'sempre' }));
      await esperar(50);
      assert.deepEqual(f.pedidos, ['connected:9.9.9']);
      for (const msg of [{ type: 'update:check', reason: 'asked' }, { type: 'update:install' }, { type: 'update:cancel' }, { type: 'update:rollback' }]) {
        ws.send(JSON.stringify(msg));
      }
      await esperar(50);
      assert.deepEqual(f.pedidos.slice(1), ['check:asked', 'install', 'cancel', 'rollback']);
    });
  });

  it('no tool, HTTP route or connection without proof reaches the updater', () => {
    const f = falso();
    return comServidor({ updates: f.updates }, async ({ config, port }) => {
      assert.deepEqual(BrowserToolNames.filter((name) => /updat|install|version/i.test(name)), []);
      for (const tool of ['update:install', 'update_install', 'chrome_update']) {
        const res = await ferramenta(config, tool);
        assert.equal((res.data as { ok?: boolean }).ok, false, tool);
      }
      // Signed with the right token: not even the MCP server has a way to ask.
      for (const path of ['/update/install', '/rpc/update', '/rpc/update/install']) {
        assert.equal((await requestDaemon(config, { method: 'POST', path, body: {}, timeoutMs: 3_000 })).status, 404, path);
      }
      const { WebSocket: Ws } = await import('ws');
      for (const headers of [{ Origin: `chrome-extension://${EXT_ID}` }, { Origin: 'https://exemplo.test' }, {}]) {
        const ws = new Ws(`ws://127.0.0.1:${port}/ws`, { headers });
        ws.on('error', () => {});
        await new Promise<void>((resolve) => {
          ws.on('open', () => ws.send(JSON.stringify({ type: 'update:install' })));
          ws.on('close', () => resolve());
        });
      }
      assert.deepEqual(f.pedidos.filter((p) => !p.startsWith('connected')), []);
    });
  });
});

describe('update: while the server switches version', () => {
  it('a tool in progress and the silence after it count as work', () => {
    const f = falso();
    return comServidor({ updates: f.updates }, async ({ config, mensagens, ws }) => {
      assert.equal(f.ganchos().isBusy(), false);
      const chamada = ferramenta(config, 'chrome_group_status');
      await esperar(100);
      const pedido = mensagens.find((m) => m.type === 'rpc:request') as { requestId: string } | undefined;
      assert.ok(pedido, 'the tool did not reach the extension');
      assert.equal(f.ganchos().isBusy(), true);
      const status = await requestDaemon(config, { method: 'GET', path: '/rpc/status', timeoutMs: 3_000 });
      assert.equal((status.data as { working?: boolean }).working, true);
      ws.send(JSON.stringify({ type: 'rpc:response', requestId: pedido.requestId, result: { ok: true, summary: 'ok' } }));
      await chamada;
      assert.equal(f.ganchos().isBusy(), true, 'the agent usually calls the next one right after');
      await esperar(200);
      assert.equal(f.ganchos().isBusy(), false);
    });
  });

  it('does not start a tool or a conversation, and explains', () => {
    const f = falso();
    return comServidor({ updates: f.updates }, async ({ config, mensagens, ws }) => {
      f.ganchos().hold(true);
      const res = await ferramenta(config, 'chrome_group_status');
      assert.equal((res.data as { error?: string }).error, 'UPDATING');
      ws.send(JSON.stringify({ type: 'chat:send', turnId: 't1', sessionId: 's1', prompt: 'oi', model: 'm' }));
      await esperar(100);
      const recusa = mensagens.find((m) => m.type === 'chat:event') as { event: Record<string, unknown> } | undefined;
      assert.deepEqual([recusa?.event.type, recusa?.event.code, recusa?.event.turnId], ['error', 'updating', 't1']);
      assert.equal(mensagens.some((m) => m.type === 'rpc:request'), false);
      f.ganchos().hold(false);
      ws.send(JSON.stringify({ type: 'chat:send', turnId: 't2', sessionId: 's1', prompt: 'oi', model: 'm' }));
      await esperar(100);
      const depois = mensagens.filter((m) => m.type === 'chat:event').map((m) => (m.event as { code?: string }).code);
      assert.equal(depois.filter((code) => code === 'updating').length, 1);
    });
  });

  it('only serves an update request after checking the installation', async () => {
    const ordem: string[] = [];
    await comServidor(
      {
        onListening: async () => void ordem.push('confere'),
        updates: () => {
          ordem.push('atualizador');
          return null;
        },
      },
      async () => {}
    );
    assert.deepEqual(ordem, ['confere', 'atualizador']);
  });
});

describe('update: port and connection during the swap', () => {
  const config = (dir: string): BridgeConfig => ({
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    workspaceDir: path.join(dir, 'workspace'),
    agyBinary: 'agy-inexistente',
    useSandbox: true,
    autoLaunchChrome: false,
  });
  const comPasta = async (run: (dir: string) => Promise<void>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-troca-'));
    await run(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
  };

  it('the extension only connects after its folder has been checked', () =>
    comPasta(async (dir) => {
      let conferida = () => {};
      const espera = new Promise<void>((resolve) => (conferida = resolve));
      const cfg = config(dir);
      const daemon = createBridgeDaemon(cfg, { auditFilePath: path.join(dir, 'audit.jsonl'), onListening: () => espera });
      const partida = daemon.start();
      while (daemon.getPort() === 0) await esperar(10);
      const alvo = { ...cfg, port: daemon.getPort() };
      const conferido = async () =>
        ((await requestDaemon(alvo, { method: 'GET', path: '/rpc/status', timeoutMs: 3_000 })).data as { settled?: boolean }).settled;
      await assert.rejects(conectar(alvo.port), /503/);
      // It already answers, so that the old server and the agents know it is alive, but it does not work
      // yet.
      assert.equal(await conferido(), false);
      assert.equal(((await ferramenta(alvo, 'chrome_group_status')).data as { error?: string }).error, 'UPDATING');
      conferida();
      await partida;
      assert.equal(await conferido(), true);
      (await conectar(daemon.getPort())).terminate();
      await daemon.stop();
    }));

  it('a connection that does not answer the close does not hold the port', () =>
    comPasta(async (dir) => {
      const daemon = createBridgeDaemon(config(dir), { auditFilePath: path.join(dir, 'audit.jsonl') });
      const ws = await conectar(await daemon.start());
      (ws as unknown as { _socket: { pause(): void } })._socket.pause();
      const parou = await Promise.race([daemon.stop().then(() => true), esperar(4_000).then(() => false)]);
      ws.terminate();
      assert.equal(parou, true);
    }));
});

describe('Chrome program: replacing the server of another version', () => {
  const ORIGEM = `chrome-extension://${EXT_ID}/`;
  const pede = async (config: BridgeConfig, versao: string, type = 'restart') => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-host-'));
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ ...config, allowedExtensionId: EXT_ID }));
    let ligou = 0;
    const ctx = { configDir, spawnDaemon: () => void (ligou += 1), findProgram: () => null } as unknown as InstallContext;
    try {
      const res = await answerNativeRequest(ctx, ORIGEM, { type }, versao);
      return { server: res.ok ? res.server : res.error, ligou };
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  };

  it('only shuts down ours, of another version and idle', async () => {
    const f = falso();
    let encerrou = 0;
    await comServidor({ updates: f.updates, onShutdownRequest: () => void (encerrou += 1) }, async ({ config, mensagens }) => {
      assert.deepEqual(await pede(config, BRIDGE_VERSION), { server: 'running', ligou: 0 });
      assert.deepEqual(await pede(config, '9.9.9', 'connect'), { server: 'running', ligou: 0 });
      assert.deepEqual(await pede({ ...config, token: 'e'.repeat(64) }, '9.9.9'), { server: 'busy', ligou: 0 });
      void ferramenta(config, 'chrome_group_status').catch(() => {});
      while (!mensagens.some((m) => m.type === 'rpc:request')) await esperar(10);
      assert.deepEqual(await pede(config, '9.9.9'), { server: 'working', ligou: 0 });
      assert.equal(encerrou, 0);
    });
    await comServidor({ onShutdownRequest: () => void (encerrou += 1) }, async ({ config }) => {
      // The fake one accepts the request and stays up: another must not be started on top of it.
      assert.deepEqual(await pede(config, '9.9.9'), { server: 'busy', ligou: 0 });
      assert.equal(encerrou, 1);
    });
  });
});
