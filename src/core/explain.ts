/**
 * 编排层：把「符号抽取 → 缓存键 → prompt 组装 → 网关调用 → 结果解析 → 调用日志」
 * 串成一条线，供 CLI（`src/cli.ts`）与扩展共用。
 *
 * 接口依据：`docs/notes/m1-contracts.md` §6。本文件属于 `src/core/**`，
 * **禁止** import `vscode`（契约 §0.1），也不引任何 Node 专有 API。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 对契约 §6 的补充（契约原文的 `deps` 只有 `{ syntax, client, config, logger }`）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. `deps.glossary: GlossaryEntry[]`
 *    契约的 `explain` 签名里没有术语表入口，但第 4 步 `buildGlossaryBlock`
 *    必须要数据源。M1 无会话状态，调用方（CLI / 扩展）负责用
 *    `loadGlossary()` 读一次后传入；空数组等价于「本次无术语」。
 * 2. `deps.versions: { glossary: number; projectCtx: number }`
 *    `content_key` 的第 9/10 段需要 `glossary_version` 与 `project_ctx_version`，
 *    契约 §6 的签名同样没有这两个来源。由调用方显式传入（CLI 通常取
 *    `glossaryVersion(glossary)` 与 `PROJECT_CTX_VERSION`）。
 * 3. `deps.extractSymbol?`（**仅测试注入缝**）
 *    `extractSymbol` 在契约里是模块级 import，不是 `deps` 字段。为了在不启动
 *    tree-sitter 的前提下单测编排逻辑（假 `extractSymbol` 返回 null / 假
 *    `SymbolContext`），这里提供一个**可选**注入位；缺省时用真实实现，
 *    生产路径完全等价于契约签名。它不是第二份实现，只是把同一个函数作为依赖传入。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三处已知的口径偏差 / 简化（均为 M1 现实，非实现 bug）
 * ─────────────────────────────────────────────────────────────────────────
 * A. `body_hash` 用**截断后**的 `ctx.codeBody` 计算，与 `02` §2.4 的「完整归一化体」
 *    口径不一致——M1 的 `SymbolContext` 没有保存未截断的 body。后果：同一符号在
 *    `brief` / `full` 两个档位、或截断边界随代码长度变化时，key 会变。M1 无持久化
 *    缓存，可接受；M4 建索引时会用完整体重算 `body_hash`。
 * B. `ordinal` 恒为 `0`：`04` §2.2.3 的完整 `ordinal` 需要全文件符号表（同一
 *    `(file, qual_seg)` 内按 `start_line` 排序）。M1 走单文件解析，`findSymbolAt`
 *    直接定位到唯一符号，拿不到「同名第几个」的信息，故恒传 0。同名重载在 M1 的
 *    key 上会撞车——但 M1 不落缓存，撞车只影响「未来可复用」而非正确性。
 * C. `opts.model` 不在这里转发：`LlmClient.complete` 的 `CompleteOptions` 没有
 *    `model` 字段，模型由构造 `LlmClient` 时的 `RuntimeConfig.model` 决定。日志里
 *    记录的是 `deps.config.model`（真实上行的别名），不是 `opts.model`，以免日志说谎。
 *    `opts.noCache` 同样只做接收（M1 无缓存实现），不产生行为。
 */

import type { SymbolContext, SymbolRef } from './types.ts';
import type { DefinitionProbe } from './types.ts';
import { extractSymbol } from './parse/extract.ts';
import type { TagIndex } from './index/ctags.ts';
import type { SyntaxHandle } from './parse/treesitter.ts';
import { contentKey, langFromPath } from './cache/key.ts';
import { PROMPT_VERSIONS, projectCtxVersionWith } from './prompt/version.ts';
import { buildGlossaryBlock } from './prompt/glossary.ts';
import type { GlossaryEntry } from './prompt/glossary.ts';
import { buildExplainPrompt } from './prompt/explain.ts';
import type { ProjectProfile } from './prompt/project-profile.ts';
import type { PromptParts } from './prompt/explain.ts';
import type { CompletionResult, LlmClient } from './llm/client.ts';
import type { RuntimeConfig } from './config.ts';
import type { Logger } from './log.ts';
import { GatewayError } from './llm/errors.ts';
import { parseLayerOutput } from './llm/schema.ts';

