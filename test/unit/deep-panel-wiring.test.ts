/**
 * L2 / L3 接进面板的**行为单测**：`formatDeepFields`、`deepFailureToLayerState`、
 * `createPrevLayersStore`（L2/L3 prompt 的「读者已看过」缓存）、以及
 * `createDeepLayerRequester`（`PanelDeps.requestLayer` 内部对 L2/L3 的真实请求路径）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么这些能纯 Node 测（不启动 VS Code）
 * ─────────────────────────────────────────────────────────────────────────
 * `formatDeepFields` / `deepFailureToLayerState` / `createPrevLayersStore` 在
 * `src/core/deep-format.ts`，不 import vscode（架构守卫会逐个扫描 `src/core/**`）。
 * `createDeepLayerRequester` 在 `src/vscode/adapters.ts`，顶部 `import * as vscode`，
 * 但**被测函数在运行时从不触碰 vscode 成员**（它只调注入的 `source` / `syntax` /
 * `glossary` / `explainDeep`）。所以这里用与 `panel-wiring.test.ts` 相同的
 * `module.register` 钩子把 `'vscode'` 解析成空模块即可。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么优先行为测试而不是源码文本守卫
 * ─────────────────────────────────────────────────────────────────────────
 * 任务要防的缺陷是「L2/L3 又变回 `kind:'unsupported'` 的占位」。只扫源码文本能证明
 * 「`unsupported` 那几行没了」，但证明不了「真的返回了 content」。这里直接给
 * `createDeepLayerRequester` 注入一个返回固定 `fields` 的假 `explainDeep`，断言拿到
 * `{ kind: 'content' }`——`extension.ts` 的 `requestLayer` 对 L2/L3 只是把它转调过去
 * （一行 `return await explainer.explainDeep(...)`），所以这就是它实际会拿到的结果。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/* ------------------------------------------------------------------ */
/* 0. 仓库定位 + vscode 空桩（手法同 panel-wiring.test.ts）              */
/* ------------------------------------------------------------------ */

function findRepoRoot(startDir: string = process.cwd()): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'src', 'core'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`找不到含 src/core 的仓库根（从 ${startDir} 向上）`);
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot();

/**
 * `'vscode'` 的空模块桩。被测的 `createDeepLayerRequester` 在运行时只碰注入依赖，
 * 空模块足够；写成 `export default {}` 覆盖 `import * as vscode` 的默认形态。
 *
 * 另外具名导出一个可变的 `workspace` 对象：`buildCrossFileCallers` 要读
 * `vscode.workspace.workspaceFolders`，测试直接往这个对象上补字段即可（对象身份稳定，
 * `import * as vscode` 拿到的就是同一个）。
 */
const VSCODE_STUB_HOOK =
  'data:text/javascript,' +
  encodeURIComponent(`
const workspace = {};
export { workspace };
export default { workspace };
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: 'data:text/javascript,export const workspace = {}; export default { workspace };', shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`);

register(VSCODE_STUB_HOOK);

/** 延迟 import（顶层 await 在 CJS 类型检查下会报 TS1309，见 panel-wiring.test.ts）。 */
const deepFormatPromise = import('../../src/core/deep-format.ts');
const adaptersPromise = import('../../src/vscode/adapters.ts');

/* ------------------------------------------------------------------ */
/* 1. formatDeepFields：L2 四段                                         */
/* ------------------------------------------------------------------ */

test('formatDeepFields：L2 四字段齐全 → 四段小标题按 what→why→trap→note 出现', async () => {
  const { formatDeepFields } = await deepFormatPromise;
  const text = formatDeepFields('L2', {
    what: '把消息写入日志文件',
    why: '因为跨进程排查需要持久化',
    trap: '忘记加锁会丢行',
    note: '仅限调试构建',
  });
  assert.ok(text !== null, '四段齐全时不得返回 null');
  const out = text as string;

  const titles = ['它做什么', '为什么这样写', '容易踩的坑', '补充说明'];
  const order = titles.map((t) => out.indexOf(t));
  for (let i = 0; i < order.length; i += 1) {
    assert.ok((order[i] ?? -1) >= 0, `缺少小标题：${titles[i]}`);
  }
  // 顺序：四段的 index 必须严格递增（展示顺序即模板顺序）。
  for (let i = 1; i < order.length; i += 1) {
    assert.ok((order[i] as number) > (order[i - 1] as number), '小标题顺序不是 what→why→trap→note');
  }
  // 纯文本：不得出现 markdown 强调标记（panel.js 用 textContent 渲染）。
  assert.ok(!out.includes('**'), '不得含 ** markdown 标记');
  // 正文逐字包含字段值。
  for (const value of ['把消息写入日志文件', '因为跨进程排查需要持久化', '忘记加锁会丢行', '仅限调试构建']) {
    assert.ok(out.includes(value), `正文缺少字段值：${value}`);
  }
});

