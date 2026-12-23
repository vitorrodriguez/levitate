/**
 * Fetching the token and port through Native Messaging: Chrome starts the Levitate program, which also
 * starts the server if stopped. The token does not go over the network or through another extension.
 */
import { NATIVE_HOST_NAME, type NativeHostRequest, type NativeHostResponse } from '@agy-chrome/shared';
import { needsReconnect } from '../shared/connection-settings.js';
import type { ConnectionState, LauncherState } from '../shared/ui-messages.js';

/** Why the fetch was requested. Each reason has its own interval. */
export type PairReason = 'no_token' | 'offline' | 'untrusted';

/** Wait after the 1st, 2nd, 3rd... consecutive fetch for the same reason. */
const WAIT_MINUTES = [0.5, 2, 5, 15, 30];
/** Without a registered program no process is started, and `setup` may be on its way. */
const MAX_COUNT_WHEN_MISSING = 2;
const MEMORY_KEY = 'levitate_native_pairing';

/**
 * Kept in `storage.session` because Chrome shuts down the idle service worker and the alarm wakes it every
 * minute: in memory, the count would restart and the program would be started every minute.
 */
interface PairMemory {
  tries: Partial<Record<PairReason, { count: number; at: number }>>;
  launcher: LauncherState;
}

export interface NativePairingDeps {
  getConnection(): Promise<{ token: string; bridgePort: number }>;
  saveConnection(next: { token: string; bridgePort: number }): Promise<void>;
  getState(): ConnectionState;
  reconnect(): Promise<void>;
  onChange(): void;
  now?: () => number;
}

function parseResponse(value: unknown): Extract<NativeHostResponse, { ok: true }> | null {
  const res = value as Partial<Extract<NativeHostResponse, { ok: true }>> | null | undefined;
  const valid =
    res?.ok === true &&
    typeof res.token === 'string' &&
    res.token.length >= 32 &&
    Number.isInteger(res.port) &&
    res.port! > 0 &&
    res.port! <= 65535 &&
    ['running', 'started', 'busy', 'failed', 'working'].includes(res.server as string);
  return valid ? (res as Extract<NativeHostResponse, { ok: true }>) : null;
}

export class NativePairing {
  private running: Promise<LauncherState> | null = null;
  private launcher: LauncherState = 'unknown';

  constructor(private readonly deps: NativePairingDeps) {}

  /** A fetch is in progress. */
  isRunning(): boolean {
    return this.running !== null;
  }

  getLauncher(): LauncherState {
    return this.launcher;
  }

  /** Fetch requested by the extension itself: respects the reason's interval. */
  async request(reason: PairReason): Promise<void> {
    if (this.running) return;
    const memory = await this.load();
    const last = memory.tries[reason];
    const now = (this.deps.now ?? Date.now)();
    if (last) {
      const wait = WAIT_MINUTES[Math.min(last.count, WAIT_MINUTES.length) - 1]! * 60_000;
      // A clock that went back in time must not prolong the wait.
      if (now >= last.at && now < last.at + wait) return;
    }
    if (this.running) return;
    memory.tries[reason] = { count: (last?.count ?? 0) + 1, at: now };
    await this.run(memory);
  }

  /** "Start the server": the person asked, so do not wait. */
  async start(): Promise<LauncherState> {
    if (this.deps.getState() === 'connected') return 'running';
    return this.running ?? this.run(await this.load());
  }

  /** "Restart the program": replaces the server left over from another version. */
  async restart(): Promise<LauncherState> {
    const memory = await this.load();
    // Last: an ordinary fetch starting in the middle would answer instead of the replacement.
    while (this.running) await this.running.catch(() => {});
    return this.run(memory, 'restart');
  }

  /** Connected: the next failure goes back to the shortest wait, counted from the last fetch. */
  async noteConnected(): Promise<void> {
    const memory = await this.load();
    for (const entry of Object.values(memory.tries)) entry.count = 1;
    // What the last fetch saw is over. `missing` and `refused` stay: the token may have been pasted.
    if (this.launcher === 'busy' || this.launcher === 'failed' || this.launcher === 'working') this.launcher = 'running';
    await this.save({ ...memory, launcher: this.launcher });
  }

  private run(memory: PairMemory, type: NativeHostRequest['type'] = 'connect'): Promise<LauncherState> {
    this.running ??= this.fetchToken(memory, type).finally(() => {
      this.running = null;
      this.deps.onChange();
    });
    return this.running;
  }

  private async fetchToken(memory: PairMemory, type: NativeHostRequest['type']): Promise<LauncherState> {
    await this.save(memory);
    this.deps.onChange();
    let raw: unknown;
    try {
      raw = await chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, { type } satisfies NativeHostRequest);
    } catch (err) {
      // Chrome does not give the reason as a code. "Not found" and "forbidden" call for `setup`.
      const text = err instanceof Error ? err.message : String(err);
      return this.finish(memory, /not found|forbidden|undefined|not a function/i.test(text) ? 'missing' : 'failed');
    }
    const res = parseResponse(raw);
    if (!res) return this.finish(memory, 'refused');

    await this.finish(memory, res.server);
    // The connection may have come back during the fetch. Dropping it would interrupt an action that
    // already ran on the page, and the agent would repeat it.
    if (this.deps.getState() === 'connected') return res.server;
    const before = await this.deps.getConnection();
    const next = { token: res.token, bridgePort: res.port };
    if (before.token !== next.token || before.bridgePort !== next.bridgePort) await this.deps.saveConnection(next);
    // Port of another program or a server that did not come up: the slow retry of `ws-client` goes on.
    const ready = res.server === 'running' || res.server === 'started';
    if (ready && needsReconnect(before, next, this.deps.getState())) await this.deps.reconnect();
    return res.server;
  }

  private async finish(memory: PairMemory, launcher: LauncherState): Promise<LauncherState> {
    this.launcher = launcher;
    if (launcher === 'missing') {
      for (const entry of Object.values(memory.tries)) entry.count = Math.min(entry.count, MAX_COUNT_WHEN_MISSING);
    }
    await this.save({ ...memory, launcher });
    return launcher;
  }

  private async load(): Promise<PairMemory> {
    const stored = (await chrome.storage.session.get(MEMORY_KEY))[MEMORY_KEY] as PairMemory | undefined;
    if (stored && this.launcher === 'unknown') this.launcher = stored.launcher;
    return { tries: { ...stored?.tries }, launcher: this.launcher };
  }

  private async save(memory: PairMemory): Promise<void> {
    await chrome.storage.session.set({ [MEMORY_KEY]: memory });
  }
}
