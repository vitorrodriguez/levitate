import {
  CALL_CANCELLED,
  isActivationKey,
  isTypedCharacter,
  sanitizeNetworkJsonPayload,
  TOOL_SCHEMAS,
  TypedValues,
  validateNavigationUrl,
  type ActionStep,
  type ActivityEntry,
  type AgentLabel,
  type BrowserToolName,
  type SensitivityContext,
  type ToolResult,
  type ToolTelemetry,
  stepHost,
} from '@agy-chrome/shared';
import type { BlockedTarget } from '../page/guard.js';
import {
  intentOf,
  needsApproval,
  sensitivityContext,
  triggerLabel,
  triggerNote,
  whereNote,
  type Intent,
  type TargetInfo,
} from '../page/target.js';
import type { ExtensionSettings } from '../shared/storage.js';
import { texts } from '../shared/texts.js';
import {
  ActionRefused,
  inspectFocus,
  inspectKey,
  inspectPoint,
  judgeKey,
  judgePoint,
  judgeTyping,
  settleApproved,
  STOPPED,
  type ActionGuard,
} from './action-guard.js';
import { sessionReady } from './version-sync.js';
import {
  cdpCaptureScreenshot,
  cdpClick,
  cdpFindHiddenOption,
  cdpFocusBackendNode,
  cdpGetCompactAxTree,
  cdpInsertText,
  cdpPressKey,
  cdpResolveAndScrollBackendNode,
  cdpSelectAllAndDelete,
  cdpSetFileInputFiles,
  cdpTypeCharByChar,
  clearNetworkJsonCapture,
  detachDebuggerFromTab,
  dismissPageDialog,
  interceptFileChooser,
  isDebuggerAttached,
  keepTabAwake,
  onPageDialog,
  listCapturedNetworkJson,
  lookupAxBackendRef,
  readCapturedNetworkJson,
  startNetworkJsonCapture,
  stopNetworkJsonCapture,
} from './debugger.js';
import {
  animateVirtualCursor,
  armWindowPrintGuard,
  asksBeforeLeaving,
  axClickLabel,
  checkConditionInTab,
  clearSomAnnotations,
  consumeWindowPrintGuard,
  executeDomActionBatch,
  finalizeUploadTarget,
  getElementClipRect,
  getViewportMetrics,
  inspectDomActionTargets,
  inspectPointElement,
  muteContextMenu,
  queryDom,
  readPageText,
  readTaggedTypeValue,
  renderSomAnnotations,
  resolveClickTarget,
  resolveTypeTarget,
  resolveUploadTarget,
  type ClickTarget,
  runSmartWaitProbe,
  scrollPage,
  setOverlayVisibility,
  setTabActiveOverlay,
  smartWait,
  stopPageWork,
  takeSnapshot,
  underPill,
} from './dom-actions.js';
import { LiveStep, refName } from './live-step.js';
import type { OpenedTabs, OpenedTabsWatch } from './opened-tabs.js';
import { beginDownloadAction, getRecentDownloadsSince, waitForDownload } from './download-tracker.js';
import { getLastMainFrameError, getTabNetworkState } from './network-tracker.js';
import { forHuman, fromPage, PageText, sealResult } from './egress.js';
import type { ApprovalStepInput } from './approval-view.js';
import type { SafetyGate } from './safety.js';
import {
  assertTabInManagedGroup,
  assertTabMembership,
  getGroupStatus,
  getTargetTabId,
  isTabInView,
  listGroupTabs,
  openTabInGroup,
  showTab,
  TabGroupSecurityError,
} from './tab-group.js';

/**
 * Total time waiting for approval in one call. The daemon gives up at 150 s; acting after that would change
 * the page without the agent knowing.
 */
const APPROVAL_BUDGET_MS = 140_000;
/** A page that changes the target at each approval must not trap the person in endless requests. */
const MAX_APPROVALS_PER_CALL = 8;

/** Conversations whose last tab is remembered. */
const MAX_REMEMBERED_SCOPES = 50;
const SCOPES_KEY = 'levitate_current_tabs';
const TURNS_KEY = 'levitate_tabs_by_turn';
/** Read-only tools: they use the tab awake, but do not attach the debugger for that. */
const READ_TOOLS: ReadonlySet<BrowserToolName> = new Set([
  'chrome_dom_query',
  'chrome_read_page',
  'chrome_snapshot',
  'chrome_network_json',
]);
/** Tools whose click or key may make the page ask for a file. */
const INPUT_TOOLS: ReadonlySet<BrowserToolName> = new Set([
  'chrome_click',
  'chrome_dom_action',
  'chrome_press_key',
  'chrome_type',
]);
const BACKGROUND_LIMITED = (tabId: number): string =>
  `Note: Chrome did not let tab ${tabId} keep working in the background, so parts of the page may not react (animations, content drawn on screen, clicks that need focus). It was not brought forward because the person is using that window. If something did not work, tell the person they can turn on "Follow the tab in use" in Levitate, or open that tab themselves.`;

const UNSAVED_CHANGES = (tabs: string): string =>
  `UNSAVED_CHANGES: ${tabs} asks for confirmation before leaving the page (unsaved changes), so it was left as it is. Save the changes in the page, use another tab with chrome_open_tab, or ask the person to close it.`;

/** What the call gathers besides the tool result. */
interface CallNotes {
  summary: string[];
  telemetry: ToolTelemetry;
  openedTabs: OpenedTabsWatch[];
  onEnd: Array<() => void>;
  /** The call has already answered the agent: what is left of it must not act. */
  abandoned: boolean;
  /** Abandoned because nobody waits for the answer, and not by the page or the person. */
  cancelled?: boolean;
  /** Tab it is using. */
  tabId?: number;
  /** Answers right away, without waiting for the page. */
  giveUp: (result: ToolResult) => void;
  /** What the person sees of this call while it runs. */
  step: LiveStep;
  /** Summary for the activity log, when the agent's one carries the field value. */
  activitySummary?: string;
}

/** Whose a call is: the panel's, with the conversation, or an external agent's. */
export interface CallScope {
  source: 'mcp' | 'sidepanel';
  caller?: string;
  sessionId?: string;
}

/** The 15-minute grant only exists for an identified conversation. */
const grantScopeOf = ({ source, caller, sessionId }: CallScope): string | undefined =>
  sessionId ? `${caller ?? source}|${sessionId}` : undefined;

/** Tabs of a panel turn. */
interface TurnTabs {
  /** Opened by the tools of this turn. */
  opened: Set<number>;
  /** The last one it used: stays open at the end. */
  last: number | null;
}

const TARGET_CHANGED =
  'TARGET_CHANGED: the target changed while waiting for approval, so this action was not performed. Read the page and try again.';

/** Key name to show. One that writes a character may be part of a password: it is not said. */
function keyName(key: string, modifiers: string[] = []): string {
  const name = key === ' ' ? 'Space' : isTypedCharacter(key) ? '(one character)' : key.trim();
  return [...modifiers, name].join('+');
}

function getOriginSafe(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.origin;
    }
  } catch {
    // Ignore about:blank or unparseable URL
  }
  return undefined;
}

async function waitForTabNavigation(
  tabId: number,
  waitUntil: 'load' | 'domcontentloaded',
  triggerNavigation?: () => Promise<void>
): Promise<chrome.tabs.Tab> {
  const timeoutMs = 20_000;
  // Leaving a blocked domain is allowed; arriving at one is blocked in finishWithTab.
  await assertTabMembership(tabId);

  return new Promise<chrome.tabs.Tab>((resolve, reject) => {
    let settled = false;
    let sawLoading = false;
    let checkingReady = false;
    const startedAt = Date.now();
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let readyProbeTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (readyProbeTimer !== undefined) clearTimeout(readyProbeTimer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };

    const finishWithTab = async () => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        resolve(await assertTabInManagedGroup(tabId));
      } catch (err) {
        reject(err);
      }
    };

    // A navigation we triggered has not visibly started yet: the tab still shows the previous document.
    // Accepting it would report the OLD page (stale title/URL/state). Fall back to the old behaviour after
    // a grace period for navigations that emit no loading event at all.
    const navigationPending = () =>
      Boolean(triggerNavigation) && !sawLoading && Date.now() - startedAt < 2000;

    const stripHash = (u: string) => u.split('#')[0];

    const checkDomInteractive = async () => {
      if (settled || checkingReady) return;
      checkingReady = true;
      try {
        const latest = await assertTabInManagedGroup(tabId);
        if (navigationPending() || latest.pendingUrl) {
          // Not committed yet; probe again below.
        } else if (latest.status === 'complete') {
          await finishWithTab();
          return;
        }
        const url = latest.url || '';
        if (!navigationPending() && !latest.pendingUrl && /^https?:\/\//i.test(url)) {
          const res = await chrome.scripting
            .executeScript({
              target: { tabId },
              func: () => ({ readyState: document.readyState, href: location.href }),
            })
            .catch(() => null);
          const probe = res?.[0]?.result as { readyState?: string; href?: string } | undefined;
          const readyState = probe?.readyState;
          // The script must run in the committed document, not the one being replaced.
          const sameDocument = !probe?.href || stripHash(probe.href) === stripHash(url);
          if (sameDocument && (readyState === 'interactive' || readyState === 'complete')) {
            await new Promise((r) => setTimeout(r, 120));
            await finishWithTab();
            return;
          }
        }
      } catch {
        // Tab may be mid-commit; wait for next event or poll timer
      } finally {
        checkingReady = false;
      }
      if (!settled && waitUntil === 'domcontentloaded') {
        readyProbeTimer = setTimeout(() => {
          void checkDomInteractive();
        }, 120);
      }
    };

    const onUpdated = (
      updatedTabId: number,
      changeInfo: chrome.tabs.OnUpdatedInfo,
      tab: chrome.tabs.Tab
    ) => {
      if (settled || updatedTabId !== tabId) return;
      if (changeInfo.status === 'loading' || changeInfo.url) {
        sawLoading = true;
      }
      if (waitUntil === 'domcontentloaded') {
        if (
          (changeInfo.status === 'complete' || tab.status === 'complete') &&
          (!triggerNavigation || sawLoading) &&
          !tab.pendingUrl
        ) {
          void finishWithTab();
          return;
        }
        if (changeInfo.status === 'loading' || changeInfo.url || changeInfo.title) {
          void checkDomInteractive();
        }
        return;
      }
      if (
        changeInfo.status === 'complete' &&
        (!triggerNavigation || sawLoading || Date.now() - startedAt > 250)
      ) {
        void finishWithTab();
      }
    };

    const onRemoved = (removedTabId: number) => {
      if (settled || removedTabId !== tabId) return;
      settled = true;
      cleanup();
      reject(new Error(`Tab ${tabId} was closed during navigation.`));
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    timeoutTimer = setTimeout(() => {
      void finishWithTab();
    }, timeoutMs);

    void (async () => {
      try {
        if (triggerNavigation) {
          await triggerNavigation();
        }
        const initial = await assertTabMembership(tabId);
        if (
          !triggerNavigation &&
          initial.status === 'complete' &&
          initial.url &&
          initial.url !== 'about:blank'
        ) {
          await finishWithTab();
          return;
        }
        if (waitUntil === 'domcontentloaded') {
          readyProbeTimer = setTimeout(() => {
            void checkDomInteractive();
          }, 120);
        } else if (
          triggerNavigation &&
          initial.status === 'complete' &&
          Date.now() - startedAt > 400
        ) {
          await finishWithTab();
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      }
    })();
  });
}

export class ToolExecutor {
  private readonly safety: SafetyGate;
  private readonly getSettings: () => Promise<ExtensionSettings>;
  private readonly onActivity: (entry: ActivityEntry) => void;
  private readonly onStep: (scope: CallScope, tool: BrowserToolName, step: ActionStep) => void;
  private readonly agentOf: (sessionId: string | undefined) => AgentLabel;
  private readonly idleHideTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly activeOverlayTabs = new Set<number>();
  /** Panel turns in progress, by conversation. Each takes care only of its own tabs. */
  private readonly turns = new Map<string, TurnTabs>();
  /**
   * How many times the person pressed Stop. Each call stores the number at its start and compares at each
   * step. A yes/no does not work: the next call would erase it with this one still running.
   */
  private stops = 0;
  /** The same, per panel conversation or outside agent. */
  private readonly stopsByScope = new Map<string, number>();
  /** Calls in progress of each conversation or agent. */
  private readonly runningCalls = new Map<string, number>();
  /** Calls not yet answered, by the id of the request. */
  private readonly calls = new Map<string, CallNotes>();
  /**
   * Last page_state lines each agent session saw per tab (key `${tabId}|${scopeKey}`), used
   * for compact diffs. Scoped per session so one agent never gets a diff against state
   * that only another agent/conversation saw; entries expire after PAGE_STATE_TTL_MS.
   */
  private readonly lastPageStateByTab = new Map<
    string,
    { url: string; title: string; lines: string[]; at: number }
  >();
  private readonly lastScreenshotScaleByTab = new Map<number, number>();
  private static readonly PAGE_STATE_TTL_MS = 5 * 60_000;

  /**
   * Last lists with `d*` references read from each tab, to tell a target's name without going to the page.
   */
  private readonly refLinesByTab = new Map<number, string[][]>();

  private async query(...[tabId, options]: Parameters<typeof queryDom>): ReturnType<typeof queryDom> {
    const result = await queryDom(tabId, options);
    const seen = [this.pageStateLines(result.payload), ...(this.refLinesByTab.get(tabId) ?? [])];
    this.refLinesByTab.set(tabId, seen.slice(0, 3));
    return result;
  }

  private forgetTabState(tabId: number): void {
    this.refLinesByTab.delete(tabId);
    this.lastScreenshotScaleByTab.delete(tabId);
    const prefix = `${tabId}|`;
    for (const key of [...this.lastPageStateByTab.keys()]) {
      if (key.startsWith(prefix)) this.lastPageStateByTab.delete(key);
    }
  }

  private async resolveViewportCoords(
    tabId: number,
    rawX: number,
    rawY: number,
    space: 'css' | 'normalized_1000' | 'image_px' = 'css'
  ): Promise<{ x: number; y: number }> {
    if (space === 'normalized_1000') {
      const vp = await getViewportMetrics(tabId);
      return {
        x: Math.round((rawX / 1000) * vp.width),
        y: Math.round((rawY / 1000) * vp.height),
      };
    }
    if (space === 'image_px') {
      const scale = this.lastScreenshotScaleByTab.get(tabId) ?? 1;
      if (scale > 0 && scale < 0.999) {
        return {
          x: Math.round(rawX / scale),
          y: Math.round(rawY / scale),
        };
      }
      const vp = await getViewportMetrics(tabId);
      const dpr = vp.devicePixelRatio > 1 ? vp.devicePixelRatio : 1;
      return {
        x: Math.round(rawX / dpr),
        y: Math.round(rawY / dpr),
      };
    }
    return {
      x: Math.round(rawX),
      y: Math.round(rawY),
    };
  }
  /** Tabs opened via tools during this Service Worker lifetime (candidates for LRU recycle). */
  private readonly toolOpenedTabs = new Set<number>();
  /** Last activity timestamp per tab for LRU eviction when group reaches maxGroupTabs. */
  private readonly tabLastUsedAt = new Map<number, number>();

