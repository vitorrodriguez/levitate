/**
 * The conversation this panel shows. The service worker is what keeps the conversations; here there is a
 * copy, updated by what it sends.
 */
import { applyPatch, type ChatPatch, type ChatView, type Conversation } from '../shared/conversation.js';
import type { UiToBackgroundMessage } from '../shared/ui-messages.js';

type Send = <T = { ok: boolean; error?: string }>(msg: UiToBackgroundMessage) => Promise<T>;

interface ShownConversation {
  show(conversation: Conversation): void;
  patched(patch: ChatPatch): void;
}

const emptyConversation = (id: string): Conversation => ({ id, messages: [], turn: null });

export class ChatSession {
  private current = emptyConversation(crypto.randomUUID());
  private epoch = '';
  private rev = 0;
  /** What arrived while the whole conversation had not come. `null`: it has come. */
  private early: ChatPatch[] | null = null;
  private requests = 0;

  constructor(
    private readonly windowId: number,
    private readonly send: Send,
    private readonly view: ShownConversation,
    /** Another conversation on screen, or a turn started or ended. */
    private readonly onChange: () => void
  ) {}

  get conversation(): Conversation {
    return this.current;
  }

  get running(): boolean {
    return this.current.turn !== null;
  }

  /** Opens the `sessionId` conversation; without it, the one this window was showing. */
  open(sessionId?: string): Promise<void> {
    return this.load(sessionId, false);
  }

  private async load(sessionId: string | undefined, refresh: boolean): Promise<void> {
    const request = ++this.requests;
    this.early ??= [];
    const res = await this.send<{ ok: boolean; view?: ChatView }>({
      type: 'ui:chat_view',
      windowId: this.windowId,
      refresh,
      ...(sessionId ? { sessionId } : {}),
    }).catch(() => null);
    if (request !== this.requests) return;
    const early = this.early ?? [];
    this.early = null;
    if (!res?.view) return;
    this.current = res.view.conversation;
    this.epoch = res.view.epoch;
    this.rev = res.view.rev;
    this.view.show(this.current);
    this.onChange();
    for (const patch of early) this.receive(patch);
  }

  /**
   * Only this and the history switch the conversation on screen. The previous one keeps working, if it was.
   */
  startNew(): void {
    this.current = emptyConversation(crypto.randomUUID());
    this.view.show(this.current);
    this.onChange();
    void this.open(this.current.id);
  }

  /** The service worker restarted: the copy here may have more or less than what it stored. */
  reload(): void {
    void this.load(this.current.id, true);
  }

  receive(patch: ChatPatch): void {
    if (patch.sessionId !== this.current.id && !this.early) return;
    if (this.early) {
      this.early.push(patch);
      return;
    }
    if (patch.epoch === this.epoch && patch.rev <= this.rev) return;
    if (patch.deleted) {
      this.startNew();
      return;
    }
    if (patch.epoch !== this.epoch || patch.rev > this.rev + 1) {
      this.reload();
      return;
    }
    this.rev = patch.rev;
    applyPatch(this.current, patch);
    this.view.patched(patch);
    if (patch.turn !== undefined) this.onChange();
  }

  ask(prompt: string, model: string | undefined, modelLabel: string): Promise<{ ok: boolean; error?: string }> {
    return this.send({
      type: 'ui:chat_send',
      sessionId: this.current.id,
      windowId: this.windowId,
      prompt,
      modelLabel,
      // '' is "Automatic": without sending it, the model still saved would apply.
      ...(model !== undefined ? { model } : {}),
    });
  }

  stop(): void {
    void this.send({ type: 'ui:chat_cancel', sessionId: this.current.id });
  }
}

/** Notifies when the service worker went down. Opening the port again already wakes it. */
export function watchServiceWorker(onRestart: () => void): void {
  const connect = (): void => {
    const port = chrome.runtime.connect({ name: 'panel' });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      setTimeout(() => {
        try {
          connect();
        } catch {
          return; // The extension was reloaded: this page no longer talks to it.
        }
        onRestart();
      }, 200);
    });
  };
  connect();
}
