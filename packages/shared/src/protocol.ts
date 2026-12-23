import type { AgentLabel, AgentName, AgentSessionInfo } from './agents.js';
import type { ActionStep } from './steps.js';
import type { BrowserToolName, ToolResult } from './tools.js';

export const PROTOCOL_VERSION = '2.0.0';
export const BRIDGE_VERSION = '0.9.0';
export const DEFAULT_BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_BRIDGE_PORT = 27841;
export const DEFAULT_GROUP_TITLE = 'Levitate';
export const DEFAULT_GROUP_COLOR = 'yellow';
export const DEFAULT_MAX_GROUP_TABS = 5;
export const MIN_MAX_GROUP_TABS = 1;
export const MAX_MAX_GROUP_TABS = 15;

/** Shown when extension and daemon do not speak the same version. Fits in the close reason (123 bytes). */
export const VERSION_MISMATCH_MESSAGE =
  'Different versions: update the daemon and reload the extension.';

/** The first part of the version changes when the two sides stop understanding each other. */
export function isSameProtocol(version: unknown): boolean {
  return typeof version === 'string' && version.split('.')[0] === PROTOCOL_VERSION.split('.')[0];
}

/** Nonces, proofs and SHA-256 digests: 32 bytes in lowercase hexadecimal. */
export const HEX_32_BYTES = /^[0-9a-f]{64}$/;

/**
 * Who signs and on which channel. Each direction has its own label: one side's proof, returned to itself,
 * does not count as the other's proof.
 */
export type AuthProofLabel = 'ws:daemon' | 'ws:extension' | 'http:daemon' | 'http:client';

/**
 * Text signed with HMAC-SHA256, using the pairing token as the key. The token never travels. WebSocket:
 * extension nonce, daemon nonce, extension ID, port. HTTP: client nonce, daemon nonce, port; in the
 * request, also method, path and SHA-256 of the body.
 */
export function authProofText(label: AuthProofLabel, parts: ReadonlyArray<string | number>): string {
  return JSON.stringify(['levitate-auth-2', label, ...parts]);
}

/** Program that Chrome starts to hand the token to the extension (Native Messaging). */
export const NATIVE_HOST_NAME = 'com.levitate.bridge';

/**
 * What the program accepts. `connect`: token, port and, if the server is stopped, start it. `restart`: the
 * same, and first replaces the server if the running one is of another version.
 */
export interface NativeHostRequest {
  type: 'connect' | 'restart';
}

export type NativeHostResponse =
  | {
      ok: true;
      token: string;
      port: number;
      /**
       * `busy`: the port belongs to something that did not prove to be the server. `failed`: told it to
       * start and it did not answer. `working`: only in `restart`, the old server is in the middle of a job
       * and was not replaced.
       */
      server: 'running' | 'started' | 'busy' | 'failed' | 'working';
    }
  | { ok: false; error: 'origin' | 'request' | 'config' };

export type TabGroupColor =
  | 'grey'
  | 'blue'
  | 'red'
  | 'yellow'
  | 'green'
  | 'pink'
  | 'purple'
  | 'cyan'
  | 'orange';

export type SafetyMode = 'confirm_all' | 'confirm_sensitive' | 'group_auto';

export interface GroupTabInfo {
  tabId: number;
  title: string;
  url: string;
  active: boolean;
  windowId: number;
}

export interface GroupStatus {
  groupId: number | null;
  groupTitle: string;
  groupColor: TabGroupColor;
  safetyMode: SafetyMode;
  maxGroupTabs?: number;
  activeTabId: number | null;
  tabs: GroupTabInfo[];
}

export interface ApprovalRequest {
  requestId: string;
  tool: BrowserToolName;
  summary: string;
  reason: string;
  tabId?: number;
  tabUrl?: string;
  tabTitle?: string;
  createdAt: string;
}

export interface ApprovalDecision {
  requestId: string;
  approved: boolean;
}

