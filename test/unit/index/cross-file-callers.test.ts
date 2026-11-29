/**
 * 跨文件调用方的**接线与实现**：
 * - `src/core/index/cross-file-callers.ts` 的 `createCrossFileCallerLookup`；
 * - `src/core/explain-deep.ts` 的 `mergeCrossFileCallers`（经 `ExplainDeepDeps.crossFileCallers`
 *   注入）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 这份测试要钉住的五件事
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **`null` 不改变任何东西**：查找器返回 `null` → `ctx.callers` 仍是同文件结果、
 *    `degraded.callers` 仍是 `'deferred'`、note 仍是 `SAME_FILE_SCOPE_NOTE`。
 * 2. **`[]` 是「查过、确实没有」**：`degraded.callers` 变 `'ok'`、note 换成
 *    `PROJECT_SCOPE_NOTE`，`callers` 是 `[]`（prompt 渲染成「（未找到）」）。
 * 3. **同文件 1 条 + 跨文件 4 条 → 合并 5 条**，去重按 `relPath + line + name`。
 * 4. **查找器抛错按「没查成」处理**：整个 L2/L3 请求不能因此失败。
 * 5. **实现本身不混桶**：同名多份定义（`Animate` 这类）返回 `null`；扫描时发现
 *    tags 之外还有同名函数定义也返回 `null`。
 *
 * 实现用例在临时目录里现造一个「伪仓库」（一个 `.git` 目录 + 若干 `.cpp` + 一个
 * 最小 tags 文件），走真实 `createTagIndex` → `createCrossFileCallerLookup` 全链路，
 * **不依赖 L2 服务器上的 `graphic.tags`**。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { explainDeep } from '../../../src/core/explain-deep.ts';
import type { ExplainDeepDeps } from '../../../src/core/explain-deep.ts';
import { SymbolNotFoundError } from '../../../src/core/explain.ts';
import type { CallEdge, SymbolContext, SymbolRef } from '../../../src/core/types.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import { DEFAULT_CONFIG } from '../../../src/core/config.ts';
import type { CompletionResult, LlmClient } from '../../../src/core/llm/client.ts';
import type { Logger, LogLevel } from '../../../src/core/log.ts';
import type { PrevLayers } from '../../../src/core/prompt/deep.ts';
import {
  PROJECT_SCOPE_NOTE,
  SAME_FILE_SCOPE_NOTE,
} from '../../../src/core/index/calls.ts';
import type { CrossFileCallLookup } from '../../../src/core/index/cross-file-lookup.ts';
import { createCrossFileCallerLookup } from '../../../src/core/index/cross-file-callers.ts';
import { createTagIndex } from '../../../src/core/index/ctags.ts';

// ── 测试替身 ─────────────────────────────────────────────────────────────

const REL = 'src/rs_main_thread.cpp';

/** 一份字段齐全的 `SymbolContext`（默认：同文件里有 1 个调用方）。 */
function makeCtx(overrides: Partial<SymbolContext> = {}): SymbolContext {
  return {
    name: 'CalcOcclusion',
    kind: 'method',
    signature: 'void RSMainThread::CalcOcclusion()',
    relPath: REL,
    moduleRole: null,
    enclosingContext: 'OHOS::Rosen::RSMainThread',
    codeBody: '{ CalcOcclusionImplementation(); }',
    relatedConstants: [],
    callers: [{ name: 'RSMainThread::Render', relPath: REL, line: 2618 }],
    callees: null,
    siblingSymbols: [],
    fileHeaderComment: null,
    referencedTypes: null,
    declFile: null,
    alternatives: [],
    confidence: 'high',
    degraded: { index: 'ok', callers: 'deferred', notes: [SAME_FILE_SCOPE_NOTE] },
    ...overrides,
  };
}

function makeRef(): SymbolRef {
  return { relPath: REL, languageId: 'cpp', line: 2941, character: 0, word: 'CalcOcclusion', documentVersion: 1 };
}

function makeSyntax(): SyntaxHandle {
  return { parse: () => null, dispose: () => {} };
}

