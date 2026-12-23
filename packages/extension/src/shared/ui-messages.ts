import type {
  ActionStep,
  ActivityEntry,
  AgentLabel,
  AgyModelInfo,
  ModelListSource,
  ApprovalRequest,
  DaemonToExtMessage,
  GroupStatus,
  HandoffMessageItem,
  UpdateCheckReason,
  UpdateState,
} from '@agy-chrome/shared';
import type { ChatPatch } from './conversation.js';
import type { ExtensionSettings } from './storage.js';

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'auth_error';

/** What prevents the connection. `version`: extension and server of different versions. */
export type ConnectionProblem = 'no_token' | 'offline' | 'untrusted' | 'version';

/**
 * Result of the last Native Messaging fetch. `missing`: Chrome did not find the program. `refused`: the
 * program did not accept this extension or has no configuration. `working`: the server of another version
 * was not replaced because an agent is using it.
 */
export type LauncherState = 'unknown' | 'running' | 'started' | 'busy' | 'failed' | 'working' | 'missing' | 'refused';

/** State of the three parts that need to be up, for the first-use panel. */
export interface LinkStatus {
  /** `outdated`: extension and server of different versions. `updating`: the version swap is under way. */
  server: 'running' | 'starting' | 'stopped' | 'port_busy' | 'outdated' | 'updating' | 'unknown';
  extension: 'connected' | 'connecting' | 'disconnected' | 'no_token' | 'refused';
  /** `agy`, the panel agent. Only the server can tell: when off, stays `unknown`. */
  agent: 'found' | 'missing' | 'unknown';
  /** `setup_needed`: `ui:start_server` will not work until someone runs `setup`. */
  startServer: 'available' | 'setup_needed';
  /** What solves `outdated`: reloading the extension or restarting the server. Absent: only `setup`. */
  fix?: 'reload' | 'restart';
  /** The old server was not restarted because an agent is using it. */
  serverWorking?: boolean;
}

export type ApprovalAct =
  | 'click' | 'fill' | 'password' | 'choose' | 'check' | 'uncheck' | 'key'
  | 'open' | 'close' | 'tab' | 'upload' | 'scroll' | 'network' | 'other';

export type ApprovalWhy =
  | 'password' | 'sensitive_field' | 'confirmation' | 'high_impact' | 'file' | 'ask_all' | 'frame' | 'other';

/**
 * `target`, `trigger`, `place`, `files` and `key` may come from the page: they are never mixed with the
 * panel's text.
 */
export interface ApprovalStepView {
  act: ApprovalAct;
  target?: string;
  /** Only on `open`: where it goes. */
  site?: string;
  key?: string;
  /** The ones that are not common documents come first. */
  files?: string[];
  /** How many files are not in `files`. */
  moreFiles?: number;
  /** How many are not common documents, when there is more than one file. */
  oddFiles?: number;
  /** How many tabs, when more than one. */
  count?: number;
  /** What else the action activates. */
  trigger?: string;
  /** Text around the target; in a frame, the address it was opened from. */
  place?: string;
  /** Frame of another origin, which cannot be inspected. */
  frame?: boolean;
}

export interface ApprovalView {
  /** Site of the tab where the action happens. */
  site?: string;
  steps: ApprovalStepView[];
  /** Steps of the same request that are not in `steps`. */
  hidden: number;
  why: ApprovalWhy;
}

export interface PendingApproval extends ApprovalRequest {
  view?: ApprovalView;
  /** The request came from an identified conversation, which can be granted for 15 minutes. */
  canGrantConversation?: boolean;
  /** Whose request it is, if from an outside agent. */
  agent?: AgentLabel;
}

/** Outside agent session, in summary: the notice and the line in the conversation list. */
export interface AgentSummary extends AgentLabel {
  id: string;
  /** Changes at each step: tells the panel there is something to fetch. */
  rev: number;
  /** An action is in progress or waiting for approval. */
  busy: boolean;
  /** Last time it did something. */
  lastAt: number;
  /** The current step, or the last one. */
  step?: ActionStep;
  actions: number;
  /** Tabs it used, in the order it used them. */
  tabs: number[];
  /** The last one used. */
  tabId?: number;
  stopped: boolean;
  /** Last attempt after being stopped. */
  refusedAt?: number;
}

/** The steps of an outside session that changed since what the panel already has. */
export interface AgentStepsView {
  /** Of this list of steps. A different one: the panel forgets what it had. */
  epoch: string;
  rev: number;
  steps: Array<{ n: number; step: ActionStep }>;
  /** The steps before this one have already left the list, and added up to this many actions. */
  first: number;
  dropped: number;
  /** Chrome restarted the extension in the middle of this session: what came before was lost. */
  partial: boolean;
}

