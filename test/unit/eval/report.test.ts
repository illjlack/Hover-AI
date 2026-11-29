/**
 * `eval/report.ts` 的单元测试（纯数据、零网络、零真实网关）。
 *
 * 覆盖重点（契约 §2.3 / §4.5 / §5.4）：
 *   - 聚合口径：均分分母是 `scored`（裁定 29）、`ruleBreakdown` 按 `CHECK_NAMES` 中文名取键、
 *     `byTag` 缺 tag 归 `__untagged__`、P50/P95 的线性插值与边界、`statusCounts` 写全枚举；
 *   - 基线：`buildBaseline` 在 judge-failed / 中止两种情况下拒绝，`loadBaseline` 的 null 路径；
 *   - 门禁：§5.4 的 7 条判定每条至少一个用例；
 *   - 渲染：`renderScoreTable` 的六项顺序与 scored/total，`renderMarkdown` 的 judge-failed 逐条原因；
 *   - `writeReport` 的两个产物文件与 gate 附加字段。
 *
 * 所有时间戳显式传入（`generatedAt`），不读时钟——被测函数本身是纯的，测试也不该引入
 * 不确定性。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CHECK_NAMES } from '../../../eval/rules.ts';
import {
  buildBaseline,
  buildReport,
  compareWithBaseline,
  loadBaseline,
  renderMarkdown,
  renderScoreTable,
  writeReport,
} from '../../../eval/report.ts';
import type { ReportInput } from '../../../eval/report.ts';
import type {
  Baseline,
  EvalSample,
  JudgeCallResult,
  JudgeScores,
  Report,
  ReportConfig,
  RuleCheckResult,
  SampleResult,
  SampleStatus,
} from '../../../eval/types.ts';
import type { CompletionUsage } from '../../../src/core/llm/client.ts';

// ---------------------------------------------------------------------------
// 构造夹具（默认值让每个用例只表达「这一个变量」）
// ---------------------------------------------------------------------------

const ZERO_USAGE: CompletionUsage = {
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  reasoningTokens: 0,
};

function usage(overrides: Partial<CompletionUsage> = {}): CompletionUsage {
  return { ...ZERO_USAGE, ...overrides };
}

function scores(accuracy: number, friendly = accuracy, risk: number | null = accuracy): JudgeScores {
  return {
    accuracy: accuracy as JudgeScores['accuracy'],
    friendly: friendly as JudgeScores['friendly'],
    risk: risk as JudgeScores['risk'],
    reason: '理由',
  };
}

/** 造一个「该层不适用 risk」的两维分数（L0/L1 的形态：risk = null）。 */
function scores2d(accuracy: number, friendly = accuracy): JudgeScores {
  return scores(accuracy, friendly, null);
}

function judgeCall(overrides: Partial<JudgeCallResult> = {}): JudgeCallResult {
  return {
    status: 'ok',
    scores: scores(4),
    raw: '{}',
    usage: usage({ promptTokens: 10, completionTokens: 5 }),
    latencyMs: 1280,
    failureKind: null,
    httpCalls: 1,
    ...overrides,
  };
}

/** 六项全部通过的规则结果；`fail` 里给出的名字改为失败。 */
function ruleCheck(fail: readonly string[] = []): RuleCheckResult {
  const failed = new Set(fail);
  return {
    checks: Object.values(CHECK_NAMES).map((name) => ({
      name,
      pass: !failed.has(name),
      detail: failed.has(name) ? '失败依据' : '通过依据',
    })),
    pass: failed.size === 0,
    properNouns: { total: 0, unexplained: [], ratio: 0, threshold: 2, pass: true },
    unknownIdentifiers: [],
  };
}

function sampleResult(overrides: Partial<SampleResult> = {}): SampleResult {
  const finalScores = overrides.finalScores ?? null;
  return {
    sampleId: 's1',
    layer: 'L1',
    symbol: { name: 'Foo', kind: 'method', startLine: 1, endLine: 5 },
    modelOutputRaw: '',
    parsed: { fields: { what: '做什么', why: '为什么' }, terms: [] },
    ruleCheck: ruleCheck(),
    judgeCalls: [],
    finalScores,
    judgeReason: finalScores === null ? null : finalScores.reason,
    timings: { explainMs: 1200, ruleMs: 5, judgeMs: 1300, totalMs: 2505 },
    usage: usage(),
    status: finalScores === null ? 'judge-failed' : 'ok',
    ...overrides,
  };
}

function evalSample(overrides: Partial<EvalSample> = {}): EvalSample {
  return {
    id: 's1',
    lang: 'cpp',
    file: 'eval/fixtures/samples/a.cpp',
    line: 3,
    column: 0,
    rangeHint: 'Foo',
    tags: [],
    difficulty: 'medium',
    expect: { mustMention: ['Foo'], mustNotClaim: [], riskHints: [] },
    notes: null,
    ...overrides,
  };
}

function config(overrides: Partial<ReportConfig> = {}): ReportConfig {
  return {
    layer: 'L1',
    judgeMode: 'single',
    latencyLimitMs: 2500,
    judgeModel: 'qwen3.8-flash',
    judgeTemperature: 0,
    judgeMaxTokens: 300,
    judgePromptVersion: 'judge-v1',
    judgePromptSha256: 'aaaabbbbccccdddd',
    promptVersions: { L0: 1, L1: 2 },
    explainModel: 'deepseek-v4.1-flash',
    intervalMs: 1100,
    callCap: 500,
    wallClockCapMs: 900_000,
    rulesOnly: false,
    limit: null,
    ...overrides,
  };
}

const DATASET = { path: 'eval/sets/v1.dev.jsonl', sha256: 'a1b2c3d4e5f6', count: 2 };

function reportInput(overrides: Partial<ReportInput> = {}): ReportInput {
  return {
    samples: [evalSample({ id: 's1' })],
    results: [sampleResult({ sampleId: 's1', finalScores: scores(4) })],
    config: config(),
    dataset: DATASET,
    calls: 2,
    aborted: null,
    generatedAt: '2026-11-27T18:30:12+08:00',
    ...overrides,
  };
}

