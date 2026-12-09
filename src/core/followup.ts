/**
 * 追问（L4）的执行器：组装 prompt → 调网关 → 解析 → 清洗 → 截断。
 *
 * 本文件补齐 `prompt/followup.ts` 只做到「拼 prompt」留下的后半段：那份文件
 * 243 行、三条不变量都有测试钉住，但没有任何网关调用；扩展侧的
 * `requestFollowup` 在 M4 之前返回一句硬编码文案。本模块把「一次追问」串成
 * 可单测的纯 core 流程，`src/extension.ts` 只需要把 `runFollowup` 的结果翻成
 * 面板需要的字符串。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 结构（与 `explain.ts` / `explain-deep.ts` 同一条线）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **取消前置检查**：`signal.aborted` 为真时直接返回 `failed`，**不碰网关**。
 *    这里必须比「把 signal 透传给 fetch」更早：用户点「停止」之后请求可能还没
 *    发出去，`fetch` 根本没机会看到这个 signal，只有在这里拦才能保证一次都不发。
 * 2. **跑题判定**：复用 `prompt/followup.ts` 的 `looksOffTopic`。判定为跑题时
 *    不请求网关，直接给一句把用户引回当前符号的中文话术（见 `offTopicAnswer`）。
 * 3. **prompt 组装**：复用 `buildFollowupPrompt`，本文件**不重写**任何模板。
 *    `system` 段是 P0 + 项目简报（与 `explain.ts` 的 `buildSystem()` 逐字相同），
 *    由本文件从 `explain.ts` 已导出的两段逐字常量拼出；符号上下文、历史、本轮
 *    问题全部进 `user` 段（`03` §4.4：符号每变一次，system 就不能变）。
 * 4. **网关调用**：`layerId: 'L4'` 让客户端按层注入 `max_tokens = 365`
 *    （`01` §2.0 第 156 行：`ceil(300 × 1.15) + 20`），`jsonMode: true` 对应
 *    L4 模板结尾的「只输出 JSON」。`thinking: {"type":"disabled"}` 在
 *    `llm/client.ts` 的 `completeOnce` 里固定写入——本模块只负责把请求交给它，
 *    **不要**在这里再拼一份请求体（那会绕过客户端的重试、超时与截断处理）。
 * 5. **解析**：`parseLayerOutput(text, 'L4')` 是 `01` §5.1 字段上限的唯一实现。
 *    它已经会把超过 300 的 `answer` 截断并记进 `truncatedFields`；本模块据此
 *    再补一句中文省略提示（见 `clampAnswer`），面板拿到的永远是「有界且说明
 *    了为什么短」的文本。
 * 6. **清洗**：`sanitizeModelText` 与 hover 卡片同一口径（`render.ts` §4）。
 *    强度判断见本文件末尾「清洗强度」一节与 `src/vscode/panel.ts` 的渲染方式。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 失败一律转成 `failed`，绝不向调用方抛异常
 * ─────────────────────────────────────────────────────────────────────────
 * 面板的 `PanelController.ask` 用 `try/catch` 接住异常并走 `onRequestFailure`，
 * 那条路径的文案面向 `LayerState`，与追问的「一行回答」语义不同。本模块选择
 * 在 core 层就把所有错误翻成中文 `failed`（`explain-deep.ts` 对 CLI 选择的是
 * 「不吞、原样上抛」，因为 CLI 需要 `GatewayError.toUserMessage()` 和退出码 2；
 * 面板不需要退出码，只需要一句话）。两条路径的差异是**调用方需要什么**决定
 * 的，不是同一个错误的两种说法。
 *
 * 门槛只有一条：`failed.message` 必须是能直接显示的中文，**不得含堆栈或原始
 * 英文异常消息**。`GatewayError` 用它的 `toUserMessage()`；其余异常给固定文案，
 * 不把 `err.message` 透出去（`ECONNRESET`、`at /path/file.ts:12` 这类内容对
 * 刚入职的读者是噪音，也不是他可以采取行动的信息）。
 *
 * 不 import vscode（`src/core/**` 的硬约束，架构守卫 `architecture.test.ts`
 * 逐文件扫描）。不读文件、不读时钟以外的全局状态。
 */

