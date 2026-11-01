/**
 * app.js —— 页面控制器（视图 + 交互 + 接线）
 *
 * 核心闭环：
 *   用药计划 -> 排程剂次 -> 提醒引擎（10 秒 × 3 轮，每 5 分钟）-> 签到面板 -> 签到记录 -> 复查
 */
import {
  DEFAULTS,
  adherence,
  addDays,
  buildDoses,
  formatClock,
  formatDateKey,
  formatDateTime,
  formatDayLabel,
  formatDuration,
  formatTime,
  makeMed,
  summarizeDay,
  timestampOf,
  uid,
  weekdayOf,
} from './schedule.js';
import { ReminderEngine } from './reminder.js';
import { AlarmSound } from './audio.js';
import * as store from './store.js';
import * as notify from './notify.js';
import { buildIcs, icsFileName } from './ics.js';
import { encodeText, toSvgString, toSvgDataUrl } from './qrcode.js';
import { reportVisitIfDue, startPingLoop } from './stats.js';

/* ------------------------------------------------------------------ */
/* 状态                                                               */
/* ------------------------------------------------------------------ */

const state = {
  meds: [],
  logs: [],
  settings: { ...DEFAULTS },
  alarms: {},
  episodes: [],
  doses: [],
  tab: 'today',
  filter: 'all',
  alertSnap: null,
  soundUnlocked: false,
  wakeActive: false,
  installPrompt: null,
  audio: null,
  engine: null,
  wakeLock: null,
  worker: null,
  confirmAction: null,
  editingMedId: null,
  toastTimer: null,
  vibrateTimer: null,
  pendingForce: [],
  lanCandidates: [],
  shareMatrix: null,
};

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (m) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[m]));
}

/* ------------------------------------------------------------------ */
/* 启动                                                               */
/* ------------------------------------------------------------------ */

boot();

async function boot() {
  const params = new URLSearchParams(location.search);
  await loadState(params);
  applyTheme();
  setupAudio();
  setupEngine();
  bindEvents();
  refreshDoses();
  renderAll();
  startHeartbeat();
  setupPWA();
  restoreSnoozes();
  loadLanCandidates();
  initUsageStats();

  if (params.get('from') === 'qr') {
    setTimeout(() => toast('👋 已通过分享二维码打开，欢迎使用「每日吃药提醒」'), 700);
  }

  if (params.get('seed') === 'demo' || (params.get('seed') === '1' && !state.meds.length)) {
    await seedDemo();
    refreshDoses();
    renderAll();
    if (params.has('seed')) history.replaceState(null, '', stripParam('seed'));
  }
  if (params.get('ring') === '1') {
    setTimeout(() => testRing(), 800);
  }
  if (params.get('tab')) setTab(params.get('tab'));
}

function stripParam(name) {
  const url = new URL(location.href);
  url.searchParams.delete(name);
  return url.pathname + (url.search ? url.search : '') + url.hash;
}

async function loadState(params) {
  const saved = await store.loadAll();
  state.meds = saved.meds;
  state.logs = saved.logs;
  state.settings = { ...DEFAULTS, ...(saved.settings || {}) };
  state.alarms = saved.alarms || {};
  state.episodes = saved.episodes || [];
  pruneAlarms();
  if (params.get('tab')) state.tab = params.get('tab');
}

function pruneAlarms() {
  const cutoff = Date.now() - 3 * 86400000;
  for (const [key, meta] of Object.entries(state.alarms)) {
    if (!meta || (meta.startedAt && meta.startedAt < cutoff) || (meta.endedAt && meta.endedAt < cutoff)) {
      delete state.alarms[key];
    }
  }
}

/* ------------------------------------------------------------------ */
/* 音频 / 引擎                                                        */
/* ------------------------------------------------------------------ */

function setupAudio() {
  state.audio = new AlarmSound({
    kind: state.settings.sound,
    keepAlive: state.settings.keepAliveAudio,
  });
}

function setupEngine() {
  state.engine = new ReminderEngine({
    settings: state.settings,
    alarmedKeys: Object.keys(state.alarms),
    transport: {
      ring: (durationMs, meta) => {
        state.audio.setKind(state.settings.sound);
        state.audio.ring({ durationMs, kind: state.settings.sound });
        startVibrateLoop();
        notify.setNowPlaying({ ringing: true, title: '该吃药了', artist: '请打开小程序完成用药签到' });
        if (state.settings.keepAwake) state.wakeLock?.setEnabled(true);
        const snap = state.engine.snapshot();
        if (snap.doses.length) {
          for (const dose of snap.doses) {
            state.alarms[dose.key] = {
              startedAt: snap.startedAt,
              round: snap.round,
              status: 'active',
            };
          }
          persist();
        }
      },
      stopRing: () => {
        state.audio.stop();
        stopVibrateLoop();
        notify.setNowPlaying({ ringing: false });
        if (state.settings.keepAwake) state.wakeLock?.setEnabled(true);
      },
      vibrate: (pattern) => {
        if (!state.settings.vibrate) return;
        try {
          navigator.vibrate?.(pattern);
        } catch {
          /* ignore */
        }
      },
      notify: (payload) => fireNotification(payload),
      present: (snap) => renderAlert(snap),
    },
    onPresent: (snap) => {
      state.alertSnap = snap;
      updateAlertCountdown(snap);
    },
    onEpisodeEnd: (ep) => {
      setTimeout(() => handleEpisodeEnd(ep), 0);
    },
  });
}

function handleEpisodeEnd(ep) {
  for (const key of ep.doseKeys) {
    if (ep.resolved.has(key)) {
      delete state.alarms[key];
    } else {
      state.alarms[key] = {
        ...(state.alarms[key] || {}),
        rounds: ep.roundsFired,
        endedAt: ep.endedAt,
        status: ep.status,
      };
    }
  }
  state.episodes = [
    ...state.episodes,
    {
      id: ep.id,
      doseKeys: ep.doseKeys,
      rounds: ep.roundsFired,
      status: ep.status,
      startedAt: ep.startedAt,
      endedAt: ep.endedAt,
      mutedAt: ep.mutedAt,
    },
  ].slice(-200);
  persist();
  refreshDoses();
  renderAll();
}

async function persist() {
  try {
    await store.saveAll(state);
  } catch (err) {
    console.warn('[app] 保存失败', err);
  }
}

/** 签到记录只保留最近 3000 条，避免长期使用后无限膨胀 */
function trimLogs() {
  const MAX_LOGS = 3000;
  if (state.logs.length > MAX_LOGS) state.logs = state.logs.slice(-MAX_LOGS);
}

function fireNotification(payload) {
  if (!state.settings.notify) return;
  if (notify.permissionState() !== 'granted') return;
  notify
    .showNotification({
      title: payload.title || '💊 该吃药了',
      body: payload.body || '请打开小程序完成用药签到',
      tag: payload.tag || 'dose-alarm',
      requireInteraction: true,
      data: { doseKeys: payload.doseKeys || [], episodeId: payload.episodeId || '' },
      actions: [
        { action: 'checkin', title: '✅ 已服药签到' },
        { action: 'mute', title: '🔕 关闭铃声' },
      ],
    })
    .catch((err) => console.warn('[app] 通知失败', err));
}

/* ------------------------------------------------------------------ */
/* 心跳                                                               */
/* ------------------------------------------------------------------ */

function startHeartbeat() {
  setInterval(() => {
    state.engine?.tick();
    tickUI();
  }, 1000);

  try {
    const src = `let t=null;onmessage=(e)=>{if(e.data==='start'){clearInterval(t);t=setInterval(()=>postMessage(0),1000);}else{clearInterval(t);t=null;}};`;
    const worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    worker.onmessage = () => {
      state.engine?.tick();
      tickUI();
    };
    worker.postMessage('start');
    state.worker = worker;
  } catch (err) {
    console.info('[app] Worker 心跳不可用，使用主线程定时器', err?.message || err);
  }

  setInterval(() => refreshDoses(), 30000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshDoses();
      state.engine?.tick();
      tickUI();
    }
  });
  window.addEventListener('focus', () => {
    refreshDoses();
    state.engine?.tick();
  });
}

function refreshDoses() {
  const now = Date.now();
  state.doses = buildDoses({
    meds: state.meds,
    logs: state.logs,
    now,
    daysBack: 2,
    daysAhead: 1,
  });
  state.engine?.update(state.doses);
}

/* ------------------------------------------------------------------ */
/* 提醒面板 / 悬浮条                                                  */
/* ------------------------------------------------------------------ */

function renderAlert(snap) {
  state.alertSnap = snap;
  const overlay = $('#alarmOverlay');
  const bar = $('#snoozeBar');
  const pill = $('#soundPill');

  if (!snap.visible) {
    overlay.classList.add('hidden');
    $('#alarmSheet').innerHTML = '';
  } else if (snap.ringing) {
    overlay.classList.remove('hidden');
    overlay.dataset.phase = 'ringing';
    $('#alarmSheet').innerHTML = alertSheetHtml(snap);
  } else {
    overlay.classList.add('hidden');
    $('#alarmSheet').innerHTML = '';
  }

  const showBar = snap.visible && !snap.ringing;
  bar.classList.toggle('hidden', !showBar);
  if (showBar) bar.innerHTML = snoozeBarHtml(snap);

  const pulse = snap.ringing || (state.audio && state.audio.isPlaying());
  pill.classList.toggle('hidden', !pulse || snap.ringing);

  updateAlertCountdown(snap);
}

