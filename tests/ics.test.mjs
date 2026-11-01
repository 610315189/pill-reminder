/**
 * tests/ics.test.mjs —— js/ics.js（iCalendar 导出）单元测试
 *
 * 实际 API（与 app.js 用法一致）：
 *   const { text, events } = buildIcs({ meds, from, days, calendarName })
 *   escapeIcsText(text) / foldIcsLine(line) / icsFileName(now)
 *
 * 运行：node --test tests/  （在项目根目录）
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildIcs, escapeIcsText, foldIcsLine, icsFileName } from '../js/ics.js';

const T = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s, 0).getTime();

const encoder = new TextEncoder();
const byteLength = (str) => encoder.encode(str).length;

/** 去掉 75 字节折行（CRLF + 单个空格），还原成逻辑文本，便于做内容断言 */
const unfold = (text) => text.replace(/\r\n /g, '');

const MED = {
  id: 'm1',
  name: '阿司匹林肠溶片',
  dose: '1 片',
  note: '早餐后温水送服',
  times: ['08:00'],
  enabled: true,
};

/** 从 ICS 文本里取出所有 VEVENT 块（折行不影响匹配） */
function eventBlocks(text) {
  return text.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/g) || [];
}

function alarmBlocks(eventText) {
  return eventText.match(/BEGIN:VALARM[\s\S]*?END:VALARM/g) || [];
}

/* ------------------------------------------------------------------ */
/* 文本转义                                                            */
/* ------------------------------------------------------------------ */

test('escapeIcsText：RFC 5545 文本转义（反斜杠 / 换行 / 分号 / 逗号）', () => {
  assert.equal(escapeIcsText('普通文本'), '普通文本');
  assert.equal(escapeIcsText('a,b'), 'a\\,b');
  assert.equal(escapeIcsText('a;b'), 'a\\;b');
  assert.equal(escapeIcsText('a\nb'), 'a\\nb');
  assert.equal(escapeIcsText('a\r\nb'), 'a\\nb');
  assert.equal(escapeIcsText('a\\b'), 'a\\\\b');
  // 组合输入：顺序必须是「先反斜杠，再换行/分号/逗号」
  assert.equal(escapeIcsText('a\\b;c,d\ne'), 'a\\\\b\\;c\\,d\\ne');
  assert.equal(escapeIcsText(''), '');
  assert.equal(escapeIcsText(null), '');
  assert.equal(escapeIcsText(undefined), '');
  assert.equal(escapeIcsText(123), '123');
});

/* ------------------------------------------------------------------ */
/* 75 字节折行                                                         */
/* ------------------------------------------------------------------ */

test('foldIcsLine：不超过 75 字节的行原样返回', () => {
  assert.equal(foldIcsLine('SUMMARY:abc'), 'SUMMARY:abc');
  assert.equal(foldIcsLine('x'.repeat(75)), 'x'.repeat(75)); // 75 字节恰好合法
});

test('foldIcsLine：超长 ASCII 行折成多行，每行 ≤75 字节且可无损还原', () => {
  const original = `DESCRIPTION:${'a'.repeat(200)}`;
  const folded = foldIcsLine(original);
  const physical = folded.split('\r\n');

  assert.ok(physical.length >= 3, '200+ 字节的行应被折成至少 3 个物理行');
  assert.equal(physical[0], original.slice(0, 73), '首个物理行最多 73 字节（为续行留余量）');
  for (const line of physical) {
    assert.ok(byteLength(line) <= 75, `物理行超过 75 字节: ${byteLength(line)}B`);
  }
  // 续行必须以单个空格开头（CRLF + SP）
  for (const line of physical.slice(1)) assert.equal(line[0], ' ');
  // 去掉折行标记后可完美还原
  assert.equal(folded.replace(/\r\n /g, ''), original);
});

test('foldIcsLine：UTF-8 多字节（汉字 / emoji）安全，不切断字符', () => {
  const original = `SUMMARY:${'💊吃药提醒'.repeat(20)}`;
  const folded = foldIcsLine(original);
  const physical = folded.split('\r\n');

  for (const line of physical) {
    assert.ok(byteLength(line) <= 75, `物理行超过 75 字节: ${byteLength(line)}B`);
    // 没有出现替换字符（说明没有把多字节字符从中间切开、也没有损坏编码）
    assert.ok(!line.includes('\uFFFD'), '折行产生了损坏的 UTF-8 字符');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const line of physical) assert.doesNotThrow(() => decoder.decode(encoder.encode(line)));
  assert.equal(folded.replace(/\r\n /g, ''), original);
});

/* ------------------------------------------------------------------ */
/* buildIcs：整体结构                                                  */
/* ------------------------------------------------------------------ */