import type { SymbolKind } from './types.ts';
import type { RuntimeConfig } from './config.ts';
import type { CompleteOptions, CompletionResult } from './llm/client.ts';
import { GatewayError } from './llm/errors.ts';
import { parseLayerOutput } from './llm/schema.ts';
import type { Logger, LogLevel } from './log.ts';
import { buildExplainSystem } from './prompt/project-profile.ts';
import {
  FOLLOWUP_ANSWER_CHAR_LIMIT,
  buildFollowupPrompt,
  looksOffTopic,
} from './prompt/followup.ts';
import type { FollowupSymbolBlock, FollowupTrailStep, FollowupTurn } from './prompt/followup.ts';
import { sanitizeModelText } from './render.ts';
import { cleanSessionAnswer, requestSessionAnswer } from './followup-session.ts';
import { runAgentLoop } from './agent/loop.ts';
import type { AgentTooling } from './agent/types.ts';

/**
 * 再导出回答字数上限：接线方与测试只需要认识执行器一个模块，不必再记住
 * 「这个数固定在 `prompt/followup.ts`」。**数值的唯一来源仍是 prompt 层**
 * （`01` §2.0），这里只是转发，不重定义。
 */
export { FOLLOWUP_ANSWER_CHAR_LIMIT };

/* ------------------------------------------------------------------ */
/* 一、对外类型                                                         */
/* ------------------------------------------------------------------ */

/**
 * 追问需要的符号信息。
 *
 * 字段来源与 `SymbolContext`（`core/types.ts`）一一对应；面板侧如果只有
 * `PanelSymbol`（`panel-model.ts`），它还缺 `signature` / `codeBody` /
 * `languageId` / `l0` / `l1Titles`，需要先用 `extractSymbol` 补一次——
 * 这一步和 L2/L3 的 `createDeepLayerRequester` 完全同构，接线成本很低。
 *
 * `symbolId` 可省略：缺省按 `adapters.ts` 同一口径 `relPath|name` 派生。
 * 它只用于 prompt 里的「符号 ID」行与日志，不参与任何缓存键（L4 不缓存，
 * `01` §1.2 第 130 行）。
 */
export interface FollowupSymbolInput {
  /** 符号显示名（`SymbolContext.name`）。 */
  name: string;
  /** 13 个 04 标签之一（`SymbolContext.kind`），只用于日志与话术。 */
  kind: SymbolKind;
  /** 相对工作区根的路径（`02` §2.1）。 */
  relPath: string;
  /** 符号起始行号，1-based。 */
  line: number;
  /** VS Code 的 `document.languageId`，用于 prompt 的「当前语言机制」提示。 */
  languageId: string;
  /** 声明签名；取不到为 `null`（prompt 里填「（无签名）」）。 */
  signature: string | null;
  /** 已按 `04` §4.3 四档截断的函数体；取不到为 `null`。 */
  codeBody: string | null;
  /** L0 一句话；未生成为 `null`。 */
  l0: string | null;
  /** L1 段标题（只要标题）；没有为 `[]`。 */
  l1Titles: readonly string[];
  /** 符号起始列号，0-based；缺省按 0（与 `panelSymbolOfRef` 的身份公式一致）。 */
  character?: number;
  /** 这一轮是怎么来到当前符号的（中文说法，由调用方翻好）。 */
  from?: string;
  /** 符号唯一标识；省略时按 `relPath|name` 派生。 */
  symbolId?: string;
}

/** `runFollowup` 的输入。 */
export interface FollowupInput {
  symbol: FollowupSymbolInput;
  /** 用户本轮问题原话（不再截断：面板输入框已经限制长度）。 */
  question: string;
  /**
   * 历史轮次，**调用方负责只传最近 2 轮**；`buildFollowupPrompt` 会再截一次
   * 作为兜底（`03` §4.4）。
   */
  history: readonly FollowupTurn[];
  /** 用户点「停止」或面板超时都会 abort 这个 signal。 */
  signal?: AbortSignal;
  /**
   * 阅读路径上、**当前符号之前**看过的位置（从早到晚）。
   *
   * 缺省即「没有路径」：prompt 与加入这一项之前逐字节相同（`prompt/followup.ts` 的
   * `renderTrailBlock` 在空数组时不打印任何段标题）。
   */
  trail?: readonly FollowupTrailStep[];
  /**
   * 可选的「主动查资料」配置（agent 循环）。**缺省即改造前的单轮追问**：一次请求、
   * 一次解析，行为逐字节不变。
   *
   * 传入时，前面的取消 / 空问题 / 跑题三道早退照旧（它们不花网关调用），通过之后
   * 改走 `runAgentLoop`：模型每轮可以请求一个工具，扩展执行后回填，直到给出答案。
   * 工具清单与执行器来自 `src/vscode/agent-tools.ts`，`core` 只认形状。
   */
  agent?: AgentTooling;
}

