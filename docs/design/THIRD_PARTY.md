# 设计原型的第三方资源

## Lucide 静态 SVG 子集

- 上游：[lucide-icons/lucide](https://github.com/lucide-icons/lucide)。
- 固定源提交：[`c29c276f16590cf017126671535ad8c792be64d8`](https://github.com/lucide-icons/lucide/tree/c29c276f16590cf017126671535ad8c792be64d8)，通过官方 Git `refs/heads/main` 核验后固定；不随主分支自动更新。
- 来源目录：[`icons/`](https://github.com/lucide-icons/lucide/tree/c29c276f16590cf017126671535ad8c792be64d8/icons)。仅复制下表选中的原始 SVG，无整套应用代码、包安装、外部 CDN 或运行时图标库。
- 许可：ISC；部分 Feather 派生图标附带 MIT。完整上游许可原样保存于 [vendor/lucide/LICENSE](vendor/lucide/LICENSE)，内联复用时也须随原型保留该许可。
- 本地目录：[vendor/lucide/](vendor/lucide/)。SVG 为 24 × 24 viewBox、`currentColor`、2px stroke 的上游原文件；消费处可用 CSS 统一显示尺寸。
- `panels-top-left.svg` 与 `columns-2.svg` 均已确认存在，分别提供标签/组合布局与双列布局的图形，不使用未经确认的别名。
- 下载地址模板：`https://raw.githubusercontent.com/lucide-icons/lucide/c29c276f16590cf017126671535ad8c792be64d8/icons/<name>.svg`；LICENSE 位于同一提交根目录。

以下 SHA-256 用于核验原始文件完整性：

| 文件 | SHA-256 |
| --- | --- |
| `LICENSE` | `b495047bd93a9b06913511076f504daba17d5bbeb3e0650f3bb53a4220329c57` |
| `panel-left.svg` | `029f67b9e3eeb7ddf7c7c499b174c50388725e8ea50d4ea59ed7dbaf8d61cb82` |
| `panels-top-left.svg` | `321a2a5500f2b814a2e62eb73c4b01dc65c7334fe2e6f7d77517239383e26bb1` |
| `columns-2.svg` | `bddf3348a9c82d111a060d118299c90755b1ae8411bd16ea1d5ddb83c5f98a27` |
| `refresh-cw.svg` | `2e10dd403c85a24f163d59fc6151aa21147fe9402e1305dfc8979208caee8944` |
| `folder-open.svg` | `ee57452b40e71df310214091dd9da1941a397c83197b8ff8d7ae66dd4242578b` |
| `tag.svg` | `85e11c07b29f5b67410e0f14c84799d9406320cd4575b7c8322f31910e0582cc` |
| `bell.svg` | `394889e9631fe3a9a63be9a479a95b451b708e432d895978d21d9130b5ee5dbe` |
| `ellipsis.svg` | `4f495cc72013ffdfec677f03b33a150f7b4dd741979283fd6853a09024bca112` |
| `x.svg` | `4a9cdab38fbb96162e7dace28e33f4ca0e49d8963a6162abc3d4691b7d675117` |
| `file-text.svg` | `52ca55846c202335fb870c8aa23e9345630ec10489303756d62e750f7109605c` |
| `terminal.svg` | `4f9b6488b237757d5cb615ccd07502fa99774826839e2a99017784bdb2596f1a` |
| `activity.svg` | `050fbcda05e13c2051cf857683645e19c6b180861ef4d0cc28a6f09ba1ea1666` |
| `settings-2.svg` | `06d06c191bd7eb28afaf9d40acb5c49ef69448fdeda91801d9823d7c440a4e10` |
| `chevron-right.svg` | `2758143d7b2434e4aa7307dfd34405c87909ff4052f21b5f3f40d45224b4f19b` |
| `chevron-down.svg` | `66ea878e72ed3488bb3b464c39dfdccee8d1f78e560dccea40e5e12da0e87e87` |
| `plus.svg` | `7f6af73bf1ff6c4bca3f18351c8d1bdec6749c0c2530c4de5da85d520c21df17` |
| `monitor.svg` | `d1a443233345724859de8e4fb48968ba91e885e12ddbd710701548bd91b39428` |

## 已有终端组件与字体

继续复用仓库现有资源；本轮未额外复制其源代码、字体文件或主题集合，也未升级版本。

- **xterm.js、Fit addon、WebGL addon**：现有资源位于 `plugins/terminal/client/vendor/xterm/`，各自完整许可为 `LICENSE.xterm`、`LICENSE.addon-fit`、`LICENSE.addon-webgl`（MIT）。[官方项目](https://github.com/xtermjs/xterm.js)、[官方终端选项](https://xtermjs.org/docs/api/terminal/interfaces/iterminaloptions/)。现有接入位于 `plugins/terminal/client/js/terminal.js`。
- **Maple Mono 派生本地字体**：`plugins/terminal/client/fonts/AnymuxMono-Regular.woff2`、`AnymuxMono-Bold.woff2` 是切片的源文件；`plugins/terminal/client/fonts/amm/` 下的子集由 `scripts/build-font-subsets.mjs` 生成（开发依赖 `subset-font`、`fontkit`），以 `Anymux Mono` 声明；沿用现有 `plugins/terminal/client/fonts/OFL-MapleMono.txt`。Maple Mono 上游采用 SIL OFL-1.1，[官方项目](https://github.com/subframe7536/maple-font)、[官方许可](https://github.com/subframe7536/maple-font/blob/v7/OFL.txt)。
- **主题**：继续使用 `plugins/ui/client/js/theme.js` 已有的终端主题数据；未额外引入开源主题仓库。界面新材质与终端 ANSI 语义色分别处理。

## 内置摄影壁纸（仅限私有自用仓库）

- 作者与来源：Links TV（[YouTube `@linksphotograph`](https://www.youtube.com/@linksphotograph/posts) 公开帖子原图），未附带开源、CC0 或二次分发许可。
- 许可状态：**保留所有权利（All Rights Reserved）**。版权归原作者 Links（`@linksphotograph`）所有。
- **使用边界（重要）**：以下 12 张 WebP 仅用于本私有仓库的个人自用与同步。**在未取得作者明确书面授权前，不得将本仓库重新公开，也不得向第三方或公开平台再分发这些图片**（若未来需要重新公开仓库，须先替换 `plugins/ui/client/wallpapers/` 中的壁纸并清理对应 Git 历史，或切回 `backup/legacy-themes` / 免版权图源）。
- 完整性说明：所有文件均保持原始画面比例与构图，未裁剪或去除任何水印；其中 `fuji-startrails.webp` 与 `fuji-clouds.webp` 保留了原图中的 `LINKSPHOTOGRAPH` 作者署名。

| 文件 | 源候选文件 | 分辨率 | 体积 | SHA-256 |
| --- | --- | --- | --- | --- |
| `aurora-starlight.webp` | `A1-aurora-starlight.jpg` | 2560×1707 | 188.6 KB | `c20deb6cde3ff37c9bde8b9551bdb7e0cefdc0997f0a8543f94067372e4f9d26` |
| `geminid-pier.webp` | `A3-geminid-lake-pier.jpg` | 2560×1920 | 446.0 KB | `f172fb58d1f89c8cf80326bb029739618cf05ceb56490c8eede3a59a17877903` |
| `fuji-startrails.webp` | `A6-fuji-startrails-mirror.jpg` | 2560×1709 | 579.8 KB | `836466f9f159339fde095b73cf25f74db3fc6ee0cfce2fd59e69e169998adb0f` |
| `starry-pine.webp` | `B2-starry-lone-pine.jpg` | 2560×1707 | 395.8 KB | `db36d32ea7c47b07de7f2cf152bde97abd51d3504b93d0af1dcb7a23290ac587` |
| `alpine-night.webp` | `B3-alpine-ridge-night.jpg` | 1835×1376 | 422.7 KB | `8a38e95e27c1bc05fe5551b288b9ef8495e2e4d852dd88f80b15bb6de6d7478a` |
| `amber-pine.webp` | `C3-amber-dusk-lone-pine.jpg` | 1620×1080 | 42.2 KB | `e0754a1a466a7fbd464fdd5a6f6d48a453ad5d325fc7f5324989543e21edd30d` |
| `miura-dusk.webp` | `C6-miura-lighthouse-sunset.jpg` | 2560×1708 | 395.6 KB | `630a67cd1f70c31a3801a437eda18d112c04f9abeef39dd63d5fc0f84f70de61` |
| `fuji-clouds.webp` | `D4-fuji-cloud-sea.jpg` | 2560×1097 | 353.6 KB | `8ad9e522260c1be9fa330344f0ea0ce8a4d68564ec8bc7514251c5ef6e139b73` |
| `matterhorn-night.webp` | `M1-zermatt-matterhorn-night.jpg` | 1920×2560 | 229.3 KB | `66c48a6e42d78b33edea5d35391ae01b224e8cf38b62741959ef4e8b845c390b` |
| `misty-ink.webp` | `D1-misty-ink-mountains.jpg` | 2560×1440 | 339.9 KB | `fb56136f5c5d573d939ff2ee05f8fa162bf70dc9d65c1e7edb681116215eb6c0` |
| `pastel-pine.webp` | `L1-pastel-snow-pine.jpg` | 1922×1280 | 71.7 KB | `db23210d7703f5e1003b6f159de46f29bfd288aeb031764ccf114a966e10143d` |
| `frost-peak.webp` | `L3-frost-peak-glow.jpg` | 2048×2048 | 953.8 KB | `f58e4f36901d0cf3734e876b0bf9ca41195ec43e8ebcd652859c1351344f6973` |
