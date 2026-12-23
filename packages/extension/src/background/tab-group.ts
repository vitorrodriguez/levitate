import {
  validateNavigationUrl,
  type GroupStatus,
  type GroupTabInfo,
} from '@agy-chrome/shared';
import {
  loadExtensionSettings,
  type ExtensionSettings,
} from '../shared/storage.js';
import { findBlockedRule, redactBlockedUrl } from './blocked-domain.js';
import { groupMembers } from './group-members.js';

const SESSION_GROUP_KEY = 'agy_managed_group_id';
let cachedGroupId: number | null | undefined = undefined;

if (typeof chrome !== 'undefined') {
  chrome.tabGroups?.onRemoved?.addListener((group) => {
    if (group.id === cachedGroupId) {
      cachedGroupId = null;
      groupMembers.replaceAll([]);
    }
  });
  chrome.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
    if (changeInfo.groupId === undefined) return;
    const note = (managedId: number | null) => {
      if (managedId !== null && changeInfo.groupId === managedId) groupMembers.add(tabId);
      else groupMembers.remove(tabId);
    };
    if (typeof cachedGroupId === 'number') note(cachedGroupId);
    else void getManagedGroupId().then(note, () => {});
  });
  chrome.tabs?.onRemoved?.addListener((tabId) => groupMembers.remove(tabId));
  chrome.windows?.onRemoved?.addListener(() => {
    cachedGroupId = undefined;
  });
}

export class TabGroupSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TabGroupSecurityError';
  }
}

/** The tab is in the group, but shows (or is opening) a domain blocked by the person. */
export class BlockedDomainError extends TabGroupSecurityError {
  constructor(tabId: number, rule: string) {
    super(
      `BLOCKED_DOMAIN: Tab ${tabId} is showing or loading a domain blocked in Levitate settings (${rule}). Nothing was read or changed there. Close it with chrome_close_tab, or navigate it to an allowed URL.`
    );
    this.name = 'BlockedDomainError';
  }
}

// Consulted on every tab operation: kept in memory and updated when the settings change.
let cachedBlockedDomains: string[] | null = null;

export function setBlockedDomains(domains: string[]): void {
  cachedBlockedDomains = [...domains];
}

/** Version without waiting, for Chrome events. Valid after the first use of the settings. */
export function isBlockedUrlCached(...urls: Array<string | undefined>): boolean {
  return findBlockedRule(urls, cachedBlockedDomains ?? []) !== null;
}

async function getBlockedDomains(): Promise<string[]> {
  if (!cachedBlockedDomains) {
    cachedBlockedDomains = [...(await loadExtensionSettings()).blockedDomains];
  }
  return cachedBlockedDomains;
}

async function setManagedGroupId(groupId: number): Promise<void> {
  cachedGroupId = groupId;
  await chrome.storage.session.set({ [SESSION_GROUP_KEY]: groupId });
}

/**
 * Chrome can keep running in the background (e.g. "continue running background apps", remote sessions) with
 * zero browser windows. In that state every API that falls back to the "current window" (tabs.create /
 * tabs.group without windowId, tabs.query with currentWindow/lastFocusedWindow, ...) rejects with "No
 * current window". Always resolve an explicit normal window instead of relying on that fallback.
 */
async function listNormalWindows(): Promise<chrome.windows.Window[]> {
  try {
    return await chrome.windows.getAll({ windowTypes: ['normal'] });
  } catch {
    return [];
  }
}

async function hasNormalWindow(): Promise<boolean> {
  return (await listNormalWindows()).length > 0;
}

/** Picks the last focused normal window, falling back to any open normal window. */
async function pickNormalWindowId(): Promise<number | undefined> {
  try {
    const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    if (typeof last.id === 'number') return last.id;
  } catch {
    // No focused window (Chrome in background): fall through.
  }
  const windows = await listNormalWindows();
  const focused = windows.find((w) => w.focused) || windows[0];
  return typeof focused?.id === 'number' ? focused.id : undefined;
}

