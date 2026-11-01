# 部署到自己的服务器（Linux / Windows）

> 本文以云服务器 `192.144.167.166` 为例，把命令里的 IP / 域名换成你自己的即可。
> 本项目**零运行时依赖、无数据库、不需要 `npm install`**，服务器上只需要 Node.js ≥ 18 和一份代码。
> 页面是静态文件，统计接口由 `serve.mjs` 自带，**必须在服务器上运行 Node 服务**（Gitee Pages 等纯静态托管跑不了统计）。

---

## 0. 上线前检查

| 检查项 | 命令 / 做法 |
| --- | --- |
| 能 SSH 登录 | `ssh root@192.144.167.166`（Windows 自带 OpenSSH，PowerShell 直接可用） |
| 系统类型 | `cat /etc/os-release`（Ubuntu / Debian / CentOS / Alibaba Cloud Linux 等） |
| 安全组放行端口 | 云控制台 → 安全组 → 入方向放行 **TCP 4310**（或 80/443，见第 6 节 HTTPS） |
| 域名（可选但强烈建议） | 要做通知 / PWA / 离线，必须 HTTPS，见第 6 节 |

本地代码已经推到 Gitee：`https://gitee.com/lu-mingbo/pill-reminder`（公开仓库，可直接 clone）。

---

## 1. 方案 A：服务器直接 Git 拉取（推荐）

```bash
# 1) 登录服务器
ssh root@192.144.167.166

# 2) 安装 Node 18+ 与 git（Debian / Ubuntu）
apt-get update
apt-get install -y git curl
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt-get install -y nodejs
node -v && git --version

# CentOS / Alibaba Cloud Linux / Rocky 用：
# dnf install -y git
# curl -fsSL https://rpm.nodesource.com/setup_20.x | bash -
# dnf install -y nodejs

# 3) 拉代码
mkdir -p /opt && cd /opt
git clone https://gitee.com/lu-mingbo/pill-reminder.git pill-reminder
cd pill-reminder

# 4) 先手动试跑（Ctrl+C 停止）
node serve.mjs 4310
#   终端会打印：本机 http://127.0.0.1:4310、统计页 http://127.0.0.1:4310/stats
```

浏览器打开 `http://192.144.167.166:4310` 能看到页面，就说明端口与代码都通了。

> 如果仓库是私有的，clone 时会要账号密码：用 Gitee 私人令牌，或改成 `https://用户名:令牌@gitee.com/lu-mingbo/pill-reminder.git`。

---

## 2. 方案 B：本机打包 → scp 上传（不想在服务器装 git 时）

在 **Windows 本地** PowerShell 执行：

```powershell
cd "D:\DSH知识库\DSH知识库\小程序\服药提醒H5"

# 用 git archive 打包「已提交的干净代码」：自动排除 data/、node_modules/、.git
git archive --format=zip -o "$env:USERPROFILE\Desktop\pill-reminder.zip" HEAD

# 上传（Windows 自带 scp；会提示输入服务器密码）
scp "$env:USERPROFILE\Desktop\pill-reminder.zip" root@192.144.167.166:/opt/pill-reminder.zip
```

在**服务器**上解压：

```bash
mkdir -p /opt/pill-reminder
cd /opt/pill-reminder
unzip -o /opt/pill-reminder.zip
node serve.mjs 4310
```

> 也可以用 WinSCP / FileZilla 图形化拖拽上传整个目录，**不要上传 `data/`（本机统计）和 `.git/`**。

---

## 3. 常驻运行：systemd（推荐）

手动 `node serve.mjs` 一退出就停了，用 systemd 托管：

```bash
sudo tee /etc/systemd/system/pill-reminder.service > /dev/null <<'EOF'
[Unit]
Description=Pill Reminder H5 (static + anonymous stats)
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/pill-reminder
ExecStart=/usr/bin/node serve.mjs 4310
Environment=HOST=0.0.0.0
Environment=STATS_TOKEN=把这里换成你自己的查看密码
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now pill-reminder
sudo systemctl status pill-reminder      # 看是否 active (running)
sudo journalctl -u pill-reminder -f      # 实时日志
```

常用命令：

```bash
sudo systemctl restart pill-reminder     # 重启
sudo systemctl stop pill-reminder        # 停止
sudo systemctl disable --now pill-reminder
```

> 进阶：用专用用户运行更安全（`useradd -r -s /usr/sbin/nologin pill`，`User=pill`，
> 并把 `/opt/pill-reminder/data` 目录 `chown` 给该用户）。

不想用 systemd 的话，也可以 `nohup node serve.mjs 4310 > /var/log/pill.log 2>&1 &`，
或装 PM2：`npm i -g pm2 && pm2 start serve.mjs --name pill-reminder -- 4310 && pm2 save && pm2 startup`。

---

## 4. 防火墙 / 安全组

两层都要放行：

1. **云控制台安全组**：入方向 `TCP:4310`（用 Nginx 时改成 80/443 即可）。
2. **系统防火墙**：

```bash
# Ubuntu（ufw）
ufw allow 4310/tcp && ufw reload

# CentOS / Alibaba Cloud Linux（firewalld）
firewall-cmd --permanent --add-port=4310/tcp && firewall-cmd --reload
```

---

## 5. 验证

```bash
# 服务器本机
curl -I http://127.0.0.1:4310/
curl "http://127.0.0.1:4310/stats.json?token=你的密码" | head -c 300

# 从你自己电脑
curl -I http://192.144.167.166:4310/
curl "http://192.144.167.166:4310/stats.json?token=你的密码"
```

