/**
 * What each outside agent is doing in the browser. Only in the service worker's memory: nothing goes to
 * `chrome.storage`, to disk or to the export. When Chrome restarts the extension, the server says again
 * which sessions exist and which are stopped; the earlier steps are lost.
 */
import { countActions, stepRows, type ActionStep, type AgentLabel, type AgentSessionInfo } from '@agy-chrome/shared';
import type { AgentStepsView, AgentSummary } from '../shared/ui-messages.js';

/** Rows kept per session. Counts rows, not steps: a batch has up to 25. */
export const MAX_ROWS = 300;
const MAX_TABS = 15;
/** The panel receives at most one summary every so often, however fast the agent is. */
const NOTICE_MS = 120;

interface KeptStep {
  n: number;
  rev: number;
  rows: number;
  step: ActionStep;
}

interface Session extends AgentSessionInfo {
  /**
   * Changes if the session leaves the list and comes back with the same id: what the panel had of it no
   * longer counts.
   */
  epoch: string;
  steps: KeptStep[];
  rows: number;
  nextN: number;
  rev: number;
  lastAt: number;
  actions: number;
  dropped: number;
  tabs: number[];
  partial: boolean;
}

/** What the notice shows: of a batch, the current part, or the last one after it finished. */
function headline(step: ActionStep): ActionStep {
  const { parts, index: _index, ...rest } = step;
  return parts && !isOpen(step) ? { ...rest, target: undefined, ...stepRows(step).at(-1) } : rest;
}

const isOpen = (step: ActionStep): boolean => step.state === 'active' || step.state === 'waiting';
/** The most recent that fits. The search starts from the end, where what is still running is. */
function latest(steps: readonly KeptStep[], fits: (step: ActionStep) => boolean): KeptStep | undefined {
  for (let i = steps.length - 1; i >= 0; i -= 1) if (fits(steps[i]!.step)) return steps[i];
  return undefined;
}
const UNKNOWN: AgentLabel = { agent: 'other', n: 1 };

export class Agents {
  private readonly bornAt = Date.now();
  private readonly sessions = new Map<string, Session>();
  /**
   * What the person asked and the server has not confirmed yet. Meanwhile their request holds, even if a
   * list sent earlier arrives.
   */
  private readonly asked = new Map<string, boolean>();
  private listed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly onChange: () => void) {}

  /** All sessions, according to the server. */
  sync(list: readonly AgentSessionInfo[]): void {
    this.listed = true;
    const ids = new Set(list.map((info) => info.id));
    for (const id of this.sessions.keys()) if (!ids.has(id)) this.sessions.delete(id);
    for (const info of list) {
      if (this.asked.get(info.id) === info.stopped) this.asked.delete(info.id);
      const known = this.sessions.get(info.id);
      if (known) {
        known.stopped = info.stopped;
        known.refusedAt = info.refusedAt;
        continue;
      }
      this.sessions.set(info.id, {
        ...info,
        epoch: crypto.randomUUID(),
        steps: [],
        rows: 0,
        nextN: 1,
        // Never repeats the number the panel kept from last time.
        rev: Date.now(),
        lastAt: info.startedAt,
        actions: 0,
        dropped: 0,
        tabs: [],
        partial: info.startedAt < this.bornAt,
      });
    }
    this.onChange();
  }

  /** The connection dropped: a new server may not know who was stopped. */
  disconnected(): void {
    for (const [id, session] of this.sessions) if (session.stopped && !this.asked.has(id)) this.asked.set(id, true);
  }

  /** What to tell the server as soon as the connection is back. */
  stoppedIds(): string[] {
    return [...this.asked].filter(([, stopped]) => stopped).map(([id]) => id);
  }

  isStopped(id: string | undefined): boolean {
    return id !== undefined && (this.asked.get(id) ?? this.sessions.get(id)?.stopped ?? false);
  }

  /** Takes effect right here, without waiting for the server: a call may be on its way. */
  ask(id: string, stopped: boolean): void {
    this.asked.set(id, stopped);
    this.onChange();
  }

  label(id: string | undefined): AgentLabel {
    const session = id === undefined ? undefined : this.sessions.get(id);
    return session ? { agent: session.agent, n: session.n } : UNKNOWN;
  }

  /**
   * A service worker that has just woken up does not have the list yet: when in doubt, the person's Stop
   * holds.
   */
  mayHave(id: string): boolean {
    return !this.listed || this.sessions.has(id);
  }

  /** Progress reported by whoever runs the tool. */
  onStep(id: string | undefined, step: ActionStep): void {
    const session = id === undefined ? undefined : this.sessions.get(id);
    if (!session) return;
    session.rev += 1;
    session.lastAt = Date.now();
    const rows = stepRows(step).length;
    const known = latest(session.steps, (kept) => kept.id === step.id);
    if (known) {
      session.rows += rows - known.rows;
      Object.assign(known, { step, rows, rev: session.rev });
    } else {
      session.steps.push({ n: session.nextN, rev: session.rev, rows, step });
      session.nextN += 1;
      session.rows += rows;
    }
    if (!isOpen(step)) session.actions += countActions([step]);
    while (session.rows > MAX_ROWS && session.steps.length > 1) {
      const old = session.steps.shift()!;
      session.rows -= old.rows;
      session.dropped += countActions([old.step]);
    }
    if (step.tabId !== undefined && session.tabs.at(-1) !== step.tabId) {
      session.tabs = [...session.tabs.filter((tab) => tab !== step.tabId), step.tabId].slice(-MAX_TABS);
    }
    this.noticeSoon();
  }

  private noticeSoon(): void {
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.onChange();
    }, NOTICE_MS);
  }

  /** `null` until the server says which exist: an empty list means none exists. */
  summaries(): AgentSummary[] | null {
    if (!this.listed) return null;
    return [...this.sessions.values()].map((session) => {
      const { id, agent, n, rev, lastAt, actions, tabs, refusedAt } = session;
      const open = latest(session.steps, isOpen)?.step;
      const step = open ?? session.steps.at(-1)?.step;
      return {
        id,
        agent,
        n,
        rev,
        busy: open !== undefined,
        lastAt,
        actions,
        tabs,
        tabId: tabs.at(-1),
        stopped: this.isStopped(id),
        ...(step ? { step: headline(step) } : {}),
        ...(refusedAt === undefined ? {} : { refusedAt }),
      };
    });
  }

  /** Only what changed since `rev`; everything, if the panel's copy is from another epoch. */
  steps(id: string, epoch: string | undefined, rev = 0): AgentStepsView | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    const since = epoch === session.epoch ? rev : 0;
    return {
      epoch: session.epoch,
      rev: session.rev,
      steps: session.steps.filter((kept) => kept.rev > since).map(({ n, step }) => ({ n, step })),
      first: session.steps[0]?.n ?? session.nextN,
      dropped: session.dropped,
      partial: session.partial,
    };
  }
}
