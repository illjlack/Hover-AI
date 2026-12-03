/**
 * agent 循环：模型要资料 → 执行工具 → 回填 → 再问，直到给出答案或轮次用完。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 一、这个循环只管「协议」，不管「做什么工具」
 * ─────────────────────────────────────────────────────────────────────────
 * 工具由调用方用 `ToolExecutor` 注入（实现在 `src/vscode/`，因为要用 vscode API），
 * 本模块不认识任何具体工具。这样同一套循环能同时服务符号追问、选区追问、历史追问，
 * 甚至将来的模糊跳转筛选——三者共享的正是这段「多轮 + 回填 + 收口」逻辑。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 二、三条安全边界，缺一不可
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **轮数上限**（`maxRounds`，默认 4）。每轮都是一次真实网关请求，且每轮都会
 *    让 `budget` 多记一笔；没有上限时，一个不停要资料的模型能把配额烧穿。
 * 2. **字节上限**（`maxToolChars`）。工具回填的内容会进下一轮的 prompt，而输入侧
 *    只有 8192 token 的硬闸（`client.ts` 的 `assertPromptWithinLimit`，超了是**抛错**
 *    而不是截断）。单个工具结果必须有上限，否则一次「读整个文件」就能把后续所有
 *    轮次顶到超限。
 * 3. **最后一轮只许作答**。轮次用完时追加一条「必须现在回答」的提示；若模型仍然
 *    要资料，直接收口成失败，而不是再发一轮注定没有下一轮去执行请求。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三、终态只有两种，且绝不抛异常
 * ─────────────────────────────────────────────────────────────────────────
 * 成功给 `answer`，失败给可直接显示的中文 `message`。与 `runFollowup` 的取舍一致：
 * 面板不需要退出码，只需要一句话；CLI 若要用这个循环，自己把 `failed` 翻成退出码。
 * 网关错误用 `GatewayError.toUserMessage()`，其余给固定中文，**不把原始异常透出去**。
 */

import type { ChatMessage, CompleteOptions, CompletionResult } from '../llm/client.ts';
import { BudgetExhaustedError } from '../budget-port.ts';
import { GatewayError } from '../llm/errors.ts';
import type { Logger } from '../log.ts';
import { parseAgentAction } from './action.ts';
import { renderFinalRoundHint, renderProtocol, renderRepairHint, renderToolResult } from './prompt.ts';
import { FINAL_ACTION, type AgentResult, type ToolExecutor, type ToolSpec } from './types.ts';

/** 默认最多几轮工具调用。 */
export const DEFAULT_MAX_ROUNDS = 4;

/** 单次工具结果回填的最大字符数。 */
export const DEFAULT_MAX_TOOL_CHARS = 2400;

/** 网关/解析失败时给用户的固定中文兜底（不透出原始异常消息）。 */
const GENERIC_FAILURE_MESSAGE = '追问失败：模型服务返回了异常结果，请稍后重试。';

/** 用户取消时的中文文案。 */
const CANCELLED_MESSAGE = '已取消追问。';

/** 连续两轮格式都对不上时的收口文案：这不是偶发，再重试也不会好。 */
const REPAIR_EXHAUSTED_MESSAGE = '追问失败：模型连续返回了无法解析的内容，请重试。';

/** 轮次用完而模型仍在要资料时的收口文案。 */
const ROUNDS_EXHAUSTED_MESSAGE = '追问失败：需要查询的资料过多，请缩小问题范围。';

export interface AgentLoopDeps {
  /** 网关调用；生产接 `LlmClient.complete`，单测传假桩。 */
  complete: (options: CompleteOptions) => Promise<CompletionResult>;
  /** 工具执行器；由 vscode 层注入。 */
  execute: ToolExecutor;
  /** 可用工具；同时决定 prompt 里的动作清单。空数组表示纯问答（不提供任何工具）。 */
  tools: readonly ToolSpec[];
  logger: Logger;
  /** 日志里的模型名，与其它路径同口径。 */
  modelName: string;
  /** 最多几轮工具调用（不含最后一次作答）。 */
  maxRounds?: number;
  /** 单次工具结果的最大字符数。 */
  maxToolChars?: number;
  /** 追问层 id，决定 `max_tokens`；与现有追问一致默认 `L4`。 */
  layerId?: CompleteOptions['layerId'];
  /**
   * 每次 `complete` 之前调一次（**含最后一轮的催答**）。用于按「实际发起的请求轮次」
   * 判额度 + 记账：本循环每轮都是一次真实网关调用，接线方在调用方预先记一笔会少记
   * 中间轮次，也拦不住「前几轮把额度用光、后面还照发」。
   *
   * **回调抛错即终止本次追问**：`budget.check()` 不过时接线方抛
   * `BudgetExhaustedError`，由本循环的失败收口把它的中文消息（点名配置项与重置时间）
   * 原样交给用户。这是唯一能让护栏在循环中途生效的方式——若把抛错吞掉继续发请求，
   * `maxRounds` 次真实扣费就绕过了额度检查。
   */
  beforeCall?: () => void;
}

