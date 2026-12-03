/**
 * `createFollowupRequester`（`src/vscode/adapters.ts`）接线行为的单测。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 测什么、为什么这样测
 * ─────────────────────────────────────────────────────────────────────────
 * 任务要防的回归有三条，每条都对应一个用户能看到、但单测之外很难发现的失败：
 * 1. **追问没真的打网关**（又变回硬编码占位）：直接断言「网关被调用恰好一次」且
 *    面板拿到的正是网关产出的 `answer`；
 * 2. **没令牌时返回空串而不是报错**：空串在面板上是一行光秃秃的「AI：」，用户
 *    以为模型答了个哑谜，而不是「去配令牌」；
 * 3. **内部错误原文泄漏给用户**：`ECONNRESET` / `client.ts:12` 这类串对刚入职的
 *    读者是噪音。`runFollowup` 的契约是 `failed.message` 恒为中文，本文件把它
 *    端到端钉住。
 *
 * 手法与 `deep-panel-wiring.test.ts` 完全同源：
 * - `'vscode'` 用 `module.register` 解析成空模块（`adapters.ts` 顶部
 *   `import * as vscode`，但被测函数运行时只碰注入依赖）；
 * - 网关用真实 `runFollowup` + 假 `complete` 包装注入：注入的 `run` 就是真实执行器，
 *   只是把它的 `deps.complete` 换成记录入参的假桩——于是「网关被调用一次」是真的在
 *   数网关调用，而不是只数适配层被调了几次；
 * - `extract` 注入假桩返回固定符号，不启动 tree-sitter。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/* ------------------------------------------------------------------ */
/* 0. vscode 空模块桩（手法同 deep-panel-wiring.test.ts）              */
/* ------------------------------------------------------------------ */

