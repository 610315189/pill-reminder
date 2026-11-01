/**
 * tests/reminder.test.mjs —— js/reminder.js（ReminderEngine）状态机单元测试
 *
 * 全部使用「虚拟时钟」注入：
 *   - now()             返回可控时间戳；
 *   - setTimer(fn, ms)  记录回调与到期时刻，由测试手动推进时间；
 *   - clearTimer(id)    移除登记；
 *   - transport.ring / stopRing / vibrate / notify / present 全部用记录器替身。
 * 绝不使用真实 setTimeout 等待。
 *
 * 两种推进方式（需求允许任一）：
 *   1. tickAt(t)：把虚拟时间设到 t 并调用 engine.tick()（页面的 1 秒心跳模型）；
 *   2. advanceTo(t)：按到期顺序触发已登记的 timer 回调（引擎自走模型）。
 *
 * 运行：node --test tests/  （在项目根目录）
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULTS, doseKey, formatDateKey, formatTime } from '../js/schedule.js';
import { ReminderEngine } from '../js/reminder.js';

/** 基准时刻：本地 2026-11-01 08:00:00（剂次计划时间） */
const BASE = new Date(2026, 10, 1, 8, 0, 0, 0).getTime();
const MIN = 60_000;

function doseAt(scheduledAt, overrides = {}) {
  const medId = overrides.medId || 'med_a';
  const scheduled = overrides.scheduledAt ?? scheduledAt;
  return {
    key: doseKey(medId, scheduled),
    medId,
    name: '阿司匹林',
    dose: '1 片',
    note: '',
    color: '#0e9f6e',
    scheduledAt: scheduled,
    dateKey: formatDateKey(scheduled),
    time: formatTime(scheduled),
    status: 'pending',
    log: null,
    ...overrides,
  };
}

/**
 * 创建注入虚拟时钟 / 定时器 / transport 的引擎测试夹具。
 * @param {{settings?: Object, alarmedKeys?: string[]}} [options]
 */
