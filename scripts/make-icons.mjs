/**
 * make-icons.mjs —— 纯 Node 生成 PWA 图标（不依赖任何第三方库）
 *
 * 为什么手写：这台机器上无头浏览器在沙箱里无法启动，
 * 而 PWA 安装 / 通知图标必须是真实的 PNG。
 *
 * 用法：node scripts/make-icons.mjs
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT_DIR = path.join(ROOT, 'icons');
const SS = 3; // 每个方向 3 倍超采样，做抗锯齿

/* ------------------------------- PNG ------------------------------- */

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let crc = -1;
  for (let i = 0; i < buffer.length; i++) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ -1) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter = none
    rgba.copy
      ? rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
      : Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ----------------------------- 绘图工具 ---------------------------- */

const clamp01 = (v) => Math.min(1, Math.max(0, v));
const mix = (a, b, t) => a + (b - a) * t;

function hex(color) {
  return [
    parseInt(color.slice(1, 3), 16),
    parseInt(color.slice(3, 5), 16),
    parseInt(color.slice(5, 7), 16),
  ];
}

function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdCapsule(px, py, cx, cy, halfLen, radius, angleRad) {
  const dx = px - cx;
  const dy = py - cy;
  const cos = Math.cos(-angleRad);
  const sin = Math.sin(-angleRad);
  const lx = dx * cos - dy * sin;
  const ly = dx * sin + dy * cos;
  const px2 = Math.max(-halfLen + radius, Math.min(halfLen - radius, lx));
  return { d: Math.hypot(lx - px2, ly) - radius, lx, ly };
}

function heartField(x, y) {
  const a = x * x + y * y - 1;
  return a * a * a - x * x * y * y * y;
}

/* ------------------------------ 渲染 ------------------------------- */

function renderIcon(size, maskable = false) {
  const px = size;
  const big = size * SS;
  const acc = new Float64Array(big * big * 4); // RGBA 累积（直通 alpha）

  const bgA = hex('#12b981');
  const bgB = hex('#067a55');
  const white = [255, 255, 255];
  const teal = hex('#0ea472');

  for (let y = 0; y < big; y++) {
    for (let x = 0; x < big; x++) {
      const idx = (y * big + x) * 4;
      const u0 = (x + 0.5) / big;
      const v0 = (y + 0.5) / big;
      // maskable 图标把内容缩到 78% 安全区
      const u = maskable ? 0.5 + (u0 - 0.5) / 0.78 : u0;
      const v = maskable ? 0.5 + (v0 - 0.5) / 0.78 : v0;

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      // ---- 背景板 ----
      const inBoard = maskable ? true : sdRoundRect(u0, v0, 0.5, 0.5, 0.5, 0.5, 0.219) <= 0;
      if (inBoard) {
        const t = clamp01((u0 + v0) / 2);
        r = mix(bgA[0], bgB[0], t);
        g = mix(bgA[1], bgB[1], t);
        b = mix(bgA[2], bgB[2], t);
        a = 255;

        // 背景光斑
        const d1 = Math.hypot(u0 - 0.78, v0 - 0.24);
        if (d1 < 0.2) {
          const k = 0.1 * (1 - d1 / 0.2);
          r = mix(r, 255, k);
          g = mix(g, 255, k);
          b = mix(b, 255, k);
        }
        const d2 = Math.hypot(u0 - 0.2, v0 - 0.82);
        if (d2 < 0.24) {
          const k = 0.07 * (1 - d2 / 0.24);
          r = mix(r, 255, k);
          g = mix(g, 255, k);
          b = mix(b, 255, k);
        }

        // ---- 药丸（旋转胶囊）----
        const capsule = sdCapsule(u, v, 0.5, 0.455, 0.27, 0.105, (-38 * Math.PI) / 180);
        if (capsule.d <= 0) {
          const fill = capsule.lx < 0 ? teal : white;
          r = fill[0];
          g = fill[1];
          b = fill[2];
        }
        if (Math.abs(capsule.d) <= 0.009) {
          // 白色描边
          const k = 0.85;
          r = mix(r, 255, k);
          g = mix(g, 255, k);
          b = mix(b, 255, k);
        }

        // ---- 爱心 ----
        const hx = (u - 0.5) / 0.115;
        const hy = (0.735 - v) / 0.115;
        if (heartField(hx * 1.0, hy * 1.0) <= 0) {
          r = white[0];
          g = white[1];
          b = white[2];
        }
      }

      acc[idx] = r;
      acc[idx + 1] = g;
      acc[idx + 2] = b;
      acc[idx + 3] = a;
    }
  }

  // 降采样
  const out = Buffer.alloc(px * px * 4);
  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const idx = ((y * SS + sy) * big + (x * SS + sx)) * 4;
          r += acc[idx];
          g += acc[idx + 1];
          b += acc[idx + 2];
          a += acc[idx + 3];
        }
      }
      const n = SS * SS;
      const alpha = a / n;
      const idx = (y * px + x) * 4;
      out[idx] = Math.round(r / n);
      out[idx + 1] = Math.round(g / n);
      out[idx + 2] = Math.round(b / n);
      out[idx + 3] = Math.round(alpha);
    }
  }
  return out;
}

/* ------------------------------ 主流程 ----------------------------- */

mkdirSync(OUT_DIR, { recursive: true });

const jobs = [
  ['icon-96.png', 96, false],
  ['icon-192.png', 192, false],
  ['icon-512.png', 512, false],
  ['icon-maskable-512.png', 512, true],
];

for (const [name, size, maskable] of jobs) {
  const rgba = renderIcon(size, maskable);
  const png = encodePng(size, size, rgba);
  const target = path.join(OUT_DIR, name);
  writeFileSync(target, png);
  console.log(`✔ ${name}  ${size}×${size}  ${(png.length / 1024).toFixed(1)} KB`);
}

console.log('图标生成完毕 ->', OUT_DIR);