export interface ActivityEntry {
  id: string;
  timestamp: string;
  source: 'mcp' | 'sidepanel';
  tool: BrowserToolName;
  status: 'pending_approval' | 'running' | 'ok' | 'denied' | 'error';
  summary: string;
  /** What the action is, for the panel to say in plain language. */
  step?: ActionStep;
  /** Who did it, if it was an outside agent. */
  agent?: AgentLabel;
  durationMs?: number;
  error?: string;
}

export interface AgyModelInfo {
  id: string;
  label: string;
}

/** The list has just come from the program, is the last saved one or there is none. */
export type ModelListSource = 'current' | 'saved' | 'none';

export interface HandoffMessageItem {
  role: 'user' | 'assistant' | 'error';
  text: string;
  steps?: string[];
}

interface ChatEventBase {
  turnId: string;
  sessionId?: string;
  tabId?: number;
  /**
   * Order of the event in the turn, starting at 1. Tells the extension what it had already received before
   * dropping.
   */
  seq?: number;
}

export type ChatStreamEvent = ChatEventBase &
  (
    | { type: 'init'; conversationId: string; model: string }
    | { type: 'text_delta'; text: string }
    | {
        type: 'step';
        /** Technical name, to match the step with the execution. Not shown. */
        tool: string;
        step: ActionStep;
      }
    | {
        type: 'result';
        conversationId: string;
        status: string;
        response: string;
        durationMs?: number;
      }
    | {
        type: 'error';
        message: string;
        /**
         * `lost`: the server no longer knows this turn (it was restarted in the middle of it). `updating`:
         * Levitate is switching versions now.
         */
        code?: 'lost' | 'updating';
      }
  );

/** How far the extension has received a turn it has in progress. */
export interface ChatResumePoint {
  turnId: string;
  sessionId: string;
  seq: number;
}

/** Why it was not possible to update or go back. The sentence for each is in `texts.ts`. */
export type UpdateErrorCode =
  | 'offline'
  | 'server'
  | 'too_slow'
  | 'signature'
  | 'damaged'
  | 'not_newer'
  | 'nothing'
  | 'busy'
  | 'disk'
  | 'in_use'
  | 'node'
  | 'self_check'
  | 'server_did_not_start'
  | 'extension_did_not_return'
  | 'unknown';

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  /** Everything verified; waits for the agent to finish what it is doing. */
  | 'waiting'
  | 'applying'
  | 'restarting';

/** How the last swap ended. It is saved, because the panel closes in the middle of it. */
export interface UpdateResult {
  kind: 'updated' | 'rolled_back' | 'failed';
  from: string;
  to: string;
  at: number;
  error?: UpdateErrorCode;
}

export interface UpdateState {
  /** `clone`: copy built from the code. Updates through git, never through here. */
  support: 'ready' | 'clone';
  current: string;
  phase: UpdatePhase;
  /** From 0 to 1, only in `downloading`. */
  progress?: number;
  /** Newer version, with the signature already verified. */
  available?: {
    version: string;
    notes: { pt: string[]; en: string[] };
    /** Chrome permissions it uses, for the panel to warn if there is a new one. */
    permissions: string[];
  };
  /** Version kept on this computer that can be returned to. */
  previous?: string;
  lastCheckAt?: number;
  error?: UpdateErrorCode;
  result?: UpdateResult;
}

/** `auto`: once a day, on opening the panel. `about`: on opening "About". `asked`: the person clicked. */
export type UpdateCheckReason = 'auto' | 'about' | 'asked';

