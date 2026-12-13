import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";

const outDir = path.resolve(import.meta.dirname, "../public/icons");
mkdirSync(outDir, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePng(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function renderIcon(size) {
  const buf = Buffer.alloc(size * size * 4);
  const scale = size / 128;
  const stroke = Math.max(1.2, 8 * scale);

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const sx = (x + 0.5) / scale;
      const sy = (y + 0.5) / scale;

      // Dark obsidian background (#151412)
      let r = 0x15, g = 0x14, b = 0x12, a = 0xff;

      // Subtle warm-gold border frame
      if (
        (sx >= 9 && sx <= 119 && sy >= 9 && sy <= 119) &&
        (sx <= 12 || sx >= 116 || sy <= 12 || sy >= 116)
      ) {
        r = 0x62; g = 0x4f; b = 0x2b;
      }

      // Gold ">" chevron: (36,46)->(56,64)->(36,82)
      const d1 = distToSegment(sx, sy, 36, 46, 56, 64);
      const d2 = distToSegment(sx, sy, 56, 64, 36, 82);
      if (Math.min(d1, d2) <= stroke / scale / 1.55) {
        r = 0xdf; g = 0xb0; b = 0x53;
      }

      // Off-white "_" underscore: (64,82)->(92,82)
      const d3 = distToSegment(sx, sy, 64, 82, 92, 82);
      if (d3 <= stroke / scale / 1.55) {
        r = 0xf2; g = 0xef; b = 0xe9;
      }

      const idx = (y * size + x) * 4;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
      buf[idx + 3] = a;
    }
  }
  return encodePng(size, size, buf);
}

for (const size of [16, 32, 48, 128]) {
  writeFileSync(path.join(outDir, `icon-${size}.png`), renderIcon(size));
}
console.log("Generated icons 16, 32, 48, 128 in", outDir);
