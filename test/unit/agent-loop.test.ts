/**
 * agent 循环的单测：协议解析、轮次/字节闸、失败收口。
 *
 * 为什么这些断言重要：这一层会被四条追问路径共用，任何一条边界失效都不会让
 * 编译失败，只会让「模型少写一个字段」变成一次真实扣费的重试，或让「读整个文件」
 * 顶穿输入侧 8192 token 的硬闸（那时是**抛错**，整次追问作废）。
 *
 * 测试全部用假 `complete` / 假 `execute`，不碰网络、不碰 vscode。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseAgentAction } from '../../src/core/agent/action.ts';
import { runAgentLoop, DEFAULT_MAX_ROUNDS, DEFAULT_MAX_TOOL_CHARS } from '../../src/core/agent/loop.ts';
import { renderFinalRoundHint, renderProtocol, renderToolCatalog, renderToolResult } from '../../src/core/agent/prompt.ts';
import type { AgentLoopDeps, AgentLoopInput } from '../../src/core/agent/loop.ts';
import type { ToolSpec } from '../../src/core/agent/types.ts';
import type { CompletionResult } from '../../src/core/llm/client.ts';
import { BudgetExhaustedError } from '../../src/core/budget-port.ts';
import { GatewayError } from '../../src/core/llm/errors.ts';
import type { Logger } from '../../src/core/log.ts';

/** 记录全部日志事件的假 logger（断言不抛错、事件名正确）。 */
function fakeLogger(): Logger & { events: string[] } {
  const events: string[] = [];
  const record = (event: string) => { events.push(event); };
  return { events, debug: record, info: record, warn: record, error: record };
}

/** 构造一次成功的网关响应。 */
function ok(text: string): CompletionResult {
  return {
    text,
    usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
    responseModel: 'test-model',
    latencyMs: 1,
    finishReason: 'stop',
    upstreamMs: null,
  };
}

/** 每次调用返回下一个预设响应；用尽后抛错（测试写错时立刻暴露）。 */
function scripted(responses: readonly (string | Error)[]): {
  complete: AgentLoopDeps['complete'];
  calls: string[][];
} {
  const calls: string[][] = [];
  let index = 0;
  return {
    calls,
    complete: async (options) => {
      calls.push(options.messages.map((message) => `${message.role}:${message.content}`));
      const next = responses[index++];
      if (next === undefined) throw new Error(`脚本只有 ${responses.length} 条响应，却发起了第 ${index} 次请求`);
      if (next instanceof Error) throw next;
      return ok(next);
    },
  };
}

const READ_FILE: ToolSpec = {
  name: 'read_file',
  description: '读取工作区内的文件片段',
  parameters: { path: '相对路径', start: '起始行', end: '结束行' },
};

const FIND_CALLERS: ToolSpec = {
  name: 'find_callers',
  description: '查找调用者',
  parameters: { path: '相对路径', line: '行号' },
};

const TOOLS: readonly ToolSpec[] = [READ_FILE, FIND_CALLERS];

function makeDeps(overrides: Partial<AgentLoopDeps> = {}): AgentLoopDeps {
  return {
    complete: async () => ok('{"action":"answer","answer":"默认答案"}'),
    execute: async () => ({ ok: true, text: '默认工具结果' }),
    tools: TOOLS,
    logger: fakeLogger(),
    modelName: 'test-model',
    ...overrides,
  };
}