export async function getManagedGroupId(preferredTitle?: string): Promise<number | null> {
  if (typeof cachedGroupId === 'number') {
    return cachedGroupId;
  }

  // Tab groups only live inside open windows: with no window there is no managed group, and querying would
  // only surface "No current window" errors.
  if (!(await hasNormalWindow())) {
    cachedGroupId = null;
    return null;
  }
  const stored = await chrome.storage.session.get(SESSION_GROUP_KEY);
  const candidate = stored[SESSION_GROUP_KEY];
  if (typeof candidate === 'number') {
    try {
      await chrome.tabGroups.get(candidate);
      cachedGroupId = candidate;
      return candidate;
    } catch {
      await chrome.storage.session.remove(SESSION_GROUP_KEY);
    }
  }

  // Fallback after extension reload (chrome.storage.session is cleared): rediscover the open Chrome tab
  // group that has exactly the configured title. Chrome's own search by title takes `*` and `?` as
  // wildcards, and would hand over a personal group.
  const title = preferredTitle || (await loadExtensionSettings()).groupTitle;
  let existing: chrome.tabGroups.TabGroup[] = [];
  try {
    existing = (await chrome.tabGroups.query({})).filter((group) => group.title === title);
  } catch {
    cachedGroupId = null;
    return null;
  }
  const firstMatch = existing[0];
  if (firstMatch && typeof firstMatch.id === 'number') {
    await setManagedGroupId(firstMatch.id);
    return firstMatch.id;
  }
  cachedGroupId = null;
  return null;
}

/**
 * Entry door of every tab operation: requires it to be in the group and off a blocked domain, now. Also
 * applies to a click that navigates and to a tab dragged into the group.
 */
export async function assertTabInManagedGroup(tabId: number): Promise<chrome.tabs.Tab> {
  const tab = await assertTabMembership(tabId);
  const rule = findBlockedRule([tab.url, tab.pendingUrl], await getBlockedDomains());
  if (rule) throw new BlockedDomainError(tabId, rule);
  return tab;
}

/**
 * Group membership only. Serves to close the tab or take it off a blocked domain; never to read or act on
 * the page.
 */
export async function assertTabMembership(tabId: number): Promise<chrome.tabs.Tab> {
  let groupId = await getManagedGroupId();
  let tab: chrome.tabs.Tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    throw new TabGroupSecurityError(`Tab ${tabId} no longer exists.`);
  }

  if (
    groupId !== null &&
    tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE &&
    tab.groupId === groupId
  ) {
    return tab;
  }

  // Revalidate once if the in-memory group cache may be stale (e.g. group recreated or removed).
  if (cachedGroupId !== undefined) {
    cachedGroupId = undefined;
    groupId = await getManagedGroupId();
    if (
      groupId !== null &&
      tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE &&
      tab.groupId === groupId
    ) {
      return tab;
    }
  }

  if (groupId === null) {
    throw new TabGroupSecurityError(
      'No active Levitate Tab Group exists yet. Call chrome_open_tab, drag a tab into the "Levitate" group in Chrome, or click the Levitate extension icon on that tab to adopt it.'
    );
  }
  throw new TabGroupSecurityError(
    `Security violation blocked: Tab ${tabId} is outside the isolated Levitate Tab Group. Drag the tab into the "Levitate" tab group in Chrome or click the Levitate extension icon on that tab to adopt it.`
  );
}

function toGroupTabInfo(tab: chrome.tabs.Tab, blockedDomains: readonly string[] = []): GroupTabInfo {
  const blocked = findBlockedRule([tab.url, tab.pendingUrl], blockedDomains) !== null;
  const url = tab.url || tab.pendingUrl || '';
  return {
    tabId: tab.id ?? -1,
    title: blocked ? '(blocked domain)' : tab.title || 'Untitled',
    url: blocked ? redactBlockedUrl(url) : url,
    active: Boolean(tab.active),
    windowId: tab.windowId,
  };
}

export async function listGroupTabs(): Promise<GroupTabInfo[]> {
  const groupId = await getManagedGroupId();
  if (groupId === null) {
    return [];
  }
  const tabs = await chrome.tabs.query({ groupId });
  const blockedDomains = await getBlockedDomains();
  groupMembers.replaceAll(tabs.flatMap((t) => (typeof t.id === 'number' ? [t.id] : [])));
  return tabs
    .filter((t) => typeof t.id === 'number')
    .sort((a, b) => a.index - b.index)
    .map((t) => toGroupTabInfo(t, blockedDomains));
}

export async function ensureTabGrouped(
  tabId: number,
  settings: ExtensionSettings
): Promise<number> {
  const groupId = await groupTab(tabId, settings);
  groupMembers.add(tabId);
  return groupId;
}

