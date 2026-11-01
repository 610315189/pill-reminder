/**
 * sw.js —— Service Worker
 *
 * 职责：
 *  1. 离线缓存（断网也能打开小程序、看到今天的用药计划）
 *  2. 系统通知点击处理：回到小程序并直接弹签到面板
 *  3. 后台周期同步（Periodic Background Sync，Chrome / 安装为 PWA 后生效）：
 *     即使页面被系统回收，也检查一次「有没有到点没签到的药」并弹通知
 *  4. Notification Triggers（实验特性）：让系统在指定时刻直接弹通知
 */
const CACHE_NAME = 'med-reminder-v4';

const ASSETS = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/schedule.js',
  './js/reminder.js',
  './js/audio.js',
  './js/store.js',
  './js/notify.js',
  './js/ics.js',
  './js/qrcode.js',
  './js/stats.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/icon-96.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        await cache.addAll(ASSETS);
      } catch (err) {
        // 某个资源 404 不应该让整个 SW 装不上
        console.warn('[sw] 预缓存部分失败，逐个缓存', err);
        await Promise.all(
          ASSETS.map((url) => cache.add(url).catch(() => null))
        );
      }
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // 统计接口 / 局域网发现接口必须直接走网络，不能被缓存
  if (url.pathname.includes('/__stats') || url.pathname.endsWith('/__lan.json')) return;

  // 页面导航：网络优先，失败时回退离线首页
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          const cache = await caches.open(CACHE_NAME);
          cache.put('./index.html', fresh.clone());
          return fresh;
        } catch {
          const cache = await caches.open(CACHE_NAME);
          return (
            (await cache.match('./index.html')) ||
            (await cache.match('./')) ||
            new Response('离线了，请重新联网打开一次。', {
              status: 503,
              headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            })
          );
        }
      })()
    );
    return;
  }

  // 静态资源：缓存优先，后台更新
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) {
        fetch(request)
          .then((response) => {
            if (response && response.ok) cache.put(request, response.clone());
          })
          .catch(() => {});
        return cached;
      }
      try {
        const response = await fetch(request);
        if (response && response.ok) cache.put(request, response.clone());
        return response;
      } catch {
        return new Response('', { status: 504 });
      }
    })()
  );
});

/* ------------------------------------------------------------------ */
/* 页面消息                                                            */
/* ------------------------------------------------------------------ */

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }
  if (data.type === 'PENDING_SNAPSHOT') {
    event.waitUntil(handlePendingSnapshot(data.payload));
    return;
  }
  if (data.type === 'SCHEDULE_TRIGGERS') {
    event.waitUntil(scheduleTriggers(data.items || []));
    return;
  }
});

async function handlePendingSnapshot(payload) {
  if (!payload || !Array.isArray(payload.meds)) return;
  try {
    const cache = await caches.open(CACHE_NAME + '-data');
    await cache.put(
      new Request('/__med-reminder/pending.json'),
      new Response(JSON.stringify(payload), { headers: { 'Content-Type': 'application/json' } })
    );
  } catch {
    /* ignore */
  }
}