/**
 * `explain` 的选项（契约 §6，一字不改）。
 *
 * `dryRun`：只返回 prompt，不发请求（`completion` / `layer` 为 null）。
 * `noCache`：M1 无缓存实现，仅透传（见文件头 C）。
 */
export interface ExplainOptions {
  layer: 'L0' | 'L1';
  detail: 'brief' | 'full';
  /** 只返回 prompt，不发请求 */
  dryRun: boolean;
  /** M1 无缓存实现，此参数仅透传 */
  noCache: boolean;
  maxTokensOverride?: number;
  model?: string;
  signal?: AbortSignal;
}

/** 编排结果（契约 §6）。 */
export interface ExplainResult {
  ctx: SymbolContext;
  prompt: PromptParts;
  /** dryRun 或无缓存记录时为 null */
  completion: CompletionResult | null;
  /** 解析后的内容；dryRun 时为 null。`fields` 按该层 schema，`terms` 为术语 id 列表 */
  layer: { fields: Record<string, string>; terms: string[] } | null;
  /** content_key（语言不支持或 body 取不到时为 null，见文件头 A 与函数内注释） */
  key: string | null;
  timings: { extractMs: number; promptMs: number; llmMs: number; totalMs: number };
}

/**
 * `explain` 的依赖。契约 §6 的四个字段 + 文件头补充的三个（其中 `extractSymbol`
 * 为可选测试注入缝，缺省用真实实现）。
 */
