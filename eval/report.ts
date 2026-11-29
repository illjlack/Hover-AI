/**
 * 评估报告：聚合、渲染、落盘、基线蒸馏与门禁比对。
 *
 * 契约（唯一权威）：`docs/notes/m2-contracts.md` 的 §1.6 / §1.7 / §2.3 / §4.5 / §5.4 / §5.5。
 * 设计依据：`docs/design/05-engineering.md` §5.2–§5.5（下面简称 05 §5.x）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 一、纯函数边界（这是本模块能自测的前提）
 * ─────────────────────────────────────────────────────────────────────────
 * `writeReport` 是**唯一**写文件的函数；`buildReport` / `renderMarkdown` /
 * `renderScoreTable` / `compareWithBaseline` 都不碰 IO，也不读 `Date.now()`：
 * 时间戳由 `ReportInput.generatedAt` 从外部传入。理由：报告是「分数」的最终来源，
 * 一旦它自己随时钟漂移或读盘，单测就只能靠「差不多」，而门禁结论必须可复现。
 *
 * `loadBaseline` 会读盘（它本来就是「把基线文件读进来」），但**不抛错**：文件不存在、
 * JSON 坏了、结构不合法一律返回 `null`，由调用方决定是退出码 1 还是「无基线可比」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 二、聚合口径（每一处都写清「为什么」，避免后来者按直觉改）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **均分只对 `finalScores !== null` 的样本算**（05 §5.2）。`judge-failed` 的样本
 *    记 0 分会把「裁判坏了」与「解释很差」混成一件事（§4.5），所以它既不进分子也不进
 *    分母，只在 `scored` 与失败清单里体现。分母是 `scored`，总样本数是 `total`。
 * 2. **`ruleBreakdown` 的键名取 `CHECK_NAMES` 的六个中文名，绝不按 `checks[0]` 下标取**。
 *    规则项的数组顺序是 `eval/rules.ts` 的实现细节，报告若按下标对齐，将来规则顺序
 *    一变，表格就会把「schema 通过数」写到「禁用词」列上，而且**不会有任何报错**。
 * 3. **`statusCounts` 写全五个枚举值**（含 0）。少一个键会让「本轮没有 ok 样本」和
 *    「字段忘了写」在报告里长得一样。
 * 4. **`byTag` 缺 tag 归 `__untagged__`**（契约 §1.6 逐字）。一条样本有多个 tag 时
 *    在每组各计一次（tags 是类别标签，不是互斥分区）。
 * 5. **P50/P95 用线性插值（R-7，与 numpy/Excel PERCENTILE.INC 同法）**，不取整。
 *    偶数条时 P50 是中间两个值的平均（如 `[1,2,3,4]` → 2.5），这正是「中位数」的
 *    常识口径；取最近秩会让偶数条的中位数偏向上半区，与「中位」二字不符。
 *    空数组返回 0（类型是非空 `number`，且渲染层会按「无数据」显示为 `—`）。
 * 6. **usage 汇总按样本求和**：`SampleResult.usage` 已含「本条所有调用（解释 + 裁判）」，
 *    再按调用求和会重复计数。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三、门禁判定顺序（§5.4 的 7 条，严格照抄，不合并、不重排）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. 尺子换了：`judgePromptSha256` / `judgeModel` / `dataset.sha256` 任一变化 →
 *    `passed = false`（「必须先重跑基线」）；`promptVersions` / `judgePromptVersion`
 *    变化**不拒绝**，只写进 `reasons`（正常迭代）。
 * 2. 维度退化：任一维度 `delta < -dimensionDrop`（默认 0.15）→ 不通过。
 * 3. 规则通过率退化：`delta < -rulePassRateDrop`（默认 0.05）→ 不通过。
 * 4. 新增失败样本：`newFailures.length > 0` → 不通过。
 * 5. `regressions` 只展示，不一票否决（单条掉分可能是噪声）。
 * 6. 任何 `judge-failed` → 不通过（不看比例，§4.5 硬规则 1）；基线自身含
 *    `judge-failed` 时同样不通过。
 * 7. `judge-failed / total > 3%` → 只追加一条告警 reason，不改判定。
 *
 * 浮点噪声的处理：`delta` 先四舍五入到 6 位小数再与阈值比较。否则「恰好下降 0.15」
 * 可能因 `0.21000000000000085` 这类表示误差被判成 `> 0.15`，把边界情况判反。
 */

import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { CHECK_NAMES } from './rules.ts';
// 循环依赖（run.ts ↔ report.ts）是实测安全的，理由见下方 rejectUncomparable 的注释。
import { EvalDatasetError } from './run.ts';
import { layerHasRiskDimension } from './judge.ts';
import type { LayerName } from '../src/core/llm/schema.ts';
import type {
  Baseline,
  EvalSample,
  GateResult,
  JudgeCallResult,
  JudgeScore,
  LatencyCheck,
  LayerAggregate,
  Report,
  ReportAggregates,
  ReportConfig,
  SampleResult,
  SampleStatus,
} from './types.ts';
import type { CompletionUsage } from '../src/core/llm/client.ts';

// ---------------------------------------------------------------------------
// 常量与错误
// ---------------------------------------------------------------------------

/** 样本状态的固定枚举顺序（报告与计数都按此顺序，保证输出稳定）。 */
const SAMPLE_STATUSES: readonly SampleStatus[] = [
  'ok',
  'rule-failed',
  'judge-failed',
  'symbol-not-found',
  'gateway-error',
];

/** 缺 tag 的样本归入的伪类别（契约 §1.6 逐字）。 */
const UNTAGGED = '__untagged__';

/** 内容层的固定顺序（报告按此输出，保证可复现）。 */
const LAYER_ORDER: readonly LayerName[] = ['L0', 'L1', 'L2', 'L3', 'L4'];

/** 维度退化阈值：0.15 是裁判噪声量级（05 §1 M2 验证第 4 条），超过它才算真退化。 */
const DEFAULT_DIMENSION_DROP = 0.15;

/** 规则通过率退化阈值：规则是硬闸，容忍度更低（§5.4 第 3 条）。 */
const DEFAULT_RULE_PASS_RATE_DROP = 0.05;

/** judge-failed 告警线：> 3% 时追加一条「先修裁判链路」的理由（§4.5 硬规则 2）。 */
const JUDGE_FAILED_WARN_RATIO = 0.03;

