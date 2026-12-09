/**
 * 「术语解释」进入讲解面板的单测（`hoverCachedToLayerState` 消费 `HoverCached.terms`）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的缺陷
 * ─────────────────────────────────────────────────────────────────────────
 * 悬停侧早已能显示术语脚注，面板侧却把 `cached.terms` 整段丢掉：同一个符号，悬停里
 * 有「术语：…」，打开面板就只剩正文。根因是 `hoverCachedToLayerState` 只取了
 * `l0` / `l1`，把镜像里已经准备好的术语忘了。本文件钉住三件事：
 *   1. 有术语时，`text` 里必须有那些脚注，且与 `core/render.ts` 的 `termFootnotes()`
 *      输出**逐字一致**（排版口径只允许有一份实现）；
 *   2. 没术语（空数组/缺键）时，`text` 与改造前**逐字节相同**（零影响守卫）；
 *   3. `l0 === null` 不因为带了术语就变成 `content`（失败仍要能重试）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么能纯 Node 测（不启动 VS Code）
 * ─────────────────────────────────────────────────────────────────────────
 * `hoverCachedToLayerState` 在 `src/vscode/adapters.ts`，顶部 `import * as vscode`，
 * 但被测函数只读入参、从不触碰 vscode 成员。与 `hover-panel-shared-memory.test.ts` /
 * `terms-wiring.test.ts` 一样用 `module.register` 把 `'vscode'` 解析成空模块即可。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { existsSync } from 'node:fs';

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

/** 延迟 import（tsconfig 按 CJS 检查，顶层 await 报 TS1309）。 */
const adaptersPromise = import('../../src/vscode/adapters.ts');
const renderPromise = import('../../src/core/render.ts');

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

/** 渲染层认识的术语形态（与 `HoverCached.terms` 的元素同型）。 */
interface Term {
  term: string;
  oneLine: string;
  analogy: string;
}

/** 一条短术语：`闭包：函数记住定义时的变量`（13 字，远低于 26 字的单条上限）。 */
const CLOSURE: Term = { term: '闭包', oneLine: '函数记住定义时的变量', analogy: '' };
/** 另一条短术语。 */
const CALLBACK: Term = { term: '回调', oneLine: '稍后执行的函数', analogy: '' };
/** 第三条：只用于验证「最多 2 条」的截断。 */
const RECURSION: Term = { term: '递归', oneLine: '函数调用自身', analogy: '' };
/** 单条拼出来超过 26 字的术语：`termFootnotes` 应整条丢弃，而不是截成半句。 */
const TOO_LONG: Term = {
  term: '非常非常非常长的术语名称',
  oneLine: '这一句解释长到把整行撑过二十六个字的硬上限所以整条都该被丢掉',
  analogy: '',
};

/** `HoverCached` 的最小构造；`terms` 用 `hasOwnProperty` 判断，缺键就是缺键。 */
function cached(overrides: {
  l0?: string | null;
  l1?: { what: string; why: string } | null;
  terms?: readonly Term[];
}): Record<string, unknown> {
  const out: Record<string, unknown> = {
    l0: overrides.l0 === undefined ? null : overrides.l0,
    l1: overrides.l1 === undefined ? null : overrides.l1,
  };
  if (Object.prototype.hasOwnProperty.call(overrides, 'terms')) out['terms'] = overrides.terms;
  return out;
}

/** 期望的正文：与生产实现同一口径（先问 `termFootnotes`，再拼同样的格式）。 */
async function expectedText(base: string, terms: readonly Term[]): Promise<string> {
  const { termFootnotes } = await renderPromise;
  const footnotes = termFootnotes(terms);
  if (footnotes.length === 0) return base;
  return `${base}\n\n── 术语 ──\n${footnotes.map((line: string) => `  · ${line}`).join('\n')}`;
}

/** 取出 `content` 的 `text`，类型不对时直接失败并给原因。 */
function textOf(state: { kind: string; text?: string }): string {
  assert.equal(state.kind, 'content', '期望是 content 状态');
  assert.equal(typeof state.text, 'string', 'content 状态必须有 text');
  return state.text as string;
}

/* ------------------------------------------------------------------ */
/* L0                                                                   */
/* ------------------------------------------------------------------ */