export interface ExplainDeps {
  syntax: SyntaxHandle;
  client: LlmClient;
  config: RuntimeConfig;
  logger: Logger;
  /** 补充 1：术语表数据源（M1 允许空表） */
  glossary: GlossaryEntry[];
  projectProfile?: ProjectProfile;
  explanationIdentity?: string;
  /** 补充 2：`content_key` 第 9/10 段的版本号来源 */
  versions: { glossary: number; projectCtx: number };
  /** 补充 3：测试注入缝；生产缺省即真实 `extractSymbol` */
  extractSymbol?: typeof extractSymbol;
  /**
   * 补充 4：tags 索引（`core/index/ctags.ts`）。
   *
   * **可选**，缺省时 `extract` 不拿索引，`callers` / `callees` 与 `degraded.callers`
   * 逐字段保持改造前的值（`ExtractIndexDeps` 的硬要求）。传入时，`extract` 才有
   * 「callers/callees 每条边带真实定义位置、跨文件限定名可解析」的能力。
   *
   * 注意：`degraded.callers` 仍然是 `'deferred'`——tags 只含定义、不含引用，这次
   * 接线补的是 callees 的定义位置与限定名解析，**没有**补「跨文件调用方」那一层
   * （`calls.ts` 文件头 1–3 条说明了为什么裸名 grep 不能当引用来源）。
   *
   * 为什么在 `deps` 而不是 `ExplainOptions` 里：它是**宿主能力**（工作区有没有一份
   * tags），不是这次调用的选择；`ExplainOptions` 是契约 §6 的固定字段，加字段会
   * 改掉 CLI 与扩展共同遵守的调用形状。放在 `deps` 里与 `syntax` 同一档。
   *
   * 谁来造：`src/vscode/adapters.ts` 从 `ExtensionState.tagIndex` 取；CLI 路径目前
   * **不传**（`src/cli.ts` 没有 tags 持有者，见交付说明）。
   */
  tagIndex?: TagIndex;
  /**
   * 补充 5：**已抽取的** `SymbolContext`（可选，按 `detail` 分别命中）。
   *
   * 为什么需要：悬停路径在持久缓存开启时有两次抽取——`wrapExplainWithPersist` 先构建
   * 画像（`createHoverProfileOf`，查持久缓存命中需要 `body`/`signature`），未命中再交给
   * `explain()` 抽取一遍。大文件（6MB 头文件）上单次 `extractSymbol` 约 600ms，两次就是
   * 一次白付的 parse。调用方（`persist-cache.ts` 的包装层）可以把画像那次的结果经这里
   * 传进来，`explain()` 直接复用、不再 parse。
   *
   * 每一项同时带 `tagIndexPath`：那是**抽取时所用索引**的身份（`TagIndex.tagsPath`，
   * 没有索引时为 `null`）。`explain()` 用它与本层 `deps.tagIndex` 比对，不一致就放弃
   * 复用——索引是否参与抽取会改变 `callers` / `callees` 两段 prompt，混用会让输出变化。
   *
   * **只接受与本次 `opts.detail` 相同档位的结果**：画像按层分别缓存 brief / full 两份，
   * 传错档位会让 prompt 的 `code_body` 用了另一档内容（L0 拿到完整体、或 L1 只拿到
   * 10 行），那是静默的错误输出。
   *
   * 缺省（不传）时行为与改造前**逐字节相同**：仍走 `deps.extractSymbol ?? extractSymbol`。
   */
  preExtracted?: Partial<Record<'brief' | 'full', PreExtractedContext>>;
  /**
   * 补充 6：一次**已校验**的定义探测（`core/types.ts` 的 `DefinitionProbe`）。
   *
   * 两个用途，都只在 L1 生效：
   * - `definition` 非空时，prompt 的「【材料】」在「签名」之后补两行「定义位置：path:line」
   *   与一行源码，让模型知道这个符号定义在哪个文件；
   * - `clangd` 状态原样写进 `ctx.degraded.clangd`（`'ok' | 'timeout' | 'unavailable'`），
   *   供诊断/后续消费者判断「这次调用关系是否来自 clangd」。**不改 `degraded.notes`**，
   *   因此 prompt 的数据完整性段不会因它变化。
   *
   * 为什么是可选且由宿主注入：定义查询是语言服务（clangd）的能力，core 不能 import
   * vscode；宿主侧在 150ms 内拿不到就传 `{ definition: null, clangd: 'timeout' }`，
   * 根本没装 clangd 就传 `'unavailable'`。缺省（不传）时 prompt 与改造前**逐字节
   * 相同**，`degraded` 也不会多出 `clangd` 键。
   *
   * 为什么不在 `ExplainOptions` 里：它是随符号而来的宿主事实，不是某次调用的选项。
   */
  definitionProbe?: DefinitionProbe;
  /**
   * 补充 7：本文件所属模块的一句话角色（`{{module_role}}` 的值）。
   *
   * 为什么是回调而不是让 `extract` 去查：模块归属来自**项目地图**（`core/project/`），
   * 而 `extractSymbol` 只认源码与索引，两者是不同的数据源。做成窄回调，core 不必知道
   * 「地图怎么建、存在哪」，宿主（`src/vscode/adapters.ts`）从已经建好的地图里取一次。
   *
   * 传了且返回非空时：写进 `ctx.moduleRole`，并且 `content_key` 的 `project_ctx_version`
   * 段改用 `projectCtxVersionWith(role)`——不这么做，地图就绪前后生成的同一符号内容会
   * 撞在同一个 key 上（详见 `prompt/version.ts`）。缺省 / 返回 `null` 时 `ctx.moduleRole`
   * 保持 `extract` 给的值（当前恒为 `null`），prompt 与 key 都与改造前**逐字节相同**。
   */
  moduleRoleFor?: (ref: SymbolRef) => string | null;
}

/**
 * 光标处/指定名字处找不到可解释的符号。
 *
 * 这不是网关错误（不重试、不是退出码 2 的情况），CLI 按「用户错误 → 退出码 1」处理。
 * 消息为中文，含 `文件:行` 与光标处单词，便于用户在终端直接定位。
 */
