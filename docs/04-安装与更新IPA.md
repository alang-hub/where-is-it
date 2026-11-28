# 安装与更新 IPA

App 装在自己手机上，用 TrollStore 免签安装。不需要 Apple 开发者账号，也不需要每 7 天重签。

---

## 1. 出包（在 GitHub 上）

### 手动触发（日常用这个）

1. 打开 `https://github.com/alang-hub/where-is-it/actions`
2. 左侧选 `Build unsigned IPA` → 右侧 `Run workflow` → 选 `main` → 运行
3. 等 10~20 分钟。绿勾后点进这次运行，页面底部 `Artifacts` 里下载 `findthings-unsigned-ipa`
4. 下载下来是 zip，解压得到 `FindThings.ipa`

### 打 tag 触发（发版用）

```bash
git tag v1.0.0
git push origin v1.0.0
```

tag 跑完会把 IPA 直接附到 Releases 页面，以后换手机直接从 Release 下，不用翻 Actions 记录。

> GitHub 的 macOS runner 按 10 倍计费（私有仓库用额度，公开仓库免费）。所以流水线只在手动触发和打 tag时跑，不要挂 `push` 到每个 commit。

### 出包失败怎么查

流水线里失败会自动上传 `xcodebuild-log`，下载后找 `error:` 行。常见三类：

| 报错 | 原因 | 处理 |
|---|---|---|
| 任务 1~2 秒就失败，没有日志、没分配机器 | 私有仓库的 Actions 账单/额度限制（连 Linux 任务也会被拦） | 把仓库设为 public（公开仓库免费），或到 Settings → Billing 绑定支付方式/调高 spending limit |
| `xcodegen: command not found` | brew 装失败 | 重跑一次；仍失败就在 workflow 里改用 `mint run yonaskolb/XcodeGen` |
| `error: unable to find utility "xcodebuild"` | runner 镜像异常 | 把 `runs-on` 换成 `macos-15` 再试 |
| `error: value of type 'X' has no member 'Y'` | Swift 代码写错 | 按报错的文件行号改，改完重跑 |
| `No signing certificate` | 签名没关干净 | 确认 workflow 里那四个 `CODE_SIGNING_*` 参数还在 |

---

## 2. 装到 iPhone

### 前置：TrollStore

只有以下系统版本能装：

- iOS 14.0 – 16.6.1
- iOS 17.0

不在这个范围就装不了未签名 IPA（这是系统限制，不是 App 的问题）。

装 TrollStore 的方法（任选，按机型定）：

- **TrollInstallerX**：支持 14.0–16.6.1，用系统自带的「提示」App 触发
- **Misaka / Bootstrap**：新机型常用
- 详细步骤看 `github.com/opa334/TrollStore` 的 README，跟着做，不要装来源不明的「一键工具」

装好后 TrollStore 桌面会出现一个紫色图标。

### 安装

1. 把 `FindThings.ipa` 传到 iPhone（AirDrop / 文件 App / 微信文件助手都行）
2. 文件 App 里找到它，长按 → 共享 → 更多 → **TrollStore**
3. TrollStore 里点 `Install`，等 3~10 秒
4. 桌面出现「东西放哪了」

> 微信传的文件在 `文件 App › 我的 iPhone › 微信` 里，不在「下载」里。

---

## 3. 首次配置

1. 打开 App，填两个地址：
   - 局域网：`192.168.x.x:18080`（NAS 的内网 IP，端口是 bridge 的）
   - 公网：`items.clzs.asia:9443`
   - 只填一个也能用，另一个留空
2. 填 HomeBox 的账号密码 → 登录
3. 顶部会显示当前走的是「局域网」还是「公网」

App 会自动选：先花 1.5 秒探局域网，通则用局域网（传图快），不通则走公网。

---

## 4. 更新

有新版本时：

1. 从 GitHub Actions 或 Releases 下新 IPA
2. 文件 App 里长按新 IPA → 共享 → **TrollStore**
3. TrollStore 认出是同一个 bundle id，按钮会显示 **Update**（而不是 Install）
4. 点 Update，等几秒覆盖完成

TrollStore 更新不会清 Keychain，所以登录状态也能保留。

---

## 5. 回滚

TrollStore 会保留历史版本：

- TrollStore → 应用列表 → 「东西放哪了」 → `Versions` → 选旧版本 → `Install`

如果只装了最新一版没留历史，就重新下旧版 IPA 覆盖安装。bundle id 相同，数据同样不丢。

---

## 6. 装不上/闪退排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 共享菜单里没有 TrollStore | TrollStore 没装好或版本不匹配 | 重装 TrollStore，确认系统版本在支持范围 |
| 安装时报 `bundle id 已存在` | 之前用别的证书装过同 id 的包 | 先删掉旧 App（数据在 NAS，不怕）再装 |
| 打开就闪退 | 编译架构不匹配（极少数） | 确认 workflow 用的是 `-sdk iphoneos`，不是模拟器 |
| 打开白屏 | 服务器地址写错 | 杀掉 App 重开，登录页可改地址 |
| 提示「无法连接服务器」但在家 | 手机连的是 5G 不是 Wi-Fi，或 NAS 防火墙挡了 18080 | 检查同网段：浏览器开 `http://NAS的IP:18080/healthz` |
| 出门提示「无法连接服务器」 | 该网络没有 IPv6（公司/公共 Wi-Fi 常见） | 切手机流量；或让对方网络支持 IPv6 |

---

## 7. 没有推送这件事

TrollStore 装的包没有 APNs 权限，所以：

- 不会有「护照还有 30 天到期」的系统通知
- 打开 App 时首页红点 + 提醒列表就是全部渠道

想让提醒真的推到手边，只有两条路：

1. 自己写一个快捷指令，每天早上打开 App 一次（半自动）
2. 二期做一个能走 APNs 的签名版本（需要开发者账号）

当前版本按「不做推送」设计，不要期待系统通知。
