/**
 * M2 评估器的**跨模块类型集中地**（契约：`docs/notes/m2-contracts.md` §1）。
 *
 * 本文件只放类型，不放实现、不放常量、不发网络请求。四个实现 agent 共用这里的字段名，
 * 因此**不得改名、不得增删语义**；发现契约与代码冲突时改代码或回报指挥官，不擅自改口径。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 一、五个类型不在本文件定义（唯一定义处是 `eval/rules.ts`）
 * ─────────────────────────────────────────────────────────────────────────
 * `RuleExpect` / `CheckOutcome` / `ProperNounStats` / `RuleCheckInput` / `RuleCheckResult`
 * 已经由规则模块交付并有 53 条单测钉住形状。本文件只做**再导出**，不复制定义：
 * 两份定义在结构兼容处不会有编译错误提示，只会在某天悄悄漂移，而报告与规则判定
 * 恰恰靠这些字段对上号。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 二、`EvalExpect` 的选择：**类型别名指向 `RuleExpect`**，不是另写一份 interface
 * ─────────────────────────────────────────────────────────────────────────
 * 契约 §1.2 把 `EvalExpect` 与 `RuleExpect` 写成两个结构相同的 interface，并要求
 * 「`EvalSample.expect` 能直接传给 `checkRules`」。可选做法有两条：
 *   1. 另写一份 interface —— 满足「结构赋值兼容」，但正是上面说的漂移温床；
 *   2. `export type EvalExpect = RuleExpect` —— 两者**字面上是同一个类型**，兼容性由
 *      类型系统保证而不是靠人眼比对。
 * 选 2。评估样本用的是「期望要点」这个业务名字，规则模块用的是「规则入参」这个名字，
 * 别名让两边各留语义名字，同时消除漂移路径。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三、外部类型不重新定义
 * ─────────────────────────────────────────────────────────────────────────
 * - `SymbolKind`：`src/core/types.ts`（契约 §1.8，13 个字符串标签）；
 * - `CompletionUsage`：`src/core/llm/client.ts`（契约 §1.4 末）。
 * 两者都是**解释链路的既有事实**，评估器只消费。重新定义一份会让「报告里的 usage 汇总」
 * 与「客户端实际记账」变成两套字段，对不上账时无法判断是哪边的错。
 */

import type { SymbolKind } from '../src/core/types.ts';
import type { CompletionUsage } from '../src/core/llm/client.ts';
import type { LayerName } from '../src/core/llm/schema.ts';
// RuleCheckResult 既要在下方 SampleResult 里用，也要再导出，故先 import 再 export。
import type { RuleExpect, RuleCheckResult } from './rules.ts';

// 唯一定义处是 eval/rules.ts；这里只再导出，供「只 import eval/types.ts」的调用方使用。
export type {
  RuleExpect,
  CheckOutcome,
  ProperNounStats,
  RuleCheckInput,
  RuleCheckResult,
} from './rules.ts';

// ---------------------------------------------------------------------------
// 1.1 / 1.2 样本与期望
// ---------------------------------------------------------------------------

/** 05 §5.1 的样本字段。file 是相对仓库根的 POSIX 路径，指向 eval/fixtures/samples/ 下的副本。 */
export interface EvalSample {
  id: string;
  lang: 'cpp' | 'c' | 'ets' | 'ts';
  /** 相对仓库根，POSIX；必须以 eval/fixtures/samples/ 开头 */
  file: string;
  /** 副本文件里的行号，1-based（不是原源码行号） */
  line: number;
  /** 0-based；仅记录，M2 不参与符号定位 */
  column: number;
  /** 期望命中的符号名；不参与自动判定 */
  rangeHint: string;
  tags: string[];
  difficulty: 'easy' | 'medium' | 'hard';
  /**
   * 录制输出：这条样本上一次合格解释的**原始文本**（`parseLayerOutput` 的输入）。
   *
   * 为什么需要（`docs/notes/m2-status.md` 裁定 35）：`--rules-only` 的语义是
   * 「零网关调用地下跑规则检查」，而 `checkRules` 的 `fields` 只能来自模型输出。
   * 没有这个字段，`--rules-only` 除了「数据集能读、符号能定位」之外什么都证明不了，
   * 却会在报告里显示成「规则通过率 100%」——把「没检查」说成「全过」。
   *
   * 为什么存原始文本而不是解析后的 `fields`：`parseLayerOutput` 本身就是六项规则检查
   * 的第一项（schema 合法性），存 fields 等于跳过第一项。
   *
   * 缺省时 `--rules-only` **必须拒绝执行**（抛 `EvalDatasetError`），不许静默跳过规则。
   */
  modelOutput?: string;
  expect: EvalExpect;
  notes: string | null;
}

