/**
 * tests/schedule.test.mjs —— js/schedule.js 纯函数单元测试
 *
 * 运行：node --test tests/  （在项目根目录）
 * 说明：项目没有 package.json，测试文件用 .mjs；Node 22.7+ 默认开启模块语法
 *       探测，因此 `import '../js/schedule.js'` 会按 ESM 解析。
 * 约束：只测试产品代码的**实际** API，不修改 js/ 下任何文件。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULTS,
  MED_COLORS,
  adherence,
  addDays,
  buildDoses,
  doseKey,
  formatClock,
  formatDateKey,
  formatDateTime,
  formatDayLabel,
  formatDuration,
  formatTime,
  makeMed,
  normalizeTimeString,
  pad2,
  selectByDateKey,
  selectDue,
  selectNext,
  selectOverdue,
  summarizeDay,
  timestampOf,
  uid,
  weekdayOf,
} from '../js/schedule.js';

/** 本地时区构造时间戳（与产品代码一致：全部用本地时间） */
const T = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s, 0).getTime();

/* ------------------------------------------------------------------ */
/* DEFAULTS / 常量                                                     */
/* ------------------------------------------------------------------ */

test('DEFAULTS：默认提醒策略为 10 秒 × 每 5 分钟 × 3 轮', () => {
  assert.equal(DEFAULTS.ringDurationMs, 10_000);
  assert.equal(DEFAULTS.roundGapMs, 5 * 60_000);
  assert.equal(DEFAULTS.maxRounds, 3);
  assert.equal(DEFAULTS.snoozeMs, 10 * 60_000);
  assert.equal(DEFAULTS.catchUpMs, 30 * 60_000);
  assert.equal(DEFAULTS.silenceOnCheckIn, false);
  assert.equal(DEFAULTS.sound, 'classic');
  assert.equal(DEFAULTS.vibrate, true);
});