/** 从一组分数直接造一个「全部 ok」的报告，便于门禁用例。 */
function reportWithScores(
  entries: ReadonlyArray<{ id: string; accuracy: number; status?: SampleStatus }>,
  overrides: Partial<ReportInput> = {},
): Report {
  const samples = entries.map((e) => evalSample({ id: e.id }));
  const results = entries.map((e) => {
    const status = e.status ?? 'ok';
    return sampleResult({
      sampleId: e.id,
      status,
      finalScores: status === 'ok' ? scores(e.accuracy) : null,
      ruleCheck: ruleCheck(),
    });
  });
  // dataset.count 与样本条数保持一致，避免用例里出现「100 条样本、数据集却说 2 条」的噪声。
  const dataset = overrides.dataset ?? { ...DATASET, count: entries.length };
  return buildReport(reportInput({ samples, results, dataset, ...overrides }));
}

/** 从报告蒸馏一个基线（报告必须无 judge-failed、无中止）。 */
function baselineOf(report: Report): Baseline {
  return buildBaseline(report);
}

// ---------------------------------------------------------------------------
// 1. 聚合：均分只对 finalScores !== null 的样本算（裁定 29）
// ---------------------------------------------------------------------------

test('buildReport: 均分只对 finalScores !== null 的样本算，分母是 scored 而非 total', () => {
  const results = [
    sampleResult({ sampleId: 'a', finalScores: scores(4) }),
    sampleResult({ sampleId: 'b', finalScores: scores(5) }),
    sampleResult({ sampleId: 'c', finalScores: null, status: 'judge-failed' }),
  ];
  const samples = ['a', 'b', 'c'].map((id) => evalSample({ id }));
  const report = buildReport(reportInput({ samples, results }));

  assert.equal(report.aggregates.scored, 2, 'scored 只数有分数的样本');
  assert.equal(report.aggregates.total, 3, 'total 是全部样本');
  assert.equal(report.aggregates.accuracy, 4.5, '均分分母是 2，不是 3（否则是 3.0）');
  assert.equal(report.aggregates.friendly, 4.5);
  assert.equal(report.aggregates.risk, 4.5);
});

test('buildReport: 全部样本都没有分数时均分为 null、scored 为 0', () => {
  const report = buildReport(
    reportInput({
      samples: [evalSample({ id: 'a' })],
      results: [sampleResult({ sampleId: 'a', finalScores: null, status: 'judge-failed' })],
    }),
  );
  assert.equal(report.aggregates.scored, 0);
  assert.equal(report.aggregates.accuracy, null);
  assert.equal(report.aggregates.friendly, null);
  assert.equal(report.aggregates.risk, null);
  assert.match(renderScoreTable(report), /计分样本[\s\S]*0 \/ 1/, '分数表要同时显示 scored / total');
});

// ---------------------------------------------------------------------------
// 1·b、按层分维度（裁定 48）：L0/L1 的 risk 不参与均分
// ---------------------------------------------------------------------------

test('buildReport: L0 与 L1 混合集：risk=null 不计入总均分，也不占分母', () => {
  // 3 条两维样本（risk=null）+ 1 条三维样本（risk=4）。若无条件把 null 当缺省，
  // risk 均分会算出 NaN 或 4/3；正确口径是只对唯一的 4 求均分 → 4。
  const samples = [
    evalSample({ id: 'l0a' }),
    evalSample({ id: 'l0b' }),
    evalSample({ id: 'l1a' }),
    evalSample({ id: 'l2a' }),
  ];
  const results = [
    sampleResult({ sampleId: 'l0a', layer: 'L0', finalScores: scores2d(3) }),
    sampleResult({ sampleId: 'l0b', layer: 'L0', finalScores: scores2d(5) }),
    sampleResult({ sampleId: 'l1a', layer: 'L1', finalScores: scores2d(4) }),
    sampleResult({ sampleId: 'l2a', layer: 'L2', finalScores: scores(4, 4, 4) }),
  ];
  const report = buildReport(reportInput({ samples, results }));

  assert.equal(report.aggregates.scored, 4, '四条都有分数');
  assert.equal(report.aggregates.risk, 4, 'risk 只对 L2 那一条（4）求均分，null 不参与');
  assert.equal(report.aggregates.accuracy, 4, '(3+5+4+4)/4');

  // 按层分组：L0/L1 的 riskApplicable=false、risk=null；L2 的 riskApplicable=true。
  assert.equal(report.aggregates.byLayer.L0?.riskApplicable, false);
  assert.equal(report.aggregates.byLayer.L0?.risk, null);
  assert.equal(report.aggregates.byLayer.L0?.scored, 2);
  assert.equal(report.aggregates.byLayer.L0?.accuracy, 4, '(3+5)/2');
  assert.equal(report.aggregates.byLayer.L1?.riskApplicable, false);
  assert.equal(report.aggregates.byLayer.L1?.accuracy, 4);
  assert.equal(report.aggregates.byLayer.L2?.riskApplicable, true);
  assert.equal(report.aggregates.byLayer.L2?.risk, 4);
});

test('buildReport: 全 L1 集（20 条）risk 均分为 null，byLayer 标不适用', () => {
  const ids = Array.from({ length: 20 }, (_, i) => `s${i}`);
  const samples = ids.map((id) => evalSample({ id }));
  const results = ids.map((id) => sampleResult({ sampleId: id, layer: 'L1', finalScores: scores2d(4) }));
  const report = buildReport(reportInput({ samples, results }));

  assert.equal(report.aggregates.risk, null, '全 L1 时没有任何适用的 risk 分');
  assert.equal(report.aggregates.byLayer.L1?.riskApplicable, false);
  assert.equal(report.aggregates.byLayer.L1?.risk, null);
  assert.equal(report.aggregates.byLayer.L1?.scored, 20);
});