test('panel terms：L0 有 2 条术语 → 两条都在，且与 termFootnotes 输出一致', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const body = '打开日志文件并写入一行。';
  const state = hoverCachedToLayerState('L0', cached({ l0: body, terms: [CLOSURE, CALLBACK] }) as never);
  const text = textOf(state);

  assert.equal(text, await expectedText(body, [CLOSURE, CALLBACK]), '与 termFootnotes 的输出必须逐字一致');
  assert.ok(text.includes('闭包：函数记住定义时的变量'), '第 1 条术语缺失');
  assert.ok(text.includes('回调：稍后执行的函数'), '第 2 条术语缺失');
  // 正文必须原样在前，术语不能顶替正文。
  assert.ok(text.startsWith(body), '正文必须保留在最前');
});

test('panel terms：L0 有 3 条术语 → 只出现前 2 条', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const state = hoverCachedToLayerState(
    'L0',
    cached({ l0: '正文', terms: [CLOSURE, CALLBACK, RECURSION] }) as never,
  );
  const text = textOf(state);

  assert.ok(text.includes('闭包：'), '第 1 条应保留');
  assert.ok(text.includes('回调：'), '第 2 条应保留');
  assert.ok(!text.includes('递归'), '第 3 条必须被截掉');
  assert.equal(text, await expectedText('正文', [CLOSURE, CALLBACK, RECURSION]));
});

test('panel terms：terms 为空数组 → text 与改动前逐字节相同', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const body = '打开日志文件并写入一行。';
  const state = hoverCachedToLayerState('L0', cached({ l0: body, terms: [] }) as never);
  assert.equal(textOf(state), body);
});

test('panel terms：terms 键不存在 → text 与改动前逐字节相同', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const body = '打开日志文件并写入一行。';
  const state = hoverCachedToLayerState('L0', cached({ l0: body }) as never);
  // 直接与改造前的字面量比，而不是复用 expectedText：这是「零影响」的守卫，
  // 期望值必须独立写死，不能从被测实现的口径里推出来。
  assert.deepEqual(state, { kind: 'content', text: body, truncated: false });
});

test('panel terms：L0 为 null 且带术语 → 仍是 failed，不因术语变成 content', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const state = hoverCachedToLayerState('L0', cached({ l0: null, terms: [CLOSURE] }) as never);
  assert.equal(state.kind, 'failed', '没有正文时必须失败');
  // 文案用用户可见的分区名：层号（L0）是内部协议，不该出现在面板上。
  if (state.kind === 'failed') {
    assert.match(state.message, /一句话概括/);
    assert.doesNotMatch(state.message, /\bL[0-3]\b/);
  }
});

test('panel terms：超长术语（拼接后 >26 字）→ 整条不出现', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const state = hoverCachedToLayerState('L0', cached({ l0: '正文', terms: [TOO_LONG, CLOSURE] }) as never);
  const text = textOf(state);

  assert.ok(!text.includes(TOO_LONG.term), '超长术语应整条丢弃，不得留下残句');
  assert.ok(!text.includes(TOO_LONG.oneLine), '超长术语的解释也不得出现');
  // 第二条短术语仍在：丢弃一条不能连坐整段脚注。
  assert.ok(text.includes('闭包：函数记住定义时的变量'), '短术语应保留');
});

test('panel terms：全部术语都被裁光 → text 与无术语时相同', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const body = '正文';
  const state = hoverCachedToLayerState('L0', cached({ l0: body, terms: [TOO_LONG] }) as never);
  // 裁光后不应留下一个空的「术语」小标题。
  assert.equal(textOf(state), body);
});

/* ------------------------------------------------------------------ */
/* L1                                                                   */
/* ------------------------------------------------------------------ */

const L1_BODY = '负责把日志落盘\n\n因为需要跨进程排查';
const L1 = { what: '负责把日志落盘', why: '因为需要跨进程排查' };

test('panel terms：L1 有 2 条术语 → 两条都在，且接在 what/why 之后', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const state = hoverCachedToLayerState('L1', cached({ l1: L1, terms: [CLOSURE, CALLBACK] }) as never);
  const text = textOf(state);

  assert.ok(text.startsWith(L1_BODY), 'L1 正文（what + 空行 + why）必须原样在前');
  assert.equal(text, await expectedText(L1_BODY, [CLOSURE, CALLBACK]));
  assert.ok(text.includes('闭包：函数记住定义时的变量'), '第 1 条术语缺失');
  assert.ok(text.includes('回调：稍后执行的函数'), '第 2 条术语缺失');
});

