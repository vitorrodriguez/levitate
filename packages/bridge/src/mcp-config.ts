/** `mcp-config`: the block to paste into a program that `setup` does not register. It carries no key. */
import { CODEX_TIMEOUT, OPENCODE_ENV, OPENCODE_TIMEOUT_MS } from './install-cli-agents.js';
import type { InstallContext } from './install-context.js';
import { MCP_NAME, desiredEntry } from './install-mcp.js';

const FORMATS = ['mcpServers', 'opencode', 'codex', 'vscode'] as const;

export function formatMcpConfig(ctx: InstallContext, args: string[]): string {
  const [flag, value, ...rest] = args;
  const format = flag === undefined ? 'mcpServers' : FORMATS.find((f) => f === value);
  if (!format || (flag !== undefined && flag !== '--format') || rest.length) {
    throw new Error(`Usage: mcp-config [--format ${FORMATS.slice(1).join('|')}]`);
  }
  const command = ctx.nodePath;
  const serverArgs = [ctx.cliPath, 'mcp'];
  const env = desiredEntry(ctx, 'agy', undefined).env as Record<string, string> | undefined;
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  if (format === 'codex') {
    // A JSON string is also a valid TOML basic string.
    const lines = [`[mcp_servers.${MCP_NAME}]`, `command = ${JSON.stringify(command)}`, `args = ${JSON.stringify(serverArgs)}`, `${CODEX_TIMEOUT.key} = ${CODEX_TIMEOUT.value}`];
    if (env) lines.push('', `[mcp_servers.${MCP_NAME}.env]`, ...Object.entries(env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`));
    return lines.join('\n');
  }
  if (format === 'opencode') {
    return json({
      mcp: {
        [MCP_NAME]: {
          type: 'local',
          command: [command, ...serverArgs],
          environment: { ...env, ...OPENCODE_ENV },
          timeout: OPENCODE_TIMEOUT_MS,
        },
      },
    });
  }
  const server = { command, args: serverArgs, ...(env ? { env } : {}) };
  return format === 'vscode'
    ? json({ servers: { [MCP_NAME]: { type: 'stdio', ...server } } })
    : json({ mcpServers: { [MCP_NAME]: server } });
}
