# 手机接入与漫游访问（Roaming Access）

面板在启用局域网访问后监听 `0.0.0.0` 并通过局域网 HTTPS 供手机或其他设备连接。当 DHCP 变更 IP 或电脑切换网络时，主要面临两个问题：

- **会话与存储丢失**：浏览器存储按 Origin（IP + 端口）隔离，新 IP 对应空 `localStorage`。
- **证书名称不匹配**：叶证书的 SAN 绑定了旧 IP，需要随新 IP 自动重签并热重载 TLS。

此外，在企业或受管网络中，内部 DNS 往往把外部域名统一解析到透明出口代理（无法路由回局域网）。因此可选的动态域名（DuckDNS）仅作为通过 DNS-over-HTTPS（DoH）读取的 IP 记录，客户端始终直连局域网 IP。

---

## 两种手机接入方式

### 1. Android 客户端（推荐，支持完全无外网离线运行）

Android 客户端现已内置精简静态跳转页（由 `WebViewAssetLoader` 在本地安全源 `https://appassets.androidplatform.net/relay/` 提供，零公网依赖）：

- **无需配置 GitHub Pages 或任何公网托管站点**。
- 扫描配对二维码（`anymux://connect?ip=<lanIp>&port=<port>&dns=<duckdns>&fp=<caFingerprint>`，不含密码、会话 Token 或 DuckDNS Token）或手动输入局域网地址即可完成配置。
- 启动时并行探测上次可用地址（`last_known_ip`，`/api/auth/ping`）与可选 DuckDNS DoH 解析：
  - **无外网 / 内网隔离环境**：直接命中 `last_known_ip` 秒进，或展示手动局域网输入与扫码入口，不会因 GitHub Pages 或 DoH 不可达而白屏。
  - **有外网且配置了 DuckDNS**：IP 变更后自动解析新内网 IP、探活并更新记住的地址。
- 应用信任系统 CA、用户安装的 CA 以及本地构建时可选内置的公开 CA 证书（绝不打包私钥）。

### 2. 手机浏览器 + 可选静态跳转页

如果需要在手机浏览器（Safari / Chrome）中保留单个书签入口：

- 可导出静态跳转页并部署到**任意 HTTPS 静态托管地址**（支持自定义独立子域或 GitHub Pages，不再强制绑定 `*.github.io`）。
- 跳转页仅在验证目标为合法内网 IP（RFC 1918 / CGNAT，拒绝公网/回环/链路本地/八进制混淆 IP）并通过 `/api/auth/ping` 探活后才自动跳转；探活失败或证书未受信任时停留在当前页展示目标地址、手动进入按钮与 CA 证书下载及 SHA-256 指纹核对。
- 无已保存的漫游 Token 时直接进入面板 `/`，避免已登录状态下反复经过 `/login.html` 闪现登录页；面板 `login.html` 仅在明确勾选「信任此设备」且处于中继链路时才回写中继 Token。

---

## 分步配置（推荐在网页设置中完成）

打开面板 **设置 → 手机与漫游**（`#/settings`），按页面 4 步向导即可完成全部配置：

1. **本机 HTTPS 与证书**：检查局域网监听与本地 CA / 叶证书 SAN；支持一键初始化或续签证书并零重启热重载 TLS（不断开 tmux），展示 CA SHA-256 指纹并提供 `ca.crt` 下载与分平台安装指引。
2. **局域网动态域名（可选，DuckDNS）**：填写子域名与 Token 并保存到用户配置目录；启用后由面板内置的 `LanIpSyncService` 自动监测网络变化，完成 DuckDNS 更新与证书热重载，支持在页面一键立即同步。
3. **手机接入与跳转页**：
   - **Android App（推荐）**：直接生成不含凭据的 `anymux://connect?...` 配对二维码，跳过静态页部署。
   - **浏览器静态跳转页（可选）**：填写任意 HTTPS 地址（实时由 `/js/relay-config.js` 动态下发，无需重启面板），一键渲染静态站点到配置目录并导出。
4. **连通性自检与扫码开用**：并行运行 5 项检测（局域网监听与 HTTPS、证书 SAN 覆盖当前 IP、`/api/auth/ping` 探活、可选 DuckDNS 解析一致、可选跳转页 HTTP 200），并生成配对二维码与首次安装证书入口（`?setup=1`）。

macOS 桌面客户端的「设置与运行状态 → 手机与远程访问」共享同一套配置与配对二维码格式；端口变更和局域网监听开关仍在桌面端「基础设置」完成。

---

## 配置与产物的存放位置（零私有信息入主仓库）

主仓库只保留通用源码与模板。**所有私有域名、Token、证书、跳转页地址及渲染产物全部严格存放在用户配置目录，永不写入主仓库**：

- `~/.config/anymux/roaming.json`（`0600`）— 源码安装模式的漫游配置（DuckDNS 域名/Token、可选静态跳转页 HTTPS URL）；兼容只读旧版 `duckdns.env`。
- `~/Library/Application Support/Anymux/settings.json`（`0600`）— macOS 桌面托管模式配置（含 `relay` 字段）。
- `~/.config/anymux/ca/`（`0700`）或桌面端 `tls/authority/` — 本地 CA 密钥与证书。
- `~/.config/anymux/tls/` 或桌面端 `tls/leaves/` + `tls/current.json` — 叶证书与当前指针（热重载时自动更新，macOS 原生壳自动热刷新 TLS Pin，无需重启）。
- `~/.config/anymux/totp.json`（`0600`）— 可选 TOTP 双因素密钥。
- `~/.config/anymux/tokens.json`（`0600`）— 持久化会话 Token。
- `~/.config/anymux/relay-site/`（或桌面端 `relay-site/`）— 导出的静态跳转页产物（`index.html`、`relay.js`、`relay-config.js`、`theme.js`、`preview.html`、`themes.html`、`robots.txt`、`ca.crt`）。

