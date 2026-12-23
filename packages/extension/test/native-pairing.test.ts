import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NATIVE_HOST_NAME } from '@agy-chrome/shared';
import { describeLink } from '../src/shared/link-status.js';
import type { ConnectionState } from '../src/shared/ui-messages.js';

const TOKEN = 'f'.repeat(64);
let sessao: Record<string, unknown> = {};
let responder: () => unknown = () => assert.fail('the program was not supposed to be started');
let chamadas: unknown[][] = [];

Object.assign(globalThis, {
  chrome: {
    runtime: {
      sendNativeMessage: async (...args: unknown[]) => {
        chamadas.push(args);
        return responder();
      },
    },
    storage: {
      session: {
        get: async () => structuredClone(sessao),
        set: async (patch: Record<string, unknown>) => void Object.assign(sessao, structuredClone(patch)),
      },
    },
  },
});

const { NativePairing } = await import('../src/background/native-pairing.js');

function criar(inicio = { token: '', bridgePort: 27841 }) {
  let conexao = inicio;
  let agora = 1_000_000;
  let estado: ConnectionState = 'disconnected';
  const visto = { reconexoes: 0, gravacoes: 0 };
  const novo = () =>
    new NativePairing({
      getConnection: async () => conexao,
      saveConnection: async (next) => {
        conexao = next;
        visto.gravacoes += 1;
      },
      getState: () => estado,
      reconnect: async () => void (visto.reconexoes += 1),
      onChange: () => {},
      now: () => agora,
    });
  return { novo, visto, mudarEstado: (e: ConnectionState) => (estado = e), conexao: () => conexao, avancar: (min: number) => (agora += min * 60_000) };
}

beforeEach(() => {
  sessao = {};
  chamadas = [];
});

