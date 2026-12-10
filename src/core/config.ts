/**
 * 运行时配置。CLI 用命令行参数覆盖，扩展用 VS Code 设置覆盖。
 *
 * 只放"影响行为"的参数；凭据单独在 credentials.ts 处理，避免混在一起
 * 被日志打出来。
 */

import type { LayerName } from './llm/schema.ts';

export interface RuntimeConfig {
  baseUrl: string;
  model: string;
  provider?: 'openai';
  /**
   * 每层输出上限（按层注入，见 doc 01 §2.0）。数值的唯一来源是 doc 01 §2.0，
   * 这里必须与之一致：L0=66 / L1=158 / L2=388 / L3=710 / L4=365。
   * 绝不要改回单一全局值——L2/L3 会被截断，截断后 JSON 必非法（K2 的根因）。
   */
  layerMaxTokens: Readonly<Record<LayerName, number>>;
  /**
   * 全局输出上限（cap，只封顶不设定值）。实际注入 = min(该层 layerMaxTokens, 本值)。
   * 必须 ≥ 最高层（L3 = 710）；按 doc 01 §2.0 取 800。
   */
  maxOutputTokens: number;
  temperature: number;
  /**
   * 单次请求**输入侧**（system + user 消息）的 token 上限，超过即拒绝发送。
   *
   * 为什么需要它：输出侧一直有 `layerMaxTokens` + `maxOutputTokens` 两层闸，输入侧
   * 却没有任何闸。审计时（2026-11-29 探针，`extract.ts` 尚未加 namespace 摘要上限）
   * 在 `graphic_2d` 的 `rs_render_node.cpp`（5,474 行）上悬停 `namespace OHOS`，
   * L2 prompt 达 207,505 字符 ≈ 59,819 tokens（最坏一次 38 万字 ≈ 109k tokens）。
   * 该模型的上下文窗口大小在 `docs/VERIFIED-FACTS.md` 里没有记录，而这种量级可能
   * 直接超出上下文、或把延迟/成本推到不可接受的水平，原代码会把它原样发出去。
   *
   * 今天 `extract.ts` 已给 namespace 加了「最多列 8 个成员」的摘要（并发改动，
   * `NAMESPACE_MAX_ITEMS`），同类 prompt 回落到 ~1.2k tokens。**但这不代表护栏多余**，
   * 两者管的是不同的失败面：
   *   - `extract.ts` 的上限管的是「单个符号的 `code_body` 有多大」——按符号形状
   *     （namespace / 结构体 / 函数）分别收紧，不知道这条 prompt 最终拼出来多大；
   *   - 本闸管的是「**整条 prompt 拼起来**有没有超」——system + user + 术语块 +
   *     调用方名单 + 未来新注入的任何材料加总后的那一个数。前者的每次改动都可能
   *     在某个边缘形状上留下漏洞（换个符号类型、换层、多注入一段），后者不看来源，
   *     只认总量。
   *   - 且 `maxPromptTokens` 是**用户可配**的最终防线：真实模型窗口一旦确认，运维
   *     可以在设置里把它调到窗口之下，不必等某个提取规则的发布。
   *
   * 默认值 8192 的来历与边界（**不是实测值，是保守估计**）：
   * - 当前树上 L2/L3 的正常 prompt 最大约 1,900 tokens（`Init` 这类大函数）；
   * - 审计期的病态样例从 17,253 起跳到 59,819；
   * - 8192 对当前最大 prompt 留 ~4 倍余量，又远低于审计期病态档的下沿。
   * - **该模型的真实上下文窗口本仓库没有实测依据**，所以这个默认值不是标定结果。
   *   确认窗口大小后应据此重新取值，而不是把它当成「模型能装多少」。
   *
   * `<= 0` 表示关闭护栏（只用于输入侧标定实验，日常配置不要这样设）。
   */
  maxPromptTokens: number;
  /** 请求超时，毫秒 */
  timeoutMs: number;
  /** 5xx / 超时的最大重试次数 */
  maxRetries: number;
  /** 稳定前缀的最小 token 数，低于此值前缀缓存不生效（实测 136 起步） */
  minCacheablePrefixTokens: number;
}

