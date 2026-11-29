/**
 * tags 索引接线（`src/core/index/tags-source.ts` + `explain.ts` / `explain-deep.ts`
 * 把 `deps.tagIndex` 传进 `extract` 的那一段）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 这份测试要钉住的四件事
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **持有者可失败**：工作区没有 `.codeindex` 时 `get()` 返回 `null`，**不抛错**；
 *    文件存在但打不开（这里用目录冒充文件制造 EISDIR）也返回 `null`。
 * 2. **持有者惰性**：构造时不碰磁盘——先建持有者、后写 tags 文件，`get()` 仍能拿到。
 * 3. **索引真的改成「调用边带位置」**：给 `extractSymbol` 传一个真 tags 文件，
 *    `callees` 的每条边都有 `relPath` + `line`，跨文件限定名也解析到定义位置。
 * 4. **不传索引时逐字段不变**（`extract.ts` 的硬要求）：`callers`/`callees` 为 `null`、
 *    `degraded.callers` 为 `'deferred'`、`notes` 为空。`explain` / `explainDeep` 在
 *    `deps.tagIndex` 缺省时**不往 `extract` 的参数里塞 `index` 键**——这是"字节不变"
 *    在参数形状上的体现，测试直接断言 `'index' in opts === false`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么用真 tags 文件而不是假 TagIndex
 * ─────────────────────────────────────────────────────────────────────────
 * 假对象只能证明「把某个值透传了」，证明不了「透传进去之后确实产出带位置的边」——
 * 而后者才是接线的目的。这里在临时目录里现造一个最小 tags（3 条数据行）与两个
 * `.cpp` 文件，走真实 `createTagIndex` → `createTagsResolver` → `collectSameFileCalls`
 * 全链路。**不依赖 L2 服务器上的 `graphic.tags`**（那是只读的生产数据，测试不该绑它）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createTagIndexSource, TAG_INDEX_FILE_NAMES } from '../../../src/core/index/tags-source.ts';
import { createTagIndex } from '../../../src/core/index/ctags.ts';
import type { TagIndex } from '../../../src/core/index/ctags.ts';
import { extractSymbol } from '../../../src/core/parse/extract.ts';
import { explain } from '../../../src/core/explain.ts';
import type { ExplainDeps } from '../../../src/core/explain.ts';
import { explainDeep } from '../../../src/core/explain-deep.ts';
import type { ExplainDeepDeps } from '../../../src/core/explain-deep.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';
import { DEFAULT_CONFIG } from '../../../src/core/config.ts';
import type { SymbolContext, SymbolRef } from '../../../src/core/types.ts';

/* ------------------------------------------------------------------ */
/* 0. vscode 空桩（适配层那一段需要；手法同 deep-panel-wiring.test.ts）   */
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

/** 延迟 import：适配层顶部 `import * as vscode`，必须在桩注册之后加载。 */
const adaptersPromise = import('../../../src/vscode/adapters.ts');
const deepFormatPromise = import('../../../src/core/deep-format.ts');

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

const REPO_ROOT = process.cwd();
let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/**
 * 两个源码文件的**唯一内容来源**。行号写死并在用例里核对：
 * - `a.cpp` 第 3 行定义 `Helper`；`Caller` 的定义在第 4 行、**调用在第 5 行**——
 *   调用点刻意不放在定义同一行，因为 `calls.ts` 的 `collectCallSites` 明确排除
 *   「调用点在函数定义行」（那是签名，不是调用；见该函数注释）；
 * - `b.cpp` 第 3 行 `Forward` 用**限定名** `OHOS::Rosen::Helper()` 跨文件调用。
 */
const A_CPP = [
  'namespace OHOS {',
  'namespace Rosen {',
  'int Helper() { return 1; }',
  'void Caller() {',
  '    Helper();',
  '}',
  '} // namespace Rosen',
  '} // namespace OHOS',
  '',
].join('\n');

const B_CPP = [
  'namespace OHOS {',
  'namespace Rosen {',
  'void Forward() {',
  '    OHOS::Rosen::Helper();',
  '}',
  '} // namespace Rosen',
  '} // namespace OHOS',
  '',
].join('\n');

