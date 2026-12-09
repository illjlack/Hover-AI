/**
 * 追问接线的**开关语义**测试：`hoverAi.followupTools` 关掉时逐字节回到旧路径，
 * 打开时走 agent 循环。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么这条测试必须存在
 * ─────────────────────────────────────────────────────────────────────────
 * 开关的失败形态是「看起来换了、其实没换」或「看起来没换、其实多发了请求」：
 * - 关掉时若不慎把空 `agent` 传下去，`runFollowup` 会因为 `agent !== undefined`
 *   走循环——请求体多出协议段，变成一次**不同**的请求，缓存与评估都对不上；
 * - 打开时若只在入口记一笔账，中间轮次漏记，护栏对最贵的入口失效。
 * 两条都不会让编译失败，只能靠数请求 / 数记账钉住。
 *
 * 手法：
 * - `runFollowup` 用**真实执行器**，`complete` 换成可数的假网关——数出来的就是
 *   「真的发了几次请求」，不是适配层被调了几次；
 * - `createAgentTools` 用**真实实现**，只把 `vscode` 换成桩模块；
 * - `createFollowupRequester` 的其余依赖（源码 / 抽取 / 令牌）都是窄接口，直接给假桩。
 *
 * 选区路径（`askCodeAnalysis`）不经过 vscode，直接在纯 Node 下测，见文件末尾。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/* ------------------------------------------------------------------ */
/* 0. vscode 桩：只放 `workspace.isTrusted` 等 agent-tools 会用到的成员   */
/* ------------------------------------------------------------------ */

/**
 * 桩模块。
 *
 * `agent-tools.ts` 在模块顶层只读 `vscode` 的**类型**（`import * as vscode`），
 * 运行时用到 `workspace.isTrusted` / `workspace.workspaceFolders` / `Uri.joinPath`。
 * 本文件的用例都在「未信任」或「路径非法」的分支上结束，不会真的读文件；即使
 * 走到 `stat`，桩也会拒绝，工具把异常翻成 `{ ok: false }`——这正是被测行为。
 */
const VSCODE_STUB = `export const workspace = {
  isTrusted: true,
  workspaceFolders: undefined,
  getWorkspaceFolder: () => undefined,
  fs: { stat: async () => { throw new Error('stub: no fs'); } },
  openTextDocument: async () => { throw new Error('stub: no document'); },
};
export const Uri = {
  file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => 'file://' + p }),
  joinPath: (base, ...parts) => {
    const fsPath = [base.fsPath, ...parts].join('/');
    return { fsPath, path: fsPath, scheme: 'file', toString: () => 'file://' + fsPath };
  },
};
export const commands = { executeCommand: async () => undefined };
export default { workspace, Uri, commands };`;