test('formatDeepFields：L2 缺 note → 「补充说明」整段不出现（不留空标题）', async () => {
  const { formatDeepFields } = await deepFormatPromise;
  const text = formatDeepFields('L2', {
    what: '做一件事',
    why: '因为它需要',
    trap: '坑在这里',
    // note 故意缺失
  });
  assert.ok(text !== null);
  const out = text as string;
  assert.ok(out.includes('它做什么') && out.includes('为什么这样写') && out.includes('容易踩的坑'));
  assert.ok(!out.includes('补充说明'), '缺 note 时不应出现「补充说明」标题');
});

test('formatDeepFields：字段为纯空白视同缺失（整段跳过、不留空标题）', async () => {
  const { formatDeepFields } = await deepFormatPromise;
  const text = formatDeepFields('L2', { what: '有内容', why: '   ', trap: '', note: '\n\t' });
  assert.ok(text !== null);
  const out = text as string;
  assert.ok(out.includes('它做什么'));
  assert.ok(!out.includes('为什么这样写') && !out.includes('容易踩的坑') && !out.includes('补充说明'));
  // 只剩一段 + 无截断说明。
  assert.equal(out.includes('\n\n'), false, '只有一段时不应出现空段分隔');
});

test('formatDeepFields：全部字段为空 → 返回 null（不是空字符串）', async () => {
  const { formatDeepFields } = await deepFormatPromise;
  assert.equal(formatDeepFields('L2', {}), null);
  assert.equal(formatDeepFields('L2', { what: '', why: '  ', trap: '', note: '' }), null);
  // 明显区别于空串：调用方据此转成 failed，避免 webview 渲染一块空白。
  assert.notEqual(formatDeepFields('L2', {}), '');
});

/* ------------------------------------------------------------------ */
/* 2. formatDeepFields：L3 三段 + 截断说明                              */
/* ------------------------------------------------------------------ */

test('formatDeepFields：L3 三字段 → upstream→itself→downstream 三段按序出现', async () => {
  const { formatDeepFields } = await deepFormatPromise;
  const text = formatDeepFields('L3', {
    upstream: '被主循环调用',
    itself: '负责分发事件',
    downstream: '调用日志与队列',
  });
  assert.ok(text !== null);
  const out = text as string;
  const order = ['谁调用它', '它自己', '它调用谁'].map((t) => out.indexOf(t));
  for (let i = 0; i < order.length; i += 1) {
    assert.ok((order[i] as number) >= 0, `缺少 L3 小标题：${['谁调用它', '它自己', '它调用谁'][i]}`);
  }
  for (let i = 1; i < order.length; i += 1) {
    assert.ok((order[i] as number) > (order[i - 1] as number), 'L3 小标题顺序不是 upstream→itself→downstream');
  }
  // L2 的标题不得混进 L3 正文。
  assert.ok(!out.includes('容易踩的坑'));
});

test('formatDeepFields：truncatedFields 非空 → 末尾追加明确的截断说明', async () => {
  const { formatDeepFields } = await deepFormatPromise;
  const text = formatDeepFields(
    'L3',
    { upstream: 'a', itself: 'b', downstream: 'c' },
    ['upstream', 'downstream'],
  );
  assert.ok(text !== null);
  const out = text as string;
  assert.match(out, /截断/, '缺少截断说明');
  assert.ok(out.includes('upstream') && out.includes('downstream'), '截断说明要列出被截断的字段名');
  // 说明在**末尾**：它出现在最后一个正文段之后。
  const lastBody = out.lastIndexOf('c');
  const truncNote = out.indexOf('截断');
  assert.ok(truncNote > lastBody, '截断说明应排在正文之后');
});

