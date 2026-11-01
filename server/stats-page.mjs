/**
 * server/stats-page.mjs —— 服务端「用户数量」统计页（纯 HTML，零依赖）
 *
 * 页面每 15 秒自动刷新，只读展示聚合数据，不含任何个人健康信息。
 */

const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]
  );

function formatTime(ts) {
  if (!Number.isFinite(Number(ts))) return '—';
  const d = new Date(Number(ts));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function card(label, value, hint = '') {
  return `<div class="card"><span class="label">${esc(label)}</span><b class="value">${esc(value)}</b>${
    hint ? `<span class="hint">${esc(hint)}</span>` : ''
  }</div>`;
}

/**
 * @param {ReturnType<import('./stats-store.mjs').StatsStore['snapshot']>} snapshot
 * @param {{refreshMs?:number, token?:string, path?:string}} [options]
 */
export function renderStatsPage(snapshot, options = {}) {
  const refreshMs = Number(options.refreshMs) || 15000;
  const tokenQuery = options.token ? `?token=${encodeURIComponent(options.token)}` : '';
  const selfUrl = `${esc(options.path || '/__stats')}${esc(tokenQuery)}`;
  const maxHits = Math.max(1, ...snapshot.days.map((day) => day.hits));

  const bars = snapshot.days
    .map((day) => {
      const height = day.hits === 0 ? 2 : Math.max(4, Math.round((day.hits / maxHits) * 100));
      return `<div class="bar" title="${esc(day.day)}：${day.hits} 次访问 / ${day.users} 位用户">
        <div class="bar-track"><i style="height:${height}%"></i></div>
        <span class="bar-label">${esc(day.day.slice(5))}</span>
      </div>`;
    })
    .join('');

  const rows = snapshot.recent
    .map(
      (item) => `<tr>
        <td class="mono">${esc(item.id)}</td>
        <td>${esc(item.device)}</td>
        <td class="mono">${esc(item.visits)}</td>
        <td class="mono">${esc(item.pings)}</td>
        <td>${esc(formatTime(item.first))}</td>
        <td>${esc(formatTime(item.last))}</td>
      </tr>`
    )
    .join('');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>匿名访问统计 · 服务端管理页</title>
  ${refreshMs > 0 ? `<meta http-equiv="refresh" content="${Math.round(refreshMs / 1000)};url=${selfUrl}">` : ''}
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; padding: 28px 18px 48px;
      background: radial-gradient(900px 420px at 12% -10%, #123a2e, transparent 60%), #0a100e;
      color: #e9f2ee;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif;
      display: flex; justify-content: center;
    }
    main { width: 100%; max-width: 1080px; }
    h1 { margin: 0 0 4px; font-size: 22px; letter-spacing: .3px; }
    .sub { margin: 0 0 22px; font-size: 13px; color: #8aa297; line-height: 1.7; }
    .sub code { background: #16241f; padding: 2px 6px; border-radius: 5px; color: #9fd8bf; }
    .cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 26px; }
    .card {
      background: #131c19; border: 1px solid #24322c; border-radius: 16px; padding: 14px 16px;
      display: flex; flex-direction: column; gap: 4px;
    }
    .card .label { font-size: 12px; color: #8aa297; }
    .card .value { font-size: 26px; font-weight: 800; letter-spacing: .5px; font-variant-numeric: tabular-nums; }
    .card .hint { font-size: 11px; color: #6f857b; }
    h2 { font-size: 14px; color: #b7c9c0; margin: 0 0 12px; font-weight: 700; letter-spacing: .5px; }
    .bars {
      display: flex; align-items: flex-end; gap: 8px; height: 150px; padding: 14px 16px 10px;
      background: #131c19; border: 1px solid #24322c; border-radius: 16px; margin-bottom: 26px;
    }
    .bar { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 6px; height: 100%; }
    .bar-track { flex: 1; width: 100%; max-width: 34px; display: flex; align-items: flex-end; background: #1b2823; border-radius: 7px; overflow: hidden; }
    .bar-track i { display: block; width: 100%; border-radius: 7px; background: linear-gradient(180deg, #34d399, #0e9f6e); }
    .bar-label { font-size: 10px; color: #7c938a; font-variant-numeric: tabular-nums; }
    table { width: 100%; border-collapse: collapse; background: #131c19; border: 1px solid #24322c; border-radius: 16px; overflow: hidden; }
    th, td { text-align: left; padding: 10px 12px; font-size: 12.5px; border-top: 1px solid #1e2a25; }
    th { background: #17231e; color: #9db3a9; font-weight: 650; font-size: 12px; border-top: 0; }
    td { color: #cfe0d8; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
    .foot { margin-top: 22px; font-size: 11.5px; color: #6f857b; line-height: 1.8; }
    .foot b { color: #9db3a9; font-weight: 600; }
    .empty { padding: 18px; text-align: center; color: #7c938a; font-size: 13px; background: #131c19; border: 1px dashed #24322c; border-radius: 16px; }
  </style>
</head>
<body>
  <main>
    <h1>📊 匿名访问统计 · 服务端管理页</h1>
    <p class="sub">
      仅统计匿名访问：随机设备 ID 去重、访问次数、在线心跳；<b>不记录 IP</b>，<b>不保存原始 User-Agent</b>，
      不含任何个人信息与用药数据。本页只由服务器提供，小程序客户端不显示任何统计内容。<br>
      数据文件 <code>${esc(snapshot.dataFile)}</code> · 每 ${Math.round(refreshMs / 1000)} 秒自动刷新
    </p>

    <div class="cards">
      ${card('累计匿名用户', snapshot.totalUsers, '按匿名设备去重')}
      ${card('今日活跃', snapshot.activeToday, '今天有打开过')}
      ${card('近 7 天活跃', snapshot.active7d)}
      ${card('在线（5 分钟内）', snapshot.online5min, '有心跳上报')}
      ${card('总访问次数', snapshot.totalVisits)}
      ${card('今日新增用户', snapshot.newToday)}
    </div>

    <h2>最近 14 天访问量</h2>
    <div class="bars">${bars}</div>

    <h2>最近活跃设备</h2>
    ${
      snapshot.recent.length
        ? `<table>
            <thead><tr><th>匿名 ID</th><th>设备</th><th>访问</th><th>心跳</th><th>首次出现</th><th>最近出现</th></tr></thead>
            <tbody>${rows}</tbody>
          </table>`
        : '<div class="empty">还没有数据。用手机或浏览器打开一次小程序，这里就会出现。</div>'
    }

    <p class="foot">
      生成时间：<b>${esc(formatTime(snapshot.generatedAt))}</b> ·
      引擎：<b>serve.mjs 内置匿名统计</b> ·
      按天明细保留 <b>${esc(snapshot.keepDays)}</b> 天 ·
      统计口径为「匿名设备」：清理浏览器数据 / 换设备会被算作新用户，数字用于趋势参考<br>
      隐私：不记录 IP、不保存原始 User-Agent、不含个人信息与用药数据；
      如需关闭统计，启动时加 <code>--no-stats</code>（客户端会自动忽略，不影响任何功能）。
    </p>
  </main>
</body>
</html>`;
}
