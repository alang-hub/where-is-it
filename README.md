# 东西放哪了

拍一张照，就知道东西放在哪；找东西时问一句就够。

自托管、家人共用、数据全在自己 NAS 上。

---

## 它解决什么

「我护照放哪了？」

普通备忘录解决不了这个问题——因为你不记得当初记在哪。这个应用的核心是**物品位置的事件溯源**：

- 东西**现在在哪**不存在字段里，而是由事件流推导
- 因此天然有历史：上个月在抽屉、上周挪到行李箱、前天借给妈妈
- **搬动盒子，盒子里所有东西的路径自动跟着变**（这是同类软件普遍缺的）
- 借出、归还、丢失都是同一套事件，不需要额外概念

### 和 Homebox / 其他方案的区别

| 能力 | Homebox | 本应用 |
|---|---|---|
| 位置树、分类、标签、照片 | ✅ 很成熟 | ✅ |
| 物品移动历史 | ❌ 改了就覆盖 | ✅ 事件流 |
| **搬容器时子物品跟随** | ❌ | ✅ **核心** |
| 借出 / 归还记录 | ❌ | ✅ |
| 原生 iOS App（TrollStore） | ❌ 仅网页 | ✅ |
| AI 拍照识别 + 可编辑预填 | 需装 Companion | ✅ 内置 |
| 中文自然语言问答 | 部分 | ✅ |
| AI 挂掉时能否正常用 | — | ✅ 全功能降级 |
| 离线浏览与离线写入 | ❌ | ✅ 队列补发 |
| 二维码位置贴纸 | ✅ | ✅ + 短码兜底 |
| 超期未动清单 | ❌ | ✅ |
| 导出 CSV / JSON | 部分 | ✅ |

---

## 设计信条

> **AI 是加速器，不是必要条件。**

任何时候、任何人、任何 AI 状态，都能完成入库和查找：

- AI 结果是**可编辑的预填值**，用户不确认就不入库
- 识别中可以随时「跳过」，立刻手填
- 设置里有全局开关，关掉 AI 后拍照直接进手填表单，不花钱
- AI 接口**永不返回错误码**：挂了就返回 `available:false`，客户端转空表单
- 用户的每次手动修正都会记进样本池，下次识别时作为 few-shot 注入——**越用越准，且不额外花钱**

---

## 架构

```
┌─ iPhone App (Expo + React Native) ────────────┐
│  拍照 → 本地压到 1600px webp → 上传           │
│  AI 结果进「可编辑预填表单」                   │
│  主/备服务器地址自动切换                       │
└──────────────────┬────────────────────────────┘
                   │ HTTPS
┌──────────────────▼────────────────────────────┐
│  飞牛 NAS · Docker Compose                     │
│  ┌──────────────────────────────────────────┐ │
│  │ caddy     443 → sidecar:3000（自动证书）  │ │
│  ├──────────────────────────────────────────┤ │
│  │ sidecar   Node 24 + Hono + node:sqlite    │ │
│  │           events 事件流 / 容器传导         │ │
│  │           /api/ai/*（key 只在这里）        │ │
│  └──────────────────────────────────────────┘ │
└───────────────────────────────────────────────┘
```

**零原生依赖**：用 Node 24 内置的 `node:sqlite`（含 FTS5），不需要 `better-sqlite3`，不需要 `sharp`（压缩在客户端做）。Docker 镜像小、构建快、不会有编译失败。

---

## 快速开始

### 1. 部署服务端（NAS）

完整步骤见 **[deploy/README.md](deploy/README.md)**。最简版本：

```bash
# NAS 上：deploy/ 和 sidecar/ 要在同一个目录下
cd /vol1/1000/docker/whereis-it/deploy
cp .env.example .env
vi .env                     # 填 DOMAIN、ADMIN_EMAIL、CF_API_TOKEN、SETUP_CODE
docker compose up -d --build
```

镜像在 NAS 上本地构建，第一次 3–8 分钟。

**账号自己注册。** 第一次打开网页，填名字和密码就会创建管理员账号 —— 程序不会预置任何默认账号。

