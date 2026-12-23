import { secretFieldKind } from '../page/secret-fields.js';
import { pickAxOption, type AxOption } from './ax-options.js';
import { fromPage, PageText } from './egress.js';
import { assertTabInManagedGroup, isBlockedUrlCached, showTab } from './tab-group.js';
import { TabWaker, type WakeHold } from './tab-wake.js';
import { captureVisibleTabGuarded } from './visible-capture.js';

const attachedTabs = new Set<number>();
/** Attachments in progress: two tools at the same time on the same tab wait for the same one. */
const attaching = new Map<number, Promise<void>>();
const skipHoverMoveUntil = new Map<number, number>();
/**
 * A capture that took longer than this is waiting for an animation frame that does not come on its own in
 * the background.
 */
const CAPTURE_NUDGE_MS = 120;

export interface AxBackendEntry {
  backendNodeId: number;
  role: string;
  name: string;
}

const axRefsByTab = new Map<
  number,
  {
    byRef: Map<string, AxBackendEntry>;
    byBackendId: Map<number, string>;
    nextId: number;
  }
>();

const lifecycleByTab = new Map<
  number,
  {
    lastNetworkIdleAt: number;
    lastLoadAt: number;
  }
>();

interface CapturedNetworkJsonEntry {
  requestId: string;
  method: string;
  url: string;
  status?: number;
  mimeType?: string;
  ts: number;
  body?: string;
  bodyLoaded?: boolean;
  bytes?: number;
}

const MAX_CAPTURED_JSON_PER_TAB = 30;
const MAX_CAPTURED_JSON_BODY_BYTES = 512 * 1024;
export interface PageDialog {
  /** alert, confirm, prompt or beforeunload. */
  type: string;
  message: string;
}
const dialogListeners = new Map<number, Set<(dialog: PageDialog) => void>>();

/** Notifies when the page opens a browser dialog, which stops it until someone answers. */
export function onPageDialog(tabId: number, listener: (dialog: PageDialog) => void): () => void {
  const listeners = dialogListeners.get(tabId) ?? new Set();
  dialogListeners.set(tabId, listeners.add(listener));
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && dialogListeners.get(tabId) === listeners) dialogListeners.delete(tabId);
  };
}

interface FileChooserGuard {
  listeners: Set<() => void>;
  /** The page asked for the file when no tool was listening. */
  missed: boolean;
  timer?: ReturnType<typeof setTimeout>;
}
const fileChooserGuards = new Map<number, FileChooserGuard>();
/** A site that queries the server before asking for the file only asks after the tool has answered. */
const FILE_CHOOSER_LATE_MS = 5_000;

function setFileChooserIntercepted(tabId: number, enabled: boolean): Promise<unknown> {
  return sendRawCdpCommand(tabId, 'Page.setInterceptFileChooserDialog', { enabled }, 2_500).catch(() => {});
}

/**
 * While it lasts, and for a few more seconds, a page that asks for a file does not open the system file
 * window on the person's screen; the user of this is notified. Returns the function that undoes it.
 */
export async function interceptFileChooser(tabId: number, onOpen: () => void): Promise<() => void> {
  const guard: FileChooserGuard = fileChooserGuards.get(tabId) ?? { listeners: new Set(), missed: false };
  clearTimeout(guard.timer);
  fileChooserGuards.set(tabId, guard);
  guard.listeners.add(onOpen);
  if (guard.missed) onOpen();
  guard.missed = false;
  await setFileChooserIntercepted(tabId, true);
  return () => {
    guard.listeners.delete(onOpen);
    if (guard.listeners.size > 0 || fileChooserGuards.get(tabId) !== guard) return;
    guard.timer = setTimeout(() => {
      // The missed notice stays for the next tool; the page can open the window again.
      if (!guard.missed) fileChooserGuards.delete(tabId);
      void setFileChooserIntercepted(tabId, false);
    }, FILE_CHOOSER_LATE_MS);
  };
}

function forgetFileChooser(tabId: number): void {
  clearTimeout(fileChooserGuards.get(tabId)?.timer);
  fileChooserGuards.delete(tabId);
}

/** The person went to the tab: if they ask for a file now, the window has to open. */
function releaseFileChooser(tabId: number): void {
  const guard = fileChooserGuards.get(tabId);
  if (!guard || guard.listeners.size > 0) return;
  forgetFileChooser(tabId);
  void setFileChooserIntercepted(tabId, false);
}

/** "Stay on page": the one who decides to leave a form with changes is the person. */
export async function dismissPageDialog(tabId: number): Promise<void> {
  await sendRawCdpCommand(tabId, 'Page.handleJavaScriptDialog', { accept: false }, 2_500);
}

const networkCaptureByTab = new Map<
  number,
  { active: boolean; requests: Map<string, CapturedNetworkJsonEntry> }
