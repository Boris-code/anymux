<h1 align="center">
  <img src="plugins/ui/client/app-icon.png" alt="Anymux" width="60" valign="middle" /> Anymux
</h1>

<p align="center">
  <a href="https://github.com/hungry-yue-s/anymux"><img src="https://img.shields.io/github/stars/hungry-yue-s/anymux?style=flat&amp;label=%E2%98%85&amp;color=EA580C" alt="GitHub stars" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-18181B?style=flat" alt="Node.js 22+" />
  <img src="https://img.shields.io/badge/license-ISC-18181B?style=flat" alt="License: ISC" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-18181B?style=flat" alt="支持主机：macOS、Linux、Windows" />
  <img src="https://img.shields.io/badge/Web%20%7C%20macOS%20%7C%20Android-EA580C?style=flat" alt="客户端：Web、macOS、Android" />
</p>

<p align="center">
  <sub><a href="README.md">English</a> · 中文</sub>
</p>

<h2 align="center">长在 tmux 上的 Agent 开发环境。</h2>

<p align="center">
  开源、本地优先、完全自托管。带上你自己的 CLI Agent —— Claude Code、Codex、Gemini CLI，或任何能在终端里跑的工具 —— 在你所有的机器上并行协作。从桌面浏览器、macOS 原生客户端或手机随时接入。关掉标签页，活永远不停。
</p>

<h3 align="center"><a href="#安装"><ins>安装 Anymux</ins></a> &nbsp;·&nbsp; <a href="#核心能力"><ins>核心能力</ins></a> &nbsp;·&nbsp; <a href="#文档"><ins>文档 →</ins></a></h3>

<p align="center">
  <img src="docs/assets/readme/hero.png" alt="Anymux 桌面工作台：终端旁停靠着渲染好的 Mermaid 图预览" width="960" />
</p>

<p align="center">
  <sub>原名 <code>tmux-web-panel</code>，已有安装保持兼容（见<a href="docs/architecture.md#改名兼容tmux-web-panel--anymux">改名说明</a>）。下方截图沿用早期预览版，新版界面截图待替换。</sub>
</p>

## 核心能力

<table>
<tr>
<td width="50%" valign="middle">

### 空间工作台与富窗格

基于单控制通道复用的 tmux 二进制流（`/ws/window-stream`）与 xterm.js 6（WebGL）。可在五种舞台视图间无缝切换 —— **平铺**、**驾驶舱**、**纵深卡**、**卷轴**、**画布** —— 并把真实终端与交互式富窗格（`browser`、`diff`、`doc`、`worktrees`、`sessions`、`automations`）混排在同一个窗口里。