/** 让系统在指定时间直接弹通知（Notification Triggers，仅部分 Chrome） */
async function scheduleTriggers(items) {
  if (typeof self.TimestampTrigger === 'undefined') return false;
  for (const item of items) {
    try {
      const trigger = new self.TimestampTrigger(Number(item.timestamp));
      if (trigger.timestamp <= Date.now()) continue;
      await self.registration.showNotification(item.title || '💊 该吃药了', {
        body: item.body || '请打开小程序完成用药签到',
        tag: item.tag || 'dose-trigger',
        showTrigger: trigger,
        data: { doseKeys: item.doseKeys || [] },
        requireInteraction: true,
        icon: './icons/icon-192.png',
        badge: './icons/icon-96.png',
      });
    } catch (err) {
      console.info('[sw] Notification Trigger 不可用', err?.message || err);
      return false;
    }
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* 通知点击                                                            */
/* ------------------------------------------------------------------ */

self.addEventListener('notificationclick', (event) => {
  const notification = event.notification;
  const data = notification.data || {};
  const action = event.action || 'open';
  notification.close();

  event.waitUntil(
    (async () => {
      const targetUrl = new URL('./index.html', self.registration.scope).href;
      const allClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      let client = allClients.find((item) => item.focused) || allClients[0];

      const sendAction = (target) =>
        target.postMessage({
          type: 'SW_ACTION',
          action: action === 'checkin' ? 'checkin' : action === 'mute' ? 'mute' : 'open',
          doseKeys: data.doseKeys || [],
          fromNotification: true,
        });

      if (client) {
        try {
          await client.focus();
        } catch {
          /* ignore */
        }
        sendAction(client);
        return;
      }
      client = await self.clients.openWindow(targetUrl + '?from=notification');
      if (client) {
        // 新窗口加载完成后需要再发一次消息
        setTimeout(() => sendAction(client), 1500);
      }
    })()
  );
});

self.addEventListener('notificationclose', () => {
  /* 用户划掉通知：不额外处理，页面重新打开时会显示待签到 */
});

/* ------------------------------------------------------------------ */
/* 后台周期同步：检查到点未签到的药                                     */
/* ------------------------------------------------------------------ */

self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'dose-check') {
    event.waitUntil(checkDueDoses());
  }
});

self.addEventListener('sync', (event) => {
  if (event.tag === 'dose-check') event.waitUntil(checkDueDoses());
});

async function checkDueDoses() {
  const data = await readPendingPayload();
  if (!data || !Array.isArray(data.meds)) return;
  const now = Date.now();
  const due = computeDue(data.meds, data.logs, now);
  if (!due.length) return;
  await self.registration.showNotification('💊 该吃药了', {
    body: due
      .slice(0, 3)
      .map((dose) => `${dose.time} ${dose.name} ${dose.dose}`)
      .join('\n'),
    tag: 'dose-alarm',
    renotify: true,
    requireInteraction: true,
    data: { doseKeys: due.map((dose) => dose.key) },
    icon: './icons/icon-192.png',
    badge: './icons/icon-96.png',
    vibrate: [500, 200, 500, 200, 500],
    actions: [
      { action: 'checkin', title: '✅ 已服药签到' },
      { action: 'mute', title: '🔕 关闭铃声' },
    ],
  });
}

async function readPendingPayload() {
  try {
    const cache = await caches.open(CACHE_NAME + '-data');
    const response = await cache.match(new Request('/__med-reminder/pending.json'));
    if (!response) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/** 与 js/schedule.js 的 buildDoses 等价的精简版（SW 里不引模块，保持兼容） */
function computeDue(meds, logs, now) {
  const takenKeys = new Set();
  for (const log of Array.isArray(logs) ? logs : []) {
    if (log && log.doseKey) takenKeys.add(log.doseKey);
  }
  const out = [];
  const catchUpMs = 30 * 60 * 1000;
  const pad = (n) => String(n).padStart(2, '0');
  const current = new Date(now);
  const days = [0, -1];
  for (const offset of days) {
    const day = new Date(current.getFullYear(), current.getMonth(), current.getDate() + offset);
    const dateKey = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
    for (const med of meds) {
      if (!med || med.enabled === false) continue;
      for (const time of med.times || []) {
        const [hh, mm] = String(time).split(':').map(Number);
        if (!Number.isFinite(hh) || !Number.isFinite(mm)) continue;
        const scheduledAt = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hh, mm, 0, 0).getTime();
        const key = `${med.id}#${scheduledAt}`;
        if (takenKeys.has(key)) continue;
        if (scheduledAt <= now && scheduledAt > now - catchUpMs) {
          out.push({ key, name: med.name, dose: med.dose, time: `${pad(hh)}:${pad(mm)}`, scheduledAt });
        }
      }
    }
  }
  return out;
}
