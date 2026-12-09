/**
 * Agentic 追问的**协议类型**：工具规格、工具执行结果、循环的终态。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么要这个模块
 * ─────────────────────────────────────────────────────────────────────────
 * 当前追问（`followup.ts` / `code-analysis.ts`）是「一次请求 → 一次解析」，模型
 * 只能读调用方预先塞进去的材料。用户问「谁调用它」「这个字段在哪定义」时，答案
 * 往往不在那几段材料里，模型只能编或说材料不足。本模块把「模型主动要资料」变成
 * 协议的一部分：模型每轮输出一个动作，扩展执行后回填，直到模型给出最终答案。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么用 JSON 动作协议而不是原生 function calling
 * ─────────────────────────────────────────────────────────────────────────
 * `llm/client.ts` 的请求体目前只发 `response_format: json_object`，**从未验证过**
 * 内网网关是否支持 `tools` / `tool_calls`（实测过的只有 jsonMode）。用 JSON 动作
 * 协议的好处是：任何支持 jsonMode 的网关都能跑，不需要改请求体形状，也不需要
 * 处理 `finish_reason: 'tool_calls'` 这种在旧网关上不存在的响应形态。
 *
 * 代价是多花一点 token（每次动作要写 `"action"` 字段）——但每轮输出本来就限
 * 300 字以内，这个开销可以接受，换来的是「换个网关不用改协议」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 不 import vscode / 不发请求 / 不读文件
 * ─────────────────────────────────────────────────────────────────────────
 * `src/core/**` 的硬约束（`test/unit/architecture.test.ts`）。工具的**实现**在
 * `src/vscode/`，本模块只定义形状与循环，由调用方注入 `ToolExecutor`。
 */

/** 一个可被模型请求的工具。`name` 是模型在动作里写的字符串，必须与执行器注册的键一致。 */
export interface ToolSpec {
  /** 动作名，ASCII 小写+下划线，例如 `read_file`、`find_definition`。 */
  name: string;
  /** 一句话说明用途，写进 prompt。 */
  description: string;
  /** 参数说明（字段名 → 中文解释），写进 prompt；执行器自行校验必填项。 */
  parameters: Readonly<Record<string, string>>;
}

/**
 * 一次工具调用的结果。
 *
 * 失败**不抛异常**：执行器把错误翻成 `ok: false` 的一句话，回填给模型，让模型
 * 自己决定换一个工具还是承认查不到。抛异常会让整轮追问失败，而「一个工具查不到」
 * 远不该是这个后果。
 */
export type ToolResult =
  | { ok: true; text: string }
  | { ok: false; text: string };

/**
 * 工具执行器。由 `src/vscode/` 实现并注入（`core` 不能 import vscode），
 * 单测传一个记录调用的假桩。
 *
 * 返回值要么是结果，要么在**用户取消**时抛 `AbortError`。其它异常由调用方
 * 兜底成 `{ ok: false }`——但执行器应当自己先翻好，语言要能直接给模型看。
 */
export type ToolExecutor = (
  name: string,
  args: Readonly<Record<string, unknown>>,
  signal: AbortSignal,
) => Promise<ToolResult>;

/** 一次 agentic 追问的终态。与 `FollowupResult` 同构，便于面板一视同仁。 */
export type AgentResult =
  | {
    kind: 'ok';
    answer: string;
    /** 实际发生的工具调用次数（含失败），用于日志与「检索了几次」提示。 */
    toolCalls: number;
  }
  | { kind: 'failed'; message: string };

/** 模型一轮输出的结构化动作。 */
export interface AgentAction {
  /** `answer` = 给出最终答案；其余值必须是某个 `ToolSpec.name`。 */
  action: string;
  /** 工具参数；`answer` 动作不使用。 */
  args: Readonly<Record<string, unknown>>;
  /** `answer` 动作的正文；其它动作不使用。 */
  answer: string;
}

/** 协议层的固定动作名：给出最终答案。与工具名共用一个命名空间，工具不得占用它。 */
export const FINAL_ACTION = 'answer' as const;

/**
 * 一条追问路径「要用工具查资料」时需要的东西。
 *
 * 工具清单与执行器来自 `src/vscode/`；`beforeCall` 是**每轮请求前的守卫**（判额度 +
 * 记账），两个上限用于按入口收紧预算。`runFollowup` / `askCodeAnalysis` 的可选
 * `agent` 参数就是它——**不传即旧行为**（单轮，逐字节不变）。
 */
export interface AgentTooling {
  /** Reject stale selection/evidence before transmitting or displaying another model result. */
  assertCurrent?: () => void;
  tools: readonly ToolSpec[];
  execute: ToolExecutor;
  /**
   * 每次 `complete` 之前调用一次；**抛错即终止本次追问**，异常交给循环的失败收口。
   *
   * 为什么是「抛错」而不是「返回布尔」：接线方要做的判定与既有单轮路径逐字相同
   * （`budget.check()` 不过就抛 `BudgetExhaustedError`，`budget.record()` 记账），
   * 复用同一个 guard 对象即可，不必在 core 再复制一套额度语义。循环如实把异常的
   * 中文消息透给用户（`loop.ts` 的 `failureMessage` 认 `BudgetExhaustedError`）。
   */
  beforeCall?: () => void;
  /** 覆盖 `runAgentLoop` 的 `maxRounds`。 */
  maxRounds?: number;
  /** 覆盖 `runAgentLoop` 的 `maxToolChars`。 */
  maxToolChars?: number;
}