export class SymbolNotFoundError extends Error {
  constructor(relPath: string, line: number, word: string | null) {
    const wordPart =
      word === null || word === ''
        ? '光标处没有单词'
        : `光标处单词「${word}」`;
    super(
      `找不到可解释的符号：${relPath}:${line}，${wordPart}。` +
        '请把光标放在函数/方法/类等具名符号上，或用 --symbol 指定符号名。',
    );
    this.name = 'SymbolNotFoundError';
  }
}

/** `layer` → `02` §2.2 第 2 段的整数（M1 只用 L0 / L1）。 */
const LAYER_NUMBER: Readonly<Record<'L0' | 'L1', number>> = { L0: 0, L1: 1 };

/** `enclosing_context` 缺失时的占位值（`01` 的规定；`02` §2.2 的 `qual_name` 此时为 NULL）。 */
const GLOBAL_CONTEXT = '全局';

/**
 * 高精度毫秒计时。用 `performance.now()` 而不是 `Date.now()`：
 * 抽取 + 提示词组装常在亚毫秒级，整数毫秒会全部塌成 0，既没法验收也没法排障。
 */
function nowMs(): number {
  return performance.now();
}

/**
 * 计算 `content_key`（`02` §2.2 的十段公式，实现见 `cache/key.ts`）。
 *
 * 返回 null 的两种情形：
 * - `langFromPath` 判不出语言（如 `.py`）→ 该语言不在本产品支持面，不进缓存；
 * - `ctx.codeBody === null` → 没有体就算不出口径可信的 `body_hash`，按
 *   `02` R6 与契约 §6 的字段注释（「body 取不到时为 null」）返回 null。
 */
function computeContentKey(
  ctx: SymbolContext,
  layer: 'L0' | 'L1',
  versions: ExplainDeps['versions'],
  explanationIdentity?: string,
): string | null {
  const lang = langFromPath(ctx.relPath);
  if (lang === null) return null;
  if (ctx.codeBody === null) return null;

  // 02 §2.2：qual_name **含自身**，缺失时传 null 让 key.ts 内部回退成 '!'‖name。
  const qualName =
    ctx.enclosingContext === GLOBAL_CONTEXT
      ? null
      : `${ctx.enclosingContext}::${ctx.name}`;

  return contentKey({
    layer: LAYER_NUMBER[layer],
    promptVersion: PROMPT_VERSIONS[layer],
    lang,
    relPath: ctx.relPath,
    qualName,
    name: ctx.name,
    // 文件头 B：M1 单文件解析直接定位唯一符号，没有全文件符号表可编 ordinal，恒 0。
    ordinal: 0,
    // 文件头 A：M1 用截断后的 codeBody 算 body_hash（与 02 §2.4 完整体口径有偏差）。
    signature: ctx.signature ?? '',
    body: ctx.codeBody ?? '',
    glossaryVersion: versions.glossary,
    // 角色进 key：`{{module_role}}` 是 user 段的一部分，地图就绪前后同一符号的
    // 内容不同。没有角色时与 `versions.projectCtx` 完全相同（见 `projectCtxVersionWith`）。
    projectCtxVersion: projectCtxVersionWith(versions.projectCtx, ctx.moduleRole),
    explanationIdentity,
  });
}

/**
 * 一份可复用的预抽取结果：抽取产物 + 抽取时所用索引的身份。
 *
 * `tagIndexPath === null` 表示「抽取时没有索引」。`explain()` 用它和本次 `deps.tagIndex`
 * 的 `tagsPath` 比对——只有两者一致（同为 null，或指向同一文件）时复用才不改变输出。
 */
export interface PreExtractedContext {
  ctx: SymbolContext;
  tagIndexPath: string | null;
}