test('panel terms：L1 有 3 条术语 → 只出现前 2 条', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const state = hoverCachedToLayerState(
    'L1',
    cached({ l1: L1, terms: [CLOSURE, CALLBACK, RECURSION] }) as never,
  );
  const text = textOf(state);
  assert.ok(!text.includes('递归'), '第 3 条必须被截掉');
  assert.equal(text, await expectedText(L1_BODY, [CLOSURE, CALLBACK, RECURSION]));
});

test('panel terms：L1 无 terms → text 与改动前逐字节相同', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const absent = hoverCachedToLayerState('L1', cached({ l1: L1 }) as never);
  const empty = hoverCachedToLayerState('L1', cached({ l1: L1, terms: [] }) as never);
  assert.deepEqual(absent, { kind: 'content', text: L1_BODY, truncated: false });
  assert.deepEqual(empty, { kind: 'content', text: L1_BODY, truncated: false });
});

test('panel terms：L1 为 null 且带术语 → 仍是 failed', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const state = hoverCachedToLayerState('L1', cached({ l1: null, terms: [CLOSURE] }) as never);
  assert.equal(state.kind, 'failed');
  if (state.kind === 'failed') {
    assert.match(state.message, /详细解释/);
    assert.doesNotMatch(state.message, /\bL[0-3]\b/);
  }
});

/* ------------------------------------------------------------------ */
/* 面板真实渲染：拼进 text 的内容在 webview 里真的显示出来              */
/* ------------------------------------------------------------------ */

/**
 * 上面的用例只证明「`text` 里有什么」，不证明 `media/panel.js` 会把它原样显示。
 * 这里是端到端一跳：用 `helpers/mini-dom.ts` 的沙箱**原样执行** `media/panel.js`，
 * 投递由 `hoverCachedToLayerState` 生成的层状态，再读 `.panel-content` 的文本。
 *
 * 之所以不引 `helpers/panel-html.ts`：它会为 `panel.ts` 注册一份带 `Uri` 的 vscode
 * 桩，而本文件只需要 `#root` 一个宿主元素——`panel.js` 的 `buildSkeleton()` 自己把
 * 其余结构建出来。少一层桩，两个 `module.register` 钩子就不会互相干扰。
 */
test('面板渲染：正文与术语脚注经 panel.js 的 textContent 渲染后逐字可见（换行保留）', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const { createWebviewEnv, emptyPanelState, executePanel } = await import('./helpers/mini-dom.ts');
  const { readFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');

  // 与 `panel-execution.test.ts` 同构的仓库定位：tsconfig 按 CJS 检查，`import.meta` 不可用。
  let repoRoot = process.cwd();
  for (;;) {
    if (existsSync(join(repoRoot, 'src', 'core'))) break;
    const parent = dirname(repoRoot);
    if (parent === repoRoot) throw new Error(`找不到含 src/core 的仓库根（从 ${process.cwd()} 向上）`);
    repoRoot = parent;
  }
  const script = readFileSync(join(repoRoot, 'media', 'panel.js'), 'utf8');

  const env = createWebviewEnv('<html><head></head><body><div id="root"></div></body></html>');
  const panel = executePanel(script, env);

  const l0 = hoverCachedToLayerState('L0', cached({ l0: '正文一段。', terms: [CLOSURE, CALLBACK] }) as never);
  const base = emptyPanelState() as { layers: Record<string, unknown> };
  await panel.post({
    type: 'state',
    payload: { ...base,
      // 兼容符号渲染器需要实际符号上下文；无选区/符号的生产空态不展示旧分层正文。
      symbol: { symbolId: 'terms.cpp||explain', name: 'explain', subtitle: 'terms.cpp:1',
        relPath: 'terms.cpp', line: 1, bodyHash: 'terms-body' },
      layers: { ...base.layers, L0: l0 } },
  });

  const sections = env.document.querySelector('#sections');
  assert.ok(sections !== null, 'panel.js 没建出 #sections');
  const host = sections.children.find((child: { getAttribute(name: string): string | null }) =>
    child.getAttribute('data-layer') === 'L0');
  assert.ok(host !== undefined, '#sections 里没有 L0 分区');
  const content = host.querySelector('.panel-content');
  assert.ok(content !== null, 'content 状态应产生 .panel-content');

  // `textContent` 不解析 markdown，`\n` 由 CSS `white-space: pre-wrap` 呈现——
  // 所以断言的是逐字文本，而不是 DOM 里多出几个子元素。
  const expected = l0.kind === 'content' ? l0.text : '';
  assert.equal(content.textContent, expected, '面板显示的必须与 LayerState.text 逐字相同');
  assert.ok(content.textContent.includes('── 术语 ──'), '术语分隔标题必须可见');
  assert.ok(
    content.textContent.includes('  · 闭包：函数记住定义时的变量'),
    '术语行必须可见且带缩进与项目符号',
  );
});

