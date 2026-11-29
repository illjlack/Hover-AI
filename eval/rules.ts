/**
 * 评估集的**规则检查**（05 §5.2 第一层；纯函数，无 I/O、无网络）。
 *
 * 规则的**唯一权威**是 `docs/design/01-content-layers.md` §7.3（下面简称 01 §7.3）。
 * 本文件只实现、引用，不另立一套；任何数值（字段上限、每层阈值、黑名单）都从
 * 权威处取，**不在这里重抄**：
 *
 * - 字段集合与每字段上限：`FIELD_CHAR_LIMITS`（`src/core/llm/schema.ts`，01 §5.1）；
 * - 每层未解释专名阈值（分子计）：`UNEXPLAINED_NOUN_THRESHOLDS`，取值来自 01 §7.3 ② 规则 7；
 * - 固定黑名单：`PROPER_NOUN_BLACKLIST`，取值来自 01 §7.3 ② 规则 5。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 一、字数口径（为什么这样数，必须与现有实现一致）
 * ─────────────────────────────────────────────────────────────────────────
 * 01 §5.1 写的是「每字段上限（汉字）」，但 `src/core/llm/schema.ts` 的
 * `parseLayerOutput` 实际用 `truncateField()` 判超长：先 `text.trim()`，再比较
 * `trimmed.length > limit`，即 **JS 字符串的 UTF-16 码元个数**（一个常用汉字 = 1，
 * 一个 emoji / 增补平面字符 = 2）。评估器如果把口径换成「真实汉字数」，就会出现
 * 「运行时被截断、评估却说没超」的两套尺子。故本文件**逐字复用同一口径**：
 * `value.trim().length`。改口径必须同时改 `schema.ts`，不能只改这里。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 二、检查项与固定顺序
 * ─────────────────────────────────────────────────────────────────────────
 * `checks` 的顺序固定（报告按此对齐）：
 *   1. `schema 合法性`        —— 01 §7.3 ①
 *   2. `未解释专名数`          —— 01 §7.3 ②
 *   3. `标识符存在性`          —— 01 §7.3 ③ 的可机器化部分（05 §5.2「最重要的一条」）
 *   4. `禁用词`                —— 05 §5.2 第一层
 *   5. `禁述项（mustNotClaim）` —— 05 §5.1 `expect`（事实错误检查，判据见文件头五）
 *   6. `必提关键词（mustMention）` —— 05 §5.1 `expect`（弱约束）
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三、几处必须写明的口径（逐条对应 01 §7.3 的规则，报告里也会列）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **「专名」**＝大驼峰 / 全大写 / 含下划线的 **ASCII 标识符**（规则 1）。中文、
 *    标点、普通英文单词不参与；单字符不参与；小驼峰（`newFrame`）不参与。
 * 2. **判定单位是「(专名, 首次出现的那一句)」，不是出现次数**（规则 2）。首次出现
 *    之后重复出现不再计数。
 * 3. **「已解释」的机械判据**，按顺序判，先判枚举形式（规则 3 原文列举的），
 *    都不中再判「连续汉字」兜底（2026-11-27 指挥官裁定，见下）：
 *    ① 专名后**紧跟**括号注（`Foo（……）` / `Foo(...)`），括号内至少含一个汉字；
 *    ② 专名后**紧跟**「，也叫…」「，即…」「，用来…」（含半角逗号变体），且后续至少含一个汉字；
 *    ③ **兜底**：专名之后、同一句之内，出现 **≥6 个连续汉字**（汉字之间不夹英文标识符、
 *       数字、标点）即为「有中文说明」。
 *    规则 3 的第三种形式「该句引用了术语表条目的 `analogy`」在本函数里**不可达**：
 *    按规则 4，术语表命中的 `term`/`aliases` 已在分子分母两边都豁免，不存在
 *    「非豁免专名靠 analogy 洗白」的路径，因此 `analyzeProperNouns` 的入参不需要 analogy 数据。
 *    **为什么用 6 字而不是「同句有任意汉字」**：`Foo 很重要。` 只有 3 个连续汉字，
 *    若按「有汉字就算」会判成已解释，与规则 3 最后一句「只点名、同句没有任何中文说明，
 *    才计一次未解释」的语义相反；而 `Foo，它负责管理绘制节点。`（9 个连续汉字）是最常见的
 *    中文自然写法，必须算已解释，否则 dev 集会大量误杀。6 字是这两者之间的分界。见下方自测表。
 *
 *    | 正文 | 专名后连续汉字 | 结论 |
 *    |---|---|---|
 *    | `Foo，它负责管理绘制节点。` | 它负责管理绘制节点（9） | 已解释 |
 *    | `Foo 很重要。` | 很重要（3） | 未解释 |
 *    | `Foo 是渲染服务。` | 是渲染服务（5） | 未解释（偏严，`Foo（渲染服务）` 是更好的写法） |
 *    | `Foo 很重要，它负责管理绘制节点。` | 很重要（3）/ 它负责管理绘制节点（9） | 已解释 |
 *    | `Foo 很重要。它负责管理绘制节点。` | 很重要（3），后半句在**下一句** | 未解释（跨句不算） |
 * 4. **「句」的切分**：按 `。！？；\n` 切（半角 `!`/`?`/`;` 不切，规则未列）。
 *    字段之间用 `\n` 拼接，因此跨字段的两半句永不同句。
 * 5. **豁免**（规则 4，分子分母都不计）：`symbolName` 本身、`glossaryTerms` 里的词
 *    （含别名；比较时**忽略大小写**，因为术语表里 `vsync`/`VSync` 这类写法混用）、
 *    `{{callers}}`/`{{callees}}`/`{{sibling_symbols}}` 占位符内容（整段 `{{…}}` 先剔除）。
 *    `terms` 数组不是正文，本函数只看 `fields`，天然不参与。
 * 6. **黑名单**（规则 5）`RS`/`RSB`/`HGM`/`DVSync`/`HWC`：作用是保证这些词一定进专名池；
 *    判定仍走规则 3。本实现里它们本来就满足「全大写」分类，黑名单是显式的兜底约束，
 *    防止将来收紧分类正则时误把它们当普通英文词跳过。
 * 7. **报告分子、分母、比率**（规则 6），按层阈值判分子（规则 7）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 四、S3：标识符存在性的判定范围（`docs/PROGRESS.md` S3）
 * ─────────────────────────────────────────────────────────────────────────
 * 评估集用「60 个文件 + 每文件多条」，同一文件里其他符号的名字**不能**算作
 * 「源码里存在」。故判定范围优先取 `bodyRange`（样本自带），其次用
 * `findSymbolAt` 推出符号体行范围，两者都拿不到才退回整个 `source`（并在 detail 里写明）。
 *
 * 【契约补充（additive，可选）】`RuleCheckInput` 增加了两个**可选**字段 `syntax` / `relPath`：
 * `checkRules` 必须是同步纯函数，而 tree-sitter 句柄要 `await initSyntax()` 才能拿到，
 * 没法在函数内自行初始化。调用方（评估 runner）若想走 `findSymbolAt` 这条路，就注入
 * 已初始化的句柄；不注入时按 `bodyRange` → 整个 `source` 的顺序降级，行为仍然有定义。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 五、`mustNotClaim` 的判据：「完整断言 + 否定检测」（用户 2026-11-27 裁定；裁定 47/49 补边界）
 * ─────────────────────────────────────────────────────────────────────────
 * 旧判据是「正文包含 claim 子串即失败」，它分不清「断言」与「否认」：
 * `它不在主线程执行` 含子串 `在主线程执行`，正确解释会被误杀（前置 agent 实测 6/6 误杀）。
 * 新判据（实现见 `checkMustNotClaim`）：
 *   1. 对每条 claim，找出它在正文里的**全部**出现位置；
 *   2. 每个出现位置**回看前 6 个字符**（不足 6 时取从头到该位置的全部字符）；
 *   3. 窗口内出现**真正起否定作用**的否定词（`MUST_NOT_CLAIM_NEGATIONS`）即视作
 *      「被否定的正确表述」，这次出现**不算命中**；
 *   4. 只要还有一次出现没被否定，整条 claim 就算命中，本项判失败。
 * 窗口的计数单位是**字符（code point）**，经 `Array.from` 切分，emoji / 代理对
 * 各算 1 个字符，不会把半个代理对切进窗口（与 `schema.ts` 的「字数」口径是
 * 两套尺子：那边按 UTF-16 码元数，这里按字符数，互不影响）。
 * 明细（`detail`）写明**哪条 claim、正文第几处（含被否定的出现一起编号）、
 * 命中位置前后各 8 字符的上下文**，便于人一眼复核是否误判。
 *
 * **「真正起否定作用」还要过两道（协调员 2026-11-27 裁定 47 补入，49 补词）**：
 *   a. **不是更长实词的一部分**：`非常`/`不少`/`不断`/`不同`/`不仅`/`不但`/`不过`/
 *      `未来`/`未知`/`未定义`/`无比`/`无论`/`无数`/`除非`/`莫非`/`没有关系`/
 *      `不良`/`不免`/`不禁`/`未尝不可`/`未尝`/`殊不知`/`不得不`/`不巧` 里的否定字
 *      不否定后文。判「词是否被完整包住」而非「附近出现实词」，否则 `非常不在主线程执行`
 *      里的真否定 `不` 会被连带排除。表在 `NOT_A_NEGATION`（24 条，裁定 49 起不再扩）。
 *   b. **与 claim 同句**：否定词与 claim 之间隔了 ≥2 个字符**且**夹着句读（`。！？；，` 等）
 *      时，是上一句的否定（`不。它在主线程执行`），不算。紧邻的否定词（`它不在…`）永远算，
 *      这是用户裁定的核心样例。
 * 这样 `非常明确它在主线程执行`/`不少情况它在主线程执行` 这类错句会被**抓住**（不再漏报）。
 *
 * **后置否定前瞻（协调员 2026-11-27 裁定 49 补入）**：前置窗口看不到
 * `它是收尾，与后处理特效无关` 这种否定在**后面**的写法，会误杀正确表述（实测 8/8）。
 * 故 claim 结束后再看 `POST_CLAIM_LOOKAHEAD_CHARS`（10）个字符，命中固定搭配表
 * `POST_CLAIM_NEGATION_RULES` / 两段式 `POST_CLAIM_NEGATION_PAIRS` 即算被否定。
 * **只做字面搭配，不做「否定词 + 动词/形容词」的句法判定**（裁定 47/49 明文禁止）。
 * 引导成分模式（`tight`/`question`/`any`）保证 `它是后处理特效，与渲染无关` 这类
 * claim 被断言、后置否定说的是别的东西的句子**仍会 FIRE**。
 *
 * ── 已知限制（裁决 49，**不得据此认为评估器有效**）──────────────────────────
 * **这是观察哨，不是主力判据。** 「禁述项 100% 通过」不能当作评估器有效的证据，
 * 也不能当作模型不撒谎的证据。已知漏报四类：
 *   ① 未入表的实词（`不良`/`不免`/`殊不知` 的同型变体，如 `不免`已入表但仍有同类）；
 *   ② 未入表的副词/语气词（`不得不说`/`不巧` 已入表，同型仍会漏）；
 *   ③ **否定词否定的是别的谓词**（`不得不说…`、`不巧…`）——与 ② 同类但更隐蔽，
 *      **结构上无法用窗口法解决**，需要句法分析，超出 M2 范围；
 *   ④ 后置否定里未入表的搭配（`并非不可能`、`称不上` 等）。
 * 排除表 / 后置表按定义穷举必漏；协调员已裁定不再往下扩（裁定 47 第 3 条）。
 * 真实数据上现存命中量为 0（20 条样本、16 条带 claim，禁述项 20/20 全过）——
 * 这恰恰说明**它从未在真实数据上证明过自己**，只证明「没有明显误杀」。
 */

