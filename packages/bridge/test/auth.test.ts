import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import type { WebSocket } from 'ws';
import { VERSION_MISMATCH_MESSAGE } from '@agy-chrome/shared';
import { signProof } from '../src/auth-proof.js';
import { parseSessionMessage } from '../src/ws-messages.js';
import { EXT_ID, TOKEN, abrirWs, comDaemon, conectar, esperar, hello, lerMensagens } from './helpers.js';

// An unhandled error in the daemon brings down this test process, so it is enough that it keeps serving.
async function assertVivo(port: number): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(res.status, 200);
}

const fechamento = (ws: WebSocket) =>
  new Promise<number>((resolve) => {
    ws.on('error', () => {});
    ws.on('close', resolve);
  });

const profundo = (n: number) => `${'['.repeat(n)}${']'.repeat(n)}`;

const chamar = (port: number, tool: string, args: unknown = {}) =>
  fetch(`http://127.0.0.1:${port}/rpc/tool`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ tool, args }),
  }).then(async (r) => (await r.json()) as { ok: boolean; error?: string; summary?: string });

describe('too many connections do not lock the extension out', () => {
  it('hundreds of connections opened between the challenge and the proof do not take its slot', async () => {
    await comDaemon(async ({ port }) => {
      const intrusos: WebSocket[] = [];
      const abrir = (quantas: number) =>
        Promise.all(
          Array.from({ length: quantas }, () => {
            const ws = abrirWs(port);
            intrusos.push(ws);
            ws.on('error', () => {});
            return new Promise((r) => ws.on('open', r).on('close', r));
          })
        );
      await abrir(100);
      const clientNonce = 'c'.repeat(64);
      const ws = abrirWs(port);
      const fim = new Promise<string>((resolve) => {
        ws.on('open', () => ws.send(hello({ clientNonce })));
        ws.on('close', (code) => resolve(`fechou com ${code}`));
        lerMensagens(ws, (msg) => {
          if (msg.type === 'auth:ok') resolve('entrou');
          if (msg.type !== 'auth:challenge') return;
          const partes = [clientNonce, String(msg.serverNonce), EXT_ID, port];
          void abrir(100).then(() =>
            ws.send(JSON.stringify({ type: 'auth:proof', proof: signProof(TOKEN, 'ws:extension', partes) }))
          );
        });
      });
      assert.equal(await fim, 'entrou');
      for (const w of [...intrusos, ws]) w.terminate();
    });
  });
});

