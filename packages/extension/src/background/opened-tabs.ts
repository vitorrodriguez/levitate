/**
 * A page that opens another tab while the agent works on it: a link with `target`, `window.open`.
 *
 * Chrome puts the new tab in the group, next to the one that opened it, and shows it right away, even if
 * the agent's is in the background. Here the person goes back to where they were. A separate window (popup)
 * does not join the group; only focus returns.
 *
 * Only a tab announced by `Page.windowOpen` of the tab in use right before or after counts, and that Chrome
 * links to it: by the group, or by `openerTabId` for a separate window. In the same window `openerTabId`
 * says the active tab, not the one that opened, and the address still comes empty.
 *
 * The dependencies come in by parameter so the test does not need Chrome.
 */
import { assertTabMembership } from './tab-group.js';

export interface CreatedTab {
  id?: number;
  windowId: number;
  url?: string;
  pendingUrl?: string;
  openerTabId?: number;
}

export interface OpenedTabsDeps {
  /** Active tab of each window and the focused window, if it is Chrome's. */
  screen(): Promise<{ active: Array<{ windowId: number; tabId: number }>; focusedWindowId: number | null }>;
  /** Goes back to the tab the person was on, if the new one is still the one in front. */
  returnTo(previousTabId: number, openedTabId: number): Promise<unknown>;
  /** Removes focus from the window that came to the front. `null`: the person was in another program. */
  leaveWindow(openedWindowId: number, previousWindowId: number | null): Promise<unknown>;
  inGroup(tabId: number): Promise<boolean>;
}

export interface OpenedTabsWatch {
  /** Waits for the tab the page has just asked for and returns those in the group. */
  settle(): Promise<number[]>;
  end(): void;
}

interface Watched {
  users: number;
  restore: boolean;
  onOpened: (tabId: number) => void;
  opened: number[];
  timer?: ReturnType<typeof setTimeout>;
}

interface Announced {
  openerTabId: number;
  url: string;
  at: number;
  arrived: () => void;
}

/** Time between the announcement and the tab, in any order. Measured: 12 to 26 ms. */
const PAIR_MS = 500;
const SETTLE_MS = 600;
/** A click lets the page open a tab for up to 5 s, for example after querying the server. */
export const LATE_MS = 5_000;

export class OpenedTabs {
  private readonly watched = new Map<number, Watched>();
  private announced: Announced[] = [];
  private created: Array<{ tab: CreatedTab; previousTabId?: number; at: number }> = [];
  /** Active tab of each window, and the one that was there before it. */
  private readonly active = new Map<number, { current: number; previous?: number }>();
  private focusedWindowId: number | null = null;
  private pending: Array<Promise<void>> = [];

  constructor(private readonly deps: OpenedTabsDeps) {}