test('buildReport: 老报告兼容——history 里 L1 样本带数字 risk 时，仍能聚合不崩（reported 值保留）', () => {
  // 向后兼容：老 report.json 的 L1 样本 risk 是数字（例如 1）。aggregate 层（顶层 risk）
  // 仍把这些数字纳入（它们是真实测到的数），只是 byLayer 的 L1 按「不适用」不计入。
  // 关键是「不崩」——类型放宽成 nullable 后，老数据读进来仍是 number。
  const samples = [evalSample({ id: 'a' }), evalSample({ id: 'b' })];
  const results = [
    sampleResult({ sampleId: 'a', layer: 'L1', finalScores: scores(4, 4, 1) }),
    sampleResult({ sampleId: 'b', layer: 'L1', finalScores: scores(3, 3, 2) }),
  ];
  const report = buildReport(reportInput({ samples, results }));
  assert.equal(report.aggregates.scored, 2);
  // byLayer 的 L1 不适用 risk → 该层 risk 均分为 null（不把老的无意义分算进层均分）。
  assert.equal(report.aggregates.byLayer.L1?.risk, null);
  assert.equal(report.aggregates.byLayer.L1?.riskApplicable, false);
});

test('renderScoreTable: L0/L1 的风险行显示「不适用」，并写清原因', () => {
  const samples = [evalSample({ id: 'a' }), evalSample({ id: 'b' })];
  const results = [
    sampleResult({ sampleId: 'a', layer: 'L1', finalScores: scores2d(4) }),
    sampleResult({ sampleId: 'b', layer: 'L1', finalScores: scores2d(3) }),
  ];
  const table = renderScoreTable(buildReport(reportInput({ samples, results })));
  assert.match(table, /风险提示\s+不适用/);
  assert.match(table, /全为 L1，该层 schema 无 risk 字段/);
});

test('renderMarkdown: L0/L1 的风险行显示「不适用（该层 schema 无 risk 字段）」', () => {
  const samples = [evalSample({ id: 'a' })];
  const results = [sampleResult({ sampleId: 'a', layer: 'L1', finalScores: scores2d(4) })];
  const md = renderMarkdown(buildReport(reportInput({ samples, results })), null);
  assert.match(md, /\| 风险提示 \| 不适用（1 条全为 L1，该层 schema 无 risk 字段） \|/);
});

test('renderScoreTable: 有 L2 出场时风险行显示均分（不再是不适用）', () => {
  const samples = [evalSample({ id: 'a' })];
  const results = [sampleResult({ sampleId: 'a', layer: 'L2', finalScores: scores(4, 4, 3) })];
  const table = renderScoreTable(buildReport(reportInput({ samples, results })));
  assert.match(table, /风险提示\s+3\.00/);
  assert.doesNotMatch(table, /不适用/);
});

// ---------------------------------------------------------------------------
// 2. 聚合：ruleBreakdown 的键名与取值
// ---------------------------------------------------------------------------

test('buildReport: ruleBreakdown 六个键名逐字等于 CHECK_NAMES 的值', () => {
  const report = buildReport(reportInput());
  assert.deepEqual(Object.keys(report.aggregates.ruleBreakdown), Object.values(CHECK_NAMES));
});

test('buildReport: ruleBreakdown 按 name 统计通过数（不是按下标）', () => {
  // 第 6 项（必提关键词）失败，其余通过。若实现按下标取，会把「第 6 列」写错位。
  const results = [
    sampleResult({ sampleId: 'a', ruleCheck: ruleCheck([CHECK_NAMES.mustMention]) }),
    sampleResult({ sampleId: 'b', ruleCheck: ruleCheck() }),
    sampleResult({ sampleId: 'c', ruleCheck: null, status: 'symbol-not-found' }),
  ];
  const samples = ['a', 'b', 'c'].map((id) => evalSample({ id }));
  const breakdown = buildReport(reportInput({ samples, results })).aggregates.ruleBreakdown;

  assert.equal(breakdown[CHECK_NAMES.schema], 2, '两条有 ruleCheck 的样本都过 schema');
  assert.equal(breakdown[CHECK_NAMES.mustMention], 1, 'a 的必提失败，只有 b 通过');
  assert.equal(breakdown[CHECK_NAMES.forbidden], 2);
});

test('buildReport: ruleBreakdown 与 checks 的数组顺序无关（打乱顺序仍按 name 对齐）', () => {
  // 反向用例：把 checks 逆序排列。若实现按 `checks[index]` 取值，六项通过数会被整体错位，
  // 而这条用例钉住的是「报告层的键来自 name，不来自数组位置」。
  const shuffled = ruleCheck();
  shuffled.checks = shuffled.checks.slice().reverse();
  const samples = [evalSample({ id: 'a' }), evalSample({ id: 'b' })];
  const results = [
    sampleResult({ sampleId: 'a', ruleCheck: shuffled }),
    // b 只让「标识符存在性」失败；它逆序后位于第 3 个位置（原顺序第 3、逆序后仍是中间附近）。
    sampleResult({
      sampleId: 'b',
      ruleCheck: { ...ruleCheck([CHECK_NAMES.identifiers]), checks: ruleCheck([CHECK_NAMES.identifiers]).checks.slice().reverse() },
    }),
  ];
  const breakdown = buildReport(reportInput({ samples, results })).aggregates.ruleBreakdown;

  assert.equal(breakdown[CHECK_NAMES.schema], 2);
  assert.equal(breakdown[CHECK_NAMES.identifiers], 1, 'b 的标识符失败，只有 a 通过');
  assert.equal(breakdown[CHECK_NAMES.mustMention], 2);
});

