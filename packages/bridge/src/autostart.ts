/** Daemon autostart at login. */
import fs from 'node:fs';
import path from 'node:path';
import type { InstallContext } from './install-context.js';

export const TASK_NAME = 'Levitate Daemon';

/** UTF-16LE with BOM: it is what Windows Script Host reads when the path has accented characters. */
export function buildVbs(ctx: InstallContext): Buffer {
  const lines = ['Set shell = CreateObject("WScript.Shell")'];
  if (ctx.configDirOverride) {
    lines.push(`shell.Environment("Process")("AGY_BRIDGE_CONFIG_DIR") = "${ctx.configDirOverride}"`);
  }
  lines.push(`shell.Run """${ctx.nodePath}"" ""${ctx.cliPath}"" daemon", 0, False`, '');
  return Buffer.from(`\uFEFF${lines.join('\r\n')}`, 'utf16le');
}

export const autostartFile = (ctx: InstallContext): string | null =>
  ctx.platform === 'win32' ? path.join(ctx.startupDir, `${TASK_NAME}.vbs`) : null;

export function readAutostart(ctx: InstallContext): Buffer | null {
  const file = autostartFile(ctx);
  return file && fs.existsSync(file) ? fs.readFileSync(file) : null;
}

/** Accepts the `.vbs` from the old installer, which quotes the CLI the same way. */
export const autostartPointsHere = (ctx: InstallContext, content: Buffer): boolean =>
  content.toString('utf16le').toLowerCase().includes(`"${ctx.cliPath.toLowerCase()}"`);

/**
 * Scheduled task created outside `setup`: it already starts the daemon, so no second autostart is created.
 */
export async function hasScheduledTask(ctx: InstallContext): Promise<boolean> {
  const schtasks = ctx.platform === 'win32' ? ctx.findProgram('schtasks') : null;
  return schtasks !== null && (await ctx.run(schtasks, ['/Query', '/TN', TASK_NAME])).code === 0;
}

/** Outside Windows, `setup` registers nothing; it only says what to do. */
export const manualAutostartHint = (ctx: InstallContext): string =>
  `Starting with the system is not set up on this platform. Add this to your login programs: "${ctx.nodePath}" "${ctx.cliPath}" daemon`;
