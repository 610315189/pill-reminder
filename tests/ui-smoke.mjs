/**
 * ui-smoke.mjs —— 用 jsdom 跑一遍真实 UI 交互（不依赖浏览器）
 *
 * 目的：在没有可用无头浏览器的机器上，仍然验证
 *   页面渲染 → 切换标签 → 添加用药 → 到点响铃 → 关闭铃声 → 签到 → 复查
 * 这条主链路的真实性（DOM 会真实变化，localStorage 会真实写入）。
 *
 * 运行（需要临时安装一个 jsdom，仅测试用）：
 *   npm i jsdom --no-save
 *   node tests/ui-smoke.mjs
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { JSDOM, VirtualConsole } from 'jsdom';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(HERE, '..');

let failures = 0;
const log = (...args) => console.log(...args);

function check(name, condition, extra = '') {
  if (condition) {
    log(`  ✔ ${name}`);
  } else {
    failures += 1;
    log(`  ✘ ${name} ${extra}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* --------------------------- 准备 DOM --------------------------- */

const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', (err) => {
  const message = err?.message || '';
  // jsdom 没实现 scrollTo / play / mediaSession 等，属于预期噪音
  if (/Not implemented|Could not parse CSS|cross-origin/.test(message)) return;
  console.warn('[jsdom]', message);
});
virtualConsole.on('error', () => {});

const html = readFileSync(path.join(PROJECT, 'index.html'), 'utf8').replace(
  /<script[\s\S]*?<\/script>/g,
  ''
);
const dom = new JSDOM(html, {
  url: 'http://127.0.0.1:4310/index.html',
  pretendToBeVisual: true,
  virtualConsole,
});
const w = dom.window;

/* --------------------------- 预置数据 --------------------------- */

const now = Date.now();
const pad = (n) => String(n).padStart(2, '0');
const todayKey = `${new Date(now).getFullYear()}-${pad(new Date(now).getMonth() + 1)}-${pad(new Date(now).getDate())}`;

function timeOf(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 一个 2 小时前（已超补响窗口，应显示「待补签」），一个 2 小时后
const pastTs = now - 2 * 3600 * 1000;
const futureTs = now + 2 * 3600 * 1000;

const seedMeds = [
  {
    id: 'm_past',
    name: '测试药甲',
    dose: '1 片',
    note: '饭后',
    times: [timeOf(pastTs)],
    enabled: true,
    color: '#0e9f6e',
    createdAt: now,
  },
  {
    id: 'm_future',
    name: '测试药乙',
    dose: '5mg',
    note: '',
    times: [timeOf(futureTs)],
    enabled: true,
    color: '#3b82f6',
    createdAt: now,
  },
];

w.localStorage.setItem('med-reminder:meds', JSON.stringify(seedMeds));
w.localStorage.setItem('med-reminder:logs', JSON.stringify([]));
w.localStorage.setItem(
  'med-reminder:settings',
  JSON.stringify({ shareUrl: 'http://192.168.1.8:4310' })
);

/* ------------------------- 注入全局环境 ------------------------- */

Object.defineProperty(globalThis, 'window', { value: w, configurable: true, writable: true });
Object.defineProperty(globalThis, 'document', { value: w.document, configurable: true, writable: true });
Object.defineProperty(globalThis, 'navigator', { value: w.navigator, configurable: true, writable: true });
Object.defineProperty(globalThis, 'location', { value: w.location, configurable: true, writable: true });
Object.defineProperty(globalThis, 'history', { value: w.history, configurable: true, writable: true });
Object.defineProperty(globalThis, 'localStorage', { value: w.localStorage, configurable: true, writable: true });
globalThis.HTMLElement = w.HTMLElement;
globalThis.Node = w.Node;
globalThis.Event = w.Event;
globalThis.CustomEvent = w.CustomEvent;
globalThis.MutationObserver = w.MutationObserver;
globalThis.getComputedStyle = w.getComputedStyle.bind(w);
globalThis.matchMedia = w.matchMedia ? w.matchMedia.bind(w) : () => ({ matches: false, addEventListener() {} });
globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 16);
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
globalThis.Audio = w.Audio;
if (!globalThis.URL.createObjectURL) {
  globalThis.URL.createObjectURL = () => 'blob:mock';
  globalThis.URL.revokeObjectURL = () => {};
}

