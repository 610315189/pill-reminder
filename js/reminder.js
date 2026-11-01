/**
 * reminder.js —— 提醒引擎（纯逻辑，可单测）
 *
 * 铃声规则（与需求逐条对应）：
 *  1. 到点立刻响铃，每次 10 秒；每 5 分钟一轮，共 3 轮（0 / 5 / 10 分钟）。
 *  2. 响铃时弹出签到面板；签到不会掐断当前这 10 秒铃声（除非设置 silenceOnCheckIn）。
 *  3. 提供「关闭铃声」按钮：关闭后 10 分钟，若仍未签到，重新开始「10 秒 × 3 轮」。
 *  4. 签到后不再响后续轮次；若三轮都没人理，则停止自动响铃，剂次进入「待补签」。
 *  5. 打开小程序时，30 分钟内刚错过的剂次会立即补响（catchUpMs）。
 *
 * 引擎不接触 DOM / Audio / Notification，全部通过 transport 注入：
 *   ring(durationMs, meta)  开始响铃（transport 负责自己 N 秒后停）
 *   stopRing()              立即停止铃声与震动
 *   vibrate(pattern)        震动
 *   notify(payload)         系统通知（后台/锁屏时）
 *   present(snapshot)       渲染签到面板
 */
import { DEFAULTS, doseKey, formatTime, uid } from './schedule.js';

/**
 * @typedef {Object} Transport
 * @property {(ms:number, meta:Object)=>void} [ring]
 * @property {()=>void} [stopRing]
 * @property {(pattern:number[])=>void} [vibrate]
 * @property {(payload:Object)=>void} [notify]
 * @property {(snapshot:Object)=>void} [present]
 */

export class ReminderEngine {
  /**
   * @param {Object} options
   * @param {Partial<typeof DEFAULTS>} [options.settings]
   * @param {Transport} [options.transport]
   * @param {()=>number} [options.now]        时钟（测试注入）
   * @param {(fn:Function, ms:number)=>any} [options.setTimer]
   * @param {(id:any)=>void} [options.clearTimer]
   * @param {(snapshot:Object)=>void} [options.onPresent]
   * @param {(episode:Object)=>void} [options.onEpisodeEnd]
   */
  constructor(options = {}) {
    this.settings = { ...DEFAULTS, ...(options.settings || {}) };
    this.transport = options.transport || {};
    this.now = options.now || (() => Date.now());
    this.setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer || ((id) => clearTimeout(id));
    this.onPresent = options.onPresent || (() => {});
    this.onEpisodeEnd = options.onEpisodeEnd || (() => {});

    /** @type {Map<string, Object>} 待服剂次 key -> dose */
    this.pending = new Map();
    /**
     * 已经提醒过的剂次（包括三轮响完仍没签到的）。
     * 作用：刷新页面 / 重新进入时不要对同一剂次无限重启闹铃。
     * @type {Set<string>}
     */
    this.alarmedKeys = new Set(options.alarmedKeys || []);
    /** @type {Object|null} 当前正在进行的提醒集 */
    this.episode = null;
    /** @type {Object|null} 最近一次结束的提醒集 */
    this.lastEpisode = null;
    /** 本次铃声应自然结束的时刻（0 表示当前没有铃声） */
    this.audioEndsAt = 0;
    /** 本轮是否已经判定铃声响过（用于 UI 显示剩余秒数） */
    this.timer = null;
    this._presentSignature = '';
  }

  /* ---------------------------------------------------------------- */
  /* 对外 API                                                          */
  /* ---------------------------------------------------------------- */

  /** 更新设置（会自动重新计算） */
  setSettings(next = {}) {
    this.settings = { ...this.settings, ...next };
    this.evaluate();
  }

  /** 传入最新剂次快照（内部只保留 pending 的） */
  update(doses = []) {
    const pending = new Map();
    for (const dose of doses) {
      if (dose && dose.status === 'pending') pending.set(dose.key, dose);
    }
    this.pending = pending;
    for (const key of [...this.alarmedKeys]) {
      if (!pending.has(key)) this.alarmedKeys.delete(key);
    }
    this.evaluate();
  }

