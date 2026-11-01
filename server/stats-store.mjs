/**
 * server/stats-store.mjs —— 服务端匿名访问统计（零依赖）
 *
 * 隐私原则（刻意做成「只统计匿名访问」）：
 *  1. 只存随机设备 ID（浏览器本地生成 `u-xxxx`，无法反查真实身份）、访问次数、在线心跳；
 *  2. **不记录 IP**（请求 IP 只在内存里做哈希限流，不落盘、不出现在统计页）；
 *  3. **不保存原始 User-Agent**，只在请求当场推导一个「设备类型」短标签（如 `📱 Android · Chrome`）；
 *  4. 不收集药名、剂量、服药时间、签到记录等任何健康/个人信息。
 *
 * 数据落盘为一个 JSON 文件（默认 `data/stats.json`），写入合并 + 防抖 + 原子替换，
 * 进程被 Ctrl+C 时也会 flush。
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const STATS_VERSION = 1;
export const DAY_MS = 86400000;
export const KEEP_DAYS = 90; // 按天明细保留天数
export const ONLINE_WINDOW_MS = 5 * 60 * 1000; // 「在线」定义：5 分钟内有心跳
export const MAX_USERS = 50000; // 用户上限，超出按最久未活跃淘汰 10%
const ID_PATTERN = /^[A-Za-z0-9_-]{6,64}$/;
const DEVICE_MAX = 40;

/** 本地时区的 YYYY-MM-DD */
export function dayKey(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function startOfDay(ts) {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function emptyData(now) {
  return { version: STATS_VERSION, createdAt: now, visits: 0, pings: 0, users: {}, daily: {} };
}

function normalizeUserId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return ID_PATTERN.test(id) ? id : 'anon';
}

function shortId(id) {
  if (id === 'anon') return 'anon';
  return id.length <= 10 ? id : `${id.slice(0, 8)}…`;
}

/**
 * 把 User-Agent 当场压缩成「设备类型」短标签。
 * 注意：只返回这个标签，原始 UA 不会被保存。
 */
export function deviceLabel(ua) {
  const text = String(ua || '');
  if (!text) return '—';
  const os = /iPhone|iPad|iPod/i.test(text)
    ? 'iOS'
    : /Android/i.test(text)
      ? 'Android'
      : /Windows/i.test(text)
        ? 'Windows'
        : /Macintosh|Mac OS X/i.test(text)
          ? 'macOS'
          : /Linux/i.test(text)
            ? 'Linux'
            : '其他';
  const browser = /Edg\//i.test(text)
    ? 'Edge'
    : /Chrome\//i.test(text)
      ? 'Chrome'
      : /Safari\//i.test(text)
        ? 'Safari'
        : /Firefox\//i.test(text)
          ? 'Firefox'
          : '浏览器';
  const mobile = /Mobile|iPhone|Android/i.test(text) ? '📱' : '💻';
  return `${mobile} ${os} · ${browser}`;
}

export class StatsStore {
  /**
   * @param {Object} options
   * @param {string} [options.file] 数据文件路径；留空表示只存内存（测试用）
   * @param {()=>number} [options.now]
   * @param {number} [options.saveDelay] 写入防抖毫秒
   * @param {number} [options.maxUsers]
   * @param {(msg:string, err?:any)=>void} [options.warn]
   */
  constructor(options = {}) {
    this.file = options.file || '';
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.saveDelay = Number.isFinite(options.saveDelay) ? options.saveDelay : 400;
    this.maxUsers = Number.isFinite(options.maxUsers) ? options.maxUsers : MAX_USERS;
    this.warn = typeof options.warn === 'function' ? options.warn : (msg) => console.warn(msg);
    this.data = emptyData(this.now());
    this.saveTimer = null;
    this.dirty = false;
    this.ops = 0;
  }

  /** 从磁盘加载；文件不存在时从空数据开始 */
  async load() {
    if (!this.file) return this.data;
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !parsed.users || typeof parsed.users !== 'object') {
        throw new Error('数据结构不正确');
      }
      this.data = {
        version: STATS_VERSION,
        createdAt: Number(parsed.createdAt) || this.now(),
        visits: Math.max(0, Number(parsed.visits) || 0),
        pings: Math.max(0, Number(parsed.pings) || 0),
        users: parsed.users,
        daily: parsed.daily && typeof parsed.daily === 'object' ? parsed.daily : {},
      };
      // 兼容旧数据：把历史里可能存在的原始 UA 迁移成设备短标签并删除
      let migrated = false;
      for (const user of Object.values(this.data.users)) {
        if (!user || typeof user !== 'object') continue;
        if (user.ua) {
          if (!user.device) user.device = deviceLabel(user.ua);
          delete user.ua;
          migrated = true;
        }
      }
      if (migrated) {
        // 迁移后的干净数据需要尽快覆盖旧文件
        this.dirty = true;
        this.scheduleSave();
      }
    } catch (err) {
      if (err && err.code === 'ENOENT') return this.data;
      this.warn(`[stats] 读取 ${this.file} 失败，将重新开始统计：${err.message}`);
      // 保留坏文件，方便排查
      try {
        await fs.rename(this.file, `${this.file}.broken-${Date.now()}`);
      } catch {
        /* ignore */
      }
      this.data = emptyData(this.now());
    }
    return this.data;
  }

  /**
   * 记录一次上报。
   * @param {{userId?:string, kind?:'visit'|'ping', at?:number, ua?:string, path?:string}} input
   * @returns {{userId:string, isNewUser:boolean, totalUsers:number}}
   */
  record(input = {}) {
    const time = Number.isFinite(Number(input.at)) ? Number(input.at) : this.now();
    const day = dayKey(time);
    const id = normalizeUserId(input.userId);
    const kind = input.kind === 'ping' ? 'ping' : 'visit';
    const data = this.data;

    let user = data.users[id];
    let isNewUser = false;
    if (!user) {
      user = { first: time, last: time, visits: 0, pings: 0, device: '', days: {} };
      data.users[id] = user;
      isNewUser = true;
    }
    if (time < user.first) user.first = time;
    if (time > user.last) user.last = time;
    if (kind === 'ping') user.pings += 1;
    else user.visits += 1;
    // 只保存「设备类型」短标签，原始 UA 当场丢弃
    const device = input.device || deviceLabel(input.ua);
    if (device && device !== '—') user.device = String(device).slice(0, DEVICE_MAX);

    const dayHits = (user.days && user.days[day]) || 0;
    user.days = user.days || {};
    user.days[day] = dayHits + 1;

    const daily = data.daily[day] || (data.daily[day] = { hits: 0, users: 0 });
    daily.hits += 1;
    if (dayHits === 0) daily.users += 1;

    if (kind === 'ping') data.pings += 1;
    else data.visits += 1;

    this.ops += 1;
    if (this.ops % 200 === 0 || Object.keys(data.users).length > this.maxUsers) {
      this.prune(time);
    }

    this.dirty = true;
    this.scheduleSave();
    return { userId: id, isNewUser, totalUsers: Object.keys(data.users).length };
  }

  /** 清理过期的按天明细，并在用户数超限时淘汰最久未活跃的 10% */
  prune(now = this.now()) {
    const data = this.data;
    const cutoffDay = dayKey(now - KEEP_DAYS * DAY_MS);
    for (const day of Object.keys(data.daily)) {
      if (day < cutoffDay) delete data.daily[day];
    }
    for (const user of Object.values(data.users)) {
      if (!user.days) continue;
      for (const day of Object.keys(user.days)) {
        if (day < cutoffDay) delete user.days[day];
      }
    }
    const ids = Object.keys(data.users);
    if (ids.length > this.maxUsers) {
      ids.sort((a, b) => data.users[a].last - data.users[b].last);
      const removeCount = ids.length - this.maxUsers + Math.ceil(this.maxUsers * 0.1);
      for (const id of ids.slice(0, removeCount)) delete data.users[id];
    }
  }

  /** 供接口 / 统计页使用的聚合快照 */
  snapshot() {
    const now = this.now();
    const data = this.data;
    const users = Object.entries(data.users);
    const today = startOfDay(now);
    const weekAgo = now - 7 * DAY_MS;
    const onlineSince = now - ONLINE_WINDOW_MS;

    const activeToday = users.filter(([, user]) => user.last >= today).length;
    const active7d = users.filter(([, user]) => user.last >= weekAgo).length;
    const online5min = users.filter(([, user]) => user.last >= onlineSince).length;
    const newToday = users.filter(([, user]) => user.first >= today).length;

    const days = [];
    for (let i = 13; i >= 0; i--) {
      const key = dayKey(now - i * DAY_MS);
      const entry = data.daily[key] || { hits: 0, users: 0 };
      days.push({ day: key, hits: entry.hits, users: entry.users });
    }

    const recent = users
      .slice()
      .sort((a, b) => b[1].last - a[1].last)
      .slice(0, 12)
      .map(([id, user]) => ({
        id: shortId(id),
        first: user.first,
        last: user.last,
        visits: user.visits,
        pings: user.pings,
        device: user.device || '—',
      }));

    return {
      generatedAt: now,
      totalUsers: users.length,
      totalVisits: data.visits,
      totalPings: data.pings,
      online5min,
      activeToday,
      active7d,
      newToday,
      days,
      recent,
      dataFile: this.file || '（仅内存）',
      keepDays: KEEP_DAYS,
    };
  }

  /** 防抖写盘（unref，不阻止进程退出） */
  scheduleSave() {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush().catch((err) => this.warn('[stats] 保存失败', err));
    }, this.saveDelay);
    if (this.saveTimer && typeof this.saveTimer.unref === 'function') this.saveTimer.unref();
  }

  /** 立即写盘（原子替换） */
  async flush() {
    if (!this.file) return false;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty) return false;
    const dir = path.dirname(this.file);
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.data), 'utf8');
    await fs.rename(tmp, this.file);
    this.dirty = false;
    return true;
  }

  /** 关闭：清定时器并落盘 */
  async close() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    try {
      await this.flush();
    } catch (err) {
      this.warn('[stats] 关闭时保存失败', err);
    }
  }
}