>();

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (typeof tabId !== 'number') return;
  const p = (params || {}) as Record<string, unknown>;

  if (method === 'Page.lifecycleEvent') {
    const name = typeof p.name === 'string' ? p.name : '';
    if (name === 'networkIdle' || name === 'load') {
      const prev = lifecycleByTab.get(tabId) ?? { lastNetworkIdleAt: 0, lastLoadAt: 0 };
      if (name === 'networkIdle') prev.lastNetworkIdleAt = Date.now();
      if (name === 'load') prev.lastLoadAt = Date.now();
      lifecycleByTab.set(tabId, prev);
    }
    return;
  }

  if (method === 'Page.javascriptDialogOpening') {
    const dialog = { type: String(p.type ?? 'dialog'), message: String(p.message ?? '') };
    for (const listener of [...(dialogListeners.get(tabId) ?? [])]) listener(dialog);
    return;
  }

  if (method === 'Page.fileChooserOpened') {
    const guard = fileChooserGuards.get(tabId);
    if (guard?.listeners.size) for (const listener of [...guard.listeners]) listener();
    else if (guard) guard.missed = true;
    return;
  }

  if (method === 'Page.frameNavigated') {
    const frame = (p.frame || {}) as Record<string, unknown>;
    if (!frame.parentId) {
      axRefsByTab.delete(tabId);
    }
    return;
  }

  const state = networkCaptureByTab.get(tabId);
  if (!state || !state.active) return;
  if (method === 'Network.requestWillBeSent') {
    const reqId = typeof p.requestId === 'string' ? p.requestId : '';
    const reqType = typeof p.type === 'string' ? p.type : '';
    const reqObj = (p.request || {}) as Record<string, unknown>;
    const url = typeof reqObj.url === 'string' ? reqObj.url : '';
    const httpMethod = typeof reqObj.method === 'string' ? reqObj.method : 'GET';
    if (!reqId || (reqType !== 'XHR' && reqType !== 'Fetch') || !/^https?:\/\//i.test(url)) {
      return;
    }
    const documentUrl = typeof p.documentURL === 'string' ? p.documentURL : undefined;
    if (isBlockedUrlCached(url, documentUrl)) return;
    if (state.requests.size >= MAX_CAPTURED_JSON_PER_TAB) {
      const oldestKey = state.requests.keys().next().value;
      if (oldestKey) state.requests.delete(oldestKey);
    }
    state.requests.set(reqId, {
      requestId: reqId,
      method: httpMethod,
      url,
      ts: Date.now(),
    });
    return;
  }

  if (method === 'Network.responseReceived') {
    const reqId = typeof p.requestId === 'string' ? p.requestId : '';
    const entry = reqId ? state.requests.get(reqId) : undefined;
    if (!entry) return;
    const resp = (p.response || {}) as Record<string, unknown>;
    const mimeType = typeof resp.mimeType === 'string' ? resp.mimeType : '';
    const status = typeof resp.status === 'number' ? resp.status : undefined;
    if (!/json/i.test(mimeType)) {
      state.requests.delete(reqId);
      return;
    }
    entry.mimeType = mimeType;
    entry.status = status;
    return;
  }

  if (method === 'Network.loadingFinished') {
    const reqId = typeof p.requestId === 'string' ? p.requestId : '';
    const entry = reqId ? state.requests.get(reqId) : undefined;
    if (!entry || !entry.mimeType) return;
    void sendRawCdpCommand<{ body?: string; base64Encoded?: boolean }>(
      tabId,
      'Network.getResponseBody',
      { requestId: reqId },
      4_000
    )
      .then((res) => {
        if (!res || res.base64Encoded || typeof res.body !== 'string') return;
        const bytes = new TextEncoder().encode(res.body).length;
        if (bytes > MAX_CAPTURED_JSON_BODY_BYTES) return;
        entry.body = res.body;
        entry.bodyLoaded = true;
        entry.bytes = bytes;
      })
      .catch(() => {
        // Response body may have been evicted; keep metadata only
      });
  }
});

chrome.tabs.onActivated.addListener(({ tabId }) => releaseFileChooser(tabId));
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  void chrome.tabs.query({ active: true, windowId }).then(
    ([tab]) => {
      if (typeof tab?.id === 'number') releaseFileChooser(tab.id);
    },
    () => {}
  );
});

chrome.debugger.onDetach.addListener((source) => {
  if (typeof source.tabId === 'number') {
    attachedTabs.delete(source.tabId);
    waker.forget(source.tabId);
    forgetFileChooser(source.tabId);
    networkCaptureByTab.delete(source.tabId);
    skipHoverMoveUntil.delete(source.tabId);
    axRefsByTab.delete(source.tabId);
    lifecycleByTab.delete(source.tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetFileChooser(tabId);
  attachedTabs.delete(tabId);
  waker.forget(tabId);
  networkCaptureByTab.delete(tabId);
  skipHoverMoveUntil.delete(tabId);
  axRefsByTab.delete(tabId);
  lifecycleByTab.delete(tabId);
});

async function ensureDebuggerAttached(tabId: number): Promise<chrome.tabs.Tab> {
  const tab = await assertTabInManagedGroup(tabId);
  if (!attachedTabs.has(tabId)) {
    let pending = attaching.get(tabId);
    if (!pending) {
      pending = attachDebugger(tabId).finally(() => attaching.delete(tabId));
      attaching.set(tabId, pending);
    }
    await pending;
  }
  return tab;
}

async function attachDebugger(tabId: number): Promise<void> {
  await chrome.debugger.attach({ tabId }, '1.3').catch(async (err: unknown) => {
    // The service worker restarted and the old attachment, also ours, stayed. If it belongs to another
    // program, `detach` fails and the original error holds.
    await chrome.debugger.detach({ tabId }).catch(() => {
      throw err;
    });
    await chrome.debugger.attach({ tabId }, '1.3');
  });
  attachedTabs.add(tabId);
  void sendRawCdpCommand(tabId, 'Page.enable', {}, 2500)
    .then(() => sendRawCdpCommand(tabId, 'Page.setLifecycleEventsEnabled', { enabled: true }, 2500))
    .catch(() => {});
}

const waker = new TabWaker({
  attach: ensureDebuggerAttached,
  send: (tabId, method, params) => sendRawCdpCommand(tabId, method, params, 2_500),
});

/** Keeps the page visible, focused and painting while a tool uses it. Does not show the tab. */
export function keepTabAwake(tabId: number): Promise<WakeHold> {
  return waker.hold(tabId);
}

export function isDebuggerAttached(tabId: number): boolean {
  return attachedTabs.has(tabId);
}

/** The last thing Levitate itself did on each tab that could activate a button: where, or by key. */
const ownInput = new Map<number, { at: { x: number; y: number } | null; until: number }>();

function rememberOwnInput(tabId: number, method: string, params: Record<string, unknown> = {}): void {
  const pressed = method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed';
  const key = method === 'Input.dispatchKeyEvent' && (params.key === 'Enter' || params.key === ' ');
  if (!pressed && !key) return;
  const at = pressed ? { x: Number(params.x), y: Number(params.y) } : null;
  ownInput.set(tabId, { at, until: Date.now() + 700 });
}

/**
 * A page can put the Stop of the overlay under a click of the agent, and for Chrome that click is a real one.
 * `at` is where the click landed, or `null` if it came from the keyboard.
 */
export function wasOwnInput(tabId: number, at: { x: number; y: number } | null): boolean {
  const last = ownInput.get(tabId);
  if (!last || Date.now() > last.until || !last.at !== !at) return false;
  return !at || !last.at || (Math.abs(at.x - last.at.x) <= 2 && Math.abs(at.y - last.at.y) <= 2);
}

async function sendRawCdpCommand<T = unknown>(
  tabId: number,
  method: string,
  params?: Record<string, unknown>,
  customTimeoutMs?: number
): Promise<T> {
  const timeoutMs =
    customTimeoutMs ?? (method === 'Page.captureScreenshot' ? 30_000 : 15_000);
  rememberOwnInput(tabId, method, params);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cmdPromise = chrome.debugger.sendCommand({ tabId }, method, params) as Promise<T>;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `CDP command "${method}" timed out after ${timeoutMs}ms (tab may be blocked by a native browser dialog).`
          )
        );
      }, timeoutMs);
    });
    return await Promise.race([cmdPromise, timeoutPromise]);
  } catch (err) {
    // Chrome does not call `onDetach` when the extension itself disconnects: without this, every later
    // action on the tab would fail too. Not repeated here: the person may have pressed Stop.
    if (/debugger is not attached/i.test(String(err))) attachedTabs.delete(tabId);
    throw err;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function sendCdpCommand<T = unknown>(
  tabId: number,
  method: string,
  params?: Record<string, unknown>,
  customTimeoutMs?: number
): Promise<T> {
  await ensureDebuggerAttached(tabId);
  return sendRawCdpCommand<T>(tabId, method, params, customTimeoutMs);
}

export async function detachDebuggerFromTab(tabId: number): Promise<void> {
  networkCaptureByTab.delete(tabId);
  skipHoverMoveUntil.delete(tabId);
  axRefsByTab.delete(tabId);
  lifecycleByTab.delete(tabId);
  waker.forget(tabId);
  if (!attachedTabs.has(tabId)) return;
  attachedTabs.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Ignore if already detached or tab closed
  }
}