/** 最小 tags：两条 `Helper` 定义（裸名 + 限定名），按名字字节序排好。 */
function tagsText(workspaceRoot: string): string {
  const aPath = join(workspaceRoot, 'src', 'a.cpp');
  return [
    '!_TAG_FILE_FORMAT\t2\t/extended format/',
    '!_TAG_FILE_SORTED\t1\t/0=unsorted, 1=sorted, 2=foldcase/',
    `Helper\t${aPath}\t3;"\tf\tline:3\tnamespace:OHOS::Rosen\ttyperef:typename:int`,
    `OHOS::Rosen::Helper\t${aPath}\t3;"\tf\tline:3\tnamespace:OHOS::Rosen\ttyperef:typename:int`,
    '',
  ].join('\n');
}

/** 建一个临时工作区（含两个 .cpp），返回根目录；调用方负责登记清理。 */
function makeWorkspace(): string {
  const ws = mkdtempSync(join(tmpdir(), 'hover-ai-tags-ws-'));
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'a.cpp'), A_CPP);
  writeFileSync(join(ws, 'src', 'b.cpp'), B_CPP);
  return ws;
}

/** 写 `.codeindex/<name>`；返回 tags 文件路径。 */
function writeTags(ws: string, name = 'graphic.tags'): string {
  mkdirSync(join(ws, '.codeindex'), { recursive: true });
  const file = join(ws, '.codeindex', name);
  writeFileSync(file, tagsText(ws));
  return file;
}

const CLEANUP: string[] = [];
test.after(() => {
  for (const dir of CLEANUP.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const REF_A = (line: number): SymbolRef => ({
  relPath: 'src/a.cpp',
  languageId: 'cpp',
  line,
  character: 0,
  word: null,
  documentVersion: 1,
});

/* ------------------------------------------------------------------ */
/* 1. 持有者：没有索引 / 打不开 / 惰性 / dispose                          */
/* ------------------------------------------------------------------ */

test('tags-source：工作区没有 .codeindex → get() 返回 null，不抛错', () => {
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: 0 });
  assert.equal(source.get(), null, '没有索引时必须是 null（不能抛，也不能伪造一个空索引）');
  source.dispose();
});

test('tags-source：workspaceRoot 为 null（未打开文件夹）→ get() 返回 null', () => {
  const source = createTagIndexSource({ workspaceRoot: null });
  assert.equal(source.get(), null);
  source.dispose();
});

test('tags-source：惰性——先建持有者、后写 tags，get() 仍能加载', () => {
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  // 构造时目录还不存在；如果构造阶段就探测并缓存"没有"，这条会红。
  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: 0 });
  writeTags(ws);
  const index = source.get();
  assert.notEqual(index, null, '构造后再落地的 tags 文件应被加载（证明 get() 才探测）');
  assert.equal(index?.tagsPath, join(ws, '.codeindex', 'graphic.tags'));
  source.dispose();
});

test('tags-source：graphic.tags 存在但打不开（EISDIR）→ 返回 null 且记 warn', () => {
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  // 用目录冒充文件：openSync(dir, 'r') 在 Linux 上抛 EISDIR。
  mkdirSync(join(ws, '.codeindex', 'graphic.tags'), { recursive: true });
  const warnings: { event: string; fields?: Record<string, unknown> }[] = [];
  const source = createTagIndexSource({
    workspaceRoot: ws,
    maxUpLevels: 0,
    logger: { warn: (event, fields) => warnings.push({ event, fields }) },
  });
  assert.equal(source.get(), null, '打不开时按"没有索引"返回 null，不把异常抛给悬停路径');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.event, 'index.tags-open-failed');
  assert.equal(warnings[0]?.fields?.['file'], 'graphic.tags');
  source.dispose();
});

test('tags-source：graphic.tags 缺失时回退到 all.tags', () => {
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  const pathFallback = writeTags(ws, 'all.tags');
  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: 0 });
  assert.equal(source.get()?.tagsPath, pathFallback);
  source.dispose();
});