interface RecordingLogger extends Logger {
  calls: { level: LogLevel; event: string; fields?: Record<string, unknown> }[];
}

function makeLogger(): RecordingLogger {
  const calls: RecordingLogger['calls'] = [];
  const record = (level: LogLevel) => (event: string, fields?: Record<string, unknown>) => {
    calls.push({ level, event, ...(fields !== undefined ? { fields } : {}) });
  };
  return { calls, debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
}

const PREV: PrevLayers = { l0: null, l1: null };
const L2_TEXT = JSON.stringify({ what: 'a', why: 'b', trap: 'c', note: 'd', terms: [] });

function makeResult(text: string): CompletionResult {
  return {
    text,
    usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0, reasoningTokens: 0 },
    responseModel: 'deepseek-v4-1-flash-261017',
    latencyMs: 42,
    finishReason: 'stop',
    upstreamMs: null,
  };
}

/** 构造依赖；`crossFileCallers` 只在显式给出时才放进对象（缺省行为逐字段不变）。 */
function makeDeps(opts: {
  extraction?: SymbolContext | null;
  crossFileCallers?: (self: SymbolContext) => CrossFileCallLookup;
  logger?: RecordingLogger;
}): ExplainDeepDeps {
  const extraction = opts.extraction === undefined ? makeCtx() : opts.extraction;
  return {
    syntax: makeSyntax(),
    client: { complete: async () => makeResult(L2_TEXT) } as unknown as LlmClient,
    config: DEFAULT_CONFIG,
    logger: opts.logger ?? makeLogger(),
    glossary: [],
    versions: { glossary: 1, projectCtx: 1 },
    prev: PREV,
    extractSymbol: () => extraction,
    ...(opts.crossFileCallers !== undefined ? { crossFileCallers: opts.crossFileCallers } : {}),
  };
}

/** `dryRun` 拿 prompt 而不碰网关。 */
const DRY = { layer: 'L2', dryRun: true } as const;

/** 从 prompt 的 user 段里取「调用方（名字）：…」这一行；没有返回 `null`。 */
function callersLine(prompt: string): string | null {
  for (const line of prompt.split('\n')) {
    if (line.startsWith('调用方（名字）：')) return line;
  }
  return null;
}

function edge(name: string, line: number, relPath = REL): CallEdge {
  return { name, relPath, line };
}

// ── 1. 编排层：合并语义 ──────────────────────────────────────────────────

test('合并：查找器返回 null → callers 不变、degraded 仍 deferred、note 保留「未查」', async () => {
  const deps = makeDeps({
    crossFileCallers: () => ({ findCallers: async () => null }),
  });
  const result = await explainDeep(makeRef(), 'src', deps, DRY);

  assert.deepEqual(result.ctx.callers, [edge('RSMainThread::Render', 2618)], '同文件结果原样保留');
  assert.equal(result.ctx.degraded?.callers, 'deferred', '没查成不许标 ok');
  assert.deepEqual(result.ctx.degraded?.notes, [SAME_FILE_SCOPE_NOTE], '没查成时 note 不变');
  const line = callersLine(result.prompt.user);
  assert.ok(line?.includes('RSMainThread::Render'), `缺同文件调用方：\n${result.prompt.user}`);
});

test('合并：查找器返回 [] → callers、degraded=ok、note 切到 PROJECT_SCOPE_NOTE', async () => {
  const deps = makeDeps({
    extraction: makeCtx({ callers: null }),
    crossFileCallers: () => ({ findCallers: async () => [] }),
  });
  const result = await explainDeep(makeRef(), 'src', deps, DRY);

  assert.deepEqual(result.ctx.callers, [], '查过确实没有 → []，不是 null');
  assert.equal(result.ctx.degraded?.callers, 'ok');
  assert.ok(result.ctx.degraded?.notes.includes(PROJECT_SCOPE_NOTE));
  assert.ok(!result.ctx.degraded?.notes.includes(SAME_FILE_SCOPE_NOTE), '查过之后不许再说「未查」');
  assert.ok(
    result.prompt.user.includes('调用方（名字）：（未找到）'),
    `[] 应渲染成（未找到）：\n${result.prompt.user}`,
  );
});

