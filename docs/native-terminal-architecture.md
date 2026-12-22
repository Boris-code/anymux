# macOS 原生 Metal 终端

Anymux 的生产 Metal 引擎采用 SwiftTerm 1.20.0。首装默认使用 xterm，用户可以在菜单中打开 **原生 Metal 终端渲染**，应用会记住选择。切换时用同一个 tmux 窗口的快照恢复画布，Web 页面和右侧 Dock 保留当前实例。原生渲染初始化失败时，本次运行自动回到 xterm，保留用户偏好。

## 布局、输入与工具

每个活动窗口通过一条 Swift WebSocket 接收二进制 `window-stream`。`NativeTerminalWindowWire` 在核对 tmux 实例、会话和窗口后，按 pane number 分发快照、快照分片和实时 VT 字节。SwiftTerm 直接解析并绘制，Swift 按已消费字节确认流量。按键在输入租约和快照状态允许时直接进入 Swift socket。远端窗格使用相同的帧格式。

Web 仍负责会话、Seam 树、尺寸取舍、分隔线、工具 Dock 和接管按钮。原生窗格只创建 Web 占位节点。Swift 接收视口矩形、舞台裁剪、可见性和遮挡位置，在 WKWebView 之上放置独立的 AppKit 画布。分隔线拖动先改变裁剪范围，待 tmux 确认网格后再调整终端缓冲。原生画布通过 AppKit responder 处理输入法，点按后把窗格标识交回 Web 发出既有焦点与工具上下文事件。菜单与浮层按遮挡矩形让出绘制和命中，Web 模态框打开时让出完整终端区。

SwiftTerm 的鼠标模式服务于 tmux。Option 拖动切换本地选区，支持本地复制。OSC 8 交回 Web 识别目标，HTTP(S) 交给系统浏览器，文件路径走既有 scoped FilePreview。拖入文件或粘贴图片时，Web 的 TerminalUpload 校验原始 pane 与连接，目标切换后把上传路径留在剪贴板。颜色和字号由 Web 主题更新，Metal 默认背景可以透出 WebKit 和 PanelBackgroundView 的玻璃效果。AppKit 使用系统已注册的等宽字体，Web 专用字体格式缺失时用系统等宽字体。

## 连接与隔离

Mac 客户端默认的 xterm 工作台连接 `127.0.0.1` 上的本机窗口时，先用原有的 WebSocket 完成认证。面板可以在首帧提供一次性 Unix socket，主 WebView 经 Swift 桥收发终端数据。服务端只接受同源本机请求，为每个连接创建独立的 0700 目录和 0600 socket，校验一次性令牌后再接入原有窗口网关。WebSocket 继续承担心跳和关闭状态。旧客户端、旧面板、远端窗口以及普通浏览器沿用 WebSocket。通道中断后工作台重新连接并从快照恢复，已发送的按键不会重放。

有输入权限的前台终端在首次快照期间预热专用 tmux 输入连接。同一窗格在这条连接上可按顺序发出最多 8 条尚未确认的短输入，每条最多 64 字节。连接切换、已有排队数据或大段粘贴时，先清空前面的写入。tmux 确认后服务端才回送按键确认。Mac 本机桥接层直接消费工作台忽略的标准确认帧，减少回显前的 WebKit 往返。工作台收到小段回显后，可以提前提交 xterm 已解析的绘制任务。字符内容来自实际终端输出，密码输入、中文输入法和全屏程序仍由原有终端处理。

macOS 的面板和 tmux LaunchAgent 都使用 `ProcessType=Interactive`。旧安装若把 tmux 标为 `Background`，窗格中的程序也会受到后台调度限制。排查时分别检查磁盘上的 plist 和 `launchctl print` 中生效的 `spawn type`。保留现有会话时，只重新加载面板，tmux 的新设置等到下次正常登录加载服务时生效。

方案 1 的回环监听默认是 `127.0.0.1:7682`，该监听关闭 WebSocket 压缩。原生窗格复用当前页面来源，HTTPS 或 Hub 地址由既有 Web 控制面选择。Swift 接受同源的 `/ws/window-stream/@N` 和 `/n/:serverId/ws/window-stream/@N`，复用 WK 的目标 Cookie 或 Web 传入的 token。回环 HTTPS 使用已配置的证书固定，其他 HTTPS 按系统信任验证。连接拒绝重定向。Web 沿用断线重连、接管与快照流程。

