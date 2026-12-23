import type {
  ActivityEntry,
  AgyModelInfo,
  DaemonToExtMessage,
  GroupStatus,
  GroupTabInfo,
  UpdateCheckReason,
  UpdateState,
} from '@agy-chrome/shared';
import { SESSION_STOPPED } from '@agy-chrome/shared';
import {
  loadExtensionSettings,
  saveExtensionSettings,
  type ExtensionSettings,
} from '../shared/storage.js';
import { exportBackup, importBackup } from '../shared/backup.js';
import { needsReconnect } from '../shared/connection-settings.js';
import { describeLink } from '../shared/link-status.js';
import { texts } from '../shared/texts.js';
import type {
  BackgroundToUiBroadcast,
  ConnectionState,
  ExtensionStateSnapshot,
  LinkStatus,
  UiToBackgroundMessage,
} from '../shared/ui-messages.js';
import { Agents } from './agents.js';
import { Chats, type ChatOutcome } from './chats.js';
import { detachAllDebuggers, detachDebuggerFromTab, wasOwnInput } from './debugger.js';
import { setTabActiveOverlay, stopPageWork } from './dom-actions.js';
import { ToolExecutor } from './executor.js';
import { NativePairing } from './native-pairing.js';
import { SafetyGate } from './safety.js';
import {
  adoptActiveTabIntoGroup,
  adoptSpecificTabIntoGroup,
  assertTabInManagedGroup,
  getGroupStatus,
  getManagedGroupId,
  openTabInGroup,
  setBlockedDomains,
  syncManagedGroupAppearance,
} from './tab-group.js';
import { BridgeWsClient } from './ws-client.js';
import { startNetworkTracker } from './network-tracker.js';
import { startDownloadTracker } from './download-tracker.js';
import { startOpenedTabs } from './opened-tabs.js';
import {
  allowReload,
  chooseFix,
  forgetReload,
  readDiskVersion,
  reloadExtension,
  reloadIfAllowed,
  sessionReady,
} from './version-sync.js';

// Chrome lets the code that runs inside any page read and write `local`, where the pairing token, the
// conversations and the approval mode are. Nothing we inject uses it, so only the extension's own pages can.
// `session` is already like this by default; saying it here keeps it so.
for (const area of [chrome.storage.local, chrome.storage.session]) {
  void area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
}

// Must register at top level so the listeners survive service-worker restarts.
startNetworkTracker();
startDownloadTracker();
const openedTabs = startOpenedTabs();

const MAX_ACTIVITIES = 80;
const KEEPALIVE_ALARM = 'agy_bridge_keepalive';

let cachedSettings: ExtensionSettings | null = null;
const activities: ActivityEntry[] = [];

function broadcastToUi(msg: BackgroundToUiBroadcast): void {
  chrome.runtime.sendMessage(msg).catch(() => {
    // Side Panel may be closed
  });
}

async function getSettingsCached(): Promise<ExtensionSettings> {
  if (!cachedSettings) {
    await sessionReady;
    cachedSettings = await loadExtensionSettings();
    setBlockedDomains(cachedSettings.blockedDomains);
  }
  return cachedSettings;
}

const safetyGate = new SafetyGate(() => {
  void pushStateToUi();
});

const executor = new ToolExecutor({
  safety: safetyGate,
  getSettings: getSettingsCached,
  openedTabs,
  onActivity: (entry) => {
    const idx = activities.findIndex((a) => a.id === entry.id);
    if (idx >= 0) {
      activities[idx] = entry;
    } else {
      activities.unshift(entry);
      if (activities.length > MAX_ACTIVITIES) {
        activities.length = MAX_ACTIVITIES;
      }
    }
    if (entry.source === 'mcp') pushStateSoon();
    else void pushStateToUi();
  },
  onStep: ({ source, sessionId }, tool, step) => {
    if (source === 'mcp') agents.onStep(sessionId, step);
    else if (sessionId) chats.onStep(sessionId, tool, step);
  },
  agentOf: (sessionId) => agents.label(sessionId),
});

/** Outside agents: Antigravity and Claude Code using the browser through the MCP server. */
const agents = new Agents(() => broadcastToUi({ type: 'bg:agents', agents: agents.summaries() }));

