import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { newNonce, signProof } from '../src/auth-proof.js';
import { getDaemonState, requestDaemon } from '../src/daemon-client.js';
import { callDaemonTool } from '../src/mcp-server.js';
import type { BridgeConfig } from '../src/config.js';
import { TOKEN, comDaemon, conectar, esperar } from './helpers.js';

// If a case finds the port empty, `callDaemonTool` tries to start a daemon. With its own folder and port,
// it is never that of the installation in use.
const pastaIsolada = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-http-'));
fs.writeFileSync(
  path.join(pastaIsolada, 'config.json'),
  JSON.stringify({ host: '127.0.0.1', port: 27899, token: TOKEN, workspaceDir: pastaIsolada, autoLaunchChrome: false })
);
process.env.AGY_BRIDGE_CONFIG_DIR = pastaIsolada;
after(() => fs.rmSync(pastaIsolada, { recursive: true, force: true }));

const alvo = (port: number, token = TOKEN) => ({ host: '127.0.0.1' as const, port, token });
const SEGREDO = 'TEXTO-PRIVADO';
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** Server that took the port. Keeps everything it receives and answers as the test says. */
async function comInvasor(
  responder: (req: http.IncomingMessage, port: number) => { status: number; body: unknown; close?: boolean },
  run: (port: number, ouvido: string[]) => Promise<void>
): Promise<void> {
  const ouvido: string[] = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      ouvido.push(`${req.method} ${req.url} ${JSON.stringify(req.headers)} ${body}`);
      const r = responder(req, (srv.address() as AddressInfo).port);
      res.writeHead(r.status, r.close ? { Connection: 'close' } : {});
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await run((srv.address() as AddressInfo).port, ouvido);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
}

