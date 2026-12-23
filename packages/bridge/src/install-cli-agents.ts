/**
 * OpenCode and Codex: registered with their own `mcp add`. Their configuration is only read here, except for
 * what neither command does (removing an OpenCode server, and the time limit in both), which changes the bytes
 * of our entry alone.
 */
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { InstallContext, InstallOptions, RunResult } from './install-context.js';
import { isObject, writeFileAtomic, type JsonObject } from './install-files.js';
import { MCP_NAME, desiredEntry, hasSafeCommand, isCurrent, isLevitateEntry, pointsHere, type ServerEntry } from './install-mcp.js';
import type { Receipt } from './install-receipt.js';
import { addProperty, isBareEmpty, parseJsonc, removeProperty } from './jsonc.js';

export const CLI_AGENTS = ['opencode', 'codex'] as const;
export type CliAgent = (typeof CLI_AGENTS)[number];

const LABEL: Record<CliAgent, string> = { opencode: 'OpenCode', codex: 'Codex' };
const SKIP: Record<CliAgent, keyof InstallOptions> = { opencode: 'noOpencode', codex: 'noCodex' };
/** OpenCode 1 gives up on a tool after one minute, and an approval in the panel waits for two. */
export const OPENCODE_TIMEOUT_MS = 180_000;
/** Codex too, and `mcp add` has no option for it. */
export const CODEX_TIMEOUT = { key: 'tool_timeout_sec', value: 180 } as const;

/**
 * What our own entry gets besides what `mcp add` writes, by format. Version 2 (`mcp.servers`) waits for hours, and
 * would skip the server over a number as `timeout`. It puts MCP tools behind its "code mode", where the beta
 * tested did not list them: direct tools, which Levitate batches by itself, work.
 */
const ownSetting = (at: string[] | undefined): [key: string, value: number | boolean] =>
  !at ? [CODEX_TIMEOUT.key, CODEX_TIMEOUT.value] : at.length === 2 ? ['timeout', OPENCODE_TIMEOUT_MS] : ['codemode', false];

/**
 * The panel knows a program by the name it gives when it connects, and the OpenCode 2 beta tested gives the
 * generic "cli": its registration also says who it is.
 */
export const OPENCODE_ENV = { LEVITATE_CALLER: 'opencode' };

export interface Report {
  keep(text: string): void;
  did(text: string): void;
  warn(text: string): void;
  fail(text: string): void;
}

interface Found {
  /** In the shape of the other agents: `command`, `args`, `env`. */
  entry: ServerEntry;
  /** The person added settings that `mcp add` would not write back. */
  extras: boolean;
  disabled: boolean;
  file: string;
  /** OpenCode: its path inside the file. */
  at?: string[];
  /** The whole entry. */
  item: JsonObject;
}

/** Neither format accepts it: the file counts as one that cannot be understood. */
const NOT_UTF8 = '\0';