/**
 * 判断 `deps.preExtracted[detail]` 能否**直接复用**，而不改变本可抽出的结果。
 *
 * 复用只是省掉一次 parse，**不能**改变输出。因此校验调用方无法替你保证的两件事：
 *
 * 1. **符号身份一致**：预抽取结果的 `relPath` 必须与本次 `ref.relPath` 相同。画像层用
 *    同一个 `ref` 抽，理论上必然相同；但 `preExtracted` 是跨调用传递的结构，写错引用
 *    （例如并发悬停时串了另一份）的后果是把**别的符号**的解释渲染到当前卡片上——比多
 *    一次 parse 严重得多，所以这里用数据说话，不信调用方。
 * 2. **索引配置一致**：`tagIndex` 是否参与抽取，决定 `callers` / `callees` 两段 prompt。
 *    用 `tagsPath` 比对唯一可判定的身份；注入 `extractSymbol` 时无法知道它怎么用索引，
 *    保守放弃复用。
 *
 * 档次（`brief`/`full`）已由调用点按 `opts.detail` 查表保证，不在这里再判。
 */
function isReusableContext(
  pre: PreExtractedContext,
  ref: SymbolRef,
  deps: ExplainDeps,
): boolean {
  if (pre.ctx.relPath !== ref.relPath) return false;
  // 注入的抽取函数可能有自己的索引来源，无法用 tagsPath 比对 → 不复用。
  if (deps.extractSymbol !== undefined) return false;
  const wantPath = deps.tagIndex?.tagsPath ?? null;
  return pre.tagIndexPath === wantPath;
}

/**
 * 编排入口（契约 §6）。
 *
 * 顺序：抽取 → 缓存键 → prompt → （dryRun 提前返回）→ 网关调用 → 解析 → 记日志。
 * 网关错误**不吞**：记 `ok: false` 后原样上抛，由 CLI 统一转成退出码 2。
 */
