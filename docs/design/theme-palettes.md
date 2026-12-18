# 配色与摄影主题方案（2026-12-18）

`master` 已替换为 **12 套**摄影主题（9 深 + 3 浅），每套主题绑定对应的高清 WebP 壁纸、构图焦点（含竖屏焦点）以及逐图标定的 `defaultSurface` 光学参数（`推荐` 预设会自动生效）。默认深色主题为 `aurora-starlight`，默认浅色主题为 `misty-ink`。

原有 10 套主题与 12 张旧壁纸完整备份于分支 `backup/legacy-themes`（提交 `093406e`）。

| 主题 | ID | 模式 | 色彩方向 | 推荐光学参数（模糊 / 遮罩 / 亮度 / 饱和度） |
| --- | --- | --- | --- | --- |
| 极光星河 | `aurora-starlight` | 深色 | 深海松青 · 极光翠强调 · 霜白文字 | `6px / 46% / 94% / 122%` |
| 流星栈桥 | `geminid-pier` | 深色 | 暗青湖墨 · 暖木琥珀 · 柔雾文字 | `6px / 50% / 88% / 118%` |
| 富士星轨 | `fuji-startrails` | 深色 | 冷青湖镜 · 霜青与远岸暖金 | `7px / 54% / 80% / 116%` |
| 星空孤松 | `starry-pine` | 深色 | 静谧深靛 · 霜月蓝 · 极简低噪 | `5px / 52% / 82% / 115%` |
| 雪峰星夜 | `alpine-night` | 深色 | 极地岩蓝灰 · 冰川银蓝 · 克制冷调 | `6px / 50% / 84% / 112%` |
| 琥珀孤松 | `amber-pine` | 深色 | 烟褐暮紫 · 暖桃琥珀 · 胶片柔暖 | `6px / 58% / 76% / 120%` |
| 城岛暮灯 | `miura-dusk` | 深色 | 礁岩炭灰 · 灯塔赤橙 · 冷暖暮色 | `6px / 50% / 88% / 122%` |
| 富士云海 | `fuji-clouds` | 深色 | 云墨青灰 · 冰青与暖云高光 | `7px / 60% / 74% / 114%` |
| 马特洪峰 | `matterhorn-night` | 深色 | 午夜钴青 · 谷底暖金 · 锐利冷峻 | `6px / 48% / 94% / 120%` |
| 云雾水墨 | `misty-ink` | 浅色 | 冷银宣纸底 · 黛青墨蓝 · 东方水墨 | `6px / 62% / 112% / 104%` |
| 粉霞孤松 | `pastel-pine` | 浅色 | 冰雾柔白底 · 晴蓝与淡霞 · 通透轻盈 | `6px / 60% / 110% / 118%` |
| 霜峰微光 | `frost-peak` | 浅色 | 晴雪冷蓝白 · 靛青雪峰 · 清冽明澈 | `6px / 62% / 112% / 116%` |

## 旧偏好迁移

已退出的主题 ID 会在加载时通过 `THEME_ALIASES` 自动映射到最接近的新主题，不再出现在选择器中：

| 旧 ID | 对应主题 |
| --- | --- |
| `deep-current`、`solarized-dark` | `aurora-starlight` |
| `forest-ink` | `geminid-pier` |
| `tokyo-night`、`tokyo-night-storm` | `starry-pine` |
| `nord` | `alpine-night` |
| `gruvbox-dark`、`rose-pine-moon` | `amber-pine` |
| `one-dark` | `miura-dusk` |
| `graphite` | `fuji-clouds` |
| `prism`、`catppuccin-mocha`、`catppuccin-mocha-pastel`、`dracula` | `matterhorn-night` |
| `oyster` | `misty-ink` |
| `solarized-light` | `pastel-pine` |
| `github-light` | `frost-peak` |

## 对比度与配置约束

- 全部 12 套主题的三级文字满足 `primary >= 7.0:1`、`secondary >= 5.5:1`、`muted >= 4.6:1`，语义强调色对核心表面 `>= 4.55:1`，强边界及工作区强调色在 ±8% 混合压力样本上分别达到 `>= 3.1:1` 与 `>= 4.6:1`，全部 15 个可见终端 ANSI 色槽对各自终端底色 `>= 4.5:1`。
- 工作台和独立终端页启用 xterm 的 `minimumContrastRatio: 4.5`，按单元格实际前景/背景兜底低对比组合。
- 外观设置将主题与背景合为单一「主题」区：壁纸模式下卡片直接展示高清摄影缩略图与 ANSI 色条，点击一键切换配色、配套壁纸与推荐光学参数；壁纸替换/上传、强调色、6 项光学微调滑块与主题 JSON 导入/导出收进默认折叠的「自定义」抽屉。
