# 服务端部署（飞牛 NAS / Docker）

从零到能用。**镜像在 NAS 上本地构建**，不需要 GHCR 账号，也不需要联网拉私有镜像。

---

## 0. 先想清楚三件事

| 问题 | 为什么重要 |
|---|---|
| **域名** | App 里要填 `https://xxx`。没有域名就只能走内网 IP，出门就用不了 |
| **域名在哪个服务商** | 自动签证书要用它的 DNS API。本文按 Cloudflare 写 |
| **NAS 有没有公网 IPv6** | 家用宽带通常只有 IPv6 可直连，IPv4 基本都在大内网 |

三样暂时都没有也能用，见文末「只用内网」。

---

## 1. 传代码上去

因为要本地构建，`deploy/` 和 `sidecar/` 两个目录都得在 NAS 上，**并且保持兄弟关系**（compose 里是 `context: ./sidecar`）。

最省事的做法：整个仓库拷过去。

```bash
# 在你自己的电脑上，进入项目根目录
rsync -av --exclude node_modules --exclude .git --exclude 'app' \
  ./  nas:/vol1/1000/docker/where-is-it/
```

或者用飞牛的「文件管理」把 `deploy/` 和 `sidecar/` 两个文件夹一起上传到同一个目录下。

传完应该是这样：

```
/vol1/1000/docker/where-is-it/
├── deploy/
│   ├── docker-compose.yml
│   ├── Caddyfile
│   └── .env.example
└── sidecar/
    ├── Dockerfile
    ├── docker-entrypoint.sh
    ├── package.json
    ├── package-lock.json
    ├── tsconfig.json
    └── src/
```

> `app/`（iOS 客户端）不用传，NAS 上不需要它。

---

## 2. 配置环境变量

```bash
cd /vol1/1000/docker/whereis-it/deploy
cp .env.example .env
vi .env
```

要改的只有这几行：

```ini
DOMAIN=shiwu.你的域名.com
ADMIN_EMAIL=你的邮箱@example.com
CF_API_TOKEN=你的_token
SETUP_CODE=家里随便定一个 8 位码
```

**这里不填任何账号密码。** 账号由你在网页上自己注册（下一步）。

`SETUP_CODE` 是邀请码，家人注册时要用。不填的话每次启动会随机生成一个，打在容器日志里：

```bash
docker compose logs sidecar | grep 邀请码
```

`AI_API_KEY` 可以先留空——所有功能都能手动用，只是不自动识别图片。

### CF_API_TOKEN 怎么拿

Cloudflare 控制台 → 右上角头像 → **My Profile** → **API Tokens** → **Create Token** →
用模板 **Edit zone DNS** → Zone Resources 选你的域名 → 创建后复制。

只需要 `Zone.DNS:Edit`，别给全权限。

---

## 3. 构建并启动

```bash
cd /vol1/1000/docker/whereis-it/deploy
docker compose up -d --build
```

第一次构建要装依赖，**3–8 分钟**（取决于 NAS 性能）。之后改代码再 `--build` 会走缓存，快很多。

看进度：

```bash
docker compose logs -f sidecar
```

看到「服务端已启动」和邀请码日志就对了。当前 compose 默认只跑 `sidecar` 一个容器（内网直连 HTTP，没有 Caddy），所以**没有证书要等**——浏览器直接开 `http://NAS的内网IP:8090` 即可。

> 如果你自行在 compose 里加了 Caddy 做 HTTPS 域名访问，那才需要等证书：
> `docker compose logs -f caddy`，看到 `certificate obtained successfully` 再继续。
> 反代模式下记得在 `.env` 里设 `TRUST_PROXY=1`，否则登录限流会把所有请求的来源记为 `unknown`。

---

## 4. 注册第一个账号

浏览器打开 `http://NAS的内网IP:8090`，直接就是注册界面（因为库里还没有账号，程序不会预置默认账号）。

填一个名字和你自己的密码，点「创建并进入」。**这个账号会成为管理员。**

### 家人怎么加入

1. 你（管理员）在网页右上有邀请码 —— 或者在 NAS 上查：
   ```bash
   docker compose logs sidecar | grep 邀请码
   ```
2. 把这个 8 位码发给家人
3. 他们打开同一个网址 → 点「还没有账号？注册」→ 填名字、密码、邀请码

不是谁都能注册，是因为邀请码只有能看容器日志的人才知道。
猜错邀请码会按 IP 限流。

### 为什么不用「随便注册」