验收使用私有 patched tmux、随机回环端口、一次性 HTTPS 证书和私有 Hub/Node。私有 Hub 经过实际的 NodeLink 认证、证书固定与 WebSocket 代理，测试中的端口转发对端在同一台 Mac。测试程序核对 tmux socket 和 PID 后回收夹具。选择随机端口可以与运行中的 7681、7682 监听并行运行。

## 渲染器选型

| 引擎 | 本机验证与取舍 |
| --- | --- |
| SwiftTerm 1.20.0 | 固定 SwiftPM 版本，AppKit 负责键鼠、IME 和选区，Metal 负责出图。arm64 构建、资源包、签名与双窗格实际输出通过。MIT，约 1.8 MiB 终端源码 |
| libghostty-vt | 官方 1.0.2 XCFramework 在 Apple M5 Pro 上通过 Swift 导入、链接、创建 VT 和写入 ANSI。Zig 0.17.1 也从源码 `5207048` 构建出 1.0.3 arm64，动态库约 2.1 MiB、静态库约 12 MiB。MIT，需要另外接入 AppKit、渲染和输入 |
| GhosttyKit | 全渲染器的嵌入 ABI 将每个 Surface 绑定到本地命令和 PTY。`ghostty_surface_text` 是粘贴输入，宿主无法用它实现 `NativeTerminalSurfaceProtocol.render` |
| 自研 Metal 网格 | CoreText 字形与 2×2 Metal 着色网格已通过 GPU 像素回读。要自行承担 VT、字形与选区等兼容面 |

