/**
 * Decides whether a download belongs to the agent's work. Chrome does not say which tab started a download;
 * the person's, in other tabs, must not show up to the agent.
 */
export interface DownloadCandidate {
  url?: string;
  finalUrl?: string;
  referrer?: string;
  byExtensionId?: string;
}

/** `wait` is a wait for a download: accepts only what the page itself generates (blob:, data:). */
export type DownloadWindowKind = 'action' | 'wait';

interface ActionWindow {
  tabId: number;
  origin: string | null;
  kind: DownloadWindowKind;
  endedAt: number | null;
}

/** `blob:` and `data:` are born from a page script, a little after the click. */
const LOCAL_SCHEME_GRACE_MS = 3_000;

function originOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.replace(/^blob:/i, ''));
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

export class DownloadAttribution {
  private readonly windows = new Set<ActionWindow>();

  constructor(
    private readonly tabThatRequested: (urls: string[]) => number | null,
    private readonly now: () => number = Date.now
  ) {}

  /** Marks an action of ours on a group tab. Returns the function that ends the mark. */
  beginAction(
    tabId: number,
    tabUrl: string | undefined,
    kind: DownloadWindowKind = 'action'
  ): () => void {
    const w: ActionWindow = { tabId, origin: originOf(tabUrl), kind, endedAt: null };
    this.windows.add(w);
    return () => {
      w.endedAt ??= this.now();
    };
  }

  forgetTab(tabId: number): void {
    for (const w of [...this.windows]) if (w.tabId === tabId) this.windows.delete(w);
  }

  /** Group tab that owns the download, or null when it is not ours. */
  ownerTab(item: DownloadCandidate): number | null {
    if (item.byExtensionId) return null;
    const requestedBy = this.tabThatRequested([item.url ?? '', item.finalUrl ?? '']);
    if (requestedBy !== null) return requestedBy;

    // No identifiable tab: only counts during an action of ours, and the origin must not contradict it.
    const local = /^(?:blob|data):/i.test(item.url ?? '');
    const evidence = originOf(item.url?.startsWith('blob:') ? item.url : undefined) ?? originOf(item.referrer);
    const now = this.now();
    let owner: number | null = null;
    for (const w of [...this.windows]) {
      const age = w.endedAt === null ? 0 : now - w.endedAt;
      if (age > LOCAL_SCHEME_GRACE_MS) {
        this.windows.delete(w);
        continue;
      }
      const fromPage = local && evidence !== null;
      const inTime = fromPage || (w.endedAt === null && w.kind === 'action');
      if (inTime && (evidence === null || evidence === w.origin)) owner = w.tabId;
    }
    return owner;
  }
}