/**
 * 追问结果。
 *
 * 三种终态互斥，调用方按 `kind` 分派即可；没有任何会抛异常的路径。
 * `off-topic` 与 `ok` 都带 `answer`，面板可以**一视同仁**地 `appendTurn`——
 * 后者是模型回答，前者是一句把用户引回当前符号的话术。`failed` 不带 `answer`：
 * 面板若把失败也写成一轮对话，历史里就会出现「AI：追问失败…」这种废物条目。
 */
export type FollowupResult =
  | { kind: 'ok'; answer: string }
  | { kind: 'off-topic'; answer: string }
  | { kind: 'failed'; message: string };

/**
 * 网关调用函数（注入缝）。
 *
 * 生产路径传 `(options) => client.complete(options)`；单测传一个记录入参的
 * 假桩。形状与 `LlmClient.complete` 的签名一致，接线不需要适配层。
 *
 * 为什么注入「函数」而不是整个 `LlmClient`：`LlmClient` 是带私有字段的 class，
 * 单测只能 `as unknown as LlmClient` 强转（`explain-deep.test.ts` 的唯一强转处）。
 * 追问的执行逻辑只关心「发出去什么、拿回来什么」，函数注入让测试零强转，
 * 也让生产侧可以换实现（例如以后加一个带计数的包装）而不动本模块。
 */
export type FollowupComplete = (options: CompleteOptions) => Promise<CompletionResult>;

/** `runFollowup` 的依赖。 */
export interface FollowupDeps {
  /** 网关调用；生产接 `LlmClient.complete`。 */
  complete: FollowupComplete;
  /** 结构化日志；调用失败不影响追问本身（见 `log()`）。 */
  logger: Logger;
  /** 只用于日志里的模型名（与 `explain.ts` 的 `deps.config` 同口径）。 */
  config: RuntimeConfig;
  /**
   * system 段覆盖（测试与将来的术语注入用）。
   *
   * 缺省是 P0 + 项目简报，与 `explain.ts` 的 `buildSystem()` 逐字相同。
   * **不要**把符号信息塞进这里：`03` §4.4 的硬要求是 system 只承载稳定前缀，
   * 符号变了 system 也变，前缀缓存就永远不命中。
   */
  systemPrefix?: string;
}

/* ------------------------------------------------------------------ */
/* 二、常量                                                             */
/* ------------------------------------------------------------------ */

/**
 * system 段：P0 + 空行 + 项目简报。
 *
 * 不能 import `explain.ts` 的 `buildSystem()`（未导出）。`deep.ts` 已经在做
 * 同一件事，这里用同样的两个已导出逐字常量按同样方式拼，结果与 L0–L3 的
 * system 逐字相等——前缀缓存才有机会跨层命中（`01` §2.0 实测 ≥128 token）。
 *
 * 术语块**不注入 L4**：`prompt/glossary.ts` 的 `GlossaryLayer` 明确不含 L4
 * （该文件头「L4 的 5 条不在此表内，追问路径不调本函数」），而
 * `buildFollowupPrompt` 的输入里也没有术语位。这里不自造第三条路：L4 的术语
 * 参考是文档 `01` §2.5 的理想形态，当前实现面没有对应入口，留待 prompt 层
 * 扩展，不在执行器里绕开它自己的签名。
 */
const DEFAULT_SYSTEM_PREFIX = buildExplainSystem();

/**
 * 追问 prompt 的版本号。
 *
 * `PROMPT_VERSIONS`（`prompt/version.ts`）当前只覆盖 L0–L3（类型是
 * `Record<'L0'|'L1'|'L2'|'L3', number>`），没有 L4 的槽位；而
 * `buildFollowupPrompt` 的输入需要一个数字写进 `meta.promptVersion`。
 * 在 `version.ts` 补 L4 之前，这里先用模块内常量顶上，命名与注释都指向
 * 那个「唯一来源」——一旦 `PROMPT_VERSIONS` 增加 L4，本常量应直接删掉、
 * 改读 `PROMPT_VERSIONS.L4`。L4 不落缓存，版本号目前只进日志，不影响命中。
 */
