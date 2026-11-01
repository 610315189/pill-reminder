/**
 * serve.mjs —— 零依赖应用服务器（静态页面 + 匿名用户统计）
 *
 * 用法：
 *   node serve.mjs                     # 默认 4310 端口
 *   node serve.mjs 8080                # 指定端口
 *   node serve.mjs --port=8080         # 同上
 *   node serve.mjs --no-stats          # 关闭用户统计（不记录任何数据）
 *   node serve.mjs --token=abc123      # 统计接口/页面需要 ?token=abc123 才能查看
 *   node serve.mjs --data-dir=D:\data  # 统计数据的保存目录（默认 ./data）
 *
 * 统计相关：
 *   GET  /__stats        可视化的用户数量统计页（每 15 秒自动刷新）
 *   GET  /__stats.json   聚合数据 JSON（累计用户 / 今日活跃 / 在线数 / 14 天曲线…）
 *   POST /__stats/hit    客户端匿名上报（随机设备 ID + 访问/心跳，不含用药信息）
 *
 * 为什么需要它：
 *   Service Worker、通知权限、PWA 安装都要求 http(s) 源，
 *   直接双击 index.html（file://）会被浏览器拦住；
 *   另外纯静态托管无法运行统计接口，统计功能只在本服务器（或同类 Node 服务）下生效。
 */
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createApp } from './server/app.mjs';
import { StatsStore } from './server/stats-store.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

/* ------------------------------ 参数 ------------------------------ */

function parseArgs(argv) {
  const config = {
    port: Number(process.env.PORT) || 0,
    host: process.env.HOST || '0.0.0.0',
    dataDir: process.env.STATS_DATA_DIR || path.join(ROOT, 'data'),
    token: process.env.STATS_TOKEN || '',
    stats: process.env.STATS_DISABLED !== '1',
    help: false,
  };
  for (const arg of argv) {
    if (/^\d+$/.test(arg)) {
      config.port = Number(arg);
    } else if (arg === '--no-stats') {
      config.stats = false;
    } else if (arg === '--help' || arg === '-h') {
      config.help = true;
    } else if (arg.startsWith('--port=')) {
      config.port = Number(arg.slice('--port='.length)) || config.port;
    } else if (arg.startsWith('--host=')) {
      config.host = arg.slice('--host='.length);
    } else if (arg.startsWith('--data-dir=')) {
      config.dataDir = path.resolve(arg.slice('--data-dir='.length));
    } else if (arg.startsWith('--token=')) {
      config.token = arg.slice('--token='.length);
    } else {
      console.warn(`[serve] 忽略未知参数：${arg}`);
    }
  }
  if (!config.port) config.port = 4310;
  return config;
}

function lanUrls(port) {
  const addresses = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) addresses.push(item.address);
    }
  }
  return addresses.map((ip) => `http://${ip}:${port}/index.html`);
}

function printHelp() {
  console.log(`
💊 每日吃药提醒 —— 本地服务

  node serve.mjs [端口] [选项]

选项：
  --port=8080         监听端口（也可用位置参数：node serve.mjs 8080）
  --host=0.0.0.0      监听地址（默认 0.0.0.0，便于手机通过局域网访问）
  --data-dir=DIR      统计数据的保存目录（默认 ./data）
  --token=SECRET      保护统计接口与统计页：需要 ?token=SECRET 才能查看
  --no-stats          关闭用户统计，不记录任何数据
  --help              显示本帮助

环境变量：PORT / HOST / STATS_DATA_DIR / STATS_TOKEN / STATS_DISABLED=1
`);
}

/* ------------------------------ 启动 ------------------------------ */

const config = parseArgs(process.argv.slice(2));
if (config.help) {
  printHelp();
  process.exit(0);
}

const store = config.stats
  ? new StatsStore({ file: path.join(config.dataDir, 'stats.json') })
  : null;
if (store) {
  await store.load();
}

const portForUrls = () => {
  try {
    return server.address().port;
  } catch {
    return config.port;
  }
};

const server = createApp({
  root: ROOT,
  store,
  token: config.token,
  lanUrls: () => lanUrls(portForUrls()),
});

server.listen(config.port, config.host, () => {
  const port = portForUrls();
  console.log('');
  console.log('  💊 每日吃药提醒 —— 本地服务已启动');
  console.log(`  ➜ 本机：  http://127.0.0.1:${port}`);
  for (const url of lanUrls(port)) console.log(`  ➜ 手机：  ${url}   （同一 Wi-Fi 下可访问，设置页可扫码）`);
  if (store) {
    console.log(`  ➜ 统计：  http://127.0.0.1:${port}/stats   （服务器端独立页面，小程序客户端不显示）`);
    console.log(`            （数据文件 ${path.join(config.dataDir, 'stats.json')}；关闭统计用 --no-stats）`);
    if (config.token) console.log(`            （已设置 token：查看统计需在地址后加 ?token=你的token）`);
  } else {
    console.log('  ➜ 统计：  已关闭（--no-stats）');
  }
  console.log('  按 Ctrl+C 停止（停止前会自动保存统计数据）');
  console.log('');
});

/* --------------------------- 优雅退出 --------------------------- */

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`\n收到 ${signal}，正在保存统计数据…`);
  try {
    if (store) await store.close();
  } catch (err) {
    console.warn('[serve] 保存统计数据失败', err);
  }
  server.close(() => process.exit(0));
  // 兜底：1.5 秒内还没关完也退出
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
