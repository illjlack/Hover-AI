/**
 * 追问层（L4）的 prompt 组装。
 *
 * 结构来自 `03-extension-arch.md` §4.4（第 1538–1558 行）：
 *
 * ```
 * system: P0（01 的公共前缀：规则 + 术语表 + 项目简报）   ← 稳定前缀，缓存命中
 * user:   符号上下文块（SymbolKey + signature + code_body）
 *         + 已有各层内容的精简（L0 一句 + L1 两段的标题）
 *         + 最近 2 轮问答（user/assistant 成对）
 *         + 本轮问题
 * 约束:   回答 ≤300 汉字；不许出现未解释术语；不许给代码补丁（除非用户要求）
 * ```
 *
 * 三条必须守住的不变量（`03` §4.4 原文，测试逐条断言）：
 *
 * 1. **`system` 逐字等于调用方给的稳定前缀。** 本模块不往里加任何东西。理由见
 *    `03` §4.4：system 段是「稳定前缀」，只有它不变才能命中网关的前缀缓存。
 * 2. **符号上下文块只进 `user`，绝不进 `system`。** `symbol_uid` / `signature` /
 *    `code_body` 每换一个符号就变，进 system 会让前缀缓存对每次追问都不命中。
 * 3. **历史只带最近 2 轮。** 调用方负责只传 2 轮，本模块再截一次是兜底：多传的
 *    轮次会被静默丢弃，面板显示什么和发出什么就不会不一致。
 *
 * 本模块**不截断代码**：`codeBody` 是调用方用 `04` §4.3 的四档截断产出的成品，
 * 这里原样放进 user 段。在这里再截一次会把「前 40 + 后 20 + 省略标记」的结构截坏。
 *
 * 不读文件、不发请求、不 import vscode。
 */

import { countChineseChars } from '../llm/tokens.ts';

/**
 * 追问回答的汉字上限。
 *
 * **数值出处**：`docs/design/01-content-layers.md` §2.0 的 `max_tokens` 按层取值表
 * （第 156 行）：「L4 | 300 | `ceil(300 × 1.15) + 20 = 345 + 20` | **365**」。
 * 同表 L4 行的「正文汉字上限」为 300；§2.5 第 446 行（L4 模板的硬性要求）同样写
 * 「不超过 300 个汉字（含标点）」；`src/core/llm/schema.ts` 的
 * `FIELD_CHAR_LIMITS.L4.answer` 也是 300。
 *
 * 这里取的是**正文汉字上限**（300），不是 `max_tokens`（365）：本常量描述的是
 * 「回答写多少字」，token 硬闸由 LLM 客户端按 `01` §2.0 纪律 1 注入，不在本模块。
 * 本模块只引用这个数，不重新定义它（`01` §2.0 纪律 3：其他文档只引用本节）。
 */
export const FOLLOWUP_ANSWER_CHAR_LIMIT = 300;

/** 历史上限：`03` §4.4「只带最近 2 轮」。 */
const MAX_HISTORY_TURNS = 2;

/**
 * 阅读路径在 prompt 里的上限。
 *
 * 与存储上限（`core/project/types.ts` 的 `MAX_TRAIL_STEPS` = 8）分开：那 8 步是给界面
 * 显示「我走过哪」的，prompt 只引用最近 5 步——再多会把符号材料的字数预算挤掉，
 * 而更早的步骤对「这里」的指代已经没用了。
 *
 * **唯一定义**在这里，`core/project/types.ts` 与 `trail.ts` 都引用它，不各写一份。
 */
export const TRAIL_PROMPT_STEPS = 5;

/**
 * 一轮完成的问答。
 *
 * 只存文本，不存时间戳 / id：拼 prompt 只需要这两段文本，别的字段在本模块用不上
 * （会话 ID、`parent_id`、`question_hash` 属于面板与会话存储，见 `03` §4.4）。
 */
export interface FollowupTurn {
  question: string;
  answer: string;
}

/** 符号上下文块（必须放 user 段，不能进 system 段 —— 03 §4.4 明确）。 */
export interface FollowupSymbolBlock {
  /** 符号唯一标识（来自 SymbolContext / symbols 表 uid）。 */
  symbolId: string;
  /** 声明签名；缺失为 `null`。 */
  signature: string | null;
  /**
   * 已截断的函数体（由调用方用 `04` §4.3 的四档截断产出，本模块不截断）。
   * 缺失为 `null`。
   */
  codeBody: string | null;
  /** L0 一句话；未生成为 `null`。 */
  l0: string | null;
  /** L1 的段标题（只标题，不含正文）；可为空数组。 */
  l1Titles: readonly string[];
  /** 语言 ID，用于「当前语言机制」提示（`cpp` / `c` / `arkts` / `typescript`）。 */
  languageId: string;
}

