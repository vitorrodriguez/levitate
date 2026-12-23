import {
  classifyActionSensitivity,
  isHighImpactClickLabel,
  type SensitivityContext,
} from '@agy-chrome/shared';
import type { SecretKind } from './secret-fields.js';

/** What the action does with the target. */
export type Intent = 'click' | 'fill' | 'check' | 'key' | 'none';

/**
 * Snapshot of the element that is going to receive the action, taken on the page at the moment of acting.
 */
export interface TargetInfo {
  /** Short label to show the person. */
  label: string;
  /** All labels: visible text, aria-label, title, button value, alt. */
  labels: string[];
  secret: SecretKind | null;
  /** A real checkbox or radio button, the browser's. */
  checkable: boolean;
  /** Labels of what Enter or Space would activate from here. */
  activation: string[];
  /** Frame of another origin: there is no way to see what is inside. */
  opaque: boolean;
  /**
   * What the person reads around the target: says which record, product or notice it belongs to. In a frame
   * that cannot be seen, the origin the page declared for it.
   */
  place?: string;
  /** The element itself, origin, tag, type, labels, href and form destination. */
  fingerprint: string;
}

export function intentOf(action: string, target: Pick<TargetInfo, 'checkable'>): Intent {
  switch (action) {
    case 'click':
      return 'click';
    case 'fill':
    case 'type':
    case 'clear':
    case 'select':
    case 'choose_option':
    case 'set_date':
      return target.checkable ? 'check' : 'fill';
    case 'check':
      return target.checkable ? 'check' : 'click';
    case 'press_key':
      return 'key';
    default:
      return 'none';
  }
}

/**
 * What the approval request shows besides what decides whether it exists: the target's name and
 * surroundings.
 */
export type ApprovalContext = SensitivityContext & { name?: string; place?: string };

export function sensitivityContext(intent: Intent, target: TargetInfo): ApprovalContext {
  if (intent === 'none') return { actionKind: 'other' };
  const shared = {
    name: target.label,
    place: target.place,
    targetLabel: target.label,
    activationLabels: target.activation,
    uninspectable: target.opaque,
  };
  if (intent === 'key') return { ...shared, targetLabel: undefined, actionKind: 'other' };
  return {
    ...shared,
    labels: target.labels,
    actionKind: intent,
    isPassword: intent === 'fill' && (target.secret === 'password' || target.secret === 'cvv'),
  };
}

/**
 * What serious thing the target activates, when the name already said does not tell: a "×" inside "Excluir
 * conta".
 */
export function triggerNote(target: TargetInfo | undefined, said: string): string {
  const label = target && [...target.activation, target.label].find(isHighImpactClickLabel);
  return label && !said.includes(label) ? ` (triggers "${label}")` : '';
}

/**
 * Where the target is, to show the person. `quote` marks the page text. In a frame that cannot be seen, the
 * approval holds for the whole call: the person needs to know.
 */
export function whereNote(target: TargetInfo | undefined, quote: (text: string) => string): string {
  if (target?.opaque) {
    const from = target.place ? `opened from ${quote(target.place)}` : 'of unknown address';
    return ` (${from}, may show another page now; cannot be inspected; approval covers every step of this call in that frame until it loads another page)`;
  }
  return target?.place ? ` in "${quote(target.place)}"` : '';
}

/** Times with seconds, clock or countdown: "12:03:59", "09:58", "1h 02m 10s". */
const CLOCK = /\b\d{1,3}(?:\s?(?::|h|min|m)\s?\d{1,2}){1,2}(?:\s?s(?:eg)?)?\b/g;
/** Only the three-part ones: in a row, "09:00" is the scheduled time, not a clock. */
const FULL_CLOCK = /\b\d{1,3}(?:\s?(?::|h|min|m)\s?\d{1,2}){2}(?:\s?s(?:eg)?)?\b/g;

/**
 * Is the text around the target the same? A clock next to the button does not make it another button: it
 * counts as equal if only the times changed, and each moved by the time that actually passed.
 */
export function sameText(before: string, now: string, elapsedMs: number, inRow = false): boolean {
  if (before === now) return true;
  const clock = inRow ? FULL_CLOCK : CLOCK;
  if (before.replace(clock, '#') !== now.replace(clock, '#')) return false;
  const seconds = (time: string): number =>
    (time.match(/\d+/g) ?? []).reduce((sum, part) => sum * 60 + Number(part), 0);
  const after = now.match(clock) ?? [];
  return (before.match(clock) ?? []).every((time, i) => {
    const moved = Math.abs(seconds(after[i]!) - seconds(time));
    return moved === 0 || Math.abs(moved - elapsedMs / 1000) <= 2;
  });
}

/** What the key would activate, to show the person: the serious label comes first. */
export const triggerLabel = (target: TargetInfo): string | undefined =>
  target.activation.find(isHighImpactClickLabel) ?? target.activation[0];

/** The same rule as SafetyGate, applied on the page at the instant of the action. */
export function needsApproval(
  intent: Intent,
  target: TargetInfo,
  approved: readonly string[]
): boolean {
  if (approved.includes(target.fingerprint)) return false;
  return classifyActionSensitivity('chrome_dom_action', {}, sensitivityContext(intent, target))
    .sensitive;
}
