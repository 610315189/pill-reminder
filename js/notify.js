/**
 * notify.js —— 系统通知 / 屏幕常亮 / 锁屏媒体卡片 / Service Worker 注册
 *
 * 目标：把 H5 能做到的「系统级提醒」全部用上：
 *   - 通知权限 + Service Worker 通知（点一下直接回到签到面板）
 *   - Screen Wake Lock：亮屏时不让系统睡死页面
 *   - MediaSession：响铃时在锁屏显示「该吃药了」，同时让页面保持媒体会话
 *   - Periodic Background Sync / Notification Triggers：装成 PWA 后可后台唤醒
 */

export function notificationsSupported() {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export function permissionState() {
  if (!notificationsSupported()) return 'unsupported';
  return Notification.permission;
}

export async function requestPermission() {
  if (!notificationsSupported()) return 'unsupported';
  if (Notification.permission === 'granted') return 'granted';
  try {
    return await Notification.requestPermission();
  } catch (err) {
    console.warn('[notify] 申请通知权限失败', err);
    return Notification.permission;
  }
}

let swRegistration = null;

export function getRegistration() {
  return swRegistration;
}

export async function registerServiceWorker(url = './sw.js') {
  if (!('serviceWorker' in navigator)) return null;
  try {
    const reg = await navigator.serviceWorker.register(url, { scope: './' });
    swRegistration = reg;
    await navigator.serviceWorker.ready;
    // 尝试注册后台周期同步（Chrome / 安装为 PWA 后才生效）
    try {
      if ('periodicSync' in reg) {
        await reg.periodicSync.register('dose-check', { minInterval: 15 * 60 * 1000 });
      }
    } catch (err) {
      console.info('[notify] 后台周期同步不可用', err?.message || err);
    }
    return reg;
  } catch (err) {
    console.warn('[notify] Service Worker 注册失败（需要用 http/https 打开）', err);
    return null;
  }
}

/**
 * 显示系统通知：优先走 Service Worker（可带按钮、可点开应用），
 * 再退回普通 Notification。
 */
export async function showNotification({
  title = '该吃药了',
  body = '',
  tag = 'dose-alarm',
  requireInteraction = true,
  data = {},
  actions = null,
  renotify = true,
  silent = false,
} = {}) {
  const options = {
    body,
    tag,
    renotify,
    requireInteraction,
    silent,
    data,
    icon: './icons/icon-192.png',
    badge: './icons/icon-96.png',
    vibrate: [500, 200, 500, 200, 500],
    lang: 'zh-CN',
  };
  if (actions && Array.isArray(actions)) options.actions = actions;

  const reg = swRegistration || (await navigator.serviceWorker?.getRegistration?.());
  if (reg && reg.showNotification && permissionState() === 'granted') {
    try {
      await reg.showNotification(title, options);
      return true;
    } catch (err) {
      console.warn('[notify] SW 通知失败，退回 Notification', err);
    }
  }
  if (permissionState() !== 'granted') return false;
  try {
    const n = new Notification(title, options);
    n.onclick = () => {
      window.focus();
      n.close();
    };
    return true;
  } catch (err) {
    console.warn('[notify] 通知失败', err);
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 屏幕常亮                                                            */
/* ------------------------------------------------------------------ */

export class WakeLockKeeper {
  constructor(onChange) {
    this.sentinel = null;
    this.onChange = onChange || (() => {});
    this.enabled = false;
    this._bound = () => {
      if (document.visibilityState === 'visible' && this.enabled) this.acquire();
      this.onChange(!!this.sentinel);
    };
    document.addEventListener('visibilitychange', this._bound);
  }

  get supported() {
    return typeof navigator !== 'undefined' && 'wakeLock' in navigator;
  }

  get active() {
    return !!this.sentinel && !this.sentinel.released;
  }

  async setEnabled(enabled) {
    this.enabled = !!enabled;
    if (this.enabled) return this.acquire();
    return this.release();
  }

  async acquire() {
    if (!this.supported) return false;
    try {
      this.sentinel = await navigator.wakeLock.request('screen');
      this.sentinel.addEventListener('release', () => {
        this.onChange(this.active);
      });
      this.onChange(true);
      return true;
    } catch (err) {
      console.info('[notify] 屏幕常亮不可用', err?.message || err);
      this.onChange(false);
      return false;
    }
  }

  async release() {
    if (this.sentinel) {
      try {
        await this.sentinel.release();
      } catch {
        /* ignore */
      }
      this.sentinel = null;
    }
    this.onChange(false);
  }

  dispose() {
    document.removeEventListener('visibilitychange', this._bound);
    this.release();
  }
}

/* ------------------------------------------------------------------ */
/* 锁屏媒体卡片                                                        */
/* ------------------------------------------------------------------ */

export function setupMediaSession() {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return null;
  const ms = navigator.mediaSession;
  const noop = () => {};
  for (const action of ['play', 'pause', 'stop', 'nexttrack', 'previoustrack']) {
    try {
      ms.setActionHandler(action, noop);
    } catch {
      /* 某些动作不支持 */
    }
  }
  return ms;
}

export function setNowPlaying({ title = '该吃药了', artist = '每日吃药提醒', ringing = false } = {}) {
  if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
  try {
    if (typeof MediaMetadata !== 'undefined') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title,
        artist,
        album: '用药提醒',
        artwork: [
          { src: './icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: './icons/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      });
    }
    navigator.mediaSession.playbackState = ringing ? 'playing' : 'paused';
  } catch (err) {
    console.info('[notify] MediaSession 不可用', err?.message || err);
  }
}

/* ------------------------------------------------------------------ */
/* 通知触发器（实验能力，支持时才用）                                   */
/* ------------------------------------------------------------------ */

/**
 * 让 Service Worker 尝试用 Notification Triggers 在指定时间由系统直接弹通知，
 * 页面完全关闭也能响（Chrome 实验特性，失败就静默跳过）。
 */
export async function scheduleTriggeredNotifications(items = []) {
  const reg = swRegistration || (await navigator.serviceWorker?.getRegistration?.());
  if (!reg || !reg.active) return false;
  reg.active.postMessage({ type: 'SCHEDULE_TRIGGERS', items });
  return true;
}

/** 同步「待提醒」数据给 SW，供 periodicsync 检查 */
export async function syncPendingToSW(payload) {
  const reg = swRegistration || (await navigator.serviceWorker?.getRegistration?.());
  if (!reg || !reg.active) return false;
  reg.active.postMessage({ type: 'PENDING_SNAPSHOT', payload });
  return true;
}
