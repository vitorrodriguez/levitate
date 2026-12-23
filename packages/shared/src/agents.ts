/**
 * Outside agent: Antigravity, Claude Code or another program that uses the `chrome_*` tools through the MCP
 * server, without going through the panel conversation. The server says which sessions exist and which the
 * person stopped; the extension, what each one is doing.
 */
import type { ToolResult } from './tools.js';

export const AGENT_NAMES = ['antigravity', 'claude', 'other'] as const;
/** `other`: it is unknown who it is, and the panel says so. */
export type AgentName = (typeof AGENT_NAMES)[number];

/** Name each program gives itself when opening the MCP server, or `LEVITATE_CALLER`. */
const KNOWN_NAMES: Record<string, AgentName> = {
  'antigravity-client': 'antigravity',
  antigravity: 'antigravity',
  'claude-code': 'claude',
  claude: 'claude',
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