/**
 * 05 §5.1 的期望要点。就是 `RuleExpect`（见文件头第二节）：同一个形状，不给第二份定义。
 * `riskHints` 不参与自动打分，只喂给裁判（`eval/rules.ts` 不得读取它，由反向用例保证）。
 */
export type EvalExpect = RuleExpect;

// ---------------------------------------------------------------------------
// 1.3 报告层的耗时警告
// ---------------------------------------------------------------------------

/**
 * 报告层的耗时警告。生产者在 eval/report.ts（从 SampleResult.timings.explainMs 与
 * ReportConfig.latencyLimitMs 构造），eval/rules.ts 不做耗时检查。
 * 05 §5.2「记警告，不计入分数但计入报告」。
 */
export interface LatencyCheck {
  passed: boolean;
  latencyMs: number;
  /** 门槛值（口径见契约 §9 的 M-2：DoD 写 2.5s，§5.2 写 3.0/4.5s；本契约取 2500） */
  limitMs: number;
}

// ---------------------------------------------------------------------------
// 1.4 裁判
// ---------------------------------------------------------------------------

/** 单个维度的分数：1–5 的整数。 */
export type JudgeScore = 1 | 2 | 3 | 4 | 5;

/** 一次裁判调用的分数。两次裁判的聚合在 SampleResult.finalScores。 */
export interface JudgeScores {
  accuracy: JudgeScore;
  friendly: JudgeScore;
  /**
   * 风险维度。**只有 L2/L3/L4 适用**：这几层的 `FIELD_CHAR_LIMITS` 含承载风险的字段
   * （`trap` / `upstream,itself,downstream` / `answer`），裁判按 1–5 打分。
   *
   * L0/L1 的 schema（`L0 {text}` / `L1 {what, why}`）**没有风险字段**，模型无从写风险，
   * 裁判也**不打这一维**（见 `eval/judge.ts` 的 `judgeDimensions`），值为 `null`。
   * `null` 的语义是**「不适用」**，不是「0 分」，也不是「采样缺失」：
   * - 聚合时 `null` **不计入均分**、也不占分母（`eval/report.ts` 的 `buildAggregates`）；
   * - 报告分数表对该层显示「不适用（该层 schema 无 risk 字段）」；
   * - JSON 序列化后是 `"risk": null`（显式不适用），与老报告的 `"risk": 3`（数字）并存可读。
   */
  risk: JudgeScore | null;
  /** 一句理由，非空（见契约 §4.5 的判非法规则） */
  reason: string;
}

/** 一次裁判调用的结果（含失败）。 */
export interface JudgeCallResult {
  /** ok = 拿到合法分数；malformed = 结构不合法；gateway-error = 传输层失败 */
  status: 'ok' | 'malformed' | 'gateway-error';
  /** status 为 ok 时非 null */
  scores: JudgeScores | null;
  /** 模型原始输出（截断到 2000 字符保存，供人工复核） */
  raw: string;
  /** usage；网关失败时为 null */
  usage: CompletionUsage | null;
  latencyMs: number;
  /** 失败原因：'duplicate-key' | 'bad-json' | 'out-of-range' | 'empty-reason' | GatewayError.kind */
  failureKind: string | null;
  /** 实际发出的 HTTP 请求数（含内部重试），用于 500 次上限的计数 */
  httpCalls: number;
}

// ---------------------------------------------------------------------------
// 1.5 单条样本结果
// ---------------------------------------------------------------------------

