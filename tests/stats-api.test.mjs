/**
 * stats-api.test.mjs —— 服务端 HTTP 接口集成测试（同进程起临时服务器）
 *
 * 覆盖：静态文件、局域网发现接口、上报接口、聚合接口、统计页、
 *       token 保护、关闭统计、大小限制、错误请求、持久化、路径穿越。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { createApp } from '../server/app.mjs';
import { StatsStore } from '../server/stats-store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const TMP_ROOT = path.join(HERE, `.tmp-api-${process.pid}-${Date.now()}`);

const USER_A = 'u-aaaaaaaaaaaaaaaaaaaa';
const USER_B = 'u-bbbbbbbbbbbbbbbbbbbb';

let seq = 0;
async function start(options = {}) {
  await fs.mkdir(TMP_ROOT, { recursive: true });
  seq += 1;
  const file = options.file || path.join(TMP_ROOT, `api-${seq}.json`);
  const store = options.noStore
    ? null
    : new StatsStore({ file, saveDelay: 0, warn: () => {} });
  if (store) await store.load();

  const app = createApp({
    root: ROOT,
    store,
    token: options.token || '',
    lanUrls: () => ['http://192.168.1.8:4310/index.html'],
    logger: { error: () => {} },
    ...(options.appOptions || {}),
  });
  app.listen(0, '127.0.0.1');
  await once(app, 'listening');
  const port = app.address().port;

  return {
    app,
    store,
    file,
    base: `http://127.0.0.1:${port}`,
    async stop() {
      await new Promise((resolve) => {
        app.close(resolve);
        app.closeAllConnections?.();
      });
      if (store) await store.close();
    },
  };
}

async function hit(base, payload) {
  return fetch(`${base}/__stats/hit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

test.after(async () => {
  await fs.rm(TMP_ROOT, { recursive: true, force: true });
});

test('静态页面与资源照常返回', async () => {
  const server = await start();
  try {
    const page = await fetch(`${server.base}/index.html`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    assert.match(await page.text(), /每日吃药提醒/);

    const js = await fetch(`${server.base}/js/stats.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type') || '', /javascript/);

    const missing = await fetch(`${server.base}/nope.js`);
    assert.equal(missing.status, 404);
  } finally {
    await server.stop();
  }
});

test('/__lan.json 返回局域网地址（设置页扫码用）', async () => {
  const server = await start();
  try {
    const response = await fetch(`${server.base}/__lan.json`);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.ok(Array.isArray(data.urls));
    assert.ok(data.urls.some((url) => url.includes('192.168.1.8')));
  } finally {
    await server.stop();
  }
});

test('上报新用户并聚合：totalUsers / totalVisits 正确', async () => {
  const server = await start();
  try {
    const response = await hit(server.base, { userId: USER_A, kind: 'visit', path: '/' });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.totalUsers, 1);

    const stats = await (await fetch(`${server.base}/__stats.json`)).json();
    assert.equal(stats.totalUsers, 1);
    assert.equal(stats.totalVisits, 1);
    assert.equal(stats.activeToday, 1);
    assert.equal(stats.newToday, 1);
    assert.equal(stats.days.length, 14);
  } finally {
    await server.stop();
  }
});

test('同一设备重复上报不会重复计用户', async () => {
  const server = await start();
  try {
    await hit(server.base, { userId: USER_A, kind: 'visit' });
    await hit(server.base, { userId: USER_A, kind: 'visit' });
    await hit(server.base, { userId: USER_A, kind: 'ping' });
    await hit(server.base, { userId: USER_B, kind: 'visit' });

    const stats = await (await fetch(`${server.base}/__stats.json`)).json();
    assert.equal(stats.totalUsers, 2);
    assert.equal(stats.totalVisits, 3);
    assert.equal(stats.totalPings, 1);
    assert.equal(stats.online5min, 2);
  } finally {
    await server.stop();
  }
});

test('心跳只增加 pings，不改 visits', async () => {
  const server = await start();
  try {
    await hit(server.base, { userId: USER_A, kind: 'ping' });
    const stats = await (await fetch(`${server.base}/__stats.json`)).json();
    assert.equal(stats.totalVisits, 0);
    assert.equal(stats.totalPings, 1);
    assert.equal(stats.totalUsers, 1);
  } finally {
    await server.stop();
  }
});

test('非法请求：坏 JSON / 缺 userId / 错误方法 / 超大请求体', async () => {
  const server = await start();
  try {
    assert.equal((await hit(server.base, 'not-json')).status, 400);
    assert.equal((await hit(server.base, { kind: 'visit' })).status, 400);
    assert.equal((await hit(server.base, { userId: 'x' })).status, 400, '太短的 ID 应被拒绝');
    assert.equal((await fetch(`${server.base}/__stats/hit`)).status, 405);
    assert.equal((await fetch(`${server.base}/__stats.json`, { method: 'POST' })).status, 405);

    const huge = await hit(server.base, { userId: USER_A, padding: 'x'.repeat(20_000) });
    assert.equal(huge.status, 413);
  } finally {
    await server.stop();
  }
});

test('未知的 kind 按访问计入，不会写入异常数据', async () => {
  const server = await start();
  try {
    const response = await hit(server.base, { userId: USER_A, kind: 'whatever' });
    assert.equal(response.status, 200);
    const stats = await (await fetch(`${server.base}/__stats.json`)).json();
    assert.equal(stats.totalVisits, 1);
    assert.equal(stats.totalPings, 0);
  } finally {
    await server.stop();
  }
});

test('token 保护：没有 token 不能看统计，带 token 可以', async () => {
  const server = await start({ token: 's3cret-token' });
  try {
    await hit(server.base, { userId: USER_A, kind: 'visit' });

    assert.equal((await fetch(`${server.base}/__stats.json`)).status, 401);
    assert.equal((await fetch(`${server.base}/__stats`)).status, 401);

    const withToken = await fetch(`${server.base}/__stats.json?token=s3cret-token`);
    assert.equal(withToken.status, 200);
    assert.equal((await withToken.json()).totalUsers, 1);

    const page = await fetch(`${server.base}/__stats?token=s3cret-token`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /累计匿名用户/);

    assert.equal((await fetch(`${server.base}/__stats.json?token=wrong`)).status, 401);
  } finally {
    await server.stop();
  }
});

test('关闭统计（--no-stats）：统计接口 404，页面照常可用', async () => {
  const server = await start({ noStore: true });
  try {
    assert.equal((await fetch(`${server.base}/__stats.json`)).status, 404);
    assert.equal((await fetch(`${server.base}/__stats`)).status, 404);
    assert.equal((await hit(server.base, { userId: USER_A, kind: 'visit' })).status, 404);
    assert.equal((await fetch(`${server.base}/index.html`)).status, 200);
  } finally {
    await server.stop();
  }
});

test('统计页渲染：服务器端独立页面（/stats，/__stats 为兼容别名）', async () => {
  const server = await start();
  try {
    await hit(server.base, { userId: USER_A, kind: 'visit' });
    for (const path of ['/stats', '/__stats']) {
      const page = await fetch(`${server.base}${path}`);
      assert.equal(page.status, 200, `${path} 应可访问`);
      const html = await page.text();
      assert.match(html, /累计匿名用户/);
      assert.match(html, /最近 14 天访问量/);
      assert.match(html, /最近活跃设备/);
      assert.match(html, /不记录 IP/);
      assert.match(html, /不保存原始 User-Agent/);
      assert.match(html, /客户端不显示/);
      assert.match(html, /15 秒自动刷新/);
    }
    // JSON 接口也提供 /stats.json 别名
    const json = await fetch(`${server.base}/stats.json`);
    assert.equal(json.status, 200);
    assert.equal((await json.json()).totalUsers, 1);
  } finally {
    await server.stop();
  }
});

test('隐私：统计接口/页面都不包含原始 User-Agent 与 IP', async () => {
  const server = await start();
  try {
    const marker = 'SecretUA-9f8e7d';
    const response = await fetch(`${server.base}/__stats/hit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': `Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) AppleWebKit/605.1.15 Version/18 Safari/605.1.15 ${marker}`,
      },
      body: JSON.stringify({ userId: USER_A, kind: 'visit' }),
    });
    assert.equal(response.status, 200);

    const statsText = await (await fetch(`${server.base}/__stats.json`)).text();
    assert.ok(!statsText.includes('Mozilla'), 'JSON 不应包含原始 UA');
    assert.ok(!statsText.includes(marker), 'JSON 不应包含 UA 片段');
    assert.ok(!/\b\d{1,3}(\.\d{1,3}){3}\b/.test(statsText), 'JSON 不应包含 IP 字符串');
    assert.match(statsText, /📱 iOS · Safari/, '应只保留设备短标签');

    const pageText = await (await fetch(`${server.base}/stats`)).text();
    assert.ok(!pageText.includes('Mozilla'));
    assert.ok(!pageText.includes(marker));
    assert.match(pageText, /📱 iOS · Safari/);
  } finally {
    await server.stop();
  }
});

test('持久化：重启服务后用户数量不丢', async () => {
  const first = await start();
  let file;
  try {
    file = first.file;
    await hit(first.base, { userId: USER_A, kind: 'visit' });
    await hit(first.base, { userId: USER_B, kind: 'visit' });
    await first.store.flush();
  } finally {
    await first.stop();
  }

  const second = await start({ file });
  try {
    const stats = await (await fetch(`${second.base}/__stats.json`)).json();
    assert.equal(stats.totalUsers, 2);
    assert.equal(stats.totalVisits, 2);
  } finally {
    await second.stop();
  }
});

test('上报接口限流：同一 IP 超过阈值返回 429，且不计入统计', async () => {
  const server = await start({ appOptions: { rateLimit: { max: 3, windowMs: 60_000 } } });
  try {
    for (let i = 0; i < 3; i++) {
      assert.equal((await hit(server.base, { userId: USER_A, kind: 'visit' })).status, 200);
    }
    const blocked = await hit(server.base, { userId: USER_A, kind: 'visit' });
    assert.equal(blocked.status, 429);

    const stats = await (await fetch(`${server.base}/__stats.json`)).json();
    assert.equal(stats.totalVisits, 3, '被限流的请求不应写入统计');
  } finally {
    await server.stop();
  }
});

test('路径穿越被拒绝（读不到根目录之外的文件）', async () => {
  const server = await start();
  try {
    // WHATWG URL 解析本身会规范化 ../，这里断言无论如何都拿不到根目录外的文件
    const response = await fetch(`${server.base}/%2e%2e/%2e%2e/%2e%2e/windows/win.ini`);
    assert.ok([403, 404].includes(response.status), `实际 ${response.status}`);

    // 二次编码：解码一次后是字面量 %2e%2e，也不能穿越
    const doubleEncoded = await fetch(
      `${server.base}/%252e%252e%255c%252e%252e%255cwindows%255cwin.ini`
    );
    assert.ok([400, 403, 404].includes(doubleEncoded.status), `实际 ${doubleEncoded.status}`);
    assert.ok(!(await doubleEncoded.text()).includes('[fonts]'), '不应读到系统文件内容');
  } finally {
    await server.stop();
  }
});

test('HEAD 请求返回头部但没有正文', async () => {
  const server = await start();
  try {
    const page = await fetch(`${server.base}/index.html`, { method: 'HEAD' });
    assert.equal(page.status, 200);
    assert.equal(await page.text(), '');
  } finally {
    await server.stop();
  }
});