test('buildReport: 没跑规则的样本不进 ruleBreakdown，也不拉低 rulePassRate 的分母', () => {
  const results = [
    sampleResult({ sampleId: 'a', ruleCheck: ruleCheck() }),
    sampleResult({ sampleId: 'b', ruleCheck: ruleCheck([CHECK_NAMES.schema]), status: 'rule-failed', finalScores: null }),
    sampleResult({ sampleId: 'c', ruleCheck: null, status: 'symbol-not-found', finalScores: null }),
  ];
  const samples = ['a', 'b', 'c'].map((id) => evalSample({ id }));
  const report = buildReport(reportInput({ samples, results }));

  // 分母是「有 ruleCheck 的样本数」= 2，不是 total 3。
  assert.equal(report.aggregates.rulePassRate, 0.5);
  assert.equal(report.aggregates.ruleBreakdown[CHECK_NAMES.schema], 1);
});

test('buildReport: 没有任何 ruleCheck 时 rulePassRate 为 null', () => {
  const report = buildReport(
    reportInput({ results: [sampleResult({ ruleCheck: null, finalScores: null, status: 'symbol-not-found' })] }),
  );
  assert.equal(report.aggregates.rulePassRate, null);
});

// ---------------------------------------------------------------------------
// 3. 聚合：statusCounts 写全五个枚举
// ---------------------------------------------------------------------------

test('buildReport: statusCounts 含全部五个状态（含 0 值）', () => {
  const results = [
    sampleResult({ sampleId: 'a', status: 'ok', finalScores: scores(4) }),
    sampleResult({ sampleId: 'b', status: 'rule-failed', finalScores: null, ruleCheck: ruleCheck([CHECK_NAMES.schema]) }),
    sampleResult({ sampleId: 'c', status: 'judge-failed', finalScores: null }),
    sampleResult({ sampleId: 'd', status: 'symbol-not-found', finalScores: null, ruleCheck: null }),
    sampleResult({ sampleId: 'e', status: 'gateway-error', finalScores: null, ruleCheck: null }),
  ];
  const samples = ['a', 'b', 'c', 'd', 'e'].map((id) => evalSample({ id }));
  const counts = buildReport(reportInput({ samples, results })).aggregates.statusCounts;

  assert.deepEqual(counts, {
    ok: 1,
    'rule-failed': 1,
    'judge-failed': 1,
    'symbol-not-found': 1,
    'gateway-error': 1,
  });
});

test('buildReport: 只出现 ok 时，其余四个状态键仍存在且为 0', () => {
  const counts = buildReport(reportInput()).aggregates.statusCounts;
  assert.deepEqual(Object.keys(counts).sort(), [
    'gateway-error',
    'judge-failed',
    'ok',
    'rule-failed',
    'symbol-not-found',
  ]);
  assert.equal(counts['judge-failed'], 0);
});

// ---------------------------------------------------------------------------
// 4. 聚合：byTag
// ---------------------------------------------------------------------------

test('buildReport: byTag 按 tags 分组，缺 tag 归 __untagged__，一条多 tag 各计一次', () => {
  const samples = [
    evalSample({ id: 'a', tags: ['cpp-core'] }),
    evalSample({ id: 'b', tags: ['cpp-core', 'cpp-header'] }),
    evalSample({ id: 'c', tags: [] }),
  ];
  const results = [
    sampleResult({ sampleId: 'a', finalScores: scores(4) }),
    sampleResult({ sampleId: 'b', finalScores: scores(2) }),
    sampleResult({ sampleId: 'c', finalScores: scores(5) }),
  ];
  const byTag = buildReport(reportInput({ samples, results })).aggregates.byTag;

  assert.equal(byTag['cpp-core']?.count, 2);
  assert.equal(byTag['cpp-core']?.accuracy, 3, '(4+2)/2');
  assert.equal(byTag['cpp-header']?.count, 1);
  assert.equal(byTag['cpp-header']?.accuracy, 2);
  assert.equal(byTag['__untagged__']?.count, 1);
  assert.equal(byTag['__untagged__']?.accuracy, 5);
});

test('buildReport: byTag 组内没有计分样本时 accuracy 为 null 但 count 仍在', () => {
  const samples = [evalSample({ id: 'a', tags: ['cpp-edge'] })];
  const results = [sampleResult({ sampleId: 'a', status: 'rule-failed', finalScores: null })];
  const byTag = buildReport(reportInput({ samples, results })).aggregates.byTag;
  assert.equal(byTag['cpp-edge']?.count, 1);
  assert.equal(byTag['cpp-edge']?.accuracy, null);
});

// ---------------------------------------------------------------------------
// 5. 聚合：P50 / P95 边界
// ---------------------------------------------------------------------------

function latencyOf(report: Report): Report['aggregates']['latency'] {
  return report.aggregates.latency;
}

test('buildReport: 1 条样本时 P50 与 P95 都等于该值', () => {
  const results = [sampleResult({ sampleId: 'a', finalScores: scores(4), timings: { explainMs: 1000, ruleMs: 0, judgeMs: 1280, totalMs: 2280 }, judgeCalls: [judgeCall({ latencyMs: 1280 })] })];
  const latency = latencyOf(buildReport(reportInput({ results })));
  assert.equal(latency.explainP50, 1000);
  assert.equal(latency.explainP95, 1000);
  assert.equal(latency.judgeP50, 1280);
  assert.equal(latency.judgeP95, 1280);
});

test('buildReport: 偶数条时 P50 取中间两值的平均（线性插值，不取整）', () => {
  const results = [1000, 2000, 3000, 4000].map((ms, i) =>
    sampleResult({ sampleId: `s${i}`, finalScores: scores(4), timings: { explainMs: ms, ruleMs: 0, judgeMs: 0, totalMs: ms } }),
  );
  const latency = latencyOf(buildReport(reportInput({ results })));
  // 4 条的 rank = 3*0.5 = 1.5 → 取 2000 与 3000 的中间值。
  assert.equal(latency.explainP50, 2500);
  // rank = 3*0.95 = 2.85 → 3000 + (4000-3000)*0.85。
  assert.equal(latency.explainP95, 3850);
  // 没有裁判调用时裁判耗时按 0 计（非空 number）；有调用时见「按调用统计」用例。
  assert.equal(latency.judgeP50, 0);
});