/* ---------- 统计接口 mock：捕获匿名上报、模拟服务端聚合数据 ---------- */
const statsCalls = [];
const MOCK_STATS = {
  totalUsers: 7,
  totalVisits: 23,
  totalPings: 40,
  online5min: 1,
  activeToday: 2,
  active7d: 3,
  newToday: 1,
  days: [],
  recent: [],
};
globalThis.fetch = async (url, options = {}) => {
  const target = String(url);
  if (target.includes('__stats/hit')) {
    statsCalls.push({ url: target, body: String(options.body || '') });
    return { ok: true, status: 200, json: async () => ({ ok: true, totalUsers: 7 }) };
  }
  if (target.includes('__stats.json')) {
    return { ok: true, status: 200, json: async () => MOCK_STATS };
  }
  if (target.includes('__lan.json')) {
    return {
      ok: true,
      status: 200,
      json: async () => ({ port: 4310, urls: ['http://192.168.1.8:4310/index.html'] }),
    };
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

/* -------------------------- 启动应用 ---------------------------- */

log('\n=== 启动应用 ===');
await import(pathToFileURL(path.join(PROJECT, 'js', 'app.js')).href);
await sleep(500);

const doc = w.document;
const $ = (sel) => doc.querySelector(sel);
const $$ = (sel) => [...doc.querySelectorAll(sel)];
const click = (el) => {
  if (!el) return false;
  el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
  return true;
};
const setValue = (el, value) => {
  el.value = value;
  el.dispatchEvent(new w.Event('change', { bubbles: true }));
};

/* --------------------------- 断言开始 --------------------------- */

log('\n=== 今日页面 ===');
check('渲染出今日用药列表', ($('#screen-today')?.innerHTML || '').includes('今日用药'));
check('显示「下次用药」', ($('#screen-today')?.innerHTML || '').includes('下次用药'));
check('显示待补签提示（2 小时前那次）', ($('#screen-today')?.innerHTML || '').includes('还没签到'));
check(
  '两种药都出现在今日计划',
  ($('#screen-today')?.innerHTML || '').includes('测试药甲') &&
    ($('#screen-today')?.innerHTML || '').includes('测试药乙')
);
check('标签栏 4 个入口', $$('#tabbar .tab').length === 4);
check('日期标签为今天', ($('#screen-today')?.innerHTML || '').includes(todayKey.slice(5, 7) + '月'));

log('\n=== 标签切换 ===');
click($('[data-tab="meds"]'));
check('切到用药计划后可见药名', ($('#screen-meds')?.innerHTML || '').includes('测试药甲'));
click($('[data-tab="history"]'));
check('切到复查后可见依从率', ($('#screen-history')?.innerHTML || '').includes('依从率'));
click($('[data-tab="settings"]'));
check('切到设置后可见提醒节奏', ($('#screen-settings')?.innerHTML || '').includes('提醒节奏'));
check('设置页展示与手机闹钟结合入口', ($('#screen-settings')?.innerHTML || '').includes('导出到手机日历'));

log('\n=== 添加用药（表单） ===');
click($('[data-tab="today"]'));
click($('[data-action="open-add"]'));
check('打开添加表单', !!$('#f-name') && !!$('#f-dose'));
const nowTime = timeOf(Date.now());
$('#f-name').value = '到点药丙';
$('#f-dose').value = '2 粒';
$('#f-note').value = '测试用';
$('#f-times .time-input').value = nowTime;
click($('[data-action="save-med"]'));
await sleep(200);
const medsAfterAdd = JSON.parse(w.localStorage.getItem('med-reminder:meds') || '[]');
check('新药已保存到 localStorage', medsAfterAdd.some((m) => m.name === '到点药丙'));
check('表单已关闭', $('#sheetHost').classList.contains('hidden'));

log('\n=== 到点自动响铃（10 秒 × 3 轮） ===');
await sleep(300);
const overlay = $('#alarmOverlay');
check('提醒面板已弹出', !overlay.classList.contains('hidden'), `class=${overlay.className}`);
const alarmHtml = $('#alarmSheet').innerHTML;
check('面板显示「该吃药了」', alarmHtml.includes('该吃药了'));
check('面板显示轮次 1/3', alarmHtml.includes('1/3'));
check('面板显示 10 秒倒计时', /本次铃声剩/.test(alarmHtml));
check('面板有签到按钮', alarmHtml.includes('已完成用药签到'));
check('面板有关闭铃声按钮', alarmHtml.includes('关闭铃声'));

log('\n=== 关闭铃声 -> 10 分钟后再提醒 ===');
click($('[data-action="mute"]'));
await sleep(120);
check('关闭铃声后面板收起', overlay.classList.contains('hidden'));
const bar = $('#snoozeBar');
check(
  '出现「10 分钟后再提醒」浮动条',
  !bar.classList.contains('hidden') && bar.innerHTML.includes('铃声已关闭'),
  bar.innerHTML
);
check('浮动条显示倒计时', /9 分|10 分/.test(bar.innerHTML), bar.innerHTML);

log('\n=== 立即签到 ===');
click(bar.querySelector('[data-action="checkin-all"]'));
await sleep(400);
const logsAfterCheckin = JSON.parse(w.localStorage.getItem('med-reminder:logs') || '[]');
check('签到记录已写入', logsAfterCheckin.some((l) => l.medName === '到点药丙' && l.status === 'taken'));
check('签到后浮动条消失', $('#snoozeBar').classList.contains('hidden'));

log('\n=== 撤销签到 ===');
click($('[data-tab="today"]'));
const undoBtn = $$('#screen-today [data-action="undo-checkin"]')[0];
check('存在撤销按钮', !!undoBtn);
click(undoBtn);
await sleep(300);
const logsAfterUndo = JSON.parse(w.localStorage.getItem('med-reminder:logs') || '[]');
check('撤销后记录被删除', !logsAfterUndo.some((l) => l.medName === '到点药丙'));

log('\n=== 复查页面 ===');
click($('[data-tab="history"]'));
await sleep(120);
click($('[data-filter="taken"]'));
check('复查筛选可用', ($('#screen-history')?.innerHTML || '').includes('依从率'));

log('\n=== 设置：修改提醒节奏 ===');
click($('[data-tab="settings"]'));
const ringInput = $('[data-setting="ringDurationMs"]');
check('存在铃声时长设置', !!ringInput);
setValue(ringInput, '15');
await sleep(200);
const settings = JSON.parse(w.localStorage.getItem('med-reminder:settings') || '{}');
check('铃声时长保存为 15000ms', settings.ringDurationMs === 15000, JSON.stringify(settings.ringDurationMs));
check('页脚存在提醒规则说明', ($('#screen-settings')?.innerHTML || '').includes('H5 小程序的边界'));

log('\n=== 设置：扫码打开二维码 ===');
await sleep(200);
const shareImg = $('#shareQrBox img');
check('设置页渲染出二维码图片', !!shareImg);
check(
  '二维码是内联 SVG data URL',
  !!shareImg && String(shareImg.getAttribute('src')).startsWith('data:image/svg+xml')
);
check('分享地址显示正确', ($('#shareUrlText')?.textContent || '').includes('192.168.1.8:4310'));
check('提供复制链接按钮', ($('#screen-settings')?.innerHTML || '').includes('复制链接'));
check('提供复制推荐语按钮', ($('#screen-settings')?.innerHTML || '').includes('复制推荐语'));
check('提供保存二维码按钮', ($('#screen-settings')?.innerHTML || '').includes('保存二维码'));
check('有地址时隐藏 localhost 警告', !!$('#shareWarn') && $('#shareWarn').classList.contains('hidden'));

log('\n=== 设置：修改分享地址 ===');
click($('[data-action="edit-share"]'));
await sleep(150);
check('打开「设置分享地址」弹层', !!$('#f-share-url'));
$('#f-share-url').value = 'http://127.0.0.1:4310';
click($('[data-action="save-share-url"]'));
await sleep(150);
check('localhost 地址被拒绝', ($('#f-share-error')?.textContent || '').includes('localhost'));
check('被拒绝时不写入设置', !JSON.parse(w.localStorage.getItem('med-reminder:settings') || '{}').shareUrl.includes('127.0.0.1'));

$('#f-share-url').value = 'http://192.168.1.20:4310';
click($('[data-action="save-share-url"]'));
await sleep(250);
const settingsAfterShare = JSON.parse(w.localStorage.getItem('med-reminder:settings') || '{}');
check('有效地址已保存', String(settingsAfterShare.shareUrl || '').includes('192.168.1.20:4310'));
check('保存的地址自动带上 from=qr', String(settingsAfterShare.shareUrl || '').includes('from=qr'));
check('保存后二维码按新地址重新渲染', !!$('#shareQrBox img'));
check('弹层已关闭', $('#sheetHost').classList.contains('hidden'));

log('\n=== 匿名访问上报（客户端不显示任何统计） ===');
const allStatBodies = statsCalls.map((call) => call.body).join('\n');
check('启动时已上报一次匿名访问', statsCalls.some((call) => call.body.includes('"kind":"visit"')), allStatBodies);
check('上报体包含匿名设备 ID', /"userId":"u-[a-f0-9]{8,}"/.test(allStatBodies), allStatBodies);
check('上报体不含任何用药信息', !/药|dose|medName|签到/.test(allStatBodies), allStatBodies);
check('上报体不含页面路径 / UA 等多余信息', !/path|userAgent|mozilla/i.test(allStatBodies), allStatBodies);

click($('[data-tab="settings"]'));
await sleep(250);
const settingsHtml = $('#screen-settings')?.innerHTML || '';
check(
  '客户端设置页不展示统计入口 / 数字',
  !/统计服务|查看统计页|累计用户|匿名使用统计|本机匿名 ID/.test(settingsHtml)
);
check('客户端不出现统计页链接', !doc.documentElement.innerHTML.includes('/stats'));
check('客户端不请求统计聚合接口', !statsCalls.some((call) => call.url.includes('__stats.json')));

/* --------------------------- 收尾 ------------------------------- */

w.close();

log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exit(failures === 0 ? 0 : 1);
