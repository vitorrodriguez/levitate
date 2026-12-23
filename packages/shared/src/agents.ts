/**
 * Outside agent: Antigravity, Claude Code, OpenCode, Codex or another program that uses the `chrome_*` tools
 * through the MCP server, without going through the panel conversation. The server says which sessions exist
 * and which the person stopped; the extension, what each one is doing.
 */
import type { ToolResult } from './tools.js';

/** What the panel calls each one. Product names: the same in both languages. */
export const AGENT_LABELS = {
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  opencode: 'OpenCode',
  codex: 'Codex',
  vscode: 'VS Code',
  gemini: 'Gemini CLI',
  cline: 'Cline',
  zed: 'Zed',
} as const;
/** `other`: it is unknown who it is, and the panel says so. */
export type AgentName = keyof typeof AGENT_LABELS | 'other';
export const AGENT_NAMES: readonly AgentName[] = [...(Object.keys(AGENT_LABELS) as AgentName[]), 'other'];

/** Name each program gives itself when opening the MCP server, or `LEVITATE_CALLER`. */
const KNOWN_NAMES: Record<string, AgentName> = {
  'antigravity-client': 'antigravity',
  antigravity: 'antigravity',
  'claude-code': 'claude',
  claude: 'claude',
  opencode: 'opencode',
  'codex-mcp-client': 'codex',
  'visual studio code': 'vscode',
  'gemini-cli-mcp-client': 'gemini',
  cline: 'cline',
  '@cline/core': 'cline',
  zed: 'zed',
};

/**
 * Who it is, by the first recognized name. The name comes from whoever connects and may be a lie: it only
 * counts if equal to one on a list, and the received text never goes further.
 */
export function agentNameOf(...claims: unknown[]): AgentName {
  for (const claim of claims) {
    if (typeof claim !== 'string') continue;
    const name = claim.trim().toLowerCase();
    if (Object.hasOwn(KNOWN_NAMES, name)) return KNOWN_NAMES[name]!;
  }
  return 'other';
}

/** What the panel calls a session: "Claude Code", or "Claude Code 2" if there is already another. */
export interface AgentLabel {
  agent: AgentName;
  n: number;
}

/** An outside session, as the server knows it. */
export interface AgentSessionInfo extends AgentLabel {
  /** Given by the server. It is never what the agent said, nor that of a panel conversation. */
  id: string;
  startedAt: number;
  /** The person pressed Stop: calls are refused until they let it continue. */
  stopped: boolean;
  /** Last time it tried to act after being stopped. */
  refusedAt?: number;
}

/** Name of the button that undoes Stop, in the panel's two languages. */
export const LET_CONTINUE = { pt: 'Deixar continuar', en: 'Let it continue' } as const;

/** The program cancelled the call, closed, or waited too long. It may still read this, or the log does. */
export const CALL_CANCELLED: Readonly<ToolResult> = {
  ok: false,
  error: 'CANCELLED',
  summary:
    'CANCELLED: nobody was waiting for this call any more, so nothing else in it will start. What had already started was ' +
    'not undone: read the page before repeating it.',
};

/** Answer to every call of a stopped session. It must be enough for the agent to stop and explain. */
export const SESSION_STOPPED: Readonly<ToolResult> = {
  ok: false,
  error: 'STOPPED',
  summary:
    'STOPPED: the person pressed Stop for this agent in the Levitate side panel. This call did nothing in the browser, ' +
    'and every chrome_* call from this session will be refused, no matter how often you retry. Do not retry and do not ' +
    'work around it. End your turn now: tell the person what was already done and that, to let you use the browser again, ' +
    `they press "${LET_CONTINUE.pt}" ("${LET_CONTINUE.en}") in the Levitate panel.`,
};