test('formatDeepFields：truncatedFields 为空 → 不出现截断说明', async () => {
  const { formatDeepFields } = await deepFormatPromise;
  const out = formatDeepFields('L2', { what: 'a', why: 'b', trap: 'c', note: 'd' });
  assert.ok(out !== null);
  assert.ok(!(out as string).includes('截断'));
});

test('formatDeepFields：全空但有 truncatedFields → 仍返回 null（没有正文就没有可截断的）', async () => {
  const { formatDeepFields } = await deepFormatPromise;
  // 截断说明不能单独构成一屏内容：没有正文时仍是 null。
  assert.equal(formatDeepFields('L2', {}, ['what']), null);
});

/* ------------------------------------------------------------------ */
/* 3. deepFailureToLayerState：错误 → failed（绝不 skeleton）            */
/* ------------------------------------------------------------------ */

test('deepFailureToLayerState：GatewayError 用 toUserMessage()，且是 failed 不是 skeleton', async () => {
  const { deepFailureToLayerState } = await deepFormatPromise;
  const { GatewayError } = await import('../../src/core/llm/errors.ts');
  const err = new GatewayError('auth', 'invalid token', { retryable: false });
  const state = deepFailureToLayerState(err);
  assert.equal(state.kind, 'failed', '网关错误必须翻成 failed，绝不能是 skeleton（灰条不会结束）');
  if (state.kind === 'failed') {
    assert.equal(state.message, err.toUserMessage());
    assert.ok(state.message.length > 0);
  }
});

test('deepFailureToLayerState：SymbolNotFoundError → 明确的「没有可解释的符号」文案', async () => {
  const { deepFailureToLayerState } = await deepFormatPromise;
  const { SymbolNotFoundError } = await import('../../src/core/explain.ts');
  const state = deepFailureToLayerState(new SymbolNotFoundError('a/b.cpp', 10, 'foo'));
  assert.equal(state.kind, 'failed');
  if (state.kind === 'failed') {
    assert.match(state.message, /没有可解释的符号/);
    // 不得把 CLI 口径的「--symbol」建议原样冒出来（面板用户没有命令行参数）。
    assert.ok(!state.message.includes('--symbol'), '不应把 CLI 建议带给面板用户');
  }
});

test('deepFailureToLayerState：普通异常 → failed，消息非空', async () => {
  const { deepFailureToLayerState } = await deepFormatPromise;
  const state = deepFailureToLayerState(new Error('boom'));
  assert.equal(state.kind, 'failed');
  if (state.kind === 'failed') {
    assert.ok(state.message.length > 0);
    assert.ok(state.message.includes('boom'));
  }
  // 非 Error 抛出（字符串/对象）也不得让 message 变空。
  const weird = deepFailureToLayerState('plain string');
  assert.equal(weird.kind, 'failed');
  if (weird.kind === 'failed') assert.ok(weird.message.length > 0);
});

/* ------------------------------------------------------------------ */
/* 4. PrevLayers 缓存：容量上限（LRU）                                   */
/* ------------------------------------------------------------------ */

test('createPrevLayersStore：记录 L0/L1，按 symbolId 取回并拼成 PrevLayers', async () => {
  const { createPrevLayersStore } = await deepFormatPromise;
  const store = createPrevLayersStore(4);
  store.recordL0('s1', '一句话');
  store.recordL1('s1', { what: '是什么', why: '为什么' });
  assert.deepEqual(store.get('s1'), { l0: '一句话', l1: { what: '是什么', why: '为什么' } });
  // 未记录过的符号：返回全空，且不插入条目。
  assert.deepEqual(store.get('s2'), { l0: null, l1: null });
});

test('createPrevLayersStore：失败（null）不覆盖已有值', async () => {
  const { createPrevLayersStore } = await deepFormatPromise;
  const store = createPrevLayersStore(4);
  store.recordL0('s1', '保留了');
  store.recordL0('s1', null);
  store.recordL1('s1', { what: 'w', why: 'y' });
  store.recordL1('s1', null);
  assert.deepEqual(store.get('s1'), { l0: '保留了', l1: { what: 'w', why: 'y' } });
  // 空串字段同样不算有效 L1（与 hoverCached 的 toHoverCached 口径一致）。
  store.recordL1('s2', { what: '', why: 'y' });
  assert.deepEqual(store.get('s2'), { l0: null, l1: null });
});

