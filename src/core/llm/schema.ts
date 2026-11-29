/**
 * 解释结果的运行时校验。
 *
 * 模型返回 JSON 不等于 JSON 合约定。这里逐字段检查，把"格式不对"
 * 与"网络错误"分开，前者不该重试（重试大概率还是错的），后者应该。
 *
 * 字数口径有两个，语义不同，不要混用：
 * - `LAYER_CHAR_LIMITS`（旧）：每层**总字数**上限，供 `parseExplainOutput` 使用。
 * - `FIELD_CHAR_LIMITS`（新）：01 §5.1 的**每字段**上限，供 `parseLayerOutput` 使用。
 */

import { GatewayError } from './errors.ts';

export interface ExplainLayer {
  /** 本层正文 */
  text: string;
  /** 用到的术语 id 列表，可空 */
  terms: string[];
}

/** 每层总字数上限（旧口径，`parseExplainOutput` 用）。取值不得改动，其他模块依赖。 */
export const LAYER_CHAR_LIMITS = {
  L0: 40,
  L1: 120,
  L2: 320,
  L3: 600,
  L4: 300,
} as const;

export type LayerName = keyof typeof LAYER_CHAR_LIMITS;

/** 01 §5.1 每字段汉字上限（唯一来源）。与 LAYER_CHAR_LIMITS 的"每层总字数"是两个口径。 */
export const FIELD_CHAR_LIMITS = {
  L0: { text: 40 },
  L1: { what: 60, why: 60 },
  L2: { what: 70, why: 100, trap: 100, note: 50 },
  L3: { upstream: 200, itself: 200, downstream: 200 },
  L4: { answer: 300 },
} as const;

/** `parseLayerOutput` 的返回值：按该层 schema 解析出的结构化内容。 */
export interface LayerOutput {
  /** 按该层 schema 的字段，值已按字段上限截断 */
  fields: Record<string, string>;
  /** 术语 id，可能为空数组 */
  terms: string[];
  /** 被截断的字段名（供日志与 --stats） */
  truncatedFields: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 把模型输出解析成 JSON 对象，失败抛 `bad-json`。
 *
 * 模型有时会用 ```json 包一层，容错剥掉再试一次（01 §5.4）。
 * 顶层必须是对象：数组、数字、字符串都无法安全取字段，一律抛错。
 */
function parseJsonObject(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const stripped = raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
    try {
      parsed = JSON.parse(stripped);
    } catch {
      throw new GatewayError('bad-json', `模型输出不是合法 JSON：${raw.slice(0, 120)}`, {
        retryable: false,
        cause: err,
      });
    }
  }

  if (!isRecord(parsed)) {
    throw new GatewayError('bad-json', '模型输出的顶层不是 JSON 对象', { retryable: false });
  }
  return parsed;
}

/** 术语 id：非数组视为空；数组里非字符串元素过滤掉（不抛错）。 */
function readTerms(obj: Record<string, unknown>): string[] {
  const raw = obj['terms'];
  return Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string') : [];
}

/** 去掉首尾空白；超上限时截到 limit-1 再补 `…`（截断后长度恰为 limit）。 */
function truncateField(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit - 1)}…` : trimmed;
}

/**
 * 按层 schema 解析模型输出（01 §5.1 / §5.3 / §5.4）。
 *
 * 行为：
 * - 剥 ```json 围栏、要求顶层是对象；
 * - **该层 schema 的每个字段都必须存在且是非空字符串**，缺一个就抛 `bad-json`，
 *   消息里点明缺哪个字段（结构不对即使下游无法安全使用，不重试）；
 * - 超出 `FIELD_CHAR_LIMITS` 的字段截断（不算失败），字段名记入 `truncatedFields`；
 * - `terms` 非数组视为空，元素里的非字符串过滤掉。
 *
 * 与 `parseExplainOutput` 的关系：后者是 M0 遗留的单 `text` 接口，仅保留给旧调用方；
 * 新代码（T10 编排层）一律用本函数。`parseExplainOutput` 的 L0 路径直接复用本函数，
 * 非 L0 路径保留旧语义（只校验 `text`、按 `LAYER_CHAR_LIMITS` 的层总字数截断）。
 */
export function parseLayerOutput(raw: string, layer: LayerName): LayerOutput {
  const obj = parseJsonObject(raw);
  // as const 的联合字面量类型 → 统一收窄成按名字索引的表，便于遍历（noUncheckedIndexedAccess 下
  // Object.entries 给出的是 [string, number][]，不会产生 `number | undefined`）。
  const limits: Readonly<Record<string, number>> = FIELD_CHAR_LIMITS[layer];
  const fields: Record<string, string> = {};
  const truncatedFields: string[] = [];

  for (const [name, limit] of Object.entries(limits)) {
    const value = obj[name];
    if (typeof value !== 'string' || value.trim() === '') {
      throw new GatewayError('bad-json', `模型输出的 ${layer} 层缺少非空字段 ${name}`, {
        retryable: false,
      });
    }
    const finalValue = truncateField(value, limit);
    if (finalValue !== value.trim()) truncatedFields.push(name);
    fields[name] = finalValue;
  }

  return { fields, terms: readTerms(obj), truncatedFields };
}

/**
 * 解析并校验模型输出（M0 遗留接口，保留导出以免影响旧调用方）。
 *
 * 与 `parseLayerOutput` 的关系：本函数只认 `text` 一个字段、按 `LAYER_CHAR_LIMITS`
 * 的**层总字数**截断；新代码应改用 `parseLayerOutput`。L0 路径直接复用新函数
 * （L0 的字段 schema 就是 `text`，且 40 字两个口径取值相同），其余层保留旧语义。
 *
 * 超出字数上限**不算失败**——模型多写几个字是常见的，直接截断比
 * 抛错让用户看不到内容要好。但结构不对（不是对象、缺字段、类型错）
 * 必须抛错，因为下游无法安全使用。
 */
export function parseExplainOutput(raw: string, layer: LayerName): ExplainLayer {
  if (layer === 'L0') {
    const output = parseLayerOutput(raw, 'L0');
    return { text: output.fields['text'] ?? '', terms: output.terms };
  }

  const obj = parseJsonObject(raw);
  const text = obj['text'];
  if (typeof text !== 'string' || text.trim() === '') {
    throw new GatewayError('bad-json', '模型输出缺少非空的 text 字段', { retryable: false });
  }

  return { text: truncateField(text, LAYER_CHAR_LIMITS[layer]), terms: readTerms(obj) };
}