/** `buildFollowupPrompt` 的输入。 */
export interface FollowupPromptInput {
  /** system 段：调用方给的稳定前缀（`01` 的 P0：规则 + 术语表 + 项目简报）。 */
  systemPrefix: string;
  /** 当前符号的上下文块。 */
  symbol: FollowupSymbolBlock;
  /** 历史轮次，**调用方负责只传最近 2 轮**；本模块再截断到 2 轮作为兜底。 */
  history: readonly FollowupTurn[];
  /** 本轮问题。 */
  question: string;
  /**
   * 阅读路径：这次阅读里在此之前看过、且**不是**当前符号的位置（从早到晚）。
   *
   * 缺省 / 空数组时 prompt 与本字段加入之前**逐字节相同**（不打印路径标题、不留空行）。
   */
  trail?: readonly FollowupTrailStep[];
  /** prompt 版本，写进 `PromptParts.meta` 供日志。 */
  promptVersion: number;
}

/**
 * 阅读路径上的一步（prompt 只需要这四样）。
 *
 * 与 `core/project/types.ts` 的 `TrailStep` 结构兼容；这里单独声明是为了让 prompt 层
 * 不依赖项目地图模块——CLI 与测试可以只给这四字段。
 */
export interface FollowupTrailStep {
  name: string;
  /** 相对工作区根的路径。 */
  relPath: string;
  /** 1-based 行号。 */
  line: number;
  /** 怎么来到这一步的（中文说法，由调用方翻译好）。 */
  from?: string;
}

/** 组装结果。 */
export interface FollowupPromptParts {
  /** 逐字等于 `input.systemPrefix`，不加任何内容（前缀缓存命中的前提）。 */
  system: string;
  /** 符号上下文块 + 已有各层精简 + 最近 2 轮 + 本轮问题 + 约束。 */
  user: string;
  meta: {
    promptVersion: number;
    /** 实际带了几轮历史。 */
    historyTurns: number;
    /** 实际带了几步阅读路径。 */
    trailSteps: number;
    /** 本轮的字符预算（`FOLLOWUP_ANSWER_CHAR_LIMIT`）。 */
    charBudget: number;
  };
}

/** 缺省值。与 `explain.ts` 同风格：`null` 与空串的处理在这里显式写出来。 */
const NO_SIGNATURE = '（无签名）';
const NO_CODE = '（无函数体）';
const NO_L0 = '（未生成）';
const NO_L1_TITLES = '（未生成）';

/** 语言 ID → 中文描述，用于「当前语言机制」提示。未知语言原样给出 ID。 */
const LANGUAGE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  cpp: 'C++',
  c: 'C',
  arkts: 'ArkTS',
  typescript: 'TypeScript',
});

/** 一轮历史拼成两行；问答都去掉首尾空白，空回答也保留标签（那是真实发生过的一轮）。 */
function renderTurn(turn: FollowupTurn, index: number): string {
  return [`第 ${index + 1} 轮 问：${turn.question.trim()}`, `第 ${index + 1} 轮 答：${turn.answer.trim()}`].join('\n');
}

/**
 * 符号上下文块。字段缺失走「填占位」而不是「删整行」：追问需要稳定的骨架，
 * 段标题固定才能让模型知道「哪一段是材料、哪一段是历史」，这一点与
 * `explain.ts` 逐段裁删的策略不同——那边是为了省 3300 汉字节预算，这边的
 * 材料本来就短（代码体已截断），删掉标签反而让模型分不清材料边界。
 */
function renderSymbolBlock(symbol: FollowupSymbolBlock): string {
  const lines: string[] = [
    '【符号上下文】',
    `符号 ID：${symbol.symbolId}`,
    `语言：${LANGUAGE_LABELS[symbol.languageId] ?? symbol.languageId}`,
    `签名：${symbol.signature ?? NO_SIGNATURE}`,
    '',
    '代码：',
    symbol.codeBody ?? NO_CODE,
    '',
    '【已看过的一层内容（只给摘要，不要重复解释）】',
    `一句话：${symbol.l0 ?? NO_L0}`,
    `角色段标题：${symbol.l1Titles.length === 0 ? NO_L1_TITLES : symbol.l1Titles.join('、')}`,
  ];
  return lines.join('\n');
}

/**
 * 阅读路径块。没有路径时返回空数组（调用方据此不打印段标题，保证逐字节不变）。
 *
 * 为什么值得占 prompt 的字数：用户问「这里为什么要把这个对象传下去」时，「这里」
 * 指的是**当前符号**，而「这个对象」的来源往往在上一步读过的函数里。只看当前符号，
 * 模型只能就代码论代码；知道前面读过谁，它才能说「上一步 `Foo::run` 里创建了它」。
 */