const VSCODE_STUB_URL = 'data:text/javascript,' + encodeURIComponent(VSCODE_STUB);
const VSCODE_STUB_HOOK =
  'data:text/javascript,' +
  encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: ${JSON.stringify(VSCODE_STUB_URL)}, shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`);

register(VSCODE_STUB_HOOK);

/** 延迟 import：仓库按 CJS 做类型检查，顶层 await 会报 TS1309。 */
const adaptersPromise = import('../../src/vscode/adapters.ts');
const followupCorePromise = import('../../src/core/followup.ts');
const codeAnalysisPromise = import('../../src/core/code-analysis.ts');
const agentToolsPromise = import('../../src/vscode/agent-tools.ts');

/* ------------------------------------------------------------------ */
/* 1. 测试替身                                                         */
/* ------------------------------------------------------------------ */

/** 最小的 `PanelSymbol`（适配层只读 name / relPath / line / symbolId）。 */
function makeSymbol() {
  return {
    symbolId: 'src/main.cpp||Consume',
    name: 'Consume',
    subtitle: '',
    relPath: 'src/main.cpp',
    line: 12,
    bodyHash: null,
  };
}

/** 记录事件的 logger。 */
function makeLogger() {
  const events: { level: string; event: string; fields?: Record<string, unknown> }[] = [];
  const record = (level: string) => (event: string, fields?: Record<string, unknown>) => {
    events.push({ level, event, ...(fields !== undefined ? { fields } : {}) });
  };
  return { events, debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
}

/** 一次固定的 `CompletionResult`。 */
function completion(text: string) {
  return {
    text,
    usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
    responseModel: 'fake-model',
    latencyMs: 1,
    finishReason: 'stop',
    upstreamMs: null,
  };
}

/**
 * 记录所有请求的假网关，按脚本依次返回。
 *
 * 用尽脚本时抛错而不是给默认值：多发的请求必须让用例红，而不是被一个宽容的桩掩盖。
 */
function scriptedGateway(responses: readonly string[]) {
  const calls: { messages: { role: string; content: string }[]; layerId?: string }[] = [];
  let index = 0;
  return {
    calls,
    complete: async (options: { messages: { role: string; content: string }[]; layerId?: string }) => {
      calls.push(options);
      const next = responses[index++];
      if (next === undefined) throw new Error(`脚本只有 ${responses.length} 条响应，却发起了第 ${index} 次请求`);
      return completion(next);
    },
  };
}

/** 记录调用的配额护栏（只数 `record`，`check` 恒允许）。 */
function countingBudget() {
  const records: string[] = [];
  return {
    records,
    guard: {
      check: () => ({ allowed: true as const, remainingDay: 100, remainingMonth: 1000, resetInMs: 0 }),
      record: (kind: string) => { records.push(kind); },
    },
  };
}

/** 假 `extractSymbol`：返回一个够用的 `SymbolContext`。 */
function fakeExtract() {
  return (() => ({
    name: 'Consume',
    kind: 'method',
    signature: 'bool Consume()',
    codeBody: '{ return 0; }',
  })) as never;
}

/** 组装 `createFollowupRequester` 的依赖。 */
function makeDeps(gateway: ReturnType<typeof scriptedGateway>, overrides: Record<string, unknown> = {}) {
  const logger = makeLogger();
  const base = {
    source: async () => 'bool Consume() { return 0; }',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    getConfig: () => ({ runtime: { model: 'fake-model' }, followupTools: true }),
    getToken: async () => 'test-token',
    logger,
    prev: { get: () => ({ l0: null, l1: null }), recordL0() {}, recordL1() {}, size: 0 },
    extract: fakeExtract(),
    // The symbol test fixture has no real editor. Inject the same narrow capability shape;
    // actual canonical-path checks and provider integration run in reading-context.test.ts.
    readingTools: () => ({tools:[{name:'selection_definition',parameters:{symbol:'选区标识符'},description:'受限定义'}],
      execute:async()=>({ok:false,text:'没有可用定义。'}),maxRounds:2}),
    ...overrides,
  };
  return { deps: base, logger };
}

/** 真 `runFollowup` + 假网关：适配层传给 run 的 complete 被换成可数的假桩。 */
function runWithGateway(gateway: ReturnType<typeof scriptedGateway>) {
  return async (input: unknown, deps: Record<string, unknown>) => {
    const { runFollowup } = await followupCorePromise;
    return runFollowup(input as never, { ...deps, complete: gateway.complete } as never);
  };
}

/* ------------------------------------------------------------------ */
/* 2. 开关关闭：逐字节走旧路径                                         */
/* ------------------------------------------------------------------ */

test('followupTools=false：只发 1 次请求，消息里没有动作协议与工具清单', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = scriptedGateway([JSON.stringify({ answer: '它先把可用帧数清零。' })]);
  const { deps } = makeDeps(gateway, {
    run: runWithGateway(gateway),
    getConfig: () => ({ runtime: { model: 'fake-model' }, followupTools: false }),
  });
  const request = createFollowupRequester(deps as never);

  const answer = await request(makeSymbol(), '它为什么先清零？', [], new AbortController().signal);

  assert.equal(answer, '它先把可用帧数清零。');
  assert.equal(gateway.calls.length, 1, '关闭后必须仍是单轮请求');
  const sent = JSON.stringify(gateway.calls[0]);
  assert.ok(!sent.includes('"action"'), '关闭后不应出现动作协议');
  assert.ok(!sent.includes('可用动作'), '关闭后不应出现工具清单');
  assert.ok(!sent.includes('read_file'), '关闭后不应出现任何工具名');
});

test('followupTools=false：入口仍记一笔账（旧路径的记账点不变）', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = scriptedGateway([JSON.stringify({ answer: 'ok' })]);
  const budget = countingBudget();
  const { deps } = makeDeps(gateway, {
    run: runWithGateway(gateway),
    budget: budget.guard,
    getConfig: () => ({ runtime: { model: 'fake-model' }, followupTools: false }),
  });
  await createFollowupRequester(deps as never)(makeSymbol(), '它做什么？', [], new AbortController().signal);
  assert.deepEqual(budget.records, ['interactive']);
});

/* ------------------------------------------------------------------ */
/* 3. 开关打开：走循环，按轮次记账                                     */
/* ------------------------------------------------------------------ */

test('followupTools=true：模型要资料 → 循环执行工具 → 每轮都记一笔账', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = scriptedGateway([
    // 越界路径：工具必然返回 `{ok:false}`，回填里带「失败」与中文原因——用例不依赖
    // 文件系统，也不依赖 vscode 桩能否读文件。
    '{"action":"selection_definition","args":{"path":"/etc/passwd","symbol":"other"}}',
    '{"action":"answer","answer":"第 12 行返回缓冲区。"}',
  ]);
  const budget = countingBudget();
  const { deps } = makeDeps(gateway, {
    run: runWithGateway(gateway),
    budget: budget.guard,
  });
  const request = createFollowupRequester(deps as never);

  const answer = await request(makeSymbol(), '它为什么先清零？', [], new AbortController().signal);

  assert.equal(answer, '第 12 行返回缓冲区。');
  assert.equal(gateway.calls.length, 2, '一次工具调用 + 一次作答 = 2 次网关请求');
  // 首轮 user 里带协议；工具结果进入第二轮的历史。
  assert.match(gateway.calls[0]?.messages.map((m) => m.content).join('\n') ?? '', /动作名只能是/);
  assert.match(gateway.calls[1]?.messages.map((m) => m.content).join('\n') ?? '', /动作 `selection_definition` 失败/);
  // 每轮一次，且只在循环里记（入口那笔被跳过）。
  assert.deepEqual(budget.records, ['interactive', 'interactive']);
});

test('followupTools=true：首轮直接作答时只有 1 次请求、1 笔账', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = scriptedGateway(['{"action":"answer","answer":"不用查也能答。"}']);
  const budget = countingBudget();
  const { deps } = makeDeps(gateway, { run: runWithGateway(gateway), budget: budget.guard });
  const answer = await createFollowupRequester(deps as never)(makeSymbol(), '它做什么？', [], new AbortController().signal);
  assert.equal(answer, '不用查也能答。');
  assert.equal(gateway.calls.length, 1);
  assert.deepEqual(budget.records, ['interactive']);
});

test('followupTools=true：跑题判定仍在循环之前（不花网关调用、不记账）', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = scriptedGateway([]);
  const budget = countingBudget();
  const { deps } = makeDeps(gateway, { run: runWithGateway(gateway), budget: budget.guard });
  // 跑题判定要求「无标识符、不含符号名、≤4 个汉字」三条同时成立（`looksOffTopic`）。
  const answer = await createFollowupRequester(deps as never)(makeSymbol(), '天气如何', [], new AbortController().signal);
  assert.match(answer, /没有直接关系/);
  assert.equal(gateway.calls.length, 0);
  assert.deepEqual(budget.records, []);
});

/* ------------------------------------------------------------------ */
/* 4. 选区追问（askCodeAnalysis）：同一个开关的另一条路径               */
/* ------------------------------------------------------------------ */

const ANALYSIS = {
  kind: 'selection' as const,
  subtitle: 'main.cpp:7',
  material: 'return value;',
  range: { start: 7, end: 7 },
};
const EXPLANATION = { reading: { summary: '返回当前值', steps: [], variables: [] } };

test('askCodeAnalysis：不传 agent 时逐字节保持单轮（1 次请求、无协议段）', async () => {
  const { askCodeAnalysis } = await codeAnalysisPromise;
  const gateway = scriptedGateway([JSON.stringify({ answer: '第 7 行返回当前值。' })]);
  const answer = await askCodeAnalysis(
    ANALYSIS, EXPLANATION, '它返回什么？', [], gateway.complete as never, new AbortController().signal,
  );
  assert.equal(answer, '第 7 行返回当前值。');
  assert.equal(gateway.calls.length, 1);
  assert.ok(!JSON.stringify(gateway.calls[0]).includes('"action"'));
});

test('askCodeAnalysis：传 agent 时走循环，工具轮次真实发出', async () => {
  const { askCodeAnalysis } = await codeAnalysisPromise;
  const { createAgentTools } = await agentToolsPromise;
  const gateway = scriptedGateway([
    '{"action":"list_symbols","args":{"path":"src/main.cpp"}}',
    '{"action":"answer","answer":"根据符号表，它在第 7 行。"}',
  ]);
  const budget = countingBudget();
  const answer = await askCodeAnalysis(
    ANALYSIS, EXPLANATION, '它返回什么？', [], gateway.complete as never, new AbortController().signal,
    { ...createAgentTools({ syntax: async () => null }), beforeCall: () => budget.records.push('interactive') },
  );
  assert.equal(answer, '根据符号表，它在第 7 行。');
  assert.equal(gateway.calls.length, 2);
  assert.deepEqual(budget.records, ['interactive', 'interactive']);
});

/* ------------------------------------------------------------------ */
/* 5. 工具桩确实被调用：确认「打开」是真的打开，而不是协议段摆设         */
/* ------------------------------------------------------------------ */

test('followupTools=true：执行器被真实调用（这里查一个越界路径，应得到失败回填而不是崩溃）', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = scriptedGateway([
    '{"action":"selection_definition","args":{"path":"/etc/passwd","symbol":"other"}}',
    '{"action":"answer","answer":"读不到外部文件，按材料作答。"}',
  ]);
  const { deps } = makeDeps(gateway, { run: runWithGateway(gateway) });
  const answer = await createFollowupRequester(deps as never)(makeSymbol(), '它做什么？', [], new AbortController().signal);

  assert.equal(answer, '读不到外部文件，按材料作答。');
  const second = gateway.calls[1]?.messages.map((m) => m.content).join('\n') ?? '';
  assert.match(second, /动作 `selection_definition` 失败/, '越界路径必须被工具拒绝并把中文原因回填');
});

test('askCodeAnalysis：循环中途失败时抛出的 Error 带中文原因，不是 undefined', async () => {
  // 选区路径的失败契约是「原样上抛」。若循环失败时不带 Error，
  // 面板会显示「请求失败：undefined」，用户看不到真正的原因。
  const { askCodeAnalysis } = await codeAnalysisPromise;
  const { createAgentTools } = await agentToolsPromise;
  const gateway = scriptedGateway(['{"action":"delete_everything","args":{}}', '坏格式', '还是坏格式']);
  await assert.rejects(
    () => askCodeAnalysis(
      ANALYSIS, EXPLANATION, '它返回什么？', [], gateway.complete as never,
      new AbortController().signal, createAgentTools({ syntax: async () => null }),
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error, '必须抛 Error 实例，不能是 undefined');
      assert.ok((err as Error).message.length > 0, '错误消息不能为空');
      assert.ok(!(err as Error).message.includes('undefined'));
      return true;
    },
  );
});

test('symbol follow-up does not send collected evidence after access was revoked',async()=>{
  let allowed=true;
  const gateway=scriptedGateway(['{"action":"selection_definition","args":{"symbol":"Consume"}}']);
  const {deps}=makeDeps(gateway,{
    run:runWithGateway(gateway),
    readingTools:()=>({tools:[{name:'selection_definition',description:'definition',parameters:{symbol:'name'}}],
      assertCurrent(){if(!allowed)throw Error('lookup revoked');},
      execute:async()=>{allowed=false;return {ok:true,text:'DO_NOT_SEND'};},maxRounds:2}),
  });
  const {createFollowupRequester}=await adaptersPromise;
  await assert.rejects(createFollowupRequester(deps as never)(makeSymbol(),'它返回什么？',[],new AbortController().signal));
  assert.equal(gateway.calls.length,1);assert.doesNotMatch(JSON.stringify(gateway.calls),/DO_NOT_SEND/);
});