function alertSheetHtml(snap) {
  const doses = snap.doses || [];
  const single = doses.length === 1;
  const first = doses[0];
  const planTime = first ? formatTime(first.scheduledAt) : '';
  const doseList = doses
    .map(
      (dose) => `
      <div class="alarm-dose">
        <div class="alarm-dose-main">
          <div class="alarm-dose-name">${esc(dose.name)}</div>
          <div class="alarm-dose-sub">${esc(dose.dose)}</div>
        </div>
        ${
          single
            ? ''
            : `<button class="btn-mini btn-mini-primary" data-action="checkin-dose" data-key="${esc(dose.key)}">签到</button>`
        }
      </div>`
    )
    .join('');

  return `
    <div class="alarm-badge">第 ${snap.round}/${snap.maxRounds} 次铃声</div>
    <div class="alarm-icon" aria-hidden="true">🔔</div>
    <h2 id="alarmTitle">该吃药了</h2>
    <p class="alarm-plan">计划 ${planTime} · 共 ${doses.length} 种药</p>
    <div class="alarm-dose-list">${doseList}</div>
    <div class="alarm-count">本次铃声剩 <b data-ring-left>${Math.ceil(snap.ringRemainingMs / 1000)}</b> 秒</div>
    <div class="alarm-actions">
      ${
        single
          ? `<button class="btn-checkin" data-action="checkin-dose" data-key="${esc(first.key)}">✅ 已完成用药签到</button>`
          : `<button class="btn-checkin" data-action="checkin-all">✅ 全部完成签到</button>`
      }
      <button class="btn-mute" data-action="mute">🔕 关闭铃声 · 10 分钟后再提醒</button>
      <button class="btn-link" data-action="skip-all">今天这次不吃了（记为跳过）</button>
    </div>
  `;
}

function snoozeBarHtml(snap) {
  const leftMs = snap.phase === 'snooze' ? snap.snoozeRemainingMs : Math.max(0, (snap.doses[0]?.scheduledAt || 0) - Date.now());
  const label =
    snap.phase === 'snooze'
      ? `铃声已关闭 · ${formatDuration(snap.snoozeRemainingMs)} 后再次提醒`
      : `提醒进行中（第 ${snap.round}/${snap.maxRounds} 次已响）· ${formatDuration(leftMs)} 后再响铃`;
  const names = (snap.doses || []).map((d) => `${esc(d.name)} ${esc(d.dose)}`).join('、');
  return `
    <div class="snooze-bar-text">${label}<span>${names}</span></div>
    <div class="snooze-bar-actions">
      <button class="btn-mini btn-mini-primary" data-action="checkin-all">立即签到</button>
      <button class="btn-mini" data-action="mute">关闭铃声</button>
    </div>
  `;
}

function updateAlertCountdown(snap) {
  if (!snap) return;
  const left = $('[data-ring-left]');
  if (left && snap.ringing) {
    left.textContent = String(Math.max(1, Math.ceil(snap.ringRemainingMs / 1000)));
  }
  const bar = $('#snoozeBar');
  if (!bar.classList.contains('hidden')) {
    const text = bar.querySelector('.snooze-bar-text');
    if (text && snap.visible) {
      const label =
        snap.phase === 'snooze'
          ? `铃声已关闭 · ${formatDuration(snap.snoozeRemainingMs)} 后再次提醒`
          : `提醒进行中（第 ${snap.round}/${snap.maxRounds} 次已响）· 5 分钟间隔`;
      const names = (snap.doses || []).map((d) => `${esc(d.name)} ${esc(d.dose)}`).join('、');
      text.innerHTML = `${label}<span>${names}</span>`;
    }
  }
}

/* ------------------------------------------------------------------ */
/* 签到 / 跳过 / 静音                                                 */
/* ------------------------------------------------------------------ */

async function checkInDose(key, options = {}) {
  const dose = findDose(key);
  if (!dose) return;
  const now = Date.now();
  const episode = state.engine?.episode;
  const log = {
    id: uid('log'),
    doseKey: key,
    medId: dose.medId,
    medName: dose.name,
    dose: dose.dose,
    scheduledAt: dose.scheduledAt,
    status: 'taken',
    at: now,
    late: now - dose.scheduledAt > 5 * 60 * 1000,
    note: options.note || '',
    source: options.source || 'app',
    remindRounds: episode ? episode.roundsFired : 0,
    muted: episode ? !!episode.mutedAt : false,
  };
  state.logs.push(log);
  trimLogs();
  delete state.alarms[key];
  state.engine?.resolve(key);
  await persist();
  refreshDoses();
  renderAll();
  toast(`✅ ${dose.name} 已签到 · ${formatTime(now)}`);
}

async function skipDose(key, options = {}) {
  const dose = findDose(key);
  if (!dose) return;
  const now = Date.now();
  state.logs.push({
    id: uid('log'),
    doseKey: key,
    medId: dose.medId,
    medName: dose.name,
    dose: dose.dose,
    scheduledAt: dose.scheduledAt,
    status: 'skipped',
    at: now,
    note: options.note || '未服用',
    source: options.source || 'app',
    remindRounds: state.engine?.episode?.roundsFired || 0,
  });
  trimLogs();
  delete state.alarms[key];
  state.engine?.resolve(key);
  state.engine?.silence();
  await persist();
  refreshDoses();
  renderAll();
  toast(`已记录：${dose.name} 本次跳过`);
}

async function checkInAll(keys) {
  const list = keys && keys.length ? keys : state.alertSnap?.doses?.map((d) => d.key) || [];
  for (const key of list) {
    await checkInDose(key, { source: 'alert-all' });
  }
}

async function undoCheckIn(key) {
  const dose = findDose(key);
  state.logs = state.logs.filter((log) => log.doseKey !== key);
  if (dose) state.alarms[key] = { startedAt: Date.now(), status: 'suppressed' };
  state.engine?.suppress(key);
  await persist();
  refreshDoses();
  renderAll();
  toast('已撤销签到');
}

function findDose(key) {
  return (
    state.doses.find((dose) => dose.key === key) ||
    (state.alertSnap?.doses || []).find((dose) => dose.key === key) ||
    null
  );
}

async function muteAlarm() {
  const until = state.engine?.mute();
  const snap = state.engine?.snapshot();
  for (const dose of snap?.doses || []) {
    state.alarms[dose.key] = { ...(state.alarms[dose.key] || {}), snoozeUntil: until, status: 'snoozed' };
  }
  await persist();
  renderAlert(state.engine.snapshot());
  setNowPlayingSafe(false);
  toast(`🔕 铃声已关闭 · ${formatDuration(Number(state.settings.snoozeMs))}后再次提醒`);
}

function setNowPlayingSafe(ringing) {
  try {
    notify.setNowPlaying({ ringing });
  } catch {
    /* ignore */
  }
}

/** 页面刷新后恢复「关闭铃声 -> 10 分钟后再提醒」的节奏 */
function restoreSnoozes() {
  const now = Date.now();
  for (const [key, meta] of Object.entries(state.alarms)) {
    if (!meta || !meta.snoozeUntil || meta.snoozeUntil < now - 15 * 60 * 1000) continue;
    if (!state.doses.some((dose) => dose.key === key && dose.status === 'pending')) continue;
    state.pendingForce.push({ key, at: Math.max(now + 500, meta.snoozeUntil) });
  }
  if (!state.pendingForce.length) return;
  const timer = setInterval(tick, 2000);
  tick();

  function tick() {
    if (!state.pendingForce.length) {
      clearInterval(timer);
      return;
    }
    const current = Date.now();
    const ready = state.pendingForce.filter((item) => item.at <= current);
    if (!ready.length) return;
    state.pendingForce = state.pendingForce.filter((item) => item.at > current);
    const keys = ready.map((item) => item.key).filter((key) => state.doses.some((d) => d.key === key && d.status === 'pending'));
    if (keys.length) state.engine?.forceAlert(keys);
    if (!state.pendingForce.length) clearInterval(timer);
  }
}

/* ------------------------------------------------------------------ */
/* 震动 / 试听                                                        */
/* ------------------------------------------------------------------ */

function startVibrateLoop() {
  if (!state.settings.vibrate) return;
  stopVibrateLoop();
  const pattern = [500, 200, 500, 200, 500];
  const run = () => {
    try {
      navigator.vibrate?.(pattern);
    } catch {
      /* ignore */
    }
  };
  run();
  state.vibrateTimer = setInterval(run, 2600);
}

function stopVibrateLoop() {
  if (state.vibrateTimer) {
    clearInterval(state.vibrateTimer);
    state.vibrateTimer = null;
  }
  try {
    navigator.vibrate?.(0);
  } catch {
    /* ignore */
  }
}

async function testRing(durationMs) {
  const wasLocked = !state.soundUnlocked;
  const ok = await state.audio.unlock();
  state.soundUnlocked = state.soundUnlocked || ok;
  const ms = Number(durationMs) || Number(state.settings.ringDurationMs) || 10000;
  await state.audio.ring({ durationMs: ms, kind: state.settings.sound });
  startVibrateLoop();
  tickUI();
  toast(`🔔 试听 ${Math.round(ms / 1000)} 秒铃声${ok ? '' : '（若没声音请先点击页面任意处）'}`);
  if (wasLocked) renderAll();
  setTimeout(() => tickUI(), ms + 200);
}

/* ------------------------------------------------------------------ */
/* 渲染：头部 / 标签栏                                                 */
/* ------------------------------------------------------------------ */

const TABS = [
  { id: 'today', icon: '💊', label: '今日' },
  { id: 'meds', icon: '📋', label: '用药计划' },
  { id: 'history', icon: '📈', label: '复查' },
  { id: 'settings', icon: '⚙️', label: '设置' },
];