test('buildIcs：返回 { text, events }，CRLF 行尾，没有孤立 LF', () => {
  const result = buildIcs({ meds: [MED], from: T(2026, 11, 1, 7, 0) });
  assert.equal(typeof result, 'object');
  assert.equal(typeof result.text, 'string');
  assert.equal(typeof result.events, 'number');

  const { text } = result;
  assert.ok(text.startsWith('BEGIN:VCALENDAR\r\n'));
  assert.ok(text.endsWith('END:VCALENDAR\r\n'));
  assert.ok(text.includes('\r\nVERSION:2.0\r\n'));
  assert.ok(text.includes('\r\nPRODID:-//MedReminder H5//ZH-CN//\r\n'));
  assert.ok(text.includes('\r\nCALSCALE:GREGORIAN\r\n'));
  assert.ok(text.includes('\r\nMETHOD:PUBLISH\r\n'));
  assert.ok(!/[^\r]\n/.test(text), '出现了未配对的 LF，行尾必须是 CRLF');
});

test('buildIcs：全文件每个物理行 ≤75 字节（含长备注导致的折行）', () => {
  const med = { ...MED, note: '温'.repeat(80) };
  const { text } = buildIcs({ meds: [med], from: T(2026, 11, 1, 7, 0) });
  const lines = text.split('\r\n').filter(Boolean);

  assert.ok(lines.some((line) => line.startsWith(' ')), '长备注应触发折行（出现续行）');
  for (const line of lines) {
    assert.ok(byteLength(line) <= 75, `物理行超过 75 字节(${byteLength(line)}B): ${line}`);
  }
});

/* ------------------------------------------------------------------ */
/* buildIcs：每天重复 + VALARM 三次提醒节奏                             */
/* ------------------------------------------------------------------ */

test('buildIcs：单个时间 -> 1 个每天重复事件，VALARM 含 TRIGGER:PT0S + REPEAT:2 + DURATION:PT5M', () => {
  const { text, events } = buildIcs({ meds: [MED], from: T(2026, 11, 1, 7, 0) });
  assert.equal(events, 1);

  const blocks = eventBlocks(text);
  assert.equal(blocks.length, 1);
  const event = blocks[0];

  // 每天重复
  assert.ok(event.includes('RRULE:FREQ=DAILY'));
  assert.ok(!event.includes('COUNT='), 'days=0 表示无限重复，不应带 COUNT');
  // 本地时间格式 DTSTART
  assert.ok(event.includes('DTSTART:20261101T080000'));
  assert.ok(event.includes('UID:med-m1-0800@med-reminder.h5'));
  // 事件持续 5 分钟（VALARM 三次提醒的总跨度）
  assert.ok(event.includes('DURATION:PT5M'));

  // 两个 VALARM（DISPLAY + AUDIO），都配置为「0 分钟响一次 + 每 5 分钟重复 2 次 = 共 3 次」
  const alarms = alarmBlocks(event);
  assert.equal(alarms.length, 2);
  assert.ok(alarms[0].includes('ACTION:DISPLAY'));
  assert.ok(alarms[1].includes('ACTION:AUDIO'));
  for (const alarm of alarms) {
    assert.ok(alarm.includes('TRIGGER:PT0S'), 'VALARM 缺少 TRIGGER:PT0S');
    assert.ok(alarm.includes('REPEAT:2'), 'VALARM 缺少 REPEAT:2（0 分钟后再重复 2 次）');
    assert.ok(alarm.includes('DURATION:PT5M'), 'VALARM 缺少 DURATION:PT5M（重复间隔 5 分钟）');
  }
});

test('buildIcs：多个时间生成多个 VEVENT，UID 各不相同', () => {
  const med = { ...MED, times: ['08:00', '20:00'] };
  const { text, events } = buildIcs({ meds: [med], from: T(2026, 11, 1, 7, 0) });

  assert.equal(events, 2);
  const blocks = eventBlocks(text);
  assert.equal(blocks.length, 2);

  assert.ok(text.includes('UID:med-m1-0800@med-reminder.h5'));
  assert.ok(text.includes('UID:med-m1-2000@med-reminder.h5'));
  assert.ok(blocks[0].includes('DTSTART:20261101T080000'));
  assert.ok(blocks[1].includes('DTSTART:20261101T200000'));

  const uids = text.match(/^UID:.*$/gm) || [];
  assert.equal(new Set(uids).size, 2);
});

test('buildIcs：多个计划 × 多个时间的事件数正确', () => {
  const medA = { id: 'a', name: '甲药', dose: '1 片', times: ['08:00'] };
  const medB = { id: 'b', name: '乙药', dose: '2 粒', times: ['08:00', '12:30', '20:00'] };
  const { text, events } = buildIcs({ meds: [medA, medB], from: T(2026, 11, 1, 0, 0) });

  assert.equal(events, 4);
  assert.equal(eventBlocks(text).length, 4);
  for (const block of eventBlocks(text)) {
    assert.equal(alarmBlocks(block).length, 2);
    assert.ok(block.includes('TRIGGER:PT0S'));
    assert.ok(block.includes('REPEAT:2'));
    assert.ok(block.includes('DURATION:PT5M'));
  }
});

