/**
 * Per-tab in-flight request tracker (chrome.webRequest), used by smart waits so a wait never returns while
 * the page is still fetching the result of the previous click.
 *
 * Chrome delivers events from all tabs; only those of group tabs are processed and stored, and everything
 * is forgotten when the tab leaves the group or closes. Of each request the id, the time and, only until it
 * ends, the address without parameters are kept. That of a long poll stays one more second, to recognize it
 * when the page reopens it. Addresses of navigations and downloads are kept for at most 3 minutes, to know
 * which group tab started a download.
 *
 * Not every open request is the response the agent is waiting for. Analytics and error reporting ones do
 * not count, nor do those that had already been open for a while when it started acting: event connections
 * and long polls, which are left hanging on purpose.
 */
import { groupMembers, type GroupMembers } from './group-members.js';

const BUSY_TYPES = new Set<string>(['main_frame', 'sub_frame', 'xmlhttprequest']);
/** Types a download shows up as: navigation, frame and `<a download>`. */
const DOWNLOAD_TYPES = new Set<string>(['main_frame', 'sub_frame', 'other']);
/** Requests that never report completion (aborted silently) stop counting after this. */
const STALE_REQUEST_MS = 15_000;
/** Open for longer than this when the batch started: not a response to what the agent has just done. */
const LONG_OPEN_MS = 1_500;
/** A long poll that ends is reopened right after. */
const REOPEN_MS = 1_000;
const MAX_OPEN_REQUESTS_PER_TAB = 500;
const DOWNLOAD_URL_TTL_MS = 180_000;
const MAX_DOWNLOAD_URLS_PER_TAB = 40;

/** Analytics, ads and error reporting: the domain and everything below it. */
const ANALYTICS_HOSTS = [
  'google-analytics.com', 'analytics.google.com', 'googletagmanager.com', 'doubleclick.net', 'googlesyndication.com',
  'googleadservices.com', 'clarity.ms', 'hotjar.com', 'hotjar.io', 'segment.io', 'segment.com', 'mixpanel.com',
  'amplitude.com', 'fullstory.com', 'mouseflow.com', 'smartlook.com', 'logrocket.io', 'lr-ingest.io', 'nr-data.net',
  'sentry.io', 'bugsnag.com', 'rollbar.com', 'browser-intake-datadoghq.com', 'posthog.com', 'heapanalytics.com',
  'analytics.tiktok.com', 'bat.bing.com', 'px.ads.linkedin.com', 'criteo.com', 'taboola.com', 'outbrain.com',
  'matomo.cloud', 'plausible.io', 'optimizely.com', 'rudderstack.com', 'cloudflareinsights.com', 'chartbeat.net',
  'scorecardresearch.com', 'quantserve.com', 'demdex.net', 'omtrdc.net',
];
/** The same services when the site serves them from its own domain. */
const ANALYTICS_PATH = /^\/(?:[gjr]\/collect|cdn-cgi\/rum)$/;

const isUnder = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/**
 * False if the page itself belongs to the service: there the request is the content the agent is waiting
 * for.
 */
export function isAnalyticsRequest(rawUrl: string | undefined, initiator?: string): boolean {
  try {
    const { hostname, pathname } = new URL(rawUrl ?? '');
    const service = ANALYTICS_HOSTS.find((domain) => isUnder(hostname, domain));
    if (!service) return ANALYTICS_PATH.test(pathname);
    return !URL.canParse(initiator ?? '') || !isUnder(new URL(initiator!).hostname, service);
  } catch {
    return false;
  }
}

interface OpenRequest {
  startedAt: number;
  /** Address without parameters. */
  address: string;
  /** Was already open when the agent started acting: nobody waits for it. */
  old: boolean;
}

interface TabNetState {
  inflight: Map<string, OpenRequest>; // by requestId
  /** Long polls that ended recently: address -> when. */
  endedLongOpen: Map<string, number>;
  lastActivityAt: number;
  downloadUrls: Map<string, number>; // url -> requestedAt
  mainFrameError?: { url: string; error: string; at: number };
}

