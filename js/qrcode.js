/**
 * qrcode.js —— 零依赖二维码编码器（Byte 模式，UTF-8）
 *
 * 为什么自己写：本项目坚持「零依赖 + 离线可用」，不能在运行时拉 CDN 的二维码库。
 * 支持版本 1–10（最长 URL 约 250 字节），四种纠错等级 L/M/Q/H，
 * 自动选最小可容纳版本并做 8 种掩码的惩罚评分，符合 ISO/IEC 18004。
 *
 * 对外 API：
 *   encodeText(text, options) -> { version, size, ecc, modules }  纯函数，可在 Node 单测
 *   toSvgString(matrix, options) / toSvgDataUrl(matrix, options)  渲染用
 *
 * modules 为长度 size*size 的 Uint8Array，行优先，1 = 深色模块。
 */

/** 纠错等级在「格式信息」里的 2 位编码：L=01, M=00, Q=11, H=10 */
const ECC_FORMAT_BITS = { L: 1, M: 0, Q: 3, H: 2 };

/**
 * 每个版本 + 纠错等级的 Reed-Solomon 分块表。
 * 格式：[每块纠错码字数, 第1组块数, 第1组每块数据码字数, 第2组块数, 第2组每块数据码字数]
 * 数据来自 ISO/IEC 18004 表 9；可用「总码字数」自检（见 tests/qrcode.test.mjs）。
 */
const RS_BLOCKS = {
  L: [
    null,
    [7, 1, 19, 0, 0],
    [10, 1, 34, 0, 0],
    [15, 1, 55, 0, 0],
    [20, 1, 80, 0, 0],
    [26, 1, 108, 0, 0],
    [18, 2, 68, 0, 0],
    [20, 2, 78, 0, 0],
    [24, 2, 97, 0, 0],
    [30, 2, 116, 0, 0],
    [18, 2, 68, 2, 69],
  ],
  M: [
    null,
    [10, 1, 16, 0, 0],
    [16, 1, 28, 0, 0],
    [26, 1, 44, 0, 0],
    [18, 2, 32, 0, 0],
    [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0],
    [18, 4, 31, 0, 0],
    [22, 2, 38, 2, 39],
    [22, 3, 36, 2, 37],
    [26, 4, 43, 1, 44],
  ],
  Q: [
    null,
    [13, 1, 13, 0, 0],
    [22, 1, 22, 0, 0],
    [18, 2, 17, 0, 0],
    [26, 2, 24, 0, 0],
    [18, 2, 15, 2, 16],
    [24, 4, 19, 0, 0],
    [18, 2, 14, 4, 15],
    [22, 4, 18, 2, 19],
    [20, 4, 16, 4, 17],
    [24, 6, 19, 2, 20],
  ],
  H: [
    null,
    [17, 1, 9, 0, 0],
    [28, 1, 16, 0, 0],
    [22, 2, 13, 0, 0],
    [16, 4, 9, 0, 0],
    [22, 2, 11, 2, 12],
    [28, 4, 15, 0, 0],
    [26, 4, 13, 1, 14],
    [26, 4, 14, 2, 15],
    [24, 4, 12, 4, 13],
    [28, 6, 15, 2, 16],
  ],
};

/** 对齐全图案中心坐标（版本 1 没有） */
const ALIGNMENT_POSITIONS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

export const MAX_VERSION = 10;
export const ECC_LEVELS = ['L', 'M', 'Q', 'H'];

/* ------------------------------------------------------------------ */
/* GF(256) 与 Reed-Solomon                                            */
/* ------------------------------------------------------------------ */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

/** 生成多项式：∏(x - α^i)，最高次系数在前 */
function generatorPoly(ecCount) {
  let poly = [1];
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], GF_EXP[i]);
    }
    poly = next;
  }
  return poly;
}

/** 计算 data 的 RS 纠错码字（余数） */
function rsRemainder(data, gen) {
  const result = new Uint8Array(gen.length - 1);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ result[0];
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let j = 0; j < result.length; j++) result[j] ^= gfMul(gen[j + 1], factor);
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* 编码：文本 -> 码字 -> 矩阵                                          */
/* ------------------------------------------------------------------ */

