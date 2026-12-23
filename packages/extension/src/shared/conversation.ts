/**
 * The conversation as the panel shows it and the service worker stores it. The service worker is the owner:
 * the panel receives the whole conversation on opening and, after that, only what changed.
 */
import { describeToolCall, parseActionStep, type ActionStep, type StepState } from '@agy-chrome/shared';

/** Step saved up to version 0.7: the tool name and a hint, such as `chrome_navigate|site.com`. */
export type LegacyStep = string | { label: string; state?: string };

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'error';
  text: string;
  steps: ActionStep[];
  /** How long the turn lasted. Absent in an old conversation. */
  durationMs?: number;
  /** The person stopped this turn. */
  stopped?: boolean;
}

export interface ChatTurn {
  id: string;
  /** The last thing that arrived was reply text. */
  writing: boolean;
}

export interface Conversation {
  id: string;
  /** The agent's conversation, to continue where it left off. */
  conversationId?: string;
  messages: ChatMessage[];
  /** Turn in progress; its reply is the last message, with the same `id`. */
  turn: ChatTurn | null;
}

/** Whole conversation. `epoch` changes when the service worker restarts, and `rev` on every change. */
export interface ChatView {
  epoch: string;
  rev: number;
  conversation: Conversation;
}

/** What changed since `rev - 1`. */
export interface ChatPatch {
  sessionId: string;
  epoch: string;
  rev: number;
  /** Extra text at the end of the reply in progress. */
  text?: string;
  /** New or updated step of the reply in progress. */
  step?: ActionStep;
  /** New or redone messages. */
  messages?: ChatMessage[];
  turn?: ChatTurn | null;
  conversationId?: string;
  /** The conversation was deleted from the history. */
  deleted?: boolean;
}

/** Replaces the item with the same `id`, or appends it. */
export function upsertById<T extends { id: string }>(list: T[], item: T): void {
  const at = list.findIndex((known) => known.id === item.id);
  if (at < 0) list.push(item);
  else list[at] = item;
}

export function applyPatch(conversation: Conversation, patch: ChatPatch): void {
  for (const message of patch.messages ?? []) upsertById(conversation.messages, message);
  if (patch.turn !== undefined) conversation.turn = patch.turn;
  if (patch.conversationId) conversation.conversationId = patch.conversationId;
  const { turn } = conversation;
  const answer = turn && conversation.messages.find((message) => message.id === turn.id);
  if (!turn || !answer) return;
  if (patch.text) {
    answer.text += patch.text;
    turn.writing = true;
  }
  if (patch.step) {
    upsertById(answer.steps, patch.step);
    turn.writing = false;
  }
}

/** The step that is happening. Waiting for approval comes before the others: it is the person's turn. */
export function currentStep(message: ChatMessage): ActionStep | undefined {
  return (
    message.steps.find((step) => step.state === 'waiting') ??
    [...message.steps].reverse().find((step) => step.state === 'active')
  );
}

/** Ends what was still running when the turn finished. */
export function settleSteps(steps: readonly ActionStep[], state: StepState): ActionStep[] {
  const open = (s: StepState | undefined): boolean => s === 'active' || s === 'waiting';
  return steps.map((step) =>
    open(step.state)
      ? {
          ...step,
          state,
          ...(step.parts ? { parts: step.parts.map((part) => (open(part.state) ? { ...part, state } : part)) } : {}),
        }
      : step
  );
}

export function titleOf(messages: ReadonlyArray<{ role: string; text: string }>): string {
  const first = messages.find((message) => message.role === 'user')?.text ?? '';
  return first.replace(/\s+/g, ' ').trim().slice(0, 64);
}

/** `chrome_dom_query` hint that was the query mode or a selector, and not what was searched for. */
const NOT_A_SEARCH = /^(?:page_state|find|ax_tree|tables|lists|inputs|elements|text|auto)$|[#.[\]>:=*]/;

function readLegacyStep(step: LegacyStep): ActionStep {
  const { label, state } = typeof step === 'string' ? { label: step, state: 'done' } : step;
  const [tool = '', rawHint = ''] = label.split('|');
  const hint = rawHint.replace(/\.{3}$/, '…');
  const batch = tool === 'chrome_dom_action' ? /^(\d+) step/.exec(hint) : null;
  const args: Record<string, unknown> =
    tool === 'chrome_open_tab' || tool === 'chrome_navigate'
      ? { url: hint || undefined }
      : tool === 'chrome_dom_query' && hint && !NOT_A_SEARCH.test(hint)
        ? { mode: 'find', containsText: hint }
        : tool === 'chrome_dom_action'
          ? { actions: batch ? [] : [{ action: hint }] }
          : {};
  return {
    ...describeToolCall(tool, args),
    ...(batch ? { total: Number(batch[1]) } : {}),
    id: '',
    state: state === 'error' ? 'error' : 'done',
  };
}

/** Steps saved by any version. What is not recognized is left out. */
export function readSteps(raw: unknown): ActionStep[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[]).flatMap((step) => {
    const known = parseActionStep(step);
    if (known) return [known];
    const old = typeof step === 'string' || typeof (step as { label?: unknown } | null)?.label === 'string';
    return old ? [readLegacyStep(step as LegacyStep)] : [];
  });
}