interface RequestInfo {
  tabId: number;
  requestId: string;
  type?: string;
  url?: string;
  error?: string;
  initiator?: string;
}

const stripHash = (url: string): string => url.split('#')[0] ?? url;

export class GroupNetworkTracker {
  private readonly byTab = new Map<number, TabNetState>();
  /** First requests of a tab we are opening that has not joined the group yet. */
  private readonly unclaimed = new Map<number, TabNetState>();
  /** Tab created by a group tab (link with target=_blank): counts for the originating tab. */
  private readonly openedBy = new Map<number, number>();

  constructor(private readonly members: GroupMembers) {
    members.subscribe({
      onJoin: (tabId) => {
        const early = this.unclaimed.get(tabId);
        if (early) this.byTab.set(tabId, early);
        this.unclaimed.delete(tabId);
        this.openedBy.delete(tabId);
      },
      onLeave: (tabId) => this.byTab.delete(tabId),
      onOpeningEnd: () => this.unclaimed.clear(),
    });
  }

  private stateFor(tabId: number): TabNetState | undefined {
    if (tabId < 0) return undefined;
    const store = this.members.has(tabId)
      ? this.byTab
      : this.members.isOpening()
        ? this.unclaimed
        : undefined;
    if (!store) return undefined;
    let s = store.get(tabId);
    if (!s) {
      s = { inflight: new Map(), endedLongOpen: new Map(), lastActivityAt: 0, downloadUrls: new Map() };
      store.set(tabId, s);
    }
    return s;
  }

  private rememberDownloadUrl(s: TabNetState | undefined, info: RequestInfo): void {
    if (!s || !info.url || !DOWNLOAD_TYPES.has(info.type ?? '')) return;
    s.downloadUrls.delete(stripHash(info.url));
    s.downloadUrls.set(stripHash(info.url), Date.now());
    if (s.downloadUrls.size > MAX_DOWNLOAD_URLS_PER_TAB) {
      const oldest = s.downloadUrls.keys().next().value;
      if (oldest !== undefined) s.downloadUrls.delete(oldest);
    }
  }

