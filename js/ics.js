/**
 * ics.js —— 把用药计划导出为手机日历 / 原生闹钟事件（纯函数，可单测）
 *
 * 为什么这一步很重要：
 *   浏览器 / H5 无法直接调用系统闹钟，但可以生成标准 iCalendar（.ics）文件。
 *   导入手机自带的「日历」后，日历会在系统层用**原生闹钟**提醒你，
 *   即使小程序完全没打开、甚至手机没网也能响 —— 这是真正意义上的
 *   「与手机闹铃结合」。
 *
 * 为了让系统闹钟也做到「每 5 分钟提醒一次，共 3 次」：
 *   VALARM 使用 TRIGGER:PT0S + REPEAT:2 + DURATION:PT5M
 *   （0 分钟响一次，之后每 5 分钟再响一次，共 3 次）
 */
import { addDays, formatDateKey, timestampOf } from './schedule.js';

/** 转义 iCalendar 文本（RFC 5545 3.3.11） */
export function escapeIcsText(text) {
  return String(text ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

/** 75 字节折行（RFC 5545 3.1），UTF-8 安全 */
export function foldIcsLine(line) {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  const out = [];
  let current = '';
  let bytes = 0;
  for (const ch of line) {
    const chBytes = encoder.encode(ch).length;
    // 折行后每行前缀是一个空格，占用 1 字节
    if (bytes + chBytes > 73) {
      out.push(current);
      current = '';
      bytes = 0;
    }
    current += ch;
    bytes += chBytes;
  }
  if (current) out.push(current);
  return out.join('\r\n ');
}

function compactLocal(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

function utcStamp(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * 生成 .ics 文本
 * @param {Object} options
 * @param {Array} options.meds 用药计划列表
 * @param {number|Date} [options.from] 首次提醒日期（默认今天）
 * @param {number} [options.days] 导出多少天的事件；0 表示每天重复（RRULE，推荐）
 * @returns {{text: string, events: number}} iCalendar 文本与实际生成的事件数
 */
export function buildIcs({ meds = [], from = new Date(), days = 0, calendarName = '用药提醒' } = {}) {
  const fromTs = from instanceof Date ? from.getTime() : Number(from) || Date.now();
  const startDateKey = formatDateKey(fromTs);
  const lines = [];

  const push = (...parts) => {
    for (const part of parts) lines.push(foldIcsLine(part));
  };

  push('BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//MedReminder H5//ZH-CN//', 'CALSCALE:GREGORIAN');
  push('METHOD:PUBLISH', `X-WR-CALNAME:${escapeIcsText(calendarName)}`, 'X-WR-TIMEZONE:Asia/Shanghai');

  const nowStamp = utcStamp();
  let count = 0;

  for (const med of meds) {
    if (!med || med.enabled === false) continue;
    for (const time of med.times || []) {
      let startTs = timestampOf(startDateKey, time);
      if (startTs == null) continue;
      // 今天该时间已过：从明天开始重复，避免导入后立刻触发一次
      if (startTs <= fromTs) {
        startTs = timestampOf(addDays(startDateKey, 1), time);
        if (startTs == null) continue;
      }
      count += 1;
      const summary = `💊 吃药：${med.name} ${med.dose}`;
      const desc = [
        `用药：${med.name}`,
        `剂量：${med.dose}`,
        med.note ? `备注：${med.note}` : '',
        `计划时间：每天 ${time}`,
        '提醒节奏：每 5 分钟一次，共 3 次；请打开「每日吃药提醒」完成用药签到。',
      ]
        .filter(Boolean)
        .join('\n');

      push('BEGIN:VEVENT');
      push(`UID:med-${med.id}-${time.replace(':', '')}@med-reminder.h5`);
      push(`DTSTAMP:${nowStamp}`);
      if (days > 0) {
        push(`DTSTART:${compactLocal(startTs)}`);
        push(`DTEND:${compactLocal(startTs + 60 * 1000)}`);
        push(`RRULE:FREQ=DAILY;COUNT=${days}`);
      } else {
        push(`DTSTART:${compactLocal(startTs)}`);
        push('DURATION:PT5M');
        push('RRULE:FREQ=DAILY');
      }
      push(`SUMMARY:${escapeIcsText(summary)}`);
      push(`DESCRIPTION:${escapeIcsText(desc)}`);
      push(`CATEGORIES:${escapeIcsText('用药提醒')}`);
      push('TRANSP:TRANSPARENT');
      push('BEGIN:VALARM');
      push('ACTION:DISPLAY');
      push(`DESCRIPTION:${escapeIcsText(`该吃药了：${med.name} ${med.dose}`)}`);
      push('TRIGGER:PT0S');
      push('REPEAT:2');
      push('DURATION:PT5M');
      push('END:VALARM');
      push('BEGIN:VALARM');
      push('ACTION:AUDIO');
      push('TRIGGER:PT0S');
      push('REPEAT:2');
      push('DURATION:PT5M');
      push('END:VALARM');
      push('END:VEVENT');
    }
  }

  push('END:VCALENDAR');
  return { text: lines.join('\r\n') + '\r\n', events: count };
}

/** 生成可下载的文件名 */
export function icsFileName(now = Date.now()) {
  return `用药提醒-${formatDateKey(now)}.ics`;
}