export async function explain(
  ref: SymbolRef,
  source: string,
  deps: ExplainDeps,
  opts: ExplainOptions,
): Promise<ExplainResult> {
  const totalStart = nowMs();

  // ── 1. 抽取符号 ────────────────────────────────────────────────────────
  const extractStart = nowMs();
  const extract = deps.extractSymbol ?? extractSymbol;
  // `tagIndex` 缺省时**不带** `index` 键：`ExtractIndexDeps` 的硬要求是"两个字段都
  // 缺省时行为与改造前逐字段相同"（`callers`/`callees` = null、`degraded.callers` =
  // 'deferred'）。写成 `index: { tagIndex: undefined }` 虽然类型上也走缺省分支，
  // 但那种写法会让"有没有索引"依赖 `extract.ts` 内部的 `undefined` 判断，一旦那边
  // 改成 `opts.index !== undefined` 以外的心智模型就会静默改行为。这里用条件展开
  // 让"没索引 = 没有这个键"，与 `deps` 里没有该字段完全等价。
  //
  // 复用调用方预抽取的结果（`deps.preExtracted[detail]`）：只在这份结果确实是「用本次
  // 完全相同的参数抽出来的」时才用。`isReusableContext()` 做逐字段校验，不满足就照常
  // 再抽一次——宁可多一次 parse，也不能产出与被复用前不同的内容。
  const pre = deps.preExtracted?.[opts.detail];
  const ctx = pre !== undefined && isReusableContext(pre, ref, deps)
    ? pre.ctx
    : extract(source, ref.relPath, ref.line, {
        detail: opts.detail,
        syntax: deps.syntax,
        word: ref.word,
        ...(ref.documentUri !== undefined ? { character: ref.character } : {}),
        ...(deps.tagIndex !== undefined ? { index: { tagIndex: deps.tagIndex } } : {}),
      });
  const extractMs = nowMs() - extractStart;

  if (ctx === null) {
    throw new SymbolNotFoundError(ref.relPath, ref.line, ref.word);
  }

  // ── 1.5 定义探测结论回填（可选）────────────────────────────────────────
  // 只在宿主真的做了探测时生效；缺省时 `ctx.degraded` 与 prompt 都逐字节不变。
  //
  // `clangd` 状态写进已有的 `degraded` 记录，而**不新造一条**：`Degraded` 的契约是
  // 「非 null 时 notes 至少 1 条」，为放一个状态而伪造 record 会同时造出空 notes 的
  // 假降级。`extract` 的 C++ 路径恒给非 null 的 `degraded`，所以生产路径能写进去；
  // ArkTS / 测试里 `degraded === null` 时直接跳过（那里本来也不查 clangd）。
  const probe = deps.definitionProbe;
  if (probe !== undefined && ctx.degraded !== null) {
    ctx.degraded = { ...ctx.degraded, clangd: probe.clangd };
  }
  const definition = probe?.definition ?? undefined;

  // ── 1.6 模块角色回填（可选）─────────────────────────────────────────────
  // 只在宿主传了回调、且返回非空时生效；缺省时 `ctx.moduleRole` 与 prompt 都逐字节
  // 不变。角色同时进 `content_key`（见 `computeContentKey`），理由在
  // `ExplainDeps.moduleRoleFor` 与 `projectCtxVersionWith` 的注释里。
  const roleFor = deps.moduleRoleFor;
  if (roleFor !== undefined) {
    const role = roleFor(ref);
    if (role !== null && role !== '') ctx.moduleRole = role;
  }

  // ── 2. 缓存键 ──────────────────────────────────────────────────────────
  const key = computeContentKey(ctx, opts.layer, deps.versions, deps.explanationIdentity);

  // ── 3. prompt 组装 ─────────────────────────────────────────────────────
  const promptStart = nowMs();
  // 术语选择材料：签名 + 体 + 路径 + 外层上下文（决定哪些术语与当前符号相关）。
  const material =
    (ctx.signature ?? '') + (ctx.codeBody ?? '') + ctx.relPath + ctx.enclosingContext;
  // M1 无会话状态，seen 恒为空集；术语选择因此是确定性函数（见 01-review P1-2 的修法）。
  const glossaryBlock = buildGlossaryBlock(
    deps.glossary,
    opts.layer,
    material,
    new Set<string>(),
  );
  const prompt = buildExplainPrompt(opts.layer, ctx, glossaryBlock, deps.projectProfile, definition);
  const promptMs = nowMs() - promptStart;

  // ── 4. dryRun：只回 prompt，不碰网关 ──────────────────────────────────
  if (opts.dryRun) {
    return {
      ctx,
      prompt,
      completion: null,
      layer: null,
      key,
      timings: { extractMs, promptMs, llmMs: 0, totalMs: nowMs() - totalStart },
    };
  }

  // ── 5. 网关调用 + 解析（失败也要记日志，然后原样上抛）──────────────────
  const llmStart = nowMs();
  let completion: CompletionResult;
  let parsed: { fields: Record<string, string>; terms: string[] };
  try {
    completion = await deps.client.complete({
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      // 按层注入 max_tokens（01 §2.0）：layerId 决定该层上限，override 优先级最高。
      layerId: opts.layer,
      jsonMode: true,
      maxTokens: opts.maxTokensOverride,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    const output = parseLayerOutput(completion.text, opts.layer);
    parsed = { fields: output.fields, terms: output.terms };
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
      cacheKey: key,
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
    // 不吞：CLI 需要 GatewayError 来打印 toUserMessage() 与退出码 2。
    throw err;
  }
  const llmMs = nowMs() - llmStart;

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
    cacheKey: key,
    promptTokens: completion.usage.promptTokens,
    cachedTokens: completion.usage.cachedTokens,
    completionTokens: completion.usage.completionTokens,
    reasoningTokens: completion.usage.reasoningTokens,
    finishReason: completion.finishReason,
    latencyMs: completion.latencyMs,
    // 网关自报的上游（模型）耗时。与 latencyMs 的差值就是网络+排队。
    // null = 网关没给这个头，不要当成 0。
    upstreamMs: completion.upstreamMs,
    ok: true,
  });

  return {
    ctx,
    prompt,
    completion,
    layer: parsed,
    key,
    timings: {
      extractMs,
      promptMs,
      llmMs,
      totalMs: nowMs() - totalStart,
    },
  };
}