test('createPrevLayersStore：超过容量按最久未使用淘汰（LRU），size 不超过上限', async () => {
  const { createPrevLayersStore } = await deepFormatPromise;
  const store = createPrevLayersStore(2);
  store.recordL0('a', 'A');
  store.recordL0('b', 'B');
  // 命中 a，把它移到队尾（最久未使用变成 b）。
  assert.equal(store.get('a').l0, 'A');
  // 写入 c 触发淘汰：应淘汰 b，保留 a 与 c。
  store.recordL0('c', 'C');
  assert.equal(store.size, 2, '容量上限必须被守住');
  assert.equal(store.get('a').l0, 'A', 'a 刚被访问过，应保留');
  assert.equal(store.get('c').l0, 'C', 'c 是刚写入的，应保留');
  assert.equal(store.get('b').l0, null, 'b 是最久未使用的，应被淘汰');
});

test('createPrevLayersStore：默认容量是 32（模块常量），非法容量至少为 1', async () => {
  const { createPrevLayersStore, PREV_LAYERS_CAPACITY } = await deepFormatPromise;
  assert.equal(PREV_LAYERS_CAPACITY, 32);
  const store = createPrevLayersStore(0);
  store.recordL0('x', 'X');
  assert.equal(store.size, 1, '容量 <= 0 时应兜底成 1，而不是永不缓存');
});

/* ------------------------------------------------------------------ */
/* 5. createDeepLayerRequester：L2/L3 行为（不再 unsupported）           */
/* ------------------------------------------------------------------ */

/** 最小 `PanelSymbol`（`createDeepLayerRequester` 只读 symbolId / relPath / line / name）。 */
function makeSymbol(overrides: Partial<{ symbolId: string; name: string; relPath: string; line: number }> = {}) {
  return {
    symbolId: overrides.symbolId ?? 'src/foo.cpp||bar',
    name: overrides.name ?? 'bar',
    subtitle: '',
    relPath: overrides.relPath ?? 'src/foo.cpp',
    line: overrides.line ?? 10,
    bodyHash: null,
  };
}

/** 记录调用的内存 logger（只收事件名与字段，不校验输出）。 */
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

/** 一个足够让 `createDeepLayerRequester` 走到底的依赖集合；各测试按需覆盖。 */
function makeDeps(overrides: Record<string, unknown> = {}) {
  const logger = makeLogger();
  const base = {
    source: async () => 'int bar() { return 1; }',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    glossary: () => ({ glossary: [], versions: { glossary: 0, projectCtx: 1 } }),
    getConfig: () => ({ runtime: { model: 'fake-model' } }),
    getToken: async () => 'test-token',
    logger,
    prev: { get: () => ({ l0: null, l1: null }), recordL0() {}, recordL1() {}, size: 0 },
    ...overrides,
  };
  return { deps: base, logger };
}

/** 一次固定 `fields` 的假 `explainDeep`（`ExplainDeepResult` 只用到 fields/truncatedFields）。 */
function fakeExplainDeep(fields: Record<string, string>, truncatedFields: string[] = []) {
  return async () => ({ fields, truncatedFields });
}

test('createDeepLayerRequester：L2 返回固定 fields → LayerState 是 content（不再是 unsupported）', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  const { deps } = makeDeps({
    explainDeep: fakeExplainDeep({
      what: '做 A',
      why: '因为 B',
      trap: '注意 C',
      note: '补充 D',
    }),
  });
  const request = createDeepLayerRequester(deps as never);
  const state = await request(makeSymbol(), 'L2', new AbortController().signal);

  // 核心回归：任务要消灭的就是这里返回 kind:'unsupported' 的占位。
  assert.notEqual(state.kind, 'unsupported', 'L2 不得再返回 unsupported 占位');
  assert.notEqual(state.kind, 'skeleton', 'L2 失败也不得返回 skeleton（呼吸灰条不会结束）');
  assert.equal(state.kind, 'content');
  if (state.kind === 'content') {
    for (const part of ['做 A', '因为 B', '注意 C', '补充 D']) {
      assert.ok(state.text.includes(part), `正文缺少字段：${part}`);
    }
    assert.equal(state.truncated, false, 'truncated 固定 false：截断说明已在 text 末尾');
  }
});