function makeInput(overrides: Partial<AgentLoopInput> = {}): AgentLoopInput {
  return {
    system: '系统提示',
    user: '问题：谁调用它？',
    signal: new AbortController().signal,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 一、协议解析                                                         */
/* ------------------------------------------------------------------ */

test('parseAgentAction：识别工具动作、答案动作、省略 action 的答案', () => {
  assert.deepEqual(parseAgentAction('{"action":"read_file","args":{"path":"a.cpp"}}'), {
    action: 'read_file', args: { path: 'a.cpp' }, answer: '',
  });
  assert.deepEqual(parseAgentAction('{"action":"answer","answer":" 它把缓冲区领走 "}'), {
    action: 'answer', args: {}, answer: '它把缓冲区领走',
  });
  // 省略 action 但给了答案：模型在能答时最常省这一步。
  assert.deepEqual(parseAgentAction('{"answer":"结论"}'), {
    action: 'answer', args: {}, answer: '结论',
  });
});

test('parseAgentAction：剥掉 ```json 围栏后仍能解析', () => {
  const raw = '```json\n{"action":"answer","answer":"围栏里的答案"}\n```';
  assert.equal(parseAgentAction(raw)?.answer, '围栏里的答案');
});

test('parseAgentAction：args 缺失或不是对象时按空对象处理，交给执行器报缺参', () => {
  assert.deepEqual(parseAgentAction('{"action":"read_file"}')?.args, {});
  assert.deepEqual(parseAgentAction('{"action":"read_file","args":[1,2]}')?.args, {});
});

test('parseAgentAction：非法输入一律返回 null，绝不抛错', () => {
  for (const raw of ['', '不是 JSON', '[]', 'null', '42', '"字符串"', '{"action":""}', '{"action":123}', '{"action":"answer","answer":"   "}']) {
    assert.equal(parseAgentAction(raw), null, `应返回 null：${raw}`);
  }
});

/* ------------------------------------------------------------------ */
/* 二、prompt 片段                                                      */
/* ------------------------------------------------------------------ */

test('renderProtocol：答案动作与工具名都出现在协议里，且强调资料不足要直说', () => {
  const protocol = renderProtocol(TOOLS);
  assert.match(protocol, /"action":"answer"/);
  assert.match(protocol, /`read_file`/);
  assert.match(protocol, /`find_callers`/);
  assert.match(protocol, /不要猜测/);
});

test('renderToolCatalog：无工具时返回空串，不产生半截标题', () => {
  assert.equal(renderToolCatalog([]), '');
  assert.match(renderToolCatalog([READ_FILE]), /可用动作/);
});

test('renderToolResult：成功与失败用不同措辞，避免模型把报错当资料', () => {
  assert.match(renderToolResult('read_file', true, '源码'), /read_file` 的结果/);
  assert.match(renderToolResult('read_file', false, '无权访问'), /失败/);
});

test('renderFinalRoundHint：明确要求输出 answer 动作', () => {
  assert.match(renderFinalRoundHint(), /"action":"answer"/);
});

/* ------------------------------------------------------------------ */
/* 三、循环主路径                                                       */
/* ------------------------------------------------------------------ */

test('首轮直接作答：不执行任何工具，toolCalls 为 0', async () => {
  const { complete } = scripted(['{"action":"answer","answer":"它是缓冲区管理器。"}']);
  const result = await runAgentLoop(makeInput(), makeDeps({ complete }));
  assert.deepEqual(result, { kind: 'ok', answer: '它是缓冲区管理器。', toolCalls: 0 });
});

test('先要资料再作答：执行工具一次，结果回填进下一轮 user 消息', async () => {
  const { complete, calls } = scripted([
    '{"action":"read_file","args":{"path":"a.cpp","start":10,"end":20}}',
    '{"action":"answer","answer":"第 12 行返回缓冲区。"}',
  ]);
  const executed: { name: string; args: Readonly<Record<string, unknown>> }[] = [];
  const result = await runAgentLoop(makeInput(), makeDeps({
    complete,
    execute: async (name, args) => {
      executed.push({ name, args });
      return { ok: true, text: 'int Foo() { return buf_; } // 第 12 行' };
    },
  }));
  assert.deepEqual(result, { kind: 'ok', answer: '第 12 行返回缓冲区。', toolCalls: 1 });
  assert.equal(executed.length, 1);
  assert.equal(executed[0]?.name, 'read_file');
  // 第二次请求里必须带上工具结果，且带动作名，模型才分得清。
  assert.match(calls[1]?.join('\n') ?? '', /read_file` 的结果/);
  assert.match(calls[1]?.join('\n') ?? '', /第 12 行/);
});

test('连查两次：每次工具结果都进历史，轮次递增', async () => {
  const { complete } = scripted([
    '{"action":"read_file","args":{"path":"a.cpp"}}',
    '{"action":"find_callers","args":{"path":"a.cpp","line":12}}',
    '{"action":"answer","answer":"被 Run() 调用。"}',
  ]);
  const names: string[] = [];
  const result = await runAgentLoop(makeInput(), makeDeps({
    complete,
    execute: async (name) => { names.push(name); return { ok: true, text: `${name} 的结果` }; },
  }));
  assert.deepEqual(result, { kind: 'ok', answer: '被 Run() 调用。', toolCalls: 2 });
  assert.deepEqual(names, ['read_file', 'find_callers']);
});

/* ------------------------------------------------------------------ */
/* 四、坏格式与未知动作                                                 */
/* ------------------------------------------------------------------ */

test('偶发一次坏格式：催问后继续，不算失败', async () => {
  const { complete, calls } = scripted([
    '我直接说答案：它是缓冲区管理器。',
    '{"action":"answer","answer":"它是缓冲区管理器。"}',
  ]);
  const result = await runAgentLoop(makeInput(), makeDeps({ complete }));
  assert.equal(result.kind, 'ok');
  assert.match(calls[1]?.join('\n') ?? '', /无法解析/);
});

test('连续两次坏格式：收口成失败，不再继续扣费', async () => {
  const { complete, calls } = scripted(['不是 JSON', '还不是 JSON']);
  const result = await runAgentLoop(makeInput(), makeDeps({ complete }));
  assert.equal(result.kind, 'failed');
  assert.match(result.kind === 'failed' ? result.message : '', /无法解析/);
  assert.equal(calls.length, 2, '第二次坏格式之后不应再发请求');
});

test('模型编了不存在的动作名：回填可选清单后继续，不计入 toolCalls', async () => {
  const { complete, calls } = scripted([
    '{"action":"delete_everything","args":{}}',
    '{"action":"answer","answer":"好，不删了。"}',
  ]);
  const result = await runAgentLoop(makeInput(), makeDeps({ complete }));
  assert.deepEqual(result, { kind: 'ok', answer: '好，不删了。', toolCalls: 0 });
  const second = calls[1]?.join('\n') ?? '';
  assert.match(second, /没有名为/);
  assert.match(second, /read_file/);
});

/* ------------------------------------------------------------------ */
/* 五、三条安全边界                                                     */
/* ------------------------------------------------------------------ */

test('轮数上限：到上限后追加「必须回答」，模型仍要资料则收口', async () => {
  // maxRounds=1 时：round 0 可查，round 1 是最后一轮（只许作答）。
  const { complete, calls } = scripted([
    '{"action":"read_file","args":{}}',
    '{"action":"read_file","args":{}}',
  ]);
  const result = await runAgentLoop(makeInput(), makeDeps({ complete, maxRounds: 1 }));
  assert.equal(result.kind, 'failed');
  assert.match(result.kind === 'failed' ? result.message : '', /资料过多/);
  assert.match(calls[1]?.join('\n') ?? '', /没有更多轮次/);
});

test('轮数上限：最后一轮模型配合作答时成功，toolCalls 只算真正执行的', async () => {
  const { complete } = scripted([
    '{"action":"read_file","args":{}}',
    '{"action":"answer","answer":"就这些资料也够了。"}',
  ]);
  const result = await runAgentLoop(makeInput(), makeDeps({ complete, maxRounds: 1 }));
  assert.deepEqual(result, { kind: 'ok', answer: '就这些资料也够了。', toolCalls: 1 });
});

test('字节闸：超长工具结果被截断并注明，防止顶穿输入侧 token 硬闸', async () => {
  const huge = 'x'.repeat(DEFAULT_MAX_TOOL_CHARS * 2);
  const { complete, calls } = scripted([
    '{"action":"read_file","args":{}}',
    '{"action":"answer","answer":"看完了。"}',
  ]);
  await runAgentLoop(makeInput(), makeDeps({
    complete,
    maxToolChars: 100,
    execute: async () => ({ ok: true, text: huge }),
  }));
  const second = calls[1]?.join('\n') ?? '';
  assert.match(second, /结果过长，已截断/);
  assert.ok(!second.includes(huge), '截断后不应还包含整段原文');
});

test('字节闸：按码点截断，不会切出半个字符', async () => {
  const { complete, calls } = scripted([
    '{"action":"read_file","args":{}}',
    '{"action":"answer","answer":"ok"}',
  ]);
  await runAgentLoop(makeInput(), makeDeps({
    complete,
    maxToolChars: 3,
    execute: async () => ({ ok: true, text: '😀😀😀😀😀' }),
  }));
  const second = calls[1]?.join('\n') ?? '';
  // 代理对完整，不出现替换字符。
  assert.ok(!second.includes('�'), '不应出现半个字符导致的替换符');
  assert.match(second, /😀/);
});

test('工具执行抛错：翻成失败结果回填，循环继续（除非用户已取消）', async () => {
  const { complete, calls } = scripted([
    '{"action":"read_file","args":{}}',
    '{"action":"answer","answer":"读不到就按材料说。"}',
  ]);
  const result = await runAgentLoop(makeInput(), makeDeps({
    complete,
    execute: async () => { throw new Error('文件不存在'); },
  }));
  assert.equal(result.kind, 'ok');
  assert.match(calls[1]?.join('\n') ?? '', /文件不存在/);
});

test('工具执行时用户取消：立刻收口成取消，不继续下一轮', async () => {
  const controller = new AbortController();
  const { complete, calls } = scripted(['{"action":"read_file","args":{}}']);
  const result = await runAgentLoop(makeInput({ signal: controller.signal }), makeDeps({
    complete,
    execute: async () => { controller.abort(); throw new Error('aborted'); },
  }));
  assert.equal(result.kind, 'failed');
  assert.match(result.kind === 'failed' ? result.message : '', /取消/);
  assert.equal(calls.length, 1);
});

/* ------------------------------------------------------------------ */
/* 六、网关失败与取消                                                   */
/* ------------------------------------------------------------------ */

test('网关失败：用 GatewayError 的中文说明收口，不抛异常', async () => {
  const { complete } = scripted([new GatewayError('rate-limit', 'too many', { retryable: true })]);
  const result = await runAgentLoop(makeInput(), makeDeps({ complete }));
  assert.equal(result.kind, 'failed');
  assert.match(result.kind === 'failed' ? result.message : '', /限流/);
});

test('中间轮次额度用完：原样透出 budget 的文案（点名配置项），不盖成通用兜底', async () => {
  // 选区路径在 `complete` 包装里判额度，所以「额度用完」会在循环中途抛出来。
  const { complete, calls } = scripted([
    '{"action":"read_file","args":{"path":"a.cpp"}}',
    '{"action":"answer","answer":"不该走到这里"}',
  ]);
  let round = 0;
  const result = await runAgentLoop(makeInput(), makeDeps({
    complete: async (options) => {
      round += 1;
      if (round === 2) {
        throw new BudgetExhaustedError({ reason: 'day-limit', remainingDay: 0, remainingMonth: 10, resetInMs: 3_600_000 });
      }
      return complete(options);
    },
  }));
  assert.equal(result.kind, 'failed');
  const message = result.kind === 'failed' ? result.message : '';
  assert.match(message, /hoverAi\.dailyCallLimit/, '必须保留点名配置项的原文');
  assert.doesNotMatch(message, /模型服务返回了异常结果/, '不应被通用兜底覆盖');
  assert.equal(calls.length, 1, '第二次先抛额度异常，没有真的发起网关请求');
});

test('入口即取消：不发起任何请求', async () => {
  const controller = new AbortController();
  controller.abort();
  const { complete, calls } = scripted([]);
  const result = await runAgentLoop(makeInput({ signal: controller.signal }), makeDeps({ complete }));
  assert.equal(result.kind, 'failed');
  assert.equal(calls.length, 0);
});

test('logger 自身抛错不影响追问结果', async () => {
  const throwingLogger: Logger = {
    debug: () => { throw new Error('log 坏了'); },
    info: () => { throw new Error('log 坏了'); },
    warn: () => { throw new Error('log 坏了'); },
    error: () => { throw new Error('log 坏了'); },
  };
  const { complete } = scripted(['{"action":"answer","answer":"照常作答。"}']);
  const result = await runAgentLoop(makeInput(), makeDeps({ complete, logger: throwingLogger }));
  assert.deepEqual(result, { kind: 'ok', answer: '照常作答。', toolCalls: 0 });
});

test('无工具时协议段为空：user 里不出现动作清单', async () => {
  const { complete, calls } = scripted(['{"action":"answer","answer":"不需要资料。"}']);
  await runAgentLoop(makeInput(), makeDeps({ complete, tools: [] }));
  assert.doesNotMatch(calls[0]?.join('\n') ?? '', /可用动作|动作名只能是/);
});

test('默认上限与网关层 id：不传 layerId 时请求体里没有这个键', async () => {
  assert.equal(DEFAULT_MAX_ROUNDS, 4);
  assert.equal(DEFAULT_MAX_TOOL_CHARS, 2400);
  const { complete } = scripted(['{"action":"answer","answer":"x"}']);
  let sawLayerId: unknown = '未发送';
  await runAgentLoop(makeInput(), makeDeps({
    complete: async (options) => {
      sawLayerId = 'layerId' in options ? options.layerId : '未发送';
      const r = await complete(options);
      return r;
    },
  }));
  assert.equal(sawLayerId, '未发送');
});

/* ------------------------------------------------------------------ */
/* 七、每轮守卫 beforeCall（判额度 + 记账）                              */
/* ------------------------------------------------------------------ */

test('beforeCall：每次真实请求之前调用一次，轮次与请求数一致（含最后一轮催答）', async () => {
  // 两轮工具 + 最后一轮作答：3 次 complete，应记 3 笔。
  const { complete } = scripted([
    '{"action":"read_file","args":{"path":"a.cpp"}}',
    '{"action":"find_callers","args":{"path":"a.cpp","line":1}}',
    '{"action":"answer","answer":"查完了。"}',
  ]);
  const order: string[] = [];
  const result = await runAgentLoop(makeInput(), makeDeps({
    complete: async (options) => {
      order.push('complete');
      return complete(options);
    },
    beforeCall: () => { order.push('onCall'); },
    maxRounds: 2,
  }));
  assert.deepEqual(result, { kind: 'ok', answer: '查完了。', toolCalls: 2 });
  assert.deepEqual(order, ['onCall', 'complete', 'onCall', 'complete', 'onCall', 'complete']);
});

test('beforeCall：坏格式催问的那一轮也要记（它同样是一次网关调用）', async () => {
  const { complete } = scripted([
    '不是 JSON',
    '{"action":"answer","answer":"这次对了。"}',
  ]);
  let calls = 0;
  const result = await runAgentLoop(makeInput(), makeDeps({
    complete,
    beforeCall: () => { calls += 1; },
  }));
  assert.equal(result.kind, 'ok');
  assert.equal(calls, 2);
});

test('beforeCall：网关抛错时它已记过这一笔（请求确实发出去了）', async () => {
  const { complete } = scripted([new GatewayError('rate-limit', 'too many', { retryable: true })]);
  let calls = 0;
  const result = await runAgentLoop(makeInput(), makeDeps({
    complete,
    beforeCall: () => { calls += 1; },
  }));
  assert.equal(result.kind, 'failed');
  assert.equal(calls, 1);
});

test('beforeCall：入口即取消时一次都不调用', async () => {
  const controller = new AbortController();
  controller.abort();
  const { complete, calls } = scripted([]);
  let recorded = 0;
  await runAgentLoop(makeInput({ signal: controller.signal }), makeDeps({
    complete,
    beforeCall: () => { recorded += 1; },
  }));
  assert.equal(calls.length, 0);
  assert.equal(recorded, 0);
});

test('beforeCall：抛错即终止，不发出任何请求，且额度文案原样给用户', async () => {
  // 这是护栏在循环中途生效的唯一方式：吞掉异常就等于「额度用完了还继续发请求」。
  const { complete, calls } = scripted([]);
  const verdict = { reason: 'day-limit' as const, remainingDay: 0, remainingMonth: 100, resetInMs: 3_600_000 };
  const result = await runAgentLoop(makeInput(), makeDeps({
    complete,
    beforeCall: () => { throw new BudgetExhaustedError(verdict); },
  }));
  assert.equal(result.kind, 'failed');
  assert.match(result.kind === 'failed' ? result.message : '', /额度|上限|明日|重置/);
  assert.equal(calls.length, 0, '守卫抛错后不得再发请求');
});

test('beforeCall：第二轮额度耗尽时只发出第一轮，并透出额度文案', async () => {
  const { complete, calls } = scripted([
    '{"action":"read_file","args":{"path":"a.cpp"}}',
    '{"action":"answer","answer":"不该走到这里。"}',
  ]);
  let round = 0;
  const result = await runAgentLoop(makeInput(), makeDeps({
    complete,
    beforeCall: () => {
      round += 1;
      if (round === 2) throw new BudgetExhaustedError({ reason: 'day-limit', remainingDay: 0, remainingMonth: 100, resetInMs: 3_600_000 });
    },
  }));
  assert.equal(result.kind, 'failed');
  assert.equal(calls.length, 1, '第二轮被拦住，不应继续扣费');
});