export const DEFAULT_CONFIG: Readonly<RuntimeConfig> = Object.freeze({
  baseUrl: 'http://gateway.example.invalid',
  model: 'deepseek-v4.1-flash',
  layerMaxTokens: Object.freeze({
    L0: 66, L1: 158, L2: 388, L3: 710, L4: 365,
  }),
  maxOutputTokens: 800,
  temperature: 0.2,
  // 保守估计，无实测依据：见 `RuntimeConfig.maxPromptTokens` 的注释。
  maxPromptTokens: 8192,
  timeoutMs: 20_000,
  maxRetries: 2,
  minCacheablePrefixTokens: 128,
});

/** 合并默认值与覆盖项，忽略 undefined。 */
export function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  const defined = Object.entries(overrides).filter(([, value]) => value !== undefined);
  return { ...DEFAULT_CONFIG, ...Object.fromEntries(defined) };
}

export const DEFAULT_OPENAI_MODEL = 'gpt-4.1-mini';

export function openAiRuntime(config: RuntimeConfig, model: string): RuntimeConfig {
  return { ...config, provider: 'openai', baseUrl: 'https://api.openai.com', model };
}

/* ------------------------------------------------------------------ */
/* 扩展侧设置（hoverAi.*）的纯数据形态                                   */
/* ------------------------------------------------------------------ */

/**
 * 扩展侧设置（`hoverAi.*`）的纯数据形态，不含 vscode 类型。
 *
 * 字段、默认值与描述的唯一来源是 `docs/design/03-extension-arch.md` §7.3；
 * 数值范围（min/max）来自 `05-engineering.md` §2.2 的 `package.json` 片段，
 * 规格未写范围的项在 `SETTINGS_RANGES` 里逐项注明「规格未写，按 X 取」。
 *
 * 为什么单独定义而不复用 `RuntimeConfig`：`RuntimeConfig` 只含「影响请求行为」的
 * 参数（`core/llm/client.ts` 消费），而这里的设置包含 UI 行为、预算、日志等
 * 扩展侧设置，二者不是同一层。映射在 `src/vscode/settings.ts` 的 `toRuntimeConfig`。
 */
export interface HoverSettings {
  enabled: boolean;
  /** 允许显式追问查询受信任工作区的当前工程；关闭时停用所有额外源码查询。 */
  followupTools: boolean;
  /** 初次选区讲解的单独查询许可，默认关闭。 */
  selectionContextTools: boolean;
  enabledLanguages: string[];
  baseUrl: string;
  model: string;
  authMode: 'secretStorage' | 'configFile' | 'env';
  maxOutputTokens: number;
  temperature: number;
  hoverDelayMs: number;
  hardTimeoutMs: number;
  hoverMaxLines: number;
  /**
   * 悬停卡片是否走极简形态（`render.ts` 的 `renderHoverCompact`）。默认 `true`。
   *
   * 为什么需要这个开关：极简形态把默认 hover 压到最多 5 行（符号名与种类、一句话
   * 概括、clangd 声明原文、可点的「定义」、底部「详细解释 / 相关调用」两个入口），
   * 对「扫一眼」是改进，但对已经习惯完整版（L0 + L1 + 术语脚注 + 四条命令链接）的
   * 用户是**净损失**——他们要多点一次才能看到原来一眼就有的内容。这类「形态取舍」
   * 没有普适最优，只能让用户自己选。默认极简，是因为 `01` §5.2 的 hover 高度预算
   * 本来就只有 5–10 行，铺满它才是非常态。
   *
   * 关掉（`false`）时行为回到改造前的完整版：`hover.ts` 走 `renderHoverModel`，
   * `hoverMaxLines` 等既有配置全部照旧生效。
   */
  hoverCompact: boolean;
  prefetchDelayMs: number;
  dailyCallLimit: number;
  monthlyCallLimit: number;
  warmupConcurrency: number;
  warmupIntervalMs: number;
  logLevel: 'off' | 'error' | 'warn' | 'info' | 'debug';
  cacheTtlDays: number;
  cacheMaxMb: number;
}

export function readingContextAllowed(
  settings: Pick<HoverSettings, 'followupTools' | 'selectionContextTools'>,
  entryPoint: 'selection' | 'followup' | 'history',
  scope: { trusted: boolean; live: boolean; current: boolean },
): boolean {
  return scope.trusted && scope.live && scope.current && settings.followupTools
    && (entryPoint === 'followup' || (entryPoint === 'selection' && settings.selectionContextTools));
}

/** `authMode` 的合法取值（与 05 §2.2 的 `enum` 一致）。 */
export const AUTH_MODES = Object.freeze(['secretStorage', 'configFile', 'env'] as const);