面板 `/js/relay-config.js` 端点完全在运行时从用户配置目录动态下发（`Cache-Control: no-store`），不再依赖仓库内的 `plugins/ui/client/js/relay-config.js`。

---

## 命令行快速部署（可选）

适合无界面或脚本自动化部署（无需额外安装旧版外部 `lan-ip-sync` LaunchAgent——面板进程内置的 `LanIpSyncService` 在源码安装与桌面托管模式下均会自动监测 IP 变化、更新 DuckDNS 并热重载 TLS 证书）：

```bash
# 1. 启动服务并开启局域网 HTTPS
git submodule update --init --recursive
TLS_AUTO=1 AUTH=user:password ./scripts/install-service.sh install

# 2. 初始化本地 CA 与当前局域网 IP 叶证书
./scripts/local-ca.sh --force

# 3. 可选：配置 DuckDNS 与自定义 HTTPS 静态跳转页（所有配置写入 ~/.config/anymux/）
DUCKDNS_DOMAIN=mybox PAGES_URL=https://you.github.io/mybox-relay/ \
  ./scripts/setup-relay.sh --publish

# 4. 可选：启用 TOTP 双因素认证
./scripts/setup-totp.sh
```

> 也可以直接在网页端「设置 → 手机与漫游」完成步骤 2–3，无需手写 `duckdns.env` 或命令行参数。

---

## 主题与轻量化引导页

- `lib/relay-builder.js` 在构建/导出时从 `plugins/ui/client/js/theme.js` 提取 12 套摄影主题的核心颜色令牌（`<2.5 KB` 精简 `theme.js`），与主工作台、`login.html`、Android 内置页共用同一套色板，在首帧同步设置 `--workspace-*`、`color-scheme` 与 `theme-color`，避免暗闪亮与额外重排。
- `themes.html` 使用纯 CSS 迷你色卡展示全部 12 套主题（移动端默认 `misty-ink` 云雾水墨，桌面默认 `aurora-starlight` 极光星河），选中后会同步持久化偏好。

| 主题 | ID |
|---|---|
| 极光星河 | `aurora-starlight` |
| 流星栈桥 | `geminid-pier` |
| 富士星轨 | `fuji-startrails` |
| 星空孤松 | `starry-pine` |
| 雪峰星夜 | `alpine-night` |
| 琥珀孤松 | `amber-pine` |
| 城岛暮灯 | `miura-dusk` |
| 富士云海 | `fuji-clouds` |
| 马特洪峰 | `matterhorn-night` |
| 云雾水墨 | `misty-ink` |
| 粉霞孤松 | `pastel-pine` |
| 霜峰微光 | `frost-peak` |

---

## 安全与隐私注意事项

1. **避免与无关站点共享同源存储**：若将静态跳转页托管在 `https://<user>.github.io/<repo>/`，浏览器 `localStorage` 按 Origin（`https://<user>.github.io`）共享——同一账号下的其他 GitHub Pages 仓库也能读取该源上的 `panel_relay_token` 并注册根作用域 Service Worker。建议优先使用 **Android 内置离线跳转页**，或为静态跳转页配置**独立自定义子域**；若使用 GitHub Pages，请确保该账号下不托管含不可信脚本的其他站点。
2. **公开仓库与 DNS 可见性**：DuckDNS 记录与公开 GitHub Pages 仓库本质上是公开可查的，不要依赖“子域名不可猜测”作为安全边界；真正的访问控制依赖面板密码、可选 TOTP 双因素认证、局域网网络隔离与 TLS 证书校验。
3. **严格的内网目标校验与防开放重定向**：跳转页仅接受合法私网 IPv4（拒绝公网、回环、链路本地及前导零八进制 IP），`#store=` 回写强制校验目标归属内网且匹配面板端口，并立即从地址栏剥离敏感 Fragment；页面启用严格 CSP 且禁止在 iframe 中执行认证交接。
4. **CA 证书核对**：首次在手机安装 `ca.crt` 时，请与电脑端「设置 → 手机与漫游」或桌面端显示的 SHA-256 指纹核对一致；切勿安装来源不明的根证书，也不要将 `ca.key` 同步到任何公开或云端仓库。
5. **非内网穿透**：本方案不提供公网隧道，也不会绕过企业出口策略；手机与电脑必须位于同一局域网或已有可达网络/VPN 路径上。

---

## 常见问题排查

- **IP 切换后短暂提示证书不受信任**：等待数秒让内置 `LanIpSyncService` 完成热重载后重试；可在「设置 → 手机与漫游」运行 5 项自检查看本机 IP、DoH 记录与证书 SAN 是否一致。
- **无外网时打不开 GitHub Pages 跳转页**：使用 Android 客户端内置离线跳转页（自动直连 `last_known_ip` 或手动输入当前局域网 IP），或手机浏览器直接访问电脑当前 `https://<LAN_IP>:<PORT>/`。
- **登录页返回 429**：每 IP 15 分钟内连续失败 5 次将锁定 10 分钟（响应带 `Retry-After`）。
- **静态跳转页更新未立即生效**：静态托管通常有数分钟边缘缓存；构建产物已为子脚本附带内容哈希 `?h=...`，刷新页面后即可拉取对应版本。
