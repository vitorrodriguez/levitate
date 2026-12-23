import {
  HEX_32_BYTES,
  PROTOCOL_VERSION,
  VERSION_MISMATCH_MESSAGE,
  authProofText,
  isSameProtocol,
  type AuthProofLabel,
  type DaemonToExtMessage,
  type ExtToDaemonMessage,
} from '@agy-chrome/shared';
import { texts } from '../shared/texts.js';
import type { ExtensionSettings } from '../shared/storage.js';
import type { ConnectionProblem, ConnectionState } from '../shared/ui-messages.js';

/** Whatever takes the port and stays silent must not leave the panel on "connecting" forever. */
const HANDSHAKE_TIMEOUT_MS = 6_000;

/** An authentication failure only passes when something changes on the computer: no need to hurry. */
const AUTH_RETRY_MS = { first: 10_000, max: 60_000 };

const OFFLINE_MESSAGE = 'Bridge daemon offline. Start it with `npm.cmd run daemon`.';
const TOKEN_MISSING_MESSAGE =
  'Pairing token missing. Run the Levitate installer or `npm.cmd run token` and paste it in Settings, Advanced.';
const untrustedMessage = (port: number) =>
  `The program answering on port ${port} did not prove that it knows the pairing token, and nothing was sent to it. ` +
  'Check the token in Settings, Advanced. If it is right, another program may be using the port.';

function newNonce(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(32)));
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(hex.match(/../g) ?? [], (pair) => parseInt(pair, 16));
}

async function hmacKey(token: string): Promise<CryptoKey> {
  // With an empty key anyone can compute the proof.
  if (!token) throw new Error('No pairing token');
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(token),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

type ProofParts = ReadonlyArray<string | number>;

async function signProof(token: string, label: AuthProofLabel, parts: ProofParts): Promise<string> {
  const text = new TextEncoder().encode(authProofText(label, parts));
  return toHex(new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(token), text)));
}

/** `crypto.subtle.verify` compares in constant time. */
async function verifyProof(
  token: string,
  label: AuthProofLabel,
  parts: ProofParts,
  proof: unknown
): Promise<boolean> {
  if (typeof proof !== 'string' || !HEX_32_BYTES.test(proof)) return false;
  const text = new TextEncoder().encode(authProofText(label, parts));
  return crypto.subtle.verify('HMAC', await hmacKey(token), fromHex(proof), text);
}

export interface BridgeWsCallbacks {
  onStateChange: (state: ConnectionState, error: string | null) => void;
  onMessage: (msg: DaemonToExtMessage) => void;
  /** A failure that Native Messaging may solve. Comes at each attempt; the receiver controls the pace. */
  onTrouble?: (problem: Exclude<ConnectionProblem, 'version'>) => void;
}

export class BridgeWsClient {
  private ws: WebSocket | null = null;
  private state: ConnectionState = 'disconnected';
  private lastError: string | null = null;
  private problem: ConnectionProblem | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private manualDisconnect = false;
  /** Daemon and extension have already proven to each other that they know the token. */
  private authenticated = false;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private settingsProvider: () => Promise<ExtensionSettings>;
  private readonly callbacks: BridgeWsCallbacks;

  constructor(
    settingsProvider: () => Promise<ExtensionSettings>,
    callbacks: BridgeWsCallbacks
  ) {
    this.settingsProvider = settingsProvider;
    this.callbacks = callbacks;
  }

  getState(): { state: ConnectionState; error: string | null; problem: ConnectionProblem | null } {
    return { state: this.state, error: this.lastError, problem: this.problem };
  }

  private setState(
    state: ConnectionState,
    error: string | null = null,
    problem: ConnectionProblem | null = null
  ): void {
    this.state = state;
    this.lastError = error;
    this.problem = problem;
    this.callbacks.onStateChange(state, error);
  }

