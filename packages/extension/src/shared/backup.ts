/**
 * Export and import conversations and settings, to change extension ID without losing the history. What
 * goes out is a closed list: the token and the port are not in it. What comes in is checked field by field,
 * because the file may have come from another person.
 */
import {
  MAX_MAX_GROUP_TABS,
  MIN_MAX_GROUP_TABS,
  isConversationId,
  isModelName,
  type SafetyMode,
  type TabGroupColor,
} from '@agy-chrome/shared';
import { readSteps } from './conversation.js';
import { texts } from './texts.js';
import {
  loadChatSessions,
  isTextSize,
  isThemeChoice,
  isThemeColor,
  loadExtensionSettings,
  mergeChatSessions,
  saveExtensionSettings,
  type ExtensionSettings,
  type StoredChatMessage,
  type StoredChatSession,
} from './storage.js';

const FORMAT = 'levitate-backup';
const FORMAT_VERSION = 1;
/** From the mode that asks least to the one that asks most. */
const STRICTNESS: readonly SafetyMode[] = ['group_auto', 'confirm_sensitive', 'confirm_all'];
const COLORS: readonly TabGroupColor[] = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];

export interface ImportSummary {
  sessions: number;
  /** Conversations from the file that did not get in: incomplete or over the limit. */
  refusedSessions: number;
  settings: string[];
  /**
   * Settings from the file that would loosen protection: whoever wants them turns them on again by hand.
   */
  skipped: string[];
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.length <= max ? v : undefined);

export async function exportBackup(): Promise<string> {
  const settings = await loadExtensionSettings();
  const { safetyMode, groupTitle, groupColor, theme, themeColor, textSize, maxGroupTabs, blockedDomains, useSandbox, selectedModel, followActiveTab, checkUpdates } = settings;
  const json = JSON.stringify(
    {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      settings: { safetyMode, groupTitle, groupColor, theme, themeColor, textSize, maxGroupTabs, blockedDomains, useSandbox, selectedModel, followActiveTab, checkUpdates },
      // The tab number only holds for the Chrome in which it was open.
      sessions: (await loadChatSessions()).map(({ tabId: _tabId, ...session }) => session),
    },
    null,
    2
  );
  // Someone may have pasted the token into a conversation.
  return settings.token ? json.replaceAll(settings.token, '[REDACTED]') : json;
}

function readSettings(raw: Json, current: ExtensionSettings): { patch: Partial<ExtensionSettings>; skipped: string[] } {
  const patch: Partial<ExtensionSettings> = {};
  const skipped: string[] = [];
  const mode = STRICTNESS.indexOf(raw.safetyMode as SafetyMode);
  if (mode > STRICTNESS.indexOf(current.safetyMode)) patch.safetyMode = STRICTNESS[mode];
  else if (mode >= 0 && raw.safetyMode !== current.safetyMode) skipped.push('safetyMode');
  if (raw.useSandbox === true) patch.useSandbox = true;
  else if (raw.useSandbox === false) skipped.push('useSandbox');
  // The open group with this name becomes the one of the agent, and a file can guess the name of a personal one.
  if (typeof raw.groupTitle === 'string' && raw.groupTitle.trim() !== current.groupTitle) skipped.push('groupTitle');
  if (COLORS.includes(raw.groupColor as TabGroupColor)) patch.groupColor = raw.groupColor as TabGroupColor;
  if (isThemeChoice(raw.theme)) patch.theme = raw.theme;
  if (isThemeColor(raw.themeColor)) patch.themeColor = raw.themeColor;
  if (isTextSize(raw.textSize)) patch.textSize = raw.textSize;
  if (typeof raw.maxGroupTabs === 'number' && raw.maxGroupTabs >= MIN_MAX_GROUP_TABS && raw.maxGroupTabs <= MAX_MAX_GROUP_TABS) {
    patch.maxGroupTabs = Math.round(raw.maxGroupTabs);
  }
  if (typeof raw.followActiveTab === 'boolean') patch.followActiveTab = raw.followActiveTab;
  if (raw.checkUpdates === true) patch.checkUpdates = true;
  else if (raw.checkUpdates === false && current.checkUpdates) skipped.push('checkUpdates');
  if (raw.selectedModel === '' || isModelName(raw.selectedModel)) patch.selectedModel = raw.selectedModel;
  if (Array.isArray(raw.blockedDomains)) {
    // Union: importing must not unblock a site.
    const imported = raw.blockedDomains.filter((d): d is string => Boolean(text(d, 300)?.trim()));
    patch.blockedDomains = [...new Set([...current.blockedDomains, ...imported])];
  }
  return { patch, skipped };
}

function readMessage(raw: unknown): StoredChatMessage | null {
  if (!isObject(raw)) return null;
  const id = text(raw.id, 200);
  const body = typeof raw.text === 'string' ? raw.text : undefined;
  if (!id || body === undefined) return null;
  if (raw.role !== 'user' && raw.role !== 'assistant' && raw.role !== 'error') return null;
  return {
    id,
    role: raw.role,
    text: body,
    steps: readSteps(raw.steps),
    ...(typeof raw.durationMs === 'number' && raw.durationMs >= 0 ? { durationMs: raw.durationMs } : {}),
    ...(raw.stopped === true ? { stopped: true } : {}),
  };
}

function readSession(raw: unknown): StoredChatSession | null {
  if (!isObject(raw) || !Array.isArray(raw.messages)) return null;
  const id = text(raw.id, 200);
  if (!id || typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) return null;
  const url = text(raw.tabUrl, 4_000);
  return {
    id,
    title: text(raw.title, 500) ?? '',
    model: text(raw.model, 200) ?? '',
    // A date in the future would keep the conversation at the top forever and new ones would be discarded.
    updatedAt: Math.min(raw.updatedAt, Date.now()),
    messages: raw.messages.map(readMessage).filter((m): m is StoredChatMessage => m !== null),
    ...(url && /^https?:\/\//i.test(url) ? { tabUrl: url } : {}),
    ...(isConversationId(raw.conversationId) ? { conversationId: raw.conversationId } : {}),
  };
}

export async function importBackup(json: string): Promise<{ summary: ImportSummary; settings: ExtensionSettings }> {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    data = null;
  }
  if (!isObject(data) || data.format !== FORMAT) throw new Error(texts.settings.importNotOurs);
  if (data.formatVersion !== FORMAT_VERSION) throw new Error(texts.settings.importOtherVersion);

  const current = await loadExtensionSettings();
  const { patch, skipped } = readSettings(isObject(data.settings) ? data.settings : {}, current);
  const offered = Array.isArray(data.sessions) ? data.sessions : [];
  const sessions = offered
    .map(readSession)
    .filter((s): s is StoredChatSession => s !== null);
  const accepted = (await mergeChatSessions(sessions)).size;
  return {
    summary: { sessions: accepted, refusedSessions: offered.length - accepted, settings: Object.keys(patch), skipped },
    settings: await saveExtensionSettings(patch),
  };
}
