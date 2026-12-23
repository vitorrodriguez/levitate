/** Repeatable installation: each step checks the state and only changes what differs. */
import fs from 'node:fs';
import path from 'node:path';
import { BRIDGE_VERSION, DEFAULT_BRIDGE_HOST, DEFAULT_BRIDGE_PORT } from '@agy-chrome/shared';
import {
  autostartFile,
  autostartPointsHere,
  buildVbs,
  scheduledTaskState,
  setScheduledTask,
  taskCommand,
  manualAutostartHint,
  readAutostart,
} from './autostart.js';
import { generatePairingToken, parseExtensionIds } from './config.js';
import { CLI_AGENTS, setupCliAgent } from './install-cli-agents.js';
import type { CommandResult, InstallContext, InstallOptions } from './install-context.js';
import { probePort, startDaemon, stopDaemon, type Target } from './install-daemon.js';
import { readJsonFile, writeFileAtomic, writeJsonFile, type JsonObject } from './install-files.js';
import {
  LEGACY_NAME,
  MCP_NAME,
  desiredEntry,
  hasAgent,
  isCurrent,
  isLevitateEntry,
  pointsHere,
  readServers,
  writeServer,
  type Agent,
} from './install-mcp.js';
import { readReceipt, receiptPath } from './install-receipt.js';
import { nativeHostState, readForeignHost, writeNativeHost } from './native-host-install.js';
import { mergeExtensionIds, resolveExtensionId } from './pairing.js';

const AGENT_LABEL: Record<Agent, string> = { agy: 'Antigravity', claude: 'Claude Code' };

export const configPath = (ctx: InstallContext): string => path.join(ctx.configDir, 'config.json');

export function targetOf(ctx: InstallContext, config: JsonObject): Target {
  const port = ctx.port ?? (typeof config.port === 'number' ? config.port : DEFAULT_BRIDGE_PORT);
  return { host: DEFAULT_BRIDGE_HOST, port, token: String(config.token ?? '') };
}

async function runningVersion(target: Target): Promise<string | undefined> {
  try {
    const res = await fetch(`http://${target.host}:${target.port}/health`, { signal: AbortSignal.timeout(2_000) });
    return ((await res.json()) as { bridgeVersion?: string }).bridgeVersion;
  } catch {
    return undefined;
  }
}