test('buildReport: 全空（没有任何样本）时 P50/P95 为 0，不抛错', () => {
  const latency = latencyOf(buildReport(reportInput({ samples: [], results: [] })));
  assert.equal(latency.explainP50, 0);
  assert.equal(latency.explainP95, 0);
  assert.equal(latency.judgeP50, 0);
  assert.equal(latency.judgeP95, 0);
});

test('buildReport: 裁判耗时按调用统计（double 模式下一条两次调用分开算）', () => {
  const results = [
    sampleResult({
      sampleId: 'a',
      finalScores: scores(4),
      judgeCalls: [judgeCall({ latencyMs: 1000 }), judgeCall({ latencyMs: 2000 })],
    }),
  ];
  const latency = latencyOf(buildReport(reportInput({ results })));
  // 两次调用 → P50 = 1500；若误按「每条样本取最后一次」会得到 2000。
  assert.equal(latency.judgeP50, 1500);
  assert.equal(latency.judgeP95, 1950);
});

// ---------------------------------------------------------------------------
// 6. 聚合：usage 汇总与 failures 清单
// ---------------------------------------------------------------------------

test('buildReport: usage 按样本求和（不重复累加裁判调用）', () => {
  const results = [
    sampleResult({ sampleId: 'a', finalScores: scores(4), usage: usage({ promptTokens: 100, completionTokens: 20, cachedTokens: 60, reasoningTokens: 0 }) }),
    sampleResult({ sampleId: 'b', finalScores: scores(5), usage: usage({ promptTokens: 50, completionTokens: 10, cachedTokens: 0, reasoningTokens: 3 }) }),
  ];
  const samples = ['a', 'b'].map((id) => evalSample({ id }));
  const total = buildReport(reportInput({ samples, results })).aggregates.usage;
  assert.deepEqual(total, { promptTokens: 150, completionTokens: 30, cachedTokens: 60, reasoningTokens: 3 });
});

test('buildReport: failures 只含 status !== ok 的样本，按 sampleId 排序', () => {
  const results = [
    sampleResult({ sampleId: 'z', status: 'ok', finalScores: scores(4) }),
    sampleResult({ sampleId: 'm', status: 'rule-failed', finalScores: null, ruleCheck: ruleCheck([CHECK_NAMES.forbidden]) }),
    sampleResult({ sampleId: 'a', status: 'rule-failed', finalScores: null, ruleCheck: ruleCheck([CHECK_NAMES.schema]) }),
  ];
  const samples = ['a', 'm', 'z'].map((id) => evalSample({ id }));
  const failures = buildReport(reportInput({ samples, results })).failures;

  assert.deepEqual(failures.map((f) => f.sampleId), ['a', 'm']);
  assert.match(failures[0]?.reasons.join(' ') ?? '', new RegExp(CHECK_NAMES.schema));
});

test('buildReport: judge-failed 的 reasons 逐次写明 malformed/gateway 与 failureKind', () => {
  const results = [
    sampleResult({
      sampleId: 'a',
      status: 'judge-failed',
      finalScores: null,
      judgeCalls: [
        judgeCall({ status: 'malformed', scores: null, failureKind: 'duplicate-key' }),
        judgeCall({ status: 'gateway-error', scores: null, usage: null, failureKind: 'timeout' }),
      ],
    }),
  ];
  const report = buildReport(reportInput({ results }));
  const reasons = report.failures[0]?.reasons.join('\n') ?? '';
  assert.match(reasons, /judge-malformed（duplicate-key）/);
  assert.match(reasons, /gateway-error（timeout）/);
});

// ---------------------------------------------------------------------------
// 7. buildBaseline：两种拒绝条件
// ---------------------------------------------------------------------------

test('buildBaseline: 有 judge-failed 时抛错（§4.5 硬规则 1）', () => {
  const report = reportWithScores([
    { id: 'a', accuracy: 4 },
    { id: 'b', accuracy: 0, status: 'judge-failed' },
  ]);
  assert.throws(() => buildBaseline(report), /judge-failed/);
});

test('buildBaseline: aborted !== null 时抛错', () => {
  const report = reportWithScores(
    [{ id: 'a', accuracy: 4 }],
    { aborted: { reason: 'call-budget-exceeded', atSampleId: 'a' } },
  );
  assert.throws(() => buildBaseline(report), /中止|call-budget-exceeded/);
});

test('buildBaseline: 正常报告蒸馏出的是小文件（含逐条分数，不含模型原文）', () => {
  const report = reportWithScores([
    { id: 'b', accuracy: 5 },
    { id: 'a', accuracy: 3 },
  ]);
  const baseline = buildBaseline(report);

  assert.equal(baseline.schemaVersion, 1);
  assert.equal(baseline.aggregates.scored, 2);
  assert.equal(baseline.aggregates.accuracy, 4);
  assert.deepEqual(baseline.promptVersions, { L0: 1, L1: 2 });
  assert.equal(baseline.judgeModel, 'qwen3.8-flash');
  assert.deepEqual(baseline.perSample.map((s) => s.sampleId), ['a', 'b'], 'perSample 按 id 排序');
  // 原始输出不进基线：整份 JSON 里不应出现 modelOutputRaw 的键。
  assert.equal(Object.prototype.hasOwnProperty.call(baseline, 'samples'), false);
});

// ---------------------------------------------------------------------------
// 8. loadBaseline：null 路径
// ---------------------------------------------------------------------------

test('loadBaseline: 文件不存在返回 null', () => {
  assert.equal(loadBaseline(join(tmpdir(), 'hover-ai-no-such-baseline-20261127.json')), null);
});