export const FOLLOWUP_PROMPT_VERSION = 1;

/**
 * 超长回答被截断后的中文省略提示。
 *
 * 为什么不能只补一个 `…`：`parseLayerOutput` 已按字段上限截断并补 `…`
 * （`schema.ts` 的 `truncateField`），但读者看到省略号不知道是「模型没写完」
 * 还是「我们截掉了」。一句明确的「已截断」让他知道可以追问更细的部分，
 * 而不是以为回答本来就这么短。导出它是为了让测试与接线方引用同一份文案。
 */
export const FOLLOWUP_TRUNCATION_NOTE = '（回答过长，已截断）';

/**
 * 追问回答文本的清洗白名单：**空集**。
 *
 * hover 卡片需要 `hoverAi.*` 命令（`render.ts` 的 `ALLOWED_COMMANDS`，条数以那里为唯一来源），
 * 因为卡片本身要提供「深入 / 关系 / 提问」入口。追问回答是一段纯说明，它
 * **不该**携带任何可点击命令：模型不该知道这些命令名，读者也不需要从一句
 * 回答里点开面板的另一个功能。传空集意味着 `sanitizeModelText` 会把所有
 * `command:` / `http(s):` 链接退化成方括号里的文字（规则见 `render.ts` §4 表），
 * 这正是我们要的「同一口径、更严格的白名单」。
 */
const NO_ALLOWED_COMMANDS: readonly string[] = Object.freeze([]);

/** 网关/解析失败时给用户的固定中文兜底（不透出原始异常消息，见文件头）。 */
const GENERIC_FAILURE_MESSAGE = '追问失败：模型服务返回了异常结果，请稍后重试。';

/** 用户取消时的中文文案（与 `GatewayError('cancelled').toUserMessage()` 语义一致，但更短）。 */
const CANCELLED_MESSAGE = '已取消追问。';

/** 空问题的中文说明。 */
const EMPTY_QUESTION_MESSAGE = '追问失败：问题为空，未发起请求。';

/* ------------------------------------------------------------------ */
/* 三、内部小工具                                                       */
/* ------------------------------------------------------------------ */

/** 高精度毫秒计时，沿用 `explain.ts` / `explain-deep.ts` 的口径。 */
function nowMs(): number {
  return performance.now();
}

/**
 * 记一条日志，**吞掉日志自身的异常**。
 *
 * 本模块的契约是「不向调用方抛异常」；日志实现（`createLogger`）已经自己
 * catch 了落盘失败，但 `deps.logger` 是注入的，测试或第三方实现可能抛。
 * 日志失败不该让一次已经成功的追问变成失败，所以这里兜住。
 */
function log(
  deps: FollowupDeps,
  level: LogLevel,
  event: string,
  fields: Record<string, unknown>,
): void {
  try {
    deps.logger[level](event, fields);
  } catch {
    // 日志是旁路：失败即忽略，见函数注释。
  }
}

/** 输入符号 → prompt 模块的上下文块（只做字段搬运，不改语义）。 */
function toSymbolBlock(symbol: FollowupSymbolInput): FollowupSymbolBlock {
  return {
    symbolId: symbol.symbolId ?? `${symbol.relPath}|${symbol.name}`,
    // 锚点身份：名字与坐标单独给一份，模型才有可核对的「谁是这里」，
    // 而不是只能整体比对 `symbolId` 那个 JSON 串（见 `prompt/followup.ts`）。
    name: symbol.name,
    relPath: symbol.relPath,
    line: symbol.line,
    ...(symbol.character !== undefined ? { character: symbol.character } : {}),
    ...(symbol.from !== undefined ? { from: symbol.from } : {}),
    signature: symbol.signature,
    codeBody: symbol.codeBody,
    l0: symbol.l0,
    l1Titles: symbol.l1Titles,
    languageId: symbol.languageId,
  };
}

