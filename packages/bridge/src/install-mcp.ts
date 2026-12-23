/** Registration of the MCP server in Claude Code (file) and in Antigravity (`agy mcp`). */
import fs from 'node:fs';
import path from 'node:path';
import type { InstallContext } from './install-context.js';
import { isObject, readJsonFile, writeJsonFile, type JsonObject } from './install-files.js';

export const MCP_NAME = 'agy-chrome-bridge';
export const LEGACY_NAME = 'levitate';

export type Agent = 'claude' | 'agy';
export type ServerEntry = JsonObject;

const samePath = (a: string, b: string): boolean => {
  const norm = (p: string) => path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

const entryCli = (entry: unknown): string | null => {
  if (!isObject(entry) || !Array.isArray(entry.args)) return null;
  const [cli, sub] = entry.args as unknown[];
  return typeof cli === 'string' && sub === 'mcp' ? cli : null;
};

/** The entry runs the CLI of some copy of Levitate. */
export function isLevitateEntry(entry: unknown): boolean {
  const cli = entryCli(entry);
  return cli !== null && /[\\/]packages[\\/]bridge[\\/]dist[\\/]src[\\/]cli\.js$/i.test(cli);
}

/** The entry runs exactly this installation's CLI. */
export function pointsHere(ctx: InstallContext, entry: unknown): boolean {
  const cli = entryCli(entry);
  return cli !== null && samePath(cli, ctx.cliPath);
}

export function hasAgent(ctx: InstallContext, agent: Agent): boolean {
  if (agent === 'agy') return ctx.findProgram('agy') !== null;
  return ctx.findProgram('claude') !== null || fs.existsSync(ctx.claudeJsonPath);
}

const fileOf = (ctx: InstallContext, agent: Agent) => (agent === 'claude' ? ctx.claudeJsonPath : ctx.agyConfigPath);

/** `null` when the file exists and cannot be understood: in that case nothing is changed. */
export function readServers(ctx: InstallContext, agent: Agent): Record<string, unknown> | null {
  const file = readJsonFile(fileOf(ctx, agent));
  if (file.state !== 'ok') return file.state === 'missing' ? {} : null;
  const servers = file.data.mcpServers;
  if (servers === undefined) return {};
  return isObject(servers) ? servers : null;
}

export function desiredEntry(ctx: InstallContext, agent: Agent, previous: unknown): ServerEntry {
  const env: JsonObject = isObject(previous) && isObject(previous.env) ? { ...previous.env } : {};
  if (agent === 'claude') env.LEVITATE_CALLER = 'claude';
  if (ctx.configDirOverride) env.AGY_BRIDGE_CONFIG_DIR = ctx.configDirOverride;
  return {
    ...(agent === 'claude' ? { type: 'stdio' } : {}),
    command: ctx.nodePath,
    args: [ctx.cliPath, 'mcp'],
    ...(Object.keys(env).length ? { env } : {}),
  };
}

/**
 * A command without its folder is looked for in the project folder first (Windows), and one whose file
 * is gone, after a change of Node version, does not start.
 */
export const hasSafeCommand = (entry: JsonObject): boolean =>
  typeof entry.command !== 'string' || (path.isAbsolute(entry.command) && fs.existsSync(entry.command));

/** Already runs this CLI: there is nothing to change, and what the person adjusted in the entry stays. */
export function isCurrent(ctx: InstallContext, entry: unknown): boolean {
  if (!pointsHere(ctx, entry) || !isObject(entry) || !hasSafeCommand(entry)) return false;
  const env = isObject(entry.env) ? entry.env : {};
  return !ctx.configDirOverride || env.AGY_BRIDGE_CONFIG_DIR === ctx.configDirOverride;
}

/** Writes (`entry`) or removes (`null`) a server. Returns whether it worked. */
export async function writeServer(
  ctx: InstallContext,
  agent: Agent,
  name: string,
  entry: ServerEntry | null
): Promise<boolean> {
  if (agent === 'claude') {
    const file = readJsonFile(ctx.claudeJsonPath);
    if (file.state === 'invalid' || readServers(ctx, agent) === null) return false;
    const root = file.state === 'ok' ? file.data : {};
    const servers = { ...(isObject(root.mcpServers) ? root.mcpServers : {}) };
    if (entry) servers[name] = entry;
    else delete servers[name];
    writeJsonFile(ctx.claudeJsonPath, { ...root, mcpServers: servers });
    return true;
  }
  const agy = ctx.findProgram('agy');
  if (!agy) return false;
  if (!entry) return (await ctx.run(agy, ['mcp', 'remove', name])).code === 0;
  const flags: string[] = [];
  for (const [k, v] of Object.entries(isObject(entry.env) ? entry.env : {})) flags.push('--env', `${k}=${String(v)}`);
  for (const [k, v] of Object.entries(isObject(entry.headers) ? entry.headers : {})) flags.push('--header', `${k}: ${String(v)}`);
  const target = typeof entry.command === 'string' ? entry.command : String(entry.url ?? entry.serverUrl ?? '');
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  return (await ctx.run(agy, ['mcp', 'add', ...flags, name, target, ...args])).code === 0;
}