/** `logLevel` 的合法取值（与 05 §2.2 的 `enum` 一致）。 */
export const LOG_LEVELS = Object.freeze(['off', 'error', 'warn', 'info', 'debug'] as const);

/**
 * 默认值：逐项抄自 03 §7.3（表中 18 项，`layerMaxTokens` 不在此结构内）。
 * 后续新增的开关以本文件和 `package.json` 的清单为准。
 * 数组在运行时冻结，避免下游就地 push 污染默认值。
 */
export const DEFAULT_HOVER_SETTINGS: Readonly<HoverSettings> = Object.freeze({
  enabled: true,
  followupTools: true,
  selectionContextTools: false,
  // 运行时已冻结；接口类型按规格保持 `string[]`，故此处需要一次断言。
  enabledLanguages: Object.freeze(['cpp', 'c']) as unknown as string[],
  baseUrl: 'http://gateway.example.invalid',
  model: 'deepseek-v4.1-flash',
  authMode: 'secretStorage',
  maxOutputTokens: 800,
  temperature: 0.2,
  hoverDelayMs: 0,
  hardTimeoutMs: 2500,
  hoverMaxLines: 0,
  // 默认极简：见 `HoverSettings.hoverCompact` 的注释（裸 hover 只出三行）。
  hoverCompact: true,
  prefetchDelayMs: 500,
  dailyCallLimit: 1500,
  monthlyCallLimit: 20_000,
  warmupConcurrency: 4,
  warmupIntervalMs: 1100,
  logLevel: 'info',
  cacheTtlDays: 30,
  cacheMaxMb: 1024,
});

/** 一条 clamp / 回退记录。调用方（状态栏 tooltip、日志）只需要这几个字段。 */
export interface ClampNotice {
  /** 设置键名（`hoverAi.*` 的后半段，如 `temperature`）。 */
  key: string;
  /** 读到的原始值（可能是任意类型）。 */
  given: unknown;
  /** 实际采用的值。 */
  used: unknown;
  /** 为什么改（越界 / 类型不对 / 取值不在枚举内等），中文，可直接展示。 */
  reason: string;
}

/** 数值项的范围。`integer` 为 true 时非整数也按越界处理（clamp 到最近的边界）。 */
export interface NumberRange {
  min: number;
  max: number;
  integer: boolean;
}

/**
 * 数值项的范围表。来源逐项标注；`规格未写` 的项按其语义取保守范围。
 *
 * 注意 `hoverMaxLines`：05 §2.2 的 `package.json` 没有 min/max（默认 `0` 表示按字号
 * 自动算），但 03 §7.2 要求用户显式填的行数也要被 clamp 到 1..30，防止 9999 撑爆卡片。
 *
 * **导出**是为了让 `test/unit/config-manifest-consistency.test.ts` 逐项比对
 * `package.json` 的 `minimum`/`maximum`：03 §7.3 把「UI 允许、运行时却压」点名成
 * 最难解释的一类问题，两侧数值必须同源。导出不改变任何运行时行为。
 */
export const SETTINGS_RANGES: Readonly<Record<NumberSettingKey, NumberRange>> = Object.freeze({
  // 05 §2.2：minimum 100 / maximum 2000。
  maxOutputTokens: Object.freeze({ min: 100, max: 2000, integer: true }),
  // 05 §2.2：minimum 0 / maximum 1。
  temperature: Object.freeze({ min: 0, max: 1, integer: false }),
  // 05 §2.2：minimum 0 / maximum 3000。
  hoverDelayMs: Object.freeze({ min: 0, max: 3000, integer: true }),
  // 05 §2.2：minimum 1000 / maximum 10000。
  hardTimeoutMs: Object.freeze({ min: 1000, max: 10_000, integer: true }),
  // 规格未写（05 §2.2 无 min/max），按 03 §7.2 的 1..30 显式覆盖上限取；0 = 自动。
  hoverMaxLines: Object.freeze({ min: 0, max: 30, integer: true }),
  // 05 §2.2：minimum 0 / maximum 5000。
  prefetchDelayMs: Object.freeze({ min: 0, max: 5000, integer: true }),
  // 规格未写，按「0 = 全部禁止网关调用（只允许缓存命中）」取，上限取一百万防溢出。
  dailyCallLimit: Object.freeze({ min: 0, max: 1_000_000, integer: true }),
  // 规格未写，口径同 dailyCallLimit。
  monthlyCallLimit: Object.freeze({ min: 0, max: 10_000_000, integer: true }),
  // 05 §2.2：minimum 1 / maximum 4。
  warmupConcurrency: Object.freeze({ min: 1, max: 4, integer: true }),
  // 规格未写，按「100ms 是保持节流意义的下限、60s 是上限」取（发号节奏失控即前缀缓存失效）。
  warmupIntervalMs: Object.freeze({ min: 100, max: 60_000, integer: true }),
  // 规格未写，按「至少 1 天、最多 10 年」取。
  cacheTtlDays: Object.freeze({ min: 1, max: 3650, integer: true }),
  // 05 §2.2：minimum 64；上限取 02 §3.5 的 2 GB 软上限。
  cacheMaxMb: Object.freeze({ min: 64, max: 2048, integer: true }),
});

