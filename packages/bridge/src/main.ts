/** The program's commands. The caller is `cli.ts`, which chooses the version. */
// First: it keeps `ws` from loading code from outside the installation.
import { findInstallRoot, findProgramDir, launcherOf } from './install-versions.js';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { BRIDGE_VERSION } from '@agy-chrome/shared';
import {
  getConfigDir,
  getConfigPath,
  loadOrCreateConfig,
  rotateToken,
} from './config.js';
import { installClaudeMcpConfig } from './claude-setup.js';
import { createBridgeDaemon, type BridgeDaemon } from './daemon.js';
import { DaemonNotReadyError, describeDaemonProblem, requestDaemon } from './daemon-client.js';
import { createRealContext, parseInstallArgs } from './install-context.js';
import { probePort } from './install-daemon.js';
import { formatMcpConfig } from './mcp-config.js';
import { startMcpServer } from './mcp-server.js';
import { runNativeHost } from './native-host.js';
import { runDoctor, formatDoctor } from './doctor.js';
import { runSetup } from './setup.js';
import { runUninstall } from './uninstall.js';
import { buildTelemetryReport, formatTelemetryReport } from './telemetry-report.js';
import { settleInstall } from './update-swap.js';
import { createUpdater } from './updater.js';
import type { BridgeConfig } from './config.js';

function printUsage(): void {
  console.error(
    [
      'Usage: agy-chrome-bridge <command>',
      '',
      'Commands:',
      '  setup           Install everything (--dry-run --no-claude --no-agy --no-opencode --no-codex --no-autostart --no-daemon --no-native-host --extension-id <id>)',
      '  doctor          Read-only diagnosis (--json)',
      '  uninstall       Undo what setup did (--dry-run --purge)',
      '  daemon          Start the local WebSocket + HTTP bridge daemon',
      '  mcp             Run the MCP stdio server for Antigravity, Claude Code and other programs',
      '  mcp-config      Print the block to paste into another MCP program (--format opencode|codex|vscode)',
      '  install-claude  Register agy-chrome-bridge MCP server in ~/.claude.json',
      '  token           Print the local pairing token (creates config if needed)',
      '  rotate-token    Save a new pairing token and stop the daemon that uses the old one',
      '  status          Check whether the local daemon and extension are connected',
      '  telemetry       Analyze audit.jsonl (--since 24h|7d|ISO --caller mcp|claude|sidepanel --json)',
    ].join('\n')
  );
}

async function checkStatus(): Promise<void> {
  const config = loadOrCreateConfig();
  try {
    const res = await requestDaemon(config, { method: 'GET', path: '/rpc/status', timeoutMs: 1500 });
    console.log(JSON.stringify(res.data));
    if (res.status !== 200) process.exitCode = 1;
  } catch (err) {
    const problem = err instanceof DaemonNotReadyError && err.state !== 'offline' ? err.state : null;
    console.log(
      JSON.stringify(
        {
          ok: false,
          error: problem ? describeDaemonProblem(problem, config.port) : 'Daemon is not running',
          expectedEndpoint: `http://${config.host}:${config.port}`,
        },
        null,
        2
      )
    );
    process.exitCode = 1;
  }
}