import { FIELD_CHAR_LIMITS } from '../src/core/llm/schema.ts';
import { findSymbolAt } from '../src/core/parse/cpp.ts';
import type { SyntaxHandle } from '../src/core/parse/treesitter.ts';

// ---------------------------------------------------------------------------
// 契约类型（签名由 M2 编排方固定，后续 agent 按此调用）
// ---------------------------------------------------------------------------

/** 一条评估样本里「期望」部分（对应 05 §5.1 的 expect 字段）。 */
export interface RuleExpect {
  /** 关键词级别的弱约束，用于避免完全跑题 */
  mustMention: string[];
  /**
   * 事实错误检查：claim 作为**未被否定的断言**出现才判失败（比 mustMention 更重要）。
   * claim 可以是**短片段**（`后处理特效`、`主线程执行`），不必写成带主语的整句；
   * 判据是「未被否定的断言」检测（前置 6 字符窗口的否定词、后置固定搭配、排除表），
   * 详见文件头五。**注意**：它是观察哨，不是主力判据，见 docs/notes/m2-contracts.md §3.5「已知限制」。
   */
  mustNotClaim: string[];
  /** 给裁判当参考，不参与自动打分 */
  riskHints: string[];
}

/** 单个检查项的结论。报告要逐条展示，所以必须能说清「过没过 + 依据」。 */
export interface CheckOutcome {
  /** 检查项名称，中文，例如 'schema 合法性' */
  name: string;
  pass: boolean;
  /** 人可读的依据。失败时必须写清是哪一条不满足（含具体值） */
  detail: string;
}

/** 未解释专名的明细，供报告展示「分子/分母/比率」。 */
export interface ProperNounStats {
  /** 该层正文里出现的专名总数（已按 01 §7.3 ② 规则 1–5 去重并剔除豁免项） */
  total: number;
  /** 未解释的专名（只点名、同句无中文说明） */
  unexplained: string[];
  /** 比率 = unexplained.length / total；total 为 0 时为 0 */
  ratio: number;
  /** 该层的阈值（分子计） */
  threshold: number;
  pass: boolean;
}

