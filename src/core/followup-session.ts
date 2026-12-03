/**
 * 追问的**公共底层**：历史裁剪、一次网关调用、回答清洗与截断、失败归一。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么两条追问路径不能合成一个函数
 * ─────────────────────────────────────────────────────────────────────────
 * 仓库里有两条追问：
 * - 符号追问 `core/followup.ts::runFollowup`（prompt 在 `prompt/followup.ts`）；
 * - 选区 / 提交历史追问 `core/code-analysis.ts::askCodeAnalysis`（prompt 在
 *   `prompt/code-analysis.ts`）。
 *
 * 它们**共用的是中间那一段流水线**，而两头都不同：
 * - **材料来源不同**：符号路径的材料是「一个符号」（签名 + 已截断的函数体 + 已有
 *   层摘要）；选区路径的材料是「一段选区或一次提交」（源码 / 补丁 + 讲解结果 +
 *   行号区间）。前者的搜索空间是符号索引，后者是一次编辑，拼 prompt 的输入形状、
 *   历史结构、以及「什么算证据」都不一样。
 * - **失败表示不同**：符号路径的调用方是面板，要一句可直接显示的中文
 *   （`{kind:'failed', message}`，永不抛）；选区路径的调用方已经用 `try/catch`
 *   包住整段讲解流程，失败要**原样上抛**（`AbortError` 必须继续是 `AbortError`）。
 * - **输出的后处理不同**：符号路径要按 300 汉字截断并补中文省略提示；选区路径的
 *   历史契约是 `answer.trim()` 原样返回（`test/unit/code-analysis.test.ts` 逐字钉住）。
 *
 * 把这些差异硬塞进一个函数，只能靠一堆 `if (isSelection)`；那样两条路径的行为都
 * 会开始互相牵制，改一边的截断口径就会悄悄改另一边。所以这里只抽**真正相同的段**：
 *
 * ```
 *   历史裁剪（最近 2 轮）── 两条路径同一条规则（03 §4.4）
 *   一次网关调用 ────────── 同一种 CompleteOptions 形状（system + user + JSON）
 *   回答清洗 ────────────── 同一个 sanitizeModelText（render.ts §4）
 *   回答截断 ────────────── 同一种「按码点切、提示计入上限」算法
 *   失败归一 ────────────── 同一张「中文可显示」的映射表
 * ```
 *
 * 各自的 prompt 模板、材料组装、失败表示留在原模块（模板已逐字搬到 `prompt/` 下，
 * 内容一个字都没改）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 将来接工具循环的钩子点（本文件**不实现**任何工具逻辑）
 * ─────────────────────────────────────────────────────────────────────────
 * `SessionDeps.agent` 是留给 `core/agent/loop.ts::runAgentLoop` 的接入点：
 * agent 循环的实现在 `src/core/agent/`，它自己的输入是 `{system, user, signal}`，
 * 与本模块组好的请求完全同形。将来接线时只需在调用方传入一个实现：
 *
 * ```ts
 * agent: async ({ system, user, signal }) => {
 *   const result = await runAgentLoop({ system, user, signal }, { complete, execute, tools, ... });
 *   return result; // AgentResult 与本文件的 SessionAgentResult 同构
 * }
 * ```
 *
 * 钩子返回 `undefined` 时本模块照常发一次普通请求；返回结果时由钩子接管本次追问
 * （工具循环的多轮调用发生在钩子内部）。**本文件不认识任何具体工具**，也不知道
 * `runAgentLoop` 的存在，避免 core 的两块能力互相依赖。
 *
 * 不 import vscode、不发请求、不读文件。
 */

import type { CompleteOptions, CompletionResult } from './llm/client.ts';
import { GatewayError } from './llm/errors.ts';
import type { LayerName } from './llm/schema.ts';
import { sanitizeModelText } from './render.ts';

/* ------------------------------------------------------------------ */
/* 一、常量                                                             */
/* ------------------------------------------------------------------ */

/**
 * 钩子（工具循环）收口失败时抛出的错误类型。
 *
 * 存在的唯一理由：两条追问路径的失败契约不同。符号路径要 `{kind:'failed', message}`
 * 直接显示，选区路径要 `throw` 原始异常。后者拿到 `undefined` 时面板会显示
 * 「请求失败：undefined」——把一个已经写好的中文原因变成垃圾。带上类型也让调用方
 * 以后能区分「循环自己收的失败」与「网关异常」，不必解析文案。
 */
export class SessionFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionFailureError';
  }
}

/**
 * 追问上下文只带最近 2 轮。
 *
 * 出处：`docs/design/03-extension-arch.md` §4.4「最近 2 轮问答（user/assistant 成对）」
 * 与「为什么只带最近 2 轮」。两条路径共用这一个数：符号追问在
 * `prompt/followup.ts` 里已有兜底，选区追问原先在 `askCodeAnalysis` 内联
 * `history.slice(-2)`——现在都从这里取，改口径只改一处。
 */
