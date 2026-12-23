/**
 * What the agent is doing, in parts: type, target, site and position in the batch. Whoever shows it builds
 * the sentence, in the person's language. The server describes what was asked, the extension what is being
 * done, and both use this format.
 *
 * The typed value, the text read, selectors and whole addresses never go in here.
 */
import { isTypedCharacter } from './security.js';
import { secretLabelKind, secretNameKind } from './secret-names.js';

export const STEP_KINDS = [
  'open', 'read', 'find', 'click', 'fill', 'choose', 'check', 'uncheck', 'key', 'focus', 'scroll', 'wait',
  'download', 'look', 'upload', 'network', 'tabs', 'switch_tab', 'close_tab', 'search', 'read_file',
  'write_file', 'other',
] as const;
export type StepKind = (typeof STEP_KINDS)[number];

/**
 * `waiting`: waiting for the person's approval. `denied`: they did not approve. `stopped`: they stopped the
 * work midway.
 */
export const STEP_STATES = ['active', 'waiting', 'done', 'error', 'denied', 'stopped'] as const;
export type StepState = (typeof STEP_STATES)[number];

export interface StepPart {
  kind: StepKind;
  /**
   * Name of the button, of the field or of what is searched for. Already cleaned, but written by the page:
   * it is just text.
   */
  target?: string;
  /** Absent: the batch has not reached this part yet. */
  state?: StepState;
}

/** One tool use. */
export interface ActionStep extends StepPart {
  id: string;
  state: StepState;
  /** Domain only. */
  host?: string;
  /**
   * Only in an outside session (`agents.ts`), which exists only in memory: the tab where the action
   * happened.
   */
  tabId?: number;
  /**
   * Batch: the part in progress, counting from 1, and how many there are. `kind` and `target` are its own.
   */
  index?: number;
  /** Without `parts`: a batch saved by an old version, of which only the size is known. */
  total?: number;
  /** How long it took. Absent in a step saved by an old version. */
  ms?: number;
  parts?: StepPart[];
}

export type StepPlan = Omit<ActionStep, 'id' | 'state'>;

const MAX_TARGET = 40;
const MAX_HOST = 40;
/** The same limit as `chrome_dom_action`. */
const MAX_PARTS = 25;

/**
 * Name that may be shown, or `undefined`. The page writes this text: line breaks, invisible characters,
 * those that reverse the writing direction and stacks of accents are removed. A secret field name and a
 * long number (card, CPF, phone) are not said.
 */
export function cleanStepTarget(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const text = raw
    .slice(0, 2_000)
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Z}]+/gu, ' ')
    .replace(/[\p{Cf}\p{Cn}\p{Co}\p{Cs}]/gu, '')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/\d(?:[\s.\-/]?\d){10,}/g, '…')
    .replace(/ +/g, ' ')
    .trim();
  if (!/[\p{L}\p{N}\p{S}]/u.test(text) || secretNameKind(text) || secretLabelKind(text)) return undefined;
  const letters = [...text];
  return letters.length <= MAX_TARGET ? text : `${letters.slice(0, MAX_TARGET - 1).join('').trimEnd()}…`;
}