/** Stops, and the next calls are refused here and on the server until the person lets it continue. */
function stopAgent(sessionId: string): void {
  agents.ask(sessionId, true);
  void executor.stopAgent(sessionId);
  // No connection now: the server learns it through `agent:stopped`.
  wsClient.send({ type: 'agent:stop', sessionId });
}

function allowAgent(sessionId: string): boolean {
  if (!wsClient.send({ type: 'agent:allow', sessionId })) return false;
  agents.ask(sessionId, false);
  return true;
}

/** An outside agent can make dozens of calls per second, and each one changes the state three times. */
const STATE_MS = 100;
let stateTimer: ReturnType<typeof setTimeout> | undefined;
function pushStateSoon(): void {
  stateTimer ??= setTimeout(() => {
    stateTimer = undefined;
    void pushStateToUi();
  }, STATE_MS);
}

const chats = new Chats({
  onPatch: (patch) => broadcastToUi({ type: 'bg:chat', patch }),
  onEnd: (sessionId, outcome) => void endTurn(sessionId, outcome),
});

/**
 * A successful turn: only the tab with the result stays. In the other cases the helper tabs stay open, so
 * the person can see where it stopped.
 */
async function endTurn(sessionId: string, outcome: ChatOutcome): Promise<void> {
  const closed = await executor.endTurn(sessionId, { closeHelpers: outcome === 'result' });
  if (closed > 0) await syncStatusToDaemon();
  await pushStateToUi();
}

function stopChat(sessionId: string): void {
  const turnId = chats.stop(sessionId);
  if (!turnId) return;
  void executor.stopConversation(sessionId);
  // No connection now: the server finds out through `chat:resume` that this turn ended.
  wsClient.send({ type: 'chat:cancel', turnId, sessionId, reason: 'user_cancel' });
}

const wsClient = new BridgeWsClient(getSettingsCached, {
  onStateChange: (state: ConnectionState, _err: string | null) => {
    if (state !== 'connected') {
      agents.disconnected();
      executor.cancelAllCalls();
    }
    if (wsClient.getState().problem === 'version') void compareWithServer(null);
    void pushStateToUi();
    void syncStatusToDaemon();
  },
  onMessage: (msg: DaemonToExtMessage) => {
    void handleDaemonMessage(msg);
  },
  onTrouble: (problem) => void pairing.request(problem),
});

/** `agy` exists on the computer; `null` while the server has not answered. */
let agentFound: boolean | null = null;
let experimentalHandoff = false;

const pairing = new NativePairing({
  getConnection: getSettingsCached,
  saveConnection: async (next) => {
    cachedSettings = await saveExtensionSettings(next);
  },
  getState: () => wsClient.getState().state,
  reconnect: () => wsClient.connect(true),
  onChange: () => void pushStateToUi(),
});

/** Disk and server versions, seen on the last connection. */
let diskVersion: string | null = null;
let serverVersion: string | null = null;
let serverIsCurrent = false;

let update: { state: UpdateState; at: number } | null = null;
/** The panel asked for the check before the server said whether updating exists. */
let pendingCheck: UpdateCheckReason | null = null;
/**
 * A server that does not come back in this time: the panel stops saying it is switching and shows what
 * happened.
 */
const UPDATE_SILENCE_MS = 60_000;

const isSwapping = (): boolean =>
  update !== null &&
  (update.state.phase === 'applying' || update.state.phase === 'restarting') &&
  Date.now() - update.at < UPDATE_SILENCE_MS;

/** `true` if the extension is going to reload: not worth continuing. */
async function compareWithServer(version: string | null): Promise<boolean> {
  const disk = await readDiskVersion();
  if (await reloadIfAllowed(disk)) return true;
  diskVersion = disk;
  serverVersion = version;
  if (version === chrome.runtime.getManifest().version) serverIsCurrent = false;
  await pushStateToUi();
  return false;
}

function requestUpdateCheck(reason: UpdateCheckReason): boolean {
  if (update) return wsClient.send({ type: 'update:check', reason });
  pendingCheck = reason;
  return false;
}