手机浏览器打开 `http://192.144.167.166:4310`：
- 设置页的「扫码打开」二维码会自动用 `192.144.167.166` 生成，可直接推荐给别人；
- 统计页在服务器端：`http://192.144.167.166:4310/stats?token=你的密码`（客户端不显示）。

---

## 6. HTTPS（要做通知 / PWA / 离线就必须做）

浏览器的安全策略：**Service Worker、通知、添加到桌面只在 HTTPS（或 localhost）下可用**。
只用 `http://IP:4310` 时：页面、响铃、签到、复查都正常，但「切后台通知」「离线打开」「安装成 App」会不可用，
iOS 尤其严格。

做法：域名解析到 `192.144.167.166`，Nginx 反代 + Let's Encrypt：

```bash
apt-get install -y nginx certbot python3-certbot-nginx

cat >/etc/nginx/conf.d/pill-reminder.conf <<'EOF'
server {
    listen 80;
    server_name med.example.com;      # 换成你的域名

    location / {
        proxy_pass http://127.0.0.1:4310;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 60s;
    }
}
EOF

nginx -t && systemctl reload nginx
certbot --nginx -d med.example.com      # 自动申请证书并配置 443
```

之后用 `https://med.example.com` 访问，Service Worker / 通知 / PWA 全部可用；
systemd 里的服务只监听 `127.0.0.1:4310` 也可以（把 `ExecStart` 改成 `node serve.mjs 4310` 不变，
再在 `Environment=HOST=127.0.0.1` 即可，只让 Nginx 对外）。

---

## 7. 以后更新代码

```powershell
# 本地（Windows）
cd "D:\DSH知识库\DSH知识库\小程序\服药提醒H5"
git add -A
git commit -m "feat: 说明"
git push
```

```bash
# 服务器
cd /opt/pill-reminder
git pull
sudo systemctl restart pill-reminder
```

方案 B 上传的目录没有 git，更新时重新打包 `git archive` + scp + unzip 覆盖，再重启服务。

---

## 8. 统计与数据

- 统计数据在服务器 `data/stats.json`（首次有人访问后自动创建），**不会随代码提交**；
- 部署后统计从 0 开始，只统计匿名访问（随机设备 ID、访问次数、心跳），不记录 IP、不保存原始 UA；
- 查看：`http://192.144.167.166:4310/stats?token=你的密码`（建议始终设置 `STATS_TOKEN`）；
- 备份：`cp /opt/pill-reminder/data/stats.json /root/stats-backup-$(date +%F).json`；
- 关闭统计：systemd 的 `ExecStart` 改成 `node serve.mjs 4310 --no-stats`。

---

## 9. 安全清单

- [ ] `STATS_TOKEN` 设置成随机长密码，不要用 123456；
- [ ] 只放行需要的端口（4310 或 80/443），不要开放全端口；
- [ ] 能上 HTTPS 就上（第 6 节），别在公网裸奔 HTTP 登录式操作（本应用无账号，风险低但仍建议）；
- [ ] 用非 root 用户跑 Node（systemd `User=pill`）；
- [ ] `data/` 定期备份；
- [ ] 如用 Nginx，可额外限制 `/stats` 只允许自己的 IP 访问：
      `location = /stats { allow 你的IP; deny all; proxy_pass ...; }`。

---

## 10. 常见问题

| 现象 | 原因 / 解决 |
| --- | --- |
| 打不开 `http://IP:4310` | 安全组没放行 / 系统防火墙没放行 / 服务没起（`systemctl status`） |
| `node: command not found` | 没装 Node，回到第 1 节；确认 `node -v` ≥ 18 |
| `502 Bad Gateway`（Nginx） | Node 服务没起或端口不对：`systemctl status pill-reminder`、`curl 127.0.0.1:4310` |
| 提示 `EADDRINUSE` | 端口被占用：换端口（如 8080）或 `lsof -i:4310` 找到进程 |
| 手机扫码打不开 | 二维码里是 `localhost` 时手机访问不了；在服务器上打开设置页会使用公网 IP/域名自动生成；或检查安全组 |
| 切后台不提醒 / 不能添加到桌面 | 用的是 HTTP，不是 HTTPS：见第 6 节 |
| 统计页 401 | 设置了 `STATS_TOKEN`，地址要带 `?token=你的密码` |
| 关闭终端后服务停了 | 没用 systemd / PM2 托管，见第 3 节 |

---

## 11. 如果服务器是 Windows Server

```powershell
# 安装 Node.js 20 LTS（官网 msi），然后：
cd C:\pill-reminder
node serve.mjs 4310

# 防火墙入站放行 4310（管理员 PowerShell）
New-NetFirewallRule -DisplayName "PillReminder 4310" -Direction Inbound -Protocol TCP -LocalPort 4310 -Action Allow
```

要开机自启/常驻，可用 [NSSM](https://nssm.cc/) 把 `node serve.mjs 4310` 注册成 Windows 服务，或用任务计划程序。

---

## 12. 可选：Docker

```bash
# 服务器上
mkdir -p /opt/pill-reminder && cd /opt/pill-reminder
# 先把代码放进来（方案 A 或 B）
docker run -d --restart=always --name pill-reminder \
  -p 4310:4310 -v /opt/pill-reminder/data:/app/data \
  -w /app node:20-alpine node serve.mjs 4310
```

统计文件挂载在宿主机 `/opt/pill-reminder/data`，容器重建不丢。
