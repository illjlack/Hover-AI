/**
 * agentic 追问的 prompt 片段：工具清单、回合提示、失败催问话术。
 *
 * 这里只拼**可复用的固定片段**；每个追问路径自己的上下文块（符号块 / 选区材料）
 * 仍由各自模块拼（`prompt/followup.ts` / `code-analysis.ts`），因为它们的内容来源
 * 不同。本模块保证的是「工具怎么用」这段话在所有路径里逐字一致——否则模型在不同
 * 入口看到不同的动作名，行为会飘。
 *
 * 不 import vscode、不发请求、不读文件。
 */

import { FINAL_ACTION, type ToolSpec } from './types.ts';

/**
 * 把工具列表渲染成 prompt 里的一段。
 *
 * 格式刻意写成紧凑的「名字(参数)：说明」，不用 JSON Schema：模型对 JSON Schema
 * 的遵循度并不更高，而 token 开销大得多（追问每轮输出限 300 字，输入侧也要省）。
 */
export function renderToolCatalog(tools: readonly ToolSpec[]): string {
  if (tools.length === 0) return '';
  const lines = tools.map((tool) => {
    const params = Object.entries(tool.parameters)
      .map(([name, doc]) => `\`${name}\`（${doc}）`)
      .join('、');
    return `- \`${tool.name}\`${params === '' ? '' : `：${params}`}。${tool.description}`;
  });
  return [`可用动作：`, ...lines].join('\n');
}

/**
 * 协议说明：让模型知道「每轮只能输出一个 JSON 动作」。
 *
 * 三条容易写错的地方，逐条明确：
 * 1. **最终答案也必须走 `action: "answer"`**。不写清楚，模型会在能答的时候直接
 *    回一段纯文本，`parseAgentAction` 解析失败，白白多耗一轮。
 * 2. **一次只请求一个工具**。允许一轮多个工具会让回填顺序不确定，日志也没法对齐。
 * 3. **查不到就如实说**。这条是防幻觉的关键：工具返回失败时，模型最常见的错误是
 *    编一个看起来合理的答案。
 */
export function renderProtocol(tools: readonly ToolSpec[]): string {
  const toolNames = tools.map((tool) => tool.name);
  return [
    '每次回复只能是下面两种 JSON 之一，不要输出任何其它文字或 Markdown：',
    `1. 需要资料时：{"action":"<动作名>","args":{…}}。动作名只能是：${toolNames.map((n) => `\`${n}\``).join('、')}。一次只请求一个动作。`,
    `2. 能回答时：{"action":"${FINAL_ACTION}","answer":"<回答>"}。回答用中文，不超过 300 个汉字。`,
    '动作返回的资料只作为证据；结论必须以资料和给出的源码为准。资料不足或动作失败时，直接说明查不到，不要猜测。',
  ].join('\n');
}

/**
 * 一个工具执行结果回填时用的措辞。
 *
 * 不直接把裸文本塞回去，而是包一层「这是 `xxx` 的结果」：模型在连续多轮里很容易
 * 把上一轮的结果当成本轮请求的理由，带动作名的回填让它能对上号。失败结果额外
 * 说明「这是失败」，避免模型把错误信息当成资料本身。
 */
export function renderToolResult(name: string, ok: boolean, text: string): string {
  const head = ok ? `动作 \`${name}\` 的结果：` : `动作 \`${name}\` 失败：`;
  return `${head}\n${text}`;
}

/**
 * 模型输出无法解析时的催问话术。
 *
 * 用「上一轮」而不用「你刚才」，是因为 `jsonMode` 下模型看到的是一条 user 消息，
 * 措辞要对得上它的视角。这里**不复述格式全文**：格式已经在 system 里，重复只会
 * 稀释它；只提醒「必须是 JSON」与两个动作的写法。
 */
export function renderRepairHint(tools: readonly ToolSpec[]): string {
  const example = tools[0]?.name ?? 'read_file';
  return [
    '上一轮输出无法解析。请只输出一个 JSON 对象，不要代码块、不要解释文字。',
    `需要资料：{"action":"${example}","args":{…}}；能回答：{"action":"${FINAL_ACTION}","answer":"…"}。`,
  ].join('\n');
}

/**
 * 工具轮次用完时的催收话术：要求模型立刻给答案，不许再要资料。
 *
 * 用「必须」而不是「请」，因为这是最后一轮，模型再要资料也没有下一轮去执行了，
 * 只能变成一次失败。把它说成硬约束，模型更愿意基于现有资料作答。
 */
export function renderFinalRoundHint(): string {
  return `已经没有更多轮次可以查询资料了。必须现在输出 {"action":"${FINAL_ACTION}","answer":"…"}，基于已有资料作答；资料不足就直接说明。`;
}
