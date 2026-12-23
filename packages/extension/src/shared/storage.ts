import {
  DEFAULT_BRIDGE_PORT,
  DEFAULT_GROUP_COLOR,
  DEFAULT_GROUP_TITLE,
  DEFAULT_MAX_GROUP_TABS,
  MAX_MAX_GROUP_TABS,
  MIN_MAX_GROUP_TABS,
  isConversationId,
  isModelName,
  type ActionStep,
  type SafetyMode,
  type TabGroupColor,
} from '@agy-chrome/shared';
import type { ChatMessage, LegacyStep } from './conversation.js';

export type ThemeChoice = 'system' | 'light' | 'dark';

export const THEME_COLORS = ['signal', 'bottle', 'plum'] as const;
export type ThemeColor = (typeof THEME_COLORS)[number];
export const isThemeColor = (value: unknown): value is ThemeColor => THEME_COLORS.includes(value as ThemeColor);

export const TEXT_SIZES = ['compact', 'normal', 'large'] as const;
export type TextSize = (typeof TEXT_SIZES)[number];
export const isTextSize = (value: unknown): value is TextSize => TEXT_SIZES.includes(value as TextSize);

export function isThemeChoice(value: unknown): value is ThemeChoice {
  return value === 'system' || value === 'light' || value === 'dark';
}

export interface ExtensionSettings {
  bridgePort: number;
  token: string;
  safetyMode: SafetyMode;
  /** Keep Turbo on after Chrome closes. Off on a new installation. */
  turboPersist: boolean;
  groupTitle: string;
  groupColor: TabGroupColor;
  /** Panel theme. `system` follows the computer's. */
  theme: ThemeChoice;
  /** Family of colors, in light and in dark. */
  themeColor: ThemeColor;
  textSize: TextSize;
  maxGroupTabs: number;
  blockedDomains: string[];
  useSandbox: boolean;
  selectedModel: string;
  /** Follow the tab in use: Chrome shows the tab the agent is working on. */
  followActiveTab: boolean;
  /** Check for a new version on its own, at most once a day. */
  checkUpdates: boolean;
  brandMigrated?: boolean;
}

export const DEFAULT_EXTENSION_SETTINGS: ExtensionSettings = {
  bridgePort: DEFAULT_BRIDGE_PORT,
  token: '',
  safetyMode: 'confirm_sensitive',
  turboPersist: false,
  groupTitle: DEFAULT_GROUP_TITLE,
  groupColor: DEFAULT_GROUP_COLOR,
  theme: 'system',
  themeColor: 'signal',
  textSize: 'normal',
  maxGroupTabs: DEFAULT_MAX_GROUP_TABS,
  blockedDomains: [],
  useSandbox: true,
  selectedModel: '',
  followActiveTab: false,
  checkUpdates: true,
};

const STORAGE_KEY = 'agy_bridge_settings';
/** Present while the Chrome in which Turbo was turned on stays open. */
const TURBO_SESSION_KEY = 'levitate_turbo_session';

/**
 * Security mode in effect now. Without turboPersist, Turbo lasts until Chrome closes and goes back to
 * asking confirmation for what is sensitive. Whoever already used Turbo before this setting existed (field
 * absent) keeps it on, as it was.
 */
export function resolveTurbo(
  raw: { safetyMode: SafetyMode; turboPersist?: unknown },
  turboSessionActive: boolean
): { safetyMode: SafetyMode; turboPersist: boolean } {
  const turboPersist =
    typeof raw.turboPersist === 'boolean' ? raw.turboPersist : raw.safetyMode === 'group_auto';
  const expired = raw.safetyMode === 'group_auto' && !turboPersist && !turboSessionActive;
  return { safetyMode: expired ? 'confirm_sensitive' : raw.safetyMode, turboPersist };
}

/**
 * Until version 0.8 these characters were wildcards for Chrome: the group of the person was taken and
 * even renamed to `*`. A title with them, saved back then, cannot find that group again.
 */
export function isGroupTitle(title: string): boolean {
  return title.trim().length > 0 && !/[*?\\]/.test(title);
}

export async function loadExtensionSettings(): Promise<ExtensionSettings> {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const raw = (stored[STORAGE_KEY] || {}) as Partial<ExtensionSettings>;
  const rawTitle =
    typeof raw.groupTitle === 'string' && isGroupTitle(raw.groupTitle)
      ? raw.groupTitle.trim()
      : DEFAULT_EXTENSION_SETTINGS.groupTitle;
  const shouldMigrateBrand = !raw.brandMigrated && rawTitle === 'AGY';
  const turbo = resolveTurbo(
    {
      safetyMode:
        raw.safetyMode === 'confirm_all' ||
        raw.safetyMode === 'confirm_sensitive' ||
        raw.safetyMode === 'group_auto'
          ? raw.safetyMode
          : DEFAULT_EXTENSION_SETTINGS.safetyMode,
      turboPersist: raw.turboPersist,
    },
    Boolean((await chrome.storage.session.get(TURBO_SESSION_KEY))[TURBO_SESSION_KEY])
  );

  const resolved: ExtensionSettings = {
    bridgePort:
      typeof raw.bridgePort === 'number' && raw.bridgePort > 0 && raw.bridgePort <= 65535
        ? raw.bridgePort
        : DEFAULT_EXTENSION_SETTINGS.bridgePort,
    token: typeof raw.token === 'string' ? raw.token.trim() : '',
    safetyMode: turbo.safetyMode,
    turboPersist: turbo.turboPersist,
    groupTitle: shouldMigrateBrand ? DEFAULT_GROUP_TITLE : rawTitle,
    groupColor: raw.groupColor || DEFAULT_EXTENSION_SETTINGS.groupColor,
    theme: isThemeChoice(raw.theme) ? raw.theme : DEFAULT_EXTENSION_SETTINGS.theme,
    themeColor: isThemeColor(raw.themeColor) ? raw.themeColor : DEFAULT_EXTENSION_SETTINGS.themeColor,
    textSize: isTextSize(raw.textSize) ? raw.textSize : DEFAULT_EXTENSION_SETTINGS.textSize,
    maxGroupTabs:
      typeof raw.maxGroupTabs === 'number' && Number.isFinite(raw.maxGroupTabs)
        ? Math.min(MAX_MAX_GROUP_TABS, Math.max(MIN_MAX_GROUP_TABS, Math.round(raw.maxGroupTabs)))
        : DEFAULT_EXTENSION_SETTINGS.maxGroupTabs,
    blockedDomains: Array.isArray(raw.blockedDomains)
      ? raw.blockedDomains.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
      : [],
    useSandbox: typeof raw.useSandbox === 'boolean' ? raw.useSandbox : true,
    selectedModel: isModelName(raw.selectedModel) ? raw.selectedModel : '',
    followActiveTab: raw.followActiveTab === true,
    checkUpdates: raw.checkUpdates !== false,
    brandMigrated: true,
  };

  if (shouldMigrateBrand) {
    await chrome.storage.local.set({ [STORAGE_KEY]: resolved });
  }
  return resolved;
}

