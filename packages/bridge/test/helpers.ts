import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@agy-chrome/shared';
import { WebSocket } from 'ws';
import { newNonce, signProof } from '../src/auth-proof.js';
import type { BridgeConfig } from '../src/config.js';
import { createBridgeDaemon, type BridgeDaemon } from '../src/daemon.js';

export const EXT_ID = 'a'.repeat(32);
export const TOKEN = 'f'.repeat(64);

export const esperar = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function abrirWs(port: number, extensionId = EXT_ID): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { Origin: `chrome-extension://${extensionId}` },
  });
}

export function lerMensagens(ws: WebSocket, onMessage: (msg: Record<string, unknown>) => void): void {
  ws.on('message', (raw) => onMessage(JSON.parse(raw.toString('utf8')) as Record<string, unknown>));
}

export function hello(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'auth:hello',
    protocolVersion: PROTOCOL_VERSION,
    clientNonce: newNonce(),
    ...extra,
  });
}

/**
 * Does on `ws` the proof exchange the extension does, including checking the daemon's. `ws` must have been
 * opened with the origin of `extensionId`.
 */
export function autenticar(
  ws: WebSocket,
  token: string,
  { extensionId = EXT_ID, extensionVersion }: { extensionId?: string; extensionVersion?: string } = {}
): void {
  const clientNonce = newNonce();
  const port = Number(new URL(ws.url).port);
  ws.on('open', () => ws.send(hello({ clientNonce, extensionVersion })));
  lerMensagens(ws, (msg) => {
    if (msg.type !== 'auth:challenge') return;
    const parts = [clientNonce, String(msg.serverNonce), extensionId, port];
    if (msg.proof !== signProof(token, 'ws:daemon', parts)) {
      ws.close(4900, 'prova do daemon errada');
      return;
    }
    ws.send(JSON.stringify({ type: 'auth:proof', proof: signProof(token, 'ws:extension', parts) }));
  });
}

/** Fake extension, already authenticated. */
export async function conectar(
  port: number,
  token = TOKEN,
  onMessage: (msg: Record<string, unknown>, ws: WebSocket) => void = () => {}
): Promise<WebSocket> {
  const ws = abrirWs(port);
  await new Promise<void>((resolve, reject) => {
    ws.on('error', reject);
    ws.on('close', (code) => reject(new Error(`fechou com ${code}`)));
    lerMensagens(ws, (msg) => {
      if (msg.type === 'auth:ok') resolve();
      if (msg.type !== 'auth:challenge') onMessage(msg, ws);
    });
    autenticar(ws, token, { extensionVersion: '9.9.9' });
  });
  return ws;
}

export async function comDaemon(
  run: (ctx: { daemon: BridgeDaemon; port: number; config: BridgeConfig }) => Promise<void>,
  overrides: Partial<BridgeConfig> = {}
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-auth-'));
  const config: BridgeConfig = {
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    workspaceDir: path.join(dir, 'workspace'),
    agyBinary: 'agy-inexistente',
    useSandbox: true,
    autoLaunchChrome: false,
    ...overrides,
  };
  const daemon = createBridgeDaemon(config, { auditFilePath: path.join(dir, 'audit.jsonl') });
  const port = await daemon.start();
  try {
    await run({ daemon, port, config });
  } finally {
    await daemon.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
