/**
 * stats.js —— 客户端匿名访问上报（静默、不展示）
 *
 * 只上报「有多少匿名访问」所必需的最少信息：
 *   随机设备 ID（浏览器本地生成，非账号、不可反查）+ 事件类型（visit/ping）+ 应用版本。
 * 绝不上报药名、剂量、服药时间、签到记录等任何用药内容；也不采集 IP。
 * 客户端不显示任何统计内容——统计结果只在服务器端独立页面 /stats 查看。
 *
 * 静态托管（没有 serve.mjs）时接口 404，这里全部静默失败，不影响任何功能。
 */

const USER_KEY = 'med-reminder:anonymous-id';
const LAST_VISIT_KEY = 'med-reminder:last-visit-report';
const VERSION = '1.3.0';
const HIT_ENDPOINT = './__stats/hit';
const USER_ID_PATTERN = /^u-[A-Za-z0-9_-]{8,56}$/;

function randomHex(length) {
  const bytes = new Uint8Array(Math.ceil(length / 2));
  try {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
      cryptoObj.getRandomValues(bytes);
    } else {
      throw new Error('no crypto');
    }
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, length);
}

/** 本机的匿名设备 ID（只用于服务端去重统计） */
export function getAnonymousId() {
  try {
    const existing = localStorage.getItem(USER_KEY);
    if (existing && USER_ID_PATTERN.test(existing)) return existing;
  } catch {
    /* localStorage 不可用（隐私模式等） */
  }
  const id = `u-${randomHex(20)}`;
  try {
    localStorage.setItem(USER_KEY, id);
  } catch {
    /* 存不下也无所谓，本次会话内仍可用 */
  }
  return id;
}

function resolveSettings(settings) {
  if (typeof settings === 'function') {
    try {
      return settings();
    } catch {
      return null;
    }
  }
  return settings;
}

/** 是否允许上报（默认允许，settings.analytics === false 时关闭） */
export function usageStatsEnabled(settings) {
  const resolved = resolveSettings(settings);
  return !resolved || resolved.analytics !== false;
}

/**
 * 上报一次事件；失败静默。
 * @param {{kind?:'visit'|'ping', settings?:Object|Function}} [options]
 */
export async function reportUsage(options = {}) {
  const kind = options.kind === 'ping' ? 'ping' : 'visit';
  if (!usageStatsEnabled(options.settings)) return { ok: false, reason: 'disabled' };

  const payload = JSON.stringify({
    userId: getAnonymousId(),
    kind,
    v: VERSION,
  });

  // 首次访问用 sendBeacon：即使马上关掉页面也能送达
  if (kind === 'visit') {
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        const blob = new Blob([payload], { type: 'application/json' });
        if (navigator.sendBeacon(HIT_ENDPOINT, blob)) return { ok: true, via: 'beacon' };
      }
    } catch {
      /* 继续走 fetch */
    }
  }

  try {
    const response = await fetch(HIT_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: true,
      cache: 'no-store',
    });
    return { ok: !!response.ok, status: response.status };
  } catch {
    return { ok: false, reason: 'offline' };
  }
}

/**
 * 访问上报：同一设备 1 小时内只算一次「访问」，避免刷新页面刷次数。
 * @returns {Promise<boolean>} 是否真正发了请求
 */
export async function reportVisitIfDue(options = {}) {
  if (!usageStatsEnabled(options.settings)) return false;
  const minIntervalMs = Number(options.minIntervalMs) || 60 * 60 * 1000;
  const now = typeof options.now === 'function' ? options.now() : Date.now();
  try {
    const last = Number(localStorage.getItem(LAST_VISIT_KEY) || 0);
    if (Number.isFinite(last) && last > 0 && now - last < minIntervalMs) return false;
    localStorage.setItem(LAST_VISIT_KEY, String(now));
  } catch {
    /* 存不了就每次都上报 */
  }
  const result = await reportUsage({ kind: 'visit', settings: options.settings });
  return !!result.ok;
}

/**
 * 心跳：页面打开时每 60 秒上报一次（页面隐藏时跳过），用于统计「在线人数」。
 * @returns {() => void} 停止函数
 */
export function startPingLoop(options = {}) {
  const intervalMs = Number(options.intervalMs) || 60 * 1000;
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    try {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    } catch {
      /* ignore */
    }
    reportUsage({ kind: 'ping', settings: options.settings }).catch(() => {});
  };
  // 打开页面 5 秒后先报一次，之后按间隔心跳
  const firstTimer = setTimeout(tick, 5000);
  const timer = setInterval(tick, intervalMs);
  if (firstTimer && typeof firstTimer.unref === 'function') firstTimer.unref();
  if (timer && typeof timer.unref === 'function') timer.unref();
  return () => {
    stopped = true;
    clearTimeout(firstTimer);
    clearInterval(timer);
  };
}

export { HIT_ENDPOINT, VERSION };
