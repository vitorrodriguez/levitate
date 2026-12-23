import type { PageGuard } from '../page/guard.js';

/** What an injected function returns when page-guard.js is not yet in the document. */
export const GUARD_MISSING = 'levitate:guard-missing';
export type GuardMissing = typeof GUARD_MISSING;

/** Isolated world of a page with the guard already loaded. */
export type GuardedWindow = { __levitateGuard?: PageGuard };

/**
 * Runs a function in the isolated world. The first time in each document, loads the guard and repeats;
 * after that there is no extra trip to the page.
 */
export async function runWithGuard<Args extends unknown[], Result>(
  tabId: number,
  func: (...args: Args) => Result | GuardMissing,
  args: Args
): Promise<Exclude<Awaited<Result>, GuardMissing> | undefined> {
  type Out = Exclude<Awaited<Result>, GuardMissing> | undefined;
  const run = async (): Promise<unknown> =>
    (await chrome.scripting.executeScript({ target: { tabId }, func, args }))[0]?.result;
  const first = await run();
  if (first !== GUARD_MISSING) return first as Out;
  await chrome.scripting.executeScript({ target: { tabId }, files: ['page-guard.js'] });
  const second = await run();
  if (second === GUARD_MISSING) throw new Error('Levitate page guard could not be loaded.');
  return second as Out;
}