function getLinkStatus(): LinkStatus {
  const { state, problem } = wsClient.getState();
  return describeLink({
    state,
    problem,
    pairing: pairing.isRunning(),
    launcher: pairing.getLauncher(),
    agentFound,
    versions: chooseFix({
      own: chrome.runtime.getManifest().version,
      disk: diskVersion,
      server: serverVersion,
      refused: problem === 'version',
      serverIsCurrent,
    }),
    updating: isSwapping(),
  });
}

async function buildSnapshot(): Promise<ExtensionStateSnapshot> {
  await chats.ready;
  const settings = await getSettingsCached();
  const groupStatus: GroupStatus = await getGroupStatus(settings);
  const conn = wsClient.getState();
  return {
    connectionState: conn.state,
    connectionError: conn.error,
    link: getLinkStatus(),
    extensionId: chrome.runtime.id,
    settings,
    groupStatus,
    pendingApprovals: safetyGate.getPendingRequests(),
    activities: [...activities],
    runningChats: chats.running(),
    chatTabs: executor.usedTabs(),
    agents: agents.summaries(),
    grantUntil: safetyGate.grantUntil(),
    experimentalHandoff: experimentalHandoff && conn.state === 'connected',
    ...(update && (conn.state === 'connected' || isSwapping()) ? { update: update.state } : {}),
  };
}

async function pushStateToUi(): Promise<void> {
  const state = await buildSnapshot();
  broadcastToUi({ type: 'bg:state', state });
}

async function syncStatusToDaemon(): Promise<void> {
  const settings = await getSettingsCached();
  const status = await getGroupStatus(settings);
  wsClient.send({ type: 'extension:status', status });
}

async function handleDaemonMessage(msg: DaemonToExtMessage): Promise<void> {
  // Before any waiting: the call that comes right behind already needs to know whose it is.
  if (msg.type === 'agents:list') return agents.sync(msg.sessions);
  await chats.ready;
  if (msg.type === 'auth:ok') {
    const stopped = agents.stoppedIds();
    if (stopped.length > 0) wsClient.send({ type: 'agent:stopped', sessionIds: stopped });
    // A server with updates disabled does not send `update:state`.
    update = null;
    if (await compareWithServer(msg.bridgeVersion ?? null)) return;
    void forgetReload();
    experimentalHandoff = msg.features?.experimentalHandoff === true;
    executor.restoreTyped(msg.typed);
    wsClient.send({ type: 'chat:resume', turns: chats.resumePoints() });
    void pairing.noteConnected();
    await syncStatusToDaemon();
    wsClient.send({ type: 'models:list', requestId: crypto.randomUUID() });
    return;
  }

  if (msg.type === 'rpc:request') {
    const fromAgent = msg.source === 'mcp';
    const result =
      fromAgent && agents.isStopped(msg.sessionId)
        ? { ...SESSION_STOPPED }
        : await executor.execute(msg.tool, msg.args, msg.source, {
            caller: msg.caller,
            sessionId: msg.sessionId,
          }, msg.requestId);
    wsClient.send({
      type: 'rpc:response',
      requestId: msg.requestId,
      result,
    });
    await syncStatusToDaemon();
    if (fromAgent) pushStateSoon();
    else await pushStateToUi();
    return;
  }

  // After the same wait as the request: it never gets here before it.
  if (msg.type === 'rpc:cancel') return executor.cancelCall(msg.requestId);

  if (msg.type === 'models:result') {
    agentFound = msg.agentFound ?? null;
    void pushStateToUi();
    broadcastToUi({
      type: 'bg:models',
      models: msg.models as AgyModelInfo[],
      source: msg.source,
      savedAt: msg.savedAt,
    });
    return;
  }

  if (msg.type === 'chat:handoff_result') {
    broadcastToUi({ type: 'bg:handoff_result', result: msg });
    return;
  }

  if (msg.type === 'update:state') {
    update = { state: msg.state, at: Date.now() };
    if (isSwapping()) await allowReload();
    if (pendingCheck) requestUpdateCheck(pendingCheck);
    pendingCheck = null;
    await pushStateToUi();
    return;
  }

  if (msg.type === 'chat:event') chats.onEvent(msg.event);
}

/**
 * Where the agent works: on the last tab this conversation used. The one the person is viewing only serves
 * as a start for a conversation that has not used any yet; in the others, it goes separately, in case they
 * say "this tab".
 */