test('loadBaseline: JSON 不合法返回 null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-baseline-'));
  try {
    const path = join(dir, 'bad.json');
    writeFileSync(path, '{ not json', 'utf8');
    assert.equal(loadBaseline(path), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadBaseline: 结构不合法（schemaVersion 不是 1）返回 null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-baseline-'));
  try {
    const path = join(dir, 'v2.json');
    writeFileSync(path, JSON.stringify({ schemaVersion: 2 }), 'utf8');
    assert.equal(loadBaseline(path), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadBaseline: 合法文件往返成功，且 GateResult 能记录路径与文件 sha256', () => {
  const report = reportWithScores([{ id: 'a', accuracy: 4 }]);
  const baseline = buildBaseline(report);

  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-baseline-'));
  try {
    const path = join(dir, 'v1.json');
    writeFileSync(path, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');

    const loaded = loadBaseline(path);
    assert.notEqual(loaded, null);
    assert.deepEqual(loaded, baseline, '往返后逐字段一致');

    const gate = compareWithBaseline(report, loaded as Baseline);
    assert.equal(gate.baselinePath, path);
    assert.equal(gate.baselineSha256.length, 64, 'sha256 是完整 hex');
    assert.equal(gate.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 9. compareWithBaseline：§5.4 的 7 条判定
// ---------------------------------------------------------------------------

test('门禁第 1 条：judgePromptSha256 变化 → 尺子换了，直接不通过', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4 }]));
  const current = reportWithScores([{ id: 'a', accuracy: 4 }], {
    config: config({ judgePromptSha256: 'changed000000000' }),
  });
  const gate = compareWithBaseline(current, baseline);

  assert.equal(gate.rulerChanged, true);
  assert.equal(gate.passed, false);
  assert.match(gate.reasons.join('\n'), /尺子换了/);
});

test('门禁第 1 条：judgeModel 变化 → 不通过', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4 }]));
  const current = reportWithScores([{ id: 'a', accuracy: 4 }], {
    config: config({ judgeModel: 'kimi-k2.7-code' }),
  });
  const gate = compareWithBaseline(current, baseline);
  assert.equal(gate.passed, false);
  assert.match(gate.reasons.join('\n'), /裁判模型/);
});

test('门禁第 1 条：dataset.sha256 变化 → 不通过', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4 }]));
  const current = reportWithScores([{ id: 'a', accuracy: 4 }], {
    dataset: { ...DATASET, sha256: 'ffff0000ffff' },
  });
  const gate = compareWithBaseline(current, baseline);
  assert.equal(gate.passed, false);
  assert.match(gate.reasons.join('\n'), /数据集 sha256/);
});

test('门禁第 1 条：promptVersions 变化不拒绝比对，只在 reasons 里写明', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4 }]));
  const current = reportWithScores([{ id: 'a', accuracy: 4 }], {
    config: config({ promptVersions: { L0: 1, L1: 3 } }),
  });
  const gate = compareWithBaseline(current, baseline);

  assert.equal(gate.rulerChanged, true, 'promptVersions 变化也算尺子有变化');
  assert.equal(gate.passed, true, '但不拒绝比对');
  assert.match(gate.reasons.join('\n'), /prompt 版本 L0=1\/L1=2 → L0=1\/L1=3/);
});

test('门禁第 2 条：accuracy 下降超过 0.15 → 不通过', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4.2 }]));
  const current = reportWithScores([{ id: 'a', accuracy: 4.0 }]);
  const gate = compareWithBaseline(current, baseline);

  assert.equal(gate.deltas.accuracy, -0.2);
  assert.equal(gate.passed, false);
  assert.match(gate.reasons.join('\n'), /准确性均分下降 0\.20/);
});

test('门禁第 2 条：下降恰好 0.10（未越阈值）→ 通过', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4.2 }]));
  const current = reportWithScores([{ id: 'a', accuracy: 4.1 }]);
  const gate = compareWithBaseline(current, baseline);

  assert.equal(gate.deltas.accuracy, -0.1);
  assert.equal(gate.passed, true);
});

test('门禁第 2 条：下降恰好 0.15（边界，不 < -0.15）→ 通过', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4.15 }]));
  const current = reportWithScores([{ id: 'a', accuracy: 4.0 }]);
  const gate = compareWithBaseline(current, baseline);
  assert.equal(gate.deltas.accuracy, -0.15);
  assert.equal(gate.passed, true, '严格小于阈值才算退化');
});

test('门禁第 2 条：阈值可覆盖（dimensionDrop=0.01 时 0.05 的下降也判退化）', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4.05 }]));
  const current = reportWithScores([{ id: 'a', accuracy: 4.0 }]);
  const gate = compareWithBaseline(current, baseline, { dimensionDrop: 0.01 });
  assert.equal(gate.thresholds.dimensionDrop, 0.01);
  assert.equal(gate.passed, false);
});

test('门禁第 3 条：规则通过率下降超过 0.05 → 不通过', () => {
  // 两侧样本集相同（10 条），基线条条规则通过（1.0），本轮 8/10 通过（0.8）。
  // 规则失败的两条按真实流水线「没拿到裁判分」（finalScores = null），因此均分仍是 4.0，
  // 不会同时触发维度退化——这条用例的判定来源只有第 3 条（newFailures 也会命中，属预期）。
  const ids = Array.from({ length: 10 }, (_, i) => `s${i}`);
  const build = (failedCount: number): Report => {
    const samples = ids.map((id) => evalSample({ id }));
    const results = ids.map((id, i) => {
      const failed = i < failedCount;
      return sampleResult({
        sampleId: id,
        finalScores: failed ? null : scores(4),
        status: failed ? 'rule-failed' : 'ok',
        ruleCheck: ruleCheck(failed ? [CHECK_NAMES.schema] : []),
      });
    });
    return buildReport(reportInput({ samples, results, dataset: { ...DATASET, count: ids.length } }));
  };

  const baseline = baselineOf(build(0));
  assert.equal(baseline.aggregates.rulePassRate, 1);
  const gate = compareWithBaseline(build(2), baseline);

  // delta 已四舍五入到 6 位小数，避免 0.8 - 1 的二进制表示误差。
  assert.equal(gate.deltas.rulePassRate, -0.2);
  assert.equal(gate.passed, false);
  assert.match(gate.reasons.join('\n'), /规则通过率下降 0\.20/);
});

