import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const iconsDir = path.resolve(__dirname, '../packages/extension/public/icons');

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function blendPixel(rgba, idx, r, g, b, a) {
  const alpha = Math.max(0, Math.min(1, a));
  const inv = 1 - alpha;
  rgba[idx] = Math.round(rgba[idx] * inv + r * alpha);
  rgba[idx + 1] = Math.round(rgba[idx + 1] * inv + g * alpha);
  rgba[idx + 2] = Math.round(rgba[idx + 2] * inv + b * alpha);
  rgba[idx + 3] = Math.max(rgba[idx + 3], Math.round(alpha * 255));
}

function signedDistRoundedRect(px, py, halfW, halfH, radius) {
  const qx = Math.abs(px) - halfW + radius;
  const qy = Math.abs(py) - halfH + radius;
  const outDist = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inDist = Math.min(Math.max(qx, qy), 0);
  return outDist + inDist - radius;
}

/** The square lifted off its line, on a dark tile: the same symbol of the panel and of the notice on the page. */
function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const half = size / 2;
  // At 16 px the pieces are bigger, or the line disappears.
  const small = size < 32;
  const square = { cy: size * (small ? -0.1 : -0.09), half: size * (small ? 0.22 : 0.19), radius: size * 0.055 };
  const line = { cy: size * (small ? 0.27 : 0.245), halfW: size * (small ? 0.3 : 0.27), halfH: Math.max(0.75, size * 0.024) };
  const cover = (distance) => Math.max(0, Math.min(1, 0.5 - distance));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const cx = x + 0.5 - half;
      const cy = y + 0.5 - half;
      const tile = cover(signedDistRoundedRect(cx, cy, size * 0.47, size * 0.47, size * 0.21));
      if (tile === 0) continue;
      rgba[idx] = 20;
      rgba[idx + 1] = 21;
      rgba[idx + 2] = 23;
      rgba[idx + 3] = Math.round(tile * 255);
      blendPixel(rgba, idx, 241, 241, 239, cover(signedDistRoundedRect(cx, cy - line.cy, line.halfW, line.halfH, line.halfH)) * 0.86);
      blendPixel(rgba, idx, 255, 201, 51, cover(signedDistRoundedRect(cx, cy - square.cy, square.half, square.half, square.radius)));
    }
  }
  return encodePng(size, size, rgba);
}

fs.mkdirSync(iconsDir, { recursive: true });
for (const size of [16, 48, 128]) {
  const png = renderIcon(size);
  fs.writeFileSync(path.join(iconsDir, `icon${size}.png`), png);
}
console.log(`Generated Levitate icons in ${iconsDir}`);
