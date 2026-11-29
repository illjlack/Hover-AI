/**
 * 「术语解释」从 `ExplainResult.terms`（id 数组）一路透传到悬停卡片渲染的单测。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 这条链路要防的缺陷（都是「不会报错，只会让卡片悄悄变差」的那类）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. `toHoverCached` 把 id 对照术语表时用了表里的顺序而不是模型给的顺序 → 模型真正
 *    在讲的两个概念反而落选（`termFootnotes` 只取前 2 条）。
 * 2. 查不到的 id 让整层内容失败 → 模型偶尔编一个表里没有的名字，用户连正文都没了。
 * 3. 不传术语表时写了个 `terms: []` → 缓存里「没有术语」和「有但被裁光」分不清。
 * 4. L1 后台合并把用户已经看到过的术语冲掉 → 同一符号两次悬停的脚注跳变。
 * 5. `renderContentBlock` 没消费 `vm.terms` → 前面全打通了，卡片上仍是零脚注。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么能纯 Node 测（不启动 VS Code）
 * ─────────────────────────────────────────────────────────────────────────
 * `toHoverCached` 在 `src/vscode/adapters.ts`，顶部 `import * as vscode`，但被测函数
 * 只读入参、从不触碰 vscode 成员。与 `hover-panel-shared-memory.test.ts` 一样用
 * `module.register` 把 `'vscode'` 解析成空模块即可。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/* ------------------------------------------------------------------ */
/* 0. vscode 空桩（手法同 hover-panel-shared-memory.test.ts）            */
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
const hoverStatePromise = import('../../src/core/hover-state.ts');
const renderPromise = import('../../src/core/render.ts');

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 最少的 `GlossaryEntry` 字段。
 *
 * 不写成 `as GlossaryEntry` 的完整对象是因为本测试只关心 id / term / one_line /
 * analogy；其余字段给占位值，避免夹具的字段噪音盖住被测的映射关系。
 */
function entry(id: string, term: string, oneLine: string, analogy = ''): Record<string, unknown> {
  return {
    id,
    term,
    oneLine,
    one_line: oneLine,
    analogy,
    aliases: [],
    kind: 'concept',
    first_layer: 0,
    detail: '',
    forbidden_in_one_line: [],
    related: [],
    source_refs: [],
    verified: 'human',
    version: 1,
  };
}

/** 一份 `ExplainResult` 的骨架；只写 `toHoverCached` 真正会读的字段。 */
function explainResult(
  fields: Record<string, string>,
  terms: string[],
  kind: string = 'function',
): Record<string, unknown> {
  return { layer: { fields, terms }, ctx: { kind, signature: 'void F()' } };
}

const ref = {
  relPath: 'src/foo.cpp',
  languageId: 'cpp',
  line: 10,
  character: 0,
  word: 'ConsumeFrozenSurfaceBuffers',
  documentVersion: 1,
};

/** 让出若干轮事件循环，等后台 L1 的 `.then` 微任务落定后再断言。 */
function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}

/* ------------------------------------------------------------------ */
/* 1. id → {term, oneLine, analogy} 映射                                */
/* ------------------------------------------------------------------ */

test('toHoverCached：模型给的术语 id 按原顺序映射成渲染形态', async () => {
  const { toHoverCached } = await adaptersPromise;
  const glossary = [
    entry('surface', 'Surface', '能画东西的图像内存'),
    entry('vsync', 'VSync', '屏幕的刷新节拍'),
  ] as never;
  const result = explainResult({ text: '一句话解释' }, ['vsync', 'surface'], 'function');

  const cached = toHoverCached(result as never, 'L0', glossary);

  assert.deepEqual(cached.terms, [
    { term: 'VSync', oneLine: '屏幕的刷新节拍', analogy: '' },
    { term: 'Surface', oneLine: '能画东西的图像内存', analogy: '' },
  ], '必须按模型给的顺序，不按术语表顺序重排');
});

test('toHoverCached：表里查不到的 id 被静默跳过，不抛错也不产生空条目', async () => {
  const { toHoverCached } = await adaptersPromise;
  const glossary = [entry('surface', 'Surface', '能画东西的图像内存')] as never;
  const result = explainResult({ text: '一句话解释' }, ['ghost', 'surface', 'ghost'], 'function');

  const cached = toHoverCached(result as never, 'L0', glossary);

  assert.deepEqual(cached.terms, [{ term: 'Surface', oneLine: '能画东西的图像内存', analogy: '' }]);
});

