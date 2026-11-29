/**
 * 评估编排层：数据集 → 逐条（限速 + 预算）解释 → 规则检查 → 裁判 → 汇总 → 报告 →（可选）门禁。
 *
 * 契约（唯一权威）：`docs/notes/m2-contracts.md` §2.4 / §2.7 / §5.3 / §5.4 / §7.2
 * （下面简称「契约 §x.y」）；设计依据 `docs/design/05-engineering.md` §5。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 一、为什么不用 `explain()` 这个壳，而是逐步复用它的每一步（契约 §7.2）
 * ─────────────────────────────────────────────────────────────────────────
 * `explain()` 的返回值里 `layer.fields` 已被 `parseLayerOutput` 按
 * `FIELD_CHAR_LIMITS` **截断**（`schema.ts` 的 `truncateField`：超长时截到 `limit-1`
 * 再补 `…`）。拿截断后的值判「字段是否超长」永远合规，这一项规则等于没检查
 * （`05` §1 M2 DoD 要求 schema 合法性真的被验证）。因此评估链路：
 *
 *   - `parseLayerOutput`（截断后）→ 作为**裁判看到的正文**（与用户看到的一致）；
 *   - 本文件自己再 `JSON.parse` 一次原文（剥围栏的正则与 `schema.ts` 逐字相同）
 *     → 作为 `checkRules` 的 `fields`（**未截断**）。
 *
 * 另外 `explain()` 会记 `source: 'hover'` 的调用日志，评估调用被标成 hover 会污染
 * M3 的悬停统计；且 M1 契约已冻结，不能改它的签名。故不调 `explain()`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 二、这条链必须与 `explain()` 内部那条逐字可对照（契约 §7.2 末 / 裁定 23）
 * ─────────────────────────────────────────────────────────────────────────
 * 下面的 `material` 构造、`buildGlossaryBlock` 的四参调用、`buildExplainPrompt` 的三参
 * 调用，都是从 `src/core/explain.ts` L213-222 **逐字搬来**的（连注释口径都保留）。
 * 验收时会 `grep -n -A6 -B2 "buildExplainPrompt|buildGlossaryBlock" src/core/explain.ts eval/run.ts`
 * 做 diff：两处的实参列表必须同形，唯一允许的差异是变量名。**不要"顺手"改参数顺序、
 * 换字段名或自己拼术语块**——材料不同 → 选出的术语不同 → 评的就不是产品的 prompt。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三、退出码（契约 §5.3；指挥官 2026-11-27 三条口径）
 * ─────────────────────────────────────────────────────────────────────────
 *   - `0`：全部样本跑完，且 `gate === null || gate.passed`；
 *   - `1`：数据集/参数问题（`EvalDatasetError`）。这一类**必须在任何报告存在之前**
 *     就失败（数据集读不到、某行非法、副本缺失/超 1MB、基线不可用），此时没有可写的
 *     `Report`，所以按契约 §2.4 的抛错约定**抛给 CLI**，由 CLI 用
 *     `instanceof EvalDatasetError` 映射成 1；
 *   - `2`：`GatewayError` 且 `kind === 'auth' | 'model'`（整轮不可恢复，同样按契约
 *     §2.4 抛出，CLI 走 `toUserMessage()` + 2）；或本轮中止（callCap / 墙钟 /
 *     用户 Ctrl+C）——中止**不抛**，写报告后 `return` 2；
 *   - `3`：`--gate` 给了且 `gate.passed === false`。
 *
 * 为什么 1 与 auth/model 的 2 用「抛」而不是「返回 exitCode」：这两类发生时**还没有
 * Report**（无法构造 `RunEvalResult.report`），契约 §2.4 也明文规定由 CLI 捕获。
 * 其余三种（0 / 中止 2 / 门禁 3）都发生在报告构造之后，一律由 `exitCode` 返回，
 * CLI **直接 return**，不重新映射。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 四、`--rules-only`：回放样本自带的录制输出（裁定 35）
 * ─────────────────────────────────────────────────────────────────────────
 * 契约 §5.1 要求 `--rules-only` **零网关调用**（DoD 还要 stdout 出现「调用 0 次」），
 * 而 `checkRules` 的 `fields` 只能来自模型输出。裁定 35 定下数据来源：`EvalSample`
 * 的可选字段 `modelOutput`（样本自带、人工写好的原始输出文本）。
 *
 * 三条落地规则，缺一条就会重演裁定 35 里那个「把没检查说成全过」的缺陷：
 *   1. 有 `modelOutput` → `parseLayerOutput` 原文 → `checkRules` → 按真实结果记
 *      `ok` / `rule-failed`；`calls` 仍为 0，`judgeCalls` 仍为 `[]`。
 *   2. 数据集缺 `modelOutput` → **`loadDataset` 阶段就抛** `EvalDatasetError`
 *      （不是逐条跑到一半才抛：那时前面几条已经写进结果，报告半真半假）。
 *   3. `status` 不许说谎：规则没跑就不许记 `ok`（契约 §1.4 的 `ok` 是「规则全过
 *      **且** 有至少一次有效裁判」，两者都不成立时只能报失败）。
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';

import type { CompletionResult, CompletionUsage, LlmClient } from '../src/core/llm/client.ts';
import { GatewayError } from '../src/core/llm/errors.ts';
import { FIELD_CHAR_LIMITS, parseLayerOutput } from '../src/core/llm/schema.ts';
import { extractSymbol } from '../src/core/parse/extract.ts';
import { findSymbolAt } from '../src/core/parse/cpp.ts';
import type { SyntaxHandle } from '../src/core/parse/treesitter.ts';
import { buildGlossaryBlock } from '../src/core/prompt/glossary.ts';
import type { GlossaryEntry } from '../src/core/prompt/glossary.ts';
import { buildExplainPrompt } from '../src/core/prompt/explain.ts';
import { PROMPT_VERSIONS } from '../src/core/prompt/version.ts';
import type { RuntimeConfig } from '../src/core/config.ts';
import type { Logger } from '../src/core/log.ts';
import type { SymbolContext, SymbolKind } from '../src/core/types.ts';

import { JUDGE_PROMPT_VERSION, judgePromptSha256, judgeSample } from './judge.ts';
import type { JudgeInput } from './judge.ts';
import { buildReport, compareWithBaseline, loadBaseline, writeReport } from './report.ts';
import { checkRules } from './rules.ts';
import type {
  Baseline,
  EvalSample,
  GateResult,
  JudgeCallResult,
  JudgeScore,
  JudgeScores,
  Report,
  ReportConfig,
  SampleResult,
  SampleStatus,
} from './types.ts';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 副本源码大小上限（契约 §2.4 / §6.2）：超 1MB 说明八成指错了目录，立刻失败。 */
const MAX_FIXTURE_BYTES = 1024 * 1024;

