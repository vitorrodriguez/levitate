/**
 * Where each version of the program lives and which one is current.
 *
 *   <root>/packages, node_modules, extension what the installer copied
 *   <root>/versions/<version>/ what the one-button update brought, complete
 *   <root>/current.json which one is current; without it, the installer's
 *
 * The agents, Chrome and autostart know two fixed paths: the root `cli.js` and the `extension` folder.
 * `cli.js` is never replaced: it reads `current.json` and loads the right version. `current.json` is
 * replaced in a single step, so a power cut leaves either the old version or the new one.
 *
 * This file is used by the launcher: only Node modules, and the format does not change between versions,
 * because the launcher of an old installation must understand the versions that come later.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UpdateErrorCode, UpdateResult } from '@agy-chrome/shared';

/**
 * `ws` tries to load two optional modules that the package does not bring, and Node looks for a
 * missing module in every parent folder, up to the root of the disk, where any Windows account can
 * create one. These have to be set before `ws` loads: that is why `main.ts` imports this file first.
 * `cli.ts` is not enough, because an update does not replace the one already installed.
 */
process.env.WS_NO_BUFFER_UTIL = '1';
process.env.WS_NO_UTF_8_VALIDATE = '1';
/**
 * Windows looks for a program without a folder in the current one first, which may be a project that
 * someone else wrote. We start everything by full path; this also covers what those programs start.
 */
process.env.NoDefaultCurrentDirectoryInExePath = '1';

const VERSIONS = 'versions';
const POINTER = 'current.json';
const VERSION = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
/** Server starts of a new version that never got to serve, before going back to the previous one. */
const MAX_ATTEMPTS = 3;
/** Two agents and Chrome may start the server at the same instant: for the count, it is a single start. */
const SAME_ATTEMPT_MS = 10_000;

export interface Pointer {
  version: string;
  /** Version kept for going back. */
  previous?: string;
  result?: UpdateResult;
}

const SOURCE_DIR = path.join('packages', 'bridge', 'dist', 'src');

/** Folder of the version this code belongs to. */
export const findProgramDir = (moduleUrl: string): string =>
  path.resolve(path.dirname(fileURLToPath(moduleUrl)), '..', '..', '..', '..');

/** Fixed installation folder, also for code that runs from inside `versions/<version>`. */
export function findInstallRoot(moduleUrl: string): string {
  const own = findProgramDir(moduleUrl);
  const above = path.dirname(own);
  const top = path.dirname(above);
  return path.basename(above) === VERSIONS && fs.existsSync(launcherOf(top)) ? top : own;
}

/** The `cli.js` that the agents, Chrome and autostart know. */
export const launcherOf = (root: string): string => path.join(root, SOURCE_DIR, 'cli.js');
export const mainOf = (dir: string): string => path.join(dir, SOURCE_DIR, 'main.js');
export const versionsDir = (root: string): string => path.join(root, VERSIONS);
/**
 * Holds the extension of each version, including the installer's, and the program of those that came later.
 */
export const storeOf = (root: string, version: string): string => path.join(root, VERSIONS, version);

function readJson(file: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Version the installer copied. */
export const baseVersion = (root: string): string => String(readJson(path.join(root, 'package.json'))?.version ?? '');

/** `null` without the file, or with it unreadable: the installer's version applies. */
export function readPointer(root: string): Pointer | null {
  const data = readJson(path.join(root, POINTER));
  if (typeof data?.version !== 'string' || !VERSION.test(data.version)) return null;
  const { version, previous, result } = data as unknown as Pointer;
  return {
    version,
    ...(typeof previous === 'string' && VERSION.test(previous) ? { previous } : {}),
    ...(result && typeof result === 'object' ? { result } : {}),
  };
}

/** Writes, flushes to disk and only then renames: there is never half a file in place. */
export function writeDurable(file: string, content: string | Buffer): void {
  const temporary = `${file}.${process.pid}.tmp`;
  const handle = fs.openSync(temporary, 'w');
  try {
    fs.writeFileSync(handle, content);
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
  fs.renameSync(temporary, file);
}

export const writePointer = (root: string, pointer: Pointer): void =>
  writeDurable(path.join(root, POINTER), `${JSON.stringify(pointer, null, 2)}\n`);

export const currentVersion = (root: string): string => readPointer(root)?.version ?? baseVersion(root);

/** Folder with that version's program. */
export const programOf = (root: string, version: string): string =>
  version === baseVersion(root) ? root : storeOf(root, version);

type Mark = 'attempts' | 'booted' | 'confirmed';
const markFile = (root: string, version: string, mark: Mark): string => path.join(storeOf(root, version), mark);
/** `booted`: its server has already served. `confirmed`: its extension has also connected. */
export const hasMark = (root: string, version: string, mark: Mark): boolean =>
  version === baseVersion(root) || fs.existsSync(markFile(root, version, mark));
export const setMark = (root: string, version: string, mark: Mark): void => {
  if (!hasMark(root, version, mark)) fs.writeFileSync(markFile(root, version, mark), '');
};

/** The server of the version kept in `dir` has served at least once. */
export const hasAnswered = (dir: string): boolean => fs.existsSync(path.join(dir, 'booted'));

/** Gives up on the current version. The extension folder is rebuilt by whoever takes the port next. */
export function abandonCurrent(root: string, error: UpdateErrorCode): void {
  const pointer = readPointer(root);
  if (!pointer) return;
  const back = pointer.previous ?? baseVersion(root);
  writePointer(root, {
    version: back,
    result: { kind: 'failed', from: back, to: pointer.version, at: Date.now(), error },
  });
}

/**
 * Folder of the version this process should load. Only a server start counts an attempt and switches
 * version: the other commands may run at any time, even in the middle of an update.
 */
export function chooseProgram(root: string, command: string): string {
  const version = readPointer(root)?.version;
  if (version === undefined || version === baseVersion(root)) return root;
  const dir = storeOf(root, version);
  if (!fs.existsSync(mainOf(dir))) {
    if (command === 'daemon') abandonCurrent(root, 'server_did_not_start');
    return root;
  }
  if (command === 'daemon' && !hasMark(root, version, 'booted')) {
    const attempts = markFile(root, version, 'attempts');
    const last = fs.statSync(attempts, { throwIfNoEntry: false });
    // One byte per start: two processes at the same time do not erase each other's count.
    if (!last || Math.abs(Date.now() - last.mtimeMs) > SAME_ATTEMPT_MS) fs.appendFileSync(attempts, '.');
    if (fs.statSync(attempts).size > MAX_ATTEMPTS) {
      abandonCurrent(root, 'server_did_not_start');
      return programOf(root, currentVersion(root));
    }
  }
  return dir;
}

/**
 * Where to go if the chosen version did not even load. The server start records the giving up: without
 * that, it would start the same broken version again, endlessly.
 */
export function chooseAfterFailure(root: string, command: string): string {
  const pointer = readPointer(root);
  if (!pointer || pointer.version === baseVersion(root)) return root;
  if (command !== 'daemon') return programOf(root, pointer.previous ?? baseVersion(root));
  abandonCurrent(root, 'server_did_not_start');
  return programOf(root, currentVersion(root));
}