describe('daemon HTTP client', () => {
  it('checks the daemon and makes the signed request, without Bearer or token', async () => {
    await comDaemon(async ({ port, config }) => {
      const ws = await conectar(port, TOKEN, (msg, sock) => {
        if (msg.type !== 'rpc:request') return;
        const result = { ok: true, summary: `feito ${JSON.stringify(msg.args)}` };
        sock.send(JSON.stringify({ type: 'rpc:response', requestId: msg.requestId, result }));
      });
      const original = http.Agent.prototype.createConnection;
      let trafego = '';
      http.Agent.prototype.createConnection = function (this: http.Agent, ...args) {
        const s = original.apply(this, args)!;
        const write = s.write.bind(s) as (...a: unknown[]) => boolean;
        s.write = ((chunk: unknown, ...resto: unknown[]) => {
          trafego += String(chunk);
          return write(chunk, ...resto);
        }) as typeof s.write;
        return s;
      };
      try {
        const status = await requestDaemon(alvo(port), { method: 'GET', path: '/rpc/status', timeoutMs: 2000 });
        assert.equal(status.status, 200);
        const respostas = await Promise.all(
          [100, 200, 300].map((n) => callDaemonTool({ ...config, port }, 'chrome_wait', { ms: n }))
        );
        assert.deepEqual(respostas.map((r) => r.ok), [true, true, true]);
      } finally {
        http.Agent.prototype.createConnection = original;
      }
      assert.match(trafego, /Levitate-HMAC/);
      assert.ok(!trafego.includes('Bearer') && !trafego.includes(TOKEN));
      ws.close();
    });
  });

  it('what takes the port receives neither the token nor the request content', async () => {
    const desafio = (proof: (port: number, clientNonce: string) => unknown) =>
      (req: http.IncomingMessage, port: number) => ({
        status: 200,
        body: { ok: true, serverNonce: 'b'.repeat(64), proof: proof(port, String(req.headers['x-levitate-nonce'])) },
      });
    const casos = {
      'sem prova': [() => ({ status: 200, body: { ok: true } }), 'DAEMON_NOT_TRUSTED'],
      'resposta nula': [() => ({ status: 200, body: null }), 'DAEMON_NOT_TRUSTED'],
      'prova inventada': [desafio(() => 'a'.repeat(64)), 'DAEMON_NOT_TRUSTED'],
      'nonce devolvido': [desafio((_p, n) => n), 'DAEMON_NOT_TRUSTED'],
      'prova não textual': [desafio(() => ({ length: 64 })), 'DAEMON_NOT_TRUSTED'],
      'token vazio': [
        desafio((p, n) => signProof('', 'http:daemon', [n, 'b'.repeat(64), p])),
        'DAEMON_NOT_TRUSTED',
      ],
      // Passing the challenge on to the real daemon on another port is no use: the port is signed.
      'prova de outra porta': [
        desafio((p, n) => signProof(TOKEN, 'http:daemon', [n, 'b'.repeat(64), p + 1])),
        'DAEMON_NOT_TRUSTED',
      ],
      'daemon antigo': [() => ({ status: 401, body: { ok: false, error: 'Unauthorized' } }), 'DAEMON_OUTDATED'],
    } as const;
    for (const [nome, [responder, erro]] of Object.entries(casos)) {
      await comInvasor(responder, async (port, ouvido) => {
        const res = await callDaemonTool({ ...alvo(port) } as BridgeConfig, 'chrome_type', { text: SEGREDO });
        assert.equal(res.ok, false, nome);
        assert.equal(res.error, erro, nome);
        assert.equal(ouvido.length, 1, `${nome}: only the proof request may go out`);
        assert.ok(!/TEXTO-PRIVADO|Bearer|f{64}/.test(ouvido.join()), `${nome}: ${ouvido.join()}`);
        if (erro === 'DAEMON_OUTDATED') assert.match(res.summary, /update it and reload the extension/);
      });
    }
  });

  it('if the checked connection drops, the request does not go to whoever answers next', async () => {
    await comInvasor(
      (req, port) => {
        const nonce = String(req.headers['x-levitate-nonce']);
        const serverNonce = 'b'.repeat(64);
        return { status: 200, close: true, body: { serverNonce, proof: signProof(TOKEN, 'http:daemon', [nonce, serverNonce, port]) } };
      },
      async (port, ouvido) => {
        await assert.rejects(
          requestDaemon(alvo(port), { method: 'POST', path: '/rpc/tool', body: { t: SEGREDO }, timeoutMs: 2000 }),
          /closed before the request/
        );
        assert.equal(ouvido.length, 1);
      }
    );
  });

  it('whoever stops waiting tells the extension, once and only then', { timeout: 20_000 }, async () => {
    await comDaemon(async ({ port }) => {
      const recebidas: Record<string, unknown>[] = [];
      let responde = true;
      const ws = await conectar(port, TOKEN, (msg, socket) => {
        if (!/^rpc:/.test(String(msg.type))) return;
        recebidas.push(msg);
        if (responde) socket.send(JSON.stringify({ type: 'rpc:response', requestId: msg.requestId, result: { ok: true, summary: 'x' } }));
      });
      const config = { ...alvo(port), workspaceDir: '', agyBinary: '', useSandbox: true, autoLaunchChrome: false } as BridgeConfig;
      assert.equal((await callDaemonTool(config, 'chrome_group_status', {}, 'x', new AbortController().signal)).ok, true);
      await esperar(100);
      assert.deepEqual(recebidas.map((m) => m.type), ['rpc:request'], 'cancelled what had ended');

      responde = false;
      const gone = new AbortController();
      const chamada = callDaemonTool(config, 'chrome_group_status', {}, 'x', gone.signal);
      while (recebidas.length < 2) await esperar(10);
      gone.abort();
      assert.equal((await chamada).ok, false);
      while (recebidas.length < 3) await esperar(10);
      assert.deepEqual(recebidas[2], { type: 'rpc:cancel', requestId: recebidas[1]!.requestId });
      // The late answer of the extension has nowhere to go, and does no harm.
      ws.send(JSON.stringify({ type: 'rpc:response', requestId: recebidas[1]!.requestId, result: { ok: true, summary: 'x' } }));

      // Given up before asking: nothing goes out, not even to start a daemon.
      assert.equal((await callDaemonTool(config, 'chrome_group_status', {}, 'x', AbortSignal.abort())).error, 'BRIDGE_RPC_FAILED');
      await esperar(100);
      assert.equal(recebidas.length, 3);
      ws.close();
    });
  });

  it('nobody on the port is "offline"', async () => {
    let livre = 0;
    await comInvasor(() => ({ status: 200, body: {} }), async (port) => void (livre = port));
    assert.equal(await getDaemonState(alvo(livre)), 'offline');
  });

  it('a signed request is valid once, only on its connection, and covers method, path and body', async () => {
    await comDaemon(async ({ port }) => {
      const novoAgente = () => new http.Agent({ keepAlive: true, maxSockets: 1 });
      const pedir = (agent: http.Agent, method: string, rota: string, headers: Record<string, string>, body = '') =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request({ agent, host: '127.0.0.1', port, method, path: rota, headers }, (res) => {
            let texto = '';
            res.on('data', (c: Buffer) => (texto += c.toString()));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: texto }));
          });
          req.on('error', reject);
          req.end(body);
        });
      const desafiar = async (agent: http.Agent) => {
        const clientNonce = newNonce();
        const res = await pedir(agent, 'GET', '/auth/challenge', { 'X-Levitate-Nonce': clientNonce });
        const { serverNonce, proof } = JSON.parse(res.body) as { serverNonce: string; proof: string };
        assert.deepEqual(Object.keys(JSON.parse(res.body) as object).sort(), ['ok', 'proof', 'serverNonce']);
        return { parts: [clientNonce, serverNonce, port], proof };
      };
      const auth = (parts: Array<string | number>, method: string, rota: string, body: string, token = TOKEN) => ({
        Authorization: `Levitate-HMAC ${sha256(body)}.${signProof(token, 'http:client', [...parts, method, rota, sha256(body)])}`,
      });
      const corpo = JSON.stringify({ tool: 'chrome_group_status' });

      const a = novoAgente();
      let d = await desafiar(a);
      const certo = auth(d.parts, 'POST', '/rpc/tool', corpo);
      assert.equal((await pedir(a, 'POST', '/rpc/tool', certo, corpo)).status, 503, 'accepted: only the extension is missing');
      assert.equal((await pedir(a, 'POST', '/rpc/tool', certo, corpo)).status, 401, 'repeated on the same connection');
      await desafiar(a);
      assert.equal((await pedir(a, 'POST', '/rpc/tool', certo, corpo)).status, 401, 'repeated with a new challenge');

      const b = novoAgente();
      d = await desafiar(a);
      assert.equal(
        (await pedir(b, 'GET', '/rpc/status', auth(d.parts, 'GET', '/rpc/status', ''))).status, 401, 'another connection'
      );

      for (const [nome, headers] of [
        ['corpo trocado', (p: Array<string | number>) => auth(p, 'POST', '/rpc/tool', `${corpo} `)],
        ['caminho trocado', (p: Array<string | number>) => auth(p, 'POST', '/rpc/status', corpo)],
        ['método trocado', (p: Array<string | number>) => auth(p, 'GET', '/rpc/tool', corpo)],
        ['token errado', (p: Array<string | number>) => auth(p, 'POST', '/rpc/tool', corpo, 'e'.repeat(64))],
        ['malformado', () => ({ Authorization: 'Levitate-HMAC x' })],
      ] as const) {
        const { parts } = await desafiar(a);
        assert.equal((await pedir(a, 'POST', '/rpc/tool', headers(parts), corpo)).status, 401, nome);
      }
      const r = await desafiar(a);
      const refletida = { Authorization: `Levitate-HMAC ${sha256(corpo)}.${r.proof}` };
      assert.equal((await pedir(a, 'POST', '/rpc/tool', refletida, corpo)).status, 401, 'prova refletida');
      assert.equal((await pedir(a, 'GET', '/auth/challenge', { 'X-Levitate-Nonce': 'x' })).status, 400);
      a.destroy();
      b.destroy();
    });
  });

  it('the CLI `status` does not hand over the token either', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'levitate-cli-'));
    const cli = path.resolve('dist/src/cli.js');
    const status = (port: number) =>
      new Promise<{ code: number | null; out: string }>((resolve) => {
        fs.writeFileSync(
          path.join(dir, 'config.json'),
          JSON.stringify({ host: '127.0.0.1', port, token: TOKEN, workspaceDir: path.join(dir, 'w'), autoLaunchChrome: false })
        );
        const p = spawn(process.execPath, [cli, 'status'], { env: { ...process.env, AGY_BRIDGE_CONFIG_DIR: dir } });
        let out = '';
        p.stdout.on('data', (c: Buffer) => (out += c.toString()));
        p.on('exit', (code) => resolve({ code, out }));
      });
    try {
      await comDaemon(async ({ port }) => {
        const r = await status(port);
        assert.equal(r.code, 0, r.out);
        assert.equal((JSON.parse(r.out) as { port: number }).port, port);
      });
      await comInvasor(
        () => ({ status: 200, body: { ok: true } }),
        async (port, ouvido) => {
          const r = await status(port);
          assert.equal(r.code, 1);
          assert.match(r.out, /did not prove that it knows the pairing token/);
          assert.ok(!/Bearer|f{64}/.test(ouvido.join()));
        }
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