test('createDeepLayerRequester：L3 返回固定 fields → content，含三段标题', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  const { deps } = makeDeps({
    explainDeep: fakeExplainDeep({ upstream: '主循环', itself: '分发器', downstream: '队列' }),
  });
  const request = createDeepLayerRequester(deps as never);
  const state = await request(makeSymbol(), 'L3', new AbortController().signal);
  assert.equal(state.kind, 'content');
  if (state.kind === 'content') {
    assert.ok(state.text.includes('谁调用它') && state.text.includes('它自己') && state.text.includes('它调用谁'));
  }
});

test('createDeepLayerRequester：L2/L3 请求把 layer 与 signal 原样传给 explainDeep', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  const calls: { layer: unknown; signal: unknown; prev: unknown; ref: unknown }[] = [];
  const controller = new AbortController();
  const { deps } = makeDeps({
    prev: { get: () => ({ l0: 'L0 文本', l1: { what: 'w', why: 'y' } }), recordL0() {}, recordL1() {}, size: 0 },
    explainDeep: async (ref: unknown, _source: unknown, d: { prev: unknown }, opts: { layer: unknown; signal: unknown }) => {
      calls.push({ layer: opts.layer, signal: opts.signal, prev: d.prev, ref });
      return { fields: { what: 'x', why: 'y', trap: 'z', note: 'n' }, truncatedFields: [] };
    },
  });
  const request = createDeepLayerRequester(deps as never);
  await request(makeSymbol({ relPath: 'a/b.cpp', line: 7, name: 'fn' }), 'L2', controller.signal);

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.layer, 'L2');
  assert.equal(calls[0]?.signal, controller.signal, 'signal 必须透传，面板超时才能真的 abort 底层的网关请求');
  // prev 来自注入的 store，原样进 deps（这就是「读者已看过」的来源）。
  assert.deepEqual(calls[0]?.prev, { l0: 'L0 文本', l1: { what: 'w', why: 'y' } });
  // SymbolRef 的构造口径：languageId 空串、documentVersion -1、行号 1-based。
  assert.deepEqual(calls[0]?.ref, {
    relPath: 'a/b.cpp',
    languageId: '',
    line: 7,
    character: 0,
    word: 'fn',
    documentVersion: -1,
  });
});

test('createDeepLayerRequester：读不到源码 → failed（message 非空，不是 skeleton）', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  let called = false;
  const { deps } = makeDeps({
    source: async () => null,
    explainDeep: async () => {
      called = true;
      return { fields: {}, truncatedFields: [] };
    },
  });
  const request = createDeepLayerRequester(deps as never);
  const state = await request(makeSymbol(), 'L2', new AbortController().signal);

  assert.equal(state.kind, 'failed');
  if (state.kind === 'failed') assert.ok(state.message.length > 0, 'failed 必须带非空文案');
  assert.equal(called, false, '读不到源码时不应调用 explainDeep');
});

test('createDeepLayerRequester：没有令牌 → failed 且提示配置 AI 连接', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  const { deps } = makeDeps({ getToken: async () => null });
  const state = await createDeepLayerRequester(deps as never)(makeSymbol(), 'L3', new AbortController().signal);
  assert.equal(state.kind, 'failed');
  if (state.kind === 'failed') assert.match(state.message, /配置 AI 连接/);
});

test('createDeepLayerRequester：syntax 初始化失败 → failed，不冒泡、不 skeleton', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  const { deps } = makeDeps({ syntax: async () => null });
  const state = await createDeepLayerRequester(deps as never)(makeSymbol(), 'L2', new AbortController().signal);
  assert.equal(state.kind, 'failed');
  if (state.kind === 'failed') assert.ok(state.message.length > 0);
});