/** `file` 字段的强制前缀（契约 §2.4 / §6.2：副本必须放在这里）。 */
const SAMPLES_PREFIX = 'eval/fixtures/samples/';

/** 模型原文入库上限（契约 §1.5：截断到 4000 字符保存，供人工复核）。 */
const MAX_RAW_CHARS = 4000;

/** 单次解释耗时门槛（契约 §1.6 / §3.5：取 2500ms，即 `hoverAi.hardTimeoutMs` 默认值）。 */
const DEFAULT_LATENCY_LIMIT_MS = 2500;

/**
 * 裁判输出的 `max_tokens`（契约 §4.2 取 300）。
 *
 * `eval/judge.ts` 里的同名常量是**私有**的（契约只要求导出 8 个符号，不含它），
 * 这里只能再写一次常量值。两处必须同步：报告里记录它，是为了让历史报告能说清
 * 「这轮裁判用了多少预算」。改一处忘另一处时，报告会与真实请求不一致。
 */
const JUDGE_MAX_TOKENS = 300;

/** L0 / L1 → `extractSymbol` 的 detail 档（契约 §7.2 伪代码逐字）。 */
const DETAIL_BY_LAYER: Readonly<Record<'L0' | 'L1', 'brief' | 'full'>> = {
  L0: 'brief',
  L1: 'full',
};

// ---------------------------------------------------------------------------
// 数据集错误
// ---------------------------------------------------------------------------

/**
 * 数据集/参数层面的错误（对应 CLI 退出码 1，契约 §2.4）。
 *
 * **全仓唯一定义处就是这里**（契约 §2.4 明文）。`eval/report.ts` 的
 * `rejectUncomparable()` 目前抛的是 message 前缀相同、但**不是**本类的普通
 * `Error`（它先于本文件落地，避免两份同名类并存让 `instanceof` 失效）；等那边
 * 改成 `throw new EvalDatasetError(detail)` 后，`instanceof` 才会覆盖那条路径。
 *
 * `detail` 与 `message` 同值：CLI 打印 `message`，报告/日志可以只取 `detail` 而
 * 不必剥前缀。类里**不再拼一次** `EvalDatasetError：` 前缀——前缀由调用点决定，
 * 这样同一个类既能表达「数据集行非法」，也能表达「基线不可用」。
 */
export class EvalDatasetError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super(detail);
    this.name = 'EvalDatasetError';
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// 数据结构（契约 §2.4 逐字）
// ---------------------------------------------------------------------------

/** `runEval` 的选项（契约 §2.4）。 */
export interface RunEvalOptions {
  /** 数据集路径（相对仓库根或绝对路径） */
  setPath: string;
  /** 输出目录 */
  outDir: string;
  layer: 'L0' | 'L1';
  judgeMode: 'single' | 'double';
  /** 只跑规则，不调裁判（零网关成本，用于自测 rules.ts；口径见文件头四） */
  rulesOnly: boolean;
  /** 只跑前 N 条（调试用） */
  limit?: number;
  /** 门禁：与基线比对 */
  baselinePath?: string;
  dryRun: boolean;
  /** 全局发号间隔，默认 1100（S5）；可调低仅用于单测，生产必须 1100 */
  intervalMs: number;
  callCap: number;
  wallClockCapMs: number;
  workspaceRoot: string;
  signal?: AbortSignal;
}

/** `runEval` 的依赖（契约 §2.4）。 */
export interface RunEvalDeps {
  /** 解释用客户端（config.model = 解释模型别名） */
  client: LlmClient;
  /** 裁判用客户端（config.model = 裁判模型别名） */
  judgeClient: LlmClient;
  config: RuntimeConfig;
  judgeConfig: RuntimeConfig;
  syntax: SyntaxHandle;
  glossary: GlossaryEntry[];
  versions: { glossary: number; projectCtx: number };
  logger: Logger;
  /** 单测注入缝：时钟与睡眠。生产缺省用真实实现 */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 单测注入缝：符号抽取，缺省用真实 extractSymbol */
  extractSymbol?: typeof extractSymbol;
}

/** `runEval` 的结果（契约 §2.4）。 */
export interface RunEvalResult {
  report: Report;
  gate: GateResult | null;
  jsonPath: string;
  mdPath: string;
  /** CLI 直接返回它：0 成功 / 1 数据集或参数错 / 2 网关错或中止 / 3 门禁不通过 */
  exitCode: 0 | 1 | 2 | 3;
}

// ---------------------------------------------------------------------------
// 2.7 私有限速器（仅本文件使用，不导出）
// ---------------------------------------------------------------------------

/**
 * 全局发号间隔（契约 §2.7 / §5.6）：解释调用与裁判调用**共用同一个实例**。
 *
 * 为什么放在编排层而不是 `LlmClient`：限速是调度策略，不是传输行为。塞进
 * `LlmClient` 会让 M3 的每次悬停白等 1.1s（预算只有 2500ms），而且解释与裁判是
 * **两个不同的 client 实例**（模型不同），只有编排层能同时管住它们。
 *
 * 参数与将来的 `budget.ts` 保持一致（契约 §2.7 / M-5）：M5 建 `budget.ts` 时
 * 把这个类搬上去，语义不变。
 */
class RateLimiter {
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  /** 上一次发号的时刻；首次 acquire 不等待（`null` 表示还没发过号）。 */
  private lastIssuedAt: number | null = null;

  constructor(intervalMs: number, now: () => number, sleep: (ms: number) => Promise<void>) {
    this.intervalMs = intervalMs;
    this.now = now;
    this.sleep = sleep;
  }

  /**
   * 取得一次发号许可：间隔不足时内部 sleep 补齐；`signal` 已取消时立即返回
   * （由调用方在真正发请求前检查 `signal.aborted`，不在这里抛错——抛错会把
   * 「用户取消」伪装成网关失败，出口语义就乱了）。
   *
   * 必须在**每一次** `client.complete(...)` 之前调用。
   */
  async acquire(signal?: AbortSignal): Promise<void> {
    if (this.intervalMs > 0 && this.lastIssuedAt !== null) {
      const wait = this.intervalMs - (this.now() - this.lastIssuedAt);
      if (wait > 0 && signal?.aborted !== true) {
        await this.sleep(wait);
      }
    }
    this.lastIssuedAt = this.now();
  }
}