/**
 * 拒绝在「不可比」的报告上继续动作（目前只用于 `buildBaseline`）。
 *
 * **`EvalDatasetError` 的唯一定义处是 `eval/run.ts`**（契约 §2.4）——两份同名类会让
 * `instanceof` 互不认账，CLI 的 `catch (err) { if (err instanceof EvalDatasetError) exit(1) }`
 * 会漏掉其中一种，退出码映射直接出错。所以这里从 `./run.ts` import，不自己定义。
 *
 * **循环依赖（`run.ts` ↔ `report.ts`）是实测过的，安全**（2026-11-27，指挥官亲验）：
 * - 从 `report.ts` 进入（最坏路径：先求值 report，此时 run.ts 尚未求值）→ `buildBaseline`
 *   抛出的对象 `instanceof EvalDatasetError` 为 **true**，`name`/`detail` 均正确；
 * - 从 `run.ts` 进入 → 模块加载正常。
 * 能成立的原因是 `EvalDatasetError` 在 `run.ts` 顶层**早于** `renderModelOutput` 之流求值，
 * 且 ESM 的活绑定让 `report.ts` 在**运行时**取到已初始化的类。**不要把这个 import 挪到
 * 文件顶部以外的位置，也不要在模块顶层 `new EvalDatasetError(...)`**——那才会踩 TDZ。
 *
 * **不拼前缀**：类名本身就是类型标识（`err.name === 'EvalDatasetError'`），message 只放
 * 内容。CLI 已按类名判定并统一渲染成「数据集或参数错误：<内容>」，这里再拼一次前缀
 * 会得到「数据集或参数错误：EvalDatasetError：…」的双前缀。
 *
 * 2026-11-27 修正：原先这里拼了前缀，是为了在类还不存在时用字符串前缀给人读；
 * `run.ts` 落地后失去了理由。CLI 侧仍保留一次幂等剥离（`formatEvalDatasetError`）
 * 兜住旧调用点，但那不该成为常态——**新代码一律不拼前缀**。
 */
function rejectUncomparable(detail: string): never {
  throw new EvalDatasetError(detail);
}

// ---------------------------------------------------------------------------
// 2.3 buildReport
// ---------------------------------------------------------------------------

/** `buildReport` 的入参（契约 §2.3 逐字）。 */
export interface ReportInput {
  samples: EvalSample[];
  results: SampleResult[];
  config: ReportConfig;
  dataset: { path: string; sha256: string; count: number };
  calls: number;
  aborted: Report['aborted'];
  /** 由调用方给出，绝不在这里读时钟（保证纯函数）。 */
  generatedAt: string;
}

/** 由逐条结果拼出 Report（含聚合）。纯函数：无 IO、无时钟。 */
export function buildReport(input: ReportInput): Report {
  const aggregates = buildAggregates(input.results, input.samples);
  const failures = buildFailures(input.results);

  return {
    schemaVersion: 1,
    generatedAt: input.generatedAt,
    dataset: { ...input.dataset },
    config: { ...input.config },
    samples: input.results,
    aggregates,
    failures,
    calls: input.calls,
    aborted: input.aborted,
  };
}

/** 聚合计算。只有纯数据变换，独立出来便于单测直接钉口径。 */
function buildAggregates(
  results: readonly SampleResult[],
  samples: readonly EvalSample[],
): ReportAggregates {
  // --- 均分：只对拿到合法分数的样本 ---
  // **分母取 `scored`，不取 `total`**（裁定 29，2026-11-27）。拿 `total` 当分母等于
  // 把「没判出分」当「0 分」，那是把测量失败算成质量差；防滥用靠的是「任何 judge-failed
  // 即 gate 不通过」这条硬规则（§5.4 第 6 条），不靠把分母撑大。
  // 契约 §1.6 字段表里的「分母为样本数，写在 sampleCount 里」是笔误：`ReportAggregates`
  // 只有 `scored` 与 `total`，没有 `sampleCount`。
  const scoredScores = results
    .map((r) => r.finalScores)
    .filter((s): s is NonNullable<typeof s> => s !== null);
  const scored = scoredScores.length;

  const accuracy = mean(scoredScores.map((s) => s.accuracy));
  const friendly = mean(scoredScores.map((s) => s.friendly));
  // risk 在 L0/L1 是 null（不适用，裁定 48）：**null 不参与均分，也不占分母**。
  // `mean([])` 返回 null，正好对应「本轮没有适用 risk 的样本」。
  const riskValues = scoredScores
    .map((s) => s.risk)
    .filter((value): value is JudgeScore => value !== null);
  const risk = mean(riskValues);

  // --- 按层分组（裁定 48）---
  // 当前把 20 条 L1 混在一起算总均分，会掩盖「这层没有 risk 维度」这个事实。
  // 按层汇总后，报告能对 L0/L1 明写「风险提示：不适用（该层 schema 无 risk 字段）」。
  const byLayer = buildLayerAggregates(results);

  // --- 规则通过率：分母是「有 ruleCheck 的样本数」，不是 total ---
  // 没跑规则的样本（如 symbol-not-found、gateway-error）不该拉低通过率。
  const withRules = results.filter((r) => r.ruleCheck !== null);
  const rulePassed = withRules.filter((r) => r.ruleCheck?.pass === true).length;
  const rulePassRate = withRules.length === 0 ? null : rulePassed / withRules.length;

  // --- 逐项规则通过数：按 name 匹配，不用下标 ---
  const ruleBreakdown: Record<string, number> = {};
  for (const name of Object.values(CHECK_NAMES)) {
    ruleBreakdown[name] = 0;
  }
  for (const r of results) {
    if (r.ruleCheck === null) continue;
    for (const outcome of r.ruleCheck.checks) {
      if (!outcome.pass) continue;
      // 只累加已知的六项；未知名字丢弃（防止规则侧新增项时报告悄悄多一列）。
      if (Object.prototype.hasOwnProperty.call(ruleBreakdown, outcome.name)) {
        ruleBreakdown[outcome.name] = (ruleBreakdown[outcome.name] ?? 0) + 1;
      }
    }
  }

  // --- status 计数：写全五个枚举 ---
  const statusCounts: Record<SampleStatus, number> = {
    ok: 0,
    'rule-failed': 0,
    'judge-failed': 0,
    'symbol-not-found': 0,
    'gateway-error': 0,
  };
  for (const r of results) statusCounts[r.status] += 1;

  // --- byTag：用 samples 的 tags 分组（SampleResult 没有 tags 字段）---
  const tagsById = new Map<string, readonly string[]>();
  for (const sample of samples) tagsById.set(sample.id, sample.tags);
  const tagAcc = new Map<string, { count: number; sum: number; scored: number }>();
  for (const r of results) {
    const tags = tagsById.get(r.sampleId) ?? [];
    const groups = tags.length === 0 ? [UNTAGGED] : tags;
    for (const tag of groups) {
      const acc = tagAcc.get(tag) ?? { count: 0, sum: 0, scored: 0 };
      acc.count += 1;
      if (r.finalScores !== null) {
        acc.sum += r.finalScores.accuracy;
        acc.scored += 1;
      }
      tagAcc.set(tag, acc);
    }
  }
  const byTag: Record<string, { count: number; accuracy: number | null }> = {};
  for (const tag of sortTagKeys([...tagAcc.keys()])) {
    const acc = tagAcc.get(tag);
    if (acc === undefined) continue;
    byTag[tag] = {
      count: acc.count,
      accuracy: acc.scored === 0 ? null : acc.sum / acc.scored,
    };
  }

  // --- 耗时：解释按样本，裁判按调用 ---
  // 解释调用每条样本恰好一次（explainMs）；裁判在 double 模式下每条两次，
  // 用「按调用」统计才能与探针口径（单次 1.28s）对上，而不是把两次之和当一次。
  const explainLatencies = results.map((r) => r.timings.explainMs);
  const judgeLatencies: number[] = [];
  for (const r of results) {
    for (const call of r.judgeCalls) judgeLatencies.push(call.latencyMs);
  }
  const explainSorted = sortNumbers(explainLatencies);
  const judgeSorted = sortNumbers(judgeLatencies);

  return {
    scored,
    total: results.length,
    accuracy,
    friendly,
    risk,
    byLayer,
    rulePassRate,
    ruleBreakdown,
    statusCounts,
    byTag,
    latency: {
      explainP50: percentile(explainSorted, 0.5),
      explainP95: percentile(explainSorted, 0.95),
      judgeP50: percentile(judgeSorted, 0.5),
      judgeP95: percentile(judgeSorted, 0.95),
    },
    usage: sumUsage(results.map((r) => r.usage)),
  };
}