  /**
   * 某个剂次已被签到 / 跳过。
   * 注意：这里刻意**不**从 alarmedKeys 里删除该剂次 —— 若调用方之后又用旧快照
   * 调 update()（该剂次仍是 pending），引擎不会立刻重开 3 轮。alarmedKeys 会在
   * 下一次 update() 时按「已不在 pending」自动回收。
   */
  resolve(key) {
    this.pending.delete(key);
    const ep = this.episode;
    if (ep && !ep.resolved.has(key) && ep.doseKeys.includes(key)) {
      ep.resolved.add(key);
      if (this.settings.silenceOnCheckIn) this.stopRingNow();
      if (ep.doseKeys.every((k) => ep.resolved.has(k))) {
        this.finish('checked');
        return;
      }
    }
    this.evaluate();
  }

  /** 手动关闭铃声：本轮结束，10 分钟后（若还没签到）重新开始 3 轮 */
  mute() {
    const ep = this.episode;
    if (!ep) {
      this.stopRingNow();
      this.audioEndsAt = 0;
      this.emitPresent();
      return null;
    }
    const now = this.now();
    this.stopRingNow();
    ep.mutedAt = now;
    ep.phase = 'snooze';
    ep.snoozeUntil = now + Math.max(1000, Number(this.settings.snoozeMs) || DEFAULTS.snoozeMs);
    ep.ringUntil = 0;
    this.emitPresent();
    this.schedule();
    return ep.snoozeUntil;
  }

  /** 仅静音（不改变提醒节奏），用于「铃声还在响但我只想安静」的场景 */
  silence() {
    this.stopRingNow();
    const ep = this.episode;
    if (ep && ep.phase === 'ringing') {
      ep.phase = 'gap';
      ep.ringUntil = 0;
    }
    this.emitPresent();
  }

  /**
   * 抑制某个剂次的自动响铃（例如用户撤销签到后，不希望它立刻又响）。
   * 注意：与 resolve 相反，它只影响自动触发的补响，不影响手动/事件触发的提醒。
   */
  suppress(key) {
    if (key) this.alarmedKeys.add(key);
  }

  /**
   * 强制对指定剂次立即开始一轮提醒（用于「关闭铃声 10 分钟后仍未签到」的续催，
   * 以及页面刷新后恢复未完成的续催节奏）。
   */
  forceAlert(keys = []) {
    const list = (Array.isArray(keys) ? keys : [keys]).filter((key) => this.pending.has(key));
    if (!list.length) return false;
    for (const key of list) this.alarmedKeys.delete(key);
    if (this.episode) return false;
    this.startEpisode(this.now(), list, 'force');
    return true;
  }

  /** 由页面的 1 秒心跳驱动，幂等 */
  tick() {
    this.evaluate();
  }

  /** 当前是否正在响铃 */
  isRinging() {
    return this.audioEndsAt > this.now();
  }

  /** 供 UI 渲染的快照 */
  snapshot() {
    const now = this.now();
    const ep = this.episode;
    const ringing = this.audioEndsAt > now;
    const doses = ep ? ep.doseKeys.map((k) => this.pending.get(k)).filter(Boolean) : [];
    return {
      visible: !!ep,
      ringing,
      ringEndsAt: ringing ? this.audioEndsAt : 0,
      ringRemainingMs: ringing ? this.audioEndsAt - now : 0,
      phase: ep ? ep.phase : 'idle',
      round: ep ? ep.roundsFired : 0,
      maxRounds: ep ? ep.maxRounds : this.settings.maxRounds,
      muted: ep ? !!ep.mutedAt : false,
      snoozeUntil: ep && ep.phase === 'snooze' ? ep.snoozeUntil : 0,
      snoozeRemainingMs: ep && ep.phase === 'snooze' ? Math.max(0, ep.snoozeUntil - now) : 0,
      startedAt: ep ? ep.startedAt : 0,
      episodeId: ep ? ep.id : '',
      doses,
    };
  }

