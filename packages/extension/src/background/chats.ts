/**
 * Owner of the panel conversations. They carry on with the panel closed, in more than one window and after
 * Chrome restarts the service worker.
 *
 * The history is in `chrome.storage.local`, and only this module writes to it. The reply in progress is in
 * `chrome.storage.session`, which is memory and disappears when Chrome closes.
 */
import type { ActionStep, ChatResumePoint, ChatStreamEvent, StepState } from '@agy-chrome/shared';
import {
  applyPatch,
  readSteps,
  settleSteps,
  titleOf,
  upsertById,
  type ChatMessage,
  type ChatPatch,
  type ChatView,
  type Conversation,
} from '../shared/conversation.js';
import {
  clearChatSessions,
  deleteChatSession,
  loadChatSessions,
  upsertChatSession,
} from '../shared/storage.js';
import { texts } from '../shared/texts.js';
import type { ChatSummary } from '../shared/ui-messages.js';
import { sessionReady } from './version-sync.js';

const TURN_KEY = 'levitate_turn_';
const VIEWS_KEY = 'levitate_views';
/** The text arrives in small pieces: writes at most once every so often. */
const SAVE_TEXT_MS = 300;

/** Where a step notice came from: from the agent, via the server, or from whoever runs it. */
type StepSource = 'agent' | 'page';

interface StepLink {
  /** Step in the message. */
  step: string;
  tool: string;
  from: StepSource;
  /** Both sides have already spoken about this step. */
  paired: boolean;
}

interface LiveTurn {
  sessionId: string;
  turnId: string;
  startedAt: number;
  /** Last server event already applied. */
  seq: number;
  conversation: Conversation;
  links: Record<string, StepLink>;
  /** Finished, but not yet written to the history. */
  ended: boolean;
}

/** What goes to `storage.session`: the reply, not the whole conversation. */
type SavedTurn = Omit<LiveTurn, 'conversation' | 'ended'> & {
  answer: ChatMessage;
  writing: boolean;
  conversationId?: string;
};

export type ChatOutcome = 'result' | 'error' | 'stopped';

const isFinal = (state: StepState): boolean => state !== 'active' && state !== 'waiting';

export class Chats {
  private readonly epoch = crypto.randomUUID();
  private readonly revs = new Map<string, number>();
  private readonly live = new Map<string, LiveTurn>();
  private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Conversation each window shows, oldest to most recent. */
  private views: Array<[windowId: number, sessionId: string]> = [];
  private queue: Promise<unknown>;
  /** Before this, what was in progress has not been read yet. */
  readonly ready: Promise<void>;

  constructor(
    private readonly hooks: {
      onPatch: (patch: ChatPatch) => void;
      onEnd: (sessionId: string, outcome: ChatOutcome) => void;
    }
  ) {
    this.ready = this.restore();
    this.queue = this.ready;
  }

  private async restore(): Promise<void> {
    await sessionReady;
    const stored = await chrome.storage.session.get(null).catch(() => ({}) as Record<string, unknown>);
    this.views = (stored[VIEWS_KEY] as typeof this.views | undefined) ?? [];
    for (const [key, value] of Object.entries(stored)) {
      if (!key.startsWith(TURN_KEY)) continue;
      const { answer, writing, conversationId, ...turn } = value as SavedTurn;
      this.live.set(turn.sessionId, {
        ...turn,
        ended: false,
        conversation: { id: turn.sessionId, conversationId, messages: [answer], turn: { id: turn.turnId, writing } },
      });
    }
  }

  /** One history read or write at a time, in request order. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => {});
    return run;
  }

  running(): string[] {
    return [...this.live.values()].filter((turn) => !turn.ended).map((turn) => turn.sessionId);
  }

  isRunning(sessionId: string): boolean {
    return this.live.get(sessionId)?.ended === false;
  }

  /** What to tell the server when the connection is back. */
  resumePoints(): ChatResumePoint[] {
    return [...this.live.values()]
      .filter((turn) => !turn.ended)
      .map(({ turnId, sessionId, seq }) => ({ turnId, sessionId, seq }));
  }

  /** The `sessionId` conversation, or the one this window was showing, or the last one any showed. */
  view({ windowId, sessionId, refresh }: {
    windowId: number;
    sessionId?: string;
    /** Read only: the window keeps the conversation it had. */
    refresh?: boolean;
  }): Promise<ChatView> {
    return this.exclusive(async () => {
      const id =
        sessionId ??
        this.views.find(([window]) => window === windowId)?.[1] ??
        this.views.at(-1)?.[1] ??
        crypto.randomUUID();
      if (!refresh) this.setViews([...this.views.filter(([window]) => window !== windowId), [windowId, id]]);
      const stored = (await loadChatSessions()).find((session) => session.id === id);
      // From here on nothing waits: the conversation and the revision number are from the same instant.
      const live = this.live.get(id);
      const messages = (stored?.messages ?? []).map((m): ChatMessage => ({ ...m, steps: readSteps(m.steps) }));
      for (const message of live?.conversation.messages ?? []) upsertById(messages, message);
      return {
        epoch: this.epoch,
        rev: this.revs.get(id) ?? 0,
        conversation: {
          id,
          conversationId: live?.conversation.conversationId ?? stored?.conversationId,
          messages,
          turn: live && !live.ended ? live.conversation.turn : null,
        },
      };
    });
  }

