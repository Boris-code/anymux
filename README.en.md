<h1 align="center">
  <img src="plugins/ui/client/app-icon.png" alt="Anymux" width="60" valign="middle" /> Anymux
</h1>

<p align="center">
  <a href="package.json"><img src="https://img.shields.io/badge/license-ISC-0F2228?style=flat" alt="License: ISC" /></a>
  <img src="https://img.shields.io/badge/hosts-macOS%20%7C%20Linux%20%7C%20Windows-0F2228?style=flat" alt="Hosts: macOS, Linux, Windows" />
  <img src="https://img.shields.io/badge/clients-Web%20%7C%20macOS%20%7C%20Android-EA580C?style=flat" alt="Clients: Web, macOS, Android" />
</p>

<p align="center">
  <sub><a href="README.md">中文</a> · English</sub>
</p>

<h2 align="center">Your open-source agent development environment.</h2>

<p align="center">
  As code gets faster to write, <strong>focus, judgment, and control</strong> are what stay scarce.<br />
  Backed by tmux, local-first, and self-hosted. Bring your own CLI agents — Claude Code, Codex, Gemini CLI, or anything that runs in a terminal — across every machine you own. Close a tab, never the work; step away, keep steering from your phone.
</p>

<h3 align="center"><a href="#quick-start"><ins>Quick Start</ins></a> &nbsp;·&nbsp; <a href="#why-anymux"><ins>Why Anymux ↓</ins></a></h3>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/hero-light.webp" />
    <img src="docs/assets/readme/hero-dark.webp" alt="Anymux desktop workbench synced with mobile: a running Claude Code terminal beside a docked Markdown doc with a Mermaid diagram, with the same session open on a phone" width="960" />
  </picture>
</p>

<p align="center">
  <sub><em>Note: the Anymux UI is currently in Chinese; all terminals, commands, and docs work in any language.</em></sub>
</p>

## Why Anymux

> An IDE solves how fast a human can write code. An ADE solves **how a human stays calm, sharp, and in control while several agents write code at once.**

| Don't babysit | Keep the wheel | Review clearly | Never drop state |
| :---: | :---: | :---: | :---: |
| Stay on one thread while other agents run quietly in the background — pinged only when needed. | Parallelize work in isolated worktrees while approvals, release gates, and the **Enter key** stay yours. | Read long plans, Mermaid diagrams, and diffs beside the terminal, and point feedback right back. | Built on real tmux, self-hosted on your own machines — switch devices or lose Wi-Fi without losing work. |

## Features

<table>
<tr>
<td width="46%" valign="middle">

### Five Stage Views, Zero Clutter

Switch between **Tile**, **Cockpit**, **Deck**, **Ribbon**, and **Workplane**, mixing live terminals with docs, diffs, browsers, and worktrees. Keep your active thread front and center while everything else rests as calm frosted cards.

[Workbench design →](docs/local-workbench-design.md) · [Blocks →](docs/blocks.md)

</td>
<td width="54%" valign="middle">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/stage.poster.webp" />
    <img src="docs/assets/readme/stage.webp" alt="Switching between Tile, Cockpit, Deck, and Workplane stage views with live terminals beside a docked document pane" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Delegate Work, Keep the Gates

Hand a big task to one coordinator agent. It spawns parallel workers in isolated Git worktrees (in the background Team Pill or split beside you) and pauses at permission prompts or decision gates until you say go.

[Orchestration →](docs/management.md)

</td>
<td width="54%" valign="middle">
  <img src="docs/assets/readme/orchestration.webp" alt="Coordinator Claude Code pane running two isolated worktree workers with a permission approval bar and a human Release decision gate" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Only Pings When It Needs You

Stop flipping through tabs to watch spinners. Background windows breathe gently in the sidebar when an agent finishes or waits on input, and the notification popover lets you **reply inline** without breaking flow.

[Notifications &amp; hooks →](docs/agent-notifications.md)

</td>
<td width="54%" valign="middle">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/notify.poster.webp" />
    <img src="docs/assets/readme/notify.webp" alt="Background task finishes, highlights in the sidebar, and opens a notification popover with an inline reply box" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Review Docs &amp; Diffs Side by Side

Long plans open in a docked panel without stealing keyboard focus. Highlight any line to annotate or quote it back to your agent — **typed, never auto-sent** — or flip to the built-in Git graph and diff viewer.

[Agent docs →](docs/agent-docs.md) · [File preview →](docs/file-preview.md)

</td>
<td width="54%" valign="middle">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/review.poster.webp" />
    <img src="docs/assets/readme/review.webp" alt="Light misty-ink theme showing Markdown text highlighted to quote back to Claude without pressing Enter, then switching to the built-in Git graph and diff" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Every Machine on One Desk