test('合并：同文件 1 条 + 跨文件 4 条 → 5 条，去重按 relPath + line + name', async () => {
  const cross: CallEdge[] = [
    edge('RSMainThreadTest::CalcOcclusion', 473, 'test/rs_main_thread_test.cpp'),
    edge('RSMainThreadTest::CalcOcclusion002', 2744, 'test/rs_main_thread_test.cpp'),
    edge('RSMainThreadTest::CalcOcclusion002', 2751, 'test/rs_main_thread_test.cpp'),
    edge('RSMainThreadTest::CalcOcclusion002', 2763, 'test/rs_main_thread_test.cpp'),
    // 与同文件结果逐字段重复的一条：合并后必须只剩一份。
    edge('RSMainThread::Render', 2618),
  ];
  const deps = makeDeps({ crossFileCallers: () => ({ findCallers: async () => cross }) });
  const result = await explainDeep(makeRef(), 'src', deps, DRY);

  assert.equal(result.ctx.callers?.length, 5, `期望 5 条（1 同文件 + 4 跨文件，去重 1 条）：${JSON.stringify(result.ctx.callers)}`);
  assert.equal(result.ctx.callers?.[0]?.name, 'RSMainThread::Render', '同文件边在前，顺序不重排');
  assert.ok(
    result.ctx.callers?.some((e) => e.relPath === 'test/rs_main_thread_test.cpp'),
    '跨文件边必须带 relPath（L3 的「名字 + 文件」行要用）',
  );
});

test('合并：查找器抛错 → 按「没查成」处理，L2 请求仍成功', async () => {
  const deps = makeDeps({
    crossFileCallers: () => ({
      findCallers: async () => {
        throw new Error('扫描器崩了');
      },
    }),
  });
  const result = await explainDeep(makeRef(), 'src', deps, DRY);

  assert.deepEqual(result.ctx.callers, [edge('RSMainThread::Render', 2618)]);
  assert.equal(result.ctx.degraded?.callers, 'deferred');
  assert.deepEqual(result.ctx.degraded?.notes, [SAME_FILE_SCOPE_NOTE]);
});

test('合并：不注入 crossFileCallers → 与改造前逐字段相同（不调用、不改 ctx）', async () => {
  const deps = makeDeps({});
  const result = await explainDeep(makeRef(), 'src', deps, DRY);
  assert.deepEqual(result.ctx.callers, [edge('RSMainThread::Render', 2618)]);
  assert.equal(result.ctx.degraded?.callers, 'deferred');
  assert.deepEqual(result.ctx.degraded?.notes, [SAME_FILE_SCOPE_NOTE]);
});

test('合并：查找器收到的 limit 是 MAX_CALL_EDGES，且拿到的是当前 ctx', async () => {
  let seen: { name: string; limit: number } | null = null;
  const ctx = makeCtx();
  const deps = makeDeps({
    extraction: ctx,
    crossFileCallers: (self) => ({
      findCallers: async (name, opts) => {
        seen = { name, limit: opts.limit };
        assert.equal(self, ctx, '工厂拿到的是刚抽取出来的 ctx 本体');
        return [];
      },
    }),
  });
  await explainDeep(makeRef(), 'src', deps, DRY);
  assert.deepEqual(seen, { name: 'CalcOcclusion', limit: 8 });
});

test('合并：符号找不到时先抛 SymbolNotFoundError，不调查找器', async () => {
  let called = 0;
  const deps = makeDeps({
    extraction: null,
    crossFileCallers: () => ({
      findCallers: async () => {
        called++;
        return [];
      },
    }),
  });
  await assert.rejects(() => explainDeep(makeRef(), 'src', deps, DRY), SymbolNotFoundError);
  assert.equal(called, 0);
});

// ── 2. 实现：收敛判据 ────────────────────────────────────────────────────

let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(process.cwd());
});

test.after(() => {
  syntax.dispose();
});