/**
 * 按内容层分组聚合（裁定 48）。只对出现过的层写键；每层内部再按「只统计
 * `finalScores !== null` 的样本」算均分，与顶层口径一致。
 *
 * risk 的「不适用」与「无计分样本」不能混为一谈：
 * - `riskApplicable = false`（L0/L1）：该层 schema 没有风险字段，`risk` 恒为 null；
 * - `riskApplicable = true` 但 `scored = 0`：该层有 risk 维度但本轮没判出分，`risk` 也是 null。
 * 报告渲染要看 `riskApplicable` 决定显示「不适用」还是「—」。
 */
function buildLayerAggregates(
  results: readonly SampleResult[],
): Partial<Record<LayerName, LayerAggregate>> {
  const acc = new Map<LayerName, { total: number; acc: number[]; fri: number[]; risk: number[] }>();
  for (const r of results) {
    const entry = acc.get(r.layer) ?? { total: 0, acc: [], fri: [], risk: [] };
    entry.total += 1;
    if (r.finalScores !== null) {
      entry.acc.push(r.finalScores.accuracy);
      entry.fri.push(r.finalScores.friendly);
      // 只在该层**适用** risk 且确实有数字时才纳入：L0/L1 的 risk 恒为 null，
      // 即便历史数据里混入了数字（老报告的 L1 样本），也不把无意义的分算进该层均分。
      if (layerHasRiskDimension(r.layer) && r.finalScores.risk !== null) {
        entry.risk.push(r.finalScores.risk);
      }
    }
    acc.set(r.layer, entry);
  }

  const byLayer: Partial<Record<LayerName, LayerAggregate>> = {};
  // 固定层序输出，保证报告可复现（不依赖 Map 的插入顺序）。
  for (const layer of LAYER_ORDER) {
    const entry = acc.get(layer);
    if (entry === undefined) continue;
    byLayer[layer] = {
      scored: entry.acc.length,
      total: entry.total,
      accuracy: mean(entry.acc),
      friendly: mean(entry.fri),
      risk: mean(entry.risk),
      riskApplicable: layerHasRiskDimension(layer),
    };
  }
  return byLayer;
}

/** `status !== 'ok'` 的样本，按 sampleId 排序，并给出人可读的失败原因。 */
function buildFailures(
  results: readonly SampleResult[],
): Report['failures'] {
  return results
    .filter((r) => r.status !== 'ok')
    .slice()
    .sort((a, b) => a.sampleId.localeCompare(b.sampleId))
    .map((r) => ({
      sampleId: r.sampleId,
      status: r.status,
      reasons: buildFailureReasons(r),
    }));
}

/**
 * 构造一条失败样本的 reasons。
 *
 * `judge-failed` 必须能一眼分出「裁判输出畸形」还是「网关坏了」（§4.5 明写），
 * 因此逐次裁判调用都写出行形态与 `failureKind`，绝不只给一个总数。
 */
function buildFailureReasons(result: SampleResult): string[] {
  const reasons: string[] = [];

  if (result.status === 'rule-failed') {
    const failedNames =
      result.ruleCheck === null
        ? []
        : result.ruleCheck.checks.filter((c) => !c.pass).map((c) => c.name);
    reasons.push(
      failedNames.length === 0
        ? '规则检查未通过（未记录失败项）'
        : `规则检查未通过：${failedNames.join('、')}`,
    );
  }

  if (result.status === 'judge-failed') {
    const failedCalls = result.judgeCalls.filter((c) => c.status !== 'ok');
    if (failedCalls.length === 0) {
      reasons.push('裁判失败（无裁判调用记录）');
    } else {
      for (const call of failedCalls) {
        reasons.push(`裁判失败：${describeJudgeCallFailure(call)}`);
      }
    }
  }

  if (result.status === 'symbol-not-found') {
    reasons.push('样本指定行未定位到符号');
  }

  if (result.status === 'gateway-error') {
    reasons.push('解释调用失败（网关错误）');
  }

  // 兜底：状态非 ok 但上面没有命中（未来新增状态时不让清单变成空数组）。
  if (reasons.length === 0) {
    reasons.push(`未成功完成（status=${result.status}）`);
  }

  return reasons;
}

/** 把一次失败裁判调用写成「judge-malformed（duplicate-key）」这种可分辨的形态。 */
function describeJudgeCallFailure(call: JudgeCallResult): string {
  const kind = call.failureKind ?? '未知原因';
  if (call.status === 'malformed') return `judge-malformed（${kind}）`;
  if (call.status === 'gateway-error') return `gateway-error（${kind}）`;
  return `未成功（${kind}）`;
}

// ---------------------------------------------------------------------------
// 2.3 renderScoreTable / renderMarkdown
// ---------------------------------------------------------------------------

/** stdout 上那张人类可读的分数表（05 §1 M2「用户能看到什么」）。只有汇总，无逐条明细。 */
export function renderScoreTable(report: Report): string {
  const { aggregates, config, dataset } = report;
  const lines: string[] = [];

  const head = report.aborted === null ? '评估完成' : '评估中止';
  lines.push(`${head}：${dataset.path}（${dataset.count} 条，sha256 ${shortSha(dataset.sha256)}…）`);
  lines.push(`解释模型 ${config.explainModel} ・ 裁判 ${config.judgeModel}（${config.judgeMode}）`);
  // `promptVersions` 只有 L0/L1（M2 的 prompt 版本表）；config.layer 现在是 LayerName（L0–L4），
  // 取不到时渲染「—」，避免越界索引在报告里漏出 undefined。
  const layerVersion = config.promptVersions[config.layer as 'L0' | 'L1'] ?? '—';
  lines.push(
    `prompt 版本 ${config.layer}=${layerVersion} ・ 裁判 prompt ${config.judgePromptVersion}（${shortSha(config.judgePromptSha256, 4)}…）`,
  );
  lines.push('');
  lines.push(...scoreTableRows(aggregates));
  lines.push('');
  lines.push(`  失败样本：${failedSummary(aggregates.statusCounts)}`);
  lines.push(`  调用 ${report.calls} 次 ・ 耗时 ${formatDuration(estimateWallClockMs(report))} ・ 解释 ${formatLatency(aggregates.latency.explainP50)} / 裁判 ${formatLatency(aggregates.latency.judgeP50)}`);

  return lines.join('\n');
}

