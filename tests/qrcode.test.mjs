/**
 * qrcode.test.mjs —— 二维码编码器的结构性单元测试（零依赖）
 *
 * 解码级验证在 qrcode-roundtrip.mjs（需要 jsqr），这里验证规范要求的结构：
 * 版本/尺寸、定位图案、定时图案、固定深色模块、RS 分块表自洽、SVG 输出等。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  encodeText,
  byteCapacity,
  dataCodewords,
  rsBlockInfo,
  totalCodewords,
  isDark,
  toSvgString,
  toSvgDataUrl,
  MAX_VERSION,
  ECC_LEVELS,
} from '../js/qrcode.js';

const darkAt = (matrix, r, c) => isDark(matrix, r, c);

test('encodeText：短文本使用版本 1（21×21）', () => {
  const matrix = encodeText('A');
  assert.equal(matrix.version, 1);
  assert.equal(matrix.size, 21);
  assert.equal(matrix.modules.length, 21 * 21);
  assert.equal(matrix.ecc, 'M');
  assert.equal(matrix.text, 'A');
});

test('encodeText：尺寸符合 17 + 4 × version，且模块只有 0/1', () => {
  for (const text of ['A', 'http://192.168.1.8:4310/?from=qr', 'x'.repeat(120)]) {
    const matrix = encodeText(text);
    assert.equal(matrix.size, 17 + 4 * matrix.version);
    assert.equal(matrix.modules.length, matrix.size * matrix.size);
    for (const value of matrix.modules) assert.ok(value === 0 || value === 1);
  }
});

test('三个角的定位图案（7×7 外框深、内环浅、中心 3×3 深）', () => {
  const matrix = encodeText('定位图案检查');
  const size = matrix.size;
  const corners = [
    [0, 0],
    [0, size - 7],
    [size - 7, 0],
  ];
  for (const [r0, c0] of corners) {
    for (let dr = 0; dr < 7; dr++) {
      for (let dc = 0; dc < 7; dc++) {
        const edge = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const center = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        assert.equal(
          darkAt(matrix, r0 + dr, c0 + dc),
          edge || center,
          `定位图案 (${r0},${c0}) 偏移 (${dr},${dc}) 不正确`
        );
      }
    }
    // 分隔符（外圈一圈浅色）
    const gapR = r0 === 0 ? 7 : r0 - 1;
    const gapC = c0 === 0 ? 7 : c0 - 1;
    if (gapR >= 0 && gapR < size) {
      for (let dc = -1; dc <= 7; dc++) {
        const c = c0 + dc;
        if (c >= 0 && c < size) assert.equal(darkAt(matrix, gapR, c), false);
      }
    }
    if (gapC >= 0 && gapC < size) {
      for (let dr = -1; dr <= 7; dr++) {
        const r = r0 + dr;
        if (r >= 0 && r < size) assert.equal(darkAt(matrix, r, gapC), false);
      }
    }
  }
});

test('定时图案：第 6 行 / 第 6 列在功能区之间交替（偶数为深色）', () => {
  const matrix = encodeText('timing pattern');
  const size = matrix.size;
  for (let i = 8; i <= size - 9; i++) {
    assert.equal(darkAt(matrix, 6, i), i % 2 === 0, `(6,${i}) 定时图案错误`);
    assert.equal(darkAt(matrix, i, 6), i % 2 === 0, `(${i},6) 定时图案错误`);
  }
});

test('固定深色模块位于 (size-8, 8)', () => {
  for (const text of ['A', 'http://example.com/?from=qr', 'x'.repeat(90)]) {
    const matrix = encodeText(text);
    assert.equal(darkAt(matrix, matrix.size - 8, 8), true);
  }
});

test('对齐全图案：版本 2 起出现在预期位置', () => {
  // 版本 2（25×25）只有一个对齐全图案，中心 (18,18)
  const matrix = encodeText('x'.repeat(30));
  assert.ok(matrix.version >= 2);
  if (matrix.version === 2) {
    assert.equal(darkAt(matrix, 18, 18), true); // 中心
    assert.equal(darkAt(matrix, 17, 18), false); // 内环
    assert.equal(darkAt(matrix, 16, 16), true); // 外框
  }
});

test('同一输入两次编码结果完全一致（确定性）', () => {
  const a = encodeText('https://example.com/?from=qr');
  const b = encodeText('https://example.com/?from=qr');
  assert.equal(a.version, b.version);
  assert.equal(a.ecc, b.ecc);
  assert.equal(a.mask, b.mask);
  assert.deepEqual([...a.modules], [...b.modules]);
});

test('RS 分块表自洽：同一版本四种纠错等级的总码字数相同', () => {
  const expected = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
  for (let version = 1; version <= MAX_VERSION; version++) {
    const totals = ECC_LEVELS.map((ecc) => totalCodewords(version, ecc));
    for (const total of totals) {
      assert.equal(total, expected[version], `版本 ${version} 总码字数错误：${totals}`);
    }
    // 纠错等级越强，数据码字越少
    const datas = ECC_LEVELS.map((ecc) => dataCodewords(version, ecc));
    assert.ok(datas[0] > datas[1], `版本 ${version}: L 数据码字应多于 M`);
    assert.ok(datas[1] > datas[2], `版本 ${version}: M 数据码字应多于 Q`);
    assert.ok(datas[2] > datas[3], `版本 ${version}: Q 数据码字应多于 H`);
  }
});

test('数据码字 = 数据容量 + 纠错码字', () => {
  for (let version = 1; version <= MAX_VERSION; version++) {
    for (const ecc of ECC_LEVELS) {
      const info = rsBlockInfo(version, ecc);
      const data = dataCodewords(version, ecc);
      const total = totalCodewords(version, ecc);
      assert.equal(total - data, info.ecPerBlock * (info.blocks1 + info.blocks2));
    }
  }
});

test('byteCapacity：随版本/纠错等级变化，且与数据码字数一致', () => {
  for (let version = 1; version <= MAX_VERSION; version++) {
    for (const ecc of ECC_LEVELS) {
      const capacity = byteCapacity(version, ecc);
      const countBits = version <= 9 ? 8 : 16;
      const expected = Math.floor((dataCodewords(version, ecc) * 8 - 4 - countBits) / 8);
      assert.equal(capacity, expected);
      assert.ok(capacity > 0);
    }
    assert.ok(byteCapacity(version, 'L') > byteCapacity(version, 'H'));
  }
});

test('版本自动选择：刚好容量内用最小版本，多 1 字节升版本', () => {
  for (let version = 1; version < MAX_VERSION; version++) {
    for (const ecc of ECC_LEVELS) {
      const capacity = byteCapacity(version, ecc);
      const exact = encodeText('a'.repeat(capacity), { ecc, allowEccFallback: false });
      assert.equal(exact.version, version, `${capacity} 字节应可用 v${version}-${ecc}`);
      assert.equal(exact.ecc, ecc);

      const bigger = encodeText('a'.repeat(capacity + 1), { ecc, allowEccFallback: false });
      assert.ok(bigger.version > version, `${capacity + 1} 字节应升版本`);
    }
  }
});

test('超长内容抛出明确错误', () => {
  assert.throws(() => encodeText('x'.repeat(400), { allowEccFallback: false }), /内容过长/);
});

test('maxVersion 生效：限制版本后放不下会报错', () => {
  const capacity = byteCapacity(3, 'H');
  const ok = encodeText('x'.repeat(capacity), { maxVersion: 3, ecc: 'H', allowEccFallback: false });
  assert.equal(ok.version, 3);
  assert.throws(
    () => encodeText('x'.repeat(capacity + 1), { maxVersion: 3, ecc: 'H', allowEccFallback: false }),
    /内容过长/
  );
});

test('ecc 回退：M 放不下时自动用 L', () => {
  const text = 'x'.repeat(250);
  const matrix = encodeText(text, { ecc: 'M', maxVersion: 10 });
  assert.equal(matrix.ecc, 'L');
  assert.equal(matrix.version, 10);
});

test('UTF-8：中文按字节数计算容量（版本 1 放得下 4 个汉字）', () => {
  const matrix = encodeText('吃药提醒', { ecc: 'M' });
  assert.equal(matrix.version, 1); // 12 字节 <= 14 字节容量
  assert.equal(matrix.text, '吃药提醒');
});

test('SVG 输出：尺寸 = 模块数 + 2×静区，路径数量 = 深色模块数', () => {
  const matrix = encodeText('https://example.com/?from=qr');
  const svg = toSvgString(matrix, { quiet: 4 });
  assert.match(svg, /^<svg xmlns=/);
  assert.match(svg, new RegExp(`viewBox="0 0 ${matrix.size + 8} ${matrix.size + 8}"`));
  const darkCount = [...matrix.modules].filter((v) => v === 1).length;
  const commandCount = (svg.match(/M\d+ \d+h1v1h-1z/g) || []).length;
  assert.equal(commandCount, darkCount);
  assert.match(toSvgDataUrl(matrix), /^data:image\/svg\+xml;charset=utf-8,/);
});

test('二维码内容足够短：常规局域网地址落在版本 1–4', () => {
  const matrix = encodeText('http://192.168.1.8:4310/?from=qr');
  assert.ok(matrix.version >= 1 && matrix.version <= 4);
  assert.equal(matrix.ecc, 'M');
});