  onRequest(info: RequestInfo): void {
    const opener = this.openedBy.get(info.tabId);
    if (opener !== undefined && this.members.has(opener)) {
      this.rememberDownloadUrl(this.stateFor(opener), info);
    }
    const s = this.stateFor(info.tabId);
    if (!s) return;
    this.rememberDownloadUrl(s, info);
    if (!this.isAwaited(info)) return;
    const now = Date.now();
    const address = info.url?.split(/[?#]/)[0] ?? '';
    if (info.type === 'main_frame') s.endedLongOpen.clear();
    const old = now - (s.endedLongOpen.get(address) ?? 0) <= REOPEN_MS;
    s.endedLongOpen.delete(address);
    s.inflight.set(info.requestId, { startedAt: now, address, old });
    if (s.inflight.size > MAX_OPEN_REQUESTS_PER_TAB) s.inflight.delete(s.inflight.keys().next().value!);
    if (!old) s.lastActivityAt = now;
  }

  /** Navigation always counts, whatever the address. */
  private isAwaited({ type, url, initiator }: RequestInfo): boolean {
    return BUSY_TYPES.has(type ?? '') && (type === 'main_frame' || !isAnalyticsRequest(url, initiator));
  }

  onRedirect(info: RequestInfo): void {
    const s = this.stateFor(info.tabId);
    if (s && this.isAwaited(info) && !s.inflight.get(info.requestId)?.old) s.lastActivityAt = Date.now();
  }

  onFinish(info: RequestInfo): void {
    const s = this.stateFor(info.tabId);
    if (!s || !this.isAwaited(info)) return;
    const request = s.inflight.get(info.requestId);
    s.inflight.delete(info.requestId);
    if (request?.old) {
      if (!info.error) s.endedLongOpen.set(request.address, Date.now());
      return;
    }
    s.lastActivityAt = Date.now();
    if (info.type !== 'main_frame') return;
    s.mainFrameError = info.error
      ? { url: info.url || '', error: info.error, at: Date.now() }
      : undefined;
  }

  /**
   * The agent is going to act. What has been open for more than LONG_OPEN_MS before `callStartedAt` is not
   * a response to anything it did now. The cut is by the start of the call, not of the step: in a batch,
   * the request the previous step opened is still awaited.
   */
  ignoreLongOpen(tabId: number, callStartedAt: number): void {
    for (const [, request] of this.byTab.get(tabId)?.inflight ?? []) {
      if (callStartedAt - request.startedAt >= LONG_OPEN_MS) request.old = true;
    }
  }

  onTabCreated(tabId: number, openerTabId: number | undefined): void {
    if (openerTabId !== undefined && this.members.has(openerTabId)) {
      this.openedBy.set(tabId, openerTabId);
    }
  }

  onTabRemoved(tabId: number): void {
    this.openedBy.delete(tabId);
    this.unclaimed.delete(tabId);
    this.byTab.delete(tabId);
  }

  mainFrameError(tabId: number): { url: string; error: string } | null {
    const rec = this.byTab.get(tabId)?.mainFrameError;
    if (!rec || Date.now() - rec.at > STALE_REQUEST_MS) return null;
    return { url: rec.url, error: rec.error };
  }

  networkState(tabId: number): { inflight: number; lastActivityAt: number } {
    const s = this.byTab.get(tabId);
    if (!s) return { inflight: 0, lastActivityAt: 0 };
    const now = Date.now();
    let inflight = 0;
    for (const { startedAt, old } of s.inflight.values()) {
      if (!old && now - startedAt <= STALE_REQUEST_MS) inflight += 1;
    }
    return { inflight, lastActivityAt: s.lastActivityAt };
  }

  /** Group tab that requested this address recently, if any. */
  tabThatRequested(urls: readonly string[]): number | null {
    const wanted = urls.filter(Boolean).map(stripHash);
    const now = Date.now();
    for (const [tabId, s] of this.byTab) {
      for (const url of wanted) {
        const at = s.downloadUrls.get(url);
        if (at !== undefined && now - at <= DOWNLOAD_URL_TTL_MS) return tabId;
      }
    }
    return null;
  }
}

export const networkTracker = new GroupNetworkTracker(groupMembers);
let started = false;

export function startNetworkTracker(): void {
  if (started || !chrome.webRequest) return;
  started = true;
  const filter: chrome.webRequest.RequestFilter = {
    urls: ['<all_urls>'],
    types: ['main_frame', 'sub_frame', 'xmlhttprequest', 'other'],
  };
  chrome.webRequest.onBeforeRequest.addListener((d) => {
    networkTracker.onRequest(d);
    return undefined;
  }, filter);
  chrome.webRequest.onCompleted.addListener((d) => networkTracker.onFinish({ ...d, error: undefined }), filter);
  chrome.webRequest.onErrorOccurred.addListener((d) => networkTracker.onFinish(d), filter);
  chrome.webRequest.onBeforeRedirect.addListener((d) => networkTracker.onRedirect(d), filter);
  chrome.tabs.onCreated.addListener((tab) => {
    if (typeof tab.id === 'number') networkTracker.onTabCreated(tab.id, tab.openerTabId);
  });
  chrome.tabs.onRemoved.addListener((tabId) => networkTracker.onTabRemoved(tabId));
}

export function getLastMainFrameError(tabId: number): { url: string; error: string } | null {
  return networkTracker.mainFrameError(tabId);
}

export function getTabNetworkState(tabId: number): { inflight: number; lastActivityAt: number } {
  return networkTracker.networkState(tabId);
}

export function ignoreLongOpenRequests(tabId: number, callStartedAt: number): void {
  networkTracker.ignoreLongOpen(tabId, callStartedAt);
}