/** 分数表的表格主体。stdout 与 report.md 共用，避免两处口径漂移。 */
function scoreTableRows(aggregates: ReportAggregates): string[] {
  const labelWidth = 12;
  const valueWidth = 9;
  const scoredCell = `${aggregates.scored} / ${aggregates.total}`;
  // 本轮是否全部样本都不适用 risk（例如 20 条全 L1）。若如此，风险行显示「不适用」
  // 而不是「—」（后者看起来像「没测出」）。裁定 48 第 2 条：报告须写
  // 「风险提示：不适用（20 条全为 L1，该层 schema 无 risk 字段）」。
  const riskCell = riskCellText(aggregates);

  const rows: string[] = [];
  rows.push(`  ${padTo('维度', labelWidth)}${padTo('均分', valueWidth)}计分样本`);
  rows.push(`  ${padTo('准确性', labelWidth)}${padTo(formatMean(aggregates.accuracy), valueWidth)}${scoredCell}`);
  rows.push(`  ${padTo('新手友好', labelWidth)}${padTo(formatMean(aggregates.friendly), valueWidth)}${scoredCell}`);
  rows.push(`  ${padTo('风险提示', labelWidth)}${padTo(riskCell.value, valueWidth)}${riskCell.note === '' ? scoredCell : riskCell.note}`);
  rows.push(
    `  ${padTo('规则通过率', labelWidth)}${padTo(formatPercent(aggregates.rulePassRate), valueWidth)}（${ruleBreakdownSummary(aggregates.ruleBreakdown)}）`,
  );
  return rows;
}

/**
 * 风险行在分数表里怎么显示（裁定 48 第 2 条）。
 *
 * 返回 `{ value, note }`：
 * - **所有到场层都不适用 risk**（全 L0/L1）：`value = '不适用'`，`note` 写清原因与条数
 *   （如「（20 条全为 L1，该层 schema 无 risk 字段）」）。
 * - **有适用 risk 的层**（L2/L3/L4 出场）：`value` 是均分；混有不适用的层时 `note`
 *   写「仅 L2/L3/L4」，避免这个均分被误读成覆盖全部样本。
 * - 适用但无计分样本：`value = '—'`（正常「无数据」）。
 */
function riskCellText(aggregates: ReportAggregates): { value: string; note: string } {
  const layers = Object.entries(aggregates.byLayer) as Array<[LayerName, LayerAggregate]>;
  const applicableNames = layers.filter(([, l]) => l.riskApplicable).map(([name]) => name);
  const nonApplicableNames = layers.filter(([, l]) => !l.riskApplicable).map(([name]) => name);

  if (applicableNames.length === 0) {
    // 全是不适用 risk 的层：写明「不适用」+ 原因（层名 + 该层 schema 无 risk 字段）。
    const names = nonApplicableNames.join('、');
    const note = names === '' ? '' : `（${aggregates.total} 条全为 ${names}，该层 schema 无 risk 字段）`;
    return { value: '不适用', note };
  }

  const value = formatMean(aggregates.risk);
  if (nonApplicableNames.length === 0) return { value, note: '' };
  // 混合：值只来自适用层，标注范围，避免被误读成覆盖全部样本。
  return { value, note: `（仅 ${applicableNames.join('/')}）` };
}

/** 风险行的「计分样本」列：不适用时写 `—`，混合时写「仅适用层」，否则 scored/total。 */
function riskScoredCell(aggregates: ReportAggregates): string {
  const layers = Object.values(aggregates.byLayer);
  if (!layers.some((l) => l.riskApplicable)) return '—';
  if (layers.some((l) => !l.riskApplicable)) return '仅适用层';
  return `${aggregates.scored} / ${aggregates.total}`;
}

/**
 * 六项规则通过数的摘要，**顺序与 CHECK_NAMES 一致，键名取中文名**。
 *
 * 短标签（schema/专名/…）只是表格里的列名，取值仍以 `CHECK_NAMES` 的值为键——
 * 若规则侧改了一个中文名，这里会因为查不到键而显示 0，而不是悄悄错位到别的列。
 */
function ruleBreakdownSummary(breakdown: Record<string, number>): string {
  const shortLabels: Record<string, string> = {
    [CHECK_NAMES.schema]: 'schema',
    [CHECK_NAMES.properNouns]: '专名',
    [CHECK_NAMES.identifiers]: '标识符',
    [CHECK_NAMES.forbidden]: '禁用词',
    [CHECK_NAMES.mustNotClaim]: '禁述',
    [CHECK_NAMES.mustMention]: '必提',
  };
  return Object.values(CHECK_NAMES)
    .map((name) => `${shortLabels[name] ?? name} ${breakdown[name] ?? 0}`)
    .join(' / ');
}

/** report.md 的内容（结构固定 6 节，见契约 §5.5）。 */
export function renderMarkdown(report: Report, gate: GateResult | null): string {
  const lines: string[] = [];
  lines.push('# 评估报告', '');
  lines.push(`结论：${conclusionSentence(report, gate)}`, '');

  // 2. 分数表
  lines.push('## 分数表', '');
  const risk = riskCellText(report.aggregates);
  lines.push('| 维度 | 均分 | 计分样本 |');
  lines.push('| --- | --- | --- |');
  lines.push(`| 准确性 | ${formatMean(report.aggregates.accuracy)} | ${report.aggregates.scored} / ${report.aggregates.total} |`);
  lines.push(`| 新手友好 | ${formatMean(report.aggregates.friendly)} | ${report.aggregates.scored} / ${report.aggregates.total} |`);
  // 风险行：L0/L1 显示「不适用（该层 schema 无 risk 字段）」（裁定 48 第 2 条）。
  lines.push(`| 风险提示 | ${risk.value}${risk.note} | ${riskScoredCell(report.aggregates)} |`);
  lines.push(`| 规则通过率 | ${formatPercent(report.aggregates.rulePassRate)} | — |`);
  lines.push('');
  lines.push(`规则通过项：${ruleBreakdownSummary(report.aggregates.ruleBreakdown)}`, '');
  lines.push(
    `耗时：解释 P50 ${formatLatency(report.aggregates.latency.explainP50)} / P95 ${formatLatency(report.aggregates.latency.explainP95)}` +
      ` ・ 裁判 P50 ${formatLatency(report.aggregates.latency.judgeP50)} / P95 ${formatLatency(report.aggregates.latency.judgeP95)}`,
  );
  lines.push(`总耗时 ${formatDuration(estimateWallClockMs(report))} ・ 调用 ${report.calls} 次 ・ 失败样本 ${failedSummary(report.aggregates.statusCounts)}`);
  lines.push(...latencyWarningLines(report));
  lines.push('');

  // 3. 按类别
  lines.push('## 按类别（tags）的准确性', '');
  lines.push('| 类别 | 样本数 | 准确性均分 |');
  lines.push('| --- | --- | --- |');
  for (const tag of Object.keys(report.aggregates.byTag)) {
    const entry = report.aggregates.byTag[tag];
    if (entry === undefined) continue;
    lines.push(`| ${tag} | ${entry.count} | ${formatMean(entry.accuracy)} |`);
  }
  lines.push('');

  // 4. 失败样本清单
  lines.push('## 失败样本清单', '');
  lines.push(...failureSectionLines(report));
  lines.push('');

  // 5. 与基线的 diff
  lines.push('## 与基线的差异', '');
  lines.push(...gateSectionLines(gate));
  lines.push('');

  // 6. 配置
  lines.push('## 配置', '');
  lines.push(...configSectionLines(report));

  return lines.join('\n');
}

