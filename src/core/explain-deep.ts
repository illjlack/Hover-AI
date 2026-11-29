/**
 * L2 / L3 的编排入口：抽取符号 → 组装 prompt → 调网关 → 解析输出。
 *
 * 为什么另起一份而不是扩 `explain.ts`：`explain.ts` 的层类型被硬编码收窄成
 * `'L0' | 'L1'`（`ExplainOptions.layer`、模块内的层号映射、以及
 * `buildExplainPrompt(opts.layer, …)` 的签名），L2/L3 在类型层就进不去；而它在
 * CLI 与扩展两条路径上，改动面远大于本单。底层零件全部复用既有实现：
 * `extractSymbol`、`buildDeepPrompt`、`LlmClient.complete`、`parseLayerOutput`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 本文件刻意不做的一件事：算缓存键、落盘
 * ─────────────────────────────────────────────────────────────────────────
 * 面板 L2/L3 目前只做「组装 prompt → 调网关 → 解析」，**不计算、不返回、不写入**
 * 任何缓存键。这是指挥官的明确裁定（`docs/notes/commander-open-issues.md` §5 的
 * V17：键公式要加「上游层版本」段、`key_version` 2→3），其**触发条件是 L2/L3
 * 第一次真正写入 `layer_contents`**。在那之前提前改键公式，只会让 `cache/key.ts`
 * 与钉死旧公式的测试同时改动，却没有运行期收益。
 *
 * 因此本文件：不 import `cache/key.ts`、不返回任何键字段；日志里的 `cacheKey`
 * 恒为 `null`——这是**如实**表示「本层不算键」，不是「键算失败」。
 * `deps.versions` 仍保留在签名里，供将来真正落库时直接取用，本文件目前不读它。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 两处口径说明
 * ─────────────────────────────────────────────────────────────────────────
 * A. 日志的 `source` 字段：`05` §6.2 的示例里只有 `"source": "hover"`（第 1354 行），
 *    全文没有枚举允许取值；§7.3 另定义过一个 `"warmup.p5"`（第 1501 行，M4 的
 *    hot-100 首启预热）。**没有为面板定义来源**。按「不自造新值」的要求，这里沿用
 *    最接近的 `'hover'`（交互式用户触发），「面板是否该单列一个 source」已登记为
 *    待裁定，不在本文件里发明。
 * B. 术语块已按 `01` §3.3 真选：早先 `buildGlossaryBlock` 的 `layer` 参数只到
 *    `'L0' | 'L1'`，本文件只能传空串（用 `'L1'` 代跑会静默套用「只许人工确认条目 +
 *    上限 3 条 + `first_layer ≤ 1`」这套不属于 L2/L3 的规则）。现在它已扩到
 *    L0–L3（L2 5 条 / L3 8 条，`model_draft` 只在 L0/L1 排除），本文件按 `opts.layer`
 *    真调它。**行为变化**：`data/glossary.json` 现有 15 条全是 `model_draft`，所以
 *    L2/L3 会开始注入其中部分条目——这是规范要求的结果，不是 bug。
 *    `material` 只能取 `SymbolContext` 里有的四段（`signature` + `codeBody` +
 *    `relPath` + `enclosingContext`）；`seen` 传空集，理由见调用点注释。
 *
 * 日志纪律（与 `explain.ts` 一致）：不记 prompt 全文、不记凭据明文，只记路径、
 * 行号、token 计数与耗时；字段集合照抄 `explain.ts` 的 `llm.call` 口径。
 */