test('tags-source：两个候选都有时优先 graphic.tags（小索引，查询更快）', () => {
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  const small = writeTags(ws, 'graphic.tags');
  writeTags(ws, 'all.tags');
  assert.deepEqual(TAG_INDEX_FILE_NAMES, ['graphic.tags', 'all.tags'], '候选顺序是契约的一部分');
  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: 0 });
  assert.equal(source.get()?.tagsPath, small);
  source.dispose();
});

test('tags-source：dispose 后再 get() 恒为 null（fd 已关）', () => {
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  writeTags(ws);
  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: 0 });
  assert.notEqual(source.get(), null);
  source.dispose();
  assert.equal(source.get(), null);
  source.dispose(); // 幂等
});

/* ------------------------------------------------------------------ */
/* 2. extract：真 tags 文件 → 调用边带位置                                */
/* ------------------------------------------------------------------ */

test('extract + tagIndex：callees 每条边带 relPath + line（同文件）', () => {
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  writeTags(ws);
  const index = createTagIndex(join(ws, '.codeindex', 'graphic.tags'), { rootDir: ws });
  try {
    // 第 4-6 行是 `Caller` 的定义（第 5 行才是调用点）。
    assert.match(A_CPP.split('\n')[3] ?? '', /void Caller\(\) \{/);
    assert.match(A_CPP.split('\n')[4] ?? '', /Helper\(\);/);
    const ctx = extractSymbol(A_CPP, 'src/a.cpp', 4, {
      detail: 'full',
      syntax,
      index: { tagIndex: index },
    });
    assert.notEqual(ctx, null);
    assert.equal(ctx?.name, 'Caller');
    assert.ok(Array.isArray(ctx?.callees) && ctx.callees.length > 0, 'Caller 应至少一个被调用方');
    for (const edge of ctx?.callees ?? []) {
      assert.equal(typeof edge.relPath, 'string', `边 ${edge.name} 必须带 relPath（不能是 null）`);
      assert.equal(typeof edge.line, 'number', `边 ${edge.name} 必须带 line（不能是 null）`);
    }
    assert.deepEqual(
      ctx?.callees?.[0],
      { name: 'Helper', relPath: 'src/a.cpp', line: 3 },
      '同文件 Helper 的定义位置',
    );
  } finally {
    index.close();
  }
});

test('extract + tagIndex：跨文件限定名解析到定义位置', () => {
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  writeTags(ws);
  const index = createTagIndex(join(ws, '.codeindex', 'graphic.tags'), { rootDir: ws });
  try {
    // 第 3 行是 `void Forward() {`，第 4 行才是限定名调用点。
    assert.match(B_CPP.split('\n')[3] ?? '', /OHOS::Rosen::Helper/);
    const ctx = extractSymbol(B_CPP, 'src/b.cpp', 3, {
      detail: 'full',
      syntax,
      index: { tagIndex: index },
    });
    assert.deepEqual(
      ctx?.callees,
      [{ name: 'OHOS::Rosen::Helper', relPath: 'src/a.cpp', line: 3 }],
      '跨文件限定名应解析到 a.cpp:3，而不是留 null',
    );
  } finally {
    index.close();
  }
});

test('extract + tagIndex：同文件 callers 给出调用方定义位置，degraded.callers 仍为 deferred', () => {
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  writeTags(ws);
  const index = createTagIndex(join(ws, '.codeindex', 'graphic.tags'), { rootDir: ws });
  try {
    // 第 3 行定义 Helper；第 4-6 行的 Caller 在第 5 行调它。
    const ctx = extractSymbol(A_CPP, 'src/a.cpp', 3, {
      detail: 'full',
      syntax,
      index: { tagIndex: index },
    });
    assert.equal(ctx?.name, 'Helper');
    assert.deepEqual(ctx?.callers, [{ name: 'Caller', relPath: 'src/a.cpp', line: 4 }]);
    // 跨文件那一层**没有**进步（tags 只含定义、不含引用），所以这里如实保持 'deferred'。
    // 本断言是"别为了好看把它改成 'ok'"的哨兵：改成 'ok' 会声称整条调用链都正常。
    assert.equal(ctx?.degraded?.callers, 'deferred');
    assert.ok(
      ctx?.degraded?.notes.some((n) => n.includes('跨文件调用方未查')),
      '给了同文件边就必须带覆盖范围 note，否则模型会把"同文件"当成"全项目"',
    );
  } finally {
    index.close();
  }
});

test('extract 不传 index：callers/callees = null、degraded.callers = deferred、notes 为空', () => {
  // 与上一条同一个符号、同一份源码，唯一差别是没有 `index`。
  const withIndexWs = makeWorkspace();
  CLEANUP.push(withIndexWs);
  writeTags(withIndexWs);
  const index = createTagIndex(join(withIndexWs, '.codeindex', 'graphic.tags'), { rootDir: withIndexWs });
  try {
    const before = extractSymbol(A_CPP, 'src/a.cpp', 3, { detail: 'full', syntax });
    assert.notEqual(before, null);
    // 这五个字段就是"改造前"的全部可观察差异点；逐个钉死，缺省行为不可能漂移。
    assert.equal(before?.callers, null);
    assert.equal(before?.callees, null);
    assert.equal(before?.degraded?.callers, 'deferred');
    assert.deepEqual(before?.degraded?.notes, []);
  } finally {
    index.close();
  }
});

/* ------------------------------------------------------------------ */
/* 3. explain / explainDeep：deps.tagIndex 真的进了 extract 的参数        */
/* ------------------------------------------------------------------ */

/** 一份字段齐全的 `SymbolContext`（编排层只读 name/relPath/signature/codeBody）。 */
function makeCtx(): SymbolContext {
  return {
    name: 'Helper',
    kind: 'function',
    signature: 'int Helper()',
    relPath: 'src/a.cpp',
    moduleRole: null,
    enclosingContext: 'OHOS::Rosen',
    codeBody: '{ return 1; }',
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
  };
}

/** 记录 `extract` 收到的 opts；返回固定 ctx，绕开真实解析器（这里只验参数形状）。 */
function recordingExtract(): { fn: typeof extractSymbol; opts: unknown[] } {
  const opts: unknown[] = [];
  const fn = ((_source: string, _relPath: string, _line: number, o: unknown) => {
    opts.push(o);
    return makeCtx();
  }) as unknown as typeof extractSymbol;
  return { fn, opts };
}

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

function explainDeps(extract: typeof extractSymbol, tagIndex?: TagIndex): ExplainDeps {
  const base: ExplainDeps = {
    syntax: { parse: () => null, dispose: () => {} },
    client: { complete: async () => ({ text: '{}' }) } as never,
    config: DEFAULT_CONFIG,
    logger: LOGGER,
    glossary: [],
    versions: { glossary: 0, projectCtx: 1 },
    extractSymbol: extract,
  };
  return tagIndex === undefined ? base : { ...base, tagIndex };
}

function deepDeps(extract: typeof extractSymbol, tagIndex?: TagIndex): ExplainDeepDeps {
  const base: ExplainDeepDeps = {
    syntax: { parse: () => null, dispose: () => {} },
    client: { complete: async () => ({ text: '{}' }) } as never,
    config: DEFAULT_CONFIG,
    logger: LOGGER,
    glossary: [],
    versions: { glossary: 0, projectCtx: 1 },
    prev: { l0: null, l1: null },
    extractSymbol: extract,
  };
  return tagIndex === undefined ? base : { ...base, tagIndex };
}

const EXPLAIN_OPTS = { layer: 'L0' as const, detail: 'full' as const, dryRun: true, noCache: true };
const DEEP_OPTS = { layer: 'L2' as const, dryRun: true };

test('explain：deps 没有 tagIndex → extract 的参数里没有 index 键（缺省字节不变）', async () => {
  const { fn, opts } = recordingExtract();
  await explain(REF_A(3), A_CPP, explainDeps(fn), EXPLAIN_OPTS);
  assert.equal(opts.length, 1);
  assert.equal('index' in (opts[0] as object), false, '没索引时不得往 extract 参数里塞 index');
});

test('explain：deps 有 tagIndex → extract 收到同一个 index.tagIndex 实例', async () => {
  const { fn, opts } = recordingExtract();
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  const tagsPath = writeTags(ws);
  const index = createTagIndex(tagsPath, { rootDir: ws });
  try {
    await explain(REF_A(3), A_CPP, explainDeps(fn, index), EXPLAIN_OPTS);
    const passed = (opts[0] as { index?: { tagIndex?: TagIndex } }).index;
    assert.equal(passed?.tagIndex, index, '必须是同一个实例（不是复制/新建）');
  } finally {
    index.close();
  }
});

test('explainDeep：deps 没有 tagIndex → extract 的参数里没有 index 键', async () => {
  const { fn, opts } = recordingExtract();
  await explainDeep(REF_A(3), A_CPP, deepDeps(fn), DEEP_OPTS);
  assert.equal('index' in (opts[0] as object), false);
});

test('explainDeep：deps 有 tagIndex → extract 收到 index.tagIndex', async () => {
  const { fn, opts } = recordingExtract();
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  const tagsPath = writeTags(ws);
  const index = createTagIndex(tagsPath, { rootDir: ws });
  try {
    await explainDeep(REF_A(3), A_CPP, deepDeps(fn, index), DEEP_OPTS);
    assert.equal((opts[0] as { index?: { tagIndex?: TagIndex } }).index?.tagIndex, index);
  } finally {
    index.close();
  }
});

/* ------------------------------------------------------------------ */
/* 4. 适配层：createL0L1Explainer / createDeepLayerRequester 透传       */
/* ------------------------------------------------------------------ */

test('adapters：createL0L1Explainer 把 tagIndex 放进 ExplainDeps', async () => {
  const { createL0L1Explainer } = await adaptersPromise;
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  const index = createTagIndex(writeTags(ws), { rootDir: ws });
  const seen: ExplainDeps[] = [];
  try {
    const run = createL0L1Explainer({
      source: async () => A_CPP,
      syntax: async () => ({ parse: () => null, dispose: () => {} }),
      glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
      getConfig: () => ({ runtime: DEFAULT_CONFIG }) as never,
      getToken: async () => 'test-token',
      logger: LOGGER,
      tagIndex: index,
      explain: (async (_r: SymbolRef, _s: string, deps: ExplainDeps) => {
        seen.push(deps);
        return { ctx: makeCtx(), prompt: { system: '', user: '' }, completion: null, layer: null, key: null,
          timings: { extractMs: 0, promptMs: 0, llmMs: 0, totalMs: 0 } };
      }) as never,
    });
    await run(REF_A(3), 'L0', new AbortController().signal);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.tagIndex, index);
  } finally {
    index.close();
  }
});