test('MED_COLORS：8 种互不相同的合法颜色', () => {
  assert.equal(MED_COLORS.length, 8);
  assert.equal(new Set(MED_COLORS).size, 8);
  for (const color of MED_COLORS) assert.match(color, /^#[0-9a-f]{6}$/i);
});

/* ------------------------------------------------------------------ */
/* 格式化工具                                                          */
/* ------------------------------------------------------------------ */

test('pad2 / formatDateKey / formatTime / formatClock / formatDateTime', () => {
  assert.equal(pad2(5), '05');
  assert.equal(pad2(12), '12');

  const ts = T(2026, 11, 1, 8, 5, 7);
  assert.equal(formatDateKey(ts), '2026-11-01');
  assert.equal(formatTime(ts), '08:05');
  assert.equal(formatClock(ts), '08:05:07');
  assert.equal(formatDateTime(ts), '2026-11-01 08:05');

  assert.equal(formatDateKey(T(2024, 2, 29, 23, 59, 59)), '2024-02-29');
  assert.equal(formatTime(T(2026, 1, 5, 0, 0)), '00:00');
});

test('formatDuration：秒 / 分秒 / 小时分', () => {
  assert.equal(formatDuration(0), '0 秒');
  assert.equal(formatDuration(10_000), '10 秒');
  assert.equal(formatDuration(45_000), '45 秒');
  assert.equal(formatDuration(130_000), '2 分 10 秒');
  assert.equal(formatDuration(3_600_000), '1 小时 00 分');
  assert.equal(formatDuration(3_900_000), '1 小时 05 分');
  assert.equal(formatDuration(-1_000), '0 秒'); // 负数钳到 0
});

test('formatDayLabel / weekdayOf：中文日期与星期', () => {
  // 2024-01-01 是星期一（与机器时区无关，因为用本地构造 + 本地格式化）
  assert.equal(formatDayLabel(T(2024, 1, 1, 12, 0)), '1月1日 周一');
  assert.equal(weekdayOf('2024-01-01'), '周一');
  assert.equal(weekdayOf('2024-01-07'), '周日');
});

/* ------------------------------------------------------------------ */
/* timestampOf                                                         */
/* ------------------------------------------------------------------ */

test('timestampOf：合法输入解析为本地时间戳', () => {
  assert.equal(timestampOf('2026-11-01', '08:00'), T(2026, 11, 1, 8, 0));
  assert.equal(timestampOf('2026-11-01', '23:59'), T(2026, 11, 1, 23, 59));
  // 单数字段也接受（与界面的 <input type="time"> 回读兼容）
  assert.equal(timestampOf('2026-1-5', '8:5'), T(2026, 1, 5, 8, 5));
});

test('timestampOf：非法输入返回 null（含不存在的日期）', () => {
  assert.equal(timestampOf('2026-02-30', '08:00'), null); // 2026 非闰年
  assert.equal(timestampOf('2026-04-31', '08:00'), null);
  assert.equal(timestampOf('2026-13-01', '08:00'), null);
  assert.equal(timestampOf('2026-11-01', '24:00'), null);
  assert.equal(timestampOf('2026-11-01', '08:60'), null);
  assert.equal(timestampOf('2026-11/01', '08:00'), null);
  assert.equal(timestampOf('2026-11-01', '0800'), null); // 不接受 4 位纯数字
  assert.equal(timestampOf(null, '08:00'), null);
  assert.equal(timestampOf('2026-11-01', 800), null);
});

test('addDays：跨月 / 跨年 / 闰日', () => {
  assert.equal(addDays('2026-11-01', 0), '2026-11-01');
  assert.equal(addDays('2026-11-01', 1), '2026-11-02');
  assert.equal(addDays('2026-11-01', -1), '2026-10-31');
  assert.equal(addDays('2026-01-31', 1), '2026-02-01');
  assert.equal(addDays('2024-02-28', 1), '2024-02-29'); // 闰年
  assert.equal(addDays('2024-02-29', 1), '2024-03-01');
  assert.equal(addDays('2024-12-31', 1), '2025-01-01');
});

test('normalizeTimeString：各种输入归一化为 HH:mm', () => {
  assert.equal(normalizeTimeString('8:5'), '08:05');
  assert.equal(normalizeTimeString('8：05'), '08:05'); // 全角冒号
  assert.equal(normalizeTimeString('8.05'), '08:05');
  assert.equal(normalizeTimeString('0805'), '08:05');
  assert.equal(normalizeTimeString('805'), '08:05');
  assert.equal(normalizeTimeString(800), '08:00');
  assert.equal(normalizeTimeString(' 20:30 '), '20:30');
  assert.equal(normalizeTimeString('00:00'), '00:00');
  assert.equal(normalizeTimeString('23:59'), '23:59');
  assert.equal(normalizeTimeString('24:00'), null);
  assert.equal(normalizeTimeString('8:60'), null);
  assert.equal(normalizeTimeString(''), null);
  assert.equal(normalizeTimeString(null), null);
  assert.equal(normalizeTimeString(undefined), null);
});

test('uid：前缀 + 非空后缀，多次调用不重复', () => {
  const a = uid();
  const b = uid('med');
  assert.match(a, /^id_/);
  assert.match(b, /^med_/);
  assert.notEqual(a, b);
  assert.notEqual(uid(), uid());
});

/* ------------------------------------------------------------------ */
/* makeMed                                                             */
/* ------------------------------------------------------------------ */

test('makeMed：空输入返回全部校验错误', () => {
  const result = makeMed({});
  assert.equal(result.ok, false);
  assert.equal(result.med, null);
  assert.deepEqual(result.errors, [
    '请填写药名',
    '请填写剂量，例如「1 片」或「5mg」',
    '请至少添加一个服药时间',
  ]);
});

test('makeMed：只有非法时间时仍然报错', () => {
  const result = makeMed({ name: 'A', dose: '1 片', times: ['25:00', 'bad'] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.errors, ['请至少添加一个服药时间']);
});

test('makeMed：规范化名称 / 剂量 / 备注，时间去重排序', () => {
  const before = Date.now();
  const result = makeMed({
    name: '  阿司匹林  ',
    dose: ' 1 片 ',
    note: ' 早餐后 ',
    times: ['20:00', '8:00', '8:00', '', null, '25:00'],
    id: 'med_fixed',
    createdAt: 12345,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  const med = result.med;
  assert.equal(med.id, 'med_fixed');
  assert.equal(med.name, '阿司匹林');
  assert.equal(med.dose, '1 片');
  assert.equal(med.note, '早餐后');
  assert.deepEqual(med.times, ['08:00', '20:00']);
  assert.equal(med.enabled, true);
  assert.equal(med.createdAt, 12345);
  assert.ok(med.updatedAt >= before);
  assert.ok(MED_COLORS.includes(med.color));
});

test('makeMed：名称/剂量截断 30 字、备注截断 60 字，enabled=false 保留', () => {
  const med = makeMed({
    name: '药'.repeat(40),
    dose: '片'.repeat(40),
    note: '注'.repeat(100),
    times: ['08:00'],
    enabled: false,
  }).med;
  assert.equal(med.name.length, 30);
  assert.equal(med.dose.length, 30);
  assert.equal(med.note.length, 60);
  assert.equal(med.enabled, false);
  // 未提供 id 时自动生成
  assert.match(med.id, /^med_/);
});

/* ------------------------------------------------------------------ */
/* buildDoses                                                          */
/* ------------------------------------------------------------------ */

const MED_FIXTURE = {
  id: 'm1',
  name: '阿司匹林',
  dose: '1 片',
  note: '饭后',
  color: '#0e9f6e',
  times: ['08:00', '20:00'],
  enabled: true,
};

test('buildDoses：按 daysBack/daysAhead 展开剂次并按时间排序', () => {
  const now = T(2026, 11, 1, 9, 0);
  const doses = buildDoses({ meds: [MED_FIXTURE], now, daysBack: 1, daysAhead: 1 });

  assert.equal(doses.length, 6);
  assert.deepEqual(
    doses.map((d) => `${d.dateKey} ${d.time}`),
    [
      '2026-10-31 08:00',
      '2026-10-31 20:00',
      '2026-11-01 08:00',
      '2026-11-01 20:00',
      '2026-11-02 08:00',
      '2026-11-02 20:00',
    ]
  );
  for (let i = 1; i < doses.length; i++) {
    assert.ok(doses[i - 1].scheduledAt <= doses[i].scheduledAt);
  }
  const first = doses[0];
  assert.equal(first.key, doseKey('m1', first.scheduledAt));
  assert.equal(first.medId, 'm1');
  assert.equal(first.name, '阿司匹林');
  assert.equal(first.dose, '1 片');
  assert.equal(first.note, '饭后');
  assert.equal(first.color, '#0e9f6e');
  assert.equal(first.status, 'pending');
  assert.equal(first.log, null);
});

test('buildDoses：只展开今天（daysBack=0, daysAhead=0）', () => {
  const now = T(2026, 11, 1, 9, 0);
  const doses = buildDoses({ meds: [MED_FIXTURE], now, daysBack: 0, daysAhead: 0 });
  assert.equal(doses.length, 2);
  assert.ok(doses.every((d) => d.dateKey === '2026-11-01'));
});

test('buildDoses：签到记录映射为 taken / skipped，后写入的覆盖先写入的', () => {
  const now = T(2026, 11, 1, 9, 0);
  const all = buildDoses({ meds: [MED_FIXTURE], now, daysBack: 0, daysAhead: 0 });
  const kTaken = all[0].key;
  const kSkipped = all[1].key;

  const doses = buildDoses({
    meds: [MED_FIXTURE],
    now,
    daysBack: 0,
    daysAhead: 0,
    logs: [
      // 同一剂次先 taken 后 skipped：后写入的生效
      { doseKey: kTaken, status: 'taken' },
      { doseKey: kTaken, status: 'skipped' },
      { doseKey: kSkipped, status: 'skipped' },
      { doseKey: 'no-such-key', status: 'taken' },
      { status: 'taken' }, // 缺 doseKey 的脏数据应被忽略
      null,
    ],
  });

  assert.equal(doses.length, 2);
  assert.equal(doses[0].status, 'skipped');
  assert.equal(doses[1].status, 'skipped');
  assert.equal(doses[0].log.status, 'skipped');
});

test('buildDoses：停用的计划 / 空时间 / 非法时间被跳过', () => {
  const now = T(2026, 11, 1, 9, 0);
  const doses = buildDoses({
    now,
    daysBack: 0,
    daysAhead: 0,
    meds: [
      { ...MED_FIXTURE, id: 'off', enabled: false },
      { ...MED_FIXTURE, id: 'empty', times: [] },
      { ...MED_FIXTURE, id: 'bad', times: ['25:99'] },
      { ...MED_FIXTURE, id: 'on', times: ['08:00'] },
    ],
  });
  assert.equal(doses.length, 1);
  assert.equal(doses[0].medId, 'on');
});

/* ------------------------------------------------------------------ */
/* selectDue / selectOverdue / selectNext / selectByDateKey            */
/* ------------------------------------------------------------------ */

const mkDose = (scheduledAt, status = 'pending', extra = {}) => ({
  key: `k_${scheduledAt}`,
  scheduledAt,
  status,
  dateKey: formatDateKey(scheduledAt),
  time: formatTime(scheduledAt),
  ...extra,
});

test('selectDue / selectOverdue：30 分钟补响窗口边界（到点=due，正好 30 分钟=overdue）', () => {
  const now = T(2026, 11, 1, 9, 0);
  const catchUp = DEFAULTS.catchUpMs;
  const list = [
    mkDose(now - 1_000), // 1 秒前 -> due
    mkDose(now + 1_000), // 未来 -> 不算
    mkDose(now), // 正好到点 -> due
    mkDose(now - catchUp), // 正好 30 分钟 -> 不再补响，计入 overdue
    mkDose(now - catchUp - 1), // 超过 30 分钟 -> overdue
    mkDose(now - catchUp - 60_000), // 更久 -> overdue
    mkDose(now - 1_000, 'taken'), // 已签到的不算
    mkDose(now - catchUp - 1, 'skipped'), // 已跳过的不算
  ];

  assert.deepEqual(
    selectDue(list, now).map((d) => d.scheduledAt),
    [now - 1_000, now]
  );
  assert.deepEqual(
    selectOverdue(list, now).map((d) => d.scheduledAt),
    [now - catchUp, now - catchUp - 1, now - catchUp - 60_000]
  );
});

test('selectDue / selectOverdue：支持自定义 catchUpMs', () => {
  const now = T(2026, 11, 1, 9, 0);
  const list = [mkDose(now - 1_000), mkDose(now - 90_000), mkDose(now - 180_000)];
  assert.deepEqual(
    selectDue(list, now, 60_000).map((d) => d.scheduledAt),
    [now - 1_000]
  );
  assert.deepEqual(
    selectOverdue(list, now, 60_000).map((d) => d.scheduledAt),
    [now - 90_000, now - 180_000]
  );
});

test('selectNext：返回严格在未来的最早 pending 剂次（依赖入参已按时间排序）', () => {
  const now = T(2026, 11, 1, 9, 0);
  // 注意：selectNext 内部用 Array.find，不会自己排序；
  // buildDoses() 的输出一直是升序，因此实际调用链是安全的（见代码评审项）。
  const list = [
    mkDose(now - 1_000),
    mkDose(now + 10_000, 'taken'),
    mkDose(now + 30_000),
    mkDose(now + 60_000),
  ];
  assert.equal(selectNext(list, now).scheduledAt, now + 30_000);
  assert.equal(selectNext([mkDose(now - 1_000)], now), null);
  assert.equal(selectNext([], now), null);
});

test('selectByDateKey：按 dateKey 过滤', () => {
  const now = T(2026, 11, 1, 9, 0);
  const list = [mkDose(T(2026, 11, 1, 8, 0)), mkDose(T(2026, 11, 1, 20, 0)), mkDose(T(2026, 11, 2, 8, 0))];
  assert.equal(selectByDateKey(list, '2026-11-01').length, 2);
  assert.equal(selectByDateKey(list, '2026-11-03').length, 0);
});

/* ------------------------------------------------------------------ */
/* adherence / summarizeDay                                            */
/* ------------------------------------------------------------------ */

test('adherence：7 天内已到点剂次的依从率与每日明细', () => {
  const now = T(2026, 11, 1, 12, 0);
  const doses = [
    // 窗口边界：fromKey = 2026-10-26（含）
    { dateKey: '2026-10-25', scheduledAt: timestampOf('2026-10-25', '08:00'), status: 'taken' }, // 窗口外
    { dateKey: '2026-10-26', scheduledAt: timestampOf('2026-10-26', '08:00'), status: 'skipped' },
    { dateKey: '2026-10-31', scheduledAt: timestampOf('2026-10-31', '08:00'), status: 'taken' },
    { dateKey: '2026-11-01', scheduledAt: timestampOf('2026-11-01', '08:00'), status: 'taken' },
    { dateKey: '2026-11-01', scheduledAt: timestampOf('2026-11-01', '11:00'), status: 'pending' },
    // 今天还没到点的剂次不计入分母
    { dateKey: '2026-11-01', scheduledAt: timestampOf('2026-11-01', '20:00'), status: 'pending' },
  ];

  const stats = adherence(doses, now, 7);
  assert.equal(stats.total, 4);
  assert.equal(stats.taken, 2);
  assert.equal(stats.skipped, 1);
  assert.equal(stats.pending, 1);
  assert.equal(stats.rate, 50); // 2 / 4

  assert.equal(stats.perDay.length, 7);
  assert.equal(stats.perDay[0].dateKey, '2026-10-26');
  assert.equal(stats.perDay[6].dateKey, '2026-11-01');

  const byKey = Object.fromEntries(stats.perDay.map((d) => [d.dateKey, d]));
  assert.deepEqual(byKey['2026-10-26'], { dateKey: '2026-10-26', total: 1, taken: 0, pending: 0 });
  assert.deepEqual(byKey['2026-10-31'], { dateKey: '2026-10-31', total: 1, taken: 1, pending: 0 });
  assert.deepEqual(byKey['2026-11-01'], { dateKey: '2026-11-01', total: 2, taken: 1, pending: 1 });
});

test('adherence：没有任何应服剂次时 rate 为 null', () => {
  const now = T(2026, 11, 1, 12, 0);
  const stats = adherence([], now, 7);
  assert.equal(stats.total, 0);
  assert.equal(stats.rate, null);
  assert.equal(stats.perDay.length, 7);
  assert.ok(stats.perDay.every((d) => d.total === 0));
});

test('summarizeDay：统计总数 / 已签到 / 已跳过 / 待补签', () => {
  const summary = summarizeDay([
    { status: 'taken' },
    { status: 'taken' },
    { status: 'skipped' },
    { status: 'pending' },
  ]);
  assert.deepEqual(summary, { total: 4, taken: 2, skipped: 1, pending: 1 });

  assert.deepEqual(summarizeDay([]), { total: 0, taken: 0, skipped: 0, pending: 0 });
});