export async function startNetworkJsonCapture(tabId: number): Promise<void> {
  await sendCdpCommand(tabId, 'Network.enable', {
    maxResourceBufferSize: 1_000_000,
    maxTotalBufferSize: 4_000_000,
  });
  const existing = networkCaptureByTab.get(tabId);
  if (existing) {
    existing.active = true;
  } else {
    networkCaptureByTab.set(tabId, { active: true, requests: new Map() });
  }
}

export async function stopNetworkJsonCapture(tabId: number): Promise<void> {
  const existing = networkCaptureByTab.get(tabId);
  if (existing) {
    existing.active = false;
  }
  if (attachedTabs.has(tabId)) {
    await sendRawCdpCommand(tabId, 'Network.disable', {}).catch(() => {});
  }
}

export function clearNetworkJsonCapture(tabId: number): number {
  const existing = networkCaptureByTab.get(tabId);
  if (!existing) return 0;
  const count = existing.requests.size;
  existing.requests.clear();
  return count;
}

export function listCapturedNetworkJson(
  tabId: number,
  options: { urlContains?: string; limit?: number } = {}
): {
  active: boolean;
  items: Array<{
    requestId: string;
    method: string;
    status?: number;
    url: string;
    bytes?: number;
    hasBody: boolean;
  }>;
} {
  const state = networkCaptureByTab.get(tabId);
  if (!state) {
    return { active: false, items: [] };
  }
  const needle = options.urlContains?.trim().toLowerCase() || '';
  const limit = Math.min(50, Math.max(1, options.limit ?? 20));
  const items = Array.from(state.requests.values())
    .filter((e) => Boolean(e.mimeType))
    .filter((e) => !needle || e.url.toLowerCase().includes(needle))
    .reverse()
    .slice(0, limit)
    .map((e) => ({
      requestId: e.requestId,
      method: e.method,
      status: e.status,
      url: e.url,
      bytes: e.bytes,
      hasBody: Boolean(e.bodyLoaded && e.body),
    }));
  return { active: state.active, items };
}

export async function readCapturedNetworkJson(
  tabId: number,
  options: { requestId?: string; urlContains?: string } = {}
): Promise<{
  found: boolean;
  entry?: {
    requestId: string;
    method: string;
    status?: number;
    url: string;
    body: string;
  };
  error?: string;
}> {
  const state = networkCaptureByTab.get(tabId);
  if (!state) {
    return {
      found: false,
      error: 'Network JSON capture is not active for this tab. Call chrome_network_json({ action: "start" }) first.',
    };
  }
  let target: CapturedNetworkJsonEntry | undefined;
  if (options.requestId) {
    target = state.requests.get(options.requestId);
  } else {
    const needle = options.urlContains?.trim().toLowerCase() || '';
    const all = Array.from(state.requests.values()).filter((e) => Boolean(e.mimeType));
    for (let i = all.length - 1; i >= 0; i -= 1) {
      const cand = all[i]!;
      if (!needle || cand.url.toLowerCase().includes(needle)) {
        target = cand;
        break;
      }
    }
  }
  if (!target) {
    return { found: false, error: 'No captured JSON response matched the request criteria.' };
  }
  if (!target.bodyLoaded && attachedTabs.has(tabId)) {
    const res = await sendRawCdpCommand<{ body?: string; base64Encoded?: boolean }>(
      tabId,
      'Network.getResponseBody',
      { requestId: target.requestId },
      4_000
    ).catch(() => null);
    if (res && !res.base64Encoded && typeof res.body === 'string') {
      const bytes = new TextEncoder().encode(res.body).length;
      target.bytes = bytes;
      if (bytes <= MAX_CAPTURED_JSON_BODY_BYTES) {
        target.body = res.body;
        target.bodyLoaded = true;
      }
    }
  }
  if (!target.body) {
    return {
      found: false,
      error: `Response body for ${fromPage(target.url)} is unavailable (empty, binary, or >512KB).`,
    };
  }
  return {
    found: true,
    entry: {
      requestId: target.requestId,
      method: target.method,
      status: target.status,
      url: target.url,
      body: target.body,
    },
  };
}

