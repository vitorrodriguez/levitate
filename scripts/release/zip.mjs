// Writes the package zip. Done here, and not with Compress-Archive, because that one writes "\" in names
// and the update reader (packages/bridge/src/update-zip.ts) only accepts one format. Same input, same
// bytes: no date or owner of the files.
import zlib from 'node:zlib';

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
export function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) crc = TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const UTF8 = 0x0800;
const DATE = 0x0021; // 01/01/1980, the earliest date the format accepts
const REGULAR = 0o100644 * 0x10000;

/** @param {Array<{ name: string, data: Buffer }>} files */
export function writeZip(files) {
  const locals = [];
  const central = [];
  let at = 0;
  for (const { name, data } of files) {
    const rawName = Buffer.from(name, 'utf8');
    const deflated = zlib.deflateRawSync(data, { level: 9 });
    const method = deflated.length < data.length ? 8 : 0;
    const body = method === 8 ? deflated : data;
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(UTF8, 2);
    common.writeUInt16LE(method, 4);
    common.writeUInt16LE(DATE, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(rawName.length, 22);

    const local = Buffer.alloc(4);
    local.writeUInt32LE(0x04034b50);
    locals.push(local, common, rawName, body);

    const head = Buffer.alloc(6);
    head.writeUInt32LE(0x02014b50);
    head.writeUInt16LE(0x0314, 4); // made on Unix: it is where the file type is stored
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(REGULAR, 6);
    tail.writeUInt32LE(at, 10);
    central.push(head, common, tail, rawName);
    at += 30 + rawName.length + body.length;
  }
  const index = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...locals, index, end]);
}