test('buildIcs：days>0 时使用 COUNT 与 DTEND', () => {
  const { text, events } = buildIcs({ meds: [MED], from: T(2026, 11, 1, 7, 0), days: 3 });

  assert.equal(events, 1);
  assert.ok(text.includes('RRULE:FREQ=DAILY;COUNT=3'));
  assert.ok(text.includes('DTEND:20261101T080100')); // DTSTART + 60 秒
  assert.ok(text.includes('DTSTART:20261101T080000'));
});

/* ------------------------------------------------------------------ */
/* buildIcs：日期起点顺延                                              */
/* ------------------------------------------------------------------ */

test('buildIcs：今天该时间已过时，从明天开始重复（避免导入即触发）', () => {
  const passed = buildIcs({ meds: [MED], from: T(2026, 11, 1, 21, 0) });
  assert.equal(passed.events, 1);
  assert.ok(passed.text.includes('DTSTART:20261102T080000'));

  // 与 from 完全相同也视为「已过」，顺延一天
  const exact = buildIcs({ meds: [MED], from: T(2026, 11, 1, 8, 0) });
  assert.ok(exact.text.includes('DTSTART:20261102T080000'));

  // 未来时间保持今天
  const future = buildIcs({ meds: [{ ...MED, times: ['20:00'] }], from: T(2026, 11, 1, 8, 0) });
  assert.ok(future.text.includes('DTSTART:20261101T200000'));
});

/* ------------------------------------------------------------------ */
/* buildIcs：过滤非法数据                                              */
/* ------------------------------------------------------------------ */

test('buildIcs：停用计划 / 非法时间 / 空列表都不产生事件，但仍输出合法日历', () => {
  const disabled = buildIcs({ meds: [{ ...MED, enabled: false }], from: T(2026, 11, 1, 7, 0) });
  assert.equal(disabled.events, 0);
  assert.equal(eventBlocks(disabled.text).length, 0);

  const invalidTime = buildIcs({ meds: [{ ...MED, times: ['25:00', 'bad'] }], from: T(2026, 11, 1, 7, 0) });
  assert.equal(invalidTime.events, 0);
  assert.equal(eventBlocks(invalidTime.text).length, 0);

  const empty = buildIcs({ meds: [], from: T(2026, 11, 1, 7, 0) });
  assert.equal(empty.events, 0);
  assert.ok(empty.text.startsWith('BEGIN:VCALENDAR'));
  assert.ok(empty.text.endsWith('END:VCALENDAR\r\n'));
});

/* ------------------------------------------------------------------ */
/* buildIcs：转义在输出中生效                                          */
/* ------------------------------------------------------------------ */

test('buildIcs：药名 / 备注中的逗号、分号、换行被正确转义', () => {
  const med = {
    id: 'esc',
    name: '维C,片;每日',
    dose: '1 片',
    note: '饭后;\n温水',
    times: ['08:00'],
    enabled: true,
  };
  const { text } = buildIcs({ meds: [med], from: T(2026, 11, 1, 7, 0) });
  // 长 DESCRIPTION 会被 75 字节折行，先还原逻辑文本再断言内容
  const logical = unfold(text);

  assert.ok(logical.includes('维C\\,片\\;每日'), '药名中的 , 与 ; 应被转义');
  assert.ok(logical.includes('饭后\\;\\n温水'), '备注中的 ; 与换行应被转义');
  assert.ok(!logical.includes('维C,片;每日'), '不应出现未转义的原始文本');
  assert.ok(!logical.includes('饭后;\n温水'));
});

test('buildIcs：日历名转义', () => {
  const { text } = buildIcs({ meds: [], from: T(2026, 11, 1, 7, 0), calendarName: '用药提醒,每日' });
  assert.ok(text.includes('X-WR-CALNAME:用药提醒\\,每日'));
});

test('buildIcs：DESCRIPTION 含计划时间与提醒节奏说明', () => {
  const { text } = buildIcs({ meds: [MED], from: T(2026, 11, 1, 7, 0) });
  const logical = unfold(text); // DESCRIPTION 较长，已被 75 字节折行
  assert.ok(logical.includes('计划时间：每天 08:00'));
  assert.ok(logical.includes('每 5 分钟一次，共 3 次'));
  assert.ok(logical.includes('用药：阿司匹林肠溶片'));
  assert.ok(logical.includes('剂量：1 片'));
});

/* ------------------------------------------------------------------ */
/* icsFileName                                                         */
/* ------------------------------------------------------------------ */

test('icsFileName：用药提醒-YYYY-MM-DD.ics', () => {
  assert.equal(icsFileName(T(2026, 11, 1, 12, 0)), '用药提醒-2026-11-01.ics');
  assert.equal(icsFileName(T(2024, 2, 29, 0, 0)), '用药提醒-2024-02-29.ics');
});
