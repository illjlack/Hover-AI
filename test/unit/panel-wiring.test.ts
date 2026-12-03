/**
 * M5 面板接线的纯函数单测：`hoverCachedToLayerState` 与 `panelSymbolOf`。
 *
 * 为什么只测这两个：它们是 `src/vscode/adapters.ts` 里唯一**不含 vscode 运行时依赖**
 * 的面板相关函数，翻译错了会直接让面板显示错内容（L1 拼出 markdown 星号、null 层
 * 显示成空白而不是「失败」）。真正的 `PanelController` 与命令接线需要 VS Code 宿主，
 * 不在 `node --test` 的射程内。
 *
 * 为什么要注册一个 vscode 模块桩：`adapters.ts` 顶部 `import * as vscode from 'vscode'`，
 * 而本仓库不随包安装 `vscode`（它是宿主注入的）。纯 Node 直接 import 会
 * `ERR_MODULE_NOT_FOUND`。这里用 `module.register` 把 `'vscode'` 解析成一个空模块：
 * 被测的两个函数在运行时**从不触碰** vscode 成员（只做纯数据转换），所以空桩足够。
 *
 * 依据设计：`docs/design/03-extension-arch.md` §4.3（层内容渲染，正文是纯文本）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/**
 * 把 `'vscode'` 解析成空模块的解析钩子。
 *
 * 用 data: URL 而不是落盘临时文件：测试不应该往仓库里写文件，data URL 每次进程内
 * 自包含，也不需要清理。`shortCircuit: true` 让 Node 不再走默认解析。
 */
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

/**
 * 延迟 import：本仓库按 CommonJS 做类型检查（`tsc` 对顶层 `await` 报 TS1309），
 * 所以不能在模块顶层 `await import`。这里只**发起** import（不 await），
 * 每个测试内部再 await 它。`register()` 已在上一行同步执行，dynamic import 在
 * 模块求值到这里才发起，因此钩子必定先于解析生效。
 */
const adaptersPromise = import('../../src/vscode/adapters.ts');

/** `HoverCached` 的最小构造（避免测试里散落未赋值字段）。 */
function cached(overrides: { l0?: string | null; l1?: { what: string; why: string } | null }) {
  return { l0: overrides.l0 ?? null, l1: overrides.l1 ?? null };
}

/* ------------------------------------------------------------------ */
/* hoverCachedToLayerState                                             */
/* ------------------------------------------------------------------ */

test('hoverCachedToLayerState：L0 为 null → failed，文案用用户可见的分区名而不是内部层号', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const state = hoverCachedToLayerState('L0', cached({ l0: null }));
  assert.equal(state.kind, 'failed');
  // null 必须是「失败」而不是空内容：空 content 在面板上是一片空白，用户分不清。
  if (state.kind === 'failed') {
    assert.match(state.message, /一句话概括/, '用户看到的是「一句话概括」，不是 L0');
    assert.doesNotMatch(state.message, /\bL[0-3]\b/, '不得向用户暴露内部层号');
  }
});

test('hoverCachedToLayerState：L0 有值 → content，text 逐字相等', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const state = hoverCachedToLayerState('L0', cached({ l0: '打开日志文件并写入一行。' }));
  assert.deepEqual(state, { kind: 'content', text: '打开日志文件并写入一行。', truncated: false });
});

test('hoverCachedToLayerState：L1 为 null → failed，文案用「详细解释」', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const state = hoverCachedToLayerState('L1', cached({ l1: null }));
  assert.equal(state.kind, 'failed');
  if (state.kind === 'failed') {
    assert.match(state.message, /详细解释/);
    assert.doesNotMatch(state.message, /\bL[0-3]\b/);
  }
});

test('hoverCachedToLayerState：L1 有值 → content，含 what 与 why，且不含 markdown 星号', async () => {
  const { hoverCachedToLayerState } = await adaptersPromise;
  const what = '负责把日志落盘';
  const why = '因为需要跨进程排查';
  const state = hoverCachedToLayerState('L1', cached({ l1: { what, why } }));
  assert.equal(state.kind, 'content');
  if (state.kind !== 'content') return;

  assert.ok(state.text.includes(what), 'text 必须含 what');
  assert.ok(state.text.includes(why), 'text 必须含 why');
  // panel.js 用 textContent 渲染，不解析 markdown：出现 `**` 会原样显示星号。
  assert.ok(!state.text.includes('**'), 'text 不得含 ** 标记');
  assert.equal(state.truncated, false);
});

