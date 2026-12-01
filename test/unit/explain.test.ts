/**
 * T10：编排层 `src/core/explain.ts` 单测。
 *
 * 设计原则：**不启动 tree-sitter、不发真实网络请求**。所有重依赖都用测试替身：
 * - `deps.extractSymbol` —— `explain.ts` 提供的可选注入缝，绕开真实解析器；
 * - `deps.client` —— 只实现 `complete` 的假对象（`LlmClient` 是 class，故用
 *   `as unknown as LlmClient`，这是本文件唯一允许的强转，注释已标注为测试替身）；
 * - `deps.syntax` —— 只满足 `SyntaxHandle` 接口的桩（`parse` 恒返回 null）；
 * - `deps.logger` —— 记录调用的内存 logger；
 * - `deps.config` —— 直接复用真实的 `DEFAULT_CONFIG`（它本就是纯数据）。
 *
 * 覆盖契约 §6 的编排行为：dryRun 短路、符号缺失报错、成功路径按层解析、
 * 网关错误上抛且记 `ok:false`、成功日志字段、不支持语言时 key 为 null。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { explain, SymbolNotFoundError } from '../../src/core/explain.ts';
import type { ExplainDeps, ExplainOptions } from '../../src/core/explain.ts';
import type { SymbolContext, SymbolRef } from '../../src/core/types.ts';
import type { SyntaxHandle } from '../../src/core/parse/treesitter.ts';
import { DEFAULT_CONFIG } from '../../src/core/config.ts';
import { GatewayError } from '../../src/core/llm/errors.ts';
import type { CompletionResult, LlmClient } from '../../src/core/llm/client.ts';
import type { Logger, LogLevel } from '../../src/core/log.ts';
import type { GlossaryEntry } from '../../src/core/prompt/glossary.ts';

// ── 测试替身 ─────────────────────────────────────────────────────────────

/** 一份字段齐全的 `SymbolContext`（值本身不重要，编排只读 name/relPath/signature/codeBody 等）。 */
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

/** 一个位置引用（orb 上的光标）。 */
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

/** 只满足 `SyntaxHandle` 接口的桩；真实解析在 T6 的测试里验，这里不需要。 */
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

/** 一个合法的 `CompletionResult`（字段齐全，text 由调用方给）。 */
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

/**
 * 构造一组假依赖。
 *
 * `client` 是测试替身：`LlmClient` 是带私有字段的 class，结构上无法直接造出实例，
 * 故用 `as unknown as LlmClient` 强转（本文件唯一的强转处）。
 */
function makeDeps(opts: {
  extraction: SymbolContext | null;
  client: { complete: (o: unknown) => Promise<CompletionResult> };
  logger?: RecordingLogger;
  glossary?: GlossaryEntry[];
  versions?: { glossary: number; projectCtx: number };
}): ExplainDeps {
  return {
    syntax: makeSyntax(),
    client: opts.client as unknown as LlmClient,
    config: DEFAULT_CONFIG,
    logger: opts.logger ?? makeLogger(),
    glossary: opts.glossary ?? [],
    versions: opts.versions ?? { glossary: 1, projectCtx: 1 },
    // 注入缝：绕开真实 tree-sitter，直接返回固定 context。
    extractSymbol: () => opts.extraction,
  };
}

/** 默认选项：非 dryRun、L0、full。各 test 按需覆盖。 */
function makeOpts(overrides: Partial<ExplainOptions> = {}): ExplainOptions {
  return { layer: 'L0', detail: 'full', dryRun: false, noCache: true, ...overrides };
}

// ── 用例 ────────────────────────────────────────────────────────────────

test('explain: dryRun 只回 prompt，不发请求', async () => {
  let called = 0;
  const deps = makeDeps({
    extraction: makeCtx(),
    client: {
      complete: async () => {
        called += 1;
        return makeResult('{"text":"不该被调用"}');
      },
    },
  });

  const result = await explain(makeRef(), 'ignored source', deps, makeOpts({ dryRun: true }));

  assert.equal(called, 0, 'dryRun 下 client.complete 不得被调用');
  assert.equal(result.completion, null);
  assert.equal(result.layer, null);
  assert.equal(typeof result.prompt.system, 'string');
  assert.ok(result.prompt.system.length > 0, 'prompt.system 非空');
  assert.ok(result.prompt.user.length > 0, 'prompt.user 非空');
  assert.ok(result.timings.totalMs >= 0, 'totalMs 应为非负数');
});