export interface ExtensionStateSnapshot {
  connectionState: ConnectionState;
  connectionError: string | null;
  link: LinkStatus;
  extensionId: string;
  settings: ExtensionSettings;
  groupStatus: GroupStatus;
  pendingApprovals: PendingApproval[];
  activities: ActivityEntry[];
  /** Panel conversations that are working now. */
  runningChats: string[];
  /** End of the longest 15-minute grant in effect now, in ms since 1970. */
  grantUntil?: number;
  /** `auth:ok.features.experimentalHandoff`: only with it does the panel offer "Open in Antigravity". */
  experimentalHandoff: boolean;
  /** One-button update. Absent while it does not exist: the panel does not mention it. */
  update?: UpdateState;
  /** Tab each conversation used last: it is where the next message continues. */
  chatTabs: Record<string, number>;
  /** Outside agents. `null` while the server has not said which exist. */
  agents: AgentSummary[] | null;
}

/** One line of the history. */
export interface ChatSummary {
  id: string;
  title: string;
  model: string;
  updatedAt: number;
  messages: number;
}

export type UiToBackgroundMessage =
  | { type: 'ui:get_state' }
  | { type: 'ui:save_settings'; patch: Partial<ExtensionSettings> }
  | { type: 'ui:reconnect' }
  /** Replies `{ ok, link: LinkStatus }`. Every change also arrives in `bg:state`. */
  | { type: 'ui:get_link_status' }
  /**
   * Starts the server through Native Messaging, without waiting for the interval. Replies `{ ok, link }`.
   */
  | { type: 'ui:start_server' }
  /** Replaces the server left over from another version. Replies `{ ok, link }`. */
  | { type: 'ui:restart_server' }
  /** Reloads the extension with the files that are on disk. The panel closes. */
  | { type: 'ui:reload_extension' }
  /** Reply `{ ok }`; progress arrives in `bg:state`. */
  | { type: 'ui:update_check'; reason: UpdateCheckReason }
  | { type: 'ui:update_install' }
  | { type: 'ui:update_cancel' }
  | { type: 'ui:update_rollback' }
  /** Conversations and settings, without token or port. Replies `{ ok, data }`, with `data` in JSON. */
  | { type: 'ui:export_data' }
  /** Replies `{ ok, summary: ImportSummary }` or `{ ok: false, error }`. */
  | { type: 'ui:import_data'; data: string }
  | { type: 'ui:adopt_current_tab' }
  | { type: 'ui:select_group_tab'; tabId: number }
  | { type: 'ui:open_group_tab'; url?: string }
  | {
      type: 'ui:approval_decision';
      requestId: string;
      approved: boolean;
      /**
       * Approve all in the conversation that made the request, for 15 minutes. Does not change the saved
       * mode.
       */
      grant?: 'conversation';
    }
  /** Ends the 15-minute grants right away. */
  | { type: 'ui:end_grants' }
  /** `at`, only from the notice on the page: where the click landed, or `null` from the keyboard. */
  | { type: 'ui:emergency_stop'; at?: { x: number; y: number } | null }
  | { type: 'ui:clear_activities' }
  | { type: 'ui:list_models' }
  | {
      type: 'ui:chat_send';
      sessionId: string;
      /** Panel's window: the tab in view in it is where a new conversation starts. */
      windowId: number;
      prompt: string;
      model?: string;
      /** Model name, for the history. */
      modelLabel: string;
    }
  /** Stops only this conversation. */
  | { type: 'ui:chat_cancel'; sessionId: string }
  /**
   * Conversation the window starts showing. Without `sessionId`, the one it was already showing. With
   * `refresh`, only reads again. Replies `{ ok, view: ChatView }`; what changes afterwards arrives in
   * `bg:chat`.
   */
  | { type: 'ui:chat_view'; windowId: number; sessionId?: string; refresh?: boolean }
  /** Responde `{ ok, chats: ChatSummary[] }`. */
  | { type: 'ui:chat_list' }
  /** Deletes from the history. If the conversation is working, stops it first. */
  | { type: 'ui:chat_delete'; sessionId: string }
  /** Deletes the history, except what is working. */
  | { type: 'ui:chat_clear' }
  /** What changed in an outside session since `rev`. Replies `{ ok, view: AgentStepsView | null }`. */
  | { type: 'ui:agent_steps'; id: string; epoch?: string; rev?: number }
  /** Stops one outside agent, and nothing else. Holds until `ui:agent_allow`. Reply `{ ok }`. */
  | { type: 'ui:agent_stop'; id: string }
  | { type: 'ui:agent_allow'; id: string }
  | {
      type: 'ui:handoff_to_antigravity';
      requestId: string;
      title: string;
      conversationId?: string;
      tabId?: number;
      messages: HandoffMessageItem[];
    };

export type BackgroundToUiBroadcast =
  | { type: 'bg:state'; state: ExtensionStateSnapshot }
  | { type: 'bg:chat'; patch: ChatPatch }
  | { type: 'bg:agents'; agents: AgentSummary[] | null }
  | { type: 'bg:models'; models: AgyModelInfo[]; source?: ModelListSource; savedAt?: number }
  | { type: 'bg:handoff_result'; result: Extract<DaemonToExtMessage, { type: 'chat:handoff_result' }> };