async function groupTab(tabId: number, settings: ExtensionSettings): Promise<number> {
  const existingGroupId = await getManagedGroupId(settings.groupTitle);
  if (existingGroupId !== null) {
    try {
      const groupedId = await chrome.tabs.group({
        groupId: existingGroupId,
        tabIds: [tabId],
      });
      return groupedId;
    } catch {
      cachedGroupId = undefined;
      await chrome.storage.session.remove(SESSION_GROUP_KEY).catch(() => {});
    }
  }

  // Without createProperties.windowId Chrome uses the "current window", which does not exist when Chrome
  // runs windowless in the background ("No current window").
  const tab = await chrome.tabs.get(tabId);
  const newGroupId = await chrome.tabs.group({
    tabIds: [tabId],
    createProperties: { windowId: tab.windowId },
  });
  await chrome.tabGroups.update(newGroupId, {
    title: settings.groupTitle,
    color: settings.groupColor,
    collapsed: false,
  });
  await setManagedGroupId(newGroupId);
  return newGroupId;
}

export async function syncManagedGroupAppearance(
  settings: ExtensionSettings
): Promise<void> {
  const groupId = await getManagedGroupId(settings.groupTitle);
  if (groupId === null) return;
  try {
    await chrome.tabGroups.update(groupId, {
      title: settings.groupTitle,
      color: settings.groupColor,
    });
  } catch {
    // Group may have closed concurrently
  }
}

export async function openTabInGroup(
  rawUrl: string | undefined,
  active: boolean,
  settings: ExtensionSettings
): Promise<GroupTabInfo> {
  let targetUrl = 'about:blank';
  if (rawUrl && rawUrl.trim().length > 0) {
    const check = validateNavigationUrl(rawUrl, settings.blockedDomains);
    if (!check.allowed || !check.normalizedUrl) {
      throw new TabGroupSecurityError(check.reason || 'Blocked URL');
    }
    targetUrl = check.normalizedUrl;
  }

  const groupId = await getManagedGroupId(settings.groupTitle);
  let createWindowId: number | undefined;
  if (groupId !== null) {
    const groupTabs = await chrome.tabs.query({ groupId });
    createWindowId = groupTabs[0]?.windowId;
  }

  let tab: chrome.tabs.Tab | undefined;
  if (createWindowId === undefined) {
    createWindowId = await pickNormalWindowId();
  }
  return groupMembers.whileOpening(async () => {
    if (createWindowId === undefined) {
      // Chrome is running in the background with no browser window: open one, behind whatever the person is
      // using.
      const win = await chrome.windows.create({ url: targetUrl, focused: active, type: 'normal' });
      tab = win?.tabs?.[0];
      if (!tab && typeof win?.id === 'number') {
        [tab] = await chrome.tabs.query({ windowId: win.id });
      }
    } else {
      tab = await chrome.tabs.create({
        url: targetUrl,
        active,
        windowId: createWindowId,
      });
    }

    if (!tab || typeof tab.id !== 'number') {
      throw new Error('Chrome failed to assign an ID to the newly opened tab.');
    }

    await ensureTabGrouped(tab.id, settings);
    const refreshed = await chrome.tabs.get(tab.id);
    return toGroupTabInfo(refreshed);
  });
}

function isAdoptableBlankTabUrl(rawUrl: string): boolean {
  const normalized = rawUrl.trim().toLowerCase().replace(/\/+$/, '');
  return (
    normalized === '' ||
    normalized === 'about:blank' ||
    normalized === 'chrome://newtab' ||
    normalized === 'chrome://new-tab-page'
  );
}

export async function adoptActiveTabIntoGroup(
  settings: ExtensionSettings
): Promise<GroupTabInfo> {
  const windowId = await pickNormalWindowId();
  if (windowId === undefined) {
    throw new Error(
      'No Chrome window is open (Chrome is running in the background). Use chrome_open_tab to open one.'
    );
  }
  const [activeTab] = await chrome.tabs.query({ active: true, windowId });
  if (!activeTab || typeof activeTab.id !== 'number') {
    throw new Error('No active Chrome tab found in the focused window.');
  }
  const url = activeTab.url || activeTab.pendingUrl || '';
  if (!isAdoptableBlankTabUrl(url)) {
    const check = validateNavigationUrl(url, settings.blockedDomains);
    if (!check.allowed) {
      throw new TabGroupSecurityError(
        `Cannot adopt restricted tab (${url}): ${check.reason}`
      );
    }
  }
  await ensureTabGrouped(activeTab.id, settings);
  const updated = await chrome.tabs.get(activeTab.id);
  return toGroupTabInfo(updated);
}