import type { CallEdge, SymbolContext, SymbolRef } from './types.ts';
import { extractSymbol } from './parse/extract.ts';
import type { TagIndex } from './index/ctags.ts';
import type { SyntaxHandle } from './parse/treesitter.ts';
import { PROMPT_VERSIONS } from './prompt/version.ts';
import { buildDeepPrompt } from './prompt/deep.ts';
import type { ProjectProfile } from './prompt/project-profile.ts';
import type { PrevLayers } from './prompt/deep.ts';
import { callersStatusOf, mergeCallers, MAX_CALL_EDGES, SAME_FILE_SCOPE_NOTE } from './index/calls.ts';
import type { CrossFileCallLookup } from './index/cross-file-lookup.ts';
import type { PromptParts } from './prompt/explain.ts';
import { buildGlossaryBlock } from './prompt/glossary.ts';
import type { GlossaryEntry } from './prompt/glossary.ts';
import type { CompletionResult, LlmClient } from './llm/client.ts';
import type { LayerOutput } from './llm/schema.ts';
import { parseLayerOutput } from './llm/schema.ts';
import type { RuntimeConfig } from './config.ts';
import type { Logger } from './log.ts';
import { GatewayError } from './llm/errors.ts';
// 复用 `explain.ts` 导出的同一个错误类型（硬约束 8）：不新造第二个「找不到符号」。
// `explain.ts` 属于 core，不依赖宿主，import 它不会把 vscode 带进来。
import { SymbolNotFoundError } from './explain.ts';

/**
 * L2/L3 的抽取档位恒为 `'full'`。
 *
 * `brief` 只保留函数体前 10 行，是悬停快速路径的省时档；L2/L3 的模板要求模型基于
 * 完整函数体讲「关键选择 / 坑 / 上下游」，切成 10 行等于让模型对着半截代码推断，
 * 会直接制造编造。`ExplainDeepOptions` 的签名里没有 `detail`（接线单已按固定签名写），
 * 因此这里不开放覆盖。
 */
const DEEP_DETAIL = 'full' as const;

/**
 * L2 / L3 的术语选择材料（`01` §3.3 第 1 步：`signature + code_body + file_path +
 * enclosing_context`）。
 *
 * 四段在 `SymbolContext`（`core/types.ts` 字段 3/7/4/6）里都能直接取到，这里原样
 * 拼接、不额外补料。缺失值按"空串"处理：`signature` / `codeBody` 在取不到时为
 * `null`，`enclosingContext` 缺失时 extract 已填 `'全局'`。
 *
 * `relatedConstants` / `callers` / `callees` / `fileHeaderComment` **刻意不拼**：
 * 规范第 1 步只列了上面四段，多拼会让术语选择偏离规范（"看起来对、其实多选"）。
 */
function glossaryMaterialOf(ctx: SymbolContext): string {
  return (ctx.signature ?? '') + (ctx.codeBody ?? '') + ctx.relPath + ctx.enclosingContext;
}

/** 高精度毫秒计时：失败日志里的 `latencyMs` 用（成功路径用网关回报的 `latencyMs`）。 */
function nowMs(): number {
  return performance.now();
}

/**
 * 去掉跨文件结果里与同文件结果**同一位置**的边。
 *
 * `mergeCallers` 的去重键是 `relPath + line + name` 三段，**name 也参与比较**。而两路
 * 证据的 `name` 口径不同：同文件扫描给限定名（`RSMainThread::Render`），跨文件扫描取
 * 函数 declarator 的末段（`Render`）。同一调用点于是会以两个名字出现两次——实测
 * `rs_main_thread.cpp:2618` 就是这样，prompt 里会写两遍同一处的调用方。
 *
 * 这里按 `relPath + line`（位置）去重，比 `mergeCallers` 更严；保留同文件那份（它
 * 带限定名，信息更多）。`mergeCallers` 本身不改：它是公共契约，测试与另一个注入方
 * 都按三段键断言，这个口径差异属于「接线层知道两边口径不同」的知识。
 */
function dropSameSiteAs(
  sameFile: CallEdge[] | null,
  crossFile: CallEdge[],
): CallEdge[] {
  if (sameFile === null) return crossFile;
  const sites = new Set(sameFile.map((edge) => `${edge.relPath ?? ''}:${edge.line ?? 0}`));
  return crossFile.filter((edge) => !sites.has(`${edge.relPath ?? ''}:${edge.line ?? 0}`));
}

