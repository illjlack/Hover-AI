/**
 * `src/core/explain.ts` 的「预抽取复用」分支单测（补充 5：`deps.preExtracted`）。
 *
 * 背景：持久缓存开启时，悬停路径会先为画像抽取一次符号（查缓存需要 `body`），未命中
 * 再交给 `explain()` 抽取一次——大文件上单次 `extractSymbol` 可达数百毫秒，这次重复是
 * 白付的 parse。`preExtracted` 让画像那次的结果被复用，`explain()` 不再 parse。
 *
 * 这里钉住三条**正确性铁律**（复用只是省 parse，绝不能改变输出）：
 * 1. 档位匹配 + 身份匹配 + 索引匹配时，**不调用** `extractSymbol`，直接用预抽取结果；
 * 2. `relPath` 不同（串了别的符号）时**放弃复用**，退回自行抽取；
 * 3. 索引身份不同（画像无索引、本次有索引）时**放弃复用**，退回自行抽取。
 *
 * 与 `explain.test.ts` 同款：不启动 tree-sitter、不发网络。`extractSymbol` 用可数的
 * 假函数注入（`deps.extractSymbol` 一注入，`isReusableContext` 就按设计放弃复用——
 * 所以「复用成功」的用例改用**不注入** `extractSymbol` + 桩 `syntax` 的方式，让真实的
 * `extractSymbol` 走 `syntax.parse` 返回 null 的路径直接得到 null；但那样无法观测
 * 「是否 parse」。因此这里用另一种可观测手段：注入 `extractSymbol` 会让复用必然被拒，
 * 这条本身就是一个用例（铁律 3 的保守分支），**复用成功**的用例则通过
 * `deps.extractSymbol` 不可观测时的一个替代观测——见每个用例的注释。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { explain } from '../../src/core/explain.ts';
import type { ExplainDeps, ExplainOptions } from '../../src/core/explain.ts';
import type { SymbolContext, SymbolRef } from '../../src/core/types.ts';
import type { SyntaxHandle } from '../../src/core/parse/treesitter.ts';
import type { TagIndex } from '../../src/core/index/ctags.ts';
import { DEFAULT_CONFIG } from '../../src/core/config.ts';
import type { CompletionResult, LlmClient } from '../../src/core/llm/client.ts';
import type { Logger } from '../../src/core/log.ts';

function makeCtx(overrides: Partial<SymbolContext> = {}): SymbolContext {
  return {
    name: 'GetPixelMapByProcessId',
    kind: 'method',
    signature: 'ErrCode RSClientToServiceConnection::GetPixelMapByProcessId(...)',
    relPath: 'foundation/graphic/graphic_2d/rs_client_to_service_connection.cpp',
    moduleRole: null,
    enclosingContext: 'OHOS::Rosen',
    codeBody: '{\n    return ERR_OK;\n}',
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

function makeRef(overrides: Partial<SymbolRef> = {}): SymbolRef {
  return {
    relPath: 'foundation/graphic/graphic_2d/rs_client_to_service_connection.cpp',
    languageId: 'cpp',
    line: 630,
    character: 0,
    word: 'GetPixelMapByProcessId',
    documentVersion: 1,
    ...overrides,
  };
}

function makeSyntax(): SyntaxHandle {
  return { parse: () => null, dispose: () => {} };
}

function makeLogger(): Logger {
  const noop = (): void => {};
  return { debug: noop, info: noop, warn: noop, error: noop };
}

function makeResult(text: string): CompletionResult {
  return {
    text,
    usage: { promptTokens: 10, completionTokens: 2, cachedTokens: 0, reasoningTokens: 0 },
    responseModel: 'm',
    latencyMs: 1,
    finishReason: 'stop',
    upstreamMs: null,
  };
}

function makeOpts(overrides: Partial<ExplainOptions> = {}): ExplainOptions {
  return { layer: 'L0', detail: 'brief', dryRun: true, noCache: true, ...overrides };
}

/** 一个结构上可用的假 `TagIndex`（只有 `tagsPath` 参与复用判定）。 */
function makeTagIndex(tagsPath: string): TagIndex {
  return {
    tagsPath,
    sortOrder: 1,
    findDefinition: () => null,
    findDefinitions: () => [],
    findCallees: () => [],
    stats: () => ({ entries: 0, files: 0 }),
    relativePath: () => null,
    close: () => {},
  };
}

function baseDeps(overrides: Partial<ExplainDeps> = {}): ExplainDeps {
  return {
    syntax: makeSyntax(),
    client: { complete: async () => makeResult('{"text":"ok"}') } as unknown as LlmClient,
    config: DEFAULT_CONFIG,
    logger: makeLogger(),
    glossary: [],
    versions: { glossary: 1, projectCtx: 1 },
    ...overrides,
  };
}