/** 该版本 + 纠错等级的数据码字数（不含纠错码字） */
export function dataCodewords(version, ecc = 'M') {
  const info = rsBlockInfo(version, ecc);
  return info.blocks1 * info.data1 + info.blocks2 * info.data2;
}

/** 该版本 + 纠错等级的分块参数（供测试自检使用） */
export function rsBlockInfo(version, ecc = 'M') {
  const entry = RS_BLOCKS[ecc]?.[version];
  if (!entry) throw new Error(`不支持的版本/纠错等级: ${version}/${ecc}`);
  const [ecPerBlock, blocks1, data1, blocks2, data2] = entry;
  return { ecPerBlock, blocks1, data1, blocks2, data2 };
}

/** 该版本的总码字数（数据 + 纠错），四种纠错等级结果必须一致 */
export function totalCodewords(version, ecc = 'M') {
  const info = rsBlockInfo(version, ecc);
  return (
    info.blocks1 * info.data1 +
    info.blocks2 * info.data2 +
    info.ecPerBlock * (info.blocks1 + info.blocks2)
  );
}

/** 该版本 + 纠错等级最多可塞入的字节数（Byte 模式） */
export function byteCapacity(version, ecc = 'M') {
  const dataBytes = dataCodewords(version, ecc);
  const countBits = version <= 9 ? 8 : 16;
  const dataBits = dataBytes * 8;
  return Math.floor((dataBits - 4 - countBits) / 8);
}

function utf8Bytes(text) {
  return new TextEncoder().encode(String(text));
}

function appendBits(bits, value, length) {
  for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
}

function buildDataCodewords(bytes, version, totalDataCodewords) {
  const bits = [];
  appendBits(bits, 0b0100, 4); // Byte 模式
  appendBits(bits, bytes.length, version <= 9 ? 8 : 16);
  for (const byte of bytes) appendBits(bits, byte, 8);

  const capacityBits = totalDataCodewords * 8;
  if (bits.length > capacityBits) throw new Error('内容超过所选版本容量');
  appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = new Uint8Array(totalDataCodewords);
  for (let i = 0; i < bits.length / 8; i++) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i * 8 + j];
    codewords[i] = byte;
  }
  const pads = [0xec, 0x11];
  for (let i = bits.length / 8, k = 0; i < totalDataCodewords; i++, k++) {
    codewords[i] = pads[k % 2];
  }
  return codewords;
}

/** 分块 + 纠错 + 交错 */
function addEccAndInterleave(dataCodewords, version, ecc) {
  const [ecPerBlock, blocks1, data1, blocks2, data2] = RS_BLOCKS[ecc][version];
  const blocks = [];
  let offset = 0;
  for (let i = 0; i < blocks1; i++) {
    blocks.push(dataCodewords.slice(offset, offset + data1));
    offset += data1;
  }
  for (let i = 0; i < blocks2; i++) {
    blocks.push(dataCodewords.slice(offset, offset + data2));
    offset += data2;
  }
  if (offset !== dataCodewords.length) {
    throw new Error(`分块表与数据长度不一致：${offset} != ${dataCodewords.length}`);
  }

  const gen = generatorPoly(ecPerBlock);
  const ecs = blocks.map((block) => rsRemainder(block, gen));

  const result = [];
  const maxData = Math.max(...blocks.map((block) => block.length));
  for (let i = 0; i < maxData; i++) {
    for (const block of blocks) if (i < block.length) result.push(block[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const ec of ecs) result.push(ec[i]);
  }
  return Uint8Array.from(result);
}

/* ---------------------------- 矩阵 -------------------------------- */

function createMatrix(version) {
  const size = 17 + 4 * version;
  const modules = new Uint8Array(size * size);
  const reserved = new Uint8Array(size * size);
  return {
    version,
    size,
    modules,
    reserved,
    set(r, c, dark) {
      modules[r * size + c] = dark ? 1 : 0;
      reserved[r * size + c] = 1;
    },
    dark(r, c) {
      return modules[r * size + c] === 1;
    },
    isReserved(r, c) {
      return reserved[r * size + c] === 1;
    },
  };
}

function drawFunctionPatterns(matrix, version, ecc) {
  const { size } = matrix;
  const set = (r, c, dark) => matrix.set(r, c, dark);

  // 定位图案（三个角）
  for (const [r0, c0] of [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ]) {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inside && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        set(r, c, dark);
      }
    }
  }

  // 定时图案
  for (let i = 0; i < size; i++) {
    if (!matrix.isReserved(6, i)) set(6, i, i % 2 === 0);
    if (!matrix.isReserved(i, 6)) set(i, 6, i % 2 === 0);
  }

  // 对齐全图案
  const positions = ALIGNMENT_POSITIONS[version] || [];
  const last = positions[positions.length - 1];
  for (const r0 of positions) {
    for (const c0 of positions) {
      if ((r0 === 6 && c0 === 6) || (r0 === 6 && c0 === last) || (r0 === last && c0 === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const ring = Math.max(Math.abs(dr), Math.abs(dc));
          set(r0 + dr, c0 + dc, ring !== 1);
        }
      }
    }
  }

  // 版本信息（版本 >= 7）
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(b, a, bit);
      set(a, b, bit);
    }
  }

  // 固定深色模块
  set(size - 8, 8, true);

  // 先占位写入一份格式信息（掩码 0），保证这些格子被标记为功能区
  writeFormatInfo(matrix, ecc, 0);
}