function createHarness({ settings = {}, alarmedKeys = [] } = {}) {
  let now = BASE;
  let timerSeq = 0;
  const timers = new Map();
  const ringCalls = [];
  const stopRingCalls = [];
  const vibrateCalls = [];
  const notifyCalls = [];
  const presentCalls = [];
  const episodesEnded = [];

  const engine = new ReminderEngine({
    settings,
    alarmedKeys,
    now: () => now,
    setTimer: (fn, ms) => {
      const id = ++timerSeq;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
    transport: {
      ring: (ms, meta) => ringCalls.push({ ms, meta, at: now }),
      stopRing: () => stopRingCalls.push({ at: now }),
      vibrate: (pattern) => vibrateCalls.push({ pattern, at: now }),
      notify: (payload) => notifyCalls.push({ payload, at: now }),
      present: (snap) => presentCalls.push({ snap, at: now }),
    },
    onEpisodeEnd: (ep) => episodesEnded.push(ep),
  });

  const harness = {
    engine,
    ringCalls,
    stopRingCalls,
    vibrateCalls,
    notifyCalls,
    presentCalls,
    episodesEnded,
    timers,
    get now() {
      return now;
    },
    setTime(t) {
      now = t;
    },
    /** 虚拟时间直接跳到 t，然后走一次页面心跳 */
    tickAt(t) {
      now = t;
      engine.tick();
    },
    /** 按到期顺序触发所有 at <= t 的定时器（引擎自走模型） */
    advanceTo(t) {
      let guard = 0;
      for (;;) {
        let pick = null;
        for (const [id, item] of timers) {
          if (item.at > t) continue;
          if (!pick || item.at < pick.item.at || (item.at === pick.item.at && id < pick.id)) {
            pick = { id, item };
          }
        }
        if (!pick) break;
        if (++guard > 10_000) throw new Error('定时器推进次数异常：疑似调度死循环');
        timers.delete(pick.id);
        if (pick.item.at > now) now = pick.item.at;
        pick.item.fn();
      }
      if (t > now) now = t;
    },
  };
  return harness;
}

/* ================================================================== */
/* 1. 到点立即响铃，10 秒，第 1 轮                                      */
/* ================================================================== */

test('到点立即响铃一次：ring(10000, {round:1,maxRounds:3})，episode 建立', () => {
  const h = createHarness();
  h.engine.update([doseAt(BASE)]);

  assert.equal(h.ringCalls.length, 1);
  assert.equal(h.ringCalls[0].ms, DEFAULTS.ringDurationMs); // 10000ms
  assert.equal(h.ringCalls[0].ms, 10_000);
  assert.equal(h.ringCalls[0].meta.round, 1);
  assert.equal(h.ringCalls[0].meta.maxRounds, 3);
  assert.equal(h.ringCalls[0].at, BASE); // 到点立即响，没有延迟

  assert.ok(h.engine.episode);
  assert.equal(h.engine.episode.phase, 'ringing');
  assert.equal(h.engine.episode.roundsFired, 1);
  assert.equal(h.engine.isRinging(), true);

  const snap = h.engine.snapshot();
  assert.equal(snap.visible, true);
  assert.equal(snap.ringing, true);
  assert.equal(snap.round, 1);
  assert.equal(snap.maxRounds, 3);
  assert.equal(snap.ringRemainingMs, 10_000);
  assert.equal(snap.doses.length, 1);
  assert.equal(snap.doses[0].key, doseKey('med_a', BASE));

  // 同一时刻重复 tick / update 不应重复响铃
  h.engine.tick();
  h.engine.tick();
  h.engine.update([doseAt(BASE)]);
  assert.equal(h.ringCalls.length, 1);
});

test('未到点不响；到点那一刻的 tick 立即响铃', () => {
  const h = createHarness();
  const scheduled = BASE + 5 * MIN;
  h.engine.update([doseAt(scheduled)]);
  assert.equal(h.ringCalls.length, 0);
  assert.equal(h.engine.episode, null);

  h.tickAt(scheduled - 1);
  assert.equal(h.ringCalls.length, 0);
  assert.equal(h.engine.episode, null);

  h.tickAt(scheduled);
  assert.equal(h.ringCalls.length, 1);
  assert.equal(h.ringCalls[0].ms, 10_000);
  assert.equal(h.ringCalls[0].at, scheduled);
});

test('非 pending 剂次（已签到/已跳过）不会触发响铃', () => {
  const h = createHarness();
  h.engine.update([doseAt(BASE, { status: 'taken' }), doseAt(BASE + 1, { status: 'skipped' })]);
  assert.equal(h.ringCalls.length, 0);
  assert.equal(h.engine.episode, null);
});

test('同一时刻的多种药合并为同一个提醒集，只响一次', () => {
  const h = createHarness();
  const a = doseAt(BASE);
  const b = doseAt(BASE, { medId: 'med_b', name: '维生素C' });
  h.engine.update([a, b]);

  assert.equal(h.ringCalls.length, 1);
  assert.equal(h.engine.episode.doseKeys.length, 2);
  assert.equal(h.engine.snapshot().doses.length, 2);
});

/* ================================================================== */
/* 2. 每 5 分钟一轮、共 3 轮；第 3 轮结束后的 exhausted                  */
/* ================================================================== */

test('三轮节奏：t=0 / t=5min / t=10min 各响一次，第 3 轮结束后不再响并 exhausted', () => {
  const h = createHarness();
  const dose = doseAt(BASE);
  h.engine.update([dose]);

  // t=0 第 1 轮
  assert.equal(h.ringCalls.length, 1);

  // t=10s 本轮铃声自然结束；t=4min 无新铃
  h.tickAt(BASE + 10_000);
  h.tickAt(BASE + 4 * MIN);
  assert.equal(h.ringCalls.length, 1);

  // t=5min 第 2 轮
  h.tickAt(BASE + 5 * MIN);
  assert.equal(h.ringCalls.length, 2);
  assert.equal(h.ringCalls[1].meta.round, 2);
  assert.equal(h.ringCalls[1].ms, 10_000);

  // t=5min+10s 本轮结束；t=9min 无新铃
  h.tickAt(BASE + 5 * MIN + 10_000);
  h.tickAt(BASE + 9 * MIN);
  assert.equal(h.ringCalls.length, 2);

  // t=10min 第 3 轮
  h.tickAt(BASE + 10 * MIN);
  assert.equal(h.ringCalls.length, 3);
  assert.equal(h.ringCalls[2].meta.round, 3);
  assert.equal(h.ringCalls[2].ms, 10_000);

  // 第 3 个 10 秒铃声还没结束：提醒集仍在，尚未 exhausted
  h.tickAt(BASE + 10 * MIN + 5_000);
  assert.ok(h.engine.episode);
  assert.equal(h.engine.lastEpisode, null);

  // 第 3 轮铃声自然结束后：episode 结束、status='exhausted'、onEpisodeEnd 回调
  h.tickAt(BASE + 10 * MIN + 10_000);
  assert.equal(h.engine.episode, null);
  assert.equal(h.engine.isRinging(), false);
  assert.equal(h.episodesEnded.length, 1);
  assert.equal(h.episodesEnded[0].status, 'exhausted');
  assert.equal(h.engine.lastEpisode.status, 'exhausted');
  assert.equal(h.engine.lastEpisode.roundsFired, 3);
  assert.equal(h.engine.snapshot().visible, false);

  // 之后（15min / 20min / 1h / 2h）不再响
  for (const t of [15, 20, 60, 120]) h.tickAt(BASE + t * MIN);
  assert.equal(h.ringCalls.length, 3);
  assert.equal(h.engine.episode, null);
  assert.equal(h.episodesEnded.length, 1);

  // 三轮各自响起的时刻严格为 0 / 5min / 10min
  assert.deepEqual(
    h.ringCalls.map((c) => c.at - BASE),
    [0, 5 * MIN, 10 * MIN]
  );
});

test('第 3 轮结束后剂次仍 pending，但已被 alarmedKeys 记住（留给待补签）', () => {
  const h = createHarness();
  const dose = doseAt(BASE);
  h.engine.update([dose]);
  h.tickAt(BASE + 5 * MIN);
  h.tickAt(BASE + 10 * MIN);
  h.tickAt(BASE + 10 * MIN + 10_000);

  assert.equal(h.engine.episode, null);
  assert.equal(h.engine.alarmedKeys.has(dose.key), true);
  // 仍然 pending（没有替产品签到），但不会再自动响
  h.tickAt(BASE + 20 * MIN);
  assert.equal(h.ringCalls.length, 3);
});

/* ================================================================== */
/* 3. 响铃期间签到                                                      */
/* ================================================================== */

test('响铃期间签到（silenceOnCheckIn=false）：不掐断当前 10 秒铃声，后续轮次不再响', () => {
  const h = createHarness();
  const dose = doseAt(BASE);
  h.engine.update([dose]);

  h.tickAt(BASE + 3_000);
  assert.equal(h.engine.isRinging(), true);
  assert.equal(h.stopRingCalls.length, 0);

  h.engine.resolve(dose.key);

  // 当前这 10 秒铃声不被打断
  assert.equal(h.stopRingCalls.length, 0);
  assert.equal(h.engine.isRinging(), true);
  assert.equal(h.engine.snapshot().ringRemainingMs, 7_000);

  // 提醒集结束，status='checked'
  assert.equal(h.engine.episode, null);
  assert.equal(h.engine.lastEpisode.status, 'checked');
  assert.equal(h.episodesEnded.length, 1);
  assert.equal(h.episodesEnded[0].status, 'checked');

  // 后续心跳：铃声自然结束，5/10 分钟不再响
  h.tickAt(BASE + 10_000);
  h.tickAt(BASE + 5 * MIN);
  h.tickAt(BASE + 10 * MIN);
  assert.equal(h.ringCalls.length, 1);
  assert.equal(h.engine.isRinging(), false);
});

test('响铃期间签到（silenceOnCheckIn=true）：立刻 stopRing，后续不再响', () => {
  const h = createHarness({ settings: { silenceOnCheckIn: true } });
  const dose = doseAt(BASE);
  h.engine.update([dose]);

  h.tickAt(BASE + 3_000);
  assert.equal(h.stopRingCalls.length, 0);

  h.engine.resolve(dose.key);
  assert.equal(h.stopRingCalls.length, 1); // 立即停铃
  assert.equal(h.engine.isRinging(), false);
  assert.equal(h.engine.episode, null);
  assert.equal(h.episodesEnded[0].status, 'checked');

  h.tickAt(BASE + 5 * MIN);
  h.tickAt(BASE + 10 * MIN);
  assert.equal(h.ringCalls.length, 1);
});

test('一个提醒集里多种药：逐个签到，全部签完才结束', () => {
  const h = createHarness();
  const a = doseAt(BASE);
  const b = doseAt(BASE, { medId: 'med_b', name: '维生素C' });
  h.engine.update([a, b]);
  assert.equal(h.ringCalls.length, 1);

  h.engine.resolve(a.key);
  assert.ok(h.engine.episode, '还有未签到的药，提醒集应继续');
  assert.equal(h.engine.episode.resolved.has(a.key), true);

  h.engine.resolve(b.key);
  assert.equal(h.engine.episode, null);
  assert.equal(h.engine.lastEpisode.status, 'checked');
});

/* ================================================================== */
/* 4. 手动 mute() + 10 分钟后 re-alert                                  */
/* ================================================================== */

test('mute()：立刻 stopRing，10 分钟内不响；到点未签到则自动 re-alert「10 秒 × 3 轮」', () => {
  const h = createHarness();
  const dose = doseAt(BASE);
  h.engine.update([dose]);

  h.tickAt(BASE + 2_000);
  const snoozeUntil = h.engine.mute();

  assert.equal(snoozeUntil, BASE + 2_000 + 10 * MIN);
  assert.equal(h.stopRingCalls.length, 1); // 立刻停铃
  assert.equal(h.engine.isRinging(), false);
  assert.equal(h.engine.episode.phase, 'snooze');
  assert.equal(h.engine.snapshot().snoozeRemainingMs, 10 * MIN);
  assert.equal(h.engine.snapshot().phase, 'snooze');

  // 10 分钟之内不响
  h.tickAt(BASE + 5 * MIN);
  h.tickAt(BASE + 9 * MIN);
  assert.equal(h.ringCalls.length, 1);

  // 10 分钟到点 -> 新一轮第 1 次
  h.tickAt(snoozeUntil);
  assert.equal(h.ringCalls.length, 2);
  assert.equal(h.ringCalls[1].ms, 10_000);
  assert.equal(h.ringCalls[1].meta.round, 1);
  assert.equal(h.engine.episode.phase, 'ringing');
  assert.equal(h.episodesEnded.length, 1);
  assert.equal(h.episodesEnded[0].status, 're-alert');

  // re-alert 继续「10 秒 × 3 轮」
  h.tickAt(snoozeUntil + 10_000);
  h.tickAt(snoozeUntil + 5 * MIN);
  assert.equal(h.ringCalls.length, 3);
  assert.equal(h.ringCalls[2].meta.round, 2);

  h.tickAt(snoozeUntil + 5 * MIN + 10_000);
  h.tickAt(snoozeUntil + 10 * MIN);
  assert.equal(h.ringCalls.length, 4);
  assert.equal(h.ringCalls[3].meta.round, 3);

  // 第 3 轮结束后 exhausted，之后不再响
  h.tickAt(snoozeUntil + 10 * MIN + 10_000);
  assert.equal(h.engine.episode, null);
  assert.equal(h.episodesEnded.length, 2);
  assert.deepEqual(
    h.episodesEnded.map((ep) => ep.status),
    ['re-alert', 'exhausted']
  );
  h.tickAt(snoozeUntil + 30 * MIN);
  assert.equal(h.ringCalls.length, 4);
});

test('mute() 后 10 分钟内签到：不再 re-alert，也不再响', () => {
  const h = createHarness();
  const dose = doseAt(BASE);
  h.engine.update([dose]);

  h.tickAt(BASE + 2_000);
  const snoozeUntil = h.engine.mute();
  assert.equal(h.stopRingCalls.length, 1);

  h.tickAt(BASE + 60_000);
  h.engine.resolve(dose.key);
  assert.equal(h.engine.episode, null);
  assert.equal(h.engine.lastEpisode.status, 'checked');

  h.tickAt(snoozeUntil);
  h.tickAt(snoozeUntil + 5 * MIN);
  h.tickAt(snoozeUntil + 10 * MIN);
  assert.equal(h.ringCalls.length, 1);
  assert.equal(h.engine.episode, null);
});

test('mute() 在没有提醒集时返回 null 且不抛错', () => {
  const h = createHarness();
  const result = h.engine.mute();
  assert.equal(result, null);
  assert.equal(h.ringCalls.length, 0);
});

/* ================================================================== */
/* 5. 签到后不再响 + alarmedKeys 跨实例生效                             */
/* ================================================================== */

test('alarmedKeys：三轮响完（exhausted）后，新引擎（模拟刷新页面）不会对同一剂次再自动响', () => {
  // 第一个引擎：把三轮全部响完
  const h1 = createHarness();
  const dose = doseAt(BASE);
  h1.engine.update([dose]);
  h1.tickAt(BASE + 5 * MIN);
  h1.tickAt(BASE + 10 * MIN);
  h1.tickAt(BASE + 10 * MIN + 10_000);
  assert.equal(h1.ringCalls.length, 3);
  assert.equal(h1.engine.episode, null);

  const alarmedKeys = [...h1.engine.alarmedKeys];
  assert.deepEqual(alarmedKeys, [dose.key]);

  // 刷新页面：新引擎带着持久化的 alarmedKeys 构建；剂次仍是 pending
  const h2 = createHarness({ alarmedKeys });
  h2.setTime(BASE + 15 * MIN);
  h2.engine.update([doseAt(BASE)]);

  assert.equal(h2.ringCalls.length, 0);
  assert.equal(h2.engine.episode, null);
  assert.equal(h2.engine.snapshot().visible, false);

  // 即使仍在 30 分钟补响窗口内，之后的 tick 也不应重新启动闹铃
  h2.tickAt(BASE + 20 * MIN);
  assert.equal(h2.ringCalls.length, 0);
  assert.equal(h2.engine.episode, null);
});

test('suppress()：撤销签到后重新变成 pending 的剂次不会被自动补响', () => {
  const h = createHarness();
  const dose = doseAt(BASE);
  h.engine.update([dose]);
  h.engine.resolve(dose.key); // 签到（提醒集结束）
  assert.equal(h.engine.episode, null);

  h.engine.suppress(dose.key); // 撤销签到：抑制自动补响
  h.engine.update([doseAt(BASE)]); // 剂次重新变为 pending
  assert.equal(h.ringCalls.length, 1); // 只有最初的那一次
  assert.equal(h.engine.episode, null);
});

/* ================================================================== */
/* 6. catchUpMs 补响窗口                                                */
/* ================================================================== */

test('catchUpMs：到点 30 分钟内的 pending 剂次会自动补响', () => {
  const h = createHarness();
  h.setTime(BASE);
  h.engine.update([doseAt(BASE - 10 * MIN)]);
  assert.equal(h.ringCalls.length, 1);
  assert.equal(h.ringCalls[0].ms, 10_000);
  assert.equal(h.engine.snapshot().visible, true);
});

test('catchUpMs：到点超过 30 分钟的 pending 剂次不会自动响', () => {
  const h = createHarness();
  // 正好 30 分钟（边界，属于「不再补响」一侧）
  h.engine.update([doseAt(BASE - 30 * MIN)]);
  assert.equal(h.ringCalls.length, 0);
  assert.equal(h.engine.episode, null);

  // 30 分钟零 1 毫秒
  const h2 = createHarness();
  h2.engine.update([doseAt(BASE - 30 * MIN - 1)]);
  assert.equal(h2.ringCalls.length, 0);
  assert.equal(h2.engine.episode, null);

  // 31 分钟 / 2 小时：都不响
  const h3 = createHarness();
  h3.engine.update([doseAt(BASE - 31 * MIN), doseAt(BASE - 120 * MIN)]);
  assert.equal(h3.ringCalls.length, 0);
  assert.equal(h3.engine.episode, null);
  assert.equal(h3.engine.dueDoses().length, 0);
});

/* ================================================================== */
/* 7. 引擎自走（只靠注入的 setTimer，不依赖外部 tick）                   */
/* ================================================================== */

test('定时器驱动：不调用 tick()，仅触发登记的 timer 也能完成 3 轮并 exhausted', () => {
  const h = createHarness();
  h.engine.update([doseAt(BASE)]);
  assert.equal(h.ringCalls.length, 1);
  assert.notEqual(h.engine.timer, null); // 已登记「铃声结束」定时器

  h.advanceTo(BASE + 5 * MIN);
  assert.equal(h.ringCalls.length, 2);
  assert.equal(h.ringCalls[1].at, BASE + 5 * MIN);

  h.advanceTo(BASE + 10 * MIN);
  assert.equal(h.ringCalls.length, 3);
  assert.equal(h.ringCalls[2].at, BASE + 10 * MIN);

  h.advanceTo(BASE + 10 * MIN + 10_000);
  assert.equal(h.ringCalls.length, 3);
  assert.equal(h.engine.episode, null);
  assert.equal(h.episodesEnded[0].status, 'exhausted');
  // 结束后没有残留定时器（无定时器泄漏）
  assert.equal(h.engine.timer, null);
  assert.equal(h.timers.size, 0);
});

/* ------------------------------------------------------------------ */
/* 7b. 从 evaluate 之外进入的新一轮，也必须能自行续排定时器（回归）       */
/* ------------------------------------------------------------------ */

test('回归：mute -> re-alert 之后引擎自行续排定时器，不依赖外部 tick 也能响完新一轮 3 轮', () => {
  // 产品修复点：startRound() 末尾会调用 schedule()，否则 re-alert 分支在
  // evaluate() 里 return 后没有登记任何唤醒（后台/无心跳时第 2、3 轮不响）。
  const h = createHarness();
  h.engine.update([doseAt(BASE)]);

  h.advanceTo(BASE + 2_000);
  const snoozeUntil = h.engine.mute();
  h.advanceTo(snoozeUntil);

  assert.equal(h.ringCalls.length, 2); // re-alert 第 1 次已响
  assert.notEqual(h.engine.timer, null, 're-alert 后应登记下一次唤醒定时器');

  // 仅推进注入的定时器（不调用 tick）即可完成新一轮 3 轮
  h.advanceTo(snoozeUntil + 5 * MIN);
  assert.equal(h.ringCalls.length, 3);
  assert.equal(h.ringCalls[2].meta.round, 2);

  h.advanceTo(snoozeUntil + 10 * MIN);
  assert.equal(h.ringCalls.length, 4);
  assert.equal(h.ringCalls[3].meta.round, 3);

  h.advanceTo(snoozeUntil + 10 * MIN + 10_000);
  assert.equal(h.engine.episode, null);
  assert.equal(h.episodesEnded.at(-1).status, 'exhausted');
  assert.equal(h.timers.size, 0); // 结束后无残留定时器
});

test('forceAlert()：对超出补响窗口的 pending 剂次强制开一轮，并自行驱动 3 轮', () => {
  const h = createHarness();
  const late = doseAt(BASE - 31 * MIN); // 超过 30 分钟，不会自动补响
  h.engine.update([late]);
  assert.equal(h.ringCalls.length, 0);
  assert.equal(h.engine.episode, null);

  assert.equal(h.engine.forceAlert([late.key]), true);
  assert.equal(h.ringCalls.length, 1);
  assert.equal(h.ringCalls[0].meta.round, 1);
  assert.notEqual(h.engine.timer, null, 'forceAlert 后应登记唤醒定时器');
  // 已有提醒集时再次 forceAlert 返回 false
  assert.equal(h.engine.forceAlert([late.key]), false);

  h.advanceTo(BASE + 5 * MIN);
  assert.equal(h.ringCalls.length, 2);
  h.advanceTo(BASE + 10 * MIN);
  assert.equal(h.ringCalls.length, 3);
});

/* ------------------------------------------------------------------ */
/* 诊断用例：设置语义 bug（故意保留为失败用例，产品代码未改）            */
/* ------------------------------------------------------------------ */

test('【诊断】settings.catchUpMs=0（设置页允许的最小值）应表示「不补响」，而非回落到 30 分钟', () => {
  const h = createHarness({ settings: { catchUpMs: 0 } });
  h.setTime(BASE);
  h.engine.update([doseAt(BASE - 10 * MIN)]);

  // 期望：0 分钟窗口 -> 10 分钟前到点的剂次处于窗口外，不自动补响
  // 实际：dueDoses() 用 `Number(catchUpMs) || DEFAULTS.catchUpMs`，0 被当成未设置，
  //       回落到 30 分钟窗口，于是仍然响铃。
  assert.equal(h.engine.dueDoses().length, 0, 'catchUpMs=0 时不应把 10 分钟前的剂次视为窗口内');
  assert.equal(h.ringCalls.length, 0);
});

/* ================================================================== */
/* 8. 杂项：dispose / 设置 / 快照                                       */
/* ================================================================== */

test('dispose()：清理已登记的定时器', () => {
  const h = createHarness();
  h.engine.update([doseAt(BASE)]);
  assert.notEqual(h.engine.timer, null);
  assert.ok(h.timers.size >= 1);

  h.engine.dispose();
  assert.equal(h.engine.timer, null);
  assert.equal(h.timers.size, 0);
});

test('setSettings()：更新设置后立即重新计算（改 ringDurationMs 生效于下一轮）', () => {
  const h = createHarness();
  h.engine.update([doseAt(BASE)]);
  assert.equal(h.ringCalls[0].ms, 10_000);

  h.engine.setSettings({ ringDurationMs: 3_000 });
  h.tickAt(BASE + 10_000);
  h.tickAt(BASE + 5 * MIN);
  assert.equal(h.ringCalls.length, 2);
  assert.equal(h.ringCalls[1].ms, 3_000);
});

test('snapshot()：空闲时 visible=false、phase=idle、maxRounds 取设置值', () => {
  const h = createHarness();
  const snap = h.engine.snapshot();
  assert.equal(snap.visible, false);
  assert.equal(snap.ringing, false);
  assert.equal(snap.phase, 'idle');
  assert.equal(snap.maxRounds, 3);
  assert.deepEqual(snap.doses, []);
});