test('toHoverCached：不传术语表时不产生 terms 键（不是空数组）', async () => {
  const { toHoverCached } = await adaptersPromise;
  const result = explainResult({ text: '一句话解释' }, ['surface'], 'function');

  const cached = toHoverCached(result as never, 'L0');

  assert.equal('terms' in cached, false, '缺省必须逐字节等同改造前：没有 terms 这个键');
});

test('toHoverCached：传了术语表但这一层没点名任何术语，也不产生 terms 键', async () => {
  const { toHoverCached } = await adaptersPromise;
  const glossary = [entry('surface', 'Surface', '能画东西的图像内存')] as never;
  const result = explainResult({ what: '做什么', why: '为什么' }, [], 'function');

  const cached = toHoverCached(result as never, 'L1', glossary);

  assert.equal('terms' in cached, false);
});

/* ------------------------------------------------------------------ */
/* 2. L1 后台合并：prev 的 terms 优先                                   */
/* ------------------------------------------------------------------ */

test('mergeLayerIntoMemory：prev 的 terms 优先于后到那一层的 terms', async () => {
  const { mergeLayerIntoMemory } = await hoverStatePromise;
  const mem = new Map<string, unknown>();
  const memory = {
    get: (k: string) => mem.get(k) as never,
    set: (k: string, v: unknown) => {
      mem.set(k, v);
    },
  };
  const prevTerms = [{ term: 'Surface', oneLine: '先到的一句话', analogy: '' }];
  const lateTerms = [{ term: 'VSync', oneLine: '后到的一句话', analogy: '' }];

  mergeLayerIntoMemory(memory, 'k', 'L0', { l0: '正文', l1: null, terms: prevTerms });
  mergeLayerIntoMemory(memory, 'k', 'L1', {
    l0: null,
    l1: { what: '做什么', why: '为什么' },
    terms: lateTerms,
  });

  assert.deepEqual((mem.get('k') as { terms?: unknown }).terms, prevTerms, '用户已经看过的术语不得被 L1 冲掉');
});

test('mergeLayerIntoMemory：prev 没带 terms 时采用后到那层的 terms', async () => {
  const { mergeLayerIntoMemory } = await hoverStatePromise;
  const mem = new Map<string, unknown>();
  const memory = {
    get: (k: string) => mem.get(k) as never,
    set: (k: string, v: unknown) => {
      mem.set(k, v);
    },
  };
  const lateTerms = [{ term: 'VSync', oneLine: '后到的一句话', analogy: '' }];

  mergeLayerIntoMemory(memory, 'k', 'L0', { l0: '正文', l1: null });
  mergeLayerIntoMemory(memory, 'k', 'L1', {
    l0: null,
    l1: { what: '做什么', why: '为什么' },
    terms: lateTerms,
  });

  assert.deepEqual((mem.get('k') as { terms?: unknown }).terms, lateTerms);
});

test('编排后台 L1：L0 已带 terms 时，L1 落盘不覆盖它（用户第二次悬停脚注不变）', async () => {
  const { resolveContentHover, createInteractionGate, memoryKeyOf } = await hoverStatePromise;
  const mem = new Map<string, unknown>();
  const l0Terms = [{ term: 'Surface', oneLine: 'L0 的解释', analogy: '' }];
  const l1Terms = [{ term: 'VSync', oneLine: 'L1 的解释', analogy: '' }];
  let l1Resolve: ((v: unknown) => void) | undefined;

  const out = await resolveContentHover(
    ref,
    {
      settings: { enabled: true, enabledLanguages: ['cpp'], hardTimeoutMs: 2500, hoverMaxLines: 10 },
      memory: {
        get: (k: string) => mem.get(k) as never,
        set: (k: string, v: unknown) => {
          mem.set(k, v);
        },
      },
      gate: createInteractionGate(),
      gateway: () => 'online',
      hasToken: () => true,
      explain: (_r: unknown, layer: string) => {
        if (layer === 'L0') return Promise.resolve({ l0: 'L0 正文', l1: null, terms: l0Terms });
        return new Promise((r) => {
          l1Resolve = r as never;
        });
      },
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined },
      now: () => 1000,
    } as never,
    new AbortController().signal,
  );

  assert.ok(out !== null);
  l1Resolve?.({ l0: null, l1: { what: '做什么', why: '为什么' }, terms: l1Terms });
  await tick();

  assert.deepEqual(
    (mem.get(memoryKeyOf(ref)) as { terms?: unknown }).terms,
    l0Terms,
    '后台 L1 合并必须保留 L0 已写入的 terms',
  );
});