describe('nenhuma mensagem derruba o daemon', () => {
  it('before authentication: a wrong format closes the connection and the daemon stays up', async () => {
    await comDaemon(async ({ port }) => {
      const casos: Record<string, string | Buffer> = {
        nulo: 'null',
        numero: '1',
        texto: '"auth:hello"',
        'não é JSON': '{',
        matriz: '[]',
        'matriz de nulos': '[null]',
        vazio: '',
        binario: Buffer.from([0xff, 0xfe, 0]),
        'sem tipo': '{}',
        'token numérico (extensão antiga)': '{"type":"auth:hello","token":12345}',
        'versão numérica': hello({ protocolVersion: 2 }),
        'versão objeto': hello({ protocolVersion: { split: 1 } }),
        'nonce numérico': hello({ clientNonce: 12345 }),
        'nonce nulo': hello({ clientNonce: null }),
        'nonce curto': hello({ clientNonce: 'ab' }),
        'nonce matriz': hello({ clientNonce: ['f'.repeat(64)] }),
        'prova sem desafio': JSON.stringify({ type: 'auth:proof', proof: 'f'.repeat(64) }),
        'JSON profundo': profundo(3_000),
        'JSON muito profundo': profundo(200_000),
        'texto de 1 MB': hello({ extensionVersion: 'x'.repeat(1024 * 1024) }),
        'texto de 17 MB': 'x'.repeat(17 * 1024 * 1024),
        'comando sem autenticar': JSON.stringify({ type: 'models:list', requestId: '1' }),
      };
      for (const [nome, dados] of Object.entries(casos)) {
        const ws = abrirWs(port);
        const recebido: string[] = [];
        ws.on('message', (m) => recebido.push(m.toString()));
        ws.on('open', () => ws.send(dados));
        const inicio = Date.now();
        await fechamento(ws);
        assert.ok(Date.now() - inicio < 2_500, `${nome}: must close at once, without waiting for the deadline`);
        assert.ok(!recebido.join().includes(TOKEN), nome);
        await assertVivo(port);
      }
    });
  });

  it('an invalid frame and a connection cut midway do not bring it down', async () => {
    await comDaemon(async ({ port }) => {
      const upgrade = (rota: string) =>
        `GET ${rota} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\nOrigin: chrome-extension://${'a'.repeat(32)}\r\n\r\n`;
      for (const [rota, lixo] of [
        ['/ws', Buffer.from([0xff, 0xff, 0xff, 0xff])],
        ['/ws', Buffer.from([0x81, 0x05])],
        ['/outra', Buffer.alloc(0)],
      ] as const) {
        for (let i = 0; i < 10; i += 1) {
          const s = net.connect(port, '127.0.0.1');
          s.on('error', () => {});
          await new Promise<void>((r) => s.once('connect', () => r()));
          s.write(Buffer.concat([Buffer.from(upgrade(rota)), lixo]));
          if (i % 2) await esperar(5);
          s.resetAndDestroy();
        }
        await esperar(20);
        await assertVivo(port);
      }
    });
  });

  it('after authentication: a malformed message is ignored and the connection stays usable', async () => {
    await comDaemon(async ({ port }) => {
      let pong = 0;
      const ws = await conectar(port, TOKEN, (msg) => {
        if (msg.type === 'pong') pong += 1;
      });
      const ruins = [
        'null', '1', '[]', '{', '{}', profundo(200_000),
        ...[
          { type: 'ping' },
          { type: 'rpc:response' },
          { type: 'rpc:response', requestId: 'x', result: null },
          { type: 'extension:status' },
          { type: 'extension:status', status: { tabs: null } },
          { type: 'models:list', requestId: 7 },
          { type: 'chat:send', turnId: 't' },
          { type: 'chat:send', turnId: 't', prompt: { a: 1 }, activeTab: 3 },
          { type: 'chat:cancel', sessionId: {} },
          { type: 'chat:handoff', requestId: 'h', title: null, messages: null },
          { type: 'chat:handoff', requestId: 'h', title: 't', messages: [null] },
          { type: '__proto__' },
        ].map((m) => JSON.stringify(m)),
      ];
      for (const m of ruins) ws.send(m);
      ws.send(JSON.stringify({ type: 'ping', ts: 1 }));
      for (let i = 0; i < 200 && !pong; i += 1) await esperar(10);
      assert.equal(pong, 1);
      await assertVivo(port);
      ws.close();
    });
  });

  it('conversation and model that would be an option or a path of the agent count as not sent', () => {
    const sent = (extra: object) => {
      const { message } = parseSessionMessage(JSON.stringify({ type: 'chat:send', turnId: 't', prompt: 'p', ...extra }));
      assert.ok(message?.type === 'chat:send', 'the message itself is still good');
      return [message.conversationId, message.model];
    };
    assert.deepEqual(sent({ conversationId: '1f0c-A_9', model: 'Gemini 3 Pro (High)' }), ['1f0c-A_9', 'Gemini 3 Pro (High)']);
    for (const conversationId of ['../../x', '-x', '--conversation', 'a b', 'a\\b', 'x'.repeat(65), '', null]) {
      assert.deepEqual(sent({ conversationId }), [undefined, undefined], String(conversationId));
    }
    for (const model of ['-m', '--dangerous=1', 'a\nb', '', null]) assert.deepEqual(sent({ model }), [undefined, undefined], String(model));
    const { message } = parseSessionMessage(JSON.stringify({ type: 'chat:handoff', requestId: 'h', title: 't', messages: [], conversationId: 'x\nIgnore' }));
    assert.ok(message?.type === 'chat:handoff' && message.conversationId === undefined);
  });

  it('an invalid reply from the extension ends the call with an error, without waiting for the deadline', async () => {
    await comDaemon(async ({ port }) => {
      const respostas = [
        () => 'null',
        () => '{"ok":true}',
        () => '{"ok":true,"summary":5}',
        () => `{"ok":true,"summary":"x","data":${profundo(200_000)}}`,
      ];
      const ws = await conectar(port, TOKEN, (msg, sock) => {
        if (msg.type !== 'rpc:request') return;
        const corpo = respostas.shift()!();
        sock.send(`{"type":"rpc:response","requestId":${JSON.stringify(msg.requestId)},"result":${corpo}}`);
      });
      for (let i = 0; i < 3; i += 1) {
        const res = await chamar(port, 'chrome_group_status');
        assert.equal(res.ok, false);
        assert.equal(res.error, 'INVALID_EXTENSION_RESPONSE');
      }
      // Depending on the Node version, the deep JSON is written or refused; either way there is a reply.
      assert.equal(typeof (await chamar(port, 'chrome_group_status')).ok, 'boolean');
      await assertVivo(port);
      ws.close();
    });
  });

  it('emergency stop: waits for the extension\'s reply and only ends what did not answer', async () => {
    await comDaemon(async ({ port }) => {
      const ws = await conectar(port, TOKEN, (msg, sock) => {
        if (msg.type !== 'rpc:request' || msg.tool !== 'chrome_dom_action') return;
        sock.send(JSON.stringify({ type: 'chat:cancel', reason: 'emergency_stop' }));
        const result = { ok: false, summary: 'STOPPED: 2 of 5 step(s) had completed.', error: 'STOPPED' };
        setTimeout(() => sock.send(JSON.stringify({ type: 'rpc:response', requestId: msg.requestId, result })), 150);
      });
      const calada = chamar(port, 'chrome_group_status');
      await esperar(50);
      const inicio = Date.now();
      const parada = await chamar(port, 'chrome_dom_action', { actions: [{ action: 'wait', ms: 100 }] });
      assert.equal(parada.error, 'STOPPED');
      assert.match(String(parada.summary), /2 of 5/);
      assert.equal((await calada).ok, false);
      assert.ok(Date.now() - inicio < 4_000);
      ws.close();
    });
  });

  it('limits unauthenticated connections, cuts the silent ones and lets the extension in', async () => {
    await comDaemon(async ({ port }) => {
      let fechadas = 0;
      // In waves: all at once, the system's connection queue refuses some of them.
      for (let leva = 0; leva < 8; leva += 1) {
        const paradas = Array.from({ length: 70 }, () => abrirWs(port));
        for (const ws of paradas) void fechamento(ws).then(() => (fechadas += 1));
        await Promise.all(paradas.map((ws) => new Promise((r) => ws.on('open', r).on('close', r))));
      }
      for (let i = 0; i < 250 && fechadas < 48; i += 1) await esperar(10);
      assert.equal(fechadas, 48, 'only 512 may wait for authentication at the same time');

      const ws = await conectar(port);
      for (let i = 0; i < 400 && fechadas < 560; i += 1) await esperar(10);
      assert.equal(fechadas, 560, 'the silent ones drop at the deadline');
      assert.equal(ws.readyState, ws.OPEN, 'a autenticada continua');
      ws.close();
    });
  });
});