/**
 * `HoverSettings` 中所有 number 字段的键名。
 *
 * 导出供清单一致性测试按 `NumberSettingKey` 索引 `SETTINGS_RANGES` 与 `package.json`。
 */
export type NumberSettingKey = {
  [K in keyof HoverSettings]: HoverSettings[K] extends number ? K : never;
}[keyof HoverSettings];

/** 全部数值项键名，供遍历使用（顺序稳定，便于测试与日志对比）。 */
export const HOVER_NUMBER_KEYS: readonly NumberSettingKey[] = Object.freeze([
  'maxOutputTokens',
  'temperature',
  'hoverDelayMs',
  'hardTimeoutMs',
  'hoverMaxLines',
  'prefetchDelayMs',
  'dailyCallLimit',
  'monthlyCallLimit',
  'warmupConcurrency',
  'warmupIntervalMs',
  'cacheTtlDays',
  'cacheMaxMb',
]);

/** 是否为合法的非空字符串（字符串项的唯一校验）。 */
function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** 数值项的单个解析结果。 */
interface ParsedNumber {
  value: number;
  notice?: ClampNotice;
}

/**
 * 解析一个数值项：类型不对 → 默认值 + notice；越界 → clamp + notice；正好合法 → 原样。
 * **绝不抛错**（03 §7.3 的硬要求）。
 */
function normalizeNumber(key: NumberSettingKey, given: unknown): ParsedNumber {
  const fallback = DEFAULT_HOVER_SETTINGS[key];
  if (typeof given !== 'number' || !Number.isFinite(given)) {
    return {
      value: fallback,
      notice: {
        key,
        given,
        used: fallback,
        reason: typeof given === 'number' ? '不是有限数值，已用默认值' : '类型不是 number，已用默认值',
      },
    };
  }

  const range = SETTINGS_RANGES[key];
  let used = given;
  if (range.integer && !Number.isInteger(given)) {
    // 先按最近整数取整，再走一次范围判定（取整本身也算一次修正）。
    used = Math.round(given);
  }
  if (used < range.min) used = range.min;
  else if (used > range.max) used = range.max;

  if (used === given) return { value: used };
  return {
    value: used,
    notice: {
      key,
      given,
      used,
      reason: `超出范围 ${range.min}–${range.max}${range.integer ? '（整数）' : ''}，已按 ${used} 使用`,
    },
  };
}

/** 枚举项解析：只接受集合内的字符串，否则回退默认值 + notice。 */
function normalizeEnum<T extends string>(key: string, given: unknown, allowed: readonly T[], fallback: T): { value: T; notice?: ClampNotice } {
  if (typeof given === 'string' && (allowed as readonly string[]).includes(given)) {
    return { value: given as T };
  }
  return {
    value: fallback,
    notice: {
      key,
      given,
      used: fallback,
      reason: `取值必须是 ${allowed.join(' / ')} 之一，已用默认值`,
    },
  };
}

/** 布尔项解析：只接受 true / false，否则回退默认值 + notice（与数值项同一套语义）。 */
function normalizeBoolean(
  key: 'enabled' | 'hoverCompact' | 'selectionContextTools',
  given: unknown,
): { value: boolean; notice?: ClampNotice } {
  const fallback = DEFAULT_HOVER_SETTINGS[key];
  if (typeof given === 'boolean') return { value: given };
  return {
    value: fallback,
    notice: {
      key,
      given,
      used: fallback,
      reason: '类型不是 boolean，已用默认值',
    },
  };
}

/**
 * 把读到的原始值整理成 `HoverSettings`。
 *
 * 规则（03 §7.3）：
 * - 缺省（`undefined`）→ 用默认值，**不记录 notice**（没设置不是错误）；
 * - 类型不对 / 越界 / 枚举值非法 → 修正为默认值或边界值，**记录一条 notice**；
 * - 任何输入都**不抛错**。
 *
 * 纯函数：不读写 vscode，可离线单测。
 */