// ---------------------------------------------------------------------------
// 数据集读取与校验（契约 §2.4 / §6.2）
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

const LANGS = new Set(['cpp', 'c', 'ets', 'ts']);
const DIFFICULTIES = new Set(['easy', 'medium', 'hard']);

/** 一行 JSONL → `EvalSample`；任何不合法都抛 `EvalDatasetError`（带行号与原因）。 */
function validateSample(value: unknown, lineNo: number): EvalSample {
  const where = `第 ${lineNo} 行`;
  if (!isRecord(value)) {
    throw new EvalDatasetError(`${where}不是 JSON 对象（实际 ${Array.isArray(value) ? 'array' : typeof value}）`);
  }

  const id = value['id'];
  if (typeof id !== 'string' || id.trim() === '') {
    throw new EvalDatasetError(`${where}缺少非空字符串 id`);
  }

  const lang = value['lang'];
  if (typeof lang !== 'string' || !LANGS.has(lang)) {
    throw new EvalDatasetError(`${where}（${id}）的 lang 不合法：${String(lang)}（允许 cpp/c/ets/ts）`);
  }

  const file = value['file'];
  if (typeof file !== 'string' || file.trim() === '') {
    throw new EvalDatasetError(`${where}（${id}）缺少非空字符串 file`);
  }
  // 前缀硬校验（契约 §2.4）：不在 samples/ 下的路径说明数据集指向了源码树，
  // 那是 1MB 护栏兜不住的大问题（几百 MB、且会被当成"合法"样本跑）。
  if (!file.startsWith(SAMPLES_PREFIX)) {
    throw new EvalDatasetError(
      `${where}（${id}）的 file 必须以 ${SAMPLES_PREFIX} 开头，实际 ${file}`,
    );
  }

  const line = value['line'];
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
    throw new EvalDatasetError(`${where}（${id}）的 line 必须是 ≥1 的整数，实际 ${String(line)}`);
  }

  const column = value['column'];
  const columnValue = typeof column === 'number' && Number.isInteger(column) && column >= 0 ? column : 0;

  const rangeHint = value['rangeHint'];
  const rangeHintValue = typeof rangeHint === 'string' ? rangeHint : '';

  const tags = value['tags'];
  const tagsValue = isStringArray(tags) ? tags : [];

  const difficulty = value['difficulty'];
  if (typeof difficulty !== 'string' || !DIFFICULTIES.has(difficulty)) {
    throw new EvalDatasetError(
      `${where}（${id}）的 difficulty 不合法：${String(difficulty)}（允许 easy/medium/hard）`,
    );
  }

  const expect = value['expect'];
  if (!isRecord(expect)) {
    throw new EvalDatasetError(`${where}（${id}）缺少 expect 对象（mustMention / mustNotClaim / riskHints）`);
  }
  const mustMention = expect['mustMention'];
  if (!isStringArray(mustMention) || mustMention.length === 0) {
    // 契约 §1.2：mustMention 至少 1 条，否则这条样本没有可判定的期望。
    throw new EvalDatasetError(
      `${where}（${id}）的 expect.mustMention 必须是非空字符串数组（至少 1 条）`,
    );
  }
  const mustNotClaim = expect['mustNotClaim'];
  if (!isStringArray(mustNotClaim)) {
    throw new EvalDatasetError(`${where}（${id}）的 expect.mustNotClaim 必须是字符串数组`);
  }
  const riskHints = expect['riskHints'];
  if (!isStringArray(riskHints)) {
    throw new EvalDatasetError(`${where}（${id}）的 expect.riskHints 必须是字符串数组`);
  }

  const notes = value['notes'];
  if (notes !== null && notes !== undefined && typeof notes !== 'string') {
    throw new EvalDatasetError(`${where}（${id}）的 notes 必须是字符串或 null`);
  }

  // 录制输出（裁定 35）：类型只校验，不在这里要求必须存在。「必须有」是
  // `--rules-only` 的**用法约束**，由 `loadDataset` 的 `requireModelOutput` 统一判，
  // 见下方注释——把「字段类型错」和「这个模式缺字段」分成两个错误来源，报错才准。
  const modelOutput = value['modelOutput'];
  if (modelOutput !== undefined && typeof modelOutput !== 'string') {
    throw new EvalDatasetError(`${where}（${id}）的 modelOutput 必须是字符串（原始输出文本）`);
  }

  return {
    id,
    lang: lang as EvalSample['lang'],
    file,
    line,
    column: columnValue,
    rangeHint: rangeHintValue,
    tags: tagsValue,
    difficulty: difficulty as EvalSample['difficulty'],
    ...(typeof modelOutput === 'string' ? { modelOutput } : {}),
    expect: { mustMention, mustNotClaim, riskHints },
    notes: typeof notes === 'string' ? notes : null,
  };
}

/**
 * 读文件 → 逐行校验 → 返回样本与原文件的 sha256。
 *
 * sha256 用**原始字节**算（`Buffer`，不是转成字符串再算）：报告里的数据集指纹
 * 要能与 `sha256sum <file>` 对得上。
 *
 * 空行按「不存在」处理（JSONL 末尾的换行很常见，不该因此报错）；但整份文件
 * 一行为空就是「数据集为空」，直接失败——空数据集跑出来的报告毫无意义。
 */
function parseDatasetFile(path: string): { samples: EvalSample[]; sha256: string } {
  const abs = resolve(path);
  let buffer: Buffer;
  try {
    buffer = readFileSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
    throw new EvalDatasetError(`数据集文件读不到：${path}（${code}）`);
  }

  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const text = buffer.toString('utf8');
  const samples: EvalSample[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const lineText = (lines[i] ?? '').trim();
    if (lineText === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(lineText);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new EvalDatasetError(`第 ${i + 1} 行不是合法 JSON：${message}`);
    }
    samples.push(validateSample(parsed, i + 1));
  }

  if (samples.length === 0) {
    throw new EvalDatasetError(`数据集为空：${path}`);
  }
  return { samples, sha256 };
}

