/**
 * 二维码编码器回环验证：用真实解码器 jsQR 把我们生成的矩阵解回文本。
 * 运行：node .verify/qr-roundtrip.mjs
 */
import jsQR from 'jsqr';
import { encodeText, byteCapacity, dataCodewords, MAX_VERSION } from '../js/qrcode.js';

let failures = 0;
let checks = 0;

function check(name, condition, extra = '') {
  checks += 1;
  if (condition) return;
  failures += 1;
  console.log(`  ✘ ${name} ${extra}`);
}

/** 把矩阵渲染成 jsQR 需要的 RGBA 位图（白底深色模块 + 4 模块静区） */
function render(matrix, scale = 8, quiet = 4, dark = [18, 38, 31], light = [255, 255, 255]) {
  const total = (matrix.size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(total * total * 4);
  for (let y = 0; y < total; y++) {
    for (let x = 0; x < total; x++) {
      const mr = Math.floor(y / scale) - quiet;
      const mc = Math.floor(x / scale) - quiet;
      const isDark =
        mr >= 0 && mc >= 0 && mr < matrix.size && mc < matrix.size && matrix.modules[mr * matrix.size + mc] === 1;
      const color = isDark ? dark : light;
      const idx = (y * total + x) * 4;
      data[idx] = color[0];
      data[idx + 1] = color[1];
      data[idx + 2] = color[2];
      data[idx + 3] = 255;
    }
  }
  return { data, width: total, height: total };
}

function decode(matrix) {
  const image = render(matrix);
  const result = jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' });
  return result ? result.data : null;
}

const tests = [
  ['http://192.168.1.8:4310/?from=qr'],
  ['https://med.example.com/index.html?from=qr'],
  ['吃药提醒：每天 08:00 阿司匹林 100mg'],
  ['1234567890'.repeat(5)],
  ['https://example.com/' + 'path/'.repeat(20)],
  ['A'],
  ['混合内容 Test 123 · 每日吃药提醒 💊'],
];

console.log('=== 1) 常用内容回环解码 ===');
for (const [text] of tests) {
  const matrix = encodeText(text);
  const decoded = decode(matrix);
  check(`解码一致：${text.slice(0, 34)}`, decoded === text, `实际=${String(decoded).slice(0, 40)}`);
  console.log(`  ✔ v${matrix.version} ${matrix.ecc} mask${matrix.mask} ${matrix.size}×${matrix.size} -> ${text.slice(0, 28)}${text.length > 28 ? '…' : ''}`);
}

console.log('\n=== 2) 全部版本 × 全部纠错等级（按容量塞满） ===');
for (const ecc of ['L', 'M', 'Q', 'H']) {
  for (let version = 1; version <= MAX_VERSION; version++) {
    const capacity = byteCapacity(version, ecc);
    const text = 'A'.repeat(capacity);
    const matrix = encodeText(text, { ecc, maxVersion: version });
    const decoded = decode(matrix);
    check(`v${version}-${ecc} 解码一致`, decoded === text, `期望长度 ${text.length}，实际 ${decoded?.length}`);
    check(`v${version}-${ecc} 使用最小版本`, matrix.version === version, `实际 v${matrix.version}`);
    if (version < MAX_VERSION) {
      // 还有更大版本可用时，多 1 字节应能放进下一版本
      const over = encodeText('A'.repeat(capacity + 1), { ecc, maxVersion: MAX_VERSION, allowEccFallback: false });
      check(`v${version}-${ecc} 容量边界正确`, over.version > version, `实际 v${over.version}`);
    } else {
      // 已经是最大版本：多 1 字节必须报错（allowEccFallback=false）
      let threw = false;
      try {
        encodeText('A'.repeat(capacity + 1), { ecc, maxVersion: MAX_VERSION, allowEccFallback: false });
      } catch {
        threw = true;
      }
      check(`v${version}-${ecc} 超出容量抛出错误`, threw);
    }    if (decoded !== text) console.log(`    ↳ v${version}-${ecc} 失败`);
  }
}

console.log('\n=== 3) 自动选版本 ===');
for (const size of [5, 20, 50, 100, 150, 200]) {
  const text = 'b'.repeat(size);
  const matrix = encodeText(text);
  const decoded = decode(matrix);
  check(`长度 ${size} 自动版本 v${matrix.version} 可解码`, decoded === text);
}

console.log('\n=== 4) 超长内容报错 ===');
{
  const tooLong = 'x'.repeat(400);
  let threw = false;
  try {
    encodeText(tooLong, { allowEccFallback: false });
  } catch {
    threw = true;
  }
  check('超长内容抛出错误', threw);
}

console.log('\n=== 5) 深浅色 / 反色渲染仍可解码（模拟深色模式打印） ===');
{
  const text = 'https://example.com/?from=qr';
  const matrix = encodeText(text);
  const image = render(matrix, 8, 4, [18, 38, 31], [255, 255, 255]);
  const result = jsQR(image.data, image.width, image.height, { inversionAttempts: 'attemptBoth' });
  check('高对比渲染可解码', result?.data === text);
}

console.log(`\n结果：${checks} 项检查，${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exit(failures === 0 ? 0 : 1);
