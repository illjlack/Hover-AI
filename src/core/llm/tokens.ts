/**
 * token 粗略估算。
 *
 * 真实分词要加载 tokenizer，成本远大于收益——这里只用于：
 *   1. 判断稳定前缀是否够长（前缀缓存有 128 token 的最低门槛）
 *   2. 截断代码上下文时不超预算
 *   3. 日志里给个量级参考
 *
 * 系数来源：中文约 1 字 / 1.6 token，代码约 1 字符 / 3.5 token（偏保守）。
 * 高估比低估安全：低估会导致截断不足、请求超限。
 */

// 只取类型，编译后会被抹掉。这样 tokens.ts 在运行时仍然零依赖，
// 不会和 config.ts → schema.ts 的链路绕成循环 import。
import type { LayerName } from './schema.ts';

/** 判断字符是不是 CJK（中日韩统一表意文字 + 全角标点）。 */
function isCjk(codePoint: number): boolean {
  return (
    (codePoint >= 0x4e00 && codePoint <= 0x9fff) || // CJK 统一表意文字
    (codePoint >= 0x3400 && codePoint <= 0x4dbf) || // 扩展 A
    (codePoint >= 0x3000 && codePoint <= 0x303f) || // CJK 标点
    (codePoint >= 0xff00 && codePoint <= 0xffef) || // 全角字符
    (codePoint >= 0x20000 && codePoint <= 0x2a6df)  // 扩展 B
  );
}

/**
 * 估算一段文本的 token 数。
 *
 * 逐字符分类而不是整段按比例算，因为中英混排很常见（注释是中文、
 * 代码是英文），整段平均会把两种情况都算偏。
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;

  for (const char of text) {
    if (isCjk(char.codePointAt(0) ?? 0)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }

  return Math.ceil(cjk / 1.6 + other / 3.5);
}

/** 统计汉字数（用于按字数给 max_tokens 设闸，见 01 §2.0）。 */
export function countChineseChars(text: string): number {
  let count = 0;
  for (const char of text) {
    if (isCjk(char.codePointAt(0) ?? 0)) count += 1;
  }
  return count;
}

/**
 * 决定单次请求的 max_tokens。优先级：显式覆盖 > 按层取值 > 全局 cap。
 *
 * 为什么按层取值而不是全局一个数：各层字数上限差了一个数量级（40 → 600），
 * 用同一个 max_tokens 时，小层白付 token，大层被截断（截断后 JSON 必非法）。
 *
 * 为什么按层取值时还要和 cap 取 min：cap 是用户可配的开关，调小必须真的
 * 压住所有层（比如用户嫌贵调到 300，L3 也不能还按 710 发）；调大则不能
 * 反向放大（cap 调到 2000 也不该让 L3 超过它自己的 710）。两个方向都要挡住。
 *
 * 显式覆盖放最前，是因为评估/预热需要逐次指定真实值，那时的目的就是绕过层表。
 */
export function resolveMaxTokens(
  layerId: LayerName | undefined,
  override: number | undefined,
  layerMaxTokens: Readonly<Record<LayerName, number>>,
  cap: number,
): number {
  if (override !== undefined) return override;
  if (layerId !== undefined) return Math.min(layerMaxTokens[layerId], cap);
  return cap;
}