/** 一条样本的最终状态。判定优先级：symbol-not-found > gateway-error > rule-failed > judge-failed > ok */
export type SampleStatus =
  | 'ok' // 规则全过 且 有至少一次有效裁判
  | 'rule-failed' // 规则检查未过（规则是硬闸）
  | 'judge-failed' // 规则过了，但两次裁判都没拿到合法分数
  | 'symbol-not-found' // 样本的 file/line 定位不到符号（样本本身有问题）
  | 'gateway-error'; // 解释调用本身失败（网络/鉴权/模型）

export interface SampleResult {
  sampleId: string;
  /**
   * 本条样本解释所用的内容层。用 `LayerName`（L0–L4）而不是 `'L0' | 'L1'`：
   * 裁定 48 要求聚合**按层分组**，报告要能表达「这一层没有某个维度」；
   * M2 目前只跑 L0/L1，但类型不该把将来的 L2–L4 挡在门外。
   */
  layer: LayerName;
  symbol: { name: string; kind: SymbolKind; startLine: number; endLine: number } | null;
  modelOutputRaw: string;
  parsed: { fields: Record<string, string>; terms: string[] } | null;
  ruleCheck: RuleCheckResult | null;
  judgeCalls: JudgeCallResult[];
  finalScores: JudgeScores | null;
  judgeReason: string | null;
  timings: { explainMs: number; ruleMs: number; judgeMs: number; totalMs: number };
  usage: CompletionUsage;
  status: SampleStatus;
}

// ---------------------------------------------------------------------------
// 1.6 报告
// ---------------------------------------------------------------------------

export interface ReportConfig {
  layer: LayerName;
  /** 裁判模式：single = 每条判一次（默认，契约 §4.6）；double = 判两次取低分（05 §5.2 的原始口径） */
  judgeMode: 'single' | 'double';
  /** 单次解释耗时门槛（ms），默认 2500（契约 §3.5 / §9 的 M-2）；供 report.ts 生成 LatencyCheck 警告 */
  latencyLimitMs: number;
  judgeModel: string; // 'qwen3.8-flash'
  judgeTemperature: number; // 0
  judgeMaxTokens: number; // 见契约 §4.2
  judgePromptVersion: string; // 'judge-v2'（judge-v1 → v2：按层分维度，裁定 48）
  judgePromptSha256: string; // 拼好的 prompt 模板全文的 sha256（hex）
  /** 按层整数（S6 / 02 §2.7）。取本轮实际生效的值 */
  promptVersions: { L0: number; L1: number };
  /** 解释调用用的模型别名 */
  explainModel: string;
  /** 全局发号间隔（ms），取自 S5 的 1100 */
  intervalMs: number;
  callCap: number; // 500
  wallClockCapMs: number; // 900_000
  /** 是否只跑规则、不调裁判 */
  rulesOnly: boolean;
  /** 给了 --limit 时记录实际条数；未给为 null。带 limit 的报告不得写基线（契约 §5.3） */
  limit: number | null;
}

/**
 * 均分口径：只对 finalScores !== null 的样本求算术平均，分母是 `scored`；
 * `total` 是全量条数（契约 §1.6 原文写「分母为样本数，写在 sampleCount 里」，
 * 但接口里没有 sampleCount 字段，实际拆成 scored/total 两个，见交付报告的冲突一节）。
 */
/** 某一内容层的聚合（裁定 48：聚合必须按层分组，不能把不同层混成一个总均分）。 */
export interface LayerAggregate {
  /** 该层参与均分的样本数（finalScores !== null） */
  scored: number;
  /** 该层总样本数 */
  total: number;
  accuracy: number | null;
  friendly: number | null;
  /**
   * 风险维度均分。该层 schema 无 risk 字段（L0/L1）时恒为 `null`（不适用），
   * 与「该层没有计分样本」也返回 null 的情况靠 `riskApplicable` 区分。
   */
  risk: number | null;
  /** 该层是否适用 risk 维度（L2/L3/L4 为 true；L0/L1 为 false）。 */
  riskApplicable: boolean;
}