function renderTrailBlock(trail: readonly FollowupTrailStep[]): string[] {
  if (trail.length === 0) return [];
  const lines = ['', '【阅读路径（在这之前看过的位置，从早到晚）】'];
  trail.forEach((step, index) => {
    const from = step.from === undefined || step.from === '' ? '' : `（${step.from}）`;
    lines.push(`${index + 1}. ${step.name} — ${step.relPath}:${step.line}${from}`);
  });
  lines.push('路径的最后一项是当前符号；用户说「这里」指的就是它。');
  return lines;
}

/**
 * 组装追问 prompt（`03` §4.4）。
 *
 * `system` 原样返回 `input.systemPrefix`；所有随符号变化的内容都进 `user`。
 */
export function buildFollowupPrompt(input: FollowupPromptInput): FollowupPromptParts {
  // 兜底截断：取最后 2 轮，保持时间正序。用 slice(-N) 而不是 reverse，
  // 因为历史是时间正序的数组，slice 天然保住顺序；reverse 再 reverse 容易写错。
  const history = input.history.slice(-MAX_HISTORY_TURNS);
  const trail = (input.trail ?? []).slice(-TRAIL_PROMPT_STEPS);

  const lines: string[] = [
    renderSymbolBlock(input.symbol),
    ...renderTrailBlock(trail),
    '',
    '【已有对话（最近 2 轮，按时间正序）】',
  ];

  if (history.length === 0) {
    lines.push('（无，本轮是第一次追问）');
  } else {
    history.forEach((turn, index) => {
      lines.push(renderTurn(turn, index), '');
    });
    // 上面每轮后面多留了一个空行，去掉最后一个，避免本轮问题前出现两个空行。
    lines.pop();
  }

  lines.push(
    '',
    `用户问题：${input.question.trim()}`,
    '',
    '【硬性要求】',
    `- 不超过 ${FOLLOWUP_ANSWER_CHAR_LIMIT} 个汉字（含标点）。先给结论，再给依据。`,
    '- 只回答被问到的那个问题。用户没问的背景不要铺垫。',
    '- 如果问题超出给定材料（比如问"历史上为什么这么改"），直接说"当前材料无法回答"，',
    '  并说明需要什么信息。不要用通用知识硬答。',
    '- 如果用户的说法有误解（比如把两个概念搞混），先用一句话纠正，再回答。',
    '- 不许给代码补丁（除非用户要求）。用户没要求时只给方向，不写完整代码。',
    '- 不许出现未解释的术语；用了术语表里的词就按术语表的说法解释。',
    '',
    '【输出】只输出 JSON：',
    '{"answer": "...", "terms": ["..."]}',
  );

  return {
    system: input.systemPrefix,
    user: lines.join('\n'),
    meta: {
      promptVersion: input.promptVersion,
      historyTurns: history.length,
      trailSteps: trail.length,
      charBudget: FOLLOWUP_ANSWER_CHAR_LIMIT,
    },
  };
}

/** 从符号名里拆出「词」：CamelCase / snake_case / 命名空间 / 路径分隔符都要切。 */
function splitIdentifierParts(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0);
}

/**
 * 判断本轮问题是否与当前符号无关（用于面板提示「这个问题可能不属于当前符号」）。
 *
 * **启发式，只用于面板提示，不得据此拒绝回答。** 设计上没有任何「拒答」路径：
 * 用户的问题即使看起来跑题，也可能是他正在做的跨符号对比。判定只是让面板多一句
 * 提醒，回答照发。
 *
 * 判定依据（三条同时满足才算「可能无关」，避免误报）：
 * 1. 问题里**没有出现符号名的任何词**（整名、CamelCase 分词、去前缀的尾词）；
 * 2. 问题里**没有任何标识符痕迹**（拉丁字母、下划线、`::`、`(` 等）——
 *    有标识符说明用户在问具体代码，不算跑题；
 * 3. 问题**很短**（去标点后 ≤ 4 个汉字）：短问题多半是「这个呢？」这类泛问，
 *    没有可判断的对象；长问题总有上下文。
 */
export function looksOffTopic(question: string, symbol: FollowupSymbolBlock): boolean {
  const text = question.trim();
  if (text === '') return true;

  // 条件 2：出现拉丁字母/数字/下划线/作用域符，视为在问具体代码。
  if (/[A-Za-z0-9_]|::/u.test(text)) return false;

  // 条件 1：符号名或其分词出现在问题里。
  const parts = splitIdentifierParts(symbol.symbolId)
    .concat(splitIdentifierParts(symbol.signature ?? ''))
    .filter((part) => part.length >= 2);
  if (parts.some((part) => text.includes(part))) return false;

  // 条件 3：去掉标点后很短。
  const chinese = countChineseChars(text);
  return chinese > 0 && chinese <= 4;
}