  async watch(
    tabId: number,
    options: { restore: boolean; onOpened: (tabId: number) => void }
  ): Promise<OpenedTabsWatch> {
    const entry: Watched = this.watched.get(tabId) ?? { users: 0, ...options, opened: [] };
    Object.assign(entry, options);
    clearTimeout(entry.timer);
    entry.users += 1;
    this.watched.set(tabId, entry);
    const screen = await this.deps.screen();
    this.focusedWindowId = screen.focusedWindowId;
    for (const { windowId, tabId: current } of screen.active) {
      if (this.active.get(windowId)?.current !== current) this.active.set(windowId, { current });
    }
    const before = entry.opened.length;
    let ended = false;
    return {
      settle: async () => {
        const waiting = this.announced.filter((a) => a.openerTabId === tabId);
        if (waiting.length > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            Promise.all(waiting.map((a) => new Promise<void>((resolve) => (a.arrived = resolve)))),
            new Promise<void>((resolve) => (timer = setTimeout(resolve, SETTLE_MS))),
          ]);
          clearTimeout(timer);
        }
        await Promise.all(this.pending);
        return entry.opened.slice(before);
      },
      end: () => {
        if (ended) return;
        ended = true;
        entry.users -= 1;
        if (entry.users > 0) return;
        entry.timer = setTimeout(() => this.watched.delete(tabId), LATE_MS);
      },
    };
  }

  /** `Page.windowOpen` of a tab with the debugger attached. */
  onWindowOpen(openerTabId: number, url: string, now = Date.now()): void {
    if (!this.watched.has(openerTabId)) return;
    this.announced.push({ openerTabId, url, at: now, arrived: () => {} });
    this.pair(now);
  }

  onCreated(tab: CreatedTab, now = Date.now()): void {
    if (this.watched.size === 0 || typeof tab.id !== 'number') return;
    const inWindow = this.active.get(tab.windowId);
    const previousTabId = inWindow?.current === tab.id ? inWindow.previous : inWindow?.current;
    this.created.push({ tab, previousTabId, at: now });
    this.pair(now);
  }

  onActivated(tabId: number, windowId: number): void {
    const before = this.active.get(windowId)?.current;
    if (before !== tabId) this.active.set(windowId, { current: tabId, previous: before });
  }

  /** Chrome brought the agent's tab to the front: put the screen back as it was. */
  async returnFrom(tabId: number, wasActive: boolean): Promise<void> {
    for (const [windowId, { current, previous }] of this.active) {
      if (current !== tabId) continue;
      if (!wasActive && previous !== undefined) await this.deps.returnTo(previous, tabId);
      if (windowId !== this.focusedWindowId) await this.deps.leaveWindow(windowId, this.focusedWindowId);
    }
  }

  private pair(now: number): void {
    const fresh = <T extends { at: number }>(list: T[]) => list.filter((x) => now - x.at <= PAIR_MS);
    this.announced = fresh(this.announced);
    this.created = fresh(this.created);
    for (const { tab, previousTabId, at } of [...this.created]) {
      const url = tab.pendingUrl || tab.url;
      const match = this.announced.find((a) => !url || a.url === url);
      if (!match) continue;
      this.announced = this.announced.filter((a) => a !== match);
      this.created = this.created.filter((c) => c.tab !== tab || c.at !== at);
      const work = this.settleTab(tab, match.openerTabId, previousTabId).finally(() => {
        this.pending = this.pending.filter((p) => p !== work);
      });
      this.pending.push(work);
      match.arrived();
    }
  }

  private async settleTab(
    tab: CreatedTab,
    openerTabId: number,
    previousTabId: number | undefined
  ): Promise<void> {
    const entry = this.watched.get(openerTabId);
    const tabId = tab.id!;
    const inGroup = await this.deps.inGroup(tabId).catch(() => false);
    // The person also opens tabs, and may be doing so at this instant.
    if (!entry || (!inGroup && tab.openerTabId !== openerTabId)) return;
    // After the last tool, whoever is viewing the agent's tab may have clicked it themselves.
    const byPerson = entry.users === 0 && previousTabId === openerTabId;
    if (entry.restore && !byPerson) {
      if (previousTabId !== undefined) await this.deps.returnTo(previousTabId, tabId).catch(() => {});
      else await this.deps.leaveWindow(tab.windowId, this.focusedWindowId).catch(() => {});
    }
    if (!inGroup) return;
    entry.opened.push(tabId);
    entry.onOpened(tabId);
  }
}

/** Hooks the tracker to Chrome events. Call once, when the service worker starts. */
export function startOpenedTabs(): OpenedTabs {
  const opened = new OpenedTabs({
    screen: async () => {
      const [tabs, window] = await Promise.all([
        chrome.tabs.query({ active: true }),
        chrome.windows.getLastFocused().catch(() => null),
      ]);
      return {
        active: tabs.flatMap((t) => (typeof t.id === 'number' ? [{ windowId: t.windowId, tabId: t.id }] : [])),
        focusedWindowId: window?.focused ? (window.id ?? null) : null,
      };
    },
    returnTo: async (previousTabId, openedTabId) => {
      if ((await chrome.tabs.get(openedTabId)).active) await chrome.tabs.update(previousTabId, { active: true });
    },
    leaveWindow: async (openedWindowId, previousWindowId) => {
      // The window is born before receiving focus: returning it too early does no good.
      for (let i = 0; i < 20 && !(await chrome.windows.get(openedWindowId)).focused; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      if (previousWindowId !== null) await chrome.windows.update(previousWindowId, { focused: true });
      else await chrome.windows.update(openedWindowId, { focused: false });
    },
    inGroup: (tabId) =>
      assertTabMembership(tabId).then(
        () => true,
        () => false
      ),
  });
  chrome.debugger.onEvent.addListener((source, method, params) => {
    if (method !== 'Page.windowOpen' || typeof source.tabId !== 'number') return;
    opened.onWindowOpen(source.tabId, String((params as { url?: unknown } | undefined)?.url ?? ''));
  });
  chrome.tabs.onCreated.addListener((tab) => opened.onCreated(tab));
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => opened.onActivated(tabId, windowId));
  return opened;
}
