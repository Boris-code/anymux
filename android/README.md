# Android 客户端

Android 8.0+ 的轻量原生客户端。使用与网页、Swift 客户端相同的服务和工作台，网页更新后下次刷新即可生效。应用采用项目的 K 方案图标。

移动客户端首次默认使用浅色 `misty-ink`（云雾水墨）主题，原生连接页保持浅色。手动切换的工作台主题会保存到应用配置，下次启动或服务 IP 变化后继续沿用，不影响网页和 Swift 客户端自己的主题设置。

## 内置离线跳转页与零公网依赖

构建阶段由 `generateRelayAssets` 调用 `node ../lib/relay-builder.js --builtin` 将通用静态跳转页生成到 Gradle 构建输出目录（`build/generated/relayAssets/assets/relay/`），**不会向仓库源码树写入任何私有域名、个人跳转页链接或证书**。运行时通过 `androidx.webkit.WebViewAssetLoader` 挂载在本地安全源 `https://appassets.androidplatform.net/relay/index.html`：

- **无外网可用**：直接从 APK 本地资产加载引导页，探活上次可达局域网地址并把登录态写回本地资产源，不依赖 GitHub Pages 或公网 DoH。
- **有外网自动漫游**：配置 DuckDNS 动态域名后，冷启动并行探活上次局域网地址与双 DoH 竞速，IP 变更时自动切换并保存新地址。
- **兼容外部跳转页**：仍可在连接设置的「自定义外部跳转页」中填写已有 HTTPS 引导页。

## 构建与安装

需要 JDK 17+、Node.js、Android SDK Platform 36 / Build Tools 36，以及可访问 Maven 仓库的网络。Gradle Wrapper 固定为 8.13。

```bash
# 默认构建：不包含个人链接，启动走内置离线引导页与扫码/分步设置
npm run build:android
# 可选：显式预填默认地址，或从 ~/.config/anymux/roaming.json 读取个人跳转页
ANYMUX_URL=https://192.168.1.10:7681 npm run build:android
ANYMUX_USE_LOCAL_RELAY=1 npm run build:android
# APK: dist/android/Anymux.apk
adb -s YOUR_DEVICE_SERIAL install -r dist/android/Anymux.apk
```

构建脚本依次运行 Java 单元测试、Android Lint 和 APK 构建，产物使用本机 Android debug key 签名，可以直接安装。同一签名可以覆盖升级；面向应用商店分发时需要另行配置正式签名，不要提交密钥。SDK 非默认路径时设置 `ANDROID_HOME`；非 macOS 系统自行配置 `JAVA_HOME`。

首次启动可点击「扫描电脑二维码」或按步骤填写局域网地址与可选 DuckDNS 动态域名。地址与连接偏好保存在应用私有 `SharedPreferences`，登录状态保存在本地安全源与面板 WebView 存储中。手机里的 `localhost` 指手机自身，请填写电脑的局域网或 VPN 地址。

PC 端设置页生成的二维码采用 `anymux://connect?ip=<局域网IP>&port=<端口>&dns=<可选DuckDNS>&fp=<可选CA指纹>` 结构化配对链接（同时也兼容原始 `https://` 直连地址或外部引导页链接），不包含账号、密码、会话 Token 或 DuckDNS API Token。扫码后自动填入对应字段，确认即可保存；从内置跳转页点击「扫描二维码」则会直接保存并重连。取消扫码或无效二维码不覆盖已有配置。

## HTTPS

证书正常验证，不忽略 TLS 错误。应用信任系统 CA 和用户安装的 CA；本机构建还会默认将 `~/.config/anymux/ca/ca.crt` 的**公开证书**打入 APK，方便连接本机服务。证书和私钥都不会加入版本库，私钥不会读取或打包。

```bash
# 指定其他面板的公开 CA 证书
ANYMUX_CA_CERT=/path/to/public-ca.crt npm run build:android
# 不内置本地 CA
ANYMUX_CA_CERT='' npm run build:android
```

证书的主机名/IP 必须与连接地址匹配。更换 CA 后需重新构建，或在手机系统中安装新 CA。也可以显式填写 HTTP 地址连接仅提供 HTTP 的服务。

## 原生交互

- 键盘打开时按实际可用高度缩小工作区，避开状态栏、手势区和屏幕刘海。
- 系统返回先收起键盘、预览或弹层，再返回网页历史；关闭客户端不结束服务器上的 tmux 会话。
- 文件上传使用系统文件选择器，保存使用系统文档位置选择器，无需全盘存储权限。网页 Blob/图片导出单次上限 16 MB；普通同源 HTTP 文件下载流式保存。
- 独立预览在客户端内打开，可以一键返回工作台；外部网页交给浏览器。
- 网页“设置”页顶部有“Android 客户端 · 连接设置”，可换地址、刷新或在浏览器打开。页面连接错误时也有设置入口。
- 状态栏随网页主题更新。原生桥仅开放给当前工作台主框架；配置的引导页可以自动解析到新的 HTTPS 服务地址，普通外部链接和独立预览没有原生桥。

客户端需要服务在线；不在 Android 后台运行 tmux、Node 服务或常驻保活任务。通知沿用工作台页面内通知，暂未实现 Android 系统推送。

前端桥接回归测试：`npx vitest run test/repo/android-client.test.js`。Java 测试与 Lint 报告位于 `android/app/build/reports/`。

扫码复用 [ZXing Android Embedded 4.3.0](https://github.com/journeyapps/zxing-android-embedded/tree/v4.3.0)（Apache-2.0），在设备上识别，不依赖 Google Play 服务。相机权限仅在主动扫描时申请，手动配置不需要相机权限。