export async function detachAllDebuggers(): Promise<void> {
  await Promise.all([...attachedTabs].map((id) => detachDebuggerFromTab(id)));
  // Left over from before a service worker restart, or from an action that was still connecting. What belongs
  // to another program refuses.
  const left = await chrome.debugger.getTargets().catch(() => []);
  await Promise.all(
    left.map(async ({ attached, tabId }) => {
      if (!attached || tabId === undefined) return;
      attachedTabs.delete(tabId);
      await chrome.debugger.detach({ tabId }).catch(() => {});
    })
  );
}

export function getTabCdpLifecycle(tabId: number): {
  attached: boolean;
  lastNetworkIdleAt: number;
  lastLoadAt: number;
} {
  const entry = lifecycleByTab.get(tabId);
  return {
    attached: attachedTabs.has(tabId),
    lastNetworkIdleAt: entry?.lastNetworkIdleAt ?? 0,
    lastLoadAt: entry?.lastLoadAt ?? 0,
  };
}

export function lookupAxBackendRef(tabId: number, ref: string | undefined): AxBackendEntry | undefined {
  if (!ref) return undefined;
  const trimmed = ref.trim();
  if (!trimmed.startsWith('ax')) return undefined;
  return axRefsByTab.get(tabId)?.byRef.get(trimmed);
}

export async function cdpResolveAndScrollBackendNode(
  tabId: number,
  backendNodeId: number
): Promise<{ found: boolean; x?: number; y?: number }> {
  await ensureDebuggerAttached(tabId);
  await sendRawCdpCommand(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }, 3000).catch(
    () => {}
  );
  const quadsRes = await sendRawCdpCommand<{ quads?: number[][] }>(
    tabId,
    'DOM.getContentQuads',
    { backendNodeId },
    3000
  ).catch(() => null);
  const q = quadsRes?.quads?.[0];
  if (q && q.length >= 8) {
    const cx = ((q[0] ?? 0) + (q[2] ?? 0) + (q[4] ?? 0) + (q[6] ?? 0)) / 4;
    const cy = ((q[1] ?? 0) + (q[3] ?? 0) + (q[5] ?? 0) + (q[7] ?? 0)) / 4;
    return { found: true, x: Math.round(cx), y: Math.round(cy) };
  }
  const boxRes = await sendRawCdpCommand<{ model?: { content?: number[] } }>(
    tabId,
    'DOM.getBoxModel',
    { backendNodeId },
    3000
  ).catch(() => null);
  const c = boxRes?.model?.content;
  if (c && c.length >= 8) {
    const cx = ((c[0] ?? 0) + (c[2] ?? 0) + (c[4] ?? 0) + (c[6] ?? 0)) / 4;
    const cy = ((c[1] ?? 0) + (c[3] ?? 0) + (c[5] ?? 0) + (c[7] ?? 0)) / 4;
    return { found: true, x: Math.round(cx), y: Math.round(cy) };
  }
  return { found: false };
}

/** List options visible in the main frame, from the accessibility tree. */
async function listAxOptions(tabId: number): Promise<AxOption[]> {
  await ensureDebuggerAttached(tabId);
  const doc = await sendRawCdpCommand<{ root?: { backendNodeId?: number } }>(tabId, 'DOM.getDocument', { depth: 0 }, 3000);
  // Options only: the whole tree of a large page takes hundreds of milliseconds.
  const res = await sendRawCdpCommand<{ nodes?: RawCdpAxNode[] }>(
    tabId,
    'Accessibility.queryAXTree',
    { backendNodeId: doc.root?.backendNodeId, role: 'option' },
    5000
  );
  return (res.nodes ?? []).flatMap((node) => {
    const name = String(node.name?.value ?? '').replace(/\s+/g, ' ').trim();
    const disabled = node.properties?.some((p) => p.name === 'disabled' && p.value?.value === true);
    return node.ignored || disabled || !name || !node.backendDOMNodeId ? [] : [{ backendNodeId: node.backendDOMNodeId, name }];
  });
}

/**
 * Where to click on this option, only if it is really the one there. The browser's <option> is not
 * clickable.
 */
async function optionPoint(tabId: number, backendNodeId: number): Promise<{ x: number; y: number } | null> {
  type DomNode = { backendNodeId: number; localName?: string; attributes?: string[]; children?: DomNode[]; shadowRoots?: DomNode[] };
  const described = await sendRawCdpCommand<{ node?: DomNode }>(
    tabId, 'DOM.describeNode', { backendNodeId, depth: -1, pierce: true }, 3000
  ).catch(() => null);
  if (!described?.node || described.node.localName === 'option') return null;
  // Libraries mark a disabled option only by class, and the accessibility tree does not know.
  const attributes = described.node.attributes ?? [];
  if (/(?:^|[\s_-])disabled(?:\s|$)/i.test(attributes[attributes.indexOf('class') + 1] ?? '') && attributes.includes('class')) return null;
  const box = await cdpResolveAndScrollBackendNode(tabId, backendNodeId);
  if (!box.found || box.x === undefined || box.y === undefined) return null;
  // DOM.getNodeForLocation counts from the start of the document, not of the visible part.
  const metrics = await sendRawCdpCommand<{ cssLayoutViewport?: { pageX: number; pageY: number } }>(
    tabId, 'Page.getLayoutMetrics', {}, 3000
  );
  const hit = await sendRawCdpCommand<{ backendNodeId?: number }>(tabId, 'DOM.getNodeForLocation', {
    x: Math.round(box.x + (metrics.cssLayoutViewport?.pageX ?? 0)),
    y: Math.round(box.y + (metrics.cssLayoutViewport?.pageY ?? 0)),
  }, 3000).catch(() => null);
  const inside = (node: DomNode): boolean =>
    node.backendNodeId === hit?.backendNodeId || [...(node.children ?? []), ...(node.shadowRoots ?? [])].some(inside);
  return inside(described.node) ? { x: box.x, y: box.y } : null;
}

export type HiddenOption = { name: string; x: number; y: number } | { problem: string } | null;