export function normalizeHoverSettings(
  raw: Partial<Record<keyof HoverSettings, unknown>>,
): { settings: HoverSettings; notices: ClampNotice[] } {
  const notices: ClampNotice[] = [];

  const take = <T>(parsed: { value: T; notice?: ClampNotice }): T => {
    if (parsed.notice !== undefined) notices.push(parsed.notice);
    return parsed.value;
  };

  // ---- 布尔 ----
  // `enabled` 与 `hoverCompact` 共用同一个解析器与同一套 notice 语义；新增布尔项时
  // 只需在这里多一行，不要另抄一份 `typeof === 'boolean'` 判断。
  const enabled = take(
    raw.enabled === undefined ? { value: DEFAULT_HOVER_SETTINGS.enabled } : normalizeBoolean('enabled', raw.enabled),
  );
  const hoverCompact = take(
    raw.hoverCompact === undefined
      ? { value: DEFAULT_HOVER_SETTINGS.hoverCompact }
      : normalizeBoolean('hoverCompact', raw.hoverCompact),
  );

  // 追问默认开启；遇到非布尔的显式覆盖时保守关闭并记 notice。
  // 不把非布尔值（例如字符串 "false"）当假值用：`Boolean('false')` 是 true，
  // 那种「看起来关了其实没关」的静默行为正是这一层要防的。
  const rawFollowupTools = raw.followupTools;
  let followupTools = DEFAULT_HOVER_SETTINGS.followupTools;
  if (rawFollowupTools !== undefined) {
    if (typeof rawFollowupTools === 'boolean') {
      followupTools = rawFollowupTools;
    } else {
      followupTools = false;
      notices.push({
        key: 'followupTools',
        given: rawFollowupTools,
        used: false,
        reason: '类型不是 boolean，已关闭额外源码查询',
      });
    }
  }

  const selectionContextTools = take(
    raw.selectionContextTools === undefined ? { value: DEFAULT_HOVER_SETTINGS.selectionContextTools }
      : normalizeBoolean('selectionContextTools', raw.selectionContextTools),
  );

  // ---- 字符串数组 ----
  const rawLanguages = raw.enabledLanguages;
  let enabledLanguages: string[] = [...DEFAULT_HOVER_SETTINGS.enabledLanguages];
  if (rawLanguages !== undefined) {
    if (Array.isArray(rawLanguages)) {
      const strings = rawLanguages.filter((item): item is string => typeof item === 'string');
      enabledLanguages = strings;
      if (strings.length !== rawLanguages.length) {
        notices.push({
          key: 'enabledLanguages',
          given: rawLanguages,
          used: strings,
          reason: '数组中有非字符串项，已丢弃',
        });
      }
    } else {
      notices.push({
        key: 'enabledLanguages',
        given: rawLanguages,
        used: enabledLanguages,
        reason: '类型不是 string[]，已用默认值',
      });
    }
  }

  // ---- 字符串 ----
  const normalizeText = (key: 'baseUrl' | 'model'): string => {
    const given = raw[key];
    if (given === undefined) return DEFAULT_HOVER_SETTINGS[key];
    if (isNonEmptyString(given)) return given;
    notices.push({
      key,
      given,
      used: DEFAULT_HOVER_SETTINGS[key],
      reason: '必须是非空字符串，已用默认值',
    });
    return DEFAULT_HOVER_SETTINGS[key];
  };
  const baseUrl = normalizeText('baseUrl');
  const model = normalizeText('model');

  // ---- 枚举 ----
  const authMode = take(
    raw.authMode === undefined
      ? { value: DEFAULT_HOVER_SETTINGS.authMode }
      : normalizeEnum('authMode', raw.authMode, AUTH_MODES, DEFAULT_HOVER_SETTINGS.authMode),
  );
  const logLevel = take(
    raw.logLevel === undefined
      ? { value: DEFAULT_HOVER_SETTINGS.logLevel }
      : normalizeEnum('logLevel', raw.logLevel, LOG_LEVELS, DEFAULT_HOVER_SETTINGS.logLevel),
  );

  // ---- 数值（顺序与 HOVER_NUMBER_KEYS 一致）----
  const numbers = {} as Record<NumberSettingKey, number>;
  for (const key of HOVER_NUMBER_KEYS) {
    const given = raw[key];
    numbers[key] = take(given === undefined ? { value: DEFAULT_HOVER_SETTINGS[key] } : normalizeNumber(key, given));
  }

  return {
    settings: {
      enabled,
      followupTools,
      selectionContextTools,
      enabledLanguages,
      baseUrl,
      model,
      authMode,
      maxOutputTokens: numbers.maxOutputTokens,
      temperature: numbers.temperature,
      hoverDelayMs: numbers.hoverDelayMs,
      hardTimeoutMs: numbers.hardTimeoutMs,
      hoverMaxLines: numbers.hoverMaxLines,
      hoverCompact,
      prefetchDelayMs: numbers.prefetchDelayMs,
      dailyCallLimit: numbers.dailyCallLimit,
      monthlyCallLimit: numbers.monthlyCallLimit,
      warmupConcurrency: numbers.warmupConcurrency,
      warmupIntervalMs: numbers.warmupIntervalMs,
      logLevel,
      cacheTtlDays: numbers.cacheTtlDays,
      cacheMaxMb: numbers.cacheMaxMb,
    },
    notices,
  };
}