async function chooseTabs(
  sessionId: string,
  windowId: number,
  tabs: GroupTabInfo[]
): Promise<{ activeTab: GroupTabInfo | null; viewedTab: GroupTabInfo | 'outside' | null }> {
  const used = await executor.usedTab(sessionId);
  const [visible] = await chrome.tabs.query({ active: true, windowId }).catch(() => []);
  const seen = tabs.find((tab) => tab.tabId === visible?.id);
  if (used === undefined) {
    const start = seen ?? tabs.find((tab) => tab.active) ?? (tabs.length === 1 ? tabs[0]! : null);
    return { activeTab: start, viewedTab: seen ? null : 'outside' };
  }
  const activeTab = tabs.find((tab) => tab.tabId === used) ?? null;
  return { activeTab, viewedTab: seen ? (seen === activeTab ? null : seen) : 'outside' };
}

async function sendChat(
  msg: Extract<UiToBackgroundMessage, { type: 'ui:chat_send' }>
): Promise<{ ok: boolean; error?: string }> {
  if (wsClient.getState().state !== 'connected') return { ok: false, error: texts.chat.notConnected };
  const { sessionId, windowId, prompt, model, modelLabel } = msg;
  const turnId = crypto.randomUUID();
  const settings = await getSettingsCached();
  const { tabs } = await getGroupStatus(settings);
  const { activeTab, viewedTab } = await chooseTabs(sessionId, windowId, tabs);
  const started = await chats.begin({ sessionId, turnId, prompt, modelLabel });
  if (!started) return { ok: false, error: texts.chat.busy };
  executor.beginTurn(sessionId, activeTab?.tabId);
  const sent = wsClient.send({
    type: 'chat:send',
    turnId,
    sessionId,
    tabId: activeTab?.tabId,
    prompt,
    conversationId: started.conversationId,
    // '' is "Automatic" chosen in the panel and must not fall back to the model still saved.
    model: (model ?? settings.selectedModel) || undefined,
    useSandbox: settings.useSandbox,
    activeTab,
    viewedTab,
  });
  if (!sent) chats.fail(sessionId, texts.chat.notConnected);
  await pushStateToUi();
  return { ok: true };
}

async function runEmergencyStop(): Promise<void> {
  executor.stopRunningCalls();
  safetyGate.denyAllPending();
  await chats.ready;
  for (const sessionId of chats.running()) chats.stop(sessionId);
  wsClient.send({ type: 'chat:cancel', reason: 'emergency_stop' });
  const settings = await getSettingsCached();
  const groupStatus = await getGroupStatus(settings);
  await Promise.all([detachAllDebuggers(), ...groupStatus.tabs.map((t) => stopPageWork(t.tabId))]);
  await Promise.all(
    groupStatus.tabs.map((t) => setTabActiveOverlay(t.tabId, false, undefined, 'stopped'))
  );
  await pushStateToUi();
}

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  void wsClient.connect();
});

chrome.runtime.onStartup.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
  void wsClient.connect();
});

chrome.action.onClicked.addListener((tab) => {
  // Call sidePanel.open synchronously to preserve the user gesture token.
  if (typeof tab.windowId === 'number') {
    void chrome.sidePanel.open({ windowId: tab.windowId });
  }
  void (async () => {
    try {
      const settings = await getSettingsCached();
      await adoptSpecificTabIntoGroup(tab, settings);
      await syncStatusToDaemon();
      await pushStateToUi();
    } catch {
      // Restricted pages (e.g. chrome://) simply open the Side Panel without grouping.
    }
  })();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    // `auth_error` too: the cause may have passed (port freed, server updated).
    const { state } = wsClient.getState();
    if (state === 'disconnected' || state === 'auth_error') {
      void wsClient.connect();
    }
  }
});

// Enforce Tab Group boundary in real time if user drags a tab out of the AGY group
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.groupId !== undefined) {
    void (async () => {
      const managedGroupId = await getManagedGroupId();
      if (managedGroupId === null || changeInfo.groupId !== managedGroupId) {
        await detachDebuggerFromTab(tabId);
        await setTabActiveOverlay(tabId, false);
      }
      await syncStatusToDaemon();
      await pushStateToUi();
    })();
  } else if (changeInfo.url || changeInfo.title || changeInfo.status === 'complete') {
    void (async () => {
      const managedGroupId = await getManagedGroupId();
      if (managedGroupId !== null) {
        await syncStatusToDaemon();
        await pushStateToUi();
      }
    })();
  }
});