function writeFormatInfo(matrix, ecc, mask) {
  const { size } = matrix;
  const data = (ECC_FORMAT_BITS[ecc] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i) => ((bits >>> i) & 1) === 1;

  // 左上角（注意 set(row, col)）
  for (let i = 0; i <= 5; i++) matrix.set(i, 8, bit(i));
  matrix.set(7, 8, bit(6));
  matrix.set(8, 8, bit(7));
  matrix.set(8, 7, bit(8));
  for (let i = 9; i < 15; i++) matrix.set(8, 14 - i, bit(i));

  // 右上（row 8 一行） / 左下（col 8 一列）
  for (let i = 0; i < 8; i++) matrix.set(8, size - 1 - i, bit(i));
  for (let i = 8; i < 15; i++) matrix.set(size - 15 + i, 8, bit(i));
}

const MASK_FUNCS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function placeData(matrix, codewords) {
  const { size } = matrix;
  const bits = [];
  for (const byte of codewords) {
    for (let i = 7; i >= 0; i--) bits.push((byte >>> i) & 1);
  }

  let index = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const row = upward ? size - 1 - vert : vert;
      for (let k = 0; k < 2; k++) {
        const col = right - k;
        if (matrix.isReserved(row, col)) continue;
        const value = index < bits.length ? bits[index] : 0;
        index += 1;
        matrix.modules[row * size + col] = value;
      }
    }
    upward = !upward;
  }
}

function applyMask(matrix, mask) {
  const { size } = matrix;
  const func = MASK_FUNCS[mask];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix.isReserved(r, c)) continue;
      if (func(r, c)) matrix.modules[r * size + c] ^= 1;
    }
  }
}

function cloneMatrix(matrix) {
  return {
    version: matrix.version,
    size: matrix.size,
    modules: matrix.modules.slice(),
    reserved: matrix.reserved.slice(),
    set(r, c, dark) {
      this.modules[r * this.size + c] = dark ? 1 : 0;
      this.reserved[r * this.size + c] = 1;
    },
    dark(r, c) {
      return this.modules[r * this.size + c] === 1;
    },
    isReserved(r, c) {
      return this.reserved[r * this.size + c] === 1;
    },
  };
}

