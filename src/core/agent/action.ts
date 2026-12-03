/**
 * 解析模型每一轮的输出：一个动作 + 参数，或最终答案。
 *
 * 与 `llm/schema.ts` 的 `parseLayerOutput` 是两条不同的契约，不能混用：
 * 后者按「层」的固定字段校验（L0 必须有 `text`、L1 必须有 `what`/`why`…），
 * 本模块按「动作」校验（必须有 `action`，`answer` 动作必须有非空 `answer`，
 * 工具动作的 `args` 必须是对象）。追问的 agent 循环没有固定层，套不上层 schema。
 *
 * 失败一律返回 `null` 而不是抛错：调用方（`runAgentLoop`）要把「这一轮格式坏了」
 * 变成一次「重试提示」，而不是让整次追问作废——模型偶发少写一个字段是常态。
 */

import { FINAL_ACTION, type AgentAction } from './types.ts';

/** `typeof value === 'object' && value !== null` 且不是数组。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 剥掉模型可能加的 ```json 围栏再解析。
 *
 * 只剥**第一层**围栏：模型偶尔会把整段答案包进代码块（这是它的习惯），但不会套两层。
 * 剥不掉就按原文解析，让 `JSON.parse` 自己失败——错误信息比我们猜的准。
 */
function stripFence(raw: string): string {
  return raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
}

/**
 * 解析一轮输出。
 *
 * 接受三种写法，覆盖模型实际会给的形态：
 * 1. `{"action":"answer","answer":"…"}` —— 标准答案动作；
 * 2. `{"action":"read_file","args":{"path":"a.cpp","start":10,"end":20}}` —— 工具动作；
 * 3. `{"answer":"…"}` —— 省略 `action` 但给了非空 `answer`，按答案动作处理
 *    （模型在「已经能回答、不必再查」时最常省这一步）。
 *
 * `args` 缺失或不是对象时按空对象处理，由执行器去报「缺参数」——那比在解析层
 * 拒绝整轮更有信息量，模型能看到具体缺什么。
 *
 * 返回 `null` 表示这一轮不可用：不是合法 JSON、顶层不是对象、或动作名不是非空
 * 字符串。**不校验动作名是否在已注册工具表里**——那是调用方的事，本模块不认识
 * 任何具体工具。
 */
export function parseAgentAction(raw: string): AgentAction | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFence(raw));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const rawAction = parsed['action'];
  const rawArgs = parsed['args'];
  const rawAnswer = parsed['answer'];
  const answer = typeof rawAnswer === 'string' ? rawAnswer.trim() : '';
  const args = isRecord(rawArgs) ? rawArgs : {};

  // 形态 1 / 2：显式动作名。
  if (typeof rawAction === 'string' && rawAction.trim() !== '') {
    const action = rawAction.trim();
    // 答案是空串的 `answer` 动作没有意义（面板会渲染出一行「AI：」），按坏格式处理，
    // 让循环去催一次。这与 `code-analysis.ts` 对空 `answer` 的处理同口径。
    if (action === FINAL_ACTION && answer === '') return null;
    return { action, args, answer: action === FINAL_ACTION ? answer : '' };
  }

  // 形态 3：省略 action 但给了答案。
  if (answer !== '') return { action: FINAL_ACTION, args: {}, answer };

  return null;
}
