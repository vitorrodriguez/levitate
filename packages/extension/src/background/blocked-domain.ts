import { validateNavigationUrl } from '@agy-chrome/shared';

/**
 * Blocked domain rule that matches any of the tab's addresses (the current one and the one loading). Only
 * handles web pages: a blank tab and Chrome's new page have no domain. `blob:` and `view-source:` take the
 * domain of whoever created them.
 */
export function findBlockedRule(
  urls: ReadonlyArray<string | undefined>,
  blockedDomains: readonly string[]
): string | null {
  for (const raw of urls) {
    const url = (raw || '').trim().replace(/^(?:blob|view-source|filesystem):/i, '');
    if (!/^https?:\/\//i.test(url)) continue;
    const check = validateNavigationUrl(url, [...blockedDomains]);
    if (!check.allowed) return check.reason || 'blocked domain';
  }
  return null;
}

/** Origin only: the path and title of a blocked page do not reach the agent. */
export function redactBlockedUrl(raw: string | undefined): string {
  try {
    return new URL((raw || '').replace(/^(?:blob|view-source|filesystem):/i, '')).origin;
  } catch {
    return '';
  }
}