test('explain: 抽取返回 null 时抛 SymbolNotFoundError，消息含路径与行号', async () => {
  const deps = makeDeps({
    extraction: null,
    client: { complete: async () => makeResult('{"text":"x"}') },
  });

  await assert.rejects(
    () => explain(makeRef({ relPath: 'foo/bar.cpp', line: 99, word: 'Nope' }), 'src', deps, makeOpts()),
    (err: unknown) => {
      assert.ok(err instanceof SymbolNotFoundError, '应为 SymbolNotFoundError');
      assert.match(err.message, /foo\/bar\.cpp/);
      assert.match(err.message, /99/);
      assert.match(err.message, /Nope/);
      return true;
    },
  );
});

test('explain: 合法 L0 JSON → layer.fields.text 与 terms 正确', async () => {
  const sentence = '读取冻结的 surface buffer 并返回是否还有剩余。';
  const deps = makeDeps({
    extraction: makeCtx(),
    client: {
      complete: async () =>
        makeResult(JSON.stringify({ text: sentence, terms: ['render_service', 'surface'] })),
    },
  });

  const result = await explain(makeRef(), 'src', deps, makeOpts({ layer: 'L0' }));

  assert.ok(result.layer !== null);
  assert.equal(result.layer?.fields['text'], sentence);
  assert.deepEqual(result.layer?.terms, ['render_service', 'surface']);
  assert.ok(result.completion !== null);
});

test('explain: 网关 GatewayError 向上抛，且记录 error 级日志', async () => {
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
    () => explain(makeRef(), 'src', deps, makeOpts()),
    (err: unknown) => {
      assert.ok(err instanceof GatewayError, 'GatewayError 不得被吞');
      assert.equal((err as GatewayError).kind, 'auth');
      return true;
    },
  );

  const failureLogs = logger.calls.filter((c) => c.level === 'error' || c.level === 'warn');
  assert.ok(failureLogs.length > 0, '失败时必须记录 warn/error 日志');
  const callLog = failureLogs.find((c) => c.event === 'llm.call');
  assert.ok(callLog !== undefined, '应记录 llm.call 失败日志');
  assert.equal(callLog?.fields?.['ok'], false);
  assert.equal(callLog?.fields?.['errorKind'], 'auth');
});

test('explain: 成功时 info 日志的 event 与关键字段正确', async () => {
  const logger = makeLogger();
  const deps = makeDeps({
    extraction: makeCtx(),
    logger,
    client: { complete: async () => makeResult(JSON.stringify({ text: '一句话', terms: [] })) },
  });

  await explain(makeRef(), 'src', deps, makeOpts({ layer: 'L0' }));

  const infoCall = logger.calls.find((c) => c.level === 'info' && c.event === 'llm.call');
  assert.ok(infoCall !== undefined, '成功时必须记录 llm.call info 日志');
  const f = infoCall?.fields ?? {};
  assert.equal(f['ok'], true);
  assert.equal(f['file'], makeCtx().relPath);
  assert.equal(f['symbol'], 'ConsumeFrozenSurfaceBuffers');
  assert.equal(f['line'], 268);
  assert.equal(f['modelServed'], 'deepseek-v4-1-flash-261017');
  assert.equal(typeof f['promptTokens'], 'number');
  assert.equal(typeof f['cachedTokens'], 'number');
});

test('explain: 解析失败（坏 JSON）记 ok:false 并上抛 GatewayError', async () => {
  const logger = makeLogger();
  const deps = makeDeps({
    extraction: makeCtx(),
    logger,
    client: { complete: async () => makeResult('这不是 JSON') },
  });

  await assert.rejects(
    () => explain(makeRef(), 'src', deps, makeOpts({ layer: 'L0' })),
    (err: unknown) => {
      assert.ok(err instanceof GatewayError);
      assert.equal((err as GatewayError).kind, 'bad-json');
      return true;
    },
  );

  const callLog = logger.calls.find((c) => c.event === 'llm.call');
  assert.equal(callLog?.fields?.['ok'], false);
});

test('explain: 不支持的语言（.py）→ key 为 null，但流程仍走完', async () => {
  const result = await explain(
    makeRef({ relPath: 'scripts/tool.py' }),
    'src',
    makeDeps({
      extraction: makeCtx({ relPath: 'scripts/tool.py' }),
      client: { complete: async () => makeResult(JSON.stringify({ text: '一句话', terms: [] })) },
    }),
    makeOpts({ layer: 'L0' }),
  );

  assert.equal(result.key, null, '.py 不在支持面，key 应为 null');
  assert.ok(result.completion !== null, 'key 为 null 不应阻断请求');
  assert.ok(result.layer !== null);
});

