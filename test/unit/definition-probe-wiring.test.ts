/**
 * 「定义位置」探测在 L0/L1 请求器里的接线单测。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要钉住的契约
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **L0 与 L1 都探测**：极简卡首屏只有 L0；只在 L1 探测的话，「定义」这一行要等用户
 *    第二次悬停才出现。这条用例分别跑 L0、L1，断言 `definitionProbeFor` 各被调用一次，
 *    且两次的 `HoverCached.definition` 都等于探测结果。
 * 2. **三项齐全才折成 `definition`**：探测有位置但没有 `uri` 时按「不知道」处理，
 *    `HoverCached` 里**不出现** `definition` 键（不是 `undefined`）——画不成可点的链接，
 *    带 `path`/`line` 只会让下游猜 URI。
 * 3. **探测失败不阻断解释**：探测 reject 时按超时处理，L0 内容照常返回，只是没有定义行。
 * 4. **不接探测时逐字节不变**：缺省 `definitionProbeFor` 时不产生 `definition` 键。
 *
 * 为什么能纯 Node 测：被测函数 `createL0L1Explainer` 在 `adapters.ts`，顶部
 * `import * as vscode`，但函数体只调注入的 `source` / `syntax` / `explain`，从不触碰
 * vscode 成员。与 `hover-panel-shared-memory.test.ts` 同款空桩。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/* ------------------------------------------------------------------ */
/* 0. vscode 空桩                                                       */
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

/** 延迟 import（tsconfig 按 CJS 检查，顶层 await 会报 TS1309）。 */
const adaptersPromise = import('../../src/vscode/adapters.ts');

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

const LOGGER = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** 与 `memoryKeyOf` 无关的简单 ref：不设 `documentUri`，键退回 `relPath`。 */
function makeRef(word = 'Helper'): {
  relPath: string; languageId: string; line: number; character: number;
  word: string; documentVersion: number;
} {
  return { relPath: 'src/a.cpp', languageId: 'cpp', line: 3, character: 0, word, documentVersion: 1 };
}

/** 一份能产出该层内容的 `ExplainResult`（L0 看 `fields.text`，L1 看 `what`/`why`）。 */
function layerResult(layer: 'L0' | 'L1'): unknown {
  return {
    ctx: {
      name: 'Helper', kind: 'function', signature: 'int Helper()', relPath: 'src/a.cpp',
      moduleRole: null, enclosingContext: '', codeBody: '{ return 1; }',
      relatedConstants: [], callers: null, callees: null, siblingSymbols: [],
      fileHeaderComment: null, referencedTypes: null, declFile: null, alternatives: [],
      confidence: 'high', degraded: null,
    },
    prompt: { system: '', user: '' },
    completion: null,
    layer: layer === 'L0'
      ? { fields: { text: '返回 1 的辅助函数。' }, terms: [] }
      : { fields: { what: '返回 1。', why: '给调用方一个常量。' }, terms: [] },
    key: null,
    timings: { extractMs: 0, promptMs: 0, llmMs: 0, totalMs: 0 },
  };
}

/** 造一个 `createL0L1Explainer`，只替换「发请求」与各窄依赖。 */
async function makeRunner(extra: Record<string, unknown>): Promise<
  (ref: ReturnType<typeof makeRef>, layer: 'L0' | 'L1') => Promise<{
    definition?: { path: string; line: number; uri: string } | null;
    l0: string | null;
  }>
> {
  const { createL0L1Explainer } = await adaptersPromise;
  const run = createL0L1Explainer({
    source: async () => 'int Helper() { return 1; }',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
    getConfig: () => ({ runtime: {} }) as never,
    getToken: async () => 'test-token',
    createClient: () => ({ complete: async () => ({ text: '{}' }) }) as never,
    logger: LOGGER,
    explain: (async (
      _ref: unknown,
      _source: string,
      _deps: unknown,
      opts?: { layer: 'L0' | 'L1' },
    ) => layerResult(opts?.layer ?? 'L0')) as never,
    ...extra,
  });
  // 生产调用方总会传 signal（悬停的取消 / 面板的取消）；测试里用不会被 abort 的。
  return (ref, layer) => run(ref, layer, new AbortController().signal);
}