/** 悬停行数公式的自动区间（03 §7.2：`autoLines` 的理论区间 6–14）。 */
export const AUTO_HOVER_LINES_MIN = 6;
export const AUTO_HOVER_LINES_MAX = 14;

/** 用户显式填写的 `hoverMaxLines` 的合法区间（03 §7.2：`0` 以外的正数视为覆盖）。 */
export const HOVER_MAX_LINES_MIN = 1;
export const HOVER_MAX_LINES_MAX = 30;

/** 公式里 `fontSize` 非法时的回退字号（03 §7.2 的默认 `editor.fontSize`）。 */
export const DEFAULT_EDITOR_FONT_SIZE = 14;

/**
 * 03 §7.2 的字号公式（**唯一来源，不要在其他地方硬编码行数**）：
 *
 * ```ts
 * const lineHeight = Math.ceil(fontSize * 1.5);
 * const usablePx   = 220;
 * const autoLines  = Math.min(14, Math.max(6, Math.floor(usablePx / lineHeight)));
 * const maxLines   = cfgMaxLines > 0 ? cfgMaxLines : autoLines;
 * ```
 *
 * 两处附加约束：
 * 1. `cfgMaxLines > 0` 时用用户值，但仍 clamp 到 1..30（防止用户填 9999）；
 *    `cfgMaxLines <= 0`、NaN 时走自动值（规格的 `0` = 自动）。
 * 2. `fontSize` 非法（<= 0、NaN、Infinity）时按 14 处理——公式本身是纯函数，
 *    没有 notice 通道，所以可选的第三个参数用来接收这条记录；不传则静默回退。
 *
 * @param cfgMaxLines `hoverAi.hoverMaxLines` 的已归一化值
 * @param fontSize `editor.fontSize`
 * @param notices 可选；非空时会追加「fontSize 非法」与「hoverMaxLines 被 clamp」的记录
 */
export function computeHoverMaxLines(cfgMaxLines: number, fontSize: number, notices?: ClampNotice[]): number {
  const fontSizeValid = Number.isFinite(fontSize) && fontSize > 0;
  const safeFontSize = fontSizeValid ? fontSize : DEFAULT_EDITOR_FONT_SIZE;
  if (!fontSizeValid && notices !== undefined) {
    notices.push({
      key: 'editor.fontSize',
      given: fontSize,
      used: safeFontSize,
      reason: '字号必须是大于 0 的有限数值，已按 14 计算',
    });
  }

  const lineHeight = Math.ceil(safeFontSize * 1.5);
  const usablePx = 220;
  const autoLines = Math.min(AUTO_HOVER_LINES_MAX, Math.max(AUTO_HOVER_LINES_MIN, Math.floor(usablePx / lineHeight)));

  if (cfgMaxLines > 0) {
    const used = Math.min(HOVER_MAX_LINES_MAX, Math.max(HOVER_MAX_LINES_MIN, Math.floor(cfgMaxLines)));
    if (used !== cfgMaxLines && notices !== undefined) {
      notices.push({
        key: 'hoverMaxLines',
        given: cfgMaxLines,
        used,
        reason: `显式行数必须落在 ${HOVER_MAX_LINES_MIN}–${HOVER_MAX_LINES_MAX}，已按 ${used} 使用`,
      });
    }
    return used;
  }
  return autoLines;
}