export const SESSION_HISTORY_TURNS = 2;

/** 网关/解析失败时给用户的固定中文兜底（不透出原始异常消息）。 */
export const SESSION_GENERIC_FAILURE_MESSAGE = '追问失败：模型服务返回了异常结果，请稍后重试。';

/** 用户取消时的中文文案。 */
export const SESSION_CANCELLED_MESSAGE = '已取消追问。';

/* ------------------------------------------------------------------ */
/* 二、历史裁剪                                                         */
/* ------------------------------------------------------------------ */

/**
 * 取最近 2 轮历史，保持时间正序。
 *
 * 用 `slice(-N)` 而不是 `reverse`：历史本来就是正序数组，`slice` 天然保住顺序；
 * 先 `reverse` 再 `reverse` 容易在空数组 / 超长数组的边界写错。
 *
 * 类型只要求 `{question, answer}` 这两个字段：两条路径的历史条目各有附加字段
 * （面板的 `at` / `bodyHash`，选区追问的 `at`），裁剪不应该要求调用方先剥掉它们。
 */
export function trimSessionHistory<T extends { readonly question: unknown; readonly answer: unknown }>(
  history: readonly T[],
): T[] {
  return history.slice(-SESSION_HISTORY_TURNS);
}

/* ------------------------------------------------------------------ */
/* 三、一次网关调用                                                     */
/* ------------------------------------------------------------------ */

/** 网关调用函数（注入缝，与 `FollowupComplete` / `askCodeAnalysis` 的 `Complete` 同形）。 */
export type SessionComplete = (options: CompleteOptions) => Promise<CompletionResult>;

/** 一次追问请求的两个 prompt 段与调用参数。 */
export interface SessionRequest {
  /** 稳定前缀（system 只放不随材料变化的内容，前缀缓存才命中）。 */
  system: string;
  /** 材料 + 历史 + 本轮问题。 */
  user: string;
  /** 按层注入 `max_tokens`；两条路径都是 `L4`。 */
  layerId?: LayerName;
  /** L4 模板都要求只输出 JSON。 */
  jsonMode?: boolean;
  /** 用户取消 / 面板超时。 */
  signal?: AbortSignal;
}

/** 钩子（将来的工具循环）的结果；与 `core/agent/types.ts` 的 `AgentResult` 同构。 */
export type SessionAgentResult =
  | { kind: 'ok'; answer: string; toolCalls: number }
  | { kind: 'failed'; message: string };

/**
 * 可选钩子：拿到组好的 `{system, user, signal}` 之后、发普通请求之前调用一次。
 *
 * 返回 `undefined` = 「这次不用工具循环」，本模块继续走普通请求；返回结果 = 由钩子
 * 接管本次追问。钩子**不得抛异常**（`runAgentLoop` 自身保证永不抛）；万一抛了，
 * 这里按普通失败归一，不会把原始异常漏给用户。
 */
export type SessionAgentHook = (input: {
  system: string;
  user: string;
  signal: AbortSignal;
}) => Promise<SessionAgentResult | undefined>;

export interface SessionDeps {
  /** 网关调用；生产接 `LlmClient.complete`。 */
  complete: SessionComplete;
  /**
   * 可选的工具循环钩子。**默认不传**——当前生产路径没有工具循环，
   * 接线位置见文件头。仅当它存在时才被调用。
   */
  agent?: SessionAgentHook;
}

/** 一次请求的结果：网关原始返回、钩子接管后的回答、或归一后的失败。 */
export type SessionOutcome =
  | { kind: 'gateway'; completion: CompletionResult }
  | { kind: 'agent'; answer: string; toolCalls: number }
  | { kind: 'failed'; failure: SessionFailure };

/** 归一后的失败：`message` 可显示，`error` 只进排障日志。 */
export interface SessionFailure {
  /** 可直接显示的中文；绝不含堆栈或原始英文异常消息。 */
  message: string;
  /** 是否按「用户取消」处理（signal 已 abort 或 `GatewayError.kind === 'cancelled'`）。 */
  cancelled: boolean;
  /** 原始异常，只供调用方写日志；**永远不要**显示给用户。 */
  error: unknown;
}

/**
 * 把任意异常翻成可直接显示的中文。
 *
 * 映射表（两条路径唯一的失败口径）：
 * - 调用方 signal 已 abort → 取消文案；
 * - `GatewayError.kind === 'cancelled'` → 取消文案；
 * - 其它 `GatewayError` → 它自己的 `toUserMessage()`（`llm/errors.ts` 已保证中文）；
 * - 其它（裸 `Error`、字符串、`undefined`）→ 固定中文。
 *
 * **绝不拼接 `err.message`**：`ECONNRESET` / `at /path/file.ts:12` 这类内容对读者
 * 是噪音，也不是他能采取行动的信息。原始消息由调用方写进日志。
 */
