/** Read-only diagnostics. No item prints the token or the contents of the files. */
import fs from 'node:fs';
import path from 'node:path';
import { BRIDGE_VERSION } from '@agy-chrome/shared';
import { autostartFile, autostartPointsHere, manualAutostartHint, readAutostart, scheduledTaskState } from './autostart.js';
import { listKeptConfigs, parseExtensionIds } from './config.js';
import { requestDaemon } from './daemon-client.js';
import { CLI_AGENTS, checkCliAgent } from './install-cli-agents.js';
import type { InstallContext } from './install-context.js';
import { probePort } from './install-daemon.js';
import { isObject, readJsonFile, type JsonObject } from './install-files.js';
import { LEGACY_NAME, MCP_NAME, hasAgent, hasSafeCommand, isLevitateEntry, pointsHere, readServers } from './install-mcp.js';
import { readReceipt } from './install-receipt.js';
import { nativeHostState } from './native-host-install.js';
import { resolveExtensionId } from './pairing.js';
import { configPath, targetOf } from './setup.js';

export type Level = 'ok' | 'warn' | 'error';
export interface Check {
  id: string;
  level: Level;
  message: string;
  fix?: string;
}
export interface DoctorReport {
  ok: boolean;
  checks: Check[];
}

export async function runDoctor(ctx: InstallContext): Promise<DoctorReport> {
  const checks: Check[] = [];
  const add = (id: string, level: Level, message: string, fix?: string) =>
    checks.push({ id, level, message, ...(fix ? { fix } : {}) });
  const setup = 'Run "setup".';

  const nodeOk = Number(ctx.nodeVersion.split('.')[0]) >= 20;
  add('node', nodeOk ? 'ok' : 'error', `Node.js ${ctx.nodeVersion}`, nodeOk ? undefined : 'Install Node.js 20 or newer.');

  const config = readJsonFile(configPath(ctx));
  const data: JsonObject = config.state === 'ok' ? config.data : {};
  const tokenOk = typeof data.token === 'string' && data.token.length >= 32;
  if (tokenOk) add('config', 'ok', `Configuration in ${configPath(ctx)}`);
  else if (config.state === 'invalid') add('config', 'error', 'config.json is not valid JSON', `Fix ${configPath(ctx)}, or run "status": the file is kept and a new one is made.`);
  else add('config', 'error', 'Configuration missing, or without a token', setup);

  const kept = listKeptConfigs(ctx.configDir).at(-1);
  if (kept) {
    add('config-kept', 'warn', `The configuration could not be read once and was made again. The old file is in ${kept}`, 'If the panel does not connect by itself, run "setup". If everything works, delete the old file: it may contain a key.');
  }

  const ids = parseExtensionIds(data.allowedExtensionId) ?? [];
  const own = resolveExtensionId(ctx.extensionDir);
  if (own && !ids.includes(own)) add('extension-id', 'warn', 'The ID of this extension is not in allowedExtensionId', setup);
  const host = await nativeHostState(ctx, ids);
  if (host === 'ok') add('native-host', 'ok', 'Automatic pairing registered in Chrome');
  else {
    const why = { missing: 'is not registered', stale: 'is incomplete or out of date', other: 'points to another installation' }[host];
    add('native-host', 'warn', `Automatic pairing ${why}`, `${setup} Without it, paste the token in the panel, in Settings, Advanced.`);
  }

  if (tokenOk) {
    const target = targetOf(ctx, data);
    const state = await probePort(target);
    if (state === 'ready') {
      const status = await requestDaemon(target, { method: 'GET', path: '/rpc/status', timeoutMs: 2_000 })
        .then((r) => (isObject(r.data) ? r.data : {}))
        .catch((): JsonObject => ({}));
      const version = String(status.bridgeVersion ?? '?');
      const current = version === BRIDGE_VERSION;
      add('daemon', current ? 'ok' : 'warn', `Daemon ${version} on port ${target.port}`, current ? undefined : 'Run "setup".');
      const ext = status.extensionVersion ? String(status.extensionVersion) : '?';
      if (!status.extensionConnected) {
        add('extension', 'warn', 'Extension not connected', `Load ${ctx.extensionDir} in chrome://extensions.`);
      } else if (ext !== BRIDGE_VERSION) {
        add('extension', 'warn', `Extension ${ext} differs from version ${BRIDGE_VERSION}`, 'Click Reload in chrome://extensions.');
      } else add('extension', 'ok', `Extension ${ext} connected`);
    } else if (state === 'offline') {
      add('daemon', 'error', `Daemon stopped (port ${target.port})`, setup);
    } else if (state === 'outdated') {
      add('daemon', 'error', `Port ${target.port}: an old version of the daemon, or another program`, 'Close what is using the port and run "setup".');
    } else {
      add('port', 'error', `Port ${target.port} is used by another program`, 'Close the program that is using the port.');
    }
  }

  const autostart = readAutostart(ctx);
  const task = await scheduledTaskState(ctx);
  if (task === 'other' && !ctx.configDirOverride) add('autostart', 'warn', 'A scheduled task starts another installation of Levitate with the system', setup);
  else if (autostart && autostartPointsHere(ctx, autostart)) add('autostart', 'ok', 'Starts with the system');
  else if (task === 'here') add('autostart', 'ok', 'Starts with the system, by a scheduled task');
  else if (!autostartFile(ctx)) add('autostart', 'warn', 'Starting with the system was not checked on this platform', manualAutostartHint(ctx));
  else add('autostart', 'warn', autostart ? 'Starting with the system points to another installation' : 'Does not start with the system', setup);

  if (ctx.findProgram('agy')) add('agy', 'ok', 'Antigravity CLI (agy) installed');
  else add('agy', 'warn', 'Antigravity CLI (agy) not found', 'Install agy to use the side panel.');

  for (const agent of ['agy', 'claude'] as const) {
    const id = `mcp-${agent}`;
    if (!hasAgent(ctx, agent)) {
      add(id, 'warn', `${agent}: not found, MCP not checked`, 'Install the agent and run "setup".');
      continue;
    }
    const servers = readServers(ctx, agent);
    if (servers === null) {
      add(id, 'error', `${agent}: invalid MCP configuration`, 'Fix the configuration file of the agent.');
      continue;
    }
    const entry = servers[MCP_NAME];
    if (!isObject(entry)) add(id, 'error', `${agent}: MCP "${MCP_NAME}" not registered`, setup);
    else if (entry.disabled === true) add(id, 'warn', `${agent}: MCP turned off`, `Turn on "${MCP_NAME}" in the agent.`);
    else if (!pointsHere(ctx, entry)) {
      const cli = Array.isArray(entry.args) ? String(entry.args[0]) : '';
      const exists = cli !== '' && fs.existsSync(path.resolve(cli));
      add(id, exists ? 'warn' : 'error', `${agent}: MCP points to ${exists ? 'another installation' : 'a file that does not exist'}`, setup);
    } else if (!hasSafeCommand(entry)) {
      add(id, 'warn', `${agent}: the MCP calls Node without the full path, or by a path that no longer exists`, setup);
    } else add(id, 'ok', `${agent}: MCP "${MCP_NAME}" registered`);
    if (isLevitateEntry(servers[LEGACY_NAME])) add(`${id}-old`, 'warn', `${agent}: old registration "${LEGACY_NAME}"`, setup);
  }

  const receipt = readReceipt(ctx);
  for (const agent of CLI_AGENTS) {
    const check = await checkCliAgent(ctx, agent, receipt);
    if (check) checks.push(check);
  }

  return { ok: !checks.some((c) => c.level === 'error'), checks };
}

export function formatDoctor(report: DoctorReport): string {
  return report.checks
    .map((c) => `${`[${c.level}]`.padEnd(8)}${c.message}${c.fix ? `\n        Fix: ${c.fix}` : ''}`)
    .join('\n');
}