/* ------------------------------------------------------------------ */
/* panelSymbolOf 的 symbolId 裁定                                       */
/* ------------------------------------------------------------------ */

/**
 * 构造 `panelSymbolOf` 的入参。运行时被测函数只用 `ref`（`document`/`position`/`anchor`
 * 是为将来取更多上下文预留的参数），所以这里用 `{} as never` 占位即可。
 */
async function symbolIdOf(relPath: string, name: string, line: number): Promise<string> {
  const { panelSymbolOf } = await adaptersPromise;
  const ref = {
    relPath,
    languageId: 'cpp',
    line,
    character: 0,
    word: name,
    documentVersion: -1,
  };
  const symbol = panelSymbolOf(
    {} as never,
    {} as never,
    {} as never,
    ref,
  );
  return symbol.symbolId;
}

test('panelSymbolOf：同 (relPath, name) 不同行 → symbolId 相同', async () => {
  const a = await symbolIdOf('src/foo.cpp', 'bar', 10);
  const b = await symbolIdOf('src/foo.cpp', 'bar', 42);
  assert.equal(a, b, 'symbolId 不含行号，同符号跨行应稳定');
});

test('panelSymbolOf：不同 name → symbolId 不同', async () => {
  const a = await symbolIdOf('src/foo.cpp', 'bar', 10);
  const b = await symbolIdOf('src/foo.cpp', 'baz', 10);
  assert.notEqual(a, b);
});

/* ------------------------------------------------------------------ */
/* createChannelLogger 的脱敏（commander-open-issues.md §20）            */
/* ------------------------------------------------------------------ */

/**
 * 造一个最小 `OutputChannel`：`createChannelLogger` 只用到 `appendLine`。
 * 用数组收集，测试末尾拼成整串断言。
 */
function fakeChannel(): { channel: { appendLine(line: string): void }; lines: string[] } {
  const lines: string[] = [];
  return { lines, channel: { appendLine: (line: string) => lines.push(line) } };
}

test('createChannelLogger：token 键名的值被脱敏，不留明文', async () => {
  const { createChannelLogger } = await adaptersPromise;
  const { channel, lines } = fakeChannel();
  const logger = createChannelLogger(channel as never);
  logger.info('llm.call', { token: 'sk-supersecret-value-123', layer: 'L1' });

  const out = lines.join('\n');
  assert.ok(!out.includes('supersecret'), `输出通道出现明文 token：${out}`);
  // 键名本身保留，值被压成「前 6 位 + …」（`log.ts` 的 redact 口径）。
  assert.ok(out.includes('token='), '键名应保留，便于定位是哪个字段');
  assert.ok(out.includes('layer=L1'), '非敏感字段必须原样保留');
});

test('createChannelLogger：authorization / secret / password 同样脱敏', async () => {
  const { createChannelLogger } = await adaptersPromise;
  const { channel, lines } = fakeChannel();
  const logger = createChannelLogger(channel as never);
  logger.warn('probe', {
    authorization: 'Bearer abcdefghijklmnop',
    clientSecret: 'zzzz-secret-zzzz',
    password: 'hunter2hunter2',
    baseUrl: 'http://gateway.example.invalid',
  });

  const out = lines.join('\n');
  for (const leaked of ['abcdefghijklmnop', 'zzzz-secret-zzzz', 'hunter2hunter2']) {
    assert.ok(!out.includes(leaked), `明文泄漏：${leaked}\n${out}`);
  }
  assert.ok(out.includes('baseUrl=http://gateway.example.invalid'), '非敏感字段原样保留');
});

test('createChannelLogger：无 fields 时不追加尾部空格与空串', async () => {
  const { createChannelLogger } = await adaptersPromise;
  const { channel, lines } = fakeChannel();
  const logger = createChannelLogger(channel as never);
  logger.info('panel.registered');
  assert.deepEqual(lines, ['[info] panel.registered']);
});
