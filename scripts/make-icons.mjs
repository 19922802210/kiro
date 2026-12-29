// 生成简单图标（蓝底白色对话气泡），不需要任何依赖。运行：node scripts/make-icons.mjs
import { deflateSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const out = fileURLToPath(new URL('../extension/icons/', import.meta.url));
mkdirSync(out, { recursive: true });

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc(body));
  return Buffer.concat([head, body, tail]);
};

// 单位坐标 (0..1) 里判断一个点的颜色：返回 [r,g,b,a]
function colorAt(x, y) {
  const inRound = (cx, cy, w, h, r) => {
    const dx = Math.max(Math.abs(x - cx) - (w / 2 - r), 0);
    const dy = Math.max(Math.abs(y - cy) - (h / 2 - r), 0);
    return dx * dx + dy * dy <= r * r;
  };
  if (!inRound(0.5, 0.5, 1, 1, 0.22)) return [0, 0, 0, 0];
  const bubble = inRound(0.5, 0.45, 0.62, 0.42, 0.12);
  const tail = y > 0.6 && y < 0.78 && x > 0.3 && x < 0.3 + (0.78 - y) * 0.9 && x > 0.3;
  if (bubble || tail) {
    const dot = [0.35, 0.5, 0.65].some((cx) => (x - cx) ** 2 + (y - 0.45) ** 2 < 0.045 ** 2);
    return dot ? [37, 99, 235, 255] : [255, 255, 255, 255];
  }
  return [37, 99, 235, 255];
}

for (const size of [16, 32, 48, 128]) {
  const rows = [];
  const ss = 4; // 每个像素取 4x4 个点求平均，边缘更平滑
  for (let py = 0; py < size; py++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0, 0];
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = colorAt((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size);
          for (let i = 0; i < 3; i++) sum[i] += c[i] * c[3];
          sum[3] += c[3];
        }
      }
      const a = sum[3];
      for (let i = 0; i < 3; i++) row[1 + px * 4 + i] = a ? Math.round(sum[i] / a) : 0;
      row[1 + px * 4 + 3] = Math.round(a / (ss * ss));
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(`${out}${size}.png`, png);
}