const VSCODE_STUB_HOOK =
  'data:text/javascript,' +
  encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: 'data:text/javascript,export default {};', shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`);

register(VSCODE_STUB_HOOK);

/** 延迟 import：仓库按 CJS 做类型检查，顶层 await 会报 TS1309。 */
const adaptersPromise = import('../../src/vscode/adapters.ts');
const followupCorePromise = import('../../src/core/followup.ts');

/* ------------------------------------------------------------------ */
/* 1. 测试替身                                                         */
/* ------------------------------------------------------------------ */

/** 最小 `PanelSymbol`（适配层只读 name / relPath / line / symbolId）。 */
function makeSymbol(overrides: Partial<{ name: string; relPath: string; line: number; symbolId: string }> = {}) {
  return {
    symbolId: overrides.symbolId ?? 'src/main.cpp||Consume',
    name: overrides.name ?? 'Consume',
    subtitle: '',
    relPath: overrides.relPath ?? 'src/main.cpp',
    line: overrides.line ?? 12,
    bodyHash: null,
  };
}

/** 记录调用的内存 logger。 */
function makeLogger() {
  const events: { level: string; event: string; fields?: Record<string, unknown> }[] = [];
  return {
    events,
    debug: (event: string, fields?: Record<string, unknown>) => events.push({ level: 'debug', event, fields }),
    info: (event: string, fields?: Record<string, unknown>) => events.push({ level: 'info', event, fields }),
    warn: (event: string, fields?: Record<string, unknown>) => events.push({ level: 'warn', event, fields }),
    error: (event: string, fields?: Record<string, unknown>) => events.push({ level: 'error', event, fields }),
  };
}

/** 一次固定的合法 `CompletionResult`（L4 只读 `text` 与 usage 等字段）。 */
function makeCompletion(text: string) {
  return {
    text,
    usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
    responseModel: 'fake-model',
    latencyMs: 1,
    finishReason: 'stop',
    upstreamMs: null,
  };
}

/** 记录入参的假网关；`reply` 决定返回还是抛错。 */
function makeGateway(reply: (() => Promise<ReturnType<typeof makeCompletion>>) = async () =>
  makeCompletion(JSON.stringify({ answer: '它先把可用帧数清零，冻结期的新帧因此原地丢弃。', terms: [] }))) {
  const calls: unknown[] = [];
  return {
    calls,
    complete: (options: unknown) => {
      calls.push(options);
      return reply();
    },
  };
}

/** 假 `extractSymbol`：返回一个够用的 `SymbolContext`（适配层只读 name/kind/signature/codeBody）。 */
function fakeExtract() {
  return (() => ({
    name: 'Consume',
    kind: 'method',
    signature: 'bool Consume()',
    codeBody: '{ return 0; }',
  })) as never;
}

/**
 * 组装依赖。默认：真源码、假 syntax 句柄、有令牌、假 extract、真 `runFollowup`
 * 包一层假网关（网关调用因此可数）；各用例按需覆盖。
 */
function makeDeps(overrides: Record<string, unknown> = {}, gateway = makeGateway()) {
  const logger = makeLogger();
  const base = {
    source: async () => 'bool Consume() { return 0; }',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    getConfig: () => ({ runtime: { model: 'fake-model' } }),
    getToken: async () => 'test-token',
    logger,
    prev: { get: () => ({ l0: null, l1: null }), recordL0() {}, recordL1() {}, size: 0 },
    extract: fakeExtract(),
    ...overrides,
  };
  return { deps: base, logger, gateway };
}

/** 真 `runFollowup` + 假网关的注入形态：适配层传给 run 的 complete 被换成可数的假桩。 */
function runWithGateway(gateway: ReturnType<typeof makeGateway>) {
  return async (input: unknown, deps: Record<string, unknown>) => {
    const { runFollowup } = await followupCorePromise;
    const depsWithGateway = { ...deps, complete: gateway.complete };
    return runFollowup(input as never, depsWithGateway as never);
  };
}

/* ------------------------------------------------------------------ */
/* 2. 正常路径：追问 → 网关调用一次 → 返回 answer                       */
/* ------------------------------------------------------------------ */

test('正常路径：追问走真执行器，网关被调用恰好一次，返回网关产出的 answer', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = makeGateway();
  const { deps } = makeDeps({ run: runWithGateway(gateway) });
  const request = createFollowupRequester(deps as never);

  const answer = await request(makeSymbol(), '这个函数为什么先清零？', [], new AbortController().signal);

  assert.equal(gateway.calls.length, 1, '追问必须真的打一次网关（回到硬编码占位会让这条失败）');
  assert.equal(answer, '它先把可用帧数清零，冻结期的新帧因此原地丢弃。');
  // 网关请求必须是 L4 + JSON 模式（`01` §2.0 的按层注入）。
  const sent = gateway.calls[0] as { layerId?: string; jsonMode?: boolean };
  assert.equal(sent.layerId, 'L4');
  assert.equal(sent.jsonMode, true);
});

test('正常路径：符号的 signature / codeBody 来自抽取结果，语言按扩展名判定', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  let captured: { symbol?: { signature?: unknown; codeBody?: unknown; languageId?: unknown } } = {};
  const { deps } = makeDeps({
    run: async (input: { symbol: unknown }) => {
      captured = input as typeof captured;
      return { kind: 'ok', answer: 'ok' };
    },
  });
  const request = createFollowupRequester(deps as never);
  await request(makeSymbol({ relPath: 'src/main.cpp' }), '它做什么？', [], new AbortController().signal);

  assert.equal(captured.symbol?.signature, 'bool Consume()');
  assert.equal(captured.symbol?.codeBody, '{ return 0; }');
  assert.equal(captured.symbol?.languageId, 'cpp');
});

test('正常路径：off-topic 结果同样返回话术 answer（面板一视同仁 appendTurn）', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const { deps } = makeDeps({
    run: async () => ({ kind: 'off-topic', answer: '这个问题和当前符号没有直接关系。' }),
  });
  const request = createFollowupRequester(deps as never);
  const answer = await request(makeSymbol(), '今天天气怎么样', [], new AbortController().signal);
  assert.equal(answer, '这个问题和当前符号没有直接关系。');
});

/* ------------------------------------------------------------------ */
/* 3. 没令牌：抛中文错误，网关一次都不调                                 */
/* ------------------------------------------------------------------ */

test('没令牌：提示配置 AI 连接，且网关未被调用', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = makeGateway();
  const { deps } = makeDeps({ getToken: async () => null, run: runWithGateway(gateway) });
  const request = createFollowupRequester(deps as never);

  await assert.rejects(
    () => request(makeSymbol(), '它做什么？', [], new AbortController().signal),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /配置 AI 连接/);
      return true;
    },
  );
  assert.equal(gateway.calls.length, 0, '没令牌时不得发任何网关请求');
});

/* ------------------------------------------------------------------ */
/* 4. failed → 抛出，消息中文且不泄漏内部串                              */
/* ------------------------------------------------------------------ */

test('网关抛出 ECONNRESET：failed 转成抛出，消息是中文且不含内部串', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = makeGateway(async () => {
    // 模拟底层网络异常：消息里带常见的 Node 内部串与源码路径。
    throw new Error('read ECONNRESET at /repo/src/core/llm/client.ts:12');
  });
  const { deps } = makeDeps({ run: runWithGateway(gateway) });
  const request = createFollowupRequester(deps as never);

  await assert.rejects(
    () => request(makeSymbol(), '它做什么？', [], new AbortController().signal),
    (err: unknown) => {
      assert.ok(err instanceof Error, 'failed 必须以异常形式交给面板的 onRequestFailure');
      const msg = err.message;
      assert.ok(msg.length > 0, '失败消息不能为空');
      assert.ok(/[一-龥]/.test(msg), '失败消息必须是中文');
      assert.ok(!msg.includes('ECONNRESET'), '不得把 ECONNRESET 透给用户');
      assert.ok(!msg.includes('client.ts'), '不得把源码路径透给用户');
      return true;
    },
  );
});

test('failed 结果（直接由假 run 返回）→ 抛出的就是那句 failed.message', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const { deps } = makeDeps({ run: async () => ({ kind: 'failed', message: '网关限流，请稍后重试。' }) });
  const request = createFollowupRequester(deps as never);
  await assert.rejects(
    () => request(makeSymbol(), '它做什么？', [], new AbortController().signal),
    /网关限流，请稍后重试。/,
  );
});

test('用户取消（signal 已 abort）→ 抛 AbortError，面板归一成「已停止」而非错误条', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = makeGateway();
  const { deps } = makeDeps({ run: runWithGateway(gateway) });
  const request = createFollowupRequester(deps as never);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () => request(makeSymbol(), '它做什么？', [], controller.signal),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.name, 'AbortError');
      return true;
    },
  );
  assert.equal(gateway.calls.length, 0, '已 abort 时 runFollowup 的前置检查不应发请求');
});

/* ------------------------------------------------------------------ */
/* 5. 读不到源码 / 找不到符号：明确中文失败                             */
/* ------------------------------------------------------------------ */

test('读不到源码 → 抛中文错误，且不调用 run', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  let ran = false;
  const { deps } = makeDeps({ source: async () => null, run: async () => { ran = true; return { kind: 'ok', answer: 'x' }; } });
  const request = createFollowupRequester(deps as never);
  await assert.rejects(
    () => request(makeSymbol(), '它做什么？', [], new AbortController().signal),
    /读不到该文件/,
  );
  assert.equal(ran, false);
});

test('抽取不到符号 → 抛中文错误，不调用 run', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  let ran = false;
  const { deps } = makeDeps({ extract: (() => null) as never, run: async () => { ran = true; return { kind: 'ok', answer: 'x' }; } });
  const request = createFollowupRequester(deps as never);
  await assert.rejects(
    () => request(makeSymbol(), '它做什么？', [], new AbortController().signal),
    /没有找到可解释的符号/,
  );
  assert.equal(ran, false);
});

/* ------------------------------------------------------------------ */
/* 问题 4：阅读路径的符号身份必须一路上传（跨层）                        */
/* ------------------------------------------------------------------ */

test('问题4：trailFor 给出的历史步骤，其来源与身份真的进了发给模型的内容', async () => {
  const { createFollowupRequester } = await adaptersPromise;
  const gateway = makeGateway();
  const symbol = makeSymbol({ symbolId: 'B', name: 'Current', relPath: 'src/current.cpp', line: 20 });
  const { deps } = makeDeps({
    run: runWithGateway(gateway),
    // 生产里这里是 `trailForPrompt(state.trail, symbol.symbolId)`，返回除当前符号以外的
    // 最近几步，每步都带 `symbolId` 与 `from`。
    trailFor: () => [
      { symbolId: 'A', name: 'Earlier', relPath: 'src/earlier.cpp', line: 10, from: 'hover' },
    ],
  });
  const request = createFollowupRequester(deps as never);

  await request(symbol, '这里为什么要把这个对象传下去？', [], new AbortController().signal);

  const user = (gateway.calls[0] as { messages: { role: string; content: string }[] })
    .messages.find((message) => message.role === 'user')?.content ?? '';
  // 锚点段：当前符号是可核对的「名字 + 位置」。名字来自抽取结果（`extract` 的
  // `Consume`），位置来自面板符号——这一行把两者绑在一起，模型才能核对。
  assert.ok(/当前符号 —— 符号名：Consume；位置：src\/current\.cpp:20/u.test(user), user);
  // 历史段：上一步在，带中文来源，且明确「不是当前符号」。
  assert.ok(user.includes('【阅读历史（都不是当前符号，从早到晚）】'), user);
  assert.ok(user.includes('Earlier — src/earlier.cpp:10（从悬停卡片打开）'), user);
  assert.ok(!user.includes('最后一项'), '不得再声称历史末项是当前符号');
});