/** Finds through the accessibility tree the option the DOM does not show. Does not click. */
export async function cdpFindHiddenOption(tabId: number, wanted: string, optionIndex?: number): Promise<HiddenOption> {
  const options = await listAxOptions(tabId);
  const clickable: Array<AxOption & { x: number; y: number }> = [];
  // Checks only the similar ones: the page may have thousands of options.
  for (const option of options.filter((o) => pickAxOption([o], wanted) !== null).slice(0, 20)) {
    const at = await optionPoint(tabId, option.backendNodeId);
    if (at) clickable.push({ ...option, ...at });
  }
  const pick = pickAxOption(clickable, wanted, optionIndex);
  if (!pick) return null;
  if ('same' in pick) return { problem: `${pick.same.length} options have this same name. Pass "optionIndex" to pick one.` };
  const chosen = clickable.find((o) => o.backendNodeId === pick.option.backendNodeId)!;
  // Checking the others may have scrolled the list.
  const at = clickable.length > 1 ? await optionPoint(tabId, chosen.backendNodeId) : chosen;
  return at ? { name: chosen.name, x: at.x, y: at.y } : null;
}

export async function cdpFocusBackendNode(tabId: number, backendNodeId: number): Promise<boolean> {
  await ensureDebuggerAttached(tabId);
  await sendRawCdpCommand(tabId, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }, 3000).catch(
    () => {}
  );
  const ok = await sendRawCdpCommand(tabId, 'DOM.focus', { backendNodeId }, 3000)
    .then(() => true)
    .catch(() => false);
  return ok;
}

interface RawCdpAxValue {
  type?: string;
  value?: unknown;
}

interface RawCdpAxProperty {
  name?: string;
  value?: RawCdpAxValue;
}

interface RawCdpAxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: RawCdpAxValue;
  name?: RawCdpAxValue;
  value?: RawCdpAxValue;
  properties?: RawCdpAxProperty[];
  backendDOMNodeId?: number;
}

const SKIP_AX_ROLES = new Set([
  'RootWebArea',
  'WebArea',
  'generic',
  'none',
  'presentation',
  'InlineTextBox',
  'StaticText',
  'LineBreak',
  'paragraph',
  'LayoutTable',
  'LayoutTableRow',
  'LayoutTableCell',
  'LabelText',
  'Legend',
  ' Ignored',
]);

const INTERACTIVE_OR_KEY_AX_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'slider',
  'spinbutton',
  'heading',
  'alert',
  'status',
  'dialog',
  'alertdialog',
  'row',
  'treeitem',
]);

/**
 * Fields with a value whose content is secret. Decides by the element's real attributes (type,
 * autocomplete, name, id), read through CDP, besides the accessible name.
 */
async function findSecretAxNodes(tabId: number, nodes: RawCdpAxNode[]): Promise<Set<number>> {
  const secret = new Set<number>();
  await Promise.all(
    nodes.map(async (node) => {
      const id = node?.backendDOMNodeId;
      if (!id || node.ignored || !node.value?.value) return;
      if (!/^(?:textbox|searchbox|combobox|spinbutton)$/i.test(String(node.role?.value ?? ''))) return;
      const described = await sendRawCdpCommand<{
        node?: { localName?: string; attributes?: string[] };
      }>(tabId, 'DOM.describeNode', { backendNodeId: id }, 3_000).catch(() => null);
      const el = described?.node;
      // Without the attributes there is no way to know: hide.
      if (!el) return void secret.add(id);
      if (el.localName !== 'input' && el.localName !== 'textarea') return;
      const attrs = new Map<string, string>();
      for (let i = 0; i + 1 < (el.attributes?.length ?? 0); i += 2) {
        attrs.set(el.attributes![i]!, el.attributes![i + 1]!);
      }
      const kind = secretFieldKind({
        tag: el.localName,
        type: attrs.get('type'),
        autocomplete: attrs.get('autocomplete'),
        names: [attrs.get('name'), attrs.get('id'), attrs.get('formcontrolname')],
        labels: [attrs.get('placeholder'), attrs.get('aria-label'), String(node.name?.value ?? '')],
      });
      if (kind) secret.add(id);
    })
  );
  return secret;
}

