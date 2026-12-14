# 左侧边栏、顶栏与工作视图卡片重设计规范

**决策基线**：方案 A（精简两级树 + 按需跨窗口动态区 + 有状态 54px 收起雷达）+ 内收式 3D 翼卡（`right/left center` 轴心、`rotateY(±8deg)`）+ 4 级渐进折叠面包屑 + 双轴统一动效体系。

---

## 一、三层空间职责划分

| 空间层级 | 承载区域 | 职责 | 约束 |
|---|---|---|---|
| **L1 跨会话 / 跨窗口** | 左侧边栏（展开态 / 54px 收起态）+ 顶栏 4 级面包屑 | 跨窗口异常/活跃全局态势感知、会话与窗口管理、机器/会话/窗口/窗格 4 级切换与渐进折叠 | 侧边栏彻底移除窗口内嵌的窗格列表（`tree-agent-list`），不再与工作视图重复渲染同一批窗格 |
| **L2 当前窗口多窗格** | 主舞台 Stage View（平铺 / 驾驶舱 / 纵深卡 / 卷轴 / 画布） | 当前窗口窗格、窗格组、子 Agent 的语义状态摘要、差异元信息、分窗/编组与增删 | 禁止重复印制同窗一致目录名或已由品牌图标表达的 CLI 命令名（如 `agy`）；禁止静态标语、提示词与填充标签 |
| **L3 单窗格现场** | 主终端 + 右侧 Dock | 完整终端交互与文件/Git/文档/网页分窗 | 与原生 macOS Swift / Metal 遮挡与标题栏拖拽契约完全兼容 |

---

## 二、后端信号与摘要抽取管线

1. **事件与状态透传**
   - `lib/agent-events.js`：持久化并序列化 `reason`、`progress`（0–100 有限数值）、`blockKind`、`interactivePrompt`。
   - `lib/agent-status.js`：`detectAgentFromScreen` 在已有屏尾检测中提取归一化 `contextPct`（0–100 已用占比）与模型标识；`fusePaneAgentStatus` 透传 `toolName`、`interactivePrompt`、`reason`、`progress`、`blockKind`、`contextPct`、`interrupted`、`cwd`。
   - `lib/monitor.js`：`pickSemanticMap` 纳入 `lastMessage`、`toolName`、`reason`、`progress`、`contextPct`、`interactivePrompt`，确保语义内容变化时稳定广播。
2. **折行合并与 TUI 噪声过滤**
   - `lib/terminal/control-pool.js`：`capture-pane` 增加 `-J` 合并 tmux 软折行。
   - `lib/terminal/pane-summary.js` 与 `plugins/workbench/client/stage-card-model.js`：前端结合 xterm `line.isWrapped` 合并折行，统一过滤 Antigravity（`ctx ██▓···`、`· Orchestrator ·`、`5h XX%`、`esc to cancel`、`Press up to edit`、`queued messages`）、Codex（`% context left`、`tab to queue`）、Claude（`accept edits on`、`plan mode on`、`auto-compact`、`❯ Try`）底部噪声。
3. **实时前端信号联动**
   - `plugins/git/client/js/git-block.js`：暴露只读 `Blocks._paneGit.get(paneId)` 并在分支/脏状态更新时派发 `pane-git-updated`。
   - `plugins/workbench/client/seam-window-session.js`：向 `buildPaneCardModel` 传入 `gitInfo`、`ports`、`teamWorker` 与同窗 `windowContext`（`sharedCwd` / `sharedBranch`）。

---

## 三、左侧边栏（方案 A）与顶栏 4 级面包屑

1. **按需跨窗口动态区（`.sb-live-collapse` / `.sb-live-strip`）**
   - 仅聚合**非当前窗口**内处于 `permission`（待确认）、`failed`、`working` 或未读 `done` 的 Agent。
   - 复用 3s 稳定排序防抖与悬停冻结，全部空闲时通过 `grid-template-rows: 0fr` 自动折叠为 0px。
   - 点击条目直达目标窗口与窗格，并触发 520ms `seam-locate-rim` 聚焦脉冲。