/**
 * 读 JSONL 数据集；逐行校验 `EvalSample` 的必需字段与 file 前缀（契约 §2.4）。
 *
 * `requireModelOutput`（裁定 35）：`--rules-only` 时传入 `true`，此时任何一条样本
 * 缺 `modelOutput` 都**在这里**就抛错，message 带样本 id。
 *
 * 为什么在**读数据集阶段**判而不是逐条跑的时候判：逐条判时前面几条已经跑完并
 * 写进了 `results`，抛错只能让整轮丢弃或产出半真半假的报告。数据集层面就不合格，
 * 应当一条都别跑。message 必须说清「本数据集没有录制输出，`--rules-only` 无法执行」，
 * 因为用户看到 exit 1 时最想知道的是「我该补什么」。
 */
export function loadDataset(path: string, options?: { requireModelOutput?: boolean }): EvalSample[] {
  const { samples } = parseDatasetFile(path);
  if (options?.requireModelOutput === true) assertModelOutputPresent(samples);
  return samples;
}

/**
 * `--rules-only` 的前置校验：每条样本都必须有 `modelOutput`（裁定 35）。
 *
 * 单独抽出来是因为 `runEval` 需要 sha256（走 `parseDatasetFile`），也要做同一道
 * 校验。两处各写一遍校验条件，早晚会出现「CLI 的 loadDataset 拦住、runEval 放过」
 * 那种只在某个入口生效的半吊子防线。
 */
function assertModelOutputPresent(samples: readonly EvalSample[]): void {
  const missing = samples.filter(
    (sample) => sample.modelOutput === undefined || sample.modelOutput.trim() === '',
  );
  if (missing.length === 0) return;
  const ids = missing.map((sample) => sample.id).join('、');
  throw new EvalDatasetError(
    `本数据集没有录制输出，--rules-only 无法执行（缺 modelOutput 的样本 ${missing.length} 条：${ids}）。` +
      '请补 modelOutput 字段（裁定 35），或改用不带 --rules-only 的评估。',
  );
}

/**
 * 读副本源码（相对仓库根）；> 1MB 抛 `EvalDatasetError`（契约 §2.4）。
 *
 * 三层护栏，缺一不可：
 * 1. 路径必须落在 `workspaceRoot` 内——数据集里出现 `../../..` 时不能读到仓库外；
 * 2. 文件必须存在——ENOENT 包成 `EvalDatasetError`，不用裸 fs 错误（CLI 靠类型
 *    映射退出码，裸 `Error` 会掉进「未知错误」分支）；
 * 3. 体积 ≤ 1MB——防止误把整棵源码树指进来（`rs_main_thread.cpp` 是 221KB，正常）。
 */
export function readFixtureSource(workspaceRoot: string, relPath: string): string {
  const root = resolve(workspaceRoot);
  const abs = resolve(root, relPath);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new EvalDatasetError(`副本路径越出工作区根：${relPath}（workspaceRoot=${root}）`);
  }

  let buffer: Buffer;
  try {
    buffer = readFileSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown';
    throw new EvalDatasetError(`副本文件读不到：${relPath}（${code}）`);
  }

  if (buffer.length > MAX_FIXTURE_BYTES) {
    throw new EvalDatasetError(
      `副本文件超过 1MB（${buffer.length} 字节）：${relPath}。` +
        '评估副本应是单个源文件；指向整棵源码树时请修正数据集。',
    );
  }
  return buffer.toString('utf8');
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((done) => {
    setTimeout(done, ms);
  });
}

const ZERO_USAGE: CompletionUsage = {
  promptTokens: 0,
  completionTokens: 0,
  cachedTokens: 0,
  reasoningTokens: 0,
};

function addUsage(total: CompletionUsage, next: CompletionUsage): CompletionUsage {
  return {
    promptTokens: total.promptTokens + next.promptTokens,
    completionTokens: total.completionTokens + next.completionTokens,
    cachedTokens: total.cachedTokens + next.cachedTokens,
    reasoningTokens: total.reasoningTokens + next.reasoningTokens,
  };
}

/**
 * 剥 ```json 围栏。与 `src/core/llm/schema.ts` 的 `parseJsonObject` 用**同一对正则**：
 * 两处剥法不一致时会出现「解析层认、规则层不认」的两套尺子（契约 §7.4 末条）。
 */
function stripFences(raw: string): string {
  return raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
}

/**
 * 从模型原文拿**未截断**的字段，供 `checkRules` 判 schema 合法性（契约 §7.2 第 2 条）。
 *
 * 只收字符串值：非字符串值的字段本来就过不了 `checkSchema` 的类型判断，而
 * `parseLayerOutput` 已经在前面保证了期望字段都是非空字符串。解析失败时退回
 * `fallback`（截断后的字段）——理论上不可达（`parseLayerOutput` 已经 parse 过同一段
 * 文本），但不让一个防御分支把整轮评估打断。
 */
function parseUntruncatedFields(
  raw: string,
  layer: 'L0' | 'L1',
  fallback: Record<string, string>,
): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    try {
      parsed = JSON.parse(stripFences(raw));
    } catch {
      return fallback;
    }
  }
  if (!isRecord(parsed)) return fallback;

  const fields: Record<string, string> = {};
  // 保留**全部**字符串键（不只是该层 schema 的键）：多出来的键正是
  // `checkSchema` 要抓的「多了字段」情形，过滤掉就等于替模型擦屁股。
  for (const [name, value] of Object.entries(parsed)) {
    if (typeof value === 'string') fields[name] = value;
  }
  const expected = Object.keys(FIELD_CHAR_LIMITS[layer]);
  if (expected.some((name) => typeof fields[name] !== 'string')) return fallback;
  return fields;
}

/** 取符号行范围对应的源码，带行号（`N→ 内容`），与 `eval/judge.ts` 的 fixture 格式一致。 */
function excerptSource(source: string, startLine: number, endLine: number): string {
  const lines = source.split('\n');
  const from = Math.max(1, Math.trunc(startLine));
  const to = Math.min(Math.trunc(endLine), lines.length);
  if (to < from) return '';
  const out: string[] = [];
  for (let n = from; n <= to; n += 1) {
    out.push(`${n}→ ${lines[n - 1] ?? ''}`);
  }
  return out.join('\n');
}

/** 术语表里出现过的所有词（`term` + `aliases`），供 `checkRules` 的豁免规则用。 */
function glossaryTermsOf(glossary: readonly GlossaryEntry[]): string[] {
  const terms = new Set<string>();
  for (const entry of glossary) {
    if (entry.term !== '') terms.add(entry.term);
    for (const alias of entry.aliases) {
      if (alias !== '') terms.add(alias);
    }
  }
  return [...terms];
}