function renderAll() {
  renderTabbar();
  if (state.tab === 'today') renderToday();
  if (state.tab === 'meds') renderMeds();
  if (state.tab === 'history') renderHistory();
  if (state.tab === 'settings') renderSettings();
  renderTabbar();
  tickUI();
}

function setTab(tabId) {
  if (!TABS.some((tab) => tab.id === tabId)) return;
  state.tab = tabId;
  for (const screen of $$('.screen')) {
    screen.classList.toggle('hidden', screen.dataset.screen !== tabId);
  }
  renderAll();
  const main = $('#main');
  if (main) main.scrollTop = 0;
  window.scrollTo({ top: 0, behavior: 'instant' in window ? 'instant' : 'auto' });
}

function renderTabbar() {
  const bar = $('#tabbar');
  bar.innerHTML = TABS.map(
    (tab) => `
      <button class="tab ${state.tab === tab.id ? 'active' : ''}" data-tab="${tab.id}">
        <span class="tab-icon">${tab.icon}</span>
        <span class="tab-label">${tab.label}</span>
      </button>`
  ).join('');
}

/* ------------------------------------------------------------------ */
/* 渲染：今日                                                         */
/* ------------------------------------------------------------------ */

function renderToday() {
  const now = Date.now();
  const todayKey = formatDateKey(now);
  const today = state.doses.filter((dose) => dose.dateKey === todayKey);
  const next = state.doses.find((dose) => dose.status === 'pending' && dose.scheduledAt > now) || null;
  const overdue = state.doses.filter(
    (dose) =>
      dose.status === 'pending' &&
      dose.scheduledAt <= now &&
      dose.scheduledAt <= now - Number(state.settings.catchUpMs)
  );
  const taken = today.filter((dose) => dose.status === 'taken').length;
  const nextDoseText = next
    ? `还有 ${formatDuration(next.scheduledAt - now)}`
    : state.meds.length
      ? '今天的药都安排好了'
      : '还没有用药计划';

  const engineState = describeEngineState();

  const screen = $('#screen-today');
  screen.innerHTML = `
    <div class="hero">
      <div class="hero-head">
        <div>
          <div class="hero-date">${formatDayLabel(now)}</div>
          <div class="hero-sub">${state.meds.length ? `共 ${state.meds.length} 种药 · 今日 ${today.length} 次` : '先把每天要吃的药录进来'}</div>
        </div>
        <span class="engine-pill ${engineState.level}" title="${esc(engineState.hint)}">
          <i class="dot"></i>${engineState.text}
        </span>
      </div>

      <div class="next-card">
        <div class="next-label">下次用药</div>
        ${
          next
            ? `<div class="next-time">${formatTime(next.scheduledAt)}</div>
               <div class="next-med">${esc(next.name)} · ${esc(next.dose)}</div>
               <div class="next-count" id="nextCountdown">${nextDoseText}</div>`
            : `<div class="next-time next-empty">${state.meds.length ? '--:--' : '＋'}</div>
               <div class="next-med">${state.meds.length ? '今天没有更多用药了' : '点击下方按钮添加用药计划'}</div>
               <div class="next-count">${state.meds.length ? '记得按时签到' : '药名 · 剂量 · 每天几点吃'}</div>`
        }
      </div>

      <div class="today-actions">
        <button class="btn btn-primary" data-action="test-ring">🔔 试听铃声</button>
        <button class="btn btn-ghost" data-action="open-add">＋ 添加用药</button>
      </div>
      ${progressHtml(today, taken)}
    </div>

    ${setupCardHtml()}
    ${overdue.length ? overdueCardHtml(overdue) : ''}

    <div class="section">
      <div class="section-head">
        <h2 class="section-title">今日用药</h2>
        <span class="section-extra">已签到 ${taken}/${today.length}</span>
      </div>
      ${
        today.length
          ? `<div class="dose-list">${today.map((dose) => doseItemHtml(dose, now)).join('')}</div>`
          : emptyStateHtml()
      }
    </div>

    <div class="section tips">
      <div class="section-head"><h2 class="section-title">提醒规则</h2></div>
      <ul class="tips-list">
        <li>到点响铃 <b>${Math.round(Number(state.settings.ringDurationMs) / 1000)} 秒</b>，每 <b>${Math.round(Number(state.settings.roundGapMs) / 60000)} 分钟</b>再响，共 <b>${state.settings.maxRounds} 次</b>。</li>
        <li>响铃时弹出签到面板；点「关闭铃声」后 <b>${Math.round(Number(state.settings.snoozeMs) / 60000)} 分钟</b>未签到会再响一轮。</li>
        <li>签到即结束提醒；三轮都没签到的药会留在「待补签」。</li>
      </ul>
    </div>
  `;
  tickUI();
}

function progressHtml(today, taken) {
  const total = today.length;
  const pct = total ? Math.round((taken / total) * 100) : 0;
  return `
    <div class="progress">
      <div class="progress-bar"><span style="width:${pct}%"></span></div>
      <div class="progress-label">今日完成 ${pct}%</div>
    </div>`;
}

function describeEngineState() {
  const parts = [];
  if (!state.soundUnlocked) parts.push('声音未启用');
  if (state.settings.notify && notify.permissionState() !== 'granted') parts.push('通知未授权');
  if (parts.length) {
    return { level: 'warn', text: '待启用', hint: `${parts.join(' / ')}：点击页面任意处或设置里一键开启` };
  }
  return { level: 'ok', text: '提醒运行中', hint: '页面在前台或后台运行时，会按计划响铃' };
}

function setupCardHtml() {
  const items = [];
  items.push({
    ok: state.soundUnlocked,
    title: '提醒声音',
    desc: state.soundUnlocked ? '已启用，铃声可正常播放' : '浏览器要求先点一下页面才能出声',
  });
  const perm = notify.permissionState();
  items.push({
    ok: perm === 'granted',
    title: '系统通知',
    desc:
      perm === 'granted'
        ? '已授权，锁屏 / 切后台也会提醒'
        : perm === 'denied'
          ? '已被拒绝，请到浏览器设置里重新允许'
          : '未授权，切到后台就只能靠铃声',
  });
  items.push({
    ok: state.wakeActive,
    title: '屏幕常亮',
    desc: state.wakeActive ? '亮屏时不会自动锁屏' : '不可用或未启用（部分浏览器不支持）',
  });
  if (items.every((item) => item.ok)) return '';
  return `
    <div class="setup-card">
      <div class="setup-head">
        <b>开启完整提醒</b>
        <button class="btn-mini btn-mini-primary" data-action="enable-all">一键开启</button>
      </div>
      ${items
        .map(
          (item) => `
        <div class="setup-item ${item.ok ? 'ok' : ''}">
          <span class="setup-mark">${item.ok ? '✓' : '!'}</span>
          <div><b>${item.title}</b><p>${item.desc}</p></div>
        </div>`
        )
        .join('')}
    </div>`;
}

function overdueCardHtml(overdue) {
  return `
    <div class="warn-card">
      <div class="warn-head">⏰ 有 ${overdue.length} 次用药还没签到</div>
      <div class="warn-body">${overdue
        .slice(0, 4)
        .map(
          (dose) => `
        <div class="warn-row">
          <span>${formatTime(dose.scheduledAt)} · ${esc(dose.name)} ${esc(dose.dose)}</span>
          <button class="btn-mini" data-action="checkin-dose" data-key="${esc(dose.key)}">补签</button>
        </div>`
        )
        .join('')}</div>
    </div>`;
}

function doseItemHtml(dose, now) {
  const pending = dose.status === 'pending';
  const isPast = dose.scheduledAt <= now;
  const late = isPast && now - dose.scheduledAt > 5 * 60 * 1000;
  let chip;
  let action;
  if (dose.status === 'taken') {
    chip = `<span class="chip chip-ok">已签到 ${formatTime(dose.log?.at || dose.scheduledAt)}</span>`;
    action = `<button class="btn-mini" data-action="undo-checkin" data-key="${esc(dose.key)}">撤销</button>`;
  } else if (dose.status === 'skipped') {
    chip = `<span class="chip chip-skip">已跳过</span>`;
    action = `<button class="btn-mini" data-action="undo-checkin" data-key="${esc(dose.key)}">撤销</button>`;
  } else if (isPast) {
    chip = `<span class="chip chip-warn">待签到</span>`;
    action = `<button class="btn-mini btn-mini-primary" data-action="checkin-dose" data-key="${esc(dose.key)}">${late ? '补签' : '签到'}</button>`;
  } else {
    chip = `<span class="chip chip-idle">待服用</span>`;
    action = `<button class="btn-mini" data-action="checkin-dose" data-key="${esc(dose.key)}">提前签到</button>`;
  }
  const rounds = dose.log?.remindRounds ? ` · 响铃${dose.log.remindRounds}轮后签到` : '';
  return `
    <div class="dose-item ${pending ? 'is-pending' : ''} ${dose.status}" style="--med:${esc(dose.color)}">
      <div class="dose-time">${dose.time}</div>
      <div class="dose-body">
        <div class="dose-name">${esc(dose.name)} <span>${esc(dose.dose)}</span></div>
        <div class="dose-sub">${chip}${dose.note ? `<span class="dose-note">${esc(dose.note)}</span>` : ''}${rounds ? `<span class="dose-note">${esc(rounds)}</span>` : ''}</div>
      </div>
      <div class="dose-side">${action}</div>
    </div>`;
}

