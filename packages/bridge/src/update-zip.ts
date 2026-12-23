/**
 * Zip reader that only accepts what the project's packer writes: ordinary files, with simple names, stored
 * or compressed with deflate. Zip64, password, link, folder, data descriptor and any leftover bytes are
 * refused, because the attack hides in the differences between readers.
 */
import zlib from 'node:zlib';
import { UpdateError } from './update-error.js';

export interface ZipLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface ZipEntry {
  name: string;
  size: number;
  read(): Buffer;
}

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const LOCAL_SIZE = 30;
const CENTRAL_SIZE = 46;
const END_SIZE = 22;
/** A UTF-8 name is the only accepted flag. */
const UTF8_FLAG = 0x0800;
const REGULAR_FILE = 0o100000;
const FILE_TYPE = 0o170000;

const SEGMENT = /^[A-Za-z0-9@_.][A-Za-z0-9@_.+ -]*$/;
/** Windows opens the device, not the file, even with an extension: `nul.js`. */
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\.|$)/i;

const refuse = (why: string): never => {
  throw new UpdateError('damaged', `zip refused: ${why}`);
};

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Relative path, with `/`, that means the same on any system. */
export function assertSafeName(name: string): void {
  if (name.length === 0 || name.length > 200) refuse('name empty or too long');
  for (const segment of name.split('/')) {
    if (!SEGMENT.test(segment) || /^\.+$/.test(segment)) refuse('name not allowed');
    // Windows ignores a trailing dot and space: `a.js.` would be the same file as `a.js`.
    if (/[. ]$/.test(segment) || DEVICE.test(segment)) refuse('reserved name');
  }
}

export function readZip(zip: Buffer, limits: ZipLimits): ZipEntry[] {
  const end = zip.length - END_SIZE;
  if (end < 0 || zip.readUInt32LE(end) !== END || zip.readUInt16LE(end + 20) !== 0) refuse('no end record, or data after it');
  const count = zip.readUInt16LE(end + 10);
  const centralSize = zip.readUInt32LE(end + 12);
  const centralAt = zip.readUInt32LE(end + 16);
  if (zip.readUInt32LE(end + 4) !== 0 || zip.readUInt16LE(end + 8) !== count) refuse('split in parts');
  if (count === 0 || count > limits.maxFiles) refuse('number of files');
  if (centralAt + centralSize !== end) refuse('index out of place');

  const entries: ZipEntry[] = [];
  /**
   * Name without uppercase, because Windows and macOS do not distinguish case. The value says whether it is
   * a folder.
   */
  const taken = new Map<string, 'file' | 'folder'>();
  let at = centralAt;
  let expectedLocal = 0;
  let total = 0;

  for (let i = 0; i < count; i += 1) {
    if (at + CENTRAL_SIZE > end || zip.readUInt32LE(at) !== CENTRAL) refuse('invalid index');
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    if (zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32) + zip.readUInt16LE(at + 34) !== 0) refuse('extra field');
    if ((flags & ~UTF8_FLAG) !== 0) refuse('password or data descriptor');
    if (method !== 0 && method !== 8) refuse('unknown compression');
    const type = (zip.readUInt32LE(at + 38) >>> 16) & FILE_TYPE;
    if (type !== 0 && type !== REGULAR_FILE) refuse('link or special file');

    const rawName = zip.subarray(at + CENTRAL_SIZE, at + CENTRAL_SIZE + nameLength);
    const name = rawName.toString('latin1');
    assertSafeName(name);
    const key = name.toLowerCase();
    if (taken.has(key)) refuse('repeated name');
    taken.set(key, 'file');
    for (let cut = key.lastIndexOf('/'); cut > 0; cut = key.lastIndexOf('/', cut - 1)) {
      const folder = key.slice(0, cut);
      if (taken.get(folder) === 'file') refuse('file in the place of a folder');
      taken.set(folder, 'folder');
    }

    if (size > limits.maxFileBytes || (total += size) > limits.maxTotalBytes) refuse('too large once extracted');
    // The files come one after another, with no gap and no two indexes for the same bytes.
    if (local !== expectedLocal || local + LOCAL_SIZE + nameLength + packed > centralAt) refuse('data out of place');
    const sameHeader =
      zip.readUInt32LE(local) === LOCAL &&
      zip.readUInt16LE(local + 6) === flags &&
      zip.readUInt16LE(local + 8) === method &&
      zip.readUInt32LE(local + 14) === crc &&
      zip.readUInt32LE(local + 18) === packed &&
      zip.readUInt32LE(local + 22) === size &&
      zip.readUInt16LE(local + 26) === nameLength &&
      zip.readUInt16LE(local + 28) === 0 &&
      zip.subarray(local + LOCAL_SIZE, local + LOCAL_SIZE + nameLength).equals(rawName);
    if (!sameHeader) refuse('index differs from the file');

    const start = local + LOCAL_SIZE + nameLength;
    expectedLocal = start + packed;
    entries.push({ name, size, read: () => unpack(zip.subarray(start, start + packed), method, size, crc) });
    at += CENTRAL_SIZE + nameLength;
  }
  if (at !== end || expectedLocal !== centralAt) refuse('extra bytes');
  return entries;
}

/** The decompression cap is the announced size, which has already passed the limits. */
function unpack(data: Buffer, method: number, size: number, crc: number): Buffer {
  let out: Buffer;
  try {
    out = method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: Math.max(size, 1) });
  } catch {
    return refuse('decompression');
  }
  if (out.length !== size || crc32(out) !== crc) refuse('content differs from what was announced');
  return out;
}
