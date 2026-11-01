/**
 * schedule.js —— 排程 / 剂次 / 统计 纯函数模块
 *
 * 设计要点：
 *  1. 不依赖 DOM、不依赖浏览器 API（仅 Date / Math），因此可以被
 *     页面、Service Worker、Node 单元测试共用。
 *  2. 所有时间一律使用「本地时区」的毫秒时间戳，避免跨时区/夏令时坑。
 *  3. 剂次（dose）是提醒与签到的唯一身份：medId + 计划时间戳。
 */

/** 默认提醒策略：10 秒 × 每 5 分钟 × 3 轮；关闭铃声后 10 分钟再提醒 */
export const DEFAULTS = {
  ringDurationMs: 10 * 1000, // 每次铃声时长
  roundGapMs: 5 * 60 * 1000, // 两轮之间的间隔
  maxRounds: 3, // 每轮提醒最多响几次
  snoozeMs: 10 * 60 * 1000, // 手动关闭铃声后，多久再次提醒
  catchUpMs: 30 * 60 * 1000, // 打开小程序时，多久以内到点的剂次会立即补响
  silenceOnCheckIn: false, // 签到后是否立刻掐断当前这 10 秒铃声
  sound: 'classic', // classic | siren | bell
  vibrate: true,
  notify: true,
  keepAwake: true,
  keepAliveAudio: true,
  theme: 'auto', // auto | light | dark
  shareUrl: '', // 设置页「扫码打开」用的分享地址，留空则自动取当前网址
  analytics: true, // 匿名访问上报（无界面开关：统计结果只在服务器 /stats 页面展示）
};