function emptyStateHtml() {
  return `
    <div class="empty">
      <div class="empty-icon">🗓️</div>
      <h3>还没有用药计划</h3>
      <p>把每天要吃的药、剂量、时间录进来，到点自动响铃提醒，吃完点一下签到。</p>
      <div class="empty-actions">
        <button class="btn btn-primary" data-action="open-add">＋ 添加用药</button>
        <button class="btn btn-ghost" data-action="seed-demo">载入示例</button>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* 渲染：用药计划                                                     */
/* ------------------------------------------------------------------ */

function renderMeds() {
  const meds = state.meds;
  const totalTimes = meds.reduce((sum, med) => sum + (med.times?.length || 0), 0);
  $('#screen-meds').innerHTML = `
    <div class="screen-head">
      <div>
        <h1 class="screen-title">用药计划</h1>
        <p class="screen-sub">${meds.length} 种药 · 每天共 ${totalTimes} 次</p>
      </div>
      <button class="btn btn-primary btn-sm" data-action="open-add">＋ 添加</button>
    </div>
    ${
      meds.length
        ? `<div class="med-list">${meds.map(medCardHtml).join('')}</div>`
        : emptyStateHtml()
    }
    <div class="section tips">
      <div class="section-head"><h2 class="section-title">小提示</h2></div>
      <ul class="tips-list">
        <li>一种药一天吃多次，可以在同一个计划里加多个时间。</li>
        <li>临时停药时，把右上角的开关关掉即可，不用删除。</li>
        <li>想让手机自带的闹钟也响？设置页里可以导出到系统日历。</li>
      </ul>
    </div>
  `;
}

function medCardHtml(med) {
  return `
    <div class="med-card ${med.enabled === false ? 'is-off' : ''}" style="--med:${esc(med.color)}">
      <div class="med-head">
        <span class="med-dot"></span>
        <div class="med-title">
          <h3>${esc(med.name)}</h3>
          <p>${esc(med.dose)}${med.note ? ` · ${esc(med.note)}` : ''}</p>
        </div>
        <label class="switch" title="启用 / 暂停">
          <input type="checkbox" data-action="toggle-med" data-id="${esc(med.id)}" ${med.enabled === false ? '' : 'checked'}>
          <span class="switch-track"><span class="switch-thumb"></span></span>
        </label>
      </div>
      <div class="med-times">${(med.times || []).map((time) => `<span class="time-chip">⏰ ${time}</span>`).join('')}</div>
      <div class="med-foot">
        <button class="btn-mini" data-action="edit-med" data-id="${esc(med.id)}">编辑</button>
        <button class="btn-mini btn-danger-ghost" data-action="delete-med" data-id="${esc(med.id)}">删除</button>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* 渲染：复查                                                         */
/* ------------------------------------------------------------------ */

function renderHistory() {
  const now = Date.now();
  const historyDoses = buildDoses({ meds: state.meds, logs: state.logs, now, daysBack: 6, daysAhead: 0 });
  const stats = adherence(historyDoses, now, 7);
  const todayKey = formatDateKey(now);

  const days = [];
  for (let i = 6; i >= 0; i--) {
    const dateKey = addDays(todayKey, -i);
    const doses = historyDoses.filter((dose) => dose.dateKey === dateKey);
    if (!doses.length && i !== 0) continue;
    days.push({ dateKey, doses, summary: summarizeDay(doses) });
  }
  days.reverse();

  const filtered = state.filter;
  const listHtml = days
    .map((day) => {
      const doses = day.doses.filter((dose) => {
        if (filtered === 'all') return true;
        if (filtered === 'taken') return dose.status === 'taken';
        if (filtered === 'pending') return dose.status === 'pending';
        if (filtered === 'skipped') return dose.status === 'skipped';
        return true;
      });
      if (!doses.length) return '';
      return `
        <div class="day-group">
          <div class="day-head">
            <div class="day-date">${day.dateKey === todayKey ? '今天' : weekdayOf(day.dateKey)} <b>${day.dateKey.slice(5)}</b></div>
            <div class="day-summary">
              <span class="ok">✓ ${day.summary.taken}</span>
              ${day.summary.pending ? `<span class="warn">! ${day.summary.pending}</span>` : ''}
              ${day.summary.skipped ? `<span class="skip">– ${day.summary.skipped}</span>` : ''}
            </div>
          </div>
          ${doses.map((dose) => historyItemHtml(dose, now)).join('')}
        </div>`;
    })
    .join('');

  $('#screen-history').innerHTML = `
    <div class="screen-head">
      <div>
        <h1 class="screen-title">用药复查</h1>
        <p class="screen-sub">每一天吃没吃药，都记在这里</p>
      </div>
      <button class="btn btn-ghost btn-sm" data-action="export-csv">导出</button>
    </div>

    <div class="stats">
      <div class="stat"><div class="stat-value">${stats.rate == null ? '--' : stats.rate + '%'}</div><div class="stat-label">近 7 天依从率</div></div>
      <div class="stat"><div class="stat-value">${stats.taken}/${stats.total}</div><div class="stat-label">已签到 / 应服</div></div>
      <div class="stat"><div class="stat-value">${stats.pending}</div><div class="stat-label">待补签</div></div>
    </div>

    <div class="bars">
      ${stats.perDay
        .map((day) => {
          const pct = day.total ? Math.round((day.taken / day.total) * 100) : 0;
          return `<div class="bar-day" title="${day.dateKey} 已签到 ${day.taken}/${day.total}">
            <div class="bar-track"><span class="bar-fill ${day.total && day.taken === 0 ? 'zero' : ''}" style="height:${pct}%"></span></div>
            <span class="bar-label">${day.dateKey.slice(8)}</span>
          </div>`;
        })
        .join('')}
    </div>

    <div class="filter-row">
      ${[
        ['all', '全部'],
        ['taken', '已签到'],
        ['pending', '待补签'],
        ['skipped', '已跳过'],
      ]
        .map(
          ([key, label]) =>
            `<button class="filter ${state.filter === key ? 'active' : ''}" data-filter="${key}">${label}</button>`
        )
        .join('')}
    </div>

    ${listHtml || '<div class="empty"><div class="empty-icon">📭</div><h3>还没有记录</h3><p>完成一次用药签到后，这里就会出现记录。</p></div>'}
  `;
}

function historyItemHtml(dose, now) {
  const time = formatTime(dose.scheduledAt);
  if (dose.status === 'taken') {
    return `
      <div class="log-item" style="--med:${esc(dose.color)}">
        <span class="log-dot ok"></span>
        <div class="log-main">
          <div class="log-name">${esc(dose.name)} <span>${esc(dose.dose)}</span></div>
          <div class="log-sub">计划 ${time} · 签到 ${formatClock(dose.log?.at || dose.scheduledAt)}${dose.log?.late ? ' · 已超时' : ''}${dose.log?.remindRounds > 1 ? ` · 响铃${dose.log.remindRounds}轮` : ''}</div>
        </div>
        <button class="btn-mini" data-action="undo-checkin" data-key="${esc(dose.key)}">撤销</button>
      </div>`;
  }
  if (dose.status === 'skipped') {
    return `
      <div class="log-item" style="--med:${esc(dose.color)}">
        <span class="log-dot skip"></span>
        <div class="log-main">
          <div class="log-name">${esc(dose.name)} <span>${esc(dose.dose)}</span></div>
          <div class="log-sub">计划 ${time} · 记为跳过${dose.log?.note ? `（${esc(dose.log.note)}）` : ''}</div>
        </div>
        <button class="btn-mini" data-action="undo-checkin" data-key="${esc(dose.key)}">撤销</button>
      </div>`;
  }
  return `
    <div class="log-item" style="--med:${esc(dose.color)}">
      <span class="log-dot warn"></span>
      <div class="log-main">
        <div class="log-name">${esc(dose.name)} <span>${esc(dose.dose)}</span></div>
        <div class="log-sub">计划 ${time} · 未签到</div>
      </div>
      <button class="btn-mini btn-mini-primary" data-action="checkin-dose" data-key="${esc(dose.key)}">补签</button>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* 渲染：设置                                                         */
/* ------------------------------------------------------------------ */

function renderSettings() {
  const s = state.settings;
  const perm = notify.permissionState();
  const swReady = !!(state.swReload || state.swRegistered);
  $('#screen-settings').innerHTML = `
    <div class="screen-head">
      <div>
        <h1 class="screen-title">设置</h1>
        <p class="screen-sub">提醒节奏、声音、与手机闹钟结合</p>
      </div>
    </div>

    <div class="settings-group">
      <div class="group-title">提醒节奏</div>
      ${settingNumber('ringDurationMs', '每次铃声时长', '秒', 1000, 1000, 60000)}
      ${settingNumber('roundGapMs', '两轮之间间隔', '分钟', 60000, 1, 60)}
      ${settingNumber('maxRounds', '每次提醒响几轮', '轮', 1, 1, 10)}
      ${settingNumber('snoozeMs', '关闭铃声后多久再提醒', '分钟', 60000, 1, 120)}
      ${settingNumber('catchUpMs', '打开小程序时补响窗口', '分钟', 60000, 0, 180)}
      ${settingToggle('silenceOnCheckIn', '签到后立刻静音', '默认关闭：签到后当前这 10 秒铃声会自然响完，之后不再响。')}
    </div>

    <div class="settings-group">
      <div class="group-title">铃声</div>
      <div class="sound-row">
        ${[
          ['classic', '叮咚'],
          ['siren', '警报'],
          ['bell', '铃声'],
        ]
          .map(
            ([kind, label]) =>
              `<button class="seg ${s.sound === kind ? 'active' : ''}" data-action="set-sound" data-kind="${kind}">${label}</button>`
          )
          .join('')}
        <button class="btn-mini btn-mini-primary" data-action="test-ring">试听</button>
      </div>
      ${settingToggle('vibrate', '响铃时震动', '部分手机 / 浏览器不支持震动。')}
      ${settingToggle('keepAliveAudio', '后台保活', '循环播放一条几乎无声的音频，降低切后台后被系统挂起的概率。')}
      ${settingToggle('keepAwake', '亮屏时保持常亮', '响铃期间更容易看到签到面板。')}
    </div>

    <div class="settings-group">
      <div class="group-title">系统提醒</div>
      <div class="setting-row">
        <div class="setting-label"><b>通知权限</b><p>${
          perm === 'granted' ? '已授权 ✓' : perm === 'denied' ? '已被拒绝，需到浏览器站点设置里恢复' : perm === 'unsupported' ? '当前浏览器不支持' : '未授权'
        }</p></div>
        <div class="setting-control">
          ${perm === 'granted' ? '<span class="ok-text">已开启</span>' : `<button class="btn-mini btn-mini-primary" data-action="request-notify">授权</button>`}
        </div>
      </div>
      ${settingToggle('notify', '到点发系统通知', '切到后台 / 锁屏时，通知栏会弹出提醒，点一下回到签到面板。')}
      <div class="setting-row">
        <div class="setting-label"><b>离线与安装</b><p>${swReady ? 'Service Worker 已注册，可离线打开' : '未注册（需用 http/https 打开，不能双击 HTML）'}</p></div>
        <div class="setting-control">
          <button class="btn-mini" data-action="install-app">添加到桌面</button>
        </div>
      </div>
    </div>

    ${shareGroupHtml()}

    <div class="settings-group">
      <div class="group-title">与手机闹钟结合</div>
      <div class="setting-row column">
        <div class="setting-label">
          <b>导出到手机日历 / 系统闹钟</b>
          <p>导出 .ics 文件后用手机日历打开导入，系统会在每天固定时间用<b>原生闹钟</b>提醒你——即使小程序没打开、手机没网也会响。每 5 分钟重复、共 3 次已配置在事件里。</p>
        </div>
        <button class="btn btn-primary" data-action="export-ics" ${state.meds.length ? '' : 'disabled'}>⬇️ 生成日历文件（.ics）</button>
      </div>
      <div class="setting-row column">
        <div class="setting-label">
          <b>说明：H5 小程序的边界</b>
          <p>浏览器不允许网页直接设置系统闹钟。小程序打开（含后台待命）时，本应用会自己响铃 + 弹通知；小程序被彻底关闭时，需要靠上面导出的系统日历闹钟。两者叠加，才能做到「不管小程序是否运行都有提醒」。</p>
        </div>
      </div>
    </div>

    <div class="settings-group">
      <div class="group-title">数据</div>
      <div class="setting-row">
        <div class="setting-label"><b>导出数据</b><p>备份用药计划与签到记录（JSON）</p></div>
        <div class="setting-control"><button class="btn-mini" data-action="export-json">导出</button></div>
      </div>
      <div class="setting-row">
        <div class="setting-label"><b>导入数据</b><p>从备份文件恢复</p></div>
        <div class="setting-control"><button class="btn-mini" data-action="import-json">导入</button></div>
      </div>
      <div class="setting-row">
        <div class="setting-label"><b>清空全部数据</b><p>用药计划、签到记录一并删除，不可恢复</p></div>
        <div class="setting-control"><button class="btn-mini btn-danger-ghost" data-action="clear-all">清空</button></div>
      </div>
      <div class="setting-row">
        <div class="setting-label"><b>存储方式</b><p>${store.storageMode()} · 数据只保存在本机</p></div>
        <div class="setting-control"><span class="muted">v1.3.0</span></div>
      </div>
    </div>
  `;
  paintShareQr();
}

function settingNumber(key, title, unit, scale, min, max) {
  const value = Math.round(Number(state.settings[key]) / scale);
  return `
    <div class="setting-row">
      <div class="setting-label"><b>${title}</b></div>
      <div class="setting-control">
        <input class="num-input" type="number" inputmode="numeric" min="${min}" max="${max}" value="${value}"
          data-setting="${key}" data-scale="${scale}">
        <span class="unit">${unit}</span>
      </div>
    </div>`;
}

function settingToggle(key, title, desc) {
  const checked = !!state.settings[key];
  return `
    <div class="setting-row">
      <div class="setting-label"><b>${title}</b><p>${desc}</p></div>
      <div class="setting-control">
        <label class="switch">
          <input type="checkbox" data-toggle="${key}" ${checked ? 'checked' : ''}>
          <span class="switch-track"><span class="switch-thumb"></span></span>
        </label>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* 分享 / 扫码打开                                                    */
/* ------------------------------------------------------------------ */

function isLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]' ||
    host.endsWith('.localhost')
  );
}