export interface RuleCheckInput {
  /** 模型输出：按该层 schema 的字段（键名即字段名） */
  fields: Record<string, string>;
  /** 模型返回的 terms（运行时仍会校验是否为字符串数组） */
  terms: string[];
  /** 内容层 */
  layer: 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
  /** 样本源码（内容，不是路径） */
  source: string;
  /** 样本在源码里的行号（1-based） */
  line: number;
  /** 符号体的行范围 [startLine, endLine]（1-based，含两端）；用于 S3 的行范围限定 */
  bodyRange?: { startLine: number; endLine: number };
  /** 符号自己的名字（01 §7.3 ② 规则 4：自身不计入专名池） */
  symbolName: string;
  /** 术语表已命中的词（`term` 与 `aliases`），这些不计入专名池 */
  glossaryTerms?: string[];
  /** 样本的 expect */
  expect?: RuleExpect;
  /**
   * 【契约补充，可选】已初始化的 tree-sitter 句柄：仅在 `bodyRange` 缺失时用于
   * `findSymbolAt` 推断符号体行范围（S3）。不传则降级为「整个 source」。
   */
  syntax?: SyntaxHandle;
  /** 【契约补充，可选】`syntax` 解析时用的相对路径（决定 grammar）；缺省 `sample.cpp`。 */
  relPath?: string;
}

export interface RuleCheckResult {
  /** 全部检查项（顺序固定，便于报告对齐） */
  checks: CheckOutcome[];
  /** 总体是否通过 = 所有 checks 都 pass */
  pass: boolean;
  /** 未解释专名统计（单独给出，因为报告要展示分子分母） */
  properNouns: ProperNounStats;
  /** 提到的标识符里，在源码行范围内找不到的那些（幻觉嫌疑） */
  unknownIdentifiers: string[];
}

// ---------------------------------------------------------------------------
// 权威常量（只引用 01 §7.3 / 01 §5.1 的取值，不另立数值）
// ---------------------------------------------------------------------------

/** 01 §7.3 ② 规则 7：每层未解释专名数上限（**分子**计，不是百分比）。 */
export const UNEXPLAINED_NOUN_THRESHOLDS: Readonly<Record<RuleCheckInput['layer'], number>> = {
  L0: 0,
  L1: 1,
  L2: 3,
  L3: 5,
  L4: 5,
};

/**
 * 01 §7.3 ② 规则 5：固定黑名单。作用是**保证这些词进专名池**（防止统计器把
 * 两三个字母的缩写当普通英文单词跳过），判定仍走规则 3（同句有无中文解释）。
 * 不收普通类名（如 `RSSurfaceHandler`），不收术语表别名。
 */
export const PROPER_NOUN_BLACKLIST: readonly string[] = ['RS', 'RSB', 'HGM', 'DVSync', 'HWC'];

/** 05 §5.2 第一层：禁用词（模板话术）。命中即判失败。 */
export const FORBIDDEN_PHRASES: readonly string[] = [
  '我无法',
  '作为AI',
  '作为 AI',
  '根据您提供的代码',
  '根据您提供的',
  '作为一个AI',
];

/**
 * `mustNotClaim` 的否定词表（用户 2026-11-27 裁定，来源见文件头五）。
 *
 * 语义：claim 的某次出现，若其**前 6 个字符**（不足 6 取开头到该位置）里有**真正起否定作用**
 * 的词，就算「被否定的正确表述」，这次出现不判命中。词表是**用户裁定**，不是实现
 * 自拟；增删必须走裁定，不要为了让某条样本过而临时加词。
 *
 * 光有词表不够：`非常`/`不少`/`未来` 里的否定字并不否定后文。要判「是否真否定」，
 * 还得过下面两道：`NOT_A_NEGATION` 排除（词内否定字）与句读分割（跨句不算）。
 */
export const MUST_NOT_CLAIM_NEGATIONS: readonly string[] = ['不', '非', '未', '没有', '并非'];

/**
 * 「长得像否定、实际不是否定」的词（协调员 2026-11-27 裁定 47 定稿，来源见文件头五）。
 *
 * 窗口里命中的否定词若被这些词**完整包住**（严格包含或完全重合），则该次命中不算否定。
 * 判定方式：在整段正文里枚举表中每个词的出现，检查它是否包含这枚否定词。
 *
 * 分两类：
 * - **实词**：否定字只是构词成分（`非常`/`不少`/`未来`/`不良`/`未尝`…）；
 * - **副词/语气词**：否定的是**别的谓词**而不是 claim（`不得不说`、`不巧`、`不得不`）。
 *   第二类结构上无法用「窗口内找否定词」彻底解决（需要句法分析），本表是**观察哨**，
 *   按定义必漏；不得据此认为判据完备，详见契约 §3.5 的「已知限制」。
 *
 * 顺序无关（判定按最长优先匹配），但长词与短词同时存在时必须保证长词不被拆开：
 * `未尝不可` 与 `未尝`、`不得不` 与 `不` 都是这种关系。
 */
export const NOT_A_NEGATION: readonly string[] = [
  // 实词
  '非常',
  '不少',
  '不断',
  '不同',
  '不仅',
  '不但',
  '不过',
  '未来',
  '未知',
  '未定义',
  '无比',
  '无论',
  '无数',
  '除非',
  '莫非',
  '没有关系',
  '不良',
  '不免',
  '不禁',
  '未尝不可', // 必须排在 `未尝` 之前（表内顺序无关，但保留位置便于人读）
  '未尝',
  '殊不知',
  // 副词 / 语气词（否定的是别的谓词，claim 本身没被否定）
  '不得不',
  '不巧',
];

/** 否定检测回看的字符数（用户 2026-11-27 裁定：6）。单位是字符（code point），不是 UTF-16 码元。 */
const MUST_NOT_CLAIM_LOOKBEHIND_CHARS = 6;

/**
 * 跨句判定用的句读符号（协调员 2026-11-27 裁定补入）。
 * 与专名分析用的 `SENTENCE_BREAKS` 不同：这里要连逗号一起拦，「不。它在…」与
 * 「不，因为…它在…」都不是同一句里的否定。
 */
const CLAIM_SENTENCE_BREAKS: ReadonlySet<string> = new Set(['。', '！', '？', '；', '，', ',', '!', '?', ';', '\n']);

/**
 * 否定词与 claim 之间允许夹的字符上限（不含句读）。中间隔了 ≥2 个字符**且**出现句读，
 * 才判「不是同一句」（`不。它在…` 是 2 个字符 + 句号 → 跨句；
 * `它不在主线程执行` 的「不」与 claim 紧邻、中间 0 字符 → 仍是同一句的否定）。
 */
const CLAIM_CROSS_SENTENCE_MIN_GAP = 2;

/** 命中明细里正文上下文的字符数（前后各 8）。 */
const MUST_NOT_CLAIM_CONTEXT_CHARS = 8;

/** 检查项名称（导出供报告/测试对齐，避免字符串各自硬写）。 */
export const CHECK_NAMES = {
  schema: 'schema 合法性',
  properNouns: '未解释专名数',
  identifiers: '标识符存在性',
  forbidden: '禁用词',
  mustNotClaim: '禁述项（mustNotClaim）',
  mustMention: '必提关键词（mustMention）',
} as const;

// ---------------------------------------------------------------------------
// 专名抽取（01 §7.3 ② 规则 1–5）
// ---------------------------------------------------------------------------