test('门禁第 4 条：新增失败样本 → 不通过', () => {
  const baseline = baselineOf(reportWithScores([
    { id: 'a', accuracy: 4 },
    { id: 'b', accuracy: 4 },
  ]));
  const current = reportWithScores([
    { id: 'a', accuracy: 4 },
    { id: 'b', accuracy: 0, status: 'rule-failed' },
  ]);
  const gate = compareWithBaseline(current, baseline);

  assert.deepEqual(gate.newFailures, ['b']);
  assert.equal(gate.passed, false);
  assert.match(gate.reasons.join('\n'), /新增失败样本 1 条：b/);
});

test('门禁第 5 条：逐条退化只展示，不单独一票否决', () => {
  // 两条样本只让 accuracy 分化：a 从 5 掉到 4（-1，进 regressions），b 从 3 升到 4；均分持平。
  // friendly / risk 两侧都给 4，避免它们也进 regressions（那样断言会多出无关条目）。
  const baseline = baselineOf(reportWithScores([
    { id: 'a', accuracy: 5 },
    { id: 'b', accuracy: 3 },
  ]));
  // 直接把基线的 friendly/risk 调平到 4（buildBaseline 不改逐条分数，这里模拟真实基线形态）。
  for (const entry of baseline.perSample) {
    entry.friendly = 4;
    entry.risk = 4;
  }
  const samples = [evalSample({ id: 'a' }), evalSample({ id: 'b' })];
  const results = [
    sampleResult({ sampleId: 'a', finalScores: scores(4, 4, 4) }),
    sampleResult({ sampleId: 'b', finalScores: scores(4, 4, 4) }),
  ];
  const current = buildReport(reportInput({ samples, results }));
  const gate = compareWithBaseline(current, baseline);

  assert.equal(gate.regressions.length, 1);
  assert.deepEqual(gate.regressions[0], { sampleId: 'a', dimension: 'accuracy', baseline: 5, current: 4 });
  assert.equal(gate.passed, true, '均分持平，单条退化不否决');
});

/** 造一个含 `judgeFailed` 条 judge-failed 的报告（其余 ok、分数同为 4）。 */
function reportWithJudgeFailures(totalCount: number, judgeFailed: number): Report {
  const ids = Array.from({ length: totalCount }, (_, i) => `s${String(i).padStart(3, '0')}`);
  const samples = ids.map((id) => evalSample({ id }));
  const results = ids.map((id, i) => {
    const failed = i < judgeFailed;
    return sampleResult({
      sampleId: id,
      status: failed ? 'judge-failed' : 'ok',
      finalScores: failed ? null : scores(4),
      judgeCalls: failed
        ? [judgeCall({ status: 'malformed', scores: null, failureKind: 'duplicate-key' })]
        : [],
    });
  });
  return buildReport(reportInput({ samples, results, dataset: { ...DATASET, count: totalCount } }));
}

test('门禁第 6 条：任何 judge-failed 即不通过（不看比例）', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4 }]));
  // 100 条里只有 1 条 judge-failed（1% < 3%），仍必须不通过。
  const current = reportWithJudgeFailures(100, 1);
  assert.equal(current.aggregates.statusCounts['judge-failed'], 1);

  const gate = compareWithBaseline(current, baseline);
  assert.equal(gate.passed, false);
  assert.match(gate.reasons.join('\n'), /本轮有 1 条 judge-failed，均分不可与基线比较/);
  assert.doesNotMatch(gate.reasons.join('\n'), /超过 3%/, '1% 不触发告警线');
});

test('门禁第 6 条：基线自身含 judge-failed 时也不通过', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4 }]));
  // 手工篡改一个基线条目（模拟历史基线在含 judge-failed 的运行上建立）。
  baseline.perSample[0] = { ...baseline.perSample[0]!, status: 'judge-failed', accuracy: null };
  const current = reportWithScores([{ id: 'a', accuracy: 4 }]);
  const gate = compareWithBaseline(current, baseline);
  assert.equal(gate.passed, false);
  assert.match(gate.reasons.join('\n'), /基线自身含 1 条 judge-failed/);
});

test('门禁第 7 条：judge-failed 占比 > 3% 追加告警 reason，但不改判定来源', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4 }]));
  // 30 条里 2 条 judge-failed = 6.67% > 3%。
  const current = reportWithJudgeFailures(30, 2);
  assert.equal(current.aggregates.statusCounts['judge-failed'], 2);

  const gate = compareWithBaseline(current, baseline);
  assert.equal(gate.passed, false, '第 6 条已判不通过');
  assert.match(gate.reasons.join('\n'), /裁判链路不稳（2\/30，超过 3%）/);
});

test('门禁：全部正常时 passed 为 true，且 reasons 给出一句通过说明', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4 }]));
  const current = reportWithScores([{ id: 'a', accuracy: 4 }]);
  const gate = compareWithBaseline(current, baseline);
  assert.equal(gate.passed, true);
  assert.equal(gate.rulerChanged, false);
  assert.deepEqual(gate.deltas, { accuracy: 0, friendly: 0, risk: 0, rulePassRate: 0 });
  assert.match(gate.reasons.join('\n'), /门禁通过/);
});

test('门禁：任一侧均分为 null 时 delta 为 null，不参与维度判定', () => {
  const baseline = baselineOf(reportWithScores([{ id: 'a', accuracy: 4 }]));
  const current = buildReport(reportInput({ results: [] }));
  const gate = compareWithBaseline(current, baseline);
  assert.equal(gate.deltas.accuracy, null);
});

// ---------------------------------------------------------------------------
// 10. 渲染
// ---------------------------------------------------------------------------

function sampleReport(): Report {
  return reportWithScores(
    [
      { id: 'cpp-core-001', accuracy: 5 },
      { id: 'cpp-core-002', accuracy: 3 },
    ],
    {
      samples: [
        evalSample({ id: 'cpp-core-001', tags: ['cpp-core'] }),
        evalSample({ id: 'cpp-core-002', tags: ['cpp-core'] }),
      ],
    },
  );
}