export interface ReportAggregates {
  /** 参与均分的样本数（finalScores !== null 的条数） */
  scored: number;
  /** 总样本数 */
  total: number;
  accuracy: number | null;
  friendly: number | null;
  risk: number | null;
  /**
   * 按内容层分组的聚合（裁定 48）。键至少含本轮出现的层；未出现的层不写。
   * 顶层 `risk` 只有在**所有计分样本都适用 risk** 时才是有效均分，否则顶层 `risk`
   * 仍是「适用的那一部分样本」的均分——报告必须同时看 `byLayer` 才知道哪层不适用。
   */
  byLayer: Partial<Record<LayerName, LayerAggregate>>;
  /** 规则检查通过率 = 规则通过数 / 有 ruleCheck 的样本数 */
  rulePassRate: number | null;
  /** 规则检查各项的通过数。键名取 eval/rules.ts 的 CHECK_NAMES 六个值（中文名即键），未跑的项记 0 */
  ruleBreakdown: Record<string, number>;
  /** 按 status 的计数 */
  statusCounts: Record<SampleStatus, number>;
  /** 按 tags 里的类别标签分组的中位数/均分（M2 只用 accuracy），缺 tag 的样本归入 '__untagged__' */
  byTag: Record<string, { count: number; accuracy: number | null }>;
  /** 耗时统计（毫秒）：解释调用与裁判调用分开 */
  latency: {
    explainP50: number;
    explainP95: number;
    judgeP50: number;
    judgeP95: number;
  };
  /** usage 汇总 */
  usage: CompletionUsage;
}

export interface Report {
  schemaVersion: 1;
  generatedAt: string;
  dataset: { path: string; sha256: string; count: number };
  config: ReportConfig;
  samples: SampleResult[];
  aggregates: ReportAggregates;
  /** status !== 'ok' 的样本，按 sampleId 排序 */
  failures: Array<{ sampleId: string; status: SampleStatus; reasons: string[] }>;
  /** 实际发出的 HTTP 请求数（含重试） */
  calls: number;
  aborted: {
    reason: 'call-budget-exceeded' | 'wall-clock-timeout' | 'user-abort';
    atSampleId: string | null;
  } | null;
}

// ---------------------------------------------------------------------------
// 1.7 基线与门禁
// ---------------------------------------------------------------------------

/** eval/baselines/v1.json 的内容。写基线 = 从 Report 蒸馏，不手写。 */
export interface Baseline {
  schemaVersion: 1;
  generatedAt: string;
  /** 基线来自哪次评估（数据集路径 + sha256 + 条数） */
  dataset: { path: string; sha256: string; count: number };
  /** 生成基线时的 prompt 版本与裁判 prompt 指纹；不一致时 gate 必须先报「尺子换了」 */
  promptVersions: { L0: number; L1: number };
  judgePromptVersion: string;
  judgePromptSha256: string;
  judgeModel: string;
  aggregates: {
    scored: number;
    accuracy: number | null;
    friendly: number | null;
    risk: number | null;
    rulePassRate: number | null;
  };
  /** 逐条分数，用于「哪些样本退化了」的对比 */
  perSample: Array<{
    sampleId: string;
    accuracy: number | null;
    friendly: number | null;
    risk: number | null;
    status: SampleStatus;
  }>;
}

/** 与基线比对的结果。 */
export interface GateResult {
  /** 基线文件路径与它自己的 sha256（报告里记录，便于追溯） */
  baselinePath: string;
  baselineSha256: string;
  /** 尺子是否换了：promptVersions / judgePromptSha256 / judgeModel / dataset.sha256 任一不同则为 true */
  rulerChanged: boolean;
  /** 尺子换了的时候，说明是哪一项（数组，人读） */
  rulerChanges: string[];
  /** 各维度的变化量（本轮 - 基线）；null 表示任一侧无数据 */
  deltas: { accuracy: number | null; friendly: number | null; risk: number | null; rulePassRate: number | null };
  /** 阈值（见契约 §5.4） */
  thresholds: { dimensionDrop: number; rulePassRateDrop: number };
  /** 逐条退化清单（某维度比基线低 >= threshold 的样本） */
  regressions: Array<{ sampleId: string; dimension: 'accuracy' | 'friendly' | 'risk'; baseline: number; current: number }>;
  /** 新增失败样本（基线 ok / 本轮非 ok） */
  newFailures: string[];
  /** 结论 */
  passed: boolean;
  /** 判定理由（中文，逐条），CLI 直接打印 */
  reasons: string[];
}