const CLEANUP: string[] = [];
test.after(() => {
  for (const dir of CLEANUP.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * 造一个伪仓库：
 * - `main.cpp` 定义 `Occlusion::CalcOcclusion`（带一个同文件调用方 `Occlusion::Render`）；
 * - `other.cpp` 用裸名 `CalcOcclusion()` 调用它；
 * - `extra.cpp` 用**同名但不同类**的 `Other::CalcOcclusion()` 调用——`.h` 里没有它的
 *   定义、tags 里也没有，这正是「tags 之外还有同名符号」的情形（用来验证二次唯一性）。
 */
const MAIN_CPP = [
  'namespace Occlusion {',
  'class Calc {',
  'public:',
  '    void CalcOcclusion() {',
  '    }',
  '};',
  'void Render() {',
  '    Calc c;',
  '    c.CalcOcclusion();',
  '}',
  '} // namespace Occlusion',
  '',
].join('\n');

const OTHER_CPP = [
  'namespace Occlusion {',
  'void Frame() {',
  '    CalcOcclusion();',
  '}',
  '} // namespace Occlusion',
  '',
].join('\n');

const EXTRA_CPP = [
  'namespace Other {',
  'void CalcOcclusion() {}',
  'void UsesIt() {',
  '    CalcOcclusion();',
  '}',
  '} // namespace Other',
  '',
].join('\n');

/** 最小 tags：`CalcOcclusion` 只有一条函数定义（在 main.cpp），按名字排好序。 */
function repoTags(root: string): string {
  const main = join(root, 'main.cpp');
  return [
    '!_TAG_FILE_FORMAT\t2\t/extended format/',
    '!_TAG_FILE_SORTED\t1\t/0=unsorted, 1=sorted, 2=foldcase/',
    `CalcOcclusion\t${main}\t4;"\tf\tline:4\tclass:Occlusion::Calc\ttyperef:typename:void`,
    `Occlusion::Calc::CalcOcclusion\t${main}\t4;"\tf\tline:4\tclass:Occlusion::Calc\ttyperef:typename:void`,
    '',
  ].join('\n');
}

/** 建伪仓库；`withGit` 为 true 时落一个 `.git` 目录（扫描根靠它定位）。 */
function makeRepo(files: Record<string, string>, opts: { tags?: string; withGit?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'hover-ai-calls-'));
  CLEANUP.push(root);
  if (opts.withGit !== false) mkdirSync(join(root, '.git'));
  mkdirSync(join(root, '.codeindex'));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  writeFileSync(join(root, '.codeindex', 'graphic.tags'), opts.tags ?? repoTags(root));
  return root;
}

/** 建一个 `SymbolContext` 指向伪仓库里的 `CalcOcclusion`。 */
function selfCtx(overrides: Partial<SymbolContext> = {}): SymbolContext {
  // 注意：`SymbolContext` 没有行号字段（定义行由 tags 条目提供，见 `uniqueDefinitionFor`），
  // 所以这里只钉 `relPath`。
  return makeCtx({
    name: 'CalcOcclusion',
    relPath: 'main.cpp',
    callers: null,
    degraded: { index: 'ok', callers: 'deferred', notes: [] },
    ...overrides,
  });
}

test('实现：找到跨文件调用方（裸名 + `->` receiver 都能认出），调用方取函数名', async () => {
  const root = makeRepo({ 'main.cpp': MAIN_CPP, 'other.cpp': OTHER_CPP });
  const index = createTagIndex(join(root, '.codeindex', 'graphic.tags'), { rootDir: root });
  try {
    const lookup = createCrossFileCallerLookup({ workspaceRoot: root, syntax, tagIndex: index })(selfCtx());
    const edges = await lookup.findCallers('CalcOcclusion', { limit: 8 });
    assert.deepEqual(
      edges,
      [
        { name: 'Render', relPath: 'main.cpp', line: 7 },
        { name: 'Frame', relPath: 'other.cpp', line: 2 },
      ],
      '两处调用：同文件 Render（->）+ 跨文件 Frame（裸名）',
    );
  } finally {
    index.close();
  }
});

test('实现：tags 里同名多份定义（名字不唯一）→ null（不混桶）', async () => {
  const root = makeRepo({ 'main.cpp': MAIN_CPP, 'other.cpp': OTHER_CPP });
  // 追加第二条同名定义（不同类）：名字不再唯一。
  writeFileSync(
    join(root, '.codeindex', 'graphic.tags'),
    [
      '!_TAG_FILE_SORTED\t1\t/0=unsorted, 1=sorted, 2=foldcase/',
      `CalcOcclusion\t${join(root, 'main.cpp')}\t4;"\tf\tline:4\tclass:Occlusion::Calc`,
      `CalcOcclusion\t${join(root, 'other.cpp')}\t2;"\tf\tline:2\tclass:Other::Calc`,
      '',
    ].join('\n'),
  );
  const index = createTagIndex(join(root, '.codeindex', 'graphic.tags'), { rootDir: root });
  try {
    const lookup = createCrossFileCallerLookup({ workspaceRoot: root, syntax, tagIndex: index })(selfCtx());
    assert.equal(await lookup.findCallers('CalcOcclusion', { limit: 8 }), null, '同名多份 → 没查成');
  } finally {
    index.close();
  }
});

test('实现：tags 唯一，但扫描发现另一个同名定义 → null（二次唯一性）', async () => {
  const root = makeRepo({ 'main.cpp': MAIN_CPP, 'other.cpp': OTHER_CPP, 'extra.cpp': EXTRA_CPP });
  const index = createTagIndex(join(root, '.codeindex', 'graphic.tags'), { rootDir: root });
  try {
    const logger = makeLogger();
    const lookup = createCrossFileCallerLookup({ workspaceRoot: root, syntax, tagIndex: index, logger })(selfCtx());
    assert.equal(await lookup.findCallers('CalcOcclusion', { limit: 8 }), null, 'extra.cpp 里的同名定义使唯一性不成立');
    assert.ok(
      logger.calls.some((c) => c.event === 'index.crossFile.duplicateDefinition'),
      '拒绝原因要能被排障看见',
    );
  } finally {
    index.close();
  }
});

test('实现：tags 里没有这个符号 → null（没查成，不是「没有调用方」）', async () => {
  const root = makeRepo({ 'main.cpp': MAIN_CPP });
  const index = createTagIndex(join(root, '.codeindex', 'graphic.tags'), { rootDir: root });
  try {
    const lookup = createCrossFileCallerLookup({ workspaceRoot: root, syntax, tagIndex: index })(selfCtx({ name: 'Missing' }));
    assert.equal(await lookup.findCallers('Missing', { limit: 8 }), null);
  } finally {
    index.close();
  }
});

test('实现：全仓库扫完确实没有别的调用点 → []（查过的事实）', async () => {
  const root = makeRepo({
    'main.cpp': ['namespace Occlusion {', 'void CalcOcclusion() {}', '} // namespace Occlusion', ''].join('\n'),
  });
  const index = createTagIndex(join(root, '.codeindex', 'graphic.tags'), { rootDir: root });
  try {
    const lookup = createCrossFileCallerLookup({ workspaceRoot: root, syntax, tagIndex: index })(
      makeCtx({ name: 'CalcOcclusion', relPath: 'main.cpp', callers: null }),
    );
    assert.deepEqual(await lookup.findCallers('CalcOcclusion', { limit: 8 }), []);
  } finally {
    index.close();
  }
});

test('实现：注释 / 字符串 / 声明里的同名文字不算调用点', async () => {
  const main = [
    'namespace Occlusion {',
    'void CalcOcclusion() {}',
    'void F() {',
    '    // CalcOcclusion(); 这是注释',
    '    const char* s = "CalcOcclusion()";',
    '}',
    'void G();',
    '} // namespace Occlusion',
    '',
  ].join('\n');
  const root = makeRepo({ 'main.cpp': main });
  const index = createTagIndex(join(root, '.codeindex', 'graphic.tags'), { rootDir: root });
  try {
    const lookup = createCrossFileCallerLookup({ workspaceRoot: root, syntax, tagIndex: index })(
      makeCtx({ name: 'CalcOcclusion', relPath: 'main.cpp', callers: null }),
    );
    assert.deepEqual(await lookup.findCallers('CalcOcclusion', { limit: 8 }), [], '只有真 call_expression 才算');
  } finally {
    index.close();
  }
});

test('实现：HWTEST_F 宏体的调用方取「套件::用例名」', async () => {
  const main = ['namespace Occlusion {', 'void CalcOcclusion() {}', '} // namespace Occlusion', ''].join('\n');
  const testFile = [
    'namespace OHOS {',
    'HWTEST_F(RSMainThreadTest, CalcOcclusion, TestSize.Level1)',
    '{',
    '    auto mainThread = RSMainThread::Instance();',
    '    mainThread->CalcOcclusion();',
    '}',
    '} // namespace OHOS',
    '',
  ].join('\n');
  const root = makeRepo({ 'main.cpp': main, 'rs_main_thread_test.cpp': testFile });
  const index = createTagIndex(join(root, '.codeindex', 'graphic.tags'), { rootDir: root });
  try {
    const lookup = createCrossFileCallerLookup({ workspaceRoot: root, syntax, tagIndex: index })(
      makeCtx({ name: 'CalcOcclusion', relPath: 'main.cpp', callers: null }),
    );
    assert.deepEqual(await lookup.findCallers('CalcOcclusion', { limit: 8 }), [
      { name: 'RSMainThreadTest::CalcOcclusion', relPath: 'rs_main_thread_test.cpp', line: 2 },
    ]);
  } finally {
    index.close();
  }
});

test('实现：signal 已取消 → null（不拿半截结果冒充完整结果）', async () => {
  const root = makeRepo({ 'main.cpp': MAIN_CPP, 'other.cpp': OTHER_CPP });
  const index = createTagIndex(join(root, '.codeindex', 'graphic.tags'), { rootDir: root });
  try {
    const lookup = createCrossFileCallerLookup({ workspaceRoot: root, syntax, tagIndex: index })(selfCtx());
    const controller = new AbortController();
    controller.abort();
    assert.equal(await lookup.findCallers('CalcOcclusion', { limit: 8, signal: controller.signal }), null);
  } finally {
    index.close();
  }
});

test('实现：查询的名字与抽取出的符号不同 → null（不替另一个符号回答）', async () => {
  const root = makeRepo({ 'main.cpp': MAIN_CPP, 'other.cpp': OTHER_CPP });
  const index = createTagIndex(join(root, '.codeindex', 'graphic.tags'), { rootDir: root });
  try {
    const lookup = createCrossFileCallerLookup({ workspaceRoot: root, syntax, tagIndex: index })(selfCtx());
    assert.equal(await lookup.findCallers('SomethingElse', { limit: 8 }), null);
  } finally {
    index.close();
  }
});

// ── 3. 端到端：实现 + 编排层 ─────────────────────────────────────────────

test('端到端：伪仓库的查找器接进 explainDeep，prompt 的「调用方」行出现跨文件路径', async () => {
  const root = makeRepo({ 'main.cpp': MAIN_CPP, 'other.cpp': OTHER_CPP });
  const index = createTagIndex(join(root, '.codeindex', 'graphic.tags'), { rootDir: root });
  try {
    const deps = makeDeps({
      extraction: selfCtx({ callers: [edge('Render', 7, 'main.cpp')] }),
      crossFileCallers: createCrossFileCallerLookup({ workspaceRoot: root, syntax, tagIndex: index }),
    });
    const result = await explainDeep(
      { ...makeRef(), relPath: 'main.cpp', line: 4 },
      'src',
      deps,
      DRY,
    );
    assert.equal(result.ctx.degraded?.callers, 'ok');
    assert.ok(result.ctx.degraded?.notes.includes(PROJECT_SCOPE_NOTE));
    const line = callersLine(result.prompt.user);
    assert.ok(line?.includes('Render') && line?.includes('Frame'), `调用方行缺跨文件调用方：\n${line}`);
  } finally {
    index.close();
  }
});