/** 第 1 节的一句话结论 + 退出码。中止（退出码 2）优先于门禁结论。 */
function conclusionSentence(report: Report, gate: GateResult | null): string {
  if (report.aborted !== null) {
    const at = report.aborted.atSampleId === null ? '' : `，停在 ${report.aborted.atSampleId}`;
    return `本轮中止（${report.aborted.reason}${at}），退出码 2。`;
  }
  if (gate === null) return '评估完成（未开启门禁），退出码 0。';
  if (gate.passed) return '评估完成，门禁通过，退出码 0。';
  return '评估完成，门禁不通过，退出码 3。';
}

/** 耗时告警：超过 `latencyLimitMs` 的解释调用逐条列出（不计分、不判 gate，§3.5）。 */
function latencyWarningLines(report: Report): string[] {
  const checks = report.samples.map((s) => ({
    sampleId: s.sampleId,
    check: toLatencyCheck(s.timings.explainMs, report.config.latencyLimitMs),
  }));
  const exceeded = checks.filter((entry) => !entry.check.passed);
  if (exceeded.length === 0) return [];
  const ids = exceeded.map((entry) => entry.sampleId).join('、');
  return [`耗时超限（> ${report.config.latencyLimitMs}ms）：${exceeded.length} 条（${ids}）`];
}

/** `LatencyCheck` 的生产者（契约 §1.3 末段：生产在报告层，不在规则层）。 */
function toLatencyCheck(latencyMs: number, limitMs: number): LatencyCheck {
  return { passed: latencyMs <= limitMs, latencyMs, limitMs };
}

/** 第 4 节：失败样本逐条展开。judge-failed 必须写明每次失败原因。 */
function failureSectionLines(report: Report): string[] {
  if (report.failures.length === 0) return ['无失败样本。'];

  const lines: string[] = [`共 ${report.failures.length} 条。`, ''];
  const resultById = new Map<string, SampleResult>();
  for (const result of report.samples) resultById.set(result.sampleId, result);

  for (const failure of report.failures) {
    lines.push(`- \`${failure.sampleId}\`（${failure.status}）`);
    for (const reason of failure.reasons) {
      lines.push(`  - ${reason}`);
    }
    const result = resultById.get(failure.sampleId);
    if (result !== undefined) {
      // 裁判理由：只要拿到过合法裁判就展示，便于人工复核（05 §5.2）。
      if (result.judgeReason !== null) {
        lines.push(`  - 裁判理由：${result.judgeReason}`);
      }
      lines.push(`  - 耗时：${formatLatency(result.timings.totalMs)}`);
    }
  }
  return lines;
}

/** 第 5 节：与基线的 diff。`regressions` 只展示，不参与一票否决（§5.4 第 5 条）。 */
function gateSectionLines(gate: GateResult | null): string[] {
  if (gate === null) return ['未开启门禁。'];

  const lines: string[] = [];
  lines.push(`基线：${gate.baselinePath === '' ? '（未知来源）' : gate.baselinePath}（sha256 ${shortSha(gate.baselineSha256)}…）`);
  lines.push(`结论：${gate.passed ? '通过' : '不通过'}`);
  if (gate.rulerChanged) {
    lines.push(`尺子已变：${gate.rulerChanges.join('；')}`);
  }
  lines.push('');
  lines.push('| 维度 | 变化 | 阈值 |');
  lines.push('| --- | --- | --- |');
  lines.push(`| 准确性 | ${formatDelta(gate.deltas.accuracy)} | -${gate.thresholds.dimensionDrop} |`);
  lines.push(`| 新手友好 | ${formatDelta(gate.deltas.friendly)} | -${gate.thresholds.dimensionDrop} |`);
  lines.push(`| 风险提示 | ${formatDelta(gate.deltas.risk)} | -${gate.thresholds.dimensionDrop} |`);
  lines.push(`| 规则通过率 | ${formatDelta(gate.deltas.rulePassRate)} | -${gate.thresholds.rulePassRateDrop} |`);
  lines.push('');
  lines.push('判定理由：');
  if (gate.reasons.length === 0) {
    lines.push('- （无）');
  } else {
    for (const reason of gate.reasons) lines.push(`- ${reason}`);
  }
  if (gate.newFailures.length > 0) {
    lines.push('', `新增失败样本（${gate.newFailures.length} 条）：${gate.newFailures.join('、')}`);
  }
  if (gate.regressions.length > 0) {
    lines.push('', '逐条退化（仅供参考）：');
    for (const reg of gate.regressions) {
      lines.push(`- \`${reg.sampleId}\` ${reg.dimension}：${reg.baseline} → ${reg.current}`);
    }
  }
  return lines;
}

/** 第 6 节：配置（可复现性）。 */
function configSectionLines(report: Report): string[] {
  const c = report.config;
  return [
    `- 数据集：${report.dataset.path}（${report.dataset.count} 条，sha256 ${report.dataset.sha256}）`,
    `- 层：${c.layer}`,
    `- 解释模型：${c.explainModel}`,
    `- 裁判模型：${c.judgeModel} ・ 模式 ${c.judgeMode} ・ temperature ${c.judgeTemperature} ・ maxTokens ${c.judgeMaxTokens}`,
    `- prompt 版本：L0=${c.promptVersions.L0} ・ L1=${c.promptVersions.L1}`,
    `- 裁判 prompt：${c.judgePromptVersion}（sha256 ${c.judgePromptSha256}）`,
    `- 发号间隔：${c.intervalMs}ms ・ 调用上限 ${c.callCap} ・ 墙钟上限 ${c.wallClockCapMs}ms`,
    `- 单次解释耗时门槛：${c.latencyLimitMs}ms`,
    `- rulesOnly：${c.rulesOnly ? '是' : '否'} ・ limit：${c.limit === null ? '无' : String(c.limit)}`,
    `- 生成时间：${report.generatedAt}`,
  ];
}

