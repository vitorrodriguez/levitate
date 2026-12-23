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

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const half = size / 2;
  const rectHalf = size * 0.44;
  const cornerR = size * 0.23;
  const ringR = size * 0.26;
  const ringThickness = Math.max(1.15, size * 0.062);
  const nodeR = Math.max(1.3, size * 0.082);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const cx = x + 0.5 - half;
      const cy = y + 0.5 - half;

      // Matte dark charcoal-slate squircle tile (#17181c -> #22242c)
      const rectD = signedDistRoundedRect(cx, cy, rectHalf, rectHalf, cornerR);
      const bgAlpha = Math.max(0, Math.min(1, 0.5 - rectD));
      if (bgAlpha > 0) {
        const grad = (x + y) / (2 * size);
        rgba[idx] = Math.round(23 + grad * 11);
        rgba[idx + 1] = Math.round(24 + grad * 12);
        rgba[idx + 2] = Math.round(28 + grad * 16);
        rgba[idx + 3] = Math.round(bgAlpha * 255);

        // Subtle warm alabaster rim
        if (Math.abs(rectD + 0.8) < 1.0) {
          const rimA = (1 - Math.abs(rectD + 0.8)) * 0.2 * bgAlpha;
          blendPixel(rgba, idx, 237, 236, 232, rimA);
        }
      }

      // Soft ambient dark-pastel glow behind center (#8fb4f8)
      const distCenter = Math.hypot(cx, cy);
      if (distCenter < ringR * 1.4 && bgAlpha > 0) {
        const glow = Math.max(0, 1 - distCenter / (ringR * 1.4)) * 0.16;
        blendPixel(rgba, idx, 143, 180, 248, glow);
      }

      // Discreet pastel periwinkle -> soft lavender orbital ring
      const ringDist = Math.abs(distCenter - ringR);
      if (ringDist < ringThickness + 0.85) {
        const a = Math.max(0, Math.min(1, ringThickness / 2 + 0.55 - ringDist));
        const t = (cx + ringR) / (2 * ringR || 1);
        blendPixel(
          rgba,
          idx,
          Math.round(143 + t * 51),
          Math.round(180 + t * 1),
          Math.round(248 - t * 3),
          a
        );
      }

      // Levitating center core dot (soft alabaster #edece8)
      const coreDist = Math.hypot(cx, cy + size * 0.02) - nodeR * 0.82;
      if (coreDist < 1.0) {
        const a = Math.max(0, Math.min(1, 0.72 - coreDist));
        blendPixel(rgba, idx, 237, 236, 232, a);
      }

      // Orbiting satellite node (top-right, pastel periwinkle)
      const nx = cx - ringR * 0.72;
      const ny = cy + ringR * 0.72;
      const nd = Math.hypot(nx, ny) - nodeR * 0.88;
      if (nd < 1.0) {
        const a = Math.max(0, Math.min(1, 0.75 - nd));
        blendPixel(rgba, idx, 166, 196, 251, a);
      }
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
