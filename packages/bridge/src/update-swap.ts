/**
 * The version swap on disk and the repair after a crash. There is a single rule: the `extension` folder
 * must be that of the version `current.json` says. Whoever takes the port checks this on startup and
 * rebuilds the folder if needed; nobody else touches it, so the port serves as a lock.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { UpdateResult } from '@agy-chrome/shared';
import {
  abandonCurrent,
  baseVersion,
  currentVersion,
  hasMark,
  mainOf,
  programOf,
  readPointer,
  setMark,
  storeOf,
  versionsDir,
  writeDurable,
  writePointer,
} from './install-versions.js';
import { IN_USE, UpdateError } from './update-error.js';
import { FILE_LIST, parseFileList, sha256, type FileList, type UpdatePackage } from './update-package.js';

const EXTENSION = 'extension';
const STAGING = '.staging-';
/** Transit folders next to `extension`: the one coming in and the one that left. */
const INCOMING = 'extension.new-';
const OUTGOING = 'extension.old-';
/** Antivirus and indexer hold a freshly written file for a few seconds. */
const RENAME_PATIENCE_MS = 10_000;
const PARALLEL_FILES = 16;

const extensionOf = (root: string): string => path.join(root, EXTENSION);
const token = (): string => crypto.randomBytes(4).toString('hex');

export async function renameWithPatience(from: string, to: string, patienceMs = RENAME_PATIENCE_MS): Promise<void> {
  const deadline = Date.now() + patienceMs;
  for (;;) {
    try {
      return fs.renameSync(from, to);
    } catch (err) {
      if (!IN_USE.has((err as NodeJS.ErrnoException).code ?? '') || Date.now() >= deadline) throw err;
      await sleep(150);
    }
  }
}

const removeTree = (dir: string): void => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
const tryRemoveTree = (dir: string): void => {
  try {
    removeTree(dir);
  } catch {
    // Open in another program: the next start tries again.
  }
};

