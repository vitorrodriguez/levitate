import type { SafetyMode } from '@agy-chrome/shared';
import { texts } from '../shared/texts.js';
import type { TextSize, ThemeChoice, ThemeColor } from '../shared/storage.js';
import type { BackgroundToUiBroadcast, ChatSummary, ExtensionStateSnapshot } from '../shared/ui-messages.js';
import { renderAbout } from './about.js';
import { renderActivities } from './activity.js';
import './agents.css';
import { createAgents, isWorking } from './agents.js';
import { createApproval } from './approval.js';
import { ChatSession, watchServiceWorker } from './chat.js';
import './conversation.css';
import { ConversationView } from './conversation-view.js';
import { applyTexts, byId, careful, sendToBg } from './dom.js';
import { createHandoff } from './handoff.js';
import { createModelPicker } from './model-picker.js';
import { createOverlays } from './overlays.js';
import { createSettings } from './settings.js';
import { createSetup, renderExamples } from './setup.js';
import { renderHistory, TabStrip } from './tabs-and-history.js';
import { createUpdate } from './update.js';

declare global {
  /** Defined by public/theme-boot.js, which runs before the CSS. */
  var levitateApplyTheme: (choice: ThemeChoice, color?: ThemeColor, size?: TextSize) => void;
}

/** Before any waiting: no button shows without a name. */
document.documentElement.lang = texts.htmlLang;
applyTexts(document);

let latestState: ExtensionStateSnapshot | null = null;

const connDot = document.getElementById('conn-dot') as HTMLSpanElement;
const groupChip = document.getElementById('group-chip') as HTMLButtonElement;
const groupPill = document.getElementById('group-pill') as HTMLSpanElement;
const handoffBtn = document.getElementById('btn-handoff') as HTMLButtonElement;
const tabStripEl = document.getElementById('tab-strip') as HTMLDivElement;
const handoffBanner = document.getElementById('handoff-banner') as HTMLElement;
const approvalBanner = document.getElementById('approval-banner') as HTMLElement;
const chatMessagesEl = document.getElementById('chat-messages') as HTMLDivElement;
const emptyHeroEl = document.getElementById('empty-hero') as HTMLDivElement;

const chatForm = document.getElementById('chat-form') as HTMLFormElement;
const chatInput = document.getElementById('chat-input') as HTMLTextAreaElement;
const safetyToggleBtn = document.getElementById('btn-safety-toggle') as HTMLButtonElement;
const modelPicker = createModelPicker({
  mount: document.getElementById('model-picker')!,
  anchor: document.querySelector<HTMLElement>('.composer-wrap')!,
  save: (selectedModel) => sendToBg({ type: 'ui:save_settings', patch: { selectedModel } }),
  requestList: () => sendToBg({ type: 'ui:list_models' }),
});
const sendBtn = document.getElementById('btn-send') as HTMLButtonElement;
const sendSays = careful(sendBtn);
const iconSend = document.getElementById('icon-send') as unknown as SVGElement;
const iconStop = document.getElementById('icon-stop') as unknown as SVGElement;

const historyBtn = document.getElementById('btn-history') as HTMLButtonElement;
const historyListEl = byId('history-list');
const activityListEl = byId('activity-list');

const view = new ConversationView(chatMessagesEl, emptyHeroEl, (url) => {
  void sendToBg({ type: 'ui:open_group_tab', url });
});
const tabStrip = new TabStrip(tabStripEl, (tabId) => {
  void sendToBg({ type: 'ui:select_group_tab', tabId });
});
/** Message started and not sent, by conversation. Survives closing the panel. */
const drafts = new Map<string, string>();
const draftKey = (id: string): string => `levitate_draft:${id}`;
let chatId = '';

function saveDraft(id: string, text: string): void {
  if (!id) return;
  if (text) {
    drafts.set(id, text);
    void chrome.storage.session.set({ [draftKey(id)]: text });
  } else {
    drafts.delete(id);
    void chrome.storage.session.remove(draftKey(id));
  }
}

async function showDraft(id: string): Promise<void> {
  const stored = drafts.get(id) ?? (await chrome.storage.session.get(draftKey(id)))[draftKey(id)];
  // Switched again, or the person has already started typing: leave it alone.
  if (chatId !== id || chatInput.value || typeof stored !== 'string') return;
  chatInput.value = stored;
  autoResizeTextarea();
}

const chat = new ChatSession((await chrome.windows.getCurrent()).id!, sendToBg, view, () => {
  if (chat.conversation.id !== chatId) {
    // What was typed before the first conversation arrived stays in the box.
    if (chatId) chatInput.value = '';
    else if (chatInput.value) saveDraft(chat.conversation.id, chatInput.value);
    chatId = chat.conversation.id;
    autoResizeTextarea();
    void showDraft(chatId);
  }
  syncChatStatus();
});