export type ExtToDaemonMessage =
  | {
      type: 'auth:hello';
      protocolVersion: string;
      clientNonce: string;
      extensionVersion?: string;
    }
  | {
      /** Only sent after the extension has checked the daemon's proof. */
      type: 'auth:proof';
      proof: string;
    }
  | {
      type: 'ping';
      ts: number;
    }
  | {
      type: 'rpc:response';
      requestId: string;
      result: ToolResult;
    }
  | {
      type: 'extension:status';
      status: GroupStatus;
    }
  | {
      type: 'models:list';
      requestId: string;
    }
  | {
      type: 'chat:send';
      turnId: string;
      sessionId?: string;
      tabId?: number;
      prompt: string;
      conversationId?: string;
      model?: string;
      useSandbox?: boolean;
      /** Tab the conversation works on. */
      activeTab?: GroupTabInfo | null;
      /** Group tab the person is viewing, if it is another one. `outside`: they are outside the group. */
      viewedTab?: GroupTabInfo | 'outside' | null;
    }
  | {
      /**
       * First message after `auth:ok`: the turns the extension has in progress. The server sends what it
       * missed and ends the turns it does not know.
       */
      type: 'chat:resume';
      turns: ChatResumePoint[];
    }
  | {
      type: 'chat:cancel';
      turnId?: string;
      sessionId?: string;
      reason?: string;
    }
  | {
      type: 'chat:handoff';
      requestId: string;
      title: string;
      conversationId?: string;
      activeTab?: GroupTabInfo | null;
      messages: HandoffMessageItem[];
    }
  | { type: 'update:check'; reason: UpdateCheckReason }
  /**
   * None of these carries data: address, version and folder are the server's. Installs the version it
   * showed, goes back to the one it kept.
   */
  | { type: 'update:install' }
  | { type: 'update:cancel' }
  | { type: 'update:rollback' }
  /** Stop button of an outside agent, and what undoes it. There is no HTTP route or tool for this. */
  | { type: 'agent:stop'; sessionId: string }
  | { type: 'agent:allow'; sessionId: string }
  /** Right after `auth:ok`: the sessions the person stopped, for a restarted server to know. */
  | { type: 'agent:stopped'; sessionIds: string[] };

export type DaemonToExtMessage =
  | {
      type: 'auth:challenge';
      protocolVersion: string;
      serverNonce: string;
      /** Proof that the daemon knows the token. */
      proof: string;
    }
  | {
      type: 'auth:ok';
      protocolVersion: string;
      extensionId: string;
      /** Server version. Absent before 0.8. */
      bridgeVersion?: string;
      /** Daemon options the panel needs to know. Absent in an old daemon: treat as off. */
      features?: { experimentalHandoff: boolean };
      /**
       * What the agents typed recently. The extension hides it from steps and cards, and loses this memory
       * when Chrome restarts it. Never stored or shown.
       */
      typed?: string[];
    }
  | {
      type: 'auth:error';
      /** Absent in a daemon older than protocol version 2. */
      code?: 'version' | 'proof';
      message: string;
    }
  | {
      type: 'pong';
      ts: number;
    }
  | {
      type: 'rpc:request';
      requestId: string;
      tool: BrowserToolName;
      args: Record<string, unknown>;
      /** `sidepanel` only with proof that the call is from the panel agent. */
      source: 'mcp' | 'sidepanel';
      /** From an outside agent, the already recognized name, and never what it said. */
      caller?: 'sidepanel' | AgentName;
      /** Separates tabs, reads and grants. From an outside agent, it is the `id` of `agents:list`. */
      sessionId?: string;
    }
  /**
   * Whoever asked is no longer waiting: no other step starts, and what was done stays done. Sent only after
   * the `rpc:request` with this id; an extension before 0.9 ignores it.
   */
  | { type: 'rpc:cancel'; requestId: string }
  | {
      type: 'models:result';
      requestId: string;
      models: AgyModelInfo[];
      /** Absent in an old local program: does not count as a current list. */
      source?: ModelListSource;
      /** When the saved list was obtained. */
      savedAt?: number;
      /** The agent program exists on this computer. */
      agentFound?: boolean;
    }
  | {
      type: 'chat:event';
      event: ChatStreamEvent;
    }
  | {
      type: 'chat:handoff_result';
      requestId: string;
      ok: boolean;
      antigravityConversationId?: string;
      method?: 'language_server' | 'clipboard';
      fallbackPrompt?: string;
      message: string;
    }
  /** Only exists with one-button update enabled (`release.ts`). */
  | { type: 'update:state'; state: UpdateState }
  /** All outside sessions, on every change and after `auth:ok`. A missing one has ended. */
  | { type: 'agents:list'; sessions: AgentSessionInfo[] };