function listFiles(dir: string, base = ''): string[] {
  return fs.readdirSync(path.join(dir, base), { withFileTypes: true }).flatMap((entry) => {
    const name = base ? `${base}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(dir, name) : [name];
  });
}

function readList(root: string, version: string): FileList | null {
  try {
    return parseFileList(fs.readFileSync(path.join(storeOf(root, version), FILE_LIST), 'utf8'));
  } catch {
    return null;
  }
}

/** Every file in the list is in `dir`, whole, and there is none extra. */
function matches(dir: string, list: FileList, prefix: string): boolean {
  const wanted = Object.entries(list.files).filter(([name]) => name.startsWith(prefix));
  try {
    const found = listFiles(dir);
    return (
      found.length === wanted.length &&
      wanted.every(([name, [size, hash]]) => {
        const data = fs.readFileSync(path.join(dir, name.slice(prefix.length)));
        return data.length === size && sha256(data) === hash;
      })
    );
  } catch {
    return false;
  }
}

/** The version is whole on disk: for use after a power cut, which can zero out files. */
async function isIntact(root: string, version: string): Promise<boolean> {
  const list = readList(root, version);
  if (!list) return false;
  const queue = Object.entries(list.files);
  let intact = true;
  // Several reads at once, without stopping the server: there are more than a thousand files.
  const read = async (): Promise<void> => {
    for (let next = queue.pop(); next && intact; next = queue.pop()) {
      const [name, [size, hash]] = next;
      const data = await fs.promises.readFile(path.join(storeOf(root, version), name)).catch(() => null);
      if (data?.length !== size || sha256(data) !== hash) intact = false;
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_FILES }, read));
  return intact;
}

function copyDurable(from: string, to: string): void {
  for (const name of listFiles(from)) {
    const target = path.join(to, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const handle = fs.openSync(target, 'w');
    try {
      fs.writeFileSync(handle, fs.readFileSync(path.join(from, name)));
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
  }
}

/**
 * Puts the kept copy of `version` into `extension`. Repeating is safe, and what is already right is not
 * touched.
 */
export async function placeExtension(root: string, version: string): Promise<void> {
  const target = extensionOf(root);
  const source = path.join(storeOf(root, version), EXTENSION);
  const list = readList(root, version);
  if (!list) throw new UpdateError('damaged', `no file list for version ${version}`);
  if (matches(target, list, `${EXTENSION}/`)) return;
  const incoming = path.join(root, INCOMING + token());
  const outgoing = path.join(root, OUTGOING + token());
  try {
    copyDurable(source, incoming);
    if (!matches(incoming, list, `${EXTENSION}/`)) throw new UpdateError('damaged', `kept extension of version ${version}`);
    if (fs.existsSync(target)) await renameWithPatience(target, outgoing);
    try {
      await renameWithPatience(incoming, target);
    } catch (err) {
      if (fs.existsSync(outgoing)) fs.renameSync(outgoing, target);
      throw err;
    }
  } finally {
    tryRemoveTree(incoming);
    if (fs.existsSync(target)) tryRemoveTree(outgoing);
  }
}

/** Before the first swap, keeps the installer's extension, so that it can be returned to. */
export async function keepBaseExtension(root: string): Promise<void> {
  const base = baseVersion(root);
  if (currentVersion(root) !== base) return;
  const kept = readList(root, base);
  if (kept && matches(path.join(storeOf(root, base), EXTENSION), kept, `${EXTENSION}/`)) return;
  const staging = path.join(versionsDir(root), STAGING + token());
  try {
    const source = extensionOf(root);
    copyDurable(source, path.join(staging, EXTENSION));
    const files: FileList['files'] = {};
    for (const name of listFiles(source)) {
      const data = fs.readFileSync(path.join(source, name));
      files[`${EXTENSION}/${name}`] = [data.length, sha256(data)];
    }
    writeDurable(path.join(staging, FILE_LIST), JSON.stringify({ version: base, files }));
    removeTree(storeOf(root, base));
    await renameWithPatience(staging, storeOf(root, base));
  } finally {
    tryRemoveTree(staging);
  }
}

/** Opens the verified package into a staging folder. Nothing in use is touched. */
export async function unpackVersion(root: string, pack: UpdatePackage, signal: AbortSignal): Promise<string> {
  const free = fs.statfsSync(root);
  // Double: the extension is copied again during the swap, and a full disk in the middle is the worst
  // moment.
  if (free.bavail * free.bsize < pack.totalBytes * 2) throw new UpdateError('disk', 'not enough free space');
  const staging = path.join(versionsDir(root), STAGING + token());
  try {
    const folders = new Set(pack.files.map((file) => path.dirname(path.join(staging, file.path))));
    for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
    const queue = [...pack.files];
    const write = async (): Promise<void> => {
      for (let file = queue.pop(); file; file = queue.pop()) {
        signal.throwIfAborted();
        const handle = await fs.promises.open(path.join(staging, file.path), 'wx');
        try {
          await handle.writeFile(file.read());
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
    };
    const results = await Promise.allSettled(Array.from({ length: PARALLEL_FILES }, write));
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    writeDurable(path.join(staging, FILE_LIST), pack.listText);
    return staging;
  } catch (err) {
    tryRemoveTree(staging);
    throw err;
  }
}

/**
 * Loads the new version in another process. Catches missing files and an incompatible Node before the swap.
 */
export function selfCheck(dir: string, version: string): Promise<void> {
  const script = path.join(path.dirname(mainOf(dir)), 'self-check.js');
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [script], { timeout: 30_000, windowsHide: true, cwd: dir }, (err, stdout, stderr) => {
      if (!err && stdout.trim() === version) resolve();
      else reject(new UpdateError('self_check', String(stderr || err?.message || stdout).slice(0, 400)));
    });
  });
}

/**
 * Takes the version out of the staging folder and leaves it ready, not yet current. Rereads everything from
 * disk: antivirus examines each file on the first read, and that costs less here than with the server down.
 */
export async function storeVersion(root: string, staging: string, version: string): Promise<void> {
  const store = storeOf(root, version);
  removeTree(store);
  await renameWithPatience(staging, store);
  if (!(await isIntact(root, version))) throw new UpdateError('damaged', 'the written copy does not match');
}

/** There is a way back to this version without network. */
export const canReturnTo = (root: string, version: string | undefined): version is string =>
  version !== undefined && fs.existsSync(mainOf(programOf(root, version))) && readList(root, version) !== null;

/**
 * Makes `version` current. The extension goes first and `current.json` last: until it changes, a crash goes
 * back to the previous version; after it, carries on with the new one.
 */
export async function switchTo(root: string, version: string, kind: 'updated' | 'rolled_back'): Promise<void> {
  const from = currentVersion(root);
  const result: UpdateResult = { kind, from, to: version, at: Date.now() };
  try {
    await placeExtension(root, version);
    writePointer(root, { version, ...(kind === 'updated' ? { previous: from } : {}), result });
  } catch (err) {
    await placeExtension(root, from);
    throw err;
  }
}

/**
 * Check done by whoever has just taken the port. `false`: this process's version is not the current one,
 * and the server must start over.
 */
export async function settleInstall(root: string, programDir: string): Promise<boolean> {
  if (!readPointer(root) && !fs.existsSync(versionsDir(root))) return true;
  const version = currentVersion(root);
  const isBase = version === baseVersion(root);
  const giveUp = (): false => {
    abandonCurrent(root, 'damaged');
    return false;
  };
  const list = readList(root, version);
  if (!isBase && (!list || (!hasMark(root, version, 'booted') && !(await isIntact(root, version))))) return giveUp();
  try {
    if (list) await placeExtension(root, version);
  } catch (err) {
    if (!(err instanceof UpdateError)) throw err;
    if (!isBase) return giveUp();
    // The installer's is the last one left: better to serve than never start.
    console.error('[levitate] The copy of the extension is damaged; run the installer again.', err.message);
  }
  if (path.relative(programOf(root, version), programDir) !== '') return false;
  setMark(root, version, 'booted');
  cleanUp(root, version);
  return true;
}

function cleanUp(root: string, version: string): void {
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith(INCOMING) || name.startsWith(OUTGOING) || /^current\.json\.\d+\.tmp$/.test(name)) {
      tryRemoveTree(path.join(root, name));
    }
  }
  if (!fs.existsSync(versionsDir(root))) return;
  // Until the new version proves it works, nothing is deleted.
  const keep = hasMark(root, version, 'confirmed') ? new Set([version, readPointer(root)?.previous, baseVersion(root)]) : null;
  for (const name of fs.readdirSync(versionsDir(root))) {
    if (name.startsWith(STAGING) || (keep && !keep.has(name))) tryRemoveTree(path.join(versionsDir(root), name));
  }
}
