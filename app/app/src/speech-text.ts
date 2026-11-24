/**
 * 口语文本处理（纯函数，不依赖任何原生模块）
 *
 * 单独放在这里是为了能被单元测试直接 import——
 * speech.ts 会引入 expo-speech-recognition 原生模块，
 * 在 Node 里跑不起来。
 */

/**
 * 把一段口语拆成多件物品
 *
 * 用户会这样说：
 *   「护照、户口本、身份证」
 *   「螺丝刀 扳手 还有卷尺」
 *   「三件 T 恤」
 *
 * 策略：先按标点和连接词切；如果切出来还是很长的一段
 * （比如「螺丝刀 扳手 还有卷尺」按空格说的），再按空格切。
 * 宁可多一行让用户删，也别漏掉东西。
 */
export function splitSpokenItems(text: string): string[] {
  let s = text.trim();
  if (!s) return [];

  // 1. 标点即分隔
  s = s.replace(/[，,。；;、]/g, '|');
  // 2. 口语连接词即分隔（「和平」这类词里的「和」不算）
  s = s.replace(/还有|以及|然后|再加上|和(?![平])/g, '|');

  /** 去掉量词前缀、语气词 */
  const clean = (raw: string): string =>
    raw
      .trim()
      .replace(
        /^(一|两|三|四|五|六|七|八|九|十|\d+)\s*(个|件|只|把|张|本|盒|条|根|套|台|瓶|袋)?\s*/u,
        '',
      )
      .replace(/^[的地得]\s*/, '')
      .replace(/^(还有|以及|然后)\s*/u, '')
      .trim();

  const parts = s
    .split('|')
    .map(clean)
    .filter((p) => p.length > 0 && p.length <= 200);

  // 3. 某一段仍然很长且有空格，说明用户是按停顿说的，再拆一次
  const expanded: string[] = [];
  for (const p of parts) {
    if (/\s/.test(p) && p.length > 4) {
      const sub = p
        .split(/\s+/)
        .map(clean)
        .filter((x) => x.length > 0);
      if (sub.length > 1) {
        expanded.push(...sub);
        continue;
      }
    }
    expanded.push(p);
  }

  return expanded;
}

/**
 * 从口语里猜分类
 *
 * 顺序很重要：越具体的规则越靠前。
 * 早期版本里「盘」同时命中「硬盘」和「盘（餐具）」，
 * 导致「移动硬盘」被判成厨具。现在用具名匹配 + 存储类优先排除。
 */
export function guessCategory(text: string): string {
  const t = text.toLowerCase();

  // 存储类优先：硬盘/光盘 不是餐具，必须先判掉
  if (/硬盘|u盘|优盘|光盘|移动盘|固态盘/.test(t)) return '电子';

  const rules: [RegExp, string][] = [
    [/数据线|充电线|网线|转接|hdmi|线材/, '线材'],
    [/充电头|充电器|电源|电池|充电宝|插座/, '电源'],
    [/键盘|鼠标|显示器|路由|相机|耳机|电脑|手机|平板|音箱/, '电子'],
    [/螺丝刀|扳手|钳子|锤子|卷尺|工具|电钻|螺丝/, '工具'],
    [/衣|裤|裙|袜|外套|毛衣|羽绒|围巾/, '衣物'],
    [/护照|户口|身份证|证件|合同|发票|文件|档案/, '文件'],
    [/药|创可贴|感冒|退烧|维生素/, '药品'],
    [/米|油|盐|酱|零食|饼干|咖啡|茶|面/, '食品'],
    // 餐具：用具体词而不是单字「盘」，避免误伤存储类
    [/锅|碗|筷|铲|勺|盘子|餐盘|托盘|保鲜|餐具|菜刀|案板/, '厨具'],
    [/洗发|沐浴|牙膏|牙刷|纸巾|洗衣|肥皂/, '洗护'],
    [/笔|本子|橡皮|尺子|胶带|订书/, '文具'],
  ];

  for (const [re, cat] of rules) if (re.test(t)) return cat;
  return '其他';
}