/**
 * 聚合一次样本的多次裁判：各维度取 `status === 'ok'` 调用的**最小值**
 * （契约 §1.5）；`judgeReason` 取「总分最低」那次调用的理由，同分取第一次。
 *
 * 为什么按总分挑而不是按某一维度：契约只写「取低分那次」，三个维度可能由不同
 * 调用各自最低（friendly 来自 A、risk 来自 B），没有唯一的「那次」。按总分
 * （和最小）挑一条是最接近「这次判得最严」的可执行口径；维度最小值仍独立取，
 * 两者不冲突。
 *
 * **risk 可能是 null（裁定 48）**：L0/L1 的裁判不打 risk，每次调用的 `scores.risk`
 * 都是 null。此时聚合结果的 risk 也是 null（不适用），且**不参与总分比较**
 * （null 不能被 `+` 相加，硬加会变成 `null + 4 = 4` 这类静默错误）。总分按
 * 「参与打分的维度之和」算：两维层是 accuracy+friendly，三维层是三者之和。
 */
function aggregateJudgeCalls(calls: readonly JudgeCallResult[]): {
  finalScores: JudgeScores | null;
  judgeReason: string | null;
} {
  const scored = calls.filter(
    (call): call is JudgeCallResult & { scores: JudgeScores } =>
      call.status === 'ok' && call.scores !== null,
  );
  if (scored.length === 0) return { finalScores: null, judgeReason: null };

  let lowest = scored[0];
  if (lowest === undefined) return { finalScores: null, judgeReason: null };
  for (const call of scored) {
    const sum = judgeScoreSum(call.scores);
    const lowestSum = judgeScoreSum(lowest.scores);
    // 严格小于才替换：同分保留第一次（契约 §1.5「同分取第一次」）。
    if (sum < lowestSum) lowest = call;
  }

  const accuracy = Math.min(...scored.map((call) => call.scores.accuracy));
  const friendly = Math.min(...scored.map((call) => call.scores.friendly));
  // risk：只在有非 null 的调用时取最小值；全为 null（L0/L1）则结果为 null。
  const riskValues = scored
    .map((call) => call.scores.risk)
    .filter((value): value is JudgeScore => value !== null);
  const risk: JudgeScore | null =
    riskValues.length === 0 ? null : (Math.min(...riskValues) as JudgeScore);

  return {
    finalScores: {
      accuracy: accuracy as JudgeScore,
      friendly: friendly as JudgeScore,
      risk,
      reason: lowest.scores.reason,
    },
    judgeReason: lowest.scores.reason,
  };
}

/** 一次裁判决的总分：risk 为 null 时不参与（见 `aggregateJudgeCalls` 注释）。 */
function judgeScoreSum(scores: JudgeScores): number {
  return scores.accuracy + scores.friendly + (scores.risk ?? 0);
}

/** auth / model 是整轮不可恢复的网关错误（契约 §2.4）：立刻中止并抛给 CLI。 */
function isFatalGatewayError(err: unknown): err is GatewayError {
  return err instanceof GatewayError && (err.kind === 'auth' || err.kind === 'model');
}

// ---------------------------------------------------------------------------
// 编排入口
// ---------------------------------------------------------------------------

/**
 * 编排入口（唯一导出的主函数，契约 §2.4）。
 *
 * 顺序：读数据集 → `--dry-run` 提前返回 → 读基线（给了 `--gate` 时）→ 逐条
 * （限速发号）解释 → 规则检查 → 裁判 → 汇总 → 写报告 →（可选）门禁比对。
 */