[工作台设计 →](docs/local-workbench-design.md) · [内置 Blocks →](docs/blocks.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/split.png" alt="工作台里并排运行的分屏终端窗格" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 多 Agent 编排

把大任务交给一个主控 Agent。它会在后台 Team Pill 或你旁边的分屏里拉起子 Agent（可选自动创建隔离的 Git worktree），并通过非阻塞 `mail`、人工决策 `gate`、远程权限审批、休眠/恢复以及多 Agent DAG `team` 运行来协同推进。

[管理中心与技能 →](docs/management.md)

</td>
<td width="50%" valign="middle">

```bash
# 在新的 Git worktree 里启动一个 worker
anymux worker start --agent codex --name auth-fix \
  --worktree new-child --branch fix/auth \
  --prompt "修复 token 刷新竞态"

# 需要拍板时挂起等待人工决策，或查看活跃 worker 状态
anymux gate create --title "发布确认" \
  --question "是否发布到预发环境？" --options "yes,no"
anymux worker list
```

</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 跨机器统一接入（Hub &amp; Node）

每台 macOS、Linux、Windows 机器跑的都是同一份 Anymux。你打开的那份同时充当 **Hub**，经 SFTP 读取配对信息，并用两条独立的固定证书 SSH 隧道分别转发 API 与终端流量（可选直连 HTTPS）—— 远程机器直接拥有与本机一致的文件、Git、监控与 Agent 能力。仅支持 SSH 的机器也能以基础模式即连即用，并支持一键安装 Node。

[架构说明 →](docs/architecture.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/servers.png" alt="服务器切换器：列出本机与远程 Linux、macOS、Windows 主机及实时延迟" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 文档与 Diff 并排评审

方案、设计和报告会在终端右侧分窗自动打开，不抢键盘焦点。内置统一 Markdown 阅读器与无头 WYSIWYG / 无损源码编辑器，支持 KaTeX、Mermaid 和 Obsidian 语法；选中文字即可添加批注或一键引用回终端（只填字、不替你回车）。内置 Git 工作台提供多模式分支图、限流 Split Diff、行内批注，以及 `anymux git show` 提交预览。

[Agent 文档分窗 →](docs/agent-docs.md) · [文件预览 →](docs/file-preview.md)

</td>
<td width="50%" valign="middle">

```bash
# 分配不进 git 的草稿路径并在右侧分窗打开
path=$(anymux doc path auth-redesign)
anymux open --dock "$path"

# 在当前窗口的 Git 分窗后台登记一次提交预览
anymux git show HEAD --background --repo .
```

</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 不错过任何结束的 Agent

面板持续监测每个窗格从非 shell 回到 shell 的跳变与响铃事件，并提供 Claude Code、Codex、Gemini CLI、Qoder、Antigravity、DeepSeek Harness 的结构化生命周期 hook。后台任务完成或需要确认时侧栏对应行会呼吸提示，macOS 原生 App 会直接桥接到系统通知中心。

[通知配置 →](docs/agent-notifications.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/notify.gif" alt="后台窗口任务完成，侧栏对应行呼吸提示，点击直达" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 手机端随时接管

在手机 Safari/Chrome 中直接打开，或用 Android 客户端扫码配对。场景感知按键抽屉会随窗格内容在 shell、Claude Code、vim、lazygit 之间自动切换，按使用频率排序常用键，配合横向滑动切窗格、路径点击、长按选字手柄与文件直传，离开工位也能继续推进。

[Android 客户端 →](android/README.md) · [移动端指南 →](docs/mobile-gestures.md)

</td>
<td width="50%" valign="middle" align="center">
  <img src="docs/assets/readme/mobile-drawer.png" alt="手机端终端与展开的场景感知按键抽屉" width="58%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 主机与窗格级观测

实时追踪 CPU、内存、磁盘与 I/O 历史曲线及主要压力来源，依托 4 层窗格进程归因引擎把指标直接呈现在顶栏、侧栏和气泡面板里；同时展示 Claude 与 Codex 的实时用量窗口与重置倒计时。

[Agent 控制台 →](docs/agent-control-room.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/perf.png" alt="性能看板：展示 CPU、内存、I/O、磁盘与主要压力来源" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### 全局跳转与外观定制

按 `⌘K` 带分类筛选标签模糊搜索所有会话、窗口、分屏窗格、服务器与命令。内置 10 套主题（外加最多 20 套自定义主题），界面与终端同步切换；macOS SwiftUI 客户端还支持可选的毛玻璃背景透明效果。

[macOS 客户端 →](macos/README.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/palette.gif" alt="命令面板模糊搜索各台机器上的窗口与命令" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### CLI、Skills 与 MCP

界面里能做的事，Agent 都能用命令行完成 —— 通过 `--server <id>` 与 `--json` 统一操作本机和远程主机。内置两套随版本匹配的规范技能（`anymux` 与 `agent-docs`），以及可在设置里启停的 `tmux-agent` Streamable HTTP MCP 插件。

[管理中心与 MCP →](docs/management.md)

</td>
<td width="50%" valign="middle">

```bash
anymux worktree new feat/search --open
anymux pane open browser --url http://127.0.0.1:3000 --dir v
anymux open --changed --mode diff --repo .
anymux sessions --provider claude -q "migration" --json
```

</td>
</tr>
</table>

**除此之外，开箱即用：**

- **并行 Git Worktree**：创建隔离工作树并自动链接 `sharedDirectories`，可选同步打开 tmux 窗口，移除前自动校验脏状态与活跃窗格。
- **会话归档（Session Vault）**：检索 Claude Code、Codex、Gemini CLI、OpenCode 的本地历史记录，直接拿到精确恢复命令。
- **定时自动化**：通过 cron 表达式在目标主机定时触发 Agent 任务与工作流（`anymux automation`）。
- **[会话保护](docs/management.md)**：每 5 分钟经内置 `tmux-resurrect` 自动保存（带空快照与损坏保护），tmux 重启后自动恢复，支持 30 天按时间点找回，以及按需重新拉起 Agent（`claude --continue`、`codex resume --last` 等）。
- **完整内置 Git 工作台**：多模式分支图（compact / smartlog / first-parent / lanes）、暂存与提交、merge / rebase / cherry-pick / revert、stash、reset、分支与标签管理、compare 及限流 Split Diff —— 零打包、不依赖外部 Git 网页客户端。
- **内置浏览器与端口探测**：在终端旁预览 `localhost` 或任意网页、自动识别各窗格监听端口、抓取页面元素，或通过可选 `agent-browser` 桥接让 Agent 操控页面。
- **草稿抽屉（Scratch Drawer）**：随 5 种舞台视图常驻的便签、代码片段、剪贴板历史、词典与按需创建的临时 shell。
- **[富文件预览与智能链接](docs/file-preview.md)**：终端中的路径、`file://`、`:line` / `#L` 引用、中文文件名及 OSC 8 超链接（包括跨行与分屏折行）均可点击。支持代码、Markdown、Mermaid（导出 PNG）、图片、PDF、CSV/XLSX、Jupyter Notebook、SQLite 数据库、目录与压缩包，并可生成带过期时间的只读分享快照。
- **粘贴图片与拖拽文件**：把截图粘贴或把文件拖进任意终端 —— 哪怕是远程 Linux 或 Windows 主机 —— 面板会自动上传并粘贴宿主机原生路径供 Agent 读取。
- **[一切皆插件](docs/plugins.md)**：由内置 [Cordis](https://github.com/cordiverse/cordis) 内核按 `profiles/panel.yml` 组装 55 项插件，前端零构建步骤，可通过 `node bin/panel.js --dump-config` 查看完整装配。
- **[安全与漫游访问](docs/roaming-access.md)**：可选账号与 token 认证、严格校验的本机直连免登录、TOTP 双因素、固定证书 TLS、本地 CA 自动签发、面向变动局域网 IP 的 Duck DNS + GitHub Pages 中继跳转，以及面向旧终端路径的可选实验性 Mosh 传输。

---

## 支持的 Agent

兼容**任何 CLI Agent** —— 只要能在终端里运行，就能在 tmux 和 Anymux 里运行。

<p>
  <kbd>Claude Code</kbd> &nbsp;
  <kbd>Codex</kbd> &nbsp;
  <kbd>Gemini CLI</kbd> &nbsp;
  <kbd>Antigravity</kbd> &nbsp;
  <kbd>DeepSeek Harness</kbd> &nbsp;
  <kbd>Qoder</kbd> &nbsp;
  <kbd>OpenCode</kbd> &nbsp;
  <kbd>Cursor CLI</kbd> &nbsp;
  <kbd>Qwen Code</kbd> &nbsp;
  <kbd>Kimi</kbd> &nbsp;
  <kbd>Kiro</kbd> &nbsp;
  <kbd>Aider</kbd> &nbsp;
  <kbd>Goose</kbd> &nbsp;
  <kbd>Amp</kbd> &nbsp;
  <kbd>Cline</kbd> &nbsp;
  <kbd>Continue</kbd> &nbsp;
  <kbd>Droid</kbd> &nbsp;
  <kbd>Hermes</kbd> &nbsp;
  <kbd>Devin</kbd> &nbsp;
  <kbd>CodeBuddy</kbd> &nbsp;
  <kbd>Crush</kbd> &nbsp;
  <kbd>Auggie</kbd> &nbsp;
  <kbd>Rovo Dev</kbd> &nbsp;
  <kbd>ZCode</kbd> &nbsp;
  <kbd>+ 任意 CLI Agent</kbd>
</p>

- **生命周期 Hook**（`scripts/install-agent-hooks.js`）：Claude Code、Codex、Gemini CLI、Qoder、Antigravity（`agy`）、DeepSeek Harness（`dsh`）。
- **托管 Skills**（`anymux skills install`）：Universal（`~/.agents/skills`）、Claude Code、Codex、Qoder、DeepSeek Harness、Gemini CLI。
- **归档、恢复与用量**：支持 Claude Code、Codex、Gemini CLI、OpenCode 历史检索；内置 20+ CLI Agent 自动恢复命令；支持 Claude Code 与 Codex 实时用量窗口。

---

## 工作原理

tmux 始终是唯一状态源（**服务器 → Session → Window → Pane**）。桌面浏览器、手机、macOS App 和 Android 客户端都只是通过 Anymux 接入的轻量视图 —— 关掉窗口或切换网络，都不会中断正在干活的 Agent。

<p align="center">
  <img src="docs/assets/readme/illustrations/xiaohei-viewers-zh.svg" alt="概念插画：电脑浏览器、手机浏览器和 macOS App 通过 Anymux 查看同一个持续运行的 tmux 工作区" width="80%" />
</p>

```mermaid
flowchart LR
    subgraph clients["客户端"]
        web["桌面 / 手机浏览器"]
        mac["macOS 客户端<br/>SwiftUI · WKWebView"]
        android["Android 客户端<br/>扫码接入 · WebView"]
    end

    subgraph host["Anymux 主机（Hub + 本机 Node）"]
        panel["Anymux<br/>Cordis 内核 · UI · REST API · /ws/window-stream"]
        tmux["本地 tmux（项目定制 vendor/tmux）<br/>Session → Window → 终端与富窗格"]
        local["本机服务<br/>文件 · Git · Markdown · worktree<br/>编排 · 监控 · 归档 · 定时任务"]
    end

    subgraph remote["已登记远程主机"]
        node["远程 Anymux Node<br/>各自的 tmux、文件、Git、监控"]
    end

    clients -->|HTTPS / API| panel
    clients <-->|WebSocket 流| panel
    panel <-->|复用 control-mode| tmux
    tmux -.->|hooks · CLI · 可选 MCP| panel
    panel --- local
    panel <-->|"/n/:serverId 经 SSH 隧道转发<br/>（或固定证书直连 HTTPS）"| node
```

---

## 安装

### 桌面客户端 — macOS

到 [GitHub Releases → Assets](https://github.com/hungry-yue-s/anymux/releases) 下载匹配芯片架构的完整安装包（`arm64` 或 `x64`，需 **macOS 13.5+**），不要选择 **Source code (zip)**。

完整包内置服务端、Node 运行时、`node-pty` 与项目托管 tmux。首次打开按引导在 `127.0.0.1:17681` 创建本机账号，已有源码安装的 LaunchAgent 会保持原样不被替换。

> **说明：** 当前本地构建为 ad-hoc 签名的开发预览包，尚未做 Developer ID 签名或 Apple 公证，请以对应 Release 标注的验收范围为准。详见[桌面首次使用指南](docs/desktop-onboarding.md)与 [macOS 客户端说明](macos/README.md)。

### 源码部署 — macOS &amp; Linux

需要 **Node.js ≥ 22**。

```bash
npm install
node bin/panel.js
```

浏览器打开 <http://localhost:7681> 即可使用，没有构建步骤，没有数据库。

如需注册为登录自启、崩溃自动拉起的后台服务（Linux 用 `systemd`，macOS 用 `launchd`），并构建项目定制的 `vendor/tmux`：

```bash
git submodule update --init --recursive
./scripts/install-service.sh install          # 加 TLS_AUTO=1 开启局域网 HTTPS
```

按需安装 Agent 通知 hook 与内置 skills（`anymux` + `agent-docs`），也可在**设置 → 管理中心**可视化管理：

```bash
node scripts/install-agent-hooks.js all
node bin/anymux.mjs skills install
```

### Windows

使用原生 Node.js 配合在 [MSYS2](https://www.msys2.org/) 中编译的项目定制 `vendor/tmux`（默认 UCRT64），由 `\anymux\` 下的两个计划任务托管。

```powershell
winget install OpenJS.NodeJS.LTS
winget install MSYS2.MSYS2
npm ci
.\scripts\install-service.ps1 install -Auth user:secret   # 按需加 -TlsAuto（HTTPS）、-OpenFirewall（局域网）
.\scripts\install-service.ps1 status | restart | stop | logs | uninstall
```

在管理员 PowerShell 安装会创建开机自启任务（S4U）；否则在登录时启动（`-Trigger Logon`）。配置位于仅本人可读的 `%USERPROFILE%\.config\anymux\windows-service.json`。文件预览同时支持 MSYS（`/c/Users/...`）与原生 `C:\...` 路径；Windows 暂不提供按进程 CPU/内存/IO 与窗格端口探测。要从其它 Hub 管理这台主机，开启 OpenSSH Server 后在那边添加即可。

### 移动端 — 浏览器与 Android

- **浏览器：** 在局域网或 VPN 下直接用手机 Safari / Chrome 打开面板地址。
- **Android 8.0+：** 轻量原生客户端，支持扫码配对、内置本机公开 CA 信任与系统文件选择器，运行 `npm run build:android` 构建。详见 [Android 客户端说明](android/README.md)。

### 局域网 IP 经常变（可选）

DHCP 更换 IP 会导致浏览器 origin 变化并丢失登录态。项目提供可选的本地脚本保持固定入口（个人配置只保存在本机 `~/.config/anymux/`，不进仓库）：`scripts/setup-relay.sh`（Duck DNS + GitHub Pages 中继跳转）、`scripts/install-lan-ip-sync.sh`（IP 同步与本地 CA 重签）、`scripts/setup-totp.sh`（TOTP 双因素）。详见[漫游访问](docs/roaming-access.md)。

---

## 文档

| 文档 | 内容 |
|---|---|
| [桌面首次使用指南](docs/desktop-onboarding.md) | macOS 完整桌面包的首次引导与验收 |
| [架构：Hub 与 Node](docs/architecture.md) | `/n/:serverId` 转发、SFTP 配对、SSH 隧道、固定证书、基础模式与改名兼容 |
| [原生工作台设计](docs/local-workbench-design.md) | 工作台契约与传输机制 |
| [插件体系](docs/plugins.md) | Cordis 内核、`profiles/panel.yml` 与插件生命周期 |
| [管理中心](docs/management.md) | 托管 tmux 运行时、会话保护、`tmux-agent` HTTP MCP 与 skills |
| [Agent 文档分窗](docs/agent-docs.md) | 侧栏文档自动发现、放置约定与 `git show` 提交预览 |
| [Agent 自动提示](docs/agent-notifications.md) | 生命周期 hook 安装、token 与去重规则 |
| [Agent 控制台](docs/agent-control-room.md) | Agent 控制台与监控总览 |
| [内置 Blocks](docs/blocks.md) | 终端旁工具（Git、SQLite、Notebook、浏览器等） |
| [文件预览与链接识别](docs/file-preview.md) | 停靠标签、渲染器、分享快照与敏感路径策略 |
| [配置与认证](docs/authentication.md) | 命令行参数、环境变量、token 模型与登出 |
| [服务安装与会话恢复](docs/service-install.md) | systemd/launchd、TLS、vendored tmux 与 `tmux-resurrect` |
| [漫游访问](docs/roaming-access.md) | Duck DNS + DoH + 本地 CA + TOTP 部署与排障 |
| [移动端交互指南](docs/mobile-gestures.md) | 选字手势、滚动、按键抽屉与上传 |
| [macOS 客户端](macos/README.md) | SwiftUI 外壳能力、毛玻璃/透明度、构建与签名 |
| [Android 客户端](android/README.md) | APK 构建、扫码配对与 TLS 信任 |
| [已知问题](docs/known-issues.md) | 已知平台限制与处理方式 |

---

## 开发

```bash
npm run dev                        # 启动服务（前端零构建）
npm test                           # 运行 Vitest 测试
node bin/panel.js --dump-config    # 查看 Cordis 插件装配结果
npm run build:macos                # 构建 macOS 客户端（npm run test:macos 跑外壳测试）
npm run build:android              # 构建 Android APK
```

## 许可与致谢

- 采用 **ISC** 许可证（见 [package.json](package.json)）。
- 第三方依赖与改编的 MIT 许可模式见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 手绘概念插画采用 [Ian Xiaohei Illustrations](https://github.com/helloianneo/ian-xiaohei-illustrations) 风格，详见 [NOTICE.md](docs/assets/readme/illustrations/NOTICE.md)。
