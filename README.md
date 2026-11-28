# 东西放哪了

记下每件东西放在哪，找的时候一句话就够。

iOS 原生 App（TrollStore 安装）+ 自建服务端（跑在自家 NAS 上）。数据不出门，照片、位置、家庭组都在自己手里。

---

## 它解决什么

「我护照放哪了？」

普通备忘录答不了——因为你不记得当初记在哪。这套东西把「物品 → 位置」建成一棵树，搜索直接给完整路径（`家 › 主卧 › 衣柜 › 顶层收纳盒`），并且支持俗称：搜「充电头」也能找到「充电器」。

## 架构

```
iPhone App（SwiftUI，TrollStore 装的 IPA）
   ├─ 在家   http://192.168.x.x:18080     （局域网直连，传图最快）
   └─ 外出   https://items.clzs.asia:9443 （IPv6 + DDNS + TLS）
                        │
        ┌───────────────▼──────────────────────────┐
        │ 飞牛 NAS · Docker                        │
        │                                          │
        │  homebox-bridge:8080  ← 稳定接口 + 中文检索 │
        │           │                              │
        │  homebox:7745         ← 物品/位置/照片/家庭组│
        │  ddns-go              ← IPv6 AAAA 自动更新  │
        │  edge (Caddy)         ← 公网 9443 + 证书     │
        └──────────────────────────────────────────┘
```

- **HomeBox** 提供数据模型与管理后台（网页版），家人不装 App 也能用浏览器查。
- **bridge** 是我写的薄适配层：把 HomeBox 天天变的接口锁成一套稳定契约，顺带做中文三级检索和到期提醒。
- **iOS** 只认 bridge 的接口，以后换底座不用重发 App。

## 目录

```
ios/            SwiftUI 工程（XcodeGen 生成）
bridge/         FastAPI 适配层
deploy/         三套 compose：homebox / bridge / ddns-go / edge
.github/        GitHub Actions：一键出未签名 IPA
docs/           部署手册、接口契约、命名规范、IPA 安装
```

## 快速开始

**1. 部署服务端**（详见 [docs/01-部署手册.md](docs/01-部署手册.md)）

```bash
# NAS 上，把整个仓库放到 /vol1/1000/docker/findthings
cd deploy/homebox && cp .env.example .env && vi .env   # 填 HBOX_API_KEY_PEPPER
docker compose up -d

cd ../bridge && cp .env.example .env && vi .env        # 填 BRIDGE_SECRET
docker compose up -d --build
```

浏览器打开 `http://NAS的IP:3100` 注册第一个账号（自动成为家庭组 Owner），建好位置树。

**2. 打包 IPA**

推送到 GitHub → Actions → `Build unsigned IPA` → 等 10~20 分钟 → 下载 artifact `findthings-unsigned-ipa`。

> 仓库必须保持 **public**。私有仓库的 macOS runner 需要绑定账单额度，否则任务会在 1 秒内失败且没有任何日志。

**3. 装到手机**

下载的 IPA 传到 iPhone → 文件 App 里长按 → 共享 → TrollStore → Install。永久有效，不会 7 天过期。

**4. 登录**

App 里填局域网地址（`192.168.x.x:18080`）和公网地址（`items.clzs.asia:9443`），用 HomeBox 的账号密码登录。在家自动走局域网，出门自动走公网。

## 功能

| 模块 | 说明 |
|---|---|
| 位置树 | 逐层下钻，位置页显示该处全部物品与子容器 |
| 物品 | 照片、说明、标签、完整位置路径 |
| 录入 | 先打字，拍照选填；照片自动压到 1600px / JPEG 0.8 |
| 搜索 | 精确 → 别名 → 分词覆盖，结果直接显示「物品 + 完整路径」 |
| 扫码 | 扫 HomeBox 二维码贴纸，直达位置或物品 |
| 到期提醒 | 保修、证件有效期、药品保质期；首页红点 + 提醒列表，可延后 7 天或标记已处理 |
| 家庭组 | HomeBox 多租户，邀请链接入组，组间数据隔离 |

## 已知限制

| 限制 | 原因 |
|---|---|
| 无远程推送 | TrollStore 包拿不到 APNs 权限。提醒只在打开 App 时以红点呈现 |
| 家人装不了 App | TrollStore 只覆盖特定系统版本的设备；家人可用浏览器打开 HomeBox 网页版 |
| iOS 14.0–16.6.1 / 17.0 | TrollStore 支持范围，超出就装不了未签名 IPA |
| 局域网明文 HTTP | 家里网段可接受；公网走 HTTPS。介意可给 bridge 加内网自签证书 |
| 无删除接口 | 当前版本只做增改查；删除请在 HomeBox 网页版操作 |

## 开发

```bash
# bridge：28 个单测，覆盖检索排序、提醒边界、实体归一化
cd bridge
python -m venv .venv && ./.venv/Scripts/python -m pip install -r requirements.txt
./.venv/Scripts/python -m unittest discover -s tests

# iOS：Windows 上无法编译，靠 GitHub Actions 出包
# mac 上：cd ios && brew install xcodegen && xcodegen generate
```

## 版本

- v1.0：HomeBox 底座 + bridge 适配层 + SwiftUI 客户端 + 到期提醒 + 未签名 IPA 流水线
- 历史版本（Expo + Node sidecar 实现）保留在 git 标签 `legacy-expo`，未删除
