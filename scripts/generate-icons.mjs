import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const sizes = [16, 32, 48, 128];
const outDir = path.resolve('public/icons');
fs.mkdirSync(outDir, { recursive: true });

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function renderIcon(size) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  const r = size * 0.22;
  const cx = size / 2;
  const cy = size / 2;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      // Rounded square mask
      const dx = Math.max(0, Math.abs(x + 0.5 - cx) - (size / 2 - r));
      const dy = Math.max(0, Math.abs(y + 0.5 - cy) - (size / 2 - r));
      const dist = Math.hypot(dx, dy);
      if (dist > r) {
        raw[idx] = 0;
        raw[idx + 1] = 0;
        raw[idx + 2] = 0;
        raw[idx + 3] = 0;
        continue;
      }

      // Calm editorial sage-slate background (#4C6B5D) with warm paper 'L' & calm dot
      let red = 76;
      let green = 107;
      let blue = 93;
      const alpha = dist > r - 1 ? Math.round((r - dist) * 255) : 255;

      const nx = (x + 0.5) / size;
      const ny = (y + 0.5) / size;

      // Stylized open-book / 'L' stroke in warm paper (#FAF8F4)
      const inVertical = nx >= 0.28 && nx <= 0.41 && ny >= 0.24 && ny <= 0.76;
      const inHorizontal = nx >= 0.28 && nx <= 0.72 && ny >= 0.64 && ny <= 0.76;
      // Subtle warm lantern dot (#E6C78B)
      const dotDist = Math.hypot(nx - 0.64, ny - 0.36);

      if (inVertical || inHorizontal) {
        red = 250;
        green = 248;
        blue = 244;
      } else if (dotDist <= 0.11) {
        red = 230;
        green = 199;
        blue = 139;
      }

      raw[idx] = red;
      raw[idx + 1] = green;
      raw[idx + 2] = blue;
      raw[idx + 3] = alpha;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))]);
}

for (const s of sizes) {
  fs.writeFileSync(path.join(outDir, `icon-${s}.png`), renderIcon(s));
}
console.log('Generated extension icons in public/icons/');