/** Bytes that are not UTF-8 would be lost on writing the text back, by us or by `mcp add`. */
const readText = (file: string): string | null => {
  try {
    const bytes = fs.readFileSync(file);
    return isUtf8(bytes) ? bytes.toString('utf8') : NOT_UTF8;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
};

/** Through a link, to the file it points to: the rename would leave a common file in its place. */
const writeText = (file: string, text: string): void => writeFileAtomic(fs.realpathSync(file), text);

export const findCliAgent = (ctx: InstallContext, agent: CliAgent): string | null =>
  agent === 'codex' ? ctx.findProgram('codex') : (ctx.findProgram('opencode') ?? ctx.findProgram('opencode2'));

/** Their commands look for a project configuration in the current folder: not in whoever's it is. */
const run = (ctx: InstallContext, program: string, args: string[]): Promise<RunResult> => {
  // `cmd` reads these even between quotes, and the value could run another command.
  if (/\.(cmd|bat)$/i.test(program) && args.some((a) => /["%\r\n]/.test(a))) return Promise.resolve({ code: 1, stdout: '' });
  return ctx.run(program, args, fs.existsSync(ctx.configDir) ? ctx.configDir : ctx.homeDir);
};

const opencodeFiles = (dir: string): string[] =>
  ['config.json', 'opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc'].map((f) =>
    path.join(dir, f)
  );

/** `null`: some file cannot be understood. In order of precedence: the last one is what OpenCode uses. */
function readOpencode(ctx: InstallContext): Found[] | null {
  const found: Found[] = [];
  for (const file of ctx.opencodeDirs.flatMap(opencodeFiles)) {
    const text = readText(file);
    if (text === null) continue;
    const data = parseJsonc(text);
    if (!data) return null;
    // Version 1 keeps servers in `mcp`; version 2, in `mcp.servers`, and also reads the first.
    for (const at of [['mcp', MCP_NAME], ['mcp', 'servers', MCP_NAME]]) {
      const raw = at.reduce<unknown>((o, key) => (isObject(o) ? o[key] : undefined), data);
      if (raw === undefined) continue;
      const item: JsonObject = isObject(raw) ? raw : {};
      const [command, ...args] = Array.isArray(item.command) ? (item.command as unknown[]) : [];
      found.push({
        entry: { command, args, ...(isObject(item.environment) ? { env: item.environment } : {}) },
        extras: Object.entries(item).some(([key, value]) => {
          const [own, ownValue] = ownSetting(at);
          return !(['type', 'command', 'environment'].includes(key) || (key === own && value === ownValue) || (key === 'enabled' && value === true));
        }),
        disabled: item.enabled === false || item.disabled === true,
        item,
        file,
        at,
      });
    }
  }
  return found;
}

const codexFile = (ctx: InstallContext): string => path.join(ctx.codexHome, 'config.toml');

const OWN_LINE = new RegExp(`^(?:(?:command|args|env)\\s*=|${CODEX_TIMEOUT.key}\\s*=\\s*${CODEX_TIMEOUT.value}$)`);

/** Anything in our table besides what `mcp add` writes, comments included, or a form we do not recognize. */
function tomlHasExtras(text: string): boolean {
  let table = '';
  let seen = false;
  for (const line of text.split(/\r?\n/).map((l) => l.trim())) {
    const header = /^\[\s*([^\]]+?)\s*\]/.exec(line);
    if (header) table = header[1]!.replace(/["']/g, '');
    const ours = table === `mcp_servers.${MCP_NAME}`;
    if (!ours && !table.startsWith(`mcp_servers.${MCP_NAME}.`)) continue;
    seen = true;
    if (header) {
      if (!ours && table !== `mcp_servers.${MCP_NAME}.env`) return true;
    } else if (line && (line.startsWith('#') || (ours && !OWN_LINE.test(line)))) return true;
  }
  return !seen;
}

async function readCodex(ctx: InstallContext): Promise<Found[] | null> {
  const text = readText(codexFile(ctx));
  // Without the name in the file there is nothing to ask the program about.
  if (text === NOT_UTF8) return null;
  if (!text?.includes(MCP_NAME)) return [];
  const program = findCliAgent(ctx, 'codex');
  if (!program) return null;
  const res = await run(ctx, program, ['mcp', 'get', MCP_NAME, '--json']);
  if (res.code !== 0) return /No MCP server named/.test(res.stderr ?? '') ? [] : null;
  const data = parseJsonc(res.stdout.slice(Math.max(0, res.stdout.indexOf('{'))));
  if (!data || !isObject(data.transport)) return null;
  const { command, args, env } = data.transport;
  return [
    {
      entry: { command, args, ...(isObject(env) ? { env } : {}) },
      extras: tomlHasExtras(text),
      disabled: data.enabled === false,
      file: codexFile(ctx),
      // Codex shows as null what is not set.
      item: Object.fromEntries(Object.entries(data).filter(([, value]) => value !== null)),
    },
  ];
}

const read = async (ctx: InstallContext, agent: CliAgent): Promise<Found[] | null> =>
  agent === 'codex' ? readCodex(ctx) : readOpencode(ctx);

/** Version 2 has another binary name during its beta, and asks for `--global`. */
async function isOpencode2(ctx: InstallContext, program: string): Promise<boolean> {
  if (/^opencode2(\.\w+)?$/i.test(path.basename(program))) return true;
  const help = await run(ctx, program, ['mcp', 'add', '--help']);
  return /--global\b/.test(help.stdout + (help.stderr ?? ''));
}

async function add(ctx: InstallContext, agent: CliAgent, program: string, entry: ServerEntry): Promise<boolean> {
  const env = Object.entries(isObject(entry.env) ? entry.env : {}).flatMap(([k, v]) => ['--env', `${k}=${String(v)}`]);
  const global = agent === 'opencode' && (await isOpencode2(ctx, program)) ? ['--global'] : [];
  const command = [String(entry.command), ...(Array.isArray(entry.args) ? entry.args.map(String) : [])];
  return (await run(ctx, program, ['mcp', 'add', MCP_NAME, ...global, ...env, '--', ...command])).code === 0;
}

const CODEX_HEADER = new RegExp(`^[ \\t]*\\[mcp_servers\\.(?:${MCP_NAME}|"${MCP_NAME}")\\][ \\t]*(?:\\r?\\n)`, 'gm');

/** Gives an entry just written by `mcp add` the setting of its format. */
async function addOwnSetting(ctx: InstallContext, agent: CliAgent, found: Found, report: Report): Promise<void> {
  const [key, value] = ownSetting(found.at);
  if (found.item[key] !== undefined) return;
  const before = readText(found.file)!;
  if (found.at) {
    const text = addProperty(before, found.at, key, value);
    if (text) return writeText(found.file, text);
  } else if (before.match(CODEX_HEADER)?.length === 1) {
    writeText(found.file, before.replace(CODEX_HEADER, (line) => `${line}${key} = ${value}${/\r?\n$/.exec(line)![0]}`));
    // Codex itself says whether it understood, and that nothing else in the entry changed.
    const now = (await read(ctx, agent))?.at(-1)?.item;
    if (isDeepStrictEqual(now, { ...found.item, [key]: value })) return;
    writeText(found.file, before);
  }
  report.warn(`${LABEL[agent]}: ${settingByHand(found)}`);
}

const settingByHand = ({ at, file }: Found): string => {
  const [key, value] = ownSetting(at);
  return at ? `add "${key}": ${value} to "${MCP_NAME}" in ${file}.` : `add ${key} = ${value} under [mcp_servers.${MCP_NAME}] in ${file}.`;
};

/** What a person can do by hand when nothing was changed for them. */
const byHand = (ctx: InstallContext, agent: CliAgent): string =>
  `Set it by hand: "${ctx.nodePath}" "${ctx.cliPath}" mcp-config --format ${agent}`;

export async function setupCliAgent(
  ctx: InstallContext,
  agent: CliAgent,
  opts: InstallOptions,
  receipt: Receipt,
  saveReceipt: () => void,
  report: Report
): Promise<void> {
  const label = LABEL[agent];
  if (opts[SKIP[agent]]) return;
  const program = findCliAgent(ctx, agent);
  if (!program) return report.keep(`${label} not found; nothing to register`);
  const found = await read(ctx, agent);
  if (found === null) return report.fail(`${label}: its MCP configuration could not be read and was not changed.`);
  const current = found.at(-1);
  if (current && isCurrent(ctx, current.entry)) {
    return report.keep(`${label}: MCP "${MCP_NAME}" is already registered${current.disabled ? ', and turned off' : ''}`);
  }
  if (current && !isLevitateEntry(current.entry)) {
    return report.warn(`${label}: an entry "${MCP_NAME}" runs something that is not Levitate; it was not changed.`);
  }
  if (current?.extras) {
    return report.warn(`${label}: "${MCP_NAME}" has settings of yours and was not changed. ${byHand(ctx, agent)}`);
  }
  if (opts.dryRun) return report.did(`${label}: Register the MCP "${MCP_NAME}"`);
  if (current && agent === 'opencode') {
    // `mcp add` writes to one file, in one format: an entry anywhere else would stay in front of the new one.
    const v2 = await isOpencode2(ctx, program);
    const candidates = opencodeFiles(ctx.opencodeDirs.at(-1)!).slice(1, v2 ? 5 : 3);
    const target = candidates.find((f) => fs.existsSync(f)) ?? candidates[0]!;
    if (current.file !== target || (current.at!.length === 3) !== v2) {
      return report.warn(`${label}: "${MCP_NAME}" is in ${current.file}, where "mcp add" would not replace it. ${byHand(ctx, agent)}`);
    }
  }
  const before = receipt.cli?.[agent];
  receipt.cli ??= {};
  const other = current && !pointsHere(ctx, current.entry) ? current : undefined;
  receipt.cli[agent] = before ?? {
    previous: other?.entry ?? null,
    ...(agent === 'opencode' ? { had: existingObjects(ctx) } : {}),
    hadSetting: other?.item[ownSetting(other.at)[0]] !== undefined,
  };
  saveReceipt();
  const wanted = desiredEntry(ctx, 'agy', current?.entry);
  if (agent === 'opencode') wanted.env = { ...(isObject(wanted.env) ? wanted.env : {}), ...OPENCODE_ENV };
  await add(ctx, agent, program, wanted);
  // What it wrote counts, and not how it ended: it may write and then fail.
  const now = await read(ctx, agent);
  const after = now?.at(-1);
  if (!after || !pointsHere(ctx, after.entry)) {
    // The record of what was there is only dropped while that is still there.
    if (!before && now && isDeepStrictEqual(after?.entry, current?.entry)) delete receipt.cli[agent];
    saveReceipt();
    return report.fail(`${label}: could not register the MCP. ${byHand(ctx, agent)}`);
  }
  report.did(`${label}: Register the MCP "${MCP_NAME}"`);
  await addOwnSetting(ctx, agent, after, report);
}

/** Which of the objects that hold servers some OpenCode file already had. */
const existingObjects = (ctx: InstallContext): string[] => {
  const all = ctx.opencodeDirs.flatMap(opencodeFiles).map((file) => parseJsonc(readText(file) ?? '{}'));
  return [
    ...(all.some((data) => data?.mcp !== undefined) ? ['mcp'] : []),
    ...(all.some((data) => isObject(data?.mcp) && data.mcp.servers !== undefined) ? ['mcp.servers'] : []),
  ];
};

/** Takes our entry out of one OpenCode file, and the objects `setup` made to hold it. */
function removeFromOpencode(file: string, at: string[], had: string[]): boolean {
  let text = removeProperty(readText(file)!, at);
  if (text === null) return false;
  for (let depth = at.length - 1; depth > 0; depth -= 1) {
    const holder = at.slice(0, depth);
    if (!had.includes(holder.join('.')) && isBareEmpty(text, holder)) text = removeProperty(text, holder) ?? text;
  }
  writeText(file, text);
  return true;
}

/** `true` when the record of what was there before must outlive this uninstall. */
export async function uninstallCliAgent(
  ctx: InstallContext,
  agent: CliAgent,
  dry: boolean,
  receipt: Receipt,
  report: Report
): Promise<boolean> {
  const label = LABEL[agent];
  const record = receipt.cli?.[agent];
  const program = findCliAgent(ctx, agent);
  const cannotRestore = (): boolean => {
    report.warn(
      `${label}: not found, and only it can put back the previous registration of "${MCP_NAME}". Nothing was changed in it, ` +
        'and the record of that registration was kept: run "uninstall" again with the program installed, or remove the entry by hand.'
    );
    return true;
  };
  const found = await read(ctx, agent);
  if (found === null) {
    const text = `${label}: its configuration could not be read; remove "${MCP_NAME}" by hand if it is there.`;
    if (record?.previous && !program) return cannotRestore();
    // With the program gone there is nothing to try again later: as for the other agents, a warning.
    if (record && program) report.fail(text);
    else report.warn(text);
    return false;
  }
  const current = found.at(-1);
  if (!current) return false;
  if (!pointsHere(ctx, current.entry) || !record) {
    report.warn(`${label}: "${MCP_NAME}" ${record ? 'points somewhere else' : 'was not registered by setup'} and was kept.`);
    return false;
  }
  const { previous } = record;
  if (previous && !program) return cannotRestore();
  const done = () => report.did(`${label}: ${previous ? 'Restore the previous registration of' : 'Remove'} "${MCP_NAME}"`);
  if (dry) {
    done();
    return false;
  }
  let ok: boolean;
  if (previous) {
    ok = await add(ctx, agent, program!, previous);
    const restored = ok && record.hadSetting ? (await read(ctx, agent))?.at(-1) : undefined;
    if (restored) await addOwnSetting(ctx, agent, restored, report);
  }
  else if (agent === 'codex') ok = (await run(ctx, program!, ['mcp', 'remove', MCP_NAME])).code === 0;
  else {
    ok = found
      .filter((f) => pointsHere(ctx, f.entry))
      .reverse()
      .every((f) => removeFromOpencode(f.file, f.at!, record.had ?? ['mcp', 'mcp.servers']));
  }
  if (ok) done();
  else report.fail(`${label}: could not undo the registration; remove "${MCP_NAME}" by hand.`);
  return false;
}

export interface CliCheck {
  id: string;
  level: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

/** `null` when the program is not installed and `setup` never registered in it: nothing to say. */
export async function checkCliAgent(ctx: InstallContext, agent: CliAgent, receipt: Receipt): Promise<CliCheck | null> {
  const id = `mcp-${agent}`;
  const label = LABEL[agent];
  const check = (level: CliCheck['level'], message: string, fix?: string): CliCheck => ({ id, level, message, ...(fix ? { fix } : {}) });
  if (!findCliAgent(ctx, agent)) {
    return receipt.cli?.[agent] ? check('warn', `${label}: not found, MCP not checked`) : null;
  }
  const found = await read(ctx, agent);
  if (found === null) return check('error', `${label}: MCP configuration could not be read`, 'Fix the configuration file of the program.');
  const current = found.at(-1);
  if (!current) return check('warn', `${label}: MCP "${MCP_NAME}" not registered`, 'Run "setup".');
  if (current.disabled) return check('warn', `${label}: MCP turned off`, `Turn on "${MCP_NAME}" in ${label}.`);
  if (!pointsHere(ctx, current.entry)) return check('warn', `${label}: MCP points to another installation or program`, 'Run "setup".');
  if (!hasSafeCommand(current.entry)) return check('warn', `${label}: the MCP calls Node without the full path, or by a path that no longer exists`, 'Run "setup".');
  const [key, value] = ownSetting(current.at);
  const byHand = settingByHand(current).replace(/^a/, 'A');
  // The panel waits two minutes for an answer: two thirds of the limit we set.
  if (typeof value === 'number' && !(Number(current.item[key]) >= (value * 2) / 3)) {
    return check('warn', `${label}: may give up before an approval is answered`, byHand);
  }
  if (value === false && current.item[key] !== false) {
    return check('warn', `${label}: the model may not see the tools`, byHand);
  }
  return check('ok', `${label}: MCP "${MCP_NAME}" registered`);
}