describe('token fetch through Native Messaging', () => {
  it('saves the token and the port, and connects again', async () => {
    responder = () => ({ ok: true, token: TOKEN, port: 30000, server: 'started' });
    const { novo, visto, conexao } = criar();
    const pairing = novo();
    await pairing.request('no_token');
    assert.deepEqual(chamadas, [[NATIVE_HOST_NAME, { type: 'connect' }]]);
    assert.deepEqual(conexao(), { token: TOKEN, bridgePort: 30000 });
    assert.deepEqual(visto, { reconexoes: 1, gravacoes: 1 });
    assert.equal(pairing.getLauncher(), 'started');
    assert.ok(!JSON.stringify(sessao).includes(TOKEN), 'the token does not stay in the fetch memory');
  });

  it('one fetch per reason, with a growing interval that survives the end of the service worker', async () => {
    responder = () => ({ ok: true, token: TOKEN, port: 27841, server: 'busy' });
    const { novo, visto, avancar } = criar({ token: TOKEN, bridgePort: 27841 });
    const pedir = async (motivo: 'offline' | 'untrusted', instancia = novo()) => {
      const antes = chamadas.length;
      await instancia.request(motivo);
      return chamadas.length - antes;
    };
    assert.equal(await pedir('untrusted'), 1);
    assert.equal(await pedir('untrusted'), 0);
    assert.equal(await pedir('offline'), 1, 'another reason has its own interval');
    avancar(0.6);
    assert.equal(await pedir('untrusted'), 1);
    avancar(1.9);
    assert.equal(await pedir('untrusted'), 0, 'the second wait is longer');
    avancar(0.2);
    assert.equal(await pedir('untrusted'), 1);
    let total = 0;
    for (let i = 0; i < 60; i += 1) {
      avancar(1);
      total += await pedir('untrusted');
    }
    assert.ok(total <= 5, `${total} fetches in one hour`);
    assert.deepEqual(visto, { reconexoes: 0, gravacoes: 0 }, 'port of another program changes nothing');

    const pairing = novo();
    await pairing.start();
    assert.equal(pairing.getLauncher(), 'busy', 'a request from the person does not wait');
    await pairing.noteConnected();
    avancar(0.6);
    assert.equal(await pedir('untrusted'), 1, 'after connecting, the wait goes back to the shortest');
  });

  it('a connection that came back during the fetch is not dropped', async () => {
    let soltar = (_v: unknown) => {};
    responder = () => new Promise((r) => (soltar = r));
    const atual = { token: TOKEN, bridgePort: 27841 };
    for (const [estado, resposta, reconexoes] of [
      ['connected', { token: TOKEN, port: 27841 }, 0],
      ['connected', { token: 'e'.repeat(64), port: 1 }, 0],
      ['connecting', { token: TOKEN, port: 27841 }, 0],
      ['connecting', { token: 'e'.repeat(64), port: 27841 }, 1],
      ['auth_error', { token: TOKEN, port: 27841 }, 1],
    ] as const) {
      sessao = {};
      chamadas = [];
      const { novo, visto, mudarEstado } = criar(atual);
      const busca = novo().request('offline');
      while (chamadas.length === 0) await new Promise((r) => setImmediate(r));
      mudarEstado(estado);
      soltar({ ok: true, server: 'running', ...resposta });
      await busca;
      assert.equal(visto.reconexoes, reconexoes, `${estado} ${JSON.stringify(resposta)}`);
      if (estado === 'connected') assert.equal(visto.gravacoes, 0);
    }
    chamadas = [];
    const { novo, visto, mudarEstado } = criar(atual);
    mudarEstado('connected');
    assert.equal(await novo().start(), 'running');
    assert.deepEqual([chamadas.length, visto.reconexoes], [0, 0], 'starting what is already started does nothing');
  });

  it('chamadas juntas usam a mesma busca', async () => {
    let soltar = (_v: unknown) => {};
    responder = () => new Promise((r) => (soltar = r));
    const pairing = criar().novo();
    const todas = [pairing.start(), pairing.start(), pairing.request('offline')];
    while (chamadas.length === 0) await new Promise((r) => setImmediate(r));
    assert.equal(pairing.isRunning(), true);
    soltar({ ok: false, error: 'origin' });
    await Promise.all(todas);
    assert.equal(chamadas.length, 1);
    assert.equal(pairing.getLauncher(), 'refused');
  });

  it('restart asks for `restart` even with the extension connected, and says why it did not replace', async () => {
    const { novo, mudarEstado, visto } = criar({ token: TOKEN, bridgePort: 30000 });
    const p = novo();
    mudarEstado('connected');
    for (const server of ['working', 'busy', 'running', 'started', 'failed']) {
      responder = () => ({ ok: true, token: TOKEN, port: 30000, server });
      assert.equal(await p.restart(), server);
      assert.deepEqual(chamadas.at(-1), [NATIVE_HOST_NAME, { type: 'restart' }]);
    }
    assert.deepEqual([visto.reconexoes, visto.gravacoes], [0, 0], 'the one who reconnects is the one who asked');
    // With an ordinary fetch in progress, waits for it and only then asks for the replacement.
    chamadas = [];
    mudarEstado('disconnected');
    responder = () => ({ ok: true, token: TOKEN, port: 30000, server: 'started' });
    await Promise.all([p.start(), p.restart()]);
    assert.deepEqual(chamadas.map((c) => (c[1] as { type: string }).type), ['connect', 'restart']);
  });

  it('an out-of-format reply and a missing program do not change the connection', async () => {
    const casos: Array<[unknown, string]> = [
      [null, 'refused'],
      [{ ok: true, token: 'curto', port: 1, server: 'running' }, 'refused'],
      [{ ok: true, token: TOKEN, port: 70000, server: 'running' }, 'refused'],
      [{ ok: true, token: TOKEN, port: 1, server: 'x' }, 'refused'],
      [{ ok: false, error: 'config' }, 'refused'],
      [new Error('Specified native messaging host not found.'), 'missing'],
      [new Error('Access to the specified native messaging host is forbidden.'), 'missing'],
      [new Error('Native host has exited.'), 'failed'],
    ];
    for (const [resposta, esperado] of casos) {
      sessao = {};
      responder = () => {
        if (resposta instanceof Error) throw resposta;
        return resposta;
      };
      const { novo, visto } = criar();
      const pairing = novo();
      await pairing.start();
      assert.equal(pairing.getLauncher(), esperado, String(resposta));
      assert.deepEqual(visto, { reconexoes: 0, gravacoes: 0 });
    }
  });
});

describe('state of the three parts', () => {
  const base = { state: 'disconnected', problem: 'offline', pairing: false, launcher: 'unknown', agentFound: true } as const;
  it('says what is missing in each case', () => {
    assert.deepEqual(describeLink({ ...base, state: 'connected', problem: null }), {
      server: 'running',
      extension: 'connected',
      agent: 'found',
      startServer: 'available',
    });
    assert.deepEqual(describeLink({ ...base, launcher: 'missing' }), {
      server: 'stopped',
      extension: 'disconnected',
      agent: 'unknown',
      startServer: 'setup_needed',
    });
    assert.equal(describeLink({ ...base, pairing: true }).server, 'starting');
    assert.equal(describeLink({ ...base, launcher: 'busy' }).server, 'port_busy');
    assert.equal(describeLink({ ...base, state: 'auth_error', problem: 'version' }).server, 'outdated');
    assert.equal(describeLink({ ...base, state: 'auth_error', problem: 'no_token' }).extension, 'no_token');
    assert.equal(describeLink({ ...base, state: 'connected', problem: null, agentFound: false }).agent, 'missing');
  });
});

it('the manifest pins the ID with the project\'s public key', () => {
  const ler = (p: string) => JSON.parse(fs.readFileSync(path.resolve(p), 'utf8')) as Record<string, unknown>;
  assert.equal(ler('public/manifest.json').key, ler('../../scripts/release/extension-key.json').key);
});