  forgetWindow(windowId: number): void {
    void this.ready.then(() => this.setViews(this.views.filter(([window]) => window !== windowId)));
  }

  private setViews(views: typeof this.views): void {
    this.views = views;
    void chrome.storage.session.set({ [VIEWS_KEY]: views }).catch(() => {});
  }

  list(): Promise<ChatSummary[]> {
    return this.exclusive(async () =>
      (await loadChatSessions()).map((session) => ({
        id: session.id,
        title: session.title,
        model: session.model,
        updatedAt: session.updatedAt,
        messages: session.messages.length + (this.isRunning(session.id) ? 1 : 0),
      }))
    );
  }

  /**
   * Stores the question and opens the reply. Returns the agent conversation to continue, or `null` if this
   * conversation is already working.
   */
  begin(options: {
    sessionId: string;
    turnId: string;
    prompt: string;
    modelLabel: string;
  }): Promise<{ conversationId?: string } | null> {
    const { sessionId, turnId, prompt, modelLabel } = options;
    return this.exclusive(async () => {
      if (this.isRunning(sessionId)) return null;
      const stored = (await loadChatSessions()).find((session) => session.id === sessionId);
      const question: ChatMessage = { id: `user-${turnId}`, role: 'user', text: prompt, steps: [] };
      const messages = [...(stored?.messages ?? []), question];
      await upsertChatSession({
        id: sessionId,
        conversationId: stored?.conversationId,
        title: titleOf(messages) || texts.chat.untitled,
        model: modelLabel,
        updatedAt: Date.now(),
        messages,
      });
      const answer: ChatMessage = { id: turnId, role: 'assistant', text: '', steps: [] };
      const conversation: Conversation = {
        id: sessionId,
        conversationId: stored?.conversationId,
        messages: [],
        turn: null,
      };
      const turn: LiveTurn = { sessionId, turnId, startedAt: Date.now(), seq: 0, conversation, links: {}, ended: false };
      this.live.set(sessionId, turn);
      this.change(turn, { messages: [answer], turn: { id: turnId, writing: false } }, [question]);
      this.save(turn);
      return { conversationId: stored?.conversationId };
    });
  }

  /** Applies a change here and sends it to the panels. `before`: messages only they need. */
  private change(turn: LiveTurn, change: Partial<ChatPatch>, before: ChatMessage[] = []): void {
    const patch = this.numbered(turn.sessionId, change);
    // Copy: the real panel receives another, and here the text keeps growing.
    applyPatch(turn.conversation, structuredClone(patch));
    this.hooks.onPatch(before.length > 0 ? { ...patch, messages: [...before, ...(patch.messages ?? [])] } : patch);
  }

  private numbered(sessionId: string, change: Partial<ChatPatch>): ChatPatch {
    const rev = (this.revs.get(sessionId) ?? 0) + 1;
    this.revs.set(sessionId, rev);
    return { ...change, sessionId, epoch: this.epoch, rev };
  }

  private answerOf(turn: LiveTurn): ChatMessage {
    return turn.conversation.messages.find((message) => message.id === turn.turnId)!;
  }

  private save(turn: LiveTurn): void {
    clearTimeout(this.saveTimers.get(turn.sessionId));
    this.saveTimers.delete(turn.sessionId);
    const { conversation, ended: _ended, ...rest } = turn;
    const saved: SavedTurn = {
      ...rest,
      answer: this.answerOf(turn),
      writing: conversation.turn?.writing ?? false,
      conversationId: conversation.conversationId,
    };
    void chrome.storage.session.set({ [TURN_KEY + turn.sessionId]: saved }).catch(() => {});
  }

  private saveSoon(turn: LiveTurn): void {
    if (this.saveTimers.has(turn.sessionId)) return;
    this.saveTimers.set(
      turn.sessionId,
      setTimeout(() => this.save(turn), SAVE_TEXT_MS)
    );
  }

  /** Server event. A repeated, late or finished-turn one changes nothing. */
  onEvent(event: ChatStreamEvent): void {
    const turn = [...this.live.values()].find((t) => t.turnId === event.turnId);
    if (!turn || turn.ended) return;
    if (event.seq !== undefined) {
      if (event.seq <= turn.seq) return;
      turn.seq = event.seq;
    }
    switch (event.type) {
      case 'init':
        this.change(turn, { conversationId: event.conversationId });
        this.save(turn);
        return;
      case 'text_delta':
        this.change(turn, { text: event.text });
        this.saveSoon(turn);
        return;
      case 'step':
        this.mergeStep(turn, 'agent', event.tool, event.step);
        return;
      case 'result':
        this.finish(turn, 'result', event.response, event.conversationId);
        return;
      case 'error':
        this.finish(turn, 'error', event.code ? texts.chat[event.code] : event.message);
    }
  }

