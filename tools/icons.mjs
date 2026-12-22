// Draws the PNG app icons without any image library: npm run icons
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';
const BG = [29, 122, 90], FG = [255, 255, 255];
const crcT = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc = (b) => { let c = ~0; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return ~c >>> 0; };
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]), len = Buffer.alloc(4), sum = Buffer.alloc(4);
  len.writeUInt32BE(data.length); sum.writeUInt32BE(crc(body));
  return Buffer.concat([len, body, sum]);
};
const seg = (x, y, ax, ay, bx, by) => {
  const t = Math.max(0, Math.min(1, ((x - ax) * (bx - ax) + (y - ay) * (by - ay)) / ((bx - ax) ** 2 + (by - ay) ** 2)));
  return Math.hypot(x - ax - t * (bx - ax), y - ay - t * (by - ay));
};
function icon(size, { maskable }) {
  const px = 1 / size, r = 0.22, k = maskable ? 0.8 : 1;
  const cover = (d) => Math.max(0, Math.min(1, 0.5 - d / px));
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    const x = (i + 0.5) / size, y = (j + 0.5) / size;
    const qx = Math.abs(x - 0.5) - 0.5 + r, qy = Math.abs(y - 0.5) - 0.5 + r;
    const box = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
    const u = (x - 0.5) / k + 0.5, v = (y - 0.5) / k + 0.5;
    const tick = (Math.min(seg(u, v, 0.27, 0.53, 0.43, 0.69), seg(u, v, 0.43, 0.69, 0.74, 0.34)) - 0.052) * k;
    const f = cover(tick), o = 1 + j * (size * 4 + 1) + i * 4;
    for (let c = 0; c < 3; c++) raw[o + c] = Math.round(BG[c] * (1 - f) + FG[c] * f);
    raw[o + 3] = Math.round(255 * (maskable ? 1 : cover(box)));
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const out = (name) => new URL('../app/icons/' + name, import.meta.url);
writeFileSync(out('icon-192.png'), icon(192, {}));
writeFileSync(out('icon-512.png'), icon(512, {}));
writeFileSync(out('maskable-512.png'), icon(512, { maskable: true }));
