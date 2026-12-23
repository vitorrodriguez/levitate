/** Daemon autostart at login. */
import fs from 'node:fs';
import path from 'node:path';
import { sameConfigDir, windowsTool, type InstallContext } from './install-context.js';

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

/**
 * Same program and same configuration folder: one copy of the program may serve two installations.
 * Accepts the `.vbs` from the old installer, which quotes the CLI the same way.
 */
export function autostartPointsHere(ctx: InstallContext, content: Buffer): boolean {
  const text = content.toString('utf16le');
  if (!text.toLowerCase().includes(`"${ctx.cliPath.toLowerCase()}"`)) return false;
  return sameConfigDir(ctx, /\("AGY_BRIDGE_CONFIG_DIR"\) = "([^"]*)"/i.exec(text)?.[1]);
}

/**
 * `missing` includes a disabled task: it starts nothing. `unknown` is a task with this name that runs
 * something we do not recognise, or that could not be read well enough to say.
 */
export type TaskState = 'missing' | 'here' | 'other' | 'unknown';
type TaskContext = Pick<InstallContext, 'platform' | 'cliPath' | 'homeDir' | 'configDir' | 'findProgram' | 'run'>;

const schtasksOf = (ctx: TaskContext): string | null => (ctx.platform === 'win32' ? ctx.findProgram('schtasks') : null);

const XML_ENTITIES: Record<string, string> = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' };

const comparable = (text: string): string =>
  text
    .replace(/&(quot|apos|lt|gt|amp);/g, (_, name: string) => XML_ENTITIES[name]!)
    .replace(/\//g, '\\')
    .normalize('NFC')
    .toLowerCase();

const actionOf = (xml: string): string => comparable(/<Actions[\s>][\s\S]*?<\/Actions>/i.exec(xml)?.[0] ?? '');

/**
 * `schtasks` answers in the code page of the console, which turns an accented letter into others, or into the
 * plain one. Is this `file` after that, or another folder that differs only there? Either is possible.
 */
const maybeMangled = (action: string, file: string): boolean =>
  new RegExp(file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[^\x00-\x7f]+/g, (run) => `[^\\\\"]{1,${run.length * 4}}`)).test(action);

/** The same definition with its letters whole. Slower to start, so it is only asked when in doubt. */
async function exactAction(ctx: TaskContext): Promise<string> {
  const script =
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; $s=New-Object -ComObject Schedule.Service; $s.Connect(); ' +
    `$s.GetFolder('\\').GetTask('${TASK_NAME}').Xml`;
  return actionOf((await ctx.run(windowsTool('powershell'), ['-NoProfile', '-NonInteractive', '-Command', script])).stdout);
}

/** The scheduled task made outside `setup`: does it start this installation, or another one? */
export async function scheduledTaskState(ctx: TaskContext): Promise<TaskState> {
  const schtasks = schtasksOf(ctx);
  if (schtasks === null) return 'missing';
  const { code, stdout } = await ctx.run(schtasks, ['/Query', '/TN', TASK_NAME, '/XML']);
  if (code !== 0) return 'missing';
  // Triggers have an `Enabled` of their own; the one of the task is in `Settings`.
  if (/<Settings>[\s\S]*?<Enabled>\s*false\s*<\/Enabled>[\s\S]*?<\/Settings>/i.test(stdout)) return 'missing';
  const file = comparable(ctx.cliPath);
  let action = actionOf(stdout);
  if (!action.includes(file) && maybeMangled(action, file)) {
    action = await exactAction(ctx);
    // Still in doubt: `other` would let `setup` turn off what may be our own task.
    if (!action) return 'unknown';
  }
  if (action.includes(file)) {
    // A task does not carry the configuration folder: what it starts uses the default one.
    return sameConfigDir(ctx, undefined) ? 'here' : 'other';
  }
  return /\\packages\\bridge\\dist\\src\\cli\.js/.test(action) ? 'other' : 'unknown';
}

/** What to type when Windows does not let us do it. */
export const taskCommand = (enable: boolean): string =>
  `schtasks /Change /TN "${TASK_NAME}" ${enable ? '/ENABLE' : '/DISABLE'}`;

export async function setScheduledTask(ctx: TaskContext, enable: boolean): Promise<boolean> {
  const schtasks = schtasksOf(ctx);
  return schtasks !== null && (await ctx.run(schtasks, ['/Change', '/TN', TASK_NAME, enable ? '/ENABLE' : '/DISABLE'])).code === 0;
}

/** Outside Windows, `setup` registers nothing; it only says what to do. */
export const manualAutostartHint = (ctx: InstallContext): string =>
  `Starting with the system is not set up on this platform. Add this to your login programs: "${ctx.nodePath}" "${ctx.cliPath}" daemon`;