/**
 * 跨文件调用方：查一次、合并进 `ctx`，并同步更新 `degraded.callers` 与 `notes`。
 *
 * 三条纪律（全部来自 `calls.ts` / `cross-file-lookup.ts` 的既有契约）：
 * 1. **`null` 不改变任何东西**：`mergeCallers(sameFile, null)` 与不传 `crossFile`
 *    逐字段等价，`degraded.callers` 仍是 `'deferred'`，`SAME_FILE_SCOPE_NOTE` 保留。
 * 2. **查成（含 `[]`）** 才切到 `PROJECT_SCOPE_NOTE` 与 `'ok'`，且必须**去掉**
 *    `SAME_FILE_SCOPE_NOTE`——查过之后再说「跨文件调用方未查」是假事实。
 * 3. **查找器自己抛错按「没查成」处理**：跨文件搜索是可选增强，它失败不该让整个
 *    L2/L3 请求失败（那会把「调用方一行缺失」升级成「这一层打不开」）。
 * 用户取消（`signal.aborted`）时不记日志也不改 `ctx`：那既不是成功也不是失败。
 *
 * `ctx` 是 `explainDeep` 刚抽出来的对象，这里原地改写它的三个字段；没有别的持有者
 * （`ExplainDeepDeps.extractSymbol` 的注入缝只返回它）。
 */