  /** Progress reported by whoever runs the tool. */
  onStep(sessionId: string, tool: string, step: ActionStep): void {
    const turn = this.live.get(sessionId);
    if (turn && !turn.ended) this.mergeStep(turn, 'page', tool, step);
  }

  /**
   * The agent and the extension talk about the same step without a number in common: the first still
   * unpaired request of the same tool is the pair. Whoever runs it knows more: the target name, the batch
   * part and how it ended. The agent only adds the end, if whoever runs it did not say.
   */
  private mergeStep(turn: LiveTurn, from: StepSource, tool: string, step: ActionStep): void {
    const { steps } = this.answerOf(turn);
    const byId = (id: string): ActionStep | undefined => steps.find((known) => known.id === id);
    let link = turn.links[step.id];
    if (!link) {
      const waiting = Object.values(turn.links).find(
        (l) => !l.paired && l.from !== from && l.tool === tool && (from === 'agent' || byId(l.step)?.state === 'active')
      );
      if (waiting) waiting.paired = true;
      link = { step: waiting?.step ?? step.id, tool, from, paired: Boolean(waiting) };
      turn.links[step.id] = link;
    }
    const known = byId(link.step);
    let next: ActionStep = { ...step, id: link.step };
    if (from === 'agent' && link.paired && known) {
      next = isFinal(step.state) && !isFinal(known.state) ? settleSteps([known], step.state)[0]! : known;
    }
    if (next === known) return;
    this.change(turn, { step: next });
    this.save(turn);
  }

  /** The person stopped this conversation. Whatever the agent still sends for this turn is ignored. */
  stop(sessionId: string): string | null {
    const turn = this.live.get(sessionId);
    if (!turn || turn.ended) return null;
    this.finish(turn, 'stopped');
    return turn.turnId;
  }

  fail(sessionId: string, message: string): void {
    const turn = this.live.get(sessionId);
    if (turn && !turn.ended) this.finish(turn, 'error', message);
  }

  private finish(turn: LiveTurn, outcome: ChatOutcome, text = '', conversationId?: string): void {
    const before = this.answerOf(turn);
    const answer: ChatMessage = {
      ...before,
      steps: settleSteps(before.steps, outcome === 'result' ? 'done' : outcome),
      durationMs: Date.now() - turn.startedAt,
    };
    const messages = [answer];
    if (outcome === 'stopped') answer.stopped = true;
    if (outcome === 'result' && !answer.text) answer.text = text || texts.chat.empty;
    if (outcome === 'error') {
      if (!answer.text && answer.steps.length === 0) Object.assign(answer, { role: 'error', text });
      else messages.push({ id: `error-${turn.turnId}`, role: 'error', text, steps: [] });
    }
    this.change(turn, { messages, turn: null, ...(conversationId ? { conversationId } : {}) });
    turn.ended = true;
    clearTimeout(this.saveTimers.get(turn.sessionId));
    this.saveTimers.delete(turn.sessionId);
    void this.exclusive(async () => {
      const stored = (await loadChatSessions()).find((session) => session.id === turn.sessionId);
      const all = [...(stored?.messages ?? [])];
      for (const message of messages) upsertById(all, message);
      await upsertChatSession({
        id: turn.sessionId,
        conversationId: turn.conversation.conversationId,
        title: stored?.title ?? texts.chat.untitled,
        model: stored?.model ?? '',
        updatedAt: Date.now(),
        messages: all,
      });
      this.live.delete(turn.sessionId);
      await chrome.storage.session.remove(TURN_KEY + turn.sessionId);
    }).catch((err: unknown) => console.error('[levitate] Chat not saved in the history:', err));
    this.hooks.onEnd(turn.sessionId, outcome);
  }

  /** Deletes an idle conversation. */
  delete(sessionId: string): Promise<void> {
    return this.exclusive(async () => {
      await deleteChatSession(sessionId);
      this.drop([sessionId]);
    });
  }

  /** Deletes the history, except what is working now. */
  clear(): Promise<void> {
    return this.exclusive(async () => {
      const all = (await loadChatSessions()).map((session) => session.id);
      const kept = new Set((await clearChatSessions(new Set(this.running()))).map((session) => session.id));
      this.drop(all.filter((id) => !kept.has(id)));
    });
  }

  private drop(ids: string[]): void {
    this.setViews(this.views.filter(([, id]) => !ids.includes(id)));
    for (const id of ids) this.hooks.onPatch(this.numbered(id, { deleted: true }));
  }
}