export async function adoptSpecificTabIntoGroup(
  tab: chrome.tabs.Tab | undefined,
  settings: ExtensionSettings
): Promise<GroupTabInfo | null> {
  if (!tab || typeof tab.id !== 'number') {
    return null;
  }
  const managedId = await getManagedGroupId(settings.groupTitle);
  if (managedId !== null && tab.groupId === managedId) {
    return toGroupTabInfo(tab);
  }
  const url = tab.url || tab.pendingUrl || '';
  if (!isAdoptableBlankTabUrl(url)) {
    const check = validateNavigationUrl(url, settings.blockedDomains);
    if (!check.allowed) {
      return null;
    }
  }
  await ensureTabGrouped(tab.id, settings);
  const updated = await chrome.tabs.get(tab.id);
  return toGroupTabInfo(updated);
}

export type ShowTabOutcome = 'already_active' | 'shown' | 'person_tab';

/**
 * The only place where the agent's work changes the visible tab or brings the window.
 *
 * Without `force`, it only switches if the window's active tab already belongs to the group: if it is one
 * of the person's tabs, returns 'person_tab' and nothing changes. `force` is for what the person asked for:
 * follow mode turned on or `focusWindow`.
 */
export async function showTab(
  tabId: number,
  options: { force: boolean; focusWindow?: boolean }
): Promise<ShowTabOutcome> {
  const tab = await assertTabMembership(tabId);
  if (!tab.active && !options.force) {
    const [current] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
    if (!current || current.groupId !== tab.groupId) return 'person_tab';
  }
  if (!tab.active) await chrome.tabs.update(tabId, { active: true });
  if (options.focusWindow) await chrome.windows.update(tab.windowId, { focused: true });
  return tab.active ? 'already_active' : 'shown';
}

/**
 * Is the person looking at this tab? Being the active one is not enough: the window may be behind another
 * or another program.
 */
export async function isTabInView(tabId: number): Promise<boolean> {
  const tab = await chrome.tabs.get(tabId);
  return tab.active && (await chrome.windows.get(tab.windowId)).focused;
}

/**
 * Without `tabId` in the request, the last tab this conversation used counts (`preferredTabId`). The active
 * tab only decides when the conversation has not used any yet: it is the one the person is viewing.
 */
export async function getTargetTabId(
  requestedTabId?: number,
  options: { allowBlockedDomain?: boolean; preferredTabId?: number; onlyPreferred?: boolean } = {}
): Promise<number> {
  const assertTab = options.allowBlockedDomain ? assertTabMembership : assertTabInManagedGroup;
  if (typeof requestedTabId === 'number') {
    await assertTab(requestedTabId);
    return requestedTabId;
  }
  const tabs = await listGroupTabs();
  if (tabs.length === 0) {
    throw new TabGroupSecurityError(
      'No tabs in the Levitate Tab Group. Call chrome_open_tab, drag the tab into the "Levitate" tab group in Chrome, or click the Levitate extension icon on that tab to adopt it.'
    );
  }
  const preferred = tabs.find((t) => t.tabId === options.preferredTabId);
  if (!preferred && options.onlyPreferred && options.preferredTabId !== undefined) {
    throw new TabGroupSecurityError(
      `Tab ${options.preferredTabId}, used by this chat, was closed or left the Levitate group. Pick another one with chrome_list_group_tabs and pass its tabId, or open one with chrome_open_tab.`
    );
  }
  const target = (
    preferred ||
    tabs.find((t) => t.active) ||
    tabs[0]!
  ).tabId;
  await assertTab(target);
  return target;
}

export async function getGroupStatus(
  settings: ExtensionSettings
): Promise<GroupStatus> {
  const groupId = await getManagedGroupId(settings.groupTitle);
  const tabs = await listGroupTabs();
  const active = tabs.find((t) => t.active) || tabs[0] || null;
  return {
    groupId,
    groupTitle: settings.groupTitle,
    groupColor: settings.groupColor,
    safetyMode: settings.safetyMode,
    maxGroupTabs: settings.maxGroupTabs,
    activeTabId: active ? active.tabId : null,
    tabs,
  };
}
