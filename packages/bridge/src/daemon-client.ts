import crypto from 'node:crypto';
import http from 'node:http';
import { HEX_32_BYTES } from '@agy-chrome/shared';
import { newNonce, signProof } from './auth-proof.js';
import { timingSafeTokenEqual, type BridgeConfig } from './config.js';

/**
 * `offline`: nobody answers on the port. `outdated`: what answers does not know the proof route.
 * `untrusted`: what answers did not prove it knows the token.
 */
export type DaemonState = 'ready' | 'offline' | 'outdated' | 'untrusted';

export class DaemonNotReadyError extends Error {
  constructor(readonly state: Exclude<DaemonState, 'ready'>) {
    super(state);
  }
}

export function describeDaemonProblem(state: Exclude<DaemonState, 'ready'>, port: number): string {
  if (state === 'outdated') {
    return `The daemon on port ${port} is another version: update it and reload the extension.`;
  }
  if (state === 'untrusted') {
    return (
      `The program answering on port ${port} did not prove that it knows the pairing token, and nothing was sent to it. ` +
      'If the token was changed, restart the daemon and the agent. If it was not, another program may be using the port.'
    );
  }
  return `The daemon does not answer on port ${port}.`;
}

type Target = Pick<BridgeConfig, 'host' | 'port' | 'token'>;

interface RawResponse {
  status: number;
  text: string;
}

function send(
  agent: http.Agent,
  target: Target,
  options: {
    method: 'GET' | 'POST';
    path: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    mustReuseSocket?: boolean;
    signal?: AbortSignal;
  }
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        agent,
        host: target.host,
        port: target.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
        signal: options.signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 500, text: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('socket', () => {
      // The event comes before any byte: a new connection belongs to someone who has not proven anything
      // yet.
      if (options.mustReuseSocket && !req.reusedSocket) {
        req.destroy(new Error('The verified connection was closed before the request'));
      }
    });
    req.setTimeout(options.timeoutMs, () => req.destroy(new Error('HTTP request timed out')));
    req.on('error', reject);
    req.end(options.body);
  });
}

function parseObject(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Asks the daemon to prove it knows the token. Returns the nonce that the next request signs. */
async function challengeDaemon(
  agent: http.Agent,
  target: Target,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<string[]> {
  const clientNonce = newNonce();
  let res: RawResponse;
  try {
    res = await send(agent, target, {
      method: 'GET',
      path: '/auth/challenge',
      headers: { 'X-Levitate-Nonce': clientNonce },
      timeoutMs,
      signal,
    });
  } catch {
    // Given up is not "nobody answers", which would start the daemon and ask again.
    signal?.throwIfAborted();
    throw new DaemonNotReadyError('offline');
  }
  const { serverNonce, proof } = parseObject(res.text);
  if (res.status === 401 || res.status === 404) throw new DaemonNotReadyError('outdated');
  if (typeof serverNonce !== 'string' || !HEX_32_BYTES.test(serverNonce) || typeof proof !== 'string') {
    throw new DaemonNotReadyError('untrusted');
  }
  const nonces = [clientNonce, serverNonce];
  if (!timingSafeTokenEqual(proof, signProof(target.token, 'http:daemon', [...nonces, target.port]))) {
    throw new DaemonNotReadyError('untrusted');
  }
  return nonces;
}

/**
 * One connection per call: the proof holds for whoever is at the other end of this connection, and only of
 * it.
 */
async function withConnection<T>(run: (agent: http.Agent) => Promise<T>): Promise<T> {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    return await run(agent);
  } finally {
    agent.destroy();
  }
}

export async function getDaemonState(target: Target, timeoutMs = 1_000): Promise<DaemonState> {
  try {
    await withConnection((agent) => challengeDaemon(agent, target, timeoutMs));
    return 'ready';
  } catch (err) {
    return err instanceof DaemonNotReadyError ? err.state : 'offline';
  }
}

/**
 * Checks the daemon and, on the same connection, makes the signed request. The token is not sent; if the
 * port changes owner, not even the request body reaches the new owner.
 */
export async function requestDaemon(
  target: Target,
  /** Aborting closes the connection, which is how the daemon learns that nobody waits for the answer. */
  options: { method: 'GET' | 'POST'; path: string; body?: unknown; timeoutMs: number; signal?: AbortSignal }
): Promise<{ status: number; data: unknown }> {
  return withConnection(async (agent) => {
    const nonces = await challengeDaemon(agent, target, Math.min(options.timeoutMs, 5_000), options.signal);
    const body = options.body === undefined ? '' : JSON.stringify(options.body);
    const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
    const proof = signProof(target.token, 'http:client', [
      ...nonces,
      target.port,
      options.method,
      options.path,
      bodyHash,
    ]);
    const res = await send(agent, target, {
      method: options.method,
      path: options.path,
      headers: {
        Authorization: `Levitate-HMAC ${bodyHash}.${proof}`,
        ...(options.body === undefined
          ? {}
          : { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) }),
      },
      body: options.body === undefined ? undefined : body,
      timeoutMs: options.timeoutMs,
      mustReuseSocket: true,
      signal: options.signal,
    });
    let data: unknown;
    try {
      data = res.text ? JSON.parse(res.text) : {};
    } catch {
      data = { error: res.text };
    }
    return { status: res.status, data };
  });
}