/** What depends on which conversation is on screen and which are working. */
function syncChatStatus(): void {
  setRunningUi(chat.running);
  setup.conversation(chat.conversation.messages.length > 0);
  const { id } = chat.conversation;
  tabStrip.render(latestState?.groupStatus.tabs ?? [], latestState?.chatTabs[id], chat.running);
  const others = (latestState?.runningChats ?? []).filter((running) => running !== id).length;
  // The symbol lifts off for any work in this browser, whoever asked for it.
  const busy = chat.running || others > 0 || (latestState?.agents ?? []).some(isWorking);
  document.documentElement.classList.toggle('working', busy);
  const label = others > 0 ? `${texts.history.title}. ${texts.history.othersRunning(others)}` : texts.history.title;
  historyBtn.classList.toggle('others-working', others > 0);
  historyBtn.title = label;
  historyBtn.setAttribute('aria-label', label);
}

const settings = createSettings();
const overlays = createOverlays((name) => {
  if (name === 'history') void showHistory();
  else if (name === 'activity') renderActivities(activityListEl, latestState?.activities ?? []);
  else if (name === 'about') {
    renderAbout(byId('about-body'), update.panel);
    update.aboutOpened();
  }
});
const update = createUpdate(byId('update-notice'), () => overlays.open('about'));
const setup = createSetup(byId('setup'), () => {
  overlays.open('settings');
  settings.show('advanced');
});
// A new request must not stay behind a drawer or a list: it expires in two minutes.
const renderApprovals = createApproval(approvalBanner, () => {
  const covered = [modelPicker.close(false), overlays.closeMenu(), overlays.close(false)];
  return covered.includes(true);
});
/** Outside agent: the conversation on screen stays where it was, underneath. */
const agents = createAgents({
  onSelectTab: (tabId) => void sendToBg({ type: 'ui:select_group_tab', tabId }),
  onSeeAll: () => overlays.open('history', historyBtn),
  onToggle: (open) => {
    if (open) overlays.close(false);
    else view.follow();
  },
});
const handoff = createHandoff(byId('handoff-banner'), () => chat, () => latestState, () => overlays.closeMenu());

function setRunningUi(running: boolean): void {
  sendBtn.classList.toggle('running', running);
  iconSend.classList.toggle('hidden', running);
  iconStop.classList.toggle('hidden', !running);
  const label = running ? texts.chat.stop : texts.chat.send;
  sendBtn.title = label;
  sendBtn.setAttribute('aria-label', label);
  sendSays(label, running ? 'stop' : 'now');
}

function autoResizeTextarea(): void {
  // Empty, the box has one line: Chrome counts the placeholder text in the height, and on a panel still
  // narrow it takes several.
  if (!chatInput.value) {
    chatInput.style.height = '';
    return;
  }
  chatInput.style.height = 'auto';
  chatInput.style.height = `${Math.min(120, Math.max(24, chatInput.scrollHeight))}px`;
}

async function showHistory(): Promise<void> {
  const { chats } = await sendToBg<{ chats: ChatSummary[] }>({ type: 'ui:chat_list' });
  renderHistory(historyListEl, chats, new Set(latestState?.runningChats), {
    open: (id) => {
      overlays.close(false);
      agents.close();
      void chat.open(id);
    },
    remove: (id) => {
      saveDraft(id, '');
      void sendToBg({ type: 'ui:chat_delete', sessionId: id })
        .then(showHistory)
        .then(() => (historyListEl.querySelector<HTMLElement>('.session-open') ?? byId('btn-clear-history')).focus());
    },
  });
}

function syncSafetyChip(mode: SafetyMode): void {
  safetyToggleBtn.classList.toggle('strict', mode === 'confirm_all');
  safetyToggleBtn.classList.toggle('turbo', mode === 'group_auto');
  safetyToggleBtn.textContent = texts.safety.chip[mode];
  safetyToggleBtn.title = texts.safety.chipHint[mode];
  safetyToggleBtn.setAttribute('aria-label', texts.safety.chipHint[mode]);
}

function applyState(state: ExtensionStateSnapshot): void {
  latestState = state;
  connDot.className = `status-dot ${state.connectionState}`;
  const link = state.connectionState === 'connected' ? texts.panel.connected : texts.panel.disconnected;
  connDot.title = `${texts.panel.connection}: ${link}`;
  connDot.setAttribute('aria-label', connDot.title);

  const tabCount = state.groupStatus.tabs.length;
  groupPill.textContent = texts.panel.state(state.connectionState === 'connected', tabCount);
  const activeTab =
    state.groupStatus.tabs.find((t) => t.tabId === state.groupStatus.activeTabId) ||
    state.groupStatus.tabs[0];
  groupChip.title = activeTab ? `${activeTab.title} (${activeTab.url || 'about:blank'})` : texts.panel.addTab;
  groupChip.setAttribute('aria-label', `${state.groupStatus.groupTitle}. ${groupPill.textContent}. ${texts.panel.addTab}`);
  syncChatStatus();
  agents.update(state.agents, state.connectionState === 'connected', state.groupStatus.tabs);

  syncSafetyChip(state.settings.safetyMode);
  modelPicker.sync(state.settings.selectedModel, state.connectionState === 'connected');
  handoffBtn.classList.toggle('hidden', !state.experimentalHandoff);
  byId('menu-handoff').classList.toggle('hidden', !state.experimentalHandoff);
  settings.sync(state);
  setup.update(state);
  update.update(state);
  renderApprovals(state.pendingApprovals);
  if (overlays.current() === 'activity') renderActivities(activityListEl, state.activities);
}