export interface AgentLoopInput {
  /** system 段：调用方给的稳定前缀（P0 + 项目简报），本模块不加任何东西。 */
  system: string;
  /**
   * 首轮 user 段：路径自己的上下文（符号块 / 选区材料）+ 本轮问题。
   * 协议说明由本模块追加在**末尾**，调用方不要自己拼——重复两遍会稀释格式约束。
   */
  user: string;
  signal: AbortSignal;
}

/** 高精度毫秒计时，沿用 `explain.ts` 的口径。 */
function nowMs(): number {
  return performance.now();
}

/**
 * 记一条日志，吞掉日志自身的异常。
 *
 * 契约是「不向调用方抛异常」，而 `deps.logger` 是注入的，测试或第三方实现可能抛。
 */
function log(deps: AgentLoopDeps, level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown>): void {
  try {
    deps.logger[level](event, fields);
  } catch {
    // 日志是旁路：失败即忽略。
  }
}

/** 把任意异常翻成可直接显示的中文。 */
function failureMessage(err: unknown, signal: AbortSignal): string {
  if (signal.aborted) return CANCELLED_MESSAGE;
  // 额度用完可能发生在**中间轮次**（选区路径在 `complete` 包装里判额度）：它的文案
  // 点名了配置项与重置时间，必须原样给用户，不能被下面的通用兜底盖掉。
  if (err instanceof BudgetExhaustedError) return err.message;
  if (err instanceof GatewayError) {
    if (err.kind === 'cancelled') return CANCELLED_MESSAGE;
    return err.toUserMessage();
  }
  return GENERIC_FAILURE_MESSAGE;
}

/** 装一道字节闸：超长截断并注明「已截断」，让模型知道自己看到的不是全部。 */
function clampToolText(text: string, limit: number): string {
  // 按码点切：截在代理对中间会产出半个字符，回填给模型是乱码。
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return `${chars.slice(0, limit).join('')}\n…（结果过长，已截断）`;
}

/**
 * 跑一次 agentic 追问。**永不抛异常**：所有失败都变成 `{ kind: 'failed' }`。
 *
 * 循环结构：
 * ```
 * messages = [system, user + 协议]
 * for round in 0..maxRounds:
 *   输出 = complete(messages)
 *   动作 = parse(输出)
 *   解析失败 → 追加催问，continue（连续两次失败则收口）
 *   动作是 answer → 返回
 *   动作是工具 → 执行 → 回填 tool 消息 → continue
 * 轮到上限：追加「必须回答」再问一次；若还不作答，收口
 * ```
 */