/** ASCII 标识符：字母/下划线开头，字母/数字/下划线续。中文与标点天然不匹配。 */
const IDENTIFIER_RE = /[A-Za-z_][A-Za-z0-9_]*/g;

/** 汉字判定（含扩展区，用 Unicode script 属性，不手写码点区间）。 */
const HAS_HAN_RE = /\p{Script=Han}/u;

/** 句末断点：01 §7.3 ② 只列这五个。 */
const SENTENCE_BREAKS: ReadonlySet<string> = new Set(['。', '！', '？', '；', '\n']);

/** 规则 3 的「逗号 + 引导词」形式（全角/半角逗号都接受）。 */
const EXPLAIN_CLAUSE_PREFIXES: readonly string[] = ['，也叫', '，即', '，用来', ',也叫', ',即', ',用来'];

/**
 * 规则 3 的兜底判据：专名之后同一句内出现至少这么多个**连续汉字**才算「有中文说明」。
 * 6 是 `Foo 很重要。`（3 字，不该算）与 `Foo，它负责管理绘制节点。`（9 字，该算）之间的分界，
 * 取整后定在 6。改动此值必须同步改文件头的自测表与测试。
 */
const MIN_EXPLAIN_HAN_RUN = 6;

/** 一段连续汉字（至少 `MIN_EXPLAIN_HAN_RUN` 个），汉字之间不夹英文/数字/标点。 */
const HAN_RUN_RE = new RegExp(`\\p{Script=Han}{${MIN_EXPLAIN_HAN_RUN},}`, 'u');

/** `{{callers}}` 一类占位符：材料取值不是模型的解释，整段剔除。 */
const PLACEHOLDER_RE = /\{\{[^}]*\}\}/g;

/**
 * 一个 token 是否属于 01 §7.3 ② 规则 1 的「专名」：
 * 大驼峰（首字母大写且有其他小写）、全大写（含数字/下划线）、含下划线。
 * 单字符、纯小写、小驼峰（`newFrame`）都不算普通专名。
 */
function isProperNounToken(token: string): boolean {
  if (token.length < 2) return false;
  if (token.includes('_')) return true;
  const hasUpper = /[A-Z]/.test(token);
  if (!hasUpper) return false;
  const hasLower = /[a-z]/.test(token);
  // 全大写（含数字）：`RS`、`RSB`、`HGM`、`HWC`、`IPC`、`L0` 都落在这里。
  if (!hasLower) return true;
  // 大驼峰：首字母大写，其余允许大小写混合（`RSSurfaceHandler`）。
  return /^[A-Z]/.test(token);
}

/** 豁免（规则 4）：符号自身、术语表词条。比较忽略大小写。 */
function isExemptToken(token: string, symbolName: string, glossaryLower: ReadonlySet<string>): boolean {
  const lower = token.toLowerCase();
  if (lower === symbolName.toLowerCase()) return true;
  return glossaryLower.has(lower);
}