Run the same Anymux binary on macOS, Linux, and Windows. Whichever panel you open acts as your Hub — your code and credentials stay on your hardware. SSH-only hosts work right away in basic mode.

[Hub &amp; Node architecture →](docs/architecture.md)

</td>
<td width="54%" valign="middle">
  <img src="docs/assets/readme/servers.webp" alt="Server switcher listing local and remote Linux, Windows, and ARM hosts with latency beside a live remote GPU evaluation pane" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Keep Moving From Your Phone

Open Anymux in mobile Safari or Chrome, or pair the Android app with a QR code. A scene-aware key drawer adapts automatically for Claude Code, shell, vim, and lazygit so you can approve and steer on the go.

[Android app →](android/README.md) · [Mobile guide →](docs/mobile-gestures.md)

</td>
<td width="54%" valign="middle">
  <img src="docs/assets/readme/mobile.webp" alt="Two synced phones viewing the active session with the scene-aware Claude Code quick-key and slash-command drawer open" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Calm Enough to Live In

Choose from 12 curated photography themes (9 dark, 3 light, plus up to 20 custom themes) with matched frosted-glass optics and verified contrast ratios — built to stay calm, legible, and easy on the eyes all day.

[Theme palettes →](docs/design/theme-palettes.md) · [macOS app →](macos/README.md)

</td>
<td width="54%" valign="middle">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/readme/themes.poster.webp" />
    <img src="docs/assets/readme/themes.webp" alt="One-click theme picker cycling across curated dark and light photography themes with synced terminal colors and glass optics" width="100%" />
  </picture>
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### Agent-Native CLI, Zero Black Box

Everything you can click, your agents can run via `anymux` (with `--server` and `--json`), two version-matched skills, or an optional HTTP MCP server. Every worktree and pane they open stays visible and yours to take over.

[CLI &amp; MCP →](docs/management.md)

</td>
<td width="54%" valign="middle">
  <img src="docs/assets/readme/cli.webp" alt="Terminal running anymux status, worktree list, pane open, and remote workspace list beside an interactive Worktrees rich pane" width="100%" />
</td>
</tr>
</table>

**Also in the box:**

