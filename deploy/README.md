# 服务端部署（飞牛 NAS / Docker）

从零到能用的完整步骤。全程在 NAS 上进行，不需要在这台机器上装 Node。

---

## 0. 先想清楚三件事

| 问题 | 为什么重要 |
|---|---|
| **域名** | App 里要填 `https://xxx`。没有域名就只能走内网 IP，出门就用不了 |
| **域名在哪个服务商** | 自动签证书要用它的 DNS API。本文按 Cloudflare 写 |
| **NAS 有没有公网 IPv6** | 家用宽带通常只有 IPv6 可直连，IPv4 基本都在大内网 |

如果这三样暂时都没有，可以先只跑内网（见文末「只用内网」），功能都是全的，只是出门连不上。

---

## 1. 准备目录

SSH 登进 NAS，找个空间充足的卷：

```bash
mkdir -p /vol1/1000/docker/whereis-it
cd /vol1/1000/docker/whereis-it
```

需要拿两个文件过来（从仓库的 `deploy/` 目录）：

```bash
# 在你自己电脑上执行，把这两个文件传上去
scp deploy/docker-compose.yml  nas:/vol1/1000/docker/whereis-it/
scp deploy/Caddyfile           nas:/vol1/1000/docker/whereis-it/
```

> `Caddyfile` 必须和 `docker-compose.yml` 放在同一目录，compose 里是按 `./Caddyfile` 挂载的。

---

## 2. 配置环境变量

```bash
cd /vol1/1000/docker/whereis-it
cat > .env <<'EOF'
# ── 域名与证书 ──
DOMAIN=shiwu.你的域名.com
ADMIN_EMAIL=你的邮箱@example.com
CF_API_TOKEN=

# ── 时区 ──
TZ=Asia/Shanghai

# ── AI（先留空也能用，功能全在，只是不自动识别）──
AI_API_KEY=
AI_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
AI_VISION_MODEL=qwen-vl-plus
AI_CHAT_MODEL=qwen-plus

# ── 首次启动的管理员账号 ──
BOOTSTRAP_NAME=管理员
BOOTSTRAP_PIN=改成你自己的密码
EOF
```

**`BOOTSTRAP_PIN` 一定要改。** 默认是 `1234`，服务一上线就是公网可达的状态。

### CF_API_TOKEN 怎么拿

Cloudflare 控制台 → 右上角头像 → **My Profile** → **API Tokens** → **Create Token** →
用模板 **Edit zone DNS** → Zone Resources 选你的域名 → 创建后复制。

权限只需要 `Zone.DNS:Edit`，别给全权限。

---

## 3. 启动

```bash
docker compose pull
docker compose up -d
```

第一次会拉镜像（约 100MB）。然后看日志：

```bash
docker compose logs -f caddy
```

等看到证书签发成功的字样（`certificate obtained successfully`）就好了。
**通常 10–60 秒**，取决于 DNS 生效速度。

然后浏览器打开 `https://你的域名`，用第 2 步设的账号登录。

---

## 4. 验证

浏览器打开 `https://你的域名` → 点 **服务状态** 页签。这一页就是为「部署后确认」而做的：

| 看什么 | 正常值 |
|---|---|
| 磁盘 | 剩余空间有数字，百分比不是红的 |
| **数据目录可写** | **正常** ← 这条最关键 |
| 照片目录 | 「还没创建（拍第一张照片时自动建）」或已有文件数 |
| AI | 配了 key 就是「已配置」，没配就是「未配置」 |
| 数据表 | items / places 都有行数 |

如果「数据目录可写」是红的，看下一节。

---

## 5. 出问题怎么查

### 容器是绿的，但网页打不开

```bash
docker compose ps
docker compose logs caddy | tail -30
```

最常见的是证书没签下来。先在**内网**验证服务本身是好的：

```
http://NAS的内网IP:8080
```

打得开 = 服务正常，问题在证书/域名这一层。

### 证书签不下来

按顺序查：

1. `CF_API_TOKEN` 是否有 `Zone.DNS:Edit` 权限，且范围包含这个域名
2. 域名的 NS 是不是真的指向 Cloudflare（`dig NS 你的域名`）
3. DNS 记录里有没有挡住 `_acme-challenge` 的 CNAME

> **用了 Cloudflare 代理（橙云）的话**：Caddy 走的是 DNS-01 验证，和代理无关，橙云也能签。但橙云会挡住 IPv6 直连，如果你打算让手机直连 NAS，得改成**灰云**（DNS only）。

### 「数据目录不可写」

容器以 uid 1001 运行，而 `./data/app` 是宿主机建的，属主对不上。症状是**能查能看，但一拍照就失败**。

```bash
sudo chown -R 1001:1001 ./data
docker compose restart sidecar
```

不想用 1001 的话，在 compose 里指定跑成你自己的用户：

```yaml
sidecar:
  user: "1000:1000"
```

### 手机在外网连不上

1. 先确认 NAS 真的有公网 IPv6：在 NAS 上 `curl -6 ifconfig.co`，能回一个 IPv6 地址才算
2. 用手机 4G（**关掉 WiFi**）访问 `https://你的域名`，能开就说明链路通
3. 还是不行就看路由器的 IPv6 防火墙是否放行了入站 443

**兜底方案：Tailscale。** NAS 和手机都装，记下 NAS 的 `100.x.x.x`，在 App 的「服务器地址」里填备用地址。不依赖公网，也不需要证书。

---

## 6. 数据在哪、怎么备份

```
./data/app/sidecar.db     数据库
./data/app/photos/        照片（按内容哈希命名，天然去重）
./data/caddy/             证书
```

备份直接点网页：**服务状态 → 下载数据库备份**。它走 `VACUUM INTO`，是自洽的快照。

> 别直接 `cp sidecar.db`。WAL 模式下最近的写入还在 `sidecar.db-wal` 里，只拷主文件会少数据——比没备份更糟。

照片是普通文件，`rsync` 即可：

```bash
rsync -av ./data/app/photos/ /另一个卷/photos-backup/
```

---

## 7. 只用内网（先不上公网）

不想折腾域名和证书，就用这一条：

```bash
docker compose up -d caddy sidecar
```

浏览器打开 `http://NAS的内网IP:8080`。

功能完全一样，包括 AI。区别只有两个：

- 只能在局域网访问
- 走明文 HTTP，登录密码在局域网里可见。所以**别把 8080 映射到公网**

之后想上公网，把 `.env` 补齐再 `docker compose up -d` 就行，不用动数据。

---

## 8. 更新版本

```bash
docker compose pull
docker compose up -d
```

数据在 `./data` 里，重建容器不会动它。

---

## 附：镜像从哪来

`ghcr.io/alang-hub/where-is-it:latest`

由 GitHub Actions 构建（`.github/workflows/docker.yml`），同时出 `linux/amd64` 和 `linux/arm64` 两个架构——飞牛机器如果是 ARM 的也能直接跑。

**要本地改代码重新构建**：

```bash
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```