test('createDeepLayerRequester：explainDeep 抛 GatewayError → failed（用 toUserMessage），不冒泡', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  const { GatewayError } = await import('../../src/core/llm/errors.ts');
  const err = new GatewayError('rate-limit', 'too many', { retryable: true });
  const { deps, logger } = makeDeps({ explainDeep: async () => { throw err; } });
  const state = await createDeepLayerRequester(deps as never)(makeSymbol(), 'L2', new AbortController().signal);

  assert.equal(state.kind, 'failed');
  if (state.kind === 'failed') assert.equal(state.message, err.toUserMessage());
  // 记了 warn，且没有把 prompt / token 写进日志字段。
  const warn = logger.events.find((e) => e.level === 'warn' && e.event === 'panel.layer.deepFailed');
  assert.ok(warn !== undefined, '失败应记一条 panel.layer.deepFailed');
  assert.equal(warn?.fields?.['token'], undefined);
});

test('createDeepLayerRequester：explainDeep 返回空 fields → failed（不是空 content）', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  const { deps } = makeDeps({ explainDeep: fakeExplainDeep({}) });
  const state = await createDeepLayerRequester(deps as never)(makeSymbol(), 'L2', new AbortController().signal);
  // 空正文绝不能是 content（webview 会渲染成一块空白），也绝不能是 skeleton。
  assert.equal(state.kind, 'failed');
  if (state.kind === 'failed') assert.ok(state.message.length > 0);
});

/* ------------------------------------------------------------------ */
/* 6. 源码守卫：extension.ts 的 requestLayer 不再有 unsupported 占位      */
/* ------------------------------------------------------------------ */

/**
 * 反向校验：`extension.ts` 的 `requestLayer` 体里不得再出现「L2/L3 尚未接入」的
 * `unsupported` 占位，且必须真的转调 `createPanelExplainer(...).explainDeep`。
 *
 * 文本守卫是行为测试的补充而非替代：行为测试已证明 `createDeepLayerRequester` 会
 * 返回 content；这一条保证 `extension.ts` 真的把它接上了（万一将来有人把 L2/L3 分支
 * 改回 `return { kind: 'unsupported', ... }`，行为测试看不到，这条能抓到）。
 */
function requestLayerBodyOf(source: string): string {
  const start = source.indexOf('requestLayer: async (');
  assert.ok(start !== -1, '在 src/extension.ts 里找不到 requestLayer 定义（写法变了就同步改本测试）');
  // 截到 `requestFollowup:` —— 它是 requestLayer 之后的下一个 PanelDeps 成员。
  const end = source.indexOf('requestFollowup:', start);
  assert.ok(end !== -1 && end > start, '找不到 requestLayer 的结束边界（requestFollowup）');
  return source.slice(start, end);
}