// ---------------------------------------------------------------------------
// 2.3 writeReport
// ---------------------------------------------------------------------------

/**
 * 写 `<outDir>/report.json` 与 `<outDir>/report.md`；目录不存在则 mkdir -p。
 *
 * 这是本模块**唯一**的写文件函数。JSON 里的 `gate` 作为顶层附加字段（不污染 `Report`
 * 类型，§5.5）：`{ ...report, gate }`。文件末尾补一个换行，便于 `git diff` / `tail`。
 */
export async function writeReport(
  report: Report,
  gate: GateResult | null,
  outDir: string,
): Promise<{ jsonPath: string; mdPath: string }> {
  await mkdir(outDir, { recursive: true });
  const jsonPath = join(outDir, 'report.json');
  const mdPath = join(outDir, 'report.md');

  const payload = gate === null ? report : { ...report, gate };
  await writeFile(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  await writeFile(mdPath, `${renderMarkdown(report, gate)}\n`, 'utf8');

  return { jsonPath, mdPath };
}

// ---------------------------------------------------------------------------
// 2.3 buildBaseline
// ---------------------------------------------------------------------------

/**
 * 从 Report 蒸馏 Baseline（不含逐条原始输出，`eval/baselines/v1.json` 要进版本控制）。
 *
 * **拒绝在含 `judge-failed` 或中止的报告上建基线**（§4.5 硬规则 1）：这种报告的均分
 * 只在「成功判分的样本」上算，失败样本的分布未知，一旦冻结成基线，后续所有比对都
 * 建立在一个不可比的数上。抛 `EvalDatasetError`（**目前是带该前缀的普通 `Error`**，
 * 等 `eval/run.ts` 落地后接上真类，见文件头的 `rejectUncomparable` 注释）。
 *
 * 注意：`limit !== null` 的报告同样不该建基线（§5.3），但那条约束的落点是 CLI
 * （不提供 `--write-baseline`）；本函数只守「不可比」这条硬门槛，不重复实现 CLI 策略。
 */
export function buildBaseline(report: Report): Baseline {
  const judgeFailed = report.aggregates.statusCounts['judge-failed'];
  if (judgeFailed > 0) {
    rejectUncomparable(
      `本轮有 ${judgeFailed} 条 judge-failed，均分不可与任何基线比较，拒绝据此外推基线（§4.5 硬规则 1）`,
    );
  }
  if (report.aborted !== null) {
    const at = report.aborted.atSampleId === null ? '' : `（停在 ${report.aborted.atSampleId}）`;
    rejectUncomparable(
      `本轮中止（${report.aborted.reason}${at}），样本不完整，拒绝据此建基线`,
    );
  }

  const perSample = report.samples
    .map((s) => ({
      sampleId: s.sampleId,
      accuracy: s.finalScores === null ? null : s.finalScores.accuracy,
      friendly: s.finalScores === null ? null : s.finalScores.friendly,
      risk: s.finalScores === null ? null : s.finalScores.risk,
      status: s.status,
    }))
    .sort((a, b) => a.sampleId.localeCompare(b.sampleId));

  return {
    schemaVersion: 1,
    generatedAt: report.generatedAt,
    dataset: { ...report.dataset },
    promptVersions: { ...report.config.promptVersions },
    judgePromptVersion: report.config.judgePromptVersion,
    judgePromptSha256: report.config.judgePromptSha256,
    judgeModel: report.config.judgeModel,
    aggregates: {
      scored: report.aggregates.scored,
      accuracy: report.aggregates.accuracy,
      friendly: report.aggregates.friendly,
      risk: report.aggregates.risk,
      rulePassRate: report.aggregates.rulePassRate,
    },
    perSample,
  };
}

// ---------------------------------------------------------------------------
// 2.3 loadBaseline
// ---------------------------------------------------------------------------

/**
 * 基线来源登记表。
 *
 * `GateResult` 需要「基线文件路径 + 它自己的 sha256」，但 `compareWithBaseline` 只拿到
 * 一个 `Baseline` 对象（签名里没有路径，§2.3）。路径与文件指纹只能由 `loadBaseline`
 * 在读取时登记，比对时再取回。用 `WeakMap` 而不是给 `Baseline` 加字段：类型是契约
 * 共同编译依据，不擅自扩字段；`WeakMap` 也不阻止对象被回收。
 *
 * 这不是 IO：登记发生在 `loadBaseline` 内，比对本身仍不读盘。手工构造的 `Baseline`
 * 没有登记，回退为「内容指纹 + 空路径」，见 `compareWithBaseline`。
 */
const baselineProvenance = new WeakMap<Baseline, { path: string; sha256: string }>();

/**
 * 读基线文件；不存在、读不了、JSON 不合法或结构不符时返回 `null`（**不抛错**）。
 * 返回 `null` 的处置权交给调用方：CLI 可以按「无基线可比」退出 1，也可以明确报警。
 */
export function loadBaseline(path: string): Baseline | null {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isBaseline(parsed)) return null;
  baselineProvenance.set(parsed, { path, sha256: sha256Hex(raw) });
  return parsed;
}

/**
 * 结构校验。只认「能安全参与比对」的字段，不追求与 `Baseline` 类型逐字段相等：
 * 多出来的字段忽略（基线文件由我们自己的 `buildBaseline` 产出，向前兼容无害）。
 */
function isBaseline(value: unknown): value is Baseline {
  if (!isRecord(value)) return false;
  if (value['schemaVersion'] !== 1) return false;
  if (!isString(value['generatedAt'])) return false;
  if (!isDataset(value['dataset'])) return false;
  if (!isPromptVersions(value['promptVersions'])) return false;
  if (!isString(value['judgePromptVersion'])) return false;
  if (!isString(value['judgePromptSha256'])) return false;
  if (!isString(value['judgeModel'])) return false;
  if (!isAggregates(value['aggregates'])) return false;

  const perSample = value['perSample'];
  if (!Array.isArray(perSample)) return false;
  for (const entry of perSample) {
    if (!isRecord(entry)) return false;
    if (!isString(entry['sampleId'])) return false;
    if (!isNullableScore(entry['accuracy'])) return false;
    if (!isNullableScore(entry['friendly'])) return false;
    if (!isNullableScore(entry['risk'])) return false;
    if (!SAMPLE_STATUSES.includes(entry['status'] as SampleStatus)) return false;
  }
  return true;
}

function isDataset(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return isString(value['path']) && isString(value['sha256']) && typeof value['count'] === 'number';
}

function isPromptVersions(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value['L0'] === 'number' && typeof value['L1'] === 'number';
}

