<h1 align="center">
  <img src="plugins/ui/client/app-icon.png" alt="Anymux" width="60" valign="middle" /> Anymux
</h1>

<p align="center">
  <a href="https://github.com/hungry-yue-s/anymux"><img src="https://img.shields.io/github/stars/hungry-yue-s/anymux?style=flat&amp;label=%E2%98%85&amp;color=EA580C" alt="GitHub stars" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22-18181B?style=flat" alt="Node.js 22+" />
  <img src="https://img.shields.io/badge/license-ISC-18181B?style=flat" alt="License: ISC" />
  <img src="https://img.shields.io/badge/macOS%20%7C%20Linux%20%7C%20Windows-18181B?style=flat" alt="Hosts: macOS, Linux, Windows" />
  <img src="https://img.shields.io/badge/Web%20%7C%20macOS%20%7C%20Android-EA580C?style=flat" alt="Clients: Web, macOS, Android" />
</p>

<p align="center">
  <sub>English · <a href="README.zh-CN.md">中文</a></sub>
</p>

<h2 align="center">The agent IDE built on tmux.</h2>

<p align="center">
  Open source, local-first, and self-hosted. Bring your own CLI agents — Claude Code, Codex, Gemini CLI, or anything that runs in a terminal — across every machine you own. Work from a desktop browser, the macOS app, or your phone. Close a tab, never the work.
</p>

<h3 align="center"><a href="#install"><ins>Install Anymux</ins></a> &nbsp;·&nbsp; <a href="#features"><ins>Features</ins></a> &nbsp;·&nbsp; <a href="#documentation"><ins>Docs →</ins></a></h3>

<p align="center">
  <img src="docs/assets/readme/hero.png" alt="Anymux desktop workbench with a live Codex terminal beside a docked Markdown doc and Mermaid diagram" width="960" />
</p>

<p align="center">
  <sub>Formerly <code>tmux-web-panel</code> — existing installs stay compatible (<a href="docs/architecture.md#改名兼容tmux-web-panel--anymux">rename notes</a>).</sub>
</p>

## Features

<table>
<tr>
<td width="50%" valign="middle">

### Spatial Workbench &amp; Rich Panes

Powered by a multiplexed tmux control stream (`/ws/window-stream`) and xterm.js 6 on WebGL. Switch across five stage views — **Tile**, **Cockpit**, **Deck**, **Ribbon**, and **Workplane** — and place terminals right beside interactive rich panes (`browser`, `diff`, `doc`, `worktrees`, `sessions`, and `automations`).

[Workbench design →](docs/local-workbench-design.md) · [Blocks →](docs/blocks.md) · [Layout picker](docs/assets/readme/layout.png)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/split.png" alt="Anymux Cockpit stage view with a primary agent pane and live frosted-glass wing cards" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Orchestrate Agents

Hand a big task to one coordinator agent. It spawns worker panes in the background Team Pill or split beside you — optionally inside fresh Git worktrees — and coordinates them with non-blocking `mail`, human decision `gate`s, remote permission approval, sleep/resume, and multi-agent DAG `team` runs.