test('explain: codeBody 为 null 时 key 为 null（无体不落缓存）', async () => {
  const result = await explain(
    makeRef(),
    'src',
    makeDeps({
      extraction: makeCtx({ codeBody: null }),
      client: { complete: async () => makeResult(JSON.stringify({ text: '一句话', terms: [] })) },
    }),
    makeOpts({ dryRun: true }),
  );

  assert.equal(result.key, null);
});

test('explain: 支持语言的正常符号算出非空 key（dryRun 也能拿到）', async () => {
  const result = await explain(
    makeRef(),
    'src',
    makeDeps({ extraction: makeCtx(), client: { complete: async () => makeResult('{}') } }),
    makeOpts({ dryRun: true }),
  );

  assert.equal(typeof result.key, 'string');
  assert.equal(result.key?.length, 32, 'content_key 是 16 字节 hex（32 字符）');
});

test('explain: ordinal 参与 key —— 仅改 ordinal 会让 key 变', async () => {
  // 直接用 contentKey 验证契约勘误（ordinal 进 key）。不经过 explain，
  // 因为 M1 的 explain 恒传 ordinal=0，这里验的是底层公式性质。
  const { contentKey } = await import('../../src/core/cache/key.ts');
  const base = {
    layer: 0,
    promptVersion: 1,
    lang: 'cpp' as const,
    relPath: 'a/b.cpp',
    qualName: 'NS::f',
    name: 'f',
    signature: 'void f()',
    body: '{ }',
    glossaryVersion: 1,
    projectCtxVersion: 1,
  };
  const k0 = contentKey({ ...base, ordinal: 0 });
  const k1 = contentKey({ ...base, ordinal: 1 });
  assert.notEqual(k0, k1, 'ordinal 变化必须让 key 变');
});

test('explain: moduleRoleFor 返回角色时写进 ctx.moduleRole，并改变 key（模块角色进缓存键）', async () => {
  const base = makeDeps({
    extraction: makeCtx(),
    client: { complete: async () => makeResult('{"text":"x"}') },
  });
  // `explain()` 会原地写 `ctx.degraded` / `ctx.moduleRole`；测试替身必须每次返回新对象，
  // 否则第一次调用写进的角色会留在同一个对象上、污染第二次（与生产里 `extractSymbol`
  // 每次新建 context 的行为一致）。
  const fresh: ExplainDeps = { ...base, extractSymbol: () => makeCtx() };
  const withRole: ExplainDeps = { ...fresh, moduleRoleFor: () => '渲染服务进程的服务端实现' };
  const withoutRole: ExplainDeps = { ...fresh, moduleRoleFor: () => null };

  const a = await explain(makeRef(), 'src', withRole, makeOpts({ dryRun: true }));
  const b = await explain(makeRef(), 'src', withoutRole, makeOpts({ dryRun: true }));

  assert.equal(a.ctx.moduleRole, '渲染服务进程的服务端实现');
  assert.equal(b.ctx.moduleRole, null, '回调返回 null 时不填，保持 extract 的值');
  assert.notEqual(a.key, b.key, '同一符号在有/无模块角色时必须是两个 key，否则缓存会用旧答案命中');
  // 角色出现在 L0 的 user 段（模板里的「所在模块的角色：」那一行）。
  assert.match(a.prompt.user, /所在模块的角色：渲染服务进程的服务端实现/);
  assert.match(b.prompt.user, /所在模块的角色：所属模块未知/);
});

test('explain: 不传 moduleRoleFor 时 prompt 与 key 与传入「返回 null」完全一致', async () => {
  const base = makeDeps({
    extraction: makeCtx(),
    client: { complete: async () => makeResult('{"text":"x"}') },
  });
  const fresh: ExplainDeps = { ...base, extractSymbol: () => makeCtx() };
  const absent = await explain(makeRef(), 'src', fresh, makeOpts({ dryRun: true }));
  const withNull = await explain(makeRef(), 'src', { ...fresh, moduleRoleFor: () => null }, makeOpts({ dryRun: true }));

  assert.equal(absent.key, withNull.key);
  assert.equal(absent.prompt.user, withNull.prompt.user);
});