/** 把用户输入 / 当前网址规范成可以分享的地址（会自动加 ?from=qr） */
function normalizeShareUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  let candidate = text;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `http://${candidate}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (isLocalHost(url.hostname)) return '';
  url.hash = '';
  url.searchParams.set('from', 'qr');
  return url.href;
}

/** 当前页面自身能不能作为分享地址（localhost / file:// 不能） */
function currentShareUrl() {
  try {
    const url = new URL(location.href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (isLocalHost(url.hostname)) return '';
    url.hash = '';
    url.searchParams.set('from', 'qr');
    return url.href;
  } catch {
    return '';
  }
}

/** 设置里填过就用填的，否则用当前网址 */
function resolveShareUrl() {
  return normalizeShareUrl(state.settings.shareUrl) || currentShareUrl();
}

/** 设置页「扫码打开 · 推荐给他人」 */
function shareGroupHtml() {
  const url = resolveShareUrl();
  const missing = !url;
  return `
    <div class="settings-group">
      <div class="group-title">扫码打开 · 推荐给他人</div>
      <div class="share-card">
        <div class="share-qr" id="shareQrBox">
          <div class="share-qr-empty">二维码生成中…</div>
        </div>
        <div class="share-body">
          <b class="share-title">手机扫一扫，打开「每日吃药提醒」</b>
          <p class="share-desc">推荐给家人朋友：对方扫码即可打开使用；用药计划与签到记录各自保存在自己手机，互不影响。</p>
          <code class="share-url" id="shareUrlText">${esc(url || '未设置')}</code>
          <div class="share-actions">
            <button class="btn-mini btn-mini-primary" data-action="copy-share">复制链接</button>
            <button class="btn-mini" data-action="copy-share-text">复制推荐语</button>
            <button class="btn-mini" data-action="save-qr">保存二维码</button>
            <button class="btn-mini" data-action="edit-share">${missing ? '填写地址' : '修改地址'}</button>
          </div>
          <p class="share-warn ${missing ? '' : 'hidden'}" id="shareWarn">
            当前是本机地址（localhost），手机扫不开。请填一个手机能访问的地址，例如局域网
            <b>http://192.168.1.8:4310</b>（同一 Wi-Fi）或部署后的公网地址。
          </p>
        </div>
      </div>
      <div id="shareSuggest"></div>
    </div>`;
}

/** 渲染二维码图片（SVG，无需 canvas，深色模式也保持白底可扫） */
function paintShareQr() {
  const box = $('#shareQrBox');
  if (!box) return;
  const url = resolveShareUrl();
  const warn = $('#shareWarn');
  const urlText = $('#shareUrlText');

  if (urlText) urlText.textContent = url || '未设置';
  if (warn) warn.classList.toggle('hidden', !!url);

  if (!url) {
    state.shareMatrix = null;
    box.innerHTML = `<div class="share-qr-empty">未设置<br>可分享地址</div>`;
    renderShareSuggest();
    return;
  }

  try {
    const matrix = encodeText(url, { ecc: 'M' });
    state.shareMatrix = matrix;
    const dataUrl = toSvgDataUrl(matrix, { dark: '#12261f', light: '#ffffff' });
    box.innerHTML = `<img class="share-qr-img" src="${dataUrl}" width="188" height="188" alt="扫码打开每日吃药提醒" draggable="false">`;
  } catch (err) {
    console.warn('[share] 二维码生成失败', err);
    state.shareMatrix = null;
    box.innerHTML = `<div class="share-qr-empty">地址过长<br>换短一点的</div>`;
  }
  renderShareSuggest();
}

/** 本地服务会暴露局域网地址，方便一键选出手机能访问的链接 */
function renderShareSuggest() {
  const box = $('#shareSuggest');
  if (!box) return;
  // 只有在「本机 localhost 打开、拿不到可分享地址」时才推荐局域网地址；
  // 部署到公网服务器后，页面地址本身就能分享，不应再出现内网 IP 建议。
  if (currentShareUrl()) {
    box.innerHTML = '';
    return;
  }
  const current = resolveShareUrl();
  const candidates = (state.lanCandidates || [])
    .map((item) => normalizeShareUrl(item))
    .filter((item, index, list) => item && item !== current && list.indexOf(item) === index);
  if (!candidates.length) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML = `
    <div class="share-suggest">
      <p class="share-suggest-title">检测到本机局域网地址，手机连同一 Wi-Fi 可直接扫：</p>
      <div class="share-suggest-list">
        ${candidates
          .map(
            (item) =>
              `<button class="btn-mini" data-action="use-share-url" data-url="${esc(item)}">${esc(item)}</button>`
          )
          .join('')}
      </div>
    </div>`;
}

async function loadLanCandidates() {
  try {
    const response = await fetch('./__lan.json', { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    state.lanCandidates = Array.isArray(data.urls) ? data.urls : [];
    if (state.tab === 'settings') renderSettings();
  } catch {
    state.lanCandidates = [];
  }
}

async function copyText(text, okMessage) {
  const value = String(text || '');
  if (!value) return false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(value);
      toast(okMessage);
      return true;
    }
  } catch {
    /* 降级到 execCommand */
  }
  try {
    const area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, value.length);
    const ok = document.execCommand && document.execCommand('copy');
    area.remove();
    toast(ok ? okMessage : '复制失败，请手动长按选择链接');
    return !!ok;
  } catch {
    toast('复制失败，请手动长按选择链接');
    return false;
  }
}

function copyShareLink() {
  const url = resolveShareUrl();
  if (!url) {
    toast('还没有可分享的地址，点「填写地址」设置');
    return;
  }
  copyText(url, '🔗 链接已复制，发给对方即可');
}

function copyShareText() {
  const url = resolveShareUrl();
  if (!url) {
    toast('还没有可分享的地址，点「填写地址」设置');
    return;
  }
  copyText(
    `我在用「每日吃药提醒」，按时吃药不忘记，吃完点一下签到还能复查。手机扫码或点开：${url}`,
    '📋 推荐语已复制'
  );
}

async function downloadQrImage() {
  const url = resolveShareUrl();
  if (!url) {
    toast('请先设置可分享的地址');
    return;
  }
  let matrix;
  try {
    matrix = encodeText(url, { ecc: 'M' });
  } catch (err) {
    toast('地址过长，无法生成二维码');
    return;
  }

  const scale = 10;
  const quiet = 4;
  const qrSize = (matrix.size + quiet * 2) * scale;
  const padding = 22;
  const captionHeight = 76;
  const width = qrSize + padding * 2;
  const height = qrSize + captionHeight + padding * 2;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  if (!ctx) {
    // 没有 canvas（极少见）：退化成下载 SVG
    downloadBlob(new Blob([toSvgString(matrix)], { type: 'image/svg+xml;charset=utf-8' }), '吃药提醒二维码.svg');
    toast('已保存二维码（SVG）');
    return;
  }

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#12261f';
  for (let r = 0; r < matrix.size; r++) {
    for (let c = 0; c < matrix.size; c++) {
      if (matrix.modules[r * matrix.size + c] === 1) {
        ctx.fillRect(padding + (c + quiet) * scale, padding + (r + quiet) * scale, scale, scale);
      }
    }
  }
  ctx.textAlign = 'center';
  ctx.fillStyle = '#12261f';
  ctx.font = 'bold 28px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText('每日吃药提醒', width / 2, qrSize + padding + 34);
  ctx.fillStyle = '#6b7f76';
  ctx.font = '15px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
  ctx.fillText('扫码打开 · 按时服药 · 吃完签到', width / 2, qrSize + padding + 58);

  const finish = (blob) => {
    if (blob) {
      downloadBlob(blob, '吃药提醒二维码.png');
      toast('二维码已保存为图片');
    } else {
      downloadBlob(new Blob([toSvgString(matrix)], { type: 'image/svg+xml;charset=utf-8' }), '吃药提醒二维码.svg');
      toast('已保存二维码（SVG）');
    }
  };
  if (canvas.toBlob) canvas.toBlob((blob) => finish(blob), 'image/png');
  else finish(null);
}

function openShareUrlSheet() {
  const current = state.settings.shareUrl ? normalizeShareUrl(state.settings.shareUrl) : resolveShareUrl();
  const suggestions = (state.lanCandidates || []).map((item) => normalizeShareUrl(item)).filter(Boolean);
  openSheet(`
    <div class="sheet-head">
      <h2>设置分享地址</h2>
      <button class="icon-btn" data-action="close-sheet" aria-label="关闭">✕</button>
    </div>
    <p class="sheet-text">
      填一个「别人手机能打开」的地址。手机和电脑连同一个 Wi-Fi 时用局域网地址
      （启动 <code>node serve.mjs</code> 时终端会打印，例如 <b>http://192.168.1.8:4310</b>）；
      部署到公网后直接填公网地址。
    </p>
    <label class="field">
      <span>分享地址</span>
      <input id="f-share-url" value="${esc(current || '')}" placeholder="http://192.168.1.8:4310" autocomplete="url" inputmode="url">
    </label>
    ${
      suggestions.length
        ? `<div class="share-suggest-list">${suggestions
            .map(
              (item) =>
                `<button class="btn-mini" data-action="fill-share-url" data-url="${esc(item)}">使用 ${esc(item)}</button>`
            )
            .join('')}</div>`
        : ''
    }
    <p class="form-error" id="f-share-error"></p>
    <div class="sheet-actions">
      <button class="btn btn-ghost" data-action="reset-share">恢复自动识别</button>
      <button class="btn btn-primary" data-action="save-share-url">保存</button>
    </div>
  `);
}

async function saveShareUrl() {
  const input = $('#f-share-url');
  const error = $('#f-share-error');
  const raw = input ? input.value : '';
  const normalized = normalizeShareUrl(raw);
  if (!normalized) {
    if (error) {
      error.textContent = isLocalHost(raw.replace(/^[a-z]+:\/\//i, '').split('/')[0].split(':')[0])
        ? 'localhost / 127.0.0.1 只有本机能打开，请换成局域网或公网地址'
        : '地址格式不对，请填写 http:// 或 https:// 开头的完整地址';
    }
    return;
  }
  state.settings.shareUrl = normalized;
  await persist();
  closeSheet();
  renderSettings();
  toast('分享地址已保存');
}

async function resetShareUrl() {
  state.settings.shareUrl = '';
  await persist();
  closeSheet();
  renderSettings();
  toast('已恢复为自动识别当前网址');
}

function useShareUrl(raw) {
  const normalized = normalizeShareUrl(raw);
  if (!normalized) {
    toast('这个地址不能用于分享');
    return;
  }
  state.settings.shareUrl = normalized;
  persist();
  renderSettings();
  toast('已使用这个地址生成二维码');
}

/* ------------------------------------------------------------------ */
/* 匿名访问统计（静默上报，客户端不展示任何统计内容）                  */
/* ------------------------------------------------------------------ */

/**
 * 只做一件事：匿名上报「有人打开了小程序」。
 * 不发送任何用药数据、不显示统计数字、不提供统计页入口
 * （统计结果只在服务器端 /stats 管理页查看）。
 */
function initUsageStats() {
  if (state.settings.analytics === false) return;
  reportVisitIfDue({ settings: () => state.settings }).catch(() => {});
  startPingLoop({ settings: () => state.settings });
}

/* ------------------------------------------------------------------ */
/* 每秒刷新的 UI                                                      */
/* ------------------------------------------------------------------ */

function tickUI() {
  const now = Date.now();
  const countdown = $('#nextCountdown');
  if (countdown) {
    const next = state.doses.find((dose) => dose.status === 'pending' && dose.scheduledAt > now);
    if (next) countdown.textContent = `还有 ${formatDuration(next.scheduledAt - now)}`;
  }
  const pill = $('#soundPill');
  if (pill && state.audio) {
    const ringing = state.audio.isPlaying();
    pill.classList.toggle('hidden', !ringing || !$('#alarmOverlay').classList.contains('hidden'));
  }
  const snap = state.alertSnap;
  if (snap) updateAlertCountdown(snap);
}

/* ------------------------------------------------------------------ */
/* 事件绑定                                                           */
/* ------------------------------------------------------------------ */

function bindEvents() {
  document.addEventListener('click', onDocumentClick);
  document.addEventListener('pointerdown', onFirstGesture, { passive: true, capture: true });
  document.addEventListener('change', onDocumentChange);

  try {
    const reg = navigator.serviceWorker;
    if (reg) {
      navigator.serviceWorker.addEventListener('message', onServiceWorkerMessage);
    }
  } catch {
    /* ignore */
  }
}

async function onFirstGesture() {
  if (!state.soundUnlocked) {
    const ok = await state.audio.unlock();
    if (ok) {
      state.soundUnlocked = true;
      if (state.settings.keepAliveAudio) state.audio.startKeepAlive();
      if (state.tab === 'today') renderToday();
      tickUI();
    }
  }
  if (state.settings.keepAwake && state.wakeLock && !state.wakeLock.active) {
    await state.wakeLock.setEnabled(true).catch(() => {});
  }
}

function onDocumentClick(event) {
  const tabTarget = event.target.closest('[data-tab]');
  if (tabTarget) {
    setTab(tabTarget.dataset.tab);
    return;
  }
  const filterTarget = event.target.closest('[data-filter]');
  if (filterTarget) {
    state.filter = filterTarget.dataset.filter;
    renderHistory();
    return;
  }
  const target = event.target.closest('[data-action]');
  if (!target) return;
  const action = target.dataset.action;
  const key = target.dataset.key;
  const id = target.dataset.id;

  switch (action) {
    case 'open-add':
      openMedForm();
      break;
    case 'edit-med':
      openMedForm(id);
      break;
    case 'delete-med':
      askDeleteMed(id);
      break;
    case 'save-med':
      saveMedForm(id);
      break;
    case 'add-time':
      addTimeRow();
      break;
    case 'remove-time':
      removeTimeRow(target);
      break;
    case 'seed-demo':
      seedDemo().then(() => {
        refreshDoses();
        renderAll();
        toast('已载入示例用药计划');
      });
      break;
    case 'checkin-dose':
      checkInDose(key);
      break;
    case 'checkin-all':
      checkInAll();
      break;
    case 'undo-checkin':
      undoCheckIn(key);
      break;
    case 'mute':
      muteAlarm();
      break;
    case 'silence':
      state.engine?.silence();
      tickUI();
      break;
    case 'skip-all':
      askSkipAll();
      break;
    case 'close-sheet':
      closeSheet();
      break;
    case 'confirm-yes': {
      const fn = state.confirmAction;
      state.confirmAction = null;
      closeSheet();
      if (fn) fn();
      break;
    }
    case 'test-ring':
      testRing();
      break;
    case 'enable-all':
      enableAll();
      break;
    case 'request-notify':
      requestNotifyPermission();
      break;
    case 'set-sound':
      state.settings.sound = target.dataset.kind;
      state.audio.setKind(state.settings.sound);
      persist();
      renderSettings();
      testRing(3000);
      break;
    case 'export-ics':
      exportIcs();
      break;
    case 'export-json':
      exportJson();
      break;
    case 'import-json':
      importJson();
      break;
    case 'clear-all':
      askClearAll();
      break;
    case 'export-csv':
      exportCsv();
      break;
    case 'toggle-theme':
      cycleTheme();
      break;
    case 'install-app':
      installApp();
      break;
    case 'copy-share':
      copyShareLink();
      break;
    case 'copy-share-text':
      copyShareText();
      break;
    case 'save-qr':
      downloadQrImage();
      break;
    case 'edit-share':
      openShareUrlSheet();
      break;
    case 'save-share-url':
      saveShareUrl();
      break;
    case 'reset-share':
      resetShareUrl();
      break;
    case 'fill-share-url': {
      const input = $('#f-share-url');
      if (input) input.value = target.dataset.url || '';
      break;
    }
    case 'use-share-url':
      useShareUrl(target.dataset.url || '');
      break;
    default:
      break;
  }
}

function onDocumentChange(event) {
  const settingInput = event.target.closest('[data-setting]');
  if (settingInput) {
    const key = settingInput.dataset.setting;
    const scale = Number(settingInput.dataset.scale) || 1;
    const raw = Number(settingInput.value);
    if (!Number.isFinite(raw)) return;
    // 输入框里是「秒 / 分钟 / 轮」等展示单位，因此 min / max 也要先换算成展示单位，
    // 只有写回 settings 时才乘以 scale。
    const min = Number(settingInput.min) / scale;
    const max = Number(settingInput.max) / scale;
    const clamped = Math.min(max, Math.max(min, raw));
    settingInput.value = String(clamped);
    state.settings[key] = clamped * scale;
    applySettings();
    return;
  }
  const toggle = event.target.closest('[data-toggle]');
  if (toggle) {
    const key = toggle.dataset.toggle;
    state.settings[key] = toggle.checked;
    applySettings();
    return;
  }
  const medToggle = event.target.closest('[data-action="toggle-med"]');
  if (medToggle) {
    const med = state.meds.find((item) => item.id === medToggle.dataset.id);
    if (med) {
      med.enabled = medToggle.checked;
      med.updatedAt = Date.now();
      persist();
      refreshDoses();
      renderMeds();
      toast(med.enabled ? `已启用：${med.name}` : `已暂停：${med.name}`);
    }
  }
}

function applySettings() {
  state.engine?.setSettings(state.settings);
  state.audio?.setKind(state.settings.sound);
  state.audio?.setKeepAlive(state.settings.keepAliveAudio);
  if (state.wakeLock) state.wakeLock.setEnabled(state.settings.keepAwake).catch(() => {});
  applyTheme();
  persist();
  renderSettings();
  toast('设置已保存');
}

function onServiceWorkerMessage(event) {
  const data = event.data || {};
  if (data.type !== 'SW_ACTION') return;
  if (data.action === 'checkin') {
    const keys = data.doseKeys || [];
    if (keys.length) checkInAll(keys.filter((key) => findDose(key)));
  } else if (data.action === 'mute') {
    muteAlarm();
  } else if (data.action === 'open') {
    refreshDoses();
    renderAll();
  }
}

/* ------------------------------------------------------------------ */
/* 弹层 / 表单                                                        */
/* ------------------------------------------------------------------ */

function openSheet(html) {
  const host = $('#sheetHost');
  host.innerHTML = `
    <div class="sheet-backdrop" data-action="close-sheet"></div>
    <div class="sheet" role="dialog" aria-modal="true">
      ${html}
    </div>`;
  host.classList.remove('hidden');
}

function closeSheet() {
  const host = $('#sheetHost');
  host.classList.add('hidden');
  host.innerHTML = '';
}

function openMedForm(medId) {
  const med = medId ? state.meds.find((item) => item.id === medId) : null;
  state.editingMedId = med ? med.id : null;
  const times = med && med.times.length ? [...med.times] : ['08:00'];
  openSheet(`
    <div class="sheet-head">
      <h2>${med ? '编辑用药' : '添加用药'}</h2>
      <button class="icon-btn" data-action="close-sheet" aria-label="关闭">✕</button>
    </div>
    <label class="field">
      <span>药名</span>
      <input id="f-name" value="${esc(med?.name || '')}" placeholder="例如：阿司匹林肠溶片" maxlength="30" autocomplete="off">
    </label>
    <label class="field">
      <span>剂量</span>
      <input id="f-dose" value="${esc(med?.dose || '')}" placeholder="例如：1 片 / 100mg" maxlength="30" autocomplete="off">
    </label>
    <label class="field">
      <span>备注（可选）</span>
      <input id="f-note" value="${esc(med?.note || '')}" placeholder="例如：早餐后温水送服" maxlength="60" autocomplete="off">
    </label>
    <div class="field">
      <span>每天服药时间</span>
      <div class="time-list" id="f-times">${times.map((time) => timeRowHtml(time)).join('')}</div>
      <button class="btn btn-ghost btn-sm" data-action="add-time">＋ 再加一个时间</button>
    </div>
    <p class="form-error" id="f-error"></p>
    <button class="btn btn-primary btn-block" data-action="save-med" data-id="${esc(med?.id || '')}">保存</button>
  `);
}

function timeRowHtml(time) {
  return `
    <div class="time-row">
      <input type="time" value="${esc(time)}" class="time-input">
      <button class="btn-mini btn-danger-ghost" data-action="remove-time">删除</button>
    </div>`;
}

function addTimeRow() {
  const list = $('#f-times');
  if (!list) return;
  if (list.children.length >= 6) return;
  list.insertAdjacentHTML('beforeend', timeRowHtml('12:00'));
}

function removeTimeRow(button) {
  const row = button.closest('.time-row');
  const list = $('#f-times');
  if (!list || !row) return;
  if (list.children.length <= 1) {
    toast('至少保留一个时间');
    return;
  }
  row.remove();
}

async function saveMedForm() {
  const name = $('#f-name')?.value || '';
  const dose = $('#f-dose')?.value || '';
  const note = $('#f-note')?.value || '';
  const times = $$('#f-times .time-input').map((input) => input.value).filter(Boolean);
  const existing = state.editingMedId ? state.meds.find((item) => item.id === state.editingMedId) : null;

  const result = makeMed({
    id: existing ? existing.id : undefined,
    name,
    dose,
    note,
    times,
    enabled: existing ? existing.enabled !== false : true,
    color: existing ? existing.color : undefined,
    createdAt: existing ? existing.createdAt : undefined,
  });

  if (!result.ok) {
    const error = $('#f-error');
    if (error) error.textContent = result.errors.join('；');
    return;
  }

  if (existing) {
    const index = state.meds.findIndex((item) => item.id === existing.id);
    state.meds[index] = result.med;
  } else {
    state.meds.push(result.med);
  }
  await persist();
  closeSheet();
  refreshDoses();
  renderAll();
  toast(existing ? '用药计划已更新' : `已添加：${result.med.name}`);
}

function askDeleteMed(id) {
  const med = state.meds.find((item) => item.id === id);
  if (!med) return;
  openSheet(`
    <div class="sheet-head"><h2>删除这个计划？</h2><button class="icon-btn" data-action="close-sheet">✕</button></div>
    <p class="sheet-text">「${esc(med.name)}」的每日提醒会一并取消，已有的签到记录会保留。</p>
    <div class="sheet-actions">
      <button class="btn btn-ghost" data-action="close-sheet">取消</button>
      <button class="btn btn-danger" data-action="confirm-yes">删除</button>
    </div>
  `);
  state.confirmAction = async () => {
    state.meds = state.meds.filter((item) => item.id !== id);
    await persist();
    refreshDoses();
    renderAll();
    toast('已删除');
  };
}

function askSkipAll() {
  const keys = (state.alertSnap?.doses || []).map((dose) => dose.key);
  openSheet(`
    <div class="sheet-head"><h2>这次不吃了？</h2><button class="icon-btn" data-action="close-sheet">✕</button></div>
    <p class="sheet-text">会把这次用药记为「已跳过」，复查时能看到。如果只是暂时不想听铃声，请点「关闭铃声」。</p>
    <div class="sheet-actions">
      <button class="btn btn-ghost" data-action="close-sheet">取消</button>
      <button class="btn btn-danger" data-action="confirm-yes">记为跳过</button>
    </div>
  `);
  state.confirmAction = async () => {
    for (const key of keys) await skipDose(key);
  };
}

function askClearAll() {
  openSheet(`
    <div class="sheet-head"><h2>清空全部数据？</h2><button class="icon-btn" data-action="close-sheet">✕</button></div>
    <p class="sheet-text">用药计划、签到记录、提醒状态都会被删除，且无法恢复。</p>
    <div class="sheet-actions">
      <button class="btn btn-ghost" data-action="close-sheet">取消</button>
      <button class="btn btn-danger" data-action="confirm-yes">确认清空</button>
    </div>
  `);
  state.confirmAction = async () => {
    state.meds = [];
    state.logs = [];
    state.alarms = {};
    state.episodes = [];
    state.settings = { ...DEFAULTS };
    await store.clearAll();
    await persist();
    state.engine?.setSettings(state.settings);
    refreshDoses();
    renderAll();
    toast('已清空');
  };
}

/* ------------------------------------------------------------------ */
/* 权限 / PWA / 系统集成                                              */
/* ------------------------------------------------------------------ */

async function enableAll() {
  const ok = await state.audio.unlock();
  state.soundUnlocked = state.soundUnlocked || ok;
  if (state.settings.keepAliveAudio) state.audio.startKeepAlive();
  const perm = await notify.requestPermission();
  if (state.wakeLock) await state.wakeLock.setEnabled(true).catch(() => {});
  refreshDoses();
  renderAll();
  toast(perm === 'granted' ? '已开启声音与通知提醒' : '声音已开启；通知未授权，切后台时只能靠铃声');
}

async function requestNotifyPermission() {
  const perm = await notify.requestPermission();
  renderSettings();
  toast(perm === 'granted' ? '通知已授权' : perm === 'denied' ? '通知被拒绝，请到浏览器设置里恢复' : '未授权');
}

async function setupPWA() {
  state.wakeLock = new notify.WakeLockKeeper((active) => {
    state.wakeActive = active;
  });
  if (state.settings.keepAwake) state.wakeLock.setEnabled(true).catch(() => {});
  notify.setupMediaSession();

  const reg = await notify.registerServiceWorker();
  state.swRegistered = !!reg;
  if (reg) {
    state.swReload = true;
    // 上报一次待提醒快照，供后台周期同步使用
    notify
      .syncPendingToSW({
        meds: state.meds,
        logs: state.logs,
        updatedAt: Date.now(),
      })
      .catch(() => {});
    // 尝试让系统在指定时间直接弹通知（实验特性）
    scheduleSystemTriggers();
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    state.installPrompt = event;
    if (state.tab === 'settings') renderSettings();
  });
  window.addEventListener('appinstalled', () => {
    state.installPrompt = null;
    toast('已添加到桌面');
  });
}

function scheduleSystemTriggers() {
  const now = Date.now();
  const items = state.doses
    .filter((dose) => dose.status === 'pending' && dose.scheduledAt > now && dose.scheduledAt < now + 12 * 3600 * 1000)
    .slice(0, 20)
    .map((dose) => ({
      timestamp: dose.scheduledAt,
      title: `💊 该吃药了：${dose.name}`,
      body: `${dose.dose} · 计划 ${dose.time}，点开完成签到`,
      tag: `dose-${dose.key}`,
      doseKeys: [dose.key],
    }));
  if (items.length) notify.scheduleTriggeredNotifications(items).catch(() => {});
}

async function installApp() {
  if (state.installPrompt) {
    state.installPrompt.prompt();
    const choice = await state.installPrompt.userChoice.catch(() => null);
    if (choice && choice.outcome === 'accepted') toast('正在添加到桌面…');
    state.installPrompt = null;
    return;
  }
  toast('请用浏览器菜单「添加到主屏幕 / 安装应用」；iOS 用 Safari 分享 → 添加到主屏幕');
}

/* ------------------------------------------------------------------ */
/* 导出 / 导入                                                        */
/* ------------------------------------------------------------------ */

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 15000);
}

function exportIcs() {
  const { text, events } = buildIcs({ meds: state.meds });
  if (!events) {
    toast('还没有可导出的用药计划');
    return;
  }
  downloadBlob(new Blob([text], { type: 'text/calendar;charset=utf-8' }), icsFileName());
  openSheet(`
    <div class="sheet-head"><h2>已生成日历文件</h2><button class="icon-btn" data-action="close-sheet">✕</button></div>
    <p class="sheet-text">共 ${events} 个每日事件。接下来：</p>
    <ol class="sheet-steps">
      <li>在手机上下载的「用药提醒-日期.ics」文件上点一下；</li>
      <li>选择用「日历」打开并导入（iOS：日历 / Android：Google 日历或系统日历）；</li>
      <li>导入后，每天固定时间由<b>系统原生闹钟</b>提醒，即使小程序没打开也会响；</li>
      <li>已经内置「每 5 分钟重复、共 3 次」的闹钟规则。</li>
    </ol>
    <p class="sheet-note">如果只想用小程序提醒，可以忽略这一步。</p>
    <button class="btn btn-primary btn-block" data-action="close-sheet">知道了</button>
  `);
}

function exportJson() {
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    meds: state.meds,
    logs: state.logs,
    settings: state.settings,
    alarms: state.alarms,
    episodes: state.episodes,
  };
  downloadBlob(
    new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' }),
    `吃药提醒备份-${formatDateKey(Date.now())}.json`
  );
  toast('已导出备份文件');
}

function importJson() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data || !Array.isArray(data.meds)) throw new Error('文件格式不对');
      state.meds = data.meds;
      state.logs = Array.isArray(data.logs) ? data.logs : [];
      if (data.settings) state.settings = { ...DEFAULTS, ...data.settings };
      state.alarms = data.alarms && typeof data.alarms === 'object' ? data.alarms : {};
      await persist();
      state.engine?.setSettings(state.settings);
      applyTheme();
      refreshDoses();
      renderAll();
      toast('导入成功');
    } catch (err) {
      toast(`导入失败：${err.message}`);
    }
  };
  input.click();
}

function exportCsv() {
  const historyDoses = buildDoses({
    meds: state.meds,
    logs: state.logs,
    now: Date.now(),
    daysBack: 30,
    daysAhead: 0,
  }).filter((dose) => dose.scheduledAt <= Date.now());
  if (!historyDoses.length) {
    toast('还没有可导出的记录');
    return;
  }
  const rows = [['日期', '计划时间', '药名', '剂量', '状态', '签到时间', '响铃轮次', '备注']];
  for (const dose of historyDoses) {
    rows.push([
      dose.dateKey,
      dose.time,
      dose.name,
      dose.dose,
      dose.status === 'taken' ? '已签到' : dose.status === 'skipped' ? '已跳过' : '未签到',
      dose.log?.at ? formatDateTime(dose.log.at) : '',
      dose.log?.remindRounds ?? '',
      dose.log?.note || '',
    ]);
  }
  const csv = rows
    .map((row) => row.map((cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`).join(','))
    .join('\r\n');
  downloadBlob(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }), `用药记录-${formatDateKey(Date.now())}.csv`);
  toast('已导出 CSV');
}

