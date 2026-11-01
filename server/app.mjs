/**
 * server/app.mjs —— 应用 HTTP 服务（静态文件 + 匿名统计接口）
 *
 * 与 serve.mjs 分开的好处：测试可以直接 import 这个工厂，
 * 在进程内 listen(0) 起一个临时服务器做接口集成测试，不需要 spawn 子进程。
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { renderStatsPage } from './stats-page.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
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

const USER_ID_PATTERN = /^[A-Za-z0-9_-]{6,64}$/;

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

/** 读取请求体，带大小限制（超限后仍然把数据读完，避免连接被重置） */
function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const error = new Error('请求体过大');
        error.statusCode = 413;
        reject(error);
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

/**
 * 创建 HTTP 服务器。
 * @param {Object} options
 * @param {string} options.root 静态文件根目录（绝对路径）
 * @param {import('./stats-store.mjs').StatsStore|null} [options.store] 统计存储；null 表示关闭统计
 * @param {string} [options.token] 读取统计接口所需 token（为空表示不校验）
 * @param {()=>string[]} [options.lanUrls] 局域网地址（设置页扫码用）
 * @param {number} [options.maxBodyBytes]
 * @param {(msg:string, err?:any)=>void} [options.logger]
 */
export function createApp(options = {}) {
  const root = options.root;
  if (!root) throw new Error('createApp 缺少 root');
  const store = options.store || null;
  const token = String(options.token || '');
  const lanUrls = typeof options.lanUrls === 'function' ? options.lanUrls : () => [];
  const maxBodyBytes = Number(options.maxBodyBytes) || 8 * 1024;
  const logger = options.logger || console;
  // 上报接口限流：只存在内存里（不落盘、不记录 IP），防止误循环或恶意刷量
  const rateLimit =
    options.rateLimit === false
      ? null
      : {
          windowMs: Number(options.rateLimit?.windowMs) || 60 * 1000,
          max: Number(options.rateLimit?.max) || 120,
        };
  const buckets = new Map();
  // 每进程随机盐：请求 IP 只用于内存限流，且只保留哈希，绝不落盘、绝不展示
  const ipSalt = randomBytes(16);
  const hashClient = (ip) =>
    createHash('sha256').update(ipSalt).update(String(ip || '')).digest('hex').slice(0, 16);

  const allowClient = (ipHash) => {
    if (!rateLimit) return true;
    const now = Date.now();
    const bucket = buckets.get(ipHash);
    if (!bucket || now - bucket.start >= rateLimit.windowMs) {
      if (buckets.size > 5000) {
        for (const [key, value] of buckets) {
          if (now - value.start >= rateLimit.windowMs) buckets.delete(key);
        }
      }
      buckets.set(ipHash, { start: now, count: 1 });
      return true;
    }
    bucket.count += 1;
    return bucket.count <= rateLimit.max;
  };

  const authorized = (url) => {
    if (!token) return true;
    const provided = url.searchParams.get('token') || '';
    return provided === token;
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      logger.error?.('[server] 请求处理失败', err);
      if (!res.headersSent) sendText(res, err?.statusCode || 500, '500 服务器错误');
      else res.end();
    });
  });

  async function handle(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      sendText(res, 400, '400 路径编码不合法');
      return;
    }
    const method = req.method || 'GET';
    const statsPath = pathname.replace(/\/+$/, '');

    /* ---------------- 局域网地址（设置页扫码自动发现） ---------------- */
    if (statsPath === '/__lan.json') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendText(res, 405, '405 只支持 GET');
        return;
      }
      const body = JSON.stringify({ urls: lanUrls() });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    /* ---------------- 统计：上报 ---------------- */
    if (statsPath === '/__stats/hit') {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: '只支持 POST' });
        return;
      }
      if (!store) {
        sendJson(res, 404, { ok: false, error: '统计已关闭' });
        return;
      }
      let body;
      try {
        body = await readBody(req, maxBodyBytes);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      let payload;
      try {
        payload = body ? JSON.parse(body) : {};
      } catch {
        sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        return;
      }
      const userId = typeof payload.userId === 'string' ? payload.userId.trim() : '';
      if (!USER_ID_PATTERN.test(userId)) {
        sendJson(res, 400, { ok: false, error: '缺少合法的 userId' });
        return;
      }
      const clientIp = req.socket.remoteAddress || 'unknown';
      if (!allowClient(hashClient(clientIp))) {
        sendJson(res, 429, { ok: false, error: '请求过于频繁，请稍后再试' });
        return;
      }
      const kind = payload.kind === 'ping' ? 'ping' : 'visit';
      // 只把「设备类型」写进统计；原始 UA 与 IP 都不会被保存
      const result = store.record({
        userId,
        kind,
        at: Date.now(),
        ua: req.headers['user-agent'] || '',
      });
      sendJson(res, 200, { ok: true, totalUsers: result.totalUsers });
      return;
    }

    /* ---------------- 统计：聚合数据（JSON） ---------------- */
    if (statsPath === '/__stats.json' || statsPath === '/stats.json') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: '只支持 GET' });
        return;
      }
      if (!store) {
        sendJson(res, 404, { ok: false, error: '统计已关闭' });
        return;
      }
      if (!authorized(url)) {
        sendJson(res, 401, { ok: false, error: '需要 token 才能读取统计' });
        return;
      }
      const snapshot = store.snapshot();
      const body = JSON.stringify(snapshot);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }

    /* ---------------- 统计：独立管理页面 ---------------- */
    if (statsPath === '/__stats' || statsPath === '/stats') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendText(res, 405, '405 只支持 GET');
        return;
      }
      if (!store) {
        sendText(res, 404, '统计已关闭（启动时使用了 --no-stats）');
        return;
      }
      if (!authorized(url)) {
        sendText(res, 401, '需要 token：/stats?token=你的token');
        return;
      }
      const html = renderStatsPage(store.snapshot(), {
        refreshMs: 15000,
        token,
        path: '/stats',
      });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': Buffer.byteLength(html),
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? undefined : html);
      return;
    }

    /* ---------------- 静态文件 ---------------- */
    if (method !== 'GET' && method !== 'HEAD') {
      sendText(res, 405, '405 只支持 GET');
      return;
    }
    let targetPath = pathname;
    if (targetPath.endsWith('/')) targetPath += 'index.html';
    const filePath = path.resolve(root, `.${targetPath}`);
    const rootWithSep = root + path.sep;
    if (!filePath.startsWith(rootWithSep) && filePath !== path.join(root, 'index.html')) {
      sendText(res, 403, '403 禁止访问');
      return;
    }

    let data;
    try {
      data = await readFile(filePath);
    } catch (err) {
      const notFound = err && (err.code === 'ENOENT' || err.code === 'EISDIR');
      sendText(res, notFound ? 404 : 500, notFound ? '404 页面不存在' : '500 读取文件失败');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const noCache = ['.html', '.js', '.css', '.webmanifest', '.json'].includes(ext);
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': data.length,
      'Cache-Control': noCache ? 'no-cache' : 'public, max-age=3600',
      'Service-Worker-Allowed': '/',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(method === 'HEAD' ? undefined : data);
  }

  return server;
}

export { MIME };
