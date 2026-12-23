/**
 * Outside agent sessions, in memory only: who is using the browser through the MCP server, when the session
 * ends and which ones the person stopped. The refusal lives here, not in the extension, because Chrome
 * restarts the extension whenever it likes, and the stop must not vanish with it.
 */
import crypto from 'node:crypto';
import { agentNameOf, SESSION_STOPPED, type AgentName, type AgentSessionInfo, type ToolResult } from '@agy-chrome/shared';

/** What the call says about itself. Any of it may be a lie. */
export interface AgentClaim {
  /** The process's `LEVITATE_CALLER`. */
  caller?: string;
  /** Name the program gave when it opened the MCP server. */
  client?: string;
  sessionId?: string;
  /** MCP server process: while it lives, the session exists. */
  pid?: number;
}

interface Session {
  id: string;
  agent: AgentName;
  n: number;
  startedAt: number;
  lastAt: number;
  running: number;
  pids: Set<number>;
  /** Has already named a process: with none alive, it is over. */
  hadProcess: boolean;
  refusedAt?: number;
}

export const MAX_STOPPED = 200;
const MAX_SESSIONS = 20;
const SWEEP_MS = 2_000;
/** One that did not name its process (a script, an old version) ends after this much silence. */
const SILENT_MS = 10 * 60_000;
/** Process alive and idle this long: its number may already belong to another program. */
const IDLE_MS = 12 * 60 * 60_000;
/** An agent that keeps trying after being stopped must not flood the extension with notices. */
const REFUSED_NOTICE_MS = 1_000;

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class AgentSessions {
  private readonly sessions = new Map<string, Session>();
  /** Stays after the session ends: the same agent may come back with the same name. */
  private readonly stopped = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private noticedAt = 0;

  constructor(
    private readonly secret: string,
    private readonly onChange: (sessions: AgentSessionInfo[]) => void,
    private readonly isAlive: (pid: number) => boolean = isProcessAlive,
    private readonly now: () => number = Date.now
  ) {}

  /**
   * The session's name for the extension. It comes from what the agent said, so it stays the same if the
   * server restarts; and it goes through the token, so nobody can pick one equal to that of a panel
   * conversation.
   */
  idOf({ caller = '', client = '', sessionId = '' }: AgentClaim): string {
    const mac = crypto.createHmac('sha256', this.secret);
    return `agent-${mac.update(JSON.stringify(['levitate-agent', caller, client, sessionId])).digest('hex').slice(0, 32)}`;
  }

  /** The refusal, if the person stopped this session. */
  refusal(claim: AgentClaim): ToolResult | null {
    const id = this.idOf(claim);
    if (!this.stopped.has(id)) return null;
    // Back on the list, if it had left: that is where the person understands the refusal and can undo it.
    const known = this.sessions.has(id);
    const session = this.touch(id, claim);
    session.refusedAt = this.now();
    if (!known || this.now() - this.noticedAt >= REFUSED_NOTICE_MS) this.changed();
    return { ...SESSION_STOPPED };
  }

  /** A call that goes to the extension. The caller says when it ends, with `finish`. */
  begin(claim: AgentClaim): string {
    const id = this.idOf(claim);
    const known = this.sessions.has(id);
    this.touch(id, claim).running += 1;
    if (!known) this.changed();
    return id;
  }

  finish(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    session.running = Math.max(0, session.running - 1);
    session.lastAt = this.now();
  }

  private touch(id: string, claim: AgentClaim): Session {
    let session = this.sessions.get(id);
    if (!session) {
      const agent = agentNameOf(claim.client, claim.caller);
      const taken = new Set([...this.sessions.values()].filter((s) => s.agent === agent).map((s) => s.n));
      let n = 1;
      while (taken.has(n)) n += 1;
      session = { id, agent, n, startedAt: this.now(), lastAt: 0, running: 0, pids: new Set(), hadProcess: false };
      this.makeRoom();
      this.sessions.set(id, session);
      this.timer ??= setInterval(() => this.sweep(), SWEEP_MS).unref();
    }
    session.lastAt = this.now();
    const { pid } = claim;
    if (pid !== undefined && Number.isInteger(pid) && pid > 0 && pid < 2 ** 32 && session.pids.size < 8) {
      session.pids.add(pid);
      session.hadProcess = true;
    }
    return session;
  }

  private makeRoom(): void {
    if (this.sessions.size < MAX_SESSIONS) return;
    const idle = [...this.sessions.values()].filter((s) => s.running === 0).sort((a, b) => a.lastAt - b.lastAt)[0];
    this.sessions.delete((idle ?? [...this.sessions.values()][0]!).id);
  }

  /** Removes from the list the sessions whose process has ended. */
  sweep(): void {
    let ended = false;
    for (const session of this.sessions.values()) {
      if (session.running > 0) continue;
      const silence = this.now() - session.lastAt;
      for (const pid of session.pids) if (!this.isAlive(pid)) session.pids.delete(pid);
      const isOver = session.pids.size > 0 ? silence > IDLE_MS : session.hadProcess || silence > SILENT_MS;
      if (!isOver) continue;
      this.sessions.delete(session.id);
      ended = true;
    }
    if (this.sessions.size === 0) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (ended) this.changed();
  }

  stop(id: string): void {
    this.remember([id]);
    this.changed();
  }

  allow(id: string): void {
    this.stopped.delete(id);
    const session = this.sessions.get(id);
    if (session) session.refusedAt = undefined;
    this.changed();
  }

  /** The ones the extension knows were stopped, for when the server restarted and forgot. */
  remember(ids: readonly string[]): void {
    for (const id of ids) {
      this.stopped.delete(id);
      this.stopped.add(id);
    }
    for (const id of this.stopped) {
      if (this.stopped.size <= MAX_STOPPED) break;
      this.stopped.delete(id);
    }
  }

  list(): AgentSessionInfo[] {
    return [...this.sessions.values()].map(({ id, agent, n, startedAt, refusedAt }) => ({
      id,
      agent,
      n,
      startedAt,
      stopped: this.stopped.has(id),
      ...(refusedAt === undefined ? {} : { refusedAt }),
    }));
  }

  private changed(): void {
    this.noticedAt = this.now();
    this.onChange(this.list());
  }

  dispose(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