SwiftTerm 可以按 tmux 网格同步重置、回放快照和消费实时字节。我们的输入回调只把用户输入送回已获租约的窗格。GhosttyKit 的嵌入头文件同时缺少外部 VT 输入和出站输入字节回调。要接入同一数据面，需要增加无子进程的 IO 后端、有序的网格与快照接口，以及回放副作用过滤。临时 PTY 会额外启动进程，并改变控制字符、回显和 resize 路径，无法用于同数据面的性能对照。由此定型 SwiftTerm，GhosttyKit 不进入下表的 500 次与 30 秒对照。[GhosttyKit 头文件](https://github.com/ghostty-org/ghostty/blob/5207048aea7d069085138ae3c756ea221d2f99cf/include/ghostty.h#L1096-L1128) · [Surface 后端](https://github.com/ghostty-org/ghostty/blob/5207048aea7d069085138ae3c756ea221d2f99cf/src/Surface.zig#L687-L721) · [文本输入实现](https://github.com/ghostty-org/ghostty/blob/5207048aea7d069085138ae3c756ea221d2f99cf/src/apprt/embedded.zig#L2107-L2129)

本机无压缩链路上，SwiftTerm Metal 降低了按键延迟，持续刷屏的 WebGL 变化帧率略高。CPU 和 RSS 只统计应用主进程，现有结果也来自一台 Apple Silicon Mac，因此启用策略保留为用户选择。[SwiftTerm Metal](https://migueldeicaza.github.io/SwiftTerm/documentation/swiftterm/gpurendering/)

### GhosttyKit 构建实测

Apple M5 Pro 上以 Xcode 27.2（27B52）、Metal Toolchain 27B47 和 Zig 0.17.1 构建上游 `5207048aea7d069085138ae3c756ea221d2f99cf`。实际构建 216 步全部通过，依赖缓存已预热，Metal shader 与 Ghostty 静态库均在这次编译，墙钟耗时 116.49 秒。`GhosttyKit.xcframework` 是 arm64 macOS 切片，文件合计 151,012,010 字节（144.02 MiB），其中 `libghostty-internal.a` 为 150,970,568 字节，生成的 `Ghostty.metallib` 为 52,477 字节。静态库 SHA-256 为 `1a1915b716a5a8abdd80f786347e0d0d4501cb932f7a548378c717a4a435da10`。

Xcode 的 `metal` 启动器可被 `xcrun -f` 找到时，真实编译仍提示缺少独立的 Metal Toolchain。用 `xcodebuild -downloadComponent MetalToolchain -exportPath <worktree-dir>` 安装并以实际 shader 编译验证。Zig 访问依赖主机收到 403，本次用 `curl` 下载原始归档，逐一以 `zig fetch` 比对预期哈希后解包到本地包目录。构建使用同一批固定依赖和未修改的 Ghostty 源码。[Apple Xcode 组件说明](https://developer.apple.com/documentation/xcode/downloading-and-installing-additional-xcode-components)

在 worktree 中保留 Ghostty checkout 和本地包目录后，使用本次成功的命令构建。

```sh
cd .anymux/native-terminal/ghostty
env DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  ZIG_GLOBAL_CACHE_DIR="$PWD/.zig-global-cache" ZIG_LOCAL_PKG_DIR="$PWD/../ghostty-packages-final" \
  TMPDIR="$PWD/../tmp" /usr/bin/time -l /opt/homebrew/bin/zig build \
  -Doptimize=ReleaseFast -Dxcframework-target=native -Demit-xcframework=true -Demit-macos-app=false \
  -j6 --summary all
```

### GhosttyKit 嵌入实测

小型 C 宿主成功链接该产物，`ghostty_info` 返回 `1.4.1-main+5207048`，`ghostty_init` 返回 0。`nm -gjU` 导出的 Surface 接口有 `ghostty_surface_text`、`ghostty_surface_paste_text` 和 `ghostty_surface_preedit`，没有接收外部 VT 输出的入口。前两者由同一份源码分别调用输入和粘贴回调。

在独立 AppKit/WKWebView 宿主的一次运行中，两个 Ghostty Metal 画布分别启动了自己的本地 PTY 子进程。两个子进程输出的标记可从各自选区读取。第二个画布取得焦点，隐藏后点击命中回到 WebKit。随后透明像素断言失败，原生画布可见与隐藏时的绿色分量分别为 255 和 223。其余组合探针启动多次收到 `SIGKILL`（137）。因此本轮未取得 GhosttyKit 的透明合成、IME、OSC 8 或端到端性能通过证据。Seam 的实际双窗格、透明与输入验证以 SwiftTerm 路径为准。[嵌入探针](../test/helpers/GhosttyKitExternalStreamProbe.m)

以下命令从 Anymux worktree 根目录编译并启动独立探针。它创建两个受控的本地 PTY 子进程，用非持久 WKWebView 加载本地 HTML，透明度采样需要屏幕录制权限。

```sh
checkout="$PWD/.anymux/native-terminal/ghostty"
kit="$checkout/macos/GhosttyKit.xcframework/macos-arm64"
probe="$(mktemp -d "$PWD/.anymux/ghostty-embed.XXXXXX")"
env DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer clang -fobjc-arc \
  -mmacos-version-min=14.0 -I "$kit/Headers" test/helpers/GhosttyKitExternalStreamProbe.m \
  "$kit/libghostty-internal.a" -lc++ -framework AppKit -framework ScreenCaptureKit \
  -framework WebKit -framework QuartzCore -framework Carbon -framework Metal \
  -framework CoreText -framework CoreVideo -framework IOSurface -framework IOKit -o "$probe/probe"
env -u TMUX -u TMUX_PANE GHOSTTY_RESOURCES_DIR="$checkout/zig-out/share/ghostty" "$probe/probe" "$probe"
```

## 复现验收和基准

```sh
env -u TMUX -u TMUX_PANE node test/helpers/verify-native-terminal-workbench.mjs
ANYMUX_CODESIGN_IDENTITY='Anymux Dev' ANYMUX_BUNDLE_RUNTIME=0 bash scripts/build-macos-app.sh
codesign --verify --deep --strict dist/macos/Anymux.app
ANYMUX_CODESIGN_IDENTITY='Anymux Dev' bash scripts/test-native-terminal-surface.sh
env -u TMUX -u TMUX_PANE node test/helpers/run-native-terminal-benchmark.mjs metal xterm-loopback xterm-https metal-hub
ANYMUX_BENCHMARK_STALL_TCP=1 ANYMUX_BENCHMARK_SAMPLES=64 ANYMUX_BENCHMARK_BURST_MS=3500 \
  env -u TMUX -u TMUX_PANE node test/helpers/run-native-terminal-benchmark.mjs xterm-loopback xterm-ipc
ANYMUX_BENCHMARK_INTERACTION_SMOKE=1 ANYMUX_BENCHMARK_SAMPLES=5 ANYMUX_BENCHMARK_BURST_MS=2500 \
  env -u TMUX -u TMUX_PANE node test/helpers/run-native-terminal-benchmark.mjs metal
ANYMUX_BENCHMARK_SWITCH_RENDERER=1 ANYMUX_BENCHMARK_SAMPLES=5 ANYMUX_BENCHMARK_BURST_MS=2500 \
  env -u TMUX -u TMUX_PANE node test/helpers/run-native-terminal-benchmark.mjs xterm-loopback
```

基准对每条链路启动同一个签名应用和一个全新的双窗格夹具。程序向本次应用 PID 注入按键，私有 tmux 内的 raw-mode 程序转换为 ANSI 色块。用同一个单调时钟计算按键注入到 ScreenCaptureKit 捕获的可见帧。持续输出混合 ANSI、Unicode 和 DEC 2026 同步重绘，并连续调整应用窗口尺寸。判定依据包括实际颜色、末尾文本、压缩扩展、网格变化及快照计数。

`xterm-loopback` 强制保留 WebSocket 数据传输，`xterm-ipc` 校验整个测试只有一条本机 Unix 数据连接。设置 `ANYMUX_BENCHMARK_STALL_TCP=1` 会在首个输入后暂停测试服务端读取这条 WebSocket 1.3 秒，模拟本机 TCP 卡顿。统计时要同时看 500 毫秒内未捕获回显的次数和已捕获帧的延迟分位数。省略该变量即可对比正常传输。

Xcode 27.2 重新构建的签名包（可执行文件 SHA-256 前缀 `e8c9018d18cf`）通过双窗格交互验收。第二个 Metal 画布被点按后，Web 激活态和工具来源指向第二窗格，按键只到达该窗格。`⌘K` 打开命令面板时，ScreenCaptureKit 验证后方终端色块被遮挡。菜单切换验收用真实 AppKit 菜单执行 xterm WebGL → Metal → xterm WebGL，同时核对 Web 文档、工作台路由和 tmux 窗口保持，回到 xterm 后从实际缓冲读出 Metal 阶段在副窗格输入的文字。回退后 5 次按键全部上屏。SwiftTerm 表面测试覆盖输入法组合与提交、选区、OSC 8、粘贴、透明度和鼠标穿透。Web 自动化覆盖上传目标锁定和 FilePreview 来源。

### Apple M5 Pro 实测

macOS 27.2.1（26B131），Swift 6.3.3，arm64 macOS 13.5 部署目标。四条链路都使用 SHA-256 前缀 `7c845566ae62` 的签名应用，分别执行 500 次随机间隔按键和 30 秒刷屏。帧率指捕获到画面实际变化的帧。吞吐是服务端送入窗口流的 VT 字节。

| 链路 | p50 / p95 / p99（ms） | 漏回显 | 30 秒 MiB/s | 变化帧/s | 帧间隔 p95（ms） | 网格数 / 恢复快照 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Metal · 本机无压缩 | 20.06 / 29.97 / 36.54 | 0 / 500 | 0.657 | 56.2 | 32.14 | 15 / 0 |
| Metal · 私有 HTTPS Hub → Node | 19.63 / 28.85 / 37.10 | 0 / 500 | 0.652 | 50.2 | 32.99 | 15 / 0 |
| WKWebView + xterm WebGL · 本机无压缩 | 25.53 / 35.85 / 40.00 | 0 / 500 | 0.643 | 58.2 | 30.02 | 15 / 0 |
| WKWebView + xterm WebGL · HTTPS/deflate | 26.09 / 35.56 / 42.61 | 0 / 500 | 0.646 | 57.9 | 30.00 | 15 / 0 |

| 链路 | 应用主进程 CPU / 峰值 RSS | 私有 tmux CPU / 峰值 RSS | 设备 GPU 均值 |
| --- | ---: | ---: | ---: |
| Metal · 本机 | 29.6% / 165.9 MiB | 6.0% / 7.0 MiB | 58.3% |
| Metal · Hub | 32.2% / 166.9 MiB | 6.4% / 6.9 MiB | 57.3% |
| xterm WebGL · 本机 | 8.1% / 117.0 MiB | 7.5% / 7.0 MiB | 56.7% |
| xterm WebGL · HTTPS | 7.3% / 99.3 MiB | 7.2% / 8.3 MiB | 54.9% |

本机 Metal 的输入延迟 p50 比同条件 xterm 低 5.47 ms，xterm 的变化帧率高 2.0 帧/s。CPU 以单核为 100%，应用主进程数字不含 WebKit 辅助进程。GPU 是整机采样。截图确认两窗格分开绘制，主窗格显示最终 ANSI 色块与 Unicode 标记，tmux 最终捕获保留逐字节文本。两项 xterm 对照另核对了实际视口缓冲。