export async function runAgentLoop(
  input: AgentLoopInput,
  deps: AgentLoopDeps,
): Promise<AgentResult> {
  const maxRounds = Math.max(1, deps.maxRounds ?? DEFAULT_MAX_ROUNDS);
  const maxToolChars = Math.max(200, deps.maxToolChars ?? DEFAULT_MAX_TOOL_CHARS);
  const toolsByName = new Map(deps.tools.map((tool) => [tool.name, tool]));
  const protocol = deps.tools.length > 0 ? renderProtocol(deps.tools) : '';

  let toolCalls = 0;
  /** 连续解析失败的次数：偶发一次可以催，连续两次说明模型跟不上协议。 */
  let repairs = 0;

  try {
    if (input.signal.aborted) {
      log(deps, 'info', 'agent.aborted', { phase: 'before-call' });
      return { kind: 'failed', message: CANCELLED_MESSAGE };
    }

    const messages: ChatMessage[] = [
      { role: 'system', content: input.system },
      { role: 'user', content: protocol === '' ? input.user : `${input.user}\n\n${protocol}` },
    ];

    for (let round = 0; round <= maxRounds; round += 1) {
      const lastRound = round === maxRounds;
      if (lastRound) {
        // 最后一轮：不再允许要资料，把「必须回答」追加在末尾，而不是替换整段 user。
        messages.push({ role: 'user', content: renderFinalRoundHint() });
      }

      const started = nowMs();
      let completion: CompletionResult;
      try {
        // 守卫在**请求发出之前**调用，且**抛错即终止**：接线方在这里判额度、记账。
        // 吞掉异常就等于「额度用完了还继续发 4 轮请求」，护栏对最贵的入口失效。
        // 放在 try 内是为了让下面的统一收口把 `BudgetExhaustedError` 的中文透给用户。
        deps.beforeCall?.();
        completion = await deps.complete({
          messages: [...messages],
          ...(deps.layerId !== undefined ? { layerId: deps.layerId } : {}),
          jsonMode: true,
          signal: input.signal,
        });
      } catch (err) {
        log(deps, 'error', 'agent.call', {
          model: deps.modelName,
          round,
          toolCalls,
          latencyMs: Math.round(nowMs() - started),
          ok: false,
          // `beforeCall` 抛的额度错误不是网关错误：`errorKind` 记为 `guard`，
          // 排查时能一眼分清「请求没发出去」与「网关回了错」。
          errorKind: err instanceof GatewayError ? err.kind : err instanceof BudgetExhaustedError ? 'guard' : 'unknown',
          errorMessage: err instanceof Error ? err.message : String(err),
        });
        return { kind: 'failed', message: failureMessage(err, input.signal) };
      }

      const action = parseAgentAction(completion.text);
      log(deps, 'info', 'agent.call', {
        model: deps.modelName,
        round,
        toolCalls,
        action: action?.action ?? null,
        promptTokens: completion.usage.promptTokens,
        completionTokens: completion.usage.completionTokens,
        latencyMs: completion.latencyMs,
        ok: true,
      });

      if (action === null) {
        repairs += 1;
        if (repairs >= 2) return { kind: 'failed', message: REPAIR_EXHAUSTED_MESSAGE };
        // 把模型的坏输出原样留进历史：模型需要看到自己上一轮写了什么，才能改对。
        // 这里用 assistant 角色，因为那确实是它说的。
        messages.push({ role: 'assistant', content: completion.text });
        messages.push({ role: 'user', content: renderRepairHint(deps.tools) });
        continue;
      }
      repairs = 0;

      if (action.action === FINAL_ACTION) {
        return { kind: 'ok', answer: action.answer, toolCalls };
      }

      // 最后一轮只许作答：模型要资料也没有下一轮去执行，直接收口。
      if (lastRound) return { kind: 'failed', message: ROUNDS_EXHAUSTED_MESSAGE };

      const spec = toolsByName.get(action.action);
      if (spec === undefined) {
        // 模型编了一个不存在的动作名。回填一条「没有这个动作」，让它看到可选清单后改正。
        messages.push({ role: 'assistant', content: completion.text });
        messages.push({
          role: 'user',
          content: `没有名为 \`${action.action}\` 的动作。可选动作只有：${[...toolsByName.keys()].map((n) => `\`${n}\``).join('、')}。请重新输出一个 JSON 动作。`,
        });
        continue;
      }

      toolCalls += 1;
      let result: { ok: boolean; text: string };
      try {
        const executed = await deps.execute(action.action, action.args, input.signal);
        result = { ok: executed.ok, text: executed.text };
      } catch (err) {
        // 用户取消要立刻停，不当成「工具失败」继续循环。
        if (input.signal.aborted) return { kind: 'failed', message: CANCELLED_MESSAGE };
        result = { ok: false, text: err instanceof Error ? err.message : String(err) };
      }
      log(deps, 'info', 'agent.tool', {
        tool: action.action,
        ok: result.ok,
        chars: Array.from(result.text).length,
      });

      // 工具消息用 user 角色而不是 tool 角色：`ChatMessage` 只有 system/user/assistant
      // （`client.ts:72`），这个网关也从未验证过 tool 角色。回填措辞里带动作名，
      // 模型分得清哪段是它要的资料。
      messages.push({ role: 'assistant', content: completion.text });
      messages.push({
        role: 'user',
        content: renderToolResult(action.action, result.ok, clampToolText(result.text, maxToolChars)),
      });
    }

    // 循环一定在 lastRound 里返回或 continue；走到这里说明逻辑有洞。
    return { kind: 'failed', message: ROUNDS_EXHAUSTED_MESSAGE };
  } catch (err) {
    log(deps, 'error', 'agent.error', {
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return { kind: 'failed', message: failureMessage(err, input.signal) };
  }
}