async function mergeCrossFileCallers(
  ctx: SymbolContext,
  factory: (self: SymbolContext) => CrossFileCallLookup,
  signal: AbortSignal | undefined,
): Promise<void> {
  let crossFile: Awaited<ReturnType<CrossFileCallLookup['findCallers']>>;
  try {
    crossFile = await factory(ctx).findCallers(ctx.name, {
      limit: MAX_CALL_EDGES,
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch {
    // 「查不成」不是「没有」：保持同文件结果与 `'deferred'`，不把异常写成否定事实。
    return;
  }
  if (signal?.aborted === true) return;

  if (crossFile !== null) crossFile = dropSameSiteAs(ctx.callers, crossFile);

  const merged = mergeCallers(ctx.callers, crossFile);
  if (!merged.queried) return;

  ctx.callers = merged.edges;
  const notes = (ctx.degraded?.notes ?? [])
    .filter((note) => note !== SAME_FILE_SCOPE_NOTE)
    .concat(merged.notes);
  // 跨文件查成后，`'ok'` 是 `mergeCallers` 的契约；`index` 沿用抽取时的值。
  ctx.degraded = {
    index: ctx.degraded?.index ?? 'ok',
    ...(ctx.degraded?.clangd !== undefined ? { clangd: ctx.degraded.clangd } : {}),
    callers: callersStatusOf(merged),
    notes,
  };
}


/** `explainDeep` 的选项（接线单已固定，不得增删字段）。 */
export interface ExplainDeepOptions {
  layer: 'L2' | 'L3';
  /** 只组装 prompt、不发请求 */
  dryRun?: boolean;
  signal?: AbortSignal;
}

/** 编排结果。`fields` 为 `parseLayerOutput` 按该层 schema 解出的字段。 */
export interface ExplainDeepResult {
  ctx: SymbolContext;
  prompt: PromptParts;
  /** `parseLayerOutput` 解出的字段（L2: what/why/trap/note；L3: upstream/itself/downstream） */
  fields: Record<string, string>;
  terms: string[];
  truncatedFields: string[];
  /** dryRun 时为 null */
  completion: CompletionResult | null;
}

/** `explainDeep` 的依赖。`extractSymbol` 与 `ExplainDeps.extractSymbol` 同口径（测试注入缝）。 */
export interface ExplainDeepDeps {
  syntax: SyntaxHandle;
  client: LlmClient;
  config: RuntimeConfig;
  logger: Logger;
  glossary: GlossaryEntry[];
  projectProfile?: ProjectProfile;
  /** 预留给将来 L2/L3 真正落库时算键；本文件目前不读（见文件头「刻意不做的一件事」）。 */
  versions: { glossary: number; projectCtx: number };
  /** 读者已经看过的 L0/L1；`buildDeepPrompt` 用它删模板里对应行 */
  prev: PrevLayers;
  /** 测试注入缝，与 `ExplainDeps.extractSymbol` 同口径 */
  extractSymbol?: typeof extractSymbol;
  /**
   * tags 索引；与 `ExplainDeps.tagIndex` 同一含义与同一理由（宿主能力，放 `deps`）。
   * 缺省时不传 `extract` 的 `index`，L2/L3 的 `callers` / `callees` 保持改造前的值。
   */
  tagIndex?: TagIndex;
  /**
   * 跨文件调用方查找器的**工厂**，可选。
   *
   * 为什么是工厂而不是 `CrossFileCallLookup` 本身：查找器需要知道「当前符号是哪一份
   * 定义、在哪个文件」，而 `findCallers(name)` 只拿得到名字。这里的形状
   * `(self: SymbolContext) => CrossFileCallLookup` 让接线层在**不 import core 内部
   * 实现细节**的前提下把 `ctx` 绑进去（生产用
   * `core/index/cross-file-callers.ts`，测试用一个返回固定边的假函数即可）。
   *
   * **缺省时行为逐字段不漂移**：不调用它，`callers` / `degraded.callers` / `notes`
   * 与改造前完全相同（`mergeCallers(sameFile, undefined)` 是恒等变换）。
   */
  crossFileCallers?: (self: SymbolContext) => CrossFileCallLookup;
}

/**
 * L2 / L3 的编排入口。
 *
 * 顺序照 `explain.ts`：1 抽取 → 2（无键步骤，跳过）→ 3 prompt 组装 →
 * 4 dryRun 提前返回 → 5 网关 + 解析 → 6 成功日志。
 * 网关错误**不吞**：记 `ok: false` 后原样上抛。
 */
export async function explainDeep(
  ref: SymbolRef,
  source: string,
  deps: ExplainDeepDeps,
  opts: ExplainDeepOptions,
): Promise<ExplainDeepResult> {
  // ── 1. 抽取符号 ────────────────────────────────────────────────────────
  const extract = deps.extractSymbol ?? extractSymbol;
  // 条件展开而不是 `index: { tagIndex: undefined }`：理由见 `explain.ts` 同一处注释
  // ——「没索引」必须在参数形状上就是"没有这个键"，缺省行为才逐字段不变。
  const ctx = extract(source, ref.relPath, ref.line, {
    detail: DEEP_DETAIL,
    syntax: deps.syntax,
    word: ref.word,
    ...(ref.documentUri !== undefined ? { character: ref.character } : {}),
    ...(deps.tagIndex !== undefined ? { index: { tagIndex: deps.tagIndex } } : {}),
  });

  if (ctx === null) {
    // 与 `explain.ts` 同一个错误类型与同一条消息（CLI 按「用户错误 → 退出码 1」处理）。
    throw new SymbolNotFoundError(ref.relPath, ref.line, ref.word);
  }

  // ── 1.5 跨文件调用方合并（可选）────────────────────────────────────────
  // `extractSymbol` 是同步的，只给同文件的边；跨文件查找是异步的，所以在这里 await
  // 一次再合并（`calls.ts` 文件头论证过：不要为此把握取改成 async）。
  // `crossFileCallers` 缺省时整段跳过，行为与改造前逐字段相同。
  if (deps.crossFileCallers !== undefined) {
    await mergeCrossFileCallers(ctx, deps.crossFileCallers, opts.signal);
  }

  // ── 2. 缓存键：本层不算（V17 未执行，见文件头）────────────────────────
  // 刻意没有这一步。将来 L2/L3 开始落库时，键公式要先按 V17 加「上游层版本」段，
  // 那是一个需要同步改 `cache/key.ts` 与它的公式测试的独立提交，不在本单。

  // ── 3. prompt 组装 ─────────────────────────────────────────────────────
  // 术语块按 `01` §3.3 真选，理由与行为变化见文件头 B。
  //
  // `seen` 传空集：本层不排除"本次会话已解释过"的术语。会话状态（`globalState`
  // 里 `termId@glossaryVersion` 那套，`01` §3.5）由宿主侧持有，`explainDeep` 的
  // 签名里没有它、`ExplainDeepDeps` 也没有会话入口。**这是已知的次优，不是遗漏**：
  // 代价是 L2/L3 可能重复注入读者刚看过的词，不会产生错误内容。接会话状态是另一张
  // 单子的事（要改 deps 形状，超出本单的所有权）。
  const glossaryBlock = buildGlossaryBlock(
    deps.glossary,
    opts.layer,
    glossaryMaterialOf(ctx),
    new Set<string>(),
  );
  const prompt = buildDeepPrompt(opts.layer, ctx, glossaryBlock, deps.prev, deps.projectProfile);

  // ── 4. dryRun：只回 prompt，不碰网关 ──────────────────────────────────
  if (opts.dryRun === true) {
    return {
      ctx,
      prompt,
      // 没调用网关就没有解析结果。用空容器而不是 `null`：字段类型是固定集合，
      // 让 UI 侧统一按「空即骨架」处理，少一个空值分支。
      fields: {},
      terms: [],
      truncatedFields: [],
      completion: null,
    };
  }

  // ── 5. 网关调用 + 解析（失败也要记日志，然后原样上抛）──────────────────
  const llmStart = nowMs();
  let completion: CompletionResult;
  let parsed: LayerOutput;
  try {
    completion = await deps.client.complete({
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      // 按层注入 max_tokens（01 §2.0）：不传 override，让 client 按 layerId 从
      // `config.layerMaxTokens` 取（L2=388 / L3=710），再被 maxOutputTokens 封顶。
      layerId: opts.layer,
      jsonMode: true,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    parsed = parseLayerOutput(completion.text, opts.layer);
  } catch (err) {
    const llmMs = nowMs() - llmStart;
    const isGateway = err instanceof GatewayError;
    // 显式失败记录：ok 必须为 false，并带上 errorKind 供 jq 聚合。
    deps.logger.error('llm.call', {
      source: 'hover',
      model: deps.config.model,
      promptVersionLayer: opts.layer,
      promptVersionValue: PROMPT_VERSIONS[opts.layer],
      file: ctx.relPath,
      symbol: ctx.name,
      line: ref.line,
      // 本层不算键（文件头「刻意不做的一件事」），如实记 null。
      cacheKey: null,
      latencyMs: Math.round(llmMs),
      ok: false,
      errorKind: isGateway ? err.kind : 'unknown',
      errorMessage: err instanceof Error ? err.message : String(err),
      retryable: isGateway ? err.retryable : false,
      ...(isGateway && err.status !== undefined ? { status: err.status } : {}),
      ...(isGateway && err.requestId !== undefined
        ? { gatewayRequestId: err.requestId }
        : {}),
    });
    // 不吞：网关错误的 `toUserMessage()`、重试判定都依赖原始 GatewayError。
    throw err;
  }

  // ── 6. 成功日志（05 §6.2 的固定字段集合）──────────────────────────────
  deps.logger.info('llm.call', {
    source: 'hover',
    model: deps.config.model,
    modelServed: completion.responseModel,
    promptVersionLayer: opts.layer,
    promptVersionValue: PROMPT_VERSIONS[opts.layer],
    file: ctx.relPath,
    symbol: ctx.name,
    line: ref.line,
    cacheKey: null,
    promptTokens: completion.usage.promptTokens,
    cachedTokens: completion.usage.cachedTokens,
    completionTokens: completion.usage.completionTokens,
    reasoningTokens: completion.usage.reasoningTokens,
    finishReason: completion.finishReason,
    latencyMs: completion.latencyMs,
    ok: true,
  });

  return {
    ctx,
    prompt,
    fields: parsed.fields,
    terms: parsed.terms,
    truncatedFields: parsed.truncatedFields,
    completion,
  };
}
