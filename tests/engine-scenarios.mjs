/**
 * 提醒引擎虚拟时钟自检（开发期用手写脚本，独立于 tests/ 下的正式单测）
 * 运行：node .testtools/engine-quick.mjs
 */
import { ReminderEngine } from '../js/reminder.js';
import { DEFAULTS } from '../js/schedule.js';

const BASE = new Date(2026, 10, 1, 8, 0, 0, 0).getTime(); // 2026-11-01 08:00 本地
let now = BASE;

const timers = new Map();
let seq = 0;
const setTimer = (fn, ms) => {
  const id = ++seq;
  timers.set(id, { at: now + Math.max(0, ms), fn });
  return id;
};
const clearTimer = (id) => timers.delete(id);

function advance(ms) {
  const target = now + ms;
  for (;;) {
    let next = null;
    for (const [id, timer] of timers) {
      if (timer.at <= target && (!next || timer.at < next[1].at)) next = [id, timer];
    }
    if (!next) break;
    timers.delete(next[0]);
    now = next[1].at;
    next[1].fn();
  }
  now = target;
}

function makeHarness(settings = {}) {
  const events = [];
  const transport = {
    ring: (ms, meta) => events.push({ type: 'ring', at: now - BASE, ms, round: meta?.round }),
    stopRing: () => events.push({ type: 'stop', at: now - BASE }),
    vibrate: () => {},
    notify: () => events.push({ type: 'notify', at: now - BASE }),
    present: () => {},
  };
  const engine = new ReminderEngine({
    settings: { ...DEFAULTS, ...settings },
    transport,
    now: () => now,
    setTimer,
    clearTimer,
  });
  const ended = [];
  engine.onEpisodeEnd = (ep) => ended.push({ status: ep.status, rounds: ep.roundsFired, at: now - BASE });
  return { engine, events, ended };
}

const dose = (key, offset = 0) => ({
  key,
  medId: 'm1',
  name: '测试药',
  dose: '1 片',
  scheduledAt: BASE + offset,
  status: 'pending',
});

function rings(events) {
  return events.filter((e) => e.type === 'ring').map((e) => (e.at / 1000).toFixed(0) + 's');
}

let failures = 0;
const check = (name, cond, extra = '') => {
  if (cond) console.log(`  ✔ ${name}`);
  else {
    failures++;
    console.log(`  ✘ ${name} ${extra}`);
  }
};

/* ---------------- 场景 1：默认三轮 ---------------- */
console.log('\n场景 1：到点响铃 → 10 秒 → 每 5 分钟一轮共 3 轮 → 三轮结束停止');
now = BASE;
timers.clear();
{
  const { engine, events, ended } = makeHarness();
  engine.update([dose('d1')]);
  check('t=0 立刻响铃', events[0]?.type === 'ring', JSON.stringify(events));
  check('铃声时长 10000ms', events[0]?.ms === 10000, String(events[0]?.ms));
  advance(1000);
  check('响铃期间 1 秒后仍在响', engine.isRinging());
  advance(9000);
  check('10 秒后自动停', !engine.isRinging());
  advance(5 * 60 * 1000 - 10000);
  check('第 2 轮在 5 分钟处响', rings(events).join(',') === '0s,300s', rings(events).join(','));
  advance(10 * 1000);
  advance(5 * 60 * 1000 - 10 * 1000);
  check('第 3 轮在 10 分钟处响', rings(events).join(',') === '0s,300s,600s', rings(events).join(','));
  advance(10 * 1000);
  check('第 3 轮响完后停止', ended.length === 1 && ended[0].status === 'exhausted', JSON.stringify(ended));
  check('三轮后没有第 4 次', rings(events).length === 3, rings(events).join(','));
  check('engine.episode 已清空', engine.episode === null);
  advance(30 * 60 * 1000);
  check('再过 30 分钟不会自己再响', rings(events).length === 3, rings(events).join(','));
}

/* ---------------- 场景 2：响铃中签到 ---------------- */
console.log('\n场景 2：响铃中签到 → 后续轮次取消，当前 10 秒不被掐断');
now = BASE;
timers.clear();
{
  const { engine, events, ended } = makeHarness();
  engine.update([dose('d1')]);
  advance(2000);
  const before = events.filter((e) => e.type === 'stop').length;
  engine.resolve('d1');
  engine.update([]);
  const after = events.filter((e) => e.type === 'stop').length;
  check('签到不会立刻 stopRing', before === after, `before=${before} after=${after}`);
  check('签到后仍认为在响铃', engine.isRinging());
  advance(8 * 1000);
  check('10 秒自然结束', !engine.isRinging());
  advance(20 * 60 * 1000);
  check('后续 5 / 10 分钟不再响', rings(events).length === 1, rings(events).join(','));
  check('结束原因为 checked', ended[0]?.status === 'checked', JSON.stringify(ended));
}