export async function cdpGetCompactAxTree(
  tabId: number,
  options: {
    containsText?: string;
    excludeText?: string;
    includeRefs?: boolean;
    limit?: number;
    offset?: number;
    maxItemChars?: number;
  } = {}
): Promise<{
  url: string;
  title: string;
  totalScanned: number;
  totalMatched: number;
  returned: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number;
  payload: PageText;
  cdpMs: number;
  axNodes: number;
}> {
  const t0 = Date.now();
  const tab = await ensureDebuggerAttached(tabId);
  const url = tab.url || 'about:blank';
  const title = tab.title || 'Untitled';
  const res = await sendRawCdpCommand<{ nodes?: RawCdpAxNode[] }>(
    tabId,
    'Accessibility.getFullAXTree',
    {},
    8_000
  );
  const rawNodes = Array.isArray(res?.nodes) ? res.nodes : [];
  const norm = (s: string): string =>
    s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const clean = (s: string): string => s.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  const sanitizeCell = (s: string): string => clean(s).replace(/\|/g, '/');
  const matchesExpr = (hay: string, expr: string): boolean => {
    const terms = expr
      .split('|')
      .map((t) => norm(t.trim()))
      .filter(Boolean);
    return terms.length === 0 || terms.some((t) => hay.includes(t));
  };

  let refStore = axRefsByTab.get(tabId);
  if (!refStore) {
    refStore = { byRef: new Map(), byBackendId: new Map(), nextId: 0 };
    axRefsByTab.set(tabId, refStore);
  }

  const assignRefs = options.includeRefs !== false;
  const limit = Math.min(200, Math.max(1, options.limit ?? 80));
  const offset = Math.max(0, options.offset ?? 0);
  const maxItemChars = Math.min(1000, Math.max(40, options.maxItemChars ?? 160));
  const containsExpr = options.containsText?.trim() || '';
  const excludeExpr = options.excludeText?.trim() || '';

  const matched: Array<{
    backendNodeId?: number;
    role: string;
    name: string;
    value: string;
    state: string;
  }> = [];

  const secretNodes = await findSecretAxNodes(tabId, rawNodes);

  for (const node of rawNodes) {
    if (!node || node.ignored) continue;
    const role = clean(String(node.role?.value ?? ''));
    if (!role || SKIP_AX_ROLES.has(role)) continue;
    const name = clean(String(node.name?.value ?? ''));
    const rawVal =
      node.value?.value !== undefined && node.value?.value !== null
        ? clean(String(node.value.value))
        : '';
    if (!INTERACTIVE_OR_KEY_AX_ROLES.has(role) && !name) continue;
    if ((role === 'row' || role === 'heading' || role === 'link' || role === 'button') && !name && !rawVal) {
      continue;
    }

    const flags: string[] = [];
    if (Array.isArray(node.properties)) {
      for (const prop of node.properties) {
        const pName = prop.name;
        const pVal = prop.value?.value;
        if (!pName || pVal === undefined || pVal === false || pVal === 'false') continue;
        if (pName === 'disabled') flags.push('disabled');
        else if (pName === 'checked') flags.push(`checked=${String(pVal)}`);
        else if (pName === 'expanded') flags.push(`expanded=${String(pVal)}`);
        else if (pName === 'selected' && pVal === true) flags.push('selected');
        else if (pName === 'required' && pVal === true) flags.push('required');
        else if (pName === 'invalid' && pVal !== 'false') flags.push(`invalid=${String(pVal)}`);
        else if (pName === 'readonly' && pVal === true) flags.push('readonly');
        else if (pName === 'modal' && pVal === true) flags.push('modal');
        else if (pName === 'focused' && pVal === true) flags.push('focused');
      }
    }
    const displayVal =
      rawVal && secretNodes.has(node.backendDOMNodeId ?? 0)
      ? '***'
      : rawVal.length > maxItemChars
        ? `${rawVal.slice(0, maxItemChars - 3)}...`
        : rawVal;
    const displayName =
      name.length > maxItemChars ? `${name.slice(0, maxItemChars - 3)}...` : name;
    const stateStr = flags.length > 0 ? flags.join(',') : 'ok';

    const blob = norm(`${role} ${displayName} ${displayVal} ${stateStr}`);
    if (containsExpr && !matchesExpr(blob, containsExpr)) continue;
    if (excludeExpr && matchesExpr(blob, excludeExpr)) continue;

    matched.push({
      backendNodeId:
        typeof node.backendDOMNodeId === 'number' && node.backendDOMNodeId > 0
          ? node.backendDOMNodeId
          : undefined,
      role,
      name: displayName,
      value: displayVal,
      state: stateStr,
    });
  }

  const safeOffset = Math.min(offset, matched.length);
  const lines: string[] = [];
  let bytes = 0;
  let returned = 0;

  for (let i = safeOffset; i < matched.length && returned < limit; i += 1) {
    const item = matched[i]!;
    let refCol = '-';
    if (assignRefs && item.backendNodeId !== undefined) {
      let existingRef = refStore.byBackendId.get(item.backendNodeId);
      if (!existingRef) {
        refStore.nextId += 1;
        existingRef = `ax${refStore.nextId}`;
        refStore.byBackendId.set(item.backendNodeId, existingRef);
      }
      refStore.byRef.set(existingRef, {
        backendNodeId: item.backendNodeId,
        role: item.role,
        name: item.name,
      });
      refCol = existingRef;
    }
    const cols = assignRefs
      ? [
          String(i + 1),
          refCol,
          sanitizeCell(item.role),
          sanitizeCell(item.name),
          sanitizeCell(item.value),
          item.state,
        ]
      : [
          String(i + 1),
          sanitizeCell(item.role),
          sanitizeCell(item.name),
          sanitizeCell(item.value),
          item.state,
        ];
    const line = cols.join(' | ');
    if (lines.length > 0 && bytes + line.length + 1 > 6800) break;
    bytes += line.length + 1;
    lines.push(line);
    returned += 1;
  }

  const nextOffset = safeOffset + returned;
  const hasMore = nextOffset < matched.length;
  const header = `mode=ax_tree axNodes=${rawNodes.length} matched=${matched.length} returned=${returned} offset=${safeOffset} hasMore=${hasMore}${hasMore ? ` nextOffset=${nextOffset}` : ''}`;
  const colHeader = assignRefs
    ? '# | ref | role | name | value | state'
    : '# | role | name | value | state';
  const cdpMs = Date.now() - t0;

  return {
    url,
    title,
    totalScanned: rawNodes.length,
    totalMatched: matched.length,
    returned,
    offset: safeOffset,
    hasMore,
    nextOffset,
    payload: new PageText(url, title, [header, colHeader, ...lines].join('\n')),
    cdpMs,
    axNodes: rawNodes.length,
  };
}

export async function cdpClick(
  tabId: number,
  x: number,
  y: number,
  button: 'left' | 'right' = 'left',
  clickCount = 1,
  /**
   * Target check, done twice. Before pressing, with the mouse already over it, because hovering can change
   * the label. And between press and release, because without animation frames (tab covered or still
   * painting) Chrome only delivers the move along with the press. If it returns false, the button is
   * released off the target and the page receives no click on it.
   */
  check?: () => Promise<boolean>
): Promise<void> {
  await ensureDebuggerAttached(tabId);
  if (Date.now() >= (skipHoverMoveUntil.get(tabId) ?? 0)) {
    try {
      await sendRawCdpCommand(
        tabId,
        'Input.dispatchMouseEvent',
        {
          type: 'mouseMoved',
          x,
          y,
          pointerType: 'mouse',
        },
        60
      );
    } catch {
      // Occluded/background renderer: cache for 30s so subsequent clicks skip the hover stall.
      skipHoverMoveUntil.set(tabId, Date.now() + 30_000);
    }
  }
  if (check && !(await check())) return;
  const buttons = button === 'right' ? 2 : 1;
  for (let i = 1; i <= clickCount; i++) {
    await sendRawCdpCommand(
      tabId,
      'Input.dispatchMouseEvent',
      {
        type: 'mousePressed',
        x,
        y,
        button,
        buttons,
        clickCount: i,
        pointerType: 'mouse',
      },
      6_000
    );
    let stillOk = true;
    let checkError: unknown;
    if (check) {
      stillOk = await check().catch((err: unknown) => {
        checkError = err;
        return false;
      });
    }
    await sendRawCdpCommand(
      tabId,
      'Input.dispatchMouseEvent',
      {
        type: 'mouseReleased',
        x: stillOk ? x : -10,
        y: stillOk ? y : -10,
        button,
        buttons: 0,
        clickCount: i,
        pointerType: 'mouse',
      },
      6_000
    );
    if (checkError) throw checkError;
    if (!stillOk) return;
  }
}