export const MED_COLORS = [
  '#0e9f6e',
  '#3b82f6',
  '#f59e0b',
  '#ec4899',
  '#8b5cf6',
  '#14b8a6',
  '#ef4444',
  '#6366f1',
];

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/* ------------------------------------------------------------------ */
/* 基础工具                                                           */
/* ------------------------------------------------------------------ */

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/** 时间戳 -> 'YYYY-MM-DD'（本地时区） */
export function formatDateKey(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 时间戳 -> 'HH:mm'（本地时区） */
export function formatTime(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 时间戳 -> 'HH:mm:ss' */
export function formatClock(ts) {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 时间戳 -> 'YYYY-MM-DD HH:mm' */
export function formatDateTime(ts) {
  return `${formatDateKey(ts)} ${formatTime(ts)}`;
}

/** 'YYYY-MM-DD' + 'HH:mm' -> 本地时间戳；非法返回 null */
export function timestampOf(dateKey, time) {
  if (typeof dateKey !== 'string' || typeof time !== 'string') return null;
  const dm = dateKey.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  const tm = time.match(/^(\d{1,2}):(\d{1,2})$/);
  if (!dm || !tm) return null;
  const y = Number(dm[1]);
  const mo = Number(dm[2]);
  const d = Number(dm[3]);
  const hh = Number(tm[1]);
  const mm = Number(tm[2]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59) return null;
  const date = new Date(y, mo - 1, d, hh, mm, 0, 0);
  if (date.getMonth() !== mo - 1 || date.getDate() !== d) return null; // 2026-02-30 之类
  return date.getTime();
}

/** 在 'YYYY-MM-DD' 上加减天数 */
export function addDays(dateKey, delta) {
  const [y, m, d] = dateKey.split('-').map(Number);
  const t = new Date(y, m - 1, d, 12, 0, 0, 0).getTime() + delta * 86400000;
  return formatDateKey(t);
}

/** 'HH:mm' / '8:5' / '0805' -> 'HH:mm'；非法返回 null */
export function normalizeTimeString(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const s = String(raw).trim();
  let m = s.match(/^(\d{1,2})\s*[:：.]\s*(\d{1,2})$/);
  if (!m) m = s.match(/^(\d{1,2})(\d{2})$/);
  if (m) {
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    if (hh <= 23 && mm <= 59) return `${pad2(hh)}:${pad2(mm)}`;
  }
  return null;
}

/** 毫秒 -> '1 小时 05 分' / '45 秒' / '2 分 10 秒' */
export function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} 小时 ${pad2(m)} 分`;
  if (m > 0) return `${m} 分 ${pad2(s)} 秒`;
  return `${s} 秒`;
}

/** 中文日期：'11月1日 周六' */
export function formatDayLabel(ts) {
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${WEEKDAYS[d.getDay()]}`;
}

export function weekdayOf(dateKey) {
  const [y, m, d] = dateKey.split('-').map(Number);
  return WEEKDAYS[new Date(y, m - 1, d).getDay()];
}

/* ------------------------------------------------------------------ */
/* 用药计划                                                            */
/* ------------------------------------------------------------------ */

/** 校验并规范化一个用药计划；返回 { ok, errors, med } */
export function makeMed(input = {}) {
  const name = String(input.name ?? '').trim().slice(0, 30);
  const dose = String(input.dose ?? '').trim().slice(0, 30);
  const note = String(input.note ?? '').trim().slice(0, 60);
  const rawTimes = Array.isArray(input.times) ? input.times : [];
  const times = [...new Set(rawTimes.map(normalizeTimeString).filter(Boolean))].sort();

  const errors = [];
  if (!name) errors.push('请填写药名');
  if (!dose) errors.push('请填写剂量，例如「1 片」或「5mg」');
  if (!times.length) errors.push('请至少添加一个服药时间');
  if (errors.length) return { ok: false, errors, med: null };

  const id = input.id || uid('med');
  return {
    ok: true,
    errors: [],
    med: {
      id,
      name,
      dose,
      note,
      times,
      enabled: input.enabled !== false,
      color: input.color || MED_COLORS[hashString(id) % MED_COLORS.length],
      createdAt: Number(input.createdAt) || Date.now(),
      updatedAt: Date.now(),
    },
  };
}

function hashString(str) {
  let h = 2166136261;
  for (let i = 0; i < String(str).length; i++) {
    h ^= String(str).charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/* ------------------------------------------------------------------ */
/* 剂次（dose）                                                        */
/* ------------------------------------------------------------------ */

/** 剂次唯一键：同一个「计划 + 到点时刻」只存在一个剂次 */
export function doseKey(medId, scheduledAt) {
  return `${medId}#${scheduledAt}`;
}

/**
 * 根据用药计划 + 签到记录，生成某段时间内的全部剂次。
 * @returns {Array<{key,medId,name,dose,note,color,scheduledAt,dateKey,time,status,log,reason}>}
 *   status: 'pending' | 'taken' | 'skipped'
 */
export function buildDoses({ meds = [], logs = [], now = Date.now(), daysBack = 1, daysAhead = 1 } = {}) {
  const logMap = new Map();
  for (const log of logs) {
    if (!log || !log.doseKey) continue;
    logMap.set(log.doseKey, log); // 后写入的覆盖先写入的（撤销/改签）
  }

  const todayKey = formatDateKey(now);
  const out = [];
  for (let offset = -daysBack; offset <= daysAhead; offset++) {
    const dateKey = addDays(todayKey, offset);
    for (const med of meds) {
      if (!med || med.enabled === false) continue;
      for (const time of med.times || []) {
        const scheduledAt = timestampOf(dateKey, time);
        if (scheduledAt == null) continue;
        const key = doseKey(med.id, scheduledAt);
        const log = logMap.get(key) || null;
        const status = !log ? 'pending' : log.status === 'skipped' ? 'skipped' : 'taken';
        out.push({
          key,
          medId: med.id,
          name: med.name,
          dose: med.dose,
          note: med.note || '',
          color: med.color || MED_COLORS[0],
          scheduledAt,
          dateKey,
          time,
          status,
          log,
        });
      }
    }
  }
  out.sort((a, b) => a.scheduledAt - b.scheduledAt);
  return out;
}

/** 已经到点、且在补响窗口内的待服剂次 */
export function selectDue(doses, now = Date.now(), catchUpMs = DEFAULTS.catchUpMs) {
  return doses.filter(
    (d) => d.status === 'pending' && d.scheduledAt <= now && d.scheduledAt > now - catchUpMs
  );
}

/** 已经超时很久、不再自动响铃的待服剂次（展示为「待补签」） */
export function selectOverdue(doses, now = Date.now(), catchUpMs = DEFAULTS.catchUpMs) {
  return doses.filter((d) => d.status === 'pending' && d.scheduledAt <= now - catchUpMs);
}

/** 下一次待服剂次（严格在未来；不依赖入参是否已排序） */
export function selectNext(doses, now = Date.now()) {
  const upcoming = doses
    .filter((d) => d.status === 'pending' && d.scheduledAt > now)
    .sort((a, b) => a.scheduledAt - b.scheduledAt);
  return upcoming[0] || null;
}

export function selectByDateKey(doses, dateKey) {
  return doses.filter((d) => d.dateKey === dateKey);
}

/* ------------------------------------------------------------------ */
/* 统计（复查用）                                                      */
/* ------------------------------------------------------------------ */

/**
 * 最近 N 天（含今天）的依从率统计。
 * 仅统计「已经到点」的剂次，未来的剂次不计入分母。
 */
export function adherence(doses, now = Date.now(), days = 7) {
  const todayKey = formatDateKey(now);
  const fromKey = addDays(todayKey, -(days - 1));
  const considered = doses.filter(
    (d) => d.dateKey >= fromKey && d.dateKey <= todayKey && d.scheduledAt <= now
  );
  const total = considered.length;
  const taken = considered.filter((d) => d.status === 'taken').length;
  const skipped = considered.filter((d) => d.status === 'skipped').length;
  const pending = considered.filter((d) => d.status === 'pending').length;

  const perDay = [];
  for (let i = days - 1; i >= 0; i--) {
    const dateKey = addDays(todayKey, -i);
    const dayDoses = considered.filter((d) => d.dateKey === dateKey);
    perDay.push({
      dateKey,
      total: dayDoses.length,
      taken: dayDoses.filter((d) => d.status === 'taken').length,
      pending: dayDoses.filter((d) => d.status === 'pending').length,
    });
  }

  return {
    total,
    taken,
    skipped,
    pending,
    rate: total ? Math.round((taken / total) * 100) : null,
    perDay,
  };
}

/** 某天的剂次完成情况，用于历史列表 */
export function summarizeDay(doses) {
  const taken = doses.filter((d) => d.status === 'taken').length;
  const skipped = doses.filter((d) => d.status === 'skipped').length;
  const pending = doses.filter((d) => d.status === 'pending').length;
  return { total: doses.length, taken, skipped, pending };
}