/* ---------------- 场景 3：silenceOnCheckIn ---------------- */
console.log('\n场景 3：silenceOnCheckIn=true 时，签到立刻静音');
now = BASE;
timers.clear();
{
  const { engine, events } = makeHarness({ silenceOnCheckIn: true });
  engine.update([dose('d1')]);
  advance(1000);
  engine.resolve('d1');
  check('签到立刻静音', events.some((e) => e.type === 'stop'), JSON.stringify(events));
  check('不再响铃', !engine.isRinging());
}

/* ---------------- 场景 4：关闭铃声后 10 分钟续催 ---------------- */
console.log('\n场景 4：关闭铃声 → 10 分钟内不响 → 未签到则再来 3 轮');
now = BASE;
timers.clear();
{
  const { engine, events, ended } = makeHarness();
  engine.update([dose('d1')]);
  advance(3000);
  const snoozeUntil = engine.mute();
  check('关闭铃声立即停响', !engine.isRinging());
  check('mute 返回 10 分钟后的时间', snoozeUntil === BASE + 3000 + 600000, String(snoozeUntil));
  advance(9 * 60 * 1000);
  check('9 分钟内一声不响', rings(events).length === 1, rings(events).join(','));
  advance(61 * 1000);
  check('10 分钟后续催响铃', rings(events).length === 2, rings(events).join(','));
  advance(5 * 60 * 1000);
  check('续催第 2 轮', rings(events).length === 3, rings(events).join(','));
  advance(5 * 60 * 1000);
  check('续催第 3 轮', rings(events).length === 4, rings(events).join(','));
  advance(10 * 1000);
  check('续催三轮后停止', ended.length === 2 && ended[1].status === 'exhausted', JSON.stringify(ended));
}

/* ---------------- 场景 5：关闭铃声后 10 分钟内签到 ---------------- */
console.log('\n场景 5：关闭铃声后、10 分钟到点前签到 → 不再续催');
now = BASE;
timers.clear();
{
  const { engine, events } = makeHarness();
  engine.update([dose('d1')]);
  advance(2000);
  engine.mute();
  advance(5 * 60 * 1000);
  engine.resolve('d1');
  engine.update([]);
  advance(30 * 60 * 1000);
  check('签到后不再续催', rings(events).length === 1, rings(events).join(','));
}

/* ---------------- 场景 6：刷新页面不重响 ---------------- */
console.log('\n场景 6：已提醒过的剂次，刷新页面（新引擎）不重响');
now = BASE;
timers.clear();
{
  const { engine, events, ended } = makeHarness();
  engine.update([dose('d1')]);
  advance(10 * 1000 + 60 * 1000);
  // 模拟页面刷新：新引擎，alarmedKeys 从持久化状态恢复
  const { engine: engine2, events: events2 } = (() => {
    const h = makeHarness();
    h.engine.alarmedKeys.add('d1');
    return h;
  })();
  engine2.update([dose('d1')]);
  advance(30 * 60 * 1000);
  check('刷新后不再自动响铃', events2.filter((e) => e.type === 'ring').length === 0, JSON.stringify(events2));
}

/* ---------------- 场景 7：补响窗口 ---------------- */
console.log('\n场景 7：补响窗口（默认 30 分钟）');
now = BASE + 31 * 60 * 1000;
timers.clear();
{
  const { engine, events } = makeHarness();
  engine.update([dose('d-old', 0)]); // 31 分钟前到点
  advance(2000);
  check('超过 30 分钟不自动补响', events.filter((e) => e.type === 'ring').length === 0, JSON.stringify(events));
}
now = BASE + 10 * 60 * 1000;
timers.clear();
{
  const { engine, events } = makeHarness();
  engine.update([dose('d-recent', 0)]); // 10 分钟前到点
  advance(2000);
  check('30 分钟内会立即补响', events.filter((e) => e.type === 'ring').length === 1, JSON.stringify(events));
}

/* ---------------- 场景 8：两种药同一时刻 ---------------- */
console.log('\n场景 8：两种药同一时刻到点 → 合成一次提醒');
now = BASE;
timers.clear();
{
  const { engine, events } = makeHarness();
  engine.update([dose('d1'), dose('d2')]);
  advance(1000);
  check('只响一次铃', events.filter((e) => e.type === 'ring').length === 1, JSON.stringify(events));
  const snap = engine.snapshot();
  check('面板里包含两种药', snap.doses.length === 2, JSON.stringify(snap.doses.map((d) => d.key)));
  engine.resolve('d1');
  engine.update([dose('d2')]);
  check('只签其中一种时提醒继续', engine.snapshot().visible === true);
  engine.resolve('d2');
  engine.update([]);
  check('全部签到后提醒结束', engine.snapshot().visible === false);
}

console.log(`\n结果：${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exit(failures === 0 ? 0 : 1);