/* ------------------------------------------------------------------ */
/* 3. 渲染：vm.terms 变成「术语：解释」脚注行                            */
/* ------------------------------------------------------------------ */

/** 构造一个内容块 vm，只覆盖测试关心的字段。 */
function contentVm(terms: unknown[]): Record<string, unknown> {
  return {
    title: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · src/foo.cpp:10',
    l0: '一句话解释。',
    l1: null,
    footnotes: [],
    links: [],
    truncated: false,
    kind: 'content',
    terms,
  };
}

test('渲染：vm.terms 产出「术语：解释」行，放在正文之后、链接行之前', async () => {
  const { renderHoverModel } = await renderPromise;
  const vm = contentVm([{ term: 'Surface', oneLine: '能画东西的图像内存', analogy: '' }]);
  vm['links'] = [{ label: '深入', command: 'hoverAi.explainDeeper', args: [] }];

  const blocks = renderHoverModel(vm as never, { maxLines: 0, maxWidthPx: 500 });
  const footnoteIndex = blocks.findIndex((b) => b.includes('Surface：能画东西的图像内存'));
  const linkIndex = blocks.findIndex((b) => b.includes('[深入]'));

  assert.ok(footnoteIndex >= 0, '卡片里必须出现「术语：解释」形式的行');
  assert.ok(footnoteIndex < linkIndex, '术语脚注必须在链接行之前');
  assert.ok(footnoteIndex > blocks.indexOf('一句话解释。'), '术语脚注必须在正文之后');
});

test('渲染：vm.terms 超过 2 条时只渲染前 2 条', async () => {
  const { renderHoverModel } = await renderPromise;
  const vm = contentVm([
    { term: 'Surface', oneLine: '能画东西的图像内存', analogy: '' },
    { term: 'VSync', oneLine: '屏幕的刷新节拍', analogy: '' },
    { term: 'Node', oneLine: '一个能单独摆放的小块', analogy: '' },
  ]);

  const joined = renderHoverModel(vm as never, { maxLines: 0, maxWidthPx: 500 }).join('\n\n');

  assert.match(joined, /Surface：能画东西的图像内存/);
  assert.match(joined, /VSync：屏幕的刷新节拍/);
  assert.doesNotMatch(joined, /Node：一个能单独摆放的小块/, '最多 2 条，第 3 条必须丢弃');
});

test('渲染：没有 terms 键的 vm 不产出任何术语脚注（老路径逐字节不变）', async () => {
  const { renderHoverModel } = await renderPromise;
  const vm = contentVm([]);
  delete vm['terms'];

  const blocks = renderHoverModel(vm as never, { maxLines: 0, maxWidthPx: 500 });

  assert.equal(blocks.some((b) => b.includes('：')), false, '正文之外不得凭空多出术语行');
});

test('渲染：离线块命中缓存时也渲染缓存内容的术语（提示与链接仍在）', async () => {
  const { renderHoverModel } = await renderPromise;
  const vm = contentVm([{ term: 'Surface', oneLine: '能画东西的图像内存', analogy: '' }]);
  vm['kind'] = 'offline';
  vm['footnotes'] = ['AI 解释暂不可用，当前为离线模式'];
  vm['links'] = [{ label: '重试', command: 'hoverAi.retryThis', args: [] }];

  const blocks = renderHoverModel(vm as never, { maxLines: 0, maxWidthPx: 500 });
  const joined = blocks.join('\n\n');

  assert.match(joined, /Surface：能画东西的图像内存/);
  assert.match(joined, /\[重试\]/);
});