这个服务会暴露在家里局域网（以后可能还有公网 IPv6）。
如果谁打开网址都能注册，那等于把家门钥匙挂在门口。

---
## 5. 验证
浏览器打开 `https://你的域名` → 点 **服务状态** 页签：

| 看什么 | 正常值 |
|---|---|
| 磁盘 | 剩余空间有数字，百分比不是红的 |
| **数据目录可写** | **正常** ← 最关键 |
| 照片目录 | 「还没创建（拍第一张照片时自动建）」 |
| AI | 配了 key 是「已配置」，没配是「未配置」 |
| 数据表 | items / places 有行数 |

「数据目录可写」要是红的，看下一节。

---

## 6. 出问题怎么查

### 构建失败

```bash
docker compose build sidecar 2>&1 | tail -40
```

常见原因：

| 报错 | 原因 |
|---|---|
| `bad interpreter: no such file or directory` | `docker-entrypoint.sh` 变成 CRLF 了。Dockerfile 里已加 `sed` 去 CRLF，如果还报就是没生效，手动 `sed -i 's/\r$//' sidecar/docker-entrypoint.sh` |
| `npm ci` 失败 | `package-lock.json` 和 `package.json` 不同步 |
| `no space left on device` | NAS 磁盘满了，Docker 的镜像层很占地方 |

### 容器是绿的，但网页打不开

```bash
docker compose ps
docker compose logs sidecar | tail -30
```

先在**内网**验证服务本身：

```
http://NAS的内网IP:8090
```

打得开 = 服务正常。如果你加了 Caddy 反代却打不开，问题在证书/域名这一层（这时才看 `docker compose logs caddy`）。

### 证书签不下来

按顺序查：

1. `CF_API_TOKEN` 是否有 `Zone.DNS:Edit`，范围是否包含这个域名
2. NS 是不是真的指向 Cloudflare：`dig NS 你的域名`
3. 有没有挡 `_acme-challenge` 的 CNAME

### 「数据目录不可写」

容器以 uid 1001 运行，`./data/app` 是宿主机建的，属主对不上。
症状是**能查能看，但一拍照就失败**。

```bash
cd /vol1/1000/docker/whereis-it/deploy
sudo chown -R 1001:1001 ./data
docker compose restart sidecar
```

不想用 1001，就在 compose 的 sidecar 下加：

```yaml
    user: "1000:1000"
```

（`id -u` 查你 NAS 用户的 uid）

### 手机在外网连不上

1. NAS 上 `curl -6 ifconfig.co`，能回 IPv6 地址才算有公网 IPv6
2. 手机关 WiFi 用 4G 访问 `https://你的域名`
3. 还不行看路由器 IPv6 防火墙是否放行入站 443

**兜底：Tailscale。** NAS 和手机都装，记下 NAS 的 `100.x.x.x`，在 App「服务器地址」里填备用地址。不依赖公网也不需要证书。

---

## 7. 数据与备份

```
deploy/data/app/sidecar.db     数据库
deploy/data/app/photos/        照片（内容哈希命名，天然去重）
deploy/data/caddy/             证书
```

备份点网页：**服务状态 → 下载数据库备份**（走 `VACUUM INTO`，自洽快照）。

> 别直接 `cp sidecar.db`。WAL 模式下最近的写入还在 `sidecar.db-wal`，只拷主文件会少数据——比没备份更糟。

照片 `rsync` 即可：

```bash
rsync -av ./data/app/photos/ /另一个卷/photos-backup/
```

---

## 8. 只用内网（先不上公网）

不想折腾域名证书：

```bash
docker compose up -d --build
```

浏览器开 `http://NAS的内网IP:8090`。

功能完全一样，包括 AI。差别只有：

- 只能局域网访问
- 明文 HTTP，密码在局域网可见。**别把 8090 映射到公网**（compose 里 `"8090:3000"` 默认绑所有网卡，若 NAS 有多网卡/公网 IP，建议改成 `"192.168.x.x:8090:3000"` 只绑内网地址）

之后想上公网，补 `.env` 再 `docker compose up -d`，数据不动。

---

## 9. 更新版本

```bash
# 传新代码上去后
docker compose up -d --build
```

数据在 `./data`，重建容器不会动它。

---

## 10. 常用命令

```bash
docker compose ps                    # 状态
docker compose logs -f sidecar       # 服务日志
docker compose down                  # 停（数据保留）
docker compose up -d                 # 起
docker compose restart sidecar       # 只重启服务
docker system df                     # Docker 占了多少空间
docker image prune -f                # 清掉悬空镜像
```
