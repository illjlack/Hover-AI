/**
 * `src/core/explain-deep.ts`（L2/L3 编排入口）的单元测试。
 *
 * 设计原则与 `explain.test.ts` 同源：**不启动 tree-sitter、不发真实网络请求**。
 * - `deps.extractSymbol` —— 注入缝，绕开真实解析器；
 * - `deps.client` —— 只实现 `complete` 的假对象（`LlmClient` 是 class，用
 *   `as unknown as LlmClient` 强转，本文件唯一的强转处）；
 * - `deps.syntax` —— `parse` 恒返回 null 的桩；
 * - `deps.logger` —— 记录调用的内存 logger；
 * - `deps.config` —— 复用真实的 `DEFAULT_CONFIG`（纯数据）。
 *
 * 覆盖点：L2/L3 正常解析、缺字段 → `bad-json`、dryRun 短路、`prev` 全空时 prompt
 * 变短、符号缺失、`degraded.callers = 'disabled'` 不崩、网关错误原样上抛且记
 * `ok:false`、以及「本文件不产生 key」的结构性护栏。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { explainDeep } from '../../src/core/explain-deep.ts';
import type { ExplainDeepDeps, ExplainDeepOptions } from '../../src/core/explain-deep.ts';
import { SymbolNotFoundError } from '../../src/core/explain.ts';
import type { SymbolContext, SymbolRef } from '../../src/core/types.ts';
import type { SyntaxHandle } from '../../src/core/parse/treesitter.ts';
import { DEFAULT_CONFIG } from '../../src/core/config.ts';
import { GatewayError } from '../../src/core/llm/errors.ts';
import type { CompletionResult, LlmClient } from '../../src/core/llm/client.ts';
import type { Logger, LogLevel } from '../../src/core/log.ts';
import type { PrevLayers } from '../../src/core/prompt/deep.ts';

// ── 测试替身 ─────────────────────────────────────────────────────────────

/** 一份字段齐全的 `SymbolContext`。 */
function makeCtx(overrides: Partial<SymbolContext> = {}): SymbolContext {
  return {
    name: 'ConsumeFrozenSurfaceBuffers',
    kind: 'method',
    signature: 'bool RSMainThread::ConsumeFrozenSurfaceBuffers()',
    relPath: 'rosen/modules/render_service/core/pipeline/main_thread/rs_main_thread.cpp',
    moduleRole: null,
    enclosingContext: 'OHOS::Rosen::RSMainThread',
    codeBody: '{ return SetAvailableBufferCount(0); }',
    relatedConstants: [],
    callers: null,
    callees: null,
    siblingSymbols: [],
    fileHeaderComment: null,
    referencedTypes: null,
    declFile: null,
    alternatives: [],
    confidence: 'high',
    degraded: null,
    ...overrides,
  };
}

/** 一个位置引用。 */
function makeRef(overrides: Partial<SymbolRef> = {}): SymbolRef {
  return {
    relPath: 'rosen/modules/render_service/core/pipeline/main_thread/rs_main_thread.cpp',
    languageId: 'cpp',
    line: 268,
    character: 4,
    word: 'ConsumeFrozenSurfaceBuffers',
    documentVersion: 1,
    ...overrides,
  };
}

/** 只满足 `SyntaxHandle` 接口的桩。 */
function makeSyntax(): SyntaxHandle {
  return {
    parse: () => null,
    dispose: () => {},
  };
}

/** 记录所有调用的内存 logger。 */
interface RecordingLogger extends Logger {
  calls: { level: LogLevel; event: string; fields?: Record<string, unknown> }[];
}

function makeLogger(): RecordingLogger {
  const calls: RecordingLogger['calls'] = [];
  const record = (level: LogLevel) => (event: string, fields?: Record<string, unknown>) => {
    calls.push({ level, event, ...(fields !== undefined ? { fields } : {}) });
  };
  return {
    calls,
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
}

/** 一个合法的 `CompletionResult`。 */
function makeResult(text: string, overrides: Partial<CompletionResult> = {}): CompletionResult {
  return {
    text,
    usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0, reasoningTokens: 0 },
    responseModel: 'deepseek-v4-1-flash-261017',
    latencyMs: 42,
    finishReason: 'stop',
    upstreamMs: null,
    ...overrides,
  };
}

/** 读者看过两层 / 什么都没看过。 */
const PREV_FULL: PrevLayers = {
  l0: '它把冻结期间新到的帧原地丢掉。',
  l1: { what: '它负责在冻结时精确回收可用帧数。', why: '不做会让下一轮按过期数量循环。' },
};
const PREV_EMPTY: PrevLayers = { l0: null, l1: null };

/** L2 的合法输出（四字段齐全）。 */
const L2_TEXT = JSON.stringify({
  what: '先把可用帧数清零，再返回是否还有剩余。',
  why: '冻结期间新帧必须就地丢弃，否则下一轮会按过期数量循环。',
  trap: '若 SetAvailableBufferCount 有并发写入，清零后可能被覆盖。',
  note: '看起来像多余的一次赋值，其实是把冻结期的计数锚回零。',
  terms: [],
});

