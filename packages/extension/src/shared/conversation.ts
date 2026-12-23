/**
 * The conversation as the panel shows it and the service worker stores it. The service worker is the owner:
 * the panel receives the whole conversation on opening and, after that, only what changed.
 */
import {
  countActions,
  describeToolCall,
  parseActionStep,
  stepRows,
  type ActionStep,
  type StepState,
} from '@agy-chrome/shared';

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

/**
 * The finished lines of a reply, for the trail behind the current one. `liveId` is a step already over but
 * still shown as current: its last line stays out, or the same action would read as done and as happening.
 */
export function trailRows(steps: readonly ActionStep[], liveId?: string) {
  return steps.flatMap((step) => {
    const rows = stepRows(step).map((row, i) => ({ key: `${step.id}:${i}`, row }));
    if (step.id === liveId) rows.pop();
    return rows.filter(({ row }) => row.state !== 'active' && row.state !== 'waiting');
  });
}

/** The reply ended because the person said no, and nothing else was done. */
export function endedRefused(message: ChatMessage): boolean {
  return (
    !message.stopped &&
    countActions(message.steps) === 0 &&
    message.steps.some((step) => stepRows(step).some((row) => row.state === 'denied'))
  );
}

/** Up to this many, a batch shows line by line in the action log. */
const BATCH_IN_SIGHT = 3;

/**
 * The lines of a log entry: `inSight` always shows and `folded` waits behind the count. What did not go
 * well, or is still going on, never folds. `total` is zero for a batch short enough to show whole.
 */
export function foldBatch<T extends { state: StepState }>(rows: readonly T[]): { inSight: T[]; folded: T[]; total: number } {
  if (rows.length <= BATCH_IN_SIGHT) return { inSight: [...rows], folded: [], total: 0 };
  return {
    inSight: rows.filter((row) => row.state !== 'done'),
    folded: rows.filter((row) => row.state === 'done'),
    total: rows.length,
  };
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