  private readonly openedTabs: OpenedTabs;
  /** Last tab each conversation used: it is the target of calls without `tabId`. */
  private readonly currentTabByScope = new Map<string, number>();
  /** Tab where the panel turn starts, while the conversation has not used any. */
  private readonly startTabByScope = new Map<string, number>();
  /** From all conversations: what one typed into the page may appear on another's card or step. */
  private readonly typed = new TypedValues();
  /**
   * Only what went into a secret field. The approval request hides this and nothing else: someone who
   * searches "Plano Premium" and then subscribes needs to read "Assinar Plano Premium", not "Assinar •••".
   */
  private readonly secrets = new TypedValues();
  /** The service worker restarts: without this the next call would act on the tab the person is viewing. */
  private readonly scopesLoaded = sessionReady.then(() => chrome.storage.session.get([SCOPES_KEY, TURNS_KEY])).then(
    (stored) => {
      type Saved = Array<[string, { opened: number[]; last: number | null }]>;
      for (const [scope, { opened, last }] of (stored[TURNS_KEY] as Saved | undefined) ?? []) {
        if (!this.turns.has(scope)) this.turns.set(scope, { opened: new Set(opened), last });
      }
      for (const [scope, tabId] of (stored[SCOPES_KEY] as Array<[string, number]> | undefined) ?? []) {
        if (!this.currentTabByScope.has(scope)) this.currentTabByScope.set(scope, tabId);
      }
    },
    () => {}
  );

  constructor(options: {
    safety: SafetyGate;
    getSettings: () => Promise<ExtensionSettings>;
    onActivity: (entry: ActivityEntry) => void;
    /** Each change in a call's progress. `tool` is the technical name. */
    onStep?: (scope: CallScope, tool: BrowserToolName, step: ActionStep) => void;
    /** What the panel calls an outside agent. */
    agentOf?: (sessionId: string | undefined) => AgentLabel;
    openedTabs: OpenedTabs;
  }) {
    this.onStep = options.onStep ?? (() => {});
    this.agentOf = options.agentOf ?? (() => ({ agent: 'other', n: 1 }));
    this.openedTabs = options.openedTabs;
    this.safety = options.safety;
    this.getSettings = options.getSettings;
    this.onActivity = options.onActivity;
  }

  private touchTab(tabId: number): void {
    this.tabLastUsedAt.set(tabId, Date.now());
  }

  /** Leaving this tab would make Chrome show it to the person, with the "leave site?" dialog. */
  private async wouldInterrupt(tabId: number): Promise<boolean> {
    if (await isTabInView(tabId)) return false;
    return asksBeforeLeaving(tabId).catch(() => false);
  }

  /** Last tab of each conversation and agent. */
  usedTabs(): Record<string, number> {
    return Object.fromEntries(this.currentTabByScope);
  }

  /** Last tab this conversation used, even if it is no longer in the group. */
  async usedTab(scopeKey: string): Promise<number | undefined> {
    await this.scopesLoaded;
    return this.currentTabByScope.get(scopeKey);
  }

  /** Comes from the server on each connection, before any call. */
  restoreTyped(values: string[] | undefined): void {
    this.typed.restore(values);
  }

  /** Target of this conversation's next calls without `tabId`. */
  private setCurrentTab(scopeKey: string, tabId: number): void {
    const changed = this.currentTabByScope.get(scopeKey) !== tabId;
    this.currentTabByScope.delete(scopeKey);
    this.currentTabByScope.set(scopeKey, tabId);
    if (this.currentTabByScope.size > MAX_REMEMBERED_SCOPES) {
      this.currentTabByScope.delete(this.currentTabByScope.keys().next().value!);
    }
    if (changed) {
      void chrome.storage.session.set({ [SCOPES_KEY]: [...this.currentTabByScope] }).catch(() => {});
    }
  }