export async function cdpInsertText(tabId: number, text: string): Promise<void> {
  await sendCdpCommand(tabId, 'Input.insertText', { text });
}

export async function cdpSelectAllAndDelete(
  tabId: number,
  /** Check immediately before each key. Throws to interrupt. */
  beforeKey?: () => void
): Promise<void> {
  await cdpPressKey(tabId, 'a', ['ctrl'], beforeKey);
  await cdpPressKey(tabId, 'Backspace', [], beforeKey);
}

export async function cdpTypeCharByChar(
  tabId: number,
  text: string,
  /**
   * Check before each key: the person may have stopped everything, and the page may move focus in the
   * middle of typing and receive Enter or Space on another element. Throws to interrupt.
   */
  beforeKey?: (key: string) => Promise<void>,
  delayMs = 12
): Promise<void> {
  await ensureDebuggerAttached(tabId);
  const PUNCT_VK: Record<string, { code: string; vk: number; shift?: boolean }> = {
    '.': { code: 'Period', vk: 190 },
    ',': { code: 'Comma', vk: 188 },
    '-': { code: 'Minus', vk: 189 },
    _: { code: 'Minus', vk: 189, shift: true },
    '/': { code: 'Slash', vk: 191 },
    ';': { code: 'Semicolon', vk: 186 },
    ':': { code: 'Semicolon', vk: 186, shift: true },
    '=': { code: 'Equal', vk: 187 },
    '+': { code: 'Equal', vk: 187, shift: true },
  };

  for (const ch of Array.from(text)) {
    if (ch === '\r') continue;
    await beforeKey?.(ch === '\n' ? 'Enter' : ch);
    if (ch === '\n') {
      await dispatchRawKey(tabId, 'Enter');
    } else if (/^[a-z0-9 ]$/.test(ch)) {
      await dispatchRawKey(tabId, ch);
    } else if (/^[A-Z]$/.test(ch)) {
      await dispatchRawKey(tabId, ch, ['shift']);
    } else if (PUNCT_VK[ch]) {
      const p = PUNCT_VK[ch]!;
      const modifiers = p.shift ? 8 : 0;
      await sendRawCdpCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: ch,
        code: p.code,
        modifiers,
        windowsVirtualKeyCode: p.vk,
        nativeVirtualKeyCode: p.vk,
      });
      await sendRawCdpCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'char',
        text: ch,
        unmodifiedText: ch,
        key: ch,
        modifiers,
      });
      await sendRawCdpCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: ch,
        code: p.code,
        modifiers,
        windowsVirtualKeyCode: p.vk,
        nativeVirtualKeyCode: p.vk,
      });
    } else {
      // Accented or non-standard printable chars: send keyDown(vk=0) + char + keyUp(vk=0)
      await sendRawCdpCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'rawKeyDown',
        key: ch,
        windowsVirtualKeyCode: 0,
      });
      await sendRawCdpCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'char',
        text: ch,
        unmodifiedText: ch,
        key: ch,
      });
      await sendRawCdpCommand(tabId, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: ch,
        windowsVirtualKeyCode: 0,
      });
    }
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

export async function cdpSetFileInputFiles(
  tabId: number,
  marker: string,
  files: string[],
  /** Check immediately before delivering the files. Throws to interrupt. */
  beforeSend?: () => void
): Promise<void> {
  await sendCdpCommand(tabId, 'DOM.enable');
  const doc = await sendCdpCommand<{ root: { nodeId: number } }>(
    tabId,
    'DOM.getDocument',
    { depth: 0, pierce: true }
  );
  const selector = `input[data-levitate-upload-target="${marker}"]`;
  const queried = await sendCdpCommand<{ nodeId?: number }>(tabId, 'DOM.querySelector', {
    nodeId: doc.root.nodeId,
    selector,
  });
  let nodeId = queried?.nodeId ?? 0;

  if (nodeId === 0) {
    const search = await sendCdpCommand<{ searchId: string; resultCount: number }>(
      tabId,
      'DOM.performSearch',
      {
        query: `[data-levitate-upload-target="${marker}"]`,
        includeUserAgentShadowDOM: false,
      }
    );
    try {
      if (search.resultCount > 0) {
        const res = await sendCdpCommand<{ nodeIds: number[] }>(
          tabId,
          'DOM.getSearchResults',
          { searchId: search.searchId, fromIndex: 0, toIndex: 1 }
        );
        nodeId = res.nodeIds?.[0] ?? 0;
      }
    } finally {
      await sendCdpCommand(tabId, 'DOM.discardSearchResults', {
        searchId: search.searchId,
      }).catch(() => {});
    }
  }

  if (nodeId === 0) {
    throw new Error('Could not locate tagged <input type="file"> element via CDP.');
  }

  beforeSend?.();
  await sendCdpCommand(tabId, 'DOM.setFileInputFiles', { nodeId, files });
}

interface KeyDef {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
}

const KEY_DEFS: Record<string, KeyDef> = {
  enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
  tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
  space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
  home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
  end: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
};

function resolveKeyDef(rawKey: string): KeyDef {
  const lower = rawKey.toLowerCase();
  if (KEY_DEFS[lower]) {
    return KEY_DEFS[lower]!;
  }
  if (rawKey.length === 1) {
    const upper = rawKey.toUpperCase();
    // Only letters and numbers have their own code as key: 35 ("#") would be End, and 46 (".") would be
    // Delete.
    const charCode = /^[A-Z0-9]$/.test(upper) ? upper.charCodeAt(0) : 0;
    return {
      key: rawKey,
      code: /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(upper) ? `Digit${upper}` : rawKey,
      windowsVirtualKeyCode: charCode,
    };
  }
  return { key: rawKey, code: rawKey, windowsVirtualKeyCode: 0 };
}