[CLI &amp; skills →](docs/management.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/orchestration.png" alt="Coordinator pane dispatching two split worker panes with a Team Pill, worker approval bar, and human decision gate" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Run Anywhere

Install the same Anymux service on every macOS, Linux, or Windows machine. The panel you open acts as a **Hub**, pairing over SFTP and forwarding API and terminal traffic over separate pinned-TLS SSH tunnels (with optional direct HTTPS) — so remote machines get the exact same files, Git, metrics, and agents. SSH-only hosts work immediately in basic mode with one-click Node install.

[Architecture →](docs/architecture.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/servers.png" alt="Server switcher listing local and remote Linux, macOS, and Windows machines with live latency" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Review Docs &amp; Diffs Side by Side

Long plans, specs, and reports open in a docked side panel without stealing keyboard focus. Read and edit Markdown with a unified reader, headless WYSIWYG / lossless source editor, KaTeX, Mermaid, and Obsidian syntax; highlight text to leave review notes or quote back to an agent (typed without pressing Enter). Inspect commits in the built-in Git workbench with branch graphs, budgeted split diffs, and inline annotations.

[Agent docs →](docs/agent-docs.md) · [File preview →](docs/file-preview.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/review-git.png" alt="Live agent terminal beside the built-in Git workbench showing a multi-branch graph, commit details, and inline diff" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Never Miss a Finished Agent

Anymux watches non-shell → shell transitions and bell events in every pane, plus structured lifecycle hooks for Claude Code, Codex, Gemini CLI, Qoder, Antigravity, and DeepSeek Harness. Background windows breathe in the sidebar when they finish or need attention, and the macOS app bridges alerts to Notification Center.

[Notifications →](docs/agent-notifications.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/notify.gif" alt="Background window finishing a task: the sidebar row breathes and a click jumps straight to it" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Steer From Your Phone

Open the workbench in mobile Safari or Chrome, or pair the Android app with a QR code. A scene-aware key drawer adapts automatically for shell, Claude Code, vim, and lazygit, ranks keys by usage, and pairs with horizontal pane swipe, clickable paths, long-press selection handles, and direct file uploads.

[Android →](android/README.md) · [Mobile guide →](docs/mobile-gestures.md)

</td>
<td width="50%" valign="middle" align="center">
  <img src="docs/assets/readme/mobile-terminal.png" alt="Mobile terminal view with quick-key bar and live perf chip" width="47%" />&nbsp;<img src="docs/assets/readme/mobile-drawer.png" alt="Mobile terminal with the scene-aware key drawer open" width="47%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Observe Every Host &amp; Pane

Track CPU, memory, disk, and I/O with live history and top pressure sources, backed by a 4-tier pane process attribution engine surfaced directly in the topbar, sidebar, and popovers — alongside live Claude and Codex usage windows with reset countdowns.

[Agent control room →](docs/agent-control-room.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/perf.png" alt="Performance observatory displaying CPU, memory, I/O, disk, and top pressure sources" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Jump Anywhere

Press `⌘K` to fuzzy-jump across sessions, windows, split panes, files, servers, and commands with category filter tabs.

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/palette.gif" alt="Command palette with category filter tabs fuzzy-searching across windows and panes" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Themes &amp; Native Shell

Choose from 10 built-in themes (plus up to 20 custom themes) applied to both UI and terminal at once — plus optional translucent background blur in the macOS SwiftUI app.

[macOS app →](macos/README.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/themes.gif" alt="Switching live between dark and light built-in themes across UI and terminal" width="100%" />
</td>
</tr>
<tr>
<td width="50%" valign="middle">

### Anymux CLI, Skills &amp; MCP

Anything you can do in the UI, your agents can do from the command line — across local or remote hosts via `--server <id>` and `--json`. Includes two bundled, version-matched skills (`anymux` and `agent-docs`) and an optional `tmux-agent` Streamable HTTP MCP plugin managed inside Settings.

[Management &amp; MCP →](docs/management.md)

</td>
<td width="50%" valign="middle">
  <img src="docs/assets/readme/cli.png" alt="Anymux CLI commands beside an interactive Git worktrees rich pane" width="100%" />
</td>
</tr>
</table>

**Also in the box:**

- **Parallel Git Worktrees**: spin up isolated worktrees with `sharedDirectories` linking, optional auto-opened tmux windows, and dirty/active-pane checks before removal.
- **Session Vault**: search archived local transcripts across Claude Code, Codex, Gemini CLI, and OpenCode, and jump back in with the exact resume command.
- **Scheduled Automations**: run recurring prompts and workflows on a cron schedule right on the target host (`anymux automation`).
- **[Session Protection](docs/management.md)**: snapshots every 5 minutes via vendored `tmux-resurrect` (with empty/corrupt snapshot guards), auto-restore on tmux restart, 30-day point-in-time recovery, and opt-in agent resume (`claude --continue`, `codex resume --last`, and more).
- **Full Built-in Git Workbench**: multi-mode branch graph (compact, smartlog, first-parent, lanes), staging, commit, merge, rebase, cherry-pick, revert, stash, reset, branch/tag management, compare, and budgeted split diff — no bundler, no external Git web app.
- **Browser Block &amp; Port Detection**: preview `localhost` or remote URLs beside the terminal, detect listening ports per pane, capture page elements, or automate pages through the optional `agent-browser` bridge.
- **Scratch Drawer**: a persistent scratchpad, snippets, clipboard ring, dictionary, and lazy throwaway shell tucked alongside any of the five stage views.
- **[Rich Previews &amp; Smart Links](docs/file-preview.md)**: click paths, `file://`, `:line` / `#L` refs, CJK filenames, and OSC 8 hyperlinks — even wrapped across lines or split panes. Preview code, Markdown, Mermaid (PNG export), images, PDF, CSV/XLSX, Jupyter notebooks, SQLite databases, directories, and archive trees, or export TTL-limited share snapshots.
- **Paste Images &amp; Drag Files**: paste screenshots or drag files straight into any terminal — including remote Linux or Windows hosts — and Anymux uploads them and pastes the host-native path for your agent.
- **[Plugin-First Core](docs/plugins.md)**: 55 plugin entries assembled by the vendored [Cordis](https://github.com/cordiverse/cordis) kernel from `profiles/panel.yml`, zero frontend build step, inspectable with `node bin/panel.js --dump-config`.
- **[Security &amp; Roaming](docs/roaming-access.md)**: optional account/token auth, trusted direct-loopback login, TOTP 2FA, pinned TLS, local CA auto-issuance, optional Duck DNS + GitHub Pages relay hop for changing LAN IPs, and optional experimental Mosh transport for legacy terminals.

---

## Supported Agents

Works with **any CLI agent** — if it runs in a terminal, it runs in tmux and Anymux.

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
  <kbd>+ any CLI agent</kbd>
</p>

- **Lifecycle hooks** (`scripts/install-agent-hooks.js`): Claude Code, Codex, Gemini CLI, Qoder, Antigravity (`agy`), DeepSeek Harness (`dsh`).
- **Managed skills** (`anymux skills install`): Universal (`~/.agents/skills`), Claude Code, Codex, Qoder, DeepSeek Harness, Gemini CLI.
- **Session Vault, resume &amp; usage**: transcript search for Claude Code, Codex, Gemini CLI, and OpenCode; auto-resume catalog for 20+ CLI agents; live usage windows for Claude Code and Codex.

---

## How It Works

tmux stays the single source of truth (**Server → Session → Window → Pane**). Desktop browsers, phones, the macOS app, and the Android client are all lightweight viewers attached through Anymux — closing a window or losing Wi-Fi never stops a running agent.

<p align="center">
  <img src="docs/assets/readme/illustrations/xiaohei-viewers.svg" alt="Concept illustration: desktop browser, mobile browser, and macOS app all view the same running tmux workspace through Anymux" width="80%" />
</p>

```mermaid
flowchart LR
    subgraph clients["Clients"]
        web["Desktop / Mobile Browser"]
        mac["macOS App<br/>SwiftUI · WKWebView"]
        android["Android App<br/>QR setup · WebView"]
    end

    subgraph host["Anymux Host (Hub + Local Node)"]
        panel["Anymux<br/>Cordis kernel · UI · REST API · /ws/window-stream"]
        tmux["Local tmux (patched vendor/tmux)<br/>Sessions → Windows → Terminal & Rich Panes"]
        local["Host Services<br/>files · Git · Markdown · worktrees<br/>orchestration · metrics · vault · cron"]
    end

    subgraph remote["Registered Machines"]
        node["Remote Anymux Node<br/>own tmux, files, Git, metrics"]
    end

    clients -->|HTTPS / API| panel
    clients <-->|WebSocket stream| panel
    panel <-->|multiplexed control-mode| tmux
    tmux -.->|hooks · CLI · optional MCP| panel
    panel --- local
    panel <-->|"/n/:serverId over SSH tunnels<br/>(or direct pinned HTTPS)"| node
```

---

## Install

### Desktop App — macOS

Download the complete package for your architecture (`arm64` or `x64`, **macOS 13.5+**) from [GitHub Releases → Assets](https://github.com/hungry-yue-s/anymux/releases) — not **Source code (zip)**.

Complete packages bundle the server, Node runtime, `node-pty`, and project-managed tmux. First run creates a local account on `127.0.0.1:17681` and leaves any existing source-installed LaunchAgent untouched.

> **Note:** Current local release artifacts are ad-hoc signed development previews without Developer ID signing or Apple notarization. Check each release's stated validation scope. See the [desktop onboarding guide](docs/desktop-onboarding.md) and [macOS README](macos/README.md).

### From Source — macOS &amp; Linux

Requires **Node.js ≥ 22**.

```bash
npm install
node bin/panel.js
```

Open <http://localhost:7681> — no build step, no database.

To install as a login-starting, crash-restarting service (`systemd` on Linux, `launchd` on macOS) with the project-patched `vendor/tmux` runtime:

```bash
git submodule update --init --recursive
./scripts/install-service.sh install          # add TLS_AUTO=1 for LAN HTTPS
```

Optionally install agent notification hooks and bundled skills (`anymux` + `agent-docs`), or manage them under **Settings → Management Center**:

```bash
node scripts/install-agent-hooks.js all
node bin/anymux.mjs skills install
```

### Windows

Runs native Node.js against project-patched `vendor/tmux` compiled inside [MSYS2](https://www.msys2.org/) (UCRT64 by default), supervised by two Task Scheduler tasks under `\anymux\`.

```powershell
winget install OpenJS.NodeJS.LTS
winget install MSYS2.MSYS2
npm ci
.\scripts\install-service.ps1 install -Auth user:secret   # add -TlsAuto for HTTPS, -OpenFirewall for LAN
.\scripts\install-service.ps1 status | restart | stop | logs | uninstall
```

Elevated PowerShell installs boot-time tasks (S4U); otherwise tasks start at logon (`-Trigger Logon`). Settings live in owner-only `%USERPROFILE%\.config\anymux\windows-service.json`. Both MSYS (`/c/Users/...`) and native `C:\...` paths work in file preview; per-process CPU/memory/IO and pane port detection are not available on Windows. To manage the host from another Hub, enable OpenSSH Server and add it there.

### Mobile — Web &amp; Android

- **Web:** Open your panel URL directly in mobile Safari or Chrome over your LAN or VPN.
- **Android 8.0+:** Build the lightweight native client (QR onboarding, bundled local CA trust, system file picker) with `npm run build:android`. See the [Android README](android/README.md).

### Roaming LAN IP (Optional)

When DHCP changes your machine's LAN IP, browser origin and login state reset. Optional local-only helpers keep a stable bookmark without storing personal config in this repository: `scripts/setup-relay.sh` (Duck DNS + GitHub Pages relay hop), `scripts/install-lan-ip-sync.sh` (IP sync + local CA re-issue), and `scripts/setup-totp.sh` (TOTP 2FA). See [Roaming access](docs/roaming-access.md).

---

## Documentation

| Guide | What it covers |
|---|---|
| [Desktop onboarding](docs/desktop-onboarding.md) | First-run setup and verification for the macOS desktop package |
| [Architecture: Hub &amp; Node](docs/architecture.md) | `/n/:serverId` relay, SFTP pairing, SSH tunnels, pinned TLS, basic mode, rename notes |
| [Workbench design](docs/local-workbench-design.md) | Native tmux workbench contract and transport |
| [Plugins](docs/plugins.md) | Cordis kernel, `profiles/panel.yml`, and plugin lifecycle |
| [Management Center](docs/management.md) | Managed tmux runtime, session protection, `tmux-agent` HTTP MCP, skills |
| [Agent docs](docs/agent-docs.md) | Docked agent docs, auto-discovery, placement policy, `git show` previews |
| [Agent notifications](docs/agent-notifications.md) | Lifecycle hook installation, tokens, and deduplication |
| [Agent control room](docs/agent-control-room.md) | Agent console and monitoring overview |
| [Blocks](docs/blocks.md) | Built-in side-dock tools (Git, SQLite, Notebook, Browser, and more) |
| [File preview &amp; links](docs/file-preview.md) | Dock tabs, renderers, sharing, and sensitive-path policy |
| [Authentication](docs/authentication.md) | CLI flags, environment variables, token model, logout |
| [Service install](docs/service-install.md) | systemd/launchd, TLS, vendored tmux, `tmux-resurrect` wiring |
| [Roaming access](docs/roaming-access.md) | Duck DNS + DoH + local CA + TOTP setup and troubleshooting |
| [Mobile gestures](docs/mobile-gestures.md) | Selection gestures, scrolling, key drawer, uploads |
| [macOS client](macos/README.md) | SwiftUI shell features, vibrancy/transparency, building and signing |
| [Android client](android/README.md) | Building the APK, QR onboarding, TLS trust |
| [Known issues](docs/known-issues.md) | Known platform quirks and mitigations |

---

## Developing

```bash
npm run dev                        # start the server (no frontend build step)
npm test                           # run Vitest suites
node bin/panel.js --dump-config    # inspect assembled Cordis plugins
npm run build:macos                # build the macOS app (npm run test:macos for shell tests)
npm run build:android              # build the Android APK
```

## License &amp; Credits

- Licensed under the **ISC** license (see [package.json](package.json)).
- Third-party libraries and adapted MIT-licensed patterns are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Hand-drawn concept illustrations follow the [Ian Xiaohei Illustrations](https://github.com/helloianneo/ian-xiaohei-illustrations) style; see [NOTICE.md](docs/assets/readme/illustrations/NOTICE.md).