  dispose() {
    if (this.timer) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  /* ---------------------------------------------------------------- */
  /* 状态机                                                            */
  /* ---------------------------------------------------------------- */

  evaluate() {
    const now = this.now();

    // 铃声自然结束
    if (this.audioEndsAt && now >= this.audioEndsAt) {
      this.audioEndsAt = 0;
    }

    const ep = this.episode;
    if (ep) {
      // 到点却还没进入提醒集的新剂次，直接合并进当前提醒集
      // （例如两种药同一时刻；或「关闭铃声等待续催」期间另一种药到点，
      //  合并后会在续催那一轮一起提醒，不会漏掉）
      this.collectDueInto(ep, now);

      // 铃声结束后进入等待下一轮
      if (ep.ringUntil && now >= ep.ringUntil) {
        ep.ringUntil = 0;
        ep.phase = 'gap';
        this.safeStopRing();
      }

      const unresolved = ep.doseKeys.filter((k) => !ep.resolved.has(k) && this.pending.has(k));

      if (unresolved.length === 0) {
        this.finish('checked');
        return;
      }

      if (ep.phase === 'snooze') {
        if (now >= ep.snoozeUntil) {
          // 关闭铃声 10 分钟后仍未签到 -> 全新一轮 3 次提醒
          const keys = unresolved;
          this.episode = null;
          this.finishEpisode(ep, 're-alert');
          this.startEpisode(now, keys, 're-alert');
          return;
        }
      } else if (ep.roundsFired < ep.maxRounds && now >= (ep.nextRoundAt || 0)) {
        this.startRound(now);
      } else if (ep.roundsFired >= ep.maxRounds && !ep.ringUntil) {
        // 三轮都响过了，仍没人签到：停止响铃，剂次留给「待补签」
        this.finish('exhausted');
        return;
      }
    }

    if (!this.episode) {
      const due = this.dueDoses(now);
      if (due.length) this.startEpisode(now, due.map((d) => d.key), 'due');
    }

    this.schedule();
    this.emitPresent();
  }

  /** 当前到点且在补响窗口内、且还没被本轮闹铃提醒过的待服剂次 */
  dueDoses(now = this.now()) {
    const catchUpMs = resolveCatchUpMs(this.settings.catchUpMs);
    return [...this.pending.values()]
      .filter(
        (d) =>
          d.scheduledAt <= now &&
          d.scheduledAt > now - catchUpMs &&
          !this.alarmedKeys.has(d.key)
      )
      .sort((a, b) => a.scheduledAt - b.scheduledAt);
  }

  collectDueInto(ep, now) {
    const due = this.dueDoses(now);
    for (const dose of due) {
      if (!ep.doseKeys.includes(dose.key)) {
        ep.doseKeys.push(dose.key);
        this.alarmedKeys.add(dose.key);
      }
    }
  }

  startEpisode(now, keys, reason) {
    const maxRounds = clampInt(this.settings.maxRounds, 1, 10, DEFAULTS.maxRounds);
    for (const key of keys) this.alarmedKeys.add(key);
    this.episode = {
      id: uid('ep'),
      doseKeys: [...keys],
      resolved: new Set(),
      startedAt: now,
      reason: reason || 'due',
      phase: 'ringing',
      roundStarts: [],
      roundsFired: 0,
      ringUntil: 0,
      nextRoundAt: 0,
      mutedAt: 0,
      snoozeUntil: 0,
      maxRounds,
      status: 'active',
    };
    this.startRound(now);
  }

  startRound(now) {
    const ep = this.episode;
    if (!ep) return;
    const ringDurationMs = clampInt(this.settings.ringDurationMs, 1000, 60000, DEFAULTS.ringDurationMs);
    const gapMs = clampInt(this.settings.roundGapMs, 10000, 3600000, DEFAULTS.roundGapMs);

    ep.roundsFired += 1;
    ep.roundStarts.push(now);
    ep.phase = 'ringing';
    ep.ringUntil = now + ringDurationMs;
    ep.nextRoundAt = now + gapMs;
    this.audioEndsAt = ep.ringUntil;

    const doses = ep.doseKeys.map((k) => this.pending.get(k)).filter(Boolean);
    this.safeRing(ringDurationMs, { round: ep.roundsFired, maxRounds: ep.maxRounds });
    if (this.settings.vibrate !== false) {
      this.safeVibrate([500, 200, 500, 200, 500]);
    }
    this.safeNotify({
      title: '💊 该吃药了',
      body: describeDoses(doses),
      round: ep.roundsFired,
      maxRounds: ep.maxRounds,
      episodeId: ep.id,
      doseKeys: [...ep.doseKeys],
      tag: 'dose-alarm',
    });
    this.emitPresent(true);
    // 保证「关闭铃声后续催」等从 evaluate 外部进入的新一轮，也会重新安排下一次唤醒
    this.schedule();
  }

  finish(status) {
    const ep = this.episode;
    if (!ep) return;
    this.episode = null;
    // 已签到/已超轮次：铃声让 transport 自己自然结束（10 秒规则）；
    // 但「签到后立即静音」或「三轮已过」时不需要额外动作。
    if (status === 'exhausted') this.safeStopRing();
    this.finishEpisode(ep, status);
    this.schedule();
    this.emitPresent(true);
  }

  finishEpisode(ep, status) {
    ep.status = status;
    ep.endedAt = this.now();
    this.lastEpisode = ep;
    try {
      this.onEpisodeEnd(ep);
    } catch (err) {
      console.error('[reminder] onEpisodeEnd 失败', err);
    }
  }

  stopRingNow() {
    this.audioEndsAt = 0;
    const ep = this.episode;
    if (ep) ep.ringUntil = 0;
    this.safeStopRing();
  }

  /* ---------------------------------------------------------------- */
  /* 定时唤醒                                                          */
  /* ---------------------------------------------------------------- */

  nextEventAt() {
    const now = this.now();
    const ep = this.episode;
    const times = [];
    if (this.audioEndsAt > now) times.push(this.audioEndsAt);
    if (ep) {
      if (ep.phase === 'snooze') times.push(ep.snoozeUntil);
      else if (ep.roundsFired > 0 && ep.nextRoundAt > now) times.push(ep.nextRoundAt);
      if (ep.ringUntil > now) times.push(ep.ringUntil);
    } else {
      for (const dose of this.pending.values()) {
        if (dose.scheduledAt > now) times.push(dose.scheduledAt);
      }
    }
    const future = times.filter((t) => Number.isFinite(t) && t > now);
    return future.length ? Math.min(...future) : null;
  }

  schedule() {
    if (this.timer) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
    const at = this.nextEventAt();
    if (!at) return;
    const delay = Math.max(20, Math.min(at - this.now(), 2147000000));
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.evaluate();
    }, delay);
  }

  /* ---------------------------------------------------------------- */
  /* 安全调用 transport / 状态派发                                      */
  /* ---------------------------------------------------------------- */

  safeRing(ms, meta) {
    try {
      this.transport.ring?.(ms, meta);
    } catch (err) {
      console.error('[reminder] ring 失败', err);
    }
  }

  safeStopRing() {
    try {
      this.transport.stopRing?.();
    } catch (err) {
      console.error('[reminder] stopRing 失败', err);
    }
  }

  safeVibrate(pattern) {
    try {
      this.transport.vibrate?.(pattern);
    } catch (err) {
      /* 忽略：部分浏览器不支持震动 */
    }
  }

  safeNotify(payload) {
    try {
      this.transport.notify?.(payload);
    } catch (err) {
      console.error('[reminder] notify 失败', err);
    }
  }

  emitPresent(force = false) {
    const snap = this.snapshot();
    const signature = [
      snap.visible,
      snap.ringing,
      snap.phase,
      snap.round,
      snap.episodeId,
      snap.doses.map((d) => d.key).join(','),
      Math.ceil(snap.snoozeRemainingMs / 1000),
    ].join('|');
    if (!force && signature === this._presentSignature) {
      // 剩余秒数变化也要刷新 UI（铃声倒计时）
      this.onPresent(snap);
      return;
    }
    this._presentSignature = signature;
    this.onPresent(snap);
    try {
      this.transport.present?.(snap);
    } catch (err) {
      console.error('[reminder] present 失败', err);
    }
  }
}

/* -------------------------------------------------------------------- */

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * 解析「补响窗口」。
 *  - 未设置 / 非法 -> 用默认 30 分钟；
 *  - 显式设为 0（设置页允许 0 = 不补历史）-> 只留 60 秒心跳宽容，
 *    保证「刚好到点」的剂次不会因为 `scheduledAt > now` 的严格比较而永不响。
 */
function resolveCatchUpMs(value) {
  const raw = Number(value);
  if (!Number.isFinite(raw) || raw === null) return DEFAULTS.catchUpMs;
  if (raw <= 0) return 60 * 1000;
  return raw;
}

function describeDoses(doses) {
  if (!doses || !doses.length) return '请打开小程序完成用药签到';
  const names = doses.map((d) => `${d.name} ${d.dose}`).join('、');
  const first = doses[0];
  return `计划 ${formatTime(first.scheduledAt)} · ${names}`;
}

export { doseKey };
