import type { ChatResumePoint, ChatStreamEvent } from '@agy-chrome/shared';

/** How long a finished turn can still be requested again. */
const KEEP_FINISHED_MS = 10 * 60_000;
const MAX_FINISHED = 20;
/** Past this, the turn's oldest events are discarded. */
const MAX_EVENTS = 50_000;

const LOST_MESSAGE = 'The local bridge restarted and this answer was interrupted.';

interface TurnLog {
  sessionId: string;
  seq: number;
  events: ChatStreamEvent[];
  finishedAt: number | null;
}

/**
 * What each panel turn has produced so far, in memory only. Chrome shuts down the extension whenever it
 * likes, and the agent carries on: when it comes back and says how far it got, the rest comes from here.
 */
export class ChatTurns {
  private readonly logs = new Map<string, TurnLog>();
  /** Until the extension says what it already has, new events are only stored. */
  private listening = false;

  constructor(private readonly send: (event: ChatStreamEvent) => void) {}

  begin(turnId: string, sessionId: string): void {
    // Whoever sends a message is listening, whether or not it has said what it already had.
    this.listening = true;
    this.logs.set(turnId, { sessionId, seq: 0, events: [], finishedAt: null });
  }

  record(event: ChatStreamEvent): void {
    const log = this.logs.get(event.turnId);
    if (!log || log.finishedAt !== null) return;
    const numbered = { ...event, seq: ++log.seq };
    log.events.push(numbered);
    if (log.events.length > MAX_EVENTS) log.events.shift();
    if (event.type === 'result' || event.type === 'error') {
      log.finishedAt = Date.now();
      this.dropOld();
    }
    if (this.listening) this.send(numbered);
  }

  /** New connection: waits for `chat:resume` before speaking. */
  pause(): void {
    this.listening = false;
  }

  /** Sends what was missed and returns the running conversations the extension does not know about. */
  resume(points: readonly ChatResumePoint[]): string[] {
    this.listening = true;
    for (const { turnId, sessionId, seq } of points) {
      const log = this.logs.get(turnId);
      if (!log) {
        this.send({ type: 'error', turnId, sessionId, code: 'lost', message: LOST_MESSAGE });
        continue;
      }
      for (const event of log.events) if (event.seq! > seq) this.send(event);
    }
    const wanted = new Set(points.map((p) => p.turnId));
    return [...this.logs]
      .filter(([turnId, log]) => log.finishedAt === null && !wanted.has(turnId))
      .map(([, log]) => log.sessionId);
  }

  private dropOld(): void {
    const finished = [...this.logs].filter(([, log]) => log.finishedAt !== null);
    const limit = Date.now() - KEEP_FINISHED_MS;
    for (const [i, [turnId, log]] of finished.entries()) {
      if (log.finishedAt! < limit || i < finished.length - MAX_FINISHED) this.logs.delete(turnId);
    }
  }
}