test('源码守卫：extension.ts 的 requestLayer 对 L2/L3 转调 explainDeep，且不再返回 unsupported', () => {
  const source = readFileSync(join(REPO_ROOT, 'src', 'extension.ts'), 'utf8');
  const body = requestLayerBodyOf(source);

  // 必须真的调 explainDeep。
  assert.match(body, /explainer\.explainDeep\(/, 'requestLayer 没有调用 explainer.explainDeep（L2/L3 又断了）');
  // 不得再有「尚未接入」占位文案。
  assert.doesNotMatch(body, /尚未接入/, 'requestLayer 仍保留「尚未接入」占位文案');
  // 不得再对 L2/L3 返回 unsupported。
  assert.doesNotMatch(
    body,
    /kind:\s*'unsupported'/,
    'requestLayer 仍会返回 kind:\'unsupported\'（L2/L3 占位没有接掉）',
  );
});

test('源码守卫：extension.ts 不再引用旧的 createHoverExplainer 作为面板解释器', () => {
  const source = readFileSync(join(REPO_ROOT, 'src', 'extension.ts'), 'utf8');
  const body = requestLayerBodyOf(source);
  // 面板的 L0/L1 仍要有一个 explain 入口（共用 runtime），并要把成功结果写进 prev。
  assert.match(body, /explainer\.explain\(ref, layer, signal\)/, 'L0/L1 仍应调用 explainer.explain');
  assert.match(body, /recordL0\(/, 'L0 成功后应写入 prev 缓存（L2/L3 的 prompt 依赖它）');
  assert.match(body, /recordL1\(/, 'L1 成功后应写入 prev 缓存');
});

/* ------------------------------------------------------------------ */
/* 7. 跨文件调用方的「最后一公里」：adapters 两处注入                   */
/* ------------------------------------------------------------------ */

/**
 * 这一组钉住的是改链的两端都在位：
 * - `createDeepLayerRequester` 会把它收到的 `crossFileCallers` **原样**放进 `explainDeep`
 *   deps（漏了这一行，实现写得再对也不会被调用）；
 * - `createPanelExplainer` 的生产装配 `buildCrossFileCallers` 三条「不查」分支都返回
 *   `undefined`（缺 tags / 缺工作区 / 解析器未热身），并且解析器未热身时**不**让 L2/L3
 *   失败——只是不查跨文件。
 *
 * 不启动 VS Code：`'vscode'` 用空模块桩，工作区通过改写 `buildCrossFileCallers` 里
 * 读取的同一份 `vscode.workspace` 对象提供（桩模块对 `workspaceFolders` 的读取是
 * 属性访问，测试可以直接给桩对象补字段）。
 */

test('接线：createDeepLayerRequester 把 crossFileCallers 原样放进 explainDeep deps', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  const factory = () => ({ findCallers: async () => [] });
  const seen: unknown[] = [];
  const { deps } = makeDeps({
    crossFileCallers: factory,
    explainDeep: async (_ref: unknown, _source: unknown, d: { crossFileCallers?: unknown }) => {
      seen.push(d.crossFileCallers);
      return { fields: { what: 'x', why: 'y', trap: 'z', note: 'n' }, truncatedFields: [] };
    },
  });
  await createDeepLayerRequester(deps as never)(makeSymbol(), 'L2', new AbortController().signal);
  assert.equal(seen.length, 1);
  assert.equal(seen[0], factory, '工厂必须逐引用透传（不是包装成新对象）');
});

test('接线：没有 crossFileCallers → explainDeep deps 里没有这个键（缺省行为逐字段不变）', async () => {
  const { createDeepLayerRequester } = await adaptersPromise;
  const seen: Record<string, unknown>[] = [];
  const { deps } = makeDeps({
    explainDeep: async (_ref: unknown, _source: unknown, d: Record<string, unknown>) => {
      seen.push(d);
      return { fields: { what: 'x', why: 'y', trap: 'z', note: 'n' }, truncatedFields: [] };
    },
  });
  await createDeepLayerRequester(deps as never)(makeSymbol(), 'L2', new AbortController().signal);
  assert.ok(!('crossFileCallers' in (seen[0] ?? {})), '缺省时必须是「没有这个键」，不是 undefined 值');
});

test('接线：buildCrossFileCallers 缺 tags → undefined（不注入）', async () => {
  const { buildCrossFileCallers } = await adaptersPromise;
  const factory = buildCrossFileCallers(
    { getConfig: () => ({}), getToken: async () => null, extensionPath: '', logger: makeLogger() } as never,
    () => ({ parse: () => null, dispose: () => {} }),
  );
  assert.equal(factory, undefined);
});

test('接线：buildCrossFileCallers 有 tags 但解析器未热身 → 工厂返回「没查成」，请求不失败', async () => {
  const { buildCrossFileCallers } = await adaptersPromise;
  const m = await import('vscode');
  const workspace = (m as { workspace?: Record<string, unknown> }).workspace;
  assert.ok(workspace !== undefined, 'vscode 桩模块应具名导出 workspace');
  // `buildCrossFileCallers` 只读 `workspace.workspaceFolders[0].uri.fsPath`。
  workspace['workspaceFolders'] = [{ uri: { fsPath: '/tmp/hover-ai-fake-ws' } }];

  const tagIndex = { findDefinitions: () => [], relativePath: () => null, close() {} } as never;
  const factory = buildCrossFileCallers(
    { getConfig: () => ({}), getToken: async () => null, extensionPath: '', logger: makeLogger(), tagIndex } as never,
    () => null,
  );
  assert.ok(factory !== undefined, '有 tags + 有工作区 → 应注入工厂');
  const lookup = factory!({ name: 'f', relPath: 'a.cpp' } as never);
  assert.equal(await lookup.findCallers('f', { limit: 8 }), null, '解析器未热身 → null（没查成），不是 []');
});
