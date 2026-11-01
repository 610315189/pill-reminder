/**
 * stats-store.test.mjs —— 服务端用户统计存储的单元测试（零依赖）
 *
 * 验证：去重计数、每日曲线、在线窗口、持久化、坏文件恢复、
 *       过期清理、用户上限淘汰、非法 ID 归并。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  StatsStore,
  dayKey,
  DAY_MS,
  KEEP_DAYS,
  ONLINE_WINDOW_MS,
  deviceLabel,
} from '../server/stats-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.join(HERE, `.tmp-stats-${process.pid}-${Date.now()}`);
const BASE = new Date(2026, 10, 1, 9, 0, 0, 0).getTime();

let seq = 0;
async function makeStore(options = {}) {
  await fs.mkdir(TMP_ROOT, { recursive: true });
  seq += 1;
  const file = path.join(TMP_ROOT, `stats-${seq}-${Math.random().toString(36).slice(2, 7)}.json`);
  const store = new StatsStore({ file, saveDelay: 0, warn: () => {}, ...options });
  await store.load();
  return { store, file };
}

test.after(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

test('空数据：快照全部为 0，14 天曲线占位', async () => {
  const { store } = await makeStore({ now: () => BASE });
  const snapshot = store.snapshot();
  assert.equal(snapshot.totalUsers, 0);
  assert.equal(snapshot.totalVisits, 0);
  assert.equal(snapshot.totalPings, 0);
  assert.equal(snapshot.activeToday, 0);
  assert.equal(snapshot.online5min, 0);
  assert.equal(snapshot.newToday, 0);
  assert.equal(snapshot.days.length, 14);
  assert.equal(snapshot.days[13].day, dayKey(BASE));
  assert.deepEqual(snapshot.recent, []);
});

test('同一设备多次访问只算一个用户，访问次数累加', async () => {
  const { store } = await makeStore({ now: () => BASE });
  const first = store.record({ userId: 'u-aaaaaaaaaaaaaaaaaaaa', kind: 'visit', at: BASE, ua: 'Mozilla/5.0 (iPhone) Safari' });
  assert.equal(first.isNewUser, true);
  assert.equal(first.totalUsers, 1);

  const second = store.record({ userId: 'u-aaaaaaaaaaaaaaaaaaaa', kind: 'visit', at: BASE + 1000 });
  assert.equal(second.isNewUser, false);
  assert.equal(second.totalUsers, 1);

  const snapshot = store.snapshot();
  assert.equal(snapshot.totalUsers, 1);
  assert.equal(snapshot.totalVisits, 2);
  assert.equal(snapshot.activeToday, 1);
  assert.equal(snapshot.newToday, 1);
  assert.equal(snapshot.recent.length, 1);
  assert.match(snapshot.recent[0].device, /iOS/);
});

test('两个设备算两个用户', async () => {
  const { store } = await makeStore({ now: () => BASE });
  store.record({ userId: 'u-11111111111111111111', at: BASE });
  store.record({ userId: 'u-22222222222222222222', at: BASE + 10 });
  const snapshot = store.snapshot();
  assert.equal(snapshot.totalUsers, 2);
  assert.equal(snapshot.totalVisits, 2);
  // 最近活跃按 last 倒序
  assert.equal(snapshot.recent[0].last >= snapshot.recent[1].last, true);
});

test('心跳 ping 不计入访问次数，但会刷新最近活跃时间', async () => {
  const { store } = await makeStore({ now: () => BASE });
  store.record({ userId: 'u-33333333333333333333', kind: 'visit', at: BASE });
  store.record({ userId: 'u-33333333333333333333', kind: 'ping', at: BASE + 60_000 });
  const snapshot = store.snapshot();
  assert.equal(snapshot.totalVisits, 1);
  assert.equal(snapshot.totalPings, 1);
  assert.equal(snapshot.online5min, 1);
  assert.equal(snapshot.recent[0].pings, 1);
});

test('在线窗口：超过 5 分钟没有心跳就不算在线', async () => {
  let now = BASE;
  const { store } = await makeStore({ now: () => now });
  store.record({ userId: 'u-44444444444444444444', at: BASE });
  assert.equal(store.snapshot().online5min, 1);

  now = BASE + ONLINE_WINDOW_MS + 1000;
  const snapshot = store.snapshot();
  assert.equal(snapshot.online5min, 0);
  assert.equal(snapshot.activeToday, 1, '当天活跃仍应计入');
  assert.equal(snapshot.active7d, 1);
  assert.equal(snapshot.totalUsers, 1, '用户总数不因不活跃减少');
});

test('14 天曲线：每日访问次数与当日去重用户数正确', async () => {
  let now = BASE;
  const { store } = await makeStore({ now: () => now });
  store.record({ userId: 'u-55555555555555555555', at: BASE });
  store.record({ userId: 'u-55555555555555555555', at: BASE + 1000 });
  store.record({ userId: 'u-66666666666666666666', at: BASE + 2000 });
  now = BASE + 2 * DAY_MS;
  store.record({ userId: 'u-55555555555555555555', at: now });

  const snapshot = store.snapshot();
  const today = snapshot.days[13];
  const twoDaysAgo = snapshot.days[11];
  assert.equal(today.hits, 1);
  assert.equal(today.users, 1);
  assert.equal(twoDaysAgo.hits, 3);
  assert.equal(twoDaysAgo.users, 2);
  assert.equal(snapshot.days[0].hits, 0);
});

test('持久化：flush 后重新加载，数据完全恢复', async () => {
  const { store, file } = await makeStore({ now: () => BASE });
  store.record({ userId: 'u-77777777777777777777', at: BASE, ua: 'Android Chrome' });
  store.record({ userId: 'u-88888888888888888888', kind: 'ping', at: BASE + 50_000 });
  await store.flush();

  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(raw.visits, 1);
  assert.equal(raw.pings, 1);

  const again = new StatsStore({ file, saveDelay: 0, warn: () => {} });
  await again.load();
  const snapshot = again.snapshot();
  assert.equal(snapshot.totalUsers, 2);
  assert.equal(snapshot.totalVisits, 1);
  assert.equal(snapshot.totalPings, 1);
  assert.equal(snapshot.recent.length, 2);
});

test('flush 幂等：没有新数据时返回 false，且不重复写盘', async () => {
  const { store } = await makeStore({ now: () => BASE });
  store.record({ userId: 'u-99999999999999999999', at: BASE });
  assert.equal(await store.flush(), true);
  assert.equal(await store.flush(), false);
});

test('坏文件：读取失败时重新开始，并保留 .broken 备份', async () => {
  await fs.mkdir(TMP_ROOT, { recursive: true });
  const file = path.join(TMP_ROOT, `broken-${Date.now()}.json`);
  await fs.writeFile(file, 'this is not json', 'utf8');

  const store = new StatsStore({ file, saveDelay: 0, warn: () => {} });
  await store.load();
  assert.equal(store.snapshot().totalUsers, 0);

  const files = await fs.readdir(TMP_ROOT);
  assert.ok(
    files.some((name) => name.startsWith(path.basename(file) + '.broken-')),
    '应保留坏文件备份'
  );
});

test('非法 userId 归并到 anon 桶，不抛异常', async () => {
  const { store } = await makeStore({ now: () => BASE });
  store.record({ userId: '', at: BASE });
  store.record({ userId: '带中文的非法id', at: BASE + 1 });
  store.record({ userId: 'x'.repeat(200), at: BASE + 2 });
  const snapshot = store.snapshot();
  assert.equal(snapshot.totalUsers, 1, '非法 ID 应合并为 anon 一个用户');
  assert.equal(snapshot.totalVisits, 3);
  assert.equal(snapshot.recent[0].id, 'anon');
});

test('过期清理：超过 KEEP_DAYS 的按天明细会被删除', async () => {
  const now = BASE;
  const { store } = await makeStore({ now: () => now });
  const oldDay = dayKey(now - (KEEP_DAYS + 5) * DAY_MS);
  const todayDay = dayKey(now);
  store.data.users['u-aaaaaaaaaaaaaaaaaaaa'] = {
    first: now - 200 * DAY_MS,
    last: now,
    visits: 1,
    pings: 0,
    ua: '',
    days: { [oldDay]: 3, [todayDay]: 1 },
  };
  store.data.daily[oldDay] = { hits: 3, users: 1 };
  store.data.daily[todayDay] = { hits: 1, users: 1 };

  store.prune(now);
  assert.equal(store.data.users['u-aaaaaaaaaaaaaaaaaaaa'].days[oldDay], undefined);
  assert.ok(store.data.users['u-aaaaaaaaaaaaaaaaaaaa'].days[todayDay]);
  assert.equal(store.data.daily[oldDay], undefined);
});

test('用户上限：超过 maxUsers 时淘汰最久未活跃的用户', async () => {
  const { store } = await makeStore({ now: () => BASE, maxUsers: 10 });
  for (let i = 0; i < 30; i++) {
    store.record({ userId: `u-${String(i).padStart(20, '0')}`, at: BASE + i * 1000 });
  }
  store.prune(BASE + 60_000);
  assert.ok(store.snapshot().totalUsers <= 10, `实际 ${store.snapshot().totalUsers}`);
});

test('deviceLabel：把 UA 归类成设备短标签', () => {
  assert.match(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Version/18 Safari/605.1.15'), /📱 iOS · Safari/);
  assert.match(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64) Chrome/121 Safari/537'), /💻 Windows · Chrome/);
  assert.match(deviceLabel('Mozilla/5.0 (Linux; Android 14) Chrome/121 Mobile'), /📱 Android · Chrome/);
  assert.match(deviceLabel('Mozilla/5.0 (Macintosh) Firefox/120'), /💻 macOS · Firefox/);
  assert.equal(deviceLabel(''), '—');
});

test('隐私：只保存设备短标签，原始 UA 不落盘', async () => {
  const { store, file } = await makeStore({ now: () => BASE });
  store.record({
    userId: 'u-privacyprivacypriv',
    at: BASE,
    ua: 'Mozilla/5.0 (iPhone) SecretMarker-1234567890',
  });
  await store.flush();

  const raw = await fs.readFile(file, 'utf8');
  assert.ok(!raw.includes('Mozilla'), '数据文件不应包含原始 UA');
  assert.ok(!raw.includes('SecretMarker'), '数据文件不应包含 UA 片段');

  const parsed = JSON.parse(raw);
  const user = Object.values(parsed.users)[0];
  assert.equal(user.ua, undefined, '用户记录里不应再有 ua 字段');
  assert.match(user.device, /iOS/);
  assert.ok(!store.snapshot().recent[0].device.includes('Mozilla'));
});

test('兼容旧数据：加载时把历史 ua 迁移成 device 并删除', async () => {
  await fs.mkdir(TMP_ROOT, { recursive: true });
  const file = path.join(TMP_ROOT, `legacy-${Date.now()}.json`);
  const legacy = {
    version: 1,
    createdAt: BASE,
    visits: 1,
    pings: 0,
    users: {
      'u-legacy000000000000': {
        first: BASE,
        last: BASE,
        visits: 1,
        pings: 0,
        ua: 'Mozilla/5.0 (Linux; Android 14) Chrome/120',
        days: { [dayKey(BASE)]: 1 },
      },
    },
    daily: { [dayKey(BASE)]: { hits: 1, users: 1 } },
  };
  await fs.writeFile(file, JSON.stringify(legacy), 'utf8');

  const store = new StatsStore({ file, saveDelay: 0, warn: () => {} });
  await store.load();
  const user = store.data.users['u-legacy000000000000'];
  assert.equal(user.ua, undefined);
  assert.match(user.device, /Android/);
  assert.match(store.snapshot().recent[0].device, /Android/);
  await store.flush();
  assert.ok(!(await fs.readFile(file, 'utf8')).includes('Mozilla'));
});

test('close() 会落盘', async () => {
  const { store, file } = await makeStore({ now: () => BASE });
  store.record({ userId: 'u-closeclosecloseclose', at: BASE });
  await store.close();
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(Object.keys(raw.users).length, 1);
});