chrome.tabs.onRemoved.addListener(() => {
  void syncStatusToDaemon();
  void pushStateToUi();
});

chrome.windows.onRemoved.addListener((windowId) => chats.forgetWindow(windowId));

// The panel leaves this port open to know right away that the service worker went down and wake it.
chrome.runtime.onConnect.addListener(() => {});

chrome.tabs.onActivated.addListener(() => {
  void syncStatusToDaemon();
  void pushStateToUi();
});

const PANEL_URL = chrome.runtime.getURL('sidepanel.html');

chrome.runtime.onMessage.addListener(
  (rawMsg: UiToBackgroundMessage, sender, sendResponse) => {
    if (!rawMsg || typeof rawMsg.type !== 'string' || !rawMsg.type.startsWith('ui:')) {
      return false;
    }
    // Extension code inside pages can also send messages, and the page may have taken it over. From there
    // only the stop button is accepted.
    if (sender.url?.split(/[?#]/)[0] !== PANEL_URL && rawMsg.type !== 'ui:emergency_stop') return false;

    void (async () => {
      try {
        switch (rawMsg.type) {
          case 'ui:get_state': {
            const snapshot = await buildSnapshot();
            sendResponse({ ok: true, state: snapshot });
            break;
          }

          case 'ui:save_settings': {
            const before = await getSettingsCached();
            const saved = await saveExtensionSettings(rawMsg.patch);
            cachedSettings = saved;
            if (rawMsg.patch.safetyMode !== undefined && saved.safetyMode !== before.safetyMode) {
              safetyGate.clearGrants();
            }
            setBlockedDomains(saved.blockedDomains);
            await syncManagedGroupAppearance(saved);
            const reconnect = needsReconnect(before, saved, wsClient.getState().state);
            if (reconnect) await wsClient.connect(true);
            await syncStatusToDaemon();
            await pushStateToUi();
            sendResponse({ ok: true, reconnected: reconnect });
            break;
          }

          case 'ui:reconnect': {
            await wsClient.connect(true);
            sendResponse({ ok: true });
            break;
          }

          case 'ui:get_link_status': {
            sendResponse({ ok: true, link: getLinkStatus() });
            break;
          }

          case 'ui:start_server': {
            const launcher = await pairing.start();
            sendResponse({ ok: launcher === 'running' || launcher === 'started', link: getLinkStatus() });
            break;
          }

          case 'ui:restart_server': {
            const launcher = await pairing.restart();
            serverIsCurrent = launcher === 'running';
            const ok = launcher === 'running' || launcher === 'started';
            if (ok) await wsClient.connect(true);
            await pushStateToUi();
            sendResponse({ ok, link: getLinkStatus() });
            break;
          }

          case 'ui:reload_extension': {
            sendResponse({ ok: true });
            await reloadExtension();
            break;
          }

          case 'ui:update_check': {
            sendResponse({ ok: requestUpdateCheck(rawMsg.reason) });
            break;
          }

          case 'ui:update_install':
          case 'ui:update_cancel':
          case 'ui:update_rollback': {
            const type = `update:${rawMsg.type.slice('ui:update_'.length)}` as 'update:install' | 'update:cancel' | 'update:rollback';
            sendResponse({ ok: wsClient.send({ type }) });
            break;
          }

          case 'ui:export_data': {
            sendResponse({ ok: true, data: await chats.exclusive(exportBackup) });
            break;
          }

          case 'ui:import_data': {
            const { summary, settings } = await chats.exclusive(() => importBackup(rawMsg.data));
            cachedSettings = settings;
            if (summary.settings.includes('safetyMode')) safetyGate.clearGrants();
            setBlockedDomains(settings.blockedDomains);
            await syncManagedGroupAppearance(settings);
            await syncStatusToDaemon();
            await pushStateToUi();
            sendResponse({ ok: true, summary });
            break;
          }

          case 'ui:adopt_current_tab': {
            const settings = await getSettingsCached();
            const tab = await adoptActiveTabIntoGroup(settings);
            await syncStatusToDaemon();
            await pushStateToUi();
            sendResponse({ ok: true, tab });
            break;
          }

          case 'ui:select_group_tab': {
            const tab = await assertTabInManagedGroup(rawMsg.tabId);
            await chrome.tabs.update(rawMsg.tabId, { active: true });
            await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
            await syncStatusToDaemon();
            await pushStateToUi();
            sendResponse({ ok: true });
            break;
          }

          case 'ui:open_group_tab': {
            const settings = await getSettingsCached();
            const tab = await openTabInGroup(rawMsg.url, true, settings);
            await syncStatusToDaemon();
            await pushStateToUi();
            sendResponse({ ok: true, tab });
            break;
          }

          case 'ui:approval_decision': {
            safetyGate.resolveApproval(
              rawMsg.requestId,
              rawMsg.approved,
              rawMsg.grant === 'conversation'
            );
            sendResponse({ ok: true });
            break;
          }

          case 'ui:end_grants': {
            safetyGate.endGrants();
            sendResponse({ ok: true });
            break;
          }

          case 'ui:emergency_stop': {
            // The agent's own click landed on Stop, because the page put it there: nobody asked to stop.
            if (rawMsg.at !== undefined && sender.tab?.id !== undefined && wasOwnInput(sender.tab.id, rawMsg.at)) {
              sendResponse({ ok: false });
              break;
            }
            await runEmergencyStop();
            sendResponse({ ok: true });
            break;
          }

          case 'ui:clear_activities': {
            activities.length = 0;
            await pushStateToUi();
            sendResponse({ ok: true });
            break;
          }

          case 'ui:list_models': {
            const sent = wsClient.send({
              type: 'models:list',
              requestId: crypto.randomUUID(),
            });
            sendResponse({ ok: sent });
            break;
          }

          case 'ui:chat_send': {
            sendResponse(await sendChat(rawMsg));
            break;
          }

          case 'ui:chat_cancel': {
            await chats.ready;
            stopChat(rawMsg.sessionId);
            sendResponse({ ok: true });
            break;
          }

          case 'ui:chat_view': {
            sendResponse({ ok: true, view: await chats.view(rawMsg) });
            break;
          }

          case 'ui:chat_list': {
            sendResponse({ ok: true, chats: await chats.list() });
            break;
          }

          case 'ui:chat_delete': {
            await chats.ready;
            stopChat(rawMsg.sessionId);
            await chats.delete(rawMsg.sessionId);
            sendResponse({ ok: true });
            break;
          }

          case 'ui:chat_clear': {
            await chats.clear();
            sendResponse({ ok: true });
            break;
          }

          case 'ui:agent_steps': {
            sendResponse({ ok: true, view: agents.steps(rawMsg.id, rawMsg.epoch, rawMsg.rev) });
            break;
          }

          case 'ui:agent_stop': {
            const known = agents.mayHave(rawMsg.id);
            if (known) stopAgent(rawMsg.id);
            sendResponse({ ok: known });
            break;
          }

          case 'ui:agent_allow': {
            sendResponse({ ok: allowAgent(rawMsg.id) });
            break;
          }

          case 'ui:handoff_to_antigravity': {
            const settings = await getSettingsCached();
            const groupStatus = await getGroupStatus(settings);
            const activeTab =
              (typeof rawMsg.tabId === 'number'
                ? groupStatus.tabs.find((t) => t.tabId === rawMsg.tabId)
                : undefined) ||
              groupStatus.tabs.find((t) => t.tabId === groupStatus.activeTabId) ||
              groupStatus.tabs[0] ||
              null;

            const sent = wsClient.send({
              type: 'chat:handoff',
              requestId: rawMsg.requestId,
              title: rawMsg.title,
              conversationId: rawMsg.conversationId,
              activeTab,
              messages: rawMsg.messages,
            });
            sendResponse({
              ok: sent,
              error: sent ? undefined : texts.handoff.notConnected,
            });
            break;
          }
        }
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();

    return true;
  }
);

// The alarm may disappear without `onInstalled` or `onStartup` (extension disabled and enabled again).
void chrome.alarms.get(KEEPALIVE_ALARM).then((alarm) => {
  if (!alarm) void chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 1 });
});

// Attempt initial connection when SW boots
void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
void wsClient.connect();