- **Parallel Git Worktrees**: spin up isolated worktrees with shared-directory linking and dirty/active-pane checks before removal.
- **Jump Anywhere (`⌘K`)**: fuzzy-jump across sessions, windows, panes, files, hosts, and commands with category tabs.
- **[Host &amp; Pane Observability](docs/agent-control-room.md)**: live CPU, memory, disk, and I/O history with per-pane process attribution, plus live Claude and Codex usage windows.
- **[30-Day Session Protection](docs/management.md)**: snapshots every 5 minutes via vendored `tmux-resurrect` with corruption guards, auto-restore on restart, and opt-in agent resume.
- **Session Vault**: search archived local transcripts for Claude Code, Codex, Gemini CLI, and OpenCode, and grab the exact resume command.
- **Scheduled Automations**: run recurring prompts and workflows on a cron schedule right on the target host (`anymux automation list`).
- **Browser Block &amp; Port Detection**: preview `localhost` or remote URLs beside the terminal, detect listening ports per pane, and automate pages via optional `agent-browser`.
- **[Scratch Drawer &amp; Rich Previews](docs/file-preview.md)**: persistent scratchpad, snippets, clipboard ring, and throwaway shell; preview code, PDF, images, CSV/XLSX, notebooks, SQLite, and archives, or paste screenshots and drag files straight to remote hosts.
- **[Security &amp; Plugin Core](docs/plugins.md)**: 55 plugin entries assembled by vendored [Cordis](https://github.com/cordiverse/cordis) from `profiles/panel.yml`, zero frontend build step; optional auth, TOTP 2FA, pinned TLS, and local CA.

---

## Supported Agents

Works with **any CLI agent** — if it runs in a terminal, it runs in tmux and Anymux.

<p>
  <kbd><img src="docs/assets/readme/agents/claude.svg" alt="" width="14" height="14" valign="middle" /> Claude Code</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/agents/codex-dark.svg" /><img src="docs/assets/readme/agents/codex-light.svg" alt="" width="14" height="14" valign="middle" /></picture> Codex</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/gemini.png" alt="" width="14" height="14" valign="middle" /> Gemini CLI</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/antigravity.png" alt="" width="14" height="14" valign="middle" /> Antigravity</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/dsh.png" alt="" width="14" height="14" valign="middle" /> DeepSeek Harness</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/qoder.png" alt="" width="14" height="14" valign="middle" /> Qoder</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/agents/opencode-dark.svg" /><img src="docs/assets/readme/agents/opencode-light.svg" alt="" width="14" height="14" valign="middle" /></picture> OpenCode</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/cursor.png" alt="" width="14" height="14" valign="middle" /> Cursor CLI</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/qwen-code.png" alt="" width="14" height="14" valign="middle" /> Qwen Code</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/kimi.png" alt="" width="14" height="14" valign="middle" /> Kimi</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/kiro.png" alt="" width="14" height="14" valign="middle" /> Kiro</kbd> &nbsp;
  <kbd><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/agents/aider-dark.svg" /><img src="docs/assets/readme/agents/aider-light.svg" alt="" width="14" height="14" valign="middle" /></picture> Aider</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/goose.png" alt="" width="14" height="14" valign="middle" /> Goose</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/amp.png" alt="" width="14" height="14" valign="middle" /> Amp</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/cline.png" alt="" width="14" height="14" valign="middle" /> Cline</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/continue.png" alt="" width="14" height="14" valign="middle" /> Continue</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/droid.svg" alt="" width="14" height="14" valign="middle" /> Droid</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/hermes.png" alt="" width="14" height="14" valign="middle" /> Hermes</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/devin.png" alt="" width="14" height="14" valign="middle" /> Devin</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/codebuddy.png" alt="" width="14" height="14" valign="middle" /> CodeBuddy</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/crush.png" alt="" width="14" height="14" valign="middle" /> Crush</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/auggie.png" alt="" width="14" height="14" valign="middle" /> Auggie</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/rovo.png" alt="" width="14" height="14" valign="middle" /> Rovo Dev</kbd> &nbsp;
  <kbd><img src="docs/assets/readme/agents/zcode.png" alt="" width="14" height="14" valign="middle" /> ZCode</kbd> &nbsp;
  <kbd>+ any CLI agent</kbd>
</p>

- **Lifecycle hooks** (`scripts/install-agent-hooks.js`): Claude Code, Codex, Gemini CLI, Qoder, Antigravity (`agy`), DeepSeek Harness (`dsh`).
- **Managed skills** (`anymux skills install`): Universal (`~/.agents/skills`), Claude Code, Codex, Qoder, DeepSeek Harness, Gemini CLI.
- **Vault, resume &amp; usage**: transcript search for Claude Code, Codex, Gemini CLI, and OpenCode; auto-resume catalog for 20+ CLI agents; live usage windows for Claude Code and Codex.

---

## How It Works

tmux stays the single source of truth (**Server → Session → Window → Pane**). Browsers, the macOS app, and phones are lightweight viewers — closing a window or losing Wi-Fi never stops a running agent.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/how-it-works-en-light.svg" />
    <img src="docs/assets/readme/how-it-works-en-dark.svg" alt="Anymux architecture: lightweight desktop, macOS, and mobile viewers connect over HTTPS and /ws/window-stream to an Anymux Hub backed by tmux, with remote nodes linked over pinned-TLS SSH tunnels" width="960" />
  </picture>
</p>

---

## Quick Start

### macOS &amp; Linux (Node.js ≥ 22)

```bash
git clone https://github.com/hungry-yue-s/anymux.git
cd anymux
npm install && node bin/panel.js
```

Open <http://localhost:7681> — no build step, no database.

To install as a login-starting, crash-restarting service (`systemd` / `launchd`) with the project-patched `vendor/tmux` runtime (for rich panes and multiplexed streams):

```bash
git submodule update --init --recursive
./scripts/install-service.sh install          # add TLS_AUTO=1 for LAN HTTPS
```

Optionally install agent notification hooks and bundled skills (`anymux` + `agent-docs`), or manage them under **Settings → Management Center**:

```bash
node scripts/install-agent-hooks.js all
node bin/anymux.mjs skills install
```

<details>
<summary><strong>macOS Desktop App (macOS 13.5+)</strong></summary>

Until the first GitHub Release is published, build the SwiftUI app directly from source (bundles the server, Node runtime, `node-pty`, and managed tmux):

```bash
npm run build:macos
```

First run creates a local account on `127.0.0.1:17681` and leaves any existing source-installed LaunchAgent untouched. Local preview builds are ad-hoc signed without Developer ID signing or Apple notarization. See [Desktop onboarding](docs/desktop-onboarding.md) and [macOS README](macos/README.md).

</details>

<details>
<summary><strong>Windows (Node.js + MSYS2)</strong></summary>

Runs native Node.js against project-patched `vendor/tmux` compiled inside [MSYS2](https://www.msys2.org/) (UCRT64 by default), supervised by two Task Scheduler tasks under `\anymux\`:

```powershell
git clone https://github.com/hungry-yue-s/anymux.git
cd anymux
winget install OpenJS.NodeJS.LTS
winget install MSYS2.MSYS2
npm ci
.\scripts\install-service.ps1 install -Auth user:secret   # add -TlsAuto for HTTPS, -OpenFirewall for LAN
```

Elevated PowerShell installs boot-time tasks (S4U); otherwise tasks start at logon. File preview supports both `/c/Users/...` and `C:\...`; per-process CPU/memory/IO and pane port detection are not available on Windows. Enable OpenSSH Server to manage the host from another Hub.

</details>

<details>
<summary><strong>Mobile (Web &amp; Android 8.0+)</strong></summary>

- **Web:** Open your panel URL directly in mobile Safari or Chrome over your LAN or VPN.
- **Android:** Lightweight native client (QR onboarding, bundled local CA trust, system file picker). Build with `npm run build:android`; see the [Android README](android/README.md).

</details>

<details>
<summary><strong>Roaming LAN IP (Optional)</strong></summary>

When DHCP changes your LAN IP, optional local-only helpers keep a stable bookmark without storing personal config in this repository: `scripts/setup-relay.sh` (Duck DNS + GitHub Pages relay hop), `scripts/install-lan-ip-sync.sh` (IP sync + local CA re-issue), and `scripts/setup-totp.sh` (TOTP 2FA). See [Roaming access](docs/roaming-access.md).

</details>

<sub>Formerly <code>tmux-web-panel</code> — existing installs stay compatible (<a href="docs/architecture.md#改名兼容tmux-web-panel--anymux">rename notes</a>).</sub>

---

## Documentation

| Guide | What it covers |
| --- | --- |
| [Architecture: Hub &amp; Node](docs/architecture.md) | `/n/:serverId` relay, SFTP pairing, SSH tunnels, pinned TLS, rename notes |
| [Workbench design](docs/local-workbench-design.md) | Spatial workbench contract and multiplexed transport |
| [Management Center](docs/management.md) | Managed tmux, session protection, `tmux-agent` HTTP MCP, skills |
| [Agent docs](docs/agent-docs.md) | Docked docs, inline annotations, `git show` previews |
| [Agent notifications](docs/agent-notifications.md) | Lifecycle hook installation, tokens, deduplication |
| [Service install](docs/service-install.md) | systemd / launchd, TLS, vendored tmux, `tmux-resurrect` |

<details>
<summary>All documentation</summary>

| Guide | What it covers |
| --- | --- |
| [Desktop onboarding](docs/desktop-onboarding.md) | First-run setup for the macOS desktop package |
| [Plugins](docs/plugins.md) | Cordis kernel, `profiles/panel.yml`, plugin lifecycle |
| [Agent control room](docs/agent-control-room.md) | Host/pane observability and agent usage panels |
| [Blocks](docs/blocks.md) | Git, SQLite, Notebook, Browser, and side-dock tools |
| [File preview &amp; links](docs/file-preview.md) | Renderers, share snapshots, sensitive-path policy |
| [Authentication](docs/authentication.md) | CLI flags, environment variables, token model, logout |
| [Roaming access](docs/roaming-access.md) | Duck DNS + DoH + local CA + TOTP setup |
| [Mobile gestures](docs/mobile-gestures.md) | Selection gestures, scrolling, scene-aware key drawer |
| [Theme palettes](docs/design/theme-palettes.md) | 12 curated themes, optics presets, contrast ratios, migration |
| [macOS client](macos/README.md) | SwiftUI shell, vibrancy/transparency, building and signing |
| [Android client](android/README.md) | Building the APK, QR onboarding, TLS trust |
| [Known issues](docs/known-issues.md) | Known platform quirks and mitigations |

</details>

---

## Developing &amp; Feedback

```bash
npm run dev                        # start the server (no frontend build step)
npm test                           # run Vitest suites
node bin/panel.js --dump-config    # inspect assembled Cordis plugins
npm run build:macos                # build the macOS app (npm run test:macos for shell tests)
npm run build:android              # build the Android APK
```

Questions, bugs, or feature ideas? Open an issue on [GitHub Issues](https://github.com/hungry-yue-s/anymux/issues).

## License &amp; Credits

- Code is licensed under the **ISC** license (see [package.json](package.json)).
- Third-party libraries and adapted MIT-licensed patterns are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- The 12 bundled photography themes feature works by Links TV ([`@linksphotograph`](https://www.youtube.com/@linksphotograph/posts)).