/** 掩码惩罚评分（规则 1–4） */
function penalty(matrix) {
  const { size, modules } = matrix;
  const get = (r, c) => modules[r * size + c];
  let score = 0;

  // 规则 1：行 / 列中连续 5 个以上同色
  const runsScore = (getter) => {
    let result = 0;
    let runColor = -1;
    let runLength = 0;
    for (let i = 0; i < size; i++) {
      const color = getter(i);
      if (color === runColor) {
        runLength += 1;
      } else {
        if (runLength >= 5) result += 3 + (runLength - 5);
        runColor = color;
        runLength = 1;
      }
    }
    if (runLength >= 5) result += 3 + (runLength - 5);
    return result;
  };
  for (let r = 0; r < size; r++) score += runsScore((i) => get(r, i));
  for (let c = 0; c < size; c++) score += runsScore((i) => get(i, c));

  // 规则 2：2x2 同色块
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const color = get(r, c);
      if (color === get(r, c + 1) && color === get(r + 1, c) && color === get(r + 1, c + 1)) score += 3;
    }
  }

  // 规则 3：1:1:3:1:1 的类定位图案
  const patternA = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const patternB = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const matches = (getter, start) => {
    let a = true;
    let b = true;
    for (let k = 0; k < 11; k++) {
      const v = getter(start + k);
      if (v !== patternA[k]) a = false;
      if (v !== patternB[k]) b = false;
      if (!a && !b) return false;
    }
    return true;
  };
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (matches((i) => get(r, i), c)) score += 40;
    }
  }
  for (let c = 0; c < size; c++) {
    for (let r = 0; r <= size - 11; r++) {
      if (matches((i) => get(i, c), r)) score += 40;
    }
  }

  // 规则 4：深色比例偏离 50%
  let dark = 0;
  for (let i = 0; i < modules.length; i++) dark += modules[i];
  const percent = (dark * 100) / (size * size);
  score += Math.floor(Math.abs(percent - 50) / 5) * 10;
  return score;
}

/* ------------------------------------------------------------------ */
/* 对外 API                                                            */
/* ------------------------------------------------------------------ */

/**
 * 把文本编码为二维码矩阵。
 * @param {string} text
 * @param {{ecc?: 'L'|'M'|'Q'|'H', maxVersion?: number, allowEccFallback?: boolean}} [options]
 * @returns {{version:number,size:number,ecc:string,modules:Uint8Array,text:string}}
 */
export function encodeText(text, options = {}) {
  const content = String(text ?? '');
  const bytes = utf8Bytes(content);
  const maxVersion = Math.min(MAX_VERSION, Math.max(1, Number(options.maxVersion) || MAX_VERSION));
  const preferred = ECC_LEVELS.includes(options.ecc) ? options.ecc : 'M';
  const fallback = options.allowEccFallback !== false;

  const attempt = (ecc) => {
    for (let version = 1; version <= maxVersion; version++) {
      const capacity = byteCapacity(version, ecc);
      if (bytes.length <= capacity) return { version, ecc };
    }
    return null;
  };

  let chosen = attempt(preferred);
  if (!chosen && fallback && preferred !== 'L') chosen = attempt('L');
  if (!chosen) {
    throw new Error(`内容过长（${bytes.length} 字节），二维码版本最多 ${maxVersion}`);
  }

  const { version, ecc } = chosen;
  const totalData = dataCodewords(version, ecc);
  const dataCodewordsArray = buildDataCodewords(bytes, version, totalData);
  const codewords = addEccAndInterleave(dataCodewordsArray, version, ecc);

  const base = createMatrix(version);
  drawFunctionPatterns(base, version, ecc);
  placeData(base, codewords);

  let best = null;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = cloneMatrix(base);
    applyMask(candidate, mask);
    writeFormatInfo(candidate, ecc, mask);
    const score = penalty(candidate);
    if (!best || score < best.score) best = { score, mask, matrix: candidate };
  }

  return {
    version,
    size: best.matrix.size,
    ecc,
    mask: best.mask,
    modules: best.matrix.modules,
    text: content,
  };
}

/** 是否为深色模块 */
export function isDark(matrix, row, col) {
  return matrix.modules[row * matrix.size + col] === 1;
}

/**
 * 生成 SVG 字符串（带白色静区，1 模块 = 1 用户单位，栅格渲染清晰）。
 */
export function toSvgString(matrix, options = {}) {
  const quiet = Number.isFinite(options.quiet) ? options.quiet : 4;
  const dark = options.dark || '#12261f';
  const light = options.light || '#ffffff';
  const total = matrix.size + quiet * 2;
  const commands = [];
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (isDark(matrix, r, c)) commands.push(`M${c + quiet} ${r + quiet}h1v1h-1z`);
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" ` +
    `viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="二维码">` +
    `<rect width="${total}" height="${total}" fill="${light}"/>` +
    `<path d="${commands.join('')}" fill="${dark}"/>` +
    `</svg>`
  );
}

/** 生成可直接放进 <img src> 的 SVG data URL */
export function toSvgDataUrl(matrix, options = {}) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(toSvgString(matrix, options))}`;
}