  private clearTimers(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private hasLiveSocket(): boolean {
    return this.ws?.readyState === WebSocket.OPEN || this.ws?.readyState === WebSocket.CONNECTING;
  }

  async connect(force = false): Promise<void> {
    if (force) {
      this.reconnectAttempts = 0;
      this.closeSocket();
    }
    this.manualDisconnect = false;
    if (this.hasLiveSocket()) return;

    const settings = await this.settingsProvider();
    // Another call may have opened the connection, or the person disconnected, during the read.
    if (this.manualDisconnect || this.hasLiveSocket()) return;

    // Without a token there is nothing to prove nor a way to check who answers: the port is not even tried.
    if (!settings.token) {
      this.giveUp('auth_error', TOKEN_MISSING_MESSAGE, 'no_token');
      return;
    }

    // A new attempt on its own after a refusal: the notice stays on screen until there is an answer.
    if (force || this.state !== 'auth_error') this.setState('connecting');

    const url = `ws://127.0.0.1:${settings.bridgePort}/ws`;
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch (err) {
      this.giveUp('disconnected', err instanceof Error ? err.message : String(err), 'offline');
      return;
    }

    this.ws = socket;
    this.authenticated = false;
    this.clearTimers();

    const { token, bridgePort } = settings;
    const clientNonce = newNonce();
    let proofSent = false;

    /**
     * Drops the connection at once, without waiting for the close: whoever is on the other side does not
     * choose when the next attempt comes.
     */
    const end = (state: 'auth_error' | 'disconnected', message: string, problem: ConnectionProblem) => {
      if (this.ws !== socket) return;
      this.closeSocket();
      this.giveUp(state, message, problem);
    };
    /** Does not show text coming from someone who did not identify themselves. */
    const failVersion = () => end('auth_error', VERSION_MISMATCH_MESSAGE, 'version');
    const failUntrusted = () => end('auth_error', untrustedMessage(bridgePort), 'untrusted');

    this.handshakeTimer = setTimeout(() => end('disconnected', OFFLINE_MESSAGE, 'offline'), HANDSHAKE_TIMEOUT_MS);

    socket.addEventListener('open', () => {
      if (this.ws !== socket) return;
      const hello: ExtToDaemonMessage = {
        type: 'auth:hello',
        protocolVersion: PROTOCOL_VERSION,
        clientNonce,
        extensionVersion: chrome.runtime.getManifest().version,
      };
      socket.send(JSON.stringify(hello));
    });

    const handleHandshake = async (msg: DaemonToExtMessage): Promise<void> => {
      if (msg.type === 'auth:challenge' && !proofSent) {
        if (!isSameProtocol(msg.protocolVersion)) return failVersion();
        const { serverNonce } = msg;
        const parts = [clientNonce, serverNonce, chrome.runtime.id, bridgePort];
        const trusted =
          typeof serverNonce === 'string' &&
          HEX_32_BYTES.test(serverNonce) &&
          (await verifyProof(token, 'ws:daemon', parts, msg.proof));
        if (this.ws !== socket) return;
        if (!trusted) return failUntrusted();
        const proof = await signProof(token, 'ws:extension', parts);
        if (this.ws !== socket) return;
        proofSent = true;
        socket.send(JSON.stringify({ type: 'auth:proof', proof } satisfies ExtToDaemonMessage));
        return;
      }

      if (msg.type === 'auth:ok' && proofSent) {
        this.authenticated = true;
        this.clearTimers();
        this.reconnectAttempts = 0;
        this.setState('connected', null);
        this.startPing();
        this.callbacks.onMessage(msg);
        return;
      }

      if (msg.type === 'auth:error' && msg.code === 'proof') return failUntrusted();
      // An old daemon answers hello without a challenge: with `auth:error` without a code, `auth:paired` or
      // `auth:ok`.
      if (typeof msg.type === 'string' && msg.type.startsWith('auth:')) return failVersion();
      failUntrusted();
    };

    // Queued, because the proof check is asynchronous.
    let queue = Promise.resolve();
    socket.addEventListener('message', (evt) => {
      queue = queue.then(async () => {
        if (this.ws !== socket) return;
        let msg: DaemonToExtMessage | null;
        try {
          msg = JSON.parse(String(evt.data)) as DaemonToExtMessage | null;
        } catch {
          return;
        }
        if (!msg || typeof msg !== 'object') return;
        if (this.authenticated) this.callbacks.onMessage(msg);
        else await handleHandshake(msg);
      }).catch((err: unknown) => {
        console.error('[levitate] Could not handle a message from the daemon:', err);
        if (!this.authenticated) end('disconnected', OFFLINE_MESSAGE, 'offline');
      });
    });

    socket.addEventListener('close', (evt) => {
      // 4001 without a message before: a refusal that arrived only through the close.
      if (evt.code === 4001) failVersion();
      else if (evt.code === 4002 && this.authenticated) this.yieldToOtherProfile(socket);
      else end('disconnected', OFFLINE_MESSAGE, 'offline');
    });

    socket.addEventListener('error', () => {
      // Close event handles state & reconnect
    });
  }

  private startPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      this.send({ type: 'ping', ts: Date.now() });
    }, 20_000);
  }

  private giveUp(state: 'auth_error' | 'disconnected', message: string, problem: ConnectionProblem): void {
    this.setState(state, message, problem);
    this.scheduleReconnect();
    if (problem !== 'version') this.callbacks.onTrouble?.(problem);
  }

  /**
   * Two Chrome profiles with Levitate would take the connection from each other every second. The loser
   * waits for the `index.ts` alarm.
   */
  private yieldToOtherProfile(socket: WebSocket): void {
    if (this.ws !== socket) return;
    this.closeSocket();
    this.setState('disconnected', texts.setup.otherProfile);
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.manualDisconnect) return;
    const [first, max, factor] =
      this.state === 'auth_error' ? [AUTH_RETRY_MS.first, AUTH_RETRY_MS.max, 2] : [1_000, 10_000, 1.6];
    const delayMs = Math.min(max, first * Math.pow(factor, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualDisconnect) void this.connect();
    }, delayMs);
  }

  private closeSocket(): void {
    this.clearTimers();
    this.authenticated = false;
    if (this.ws) {
      const s = this.ws;
      this.ws = null;
      try {
        s.close(1000, 'Reconnecting');
      } catch {
        // Ignore
      }
    }
  }

  disconnect(): void {
    this.manualDisconnect = true;
    this.closeSocket();
    this.setState('disconnected', null);
  }

  /** Refuses to send before authentication: the group state carries the tabs' titles and addresses. */
  send(msg: ExtToDaemonMessage): boolean {
    if (!this.authenticated || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }
}
