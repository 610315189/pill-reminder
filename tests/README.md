# tests/ —— 吃药提醒 H5 的自动化验证

四套测试，全部通过：
**112 个单元/接口用例 + 135 项二维码解码回环 + 8 个提醒节奏场景 + 51 项 DOM 交互检查**。

## 运行

```powershell
# 在项目根目录（...\服药提醒H5）

# 1) 单元 + 服务端接口测试：排程 / 提醒引擎 / ICS / 二维码结构 / 统计存储 / 统计接口
node --test --test-isolation=none "tests/*.test.mjs"

# 2) 二维码回环：用真实解码器 jsQR 把生成的二维码解回文本（版本 1–10 × L/M/Q/H）
npm i jsqr --no-save
node tests/qrcode-roundtrip.mjs

# 3) 提醒节奏验收场景（虚拟时钟，把 10 秒 / 5 分钟 / 轮次真实推进一遍）
node tests/engine-scenarios.mjs

# 4) 真实 DOM 交互冒烟（需要 jsdom，仅测试用）
npm i jsdom --no-save
node tests/ui-smoke.mjs
```

> 注意：在本机 DSH 沙箱里直接跑 `node --test tests/` 会失败：
> Node test runner 会为每个测试文件 fork 子进程并用管道收集输出，
> 沙箱禁止该操作，报 `Error: spawn EPERM`（不是产品 bug，也不是测试 bug）。
> `--test-isolation=none` 改为同进程执行；直接 `node tests/xxx.test.mjs` 也可单跑。

## 文件

| 文件 | 覆盖 |
| --- | --- |
| `schedule.test.mjs` | DEFAULTS/MED_COLORS、pad2/formatDateKey/formatTime/formatClock/formatDateTime、formatDuration、formatDayLabel/weekdayOf、timestampOf（含非法日期）、addDays（跨月/闰日）、normalizeTimeString、uid、makeMed、buildDoses（展开/排序/log 覆盖/过滤）、selectDue/selectOverdue 的 30 分钟窗口边界、selectNext、selectByDateKey、adherence、summarizeDay |
| `reminder.test.mjs` | 虚拟时钟 + 记录式 setTimer/clearTimer/transport；到点立即 `ring(10000)`；t=0/5/10min 三轮；第 3 轮后 `exhausted`；响铃期间签到（`silenceOnCheckIn` 两种）；mute → 10 分钟 snooze → re-alert 三轮；签到后不再响；`alarmedKeys` 跨引擎（模拟刷新不重响）；`catchUpMs` 窗口（含 0 的语义）；定时器自走与无泄漏；`forceAlert`；`dispose`；`setSettings`；`snapshot` |
| `ics.test.mjs` | `escapeIcsText`、`foldIcsLine`（75 字节/UTF-8 安全）、`buildIcs` 返回 `{text, events}`、CRLF 行尾、全文件 ≤75 字节、`RRULE:FREQ=DAILY`、VALARM 的 `TRIGGER:PT0S + REPEAT:2 + DURATION:PT5M`、多时间多 VEVENT、`days>0` 的 COUNT/DTEND、起点顺延、过滤非法数据、转义落地、`icsFileName` |
| `qrcode.test.mjs` | 版本/尺寸（17+4v）、三个定位图案与外圈分隔符、定时图案、固定深色模块、对齐全图案、确定性、RS 分块表自洽（同版本四种纠错等级总码字数一致且等于标准值）、`byteCapacity` 公式、版本自动选择与升级、`maxVersion` 限制、超长报错、ECC 回退、UTF-8 中文字节、SVG 尺寸/路径数、常规局域网地址落在 v1–v4 |
| `qrcode-roundtrip.mjs` | 用真实解码器 `jsQR` 回环：常见 URL/中文/长短文本、**版本 1–10 × 纠错 L/M/Q/H 全部塞满容量逐项解码**、容量边界、自动选版本、超长报错、高对比渲染 |
| `stats-store.test.mjs` | 服务端匿名统计存储：空数据、同设备去重、多设备、心跳不计访问、5 分钟在线窗口、14 天曲线（次数/当日去重用户）、flush 持久化与幂等、坏文件恢复 + `.broken` 备份、非法 userId 归并、过期明细清理、用户上限淘汰、`close()` 落盘；**隐私**：只保存设备短标签、原始 UA 不落盘、旧数据 `ua → device` 迁移、`deviceLabel()` 分类 |
| `stats-api.test.mjs` | 进程内 `createApp().listen(0)` 起临时服务器：静态页面、`/__lan.json`、上报接口、聚合接口、**独立统计页 `/stats`（`/__stats` 为兼容别名、`/stats.json` 别名）**、token 保护、`--no-stats`（store 为 null）、坏 JSON/缺 userId/超大请求体/错误方法/限流 429、持久化跨实例、路径穿越防护、HEAD 请求；**隐私**：统计 JSON 与页面都不含原始 UA、不含 IP 字符串，只保留设备短标签 |
| `engine-scenarios.mjs` | 人类可读的 8 个端到端提醒场景：默认三轮 / 响铃中签到 / 签到立刻静音 / 关闭铃声后 10 分钟续催三轮 / 关闭后签到不再催 / 刷新不重响 / 补响窗口 / 两种药同一时刻合并提醒 |
| `ui-smoke.mjs` | jsdom 里跑真实 UI：渲染今日页 → 切 4 个标签 → 表单添加用药 → 到点自动弹出提醒面板 → 关闭铃声出现「10 分钟后续催」浮动条 → 签到写入 localStorage → 撤销签到 → 复查筛选 → 修改提醒节奏 → 设置页二维码渲染/地址校验/修改分享地址 → **匿名访问静默上报**（fetch 用 mock 捕获上报体，断言不含用药信息/路径/UA），并断言**客户端设置页不显示统计入口/数字、不出现统计页链接、不请求统计聚合接口** |

## 虚拟时钟约定

`reminder.test.mjs` / `engine-scenarios.mjs` 中：

- `now()` 返回测试可控的虚拟时间；
- `setTimer(fn, ms)` 只记录 `{fn, at: now + ms}`，不真实等待；
- `tickAt(t)`：跳到 t 并 `engine.tick()`（模拟页面 1 秒心跳）；
- `advanceTo(t)`：按到期顺序触发已登记的 timer 回调（模拟引擎自走，验证不依赖心跳也能响完 3 轮）。

## 历史修复记录

- `catchUpMs = 0` 曾被 `Number(x) || DEFAULT` 回落到 30 分钟 → 已改为显式解析，
  0 表示「不补历史，但给 60 秒心跳宽容」，由 `reminder.test.mjs` 的回归用例锁定。
- `startRound()` 末尾补 `schedule()`：修复「关闭铃声后的续催」只能靠外部心跳续排定时器的问题。
- 二维码格式信息曾按 (row, col) 转置写入 → 解码全部失败；已修正并被 `qrcode-roundtrip.mjs` 锁定
  （版本 1–10 × L/M/Q/H 全部可解码）。
- 统计上线前补的两处加固：请求体大小限制（413）、路径穿越与并发写入（原子替换 + 防抖）。