test('adapters：createDeepLayerRequester 把 tagIndex 放进 ExplainDeepDeps', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  const { createPrevLayersStore } = await deepFormatPromise;
  const ws = makeWorkspace();
  CLEANUP.push(ws);
  const index = createTagIndex(writeTags(ws), { rootDir: ws });
  const seen: ExplainDeepDeps[] = [];
  try {
    const run = createDeepLayerRequester({
      source: async () => A_CPP,
      syntax: async () => ({ parse: () => null, dispose: () => {} }),
      glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
      getConfig: () => ({ runtime: DEFAULT_CONFIG }) as never,
      getToken: async () => 'test-token',
      logger: LOGGER,
      prev: createPrevLayersStore(),
      tagIndex: index,
      explainDeep: (async (_r: SymbolRef, _s: string, deps: ExplainDeepDeps) => {
        seen.push(deps);
        return { ctx: makeCtx(), prompt: { system: '', user: '' }, fields: { what: 'x', why: 'y' },
          terms: [], truncatedFields: [], completion: null };
      }) as never,
    });
    // `PanelSymbol` 是面板层的形状（symbolId / name / subtitle / relPath / line / bodyHash），
    // 不是 `SymbolRef`——`createDeepLayerRequester` 内部用 `symbolRefOf` 再翻回去。
    const symbol = {
      symbolId: 'src/a.cpp||Helper',
      name: 'Helper',
      subtitle: '函数 · a.cpp:3',
      relPath: 'src/a.cpp',
      line: 3,
      bodyHash: null,
    };
    await run(symbol, 'L2', new AbortController().signal);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.tagIndex, index);
  } finally {
    index.close();
  }
});