/** The panel writes field by field: two writes together must not erase each other. */
let saving: Promise<unknown> = Promise.resolve();

export function saveExtensionSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const next = saving.then(() => writeSettings(patch));
  saving = next.catch(() => {});
  return next;
}

async function writeSettings(patch: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const current = await loadExtensionSettings();
  const next: ExtensionSettings = {
    ...current,
    ...patch,
  };
  if (!isGroupTitle(next.groupTitle)) next.groupTitle = current.groupTitle;
  if (next.safetyMode === 'group_auto') {
    await chrome.storage.session.set({ [TURBO_SESSION_KEY]: true });
  } else {
    await chrome.storage.session.remove(TURBO_SESSION_KEY);
  }
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

/** Message in the history. The steps may be in the old format: read them with `readSteps`. */
export type StoredChatMessage = Omit<ChatMessage, 'steps'> & { steps: Array<ActionStep | LegacyStep> };

export interface StoredChatSession {
  id: string;
  /** Up to version 0.7. The conversation's tab is now the last one the agent used. */
  tabId?: number;
  tabUrl?: string;
  conversationId?: string;
  title: string;
  model: string;
  updatedAt: number;
  messages: StoredChatMessage[];
}

const SESSIONS_KEY = 'levitate_sessions';
const MAX_STORED_SESSIONS = 30;

export async function loadChatSessions(): Promise<StoredChatSession[]> {
  const stored = await chrome.storage.local.get(SESSIONS_KEY);
  const raw = stored[SESSIONS_KEY];
  if (!Array.isArray(raw)) return [];
  return (raw as StoredChatSession[])
    .filter((s) => s && typeof s.id === 'string' && Array.isArray(s.messages))
    .map(({ conversationId, ...s }) => (isConversationId(conversationId) ? { ...s, conversationId } : s))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function upsertChatSession(
  session: StoredChatSession
): Promise<StoredChatSession[]> {
  const existing = await loadChatSessions();
  const filtered = existing.filter((s) => s.id !== session.id);
  const next = [session, ...filtered]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_STORED_SESSIONS);
  await chrome.storage.local.set({ [SESSIONS_KEY]: next });
  return next;
}

/** The same conversation, some messages later: all that the person has is still there. */
function continues(later: StoredChatSession, known: StoredChatSession): boolean {
  return known.messages.every((message, i) => {
    const same = later.messages[i];
    return same?.role === message.role && same.text === message.text;
  });
}

/**
 * Joins imported conversations to the existing ones. With the same `id`, the imported one only takes the
 * place if it continues the one that is here. The ones the person already has stay: what is imported only
 * takes the room that is left. Returns the ids of the ones that came in.
 */
export async function mergeChatSessions(incoming: StoredChatSession[]): Promise<Set<string>> {
  const cameIn = new Set<string>();
  const byId = new Map((await loadChatSessions()).map((session) => [session.id, session]));
  const newestFirst = (a: StoredChatSession, b: StoredChatSession) => (b.updatedAt || 0) - (a.updatedAt || 0);
  for (const session of [...incoming].sort(newestFirst)) {
    const known = byId.get(session.id);
    const fits = known ? (known.updatedAt || 0) < session.updatedAt && continues(session, known) : byId.size < MAX_STORED_SESSIONS;
    if (!fits) continue;
    byId.set(session.id, session);
    cameIn.add(session.id);
  }
  const next = [...byId.values()].sort(newestFirst);
  await chrome.storage.local.set({ [SESSIONS_KEY]: next });
  return cameIn;
}

export async function deleteChatSession(id: string): Promise<StoredChatSession[]> {
  const existing = await loadChatSessions();
  const next = existing.filter((s) => s.id !== id);
  await chrome.storage.local.set({ [SESSIONS_KEY]: next });
  return next;
}

/** Deletes the history, except the conversations in `keep`. */
export async function clearChatSessions(keep: ReadonlySet<string>): Promise<StoredChatSession[]> {
  const kept = (await loadChatSessions()).filter((session) => keep.has(session.id));
  await chrome.storage.local.set({ [SESSIONS_KEY]: kept });
  return kept;
}