function isAggregates(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value['scored'] !== 'number') return false;
  return (
    isNullableNumber(value['accuracy']) &&
    isNullableNumber(value['friendly']) &&
    isNullableNumber(value['risk']) &&
    isNullableNumber(value['rulePassRate'])
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isNullableNumber(value: unknown): boolean {
  return value === null || typeof value === 'number';
}

function isNullableScore(value: unknown): boolean {
  return value === null || typeof value === 'number';
}

// ---------------------------------------------------------------------------
// 2.3 compareWithBaseline
// ---------------------------------------------------------------------------

/**
 * 与基线比对，产出 `GateResult`。纯函数（不读盘、不读时钟）。
 *
 * 判定顺序严格按 §5.4 的 7 条，见文件头第三节。`reasons` 按 1→2→3→4→6→7 排列
 * （第 5 条 `regressions` 只展示，不产生 reason）。
 */
export function compareWithBaseline(
  report: Report,
  baseline: Baseline,
  thresholds?: { dimensionDrop?: number; rulePassRateDrop?: number },
): GateResult {
  const dimensionDrop = thresholds?.dimensionDrop ?? DEFAULT_DIMENSION_DROP;
  const rulePassRateDrop = thresholds?.rulePassRateDrop ?? DEFAULT_RULE_PASS_RATE_DROP;

  const reasons: string[] = [];
  let passed = true;

  // --- 1. 尺子换了 ---
  const rulerChanges: string[] = [];
  const hardRulerChanges: string[] = [];

  const baselineVersions = baseline.promptVersions;
  const currentVersions = report.config.promptVersions;
  if (
    baselineVersions.L0 !== currentVersions.L0 ||
    baselineVersions.L1 !== currentVersions.L1
  ) {
    rulerChanges.push(
      `prompt 版本 L0=${baselineVersions.L0}/L1=${baselineVersions.L1} → L0=${currentVersions.L0}/L1=${currentVersions.L1}`,
    );
  }
  if (baseline.judgePromptVersion !== report.config.judgePromptVersion) {
    rulerChanges.push(
      `裁判 prompt 版本 ${baseline.judgePromptVersion} → ${report.config.judgePromptVersion}`,
    );
  }
  if (baseline.judgePromptSha256 !== report.config.judgePromptSha256) {
    rulerChanges.push('裁判 prompt 指纹变化');
    hardRulerChanges.push('裁判 prompt 指纹变化');
  }
  if (baseline.judgeModel !== report.config.judgeModel) {
    rulerChanges.push(`裁判模型 ${baseline.judgeModel} → ${report.config.judgeModel}`);
    hardRulerChanges.push('裁判模型变化');
  }
  if (baseline.dataset.sha256 !== report.dataset.sha256) {
    rulerChanges.push('数据集 sha256 变化');
    hardRulerChanges.push('数据集 sha256 变化');
  }

  if (hardRulerChanges.length > 0) {
    passed = false;
    reasons.push(`尺子换了（${hardRulerChanges.join('；')}），必须先重跑基线再比对`);
  }
  if (rulerChanges.length > 0) {
    // prompt 版本 / 裁判 prompt 版本的变化是正常迭代，不拒绝比对，只留痕。
    reasons.push(`尺子有变化：${rulerChanges.join('；')}（版本变化不拒绝比对，属正常迭代）`);
  }

  // --- 2. 维度退化 ---
  const deltas = {
    accuracy: deltaOrNull(report.aggregates.accuracy, baseline.aggregates.accuracy),
    friendly: deltaOrNull(report.aggregates.friendly, baseline.aggregates.friendly),
    risk: deltaOrNull(report.aggregates.risk, baseline.aggregates.risk),
    rulePassRate: deltaOrNull(report.aggregates.rulePassRate, baseline.aggregates.rulePassRate),
  };

  const dimensionLabels: Array<{ key: 'accuracy' | 'friendly' | 'risk'; label: string }> = [
    { key: 'accuracy', label: '准确性' },
    { key: 'friendly', label: '新手友好' },
    { key: 'risk', label: '风险提示' },
  ];
  for (const { key, label } of dimensionLabels) {
    const delta = deltas[key];
    if (delta !== null && delta < -dimensionDrop) {
      passed = false;
      reasons.push(`${label}均分下降 ${formatDrop(-delta)}（阈值 ${dimensionDrop}），判为退化`);
    }
  }

  // --- 3. 规则通过率退化 ---
  if (deltas.rulePassRate !== null && deltas.rulePassRate < -rulePassRateDrop) {
    passed = false;
    reasons.push(
      `规则通过率下降 ${formatDrop(-deltas.rulePassRate)}（阈值 ${rulePassRateDrop}），判为退化`,
    );
  }

  // --- 4. 新增失败样本 ---
  const newFailures = findNewFailures(report, baseline);
  if (newFailures.length > 0) {
    passed = false;
    reasons.push(`新增失败样本 ${newFailures.length} 条：${newFailures.join('、')}`);
  }

  // --- 5. 逐条退化：只展示，不影响 passed ---
  const regressions = findRegressions(report, baseline, dimensionDrop);

  // --- 6. 任何 judge-failed 即不通过（不看比例）---
  const judgeFailed = report.aggregates.statusCounts['judge-failed'];
  if (judgeFailed > 0) {
    passed = false;
    reasons.push(`本轮有 ${judgeFailed} 条 judge-failed，均分不可与基线比较`);
  }
  const baselineJudgeFailed = baseline.perSample.filter((s) => s.status === 'judge-failed').length;
  if (baselineJudgeFailed > 0) {
    passed = false;
    reasons.push(`基线自身含 ${baselineJudgeFailed} 条 judge-failed，不可作为比较基准`);
  }

  // --- 7. 3% 告警线：只追加 reason，不改判定 ---
  const total = report.aggregates.total;
  if (total > 0 && judgeFailed / total > JUDGE_FAILED_WARN_RATIO) {
    reasons.push(
      `裁判链路不稳（${judgeFailed}/${total}，超过 3%），先修裁判再谈分数`,
    );
  }

  if (passed) {
    reasons.push('门禁通过：各维度变化与失败样本均未越过阈值');
  }

  const provenance = baselineProvenance.get(baseline);
  const baselinePath = provenance?.path ?? '';
  const baselineSha256 = provenance?.sha256 ?? sha256Hex(JSON.stringify(baseline));

  return {
    baselinePath,
    baselineSha256,
    rulerChanged: rulerChanges.length > 0,
    rulerChanges,
    deltas,
    thresholds: { dimensionDrop, rulePassRateDrop },
    regressions,
    newFailures,
    passed,
    reasons,
  };
}

/** 基线 ok / 本轮非 ok 的样本（按 id 排序；只比较两边都有的样本）。 */
function findNewFailures(report: Report, baseline: Baseline): string[] {
  const currentStatus = new Map<string, SampleStatus>();
  for (const s of report.samples) currentStatus.set(s.sampleId, s.status);

  const failures: string[] = [];
  for (const base of baseline.perSample) {
    if (base.status !== 'ok') continue;
    const current = currentStatus.get(base.sampleId);
    if (current !== undefined && current !== 'ok') failures.push(base.sampleId);
  }
  return failures.sort((a, b) => a.localeCompare(b));
}

/** 某维度比基线低 >= threshold 的样本（只展示）。 */
function findRegressions(
  report: Report,
  baseline: Baseline,
  threshold: number,
): GateResult['regressions'] {
  const currentById = new Map<string, SampleResult>();
  for (const s of report.samples) currentById.set(s.sampleId, s);

  const regressions: GateResult['regressions'] = [];
  const dimensions: Array<'accuracy' | 'friendly' | 'risk'> = ['accuracy', 'friendly', 'risk'];
  for (const base of baseline.perSample) {
    const current = currentById.get(base.sampleId);
    if (current === undefined || current.finalScores === null) continue;
    for (const dimension of dimensions) {
      const baseValue = base[dimension];
      const currentValue = current.finalScores[dimension];
      // 任一侧为 null 都跳过：L0/L1 的 risk 是 null（不适用，裁定 48），
      // 不能拿 null 做减法（TS 也不允许）。这不影响 accuracy/friendly（它们永远有值）。
      if (baseValue === null || currentValue === null) continue;
      const delta = round6(currentValue - baseValue);
      if (delta <= -threshold) {
        regressions.push({
          sampleId: base.sampleId,
          dimension,
          baseline: baseValue,
          current: currentValue,
        });
      }
    }
  }
  return regressions.sort(
    (a, b) => a.sampleId.localeCompare(b.sampleId) || a.dimension.localeCompare(b.dimension),
  );
}

/** 任一侧为 null 时变化量无意义，返回 null（契约 §1.7 逐字：null 表示任一侧无数据）。 */
function deltaOrNull(current: number | null, baseline: number | null): number | null {
  if (current === null || baseline === null) return null;
  return round6(current - baseline);
}

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

/** 四舍五入到 6 位小数：消除 `4.21 - 4 = 0.21000000000000085` 这类浮点噪声。 */
function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function sumUsage(usages: readonly CompletionUsage[]): CompletionUsage {
  const total: CompletionUsage = {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
  };
  for (const u of usages) {
    total.promptTokens += u.promptTokens;
    total.completionTokens += u.completionTokens;
    total.cachedTokens += u.cachedTokens;
    total.reasoningTokens += u.reasoningTokens;
  }
  return total;
}

/** 升序副本。`sort()` 原地排序，不能污染调用方的数组（纯函数的基本要求）。 */
function sortNumbers(values: readonly number[]): number[] {
  return values.slice().sort((a, b) => a - b);
}

/**
 * 线性插值分位数（R-7）。`p` 取 0–1。
 * 空数组返回 0（类型是非空 number；渲染层按「无数据」显示 `—`）。
 */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const first = sorted[0];
  if (first === undefined) return 0;
  if (sorted.length === 1) return first;

  const rank = (sorted.length - 1) * p;
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const loValue = sorted[lo] ?? first;
  const hiValue = sorted[hi] ?? loValue;
  // `3 * 0.95 = 2.8499999999999996` 这类表示误差会让线性插值末尾出现 `…9995`。
  // 四舍五入到 6 位小数：毫秒精度远低于此，且让报告里的数字与手算一致。
  return round6(loValue + (hiValue - loValue) * (rank - lo));
}