/** Starts the server of the version that is current now, detached from this process. */
function spawnCurrentDaemon(root: string) {
  const child = spawn(process.execPath, [launcherOf(root), 'daemon'], {
    // Outside the installation: on Windows, a process's working folder cannot be renamed.
    cwd: getConfigDir(),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return child;
}

/**
 * Another server of ours serves the port. If this one has already released it, any will do: the new version
 * may have given up on its own and started the previous one, which has the same number as this one.
 */
async function isReplaced(config: BridgeConfig, released: boolean): Promise<boolean> {
  const res = await requestDaemon(config, { method: 'GET', path: '/rpc/status', timeoutMs: 1_500 }).catch(() => null);
  const { bridgeVersion, settled } = (res?.data ?? {}) as { bridgeVersion?: string; settled?: boolean };
  // While it checks itself, it may still give up.
  return res?.status === 200 && settled !== false && (released || bridgeVersion !== BRIDGE_VERSION);
}

/** How long it waits for someone to take the port. */
const START_PATIENCE_MS = 20_000;
/** With the port taken, the new server is checking itself and is slow to answer on a slow computer. */
const SETTLE_PATIENCE_MS = 60_000;

/**
 * Hands the port to the new version's server and stays until it serves. If it does not, undoes and starts
 * the old one.
 */
async function replaceDaemon(config: BridgeConfig, daemon: BridgeDaemon, root: string, undo: () => Promise<void>): Promise<void> {
  const released = await Promise.race([daemon.stop().then(() => true), sleep(5_000).then(() => false)]);
  const child = spawnCurrentDaemon(root);
  const startedAt = Date.now();
  let patience = START_PATIENCE_MS;
  while (Date.now() - startedAt < patience) {
    if (await isReplaced(config, released)) process.exit(0);
    patience = released && (await probePort(config)) !== 'offline' ? SETTLE_PATIENCE_MS : START_PATIENCE_MS;
    await sleep(200);
  }
  child.kill();
  await undo().catch((err: unknown) => console.error('[levitate] Rollback incomplete; the next start finishes it:', err));
  spawnCurrentDaemon(root);
  process.exit(1);
}

async function runDaemon(): Promise<void> {
  const config = loadOrCreateConfig();
  const root = findInstallRoot(import.meta.url);
  let shutdown = async (): Promise<void> => process.exit(0);
  const daemon = createBridgeDaemon(config, {
    onShutdownRequest: () => void shutdown(),
    updates: (hooks) =>
      createUpdater({ ...hooks, root, configDir: getConfigDir(), restart: (undo) => replaceDaemon(config, daemon, root, undo) }),
    // Only whoever took the port touches the installation.
    onListening: async () => {
      if (await settleInstall(root, findProgramDir(import.meta.url))) return;
      await daemon.stop();
      spawnCurrentDaemon(root);
      process.exit(1);
    },
  });
  const port = await daemon.start();
  console.log(`Levitate Bridge daemon listening on ws://${config.host}:${port}/ws`);
  console.log(`Config: ${getConfigPath()}`);
  console.log(`Workspace: ${config.workspaceDir}`);
  console.log('Run "npm.cmd run token" (or "agy-chrome-bridge token") to view your pairing token.');

  shutdown = async () => {
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

export async function main(): Promise<void> {
  const cmd = process.argv[2] || 'daemon';

  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printUsage();
    return;
  }

  if (cmd === 'token') {
    const config = loadOrCreateConfig();
    console.log(config.token);
    return;
  }

  if (cmd === 'rotate-token') {
    // The running daemon keeps the old token in memory. It exits on a request signed with that token, and
    // the extension, which loses the connection, starts it again and receives the new token.
    const before = loadOrCreateConfig();
    console.log(rotateToken().token);
    await requestDaemon(before, { method: 'POST', path: '/rpc/shutdown', timeoutMs: 3_000 }).catch(() => {});
    return;
  }

  if (cmd === 'status') {
    await checkStatus();
    return;
  }

  if (cmd === 'telemetry') {
    const rest = process.argv.slice(3);
    let since: string | undefined;
    let caller: string | undefined;
    let asJson = false;
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (arg === '--since' && rest[i + 1]) {
        since = rest[i + 1];
        i += 1;
      } else if (arg === '--caller' && rest[i + 1]) {
        caller = rest[i + 1];
        i += 1;
      } else if (arg === '--json') {
        asJson = true;
      }
    }
    const report = buildTelemetryReport({ since, caller });
    console.log(asJson ? JSON.stringify(report, null, 2) : formatTelemetryReport(report));
    return;
  }

  if (cmd === 'native-host') {
    await runNativeHost(createRealContext(), process.argv.slice(3));
    // After the reply there is nothing left to do, even if Chrome keeps the input open.
    process.exit(0);
  }

  if (cmd === 'setup' || cmd === 'doctor' || cmd === 'uninstall') {
    const opts = parseInstallArgs(cmd, process.argv.slice(3));
    const ctx = createRealContext(opts);
    if (cmd === 'doctor') {
      const report = await runDoctor(ctx);
      console.log(opts.json ? JSON.stringify(report, null, 2) : formatDoctor(report));
      if (!report.ok) process.exitCode = 1;
      return;
    }
    const run = cmd === 'setup' ? runSetup : runUninstall;
    const { ok, lines } = await run(ctx, opts);
    console.log(lines.join('\n'));
    if (!ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'mcp-config') {
    console.log(formatMcpConfig(createRealContext(), process.argv.slice(3)));
    return;
  }

  if (cmd === 'mcp') {
    await startMcpServer();
    return;
  }

  if (cmd === 'install-claude') {
    const res = installClaudeMcpConfig();
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'daemon') return runDaemon();

  printUsage();
  process.exitCode = 1;
}