/* ================================================================== */
/* L2 / L3：`createDeepLayerRequester` 消费 `ExplainDeepResult.terms`   */
/* ================================================================== */

/**
 * ─────────────────────────────────────────────────────────────────────
 * 要防的缺陷
 * ─────────────────────────────────────────────────────────────────────
 * L2/L3 的 prompt 一直在要 `terms`（`core/prompt/deep.ts` 的 `{"...", "terms": [...]}`），
 * `explainDeep` 也一直把它解出来（`ExplainDeepResult.terms: string[]`），但
 * `createDeepLayerRequester` 只把 `result.fields` 交给 `formatDeepFields`，
 * `result.terms` 在那一行被丢掉——正文照常显示，术语段静默消失。
 *
 * 本节的用例照着上面 L0/L1 的三条守卫写，只是把入口换成 L2/L3 的真实请求路径：
 *   1. 有术语 → 末尾出现与 L0/L1 **逐字相同**的脚注段（对照 `hoverCachedToLayerState`
 *      的输出，排版口径只允许有一份实现）；
 *   2. 无术语（空数组 / 缺键）→ `text` 与 `formatDeepFields` 的输出**逐字节相同**；
 *   3. `formatDeepFields` 返回 `null`（一个字段都没有）→ 仍是 `failed`，
 *      绝不能变成「正文写着 null、末尾挂术语」的 content。
 *
 * 术语在这里是 **id 字符串**：与 L0/L1 同一口径，由 `adapters.resolveTerms` 对照
 * 注入的术语表换成 `{term, oneLine, analogy}`。所以夹具要同时给
 * `explainDeep` 的 `terms: ['closure']` 和 `glossary()` 里的对应条目。
 */

/** `GlossaryEntry` 的最小合法夹具（只填 `resolveTerms` 用得到的四个字段，其余给空）。 */
function glossaryEntry(id: string, term: string, oneLine: string, analogy = ''): Record<string, unknown> {
  return {
    id,
    term,
    aliases: [],
    kind: 'concept',
    first_layer: 0,
    one_line: oneLine,
    analogy,
    detail: '',
    forbidden_in_one_line: [],
    related: [],
    source_refs: [],
    verified: 'model_draft',
    version: 1,
  };
}

/** 与上面三个 `Term` 常量同内容的术语表条目（id 是模型在 JSON 里回填的那个）。 */
const GLOSSARY = [
  glossaryEntry('closure', CLOSURE.term, CLOSURE.oneLine),
  glossaryEntry('callback', CALLBACK.term, CALLBACK.oneLine),
  glossaryEntry('recursion', RECURSION.term, RECURSION.oneLine),
  // 超长条目：用于验证「整条丢弃、不留空标题」在 L2/L3 同样成立。
  glossaryEntry('too_long', TOO_LONG.term, TOO_LONG.oneLine),
];

/** `createDeepLayerRequester` 需要的最小符号。 */
function deepSymbol() {
  return {
    symbolId: 'src/foo.cpp||bar',
    name: 'bar',
    subtitle: '',
    relPath: 'src/foo.cpp',
    line: 10,
    bodyHash: null,
  };
}

/** 静默 logger（`createDeepLayerRequester` 会写 info/warn，测试不关心内容）。 */
const SILENT_LOGGER = {
  debug() {}, info() {}, warn() {}, error() {},
};

/**
 * 一条 `createDeepLayerRequester` 的完整依赖：不发网络、不碰 vscode、术语表用夹具。
 * `terms` 原样放进假 `explainDeep` 的返回值——它就是要被接上的那个字段。
 */