/**
 * 跑题时给用户的话术：不拒答用户本人，只说明「这一问没让模型答」，并给出
 * 三个贴着当前符号的示例问题。
 *
 * 为什么用「引导」而不是「拒绝」：`looksOffTopic` 是启发式（无标识符、不含
 * 符号名的词、≤4 个汉字，三条同时满足才判跑题，见 `prompt/followup.ts`），
 * 误判是可能的。话术里带上符号名与示例，用户一眼就能看出是不是误伤，然后
 * 把问题重述成与符号相关的形式。**不消耗一次网关调用**是这条路径的全部收益。
 */
function offTopicAnswer(symbol: FollowupSymbolInput): string {
  return (
    `这个问题看起来和当前符号「${symbol.name}」没有直接关系，所以没有让模型作答。` +
    '可以把问题落回这个符号上，例如「它是做什么的」「它为什么这么写」或「谁调用它」。'
  );
}

/**
 * 把回答压到 `FOLLOWUP_ANSWER_CHAR_LIMIT` 以内，超了补中文省略提示。
 *
 * 算法本身已搬进 `followup-session.ts` 的 `cleanSessionAnswer`（两条追问路径共用
 * 「清洗 + 按码点截断 + 提示计入上限」这一段）；本函数只保留原签名与原来的参数，
 * 让调用方与测试引用的常量不变。三个细节（按码点切 / 提示计入上限 / 强制截断）
 * 的完整说明见 session 文件里 `cleanSessionAnswer` 的注释。
 */
function clampAnswer(text: string, forceTruncate: boolean): string {
  return cleanSessionAnswer(text, {
    allowedCommands: NO_ALLOWED_COMMANDS,
    charLimit: FOLLOWUP_ANSWER_CHAR_LIMIT,
    truncationNote: FOLLOWUP_TRUNCATION_NOTE,
    forceTruncate,
  });
}

/**
 * 把任意异常翻成可直接显示的中文。
 *
 * - `GatewayError`：用它自己的 `toUserMessage()`（`llm/errors.ts` 已保证是中文）；
 *   其中 `cancelled` 优先看调用方 signal 是否已 abort，两者都表示「用户不要了」；
 * - 其它（裸 `Error`、字符串、`undefined`）：给固定中文。**绝不**拼接
 *   `err.message`，理由见文件头「失败一律转成 failed」一节。
 */
function failureMessage(err: unknown, signal: AbortSignal | undefined): string {
  if (signal?.aborted === true) return CANCELLED_MESSAGE;
  if (err instanceof GatewayError) {
    if (err.kind === 'cancelled') return CANCELLED_MESSAGE;
    // `bad-json` 的 toUserMessage 会带出模型输出的前 120 字；那是模型文本，
    // 不是堆栈，也不会含令牌（`parseLayerOutput` 只截原文），可以接受。
    return err.toUserMessage();
  }
  return GENERIC_FAILURE_MESSAGE;
}

/** 一次网关/解析失败的结构化日志，字段集合与 `explain.ts` 的 `llm.call` 对齐。 */
function logCallFailure(
  deps: FollowupDeps,
  input: FollowupInput,
  err: unknown,
  latencyMs: number,
): void {
  const isGateway = err instanceof GatewayError;
  log(deps, 'error', 'llm.call', {
    // `source` 沿用 `explain.ts` / `explain-deep.ts` 的 `'hover'`（交互式用户
    // 触发）；`05` §6.2 没有为面板定义单独来源，不自造新值。
    source: 'hover',
    model: deps.config.model,
    promptVersionLayer: 'L4',
    promptVersionValue: FOLLOWUP_PROMPT_VERSION,
    file: input.symbol.relPath,
    symbol: input.symbol.name,
    line: input.symbol.line,
    // L4 不落缓存（`01` §1.2 第 130 行），如实记 null。
    cacheKey: null,
    latencyMs: Math.round(latencyMs),
    ok: false,
    errorKind: isGateway ? err.kind : 'unknown',
    // 失败日志记原始消息供排障（日志文件不是用户界面）；用户看到的 `failed.message`
    // 才是清洗过的中文。两者用途不同，不要合并。
    errorMessage: err instanceof Error ? err.message : String(err),
    retryable: isGateway ? err.retryable : false,
    ...(isGateway && err.status !== undefined ? { status: err.status } : {}),
    ...(isGateway && err.requestId !== undefined ? { gatewayRequestId: err.requestId } : {}),
  });
}

/* ------------------------------------------------------------------ */
/* 四、执行入口                                                         */
/* ------------------------------------------------------------------ */

