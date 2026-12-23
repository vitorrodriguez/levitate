/** Finds out what answers on the port and stops only what proves to be the Levitate daemon. */
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { getDaemonState, requestDaemon } from './daemon-client.js';
import type { BridgeConfig } from './config.js';
import type { InstallContext } from './install-context.js';

export type Target = Pick<BridgeConfig, 'host' | 'port' | 'token'>;

/** `foreign`: there is a program on the port that did not even answer as HTTP. */
export type PortState = 'ready' | 'offline' | 'outdated' | 'untrusted' | 'foreign';

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1_000, () => done(true));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export async function probePort(target: Target): Promise<PortState> {
  const state = await getDaemonState(target);
  return state === 'offline' && (await isListening(target.port)) ? 'foreign' : state;
}

async function waitFor(check: () => Promise<boolean>, ms = 6_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  do {
    if (await check()) return true;
    await sleep(150);
  } while (Date.now() < deadline);
  return false;
}

export async function startDaemon(ctx: InstallContext, target: Target): Promise<boolean> {
  ctx.spawnDaemon();
  return waitFor(async () => (await getDaemonState(target)) === 'ready');
}

/**
 * PID of what listens on the port, only if its command line is this installation's CLI followed by
 * `daemon`. It is the proof for the old daemon, which lacks the shutdown route.
 */
async function findOwnDaemonPid(ctx: InstallContext, port: number): Promise<number | null> {
  const windows = ctx.platform === 'win32';
  const tool = ctx.findProgram(windows ? 'powershell' : 'lsof');
  const psTool = windows ? tool : ctx.findProgram('ps');
  if (!tool || !psTool) return null;
  const powershell = (script: string) =>
    ctx.run(tool, ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`]);
  const listen = windows
    ? await powershell(`(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue).OwningProcess`)
    : await ctx.run(tool, ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
  const pid = Number(listen.stdout.trim().split(/\s+/)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const line = windows
    ? await powershell(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`)
    : await ctx.run(psTool, ['-p', String(pid), '-o', 'command=']);
  const command = line.stdout.trim().replace(/"/g, '');
  const expected = `${ctx.cliPath} daemon`;
  const matches = windows ? command.toLowerCase().endsWith(expected.toLowerCase()) : command.endsWith(expected);
  return matches ? pid : null;
}

/** Returns `false` when there is no proof that it is our daemon; nothing is shut down in that case. */
export async function stopDaemon(ctx: InstallContext, target: Target): Promise<boolean> {
  const state = await probePort(target);
  if (state === 'offline') return true;
  const gone = () => waitFor(async () => !(await isListening(target.port)));
  if (state === 'ready') {
    // The route only accepts the signed request, on the same connection where the daemon proved who it is.
    const res = await requestDaemon(target, { method: 'POST', path: '/rpc/shutdown', timeoutMs: 3_000 });
    if (res.status === 200) return gone();
  }
  const pid = await findOwnDaemonPid(ctx, target.port);
  if (pid === null) return false;
  try {
    process.kill(pid);
  } catch {
    return false;
  }
  return gone();
}