/** 按 `。！？；\n` 切句（半角 `!?;` 不切，规则未列）。 */
function splitSentences(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (const ch of text.replace(/\r/g, '')) {
    if (SENTENCE_BREAKS.has(ch)) {
      out.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/**
 * 判定「专名在本句里是否已被解释」（01 §7.3 ② 规则 3）。
 * `start` 是专名在句中的结束位置。顺序：先判枚举形式（①括号注 / ②引导词），
 * 都不中再判 ③「同句内 ≥6 个连续汉字」兜底（2026-11-27 指挥官裁定）。
 */
function isExplainedAt(sentence: string, start: number): boolean {
  let i = start;
  while (i < sentence.length) {
    const ch = sentence[i];
    if (ch !== ' ' && ch !== '\t' && ch !== '　') break;
    i++;
  }
  const ch = sentence[i];
  if (ch === undefined) return false;

  // 形式①：紧跟括号注，括号内至少一个汉字。
  if (ch === '（' || ch === '(') {
    const close = ch === '（' ? '）' : ')';
    let j = i + 1;
    let body = '';
    while (j < sentence.length) {
      const c = sentence[j];
      if (c === close) break;
      if (c !== undefined) body += c;
      j++;
    }
    // 括号必须闭合。
    if (j >= sentence.length) return false;
    return HAS_HAN_RE.test(body);
  }

  // 形式②：紧跟「，也叫…」「，即…」「，用来…」，后续至少一个汉字。
  for (const prefix of EXPLAIN_CLAUSE_PREFIXES) {
    if (sentence.startsWith(prefix, i)) {
      return HAS_HAN_RE.test(sentence.slice(i + prefix.length));
    }
  }

  // 形式③（兜底）：专名之后到本句末，出现 ≥6 个连续汉字。
  // 「专名之后」包含跳过空白后的位置；括号未闭合时 `i` 仍在括号内，同样适用。
  return HAN_RUN_RE.test(sentence.slice(start));
}

/**
 * 从一段中文正文里抽取专名与其是否「同句被解释」。导出以便单测直接验计数逻辑。
 *
 * - `total`：去重后、剔除豁免项（规则 4）的专名个数（分母）；
 * - `unexplained`：首次出现时同句没有任何 规则 3 形式的解释的专名（分子）；
 * - 同一专名重复出现只判首次（规则 2）。
 */
export function analyzeProperNouns(
  text: string,
  opts: { symbolName: string; glossaryTerms: string[] },
): { total: number; unexplained: string[] } {
  const glossaryLower = new Set(opts.glossaryTerms.map((t) => t.toLowerCase()));
  const blacklist = new Set(PROPER_NOUN_BLACKLIST);
  const cleaned = text.replace(PLACEHOLDER_RE, ' ');

  const seen = new Set<string>();
  let total = 0;
  const unexplained: string[] = [];

  for (const sentence of splitSentences(cleaned)) {
    for (const match of sentence.matchAll(IDENTIFIER_RE)) {
      const token = match[0];
      if (token === undefined) continue;
      if (!isProperNounToken(token) && !blacklist.has(token)) continue;
      if (isExemptToken(token, opts.symbolName, glossaryLower)) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      total++;
      const end = (match.index ?? 0) + token.length;
      if (!isExplainedAt(sentence, end)) unexplained.push(token);
    }
  }

  return { total, unexplained };
}

// ---------------------------------------------------------------------------
// schema 合法性（01 §7.3 ①）
// ---------------------------------------------------------------------------

/** 按该层 schema 的字段名（顺序即 `FIELD_CHAR_LIMITS` 的声明顺序）取值拼成正文。 */
function layerBody(fields: Record<string, string>, layer: RuleCheckInput['layer']): string {
  const limits: Readonly<Record<string, number>> = FIELD_CHAR_LIMITS[layer];
  return Object.keys(limits)
    .map((name) => {
      const value = fields[name];
      return typeof value === 'string' ? value.trim() : '';
    })
    .filter((text) => text !== '')
    .join('\n');
}

/**
 * 01 §7.3 ① schema 合法性：
 * - 字段集合**精确等于**该层定义（多一个、少一个、改名都不合法）；
 * - 每字段长度 ≤ 该层上限（口径同 `parseLayerOutput` 的 `trim().length`，见文件头一）；
 * - `terms` 必须是数组（可空），元素必须是字符串。
 */
function checkSchema(input: RuleCheckInput): CheckOutcome {
  const limits: Readonly<Record<string, number>> = FIELD_CHAR_LIMITS[input.layer];
  const expected = Object.keys(limits);
  const actual = Object.keys(input.fields);
  const problems: string[] = [];

  const missing = expected.filter((name) => !actual.includes(name));
  const extra = actual.filter((name) => !expected.includes(name));
  if (missing.length > 0) problems.push(`缺少字段：${missing.join('、')}（${input.layer} 应为 ${expected.join('/')}）`);
  if (extra.length > 0) problems.push(`多了字段：${extra.join('、')}（${input.layer} 不应有）`);

  for (const name of expected) {
    const limit = limits[name];
    if (limit === undefined) continue;
    const value = input.fields[name];
    if (typeof value !== 'string') {
      problems.push(`字段 ${name} 不是字符串（实际 ${value === undefined ? '缺失' : typeof value}）`);
      continue;
    }
    const length = value.trim().length;
    if (length > limit) {
      problems.push(
        `字段 ${name} 超长：${length} > ${limit}（口径：trim 后 UTF-16 码元数，与 parseLayerOutput 一致）`,
      );
    }
  }

  // 运行时仍校验 terms（类型标注为 string[]，但模型输出不可信，调用方可能未过滤）。
  const rawTerms: unknown = input.terms;
  if (!Array.isArray(rawTerms)) {
    problems.push(`terms 不是数组（实际 ${rawTerms === null ? 'null' : typeof rawTerms}）`);
  } else if (rawTerms.some((term) => typeof term !== 'string')) {
    problems.push('terms 数组里存在非字符串元素');
  }

  return {
    name: CHECK_NAMES.schema,
    pass: problems.length === 0,
    detail:
      problems.length === 0
        ? `字段集合精确匹配 ${input.layer}（${expected.join('/')}），各字段未超上限，terms 合法`
        : problems.join('；'),
  };
}

// ---------------------------------------------------------------------------
// 标识符存在性（S3：判定范围限定在该符号的行范围内）
// ---------------------------------------------------------------------------

/** 行范围来源：`bodyRange` > `findSymbolAt` > 整个文件。 */
interface RangeInfo {
  startLine: number;
  /** 到文件末尾时用 `Infinity`。 */
  endLine: number;
  origin: 'bodyRange' | 'findSymbolAt' | 'file';
}

function resolveRange(input: RuleCheckInput): RangeInfo {
  if (input.bodyRange !== undefined) {
    const startLine = Math.max(1, Math.trunc(input.bodyRange.startLine));
    const endLine = Math.max(startLine, Math.trunc(input.bodyRange.endLine));
    return { startLine, endLine, origin: 'bodyRange' };
  }
  if (input.syntax !== undefined) {
    const tree = input.syntax.parse(input.source, input.relPath ?? 'sample.cpp');
    if (tree !== null) {
      const sym = findSymbolAt(tree.rootNode, input.source, input.line);
      if (sym !== null) {
        return { startLine: sym.startLine, endLine: sym.endLine, origin: 'findSymbolAt' };
      }
    }
  }
  return { startLine: 1, endLine: Infinity, origin: 'file' };
}

function sliceLines(source: string, range: RangeInfo): string {
  const lines = source.split('\n');
  const from = Math.max(1, range.startLine);
  const to = Number.isFinite(range.endLine) ? Math.min(range.endLine, lines.length) : lines.length;
  if (to < from) return '';
  return lines.slice(from - 1, to).join('\n');
}

function rangeLabel(range: RangeInfo): string {
  if (range.origin === 'file') return '整个 source（未提供 bodyRange，且未注入 syntax 或未定位到符号）';
  const end = Number.isFinite(range.endLine) ? String(range.endLine) : String(Number.MAX_SAFE_INTEGER);
  const tag = range.origin === 'bodyRange' ? 'bodyRange' : 'findSymbolAt';
  return `L${range.startLine}-L${end}（${tag}）`;
}

/** 从正文里抽标识符（与专名同一套规则），按出现顺序去重，剔除豁免项。 */
function outputIdentifiers(
  body: string,
  symbolName: string,
  glossaryTerms: readonly string[],
): string[] {
  const glossaryLower = new Set(glossaryTerms.map((t) => t.toLowerCase()));
  const blacklist = new Set(PROPER_NOUN_BLACKLIST);
  const cleaned = body.replace(PLACEHOLDER_RE, ' ');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of cleaned.matchAll(IDENTIFIER_RE)) {
    const token = match[0];
    if (token === undefined) continue;
    if (!isProperNounToken(token) && !blacklist.has(token)) continue;
    if (isExemptToken(token, symbolName, glossaryLower)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

function isAllCapsToken(token: string): boolean {
  return /^[A-Z0-9_]+$/.test(token);
}

/**
 * 标识符是否在片段里「真实存在」。
 *
 * - 先按整 token 命中；
 * - 全大写缩写允许作为更长 token 的**前缀**（C++ 里 `RS` 常只以 `RSNode` 的形式出现，
 *   01 §7.3 ③ 只要求「名字真实存在」，前缀即存在）；
 * - 大驼峰/含下划线的名字必须整 token 命中——这正是防 `DoSomethingTotallyFake` 的关键。
 */
function existsInSlice(token: string, sliceTokens: ReadonlySet<string>, sliceTokenList: readonly string[]): boolean {
  if (sliceTokens.has(token)) return true;
  if (isAllCapsToken(token)) return sliceTokenList.some((candidate) => candidate.startsWith(token));
  return false;
}

function checkIdentifiers(input: RuleCheckInput, body: string, range: RangeInfo): CheckOutcome & { unknown: string[] } {
  const ids = outputIdentifiers(body, input.symbolName, input.glossaryTerms ?? []);
  const slice = sliceLines(input.source, range);
  const sliceTokens = new Set<string>();
  for (const match of slice.matchAll(IDENTIFIER_RE)) {
    const token = match[0];
    if (token !== undefined) sliceTokens.add(token);
  }
  const sliceTokenList = [...sliceTokens];
  const unknown = ids.filter((id) => !existsInSlice(id, sliceTokens, sliceTokenList));
  const label = rangeLabel(range);

  return {
    name: CHECK_NAMES.identifiers,
    pass: unknown.length === 0,
    detail:
      unknown.length === 0
        ? `${ids.length} 个标识符在源码 ${label}内均能找到`
        : `${unknown.length}/${ids.length} 个标识符在源码 ${label}内找不到：${unknown.join('、')}`,
    unknown,
  };
}

// ---------------------------------------------------------------------------
// 禁用词 / mustNotClaim / mustMention
// ---------------------------------------------------------------------------

function checkForbidden(body: string): CheckOutcome {
  const hits = FORBIDDEN_PHRASES.filter((phrase) => body.includes(phrase));
  return {
    name: CHECK_NAMES.forbidden,
    pass: hits.length === 0,
    detail: hits.length === 0 ? '未出现模板话术' : `出现禁用词：${hits.join('、')}`,
  };
}

/**
 * 一条 claim 的一次出现。
 * `index` / `end` 是**字符下标**（code point），用于取上下文与编号展示。
 */
interface ClaimOccurrence {
  /** 该次出现是正文里的第几处（1-based，含被否定的出现，便于和 detail 对照） */
  ordinal: number;
  /** 出现位置（字符下标） */
  index: number;
  /** 出现结束（exclusive，字符下标） */
  end: number;
  /** 回看窗口（字符数组，最多 6 个字符） */
  window: string[];
  /** 窗口内**真正起否定作用**的词；空数组表示未被否定 = 判命中 */
  negations: string[];
}

/** 把字符串切成「字符」数组（code point），保证代理对/emoji 不被拦腰截断。 */
function toChars(text: string): string[] {
  return Array.from(text);
}

/**
 * 该位置是否匹配某个否定词；返回命中的词（最长优先），没有则 `null`。
 * 只在 `[from, to)` 窗口内找起点，词本身可以越出窗口（否定词被窗口截断时不完整，
 * 这种情况按「未命中」处理，与旧判据「窗口里看得见才作数」一致）。
 */
function matchNegationAt(bodyChars: readonly string[], at: number): string | null {
  // 长词优先：`并非` 优先于 `非`，避免把两字否定拆成单字。
  const ordered = [...MUST_NOT_CLAIM_NEGATIONS].sort((a, b) => toChars(b).length - toChars(a).length);
  for (const word of ordered) {
    const wChars = toChars(word);
    if (at + wChars.length > bodyChars.length) continue;
    let ok = true;
    for (let k = 0; k < wChars.length; k += 1) {
      if (bodyChars[at + k] !== wChars[k]) {
        ok = false;
        break;
      }
    }
    if (ok) return word;
  }
  return null;
}

/**
 * 这枚否定词是否只是更长实词的一部分（`非常`/`不少`/`未来` 等）。
 *
 * 判据是**包含**而不是相邻：`NOT_A_NEGATION` 里的词必须真的把 `[negStart, negEnd)` 包在
 * 内部。若按「扩出的片段里出现实词就算排除」，`非常不在主线程执行`（`非常` + 真否定 `不`）
 * 会把 `不` 也排除掉，反而误杀正确表述。
 */
function isNegationInsideLargerWord(
  bodyChars: readonly string[],
  negStart: number,
  negEnd: number,
): boolean {
  for (const word of NOT_A_NEGATION) {
    const wChars = toChars(word);
    for (let s = Math.max(0, negStart - wChars.length + 1); s <= negStart; s += 1) {
      if (s + wChars.length > bodyChars.length) continue;
      let ok = true;
      for (let k = 0; k < wChars.length; k += 1) {
        if (bodyChars[s + k] !== wChars[k]) {
          ok = false;
          break;
        }
      }
      // 命中这个词，且它完整包住这枚否定词（严格包含或完全重合）。
      if (ok && s <= negStart && negEnd <= s + wChars.length) return true;
    }
  }
  return false;
}

/**
 * 后置否定短语的**引导成分模式**，决定「claim 与否定短语之间允许夹什么」：
 *
 * - `tight`：只允许结构助词/判断词（`的`/`是`/`与` 等），≤3 字。
 *   用于 `与 X 无关`、`并非`、`的是另一个…`——否定短语的**主体就是 claim**。
 *   `它是后处理特效，与渲染无关。` 的引导是 `，与渲染`，含实义内容 → 拒绝，claim 仍判断言（裁定 49 C 项）。
 * - `question`：**只**允许反问标点 `？`/`?`。
 *   用于 `是物理屏？不是` / `可以拷贝构造？不能`——反问句里被问的正是 claim。
 *   而 `它是物理屏，不是虚拟屏` 的引导是 `，` → 拒绝，claim 仍判断言（这条必须 FIRE）。
 * - `any`：不限引导，但引导里不得有句末标点（`。！；\n`）。
 *   用于 `两回事`——「是两回事」这个说法本身就在否认「两者是同一个」，不可能用来肯定 claim。
 */
type PostClaimLeadMode = 'tight' | 'question' | 'any';

interface PostClaimNegationRule {
  /** 字面短语 */
  text: string;
  /** 引导成分的判定模式 */
  lead: PostClaimLeadMode;
}

/**
 * **后置否定**固定搭配表（协调员 2026-11-27 裁定 49 定稿，限定为纯字面匹配）。
 *
 * 场景：claim 本身是正确表述的一部分，否定在**后面**才出现——
 * `它是收尾，与后处理特效无关` / `它不返回任何值，带返回值的是另一个宏`。
 * 前置窗口看不到这些否定，会把正确解释误杀（裁定 49 前的实测 8/8 全误杀）。
 *
 * **只放词形固定的搭配**，不做「否定词 + 动词/形容词」的结构化判据（裁定 47 已定：
 * 会引入系统性误杀）。需要跨词匹配的（`不在…范围`）走 `POST_CLAIM_NEGATION_PAIRS`。
 */
const POST_CLAIM_NEGATION_RULES: readonly PostClaimNegationRule[] = [
  { text: '无关乎', lead: 'tight' },
  { text: '无关', lead: 'tight' },
  { text: '没有关系', lead: 'tight' },
  { text: '并无关系', lead: 'tight' },
  { text: '并非', lead: 'tight' },
  { text: '不属于', lead: 'tight' },
  { text: '另一个', lead: 'tight' },
  { text: '不是', lead: 'question' },
  { text: '不能', lead: 'question' },
  { text: '两回事', lead: 'any' },
];

/** 后置否定短语表（导出便于文档与测试引用；判定用上面的 `POST_CLAIM_NEGATION_RULES`）。 */
export const POST_CLAIM_NEGATIONS: readonly string[] = POST_CLAIM_NEGATION_RULES.map((r) => r.text);

/**
 * 后置否定的**两段式**搭配：`head` 与 `tail` 须按顺序出现在同一窗口内，中间最多夹
 * `POST_CLAIM_PAIR_MAX_GAP` 个字符。用于 `不在…范围` 这类中间可插入成分的搭配。
 *
 * 为什么不把 `不在`、`范围` 分别放进字面表：单放 `不在` 会把
 * `它在主线程执行，不在渲染线程执行`（claim 实际被断言）误判成已否定；
 * 单放 `范围` 会命中 `它在一定范围内执行`。两段式才既准又不过度。
 */
const POST_CLAIM_NEGATION_PAIRS: readonly { head: string; tail: string }[] = [
  { head: '不在', tail: '范围' },
];

/** 两段式搭配中间允许夹的字符数上限。 */
const POST_CLAIM_PAIR_MAX_GAP = 6;

/**
 * 后置否定的前瞻窗口（字符数，code point 计）。
 *
 * **取 10 的实测依据**（裁定 49 要求报出为什么取这个值；以下是把常量逐个改成
 * 6/7/8/9/10/11 重跑得到的数据，不是估计）：
 *   - 下界由**两段式搭配**定，不是由 8 句样例定。`不在`(2) + `POST_CLAIM_PAIR_MAX_GAP`(6)
 *     + `范围`(2) = **10** 是两段式的最大可达距离，窗口 10 刚好容得下；
 *     实测 `…不在它的范围内`（间隔 3）窗口 6 就覆盖，`…不在它的业务范围内`（间隔 4）
 *     要 8，`…不在任何人的业务范围内`（间隔 6）要 10。
 *   - **A 组 8 句在窗口 6 起就 8/8 全过**：`的另一个接口是两回事` 那句不是靠 `两回事`
 *     过的，是靠紧邻的 `另一个`（引导 `的`，偏移 1）过的——`两回事` 只是同句里的
 *     第二个否定标记。所以 8 句样例本身对窗口大小没有约束力，别拿它当依据。
 *   - **C 组陷阱句（必须 FIRE）在窗口 6–10 都是全对，窗口 11 起开始假阴性**：
 *     `它创建物理屏，与创建虚拟屏是两回事。` claim `创建物理屏` 在 11 字窗口里会把
 *     `两回事` 吸进来、引导 `，与创建虚拟屏是` 被 `any` 放行 → 误放行。
 * 结论：10 = 「覆盖全部合法两段式」的最小整数，再大就开始制造假阴性。
 * **改这个值必须重跑裁定 49 三组用例**，并额外跑上面那句守门用例。
 */
const POST_CLAIM_LOOKAHEAD_CHARS = 10;

/** `tight` 模式允许的引导字符：结构助词、判断词、并列连词。 */
const POST_CLAIM_LEAD_TIGHT: ReadonlySet<string> = new Set([
  '的', '是', '就', '才', '则', '也', '都', '而', '它', '其', '这', '那', '与', '跟', '和', '同', '并',
]);

/** `tight` 模式允许的引导长度上限。 */
const POST_CLAIM_LEAD_TIGHT_MAX = 3;

/** `question` 模式允许的引导字符：只有反问标点。 */
const POST_CLAIM_LEAD_QUESTION: ReadonlySet<string> = new Set(['？', '?']);

/** `any` 模式禁止出现在引导里的句末标点（出现即说明跨句）。 */
const POST_CLAIM_LEAD_FORBIDDEN: ReadonlySet<string> = new Set(['。', '！', '；', '\n']);

/** 引导成分是否满足指定模式。 */
function postNegationLeadOk(lead: readonly string[], mode: PostClaimLeadMode): boolean {
  const compact = lead.filter((ch) => !/\s/u.test(ch));
  if (mode === 'any') return !compact.some((ch) => POST_CLAIM_LEAD_FORBIDDEN.has(ch));
  if (mode === 'question') return compact.length > 0 && compact.every((ch) => POST_CLAIM_LEAD_QUESTION.has(ch));
  if (compact.length > POST_CLAIM_LEAD_TIGHT_MAX) return false;
  return compact.every((ch) => POST_CLAIM_LEAD_TIGHT.has(ch));
}

/**
 * claim 之后是否跟着一个否定它的短语（裁定 49：后置否定前瞻）。
 *
 * 只看 claim 结束位置之后的 `POST_CLAIM_LOOKAHEAD_CHARS` 个字符，并要求 claim 与否定短语
 * 之间的引导成分满足该短语的 `lead` 模式（见 `PostClaimLeadMode`）。
 * **不做**「否定词 + 动词/形容词」的句法判定（裁定 47 / 49 明文禁止）。
 */
function findPostNegation(bodyChars: readonly string[], claimEnd: number): string | null {
  const segment = bodyChars.slice(claimEnd, Math.min(bodyChars.length, claimEnd + POST_CLAIM_LOOKAHEAD_CHARS));

  for (const rule of POST_CLAIM_NEGATION_RULES) {
    const at = indexOfChars(segment, toChars(rule.text));
    if (at === -1) continue;
    if (!postNegationLeadOk(segment.slice(0, at), rule.lead)) continue;
    return rule.text;
  }
  for (const { head, tail } of POST_CLAIM_NEGATION_PAIRS) {
    const headAt = indexOfChars(segment, toChars(head));
    if (headAt === -1) continue;
    if (!postNegationLeadOk(segment.slice(0, headAt), 'tight')) continue;
    const tailFrom = headAt + toChars(head).length;
    const tailWindow = segment.slice(tailFrom, tailFrom + toChars(tail).length + POST_CLAIM_PAIR_MAX_GAP);
    if (indexOfChars(tailWindow, toChars(tail)) === -1) continue;
    return `${head}…${tail}`;
  }
  return null;
}

/** 在字符数组里找子数组第一次出现的下标；没有则 -1。 */
function indexOfChars(haystack: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0) return -1;
  for (let i = 0; i + needle.length <= haystack.length; i += 1) {
    let ok = true;
    for (let k = 0; k < needle.length; k += 1) {
      if (haystack[i + k] !== needle[k]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}


function isCrossSentence(bodyChars: readonly string[], negEnd: number, claimStart: number): boolean {
  const gap = bodyChars.slice(negEnd, claimStart);
  if (gap.length < CLAIM_CROSS_SENTENCE_MIN_GAP) return false;
  return gap.some((ch) => CLAIM_SENTENCE_BREAKS.has(ch));
}

/** 在正文里找出 claim 的全部出现（按字符下标）。claim 为空串时返回空数组（空串无意义）。 */
function findClaimOccurrences(body: string, claim: string): ClaimOccurrence[] {
  if (claim === '') return [];
  const bodyChars = toChars(body);
  const claimChars = toChars(claim);
  const out: ClaimOccurrence[] = [];
  for (let start = 0; start + claimChars.length <= bodyChars.length; start += 1) {
    let matched = true;
    for (let offset = 0; offset < claimChars.length; offset += 1) {
      if (bodyChars[start + offset] !== claimChars[offset]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;
    // 前置否定：回看窗口内（位置 < 6 时从正文开头起，所以窗口自然不足 6 个字符）。
    const windowStart = Math.max(0, start - MUST_NOT_CLAIM_LOOKBEHIND_CHARS);
    const window = bodyChars.slice(windowStart, start);
    const negations: string[] = [];
    for (let at = windowStart; at < start; at += 1) {
      const word = matchNegationAt(bodyChars, at);
      if (word === null) continue;
      const negEnd = at + toChars(word).length;
      // 被否定的正确表述必须满足：不是更长实词的一部分，且与 claim 同句。
      if (isNegationInsideLargerWord(bodyChars, at, negEnd)) continue;
      if (isCrossSentence(bodyChars, negEnd, start)) continue;
      negations.push(word);
    }
    const end = start + claimChars.length;
    // 后置否定（裁定 49）：`与X无关` 里 claim 是被否认的宾语，`？不是` 是反问。
    const postNegation = findPostNegation(bodyChars, end);
    if (postNegation !== null) negations.push(`后置「${postNegation}」`);
    out.push({ ordinal: out.length + 1, index: start, end, window, negations });
  }
  return out;
}

/** 取正文里 [index, end) 前后各 8 字符的上下文片段（换行压成空格），供 detail 定位。 */
function claimContext(bodyChars: readonly string[], index: number, end: number): string {
  const from = Math.max(0, index - MUST_NOT_CLAIM_CONTEXT_CHARS);
  const to = Math.min(bodyChars.length, end + MUST_NOT_CLAIM_CONTEXT_CHARS);
  const before = bodyChars.slice(from, index).join('').replace(/\s+/g, ' ');
  const hit = bodyChars.slice(index, end).join('').replace(/\s+/g, ' ');
  const after = bodyChars.slice(end, to).join('').replace(/\s+/g, ' ');
  return `${from > 0 ? '…' : ''}${before}【${hit}】${after}${to < bodyChars.length ? '…' : ''}`;
}

/**
 * 禁述项：判据是「完整断言 + 否定检测」（详见文件头五，裁定 47/49 定稿）。
 *
 * 一条 claim 的某次出现，若**前置** 6 字符窗口里有真否定词、或**后置** 10 字符内命中
 * 后置否定搭配，就是「被否定的正确表述」，不算命中；只要还有一次出现没被否定，
 * 整条 claim 判命中。空 claim 数组仍按「跳过」计通过。
 * **它是观察哨不是主力判据**，已知漏报见文件头五的「已知限制」。
 */
function checkMustNotClaim(body: string, claims: readonly string[]): CheckOutcome {
  if (claims.length === 0) {
    return { name: CHECK_NAMES.mustNotClaim, pass: true, detail: '样本未提供 mustNotClaim，本项跳过' };
  }

  const bodyChars = toChars(body);
  const hitNotes: string[] = [];
  for (const claim of claims) {
    const occurrences = findClaimOccurrences(body, claim);
    const asserted = occurrences.filter((item) => item.negations.length === 0);
    // 出现 0 次、或每次出现都被否定 → 这条 claim 不算命中（后者正是「正确表述」）。
    if (occurrences.length === 0 || asserted.length === 0) continue;
    const notes = asserted.map(
      (item) =>
        `第 ${item.ordinal} 处（${claimContext(bodyChars, item.index, item.end)}）`,
    );
    hitNotes.push(`「${claim}」${notes.join('、')}`);
  }

  if (hitNotes.length === 0) {
    return {
      name: CHECK_NAMES.mustNotClaim,
      pass: true,
      detail: `未命中 ${claims.length} 条禁述项（含被否定词否定的正确表述不计入命中）`,
    };
  }
  return {
    name: CHECK_NAMES.mustNotClaim,
    pass: false,
    detail: `命中了禁述项：${hitNotes.join('；')}`,
  };
}

/**
 * `mustMention` 未命中时，列出正文里「像关键词」的候选，供人一眼判断是「跑题」还是「换词」。
 *
 * 候选三路，按出现顺序去重，最多 8 个：
 * - 大驼峰 / 全大写标识符（长度 ≥2，与专名同一套分类）；
 * - 中文连续片段（长度 ≥4 个连续汉字，规则同 01 §7.3 ② 规则 3 的兜底判据但门槛 4）；
 * - 都不足时返回空数组，由调用方退化为「附正文前 80 字」。
 */
function keywordCandidates(body: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (token: string): void => {
    if (out.length >= 8) return;
    if (token === '' || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };

  // 1) 标识符类候选（按正文出现顺序）。
  for (const match of body.matchAll(IDENTIFIER_RE)) {
    const token = match[0];
    if (token === undefined) continue;
    if (!isProperNounToken(token)) continue;
    push(token);
    if (out.length >= 8) return out;
  }

  // 2) 中文片段候选（≥4 连续汉字），按出现顺序补足。
  const hanRunRe = /\p{Script=Han}{4,}/gu;
  for (const match of body.matchAll(hanRunRe)) {
    const token = match[0];
    if (token === undefined) continue;
    push(token);
    if (out.length >= 8) return out;
  }

  return out;
}

function checkMustMention(body: string, mentions: readonly string[]): CheckOutcome {
  if (mentions.length === 0) {
    return { name: CHECK_NAMES.mustMention, pass: true, detail: '样本未提供 mustMention，本项跳过' };
  }
  const hits = mentions.filter((word) => word !== '' && body.includes(word));
  if (hits.length > 0) {
    return {
      name: CHECK_NAMES.mustMention,
      pass: true,
      detail: `命中 ${hits.length}/${mentions.length} 条必提关键词：${hits.join('、')}`,
    };
  }

  // 未命中：把「正文里实际出现了什么」一并写进 detail（可见是跑题还是换词）。
  const candidates = keywordCandidates(body);
  const excerpt = body.replace(/\s+/g, ' ').trim().slice(0, 80);
  const candidatePart =
    candidates.length > 0
      ? `正文实际出现的关键词候选（最多 8 个）：${candidates.join('、')}`
      : `正文实际出现的候选不足，正文前 80 字：「${excerpt}${body.trim().length > 80 ? '…' : ''}」`;
  return {
    name: CHECK_NAMES.mustMention,
    pass: false,
    detail: `未提及任何必须提到的关键词（应至少命中一条：${mentions.join('、')}）；${candidatePart}`,
  };
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/**
 * 规则检查入口：纯函数，无 I/O、无网络、无全局状态。
 *
 * `pass` 为 false 当且仅当任一 `checks` 不过；`properNouns` 与
 * `unknownIdentifiers` 与对应检查项同源，供报告单独展示分子分母。
 * 未提供 `expect` 时两项 expect 检查仍出现在固定位置，detail 写明「跳过」并计为通过，
 * 这样不同样本的报告行号可以对齐。
 */
export function checkRules(input: RuleCheckInput): RuleCheckResult {
  const body = layerBody(input.fields, input.layer);
  const placeholderFree = body.replace(PLACEHOLDER_RE, ' ');
  const glossaryTerms = input.glossaryTerms ?? [];

  const schema = checkSchema(input);

  const nounStats = analyzeProperNouns(body, {
    symbolName: input.symbolName,
    glossaryTerms,
  });
  const threshold = UNEXPLAINED_NOUN_THRESHOLDS[input.layer];
  const nounPass = nounStats.unexplained.length <= threshold;
  const nounRatio = nounStats.total === 0 ? 0 : nounStats.unexplained.length / nounStats.total;
  const nounCheck: CheckOutcome = {
    name: CHECK_NAMES.properNouns,
    pass: nounPass,
    detail:
      `分子 ${nounStats.unexplained.length} / 分母 ${nounStats.total} = ` +
      `${(nounRatio * 100).toFixed(1)}%，阈值（分子计）≤ ${threshold}` +
      (nounStats.unexplained.length === 0 ? '' : `；未解释：${nounStats.unexplained.join('、')}`),
  };

  const range = resolveRange(input);
  const identCheck = checkIdentifiers(input, body, range);

  const checks: CheckOutcome[] = [
    schema,
    nounCheck,
    { name: identCheck.name, pass: identCheck.pass, detail: identCheck.detail },
    checkForbidden(placeholderFree),
    checkMustNotClaim(placeholderFree, input.expect?.mustNotClaim ?? []),
    checkMustMention(placeholderFree, input.expect?.mustMention ?? []),
  ];

  const properNouns: ProperNounStats = {
    total: nounStats.total,
    unexplained: nounStats.unexplained,
    ratio: nounRatio,
    threshold,
    pass: nounPass,
  };

  return {
    checks,
    pass: checks.every((check) => check.pass),
    properNouns,
    unknownIdentifiers: identCheck.unknown,
  };
}