2. **精简两级树 + 柔和激活态 + Worktree 补齐**
   - 会话展开/收起采用 SVG 旋转箭头（`160ms`）。
   - 窗口行保留品牌图标、状态指示与窗口级紧凑计数胶囊（`.sb-win-pill`，全空闲不渲染）；激活窗口改用柔和强调色底晕 + 左侧 2.5px `.sb-active-bar`，保留品牌图标与状态灯色。
   - Worktree 分组（`⎇`）对齐窗口实体属性、状态指示与右键操作菜单；`<aside id="ms-sidebar">` 对齐标题栏变更忽略子树。
3. **54px 收起态迷你雷达（`.rail-radar` / `#ms-rail-radar-popover`）**
   - 54px 窄条中部展示优先窗口锚点（当前窗口 + 非当前待批/失败/运行/未读窗口），悬停浮出独立预览卡（纳入 SVG/Metal 遮挡列表与标题栏覆盖检测）。
4. **顶栏 4 级面包屑与渐进折叠**
   - 第 4 级 `#ms-page-title` 升级为可展开 `pane-switcher` 触发器（弹出 `#ms-server-popover` 展示同窗窗格状态、语义摘要与 `+ 新建窗格`）。
   - CSS 联动渐进折叠：侧栏展开且第 4 级存在时，`.crumb-session` 在视觉上自动收折为可点击的 `⋯`（保留无障碍文本与完整 Tooltip）；侧栏收起时自动恢复完整 4 级显示。

---

## 四、工作视图卡片视觉与语义规范

1. **内收式 3D 翼卡（驾驶舱）**
   - 右翼以 `transform-origin: right center` 内收 `rotateY(-8deg)`，悬停回正至 `rotateY(-1deg) translateX(-2px)`；左翼对称镜像为 `left center` / `rotateY(+8deg)`；贴边抽屉内恢复纯平面 `transform: none`。外缘贴合 `Z=0`，彻底消除顶边/右边裁切。
2. **内缩药丸状态竖条 + 三阶亮度梯度 + 液态毛玻璃兼容**
   - 所有 5 种工作视图（平铺 / 驾驶舱 / 纵深卡 / 卷轴 / 画布）统一通过 `[data-status]` 与 `::before` 渲染 `2.5px` 内缩状态竖条（`left: 4px; top/bottom: 10px; border-radius: 999px; z-index: 3`，位于毛玻璃高光描边 `z-index: 4` 之下）及 3–5% 微底晕，确保浅色主题与液态毛玻璃下不被洗白；纵深卡背卡摘要保持清晰可读。
   - **三阶亮度梯度**：L1 标题（12.5px / 600 全亮，`#N` 序号 44% 降权）→ L2 语义正文（11.5px / 1.48，按状态着色且带工具动词高亮）→ L3 差异元信息（10.5px / 46% / `tabular-nums`，左放差异分支/脏改数/子代理，右放高上下文预警芯片 `ctx ≥70%` / `≥85%` 与相对耗时）。无有效摘要的空闲卡自动折叠为单行紧凑卡。

---

## 五、双轴统一动效系统（110–270ms · 纯 GPU · 支持减少动态偏好）

- **L1 跨窗口纵向切换**：根据目标窗口在侧边栏中的上下位置执行纵向轻推过渡（`±16px`、`scale(0.985)`、`180–220ms`，Native Metal 下跳过 DOM 位移），同步滑动 `.sb-active-bar`（`180ms`）。
- **L2 同窗横向 FLIP**：`playFlip` 读取元素真实 `transformOrigin` 以对齐内收 3D 翼卡结束帧，收紧原生 Metal 过渡至 `250–270ms`；翼卡列表因状态升权或增删重排时执行 Y 轴 FLIP 滑动（尊重悬停冻结）。
- **Chrome 与微反馈**：弹层（`#ms-server-popover`、`#lp-view-popover`、`#ms-sidebar-context-menu`、`.rail-radar-popover`）采用 `140ms` 轻落入动画（保持同步关闭契约）；面包屑变更段播放 `160ms` 微滚入；严禁对 `--ms-sidebar-effective-width` 添加过渡动画，仅对内部面板内容切换做 `140ms` 淡滑过渡。