async function requestDeep(
  layer: 'L2' | 'L3',
  fields: Record<string, string>,
  terms: readonly string[],
): Promise<{ kind: string; text?: string; message?: string }> {
  const { createDeepLayerRequester } = await adaptersPromise;
  const request = createDeepLayerRequester({
    source: async () => 'int bar() { return 1; }',
    syntax: async () => ({ parse: () => null, dispose: () => {} }),
    glossary: () => ({ glossary: GLOSSARY, versions: { glossary: 0, projectCtx: 1 } }),
    getConfig: () => ({ runtime: { model: 'fake-model' } }),
    getToken: async () => 'test-token',
    logger: SILENT_LOGGER,
    prev: { get: () => ({ l0: null, l1: null }), recordL0() {}, recordL1() {}, size: 0 },
    explainDeep: async () => ({ fields, truncatedFields: [], terms: [...terms] }),
  } as never);
  return await request(deepSymbol(), layer, new AbortController().signal);
}

const L2_FIELDS = { what: '把消息写入日志文件', why: '因为跨进程排查需要持久化', trap: '忘记加锁会丢行' };
const L3_FIELDS = { upstream: '被主循环调用', itself: '负责分发事件', downstream: '调用日志与队列' };

test('panel terms：L2 有 2 条术语 → 脚注段与 L0/L1 逐字一致', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const { formatDeepFields } = await import('../../src/core/deep-format.ts');

  const state = await requestDeep('L2', L2_FIELDS, ['closure', 'callback']);
  const text = textOf(state as { kind: string; text?: string });

  const body = formatDeepFields('L2', L2_FIELDS);
  assert.ok(body !== null, '四字段齐全时 formatDeepFields 不应返回 null');
  // 正文必须在最前，术语不能顶替正文。
  assert.ok(text.startsWith(body as string), '正文必须原样保留在最前');

  // 真对照：同一份术语走 L0 的真实路径，取出脚注段，与 L2 的尾部逐字比对。
  const l0 = hoverCachedToLayerState(
    'L0',
    cached({ l0: '占位正文', terms: [CLOSURE, CALLBACK] }) as never,
  );
  const l0Text = textOf(l0);
  const footnoteSuffix = l0Text.slice('占位正文'.length);
  assert.ok(footnoteSuffix.startsWith('\n\n── 术语 ──'), 'L0 口径的脚注段应以空行 + 分隔标题开头');
  assert.equal(
    text.slice((body as string).length),
    footnoteSuffix,
    'L2 的脚注段必须与 L0/L1 的排版逐字相同（只允许一份实现）',
  );
  assert.ok(text.includes('闭包：函数记住定义时的变量'), '第 1 条术语缺失');
  assert.ok(text.includes('回调：稍后执行的函数'), '第 2 条术语缺失');
});

test('panel terms：L2 术语为空数组 → text 与 formatDeepFields 输出逐字节相同', async () => {
  const { formatDeepFields } = await import('../../src/core/deep-format.ts');
  const state = await requestDeep('L2', L2_FIELDS, []);
  const body = formatDeepFields('L2', L2_FIELDS) as string;

  // 零影响守卫：期望值直接拿改前的输出来比，不给「拼出空标题」留余地。
  assert.deepEqual(state, { kind: 'content', text: body, truncated: false });
  assert.ok(!(state.text as string).includes('── 术语 ──'), '无术语时不得出现术语标题');
});

test('panel terms：L2 没有任何字段 → 仍是 failed，不会变成「null + 空脚注」', async () => {
  // `formatDeepFields` 在没有可展示字段时返回 null。若先拼脚注再判空，
  // `null` 会被模板字面量变成字符串 "null"，失败就悄悄变成 content。
  const state = await requestDeep('L2', {}, ['closure']);
  assert.equal(state.kind, 'failed', '没有正文时必须失败');
  if (state.kind === 'failed') assert.ok((state.message ?? '').length > 0);
  assert.equal(state.text, undefined, 'failed 状态不得带 text（更不能是 "null"）');
});