test('renderScoreTable: 总耗时按发号间隔估算（calls × intervalMs），不是逐条往返之和', () => {
  // 3 条样本各 2.5s 往返 = 7.5s；但 291 次调用 × 1100ms = 320.1s ≈ 5 分 20 秒。
  // 评估耗时的主体是发号等待（§0.2），拿逐条往返之和当总耗时会系统性低估。
  const table = renderScoreTable(sampleReport());
  assert.match(table, /调用 2 次 ・ 耗时 2\.2 秒/, 'sampleReport 里 calls=2、intervalMs=1100');
  assert.doesNotMatch(table, /耗时 5\.0 秒/, '不能是 2 条 × 2505ms 的往返之和');
});

test('renderScoreTable: 六项规则按 CHECK_NAMES 顺序出现，且显示 scored / total', () => {
  const table = renderScoreTable(sampleReport());
  const order = ['schema', '专名', '标识符', '禁用词', '禁述', '必提'].map((label) =>
    table.indexOf(label),
  );
  for (let i = 1; i < order.length; i++) {
    assert.ok(
      (order[i] ?? -1) > (order[i - 1] ?? -1),
      `第 ${i} 项应排在前一项之后：${JSON.stringify(order)}`,
    );
  }
  assert.match(table, /2 \/ 2/);
  assert.match(table, /4\.00/, '均分 4.00');
  assert.match(table, /100\.0%/, '规则通过率');
  assert.match(table, /裁判 qwen3\.8-flash（single）/);
});

test('renderScoreTable: 有失败样本时列出状态计数', () => {
  const report = reportWithScores([
    { id: 'a', accuracy: 4 },
    { id: 'b', accuracy: 0, status: 'rule-failed' },
  ]);
  const table = renderScoreTable(report);
  assert.match(table, /失败样本：1 条（rule-failed 1）/);
});

test('renderScoreTable: 无失败样本时写「0 条」', () => {
  assert.match(renderScoreTable(sampleReport()), /失败样本：0 条/);
});

test('renderMarkdown: 六节标题齐全', () => {
  const md = renderMarkdown(sampleReport(), null);
  for (const heading of ['# 评估报告', '## 分数表', '## 按类别（tags）的准确性', '## 失败样本清单', '## 与基线的差异', '## 配置']) {
    assert.ok(md.includes(heading), `缺少章节：${heading}`);
  }
});

test('renderMarkdown: judge-failed 样本逐条写出失败原因（不止给总数）', () => {
  const report = buildReport(
    reportInput({
      results: [
        sampleResult({
          sampleId: 'cpp-core-042',
          status: 'judge-failed',
          finalScores: null,
          judgeCalls: [judgeCall({ status: 'malformed', scores: null, failureKind: 'duplicate-key' })],
        }),
      ],
    }),
  );
  const md = renderMarkdown(report, null);
  assert.match(md, /cpp-core-042/);
  assert.match(md, /judge-malformed（duplicate-key）/);
});

test('renderMarkdown: 有 gate 时输出通过结论与理由；无 gate 时写明未开启', () => {
  const report = sampleReport();
  const withGate = renderMarkdown(report, compareWithBaseline(report, baselineOf(report)));
  assert.match(withGate, /门禁通过，退出码 0/);
  assert.match(withGate, /判定理由/);

  assert.match(renderMarkdown(report, null), /未开启门禁/);
});

test('renderMarkdown: 中止时第一句写中止原因，且写明退出码 2', () => {
  const report = reportWithScores([{ id: 'a', accuracy: 4 }], {
    aborted: { reason: 'wall-clock-timeout', atSampleId: 'a' },
  });
  const md = renderMarkdown(report, null);
  assert.match(md, /本轮中止（wall-clock-timeout，停在 a），退出码 2/);
});

test('renderMarkdown: 解释耗时超限的样本在分数表后给出告警行', () => {
  const results = [
    sampleResult({
      sampleId: 'slow',
      finalScores: scores(4),
      timings: { explainMs: 3000, ruleMs: 0, judgeMs: 0, totalMs: 3000 },
    }),
  ];
  const md = renderMarkdown(buildReport(reportInput({ results })), null);
  assert.match(md, /耗时超限（> 2500ms）：1 条（slow）/);
});

// ---------------------------------------------------------------------------
// 11. writeReport：唯一写文件的函数
// ---------------------------------------------------------------------------

test('writeReport: 目录不存在时自建，写 report.json 与 report.md', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-write-'));
  const outDir = join(dir, 'nested', 'run-1');
  try {
    const report = sampleReport();
    const { jsonPath, mdPath } = await writeReport(report, null, outDir);

    assert.equal(jsonPath, join(outDir, 'report.json'));
    assert.equal(mdPath, join(outDir, 'report.md'));

    const json = JSON.parse(readFileSync(jsonPath, 'utf8')) as Record<string, unknown>;
    assert.equal(json['schemaVersion'], 1);
    assert.equal(json['gate'], undefined, '无 gate 时不写 gate 字段');
    assert.match(readFileSync(mdPath, 'utf8'), /# 评估报告/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('writeReport: 有 gate 时把 GateResult 作为顶层附加字段写入', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-write-'));
  try {
    const report = sampleReport();
    const gate = compareWithBaseline(report, baselineOf(report));
    const { jsonPath } = await writeReport(report, gate, dir);

    const json = JSON.parse(readFileSync(jsonPath, 'utf8')) as { gate?: { passed?: boolean } };
    assert.equal(json.gate?.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 12. 纯函数约束：渲染函数不写盘、不读时钟
// ---------------------------------------------------------------------------

test('renderMarkdown / renderScoreTable / compareWithBaseline 对同一输入的结果可复现', () => {
  const report = sampleReport();
  const gate = compareWithBaseline(report, baselineOf(report));
  assert.equal(renderMarkdown(report, gate), renderMarkdown(report, gate));
  assert.equal(renderScoreTable(report), renderScoreTable(report));
  assert.deepEqual(
    compareWithBaseline(report, baselineOf(report)),
    compareWithBaseline(report, baselineOf(report)),
  );
});