export function normalizeSessionFailure(
  err: unknown,
  signal: AbortSignal | undefined,
): SessionFailure {
  if (signal?.aborted === true) {
    return { message: SESSION_CANCELLED_MESSAGE, cancelled: true, error: err };
  }
  if (err instanceof GatewayError) {
    if (err.kind === 'cancelled') {
      return { message: SESSION_CANCELLED_MESSAGE, cancelled: true, error: err };
    }
    return { message: err.toUserMessage(), cancelled: false, error: err };
  }
  return { message: SESSION_GENERIC_FAILURE_MESSAGE, cancelled: false, error: err };
}

/**
 * 发一次追问请求（或交给钩子接管），**永不抛异常**。
 *
 * 取消前置检查**不在这里**：两条路径的「abort 之后怎样」不同（符号路径返回
 * `failed`，选区路径要 `throwIfAborted` 抛 `AbortError`），前置检查留在各自调用方，
 * 顺序与文案才逐字节不变。本函数只负责「一次调用 + 失败归一」。
 */
export async function requestSessionAnswer(
  request: SessionRequest,
  deps: SessionDeps,
): Promise<SessionOutcome> {
  const signal = request.signal;
  try {
    if (deps.agent !== undefined) {
      // 钩子需要 AbortSignal（工具执行器要能断连）；调用方没给就造一个永不取消的，
      // 而不是把 `undefined` 塞进一个非可选字段。
      const hooked = await deps.agent({
        system: request.system,
        user: request.user,
        signal: signal ?? new AbortController().signal,
      });
      if (hooked !== undefined) {
        return hooked.kind === 'ok'
          ? { kind: 'agent', answer: hooked.answer, toolCalls: hooked.toolCalls }
          : {
            kind: 'failed',
            failure: {
              message: hooked.message,
              cancelled: signal?.aborted === true,
              // 必须给一个**真实的、带名字的 Error**，不能是 `undefined`：选区路径的
              // 契约是「失败原样上抛」（`code-analysis.ts` 的 `throw outcome.failure.error`），
              // 抛 `undefined` 会让面板显示「请求失败：undefined」，把循环里已经写好的
              // 中文原因整个丢掉。消息直接用 `hooked.message`，它已是可直接显示的中文；
              // `name` 用 `SessionFailureError`，让调用方日后能按类型区分「agent 收口」
              // 与「网关异常」，不必再解析文案。
              error: new SessionFailureError(hooked.message),
            },
          };
      }
    }

    const completion = await deps.complete({
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      // 按 `explain.ts` 的写法条件展开：没给就不让这个键出现在对象里。
      ...(request.layerId !== undefined ? { layerId: request.layerId } : {}),
      ...(request.jsonMode !== undefined ? { jsonMode: request.jsonMode } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    return { kind: 'gateway', completion };
  } catch (err) {
    return { kind: 'failed', failure: normalizeSessionFailure(err, signal) };
  }
}

/* ------------------------------------------------------------------ */
/* 四、回答清洗与截断                                                   */
/* ------------------------------------------------------------------ */

export interface SessionClampOptions {
  /** 清洗白名单（`sanitizeModelText` 的第二参数）。追问回答通常传空集。 */
  allowedCommands: readonly string[];
  /** 正文汉字上限（按码点计）。 */
  charLimit: number;
  /** 截断后追加的中文提示（长度计入上限）。 */
  truncationNote: string;
  /** 上游已按字段上限截过一刀时强制走截断分支（否则提示会丢）。 */
  forceTruncate: boolean;
}

/**
 * 清洗 + 截断一段模型回答。
 *
 * 三个细节都有原因（原样搬自 `followup.ts` 的 `clampAnswer`，行为不变）：
 * 1. **按码点切**（`Array.from`）而不是 `.slice`：`.slice` 按 UTF-16 码元切，
 *    切在代理对中间会产出半个字符。
 * 2. **提示计入上限**：`budget = 上限 - 提示长度`，再拼提示，整段文本才真的
 *    不超过上限。
 * 3. **`forceTruncate`**：`parseLayerOutput` 已在字段上限处截过一刀并补了 `…`，
 *    此时长度恰好等于上限，单看长度会误以为「没截」，必须强制走截断分支。
 *
 * 截断发生在**清洗之后**：HTML 转义会把 `<b>` 变成 `&lt;b&gt;`（长度变长），
 * 先清洗再计量，最终长度才是真实的。
 */
export function cleanSessionAnswer(text: string, options: SessionClampOptions): string {
  const cleaned = sanitizeModelText(text, options.allowedCommands);
  const chars = Array.from(cleaned);
  if (!options.forceTruncate && chars.length <= options.charLimit) {
    return cleaned;
  }
  const budget = Math.max(0, options.charLimit - Array.from(options.truncationNote).length);
  return chars.slice(0, budget).join('') + options.truncationNote;
}