之后家人注册需要邀请码，详见 [deploy/README.md](deploy/README.md#3-注册第一个账号)。

验证：
```bash
curl https://你的域名/api/health
# {"ok":true,"service":"where-is-it",...}
```

更完整的体检用浏览器打开 `https://你的域名` → **服务状态** 页签，那里能看到磁盘水位、AI 配置、**数据目录可写性**、各表行数。

> 证书没签下来时，还有个内网入口 `http://NAS的IP:8080`，不用证书也能用。

### 2. 打包 iOS App

推到 GitHub，Actions 会自动构建未签名 IPA：

1. 打开仓库的 **Actions** → **Build unsigned IPA for TrollStore**
2. 等约 15–25 分钟
3. 下载 artifact `where-is-it-unsigned-ipa`

也可以在本地跑（**需要 macOS**，Windows 无法生成 iOS 工程）：
```bash
cd app
npm install
npx expo prebuild --platform ios
# 然后用 Xcode 打开 app/ios/*.xcworkspace 构建
```

### 3. 安装到 iPhone（TrollStore）

1. 把 IPA 传到手机（AirDrop / 文件 App / 网盘都行）
2. 在「文件」里长按 IPA → **共享** → **TrollStore**
3. TrollStore 里点 **Install**
4. 打开 App，填服务器地址 + 名字 + 密码

已安装的 App 永久有效，不会 7 天过期，家人各自装一次即可。

---

## 网络配置（关键）

主地址走域名 + IPv6，备用地址走 Tailscale。App 里两个都填，主地址 4 秒不通会自动切备用。

### IPv6 必查清单（按顺序排查）

1. **DNS 加 AAAA 记录**（不是 A 记录），指向 NAS 的 IPv6
2. **飞牛防火墙放行 443**（TCP + UDP）
3. **路由器 IPv6 防火墙放行入站 443** ← 90% 的「配了但不通」都在这
4. 跟运营商确认下发了**公网** IPv6（有些地区只给内网 IPv6）
5. 在外部网络（用手机流量）验证：`curl -6 https://你的域名/api/health`
6. 如果 Cloudflare 托管 DNS，**必须关掉小云朵代理**（灰云），否则它只转发 IPv4

### Tailscale 兜底（强烈建议）

公司 WiFi、部分公共网络、老路由器默认关 IPv6——这些场景域名一定不通。所以：

```bash
# NAS 上装 Tailscale，记下它的 100.x.x.x 地址
# 在 App 的「服务器地址」里，备用地址填：
http://100.x.x.x:3000
```

Tailscale 地址走内网直连，任何网络环境下都能用。

### 证书

Caddy 用 **DNS-01** 验证，不需要开放 80 端口。

⚠️ **官方 `caddy:2` 镜像不含 DNS 插件**，`dns cloudflare` 会启动失败。三种选择：

```yaml
# A) 用社区预编译镜像（docker-compose.yml 里的默认值）
image: serfriz/caddy-duckdns-cloudflare:latest

# B) 自己 build
#    https://github.com/caddy-dns/cloudflare + xcaddy

# C) 域名不在 Cloudflare
#    换对应服务商的镜像，并改 Caddyfile 里的 dns 那一行
```

---

## AI 配置

默认接阿里云百炼（OpenAI 兼容端点），识别 + 问答一个月通常不到 10 元。

```env
AI_API_KEY=sk-xxx
AI_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
AI_VISION_MODEL=qwen-vl-plus
AI_CHAT_MODEL=qwen-plus
DAILY_AI_LIMIT=300     # 每日上限，防刷爆
```

换其他服务商只改这几行。智谱：
```env
AI_BASE_URL=https://open.bigmodel.cn/api/paas/v4
AI_VISION_MODEL=glm-4v-plus
AI_CHAT_MODEL=glm-4-plus
```

**不配 `AI_API_KEY` 也完全可用**——所有功能降级为手动，只是没有自动识别和自然语言理解。

### 成本控制

- 同一张图按 sha256 缓存，重复上传不重复花钱
- 相同问题按 hash 缓存 24 小时
- 每日调用计数存库，超限直接返回友好提示
- 关掉 AI 开关时产生零调用

---

## 录入方式：拍照和打字同等重要

首页底部有两个并列入口，**不强迫先拍照**：

```
┌─────────────────────────┐
│  ✏️ 打字  │  📷 拍照     │
└─────────────────────────┘
```

**拍照**：对着抽屉拍一张 → AI 识别 → 可编辑预填 → 入库。

**打字**（`/add-text`）：
- 不需要相机，不需要相机权限
- 一次可以录多行，逐行填名字、分类、备注
- 填完清空表单但**保留位置**，方便连续记下一批
- 不调用 AI，不产生任何费用

### 什么时候用哪个

| 场景 | 建议 |
|---|---|
| 一整个抽屉几十件东西 | 拍照，AI 一次列出来 |
| 只记一行「备用钥匙在玄关鞋柜」 | 打字，更快 |
| 相机坏了 / 不想给权限 | 打字 |
| 东西不在手边，只想记个名字 | 打字 |
| 已经在别处查到了名字，批量录入 | 打字，一行一个 |

位置页也有「+ 记一笔」入口，会带好当前容器 id 直接进录入页。

### 语音输入

在文字录入页有个「🎤 说一句，自动拆成多行」按钮。

说：「护照、户口本、身份证」→ 自动变成三行，分类也顺手猜好（都是「文件」）。

**技术选择**：用系统自带的语音识别（iOS Speech 框架 / Android SpeechRecognizer），
不上传到自己的服务器，也不需要额外 API key。

**拆分逻辑**（`speech-text.ts`，纯函数，31 个单测覆盖）：

| 输入 | 输出 |
|---|---|
| `护照、户口本、身份证` | 3 行 |
| `数据线和网线以及转接头` | 3 行 |
| `螺丝刀 扳手 还有卷尺` | 3 行（按停顿的空格也切） |
| `三件T恤` | 1 行「T恤」（去掉量词） |
| `和平鸽摆件` | 1 行（「和」不是连接词） |

**分类猜测**：护照→文件、充电宝→电源、锅铲→厨具、移动硬盘→电子……

这里踩过一个坑值得记录：「盘」这个字同时属于「硬盘」和「盘子」。
最初用单字匹配，「移动硬盘」被判成了厨具。
现在改成**存储类优先判定 + 餐具用具名词**（盘子/餐盘），两边都对。

**降级**：设备不支持、权限被拒、识别失败，全部安静退回打字，不阻断录入。

---

## Web 管理页（不装 App 也能用）

浏览器打开 `https://你的域名` 就能用，不需要装任何东西。两个页签：

**找东西**：搜物品（含自然语言问答）、浏览位置层级、看里面的东西。

**服务状态**：这是 Docker 部署后最该看的一页——

| 看什么 | 说明 |
|---|---|
| 磁盘水位 | 剩余空间 + 已用百分比，超过 90% 直接变红报警 |
| 规模 | 物品 / 位置 / 照片文件数 / 照片总大小 / 运行时长 |
| AI | 配没配上、密钥掩码（`sk-***xyz`）、模型名、今日用量、并发队列 |
| 存储 | 数据库体积、WAL 体积、照片目录能不能读写 |
| 数据表 | 10 张表各自多少行 |
| 运行环境 | Node 版本、平台、SQLite 版本、时区、PID |

底部三个操作：**刷新** / **下载数据库备份** / **清理过期数据**。

**不做什么**：录入。拍照和语音在浏览器里体验差很多，录入还是用 App。

**实现方式**：单文件内嵌 HTML，零依赖、零构建、不含外部资源。跟 sidecar 一起打包，Docker 镜像不变大，也不会出现构建失败。复用同一套 token 认证。

适合的场景：
- 家人还没装 App，先让他们用浏览器查
- 在别人电脑上临时查一下
- 部署完确认服务真的正常，而不是「容器是绿的」
- 换机器前导一份库出来

### 部署后有哪几个入口

| 入口 | 条件 | 用途 |
|---|---|---|
| `https://你的域名` | 证书签发成功 | 正常使用，公网可访问 |
| `http://NAS的IP:8080` | compose 里发布了 8080 | **证书没签下来时的救命通道**，只能内网 |

第二条是明文 HTTP。登录密码在局域网里可见，只在家里用，**别映射到公网**。不要就删掉 compose 里那行 `"8080:8080"`。

> 为什么需要它：sidecar 没有发布端口（只 `expose: 3000`），Caddy 一旦启动失败或证书签不下来，整个服务就**没有任何界面可以进**。这种情况下人只能 exec 进容器敲命令看日志，而这恰恰是最不该要求用户会的事。

### 健康检查

```
GET /api/health
→ {"ok":true,"db":"ok","items":11,...}
```

真会去探一次数据库，连不上返回 **503**。给 Caddy 的 healthcheck 和外部监控用。

---

## 项目结构

```
sidecar/                 服务端
  src/
    index.ts             入口
    app.ts               Hono 应用与中间件
    db/
      schema.ts          全部表结构 + item_current 视图
      index.ts           连接、事务、变更记录
    lib/
      places.ts          位置树、子树递归、环检测、容器搬迁
      items.ts           物品、事件流、借出归还
      search.ts          三路混合检索 + RRF 融合
      ai.ts              Provider 抽象、识别、查询翻译、降级
      fts.ts             中文逐字分词
      auth.ts            PIN 哈希、令牌
      images.ts          内容寻址去重存储
    routes/              auth / places / items / ai / sync
  test/
    core.test.ts         位置树、事件、容器传导、事务
    search.test.ts       分词、搜索、分页
    e2e.mjs              端到端（真 HTTP）

app/                     客户端（Expo + expo-router）
  app/
    _layout.tsx          根布局
    index.tsx            入口重定向
    login.tsx            登录 + 服务器地址
    home.tsx             首页：搜索框 + 位置卡 + 物品栅格 + 双入口（打字/拍照）
    add-text.tsx         ★ 纯文字 + 语音录入（可增行、自动拆分）
    scan.tsx             ★ 拍照入库（抽屉式，可连续拍）
    item/[id].tsx        详情 + 时间线 + 移动/借出/丢弃
    place/[id].tsx       位置内物品 + 子容器 + 贴纸入口
    search.tsx           问答结果
    settings.tsx         设置、借出未还、AI 开关与准确率、改密码
    stale.tsx            长期没动过
    export.tsx           导出清单
    ai-insights.tsx      AI 学得怎么样
    label/[id].tsx       位置贴纸
    scan-label.tsx       扫贴纸
    src/
      api.ts             API 客户端（主备地址自动切换）
      store.ts           zustand 状态
      sync.ts            同步引擎（先推后拉）
      offline.ts         本地缓存与操作队列
      notifications.ts   借出提醒（本地通知）
      speech.ts          语音识别 hook
      speech-text.ts     口语拆分与分类（纯函数，可单测）
      theme.ts           设计 token 单一真源
      components/
        DraftItemRow.tsx ★ AI 候选与手动添加共用的可编辑行
        ItemCard.tsx     照片卡、位置卡、渐变遮罩
        PlaceLabel.tsx   二维码贴纸
        SyncBar.tsx      离线/待同步状态条
        ui.tsx           骨架屏、按钮、空状态、置信度

deploy/                  Docker Compose + Caddy
.github/workflows/       iOS 打包
```

---

## 本地开发

### 服务端

需要 **Node 22.6+**（用到内置 `node:sqlite`）。

```bash
cd sidecar
npm install
npm test                    # 29 个单测
DATA_DIR=./data npm start   # 起在 3000

# 端到端（另开一个终端）
PORT=3000 node test/e2e.mjs
```

### 客户端

```bash
cd app
npm install
npx tsc --noEmit            # 类型检查
npx expo start              # 用 Expo Go 或模拟器看界面
npx expo export --platform ios   # 验证 JS 能否打包
```

> **本地注意**：iOS 原生工程只能由 macOS / Linux 生成。Windows 上可以做类型检查、跑 Expo Go 看界面、导出 JS bundle，但 `expo prebuild --platform ios` 会跳过。真正的 IPA 走 GitHub Actions。

---

## 数据与备份

所有状态在两个文件里：

```
deploy/data/app/sidecar.db        SQLite 库（含 FTS 索引）
deploy/data/app/photos/           照片（按内容哈希命名，天然去重）
```

备份：

**方式一（推荐）**：Web 管理页 → 服务状态 → **下载数据库备份**。

它走 `VACUUM INTO`，写出的是一份自洽的完整快照，WAL 里没落盘的写入也在里面。

> 为什么不能直接拷 `sidecar.db`：WAL 模式下还有 `sidecar.db-wal` 没合并进主文件。只拷主文件会丢掉最近的写入，打开一看少几条数据，**比没有备份更糟**——你以为备份了。

照片是内容寻址的普通文件，直接 `rsync` 即可：

```bash
rsync -av deploy/data/app/photos/ /另一个卷/photos-backup/
```

**方式二（命令行）**：

```bash
cd deploy/data/app
sqlite3 sidecar.db "VACUUM INTO 'backup.db'"
tar czf backup-$(date +%F).tgz backup.db photos/
```

建议加进 NAS 的定时任务，备份到另一个卷。

---

## API 速查

```
POST   /api/auth/login           {name, pin} → {token, user}
GET    /api/places               位置树
POST   /api/places               建位置
PATCH  /api/places/:id           改名 / 改父级（改父级触发容器搬迁）
GET    /api/places/:id/items     该位置下物品
GET    /api/places/:id/label     位置贴纸（深链 + 短码）
POST   /api/places/labels        批量贴纸
GET    /api/items?q=&place_id=   列表 / 搜索
POST   /api/items                入库（支持 multipart 带照片、批量）
GET    /api/items/:id            详情 + 时间线
POST   /api/items/:id/move       移动
POST   /api/items/:id/event      借出 / 归还 / 丢失
GET    /api/lends/open           借出未还
GET    /api/stale-items?days=    超期未动
GET    /api/export?format=csv    导出（csv / json，仅 owner）
GET    /api/suggest?q=           输入建议
POST   /api/ai/recognize         图片 → 候选（永不报错）
POST   /api/ai/ask               问题 → 回答
GET    /api/ai/stats             AI 准确率
GET    /api/ai/insights          AI 洞察：错在哪、学到什么
GET    /api/sync?since=          增量拉取
POST   /api/sync/push            离线操作批量补发
GET    /api/admin/system         部署体检（磁盘/AI/存储/表，仅 owner）
GET    /api/admin/backup         下载数据库快照（VACUUM INTO，仅 owner）
POST   /api/admin/cleanup        手动清理过期数据（仅 owner）
```

---

## 离线与同步

### 能做什么

| 场景 | 行为 |
|---|---|
| 断网浏览 | ✅ 读本地缓存，界面顶部显示「离线中」 |
| 断网搜索 | ✅ 本地模糊匹配（字符覆盖率算法） |
| 断网入库 | ✅ 进队列，联网后自动补发（**照片会丢**，见下） |
| 断网移动/借出 | ✅ 同上 |
| 补发时单条失败 | ✅ 跳过这条继续发其他的，失败原因记在队列里 |

**离线入库的两个已知损失**

1. **照片传不上去。** 队列存的是 JSON，塞不进二进制。断网时拍的照片只留在相册里，不会自动补传。东西的名称、分类、位置都能补发，唯独照片要自己补。
2. ~~AI 识别信息丢失~~ → 已修。原来离线补发只搬了 `name_source`，`category_source` / `ai_confidence` / `ai_raw` 全丢，导致离线录入的 AI 结果被当成人工填写，AI 准确率统计失真。现在前后端都搬全字段，并有联调测试守着。

### 冲突策略

不做三方合并。离线操作带原始时间戳，联网后按发生顺序推给服务端，服务端按序执行 = 后写胜。

家用场景下几个人同时改同一件东西的概率极低，为它上 CRDT 是过度设计。

### 为什么先推后拉

如果先拉后推，刚在离线时新建的东西会被拉取结果覆盖。所以同步顺序固定为：**先补发队列，再拉取增量**。

---

## 位置贴纸

在位置页点「贴纸」生成二维码，打印贴在盒子上。

二维码内容：`whereisit://place/pl_xxxxx`
贴纸下方另印一个短码（如 `dnxbz3d9q6pf`），二维码被裁坏或扫不动时手动输入。

扫码入口在首页右上角 🏷️。扫码后直达该容器，能看到里面所有东西。

**打印建议**：截图 → 贴到 Word 排版 → 打印 → 剪开 → 透明胶贴在盒子正面。每个不小于 4cm×4cm。

---

## 已知限制

| 限制 | 说明 |
|---|---|
| 无远程推送 | TrollStore 应用拿不到 APNs entitlement。借出提醒用**本地通知**，App 打开时重排；一周不开 App 就不会提醒这一周内新到期的东西 |
| iOS 14.0–17.0 | TrollStore 支持范围。iOS 17.4+ 不适用 |
| 原生工程需 macOS | Windows 上无法生成 Xcode 工程，IPA 走 GitHub Actions |
| 离线照片不入队 | 断网时入库只记文字，照片丢弃（因为要等联网才能传）。联网后可在物品详情补拍 |
| 单户规模 | 按 5000 件物品 / 5000 张照片设计。更大需换 Postgres |


## 缺陷清单（35 项）

开发过程中实测发现并修复的问题。每条都有回归测试覆盖。

### 1. 离线推送重复入库（严重）

**现象**：网络超时后客户端重发同一批离线操作，服务端无幂等保护，同一件东西被创建多次。

**修复**：新增 `op_log` 表，`op_id` 作主键。执行前先查，已执行过直接返回旧结果。关键点是**幂等日志与业务操作在同一事务内写入**。

### 2. 静态文件路径穿越（严重）

**现象**：用 `startsWith(root)` 判断，但 `/data/photos-evil/x` 以 `/data/photos` 开头，能绕过校验。

**修复**：只接受单层文件名（图片本就是内容哈希命名），再要求解析后路径带分隔符前缀。

### 3. AI 配额永不生效（严重）

**现象**：配额只在识别**成功**时计数。AI 一直超时时每次都真实产生费用，但配额认为用了 0 次。

**修复**：只要发出请求就记一次（`logAiCall` 移到调用之前）。

### 4. 任意文件伪装成图片

**现象**：只信客户端 `Content-Type`，HTML 声明成 `image/webp` 就能存进照片目录。

**修复**：校验 magic bytes（RIFF/WEBP、JPEG、PNG、HEIC），扩展名以实际内容为准。

### 5. 搜索注释与实现不符

**现象**：注释写「查不到时回落到 LIKE」，实际只有 FTS MATCH。搜 `硬盘A` 找不到 `硬盘 A`。

**修复**：`listItems` 改用 LIKE 做关键词匹配（任何字符都安全）。

### 6. 借出后位置丢失（严重）

**现象**：`lend` / `return` / `lost` 事件没带 `to_place`，`item_current` 算出 NULL，回答成了「护照在还不知道在哪」。

**修复**：只有 `place` / `move` 改变物理位置，其余事件沿用当前位置。

### 7. 批量入库分页丢数据

**现象**：游标只用 `created_at`。批量入库时多件物品在**同一毫秒**创建，翻页必然重复或遗漏。

**修复**：改用 `(created_at, id)` 复合游标。

### 8. 位置照片永远显示不出来

**现象**：`/places/flat` 没返回 `photo`，详情页位置卡传的是 `photo={null}`。

**修复**：接口补字段，位置创建/修改支持 multipart 上传。

### 9. 断网时移动/借出直接失败

**现象**：`writeOrQueue` 写了但没被调用。

**修复**：三个写操作全部接入离线队列，并区分「网络错误（入队）」与「业务拒绝（直接报错）」。

### 10. CORS 非法组合

**现象**：`origin: '*'` 配 `credentials: true` 是浏览器会拒绝的非法组合。

**修复**：改 `credentials: false`（认证走 Authorization 头）。

### 11. 已丢弃物品仍出现在列表和搜索（严重）

**现象**：标记 `discard` 后，位置计数会排除（正确），但列表和搜索仍能找到（错误）。

**修复**：抽出统一的 `ITEM_ALIVE` 条件，在所有查询路径上使用。

### 12. 归档位置仍能接收子位置和物品（严重）

**现象**：位置删掉后还能在它下面建东西、往里放东西，数据变成永远看不到的孤儿。

**修复**：`createPlace` / `createItem` / `appendEvent` / `updatePlace` 全部检查 `archived_at`。

### 13. 归档位置下的子位置以孤儿身份出现在树里

**现象**：树查询只过滤记录本身，归档父位置下的子位置会脱离父节点冒出来。

**修复**：组装树时检查父节点是否在集合中，不在就整枝丢弃。

### 14. changes / op_log 表无限增长

**现象**：两张日志表都没有清理机制，跑一年积累几十万行。

**修复**：新增 `cleanup()`，启动时跑一次 + 每日跑一次。`changes` 保留 30 天，`op_log` 7 天。

### 15. 孤儿借出记录

**现象**：物品删除后，`lends` 里还留着未归还记录。

**修复**：清理任务顺带删除对应物品已不存在的借出记录。

### 16. 拍照默认位置是错的（严重）

**现象**：注释写「默认选上次用的位置」，实际取的是「列表里第一个 container/furniture」。`flat` 按名称排序，跟用户上次用什么毫无关系。**东西会被默默放进错误的盒子。**

**修复**：用 `AsyncStorage` 真正记住上次的位置，并校验它还在。

### 17. 前端没有删除位置的入口

**现象**：`api.deletePlace` 定义了但从未被调用，建错的位置删不掉。

**修复**：位置页加删除按钮，前置提示「还有 N 个子位置 / M 件东西」。

### 18. 无法区分「删除记录」和「东西扔了」

**现象**：只有删除，没有「丢弃」。扔了东西只能删记录，等于抹掉历史。

**修复**：物品详情页加「丢弃」。仍可通过 `/items/:id/history` 查完整时间线。

### 19. 离线缓存不响应删除

**现象**：家人在别的设备删了东西，本机同步后缓存里还留着。

**修复**：同步时检查 `deleted_at` / `archived_at`，非空的从本地缓存移除。

### 20. 登录可无限暴力破解（严重）

**现象**：6 位 PIN 只有 100 万种组合，没有失败次数限制。实测连续 20 次错误密码全部放行。

**修复**：按「用户 + IP」计数，15 分钟内失败 5 次锁定 15 分钟。**锁定期间即使密码正确也拒绝**。

### 21. Token 永不过期（严重）

**现象**：`tokens` 表没有 `expires_at`，一次登录永久有效，等于永久后门。

**修复**：90 天有效期 + 滑动续期（剩余不足 30 天才写库）。改密码时吊销其他会话。

### 22. 没有修改密码功能

**现象**：只能退出登录，改不了 PIN。默认密码「1234」永远改不掉。

**修复**：`POST /api/auth/change-pin`（验证原密码）+ `logout-all`（手机丢了用）。

### 23. `?limit=abc` 触发 500（严重）

**现象**：`Number('abc')` 是 NaN，`Math.min(Math.max(NaN,1),200)` 还是 NaN，拼进 SQL 变成 `LIMIT NaN`，语法错误。任何人构造 URL 就能打出错误日志。

**修复**：统一用 `parseIntParam` / `parseLimit`，非有限数用兜底值。

### 24. 照片文件永久堆积

**现象**：删除物品只删数据库记录，磁盘上的照片永远留着。

**修复**：`cleanupOrphanPhotos` 删除无引用文件，**保留 1 天宽限期**（刚上传还没写库的那一瞬间是无引用的）。

### 25. AI 调用无并发限制

**现象**：连点几次「拍照识别」或一家人同时用，每个请求都直接打云端 API。

**修复**：4 路并发信号量，超出的排队。

### 26. 测试会往仓库里留文件

**现象**：图片测试把文件写到 `test-tmp-images/`，跑完不清理。

**修复**：`after()` 钩子自动删除，目录加进 `.gitignore`。

### 27. 位置计数只统计直接子级

**现象**：「家」显示 0 件，东西实际都在卧室、厨房的盒子里。用户会以为数据丢了。

**修复**：自底向上递归累加，父位置显示含后代的总数。

### 28. SecureStore 在 Web 上直接抛异常

**现象**：`setValueWithKeyAsync is not a function`，登录卡死。代码假设原生模块在任何环境都可用。

**修复**：按平台分流（原生用 SecureStore，Web 用 AsyncStorage），并对 `expo-sqlite` / `expo-notifications` 同样加降级。

### 29. `/places/:id/items` 返回裸数据

**现象**：直接返回数据库原始行，没有 `path` / `place_chain` / `is_lent`，还漏了 `discard` 过滤。Web 页里所有物品都显示「还没放位置」。

**修复**：改为复用 `listItems`。**同一个数据在不同接口里长不一样，是这类 bug 的根源。**

### 30. Web 管理页统计栏出现灰色方块

**现象**：`.sep` 被渲染成 71×26 而不是 1×26。

**原因**：`.stats > div { flex: 1 }` 也命中了 `.sep`（同为直接子元素），特异性相同但写在后面，把 `flex: none` 覆盖了。

**修复**：选择器改成 `.stats > .sep`，特异性更高。

### 31. Web 管理页脚本语法错误

**现象**：页面 HTML 正常，但所有按钮没反应。

**原因**：拼接字符串写成 `"...<div class=\"card\">";` —— 双引号字符串里又转义双引号，字符串提前结束，整个 `<script>` 语法错误。

**修复**：统一用单引号包 HTML 片段，**并加测试用 `new Function()` 校验内嵌脚本语法**。这类 bug 页面看起来是好的，只有交互失效，单测抓不到。

### 32. Docker 部署后没有任何可进的界面

**现象**：`docker compose up -d` 之后三个容器都是绿的，但浏览器打不开 `http://NAS的IP:3000`（sidecar 只 `expose` 没 `ports`），唯一入口是域名。**证书一旦签不下来，整个服务没有任何界面可进**，只能 exec 进容器看日志——而这正是最不该要求用户会的事。

**修复**：
1. Web 管理页加「服务状态」页签：磁盘水位、照片目录可写性、AI 配置与密钥掩码、各表行数、运行环境。
2. 新增 `/api/admin/system`（体检）、`/api/admin/backup`（`VACUUM INTO` 快照）、`/api/admin/cleanup`（手动清理）。
3. Caddyfile 加 `http://:8080` 明文入口，compose 发布 8080，作为证书失败时的救命通道。

**教训**：健康检查报 `{"ok":true}` 不等于「用户能用」。要看的是**人从哪个 URL 能进得来**。

### 33. 备份直接拷 sidecar.db 会丢数据

**现象**：README 原来教用户 `sqlite3 sidecar.db "VACUUM INTO 'backup.db'"`——这条是对的，但同时暗示「拷文件就行」。

**原因**：WAL 模式下最近的写入还在 `sidecar.db-wal` 里。只拷主文件，打开一看少几条数据，**比没有备份更糟**：你以为备过了。

**修复**：管理页的备份按钮走 `VACUUM INTO`，写出的副本自洽；单测会真的打开导出的文件比对物品数，并把二进制按 `arrayBuffer()` 读（用 `text()` 会被 UTF-8 解码改坏，这条一开始就踩到了）。

### 34. App 没有图标

**现象**：装到手机上是默认占位图。检查 IPA 里的 `AppIcon60x60@2x.png` 只有 **495 字节**，PIL 直接报 `broken data stream`。

**原因**：`app.json` 没有 `icon` 字段，项目里也没有 `assets/` 目录。Expo 只能塞一个占位资源进包。

**修复**：画了一个等距收纳盒（盒口敞开、露出里面的东西），生成脚本 `tools/make-icon.py` 可复现。

图标本身改了四轮，全是被 60px 桌面尺寸逼出来的：

1. 第一版留白太多 → 桌面上显得小一号，放大到几乎撑满画面
2. 盒口内缩过深（0.62）→ 缩到 60px 后糊成一个黑坑，改到 0.80
3. 球画在盒子之后 → 凸到正面像贴上去的鸡蛋。改成「挖口 → 画球 → 用前沿盖住球的下半部」
4. 球半径 0.46 → 球和盒子一样高，缩小时两者糊成一个圆，改到 0.36

> 验证方式：iOS 打包会把 PNG 转成 Apple 私有的 **CgBI** 格式（BGR 通道 + 预乘 alpha + 裸 deflate 流），PIL 读不了。得自己解析 chunk 并用 `zlib.decompressobj(-15)` 解，才能确认打进去的确实是这张图。

### 35. 启动图一闪而过

**现象**：App 启动后白屏闪一下才出现内容。

**原因**：`_layout.tsx` 里 `if (!ready) return null` 在等 `init()` 读完 SecureStore 里的 token，这期间什么都没渲染。原生启动图在 JS 引擎起来时就自动消失了，于是中间是一段纯白。

**修复**：模块顶层调 `SplashScreen.preventAutoHideAsync()`，`ready` 之后才 `hideAsync()`。顺手删掉了未使用的 `usePlaces` 导入。

## 性能

2000 件物品、10 层嵌套深度下，查询一页（50 条）**7ms**。

做了两处 N+1 优化：

1. **路径递归缓存**：`listItems` 返回 50 条，每条都要用递归 CTE 算一次完整路径。加请求内 Map 缓存后，同一盒子里的 50 件共用一条路径。
2. **借出状态批量查询**：从「每行查一次 lends」改成「一次查出所有」。

`search.ts` 同样加了路径缓存。

---

## 项目状态

**已完成并验证**

| 模块 | 验证方式 | 结果 |
|---|---|---|
| 事件溯源 / 容器搬迁传导 | 单测 | ✅ 138 通过 / 27 suite |
| 中文分词与三路检索 | 单测 | ✅ |
| 借出归还与位置保持 | 单测 + 端到端 | ✅ |
| 同毫秒批量分页 | 单测回归 | ✅ |
| 离线推送幂等 | 单测 + 端到端 | ✅ |
| 图片 magic bytes 校验 | 单测 | ✅ |
| 输入长度校验 | 单测 | ✅ |
| 静态文件路径安全 | 单测 | ✅ |
| 丢弃/归档的语义一致性 | 单测回归 | ✅ |
| 数据清理（防表无限增长） | 单测回归 | ✅ |
| 登录限流 / token 过期 | 单测 + 实测 | ✅ |
| 查询参数健壮性 | 单测回归 | ✅ |
| 孤儿照片清理 | 单测 + 实测 | ✅ |
| 语音拆分与分类 | 单测 | ✅ 31 通过 |
| 内置 Web 管理页 | 单测（含脚本语法校验）+ 截图 | ✅ |
| App 图标 | 解 IPA 里的 CgBI PNG 逐像素核对 | ✅ |
| 离线补发保留 AI 字段 | 联调（推一条带 ai_raw 的操作再读回） | ✅ |
| 部署体检 / 备份 / 清理 | 单测（真开导出文件验数据） | ✅ 10 通过 |
| 全 REST 接口契约 | 联调（真 HTTP，逐字段比对） | ✅ 53 通过 |
| 端到端 | 真 HTTP | ✅ 28 + 24 通过 |
| 客户端类型 | tsc --noEmit | ✅ 无错误 |
| iOS JS bundle | expo export | ✅ 1748 模块 |

**尚未验证**（需要你的硬件）

- 真机 TrollStore 安装
- NAS 上的 Docker 部署与 IPv6 外网访问
- 真实 AI 接口调用（需要你的 API key）
- 相机与通知在真机上的权限流程
