import type { BlockedTarget, NeedsMouse, PageGuard } from '../page/guard.js';
import type { TargetInfo } from '../page/target.js';
import { runWithGuard, type GuardedWindow } from './page-guard.js';

/** A refusal that ends the whole call, even in a batch with stopOnError=false. */
export class ActionRefused extends Error {
  constructor(
    readonly code: 'APPROVAL_DENIED' | 'ORIGIN_CHANGED' | 'TARGET_CHANGED' | 'STOPPED' | 'UNSAVED_CHANGES',
    message: string
  ) {
    super(message);
    this.name = 'ActionRefused';
  }
}

export const STOPPED = 'STOPPED: the user pressed Stop. Do not continue unless the user asks.';

/** Target check at the instant of the action, during a tool call. */
export interface ActionGuard {
  /** False in Turbo and in the temporary grant: nobody inspects anything. */
  readonly active: boolean;
  /** Fingerprints of the targets already approved in this call. */
  readonly approved: string[];
  /**
   * Asks for approval for the blocked target. Only returns if it was given and the tab is still the same.
   */
  ask(blocked: BlockedTarget, verb: string, key?: string): Promise<void>;
}

type GuardMethod = 'planDate' | 'calendarStep' | 'readDate' | 'inspectPoint' | 'inspectFocus' | 'inspectKey' | 'judgePoint' | 'judgeTyping' | 'judgeKey' | 'takeBlocked' | 'settle';

async function callGuard<K extends GuardMethod>(
  tabId: number,
  method: K,
  ...args: Parameters<PageGuard[K]>
): Promise<ReturnType<PageGuard[K]>> {
  const result = await runWithGuard(
    tabId,
    (name: string, params: unknown[]) => {
      const guard = (window as unknown as GuardedWindow).__levitateGuard;
      if (!guard) return 'levitate:guard-missing' as const;
      const fn = guard[name as 'inspectFocus'] as (...p: unknown[]) => unknown;
      return fn(...params);
    },
    [method, args as unknown[]]
  );
  return result as ReturnType<PageGuard[K]>;
}

/** Without a reply from the page there is no way to know what would be activated: do not act. */
function verdict(result: BlockedTarget | 'ok' | null | undefined): BlockedTarget | null {
  if (result === 'ok') return null;
  if (!result) {
    throw new Error('Could not check the target right before acting (the page is changing). Read the page and try again.');
  }
  return result;
}

export const dateFieldPlan = (tabId: number, iso: string) => callGuard(tabId, 'planDate', iso);
export const nextCalendarStep = (tabId: number, iso: string) => callGuard(tabId, 'calendarStep', iso);
export const readDateField = (tabId: number, iso: string, written?: string) => callGuard(tabId, 'readDate', iso, written);

export const inspectPoint = (tabId: number, x: number, y: number): Promise<TargetInfo> =>
  callGuard(tabId, 'inspectPoint', x, y);

export const inspectFocus = (tabId: number): Promise<TargetInfo> => callGuard(tabId, 'inspectFocus');

export const inspectKey = (tabId: number, key: string, withModifier: boolean): Promise<TargetInfo> =>
  callGuard(tabId, 'inspectKey', key, withModifier);

export const judgePoint = async (
  tabId: number,
  x: number,
  y: number,
  labels: string[],
  approved: string[]
): Promise<BlockedTarget | null> =>
  verdict(await callGuard(tabId, 'judgePoint', x, y, labels, approved));

export const judgeTyping = async (
  tabId: number,
  labels: string[],
  approved: string[]
): Promise<BlockedTarget | null> => verdict(await callGuard(tabId, 'judgeTyping', labels, approved));

export const judgeKey = async (
  tabId: number,
  key: string,
  withModifier: boolean,
  approved: string[]
): Promise<BlockedTarget | null> =>
  verdict(await callGuard(tabId, 'judgeKey', key, withModifier, approved));

/**
 * The person answered the batch's initial request: whatever changed around the targets while they were
 * reading loses the approval. If the page does not answer, the check is left to the step itself.
 */
export const settleApproved = (tabId: number, fingerprints: string[]): Promise<void> =>
  callGuard(tabId, 'settle', fingerprints).catch(() => undefined);

/** What the page guard did not do during a step run in the page world, and why. */
export const takeBlocked = (tabId: number): Promise<BlockedTarget | NeedsMouse | null> =>
  callGuard(tabId, 'takeBlocked');