/** L3 的合法输出（三字段齐全）。 */
const L3_TEXT = JSON.stringify({
  upstream: '由主线程的 MainLoop 在每帧末尾调用。',
  itself: '接收冻结标志，产出可用帧数，副作用是清零计数。',
  downstream: '结果被 CheckFastCompose 消费，用来决定是否跳过一次合成。',
  terms: [],
});

/** 构造一组假依赖。`client` 是测试替身（`as unknown as LlmClient` 是本文件唯一强转）。 */
function makeDeps(opts: {
  extraction: SymbolContext | null;
  client: { complete: (o: unknown) => Promise<CompletionResult> };
  logger?: RecordingLogger;
  prev?: PrevLayers;
}): ExplainDeepDeps {
  return {
    syntax: makeSyntax(),
    client: opts.client as unknown as LlmClient,
    config: DEFAULT_CONFIG,
    logger: opts.logger ?? makeLogger(),
    glossary: [],
    versions: { glossary: 1, projectCtx: 1 },
    prev: opts.prev ?? PREV_FULL,
    extractSymbol: () => opts.extraction,
  };
}

/** 默认选项：L2、非 dryRun。 */
function makeOpts(overrides: Partial<ExplainDeepOptions> = {}): ExplainDeepOptions {
  return { layer: 'L2', ...overrides };
}

/** 一个被调用就会让测试失败的 client（用来证明 dryRun 没碰网关）。 */
function explodingClient(): { complete: (o: unknown) => Promise<CompletionResult> } {
  return {
    complete: async () => {
      throw new Error('dryRun 下不得调用 client.complete');
    },
  };
}

// ── 用例 ────────────────────────────────────────────────────────────────

test('1. L2 正常路径：四个字段齐全，completion 非 null', async () => {
  const deps = makeDeps({
    extraction: makeCtx(),
    client: { complete: async () => makeResult(L2_TEXT) },
  });

  const result = await explainDeep(makeRef(), 'src', deps, makeOpts({ layer: 'L2' }));

  assert.deepEqual(Object.keys(result.fields).sort(), ['note', 'trap', 'what', 'why']);
  assert.equal(result.fields['what'], '先把可用帧数清零，再返回是否还有剩余。');
  assert.ok(result.completion !== null, 'completion 非 null');
  assert.equal(result.terms.length, 0);
  assert.deepEqual(result.truncatedFields, []);
  assert.ok(result.prompt.user.length > 0, 'prompt.user 非空');
});

test('2. L3 正常路径：三个字段齐全', async () => {
  const deps = makeDeps({
    extraction: makeCtx(),
    client: { complete: async () => makeResult(L3_TEXT) },
  });

  const result = await explainDeep(makeRef(), 'src', deps, makeOpts({ layer: 'L3' }));

  assert.deepEqual(Object.keys(result.fields).sort(), ['downstream', 'itself', 'upstream']);
  assert.equal(result.fields['upstream'], '由主线程的 MainLoop 在每帧末尾调用。');
  assert.ok(result.completion !== null);
  // L3 模板的引导句在看过 L1 时出现。
  assert.ok(result.prompt.user.includes('读者已经知道它的角色'));
});

test('3. L2 缺字段 → GatewayError 且 kind 为 bad-json', async () => {
  // 少了 note。
  const incomplete = JSON.stringify({ what: 'a', why: 'b', trap: 'c' });
  const deps = makeDeps({
    extraction: makeCtx(),
    client: { complete: async () => makeResult(incomplete) },
  });

  await assert.rejects(
    () => explainDeep(makeRef(), 'src', deps, makeOpts({ layer: 'L2' })),
    (err: unknown) => {
      assert.ok(err instanceof GatewayError, '缺字段应抛 GatewayError');
      assert.equal((err as GatewayError).kind, 'bad-json');
      return true;
    },
  );
});

test('4. dryRun：不调 client、completion 为 null、prompt.user 非空', async () => {
  const deps = makeDeps({ extraction: makeCtx(), client: explodingClient() });

  const result = await explainDeep(makeRef(), 'src', deps, makeOpts({ layer: 'L2', dryRun: true }));

  assert.equal(result.completion, null);
  assert.deepEqual(result.fields, {});
  assert.deepEqual(result.terms, []);
  assert.ok(result.prompt.user.length > 0, 'prompt.user 非空');
  assert.ok(result.prompt.system.length > 0, 'prompt.system 非空');
});

