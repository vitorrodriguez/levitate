import type { ConnectionProblem, ConnectionState, LauncherState, LinkStatus } from './ui-messages.js';

/** Puts together what the extension knows about the connection into three states the person understands. */
export function describeLink(input: {
  state: ConnectionState;
  problem: ConnectionProblem | null;
  /** A Native Messaging fetch is in progress. */
  pairing: boolean;
  launcher: LauncherState;
  agentFound: boolean | null;
  /** Extension and server of different versions, and what solves it. */
  versions?: { mismatch: boolean; fix: LinkStatus['fix'] };
  /** The person asked for the version swap, and it has not finished yet. */
  updating?: boolean;
}): LinkStatus {
  const { state, problem, pairing, launcher, versions } = input;
  const outdated = {
    server: 'outdated' as const,
    ...(versions?.fix ? { fix: versions.fix } : {}),
    ...(launcher === 'working' ? { serverWorking: true } : {}),
  };
  const startServer = launcher === 'missing' || launcher === 'refused' ? 'setup_needed' : 'available';
  if (state === 'connected') {
    const agent = input.agentFound === null ? 'unknown' : input.agentFound ? 'found' : 'missing';
    const base = { server: 'running', extension: 'connected', agent, startServer } as const;
    return versions?.mismatch && !input.updating ? { ...base, ...outdated } : base;
  }
  const server = (): LinkStatus['server'] => {
    if (input.updating) return 'updating';
    if (pairing) return 'starting';
    if (problem === 'untrusted' || launcher === 'busy') return 'port_busy';
    if (problem === 'offline') return 'stopped';
    return 'unknown';
  };
  const extension = (): LinkStatus['extension'] => {
    if (input.updating || pairing || state === 'connecting') return 'connecting';
    if (problem === 'no_token') return 'no_token';
    return state === 'auth_error' ? 'refused' : 'disconnected';
  };
  const link: LinkStatus = { server: server(), extension: extension(), agent: 'unknown', startServer };
  return problem === 'version' && !input.updating && !pairing ? { ...link, ...outdated } : link;
}
