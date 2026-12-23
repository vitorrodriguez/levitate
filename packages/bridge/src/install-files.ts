/** Side-effect-free reading and atomic writing of the files the installation touches. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type JsonObject = Record<string, unknown>;

export const isObject = (v: unknown): v is JsonObject => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/**
 * `invalid` does not carry the `JSON.parse` message: it quotes a piece of the file, which may be the token.
 */
/** Text of a settings file. Windows PowerShell saves in UTF-16, and other editors with a mark at the start. */
export function decodeText(bytes: Buffer): string {
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8');
  return text.replace(/^\uFEFF/, '');
}

export const readText = (file: string): string => decodeText(fs.readFileSync(file));

export function readJsonFile(file: string): { state: 'missing' | 'invalid' } | { state: 'ok'; data: JsonObject } {
  let raw: string;
  try {
    raw = readText(file);
  } catch (err) {
    return { state: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid' };
  }
  const text = raw.trim();
  if (!text) return { state: 'ok', data: {} };
  try {
    const data: unknown = JSON.parse(text);
    return isObject(data) ? { state: 'ok', data } : { state: 'invalid' };
  } catch {
    return { state: 'invalid' };
  }
}

/** Waits without leaving the function: the commands that read and write settings are synchronous. */
export const pause = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** On Windows, another process, an antivirus or a backup can hold the file for a moment. */
export const isBusy = (err: unknown): boolean =>
  process.platform === 'win32' && /^(?:EPERM|EACCES|EBUSY)$/.test(String((err as NodeJS.ErrnoException).code));

export function whileBusy<T>(run: () => T): T {
  for (let tries = 1; ; tries += 1) {
    try {
      return run();
    } catch (err) {
      if (tries >= 10 || !isBusy(err)) throw err;
      pause(30);
    }
  }
}

/** Writes beside `file`, sends it to the disk and calls `place` with it. What is left behind is erased. */
function writeBeside<T>(file: string, content: string | Buffer, mode: number | undefined, place: (written: string) => T): T {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    const handle = fs.openSync(tmp, 'wx', mode);
    try {
      fs.writeFileSync(handle, content);
      // Without this, a power cut right after the rename can leave the new name with nothing in it.
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    return place(tmp);
  } finally {
    whileBusy(() => fs.rmSync(tmp, { force: true }));
  }
}

/** There is always a whole file under the name: the one from before or the new one. */
export function writeFileAtomic(file: string, content: string | Buffer, mode?: number): void {
  // Without `mode`, keeps that of the file that already exists: a 0600 must not become 0644.
  const keep = mode ?? (fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : undefined);
  writeBeside(file, content, keep, (tmp) => whileBusy(() => fs.renameSync(tmp, file)));
}

/** Creates `file` whole, or answers `false` if another process has just created it. */
export function createFileAtomic(file: string, content: string | Buffer, mode: number): boolean {
  return writeBeside(file, content, mode, (tmp) => {
    try {
      try {
        fs.linkSync(tmp, file);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
        // Disk without hard links, such as exFAT.
        whileBusy(() => fs.copyFileSync(tmp, file, fs.constants.COPYFILE_EXCL));
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
  });
}

export const writeJsonFile = (file: string, data: unknown, mode?: number): void =>
  writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`, mode);