async function dispatchRawKey(
  tabId: number,
  rawKey: string,
  modifiers: Array<'ctrl' | 'alt' | 'shift' | 'meta'> = []
): Promise<void> {
  const def = resolveKeyDef(rawKey);
  let modMask = 0;
  for (const mod of modifiers) {
    if (mod === 'alt') modMask |= 1;
    if (mod === 'ctrl') modMask |= 2;
    if (mod === 'meta') modMask |= 4;
    if (mod === 'shift') modMask |= 8;
  }

  await sendRawCdpCommand(tabId, 'Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: def.key,
    code: def.code,
    modifiers: modMask,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
    nativeVirtualKeyCode: def.windowsVirtualKeyCode,
  });

  if (def.key === 'Enter' || def.key === ' ' || def.key.length === 1) {
    await sendRawCdpCommand(tabId, 'Input.dispatchKeyEvent', {
      type: 'char',
      text: def.key === 'Enter' ? '\r' : def.key,
      modifiers: modMask,
    });
  }

  await sendRawCdpCommand(tabId, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: def.key,
    code: def.code,
    modifiers: modMask,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
    nativeVirtualKeyCode: def.windowsVirtualKeyCode,
  });
}

export async function cdpPressKey(
  tabId: number,
  rawKey: string,
  modifiers: Array<'ctrl' | 'alt' | 'shift' | 'meta'> = [],
  /** Check immediately before pressing. Throws to interrupt. */
  beforeKey?: () => void
): Promise<void> {
  await ensureDebuggerAttached(tabId);
  beforeKey?.();
  await dispatchRawKey(tabId, rawKey, modifiers);
}

export interface ScreenshotCaptureOptions {
  maxWidth?: number;
  scale?: number;
  clip?: { x: number; y: number; width: number; height: number };
}

export async function cdpCaptureScreenshot(
  tabId: number,
  format: 'jpeg' | 'png' = 'jpeg',
  fullPage = false,
  viewport?: { width: number; height: number; devicePixelRatio: number; scrollX?: number; scrollY?: number },
  options?: ScreenshotCaptureOptions
): Promise<{
  base64: string;
  mimeType: 'image/png' | 'image/jpeg';
  imageWidth: number;
  imageHeight: number;
  imageScale: number;
  fallbackViewport?: boolean;
  /** The fallback capture had to show the tab in the group's window. */
  tabShown?: boolean;
}> {
  const params: Record<string, unknown> = {
    format,
    fromSurface: true,
  };
  if (format === 'jpeg') {
    params.quality = 65;
    params.optimizeForSpeed = true;
  }
  const dpr = viewport && viewport.devicePixelRatio > 0 ? viewport.devicePixelRatio : 1;
  const resolveScale = (baseW: number): number => {
    if (typeof options?.scale === 'number') {
      return Math.min(1, Math.max(0.25, options.scale));
    }
    if (typeof options?.maxWidth === 'number' && baseW > options.maxWidth) {
      return Math.max(0.25, options.maxWidth / baseW);
    }
    return 1;
  };

  let imageWidth = viewport?.width ?? 0;
  let imageHeight = viewport?.height ?? 0;
  let imageScale = 1;

  if (options?.clip) {
    const baseW = Math.max(1, Math.round(options.clip.width));
    const baseH = Math.max(1, Math.round(options.clip.height));
    imageScale = resolveScale(baseW);
    params.clip = {
      x: Math.max(0, Math.round(options.clip.x)),
      y: Math.max(0, Math.round(options.clip.y)),
      width: baseW,
      height: baseH,
      scale: imageScale / dpr,
    };
    imageWidth = Math.max(1, Math.round(baseW * imageScale));
    imageHeight = Math.max(1, Math.round(baseH * imageScale));
  } else if (fullPage) {
    params.captureBeyondViewport = true;
  } else if (viewport && viewport.width > 0 && viewport.height > 0) {
    imageScale = resolveScale(viewport.width);
    imageWidth = Math.max(1, Math.round(viewport.width * imageScale));
    imageHeight = Math.max(1, Math.round(viewport.height * imageScale));
    if (imageScale < 0.999 || dpr > 1) {
      params.clip = {
        x: Math.max(0, Math.round(viewport.scrollX ?? 0)),
        y: Math.max(0, Math.round(viewport.scrollY ?? 0)),
        width: viewport.width,
        height: viewport.height,
        scale: imageScale / dpr,
      };
    }
  }

  const timeoutMs = fullPage ? 12_000 : 4_500;
  try {
    const nudge = setInterval(() => void waker.redraw(tabId).catch(() => {}), CAPTURE_NUDGE_MS);
    const result = await Promise.race([
      sendCdpCommand<{ data: string }>(tabId, 'Page.captureScreenshot', params),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error(`CDP screenshot timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]).finally(() => clearInterval(nudge));
    return {
      base64: result.data,
      mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
      imageWidth,
      imageHeight,
      imageScale,
    };
  } catch (err) {
    if (!options?.clip) {
      // The fallback only photographs the tab in front. If it is one of the person's, it refuses.
      const tabShown = (await showTab(tabId, { force: false })) === 'shown';
      const dataUrl = await captureVisibleTabGuarded(tabId, {
        assertTab: assertTabInManagedGroup,
        capture: (windowId) =>
          chrome.tabs.captureVisibleTab(windowId, {
            format,
            ...(format === 'jpeg' ? { quality: 65 } : {}),
          }),
        watchActivation: (windowId, onChange) => {
          const listener = (info: chrome.tabs.OnActivatedInfo) => {
            if (info.windowId === windowId) onChange();
          };
          chrome.tabs.onActivated.addListener(listener);
          return () => chrome.tabs.onActivated.removeListener(listener);
        },
      });
      const base64 = dataUrl.includes(',') ? dataUrl.split(',', 2)[1] || '' : dataUrl;
      if (base64) {
        return {
          base64,
          mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
          imageWidth: viewport?.width ?? 0,
          imageHeight: viewport?.height ?? 0,
          imageScale: 1,
          ...(fullPage ? { fallbackViewport: true } : {}),
          ...(tabShown ? { tabShown } : {}),
        };
      }
    }
    throw err;
  }
}