export async function runSetup(ctx: InstallContext, opts: InstallOptions): Promise<CommandResult> {
  const lines: string[] = [];
  let ok = true;
  const dry = opts.dryRun === true;
  const say = (text: string) => lines.push(text);
  const did = (text: string) => say(dry ? `[would] ${text}` : `[done]  ${text}`);
  const keep = (text: string) => say(`[ok]    ${text}`);
  const warn = (text: string) => say(`[warn]  ${text}`);
  const fail = (text: string) => {
    ok = false;
    say(`[error] ${text}`);
  };

  if (Number(ctx.nodeVersion.split('.')[0]) < 20) {
    fail(`Node.js ${ctx.nodeVersion} is too old. Install version 20 or newer.`);
    return { ok, lines };
  }
  keep(`Node.js ${ctx.nodeVersion}`);

  // Configuration: fills in what is missing and leaves the rest as it is.
  const file = readJsonFile(configPath(ctx));
  if (file.state === 'invalid') {
    fail(`${configPath(ctx)} is not valid JSON and was not changed. Fix it, or run "status" (it is kept and a new one is made) and then setup again.`);
    return { ok, lines };
  }
  const before: JsonObject = file.state === 'ok' ? file.data : {};
  const receipt = readReceipt(ctx);
  let config: JsonObject = { ...before };
  if (typeof config.token !== 'string' || config.token.length < 32) config.token = generatePairingToken();
  config.host ??= DEFAULT_BRIDGE_HOST;
  if (ctx.port !== undefined) config.port = ctx.port;
  config.port ??= DEFAULT_BRIDGE_PORT;
  config.workspaceDir ??= path.join(ctx.configDir, 'workspace');
  config.autoLaunchChrome ??= true;

  const extensionIds = mergeExtensionIds(config, resolveExtensionId(ctx.extensionDir), opts.extensionId);
  if (extensionIds.length > 0) {
    receipt.extensionIds ??= { previous: before.allowedExtensionId ?? null };
    // A single ID, in the old format, is already the same list: there is nothing to write.
    if (JSON.stringify(parseExtensionIds(before.allowedExtensionId)) !== JSON.stringify(extensionIds)) {
      config.allowedExtensionId = extensionIds;
    }
  }
  const configChanged = JSON.stringify(config) !== JSON.stringify(before);
  if (configChanged) did(`Configuration in ${configPath(ctx)} (an existing token is kept)`);
  else keep('Configuration is already complete');

  const saveReceipt = () => {
    if (!dry) writeJsonFile(receiptPath(ctx), receipt, 0o600);
  };
  if (!dry) {
    fs.mkdirSync(String(config.workspaceDir), { recursive: true, mode: 0o700 });
    saveReceipt();
    if (configChanged) writeJsonFile(configPath(ctx), config, 0o600);
  }

  // Channel through which Chrome hands the token to the extension.
  let paired = false;
  if (!opts.noNativeHost) {
    if (extensionIds.length === 0) {
      warn('Could not find the ID of the extension. Build it ("npm run build") or use --extension-id, and run setup again.');
    } else {
      const state = await nativeHostState(ctx, extensionIds);
      if (state === 'ok') {
        paired = true;
        keep('Automatic pairing through Chrome is already registered');
      } else {
        receipt.nativeHost ??= { previous: state === 'other' ? await readForeignHost(ctx) : null };
        saveReceipt();
        paired = dry || (await writeNativeHost(ctx, extensionIds));
        if (paired) did(`Automatic pairing through Chrome (${ctx.nativeHost.name})`);
        else fail('Could not register the automatic pairing in Chrome.');
      }
      if (ctx.platform !== 'win32') warn('Automatic pairing was not tested on this platform. If it fails, paste the token in the panel, in Settings, Advanced.');
    }
  }

  // MCP registration.
  for (const agent of ['agy', 'claude'] as const) {
    const label = AGENT_LABEL[agent];
    if (agent === 'agy' ? opts.noAgy : opts.noClaude) continue;
    if (!hasAgent(ctx, agent)) {
      warn(`${label} not found; its MCP registration was skipped.`);
      continue;
    }
    const servers = readServers(ctx, agent);
    if (servers === null) {
      fail(`${label}: the MCP configuration is not valid JSON and was not changed.`);
      continue;
    }
    const current = servers[MCP_NAME];
    if (isCurrent(ctx, current)) {
      keep(`${label}: MCP "${MCP_NAME}" is already registered`);
    } else {
      // An entry that already pointed here came from an earlier installer: there is nothing to restore.
      receipt.mcp[agent] ??= {
        previous: current && !pointsHere(ctx, current) ? (current as JsonObject) : null,
      };
      if (agent === 'claude') {
        const raw = readJsonFile(ctx.claudeJsonPath);
        if (raw.state === 'missing') receipt.claudeFileCreated = true;
        if (raw.state === 'ok' && raw.data.mcpServers === undefined) receipt.claudeKeyCreated = true;
      }
      saveReceipt();
      if (!dry && !(await writeServer(ctx, agent, MCP_NAME, desiredEntry(ctx, agent, current)))) {
        fail(`${label}: could not register the MCP.`);
        continue;
      }
      did(`${label}: Register the MCP "${MCP_NAME}"`);
    }
    if (isLevitateEntry(servers[LEGACY_NAME])) {
      if (dry || (await writeServer(ctx, agent, LEGACY_NAME, null))) did(`${label}: Remove the old registration "${LEGACY_NAME}"`);
      else warn(`${label}: could not remove the old registration "${LEGACY_NAME}".`);
    }
  }

  for (const agent of CLI_AGENTS) await setupCliAgent(ctx, agent, opts, receipt, saveReceipt, { keep, did, warn, fail });

  // Autostart.
  if (!opts.noAutostart) {
    const target = autostartFile(ctx);
    const existing = readAutostart(ctx);
    const wanted = buildVbs(ctx);
    const task = await scheduledTaskState(ctx);
    // With a configuration folder of its own, this installation has its own port: the other one may stay.
    if (task === 'other' && !ctx.configDirOverride) {
      receipt.taskDisabled = true;
      saveReceipt();
      if (dry || (await setScheduledTask(ctx, false))) did('Turn off the scheduled task that starts another installation of Levitate');
      else {
        delete receipt.taskDisabled;
        saveReceipt();
        warn(`A scheduled task starts another installation of Levitate, and Windows did not let it be turned off. Run as administrator: ${taskCommand(false)}`);
      }
    } else if (task === 'unknown') {
      warn('A scheduled task called "Levitate Daemon" runs something that was not recognised. It was not changed.');
    }
    if (!target) warn(manualAutostartHint(ctx));
    else if (existing?.equals(wanted)) keep('Already starts with the system');
    else if (!existing && task === 'here') keep('Already starts with the system, by a scheduled task');
    else {
      receipt.autostart ??= {
        previous: existing && !autostartPointsHere(ctx, existing) ? existing.toString('base64') : null,
      };
      saveReceipt();
      if (!dry) writeFileAtomic(target, wanted);
      did(`Start with the system, in ${target}`);
    }
  }

  // Daemon.
  if (!opts.noDaemon) {
    const target = targetOf(ctx, config);
    let state = await probePort(target);
    let wouldRestart = false;
    if (state === 'ready' || state === 'outdated') {
      const stale =
        state === 'outdated' || opts.restartDaemon || configChanged || (await runningVersion(target)) !== BRIDGE_VERSION;
      if (stale && dry) wouldRestart = true;
      else if (stale && (await stopDaemon(ctx, target))) state = 'offline';
      else if (stale && state === 'ready') {
        warn('The running daemon was not restarted and still has the previous configuration. Close it and run setup again.');
      }
    }
    if (wouldRestart) did(`Restart the daemon on port ${target.port}, if it belongs to Levitate`);
    else if (state === 'ready') keep(`Daemon running on port ${target.port}`);
    else if (state === 'offline') {
      if (dry) did(`Start the daemon on port ${target.port}`);
      else if (await startDaemon(ctx, target)) did(`Daemon started on port ${target.port}`);
      else fail(`The daemon did not answer on port ${target.port}. Run "doctor".`);
    } else {
      fail(
        `Port ${target.port} is used by a program that did not prove to be this daemon; it was not closed. ` +
          'Close that program (or the old daemon) and run setup again.'
      );
    }
  }

  say('');
  say('By hand:');
  say('  1. Open chrome://extensions and turn on "Developer mode".');
  say('  2. Click "Load unpacked" (or Reload, if the card is already there) and choose the folder:');
  say(`     ${ctx.extensionDir}`);
  if (!fs.existsSync(path.join(ctx.extensionDir, 'manifest.json'))) {
    warn('That folder does not have the built extension yet. Run "npm run build".');
  }
  if (!paired) {
    say(`  3. Paste the token in the panel, in Settings, Advanced. To see it: "${ctx.nodePath}" "${ctx.cliPath}" token`);
  }
  return { ok, lines };
}