/* Header and menu */
historyBtn.addEventListener('click', () => overlays.open('history', historyBtn));

byId('btn-new-chat').addEventListener('click', () => {
  overlays.closeMenu();
  overlays.close(false);
  agents.close();
  chat.startNew();
  chatInput.focus();
});

handoffBtn.addEventListener('click', () => handoff.ask());
byId('menu-handoff').addEventListener('click', () => handoff.ask());
for (const name of ['activity', 'settings', 'about'] as const) {
  byId(`menu-${name}`).addEventListener('click', () => overlays.open(name));
}

async function adoptCurrentTab(): Promise<void> {
  overlays.closeMenu();
  const res = await sendToBg<{ ok: boolean; error?: string }>({ type: 'ui:adopt_current_tab' });
  if (!res.ok) view.note(texts.panel.adoptFailed);
}

groupChip.addEventListener('click', () => void adoptCurrentTab());
document.getElementById('btn-composer-add')?.addEventListener('click', () => void adoptCurrentTab());
document.getElementById('menu-adopt')?.addEventListener('click', () => void adoptCurrentTab());

document.getElementById('menu-new-tab')?.addEventListener('click', () => {
  overlays.closeMenu();
  void sendToBg({ type: 'ui:open_group_tab' });
});

document.getElementById('menu-stop')?.addEventListener('click', () => {
  overlays.closeMenu();
  void sendToBg({ type: 'ui:emergency_stop' });
});

document.getElementById('btn-clear-activity')?.addEventListener('click', () => {
  void sendToBg({ type: 'ui:clear_activities' });
});

document.getElementById('btn-clear-history')?.addEventListener('click', () => {
  drafts.clear();
  void chrome.storage.session.get(null).then((all) =>
    chrome.storage.session.remove(Object.keys(all).filter((key) => key.startsWith(draftKey('')) && key !== draftKey(chatId)))
  );
  void sendToBg({ type: 'ui:chat_clear' }).then(showHistory);
});

/* Composer Interactions */
safetyToggleBtn.addEventListener('click', (e) => {
  const current = latestState?.settings.safetyMode || 'confirm_sensitive';
  const next: SafetyMode =
    current === 'confirm_sensitive'
      ? 'group_auto'
      : current === 'group_auto'
        ? 'confirm_all'
        : 'confirm_sensitive';
  // One click goes around the modes; the second of a double-click must not be the one that stops asking.
  if (next === 'group_auto' && e.detail > 1) return;
  syncSafetyChip(next);
  void sendToBg({ type: 'ui:save_settings', patch: { safetyMode: next } });
});

chatInput.addEventListener('input', () => {
  autoResizeTextarea();
  saveDraft(chatId, chatInput.value);
});

chatInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    // Held, it would send and then stop what it has just sent.
    if (!e.repeat) chatForm.requestSubmit();
  }
});

chatForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (chat.running) {
    chat.stop();
    return;
  }

  const typed = chatInput.value;
  const prompt = typed.trim();
  if (!prompt) return;
  const sentFrom = chatId;
  chatInput.value = '';
  saveDraft(sentFrom, '');
  autoResizeTextarea();
  view.follow();

  const res = await chat.ask(prompt, modelPicker.value(), modelPicker.label());
  if (!res.ok) {
    if (!chatInput.value) {
      chatInput.value = typed;
      saveDraft(sentFrom, typed);
      autoResizeTextarea();
    }
    view.note(res.error || texts.chat.notConnected);
  }
});

chrome.runtime.onMessage.addListener((rawMsg: BackgroundToUiBroadcast) => {
  if (!rawMsg || typeof rawMsg.type !== 'string') return;
  if (rawMsg.type === 'bg:state') {
    applyState(rawMsg.state);
  } else if (rawMsg.type === 'bg:models') {
    modelPicker.setModels(rawMsg.models, rawMsg.source, rawMsg.savedAt);
  } else if (rawMsg.type === 'bg:chat') {
    chat.receive(rawMsg.patch);
  } else if (rawMsg.type === 'bg:agents') {
    agents.update(rawMsg.agents);
  } else if (rawMsg.type === 'bg:handoff_result') {
    handoff.result(rawMsg.result);
  }
});

async function refreshState(): Promise<void> {
  const { state } = await sendToBg<{ state?: ExtensionStateSnapshot }>({ type: 'ui:get_state' });
  if (state) applyState(state);
}

setRunningUi(false);
renderExamples(byId('examples'), (text) => {
  chatInput.value = text;
  saveDraft(chatId, text);
  autoResizeTextarea();
  chatInput.focus();
});
byId('examples').classList.remove('hidden');
historyBtn.title = texts.history.title;
void chat.open();
void refreshState();
watchServiceWorker(() => {
  chat.reload();
  void refreshState();
});