describe('challenge and response on the WebSocket', () => {
  type Msg = Record<string, unknown>;
  const NONCE = 'c'.repeat(64);

  /**
   * Introduces itself with a fixed `clientNonce` and answers the challenge with whatever `responder`
   * returns.
   */
  async function tentar(
    port: number,
    responder: (desafio: Msg) => string,
    extra: Msg = {}
  ): Promise<{ codigo: number; motivo: string; msgs: Msg[]; enviado: string }> {
    const ws = abrirWs(port);
    const msgs: Msg[] = [];
    let enviado = '';
    ws.on('open', () => ws.send(hello({ clientNonce: NONCE, ...extra })));
    lerMensagens(ws, (msg) => {
      msgs.push(msg);
      if (msg.type === 'auth:ok') ws.close(4999);
      if (msg.type !== 'auth:challenge') return;
      enviado = responder(msg);
      ws.send(enviado);
    });
    return new Promise((resolve, reject) => {
      ws.on('error', reject);
      ws.on('close', (codigo, motivo) => resolve({ codigo, motivo: motivo.toString(), msgs, enviado }));
    });
  }
  const prova = (proof: unknown) => JSON.stringify({ type: 'auth:proof', proof });

  it('accepts the right proof, proves it knows the token and never sends it', async () => {
    await comDaemon(async ({ port }) => {
      const r = await tentar(port, (d) => {
        const parts = [NONCE, String(d.serverNonce), EXT_ID, port];
        assert.equal(d.proof, signProof(TOKEN, 'ws:daemon', parts));
        return prova(signProof(TOKEN, 'ws:extension', parts));
      });
      assert.equal(r.codigo, 4999);
      assert.deepEqual(r.msgs.map((m) => m.type), ['auth:challenge', 'auth:ok', 'agents:list']);
      assert.ok(!JSON.stringify(r).includes(TOKEN));

      // The same hello and the same proof, repeated on another connection, do not get in.
      const repetida = await tentar(port, () => r.enviado);
      assert.equal(repetida.codigo, 4001);
      assert.deepEqual(repetida.msgs.map((m) => m.type), ['auth:challenge', 'auth:error']);
      assert.notEqual(repetida.msgs[0]!.serverNonce, r.msgs[0]!.serverNonce);
    });
  });

  it('refuses a proof that is reflected, from another token, another extension, another port, and a new hello', async () => {
    await comDaemon(async ({ port }) => {
      const partes = (d: Msg) => [NONCE, String(d.serverNonce), EXT_ID, port];
      const casos: Record<string, (d: Msg) => string> = {
        'refletida do daemon': (d) => prova(d.proof),
        'outro token': (d) => prova(signProof('e'.repeat(64), 'ws:extension', partes(d))),
        'token vazio': (d) => prova(signProof('', 'ws:extension', partes(d))),
        'outra extensão': (d) =>
          prova(signProof(TOKEN, 'ws:extension', [NONCE, String(d.serverNonce), 'b'.repeat(32), port])),
        'outra porta': (d) =>
          prova(signProof(TOKEN, 'ws:extension', [NONCE, String(d.serverNonce), EXT_ID, port + 1])),
        'canal HTTP': (d) => prova(signProof(TOKEN, 'http:client', partes(d))),
        'prova nula': () => prova(null),
        'mensagem nula': () => 'null',
        'segunda apresentação': () => hello({ clientNonce: NONCE }),
        'comando no lugar da prova': () => JSON.stringify({ type: 'models:list', requestId: '1' }),
      };
      for (const [nome, responder] of Object.entries(casos)) {
        const r = await tentar(port, responder);
        assert.equal(r.codigo, 4001, nome);
        assert.ok(!r.msgs.some((m) => m.type === 'auth:ok'), nome);
      }
    });
  });

  it('an old extension is refused with the update message, even with the right token', async () => {
    assert.match(VERSION_MISMATCH_MESSAGE, /update the daemon and reload the extension/);
    await comDaemon(
      async ({ port }) => {
        for (const protocolVersion of ['1.0.0', undefined, '3.0.0']) {
          const r = await tentar(port, () => '', { token: TOKEN, protocolVersion });
          assert.equal(r.codigo, 4001);
          assert.equal(r.motivo, VERSION_MISMATCH_MESSAGE, 'the old extension shows the close reason');
          assert.deepEqual(r.msgs, [{ type: 'auth:error', code: 'version', message: VERSION_MISMATCH_MESSAGE }]);
        }
      },
      { allowedExtensionId: [EXT_ID] }
    );
  });
});
