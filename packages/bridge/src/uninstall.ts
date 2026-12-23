/** Undoes what `setup` did, and only while it is still as it left it. */
import fs from 'node:fs';
import path from 'node:path';
import { autostartFile, autostartPointsHere, readAutostart, setScheduledTask, taskCommand } from './autostart.js';
import { CLI_AGENTS, uninstallCliAgent } from './install-cli-agents.js';
import type { CommandResult, InstallContext, InstallOptions } from './install-context.js';
import { probePort, stopDaemon } from './install-daemon.js';
import { isObject, readJsonFile, writeFileAtomic, writeJsonFile } from './install-files.js';
import { LEGACY_NAME, MCP_NAME, hasAgent, pointsHere, readServers, writeServer } from './install-mcp.js';
import { readReceipt, receiptPath, type Receipt } from './install-receipt.js';
import { KEPT_CONFIGS, parseExtensionIds } from './config.js';
import { nativeHostState, removeNativeHost } from './native-host-install.js';
import { configPath, targetOf } from './setup.js';

/** What Levitate creates in its own folder. `--purge` deletes nothing besides this. */
const OWN_FILES = [
  'config.json',
  KEPT_CONFIGS,
  'audit.jsonl',
  'audit.jsonl.1',
  'audit.jsonl.2',
  'models-cache.json',
  'update-check.json',
  'workspace',
  'panel-settings',
  'install-receipt.json',
  'native-host',
];

export async function runUninstall(ctx: InstallContext, opts: InstallOptions): Promise<CommandResult> {
  const lines: string[] = [];
  let ok = true;
  const dry = opts.dryRun === true;
  const did = (text: string) => lines.push(dry ? `[would] ${text}` : `[done]  ${text}`);
  const warn = (text: string) => lines.push(`[warn]  ${text}`);
  const fail = (text: string) => {
    ok = false;
    lines.push(`[error] ${text}`);
  };
  const receipt = readReceipt(ctx);

  // The agents first: an agent still registered starts the daemon again.
  for (const agent of ['agy', 'claude'] as const) {
    if (!hasAgent(ctx, agent)) {
      if (receipt.mcp[agent]) warn(`${agent}: program not found; remove the registration "${MCP_NAME}" by hand.`);
      continue;
    }
    const servers = readServers(ctx, agent);
    if (servers === null) {
      fail(`${agent}: invalid MCP configuration; nothing was changed in it.`);
      continue;
    }
    if (pointsHere(ctx, servers[LEGACY_NAME])) {
      if (dry || (await writeServer(ctx, agent, LEGACY_NAME, null))) did(`${agent}: Remove "${LEGACY_NAME}"`);
    }
    const current = servers[MCP_NAME];
    if (current === undefined) continue;
    if (!pointsHere(ctx, current)) {
      warn(`${agent}: "${MCP_NAME}" points somewhere else and was kept.`);
      continue;
    }
    const previous = receipt.mcp[agent]?.previous ?? null;
    if (!dry && !(await writeServer(ctx, agent, MCP_NAME, previous))) {
      fail(`${agent}: could not undo the registration.`);
      continue;
    }
    did(`${agent}: ${previous ? 'Restore the previous registration of' : 'Remove'} "${MCP_NAME}"`);
  }

  const keep = (text: string) => lines.push(`[ok]    ${text}`);
  const keptCli: NonNullable<Receipt['cli']> = {};
  for (const agent of CLI_AGENTS) {
    if (await uninstallCliAgent(ctx, agent, dry, receipt, { keep, did, warn, fail })) keptCli[agent] = receipt.cli![agent];
  }

  // Returns ~/.claude.json to its previous form when setup was what created the file or the key.
  if (!dry && (receipt.claudeFileCreated || receipt.claudeKeyCreated)) {
    const file = readJsonFile(ctx.claudeJsonPath);
    if (file.state === 'ok' && isObject(file.data.mcpServers) && !Object.keys(file.data.mcpServers).length) {
      const rest = { ...file.data };
      delete rest.mcpServers;
      if (receipt.claudeFileCreated && !Object.keys(rest).length) fs.rmSync(ctx.claudeJsonPath);
      else writeJsonFile(ctx.claudeJsonPath, rest);
    }
  }

  // Before the daemon: with the registration in place, the open extension would start it again.
  const saved = readJsonFile(configPath(ctx));
  const hostState = await nativeHostState(ctx, (saved.state === 'ok' && parseExtensionIds(saved.data.allowedExtensionId)) || []);
  if (hostState === 'other') {
    warn('The automatic pairing in Chrome points to another installation and was kept.');
  } else if (hostState !== 'missing') {
    const previous = receipt.nativeHost?.previous ?? null;
    if (dry || (await removeNativeHost(ctx, previous))) {
      did(previous ? 'Restore the previous automatic pairing' : 'Remove the automatic pairing from Chrome');
    } else fail('Could not remove the automatic pairing from Chrome.');
  }

  const file = autostartFile(ctx);
  const autostart = readAutostart(ctx);
  if (file && autostart && autostartPointsHere(ctx, autostart)) {
    const previous = receipt.autostart?.previous;
    if (!dry) {
      if (previous) writeFileAtomic(file, Buffer.from(previous, 'base64'));
      else fs.rmSync(file);
    }
    did(previous ? 'Restore the previous start with the system' : 'Stop starting with the system');
  }
  if (receipt.taskDisabled) {
    if (dry || (await setScheduledTask(ctx, true))) did('Turn on again the scheduled task of the other installation');
    else warn(`Could not turn on again the scheduled task of the other installation. Run as administrator: ${taskCommand(true)}`);
  }

  const config = readJsonFile(configPath(ctx));
  const running = config.state === 'ok' && (await probePort(targetOf(ctx, config.data))) !== 'offline';
  if (config.state === 'ok' && running) {
    const target = targetOf(ctx, config.data);
    if (dry) did(`Stop the daemon on port ${target.port}, if it belongs to Levitate`);
    else if (await stopDaemon(ctx, target)) did('Daemon stopped');
    else warn('A program on the port did not prove to be this daemon; it was not closed.');
  }

  if (config.state === 'invalid') {
    warn('Invalid config.json: the daemon, if it is running, was not closed. Close its "node" process.');
  }

  // On error, the receipt stays: it is what allows restoring on the next attempt.
  if (opts.purge && ok) {
    if (!dry) {
      for (const name of OWN_FILES) fs.rmSync(path.join(ctx.configDir, name), { recursive: true, force: true });
      if (fs.existsSync(ctx.configDir) && !fs.readdirSync(ctx.configDir).length) fs.rmdirSync(ctx.configDir);
    }
    did(`Delete the configuration and the activity log in ${ctx.configDir}`);
  } else {
    if (!dry && ok) {
      if (config.state === 'ok' && receipt.extensionIds) {
        const { allowedExtensionId: _ours, ...rest } = config.data;
        const { previous } = receipt.extensionIds;
        writeJsonFile(configPath(ctx), previous === null ? rest : { ...rest, allowedExtensionId: previous }, 0o600);
      }
      fs.rmSync(receiptPath(ctx), { force: true });
    }
    lines.push(`[ok]    Configuration and activity log kept in ${ctx.configDir} (--purge deletes them)`);
  }
  // The rest of the record was used up above: only what could not be put back goes on.
  if (!dry && ok && Object.keys(keptCli).length) writeJsonFile(receiptPath(ctx), { mcp: {}, cli: keptCli });
  lines.push('What is left: remove the extension in chrome://extensions ("Remove" button).');
  return { ok, lines };
}