/* ------------------------------------------------------------------ */
/* 1. L0 与 L1 都探测，结果折进 HoverCached.definition                   */
/* ------------------------------------------------------------------ */

test('接线：L0 与 L1 各调用一次 definitionProbeFor，两次都折进 HoverCached.definition', async () => {
  const calls: string[] = [];
  const run = await makeRunner({
    definitionProbeFor: async () => {
      calls.push('probe');
      return {
        definition: { path: 'src/a.cpp', line: 3, snippet: 'int Helper() { return 1; }' },
        clangd: 'ok',
        uri: 'file:///ws/src/a.cpp',
      };
    },
  });

  const l0 = await run(makeRef(), 'L0');
  const l1 = await run(makeRef(), 'L1');

  assert.equal(calls.length, 2, 'L0 与 L1 都必须探测（极简卡首屏只有 L0）');
  const expected = { path: 'src/a.cpp', line: 3, uri: 'file:///ws/src/a.cpp' };
  assert.deepEqual(l0.definition, expected, 'L0 命中也要带定义，否则首屏要等第二次悬停');
  assert.deepEqual(l1.definition, expected);
});

test('接线：没有 definitionProbeFor 时不产生 definition 键（与改造前逐字节相同）', async () => {
  const run = await makeRunner({});
  const l0 = await run(makeRef(), 'L0');
  assert.equal(l0.l0, '返回 1 的辅助函数。');
  assert.equal('definition' in l0, false, '不接探测时不得出现 definition 键，连 undefined 都不行');
});

/* ------------------------------------------------------------------ */
/* 2. 只有位置没有 uri → 按「不知道」处理                                 */
/* ------------------------------------------------------------------ */

test('接线：探测命中但宿主没给 uri → 不产生 definition 键（画不成链接就不画）', async () => {
  const run = await makeRunner({
    definitionProbeFor: async () => ({
      definition: { path: 'src/a.cpp', line: 3, snippet: 'int Helper() { return 1; }' },
      clangd: 'ok',
      // 故意不带 uri：`probeDefinition` 的失败分支就是这种形状。
    }),
  });

  const l0 = await run(makeRef(), 'L0');
  assert.equal(l0.l0, '返回 1 的辅助函数。', '没有 uri 不影响内容本身');
  assert.equal('definition' in l0, false, '缺 uri 时不得带 path/line 让下游猜 URI');
});

/* ------------------------------------------------------------------ */
/* 3. 探测抛错不阻断解释                                                 */
/* ------------------------------------------------------------------ */

test('接线：definitionProbeFor 抛错时按「没查到 + 超时」处理，L0 内容照常返回', async () => {
  const run = await makeRunner({
    definitionProbeFor: async () => {
      throw new Error('clangd 崩了');
    },
  });

  const l0 = await run(makeRef(), 'L0');
  assert.equal(l0.l0, '返回 1 的辅助函数。', '探测失败不得让整层内容一起失败');
  assert.equal('definition' in l0, false);
});

/* ------------------------------------------------------------------ */
/* 4. 结果合并进共享镜像时 definition 不被后到层冲掉                     */
/* ------------------------------------------------------------------ */

test('接线：探测结果随层合并写入共享镜像——第二层命中缓存时仍带定义，不再探测', async () => {
  const { createMemoryLru } = await import('../../src/core/cache/memory.ts');
  const memory = createMemoryLru<Record<string, unknown>>({ capacity: 10 });
  let probes = 0;
  const run = await makeRunner({
    memory,
    definitionProbeFor: async () => {
      probes += 1;
      return {
        definition: { path: 'src/a.cpp', line: 3, snippet: 'int Helper() { return 1; }' },
        clangd: 'ok',
        uri: 'file:///ws/src/a.cpp',
      };
    },
  });

  await run(makeRef(), 'L0');
  const hit = await run(makeRef(), 'L0');
  assert.deepEqual(hit.definition, { path: 'src/a.cpp', line: 3, uri: 'file:///ws/src/a.cpp' }, '命中镜像的定义不能丢');
  assert.equal(probes, 1, '命中共享镜像时不得再探测（重复悬停不为它多付）');
});
