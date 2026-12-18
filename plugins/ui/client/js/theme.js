/* global */

// === Theme, Wallpaper, Glass & Typography Manager ===

var Theme = (function () {
  var LEGACY_STORAGE_KEY = 'tmux_theme';
  var V2_APPEARANCE_KEY = 'anymux_appearance_v2';
  var V3_APPEARANCE_KEY = 'anymux_appearance_v3';
  var APPEARANCE_KEY = 'anymux_appearance_v4';
  var LEGACY_TRANSPARENCY_KEY = 'tmux_native_transparency';
  var LEGACY_GLASS_KEY = 'tmux_native_glass_intensity';
  var DEFAULT_THEME = 'aurora-starlight';
  var DEFAULT_LIGHT_THEME = 'misty-ink';
  var MAX_CUSTOM_THEMES = 20;

  // Retired choices (preserved on backup/legacy-themes) migrate once on load.
  var THEME_ALIASES = {
    'tokyo-night': 'starry-pine',
    'tokyo-night-storm': 'starry-pine',
    'nord': 'alpine-night',
    'deep-current': 'aurora-starlight',
    'solarized-dark': 'aurora-starlight',
    'forest-ink': 'geminid-pier',
    'gruvbox-dark': 'amber-pine',
    'prism': 'matterhorn-night',
    'catppuccin-mocha': 'matterhorn-night',
    'catppuccin-mocha-pastel': 'matterhorn-night',
    'rose-pine-moon': 'amber-pine',
    'dracula': 'matterhorn-night',
    'graphite': 'fuji-clouds',
    'one-dark': 'miura-dusk',
    'oyster': 'misty-ink',
    'solarized-light': 'pastel-pine',
    'github-light': 'frost-peak',
  };

  var BUILT_IN_WALLPAPERS = [
    {
      id: 'aurora-starlight',
      name: '极光坠落星河',
      description: '深青极光垂幕与雪坡孤行者',
      url: '/wallpapers/aurora-starlight.webp',
      scheme: 'dark',
      themes: ['aurora-starlight'],
      kind: 'webp',
      position: '50% 42%',
      portraitPosition: '50% 50%',
      previewBg: 'radial-gradient(circle at 38% 24%, rgba(60,216,178,0.42), transparent 54%), linear-gradient(155deg, #05181c, #0c353d)',
    },
    {
      id: 'geminid-pier',
      name: '双子座流星雨 · 湖畔栈桥',
      description: '暗青夜湖、木舟栈桥与流星',
      url: '/wallpapers/geminid-pier.webp',
      scheme: 'dark',
      themes: ['geminid-pier'],
      kind: 'webp',
      position: '50% 48%',
      portraitPosition: '50% 50%',
      previewBg: 'radial-gradient(circle at 72% 38%, rgba(232,168,114,0.34), transparent 50%), linear-gradient(155deg, #101718, #243c44)',
    },
    {
      id: 'fuji-startrails',
      name: '富士山星轨倒影',
      description: '冷青星轨、富士山镜面与岸灯',
      url: '/wallpapers/fuji-startrails.webp',
      scheme: 'dark',
      themes: ['fuji-startrails'],
      kind: 'webp',
      position: '50% 50%',
      previewBg: 'radial-gradient(circle at 80% 52%, rgba(232,193,106,0.28), transparent 46%), linear-gradient(155deg, #161d21, #354c54)',
    },
    {
      id: 'starry-pine',
      name: '星空孤松',
      description: '冰灰蓝夜空与雪原极简孤松',
      url: '/wallpapers/starry-pine.webp',
      scheme: 'dark',
      themes: ['starry-pine'],
      kind: 'webp',
      position: '50% 60%',
      portraitPosition: '50% 52%',
      previewBg: 'radial-gradient(circle at 60% 62%, rgba(143,180,224,0.34), transparent 52%), linear-gradient(160deg, #101926, #283a54)',
    },
    {
      id: 'alpine-night',
      name: '雪峰星夜',
      description: '岩蓝灰星空与静谧雪山脊',
      url: '/wallpapers/alpine-night.webp',
      scheme: 'dark',
      themes: ['alpine-night'],
      kind: 'webp',
      position: '50% 54%',
      portraitPosition: '50% 50%',
      previewBg: 'radial-gradient(circle at 52% 48%, rgba(146,182,207,0.32), transparent 54%), linear-gradient(155deg, #151e29, #314357)',
    },
    {
      id: 'amber-pine',
      name: '琥珀霞光孤松',
      description: '长曝光紫褐流云与暖金日出',
      url: '/wallpapers/amber-pine.webp',
      scheme: 'dark',
      themes: ['amber-pine'],
      kind: 'webp',
      position: '50% 58%',
      portraitPosition: '50% 52%',
      previewBg: 'radial-gradient(circle at 72% 48%, rgba(229,171,141,0.44), transparent 52%), linear-gradient(155deg, #211c21, #574548)',
    },
    {
      id: 'miura-dusk',
      name: '三浦海岸 · 灯塔日落',
      description: '冷蓝海云、礁石与暖橙灯塔',
      url: '/wallpapers/miura-dusk.webp',
      scheme: 'dark',
      themes: ['miura-dusk'],
      kind: 'webp',
      position: '50% 46%',
      portraitPosition: '50% 50%',
      previewBg: 'radial-gradient(circle at 38% 36%, rgba(236,146,98,0.38), transparent 46%), linear-gradient(155deg, #16171a, #363e47)',
    },
    {
      id: 'fuji-clouds',
      name: '富士山云海',
      description: '21:9 电影画幅青灰云海与富士山',
      url: '/wallpapers/fuji-clouds.webp',
      scheme: 'dark',
      themes: ['fuji-clouds'],
      kind: 'webp',
      position: '50% 50%',
      previewBg: 'radial-gradient(circle at 65% 42%, rgba(212,193,174,0.34), transparent 50%), linear-gradient(155deg, #1b1d20, #465b68)',
    },
    {
      id: 'matterhorn-night',
      name: 'Zermatt 马特洪峰夜景',
      description: '冷蓝雪峰尖顶与谷底暖金灯火',
      url: '/wallpapers/matterhorn-night.webp',
      scheme: 'dark',
      themes: ['matterhorn-night'],
      kind: 'webp',
      position: '50% 24%',
      portraitPosition: '50% 50%',
      previewBg: 'radial-gradient(circle at 50% 24%, rgba(110,176,214,0.38), transparent 52%), linear-gradient(160deg, #0b131b, #1d405c)',
    },
    {
      id: 'misty-ink',
      name: '雨后云雾深山',
      description: '低饱和银灰云雾与远山松影',
      url: '/wallpapers/misty-ink.webp',
      scheme: 'light',
      themes: ['misty-ink'],
      kind: 'webp',
      position: '50% 50%',
      previewBg: 'radial-gradient(circle at 30% 24%, rgba(255,255,255,0.65), transparent 54%), linear-gradient(155deg, #eef1f4, #bcc3cf)',
    },
    {
      id: 'pastel-pine',
      name: '粉蓝暮云雪原孤松',
      description: '冰蓝雪地、淡粉紫暮云与孤松',
      url: '/wallpapers/pastel-pine.webp',
      scheme: 'light',
      themes: ['pastel-pine'],
      kind: 'webp',
      position: '50% 58%',
      portraitPosition: '50% 52%',
      previewBg: 'radial-gradient(circle at 74% 34%, rgba(214,178,188,0.42), transparent 52%), linear-gradient(155deg, #f3f5f8, #c4d5e2)',
    },
    {
      id: 'frost-peak',
      name: '冷蓝雪峰微光',
      description: '冰蓝微光天幕与洁白雪峰',
      url: '/wallpapers/frost-peak.webp',
      scheme: 'light',
      themes: ['frost-peak'],
      kind: 'webp',
      position: '50% 82%',
      portraitPosition: '50% 55%',
      previewBg: 'radial-gradient(circle at 50% 20%, rgba(116,135,173,0.34), transparent 54%), linear-gradient(160deg, #f2f5fa, #cad5e8)',
    },
  ];

  var WEB_PRESETS = {
    'matched': {
      id: 'matched',
      name: '推荐',
      description: '按当前主题与壁纸自动匹配光学参数',
      auto: true,
    },
    'clear': {
      id: 'clear',
      name: '清晰',
      description: '无模糊直显壁纸与轻度遮罩',
      blurRadius: 0,
      saturation: 115,
      brightness: 102,
      noiseOpacity: 0,
      sidebarTint: 20,
      terminalTint: 44,
    },
    'mist': {
      id: 'mist',
      name: '柔雾',
      description: '轻度柔化与通透磨砂',
      blurRadius: 14,
      saturation: 148,
      brightness: 103,
      noiseOpacity: 2,
      sidebarTint: 18,
      terminalTint: 52,
    },
    'frosted': {
      id: 'frosted',
      name: '深邃',
      description: '均衡模糊与细腻胶片质感',
      blurRadius: 24,
      saturation: 165,
      brightness: 102,
      noiseOpacity: 3,
      sidebarTint: 16,
      terminalTint: 50,
    },
  };

  var ACCENT_SWATCHES = [
    '#4edcb7', '#e8a872', '#7ec4ce', '#8fb8ea', '#94bdd9',
    '#ebb08c', '#f09c6c', '#74b6de', '#31587d',
  ];

  var BUILT_IN_THEMES = {
    'aurora-starlight': {
      name: '极光星河', description: '深海松青 · 极光翠强调 · 霜白文字',
      defaultWallpaper: 'aurora-starlight',
      defaultSurface: { wallpaperBrightness: 94, blurRadius: 6, saturation: 122, brightness: 100, noiseOpacity: 1, sidebarTint: 22, terminalTint: 46 },
      ui: {
        '--bg-primary': '#07191d', '--bg-deep': '#051215', '--bg-card': '#0e262b',
        '--bg-hover': '#15363d', '--border': '#749699', '--border-subtle': '#1f4247',
        '--text-primary': '#e4f4f1', '--text-secondary': '#b2d1cc', '--text-muted': '#87b0aa',
        '--accent-blue': '#6ec2e8', '--accent-green': '#5ce0b2', '--accent-red': '#f2929c',
        '--accent-yellow': '#e8cf86', '--accent-purple': '#b6a6f0', '--accent-orange': '#f0a978',
        '--accent-cyan': '#5cd4dc',
      },
      workspace: { '--workspace-accent': '#4edcb7' },
      terminal: {
        background: '#07191d', foreground: '#e4f4f1', cursor: '#5ce0b2', cursorAccent: '#07191d',
        selectionBackground: '#1b4b52', black: '#051215', red: '#f2929c', green: '#5ce0b2',
        yellow: '#e8cf86', blue: '#6ec2e8', magenta: '#b6a6f0', cyan: '#5cd4dc', white: '#cde4e0',
        brightBlack: '#62888d', brightRed: '#ffadb6', brightGreen: '#80f0c8', brightYellow: '#f5e0a2',
        brightBlue: '#8ed4f5', brightMagenta: '#ccc0ff', brightCyan: '#84e6ed', brightWhite: '#f2fcfa',
      },
    },
    'geminid-pier': {
      name: '流星栈桥', description: '暗青湖墨 · 暖木琥珀 · 柔雾文字',
      defaultWallpaper: 'geminid-pier',
      defaultSurface: { wallpaperBrightness: 88, blurRadius: 6, saturation: 118, brightness: 100, noiseOpacity: 2, sidebarTint: 24, terminalTint: 50 },
      ui: {
        '--bg-primary': '#11191a', '--bg-deep': '#0b1112', '--bg-card': '#1a2628',
        '--bg-hover': '#243437', '--border': '#839394', '--border-subtle': '#2c3f41',
        '--text-primary': '#e8efec', '--text-secondary': '#bccbc6', '--text-muted': '#93a8a2',
        '--accent-blue': '#84b7d1', '--accent-green': '#93cc9f', '--accent-red': '#ea948c',
        '--accent-yellow': '#e8c47e', '--accent-purple': '#bca8dc', '--accent-orange': '#e8a872',
        '--accent-cyan': '#7bc2c7',
      },
      workspace: { '--workspace-accent': '#e8a872' },
      terminal: {
        background: '#11191a', foreground: '#e8efec', cursor: '#e8a872', cursorAccent: '#11191a',
        selectionBackground: '#364642', black: '#0b1112', red: '#ea948c', green: '#93cc9f',
        yellow: '#e8c47e', blue: '#84b7d1', magenta: '#bca8dc', cyan: '#7bc2c7', white: '#d1ded9',
        brightBlack: '#728686', brightRed: '#f8afa8', brightGreen: '#aedeb8', brightYellow: '#f4d89e',
        brightBlue: '#a0cde4', brightMagenta: '#d2c2ed', brightCyan: '#9ad8dc', brightWhite: '#f4faf7',
      },
    },
    'fuji-startrails': {
      name: '富士星轨', description: '冷青湖镜 · 霜青与远岸暖金',
      defaultWallpaper: 'fuji-startrails',
      defaultSurface: { wallpaperBrightness: 80, blurRadius: 7, saturation: 116, brightness: 100, noiseOpacity: 2, sidebarTint: 26, terminalTint: 54 },
      ui: {
        '--bg-primary': '#141b1e', '--bg-deep': '#0e1316', '--bg-card': '#1e292e',
        '--bg-hover': '#28363c', '--border': '#87969a', '--border-subtle': '#304147',
        '--text-primary': '#e5eef0', '--text-secondary': '#b9cbcf', '--text-muted': '#92a7ac',
        '--accent-blue': '#86bdd4', '--accent-green': '#94cba8', '--accent-red': '#e99698',
        '--accent-yellow': '#e8c87a', '--accent-purple': '#b8abde', '--accent-orange': '#e9a977',
        '--accent-cyan': '#7ec4ce',
      },
      workspace: { '--workspace-accent': '#7ec4ce' },
      terminal: {
        background: '#141b1e', foreground: '#e5eef0', cursor: '#e8c87a', cursorAccent: '#141b1e',
        selectionBackground: '#2e4850', black: '#0e1316', red: '#e99698', green: '#94cba8',
        yellow: '#e8c87a', blue: '#86bdd4', magenta: '#b8abde', cyan: '#7ec4ce', white: '#cedee1',
        brightBlack: '#74878d', brightRed: '#f7b0b2', brightGreen: '#afdec0', brightYellow: '#f4da9b',
        brightBlue: '#a3d2e6', brightMagenta: '#cfc4ee', brightCyan: '#9cd9e2', brightWhite: '#f2f8fa',
      },
    },
    'starry-pine': {
      name: '星空孤松', description: '静谧深靛 · 霜月蓝 · 极简低噪',
      defaultWallpaper: 'starry-pine',
      defaultSurface: { wallpaperBrightness: 82, blurRadius: 5, saturation: 115, brightness: 100, noiseOpacity: 1, sidebarTint: 24, terminalTint: 52 },
      ui: {
        '--bg-primary': '#121a26', '--bg-deep': '#0c121b', '--bg-card': '#1b2638',
        '--bg-hover': '#243249', '--border': '#8391a5', '--border-subtle': '#2c3c54',
        '--text-primary': '#e6edf7', '--text-secondary': '#b9c7dc', '--text-muted': '#92a4bf',
        '--accent-blue': '#8fb8ea', '--accent-green': '#96cca6', '--accent-red': '#ed94a2',
        '--accent-yellow': '#e8ca86', '--accent-purple': '#bdaaf0', '--accent-orange': '#eda87a',
        '--accent-cyan': '#82cadc',
      },
      workspace: { '--workspace-accent': '#8fb8ea' },
      terminal: {
        background: '#121a26', foreground: '#e6edf7', cursor: '#a9cbf2', cursorAccent: '#121a26',
        selectionBackground: '#2a3f5e', black: '#0c121b', red: '#ed94a2', green: '#96cca6',
        yellow: '#e8ca86', blue: '#8fb8ea', magenta: '#bdaaf0', cyan: '#82cadc', white: '#ced9ea',
        brightBlack: '#74859d', brightRed: '#fab0bc', brightGreen: '#b2dfc0', brightYellow: '#f4dca5',
        brightBlue: '#accdf5', brightMagenta: '#d4c5fa', brightCyan: '#a0ddeb', brightWhite: '#f3f7fc',
      },
    },
    'alpine-night': {
      name: '雪峰星夜', description: '极地岩蓝灰 · 冰川银蓝 · 克制冷调',
      defaultWallpaper: 'alpine-night',
      defaultSurface: { wallpaperBrightness: 84, blurRadius: 6, saturation: 112, brightness: 100, noiseOpacity: 1, sidebarTint: 24, terminalTint: 50 },
      ui: {
        '--bg-primary': '#161f29', '--bg-deep': '#0f161e', '--bg-card': '#202c3a',
        '--bg-hover': '#2a394b', '--border': '#8d99a7', '--border-subtle': '#324355',
        '--text-primary': '#e8eef3', '--text-secondary': '#bcc8d4', '--text-muted': '#96a6b6',
        '--accent-blue': '#94bdd9', '--accent-green': '#9cc8a8', '--accent-red': '#e699a0',
        '--accent-yellow': '#e5ca8e', '--accent-purple': '#c0b0d8', '--accent-orange': '#e5ab84',
        '--accent-cyan': '#8ec6cf',
      },
      workspace: { '--workspace-accent': '#95bed9' },
      terminal: {
        background: '#161f29', foreground: '#e8eef3', cursor: '#94bdd9', cursorAccent: '#161f29',
        selectionBackground: '#32465c', black: '#0f161e', red: '#e699a0', green: '#9cc8a8',
        yellow: '#e5ca8e', blue: '#94bdd9', magenta: '#c0b0d8', cyan: '#8ec6cf', white: '#d1dbe4',
        brightBlack: '#79899a', brightRed: '#f4b2b8', brightGreen: '#b5dbc0', brightYellow: '#f2dcab',
        brightBlue: '#b0d2e8', brightMagenta: '#d6c8eb', brightCyan: '#a9dae2', brightWhite: '#f4f8fb',
      },
    },
    'amber-pine': {
      name: '琥珀孤松', description: '烟褐暮紫 · 暖桃琥珀 · 胶片柔暖',
      defaultWallpaper: 'amber-pine',
      defaultSurface: { wallpaperBrightness: 76, blurRadius: 6, saturation: 120, brightness: 100, noiseOpacity: 2, sidebarTint: 28, terminalTint: 58 },
      ui: {
        '--bg-primary': '#1c181b', '--bg-deep': '#141013', '--bg-card': '#292226',
        '--bg-hover': '#362d32', '--border': '#978c91', '--border-subtle': '#3f3439',
        '--text-primary': '#f2e9e4', '--text-secondary': '#d0bfb7', '--text-muted': '#ac9991',
        '--accent-blue': '#9cb9d6', '--accent-green': '#a8c99a', '--accent-red': '#ee9b96',
        '--accent-yellow': '#ecc88a', '--accent-purple': '#cfaed8', '--accent-orange': '#ebb08c',
        '--accent-cyan': '#92c5c2',
      },
      workspace: { '--workspace-accent': '#ebb08c' },
      terminal: {
        background: '#1c181b', foreground: '#f2e9e4', cursor: '#f0c1a3', cursorAccent: '#1c181b',
        selectionBackground: '#4c3b3d', black: '#141013', red: '#ee9b96', green: '#a8c99a',
        yellow: '#ecc88a', blue: '#9cb9d6', magenta: '#cfaed8', cyan: '#92c5c2', white: '#dfd1ca',
        brightBlack: '#8e8085', brightRed: '#fab5b0', brightGreen: '#c0dcb4', brightYellow: '#f6dba8',
        brightBlue: '#b6cee6', brightMagenta: '#e2c7ea', brightCyan: '#acd9d6', brightWhite: '#fbf4f0',
      },
    },
    'miura-dusk': {
      name: '城岛暮灯', description: '礁岩炭灰 · 灯塔赤橙 · 冷暖暮色',
      defaultWallpaper: 'miura-dusk',
      defaultSurface: { wallpaperBrightness: 88, blurRadius: 6, saturation: 122, brightness: 100, noiseOpacity: 2, sidebarTint: 24, terminalTint: 50 },
      ui: {
        '--bg-primary': '#161719', '--bg-deep': '#0f1012', '--bg-card': '#222428',
        '--bg-hover': '#2e3137', '--border': '#8e8f91', '--border-subtle': '#36383e',
        '--text-primary': '#eceae7', '--text-secondary': '#c6c3be', '--text-muted': '#a09d97',
        '--accent-blue': '#8eb8d9', '--accent-green': '#9dc79c', '--accent-red': '#ee9286',
        '--accent-yellow': '#ebc47c', '--accent-purple': '#c2aad8', '--accent-orange': '#f09c6c',
        '--accent-cyan': '#84c3c8',
      },
      workspace: { '--workspace-accent': '#f09c6c' },
      terminal: {
        background: '#161719', foreground: '#eceae7', cursor: '#f09c6c', cursorAccent: '#161719',
        selectionBackground: '#473934', black: '#0f1012', red: '#ee9286', green: '#9dc79c',
        yellow: '#ebc47c', blue: '#8eb8d9', magenta: '#c2aad8', cyan: '#84c3c8', white: '#d8d5d0',
        brightBlack: '#818286', brightRed: '#faada2', brightGreen: '#b6dbb5', brightYellow: '#f6d89c',
        brightBlue: '#a9cee9', brightMagenta: '#d7c3ea', brightCyan: '#9fd8dd', brightWhite: '#f7f5f2',
      },
    },
    'fuji-clouds': {
      name: '富士云海', description: '云墨青灰 · 冰青与暖云高光',
      defaultWallpaper: 'fuji-clouds',
      defaultSurface: { wallpaperBrightness: 74, blurRadius: 7, saturation: 114, brightness: 100, noiseOpacity: 2, sidebarTint: 30, terminalTint: 60 },
      ui: {
        '--bg-primary': '#181b1e', '--bg-deep': '#111316', '--bg-card': '#23282d',
        '--bg-hover': '#2f363d', '--border': '#90969b', '--border-subtle': '#384047',
        '--text-primary': '#eceef0', '--text-secondary': '#c4c9cf', '--text-muted': '#9ea5ad',
        '--accent-blue': '#88bdd1', '--accent-green': '#9dc7a4', '--accent-red': '#ea9692',
        '--accent-yellow': '#e8ca8a', '--accent-purple': '#c0b0d8', '--accent-orange': '#e6aa82',
        '--accent-cyan': '#82c5ce',
      },
      workspace: { '--workspace-accent': '#88bdd1' },
      terminal: {
        background: '#181b1e', foreground: '#eceef0', cursor: '#e8ca8a', cursorAccent: '#181b1e',
        selectionBackground: '#32444d', black: '#111316', red: '#ea9692', green: '#9dc7a4',
        yellow: '#e8ca8a', blue: '#88bdd1', magenta: '#c0b0d8', cyan: '#82c5ce', white: '#d6dbe0',
        brightBlack: '#7f868d', brightRed: '#f7b0ac', brightGreen: '#b6dbbc', brightYellow: '#f4dca8',
        brightBlue: '#a5d2e3', brightMagenta: '#d5c7eb', brightCyan: '#9fd9e1', brightWhite: '#f6f8fa',
      },
    },
    'matterhorn-night': {
      name: '马特洪峰', description: '午夜钴青 · 谷底暖金 · 锐利冷峻',
      defaultWallpaper: 'matterhorn-night',
      defaultSurface: { wallpaperBrightness: 94, blurRadius: 6, saturation: 120, brightness: 100, noiseOpacity: 1, sidebarTint: 22, terminalTint: 48 },
      ui: {
        '--bg-primary': '#0c141d', '--bg-deep': '#070d14', '--bg-card': '#14212f',
        '--bg-hover': '#1d2f42', '--border': '#7c8fa1', '--border-subtle': '#24384c',
        '--text-primary': '#e5eef6', '--text-secondary': '#b6c8d9', '--text-muted': '#8da5bc',
        '--accent-blue': '#74b6de', '--accent-green': '#8bcba5', '--accent-red': '#ee929d',
        '--accent-yellow': '#ecc374', '--accent-purple': '#b9a6ea', '--accent-orange': '#eda46c',
        '--accent-cyan': '#74c7d8',
      },
      workspace: { '--workspace-accent': '#74b6de' },
      terminal: {
        background: '#0c141d', foreground: '#e5eef6', cursor: '#ecc374', cursorAccent: '#0c141d',
        selectionBackground: '#213f59', black: '#070d14', red: '#ee929d', green: '#8bcba5',
        yellow: '#ecc374', blue: '#74b6de', magenta: '#b9a6ea', cyan: '#74c7d8', white: '#cbd9e6',
        brightBlack: '#698298', brightRed: '#faaeb8', brightGreen: '#a8dfc0', brightYellow: '#f6d696',
        brightBlue: '#94cbed', brightMagenta: '#d0c1f7', brightCyan: '#94dce9', brightWhite: '#f2f7fc',
      },
    },
    'misty-ink': {
      name: '云雾水墨', description: '冷银宣纸底 · 黛青墨蓝 · 东方水墨',
      defaultWallpaper: 'misty-ink',
      defaultSurface: { wallpaperBrightness: 112, blurRadius: 6, saturation: 104, brightness: 100, noiseOpacity: 1, sidebarTint: 34, terminalTint: 62 },
      ui: {
        '--bg-primary': '#f1f3f6', '--bg-deep': '#e4e8ed', '--bg-card': '#f8f9fb',
        '--bg-hover': '#d9dfe7', '--border': '#686f7a', '--border-subtle': '#c8cfd8',
        '--text-primary': '#1f252d', '--text-secondary': '#434c57', '--text-muted': '#58626f',
        '--accent-blue': '#31587d', '--accent-green': '#2f6145', '--accent-red': '#9e353d',
        '--accent-yellow': '#6f5014', '--accent-purple': '#654c82', '--accent-orange': '#9d4a1b',
        '--accent-cyan': '#22616a',
      },
      workspace: { '--workspace-accent': '#31587d' },
      terminal: {
        background: '#f1f3f6', foreground: '#1f252d', cursor: '#31587d', cursorAccent: '#f1f3f6',
        selectionBackground: '#c3cfdd', black: '#1f252d', red: '#9e353d', green: '#2f6145',
        yellow: '#6f5014', blue: '#31587d', magenta: '#654c82', cyan: '#22616a', white: '#5c6673',
        brightBlack: '#525c69', brightRed: '#b03d45', brightGreen: '#366e4e', brightYellow: '#7f5c18',
        brightBlue: '#3a668f', brightMagenta: '#745894', brightCyan: '#286e78', brightWhite: '#454e5a',
      },
    },
    'pastel-pine': {
      name: '粉霞孤松', description: '冰雾柔白底 · 晴蓝与淡霞 · 通透轻盈',
      defaultWallpaper: 'pastel-pine',
      defaultSurface: { wallpaperBrightness: 110, blurRadius: 6, saturation: 118, brightness: 100, noiseOpacity: 1, sidebarTint: 30, terminalTint: 60 },
      ui: {
        '--bg-primary': '#f3f5f8', '--bg-deep': '#e6ebf1', '--bg-card': '#fafbfd',
        '--bg-hover': '#dce3ec', '--border': '#67717d', '--border-subtle': '#c9d2dd',
        '--text-primary': '#1e2730', '--text-secondary': '#414e5c', '--text-muted': '#566473',
        '--accent-blue': '#2d5f7d', '--accent-green': '#2d634a', '--accent-red': '#9c394d',
        '--accent-yellow': '#715116', '--accent-purple': '#6b4b7e', '--accent-orange': '#9d4c24',
        '--accent-cyan': '#21636d',
      },
      workspace: { '--workspace-accent': '#2c5c79' },
      terminal: {
        background: '#f3f5f8', foreground: '#1e2730', cursor: '#8e445a', cursorAccent: '#f3f5f8',
        selectionBackground: '#c8d5e4', black: '#1e2730', red: '#9c394d', green: '#2d634a',
        yellow: '#715116', blue: '#2d5f7d', magenta: '#6b4b7e', cyan: '#21636d', white: '#5a6877',
        brightBlack: '#505d6c', brightRed: '#ae4258', brightGreen: '#347054', brightYellow: '#805c1b',
        brightBlue: '#356d8f', brightMagenta: '#7a568f', brightCyan: '#27707b', brightWhite: '#43505e',
      },
    },
    'frost-peak': {
      name: '霜峰微光', description: '晴雪冷蓝白 · 靛青雪峰 · 清冽明澈',
      defaultWallpaper: 'frost-peak',
      defaultSurface: { wallpaperBrightness: 112, blurRadius: 6, saturation: 116, brightness: 100, noiseOpacity: 1, sidebarTint: 32, terminalTint: 62 },
      ui: {
        '--bg-primary': '#f2f5fa', '--bg-deep': '#e4eaf4', '--bg-card': '#f9fbfe',
        '--bg-hover': '#d9e2f0', '--border': '#667182', '--border-subtle': '#c8d2e2',
        '--text-primary': '#1c2432', '--text-secondary': '#3e4a60', '--text-muted': '#536078',
        '--accent-blue': '#2b528c', '--accent-green': '#2b624b', '--accent-red': '#9c3748',
        '--accent-yellow': '#6e5014', '--accent-purple': '#5e4b8d', '--accent-orange': '#9b4a20',
        '--accent-cyan': '#1e616e',
      },
      workspace: { '--workspace-accent': '#2b528c' },
      terminal: {
        background: '#f2f5fa', foreground: '#1c2432', cursor: '#2b528c', cursorAccent: '#f2f5fa',
        selectionBackground: '#c3d0e6', black: '#1c2432', red: '#9c3748', green: '#2b624b',
        yellow: '#6e5014', blue: '#2b528c', magenta: '#5e4b8d', cyan: '#1e616e', white: '#57647c',
        brightBlack: '#4d5a72', brightRed: '#ae4052', brightGreen: '#326f56', brightYellow: '#7e5b19',
        brightBlue: '#3360a0', brightMagenta: '#6c57a0', brightCyan: '#246e7d', brightWhite: '#404c62',
      },
    },
  };

  // --- Color & WCAG helpers ---

  function rgb(colorHex) {
    return [1, 3, 5].map(function (offset) { return parseInt(colorHex.slice(offset, offset + 2), 16); });
  }

  function mix(a, b, amount) {
    return a.map(function (channel, index) { return Math.round(channel * (1 - amount) + b[index] * amount); });
  }

  function hex(channels) {
    return '#' + channels.map(function (channel) {
      var clamped = Math.max(0, Math.min(255, Math.round(channel)));
      return ('0' + clamped.toString(16)).slice(-2);
    }).join('');
  }

  function luminance(channels) {
    var linear = channels.map(function (channel) {
      var value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
    });
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  }

  function contrast(a, b) {
    var first = luminance(a), second = luminance(b);
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  }

  function readable(color, surfaces, light, ratio) {
    var original = rgb(color), end = light ? [0, 0, 0] : [255, 255, 255];
    for (var step = 0; step <= 100; step++) {
      var candidate = mix(original, end, step / 100);
      if (surfaces.every(function (surface) { return contrast(candidate, surface) >= ratio; })) return hex(candidate);
    }
    return hex(end);
  }

  function computeOnAccent(accents, bgHex, light) {
    var targets = accents.filter(Boolean).map(rgb);
    if (!targets.length) return light ? '#ffffff' : bgHex;
    function minContrast(inkHex) {
      var inkRgb = rgb(inkHex);
      var lowest = Infinity;
      for (var i = 0; i < targets.length; i++) {
        var r = contrast(inkRgb, targets[i]);
        if (r < lowest) lowest = r;
      }
      return lowest;
    }
    var candidates = light
      ? ['#ffffff', '#0b0e14', '#000000']
      : [bgHex, '#0b0e14', '#000000', '#ffffff'];
    for (var j = 0; j < candidates.length; j++) {
      if (minContrast(candidates[j]) >= 4.6) return candidates[j];
    }
    return minContrast('#ffffff') >= minContrast('#000000') ? '#ffffff' : '#000000';
  }

  function normalizeHex(value) {
    if (typeof value !== 'string') return null;
    var trimmed = value.trim();
    return /^#[0-9a-f]{6}$/i.test(trimmed) ? trimmed.toLowerCase() : null;
  }

  function cloneObj(obj) {
    var out = {};
    if (!obj || typeof obj !== 'object') return out;
    Object.keys(obj).forEach(function (k) { out[k] = obj[k]; });
    return out;
  }

  function deriveUiFromTerminal(term, light) {
    var bg = rgb(term.background);
    var fg = rgb(term.foreground);
    var extreme = light ? [255, 255, 255] : [0, 0, 0];
    return {
      '--bg-primary': hex(bg),
      '--bg-deep': hex(mix(bg, extreme, light ? 0.22 : 0.28)),
      '--bg-card': hex(mix(bg, fg, 0.06)),
      '--bg-hover': hex(mix(bg, fg, 0.12)),
      '--border': hex(mix(bg, fg, 0.28)),
      '--border-subtle': hex(mix(bg, fg, 0.14)),
      '--text-primary': hex(fg),
      '--text-secondary': hex(mix(fg, bg, 0.24)),
      '--text-muted': hex(mix(fg, bg, 0.40)),
      '--accent-blue': term.blue || (light ? '#0969da' : '#7aa2f7'),
      '--accent-green': term.green || (light ? '#1a7f37' : '#9ece6a'),
      '--accent-red': term.red || (light ? '#cf222e' : '#f7768e'),
      '--accent-yellow': term.yellow || (light ? '#9a6700' : '#e0af68'),
      '--accent-purple': term.magenta || (light ? '#8250df' : '#bb9af7'),
      '--accent-orange': (term.red && term.yellow)
        ? hex(mix(rgb(term.red), rgb(term.yellow), 0.5))
        : (light ? '#bc4c00' : '#ff9e64'),
      '--accent-cyan': term.cyan || (light ? '#1b7c83' : '#7dcfff'),
    };
  }

  function deriveTerminalFromUi(ui, light) {
    var bg = ui['--bg-primary'];
    var fg = ui['--text-primary'];
    var sel = hex(mix(rgb(bg), rgb(ui['--accent-blue'] || fg), 0.24));
    return {
      background: bg,
      foreground: fg,
      cursor: ui['--accent-blue'] || fg,
      cursorAccent: bg,
      selectionBackground: sel,
      black: light ? '#24292f' : '#15161e',
      red: ui['--accent-red'] || '#f7768e',
      green: ui['--accent-green'] || '#9ece6a',
      yellow: ui['--accent-yellow'] || '#e0af68',
      blue: ui['--accent-blue'] || '#7aa2f7',
      magenta: ui['--accent-purple'] || '#bb9af7',
      cyan: ui['--accent-cyan'] || (light ? '#1b7c83' : '#7dcfff'),
      white: light ? '#6e7781' : '#c0caf5',
      brightBlack: light ? '#57606a' : '#565f89',
      brightRed: ui['--accent-red'] || '#f7768e',
      brightGreen: ui['--accent-green'] || '#9ece6a',
      brightYellow: ui['--accent-yellow'] || '#e0af68',
      brightBlue: ui['--accent-blue'] || '#7aa2f7',
      brightMagenta: ui['--accent-purple'] || '#bb9af7',
      brightCyan: light ? '#3192aa' : '#7dcfff',
      brightWhite: light ? '#24292f' : '#ffffff',
    };
  }

  function compileTheme(rawTheme, accentOverride) {
    var rawUi = cloneObj(rawTheme.ui || {});
    var rawTerm = cloneObj(rawTheme.terminal || {});
    var primaryBg = normalizeHex(rawUi['--bg-primary']) || normalizeHex(rawTerm.background) || '#07191d';
    var light = luminance(rgb(primaryBg)) > 0.5;

    if (!normalizeHex(rawUi['--bg-primary']) || !normalizeHex(rawUi['--text-primary'])) {
      var seedTerm = {
        background: normalizeHex(rawTerm.background) || primaryBg,
        foreground: normalizeHex(rawTerm.foreground) || (light ? '#1f2328' : '#e5e9f0'),
        blue: normalizeHex(rawTerm.blue),
        green: normalizeHex(rawTerm.green),
        red: normalizeHex(rawTerm.red),
        yellow: normalizeHex(rawTerm.yellow),
        magenta: normalizeHex(rawTerm.magenta),
        cyan: normalizeHex(rawTerm.cyan),
      };
      var derivedUi = deriveUiFromTerminal(seedTerm, light);
      Object.keys(derivedUi).forEach(function (k) {
        if (!normalizeHex(rawUi[k])) rawUi[k] = derivedUi[k];
      });
    }

    var ui = cloneObj(rawUi);
    var derivedTerm = deriveTerminalFromUi(ui, light);
    var terminal = cloneObj(derivedTerm);
    Object.keys(rawTerm).forEach(function (k) {
      var h = normalizeHex(rawTerm[k]);
      if (h) terminal[k] = h;
    });

    var workspace = {
      '--workspace-bg': ui['--bg-primary'],
      '--workspace-sidebar': ui['--bg-deep'] || ui['--bg-primary'],
      '--workspace-panel': ui['--bg-card'] || ui['--bg-primary'],
      '--workspace-hover': ui['--bg-hover'] || ui['--bg-card'] || ui['--bg-primary'],
      '--workspace-text': ui['--text-primary'],
      '--workspace-muted': ui['--text-secondary'] || ui['--text-primary'],
      '--workspace-accent': ui['--accent-blue'] || ui['--text-primary'],
      '--workspace-line': ui['--border-subtle'] || ui['--border'] || ui['--bg-hover'],
      '--workspace-line-strong': ui['--border'] || ui['--text-secondary'],
    };
    if (rawTheme.workspace) Object.assign(workspace, rawTheme.workspace);

    if (!normalizeHex(ui['--accent-orange'])) {
      ui['--accent-orange'] = (normalizeHex(ui['--accent-red']) && normalizeHex(ui['--accent-yellow']))
        ? hex(mix(rgb(ui['--accent-red']), rgb(ui['--accent-yellow']), 0.5))
        : (light ? '#bc4c00' : '#ff9e64');
    }
    if (!normalizeHex(ui['--accent-cyan'])) {
      ui['--accent-cyan'] = normalizeHex(rawTerm.cyan) || (light ? '#1b7c83' : '#7dcfff');
    }

    var safeAccent = normalizeHex(accentOverride);
    if (safeAccent) {
      workspace['--workspace-accent'] = safeAccent;
      ui['--accent-blue'] = safeAccent;
    }

    var coreSurfaces = ['--workspace-bg', '--workspace-sidebar', '--workspace-panel']
      .map(function (key) { return rgb(workspace[key]); });
    var surfaces = ['--workspace-bg', '--workspace-sidebar', '--workspace-panel', '--workspace-hover']
      .map(function (key) { return rgb(workspace[key]); });
    var backdrops = surfaces.slice();
    surfaces.forEach(function (surface) {
      backdrops.push(mix(surface, [0, 0, 0], 0.08), mix(surface, [255, 255, 255], 0.08));
    });

    // Preserve a distinct 3-tier readable text hierarchy: primary >= 7:1, secondary >= 5.5:1, muted >= 4.6:1.
    var primaryText = readable(workspace['--workspace-text'], coreSurfaces, light, 7.0);
    primaryText = readable(primaryText, backdrops, light, 4.6);
    workspace['--workspace-text'] = primaryText;

    var rawSecondary = normalizeHex(ui['--text-secondary']) || hex(mix(rgb(primaryText), rgb(workspace['--workspace-bg']), 0.24));
    var rawMuted = normalizeHex(ui['--text-muted']) || hex(mix(rgb(primaryText), rgb(workspace['--workspace-bg']), 0.42));
    if (rawMuted === rawSecondary) {
      rawMuted = hex(mix(rgb(rawSecondary), rgb(workspace['--workspace-bg']), 0.25));
    }
    var secondaryText = readable(rawSecondary, coreSurfaces, light, 5.5);
    var mutedText = readable(rawMuted, coreSurfaces, light, 4.6);

    workspace['--workspace-muted'] = readable(workspace['--workspace-muted'], backdrops, light, 4.6);
    workspace['--workspace-accent'] = readable(workspace['--workspace-accent'], backdrops, light, 4.6);
    workspace['--workspace-line-strong'] = readable(workspace['--workspace-line-strong'], backdrops, light, 3.1);

    // Evaluate semantic accents against real primary/sidebar/panel surfaces without +8% white inflation.
    ['--accent-blue', '--accent-green', '--accent-red', '--accent-yellow', '--accent-purple', '--accent-orange', '--accent-cyan'].forEach(function (key) {
      if (ui[key]) ui[key] = readable(ui[key], coreSurfaces, light, 4.55);
    });

    ui['--text-primary'] = primaryText;
    ui['--text-secondary'] = secondaryText;
    ui['--text-muted'] = mutedText;
    ui['--border'] = workspace['--workspace-line-strong'];

    workspace['--workspace-on-accent'] = computeOnAccent([workspace['--workspace-accent']], workspace['--workspace-bg'], light);
    var onAccentTargets = [workspace['--workspace-accent']];
    if (ui['--accent-blue']) onAccentTargets.push(ui['--accent-blue']);
    ui['--ui-on-accent'] = computeOnAccent(onAccentTargets, workspace['--workspace-bg'], light);
    ui['--ui-on-yellow'] = computeOnAccent([ui['--accent-yellow']], workspace['--workspace-bg'], light);
    ui['--ui-on-red'] = computeOnAccent([ui['--accent-red']], workspace['--workspace-bg'], light);

    Object.assign(ui, workspace);

    ['foreground', 'cursor'].forEach(function (key) {
      terminal[key] = readable(terminal[key], [rgb(terminal.background)], light, 4.6);
    });
    terminal.selectionForeground = readable(terminal.foreground, [rgb(terminal.selectionBackground)], light, 4.6);

    return {
      id: rawTheme.id,
      name: rawTheme.name,
      description: rawTheme.description || '',
      defaultWallpaper: rawTheme.defaultWallpaper || (light ? DEFAULT_LIGHT_THEME : DEFAULT_THEME),
      defaultSurface: sanitizeSurfacePreset(rawTheme.defaultSurface),
      colorScheme: light ? 'light' : 'dark',
      ui: ui,
      terminal: terminal,
      opaqueTerminal: Object.freeze(cloneObj(terminal)),
      isCustom: Boolean(rawTheme.isCustom),
      raw: rawTheme,
    };
  }

  // Built-in themes are compiled lazily on first access; active theme compiles immediately on boot.
  var themes = Object.create(null);
  var COMPILED_CACHE_MAX = 32;
  var compiledThemeCache = new Map();

  function invalidateCompiledCache() {
    compiledThemeCache.clear();
  }

  function ensureBuiltInCompiled(id) {
    if (Object.prototype.hasOwnProperty.call(themes, id)) return themes[id];
    if (!Object.prototype.hasOwnProperty.call(BUILT_IN_THEMES, id)) return null;
    var src = BUILT_IN_THEMES[id];
    themes[id] = compileTheme({
      id: id,
      name: src.name,
      description: src.description,
      defaultWallpaper: src.defaultWallpaper,
      defaultSurface: src.defaultSurface,
      ui: src.ui,
      workspace: src.workspace,
      terminal: src.terminal,
      isCustom: false,
    }, null);
    return themes[id];
  }

  // --- Capability probes ---

  function supportsTransparency() {
    return window.__anymuxTransparency === true || window.__tmuxPanelTransparency === true;
  }

  // The macOS app names its handler tmuxPanelAppearance in versions before the rename.
  function appearanceHandler() {
    var handlers = window.webkit && window.webkit.messageHandlers;
    return handlers && (handlers.anymuxAppearance || handlers.tmuxPanelAppearance) || null;
  }

  function supportsGlassIntensity() {
    var handler = appearanceHandler();
    return supportsTransparency() && !!(handler && typeof handler.postMessage === 'function');
  }

  function supportsLiquidGlass() {
    return window.__anymuxLiquidGlass === true;
  }

  function supportsMaterialEngine() {
    return supportsGlassIntensity() && window.__anymuxGlassEngine === 'material';
  }

  function hasRichNativeEngine() {
    return Boolean(window.__anymuxGlassEngine);
  }

  // --- Clamping & defaults ---

  function clampInt(value, min, max, fallback) {
    var num = Number(value);
    return isFinite(num) ? Math.max(min, Math.min(max, Math.round(num))) : fallback;
  }

  function clampFloat(value, min, max, step, fallback) {
    var num = Number(value);
    if (!isFinite(num)) return fallback;
    var clamped = Math.max(min, Math.min(max, num));
    return Number((Math.round(clamped / step) * step).toFixed(2));
  }

  function clampTransparency(value) {
    return clampInt(value, 0, 50, 0);
  }

  function clampGlassIntensity(value) {
    return clampInt(value, 0, 100, 100);
  }

  function sanitizeSurfacePreset(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    var out = {};
    if ('wallpaperBrightness' in raw) out.wallpaperBrightness = clampInt(raw.wallpaperBrightness, 40, 130, 100);
    if ('blurRadius' in raw) out.blurRadius = clampInt(raw.blurRadius, 0, 48, 8);
    if ('saturation' in raw) out.saturation = clampInt(raw.saturation, 60, 200, 118);
    if ('brightness' in raw) out.brightness = clampInt(raw.brightness, 75, 125, 100);
    if ('noiseOpacity' in raw) out.noiseOpacity = clampInt(raw.noiseOpacity, 0, 18, 1);
    if ('sidebarTint' in raw) out.sidebarTint = clampInt(raw.sidebarTint, 0, 85, 24);
    if ('terminalTint' in raw) out.terminalTint = clampInt(raw.terminalTint, 20, 95, 54);
    return Object.keys(out).length ? out : null;
  }

  function defaultSurface(profile) {
    var isMobile = profile === 'mobile';
    return {
      updatedAt: 0,
      mode: 'solid',
      wallpaperSource: 'follow',
      wallpaperId: null,
      wallpaperFit: 'cover',
      wallpaperBrightness: 100,
      webPreset: 'matched',
      blurRadius: isMobile ? 14 : 22,
      saturation: isMobile ? 118 : 135,
      brightness: 100,
      noiseOpacity: isMobile ? 0 : 4,
      sidebarTint: isMobile ? 38 : 24,
      terminalTint: isMobile ? 78 : 66,
      nativeEngine: 'material',
      transparency: 0,
      glassIntensity: 100,
    };
  }

  function defaultThemeSlot() {
    return {
      updatedAt: 0,
      mode: 'manual',
      themeId: DEFAULT_THEME,
      lightThemeId: DEFAULT_LIGHT_THEME,
      darkThemeId: DEFAULT_THEME,
      accentOverride: null,
    };
  }

  function defaultState() {
    return {
      version: 4,
      updatedAt: 0,
      customThemesUpdatedAt: 0,
      terminalUpdatedAt: 0,
      customThemes: [],
      themes: {
        native: defaultThemeSlot(),
        web: defaultThemeSlot(),
        mobile: defaultThemeSlot(),
      },
      terminal: {
        fontSize: 14,
        lineHeight: 1.2,
        cursorStyle: 'block',
        cursorBlink: true,
        panePadding: 6,
        inactivePaneDim: 18,
      },
      surfaces: {
        native: defaultSurface('native'),
        web: defaultSurface('web'),
        mobile: defaultSurface('mobile'),
      },
    };
  }

  var ANDROID_UA_RE = /\b(?:AnymuxAndroid|TmuxPanelAndroid)\//;
  var cachedAndroidUa = false;
  try {
    cachedAndroidUa = ANDROID_UA_RE.test((window.navigator && window.navigator.userAgent) || '');
  } catch (_e) {}

  var boundMatchMedia = null;
  var mobileWidthMedia = null;
  var mobileCoarseMedia = null;
  var mobileMediaMatches = false;

  function refreshMobileMediaMatch() {
    mobileMediaMatches = Boolean(
      (mobileWidthMedia && mobileWidthMedia.matches)
      || (mobileCoarseMedia && mobileCoarseMedia.matches)
    );
  }

  function bindMobileMediaListeners() {
    if (typeof window.matchMedia !== 'function') {
      boundMatchMedia = null;
      mobileWidthMedia = null;
      mobileCoarseMedia = null;
      mobileMediaMatches = false;
      return;
    }
    if (boundMatchMedia === window.matchMedia) return;
    boundMatchMedia = window.matchMedia;
    try {
      mobileWidthMedia = window.matchMedia('(max-width: 767px)');
      mobileCoarseMedia = window.matchMedia('(pointer: coarse) and (max-height: 560px) and (max-width: 1023px)');
      refreshMobileMediaMatch();
      var addListener = function (mql) {
        if (!mql) return;
        if (typeof mql.addEventListener === 'function') {
          mql.addEventListener('change', refreshMobileMediaMatch);
        } else if (typeof mql.addListener === 'function') {
          mql.addListener(refreshMobileMediaMatch);
        }
      };
      addListener(mobileWidthMedia);
      addListener(mobileCoarseMedia);
    } catch (_e) {
      mobileWidthMedia = null;
      mobileCoarseMedia = null;
      mobileMediaMatches = false;
    }
  }
  bindMobileMediaListeners();

  function getDeviceProfileKey() {
    if (supportsTransparency()) return 'native';
    try {
      if (window.TmuxAndroid || cachedAndroidUa) {
        return 'mobile';
      }
      if (window.MobileUI && typeof window.MobileUI.isMobile === 'function' && window.MobileUI.isMobile()) {
        return 'mobile';
      }
      if (typeof window.matchMedia === 'function') {
        if (boundMatchMedia !== window.matchMedia) bindMobileMediaListeners();
        if (mobileMediaMatches) return 'mobile';
      }
    } catch (_e) {}
    return 'web';
  }

  function sanitizeCustomThemeInput(raw, existingIds) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    var name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 48) : '';
    if (!name) return null;

    var rawId = typeof raw.id === 'string'
      ? raw.id.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
      : '';
    if (!rawId) {
      rawId = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'theme';
    }
    if (rawId.indexOf('custom-') !== 0) rawId = 'custom-' + rawId;
    rawId = rawId.slice(0, 64);
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(rawId)) return null;

    if (existingIds) {
      var candidate = rawId;
      var suffix = 2;
      while (existingIds[candidate]) {
        candidate = (rawId.slice(0, 58) + '-' + suffix).slice(0, 64);
        suffix++;
      }
      rawId = candidate;
    }

    var description = typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim().slice(0, 120)
      : '自定义导入主题';
    var rawUi = (raw.ui && typeof raw.ui === 'object' && !Array.isArray(raw.ui))
      ? raw.ui
      : ((raw.colors && typeof raw.colors === 'object' && !Array.isArray(raw.colors)) ? raw.colors : null);
    var rawTerm = (raw.terminal && typeof raw.terminal === 'object' && !Array.isArray(raw.terminal))
      ? raw.terminal
      : (raw.background ? raw : null);
    if (!rawUi && !rawTerm) return null;

    var cleanUi = {};
    if (rawUi) {
      Object.keys(rawUi).forEach(function (k) {
        if (k.indexOf('--') !== 0) return;
        var h = normalizeHex(rawUi[k]);
        if (h) cleanUi[k] = h;
      });
    }

    var TERM_KEYS = [
      'background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground', 'selectionForeground',
      'black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white',
      'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite',
    ];
    var cleanTerm = {};
    if (rawTerm) {
      TERM_KEYS.forEach(function (k) {
        var h = normalizeHex(rawTerm[k]);
        if (h) cleanTerm[k] = h;
      });
    }

    var hasTermPair = Boolean(cleanTerm.background && cleanTerm.foreground);
    var hasUiPair = Boolean(cleanUi['--bg-primary'] && cleanUi['--text-primary']);
    if (!hasTermPair && !hasUiPair) return null;

    var out = {
      id: rawId,
      name: name,
      description: description,
      ui: cleanUi,
      terminal: cleanTerm,
    };
    if (typeof raw.defaultWallpaper === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(raw.defaultWallpaper.trim())) {
      out.defaultWallpaper = raw.defaultWallpaper.trim();
    }
    var cleanSurface = sanitizeSurfacePreset(raw.defaultSurface);
    if (cleanSurface) out.defaultSurface = cleanSurface;
    return out;
  }

  function sanitizeSurface(profile, rawSurface, baseSurface) {
    var base = baseSurface || defaultSurface(profile);
    var input = rawSurface && typeof rawSurface === 'object' ? rawSurface : {};
    var allowedModes = profile === 'native'
      ? { solid: true, wallpaper: true, desktop: true }
      : { solid: true, wallpaper: true };
    var mode = allowedModes[input.mode] ? input.mode : (allowedModes[base.mode] ? base.mode : 'solid');
    var wpSources = { follow: true, builtin: true, custom: true };
    var wpFits = { cover: true, contain: true, fill: true };
    var webPresets = { matched: true, clear: true, mist: true, frosted: true, custom: true };
    var validEngines = { material: true, 'liquid-regular': true, 'liquid-clear': true, system: true };

    var wallpaperSource = wpSources[input.wallpaperSource] ? input.wallpaperSource : base.wallpaperSource;
    var wallpaperId = typeof input.wallpaperId === 'string' && input.wallpaperId.trim()
      ? input.wallpaperId.trim().slice(0, 128)
      : ('wallpaperId' in input ? null : base.wallpaperId);
    if (mode !== 'wallpaper' || wallpaperSource === 'follow') {
      wallpaperId = null;
    }

    var ts = Number(input.updatedAt);
    return {
      updatedAt: isFinite(ts) && ts >= 0 ? Math.round(ts) : (base.updatedAt || 0),
      mode: mode,
      wallpaperSource: wallpaperSource,
      wallpaperId: wallpaperId,
      wallpaperFit: wpFits[input.wallpaperFit] ? input.wallpaperFit : base.wallpaperFit,
      wallpaperBrightness: clampInt(input.wallpaperBrightness, 40, 130, base.wallpaperBrightness),
      webPreset: webPresets[input.webPreset] ? input.webPreset : base.webPreset,
      blurRadius: clampInt(input.blurRadius, 0, 48, base.blurRadius),
      saturation: clampInt(input.saturation, 60, 200, base.saturation),
      brightness: clampInt(input.brightness, 75, 125, base.brightness),
      noiseOpacity: clampInt(input.noiseOpacity, 0, 18, base.noiseOpacity),
      sidebarTint: clampInt(input.sidebarTint, 0, 85, base.sidebarTint),
      terminalTint: clampInt(input.terminalTint, 20, 95, base.terminalTint),
      nativeEngine: validEngines[input.nativeEngine] ? input.nativeEngine : (input.nativeEngine === 'off' ? 'material' : base.nativeEngine),
      transparency: profile === 'native' ? clampTransparency(input.transparency !== undefined ? input.transparency : base.transparency) : 0,
      glassIntensity: clampGlassIntensity(input.glassIntensity !== undefined ? input.glassIntensity : base.glassIntensity),
    };
  }

  function isLegacyFlatState(raw) {
    if (
      !raw
      || typeof raw !== 'object'
      || (raw.surfaces && typeof raw.surfaces === 'object')
      || (raw.themes && typeof raw.themes === 'object')
      || (raw.theme && typeof raw.theme === 'object')
      || Number(raw.version) >= 3
      || 'customThemesUpdatedAt' in raw
      || 'themeUpdatedAt' in raw
    ) {
      return false;
    }
    return 'themeId' in raw || 'themeMode' in raw || 'wallpaper' in raw || 'glass' in raw || 'typography' in raw || 'customThemes' in raw;
  }

  function isLegacyV3State(raw) {
    return Boolean(
      raw
      && typeof raw === 'object'
      && (!('version' in raw) || Number(raw.version) < 4)
      && !(raw.themes && typeof raw.themes === 'object')
      && raw.theme
      && typeof raw.theme === 'object'
    );
  }

  function migrateV2ToV3(raw) {
    var wp = raw.wallpaper && typeof raw.wallpaper === 'object' ? raw.wallpaper : {};
    var g = raw.glass && typeof raw.glass === 'object' ? raw.glass : {};
    var typo = raw.typography && typeof raw.typography === 'object' ? raw.typography : {};
    var ts = isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) >= 0 ? Math.round(Number(raw.updatedAt)) : 0;

    var nativeMode = 'solid';
    var webMode = 'solid';
    var wpSource = wp.followTheme === false ? 'builtin' : 'follow';
    var wpId = typeof wp.id === 'string' && wp.id.trim() ? wp.id.trim().slice(0, 128) : null;
    if (wp.mode === 'desktop') {
      nativeMode = 'desktop';
      wpId = null;
    } else if (wp.mode === 'builtin') {
      nativeMode = 'wallpaper';
      webMode = 'wallpaper';
      wpSource = (wp.followTheme === false && wpId) ? 'builtin' : 'follow';
    } else if (wp.mode === 'custom' && wpId) {
      nativeMode = 'wallpaper';
      webMode = 'wallpaper';
      wpSource = 'custom';
    } else {
      wpId = null;
    }

    var presetMap = { solid: 'clear', mist: 'mist', frosted: 'frosted', liquid: 'frosted', 'clear-glass': 'frosted' };
    var shared = {
      updatedAt: ts,
      wallpaperSource: wpSource,
      wallpaperId: wpSource === 'follow' ? null : wpId,
      wallpaperFit: wp.fit,
      wallpaperBrightness: wp.brightness,
      webPreset: presetMap[g.preset] || 'custom',
      blurRadius: g.blurRadius,
      saturation: g.saturation,
      brightness: g.brightness,
      noiseOpacity: g.noiseOpacity,
      sidebarTint: g.sidebarTint,
      terminalTint: g.terminalTint,
      nativeEngine: g.nativeEngine,
      transparency: g.transparency,
      glassIntensity: g.glassIntensity,
    };
    if (clampTransparency(g.transparency) > 0 && nativeMode === 'solid' && wp.mode !== 'builtin' && wp.mode !== 'custom') {
      nativeMode = 'desktop';
    }
    return {
      version: 3,
      updatedAt: ts,
      themeUpdatedAt: ts,
      terminalUpdatedAt: ts,
      theme: {
        mode: raw.themeMode,
        themeId: raw.themeId,
        lightThemeId: raw.lightThemeId,
        darkThemeId: raw.darkThemeId,
        accentOverride: raw.accentOverride,
        customThemes: raw.customThemes,
      },
      terminal: {
        fontSize: typo.fontSize,
        lineHeight: typo.lineHeight,
        cursorStyle: typo.cursorStyle,
        cursorBlink: typo.cursorBlink,
        panePadding: typo.panePadding,
        inactivePaneDim: g.inactivePaneDim,
      },
      surfaces: {
        native: Object.assign({}, shared, { mode: nativeMode }),
        web: Object.assign({}, shared, { mode: webMode, transparency: 0 }),
        mobile: Object.assign({}, defaultSurface('mobile'), { updatedAt: ts }),
      },
    };
  }

  function migrateV3ToV4(raw) {
    var rawTheme = raw.theme && typeof raw.theme === 'object' ? raw.theme : {};
    var topTs = isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) >= 0 ? Math.round(Number(raw.updatedAt)) : 0;
    var themeTs = isFinite(Number(raw.themeUpdatedAt)) && Number(raw.themeUpdatedAt) >= 0 ? Math.round(Number(raw.themeUpdatedAt)) : topTs;
    var termTs = isFinite(Number(raw.terminalUpdatedAt)) && Number(raw.terminalUpdatedAt) >= 0 ? Math.round(Number(raw.terminalUpdatedAt)) : topTs;
    var activeProf = getDeviceProfileKey();
    var profiles = ['native', 'web', 'mobile'];
    var themesOut = {};
    for (var i = 0; i < profiles.length; i++) {
      var prof = profiles[i];
      themesOut[prof] = {
        updatedAt: prof === activeProf ? themeTs : 0,
        mode: rawTheme.mode,
        themeId: rawTheme.themeId,
        lightThemeId: rawTheme.lightThemeId,
        darkThemeId: rawTheme.darkThemeId,
        accentOverride: rawTheme.accentOverride,
      };
    }
    return {
      version: 4,
      updatedAt: Math.max(topTs, themeTs, termTs),
      customThemesUpdatedAt: themeTs,
      terminalUpdatedAt: termTs,
      customThemes: Array.isArray(rawTheme.customThemes) ? rawTheme.customThemes : [],
      themes: themesOut,
      terminal: raw.terminal,
      surfaces: raw.surfaces,
    };
  }

  function sanitizeThemeSlot(rawSlot, baseSlot, customThemes) {
    var base = baseSlot || defaultThemeSlot();
    var input = rawSlot && typeof rawSlot === 'object' ? rawSlot : {};
    var ts = Number(input.updatedAt);
    return {
      updatedAt: isFinite(ts) && ts >= 0 ? Math.round(ts) : (base.updatedAt || 0),
      mode: input.mode === 'system' ? 'system' : (input.mode === 'manual' ? 'manual' : base.mode),
      themeId: resolveThemeIdInState(input.themeId || base.themeId, customThemes),
      lightThemeId: resolveThemeIdInState(input.lightThemeId || base.lightThemeId, customThemes),
      darkThemeId: resolveThemeIdInState(input.darkThemeId || base.darkThemeId, customThemes),
      accentOverride: 'accentOverride' in input
        ? (input.accentOverride === null || input.accentOverride === '' ? null : normalizeHex(input.accentOverride))
        : base.accentOverride,
    };
  }

  function sanitizeState(raw, fallback) {
    var base = fallback && fallback.surfaces && fallback.themes ? fallback : defaultState();
    var input = isLegacyFlatState(raw)
      ? migrateV3ToV4(migrateV2ToV3(raw))
      : (isLegacyV3State(raw) ? migrateV3ToV4(raw) : (raw && typeof raw === 'object' ? raw : {}));
    var out = defaultState();

    var customTs = Number(input.customThemesUpdatedAt);
    out.customThemesUpdatedAt = isFinite(customTs) && customTs >= 0 ? Math.round(customTs) : (base.customThemesUpdatedAt || 0);
    var customList = Array.isArray(input.customThemes) ? input.customThemes : base.customThemes;
    var cleanCustoms = [];
    var seenIds = {};
    if (Array.isArray(customList)) {
      for (var i = 0; i < customList.length; i++) {
        var cleaned = sanitizeCustomThemeInput(customList[i], null);
        if (!cleaned || seenIds[cleaned.id]) continue;
        seenIds[cleaned.id] = true;
        cleanCustoms.push(cleaned);
        if (cleanCustoms.length >= MAX_CUSTOM_THEMES) break;
      }
    }
    out.customThemes = cleanCustoms;

    var inThemes = input.themes && typeof input.themes === 'object' ? input.themes : {};
    var baseThemes = base.themes || out.themes;
    var profiles = ['native', 'web', 'mobile'];
    var maxThemeTs = 0;
    for (var t = 0; t < profiles.length; t++) {
      var tProf = profiles[t];
      out.themes[tProf] = sanitizeThemeSlot(inThemes[tProf], baseThemes[tProf], cleanCustoms);
      if (out.themes[tProf].updatedAt > maxThemeTs) maxThemeTs = out.themes[tProf].updatedAt;
    }

    var inTerm = input.terminal && typeof input.terminal === 'object' ? input.terminal : {};
    var baseTerm = base.terminal || out.terminal;
    var termTs = Number(input.terminalUpdatedAt);
    out.terminalUpdatedAt = isFinite(termTs) && termTs >= 0 ? Math.round(termTs) : (base.terminalUpdatedAt || 0);
    var validCursors = { block: true, bar: true, underline: true };
    out.terminal.fontSize = clampInt(inTerm.fontSize, 10, 22, baseTerm.fontSize);
    out.terminal.lineHeight = clampFloat(inTerm.lineHeight, 1.0, 1.8, 0.05, baseTerm.lineHeight);
    out.terminal.cursorStyle = validCursors[inTerm.cursorStyle] ? inTerm.cursorStyle : baseTerm.cursorStyle;
    out.terminal.cursorBlink = typeof inTerm.cursorBlink === 'boolean' ? inTerm.cursorBlink : baseTerm.cursorBlink;
    out.terminal.panePadding = clampInt(inTerm.panePadding, 0, 16, baseTerm.panePadding);
    out.terminal.inactivePaneDim = clampInt(inTerm.inactivePaneDim, 0, 45, baseTerm.inactivePaneDim);

    var inSurfaces = input.surfaces && typeof input.surfaces === 'object' ? input.surfaces : {};
    var baseSurfaces = base.surfaces || out.surfaces;
    var maxSurfTs = 0;
    for (var p = 0; p < profiles.length; p++) {
      var prof = profiles[p];
      out.surfaces[prof] = sanitizeSurface(prof, inSurfaces[prof], baseSurfaces[prof]);
      if (out.surfaces[prof].updatedAt > maxSurfTs) maxSurfTs = out.surfaces[prof].updatedAt;
    }

    var topTs = Number(input.updatedAt);
    out.updatedAt = Math.max(
      isFinite(topTs) && topTs >= 0 ? Math.round(topTs) : 0,
      base.updatedAt || 0,
      out.customThemesUpdatedAt,
      out.terminalUpdatedAt,
      maxThemeTs,
      maxSurfTs
    );
    return out;
  }

  function resolveThemeIdInState(themeId, customThemes) {
    if (typeof themeId !== 'string') return DEFAULT_THEME;
    var id = Object.prototype.hasOwnProperty.call(THEME_ALIASES, themeId) ? THEME_ALIASES[themeId] : themeId;
    if (Object.prototype.hasOwnProperty.call(BUILT_IN_THEMES, id)) return id;
    if (Array.isArray(customThemes)) {
      for (var i = 0; i < customThemes.length; i++) {
        if (customThemes[i].id === id) return id;
      }
    }
    return DEFAULT_THEME;
  }

  function readLegacyOnceState() {
    var st = defaultState();
    try {
      var savedTheme = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (savedTheme) st.themes[getDeviceProfileKey()].themeId = resolveThemeIdInState(savedTheme, st.customThemes);
      var savedTrans = localStorage.getItem(LEGACY_TRANSPARENCY_KEY);
      var tVal = clampTransparency(savedTrans);
      st.surfaces.native.transparency = tVal;
      if (supportsTransparency() && tVal > 0) {
        st.surfaces.native.mode = 'desktop';
      }
      var savedGlass = localStorage.getItem(LEGACY_GLASS_KEY);
      st.surfaces.native.glassIntensity = savedGlass === null ? 100 : clampGlassIntensity(savedGlass);
    } catch (_e) {}
    return st;
  }

  function loadInitialState() {
    try {
      var rawV4 = localStorage.getItem(APPEARANCE_KEY);
      if (rawV4) {
        return sanitizeState(JSON.parse(rawV4), defaultState());
      }
      var rawV3 = localStorage.getItem(V3_APPEARANCE_KEY);
      if (rawV3) {
        return sanitizeState(JSON.parse(rawV3), defaultState());
      }
      var rawV2 = localStorage.getItem(V2_APPEARANCE_KEY);
      if (rawV2) {
        return sanitizeState(JSON.parse(rawV2), defaultState());
      }
    } catch (_e) {}
    return readLegacyOnceState();
  }

  var state = loadInitialState();
  var previewThemeId = null;
  var customWallpapers = [];
  var saveServerTimer = null;
  var customWallpaperMap = {};
  var compiledCustomCache = {};
  var systemSchemeMedia = null;

  function activeTheme() {
    return state.themes[getDeviceProfileKey()] || state.themes.web;
  }

  function activeSurface() {
    return state.surfaces[getDeviceProfileKey()] || state.surfaces.web;
  }

  function rebuildCustomCaches() {
    invalidateCompiledCache();
    customWallpaperMap = {};
    for (var i = 0; i < customWallpapers.length; i++) {
      customWallpaperMap[customWallpapers[i].id] = customWallpapers[i];
    }
    compiledCustomCache = {};
    for (var j = 0; j < state.customThemes.length; j++) {
      var ct = state.customThemes[j];
      compiledCustomCache[ct.id] = compileTheme({
        id: ct.id,
        name: ct.name,
        description: ct.description,
        defaultWallpaper: ct.defaultWallpaper,
        defaultSurface: ct.defaultSurface,
        ui: ct.ui,
        terminal: ct.terminal,
        isCustom: true,
      }, null);
    }
  }
  rebuildCustomCaches();

  function persistLocal() {
    try {
      localStorage.setItem(APPEARANCE_KEY, JSON.stringify(state));
    } catch (_e) {}
  }

  function dispatchEventSafe(name, detail) {
    try {
      document.dispatchEvent(new CustomEvent(name, detail ? { detail: detail } : undefined));
    } catch (_e) {}
  }

  function isSystemLight() {
    if (!systemSchemeMedia && typeof window.matchMedia === 'function') {
      try { systemSchemeMedia = window.matchMedia('(prefers-color-scheme: light)'); }
      catch (_e) { systemSchemeMedia = null; }
    }
    return Boolean(systemSchemeMedia && systemSchemeMedia.matches);
  }

  function resolveThemeId(themeId) {
    return resolveThemeIdInState(themeId, state.customThemes);
  }

  function getRawThemeEntry(themeId) {
    var id = resolveThemeId(themeId);
    if (Object.prototype.hasOwnProperty.call(BUILT_IN_THEMES, id)) return ensureBuiltInCompiled(id);
    if (Object.prototype.hasOwnProperty.call(compiledCustomCache, id)) return compiledCustomCache[id];
    return ensureBuiltInCompiled(DEFAULT_THEME);
  }

  function getCompiledTheme(themeId, includeAccent) {
    var id = resolveThemeId(themeId);
    var accent = '';
    if (typeof includeAccent === 'string') {
      accent = normalizeHex(includeAccent) || '';
    } else if (includeAccent) {
      accent = activeTheme().accentOverride || '';
    }
    var cacheKey = id + '|' + accent;
    var cached = compiledThemeCache.get(cacheKey);
    if (cached) return cached;

    var entry = getRawThemeEntry(id);
    var compiled = accent ? compileTheme(entry.raw, accent) : entry;
    if (compiledThemeCache.size >= COMPILED_CACHE_MAX) {
      var oldestKey = compiledThemeCache.keys().next().value;
      compiledThemeCache.delete(oldestKey);
    }
    compiledThemeCache.set(cacheKey, compiled);
    return compiled;
  }

  function getCurrent() {
    var th = activeTheme();
    if (th.mode === 'system') {
      return resolveThemeId(isSystemLight() ? th.lightThemeId : th.darkThemeId);
    }
    return resolveThemeId(th.themeId);
  }

  function getEffectiveThemeId() {
    return previewThemeId !== null ? previewThemeId : getCurrent();
  }

  function getBuiltInWallpaperById(id) {
    for (var i = 0; i < BUILT_IN_WALLPAPERS.length; i++) {
      if (BUILT_IN_WALLPAPERS[i].id === id) return BUILT_IN_WALLPAPERS[i];
    }
    return null;
  }

  var CUSTOM_WP_ID_RE = /^wp-[a-f0-9]{16}\.(png|jpg|webp|avif|gif)$/;

  function getResolvedWallpaperId(themeId) {
    var surf = activeSurface();
    if (surf.mode !== 'wallpaper') return null;
    if (surf.wallpaperSource === 'follow' || (!surf.wallpaperId && surf.wallpaperSource !== 'custom')) {
      var entry = getRawThemeEntry(themeId || getEffectiveThemeId());
      if (entry.defaultWallpaper && (getBuiltInWallpaperById(entry.defaultWallpaper) || CUSTOM_WP_ID_RE.test(entry.defaultWallpaper))) {
        return entry.defaultWallpaper;
      }
      return entry.colorScheme === 'light' ? DEFAULT_LIGHT_THEME : DEFAULT_THEME;
    }
    if (surf.wallpaperSource === 'builtin') {
      return getBuiltInWallpaperById(surf.wallpaperId)
        ? surf.wallpaperId
        : getRawThemeEntry(themeId || getEffectiveThemeId()).defaultWallpaper;
    }
    if (surf.wallpaperSource === 'custom' && surf.wallpaperId) {
      return surf.wallpaperId;
    }
    return null;
  }

  function resolveWallpaperPosition(themeId) {
    var id = getResolvedWallpaperId(themeId);
    var item = id ? getBuiltInWallpaperById(id) : null;
    var pos = (item && item.position) || 'center';
    return {
      position: pos,
      portraitPosition: (item && item.portraitPosition) || pos,
    };
  }

  function resolveMatchedSurface(themeId, surfOverride) {
    var surf = surfOverride || activeSurface();
    var targetId = themeId || getEffectiveThemeId();
    var isMobile = getDeviceProfileKey() === 'mobile';
    var base = isMobile ? WEB_PRESETS.mist : WEB_PRESETS.frosted;
    var out = {
      wallpaperBrightness: 100,
      blurRadius: base.blurRadius,
      saturation: base.saturation,
      brightness: base.brightness,
      noiseOpacity: base.noiseOpacity,
      sidebarTint: base.sidebarTint,
      terminalTint: base.terminalTint,
    };
    var spec = null;
    if (surf.wallpaperSource === 'builtin' && surf.wallpaperId) {
      var wp = getBuiltInWallpaperById(surf.wallpaperId);
      if (wp && wp.surface) spec = wp.surface;
      else if (wp && wp.themes && wp.themes[0]) {
        var wpTheme = getRawThemeEntry(wp.themes[0]);
        if (wpTheme && wpTheme.defaultSurface) spec = wpTheme.defaultSurface;
      }
    }
    if (!spec) {
      var entry = getRawThemeEntry(targetId);
      if (entry && entry.defaultSurface) spec = entry.defaultSurface;
    }
    if (spec) Object.assign(out, spec);
    if (isMobile) {
      out.blurRadius = Math.min(out.blurRadius, 16);
      out.noiseOpacity = 0;
    }
    return out;
  }

  function syncMatchedSurfaceValues(surf, themeId) {
    var matched = resolveMatchedSurface(themeId, surf);
    surf.wallpaperBrightness = matched.wallpaperBrightness;
    surf.blurRadius = matched.blurRadius;
    surf.saturation = matched.saturation;
    surf.brightness = matched.brightness;
    surf.noiseOpacity = matched.noiseOpacity;
    surf.sidebarTint = matched.sidebarTint;
    surf.terminalTint = matched.terminalTint;
  }

  function getEffectiveSurface(themeId) {
    var surf = cloneObj(activeSurface());
    if (surf.mode === 'wallpaper' && surf.webPreset === 'matched') {
      Object.assign(surf, resolveMatchedSurface(themeId, surf));
    }
    return surf;
  }

  function appendAuthToken(url) {
    try {
      if (window.Auth && typeof window.Auth.getToken === 'function') {
        var token = window.Auth.getToken();
        if (token) return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);
      }
    } catch (_e) {}
    return url;
  }

  function getResolvedWallpaperUrl(themeId) {
    var surf = activeSurface();
    if (surf.mode !== 'wallpaper') return null;
    if (surf.wallpaperSource === 'custom' && surf.wallpaperId) {
      if (customWallpaperMap[surf.wallpaperId] || /^wp-[a-f0-9]{16}\.(png|jpg|webp|avif|gif)$/.test(surf.wallpaperId)) {
        return appendAuthToken('/api/appearance/wallpapers/' + encodeURIComponent(surf.wallpaperId));
      }
      return null;
    }
    var id = getResolvedWallpaperId(themeId);
    if (id && (customWallpaperMap[id] || CUSTOM_WP_ID_RE.test(id))) {
      return appendAuthToken('/api/appearance/wallpapers/' + encodeURIComponent(id));
    }
    var item = id ? getBuiltInWallpaperById(id) : null;
    return item ? item.url : null;
  }

  function isWallpaperActive() {
    var surf = activeSurface();
    return surf.mode === 'wallpaper' && Boolean(getResolvedWallpaperUrl());
  }

  function getTransparency() {
    var surf = activeSurface();
    return supportsTransparency() && surf.mode === 'desktop' ? surf.transparency : 0;
  }

  function isBackdropActive() {
    var surf = activeSurface();
    var nativeDesktop = supportsTransparency() && surf.mode === 'desktop' && getTransparency() > 0;
    return nativeDesktop || isWallpaperActive();
  }

  function ensureBackdropElement() {
    var doc = document;
    var existing = doc.getElementById('anymux-wallpaper-backdrop');
    if (existing) return existing;
    if (!doc.body) {
      if (!ensureBackdropElement._queued) {
        ensureBackdropElement._queued = true;
        doc.addEventListener('DOMContentLoaded', function () {
          ensureBackdropElement._queued = false;
          applyVisualBackdrop(getEffectiveThemeId());
        }, { once: true });
      }
      return null;
    }
    var wrap = doc.createElement('div');
    wrap.id = 'anymux-wallpaper-backdrop';
    wrap.className = 'anymux-wallpaper-backdrop';
    wrap.setAttribute('aria-hidden', 'true');
    wrap.hidden = true;

    var img = doc.createElement('div');
    img.className = 'anymux-wp-image';
    var scrim = doc.createElement('div');
    scrim.className = 'anymux-wp-scrim';
    var noise = doc.createElement('div');
    noise.className = 'anymux-wp-noise';

    wrap.appendChild(img);
    wrap.appendChild(scrim);
    wrap.appendChild(noise);
    doc.body.insertBefore(wrap, doc.body.firstChild);
    return wrap;
  }

  function applyVisualBackdrop(themeId) {
    var root = document.documentElement;
    var targetTheme = themeId || getEffectiveThemeId();
    var compiled = getCompiledTheme(targetTheme, true);
    var surf = activeSurface();
    var amount = getTransparency();
    var wpActive = isWallpaperActive();
    var nativeTrans = supportsTransparency() && surf.mode === 'desktop' && amount > 0;
    var backdropActive = nativeTrans || wpActive;

    root.toggleAttribute('data-native-transparency', nativeTrans);
    root.toggleAttribute('data-wallpaper-active', wpActive);
    root.toggleAttribute('data-backdrop-active', backdropActive);

    var bgHex = compiled.ui['--bg-primary'];
    var bgRgb = rgb(bgHex);
    root.style.setProperty('--native-window-background', 'rgba(' + bgRgb.join(', ') + ', ' + (1 - amount / 100) + ')');

    var typo = state.terminal;
    var optical = (wpActive && surf.webPreset === 'matched') ? resolveMatchedSurface(targetTheme, surf) : surf;
    var combinedBrightness = Math.round((optical.wallpaperBrightness * optical.brightness) / 100);
    root.style.setProperty('--anymux-wp-blur', optical.blurRadius + 'px');
    root.style.setProperty('--anymux-wp-saturate', optical.saturation + '%');
    root.style.setProperty('--anymux-wp-brightness', combinedBrightness + '%');
    root.style.setProperty('--anymux-wp-scrim', 'rgba(' + bgRgb.join(', ') + ', ' + (optical.terminalTint / 100).toFixed(3) + ')');
    root.style.setProperty('--anymux-wp-noise-opacity', (optical.noiseOpacity / 100).toFixed(3));
    root.style.setProperty('--anymux-sidebar-alpha', optical.sidebarTint + '%');
    root.style.setProperty('--anymux-sidebar-blur', (optical.blurRadius > 0 ? Math.max(16, Math.round(optical.blurRadius * 0.85)) : 0) + 'px');
    root.style.setProperty('--anymux-float-blur', (optical.blurRadius > 0 ? Math.max(22, Math.min(40, Math.round(optical.blurRadius * 1.35))) : 0) + 'px');
    root.style.setProperty('--anymux-pane-inactive-dim', typo.inactivePaneDim + '%');
    root.style.setProperty('--terminal-pane-padding', typo.panePadding + 'px');
    var wpPos = wpActive ? resolveWallpaperPosition(targetTheme) : { position: 'center', portraitPosition: 'center' };
    root.style.setProperty('--anymux-wp-position', wpPos.position);
    root.style.setProperty('--anymux-wp-position-portrait', wpPos.portraitPosition);

    var backdrop = ensureBackdropElement();
    if (backdrop) {
      var imgEl = backdrop.querySelector('.anymux-wp-image');
      if (wpActive) {
        var url = getResolvedWallpaperUrl(targetTheme);
        backdrop.hidden = false;
        if (imgEl) {
          imgEl.style.backgroundImage = url ? 'url("' + url.replace(/"/g, '%22') + '")' : 'none';
          imgEl.style.backgroundSize = surf.wallpaperFit === 'fill'
            ? '100% 100%'
            : (surf.wallpaperFit === 'contain' ? 'contain' : 'cover');
        }
      } else {
        backdrop.hidden = true;
        if (imgEl) imgEl.style.backgroundImage = 'none';
      }
    }
  }

  function applyNativeAppearance(forceRich) {
    if (!supportsGlassIntensity()) return;
    var handler = appearanceHandler();
    try {
      var surf = state.surfaces.native;
      if (hasRichNativeEngine() || forceRich === true) {
        var compiled = getCompiledTheme(getEffectiveThemeId(), true);
        var nativeMode = (surf.mode === 'desktop' && surf.transparency > 0) ? 'desktop' : 'none';
        var engine = surf.nativeEngine;
        if ((engine === 'liquid-regular' || engine === 'liquid-clear') && !supportsLiquidGlass()) {
          engine = 'material';
        }
        handler.postMessage({
          glassIntensity: surf.glassIntensity,
          mode: nativeMode,
          engine: engine,
          blurRadius: surf.blurRadius,
          saturation: Number((surf.saturation / 100).toFixed(2)),
          brightness: Number(((surf.brightness - 100) / 100).toFixed(2)),
          tintHex: compiled.ui['--bg-primary'],
          tintAlpha: Number(((100 - surf.transparency) / 100).toFixed(2)),
          colorScheme: compiled.colorScheme,
        });
      } else {
        handler.postMessage({ glassIntensity: surf.glassIntensity });
      }
    } catch (_e) {}
  }

  function applyThemeInternal(themeId, options) {
    var opts = options || {};
    var resolved = resolveThemeId(themeId);
    var t = getCompiledTheme(resolved, true);

    var root = document.documentElement;
    var ui = t.ui;
    for (var key in ui) {
      if (Object.prototype.hasOwnProperty.call(ui, key)) {
        root.style.setProperty(key, ui[key]);
      }
    }

    root.setAttribute('data-theme', resolved);
    root.style.colorScheme = t.colorScheme;
    root.setAttribute('data-color-scheme', t.colorScheme);
    applyVisualBackdrop(resolved);

    if (opts.persist !== false) {
      var now = Date.now();
      var th = activeTheme();
      if (!opts.keepMode) th.mode = 'manual';
      th.themeId = resolved;
      if (opts.bump !== false) {
        th.updatedAt = now;
        state.updatedAt = now;
      }
      persistLocal();
      if (opts.sync !== false) scheduleServerSave();
    }

    if (hasRichNativeEngine() && opts.notifyNative !== false) {
      applyNativeAppearance(false);
    }

    dispatchEventSafe('tmux-theme-change', { themeId: resolved, preview: Boolean(opts.preview) });
    if (opts.announceAppearance) dispatchEventSafe('anymux-appearance-change');
  }

  function apply(themeId, options) {
    var opts = options || {};
    var resolved = resolveThemeId(themeId);
    previewThemeId = null;
    var persist = opts.persist !== false;
    if (persist) {
      var th = activeTheme();
      if (opts.keepMode !== true && th.mode === 'system') {
        th.mode = 'manual';
      }
      th.themeId = resolved;
      var now = Date.now();
      th.updatedAt = now;
      state.updatedAt = now;
      var surf = activeSurface();
      if (surf.mode === 'wallpaper') {
        if (opts.wallpaperFollow === true && surf.wallpaperSource !== 'custom') {
          surf.wallpaperSource = 'follow';
          surf.wallpaperId = null;
          surf.webPreset = 'matched';
        }
        if (surf.webPreset === 'matched') {
          syncMatchedSurfaceValues(surf, resolved);
          if (opts.wallpaperFollow === true) surf.updatedAt = now;
        }
      }
    }
    applyThemeInternal(resolved, {
      persist: persist,
      keepMode: opts.keepMode,
      bump: false,
      sync: opts.sync !== false,
      announceAppearance: opts.announceAppearance !== false,
    });
  }

  function previewTheme(themeId) {
    var resolved = resolveThemeId(themeId);
    previewThemeId = resolved;
    applyThemeInternal(resolved, {
      persist: false,
      sync: false,
      announceAppearance: false,
      preview: true,
    });
  }

  function clearPreview() {
    if (previewThemeId === null) return;
    previewThemeId = null;
    applyThemeInternal(getCurrent(), {
      persist: false,
      sync: false,
      announceAppearance: false,
    });
  }

  function getGlassIntensity() {
    return activeSurface().glassIntensity;
  }

  function setGlassIntensity(value) {
    if (!supportsGlassIntensity()) return;
    var surf = state.surfaces.native;
    surf.glassIntensity = clampGlassIntensity(value);
    var now = Date.now();
    surf.updatedAt = now;
    state.updatedAt = now;
    persistLocal();
    applyNativeAppearance(false);
    scheduleServerSave();
    dispatchEventSafe('tmux-glass-change');
    dispatchEventSafe('anymux-appearance-change');
  }

  function setTransparency(value) {
    if (!supportsTransparency()) return;
    var next = clampTransparency(value);
    var surf = state.surfaces.native;
    surf.transparency = next;
    surf.mode = next > 0 ? 'desktop' : 'solid';
    var now = Date.now();
    surf.updatedAt = now;
    state.updatedAt = now;
    persistLocal();
    applyVisualBackdrop(getEffectiveThemeId());
    if (hasRichNativeEngine()) applyNativeAppearance(false);
    scheduleServerSave();
    dispatchEventSafe('tmux-transparency-change');
    dispatchEventSafe('tmux-wallpaper-change', { wallpaper: getWallpaper() });
    dispatchEventSafe('anymux-appearance-change');
  }

  function applyWebPresetValues(surf, preset) {
    surf.webPreset = preset.id;
    if (preset.auto) {
      syncMatchedSurfaceValues(surf, getEffectiveThemeId());
      return;
    }
    surf.wallpaperBrightness = preset.wallpaperBrightness != null ? preset.wallpaperBrightness : 100;
    surf.blurRadius = preset.blurRadius;
    surf.saturation = preset.saturation;
    surf.brightness = preset.brightness;
    surf.noiseOpacity = preset.noiseOpacity;
    surf.sidebarTint = preset.sidebarTint;
    surf.terminalTint = preset.terminalTint;
  }

  function setSurface(patch) {
    if (!patch || typeof patch !== 'object') return;
    var profile = getDeviceProfileKey();
    var surf = activeSurface();
    var prevMode = surf.mode;

    if ('mode' in patch) {
      if (patch.mode === 'desktop' && !supportsTransparency()) return;
      if (patch.mode === 'solid' || patch.mode === 'wallpaper' || (patch.mode === 'desktop' && profile === 'native')) {
        surf.mode = patch.mode;
      }
    }
    if ('wallpaperSource' in patch && { follow: true, builtin: true, custom: true }[patch.wallpaperSource]) {
      surf.wallpaperSource = patch.wallpaperSource;
    }
    if ('wallpaperId' in patch) {
      surf.wallpaperId = patch.wallpaperId || null;
      if (surf.wallpaperId && !('wallpaperSource' in patch)) {
        surf.wallpaperSource = /^wp-[a-f0-9]{16}\./.test(surf.wallpaperId) ? 'custom' : 'builtin';
      }
    }
    if ({ cover: true, contain: true, fill: true }[patch.wallpaperFit]) {
      surf.wallpaperFit = patch.wallpaperFit;
    }
    if (surf.mode === 'wallpaper' && surf.webPreset === 'matched' && !patch.webPreset
      && ('wallpaperBrightness' in patch || 'blurRadius' in patch || 'saturation' in patch
        || 'brightness' in patch || 'noiseOpacity' in patch || 'sidebarTint' in patch || 'terminalTint' in patch)) {
      syncMatchedSurfaceValues(surf, getEffectiveThemeId());
    }
    if ('wallpaperBrightness' in patch) {
      surf.wallpaperBrightness = clampInt(patch.wallpaperBrightness, 40, 130, surf.wallpaperBrightness);
    }

    var webSliderTouched = ('wallpaperBrightness' in patch);
    if ('blurRadius' in patch) {
      surf.blurRadius = clampInt(patch.blurRadius, 0, 48, surf.blurRadius);
      webSliderTouched = true;
    }
    if ('saturation' in patch) {
      surf.saturation = clampInt(patch.saturation, 60, 200, surf.saturation);
      webSliderTouched = true;
    }
    if ('brightness' in patch) {
      surf.brightness = clampInt(patch.brightness, 75, 125, surf.brightness);
      webSliderTouched = true;
    }
    if ('noiseOpacity' in patch) {
      surf.noiseOpacity = clampInt(patch.noiseOpacity, 0, 18, surf.noiseOpacity);
      webSliderTouched = true;
    }
    if ('sidebarTint' in patch) {
      surf.sidebarTint = clampInt(patch.sidebarTint, 0, 85, surf.sidebarTint);
      webSliderTouched = true;
    }
    if ('terminalTint' in patch) {
      surf.terminalTint = clampInt(patch.terminalTint, 20, 95, surf.terminalTint);
      webSliderTouched = true;
    }
    if (patch.webPreset && WEB_PRESETS[patch.webPreset]) {
      applyWebPresetValues(surf, WEB_PRESETS[patch.webPreset]);
    } else if (webSliderTouched && surf.mode === 'wallpaper') {
      surf.webPreset = 'custom';
    } else if (surf.mode === 'wallpaper' && surf.webPreset === 'matched'
      && ('mode' in patch || 'wallpaperSource' in patch || 'wallpaperId' in patch)) {
      syncMatchedSurfaceValues(surf, getEffectiveThemeId());
    }

    if (patch.nativeEngine && { material: true, 'liquid-regular': true, 'liquid-clear': true, system: true }[patch.nativeEngine]) {
      var nextEngine = patch.nativeEngine;
      if ((nextEngine === 'liquid-regular' || nextEngine === 'liquid-clear') && !supportsLiquidGlass()) {
        nextEngine = 'material';
      }
      surf.nativeEngine = nextEngine;
    }
    if ('transparency' in patch && supportsTransparency()) {
      surf.transparency = clampTransparency(patch.transparency);
    }
    if ('glassIntensity' in patch && supportsGlassIntensity()) {
      surf.glassIntensity = clampGlassIntensity(patch.glassIntensity);
    }

    if (surf.mode === 'desktop' && surf.transparency <= 0 && supportsTransparency()) {
      surf.transparency = 25;
    }
    if (surf.mode !== 'wallpaper' || surf.wallpaperSource === 'follow') {
      surf.wallpaperId = null;
    }
    if (surf.mode !== 'wallpaper' && surf.mode !== prevMode && surf.mode === 'solid') {
      surf.wallpaperSource = 'follow';
    }

    var now = Date.now();
    surf.updatedAt = now;
    state.updatedAt = now;
    persistLocal();
    applyVisualBackdrop(getEffectiveThemeId());
    if (supportsGlassIntensity()) {
      applyNativeAppearance(hasRichNativeEngine() || surf.mode === 'desktop');
    }
    scheduleServerSave();
    dispatchEventSafe('tmux-glass-change');
    dispatchEventSafe('tmux-transparency-change');
    dispatchEventSafe('tmux-wallpaper-change', { wallpaper: getWallpaper() });
    dispatchEventSafe('anymux-appearance-change');
  }

  function applyWebPreset(presetId) {
    var preset = WEB_PRESETS[presetId];
    if (!preset) return;
    setSurface({ webPreset: preset.id });
  }

  function setWallpaper(patch) {
    if (!patch || typeof patch !== 'object') return;
    var mapped = {};
    if ('mode' in patch) {
      if (patch.mode === 'none') {
        mapped.mode = 'solid';
        mapped.wallpaperSource = 'follow';
        mapped.wallpaperId = null;
      } else if (patch.mode === 'desktop') {
        if (!supportsTransparency()) return;
        mapped.mode = 'desktop';
        mapped.wallpaperId = null;
      } else if (patch.mode === 'builtin') {
        mapped.mode = 'wallpaper';
        if (!('followTheme' in patch)) {
          mapped.wallpaperSource = patch.id ? 'builtin' : 'follow';
        }
      } else if (patch.mode === 'custom') {
        mapped.mode = 'wallpaper';
        mapped.wallpaperSource = 'custom';
      }
    }
    if ('id' in patch) {
      mapped.wallpaperId = patch.id || null;
      if (!patch.id && !('followTheme' in patch) && mapped.mode === 'wallpaper') {
        mapped.wallpaperSource = 'follow';
      }
    }
    if (typeof patch.followTheme === 'boolean') {
      mapped.wallpaperSource = patch.followTheme ? 'follow' : (patch.id ? (/^wp-[a-f0-9]{16}\./.test(patch.id) ? 'custom' : 'builtin') : 'builtin');
      if (patch.followTheme) mapped.wallpaperId = null;
    }
    if ('fit' in patch) mapped.wallpaperFit = patch.fit;
    if ('brightness' in patch) mapped.wallpaperBrightness = patch.brightness;
    setSurface(mapped);
  }

  function setGlass(patch) {
    if (!patch || typeof patch !== 'object') return;
    if ('inactivePaneDim' in patch) {
      setTerminalTypography({ inactivePaneDim: patch.inactivePaneDim });
    }
    var mapped = {};
    ['blurRadius', 'saturation', 'brightness', 'noiseOpacity', 'sidebarTint', 'terminalTint', 'nativeEngine', 'transparency', 'glassIntensity'].forEach(function (k) {
      if (k in patch) mapped[k] = patch[k];
    });
    if (patch.preset && WEB_PRESETS[patch.preset]) mapped.webPreset = patch.preset;
    if (Object.keys(mapped).length) setSurface(mapped);
  }

  function setTerminalTypography(patch) {
    if (!patch || typeof patch !== 'object') return;
    var typo = state.terminal;
    if ('fontSize' in patch) typo.fontSize = clampInt(patch.fontSize, 10, 22, typo.fontSize);
    if ('lineHeight' in patch) typo.lineHeight = clampFloat(patch.lineHeight, 1.0, 1.8, 0.05, typo.lineHeight);
    if ({ block: true, bar: true, underline: true }[patch.cursorStyle]) typo.cursorStyle = patch.cursorStyle;
    if (typeof patch.cursorBlink === 'boolean') typo.cursorBlink = patch.cursorBlink;
    if ('panePadding' in patch) typo.panePadding = clampInt(patch.panePadding, 0, 16, typo.panePadding);
    if ('inactivePaneDim' in patch) typo.inactivePaneDim = clampInt(patch.inactivePaneDim, 0, 45, typo.inactivePaneDim);

    var now = Date.now();
    state.terminalUpdatedAt = now;
    state.updatedAt = now;
    persistLocal();
    document.documentElement.style.setProperty('--terminal-pane-padding', typo.panePadding + 'px');
    document.documentElement.style.setProperty('--anymux-pane-inactive-dim', typo.inactivePaneDim + '%');
    scheduleServerSave();
    dispatchEventSafe('tmux-typography-change', { typography: getTerminalTypography() });
    dispatchEventSafe('anymux-appearance-change');
  }

  function setThemeMode(mode) {
    var next = mode === 'system' ? 'system' : 'manual';
    var th = activeTheme();
    if (th.mode === next) return;
    previewThemeId = null;
    th.mode = next;
    var now = Date.now();
    th.updatedAt = now;
    state.updatedAt = now;
    applyThemeInternal(getCurrent(), { persist: true, keepMode: true, bump: false, announceAppearance: true });
  }

  function setLightThemeId(id) {
    var th = activeTheme();
    th.lightThemeId = resolveThemeId(id);
    var now = Date.now();
    th.updatedAt = now;
    state.updatedAt = now;
    if (th.mode === 'system') {
      applyThemeInternal(getCurrent(), { persist: true, keepMode: true, bump: false, announceAppearance: true });
    } else {
      persistLocal();
      scheduleServerSave();
      dispatchEventSafe('anymux-appearance-change');
    }
  }

  function setDarkThemeId(id) {
    var th = activeTheme();
    th.darkThemeId = resolveThemeId(id);
    var now = Date.now();
    th.updatedAt = now;
    state.updatedAt = now;
    if (th.mode === 'system') {
      applyThemeInternal(getCurrent(), { persist: true, keepMode: true, bump: false, announceAppearance: true });
    } else {
      persistLocal();
      scheduleServerSave();
      dispatchEventSafe('anymux-appearance-change');
    }
  }

  function setAccentOverride(value) {
    var th = activeTheme();
    th.accentOverride = value ? normalizeHex(value) : null;
    invalidateCompiledCache();
    var now = Date.now();
    th.updatedAt = now;
    state.updatedAt = now;
    applyThemeInternal(getEffectiveThemeId(), { persist: true, keepMode: true, bump: false, announceAppearance: true });
  }

  function importThemeJson(input) {
    var parsed = typeof input === 'string' ? JSON.parse(input) : input;
    var existingMap = {};
    Object.keys(BUILT_IN_THEMES).forEach(function (id) { existingMap[id] = true; });
    state.customThemes.forEach(function (t) { existingMap[t.id] = true; });

    var cleaned = sanitizeCustomThemeInput(parsed, existingMap);
    if (!cleaned) {
      throw new Error('无效的主题 JSON：需要提供 name 以及 terminal (background + foreground) 或 ui (--bg-primary + --text-primary)');
    }
    if (state.customThemes.length >= MAX_CUSTOM_THEMES) {
      throw new Error('最多保存 ' + MAX_CUSTOM_THEMES + ' 个自定义主题');
    }
    state.customThemes.push(cleaned);
    rebuildCustomCaches();
    previewThemeId = null;
    var th = activeTheme();
    th.mode = 'manual';
    th.themeId = cleaned.id;
    var now = Date.now();
    state.customThemesUpdatedAt = now;
    th.updatedAt = now;
    state.updatedAt = now;
    applyThemeInternal(cleaned.id, { persist: true, keepMode: true, bump: false, announceAppearance: true });
    return getThemeList().filter(function (item) { return item.id === cleaned.id; })[0];
  }

  function exportThemeJson(themeId) {
    var currentId = getEffectiveThemeId();
    var entry = getCompiledTheme(themeId || currentId, !themeId || themeId === currentId);
    var payload = {
      id: entry.id,
      name: entry.name,
      description: entry.description,
      colorScheme: entry.colorScheme,
      ui: cloneObj(entry.ui),
      terminal: cloneObj(entry.terminal),
    };
    if (entry.defaultWallpaper) payload.defaultWallpaper = entry.defaultWallpaper;
    if (entry.defaultSurface) payload.defaultSurface = cloneObj(entry.defaultSurface);
    return JSON.stringify(payload, null, 2);
  }

  function deleteCustomTheme(id) {
    var next = state.customThemes.filter(function (t) { return t.id !== id; });
    if (next.length === state.customThemes.length) return false;
    var now = Date.now();
    state.customThemes = next;
    state.customThemesUpdatedAt = now;
    rebuildCustomCaches();
    var profiles = ['native', 'web', 'mobile'];
    var activeProf = getDeviceProfileKey();
    for (var i = 0; i < profiles.length; i++) {
      var prof = profiles[i];
      var slot = state.themes[prof];
      var touched = false;
      if (slot.themeId === id) { slot.themeId = DEFAULT_THEME; touched = true; }
      if (slot.lightThemeId === id) { slot.lightThemeId = DEFAULT_LIGHT_THEME; touched = true; }
      if (slot.darkThemeId === id) { slot.darkThemeId = DEFAULT_THEME; touched = true; }
      if (touched && prof === activeProf) slot.updatedAt = now;
    }
    state.updatedAt = now;
    applyThemeInternal(getCurrent(), { persist: true, keepMode: true, bump: false, announceAppearance: true });
    return true;
  }

  function resetAppearance() {
    var fresh = defaultState();
    var now = Date.now();
    var profile = getDeviceProfileKey();
    state.themes[profile] = defaultThemeSlot();
    state.themes[profile].updatedAt = now;
    state.terminal = fresh.terminal;
    state.surfaces[profile] = defaultSurface(profile);
    state.surfaces[profile].updatedAt = now;
    state.terminalUpdatedAt = now;
    state.updatedAt = now;
    previewThemeId = null;
    rebuildCustomCaches();
    applyThemeInternal(getCurrent(), { persist: true, keepMode: true, bump: false, announceAppearance: true });
    if (supportsGlassIntensity()) applyNativeAppearance(hasRichNativeEngine());
    dispatchEventSafe('tmux-glass-change');
    dispatchEventSafe('tmux-transparency-change');
    dispatchEventSafe('tmux-wallpaper-change', { wallpaper: getWallpaper() });
    dispatchEventSafe('tmux-typography-change', { typography: getTerminalTypography() });
  }

  function getSnapshot() {
    return JSON.parse(JSON.stringify(state));
  }

  function restoreSnapshot(snap) {
    if (!snap || typeof snap !== 'object') return;
    state = sanitizeState(snap, defaultState());
    previewThemeId = null;
    rebuildCustomCaches();
    persistLocal();
    applyThemeInternal(getCurrent(), { persist: false, announceAppearance: false });
    if (supportsGlassIntensity()) applyNativeAppearance(hasRichNativeEngine());
    scheduleServerSave();
    dispatchEventSafe('tmux-glass-change');
    dispatchEventSafe('tmux-transparency-change');
    dispatchEventSafe('tmux-wallpaper-change', { wallpaper: getWallpaper() });
    dispatchEventSafe('tmux-typography-change', { typography: getTerminalTypography() });
    dispatchEventSafe('anymux-appearance-change');
  }

  function getOpaqueTerminalTheme(themeId) {
    var effectiveId = getEffectiveThemeId();
    var id = themeId ? resolveThemeId(themeId) : effectiveId;
    return getCompiledTheme(id, !themeId || id === effectiveId).opaqueTerminal;
  }

  function getColorScheme(themeId) {
    var effectiveId = getEffectiveThemeId();
    var id = themeId ? resolveThemeId(themeId) : effectiveId;
    return getCompiledTheme(id, !themeId || id === effectiveId).colorScheme;
  }

  function getTerminalTheme(themeId) {
    var copy = cloneObj(getOpaqueTerminalTheme(themeId));
    if (isBackdropActive()) copy.background = 'rgba(0, 0, 0, 0)';
    return copy;
  }

  function getThemeList() {
    var list = [];
    function pushEntry(entry) {
      list.push({
        id: entry.id,
        name: entry.name,
        description: entry.description,
        colorScheme: entry.colorScheme,
        defaultWallpaper: entry.defaultWallpaper,
        defaultSurface: entry.defaultSurface ? cloneObj(entry.defaultSurface) : null,
        isCustom: Boolean(entry.isCustom),
        colors: cloneObj(entry.ui),
        terminal: cloneObj(entry.terminal),
      });
    }
    Object.keys(BUILT_IN_THEMES).forEach(function (id) { pushEntry(ensureBuiltInCompiled(id)); });
    state.customThemes.forEach(function (ct) {
      if (compiledCustomCache[ct.id]) pushEntry(compiledCustomCache[ct.id]);
    });
    return list;
  }

  function getName(themeId) {
    return getRawThemeEntry(themeId || getEffectiveThemeId()).name;
  }

  function getSurface() {
    return cloneObj(activeSurface());
  }

  function getWallpaper() {
    var surf = activeSurface();
    var mode = 'none';
    if (surf.mode === 'desktop') mode = 'desktop';
    else if (surf.mode === 'wallpaper') mode = surf.wallpaperSource === 'custom' ? 'custom' : 'builtin';
    return {
      mode: mode,
      id: surf.wallpaperId,
      followTheme: surf.wallpaperSource === 'follow',
      fit: surf.wallpaperFit,
      brightness: surf.wallpaperBrightness,
    };
  }

  function getGlass() {
    var surf = activeSurface();
    return {
      preset: surf.webPreset,
      nativeEngine: surf.nativeEngine,
      transparency: surf.transparency,
      glassIntensity: surf.glassIntensity,
      blurRadius: surf.blurRadius,
      saturation: surf.saturation,
      brightness: surf.brightness,
      noiseOpacity: surf.noiseOpacity,
      sidebarTint: surf.sidebarTint,
      terminalTint: surf.terminalTint,
      inactivePaneDim: state.terminal.inactivePaneDim,
    };
  }

  function getTerminalTypography() {
    return cloneObj(state.terminal);
  }

  function getBuiltInWallpapers() {
    return BUILT_IN_WALLPAPERS.map(function (item) {
      return Object.assign({}, item, { themes: item.themes.slice() });
    });
  }

  function getCustomWallpapers() {
    return customWallpapers.map(function (item) {
      return Object.assign({}, item, { url: appendAuthToken('/api/appearance/wallpapers/' + encodeURIComponent(item.id)) });
    });
  }

  function exportStateForServer() {
    var profile = getDeviceProfileKey();
    var payload = {
      version: 4,
      updatedAt: state.updatedAt,
      customThemesUpdatedAt: state.customThemesUpdatedAt,
      terminalUpdatedAt: state.terminalUpdatedAt,
      customThemes: JSON.parse(JSON.stringify(state.customThemes)),
      terminal: cloneObj(state.terminal),
      themes: {},
      surfaces: {},
    };
    payload.themes[profile] = cloneObj(state.themes[profile] || defaultThemeSlot());
    payload.surfaces[profile] = cloneObj(state.surfaces[profile] || defaultSurface(profile));
    return payload;
  }

  function scheduleServerSave() {
    if (!window.Api || typeof window.Api.put !== 'function') return;
    if (saveServerTimer) clearTimeout(saveServerTimer);
    saveServerTimer = setTimeout(function () {
      saveServerTimer = null;
      saveToServer();
    }, 350);
  }

  function saveToServer() {
    if (!window.Api || typeof window.Api.put !== 'function') return Promise.resolve(null);
    return window.Api.put('/api/appearance', exportStateForServer()).catch(function () { return null; });
  }

  function syncFromServer() {
    if (!window.Api || typeof window.Api.get !== 'function') return Promise.resolve(null);
    return window.Api.get('/api/appearance').then(function (data) {
      if (!data || typeof data !== 'object') return null;
      if (Array.isArray(data.customWallpapers)) {
        customWallpapers = data.customWallpapers.slice();
        rebuildCustomCaches();
      }
      var rawRemote = data.config;
      if (rawRemote && typeof rawRemote === 'object') {
        var remote = sanitizeState(rawRemote, defaultState());
        var activeProf = getDeviceProfileKey();
        var customChanged = false;
        var activeThemeChanged = false;
        var anySlotUpdated = false;
        var termChanged = false;
        var activeSurfChanged = false;
        var pushNeeded = false;

        if ((remote.customThemesUpdatedAt || 0) > (state.customThemesUpdatedAt || 0)) {
          state.customThemes = JSON.parse(JSON.stringify(remote.customThemes));
          state.customThemesUpdatedAt = remote.customThemesUpdatedAt;
          customChanged = true;
          anySlotUpdated = true;
        } else if ((state.customThemesUpdatedAt || 0) > (remote.customThemesUpdatedAt || 0)) {
          pushNeeded = true;
        }

        var profiles = ['native', 'web', 'mobile'];
        for (var t = 0; t < profiles.length; t++) {
          var tProf = profiles[t];
          var rtTs = remote.themes[tProf].updatedAt || 0;
          var ltTs = state.themes[tProf].updatedAt || 0;
          if (rtTs > ltTs) {
            state.themes[tProf] = cloneObj(remote.themes[tProf]);
            anySlotUpdated = true;
            if (tProf === activeProf) activeThemeChanged = true;
          } else if (tProf === activeProf && ltTs > rtTs) {
            pushNeeded = true;
          }
        }

        var activeSlot = state.themes[activeProf];
        var nextThemeId = resolveThemeIdInState(activeSlot.themeId, state.customThemes);
        var nextLightId = resolveThemeIdInState(activeSlot.lightThemeId, state.customThemes);
        var nextDarkId = resolveThemeIdInState(activeSlot.darkThemeId, state.customThemes);
        if (nextThemeId !== activeSlot.themeId || nextLightId !== activeSlot.lightThemeId || nextDarkId !== activeSlot.darkThemeId) {
          activeSlot.themeId = nextThemeId;
          activeSlot.lightThemeId = nextLightId;
          activeSlot.darkThemeId = nextDarkId;
          activeThemeChanged = true;
          anySlotUpdated = true;
        }

        if ((remote.terminalUpdatedAt || 0) > (state.terminalUpdatedAt || 0)) {
          state.terminal = cloneObj(remote.terminal);
          state.terminalUpdatedAt = remote.terminalUpdatedAt;
          termChanged = true;
          anySlotUpdated = true;
        } else if ((state.terminalUpdatedAt || 0) > (remote.terminalUpdatedAt || 0)) {
          pushNeeded = true;
        }

        for (var i = 0; i < profiles.length; i++) {
          var prof = profiles[i];
          var rTs = remote.surfaces[prof].updatedAt || 0;
          var lTs = state.surfaces[prof].updatedAt || 0;
          if (rTs > lTs) {
            state.surfaces[prof] = cloneObj(remote.surfaces[prof]);
            anySlotUpdated = true;
            if (prof === activeProf) activeSurfChanged = true;
          } else if (prof === activeProf && lTs > rTs) {
            pushNeeded = true;
          }
        }
        state.updatedAt = Math.max(
          state.customThemesUpdatedAt,
          state.terminalUpdatedAt,
          state.themes.native.updatedAt,
          state.themes.web.updatedAt,
          state.themes.mobile.updatedAt,
          state.surfaces.native.updatedAt,
          state.surfaces.web.updatedAt,
          state.surfaces.mobile.updatedAt
        );

        if (customChanged || activeThemeChanged || termChanged || activeSurfChanged) {
          rebuildCustomCaches();
          persistLocal();
          applyThemeInternal(getCurrent(), { persist: false, announceAppearance: false });
          if (supportsGlassIntensity()) applyNativeAppearance(hasRichNativeEngine());
          dispatchEventSafe('tmux-glass-change');
          dispatchEventSafe('tmux-transparency-change');
          dispatchEventSafe('tmux-wallpaper-change', { wallpaper: getWallpaper() });
          dispatchEventSafe('tmux-typography-change', { typography: getTerminalTypography() });
          dispatchEventSafe('anymux-appearance-change');
        } else {
          if (anySlotUpdated) persistLocal();
          applyVisualBackdrop(getEffectiveThemeId());
          dispatchEventSafe('anymux-appearance-change');
        }
        if (pushNeeded && state.updatedAt > 0) saveToServer();
      }
      return data;
    }).catch(function () { return null; });
  }

  function uploadCustomWallpaper(file) {
    if (!file) return Promise.reject(new Error('请选择图片文件'));
    var form = new FormData();
    form.append('file', file);
    var headers = (window.Auth && typeof window.Auth.headers === 'function') ? window.Auth.headers() : {};
    return fetch('/api/appearance/wallpapers', {
      method: 'POST',
      headers: headers,
      body: form,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (!res.ok || body.success === false) {
          var errMsg = typeof body.error === 'string' ? body.error : (body.error && body.error.message);
          throw new Error(errMsg || ('上传失败 (' + res.status + ')'));
        }
        var payload = body.data || body;
        if (Array.isArray(payload.customWallpapers)) {
          customWallpapers = payload.customWallpapers.slice();
          rebuildCustomCaches();
        } else if (payload.wallpaper) {
          customWallpapers.unshift(payload.wallpaper);
          rebuildCustomCaches();
        }
        if (payload.wallpaper && payload.wallpaper.id) {
          setSurface({ mode: 'wallpaper', wallpaperSource: 'custom', wallpaperId: payload.wallpaper.id });
        }
        return payload.wallpaper;
      });
    });
  }

  function deleteCustomWallpaper(id) {
    if (!window.Api || typeof window.Api.del !== 'function') return Promise.resolve(null);
    return window.Api.del('/api/appearance/wallpapers/' + encodeURIComponent(id)).then(function (data) {
      if (data && Array.isArray(data.customWallpapers)) {
        customWallpapers = data.customWallpapers.slice();
        rebuildCustomCaches();
      } else {
        customWallpapers = customWallpapers.filter(function (item) { return item.id !== id; });
        rebuildCustomCaches();
      }
      var surf = activeSurface();
      if (surf.mode === 'wallpaper' && surf.wallpaperSource === 'custom' && surf.wallpaperId === id) {
        setSurface({ mode: 'solid', wallpaperSource: 'follow', wallpaperId: null });
      } else {
        dispatchEventSafe('anymux-appearance-change');
      }
      return data;
    });
  }

  // Apply saved theme immediately on load without bumping updatedAt or pushing to server.
  applyThemeInternal(getCurrent(), { persist: false, sync: false, notifyNative: false });
  applyNativeAppearance(false);

  if (typeof window.matchMedia === 'function') {
    try {
      systemSchemeMedia = window.matchMedia('(prefers-color-scheme: light)');
      var onSchemeChange = function () {
        if (activeTheme().mode !== 'system' || previewThemeId !== null) return;
        applyThemeInternal(getCurrent(), { persist: false, sync: false, announceAppearance: true });
      };
      if (typeof systemSchemeMedia.addEventListener === 'function') {
        systemSchemeMedia.addEventListener('change', onSchemeChange);
      } else if (typeof systemSchemeMedia.addListener === 'function') {
        systemSchemeMedia.addListener(onSchemeChange);
      }
    } catch (_e) {}
  }

  // Cross-tab synchronization listens ONLY to APPEARANCE_KEY so legacy keys never overwrite v3.
  window.addEventListener('storage', function (event) {
    if (event.key !== APPEARANCE_KEY && event.key !== null) return;
    if (event.key === null) {
      state = defaultState();
    } else {
      try {
        state = sanitizeState(JSON.parse(event.newValue || '{}'), defaultState());
      } catch (_e) {
        state = defaultState();
      }
    }
    previewThemeId = null;
    rebuildCustomCaches();
    applyThemeInternal(getCurrent(), { persist: false, sync: false, notifyNative: false });
    if (supportsGlassIntensity()) applyNativeAppearance(false);
    dispatchEventSafe('tmux-glass-change');
    dispatchEventSafe('tmux-transparency-change');
    dispatchEventSafe('tmux-wallpaper-change', { wallpaper: getWallpaper() });
    dispatchEventSafe('tmux-typography-change', { typography: getTerminalTypography() });
    dispatchEventSafe('anymux-appearance-change');
  });

  function getWebPresets() {
    return ['matched', 'clear', 'mist', 'frosted'].map(function (id) {
      return Object.assign({}, WEB_PRESETS[id]);
    });
  }

  return {
    getCurrent: getCurrent,
    apply: apply,
    previewTheme: previewTheme,
    clearPreview: clearPreview,
    getTerminalTheme: getTerminalTheme,
    getOpaqueTerminalTheme: getOpaqueTerminalTheme,
    getColorScheme: getColorScheme,
    getThemeList: getThemeList,
    getName: getName,
    supportsTransparency: supportsTransparency,
    getTransparency: getTransparency,
    setTransparency: setTransparency,
    supportsGlassIntensity: supportsGlassIntensity,
    getGlassIntensity: getGlassIntensity,
    setGlassIntensity: setGlassIntensity,
    supportsLiquidGlass: supportsLiquidGlass,
    supportsMaterialEngine: supportsMaterialEngine,
    getDeviceProfileKey: getDeviceProfileKey,
    getSurface: getSurface,
    getEffectiveSurface: getEffectiveSurface,
    setSurface: setSurface,
    getThemeMode: function () { return activeTheme().mode; },
    setThemeMode: setThemeMode,
    getLightThemeId: function () { return activeTheme().lightThemeId; },
    setLightThemeId: setLightThemeId,
    getDarkThemeId: function () { return activeTheme().darkThemeId; },
    setDarkThemeId: setDarkThemeId,
    getAccentOverride: function () { return activeTheme().accentOverride; },
    setAccentOverride: setAccentOverride,
    getAccentSwatches: function () { return ACCENT_SWATCHES.slice(); },
    importThemeJson: importThemeJson,
    exportThemeJson: exportThemeJson,
    deleteCustomTheme: deleteCustomTheme,
    getBuiltInWallpapers: getBuiltInWallpapers,
    getCustomWallpapers: getCustomWallpapers,
    getWallpaper: getWallpaper,
    setWallpaper: setWallpaper,
    getResolvedWallpaperId: getResolvedWallpaperId,
    getResolvedWallpaperUrl: getResolvedWallpaperUrl,
    getResolvedWallpaperPosition: resolveWallpaperPosition,
    isWallpaperActive: isWallpaperActive,
    isBackdropActive: isBackdropActive,
    getGlass: getGlass,
    setGlass: setGlass,
    getWebPresets: getWebPresets,
    applyWebPreset: applyWebPreset,
    getGlassPresets: getWebPresets,
    applyGlassPreset: applyWebPreset,
    getTerminalTypography: getTerminalTypography,
    setTerminalTypography: setTerminalTypography,
    getSnapshot: getSnapshot,
    restoreSnapshot: restoreSnapshot,
    resetAppearance: resetAppearance,
    syncFromServer: syncFromServer,
    saveToServer: saveToServer,
    uploadCustomWallpaper: uploadCustomWallpaper,
    deleteCustomWallpaper: deleteCustomWallpaper,
  };
})();