  private normalizeUrlForDedup(rawUrl: string | undefined): string | null {
    if (!rawUrl) return null;
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      u.hash = '';
      if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
        u.pathname = u.pathname.slice(0, -1);
      }
      return u.toString();
    } catch {
      return null;
    }
  }

  private isBlankTabUrl(rawUrl: string | undefined): boolean {
    const clean = (rawUrl || '').trim().toLowerCase().replace(/\/+$/, '');
    return (
      clean === '' ||
      clean === 'about:blank' ||
      clean === 'chrome://newtab' ||
      clean === 'chrome://new-tab-page'
    );
  }

  private pageStateLines(page: PageText): string[] {
    return page.body
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.length > 0);
  }

  private recordPageState(
    scopeKey: string,
    tabId: number,
    url: string,
    title: string,
    page: PageText
  ): void {
    const lines = this.pageStateLines(page);
    this.lastPageStateByTab.set(`${tabId}|${scopeKey}`, { url, title, lines, at: Date.now() });
  }

  private buildPageStateDiff(
    scopeKey: string,
    tabId: number,
    url: string,
    title: string,
    page: PageText,
    options: { fullWhenMostlyChanged?: boolean; record?: boolean } = {}
  ): { payload: PageText; diffMode: 'full' | 'diff'; savedLines: number } {
    const key = `${tabId}|${scopeKey}`;
    const prev = this.lastPageStateByTab.get(key);
    const currLines = this.pageStateLines(page);
    if (options.record !== false) {
      this.lastPageStateByTab.set(key, { url, title, lines: currLines, at: Date.now() });
    }

    const stripHash = (u: string) => u.split('#')[0];
    if (
      !prev ||
      Date.now() - prev.at > ToolExecutor.PAGE_STATE_TTL_MS ||
      stripHash(prev.url) !== stripHash(url) ||
      prev.lines.length === 0
    ) {
      return { payload: page, diffMode: 'full', savedLines: 0 };
    }

    const stripPosIdx = (l: string): string => l.replace(/^\d+\s*\|\s*/, '');
    const prevKeySet = new Set(prev.lines.map(stripPosIdx));
    const outLines: string[] = [];
    const stickyPrefixes = ['[PAGE]', '[ALERTS]', '[OPEN OPTIONS'];
    const sectionCounts = new Map<string, number>();
    let currentSection = '';
    let changedCount = 0;

    for (const line of currLines) {
      if (line.startsWith('mode=')) continue;
      if (line.startsWith('[') && !stickyPrefixes.some((p) => line.startsWith(p))) {
        currentSection = line;
        continue;
      }
      if (stickyPrefixes.some((p) => line.startsWith(p))) {
        outLines.push(line);
        if (line.startsWith('[ALERTS]') && !prevKeySet.has(stripPosIdx(line))) changedCount += 1;
        continue;
      }
      if (!prevKeySet.has(stripPosIdx(line)) && !line.startsWith('# |')) {
        if (currentSection && !sectionCounts.has(currentSection)) {
          outLines.push(currentSection);
          if (currentSection.startsWith('[INPUTS')) {
            outLines.push('# | ref | tag | name | label | value | state');
          }
          sectionCounts.set(currentSection, 1);
        }
        outLines.push(line);
        changedCount += 1;
      }
    }

    const contentLines = currLines.filter((l) => !l.startsWith('mode=') && !l.startsWith('[')).length;
    if (options.fullWhenMostlyChanged && contentLines > 0 && changedCount > contentLines * 0.6) {
      return { payload: page, diffMode: 'full', savedLines: 0 };
    }
    const currKeySet = new Set(currLines.map(stripPosIdx));
    const removed = prev.lines.filter(
      (l) =>
        !currKeySet.has(stripPosIdx(l)) &&
        !l.startsWith('[') &&
        !l.startsWith('mode=') &&
        !l.startsWith('# |')
    );
    if (removed.length > 0) {
      outLines.push(`[REMOVED ${removed.length}]`);
      for (const l of removed.slice(0, 15)) outLines.push(`- ${l}`);
      if (removed.length > 15) outLines.push(`- ... +${removed.length - 15} more`);
      changedCount += removed.length;
    }
    if (changedCount === 0) {
      outLines.push('[DIFF] No DOM state changes since previous snapshot.');
    }
    const header = `mode=page_state_diff changedLines=${changedCount} (only new/changed lines vs the previous snapshot of this page; chrome_dom_query mode=page_state gives the full state)`;
    return {
      payload: new PageText(url, title, [header, ...outLines].join('\n')),
      diffMode: 'diff',
      savedLines: Math.max(0, currLines.length - outLines.length),
    };
  }

  /** Compact page state attached to failures (target/option not found, wait timeout). */
  private async compactStateForError(scopeKey: string, tabId: number): Promise<PageText> {
    const q = await this.query(tabId, { mode: 'page_state', limit: 40 });
    return this.buildPageStateDiff(scopeKey, tabId, q.url, q.title, q.payload, {
      fullWhenMostlyChanged: true,
      record: false,
    }).payload;
  }

  private async buildPostActionState(
    scopeKey: string,
    tabId: number,
    mode: 'none' | 'inputs' | 'page_summary' | 'diff' | 'ax_tree' | 'text' | 'diff_and_text' | 'tables' | 'find',
    selector?: string,
    maxChars = 2500,
    containsText?: string
  ): Promise<{
    afterState?: PageText;
    afterText?: PageText;
    diffMode?: 'full' | 'diff';
    diffSavedLines?: number;
    domMs: number;
    cdpMs?: number;
    axNodes?: number;
    scannedNodes?: number;
    shadowRoots?: number;
  }> {
    if (mode === 'none') {
      return { domMs: 0 };
    }
    if (mode === 'ax_tree') {
      const ax = await cdpGetCompactAxTree(tabId, { limit: 80 });
      return {
        afterState: ax.payload,
        domMs: 0,
        cdpMs: ax.cdpMs,
        axNodes: ax.axNodes,
      };
    }
    if (mode === 'inputs' || mode === 'tables' || mode === 'find') {
      const q = await this.query(tabId, {
        mode,
        selector,
        ...(mode === 'inputs' ? { limit: 80 } : { limit: 50, containsText }),
      });
      return {
        afterState: q.payload,
        domMs: q.telemetry?.domMs ?? 0,
        scannedNodes: q.telemetry?.scannedNodes,
        shadowRoots: q.telemetry?.shadowRoots,
      };
    }
    if (mode === 'text') {
      const t0 = Date.now();
      const page = await readPageText(tabId, { selector, maxChars });
      return {
        afterText: page.content,
        domMs: Date.now() - t0,
      };
    }
    const q = await this.query(tabId, { mode: 'page_state', selector, limit: 80 });
    const diffRes = this.buildPageStateDiff(
      scopeKey,
      tabId,
      q.url,
      q.title,
      q.payload,
      { fullWhenMostlyChanged: mode === 'page_summary' }
    );
    let afterText: PageText | undefined;
    let textMs = 0;
    if (mode === 'diff_and_text') {
      const t0 = Date.now();
      const page = await readPageText(tabId, {
        selector: selector || 'main, [role="dialog"], mat-dialog-container, .ant-modal, form',
        maxChars: Math.min(3500, maxChars),
      }).catch(() => readPageText(tabId, { maxChars: Math.min(2500, maxChars) }));
      afterText = page.content;
      textMs = Date.now() - t0;
    }
    return {
      afterState: diffRes.payload,
      ...(afterText ? { afterText } : {}),
      diffMode: diffRes.diffMode,
      diffSavedLines: diffRes.savedLines,
      domMs: (q.telemetry?.domMs ?? 0) + textMs,
      scannedNodes: q.telemetry?.scannedNodes,
      shadowRoots: q.telemetry?.shadowRoots,
    };
  }

  /**
   * Page state after a click, typing or batch that has already happened. If the action took the tab out of
   * the group or to a blocked domain, the action is still reported as done and the read is refused with a
   * warning, instead of looking like the click failed.
   */
  private async postActionStateOrRefusal(
    ...params: Parameters<ToolExecutor['buildPostActionState']>
  ): Promise<Awaited<ReturnType<ToolExecutor['buildPostActionState']>> & { refusal?: string }> {
    try {
      return await this.buildPostActionState(...params);
    } catch (err) {
      if (err instanceof TabGroupSecurityError) return { domMs: 0, refusal: err.message };
      throw err;
    }
  }

  private async queryAfterNavigation(
    scopeKey: string,
    tabId: number,
    loadedUrl: string,
    mode: 'none' | 'page_summary' | 'lists' | 'tables',
    selector: string | undefined,
    waitUntil: 'load' | 'domcontentloaded',
    navStartedAt: number
  ) {
    if (mode === 'none' || !/^https?:\/\//i.test(loadedUrl)) {
      return undefined;
    }
    if (waitUntil === 'domcontentloaded') {
      await new Promise((r) => setTimeout(r, 80));
    }
    let q = await this.query(tabId, {
      mode: mode === 'page_summary' ? 'page_state' : mode,
      selector,
      limit: 50,
    });
    if (mode === 'page_summary') {
      const net = getTabNetworkState(tabId);
      const probe = await runSmartWaitProbe(tabId).catch(() => null);
      if (q.totalScanned === 0 || net.inflight > 0 || probe?.busy) {
        await smartWait(tabId, 1100, navStartedAt).catch(() => {});
        q = await this.query(tabId, {
          mode: 'page_state',
          selector,
          limit: 50,
        });
      }
      this.recordPageState(scopeKey, tabId, q.url, q.title, q.payload);
    }
    return q;
  }

  private trackTurnTab(scopeKey: string, tabId: number, openedNow: boolean): void {
    const turn = this.turns.get(scopeKey);
    if (!turn) return;
    if (turn.last === tabId && (!openedNow || turn.opened.has(tabId))) return;
    if (openedNow) turn.opened.add(tabId);
    turn.last = tabId;
    this.saveTurns();
  }

  private saveTurns(): void {
    const turns = [...this.turns].map(([scope, { opened, last }]) => [scope, { opened: [...opened], last }]);
    void chrome.storage.session.set({ [TURNS_KEY]: turns }).catch(() => {});
  }

  private cancelIdleHide(tabId: number): void {
    const existing = this.idleHideTimers.get(tabId);
    if (existing) {
      clearTimeout(existing);
      this.idleHideTimers.delete(tabId);
    }
  }

  private scheduleIdleHide(tabId: number, delayMs = 15000): void {
    this.cancelIdleHide(tabId);
    const timer = setTimeout(() => {
      this.idleHideTimers.delete(tabId);
      this.activeOverlayTabs.delete(tabId);
      void setTabActiveOverlay(tabId, false, undefined, 'done');
    }, delayMs);
    this.idleHideTimers.set(tabId, timer);
  }

  /** A panel turn started in this conversation. `startTabId`: the tab where it starts. */
  beginTurn(scopeKey: string, startTabId?: number): void {
    this.turns.set(scopeKey, { opened: new Set(), last: null });
    this.saveTurns();
    if (startTabId === undefined) this.startTabByScope.delete(scopeKey);
    else this.startTabByScope.set(scopeKey, startTabId);
    for (const timer of this.idleHideTimers.values()) {
      clearTimeout(timer);
    }
    this.idleHideTimers.clear();
  }

  /**
   * The turn ended. With `closeHelpers`, closes the helper tabs it opened and leaves only the last one it
   * used, where the result is. A tab that already existed, a tab in the person's view and a tab in use by
   * another conversation stay. Returns how many it closed.
   */
  async endTurn(scopeKey: string, { closeHelpers }: { closeHelpers: boolean }): Promise<number> {
    await this.scopesLoaded;
    const turn = this.turns.get(scopeKey);
    if (!turn) return 0;
    this.turns.delete(scopeKey);
    this.saveTurns();
    this.startTabByScope.delete(scopeKey);
    if (this.turns.size === 0) {
      for (const tabId of this.activeOverlayTabs) {
        this.scheduleIdleHide(tabId, 3000);
      }
    }
    const opened = [...turn.opened];
    if (!closeHelpers || opened.length <= 1) return 0;

    const isOpen = (tabId: number): Promise<boolean> =>
      assertTabMembership(tabId).then(
        () => true,
        () => false
      );
    let keep: number | null = null;
    for (const tabId of [turn.last, ...[...opened].reverse()]) {
      if (tabId === null || !(await isOpen(tabId))) continue;
      keep = tabId;
      break;
    }
    if (keep === null) return 0;
    if ((await this.getSettings()).followActiveTab) {
      await showTab(keep, { force: true }).catch(() => {});
    }
    const usedElsewhere = (tabId: number): boolean =>
      [...this.turns].some(([scope, other]) => other.last === tabId || this.currentTabByScope.get(scope) === tabId);
    let closed = 0;
    for (const tabId of opened) {
      if (tabId === keep || usedElsewhere(tabId)) continue;
      try {
        // Closing the tab the person is viewing would make Chrome show another in its place.
        if ((await assertTabMembership(tabId)).active || (await this.wouldInterrupt(tabId))) continue;
      } catch {
        continue; // already closed or moved out of the group
      }
      this.cancelIdleHide(tabId);
      this.activeOverlayTabs.delete(tabId);
      await detachDebuggerFromTab(tabId);
      try {
        await chrome.tabs.remove(tabId);
        closed += 1;
      } catch {
        // Tab closed concurrently
      }
    }
    return closed;
  }

  /** The person stopped a conversation: its calls end at the step they are on. */
  async stopConversation(sessionId: string): Promise<void> {
    this.stopsByScope.set(sessionId, (this.stopsByScope.get(sessionId) ?? 0) + 1);
    this.safety.denyConversation(sessionId);
    const tabId = await this.usedTab(sessionId);
    if (tabId === undefined || !this.runningCalls.has(sessionId)) return;
    const shared = [...this.runningCalls.keys()].some(
      (scope) => scope !== sessionId && this.currentTabByScope.get(scope) === tabId
    );
    if (!shared) await stopPageWork(tabId);
  }

  /** The person stopped an outside agent: besides what is in progress, its 15-minute grant ends. */
  async stopAgent(sessionId: string): Promise<void> {
    this.safety.revokeConversation(sessionId);
    await this.stopConversation(sessionId);
  }

  /**
   * Whoever asked is no longer waiting. The step already in the page ends there; no other one starts, and the
   * request on screen goes away. An unknown id has already ended, or belonged to a previous service worker.
   */
  cancelCall(requestId: string): void {
    const call = this.calls.get(requestId);
    if (!call || call.abandoned) return;
    call.cancelled = true;
    call.giveUp({ ...CALL_CANCELLED });
    const shared = [...this.calls.values()].some((other) => other.tabId === call.tabId && !other.abandoned);
    // Sent before anything else can start in this tab: it does not reach the next call.
    if (call.tabId !== undefined && !shared) void stopPageWork(call.tabId);
  }

  /** The connection dropped, and the server has already answered for all of them. */
  cancelAllCalls(): void {
    for (const requestId of [...this.calls.keys()]) this.cancelCall(requestId);
  }

  stopRunningCalls(): void {
    this.stops += 1;
    this.turns.clear();
    this.saveTurns();
    for (const timer of this.idleHideTimers.values()) {
      clearTimeout(timer);
    }
    this.idleHideTimers.clear();
    this.activeOverlayTabs.clear();
  }

  /** Single way out to the agent: every result goes through sealResult. */
  async execute(
    tool: BrowserToolName,
    args: Record<string, unknown>,
    source: 'mcp' | 'sidepanel',
    scope: { caller?: string; sessionId?: string } = {},
    requestId: string = crypto.randomUUID()
  ): Promise<ToolResult> {
    let giveUp: CallNotes['giveUp'] = () => {};
    const gaveUp = new Promise<ToolResult>((resolve) => (giveUp = resolve));
    const scopeKey = scope.sessionId || scope.caller || source;
    this.runningCalls.set(scopeKey, (this.runningCalls.get(scopeKey) ?? 0) + 1);
    const tabId = (): number | undefined =>
      typeof args.tabId === 'number' ? args.tabId : this.currentTabByScope.get(scopeKey);
    const call: CallNotes = {
      step: new LiveStep(
        crypto.randomUUID(),
        tool,
        args,
        this.typed,
        (ref) => {
          const tab = tabId();
          if (tab === undefined) return undefined;
          const known = lookupAxBackendRef(tab, ref)?.name;
          if (known) return known;
          for (const lines of this.refLinesByTab.get(tab) ?? []) {
            const name = refName(lines, ref);
            if (name) return name;
          }
          return undefined;
        },
        (step) => this.onStep({ source, ...scope }, tool, step)
      ),
      summary: [],
      telemetry: {},
      openedTabs: [],
      onEnd: [],
      abandoned: false,
      giveUp: (early) => {
        call.abandoned = true;
        this.safety.withdraw(call);
        giveUp(early);
      },
    };
    this.calls.set(requestId, call);
    let result: ToolResult | undefined;
    try {
      result = await Promise.race([this.run(tool, args, source, scope, call), gaveUp]);
      for (const watch of call.openedTabs) {
        for (const tabId of await watch.settle()) {
          call.summary.push(
            `The page opened tab ${tabId}: it is in the Levitate group, in the background, and is the default target now.`
          );
        }
      }
    } finally {
      this.calls.delete(requestId);
      const others = this.runningCalls.get(scopeKey)! - 1;
      if (others > 0) this.runningCalls.set(scopeKey, others);
      else this.runningCalls.delete(scopeKey);
      call.step.end(result?.ok === true, result?.error);
      for (const end of call.onEnd) end();
    }
    if (call.summary.length > 0) {
      result = { ...result, summary: [result.summary, ...call.summary].join(' ') };
    }
    if (Object.keys(call.telemetry).length > 0) {
      result = { ...result, telemetry: { ...result.telemetry, ...call.telemetry } };
    }
    return sealResult(result);
  }

  private async run(
    tool: BrowserToolName,
    args: Record<string, unknown>,
    source: 'mcp' | 'sidepanel',
    scope: { caller?: string; sessionId?: string },
    call: CallNotes
  ): Promise<ToolResult> {
    const scopeKey = scope.sessionId || scope.caller || source;
    const stopCount = () => this.stops + (this.stopsByScope.get(scopeKey) ?? 0);
    const stopsBefore = stopCount();
    const stoppedByPerson = () => stopCount() !== stopsBefore;
    const stopped = () => stoppedByPerson() || call.abandoned;
    const assertRunning = () => {
      if (stopped()) throw new ActionRefused('STOPPED', STOPPED);
    };
    const grantScope = grantScopeOf({ source, ...scope });
    const agent = source === 'mcp' ? this.agentOf(scope.sessionId) : undefined;
    const settings = await this.getSettings();
    await this.scopesLoaded;
    const activityId = crypto.randomUUID();
    const startedAt = Date.now();
    let overlayTabId: number | null = null;
    // Opened after approval and closed in the finally: only what our action triggers counts.
    let endDownloadAction: (() => void) | null = null;

    /** Where a batch of the panel's agent happens, for the log to say. It stays out of the conversation. */
    let logHost: string | undefined;
    const emitActivity = (
      status: ActivityEntry['status'],
      summary: string,
      error?: string
    ) => {
      if (call.cancelled && status !== 'ok' && !stoppedByPerson()) {
        status = 'error';
        ({ summary, error } = CALL_CANCELLED);
      }
      this.onActivity({
        id: activityId,
        timestamp: new Date().toISOString(),
        source,
        tool,
        status,
        summary: this.typed.redact(forHuman(summary)),
        step: logHost && !call.step.value.host ? { ...call.step.value, host: logHost } : call.step.value,
        ...(agent ? { agent } : {}),
        durationMs: status === 'ok' || status === 'error' || status === 'denied'
          ? Date.now() - startedAt
          : undefined,
        error: error === undefined ? undefined : this.typed.redact(forHuman(error)),
      });
    };
    /** Notice over the page: only the action type, because the target name is already on it. */
    const showOverlay = (tabId: number): Promise<void> =>
      setTabActiveOverlay(tabId, true, { what: texts.step.now({ kind: call.step.kind })[0] });

    emitActivity('running', `Running ${tool}`);

    let awakeTabId: number | null = null;
    /**
     * Every used tab goes through here: it becomes the conversation's target and is kept awake until the
     * end of the call, without being shown. If Chrome does not allow it, `showTab` decides whether it can
     * be shown.
     */
    const useTab = async (tabId: number): Promise<void> => {
      this.setCurrentTab(scopeKey, tabId);
      call.tabId = tabId;
      if (agent) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        call.step.at(tabId, tab?.url || tab?.pendingUrl);
      }
      if (settings.followActiveTab) await showTab(tabId, { force: true }).catch(() => {});
      // Just reading does not attach the debugger, which shows a bar in the person's Chrome.
      if (awakeTabId === tabId || (READ_TOOLS.has(tool) && !isDebuggerAttached(tabId))) return;
      // Nothing runs on a blocked domain; navigating away from it calls this function again.
      const allowed = await assertTabInManagedGroup(tabId).catch(() => null);
      if (!allowed) return;
      if (tool === 'chrome_dom_action') logHost ??= stepHost(allowed.url || allowed.pendingUrl);
      const hold = await keepTabAwake(tabId);
      call.onEnd.push(hold.release);
      if (hold.ok) {
        awakeTabId = tabId;
        if (READ_TOOLS.has(tool)) return;
        const wasActive = (await chrome.tabs.get(tabId)).active;
        const wasInView = await isTabInView(tabId);
        if (!wasInView && INPUT_TOOLS.has(tool)) {
          const note = 'The page asked for a file, and the file window was not opened: attach it with chrome_upload_file.';
          call.onEnd.push(
            await interceptFileChooser(tabId, () => {
              if (!call.summary.includes(note)) call.summary.push(note);
            })
          );
        }
        call.onEnd.push(
          onPageDialog(tabId, ({ type, message }) => {
            void (async () => {
              if (type === 'beforeunload' && !wasInView) {
                // A click or script made the page leave, and Chrome has already brought the tab to the
                // front.
                await dismissPageDialog(tabId).catch(() => {});
                await this.openedTabs.returnFrom(tabId, wasActive).catch(() => {});
                const summary = UNSAVED_CHANGES(`Tab ${tabId}`);
                emitActivity('error', summary, 'UNSAVED_CHANGES');
                call.giveUp({ ok: false, summary, error: 'UNSAVED_CHANGES' });
                return;
              }
              // In view, the person answers and the tool continues. Hidden, nobody would answer.
              if (await isTabInView(tabId).catch(() => false)) return;
              const summary = `DIALOG_OPEN: the page opened a browser ${type} box (${fromPage(message)}) and is stopped until the person answers it in tab ${tabId}. The action that opened it was performed; later steps were not. The tab was not brought forward: ask the person to open it and answer, then read the page.`;
              emitActivity('error', summary, 'DIALOG_OPEN');
              call.giveUp({ ok: false, summary, error: 'DIALOG_OPEN' });
            })();
          })
        );
        const watch = await this.openedTabs.watch(tabId, {
          restore: !settings.followActiveTab,
          onOpened: (openedTabId) => {
            if (this.currentTabByScope.get(scopeKey) === tabId) this.setCurrentTab(scopeKey, openedTabId);
          },
        });
        call.openedTabs.push(watch);
        call.onEnd.push(watch.end);
        return;
      }
      if (call.telemetry.backgroundFallback) return;
      const outcome = await showTab(tabId, { force: false }).catch(() => null);
      if (outcome === 'shown') call.telemetry.backgroundFallback = 'shown';
      if (outcome === 'person_tab') {
        call.telemetry.backgroundFallback = 'person_tab';
        call.summary.push(BACKGROUND_LIMITED(tabId));
      }
    };
    const targetTab = async (
      requested?: number,
      options: { allowBlockedDomain?: boolean } = {}
    ): Promise<number> => {
      const tabId = await getTargetTabId(requested, {
        ...options,
        preferredTabId: this.currentTabByScope.get(scopeKey) ?? this.startTabByScope.get(scopeKey),
        // A panel conversation that lost its tab does not move to the one the person is viewing.
        onlyPreferred: source === 'sidepanel',
      });
      await useTab(tabId);
      return tabId;
    };

    try {
      let asks = 0;
      const requireApproval = async (params: {
        summary: string;
        tabId?: number;
        tabUrl?: string;
        tabTitle?: string;
        context?: SensitivityContext;
        /** Batch: what to show in the request. */
        steps?: ApprovalStepInput[];
        hidden?: number;
        /** Closing the tab, or leaving it, is allowed even on a blocked domain. */
        allowBlockedDomain?: boolean;
      }): Promise<ToolResult | null> => {
        assertRunning();
        const decision = await this.safety.checkAndAwaitApproval({
          tool,
          args,
          summary: this.typed.redact(forHuman(params.summary)),
          settings,
          tabId: params.tabId,
          tabUrl: params.tabUrl,
          tabTitle: params.tabTitle,
          context: params.context,
          steps: params.steps,
          hidden: params.hidden,
          clean: (text) => this.secrets.redact(forHuman(text)),
          scope: grantScope,
          call,
          agent,
          timeoutMs: startedAt + APPROVAL_BUDGET_MS - Date.now(),
          onAsk: () => {
            asks += 1;
            call.step.waiting(true);
            emitActivity('pending_approval', `Awaiting approval: ${params.summary}`);
          },
        });
        call.step.waiting(false);
        assertRunning();
        if (!decision.approved) {
          const msg = `Action ${decision.timedOut ? 'not approved in time' : 'denied by user or safety gate'}: ${fromPage(decision.reason || params.summary)}`;
          emitActivity('denied', msg, 'APPROVAL_DENIED');
          return { ok: false, summary: msg, error: 'APPROVAL_DENIED' };
        }
        if (decision.asked && params.tabId !== undefined) {
          // The answer may have taken two minutes: is the tab still the one the person approved?
          const now = params.allowBlockedDomain
            ? await assertTabMembership(params.tabId)
            : await assertTabInManagedGroup(params.tabId);
          const was = getOriginSafe(params.tabUrl);
          if (getOriginSafe(now.url) !== was || (now.pendingUrl && getOriginSafe(now.pendingUrl) !== was)) {
            const msg = `ORIGIN_CHANGED: tab ${params.tabId} moved to another site while waiting for approval, so this action was not performed. Read the page and try again.`;
            emitActivity('error', msg, 'ORIGIN_CHANGED');
            return { ok: false, summary: msg, error: 'ORIGIN_CHANGED' };
          }
        }
        assertRunning();
        emitActivity('running', params.summary);
        return null;
      };

      const approved: string[] = [];
      const guardFor = (tabId: number): ActionGuard => {
        const inspects = () => !this.safety.skipsPageInspection(settings, grantScope);
        return {
          get active() {
            return inspects();
          },
          approved,
          ask: async ({ intent, target }, verb, key) => {
            if (target.secret) {
              this.secrets.add(args.text);
              for (const step of Array.isArray(args.actions) ? args.actions : []) {
                if (step?.action === 'fill' || step?.action === 'type') this.secrets.add(step.value);
              }
            }
            if (asks >= MAX_APPROVALS_PER_CALL) {
              throw new ActionRefused('TARGET_CHANGED', TARGET_CHANGED);
            }
            const tab = await assertTabInManagedGroup(tabId);
            const what = triggerLabel(target) || target.label || 'focused element';
            const denial = await requireApproval({
              summary: `${verb} "${what}"${whereNote(target, fromPage)} on ${tab.url}`,
              tabId,
              tabUrl: tab.url,
              tabTitle: tab.title,
              context: sensitivityContext(intent, target),
              // Inside a batch the tool does not say what the action is.
              steps: [
                {
                  action: /choose|select/i.test(verb) ? 'choose_option' : intent === 'key' ? 'press_key' : intent,
                  key,
                  context: sensitivityContext(intent, target),
                },
              ],
            });
            if (denial) {
              throw new ActionRefused(denial.error as ActionRefused['code'], denial.summary);
            }
            approved.push(target.fingerprint);
          },
        };
      };

      /** Clicks; returns false if approval had to be requested and the target must be found again. */
      const guardedClick = async (
        guard: ActionGuard,
        tabId: number,
        x: number,
        y: number,
        button: 'left' | 'right' = 'left',
        clickCount = 1,
        known: ClickTarget = {}
      ): Promise<boolean> => {
        const labels = (known.labels ?? []).filter(Boolean);
        for (;;) {
          let blocked = null as BlockedTarget | null;
          // The stop is checked last, with no wait left before pressing or releasing.
          const check = async (): Promise<boolean> => {
            blocked = guard.active ? await judgePoint(tabId, x, y, labels, approved) : null;
            assertRunning();
            return blocked === null;
          };
          if (button === 'right' && !(await isTabInView(tabId))) await muteContextMenu(tabId).catch(() => {});
          await underPill(tabId, x, y, () => cdpClick(tabId, x, y, button, clickCount, check));
          if (!blocked) {
            return true;
          }
          await guard.ask(blocked, 'Click');
          if (!known.fixedPoint) return false;
          const now = await underPill(tabId, x, y, () => inspectPoint(tabId, x, y));
          if (now.fingerprint !== blocked.target.fingerprint) {
            throw new ActionRefused('TARGET_CHANGED', TARGET_CHANGED);
          }
        }
      };

      /** A key that activates something is judged by the focused element at the instant of pressing. */
      const checkKey = async (
        guard: ActionGuard,
        tabId: number,
        key: string,
        modifiers: Array<'ctrl' | 'alt' | 'shift' | 'meta'> = []
      ): Promise<void> => {
        if (!guard.active || !isActivationKey(key)) return;
        const withModifier = modifiers.includes('ctrl') || modifiers.includes('meta');
        const blocked = await judgeKey(tabId, key, withModifier, approved);
        if (!blocked) return;
        await guard.ask(blocked, `Press ${key.trim() || 'Space'} and trigger`, key);
        const now = await inspectKey(tabId, key, withModifier);
        if (now.fingerprint !== blocked.target.fingerprint) {
          throw new ActionRefused('TARGET_CHANGED', TARGET_CHANGED);
        }
      };
      /** Typing is judged by the focused field. */
      const checkTyping = async (guard: ActionGuard, tabId: number, labels: string[] = []): Promise<void> => {
        if (!guard.active) return;
        const blocked = await judgeTyping(tabId, labels.filter(Boolean), approved);
        if (!blocked) return;
        await guard.ask(blocked, 'Type into');
        const now = await inspectFocus(tabId);
        if (now.fingerprint !== blocked.target.fingerprint) {
          throw new ActionRefused('TARGET_CHANGED', TARGET_CHANGED);
        }
      };
      const pressKey: (...p: Parameters<typeof checkKey>) => Promise<void> = async (
        guard,
        tabId,
        key,
        modifiers = []
      ) => {
        if (isTypedCharacter(key)) await checkTyping(guard, tabId);
        await checkKey(guard, tabId, key, modifiers);
        await cdpPressKey(tabId, key, modifiers, assertRunning);
      };

      const typeText = async (
        guard: ActionGuard,
        tabId: number,
        opts: {
          text: string;
          clearFirst?: boolean;
          charByChar?: boolean;
          pressEnter?: boolean;
          pressTab?: boolean;
          labels?: string[];
        }
      ): Promise<void> => {
        await checkTyping(guard, tabId, opts.labels);
        // Character by character, a line break becomes Enter: ask before starting to type.
        if (opts.charByChar && opts.text.includes('\n')) await checkKey(guard, tabId, 'Enter');
        const total = [...opts.text].length;
        let typed = 0;
        let cleared = false;
        try {
          if (opts.clearFirst) {
            await cdpSelectAllAndDelete(tabId, assertRunning);
            cleared = true;
          }
          if (total > 0 && opts.charByChar) {
            let started = 0;
            await cdpTypeCharByChar(tabId, opts.text, async (key) => {
              typed = started;
              await checkKey(guard, tabId, key);
              assertRunning();
              started += 1;
            });
          } else if (total > 0) {
            assertRunning();
            await cdpInsertText(tabId, opts.text);
          }
          typed = total;
          if (opts.pressEnter) await pressKey(guard, tabId, 'Enter');
          if (opts.pressTab) await cdpPressKey(tabId, 'Tab', [], assertRunning);
        } catch (err) {
          const refusal = stopped() ? new ActionRefused('STOPPED', STOPPED) : err;
          if (!(refusal instanceof ActionRefused) || !(typed || cleared)) throw refusal;
          const done = typed
            ? `${typed} of ${total} character(s) had already been typed.`
            : 'The field had already been cleared.';
          throw new ActionRefused(refusal.code, `${refusal.message} ${done}`);
        }
      };

      let result: ToolResult;

      switch (tool) {
        case 'chrome_group_status': {
          const status = await getGroupStatus(settings);
          const emptyHint =
            status.tabs.length === 0
              ? ' Tabs outside the Levitate group are isolated; drag a tab into the "Levitate" group in Chrome or click the Levitate extension icon on it to adopt.'
              : '';
          result = {
            ok: true,
            summary: `Levitate group (${status.groupTitle}) has ${status.tabs.length}/${settings.maxGroupTabs} tab(s); safetyMode=${status.safetyMode}.${emptyHint}`,
            data: emptyHint
              ? { ...status, hint: emptyHint.trim() }
              : status,
          };
          break;
        }

        case 'chrome_list_group_tabs': {
          const tabs = await listGroupTabs();
          result = {
            ok: true,
            summary: `Found ${tabs.length}/${settings.maxGroupTabs} tab(s) in the Levitate Tab Group.`,
            data: { tabs, maxGroupTabs: settings.maxGroupTabs },
          };
          break;
        }

        case 'chrome_open_tab': {
          const parsedOpen = TOOL_SCHEMAS.chrome_open_tab.parse(args);
          const rawUrl = parsedOpen.url?.trim() || undefined;
          let validatedUrl: string | undefined;
          if (rawUrl) {
            const urlCheck = validateNavigationUrl(rawUrl, settings.blockedDomains);
            if (!urlCheck.allowed || !urlCheck.normalizedUrl) {
              throw new Error(urlCheck.reason || 'Blocked URL');
            }
            validatedUrl = urlCheck.normalizedUrl;
          }
          const denial = await requireApproval({
            summary: validatedUrl
              ? `Open tab in Levitate group: ${validatedUrl}`
              : 'Open blank tab in Levitate group',
            context: { nextOrigin: getOriginSafe(validatedUrl) },
          });
          if (denial) return denial;

          const navStartedAt = Date.now();
          const runAfterQuery = async (targetTabId: number, loadedUrl: string) =>
            this.queryAfterNavigation(
              scopeKey,
              targetTabId,
              loadedUrl,
              parsedOpen.returnStateAfter,
              parsedOpen.afterStateSelector,
              parsedOpen.waitUntil,
              navStartedAt
            );

          /** `active: true` shows the tab in the window, unless the person is using that window. */
          const showIfAsked = async (openedTabId: number): Promise<boolean> => {
            const outcome = parsedOpen.active
              ? await showTab(openedTabId, { force: false }).catch(() => null)
              : null;
            if (outcome === 'person_tab') {
              call.summary.push('It stayed in the background because the person is using that window; every tool works there.');
            }
            return (await chrome.tabs.get(openedTabId)).active;
          };

          const existingTabs = await listGroupTabs();
          const targetDedup = this.normalizeUrlForDedup(validatedUrl);
          if (targetDedup) {
            const dup = existingTabs.find(
              (t) => this.normalizeUrlForDedup(t.url) === targetDedup
            );
            if (dup) {
              await useTab(dup.tabId);
              const active = await showIfAsked(dup.tabId);
              this.trackTurnTab(scopeKey, dup.tabId, false);
              this.touchTab(dup.tabId);
              const afterQuery = await runAfterQuery(dup.tabId, dup.url);
              result = {
                ok: true,
                summary: `Reused existing tab ${dup.tabId} already open at ${fromPage(dup.url)} (${existingTabs.length}/${settings.maxGroupTabs}).`,
                data: {
                  ...dup,
                  active,
                  reused: 'duplicate_url',
                  ...(afterQuery ? { afterState: afterQuery.payload } : {}),
                },
                telemetry: afterQuery?.telemetry,
              };
              break;
            }

            const blankTab = existingTabs.find((t) => this.isBlankTabUrl(t.url));
            if (blankTab) {
              const navStart = Date.now();
              await useTab(blankTab.tabId);
              const active = await showIfAsked(blankTab.tabId);
              const loaded = await waitForTabNavigation(
                blankTab.tabId,
                parsedOpen.waitUntil,
                async () => {
                  await chrome.tabs.update(blankTab.tabId, { url: validatedUrl });
                }
              );
              const navMs = Date.now() - navStart;
              const finalUrl = loaded.url || validatedUrl!;
              const finalTitle = loaded.title || 'Untitled';
              this.forgetTabState(blankTab.tabId);
              this.trackTurnTab(scopeKey, blankTab.tabId, false);
              this.touchTab(blankTab.tabId);
              const afterQuery = await runAfterQuery(blankTab.tabId, finalUrl);
              result = {
                ok: true,
                summary: `Reused blank tab ${blankTab.tabId} inside Levitate group (${fromPage(finalUrl)}).`,
                data: {
                  tabId: blankTab.tabId,
                  url: finalUrl,
                  title: finalTitle,
                  active,
                  windowId: blankTab.windowId,
                  reused: 'blank_tab',
                  ...(afterQuery ? { afterState: afterQuery.payload } : {}),
                },
                telemetry: {
                  navMs,
                  ...(afterQuery?.telemetry || {}),
                },
              };
              break;
            }
          }

          if (existingTabs.length >= settings.maxGroupTabs) {
            // The tab in use in this conversation may be in the background: it is not recycled.
            const inUse = this.currentTabByScope.get(scopeKey);
            const recyclable = existingTabs
              .filter((t) => this.toolOpenedTabs.has(t.tabId) && !t.active && t.tabId !== inUse)
              .sort(
                (a, b) =>
                  (this.tabLastUsedAt.get(a.tabId) ?? 0) -
                  (this.tabLastUsedAt.get(b.tabId) ?? 0)
              );

            if (!parsedOpen.reuseIfAtLimit || recyclable.length === 0) {
              result = {
                ok: false,
                error: 'TAB_LIMIT_REACHED',
                summary: `Tab limit reached (${existingTabs.length}/${settings.maxGroupTabs} tabs in Levitate group). Reuse an existing tab with chrome_navigate({ tabId, url }) or close unused tabs first with chrome_close_tab({ tabIds: [...] }).`,
                data: {
                  currentCount: existingTabs.length,
                  maxGroupTabs: settings.maxGroupTabs,
                  tabs: existingTabs.map((t) => ({
                    tabId: t.tabId,
                    title: t.title,
                    url: t.url,
                    active: t.active,
                  })),
                },
              };
              break;
            }

            let remainingCount = existingTabs.length;
            while (remainingCount > settings.maxGroupTabs && recyclable.length > 1) {
              const surplus = recyclable.shift()!;
              this.cancelIdleHide(surplus.tabId);
              this.activeOverlayTabs.delete(surplus.tabId);
              this.forgetTabState(surplus.tabId);
              this.toolOpenedTabs.delete(surplus.tabId);
              this.tabLastUsedAt.delete(surplus.tabId);
              await detachDebuggerFromTab(surplus.tabId);
              await chrome.tabs.remove(surplus.tabId).catch(() => {});
              remainingCount -= 1;
            }

            let recycleTab = recyclable.shift()!;
            while (recyclable.length > 0 && (await this.wouldInterrupt(recycleTab.tabId))) {
              recycleTab = recyclable.shift()!;
            }
            if (await this.wouldInterrupt(recycleTab.tabId)) {
              throw new ActionRefused('UNSAVED_CHANGES', UNSAVED_CHANGES(`Tab limit reached, and tab ${recycleTab.tabId}`));
            }
            const destUrl = validatedUrl || 'about:blank';
            const navStart = Date.now();
            await useTab(recycleTab.tabId);
            const active = await showIfAsked(recycleTab.tabId);
            const loaded = validatedUrl
              ? await waitForTabNavigation(
                  recycleTab.tabId,
                  parsedOpen.waitUntil,
                  async () => {
                    await chrome.tabs.update(recycleTab.tabId, { url: destUrl });
                  }
                )
              : await chrome.tabs.update(recycleTab.tabId, { url: destUrl });
            const navMs = Date.now() - navStart;
            const finalUrl = loaded?.url || destUrl;
            const finalTitle = loaded?.title || 'Untitled';
            this.forgetTabState(recycleTab.tabId);
            this.trackTurnTab(scopeKey, recycleTab.tabId, false);
            this.touchTab(recycleTab.tabId);
            const afterQuery = await runAfterQuery(recycleTab.tabId, finalUrl);
            result = {
              ok: true,
              summary: `Recycled LRU helper tab ${recycleTab.tabId} (group limit ${Math.min(remainingCount, settings.maxGroupTabs)}/${settings.maxGroupTabs}) -> ${fromPage(finalUrl)}.`,
              data: {
                tabId: recycleTab.tabId,
                url: finalUrl,
                title: finalTitle,
                active,
                windowId: recycleTab.windowId,
                reused: 'lru_limit_recycle',
                ...(afterQuery ? { afterState: afterQuery.payload } : {}),
              },
              telemetry: {
                navMs,
                ...(afterQuery?.telemetry || {}),
              },
            };
            break;
          }

          const navStart = Date.now();
          const opened = await openTabInGroup(validatedUrl, false, settings);
          this.toolOpenedTabs.add(opened.tabId);
          this.touchTab(opened.tabId);
          this.trackTurnTab(scopeKey, opened.tabId, true);
          await useTab(opened.tabId);
          const active = await showIfAsked(opened.tabId);
          const tab = validatedUrl
            ? await waitForTabNavigation(opened.tabId, parsedOpen.waitUntil)
            : null;
          const navMs = Date.now() - navStart;
          const finalUrl = tab?.url || opened.url || 'about:blank';
          const finalTitle = tab?.title || opened.title || 'Untitled';
          const afterQuery = await runAfterQuery(opened.tabId, finalUrl);

          result = {
            ok: true,
            summary: `Opened tab ${opened.tabId} inside Levitate group (${existingTabs.length + 1}/${settings.maxGroupTabs}: ${fromPage(finalUrl)}).`,
            data: {
              ...opened,
              url: finalUrl,
              title: finalTitle,
              active,
              ...(afterQuery ? { afterState: afterQuery.payload } : {}),
            },
            telemetry: {
              navMs,
              ...(afterQuery?.telemetry || {}),
            },
          };
          break;
        }

        case 'chrome_select_tab': {
          const { tabId, focusWindow } = TOOL_SCHEMAS.chrome_select_tab.parse(args);
          const tab = await assertTabInManagedGroup(tabId);
          const denial = await requireApproval({
            summary: `${focusWindow ? 'Show' : 'Select'} tab ${tabId}: ${tab.title || tab.url}`,
            tabId,
            tabUrl: tab.url,
            tabTitle: tab.title,
          });
          if (denial) return denial;

          this.setCurrentTab(scopeKey, tabId);
          if (focusWindow || settings.followActiveTab) {
            await showTab(tabId, { force: true, focusWindow });
          }
          this.touchTab(tabId);
          result = {
            ok: true,
            summary: focusWindow
              ? `Showing tab ${tabId} to the person (${fromPage(tab.title || tab.url)}).`
              : `Tab ${tabId} is now the default target (${fromPage(tab.title || tab.url)}).`,
            data: { tabId, title: tab.title, url: tab.url },
          };
          break;
        }

        case 'chrome_close_tab': {
          const parsedClose = TOOL_SCHEMAS.chrome_close_tab.parse(args);
          const targetIds = Array.from(
            new Set([
              ...(typeof parsedClose.tabId === 'number' ? [parsedClose.tabId] : []),
              ...(parsedClose.tabIds ?? []),
            ])
          );
          const tabsInfo = await Promise.all(targetIds.map((id) => assertTabMembership(id)));
          const denial = await requireApproval({
            summary:
              targetIds.length === 1
                ? `Close tab ${targetIds[0]}: ${tabsInfo[0]?.title || tabsInfo[0]?.url}`
                : `Close ${targetIds.length} tabs in Levitate group [${targetIds.join(', ')}]`,
            tabId: targetIds[0],
            tabUrl: tabsInfo[0]?.url,
            tabTitle: tabsInfo[0]?.title,
            allowBlockedDomain: true,
          });
          if (denial) return denial;
          // The other tabs in the list must also still be in the group and on the same site.
          if (asks > 0) {
            for (const info of tabsInfo) {
              const now = await assertTabMembership(info.id!);
              if (getOriginSafe(now.url) !== getOriginSafe(info.url)) {
                throw new ActionRefused('ORIGIN_CHANGED', `ORIGIN_CHANGED: tab ${info.id} moved to another site while waiting for approval, so no tab was closed.`);
              }
            }
          }

          const closedIds: number[] = [];
          const keptIds: number[] = [];
          for (const id of targetIds) {
            if (await this.wouldInterrupt(id)) {
              keptIds.push(id);
              continue;
            }
            this.cancelIdleHide(id);
            this.activeOverlayTabs.delete(id);
            this.forgetTabState(id);
            this.toolOpenedTabs.delete(id);
            this.tabLastUsedAt.delete(id);
            await detachDebuggerFromTab(id);
            await chrome.tabs.remove(id);
            closedIds.push(id);
          }
          const kept = keptIds.length > 0 ? UNSAVED_CHANGES(`Tab ${keptIds.join(', ')}`) : '';
          if (closedIds.length === 0) throw new ActionRefused('UNSAVED_CHANGES', kept);
          result = {
            ok: true,
            summary: [
              closedIds.length === 1
                ? `Closed tab ${closedIds[0]}.`
                : `Closed ${closedIds.length} tab(s): ${closedIds.join(', ')}.`,
              ...(kept ? [kept] : []),
            ].join(' '),
            data:
              closedIds.length === 1
                ? { closedTabId: closedIds[0] }
                : { closedTabIds: closedIds },
          };
          break;
        }

        case 'chrome_navigate': {
          const parsedNav = TOOL_SCHEMAS.chrome_navigate.parse(args);
          const urlCheck = validateNavigationUrl(parsedNav.url, settings.blockedDomains);
          if (!urlCheck.allowed || !urlCheck.normalizedUrl) {
            throw new Error(urlCheck.reason || 'Blocked URL');
          }

          const navStart = Date.now();
          if (parsedNav.tabId === undefined && (await listGroupTabs()).length === 0) {
            const denial = await requireApproval({
              summary: `Open Levitate tab at ${urlCheck.normalizedUrl}`,
              context: { nextOrigin: getOriginSafe(urlCheck.normalizedUrl) },
            });
            if (denial) return denial;

            const opened = await openTabInGroup(urlCheck.normalizedUrl, false, settings);
            this.toolOpenedTabs.add(opened.tabId);
            this.touchTab(opened.tabId);
            this.trackTurnTab(scopeKey, opened.tabId, true);
            await useTab(opened.tabId);
            const loaded = await waitForTabNavigation(opened.tabId, parsedNav.waitUntil);
            const navMs = Date.now() - navStart;
            const finalUrl = loaded.url || urlCheck.normalizedUrl;

            const afterQuery = await this.queryAfterNavigation(
              scopeKey,
              opened.tabId,
              finalUrl,
              parsedNav.returnStateAfter,
              parsedNav.afterStateSelector,
              parsedNav.waitUntil,
              navStart
            );

            result = {
              ok: true,
              summary: `Opened and navigated tab ${opened.tabId} to ${fromPage(`${finalUrl} (${loaded.title || 'Untitled'})`)}.`,
              data: {
                tabId: opened.tabId,
                url: loaded.url,
                title: loaded.title,
                ...(afterQuery ? { afterState: afterQuery.payload } : {}),
              },
              telemetry: {
                navMs,
                ...(afterQuery?.telemetry || {}),
              },
            };
            break;
          }

          const tabId = await targetTab(parsedNav.tabId, { allowBlockedDomain: true });
          const currentTab = await assertTabMembership(tabId);

          const denial = await requireApproval({
            summary: `Navigate tab ${tabId} to ${urlCheck.normalizedUrl}`,
            allowBlockedDomain: true,
            tabId,
            tabUrl: currentTab.url,
            tabTitle: currentTab.title,
            context: {
              currentOrigin: getOriginSafe(currentTab.url),
              nextOrigin: getOriginSafe(urlCheck.normalizedUrl),
            },
          });
          if (denial) return denial;

          if (await this.wouldInterrupt(tabId)) {
            throw new ActionRefused('UNSAVED_CHANGES', UNSAVED_CHANGES(`Tab ${tabId}`));
          }
          overlayTabId = tabId;
          this.cancelIdleHide(tabId);
          await showOverlay(tabId);
          const loaded = await waitForTabNavigation(
            tabId,
            parsedNav.waitUntil,
            async () => {
              await chrome.tabs.update(tabId, { url: urlCheck.normalizedUrl });
            }
          );
          await useTab(tabId);
          const navMs = Date.now() - navStart;
          const finalUrl = loaded.url || urlCheck.normalizedUrl;

          const afterQuery = await this.queryAfterNavigation(
            scopeKey,
            tabId,
            finalUrl,
            parsedNav.returnStateAfter,
            parsedNav.afterStateSelector,
            parsedNav.waitUntil,
            navStart
          );

          result = {
            ok: true,
            summary: `Navigated tab ${tabId} to ${fromPage(`${finalUrl} (${loaded.title || 'Untitled'})`)}.`,
            data: {
              tabId,
              url: loaded.url,
              title: loaded.title,
              ...(afterQuery ? { afterState: afterQuery.payload } : {}),
            },
            telemetry: {
              navMs,
              ...(afterQuery?.telemetry || {}),
            },
          };
          break;
        }

        case 'chrome_snapshot': {
          const tabId = await targetTab(
            typeof args.tabId === 'number' ? args.tabId : undefined
          );
          overlayTabId = tabId;
          this.cancelIdleHide(tabId);
          await showOverlay(tabId);
          const maxElements = typeof args.maxElements === 'number' ? args.maxElements : 120;
          const includeText = args.includeText !== false;
          const scopeSelector =
            typeof args.selector === 'string' && args.selector.trim()
              ? args.selector.trim()
              : undefined;
          const viewportOnly = Boolean(args.viewportOnly);
          const domStart = Date.now();
          const snap = await takeSnapshot(
            tabId,
            maxElements,
            includeText,
            scopeSelector,
            viewportOnly
          );
          const domMs = Date.now() - domStart;
          const elementLines = snap.elements.map((el) => {
            const typePart = el.type ? `[type="${el.type}"]` : '';
            const valPart = el.valuePreview ? ` val=${JSON.stringify(el.valuePreview)}` : '';
            const lblPart = el.label ? ` ${JSON.stringify(el.label)}` : '';
            return `[${el.ref}] ${el.tag}${typePart}${lblPart}${valPart} (x=${el.x}, y=${el.y})`;
          });
          result = {
            ok: true,
            summary: `Snapshot of tab ${tabId}: ${snap.elements.length} interactive element(s).`,
            data: new PageText(
              snap.url,
              snap.title,
              [
                ...(snap.structureHint ? [`Structure Hint: ${snap.structureHint}`] : []),
                'Interactive Elements:',
                ...(elementLines.length > 0 ? elementLines : ['(none detected)']),
                ...(snap.excerpt ? ['', snap.excerpt] : []),
              ].join('\n')
            ),
            telemetry: { domMs },
          };
          break;
        }

        case 'chrome_read_page': {
          const tabId = await targetTab(
            typeof args.tabId === 'number' ? args.tabId : undefined
          );
          overlayTabId = tabId;
          this.cancelIdleHide(tabId);
          await showOverlay(tabId);
          const parsedRead = TOOL_SCHEMAS.chrome_read_page.parse(args);
          const domStart = Date.now();
          const page = await readPageText(tabId, {
            maxChars: parsedRead.maxChars,
            selector: parsedRead.selector,
            filterText: parsedRead.filterText,
            offset: parsedRead.offset,
          });
          const domMs = Date.now() - domStart;
          const rangeEnd = page.offset + page.returnedChars;
          result = {
            ok: true,
            summary: `Extracted readable text from tab ${tabId} [chars ${page.offset}..${rangeEnd} of ${page.totalChars} | truncated=${page.truncated}${page.truncated ? ` | nextOffset=${page.nextOffset} | Tip: narrow with selector/filterText or paginate with offset=${page.nextOffset}` : ''}].`,
            data: page.content,
            telemetry: { domMs },
          };
          break;
        }

        case 'chrome_dom_query': {
          const parsedQuery = TOOL_SCHEMAS.chrome_dom_query.parse(args);
          const tabId = await targetTab(parsedQuery.tabId);
          overlayTabId = tabId;
          this.cancelIdleHide(tabId);
          await showOverlay(tabId);
          if (parsedQuery.mode === 'ax_tree') {
            const axRes = await cdpGetCompactAxTree(tabId, {
              containsText: parsedQuery.containsText,
              excludeText: parsedQuery.excludeText,
              includeRefs: parsedQuery.includeRefs,
              limit: parsedQuery.limit,
              offset: parsedQuery.offset,
              maxItemChars: parsedQuery.maxItemChars,
            });
            result = {
              ok: true,
              summary: `CDP Accessibility Tree on tab ${tabId}: scanned ${axRes.totalScanned} AX nodes, matched ${axRes.totalMatched}, returned ${axRes.returned}${axRes.hasMore ? ` (more available at offset=${axRes.nextOffset})` : ''}.`,
              data: axRes.payload,
              telemetry: {
                cdpMs: axRes.cdpMs,
                axNodes: axRes.axNodes,
              },
            };
            break;
          }
          const queryRes = await this.query(tabId, {
            mode: parsedQuery.mode,
            selector: parsedQuery.selector,
            containsText: parsedQuery.containsText,
            excludeText: parsedQuery.excludeText,
            fields: parsedQuery.fields,
            includeRefs: parsedQuery.includeRefs,
            limit: parsedQuery.limit,
            offset: parsedQuery.offset,
            maxItemChars: parsedQuery.maxItemChars,
          });
          if (queryRes.modeUsed === 'page_state') {
            this.recordPageState(scopeKey, tabId, queryRes.url, queryRes.title, queryRes.payload);
          }
          result = {
            ok: true,
            summary: `DOM query (${queryRes.modeUsed}) on tab ${tabId}: scanned ${queryRes.totalScanned}, matched ${queryRes.totalMatched}, returned ${queryRes.returned}${queryRes.hasMore ? ` (more available at offset=${queryRes.nextOffset})` : ''}.`,
            data: queryRes.payload,
            telemetry: queryRes.telemetry,
          };
          break;
        }

        case 'chrome_dom_action': {
          const parsedAction = TOOL_SCHEMAS.chrome_dom_action.parse(args);
          const tabId = await targetTab(parsedAction.tabId);
          const tab = await assertTabInManagedGroup(tabId);
          const guard = guardFor(tabId);
          // Pre-check: gathers into a single request what the batch already shows is sensitive. What
          // actually decides is the guard, step by step, at the instant of each action.
          const inspectStart = Date.now();
          const inspected = guard.active
            ? await inspectDomActionTargets(tabId, parsedAction.actions)
            : [];
          const inspectMs = guard.active ? Date.now() - inspectStart : 0;

          const describeStep = (step: (typeof parsedAction.actions)[number], idx: number) =>
            `${step.action} "${
              inspected[idx]?.label ||
              (step.ref && lookupAxBackendRef(tabId, step.ref)?.name) ||
              step.textMatch ||
              step.selector ||
              step.ref ||
              (step.key && keyName(step.key)) ||
              (step.x !== undefined ? `(${step.x}, ${step.y})` : 'focused element')
            }"`;
          const sensitiveSteps: Array<ApprovalStepInput & { description: string; target: TargetInfo; context: SensitivityContext }> = [];
          parsedAction.actions.forEach((step, idx) => {
            const target = inspected[idx]?.target;
            if (!target) return;
            if (target.secret) this.secrets.add(step.value);
            const intent = intentOf(step.action, target);
            if (intent === 'key' || !needsApproval(intent, target, [])) return;
            const said = describeStep(step, idx);
            sensitiveSteps.push({
              description: `${said}${triggerNote(target, said)}${whereNote(target, fromPage)}`,
              target,
              action: step.action,
              key: step.key,
              context: sensitivityContext(intent, target),
            });
          });

          const total = parsedAction.actions.length;
          // The person needs to see everything they are approving: all the sensitive steps come.
          const shown =
            sensitiveSteps.length > 0
              ? sensitiveSteps.map((s) => s.description)
              : parsedAction.actions.slice(0, 2).map(describeStep);
          const hidden = total - shown.length;
          const noneRan = `0 of ${total} step(s) had run.`;
          const asksBefore = asks;
          const denial = await requireApproval({
            summary: `DOM batch (${total} step(s)): ${shown.join(', ')}${hidden > 0 ? ` +${hidden} more` : ''}`,
            tabId,
            tabUrl: tab.url,
            tabTitle: tab.title,
            context: sensitiveSteps[0]?.context ?? { actionKind: 'other' },
            // All the sensitive steps come; with none ("always ask"), the first ones.
            steps: sensitiveSteps.length > 0
              ? sensitiveSteps
              : parsedAction.actions.slice(0, 3).map((step, idx) => ({
                  action: step.action,
                  key: step.key,
                  context: inspected[idx]?.target
                    ? sensitivityContext(intentOf(step.action, inspected[idx]!.target!), inspected[idx]!.target!)
                    : { targetLabel: step.textMatch },
                })),
            hidden: total - (sensitiveSteps.length > 0 ? sensitiveSteps.length : Math.min(3, total)),
          }).catch((err: unknown) => {
            throw err instanceof ActionRefused ? new ActionRefused(err.code, `${err.message} ${noneRan}`) : err;
          });
          if (denial) return { ...denial, summary: `${denial.summary} ${noneRan}` };
          approved.push(...sensitiveSteps.map((s) => s.target.fingerprint));
          if (asks > asksBefore && approved.length > 0) await settleApproved(tabId, approved);

          overlayTabId = tabId;
          this.cancelIdleHide(tabId);
          await showOverlay(tabId);
          endDownloadAction = beginDownloadAction(tabId, tab.url);
          const batchStart = Date.now();
          const batchResult = await executeDomActionBatch(
            tabId,
            parsedAction.actions,
            parsedAction.stopOnError,
            (cx, cy, button, clickCount, known) =>
              guardedClick(guard, tabId, cx, cy, button, clickCount, known),
            async (rx, ry, space) => this.resolveViewportCoords(tabId, rx, ry, space),
            {
              fastMode: source === 'mcp',
              guard,
              isStopped: stopped,
              onStep: (index, results) => call.step.part(index, results, parsedAction.actions),
              cdpTypeFn: (typeOpts) => typeText(guard, tabId, typeOpts),
              cdpPressKeyFn: (key, modifiers) => pressKey(guard, tabId, key, modifiers),
              resolveAxRefFn: (ref) => lookupAxBackendRef(tabId, ref),
              cdpScrollAndQuadBackendNodeFn: (backendNodeId) =>
                cdpResolveAndScrollBackendNode(tabId, backendNodeId),
              cdpFocusBackendNodeFn: (backendNodeId) => cdpFocusBackendNode(tabId, backendNodeId),
              findHiddenOptionFn: (wanted, optionIndex) => cdpFindHiddenOption(tabId, wanted, optionIndex),
            }
          );
          const batchDomMs = Math.max(0, Date.now() - batchStart - (batchResult.cdpMs ?? 0));
          call.step.results(batchResult.steps, parsedAction.actions);

          const lastStepWasWait =
            parsedAction.actions[parsedAction.actions.length - 1]?.action === 'wait';
          const effectiveSettleMs =
            parsedAction.settleMs ??
            (lastStepWasWait
              ? 0
              : source === 'mcp'
                ? parsedAction.returnStateAfter === 'none'
                  ? 25
                  : 70
                : parsedAction.returnStateAfter === 'none'
                  ? 60
                  : 120);
          if (effectiveSettleMs > 0 && !stopped()) {
            await new Promise((r) => setTimeout(r, effectiveSettleMs));
          }

          const batchOk = parsedAction.stopOnError ? batchResult.allOk : !batchResult.refused;
          // A batch that stopped midway: the table or button that would come next does not help fix it. The
          // page state goes, as with "none".
          const aimed = parsedAction.returnStateAfter === 'tables' || parsedAction.returnStateAfter === 'find';
          const postState = await this.postActionStateOrRefusal(
            scopeKey,
            tabId,
            stopped() || (aimed && !batchOk) ? 'none' : parsedAction.returnStateAfter,
            parsedAction.afterStateSelector,
            parsedAction.afterStateMaxChars,
            parsedAction.afterStateContainsText
          );
          let afterState = postState.afterState;
          const afterText = postState.afterText;
          const diffMode = postState.diffMode;
          const diffSavedLines = postState.diffSavedLines;

          if (!batchResult.allOk && !stopped() && afterState === undefined && afterText === undefined) {
            afterState = await this.compactStateForError(scopeKey, tabId).catch(() => undefined);
          }

          const recentDownloads = getRecentDownloadsSince(batchStart);
          const succeeded = batchResult.steps.filter((s) => s.ok).length;
          const firstErr = batchResult.steps.find((s) => !s.ok)?.error;
          const dlNote =
            recentDownloads.length > 0
              ? ` Downloads: ${recentDownloads.map((d) => `${fromPage(d.filename)} (${d.state})`).join(', ')}.`
              : '';

          result = {
            ok: batchOk,
            summary: batchResult.allOk
              ? `Executed ${succeeded}/${parsedAction.actions.length} DOM action(s) on tab ${tabId}.${dlNote}${postState.refusal ? ` ${postState.refusal}` : ''}`
              : batchResult.refused
                ? `DOM batch interrupted: ${succeeded} of ${total} step(s) had completed. ${batchResult.steps.at(-1)?.error}${dlNote}`
                : `DOM batch completed ${succeeded}/${total} step(s) with errors${firstErr ? `: ${firstErr}` : ''}.${dlNote}`,
            data: {
              tabId,
              steps: batchResult.steps,
              ...(afterState ? { afterState } : {}),
              ...(afterText ? { afterText } : {}),
              ...(recentDownloads.length > 0 ? { downloads: recentDownloads } : {}),
            },
            error: batchOk ? undefined : batchResult.refused || firstErr || 'DOM_ACTION_FAILED',
            telemetry: {
              domMs: inspectMs + batchDomMs + postState.domMs,
              ...(batchResult.cdpMs || postState.cdpMs
                ? { cdpMs: (batchResult.cdpMs ?? 0) + (postState.cdpMs ?? 0) }
                : {}),
              ...(postState.axNodes !== undefined ? { axNodes: postState.axNodes } : {}),
              ...(postState.scannedNodes !== undefined
                ? { scannedNodes: postState.scannedNodes }
                : {}),
              ...(postState.shadowRoots !== undefined
                ? { shadowRoots: postState.shadowRoots }
                : {}),
              ...(diffMode ? { diffMode } : {}),
              ...(diffSavedLines !== undefined ? { diffSavedLines } : {}),
              ...(batchResult.waitedMs !== undefined ? { waitedMs: batchResult.waitedMs } : {}),
              ...(batchResult.waitEarlyCount !== undefined
                ? { waitEarlyCount: batchResult.waitEarlyCount }
                : {}),
              ...(batchResult.waitTimeoutCount !== undefined
                ? { waitTimeoutCount: batchResult.waitTimeoutCount }
                : {}),
              ...(batchResult.lastWaitReason ? { waitReason: batchResult.lastWaitReason } : {}),
              ...(batchResult.autoMaskFallbacks
                ? { autoMaskFallbacks: batchResult.autoMaskFallbacks }
                : {}),
              ...(batchResult.backendFastPath
                ? { backendFastPath: batchResult.backendFastPath }
                : {}),
            },
          };
          break;
        }

        case 'chrome_upload_file': {
          const parsedUpload = TOOL_SCHEMAS.chrome_upload_file.parse(args);
          const tabId = await targetTab(parsedUpload.tabId);
          const tab = await assertTabInManagedGroup(tabId);
          /** Chrome accepts a file it cannot read, and the site gets it with 0 bytes. */
          const assertNotEmpty = (files: Array<{ name: string; size: number }>): void => {
            const empty = files.find((file) => file.size === 0);
            if (!empty) return;
            throw new Error(
              `"${fromPage(empty.name)}" reached the page with 0 bytes: the file is empty or Chrome could not read it. Copy it to a short local path, check its size and upload it again.`
            );
          };

          if (parsedUpload.items && parsedUpload.items.length > 0) {
            const batchItems = parsedUpload.items;
            const allFileNames = batchItems.flatMap((it) =>
              it.paths.map((p) => p.replace(/\\/g, '/').split('/').pop() || p)
            );
            const denial = await requireApproval({
              summary: `Batch upload ${allFileNames.length} file(s) across ${batchItems.length} slot(s) on ${tab.url}`,
              tabId,
              tabUrl: tab.url,
              tabTitle: tab.title,
              context: {
                targetLabel: `${batchItems.length} file input(s)`,
                fileNames: allFileNames,
              },
            });
            if (denial) return denial;

            overlayTabId = tabId;
            this.cancelIdleHide(tabId);
            await showOverlay(tabId);

            const itemResults: Array<{
              index: number;
              ok: boolean;
              label?: string;
              requestedFiles: string[];
              files: Array<{ name: string; size: number; type: string }>;
              error?: string;
            }> = [];

            const stopUploads = (): never => {
              const done = itemResults.filter((r) => r.ok).length;
              throw new ActionRefused(
                'STOPPED',
                `${STOPPED} ${done} of ${batchItems.length} upload(s) had completed.`
              );
            };
            for (let idx = 0; idx < batchItems.length; idx += 1) {
              if (stopped()) stopUploads();
              if (idx > 0) {
                // The previous file may have taken the page to another site.
                const now = await assertTabInManagedGroup(tabId);
                if (getOriginSafe(now.pendingUrl || now.url) !== getOriginSafe(tab.url)) {
                  throw new ActionRefused(
                    'ORIGIN_CHANGED',
                    `ORIGIN_CHANGED: tab ${tabId} moved to another site after ${idx} of ${batchItems.length} upload(s); the remaining files were not sent. Read the page and try again.`
                  );
                }
              }
              const item = batchItems[idx]!;
              const fileNames = item.paths.map((p) => p.replace(/\\/g, '/').split('/').pop() || p);
              const target = await resolveUploadTarget(tabId, item);
              if (!target.found || !target.marker) {
                itemResults.push({
                  index: idx,
                  ok: false,
                  label: item.textMatch || item.selector || item.ref,
                  requestedFiles: fileNames,
                  files: [],
                  error: target.error || 'File input target not found.',
                });
                continue;
              }

              let cleanedUp = false;
              const cleanupMarker = async () => {
                if (cleanedUp || !target.marker) return { files: [] };
                cleanedUp = true;
                return await finalizeUploadTarget(tabId, target.marker).catch(() => ({ files: [] }));
              };

              try {
                if (item.paths.length > 1 && !target.multiple) {
                  throw new Error(
                    `Target <input type="file"> ("${fromPage(target.label || 'file input')}") does not support multiple files; pass 1 path.`
                  );
                }
                if (typeof target.x === 'number' && typeof target.y === 'number') {
                  await animateVirtualCursor(tabId, target.x, target.y, 'click');
                }
                await cdpSetFileInputFiles(tabId, target.marker, item.paths, assertRunning);
                await new Promise((r) => setTimeout(r, 80));
                const finalized = await cleanupMarker();
                assertNotEmpty(finalized.files);
                itemResults.push({
                  index: idx,
                  ok: true,
                  label: target.label,
                  requestedFiles: fileNames,
                  files: finalized.files,
                });
              } catch (err) {
                await cleanupMarker();
                if (stopped()) stopUploads();
                itemResults.push({
                  index: idx,
                  ok: false,
                  label: target.label || item.textMatch || item.selector || item.ref,
                  requestedFiles: fileNames,
                  files: [],
                  error: err instanceof Error ? err.message : String(err),
                });
              } finally {
                await cleanupMarker();
              }
            }

            const okCount = itemResults.filter((r) => r.ok).length;
            const allItemsOk = okCount === batchItems.length;
            const firstErr = itemResults.find((r) => !r.ok)?.error;
            const compactUploaded = itemResults.map((r) => ({
              slot: r.label || `#${r.index + 1}`,
              files:
                r.files.length > 0
                  ? r.files.map((f) => `${f.name} (${Math.max(1, Math.round(f.size / 1024))}KB)`)
                  : r.requestedFiles,
            }));
            result = {
              ok: allItemsOk,
              summary: allItemsOk
                ? `Uploaded ${okCount}/${batchItems.length} file slot(s) on tab ${tabId}.`
                : `Batch upload completed ${okCount}/${batchItems.length} slot(s) with errors${firstErr ? `: ${firstErr}` : ''}.`,
              data: allItemsOk
                ? { tabId, uploaded: compactUploaded }
                : { tabId, items: itemResults },
              error: allItemsOk ? undefined : firstErr || 'UPLOAD_BATCH_FAILED',
            };
            break;
          }

          const singlePaths = parsedUpload.paths ?? [];
          let target = await resolveUploadTarget(tabId, parsedUpload);
          if (!target.found || !target.marker) {
            throw new Error(target.error || 'File input target not found.');
          }

          let cleanedUp = false;
          const cleanupMarker = async () => {
            if (cleanedUp || !target.marker) return { files: [] };
            cleanedUp = true;
            return await finalizeUploadTarget(tabId, target.marker).catch(() => ({ files: [] }));
          };

          try {
            if (singlePaths.length > 1 && !target.multiple) {
              throw new Error(
                `Target <input type="file"> ("${fromPage(target.label || 'file input')}") does not support multiple files; pass 1 path.`
              );
            }

            const fileNames = singlePaths.map(
              (p) => p.replace(/\\/g, '/').split('/').pop() || p
            );
            const denial = await requireApproval({
              summary: `Upload ${singlePaths.length} file(s) [${fileNames.join(', ')}] to "${target.label || 'file input'}" on ${tab.url}`,
              tabId,
              tabUrl: tab.url,
              tabTitle: tab.title,
              context: {
                targetLabel: target.label || 'file input',
                fileNames,
              },
            });
            if (denial) {
              await cleanupMarker();
              return denial;
            }
            if (asks > 0) {
              // Is the approved field still the same? Look again and compare the label.
              await cleanupMarker();
              const again = await resolveUploadTarget(tabId, parsedUpload);
              cleanedUp = false;
              const sameField = again.found && again.marker && again.label === target.label;
              target = again;
              if (!sameField) throw new ActionRefused('TARGET_CHANGED', TARGET_CHANGED);
            }

            overlayTabId = tabId;
            this.cancelIdleHide(tabId);
            await showOverlay(tabId);
            if (typeof target.x === 'number' && typeof target.y === 'number') {
              await animateVirtualCursor(tabId, target.x, target.y, 'click');
            }

            await cdpSetFileInputFiles(tabId, target.marker!, singlePaths, assertRunning);
            await new Promise((r) => setTimeout(r, 150));
            const finalized = await cleanupMarker();
            assertNotEmpty(finalized.files);
            // The page may have replaced the file with another, with whatever name it likes.
            const attachedNames = finalized.files.map((f) => fromPage(f.name));
            result = {
              ok: true,
              summary:
                attachedNames.length > 0
                  ? `Attached ${attachedNames.length} file(s) [${attachedNames.join(', ')}] to "${fromPage(target.label)}" on tab ${tabId}.`
                  : `Dispatched ${fileNames.join(', ')} to "${fromPage(target.label)}" on tab ${tabId} (page script handled/cleared input.files).`,
              data: {
                tabId,
                label: target.label,
                requestedFiles: fileNames,
                files: finalized.files,
              },
            };
          } finally {
            await cleanupMarker();
          }
          break;
        }

        case 'chrome_screenshot': {
          const parsedShot = TOOL_SCHEMAS.chrome_screenshot.parse(args);
          const tabId = await targetTab(parsedShot.tabId);
          const tab = await assertTabInManagedGroup(tabId);
          // Hide overlay visually during capture without destroying virtual cursor state
          await setOverlayVisibility(tabId, false);
          let somItems: Awaited<ReturnType<typeof renderSomAnnotations>> = [];
          try {
            if (parsedShot.annotate) {
              somItems = await renderSomAnnotations(tabId);
            }
            const viewport = await getViewportMetrics(tabId);
            const format = parsedShot.format;
            const fullPage = parsedShot.fullPage;
            const willReturnImage =
              typeof parsedShot.returnImage === 'boolean'
                ? parsedShot.returnImage
                : !parsedShot.savePath;
            const effectiveMaxWidth =
              parsedShot.maxWidth ?? (willReturnImage && !fullPage ? 1280 : undefined);

            let clip: { x: number; y: number; width: number; height: number } | undefined;
            if (parsedShot.selector) {
              const rect = await getElementClipRect(tabId, parsedShot.selector);
              if (
                !rect.found ||
                typeof rect.docX !== 'number' ||
                typeof rect.docY !== 'number' ||
                typeof rect.width !== 'number' ||
                typeof rect.height !== 'number'
              ) {
                throw new Error(rect.error || `Selector "${parsedShot.selector}" not found for screenshot.`);
              }
              clip = { x: rect.docX, y: rect.docY, width: rect.width, height: rect.height };
            } else if (parsedShot.region) {
              clip = {
                x: Math.max(0, Math.round((viewport.scrollX ?? 0) + parsedShot.region.x)),
                y: Math.max(0, Math.round((viewport.scrollY ?? 0) + parsedShot.region.y)),
                width: Math.round(parsedShot.region.width),
                height: Math.round(parsedShot.region.height),
              };
            }

            const image = await cdpCaptureScreenshot(tabId, format, fullPage, viewport, {
              maxWidth: effectiveMaxWidth,
              scale: parsedShot.scale,
              clip,
            });
            this.lastScreenshotScaleByTab.set(tabId, image.imageScale);
            const dimsText =
              image.imageWidth > 0 && image.imageHeight > 0
                ? `${image.imageWidth}x${image.imageHeight} (viewport ${viewport.width}x${viewport.height}, scale=${Number(image.imageScale.toFixed(2))})`
                : `${viewport.width}x${viewport.height}`;
            const fallbackNote = image.fallbackViewport
              ? ' [viewport fallback after fullPage timeout]'
              : '';
            const somNote =
              somItems.length > 0 ? ` [Set-of-Marks annotated: ${somItems.length} ref(s)]` : '';
            const somLegend =
              somItems.length > 0
                ? new PageText(
                    tab.url || 'about:blank',
                    tab.title || 'Untitled',
                    [
                      `[SET-OF-MARKS REFS (${somItems.length})]`,
                      ...somItems.map(
                        (it) => `${it.ref} | ${it.role} | ${it.label.replace(/\|/g, '/')} | (${it.x},${it.y})`
                      ),
                    ].join('\n')
                  )
                : undefined;
            result = {
              ok: true,
              summary: `Captured ${format.toUpperCase()} screenshot of tab ${tabId} (${dimsText})${somNote}${fallbackNote}.`,
              data: {
                tabId,
                url: tab.url || 'about:blank',
                title: tab.title || 'Untitled',
                viewport,
                imageWidth: image.imageWidth,
                imageHeight: image.imageHeight,
                imageScale: image.imageScale,
                ...(clip ? { clip } : {}),
                ...(image.fallbackViewport ? { fallbackViewport: true } : {}),
                ...(somLegend ? { somLegend } : {}),
              },
              image: {
                base64: image.base64,
                mimeType: image.mimeType,
              },
              telemetry: {
                ...(image.imageWidth > 0 ? { imageWidth: image.imageWidth } : {}),
                ...(image.imageHeight > 0 ? { imageHeight: image.imageHeight } : {}),
                imageScale: image.imageScale,
                ...(somItems.length > 0 ? { annotatedRefs: somItems.length } : {}),
                ...(image.tabShown ? { backgroundFallback: 'shown' as const } : {}),
              },
            };
          } finally {
            if (parsedShot.annotate) {
              await clearSomAnnotations(tabId).catch(() => {});
            }
            await setOverlayVisibility(tabId, true).catch(() => {});
          }
          break;
        }

        case 'chrome_click': {
          const parsedClick = TOOL_SCHEMAS.chrome_click.parse(args);
          const tabId = await targetTab(parsedClick.tabId);
          const tab = await assertTabInManagedGroup(tabId);
          const guard = guardFor(tabId);
          const { button, clickCount } = parsedClick;
          const byLocator = Boolean(
            parsedClick.ref || parsedClick.selector || parsedClick.textMatch
          );
          let x = 0;
          let y = 0;
          let targetLabel = '';
          let resolveDomMs = 0;
          let hitElement: string | undefined;
          let usedBackendFastPath = false;
          let cdpStart = Date.now();

          // Each approval may take minutes: after it the target is looked for again, and is only clicked if
          // it is still what the person approved (or if it needs no approval).
          for (let first = true, clicked = false; !clicked; first = false) {
            let target: TargetInfo | undefined;
            let knownLabels: string[] = [];
            const clickAxEntry = parsedClick.ref
              ? lookupAxBackendRef(tabId, parsedClick.ref)
              : undefined;
            if (clickAxEntry) {
              const box = await cdpResolveAndScrollBackendNode(tabId, clickAxEntry.backendNodeId);
              if (!box.found || typeof box.x !== 'number' || typeof box.y !== 'number') {
                throw new Error(
                  `Click AX ref "${parsedClick.ref}" (${fromPage(clickAxEntry.name || clickAxEntry.role)}) has no visible layout box.`
                );
              }
              x = box.x;
              y = box.y;
              targetLabel = clickAxEntry.name || clickAxEntry.role || parsedClick.ref!;
              knownLabels = [axClickLabel(clickAxEntry)];
              usedBackendFastPath = true;
              if (guard.active) target = await underPill(tabId, x, y, () => inspectPoint(tabId, x, y));
            } else if (byLocator) {
              const resolveStart = Date.now();
              const resolved = await resolveClickTarget(
                tabId,
                {
                  ref: parsedClick.ref,
                  selector: parsedClick.selector,
                  index: parsedClick.index,
                  textMatch: parsedClick.textMatch,
                },
                guard.active
              );
              resolveDomMs += Date.now() - resolveStart;
              if (
                !resolved.found ||
                typeof resolved.x !== 'number' ||
                typeof resolved.y !== 'number'
              ) {
                throw new Error(
                  resolved.error ||
                    `Click target not found (${parsedClick.ref || parsedClick.selector || parsedClick.textMatch})`
                );
              }
              x = resolved.x;
              y = resolved.y;
              target = resolved.target;
              knownLabels = resolved.label ? [resolved.label] : [];
              targetLabel =
                resolved.label ||
                resolved.tagName ||
                parsedClick.textMatch ||
                parsedClick.selector ||
                parsedClick.ref ||
                'target';
            } else {
              ({ x, y } = await this.resolveViewportCoords(
                tabId,
                Number(parsedClick.x),
                Number(parsedClick.y),
                parsedClick.coordSpace ?? 'css'
              ));
              const point = await underPill(tabId, x, y, () => inspectPointElement(tabId, x, y, guard.active));
              hitElement = point?.hit;
              target = point?.target;
              targetLabel = hitElement
                ? `coordinates (${x}, ${y}) -> ${hitElement}`
                : `coordinates (${x}, ${y})`;
            }
            if (target) target = { ...target, labels: [...knownLabels, ...target.labels] };
            call.step.named(clickAxEntry ? clickAxEntry.name : byLocator ? knownLabels[0] : target?.label, parsedClick);

            const known = target !== undefined && approved.includes(target.fingerprint);
            if (!first && !byLocator && guard.active && !known) {
              throw new ActionRefused('TARGET_CHANGED', TARGET_CHANGED);
            }
            // In confirm_all the person approves what they saw: a different target is another request.
            const changed = target !== undefined && settings.safetyMode === 'confirm_all' && !known;
            if (first || changed || (target && needsApproval('click', target, approved))) {
              if (asks >= MAX_APPROVALS_PER_CALL) {
                throw new ActionRefused('TARGET_CHANGED', TARGET_CHANGED);
              }
              const asksBefore = asks;
              const denial = await requireApproval({
                summary: `Click "${targetLabel}"${triggerNote(target, targetLabel)}${whereNote(target, fromPage)} on ${tab.url}`,
                tabId,
                tabUrl: tab.url,
                tabTitle: tab.title,
                context: target ? sensitivityContext('click', target) : { targetLabel },
              });
              if (denial) return denial;
              if (asks > asksBefore) {
                if (target) approved.push(target.fingerprint);
                continue;
              }
            }

            endDownloadAction ??= beginDownloadAction(tabId, tab.url);
            overlayTabId = tabId;
            this.cancelIdleHide(tabId);
            await showOverlay(tabId);
            const cursorDurationMs = await animateVirtualCursor(tabId, x, y, 'click');
            const movedAt = Date.now();
            await armWindowPrintGuard(tabId, 2000).catch(() => {});
            const remainingLead =
              source === 'mcp' ? 0 : Math.max(0, cursorDurationMs - 20 - (Date.now() - movedAt));
            if (remainingLead > 0) {
              await new Promise((r) => setTimeout(r, remainingLead));
            }
            cdpStart = Date.now();
            clicked = await guardedClick(guard, tabId, x, y, button, clickCount, {
              labels: knownLabels,
              fixedPoint: !byLocator,
            });
          }
          const cdpMs = Date.now() - cdpStart;
          await new Promise((r) => setTimeout(r, source === 'mcp' ? 30 : 80));
          const blockedPrint = await consumeWindowPrintGuard(tabId);
          const clickDownloads = getRecentDownloadsSince(cdpStart);
          const dlClickNote =
            clickDownloads.length > 0
              ? ` Downloads: ${clickDownloads.map((d) => `${fromPage(d.filename)} (${d.state})`).join(', ')}.`
              : '';
          const clickPost = await this.postActionStateOrRefusal(
            scopeKey,
            tabId,
            stopped() ? 'none' : parsedClick.returnStateAfter,
            parsedClick.afterStateSelector
          );
          result = {
            ok: true,
            summary: blockedPrint
              ? `Clicked "${fromPage(targetLabel)}" at (${x}, ${y}) on tab ${tabId} (blocked native window.print() dialog to prevent tab freeze).${dlClickNote}`
              : `Clicked "${fromPage(targetLabel)}" at (${x}, ${y}) on tab ${tabId}.${dlClickNote}${clickPost.refusal ? ` ${clickPost.refusal}` : ''}`,
            data: {
              tabId,
              x,
              y,
              label: targetLabel,
              ...(hitElement ? { hitElement } : {}),
              ...(blockedPrint ? { blockedWindowPrint: true } : {}),
              ...(clickDownloads.length > 0 ? { downloads: clickDownloads } : {}),
              ...(clickPost.afterState ? { afterState: clickPost.afterState } : {}),
              ...(clickPost.afterText ? { afterText: clickPost.afterText } : {}),
            },
            telemetry: {
              ...(resolveDomMs + clickPost.domMs > 0 ? { domMs: resolveDomMs + clickPost.domMs } : {}),
              cdpMs,
              ...(usedBackendFastPath ? { backendFastPath: 1 } : {}),
              ...(clickPost.diffMode ? { diffMode: clickPost.diffMode } : {}),
              ...(clickPost.diffSavedLines !== undefined
                ? { diffSavedLines: clickPost.diffSavedLines }
                : {}),
            },
          };
          break;
        }

        case 'chrome_type': {
          const parsedType = TOOL_SCHEMAS.chrome_type.parse(args);
          const tabId = await targetTab(parsedType.tabId);
          const tab = await assertTabInManagedGroup(tabId);
          const hasLocator = Boolean(
            parsedType.ref || parsedType.selector || parsedType.textMatch
          );
          const text = parsedType.text;

          const guard = guardFor(tabId);
          let targetLabel = '';
          let cursorCoords = null as { x: number; y: number } | null;
          let typeMarker: string | undefined;
          let knownLabels: string[] = [];
          const typeAxEntry = parsedType.ref ? lookupAxBackendRef(tabId, parsedType.ref) : undefined;

          /** Finds the field, focuses it and returns the snapshot of what has focus. */
          const focusTarget = async (): Promise<TargetInfo | undefined> => {
            if (typeAxEntry) {
              targetLabel = typeAxEntry.name || typeAxEntry.role || parsedType.ref!;
              knownLabels = [typeAxEntry.name];
              const box = await cdpResolveAndScrollBackendNode(tabId, typeAxEntry.backendNodeId);
              if (box.found && typeof box.x === 'number' && typeof box.y === 'number') {
                cursorCoords = { x: box.x, y: box.y };
              }
              await cdpFocusBackendNode(tabId, typeAxEntry.backendNodeId);
            } else if (hasLocator) {
              const resolved = await resolveTypeTarget(tabId, {
                ref: parsedType.ref,
                selector: parsedType.selector,
                index: parsedType.index,
                textMatch: parsedType.textMatch,
              });
              if (!resolved.found) {
                throw new Error(resolved.error || 'Target element for chrome_type not found');
              }
              targetLabel = resolved.label || parsedType.textMatch || parsedType.selector || parsedType.ref || 'field';
              knownLabels = resolved.label ? [resolved.label] : [];
              typeMarker = resolved.marker;
              if (typeof resolved.x === 'number' && typeof resolved.y === 'number') {
                cursorCoords = { x: resolved.x, y: resolved.y };
              }
            }
            if (!guard.active) return undefined;
            const focus = await inspectFocus(tabId);
            if (!hasLocator) targetLabel = focus.label || 'focused element';
            return { ...focus, labels: [...knownLabels, ...focus.labels] };
          };
          let target = await focusTarget();
          targetLabel ||= 'focused element';
          call.step.named(typeAxEntry ? typeAxEntry.name : targetLabel, parsedType);

          let markerCleared = false;
          const readAndClearMarker = async (): Promise<string | undefined> => {
            if (!typeMarker || markerCleared) return undefined;
            markerCleared = true;
            return await readTaggedTypeValue(tabId, typeMarker);
          };

          try {
            if (target?.secret) this.secrets.add(text);
            const denial = await requireApproval({
              summary: `Type ${text.length} char(s) into "${targetLabel}"${target?.secret === 'password' ? ' (password field)' : ''}`,
              tabId,
              tabUrl: tab.url,
              tabTitle: tab.title,
              context: target ? sensitivityContext('fill', target) : { targetLabel },
            });
            if (denial) {
              await readAndClearMarker();
              return denial;
            }
            if (asks > 0 && target) {
              // Focus may have left the field while the request was waiting.
              approved.push(target.fingerprint);
              if (hasLocator) target = await focusTarget();
              else target = await inspectFocus(tabId);
              if (target && !approved.includes(target.fingerprint)) {
                throw new ActionRefused('TARGET_CHANGED', TARGET_CHANGED);
              }
            }

            overlayTabId = tabId;
            this.cancelIdleHide(tabId);
            await showOverlay(tabId);
            endDownloadAction = beginDownloadAction(tabId, tab.url);
            if (cursorCoords) {
              const cursorDurationMs = await animateVirtualCursor(
                tabId,
                cursorCoords.x,
                cursorCoords.y,
                'type'
              );
              const typeLead = source === 'mcp' ? 0 : Math.max(0, cursorDurationMs - 25);
              if (typeLead > 0) {
                await new Promise((r) => setTimeout(r, typeLead));
              }
            }
            await typeText(guard, tabId, {
              text,
              clearFirst: parsedType.clearFirst,
              charByChar: parsedType.charByChar,
              pressEnter: parsedType.pressEnter,
              pressTab: parsedType.pressTab,
              labels: knownLabels,
            });
            const actualValue = await readAndClearMarker();
            call.activitySummary = `Typed ${text.length} character(s) into "${fromPage(targetLabel)}" on tab ${tabId}.`;
            if (parsedType.returnStateAfter !== 'none') {
              await new Promise((r) => setTimeout(r, 60));
            }
            const typePost = await this.postActionStateOrRefusal(
              scopeKey,
              tabId,
              stopped() ? 'none' : parsedType.returnStateAfter,
              parsedType.afterStateSelector
            );
            result = {
              ok: true,
              summary: `Typed ${text.length} character(s) into "${fromPage(targetLabel)}" on tab ${tabId}${parsedType.pressEnter ? ' + Enter' : ''}${parsedType.pressTab ? ' + Tab' : ''}${actualValue !== undefined ? ` (value=${fromPage(JSON.stringify(actualValue))})` : ''}.${typePost.refusal ? ` ${typePost.refusal}` : ''}`,
              data: {
                tabId,
                label: targetLabel,
                ...(actualValue !== undefined ? { actualValue } : {}),
                ...(typePost.afterState ? { afterState: typePost.afterState } : {}),
                ...(typePost.afterText ? { afterText: typePost.afterText } : {}),
              },
              ...(typePost.diffMode || typePost.domMs > 0
                ? {
                    telemetry: {
                      ...(typePost.domMs > 0 ? { domMs: typePost.domMs } : {}),
                      ...(typePost.diffMode ? { diffMode: typePost.diffMode } : {}),
                      ...(typePost.diffSavedLines !== undefined
                        ? { diffSavedLines: typePost.diffSavedLines }
                        : {}),
                    },
                  }
                : {}),
            };
          } finally {
            await readAndClearMarker();
          }
          break;
        }

        case 'chrome_press_key': {
          const tabId = await targetTab(
            typeof args.tabId === 'number' ? args.tabId : undefined
          );
          const tab = await assertTabInManagedGroup(tabId);
          const key = String(args.key);
          const modifiers = Array.isArray(args.modifiers)
            ? (args.modifiers as Array<'ctrl' | 'alt' | 'shift' | 'meta'>)
            : [];

          const guard = guardFor(tabId);
          const shownKey = keyName(key, modifiers);
          let intent: Intent = 'key';
          let keyTarget =
            guard.active && isActivationKey(key)
              ? await inspectKey(tabId, key, modifiers.includes('ctrl') || modifiers.includes('meta'))
              : undefined;
          const triggers = keyTarget && triggerLabel(keyTarget);
          if (guard.active && isTypedCharacter(key) && !triggers) {
            keyTarget = await inspectFocus(tabId);
            intent = 'fill';
          }
          const denial = await requireApproval({
            summary: `Press key ${shownKey}${triggers ? ` and trigger "${triggers}"${whereNote(keyTarget, fromPage)}` : intent === 'fill' && keyTarget?.label ? ` in "${keyTarget.label}"` : ''} on tab ${tabId}`,
            tabId,
            tabUrl: tab.url,
            tabTitle: tab.title,
            context: keyTarget ? sensitivityContext(intent, keyTarget) : undefined,
          });
          if (denial) return denial;
          if (asks > 0 && keyTarget) approved.push(keyTarget.fingerprint);

          overlayTabId = tabId;
          this.cancelIdleHide(tabId);
          await showOverlay(tabId);
          endDownloadAction = beginDownloadAction(tabId, tab.url);
          await pressKey(guard, tabId, key, modifiers);
          result = {
            ok: true,
            summary: `Pressed ${shownKey} on tab ${tabId}.`,
          };
          break;
        }

        case 'chrome_scroll': {
          const tabId = await targetTab(
            typeof args.tabId === 'number' ? args.tabId : undefined
          );
          const tab = await assertTabInManagedGroup(tabId);
          const direction = args.direction as 'up' | 'down' | 'left' | 'right';
          const amount = typeof args.amount === 'number' ? args.amount : 500;
          const ref = typeof args.ref === 'string' ? args.ref : undefined;

          const denial = await requireApproval({
            summary: `Scroll ${direction} (${amount}px) on tab ${tabId}`,
            tabId,
            tabUrl: tab.url,
            tabTitle: tab.title,
          });
          if (denial) return denial;

          overlayTabId = tabId;
          this.cancelIdleHide(tabId);
          await showOverlay(tabId);
          await scrollPage(tabId, direction, amount, ref, await isTabInView(tabId));
          result = {
            ok: true,
            summary: `Scrolled ${direction} by ${amount}px on tab ${tabId}.`,
          };
          break;
        }

        case 'chrome_wait': {
          const parsedWait = TOOL_SCHEMAS.chrome_wait.parse(args);
          const tabId = await targetTab(parsedWait.tabId);
          overlayTabId = tabId;
          this.cancelIdleHide(tabId);
          await showOverlay(tabId);
          const ms = parsedWait.ms;
          const selector = parsedWait.selector;
          const text = parsedWait.text;
          const timeoutMs = parsedWait.timeoutMs;

          if (parsedWait.download) {
            const waitTab = await assertTabInManagedGroup(tabId);
            endDownloadAction = beginDownloadAction(tabId, waitTab.url, 'wait');
            const dlRes = await waitForDownload(startedAt - 2000, timeoutMs, stopped);
            assertRunning();
            if (!dlRes.ok) {
              const message = dlRes.error || `Timed out after ${timeoutMs}ms waiting for download.`;
              emitActivity('error', `${tool} failed: ${message}`, message);
              return {
                ok: false,
                summary: message,
                error: message,
                ...(dlRes.download ? { data: { tabId, download: dlRes.download } } : {}),
              };
            }
            const dl = dlRes.download!;
            result = {
              ok: true,
              summary: `Download complete: ${fromPage(dl.filename)} (${Math.max(1, Math.round(dl.bytes / 1024))} KB) -> ${fromPage(dl.path || dl.filename)}.`,
              data: { tabId, download: dl },
            };
          } else if (ms && !selector && !text) {
            let waitedMs = ms;
            let waitReason: 'settled' | 'no_change' | 'inflight' | 'busy' | 'mutating' | 'exact' =
              'exact';
            if (parsedWait.exact) {
              const endAt = Date.now() + ms;
              while (Date.now() < endAt) {
                assertRunning();
                await new Promise((r) => setTimeout(r, Math.min(200, endAt - Date.now())));
              }
            } else {
              const smart = await smartWait(tabId, ms, startedAt - 1500, stopped);
              waitedMs = smart.waitedMs;
              waitReason = smart.reason;
            }
            assertRunning();
            const waitPost = await this.buildPostActionState(
              scopeKey,
              tabId,
              parsedWait.returnStateAfter,
              parsedWait.afterStateSelector
            );
            result = {
              ok: true,
              summary:
                waitReason === 'settled'
                  ? `Page settled after ${waitedMs}ms (max ${ms}ms).`
                  : `Waited ${waitedMs}ms.`,
              ...(waitPost.afterState || waitPost.afterText
                ? {
                    data: {
                      tabId,
                      ...(waitPost.afterState ? { afterState: waitPost.afterState } : {}),
                      ...(waitPost.afterText ? { afterText: waitPost.afterText } : {}),
                    },
                  }
                : {}),
              telemetry: {
                waitedMs,
                waitReason,
                ...(waitReason === 'settled' ? { waitEarlyCount: 1 } : {}),
                ...(waitPost.domMs > 0 ? { domMs: waitPost.domMs } : {}),
                ...(waitPost.diffMode ? { diffMode: waitPost.diffMode } : {}),
              },
            };
          } else {
            const deadline = Date.now() + timeoutMs;
            let matched = false;
            while (Date.now() < deadline) {
              assertRunning();
              matched = await checkConditionInTab(tabId, selector, text);
              if (matched) break;
              await new Promise((r) => setTimeout(r, 200));
            }
            if (!matched) {
              // Return what IS on screen so the agent can decide without another call
              // (telemetry: chrome_wait failed 53% of the time, usually followed by a read).
              const message = `Timed out after ${timeoutMs}ms waiting for ${selector || text || 'condition'}.`;
              const pageState = await this.compactStateForError(scopeKey, tabId).catch(() => undefined);
              result = {
                ok: false,
                summary: message,
                error: message,
                ...(pageState ? { data: { tabId, pageState } } : {}),
              };
              emitActivity('error', `${tool} failed: ${message}`, message);
              return result;
            }
            const condPost = await this.buildPostActionState(
              scopeKey,
              tabId,
              parsedWait.returnStateAfter,
              parsedWait.afterStateSelector
            );
            result = {
              ok: true,
              summary: `Condition satisfied on tab ${tabId} (${selector || text || 'ready'}).`,
              ...(condPost.afterState || condPost.afterText
                ? {
                    data: {
                      tabId,
                      ...(condPost.afterState ? { afterState: condPost.afterState } : {}),
                      ...(condPost.afterText ? { afterText: condPost.afterText } : {}),
                    },
                  }
                : {}),
            };
          }
          break;
        }

        case 'chrome_network_json': {
          const parsedNet = TOOL_SCHEMAS.chrome_network_json.parse(args);
          const tabId = await targetTab(parsedNet.tabId);
          const tab = await assertTabInManagedGroup(tabId);
          const denial = await requireApproval({
            summary: `Network responses (${parsedNet.action}) on tab ${tabId}`,
            tabId,
            tabUrl: tab.url,
            tabTitle: tab.title,
          });
          if (denial) return denial;
          overlayTabId = tabId;
          this.cancelIdleHide(tabId);

          if (parsedNet.action === 'start') {
            await startNetworkJsonCapture(tabId);
            result = {
              ok: true,
              summary: `Started opt-in XHR/Fetch JSON capture on tab ${tabId}.`,
              data: { tabId, active: true },
            };
          } else if (parsedNet.action === 'stop') {
            await stopNetworkJsonCapture(tabId);
            result = {
              ok: true,
              summary: `Stopped network JSON capture on tab ${tabId}.`,
              data: { tabId, active: false },
            };
          } else if (parsedNet.action === 'clear') {
            const cleared = clearNetworkJsonCapture(tabId);
            result = {
              ok: true,
              summary: `Cleared ${cleared} captured JSON response(s) on tab ${tabId}.`,
              data: { tabId, cleared },
            };
          } else if (parsedNet.action === 'list') {
            const listed = listCapturedNetworkJson(tabId, {
              urlContains: parsedNet.urlContains,
              limit: parsedNet.limit,
            });
            const lines = listed.items.map((it) => {
              let pathPart = it.url;
              try {
                const u = new URL(it.url);
                pathPart = `${u.pathname}${u.search}`.slice(0, 100);
              } catch {}
              return `${it.requestId} | ${it.method} | ${it.status ?? '-'} | ${pathPart} | ${it.bytes ?? 0}B | body=${it.hasBody}`;
            });
            const payload = [
              `active=${listed.active} count=${listed.items.length}`,
              'requestId | method | status | path | bytes | body',
              ...(lines.length > 0 ? lines : ['(none captured yet)']),
            ].join('\n');
            result = {
              ok: true,
              summary: `Listed ${listed.items.length} captured JSON response(s) on tab ${tabId} (active=${listed.active}).`,
              data: new PageText(tab.url || 'about:blank', tab.title || 'Network JSON', payload),
            };
          } else {
            const readRes = await readCapturedNetworkJson(tabId, {
              requestId: parsedNet.requestId,
              urlContains: parsedNet.urlContains,
            });
            if (!readRes.found || !readRes.entry) {
              throw new Error(readRes.error || 'Captured JSON response not found.');
            }
            const sanitized = sanitizeNetworkJsonPayload(readRes.entry.body, {
              maxChars: parsedNet.maxChars,
              jsonPath: parsedNet.jsonPath,
            });
            if (!sanitized.ok || sanitized.text === undefined) {
              throw new Error(sanitized.error || 'Failed to parse/sanitize JSON response.');
            }
            result = {
              ok: true,
              summary: `Read sanitized JSON (${sanitized.text.length}/${sanitized.totalChars ?? sanitized.text.length} chars, truncated=${Boolean(sanitized.truncated)}) from ${readRes.entry.method} ${fromPage(readRes.entry.url)}.`,
              data: new PageText(
                readRes.entry.url,
                tab.title || 'Network JSON',
                sanitized.text
              ),
            };
          }
          break;
        }
      }

      emitActivity('ok', call.activitySummary ?? result.summary);
      return result;
    } catch (thrown) {
      // The stop detaches the debugger: the error left over from that is its consequence.
      const err =
        stopped() && !(thrown instanceof ActionRefused)
          ? new ActionRefused('STOPPED', STOPPED)
          : thrown;
      if (err instanceof ActionRefused) {
        // Denied has already been logged by requireApproval.
        if (err.code !== 'APPROVAL_DENIED') emitActivity('error', err.message, err.code);
        return { ok: false, summary: err.message, error: err.code };
      }
      let message = err instanceof Error ? err.message : String(err);
      if (/showing error page|Cannot access contents of url/i.test(message)) {
        const refTabId =
          overlayTabId ??
          (typeof args.tabId === 'number' ? args.tabId : await getTargetTabId(undefined).catch(() => null));
        if (typeof refTabId === 'number') {
          const netErr = getLastMainFrameError(refTabId);
          const tabInfo = await chrome.tabs.get(refTabId).catch(() => null);
          const urlHint = netErr?.url || tabInfo?.url || '';
          const errHint = netErr?.error || '';
          if (urlHint || errHint) {
            message = `${message} (${urlHint ? `url=${urlHint}` : ''}${urlHint && errHint ? ', ' : ''}${errHint ? `netError=${errHint}` : ''})`;
          }
        }
        // Chrome messages quote the address, which is chosen by the page.
        message = `Cannot read this tab: it shows a browser error page or a restricted page. ${fromPage(message)}`;
      }
      emitActivity('error', `${tool} failed: ${message}`, message);
      return {
        ok: false,
        summary: message,
        error: message,
      };
    } finally {
      endDownloadAction?.();
      if (overlayTabId !== null && stopped() && (!call.cancelled || stoppedByPerson())) {
        // The overlay goes away on stop. It only stays if another call is already using the tab.
        if (!this.activeOverlayTabs.has(overlayTabId)) await setTabActiveOverlay(overlayTabId, false, undefined, 'stopped');
      } else if (overlayTabId !== null) {
        this.touchTab(overlayTabId);
        this.trackTurnTab(scopeKey, overlayTabId, false);
        this.activeOverlayTabs.add(overlayTabId);
        await setTabActiveOverlay(overlayTabId, true);
        if (this.turns.size === 0) {
          this.scheduleIdleHide(overlayTabId, 15000);
        }
      }
    }
  }
}