/* ------------------------------------------------------------------ */
/* 主题                                                               */
/* ------------------------------------------------------------------ */

function applyTheme() {
  const theme = state.settings.theme || 'auto';
  document.documentElement.dataset.theme = theme;
  const dark =
    theme === 'dark' ||
    (theme === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#0d1512' : '#0e9f6e');
}

async function cycleTheme() {
  const order = ['auto', 'light', 'dark'];
  const index = order.indexOf(state.settings.theme || 'auto');
  state.settings.theme = order[(index + 1) % order.length];
  applyTheme();
  await persist();
  toast(`主题：${{ auto: '跟随系统', light: '浅色', dark: '深色' }[state.settings.theme]}`);
}

/* ------------------------------------------------------------------ */
/* 示例数据                                                           */
/* ------------------------------------------------------------------ */

async function seedDemo() {
  if (state.meds.length) return;
  const now = Date.now();
  const todayKey = formatDateKey(now);
  const specs = [
    { name: '阿司匹林肠溶片', dose: '100mg · 1 片', times: ['08:00'], note: '早餐后温水送服' },
    { name: '二甲双胍缓释片', dose: '0.5g · 1 片', times: ['12:30', '18:30'], note: '随餐服用' },
    { name: '维生素 D3', dose: '1 粒', times: ['20:00'], note: '' },
  ];
  state.meds = specs.map((spec, index) => makeMed(spec).med).filter(Boolean);
  state.meds.forEach((med, index) => {
    med.color = ['#0e9f6e', '#3b82f6', '#f59e0b'][index] || med.color;
  });

  const logs = [];
  let counter = 0;
  for (let back = 5; back >= 1; back--) {
    const dateKey = addDays(todayKey, -back);
    for (const med of state.meds) {
      for (const time of med.times) {
        const scheduledAt = timestampOf(dateKey, time);
        if (scheduledAt == null) continue;
        counter += 1;
        if (counter % 9 === 0) continue; // 制造几次漏服，方便看复查效果
        logs.push({
          id: uid('log'),
          doseKey: `${med.id}#${scheduledAt}`,
          medId: med.id,
          medName: med.name,
          dose: med.dose,
          scheduledAt,
          status: 'taken',
          at: scheduledAt + (counter % 4) * 60000,
          late: counter % 4 === 3,
          remindRounds: (counter % 3) + 1,
          note: '',
          source: 'demo',
        });
      }
    }
  }
  // 今天 08:00 那次已签到
  const first = state.meds[0];
  const todayFirst = timestampOf(todayKey, first.times[0]);
  if (todayFirst != null && todayFirst < now) {
    logs.push({
      id: uid('log'),
      doseKey: `${first.id}#${todayFirst}`,
      medId: first.id,
      medName: first.name,
      dose: first.dose,
      scheduledAt: todayFirst,
      status: 'taken',
      at: todayFirst + 120000,
      late: false,
      remindRounds: 1,
      note: '',
      source: 'demo',
    });
  }
  state.logs = logs;
  state.alarms = {};
  await persist();
}

/* ------------------------------------------------------------------ */
/* Toast                                                              */
/* ------------------------------------------------------------------ */

function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