test('panel terms：L3 有 2 条术语 → 脚注段与 L0/L1 逐字一致', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const { formatDeepFields } = await import('../../src/core/deep-format.ts');

  const state = await requestDeep('L3', L3_FIELDS, ['closure', 'callback']);
  const text = textOf(state as { kind: string; text?: string });

  const body = formatDeepFields('L3', L3_FIELDS) as string;
  assert.ok(text.startsWith(body), 'L3 三段正文必须原样在前');

  const l0Text = textOf(
    hoverCachedToLayerState('L0', cached({ l0: '占位正文', terms: [CLOSURE, CALLBACK] }) as never),
  );
  assert.equal(
    text.slice(body.length),
    l0Text.slice('占位正文'.length),
    'L3 的脚注段必须与 L0/L1 的排版逐字相同',
  );
  assert.ok(text.includes('闭包：函数记住定义时的变量') && text.includes('回调：稍后执行的函数'));
});

test('panel terms：L3 术语为空数组 → text 与 formatDeepFields 输出逐字节相同', async () => {
  const { formatDeepFields } = await import('../../src/core/deep-format.ts');
  const state = await requestDeep('L3', L3_FIELDS, []);
  const body = formatDeepFields('L3', L3_FIELDS) as string;
  assert.deepEqual(state, { kind: 'content', text: body, truncated: false });
});

test('panel terms：L3 没有任何字段 → 仍是 failed', async () => {
  const state = await requestDeep('L3', {}, ['closure']);
  assert.equal(state.kind, 'failed');
});

/* ------------------------------------------------------------------ */
/* 查不到的术语 id：跟随 resolveTerms 的既有口径（静默跳过）            */
/* ------------------------------------------------------------------ */

/**
 * 固定行为：模型点名一个术语表里没有的 id 时**整条丢弃**，不编造解释、不让该层失败。
 * 口径来自 `adapters.resolveTerms`（`if (entry === undefined) continue; // 表里没有：
 * 静默跳过，不抛错`）——L0/L1 一直如此，L2/L3 必须一致，否则同一符号的悬停与面板
 * 会给出不同的脚注集合。
 *
 * 这里故意把「能查到的」放在「查不到的」后面：一次丢弃不能连坐后面的有效条目。
 */
test('panel terms：L2 的术语 id 查不到 → 该条静默跳过，其余照常渲染', async () => {
  const { formatDeepFields } = await import('../../src/core/deep-format.ts');
  const state = await requestDeep('L2', L2_FIELDS, ['not_in_glossary', 'closure']);
  const text = textOf(state as { kind: string; text?: string });

  assert.ok(!text.includes('not_in_glossary'), '查不到的 id 不得原样出现在脚注里（那是编造）');
  assert.ok(text.includes('闭包：函数记住定义时的变量'), '能查到的条目应照常渲染');
  // 只有一个有效术语 → 只有一条脚注行。
  const footnoteLines = text.split('\n').filter((line) => line.startsWith('  · '));
  assert.equal(footnoteLines.length, 1);

  const body = formatDeepFields('L2', L2_FIELDS) as string;
  assert.ok(text.startsWith(body), '正文仍应完整保留');
});

test('panel terms：L2 的术语 id 全部查不到 → text 与无术语时逐字节相同（不留空标题）', async () => {
  const { formatDeepFields } = await import('../../src/core/deep-format.ts');
  const state = await requestDeep('L2', L2_FIELDS, ['not_in_glossary', 'also_missing']);
  const body = formatDeepFields('L2', L2_FIELDS) as string;
  assert.deepEqual(state, { kind: 'content', text: body, truncated: false });
  assert.ok(!(state.text as string).includes('── 术语 ──'));
});

test('panel terms：L2 的超长术语（拼接后 >26 字）→ 整条不出现，与 L0/L1 同口径', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const { formatDeepFields } = await import('../../src/core/deep-format.ts');
  const state = await requestDeep('L2', L2_FIELDS, ['too_long', 'closure']);
  const text = textOf(state as { kind: string; text?: string });
  assert.ok(!text.includes(TOO_LONG.term), '超长术语应整条丢弃');
  assert.ok(text.includes('闭包：'), '短术语应保留');
  // 与 L0/L1 的裁剪结果对齐：只剩「闭包」一条。
  const body = formatDeepFields('L2', L2_FIELDS) as string;
  const l0Text = textOf(
    hoverCachedToLayerState('L0', cached({ l0: body, terms: [TOO_LONG, CLOSURE] }) as never),
  );
  assert.equal(text, l0Text, '同一批术语在 L2 与 L0 的裁剪/排版结果必须一致');
});