/**
 * 执行一次追问。**永不抛异常**：所有失败都变成 `{ kind: 'failed' }`。
 *
 * 顺序与文件头第 1–6 步一一对应；任何一步异常都会被最外层的 `catch` 兜住
 * （包括注入的 `complete` 抛出的非 `GatewayError`）。
 *
 * 取消语义：`signal` 既在这里做前置检查，也原样放进 `CompleteOptions.signal`。
 * 后者才是「断连」——`LlmClient.completeOnce` 会把它与超时 signal 合并后传给
 * `fetch`（`llm/client.ts` 的 `AbortSignal.any`），用户点「停止」时连接真的断，
 * 不只是让面板不再等。
 */
export async function runFollowup(
  input: FollowupInput,
  deps: FollowupDeps,
): Promise<FollowupResult> {
  const { symbol, signal } = input;
  const question = input.question.trim();

  try {
    // ── 1. 取消前置检查：abort 在发请求之前 ────────────────────────────
    if (signal?.aborted === true) {
      log(deps, 'info', 'followup.aborted', {
        symbolId: toSymbolBlock(symbol).symbolId,
        phase: 'before-call',
      });
      return { kind: 'failed', message: CANCELLED_MESSAGE };
    }

    // 空问题：面板的 `parseInboundMessage` 已经过滤，但 core 可能被 CLI/测试
    // 直接调用，单独给一条明确原因比落到「跑题」话术更准确。
    if (question === '') {
      return { kind: 'failed', message: EMPTY_QUESTION_MESSAGE };
    }

    const symbolBlock = toSymbolBlock(symbol);

    // ── 2. 跑题：不花一次网关调用，给一句引回符号的话术 ─────────────────
    if (looksOffTopic(question, symbolBlock)) {
      log(deps, 'info', 'followup.offTopic', {
        symbolId: symbolBlock.symbolId,
        symbol: symbol.name,
        questionChars: Array.from(question).length,
      });
      return { kind: 'off-topic', answer: offTopicAnswer(symbol) };
    }

    // ── 3. prompt 组装（模板全部来自 prompt/followup.ts，不重写）─────────
    const prompt = buildFollowupPrompt({
      systemPrefix: deps.systemPrefix ?? DEFAULT_SYSTEM_PREFIX,
      symbol: symbolBlock,
      history: input.history,
      question,
      ...(input.trail !== undefined && input.trail.length > 0 ? { trail: input.trail } : {}),
      promptVersion: FOLLOWUP_PROMPT_VERSION,
    });

    // ── 4. 网关调用 ───────────────────────────────────────────────────
    //
    // 有 `agent` 时通过 session 的钩子改走循环：每轮模型可以要一个工具，扩展执行
    // 后回填。钩子返回结果就接管本次追问；返回 `undefined` 时 session 照常发单轮
    // 请求（本路径恒返回结果，所以那条路只在没传 `agent` 时走到）。循环自带取消 /
    // 网关错误 / 坏格式的收口（见 `agent/loop.ts` 文件头）。
    const agentHook = input.agent === undefined ? undefined : async (
      { system, user, signal: hookedSignal }: { system: string; user: string; signal: AbortSignal },
    ) => {
      const agentResult = await runAgentLoop(
        { system, user, signal: hookedSignal },
        {
          complete: async (options) => {
            hookedSignal.throwIfAborted();
            const check = input.agent?.assertCurrent;
            check?.();
            const response = await deps.complete(check ? { ...options, assertMaySend: check } : options);
            hookedSignal.throwIfAborted(); check?.();
            return response;
          },
          execute: input.agent!.execute,
          tools: input.agent!.tools,
          logger: deps.logger,
          modelName: deps.config.model,
          layerId: 'L4',
          // 每轮都是一次真实网关调用，记账由接线方按次记（不能只在入口记一笔）。
          ...(input.agent!.beforeCall !== undefined ? { beforeCall: input.agent!.beforeCall } : {}),
          ...(input.agent!.maxRounds !== undefined ? { maxRounds: input.agent!.maxRounds } : {}),
          ...(input.agent!.maxToolChars !== undefined ? { maxToolChars: input.agent!.maxToolChars } : {}),
        },
      );
      log(deps, 'info', 'followup.agent', {
        symbolId: symbolBlock.symbolId,
        kind: agentResult.kind,
        ...(agentResult.kind === 'ok' ? { toolCalls: agentResult.toolCalls } : {}),
      });
      return agentResult;
    };

    const llmStart = nowMs();
    const outcome = await requestSessionAnswer({
      system: prompt.system,
      user: prompt.user,
      // 按层注入 max_tokens（`01` §2.0）：L4 = 365，再被 config.maxOutputTokens 封顶。
      layerId: 'L4',
      jsonMode: true,
      // `exactOptionalPropertyTypes` 开着，按 `explain.ts` 的写法条件展开，
      // 保证「没 signal」时对象里没有这个键。
      ...(signal !== undefined ? { signal } : {}),
    }, {
      complete: deps.complete,
      ...(agentHook !== undefined ? { agent: agentHook } : {}),
    });
    if (outcome.kind === 'failed') {
      // 失败归一（中文文案）与原始错误都在 session 里；日志仍记原始错误，用户只看到中文。
      logCallFailure(deps, input, outcome.failure.error, nowMs() - llmStart);
      return { kind: 'failed', message: outcome.failure.message };
    }
    if (outcome.kind === 'agent') {
      // 钩子接管时已产出最终回答；与普通成功路径同样走清洗 + 截断，保持输出口径一致。
      return { kind: 'ok', answer: clampAnswer(outcome.answer, false) };
    }
    const completion = outcome.completion;

    // ── 5. 解析（`01` §5.1 的 L4 字段：只有一个非空 `answer`）───────────
    let parsed: ReturnType<typeof parseLayerOutput>;
    try {
      parsed = parseLayerOutput(completion.text, 'L4');
    } catch (err) {
      logCallFailure(deps, input, err, nowMs() - llmStart);
      return { kind: 'failed', message: failureMessage(err, signal) };
    }

    // ── 6. 清洗 + 截断 ────────────────────────────────────────────────
    const rawAnswer = parsed.fields['answer'] ?? '';
    // 清洗强度：`sanitizeModelText` 与 hover 同一函数、不同白名单（空集）。
    // 面板侧 `media/panel.js` 用 `textContent` / `createTextNode` 渲染回答
    // （`appendChild(el('div', 'panel-answer', 'AI：' + turn.answer))`），
    // HTML 与 Markdown 都不会被解释，所以 XSS 的边界在 webview 的 `textContent`，
    // 不在本函数。这里仍然清洗，原因是：① 回答会原样进「复制整份讲解」的纯文本
    // （`panel.ts` 的 `buildCopyText`），② `command:` 这类串出现在一段回答里
    // 是纯噪音，③ 面板将来若改成 Markdown 渲染，这层是唯一已经存在的闸门。
    const cleaned = sanitizeModelText(rawAnswer, NO_ALLOWED_COMMANDS);
    const answer = clampAnswer(cleaned, parsed.truncatedFields.includes('answer'));

    // ── 7. 成功日志（与 explain-deep.ts 的字段集合一致）────────────────
    log(deps, 'info', 'llm.call', {
      source: 'hover',
      model: deps.config.model,
      modelServed: completion.responseModel,
      promptVersionLayer: 'L4',
      promptVersionValue: FOLLOWUP_PROMPT_VERSION,
      file: symbol.relPath,
      symbol: symbol.name,
      line: symbol.line,
      cacheKey: null,
      promptTokens: completion.usage.promptTokens,
      cachedTokens: completion.usage.cachedTokens,
      completionTokens: completion.usage.completionTokens,
      reasoningTokens: completion.usage.reasoningTokens,
      finishReason: completion.finishReason,
      latencyMs: completion.latencyMs,
      // 本层只记「有没有被截断」，不记回答全文（`05` §6.1：不记完整内容）。
      answerTruncated: parsed.truncatedFields.includes('answer'),
      ok: true,
    });

    return { kind: 'ok', answer };
  } catch (err) {
    // 兜底：上面任何一步都可能在注入的依赖里抛（logger 已单独兜住，但
    // `complete` 之外的路径也不能假设）。这里只保证「不抛出去」。
    log(deps, 'error', 'followup.error', {
      file: symbol.relPath,
      symbol: symbol.name,
      line: symbol.line,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return { kind: 'failed', message: GENERIC_FAILURE_MESSAGE };
  }
}