/** tag 排序：已知类别在前（字典序），`__untagged__` 固定排最后。 */
function sortTagKeys(keys: readonly string[]): string[] {
  return keys.slice().sort((a, b) => {
    if (a === UNTAGGED) return 1;
    if (b === UNTAGGED) return -1;
    return a.localeCompare(b);
  });
}

/**
 * 本轮墙钟的估算（毫秒）。
 *
 * **为什么不用「各样本 timings.totalMs 之和」**：那个和只统计了请求本身的往返，漏掉了
 * 全局发号间隔（1.1s/次）——而后者才是评估耗时的主体（§0.2「估算耗时：N 次调用 × 1.1s」：
 * 291 次 × 1.1s ≈ 5 分 20 秒，与契约 §5.5 示例的 5 分 38 秒同量级；逐条 totalMs 之和
 * 只有 4 分钟上下，会系统性低估）。
 *
 * `Report` 里没有 `elapsedMs` 字段（契约 §1.6 的字段表没有），所以只能按 §0.2 的口径
 * 估算。**这是一条估算，不是实测**；需要精确墙钟时应由 `run.ts` 侧记录并在将来扩
 * `Report` 字段，而不是在这里假装精确。
 *
 * 没有发出任何调用（如 `--rules-only`）时退回逐条 `totalMs` 之和——那时没有发号等待，
 * 该和就是真实耗时。
 */
function estimateWallClockMs(report: Report): number {
  if (report.calls > 0) return report.calls * report.config.intervalMs;
  return sumTotalMs(report);
}

function sumTotalMs(report: Report): number {
  let total = 0;
  for (const s of report.samples) total += s.timings.totalMs;
  return total;
}

/** 「rule-failed 2・judge-failed 1」；全部为 ok 时写「0 条」。 */
function failedSummary(counts: Record<SampleStatus, number>): string {
  const parts: string[] = [];
  let total = 0;
  for (const status of SAMPLE_STATUSES) {
    if (status === 'ok') continue;
    const count = counts[status];
    if (count > 0) {
      parts.push(`${status} ${count}`);
      total += count;
    }
  }
  if (total === 0) return '0 条';
  return `${total} 条（${parts.join('・')}）`;
}

function formatMean(value: number | null): string {
  return value === null ? '—' : value.toFixed(2);
}

function formatPercent(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`;
}

function formatDelta(value: number | null): string {
  if (value === null) return '—';
  const sign = value >= 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}`;
}

/** 退化幅度（正数）。用 2 位小数，阈值 0.15 这类值刚好可读。 */
function formatDrop(value: number): string {
  return value.toFixed(2);
}

/** 毫秒 → `1.21s`（报告里的 P50/P95 与逐条耗时都走这里）。 */
function formatLatency(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

/** 总耗时 → `5 分 38 秒` 或 `38.4 秒`。 */
function formatDuration(ms: number): string {
  if (ms >= 60_000) {
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    return `${minutes} 分 ${seconds} 秒`;
  }
  return `${(ms / 1000).toFixed(1)} 秒`;
}

/** sha256 前 n 位 + 省略号已在调用处补，这里只截断。 */
function shortSha(sha: string, length = 8): string {
  return sha.slice(0, length);
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 终端显示宽度：CJK 与全角标点按 2 列，其余按 1 列。 */
function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += isWideCodePoint(code) ? 2 : 1;
  }
  return width;
}

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe30 && code <= 0xfe4f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6)
  );
}

/** 按显示宽度右补空格，让中文表格列能对齐。 */
function padTo(text: string, width: number): string {
  const padding = width - displayWidth(text);
  return padding > 0 ? `${text}${' '.repeat(padding)}` : text;
}
