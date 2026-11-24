/**
 * 设计 token —— 单一真源
 * 所有颜色/间距/圆角/字号都从这里取，禁止在组件里写魔法值。
 */

export const theme = {
  color: {
    // 主色：琥珀。暖调，家居感，刻意避开企业蓝
    primary: '#E8843C',
    primaryDark: '#C96823',
    primarySoft: '#FDF0E4',

    bg: '#FAF8F5',        // 暖白，不是纯白
    card: '#FFFFFF',
    border: '#EDE9E4',

    text: '#1C1917',
    textMuted: '#78716C',
    textFaint: '#A8A29E',

    success: '#4A9D6B',
    warning: '#D97706',
    danger: '#DC2626',

    // 深色模式：晚上翻箱子必须有
    darkBg: '#17150F',
    darkCard: '#242019',
    darkBorder: '#332E26',
    darkText: '#F5F3F0',
    darkTextMuted: '#A8A29E',
  },

  radius: { sm: 10, md: 14, lg: 16, xl: 20, full: 999 },

  space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 },

  font: {
    h1: { fontSize: 28, fontWeight: '600' as const, letterSpacing: -0.4 },
    h2: { fontSize: 22, fontWeight: '600' as const, letterSpacing: -0.2 },
    h3: { fontSize: 17, fontWeight: '600' as const },
    body: { fontSize: 15, fontWeight: '400' as const },
    cap: { fontSize: 13, fontWeight: '400' as const },
    tiny: { fontSize: 11, fontWeight: '500' as const },
  },

  /** 只保留两处动效时长，其余一律静态 */
  motion: { drawer: 280, expand: 200 },
} as const;

/** 深色模式取值（用 useColorScheme 切换） */
export function palette(dark: boolean) {
  return dark
    ? {
        bg: theme.color.darkBg,
        card: theme.color.darkCard,
        border: theme.color.darkBorder,
        text: theme.color.darkText,
        textMuted: theme.color.darkTextMuted,
        textFaint: '#6B6156',
        primary: theme.color.primary,
        primarySoft: '#3A2A1A',
        danger: theme.color.danger,
        success: theme.color.success,
        warning: theme.color.warning,
      }
    : {
        bg: theme.color.bg,
        card: theme.color.card,
        border: theme.color.border,
        text: theme.color.text,
        textMuted: theme.color.textMuted,
        textFaint: theme.color.textFaint,
        primary: theme.color.primary,
        primarySoft: theme.color.primarySoft,
        danger: theme.color.danger,
        success: theme.color.success,
        warning: theme.color.warning,
      };
}

export type Palette = ReturnType<typeof palette>;

/** 图片上的渐变遮罩：让白色文字在任何照片上都可读 */
export const PHOTO_OVERLAY = ['transparent', 'rgba(0,0,0,0.55)'] as const;

export const CATEGORIES = [
  '线材', '电源', '工具', '衣物', '文件', '药品',
  '食品', '厨具', '电子', '洗护', '文具', '其他',
] as const;