test('5. prev 全空 → prompt 更短，且不含「读者已经知道它的角色」', async () => {
  const withPrev = await explainDeep(
    makeRef(),
    'src',
    makeDeps({ extraction: makeCtx(), client: explodingClient(), prev: PREV_FULL }),
    makeOpts({ layer: 'L3', dryRun: true }),
  );
  const withoutPrev = await explainDeep(
    makeRef(),
    'src',
    makeDeps({ extraction: makeCtx(), client: explodingClient(), prev: PREV_EMPTY }),
    makeOpts({ layer: 'L3', dryRun: true }),
  );

  assert.notEqual(withPrev.prompt.user, withoutPrev.prompt.user, '两版 prompt 必须不同');
  assert.ok(
    withoutPrev.prompt.user.length < withPrev.prompt.user.length,
    '读者什么都没看过时，prompt 应更短（删掉了上游引用）',
  );
  assert.ok(
    withoutPrev.prompt.user.includes('画出「ConsumeFrozenSurfaceBuffers」在系统中的上下游关系与数据流向。'),
    '任务句本身必须保留',
  );
  assert.ok(
    !withoutPrev.prompt.user.includes('读者已经知道它的角色'),
    '没看过 L1 时不得声称读者知道角色',
  );
});

test('6. 抽取返回 null → 抛 SymbolNotFoundError（复用 explain.ts 的那个类）', async () => {
  const deps = makeDeps({ extraction: null, client: explodingClient() });

  await assert.rejects(
    () => explainDeep(makeRef({ relPath: 'foo/bar.cpp', line: 99, word: 'Nope' }), 'src', deps, makeOpts()),
    (err: unknown) => {
      assert.ok(err instanceof SymbolNotFoundError);
      assert.match(err.message, /foo\/bar\.cpp/);
      assert.match(err.message, /99/);
      assert.match(err.message, /Nope/);
      return true;
    },
  );
});

test('7. degraded.callers 为 disabled 风格的 ctx → 端到端不抛', async () => {
  // 运行时 ArkTS 会给 `'disabled'`，但 `Degraded` 的静态类型不含它；deep.ts 按 string
  // 比较处理后填「当前语言暂不支持调用关系」。这里断言整条链不崩。
  const ctx = makeCtx({
    degraded: { index: 'ok', callers: 'disabled' as 'failed', notes: [] },
    callers: null,
    callees: null,
  });
  const deps = makeDeps({ extraction: ctx, client: { complete: async () => makeResult(L3_TEXT) } });

  const result = await explainDeep(makeRef(), 'src', deps, makeOpts({ layer: 'L3' }));

  assert.ok(result.completion !== null);
  assert.ok(
    result.prompt.user.includes('当前语言暂不支持调用关系'),
    'degraded.callers=disabled 时应渲染为「暂不支持」而不是「未找到」',
  );
  assert.ok(!result.prompt.user.includes('（未找到）'), '「不支持」与「没查成」不能混');
});

test('8. 网关错误原样上抛，且 logger.error(llm.call, {ok:false}) 被调用', async () => {
  const logger = makeLogger();
  const deps = makeDeps({
    extraction: makeCtx(),
    logger,
    client: {
      complete: async () => {
        throw new GatewayError('auth', 'Invalid token', { retryable: false, status: 401 });
      },
    },
  });

  await assert.rejects(
    () => explainDeep(makeRef(), 'src', deps, makeOpts({ layer: 'L2' })),
    (err: unknown) => {
      assert.ok(err instanceof GatewayError, 'GatewayError 不得被吞');
      assert.equal((err as GatewayError).kind, 'auth');
      return true;
    },
  );

  const failure = logger.calls.find((c) => c.level === 'error' && c.event === 'llm.call');
  assert.ok(failure !== undefined, '失败时必须记 error 级 llm.call');
  const f = failure?.fields ?? {};
  assert.equal(f['ok'], false);
  assert.equal(f['errorKind'], 'auth');
  assert.equal(f['status'], 401);
  // 失败日志也不得把 prompt 全文塞进去。
  assert.equal('user' in f, false, '日志字段里不得出现 prompt 全文');
});

test('9. 不产生 key：返回值里没有 key 字段（护栏，防止未来误加）', async () => {
  const deps = makeDeps({
    extraction: makeCtx(),
    client: { complete: async () => makeResult(L2_TEXT) },
  });

  const result = await explainDeep(makeRef(), 'src', deps, makeOpts({ layer: 'L2' }));

  assert.equal('key' in result, false, '本单不算 content_key，返回值不得出现 key 字段');
  assert.equal('contentKey' in result, false);
  // 日志里 cacheKey 如实记 null（不是算出来又丢掉的哈希）。
  const info = makeLogger();
  const deps2 = makeDeps({
    extraction: makeCtx(),
    logger: info,
    client: { complete: async () => makeResult(L2_TEXT) },
  });
  await explainDeep(makeRef(), 'src', deps2, makeOpts({ layer: 'L2' }));
  const success = info.calls.find((c) => c.level === 'info' && c.event === 'llm.call');
  assert.equal(success?.fields?.['cacheKey'], null, '本层不算键，日志 cacheKey 如实为 null');
});