/** Domain of a web address. If it is long, the end stays, which is the part that says whose the site is. */
export function stepHost(rawUrl: unknown): string | undefined {
  if (typeof rawUrl !== 'string') return undefined;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:/i.test(rawUrl.trim()) ? rawUrl : `https://${rawUrl.trim()}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    const host = url.hostname.replace(/^www\./, '');
    return host.length <= MAX_HOST ? host || undefined : `…${host.slice(1 - MAX_HOST)}`;
  } catch {
    return undefined;
  }
}

const fold = (text: string): string =>
  text.normalize('NFD').replace(/[^\p{L}\p{N}]+/gu, '').toLowerCase();

/**
 * What the agent typed, in memory only, so that nothing shown to the person repeats it: after being filled,
 * the field's own text may come as the target name.
 */
export class TypedValues {
  /** From all conversations and agents: one that fills a lot must not make it forget what another typed. */
  private static readonly MAX = 1_000;
  /**
   * Of a longer text only the beginning is kept, and not fewer texts: whoever types a lot could make it
   * forget the password that another one typed. Together they take at most a few megabytes.
   */
  private static readonly MAX_LENGTH = 2_000;
  /** The text and it without accents or punctuation, which is how it is compared. */
  private readonly raw = new Map<string, string>();

  /** Stores what this call is going to type or choose. */
  addFrom(tool: string, args: Record<string, unknown> | undefined): void {
    if (tool === 'chrome_type') this.add(args?.text);
    if (tool !== 'chrome_dom_action' || !Array.isArray(args?.actions)) return;
    for (const action of args.actions as Array<Record<string, unknown> | null>) {
      this.add(action?.value);
      this.add(action?.filterText);
    }
  }

  values(): string[] {
    return [...this.raw.keys()];
  }

  /** What the server remembers from before this extension was born. */
  restore(values: unknown): void {
    if (!Array.isArray(values)) return;
    const newer = this.values();
    for (const value of [...(values as unknown[]), ...newer]) this.add(value);
  }

  add(typed: unknown): void {
    if (typeof typed !== 'string') return;
    // `join` makes a new string: a slice would keep the whole text alive behind it.
    const value = typed.length > TypedValues.MAX_LENGTH ? typed.slice(0, TypedValues.MAX_LENGTH).split('').join('') : typed;
    const folded = fold(value);
    if (!folded) return;
    this.raw.delete(value);
    this.raw.set(value, folded);
    if (this.raw.size > TypedValues.MAX) this.raw.delete(this.raw.keys().next().value!);
  }

  /**
   * The name is, contains or is the beginning of something typed. Punctuation does not count: a field mask
   * changes it.
   */
  hides(target: string): boolean {
    const name = fold(target);
    return [...this.raw.values()].some(
      (typed) =>
        name === typed ||
        (typed.length >= 3 && name.includes(typed)) ||
        (name.length >= 3 && typed.startsWith(name))
    );
  }

  clean(raw: unknown): string | undefined {
    const target = cleanStepTarget(raw);
    return target === undefined || this.hides(typeof raw === 'string' ? raw : target) || this.hides(target)
      ? undefined
      : target;
  }

  /** Removes from a sentence what was typed. */
  redact(text: string): string {
    let out = text;
    for (const value of this.values().sort((a, b) => b.length - a.length)) {
      if (value.trim().length < 3) continue;
      const escaped = JSON.stringify(value).slice(1, -1);
      if (value.length < TypedValues.MAX_LENGTH) {
        out = out.replaceAll(value, '•••').replaceAll(escaped, '•••');
        continue;
      }
      // Only its beginning is known: where the rest of it ends cannot be told.
      const at = [out.indexOf(value), out.indexOf(escaped)].filter((i) => i >= 0);
      if (at.length > 0) out = `${out.slice(0, Math.min(...at))}•••`;
    }
    return out;
  }
}

/** Named key. One that writes a character may be part of a password and is not said. */
function keyTarget(key: unknown): string | undefined {
  if (typeof key !== 'string' || isTypedCharacter(key)) return undefined;
  return /^[A-Za-z][A-Za-z\d]{1,20}$/.test(key.trim()) ? key.trim() : undefined;
}

const DOM_ACTIONS: Record<string, StepKind> = {
  click: 'click',
  fill: 'fill',
  type: 'fill',
  clear: 'fill',
  set_date: 'fill',
  select: 'choose',
  choose_option: 'choose',
  check: 'check',
  press_key: 'key',
  focus: 'focus',
  blur: 'focus',
  scroll_into_view: 'scroll',
  get_value: 'read',
  wait: 'wait',
};

export const domActionKind = (action: string): StepKind =>
  Object.hasOwn(DOM_ACTIONS, action) ? DOM_ACTIONS[action]! : 'other';

const TOOLS: Record<string, StepKind> = {
  chrome_open_tab: 'open',
  chrome_navigate: 'open',
  chrome_snapshot: 'read',
  chrome_read_page: 'read',
  chrome_dom_query: 'read',
  chrome_upload_file: 'upload',
  chrome_screenshot: 'look',
  chrome_click: 'click',
  chrome_type: 'fill',
  chrome_press_key: 'key',
  chrome_scroll: 'scroll',
  chrome_wait: 'wait',
  chrome_network_json: 'network',
  chrome_group_status: 'tabs',
  chrome_list_group_tabs: 'tabs',
  chrome_select_tab: 'switch_tab',
  chrome_close_tab: 'close_tab',
  search_web: 'search',
  view_file: 'read_file',
  read_file: 'read_file',
  list_dir: 'read_file',
  find_by_name: 'read_file',
  grep_search: 'read_file',
  write_file: 'write_file',
  edit_file: 'write_file',
};

const named = (kind: StepKind, target: string | undefined): StepPart => (target ? { kind, target } : { kind });

/** What an agent request is going to do, from what the request itself says. */
export function describeToolCall(
  tool: string,
  args: Record<string, unknown> = {},
  typed: TypedValues = new TypedValues()
): StepPlan {
  typed.addFrom(tool, args);
  const kind = Object.hasOwn(TOOLS, tool) ? TOOLS[tool]! : 'other';

  if (tool === 'chrome_dom_action') {
    const actions = (Array.isArray(args.actions) ? args.actions : []).slice(0, MAX_PARTS) as Array<
      Record<string, unknown> | null
    >;
    const parts = actions.map((action): StepPart => {
      const name = String(action?.action);
      let partKind = domActionKind(name);
      if (partKind === 'check' && action?.checked === false) partKind = 'uncheck';
      if (partKind === 'wait') return { kind: action?.download === true ? 'download' : 'wait' };
      return named(partKind, partKind === 'key' ? keyTarget(action?.key) : typed.clean(action?.textMatch));
    });
    if (parts.length <= 1) return parts[0] ?? { kind: 'other' };
    return { ...parts[0]!, index: 1, total: parts.length, parts };
  }

  if (kind === 'open') {
    const host = args.url === undefined ? undefined : stepHost(args.url);
    return host ? { kind, host } : { kind };
  }
  if (tool === 'chrome_dom_query' && (args.mode === 'find' || typeof args.containsText === 'string')) {
    // Alternatives come separated by a pipe: "carrinho|cart".
    const wanted = typeof args.containsText === 'string' ? args.containsText.split('|').join(', ') : undefined;
    return named('find', typed.clean(wanted));
  }
  if (kind === 'wait' && args.download === true) return { kind: 'download' };
  if (kind === 'key') return named(kind, keyTarget(args.key));
  if (kind === 'click' || kind === 'fill') return named(kind, typed.clean(args.textMatch));
  return { kind };
}

/** What shows in a step's list: the parts the batch reached, or the step itself. */
export function stepRows(step: ActionStep): Array<StepPart & { state: StepState; host?: string; total?: number }> {
  const reached = (step.parts ?? []).filter((p): p is StepPart & { state: StepState } => p.state !== undefined);
  return reached.length > 0 ? reached : [step];
}

/** How many actions happened, with or without error. */
export function countActions(steps: readonly ActionStep[]): number {
  let count = 0;
  for (const step of steps) {
    const each = step.parts ? 1 : (step.total ?? 1);
    count += stepRows(step).filter((row) => row.state === 'done' || row.state === 'error').length * each;
  }
  return count;
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isKind = (v: unknown): v is StepKind => STEP_KINDS.includes(v as StepKind);
const isState = (v: unknown): v is StepState => STEP_STATES.includes(v as StepState);

/** Checks field by field a step that came from outside: imported file or different version. */
export function parseActionStep(raw: unknown): ActionStep | null {
  if (!isObject(raw) || !isKind(raw.kind) || !isState(raw.state)) return null;
  const readPart = (part: unknown): StepPart[] => {
    if (!isObject(part) || !isKind(part.kind)) return [];
    return [{ ...named(part.kind, cleanStepTarget(part.target)), ...(isState(part.state) ? { state: part.state } : {}) }];
  };
  const host = raw.host === undefined ? undefined : stepHost(String(raw.host).replace(/^…/, ''));
  const parts = Array.isArray(raw.parts) ? raw.parts.slice(0, MAX_PARTS).flatMap(readPart) : [];
  const index = Number(raw.index);
  const total = Number(raw.total);
  const ms = typeof raw.ms === 'number' && raw.ms >= 0 && raw.ms < 86_400_000 ? Math.round(raw.ms) : undefined;
  return {
    id: typeof raw.id === 'string' ? raw.id.slice(0, 80) : '',
    ...named(raw.kind, cleanStepTarget(raw.target)),
    state: raw.state,
    ...(host ? { host } : {}),
    ...(ms === undefined ? {} : { ms }),
    ...(parts.length > 1
      ? {
          parts,
          total: parts.length,
          index: Number.isInteger(index) && index >= 1 && index <= parts.length ? index : 1,
        }
      : Number.isInteger(total) && total > 1 && total <= MAX_PARTS
        ? { total }
        : {}),
  };
}
