/**
 * serve.mjs —— 零依赖本地静态服务器（开发 / 局域网手机预览用）
 *
 * 用法：
 *   node serve.mjs            # 默认 4310 端口
 *   node serve.mjs 8080       # 指定端口
 *
 * 为什么需要它：
 *   Service Worker、通知权限、PWA 安装都要求 http(s) 源，
 *   直接双击 index.html（file://）会被浏览器拦住。
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.argv[2] || process.env.PORT || 4310);
const HOST = process.env.HOST || '0.0.0.0';

const MIME = {  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.ics': 'text/calendar; charset=utf-8',
  '.wav': 'audio/wav',
};

/** 本机的局域网 IPv4 地址，转成手机可直接访问的链接 */
function lanUrls() {
  const addresses = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) addresses.push(item.address);
    }
  }
  return addresses.map((ip) => `http://${ip}:${PORT}/index.html`);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    let pathname = decodeURIComponent(url.pathname);

    // 供设置页「扫码打开」自动发现局域网地址（静态托管时此接口 404，前端会自动忽略）
    if (pathname === '/__lan.json') {
      const body = JSON.stringify({ port: PORT, urls: lanUrls() });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    if (pathname.endsWith('/')) pathname += 'index.html';

    const filePath = path.resolve(ROOT, `.${pathname}`);
    // 防目录穿越
    if (!filePath.startsWith(ROOT + path.sep) && filePath !== path.join(ROOT, 'index.html')) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('403 禁止访问');
      return;
    }

    const data = await readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const noCache = ['.html', '.js', '.css', '.webmanifest', '.json'].includes(ext);

    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': data.length,
      'Cache-Control': noCache ? 'no-cache' : 'public, max-age=3600',
      // Service Worker 需要正确的 scope
      'Service-Worker-Allowed': '/',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(data);
  } catch (err) {
    const notFound = err && (err.code === 'ENOENT' || err.code === 'EISDIR');
    res.writeHead(notFound ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(notFound ? '404 页面不存在' : `500 ${err?.message || '服务器错误'}`);
  }
});

server.listen(PORT, HOST, () => {
  const addresses = lanUrls();
  console.log('');
  console.log('  💊 每日吃药提醒 —— 本地服务已启动');
  console.log(`  ➜ 本机：  http://127.0.0.1:${PORT}`);
  for (const url of addresses) console.log(`  ➜ 手机：  ${url}   （同一 Wi-Fi 下可访问，设置页可扫码）`);
  console.log('  按 Ctrl+C 停止');
  console.log('');
});