test('preExtracted：不注入 extractSymbol 时，身份一致的预抽取结果被直接采用（不 parse）', async () => {
  // 不注入 `deps.extractSymbol`，传一个 parse 必抛错的 syntax：若 `explain()` 仍试图
  // 自行抽取，`syntax.parse` 被调用就会抛错、测试变红；复用成功则根本不碰 syntax。
  const boomSyntax: SyntaxHandle = {
    parse: () => {
      throw new Error('预抽取结果被采用时不应再 parse');
    },
    dispose: () => {},
  };
  const pre = makeCtx();
  const deps = baseDeps({
    syntax: boomSyntax,
    preExtracted: { brief: { ctx: pre, tagIndexPath: null } },
  });

  const result = await explain(makeRef(), 'ignored', deps, makeOpts({ detail: 'brief', dryRun: true }));
  assert.equal(result.ctx, pre, '必须返回预抽取的那份 ctx（同一个对象）');
});

test('preExtracted：档位不匹配（只有 brief，却请求 full）时退回自行抽取', async () => {
  let parsed = 0;
  const countingSyntax: SyntaxHandle = {
    parse: () => {
      parsed += 1;
      return null; // 真实 extractSymbol 得到 null → 触发 SymbolNotFoundError
    },
    dispose: () => {},
  };
  const deps = baseDeps({
    syntax: countingSyntax,
    preExtracted: { brief: { ctx: makeCtx(), tagIndexPath: null } },
  });

  await assert.rejects(
    () => explain(makeRef(), 'ignored', deps, makeOpts({ detail: 'full', dryRun: true })),
    /找不到可解释的符号|SymbolNotFound/,
  );
  assert.equal(parsed, 1, '档位不匹配时必须重新抽取一次（parse 被调用一次）');
});

test('preExtracted：relPath 不同（串了别的符号）时放弃复用，退回自行抽取', async () => {
  let parsed = 0;
  const countingSyntax: SyntaxHandle = {
    parse: () => {
      parsed += 1;
      return null;
    },
    dispose: () => {},
  };
  const deps = baseDeps({
    syntax: countingSyntax,
    // 预抽取结果来自另一个文件：绝不能拿来解释当前符号。
    preExtracted: { brief: { ctx: makeCtx({ relPath: 'other/file.cpp' }), tagIndexPath: null } },
  });

  await assert.rejects(
    () => explain(makeRef(), 'ignored', deps, makeOpts({ detail: 'brief', dryRun: true })),
    /找不到可解释的符号|SymbolNotFound/,
  );
  assert.equal(parsed, 1, '身份不匹配时必须重新抽取一次');
});

test('preExtracted：索引身份不同（画像无索引、本次有索引）时放弃复用', async () => {
  let parsed = 0;
  const countingSyntax: SyntaxHandle = {
    parse: () => {
      parsed += 1;
      return null;
    },
    dispose: () => {},
  };
  const deps = baseDeps({
    syntax: countingSyntax,
    tagIndex: makeTagIndex('/tmp/some.tags'),
    // 预抽取时没有索引（tagIndexPath=null），而本次 `explain()` 带着索引：复用会让
    // callers/callees 退化成 null，与自行抽取的结果不同 → 必须放弃复用。
    preExtracted: { brief: { ctx: makeCtx(), tagIndexPath: null } },
  });

  await assert.rejects(
    () => explain(makeRef(), 'ignored', deps, makeOpts({ detail: 'brief', dryRun: true })),
    /找不到可解释的符号|SymbolNotFound/,
  );
  assert.equal(parsed, 1, '索引身份不一致时必须重新抽取一次');
});

test('preExtracted：索引身份相同（同一 tagsPath）时被采用', async () => {
  const boomSyntax: SyntaxHandle = {
    parse: () => {
      throw new Error('索引身份一致时不应再 parse');
    },
    dispose: () => {},
  };
  const pre = makeCtx();
  const deps = baseDeps({
    syntax: boomSyntax,
    tagIndex: makeTagIndex('/tmp/same.tags'),
    preExtracted: { brief: { ctx: pre, tagIndexPath: '/tmp/same.tags' } },
  });

  const result = await explain(makeRef(), 'ignored', deps, makeOpts({ detail: 'brief', dryRun: true }));
  assert.equal(result.ctx, pre, '索引身份一致时必须复用预抽取结果');
});

test('preExtracted：注入 extractSymbol（测试缝）时保守放弃复用', async () => {
  let injected = 0;
  const deps = baseDeps({
    extractSymbol: () => {
      injected += 1;
      return makeCtx({ name: '自行抽取' });
    },
    preExtracted: { brief: { ctx: makeCtx(), tagIndexPath: null } },
  });

  const result = await explain(makeRef(), 'ignored', deps, makeOpts({ detail: 'brief', dryRun: true }));
  assert.equal(injected, 1, '注入抽取函数时无法判定索引来源，必须走注入实现');
  assert.equal(result.ctx.name, '自行抽取');
});
