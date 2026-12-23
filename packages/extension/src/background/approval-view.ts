/**
 * The approval request as data, for the panel to write the sentence in the person's language. Nothing here
 * is read from the English summary: it carries page text, which could pass itself off as another part of
 * it.
 */
import {
  classifyActionSensitivity,
  excerptWithReason,
  isDocumentUpload,
  isHighImpactClickLabel,
  normalizeLabel,
  oneLine,
} from '@agy-chrome/shared';
import type { ApprovalContext } from '../page/target.js';
import type { ApprovalAct, ApprovalStepView, ApprovalView, ApprovalWhy } from '../shared/ui-messages.js';

export interface ApprovalStepInput {
  /** Batch action (`click`, `fill`...). Outside a batch, the tool decides. */
  action?: string;
  key?: string;
  context?: ApprovalContext;
}

export interface ApprovalViewInput {
  tool: string;
  args: Record<string, unknown>;
  tabUrl?: string;
  tabTitle?: string;
  context?: ApprovalContext;
  /** Batch: the steps the person needs to see. */
  steps?: ApprovalStepInput[];
  /** How many steps of the same request were left out of `steps`. */
  hidden?: number;
  /** Reason from `approvalReason`, in English; becomes a code. */
  reason: string;
  /** Removes from page text what was typed into a secret field. */
  clean?: (text: string) => string;
}

const MAX_TEXT = 160;
const MAX_TRIGGER = 100;
const MAX_FILES = 8;
const MAX_FILE_NAME = 80;

/** Cut in the middle: the end of the name says what the file is. */
function shortFileName(name: string): string {
  return name.length > MAX_FILE_NAME ? `${name.slice(0, MAX_FILE_NAME - 25)}…${name.slice(-24)}` : name;
}

const ACTS: Record<string, ApprovalAct> = {
  chrome_open_tab: 'open',
  chrome_navigate: 'open',
  chrome_close_tab: 'close',
  chrome_select_tab: 'tab',
  chrome_click: 'click',
  chrome_type: 'fill',
  chrome_press_key: 'key',
  chrome_scroll: 'scroll',
  chrome_upload_file: 'upload',
  chrome_network_json: 'network',
  click: 'click',
  fill: 'fill',
  type: 'fill',
  clear: 'fill',
  set_date: 'fill',
  select: 'choose',
  choose_option: 'choose',
  check: 'check',
  uncheck: 'uncheck',
  press_key: 'key',
  scroll: 'scroll',
};

/** Start of each reason. Only the start: the rest may quote the page. */
const WHYS: ReadonlyArray<readonly [string, ApprovalWhy]> = [
  ['Filling a password', 'password'],
  ['Typing into a password', 'password'],
  ['Filling sensitive field', 'sensitive_field'],
  ['Checking high-impact', 'confirmation'],
  ['Clicking', 'high_impact'],
  ['Enter/Space', 'high_impact'],
  ['Uploading', 'file'],
  ['Safety mode is set', 'ask_all'],
  ['The action would land', 'frame'],
];

export function siteName(url: string | undefined): string | undefined {
  try {
    const parsed = new URL(url ?? '');
    return /^https?:$/.test(parsed.protocol) ? parsed.host.replace(/^www\./, '') : undefined;
  } catch {
    return undefined;
  }
}

export function describeApproval(input: ApprovalViewInput): ApprovalView {
  /** Whole, without what was typed in a secret field, and without what would hide or cover the rest. */
  const whole = (raw: string | undefined): string =>
    oneLine((input.clean?.(raw ?? '') ?? raw ?? '').replace(/[\p{Cc}\p{Cf}]+/gu, ' '));
  const clean = (raw: string | undefined): string | undefined => {
    const text = whole(raw);
    if (!text) return undefined;
    return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
  };
  const args = input.args;

  const step = ({ action, key, context = {} }: ApprovalStepInput): ApprovalStepView => {
    let act: ApprovalAct = ACTS[action ?? input.tool] ?? 'other';
    if (context.isPassword) act = 'password';
    else if (act === 'fill' && context.actionKind === 'check') act = 'check';

    const out: ApprovalStepView = { act };
    const name = clean(context.name ?? context.targetLabel);
    if (act === 'open') out.site = siteName(context.nextOrigin);
    else if (act === 'close' || act === 'tab') {
      out.target = clean(input.tabTitle);
      const ids = new Set([args.tabId, ...(Array.isArray(args.tabIds) ? args.tabIds : [])].filter((id) => typeof id === 'number'));
      if (ids.size > 1) out.count = ids.size;
    } else if (act === 'upload') {
      const names = context.fileNames ?? [];
      // What makes the person be asked comes first: the agent chooses the order it sends.
      const odd = names.filter((name) => !isDocumentUpload(name));
      const files = [...odd, ...names.filter((name) => isDocumentUpload(name))].slice(0, MAX_FILES).map((name) => shortFileName(whole(name) || '?'));
      if (files.length > 0) out.files = files;
      if (names.length > files.length) out.moreFiles = names.length - files.length;
      if (odd.length > 0 && names.length > 1) out.oddFiles = odd.length;
    } else if (act === 'key') {
      const pressed = key ?? (typeof args.key === 'string' ? args.key : undefined);
      // A single character is text being typed, and typed text does not show. Space is a single character,
      // but it activates a button: it has a name.
      if (pressed === ' ') out.key = 'Space';
      else if (pressed && [...pressed].length > 1) out.key = clean(pressed);
      // The target always goes: Enter on an ordinary button, in "always ask", must say which button.
      if (name) out.target = name;
    } else if (act !== 'scroll' && act !== 'network') out.target = name;

    // The name on the card is cut, or is another name of the same button: the word that caused the
    // question has to be in sight too.
    const seen = normalizeLabel(out.target ?? '');
    for (const label of [...(context.activationLabels ?? []).filter(isHighImpactClickLabel), classifyActionSensitivity('chrome_dom_action', {}, context).label]) {
      const part = excerptWithReason((label && input.clean?.(label)) ?? label ?? '', MAX_TRIGGER);
      if (!part || seen.includes(part.replace(/^…|…$/g, ''))) continue;
      out.trigger = part;
      break;
    }
    if (context.uninspectable) out.frame = true;
    const place = clean(context.place);
    if (place) out.place = place;
    return out;
  };

  const steps = input.steps?.length ? input.steps.map(step) : [step({ context: input.context })];
  return {
    site: siteName(input.tabUrl),
    steps,
    hidden: Math.max(0, input.hidden ?? 0),
    why: WHYS.find(([start]) => input.reason.startsWith(start))?.[1] ?? 'other',
  };
}