export async function runEval(deps: RunEvalDeps, options: RunEvalOptions): Promise<RunEvalResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const startedAt = now();

  // `--rules-only` 时把「必须有录制输出」的校验前移到读数据集阶段（裁定 35）：
  // 缺字段的数据集一条都不该跑，更不该跑完再报 exit 1（那时的报告半真半假）。
  const { samples: allSamples, sha256 } = parseDatasetFile(options.setPath);
  if (options.rulesOnly) assertModelOutputPresent(allSamples);
  const limit =
    options.limit !== undefined && Number.isInteger(options.limit) && options.limit > 0
      ? options.limit
      : null;
  const samples = limit === null ? allSamples : allSamples.slice(0, limit);

  const config: ReportConfig = {
    layer: options.layer,
    judgeMode: options.judgeMode,
    latencyLimitMs: DEFAULT_LATENCY_LIMIT_MS,
    judgeModel: deps.judgeConfig.model,
    judgeTemperature: deps.judgeConfig.temperature,
    judgeMaxTokens: JUDGE_MAX_TOKENS,
    judgePromptVersion: JUDGE_PROMPT_VERSION,
    judgePromptSha256: judgePromptSha256(),
    promptVersions: { L0: PROMPT_VERSIONS.L0, L1: PROMPT_VERSIONS.L1 },
    explainModel: deps.config.model,
    intervalMs: options.intervalMs,
    callCap: options.callCap,
    wallClockCapMs: options.wallClockCapMs,
    rulesOnly: options.rulesOnly,
    limit,
  };

  // ── dry-run：只打印，不碰网关、不写报告（契约 §5.1） ──────────────────────
  if (options.dryRun) {
    const lines = [
      `评估预演（dry-run）：${options.setPath}`,
      `条数：${allSamples.length}${limit === null ? '' : `（本次带 --limit ${limit}，将跑 ${samples.length} 条）`}`,
      `数据集 sha256：${sha256}`,
      `prompt 版本：L0=${config.promptVersions.L0} ・ L1=${config.promptVersions.L1}`,
      `裁判 prompt：${config.judgePromptVersion}（sha256 ${config.judgePromptSha256}）`,
      '未调用网关，未写报告。',
    ];
    process.stdout.write(`${lines.join('\n')}\n`);

    // 报告骨架只带元信息、不带样本，且**从不落盘**：`RunEvalResult` 的类型要求有
    // `report`，用空样本构造一个纯元信息的对象即可，不必为 dry-run 改契约类型。
    const report = buildReport({
      samples: [],
      results: [],
      config,
      dataset: { path: options.setPath, sha256, count: allSamples.length },
      calls: 0,
      aborted: null,
      generatedAt: new Date(now()).toISOString(),
    });
    return { report, gate: null, jsonPath: '', mdPath: '', exitCode: 0 };
  }

  // ── 基线：必须在跑样本之前读出来 ─────────────────────────────────────────
  // 用 `loadBaseline()` 而不是自己 `JSON.parse`：`compareWithBaseline` 靠
  // `eval/report.ts` 内部的 `WeakMap` 拿「基线来自哪个文件、文件原文 sha256」，
  // 手工 parse 出来的对象只能退化成「内容 sha256 + 空路径」。半年后有人把这里
  // 改成 `JSON.parse(readFileSync(...))`，`GateResult.baselinePath` 就会静默变空。
  //
  // 读不出来（不存在 / JSON 坏 / 结构不合法）一律按「基线不可用」失败，**不能**
  // 静默当成「没有基线」继续跑——那样门禁形同虚设，还会白烧一轮调用。
  let baseline: Baseline | null = null;
  if (options.baselinePath !== undefined) {
    baseline = loadBaseline(options.baselinePath);
    if (baseline === null) {
      throw new EvalDatasetError(
        `基线不可用：${options.baselinePath}（文件不存在、JSON 损坏或结构不合法）`,
      );
    }
  }

  // 用函数而不是直接读 `options.signal?.aborted`：TS 会对同一个可选链表达式的
  // 重复比较做控制流收窄，第一次判完就把它当成 `false | undefined` 常量，后面的
  // 检查全部报 TS2367。而且 signal 本来就可能在 `await` 期间被取消，收窄本就是错的。
  const isUserAborted = (): boolean => options.signal?.aborted === true;

  const limiter = new RateLimiter(options.intervalMs, now, sleep);
  const extract = deps.extractSymbol ?? extractSymbol;
  const glossaryTerms = glossaryTermsOf(deps.glossary);
  const detail = DETAIL_BY_LAYER[options.layer];

  deps.logger.debug('eval.start', {
    setPath: options.setPath,
    samples: samples.length,
    layer: options.layer,
    judgeMode: options.judgeMode,
    rulesOnly: options.rulesOnly,
    versions: deps.versions,
  });

  /** 副本文件按路径缓存：同一文件常承载多条样本，重复读盘没有意义。 */
  const sourceCache = new Map<string, string>();
  const results: SampleResult[] = [];
  let calls = 0;
  let aborted: Report['aborted'] = null;

  const markAborted = (reason: NonNullable<Report['aborted']>['reason'], atSampleId: string | null): void => {
    if (aborted === null) aborted = { reason, atSampleId };
  };

  for (const sample of samples) {
    // 每轮开头先看三种止损条件（契约 §0.2 / §5.3）。
    if (aborted !== null) break;
    if (isUserAborted()) {
      markAborted('user-abort', null);
      break;
    }
    if (now() - startedAt >= options.wallClockCapMs) {
      markAborted('wall-clock-timeout', null);
      break;
    }
    if (calls >= options.callCap) {
      markAborted('call-budget-exceeded', null);
      break;
    }

    const sampleStart = now();
    let source: string;
    try {
      const cached = sourceCache.get(sample.file);
      if (cached !== undefined) {
        source = cached;
      } else {
        source = readFixtureSource(options.workspaceRoot, sample.file);
        sourceCache.set(sample.file, source);
      }
    } catch (err) {
      // 副本缺失/超限是**整轮**错误（契约 §5.3 的退出码 1），不是单条样本失败：
      // 数据集本身坏了，继续跑只会产生一堆无意义的 symbol-not-found。
      throw err;
    }

    // ── 1. 定位符号（契约 §7.2 第 1 步） ───────────────────────────────────
    // 【已知的有意取舍：每个样本 parse 两次】这里 `syntax.parse()` 一次拿 `raw`
    // （kindTag + 行范围）。紧接着 `extractSymbol()` 内部**又 parse 一次**
    // （`src/core/parse/extract.ts` 的入口）。100 条样本 = 200 次 wasm 解析，
    // `rs_main_thread.cpp`（5296 行）让 `--rules-only` 的耗时接近翻倍。
    //
    // 为什么不合并：`extractSymbol` 是 M1 已冻结的公开接口，不接受外部传入 tree；
    // 而 `explain.ts` 的内部链路**只 parse 一次**（它靠 `findSymbolAt` 的 tree 直接
    // 抽取，没有另一个入口）。两条路都不改 M1 签名时，二选一：
    //   ① 本文件重复 parse——链路里 `extractSymbol` 与 `explain.ts` 完全同一个调用，
    //      契约 §7.2 要的「逐字可对照」成立，代价是多一次解析；
    //   ② 绕开 `extractSymbol` 自己从 tree 拼 `SymbolContext`——省一次解析，但等于
    //      在本文件实现第二份符号抽取，直接违反契约 §7.4「不得重复实现」。
    // 取 ①。要根治得给 `extractSymbol` 加可选 `tree` 参数，那是 M1 接口变更，需单独裁定。
    const tree = deps.syntax.parse(source, sample.file);
    const raw = tree === null ? null : findSymbolAt(tree.rootNode, source, sample.line);

    const baseTimings = { explainMs: 0, ruleMs: 0, judgeMs: 0, totalMs: 0 };
    const notFoundResult = (): SampleResult => ({
      sampleId: sample.id,
      layer: options.layer,
      symbol: null,
      modelOutputRaw: '',
      parsed: null,
      ruleCheck: null,
      judgeCalls: [],
      finalScores: null,
      judgeReason: null,
      timings: { ...baseTimings, totalMs: now() - sampleStart },
      usage: { ...ZERO_USAGE },
      status: 'symbol-not-found',
    });

    if (tree === null || raw === null) {
      const result = notFoundResult();
      results.push(result);
      deps.logger.warn('eval.sample', {
        sampleId: sample.id,
        status: result.status,
        reason: tree === null ? '不支持的文件类型（syntax.parse 返回 null）' : 'findSymbolAt 未命中',
      });
      continue;
    }

    // ── 2. 抽上下文（detail 按层定，契约 §7.2） ────────────────────────────
    // **刻意不传 `word`**：数据集按 `line` 定位，没有「光标单词」这个语义；而
    // `extract.ts` 里 `opts.word` 在 M1 也不参与定位（预留给 `--symbol` 路径）。
    // 对照 `explain.ts` 时看到这里少了 `word: ref.word` 不是漏写。
    const ctx: SymbolContext | null = extract(source, sample.file, sample.line, {
      detail,
      syntax: deps.syntax,
    });
    if (ctx === null) {
      const result = notFoundResult();
      results.push(result);
      deps.logger.warn('eval.sample', { sampleId: sample.id, status: result.status, reason: 'extractSymbol 返回 null' });
      continue;
    }

    // ── 3. prompt 组装（与 `src/core/explain.ts` L213-222 逐字同形） ────────
    // 术语选择材料：签名 + 体 + 路径 + 外层上下文（决定哪些术语与当前符号相关）。
    const material =
      (ctx.signature ?? '') + (ctx.codeBody ?? '') + ctx.relPath + ctx.enclosingContext;
    // M1 无会话状态，seen 恒为空集；术语选择因此是确定性函数（见 01-review P1-2 的修法）。
    const glossaryBlock = buildGlossaryBlock(
      deps.glossary,
      options.layer,
      material,
      new Set<string>(),
    );
    const prompt = buildExplainPrompt(options.layer, ctx, glossaryBlock, 'openharmony');

    const bodyRange = { startLine: raw.startLine, endLine: raw.endLine };
    const symbol = {
      name: raw.name,
      kind: raw.kindTag as SymbolKind,
      startLine: raw.startLine,
      endLine: raw.endLine,
    };

    // ── `--rules-only`：回放样本自带的录制输出，不碰网关（契约 §5.1 / 裁定 35）──
    //
    // 三条要点：
    //   1. 数据来源是样本的 `modelOutput`（原始文本），**不是**解析后的 fields——
    //      `parseLayerOutput` 本身就是第一项规则检查（schema 合法性），存 fields
    //      等于跳过它。
    //   2. 解析失败（缺字段/非 JSON）时**不能**记 `ok`：那等于把「模型输出畸形」说成
    //      「全过」。状态枚举没有专门的「输出畸形」档，用 `rule-failed` 并在
    //      `modelOutputRaw` 里保留原文，报告第 4 节会逐条列出原因。
    //   3. `calls` 恒为 0、`judgeCalls` 恒为 `[]`——这是 DoD「调用 0 次」的证据。
    if (options.rulesOnly) {
      const ruleStartOnly = now();
      const recorded = sample.modelOutput ?? '';
      let recordedFields: Record<string, string> | null = null;
      let recordedTerms: string[] = [];
      let ruleCheck: SampleResult['ruleCheck'] = null;
      let status: SampleStatus = 'rule-failed';

      try {
        const output = parseLayerOutput(recorded, options.layer);
        recordedFields = parseUntruncatedFields(recorded, options.layer, output.fields);
        recordedTerms = output.terms;
        ruleCheck = checkRules({
          fields: recordedFields,
          terms: recordedTerms,
          layer: options.layer,
          source,
          line: sample.line,
          bodyRange,
          symbolName: raw.name,
          glossaryTerms,
          expect: sample.expect,
          syntax: deps.syntax,
          relPath: sample.file,
        });
        status = ruleCheck.pass ? 'ok' : 'rule-failed';
      } catch (err) {
        // 只有 `GatewayError('bad-json')` 是「录制输出不可解析」这一可预期情形；
        // 其他异常说明代码有 bug，照常上抛。
        if (!(err instanceof GatewayError)) throw err;
        deps.logger.warn('eval.sample', {
          sampleId: sample.id,
          status: 'rule-failed',
          reason: `录制输出不可解析：${err.kind}`,
          message: err.message,
        });
      }

      const result: SampleResult = {
        sampleId: sample.id,
        layer: options.layer,
        symbol,
        modelOutputRaw: recorded.slice(0, MAX_RAW_CHARS),
        parsed: recordedFields === null ? null : { fields: recordedFields, terms: recordedTerms },
        ruleCheck,
        judgeCalls: [],
        finalScores: null,
        judgeReason: null,
        timings: { ...baseTimings, ruleMs: now() - ruleStartOnly, totalMs: now() - sampleStart },
        usage: { ...ZERO_USAGE },
        status,
      };
      results.push(result);
      if (status !== 'ok') {
        deps.logger.warn('eval.sample', {
          sampleId: sample.id,
          status,
          failedChecks: ruleCheck === null ? [] : ruleCheck.checks.filter((c) => !c.pass).map((c) => c.name),
        });
      }
      continue;
    }

    // ── 4. 网关调用（限速 → complete；不传 temperature，契约 §2.6 注意 3） ──
    const explainStart = now();
    await limiter.acquire(options.signal);
    if (isUserAborted()) {
      markAborted('user-abort', sample.id);
      break;
    }
    if (calls >= options.callCap) {
      markAborted('call-budget-exceeded', sample.id);
      break;
    }

    calls += 1;
    let completion: CompletionResult;
    try {
      completion = await deps.client.complete({
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user },
        ],
        // 按层注入 max_tokens（01 §2.0）：layerId 决定该层上限。
        layerId: options.layer,
        jsonMode: true,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    } catch (err) {
      // auth / model：整轮不可恢复，抛给 CLI（契约 §2.4）。
      if (isFatalGatewayError(err)) throw err;
      // 用户取消：不记这条样本（它没跑完），写报告后退出码 2。
      if (isUserAborted()) {
        markAborted('user-abort', sample.id);
        break;
      }
      if (!(err instanceof GatewayError)) throw err;

      // 其他网关错误：只记在该条样本上，继续下一条（契约 §2.4：单条网络抖动
      // 不该毁掉 100 条）。
      const result: SampleResult = {
        sampleId: sample.id,
        layer: options.layer,
        symbol,
        modelOutputRaw: '',
        parsed: null,
        ruleCheck: null,
        judgeCalls: [],
        finalScores: null,
        judgeReason: null,
        timings: { ...baseTimings, explainMs: now() - explainStart, totalMs: now() - sampleStart },
        usage: { ...ZERO_USAGE },
        status: 'gateway-error',
      };
      results.push(result);
      deps.logger.warn('eval.sample', {
        sampleId: sample.id,
        status: result.status,
        errorKind: err.kind,
        message: err.message,
      });
      if (calls >= options.callCap) {
        markAborted('call-budget-exceeded', sample.id);
        break;
      }
      continue;
    }
    const explainMs = now() - explainStart;
    const explainUsage = completion.usage;

    // ── 5. 解析（截断后的给裁判看；未截断的给规则判定） ────────────────────
    let parsed: { fields: Record<string, string>; terms: string[] };
    try {
      const output = parseLayerOutput(completion.text, options.layer);
      parsed = { fields: output.fields, terms: output.terms };
    } catch (err) {
      if (!(err instanceof GatewayError)) throw err;
      // `bad-json` 等解析失败：模型输出不可用。状态枚举里没有「畸形输出」这一档，
      // 最接近的是 `gateway-error`（解释调用没拿到可用结果），报告里由
      // `modelOutputRaw` + 日志的 errorKind 说明具体原因。
      const result: SampleResult = {
        sampleId: sample.id,
        layer: options.layer,
        symbol,
        modelOutputRaw: completion.text.slice(0, MAX_RAW_CHARS),
        parsed: null,
        ruleCheck: null,
        judgeCalls: [],
        finalScores: null,
        judgeReason: null,
        timings: { ...baseTimings, explainMs, totalMs: now() - sampleStart },
        usage: explainUsage,
        status: 'gateway-error',
      };
      results.push(result);
      deps.logger.warn('eval.sample', {
        sampleId: sample.id,
        status: result.status,
        errorKind: err.kind,
        message: err.message,
      });
      if (calls >= options.callCap) {
        markAborted('call-budget-exceeded', sample.id);
        break;
      }
      continue;
    }

    const rawFields = parseUntruncatedFields(completion.text, options.layer, parsed.fields);

    // ── 6. 规则检查（硬闸；bodyRange 取 findSymbolAt 的行范围） ─────────────
    const ruleStart = now();
    const ruleCheck = checkRules({
      fields: rawFields,
      terms: parsed.terms,
      layer: options.layer,
      source,
      line: sample.line,
      bodyRange,
      symbolName: raw.name,
      glossaryTerms,
      expect: sample.expect,
      syntax: deps.syntax,
      relPath: sample.file,
    });
    const ruleMs = now() - ruleStart;

    // ── 7. 裁判（single / double；规则没过也照判，见交付报告的口径说明） ────
    const judgeStart = now();
    const judgeCalls: JudgeCallResult[] = [];
    let usage = explainUsage;

    if (calls < options.callCap && options.signal?.aborted !== true) {
      const excerpt = excerptSource(source, raw.startLine, raw.endLine);
      const judgeInput: JudgeInput = {
        sample,
        // 裁定 48：裁判按层决定打几个维度，必须知道层（只影响 prompt 模板，不影响 maxTokens）。
        layer: options.layer,
        fields: parsed.fields,
        rawText: completion.text,
        sourceExcerpt: excerpt,
        // 裁定 30 的三个字段：缺任何一个，裁判 prompt 对应行就退化成「未提供」。
        symbolKind: raw.kindTag,
        lineRange: { startLine: raw.startLine, endLine: raw.endLine },
        terms: parsed.terms,
      };
      const rounds = options.judgeMode === 'double' ? 2 : 1;
      for (let round = 0; round < rounds; round += 1) {
        if (isUserAborted() || calls >= options.callCap) break;
        await limiter.acquire(options.signal);
        if (isUserAborted() || calls >= options.callCap) break;
        const call = await judgeSample(deps.judgeClient, judgeInput, {
          maxTokens: JUDGE_MAX_TOKENS,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        judgeCalls.push(call);
        // httpCalls 是**逻辑调用数**（每次 complete 记 1，malformed 重试再加 1），
        // 不含 LlmClient 内部 5xx/超时重试（`CompletionResult` 没有暴露该字段，
        // M1 契约已冻结）。所以 `Report.calls` **偏低**——这是可接受的保守方向：
        // 500 次上限晚一点触发，最多多花几次调用；高估则会提前中止、丢掉本该跑完的样本。
        calls += call.httpCalls;
        // usage 按每次响应**实际返回值**累加：malformed 重试是两次真实请求，
        // 假设「一次逻辑调用 = 一份 usage」会少记一半成本（指挥官 2026-11-27 口径）。
        if (call.usage !== null) usage = addUsage(usage, call.usage);
      }
    }
    const judgeMs = now() - judgeStart;

    const { finalScores, judgeReason } = aggregateJudgeCalls(judgeCalls);

    // 状态优先级（契约 §1.5）：symbol-not-found > gateway-error > rule-failed >
    // judge-failed > ok。前两级在本条路径上已不可能发生。
    const status: SampleStatus = !ruleCheck.pass
      ? 'rule-failed'
      : judgeCalls.some((call) => call.status === 'ok')
        ? 'ok'
        : 'judge-failed';

    const result: SampleResult = {
      sampleId: sample.id,
      layer: options.layer,
      symbol,
      modelOutputRaw: completion.text.slice(0, MAX_RAW_CHARS),
      parsed,
      ruleCheck,
      judgeCalls,
      finalScores,
      judgeReason,
      timings: {
        explainMs,
        ruleMs,
        judgeMs,
        totalMs: now() - sampleStart,
      },
      usage,
      status,
    };
    results.push(result);

    if (status !== 'ok') {
      deps.logger.warn('eval.sample', {
        sampleId: sample.id,
        status,
        failedChecks: ruleCheck.checks.filter((c) => !c.pass).map((c) => c.name),
        judgeStatuses: judgeCalls.map((c) => c.status),
      });
    }

    // 调用数在**记完这条样本之后**才判上限：本条的结果不该被丢掉。
    if (calls >= options.callCap) {
      markAborted('call-budget-exceeded', sample.id);
      break;
    }
    if (now() - startedAt >= options.wallClockCapMs) {
      markAborted('wall-clock-timeout', sample.id);
      break;
    }
  }

  const report = buildReport({
    samples,
    results,
    config,
    // count 记**数据集全量条数**：sha256 覆盖的是整个文件，条数与指纹必须同源，
    // 否则「10 条的报告 + 100 条的数据集指纹」会让人无从判断到底跑了多少。
    dataset: { path: options.setPath, sha256, count: allSamples.length },
    calls,
    aborted,
    generatedAt: new Date(now()).toISOString(),
  });

  let gate: GateResult | null = null;
  if (baseline !== null) {
    gate = compareWithBaseline(report, baseline);
    // 契约 §5.3：`--limit` 与 `--gate` 同时给是允许的，但门禁结论只能参考。
    if (limit !== null) {
      gate.reasons.push(`本次带 --limit（${limit} 条），门禁结论仅供参考`);
    }
  }

  const { jsonPath, mdPath } = await writeReport(report, gate, options.outDir);

  // 退出码：中止（2）优先于门禁（3）——中止的报告本来就不完整，谈门禁没有意义。
  const exitCode: RunEvalResult['exitCode'] =
    aborted !== null ? 2 : gate !== null && !gate.passed ? 3 : 0;

  return { report, gate, jsonPath, mdPath, exitCode };
}
