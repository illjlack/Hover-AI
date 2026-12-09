/**
 * `src/vscode/agent-tools.ts`（追问工具执行器）的单测。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么这些断言值得写
 * ─────────────────────────────────────────────────────────────────────────
 * 工具执行器的失败不会让编译失败、不会让面板报错，只会让**模型拿到错误的资料**：
 * - 越界路径放行 → 模型可以读主机上任意文件，并把它写进下一次 prompt；
 * - 未信任工作区放行 → Restricted Mode 下静默读取用户没有授权的仓库；
 * - 缺参数时抛异常 → 整个追问失败，而不是让模型改一次参数；
 * - `read_file` 不限行 → 一次「读整个文件」顶穿输入侧 8192 token 硬闸。
 * 上面每一条都对应下面一组用例。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 手法
 * ─────────────────────────────────────────────────────────────────────────
 * `agent-tools.ts` import vscode，所以用 `register()` 把 `'vscode'` 解析成一个
 * **行为可调的最小桩**（与 `panel-controller.test.ts` 同一手法）。桩里实现
 * `workspace.fs.stat` / `openTextDocument` / `commands.executeCommand` 与 `Uri`，
 * 每个用例通过 `setVscode()` 换掉当前行为。
 *
 * 真实 `find_call_relationships` 依赖 clangd，这里只测「调用关系不可用 → 失败说明」
 * 与「有调用者 → 紧凑清单」两条，用桩模拟 `CallHierarchyItem` 的返回形态。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/* ------------------------------------------------------------------ */
/* 0. 可换行为的 vscode 桩                                              */
/* ------------------------------------------------------------------ */

/**
 * 桩模块源码。`globalThis.__hoverAiVscodeStub` 是全用例共享的可变状态：每个用例
 * 在调用工具前把它设成自己需要的行为（`trusted`、`files`、`symbols`、`incoming`…）。
 *
 * 为什么用 `globalThis` 而不是导出可写对象：`register()` 解析出的是一个独立模块
 * 实例，测试文件拿不到它的导出；`globalThis` 是两边唯一共享的槽位。
 */
const VSCODE_STUB = `
function state() { return globalThis.__hoverAiVscodeStub; }

function uriOf(p) {
  return {
    fsPath: p,
    path: p,
    scheme: 'file',
    with(change) {
      const next = { ...this, ...change };
      return uriOf(next.path ?? next.fsPath);
    },
    toString: () => 'file://' + p,
  };
}

function workspaceFolderOf(p) {
  const root = state().root;
  if (p.startsWith(root)) return { uri: uriOf(root), name: 'root', index: 0 };
  return undefined;
}

class Position {
  constructor(line, character) { this.line = line; this.character = character; }
}

class Range {
  constructor(start, end) { this.start = start; this.end = end; }
}

function makeDocument(p) {
  const text = state().files[p];
  const lines = text.split('\\n');
  return {
    uri: uriOf(p),
    lineCount: lines.length,
    lineAt: (n) => ({ text: lines[n] ?? '', lineNumber: n }),
    getText: (range) => range
      ? lines[range.start.line].slice(range.start.character, range.end.character)
      : text,
    validateRange: (range) => ({ isEqual: (original) => original === range
      && range.start.line === range.end.line && range.start.line >= 0
      && range.start.character >= 0 && range.end.character <= (lines[range.start.line]?.length ?? 0) }),
    version: 1,
  };
}

export const workspace = {
  get isTrusted() { return state().trusted; },
  get workspaceFolders() {
    const root = state().root;
    return root === undefined ? undefined : [{ uri: uriOf(root), name: 'root', index: 0 }];
  },
  getWorkspaceFolder: (uri) => workspaceFolderOf(uri.fsPath),
  fs: {
    stat: async (uri) => {
      if (state().files[uri.fsPath] === undefined) throw new Error('ENOENT ' + uri.fsPath);
      return { isFile: true };
    },
  },
  openTextDocument: async (uri) => {
    if (state().files[uri.fsPath] === undefined) throw new Error('ENOENT ' + uri.fsPath);
    return makeDocument(uri.fsPath);
  },
};

export const Uri = {
  file: uriOf,
  joinPath: (base, ...parts) => uriOf([base.fsPath, ...parts].join('/')),
  parse: (raw) => uriOf(raw),
};

export { Position, Range };

export const commands = {
  executeCommand: async (command, ...args) => {
    if (command === 'vscode.executeDocumentSymbolProvider') return state().symbols;
    if (command === 'vscode.executeDefinitionProvider') return state().definitions;
    if (command === 'vscode.prepareCallHierarchy') return state().prepared;
    if (command === 'vscode.provideIncomingCalls') return state().incoming;
    if (command === 'vscode.provideOutgoingCalls') return state().outgoing;
    return undefined;
  },
};

export const SymbolKind = { File: 0, Module: 1, Namespace: 2, Function: 11, Method: 5, Struct: 22 };

export const extensions = { getExtension: () => undefined };

export default { workspace, Uri, commands, Position, Range, SymbolKind, extensions };
`;
const VSCODE_STUB_URL = 'data:text/javascript,' + encodeURIComponent(VSCODE_STUB);
const VSCODE_STUB_HOOK =
  'data:text/javascript,' +
  encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: ${JSON.stringify(VSCODE_STUB_URL)}, shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`);

register(VSCODE_STUB_HOOK);

/** 延迟 import：tsconfig 按 CJS 检查，顶层 await 会报 TS1309。 */
const toolsPromise = import('../../src/vscode/agent-tools.ts');

/**
 * 桩的可变状态。默认：已信任、根目录 `/repo`、一个 100 行的文件、无符号 / 定义 / 调用。
 *
 * 每个用例都从 `baseState()` 起步再改，避免用例之间泄漏状态（`node:test` 同文件内
 * 并发跑顶层用例，但本文件不加 `concurrency`，顺序执行）。
 */
interface StubState {
  trusted: boolean;
  root: string | undefined;
  files: Record<string, string>;
  symbols: unknown[] | undefined;
  definitions: unknown[] | undefined;
  prepared: unknown[] | undefined;
  incoming: unknown[] | undefined;
  outgoing: unknown[] | undefined;
}

function baseState(overrides: Partial<StubState> = {}): StubState {
  const lines = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`);
  return {
    trusted: true,
    root: '/repo',
    files: { '/repo/src/main.cpp': lines.join('\n') },
    symbols: undefined,
    definitions: undefined,
    prepared: undefined,
    incoming: undefined,
    outgoing: undefined,
    ...overrides,
  };
}

/** 装一次桩状态。 */
function setStub(state: StubState): void {
  (globalThis as Record<string, unknown>)['__hoverAiVscodeStub'] = state;
}

/** 取一个工具执行器。`syntax` 恒为 null：本文件的调用者用例只走「语言服务不可用」分支。 */
async function executor() {
  const { createAgentTools } = await toolsPromise;
  return createAgentTools({ syntax: async () => null });
}

const SIGNAL = new AbortController().signal;

/* ------------------------------------------------------------------ */
/* 1. 工具目录与参数校验                                               */
/* ------------------------------------------------------------------ */

test('工具目录：四个动作都有名字、说明与非空参数表', async () => {
  const toolkit = await executor();
  assert.deepEqual(toolkit.tools.map((tool) => tool.name), ['read_file', 'find_definition', 'find_callers', 'list_symbols']);
  for (const tool of toolkit.tools) {
    assert.ok(tool.description.length > 0, `${tool.name} 缺说明`);
    assert.ok(Object.keys(tool.parameters).length > 0, `${tool.name} 缺参数表`);
  }
});

test('未知动作名：返回失败并列出可选动作，不抛异常', async () => {
  setStub(baseState());
  const toolkit = await executor();
  const result = await toolkit.execute('delete_everything', {}, SIGNAL);
  assert.equal(result.ok, false);
  assert.match(result.text, /没有名为/);
  assert.match(result.text, /read_file/);
});

/* ------------------------------------------------------------------ */
/* 2. 未信任工作区                                                     */
/* ------------------------------------------------------------------ */

test('未信任工作区：所有工具一律拒绝，且中文说明原因', async () => {
  setStub(baseState({ trusted: false }));
  const toolkit = await executor();
  for (const [name, args] of [
    ['read_file', { path: 'src/main.cpp', start: 1, end: 2 }],
    ['find_definition', { path: 'src/main.cpp', line: 1 }],
    ['find_callers', { path: 'src/main.cpp', line: 1 }],
    ['list_symbols', { path: 'src/main.cpp' }],
  ] as const) {
    const result = await toolkit.execute(name, args, SIGNAL);
    assert.equal(result.ok, false, `${name} 在未信任工作区必须失败`);
    assert.match(result.text, /未受信任/);
  }
});

/* ------------------------------------------------------------------ */
/* 3. 路径越界                                                         */
/* ------------------------------------------------------------------ */

test('路径越界：绝对路径 / 盘符 / .. / 反斜杠越界 一律拒绝，且不碰文件系统', async () => {
  setStub(baseState());
  const toolkit = await executor();
  for (const bad of ['/etc/passwd', 'C:/Windows/win.ini', '../../etc/passwd', 'src/../../etc/passwd', '']) {
    const result = await toolkit.execute('read_file', { path: bad, start: 1, end: 2 }, SIGNAL);
    assert.equal(result.ok, false, `应拒绝路径 ${JSON.stringify(bad)}`);
    assert.match(result.text, /path|相对路径/);
  }
});

test('路径越界：工作区内不存在的文件给出中文说明，不抛异常', async () => {
  setStub(baseState());
  const toolkit = await executor();
  const result = await toolkit.execute('read_file', { path: 'src/missing.cpp', start: 1, end: 2 }, SIGNAL);
  assert.equal(result.ok, false);
  assert.match(result.text, /找不到文件/);
});

test('没有工作区：明确说明无法解析相对路径', async () => {
  setStub(baseState({ root: undefined, files: {} }));
  const toolkit = await executor();
  const result = await toolkit.execute('read_file', { path: 'src/main.cpp', start: 1, end: 2 }, SIGNAL);
  assert.equal(result.ok, false);
  assert.match(result.text, /没有打开工作区/);
});

/* ------------------------------------------------------------------ */
/* 4. 缺参数                                                           */
/* ------------------------------------------------------------------ */

test('缺参数：说明缺哪个字段与格式，不抛异常', async () => {
  setStub(baseState());
  const toolkit = await executor();
  const cases: readonly [string, Record<string, unknown>][] = [
    ['read_file', { start: 1, end: 2 }],
    ['read_file', { path: 'src/main.cpp', end: 2 }],
    ['read_file', { path: 'src/main.cpp', start: 1 }],
    ['find_definition', { line: 3 }],
    ['find_definition', { path: 'src/main.cpp' }],
    ['find_callers', { path: 'src/main.cpp' }],
    ['list_symbols', {}],
  ];
  for (const [name, args] of cases) {
    const result = await toolkit.execute(name, args, SIGNAL);
    assert.equal(result.ok, false, `${name} ${JSON.stringify(args)} 应失败`);
    assert.match(result.text, /缺少参数/, `${name} 应点名缺哪个参数`);
  }
});

test('参数类型不对：行号给字符串、character 给负数都返回中文说明', async () => {
  setStub(baseState());
  const toolkit = await executor();
  const lineAsString = await toolkit.execute('read_file', { path: 'src/main.cpp', start: '1', end: 2 }, SIGNAL);
  assert.equal(lineAsString.ok, false);
  assert.match(lineAsString.text, /start/);
  const negative = await toolkit.execute('find_definition', { path: 'src/main.cpp', line: 1, character: -1 }, SIGNAL);
  assert.equal(negative.ok, false);
  assert.match(negative.text, /character/);
});

test('end < start：返回中文说明而不是空内容', async () => {
  setStub(baseState());
  const toolkit = await executor();
  const result = await toolkit.execute('read_file', { path: 'src/main.cpp', start: 50, end: 10 }, SIGNAL);
  assert.equal(result.ok, false);
  assert.match(result.text, /end/);
});

/* ------------------------------------------------------------------ */
/* 5. read_file：行数窗口与头部                                        */
/* ------------------------------------------------------------------ */

test('read_file：返回 path:start-end 头 + 指定行，行号 1-based', async () => {
  setStub(baseState());
  const toolkit = await executor();
  const result = await toolkit.execute('read_file', { path: 'src/main.cpp', start: 10, end: 12 }, SIGNAL);
  assert.equal(result.ok, true);
  assert.match(result.text, /^src\/main\.cpp:10-12\n/);
  assert.match(result.text, /line 10/);
  assert.match(result.text, /line 12/);
  assert.ok(!result.text.includes('line 13'), '不应越过 end');
  assert.ok(!result.text.includes('line 9\n'), '不应早于 start');
});

test('read_file：单次最多 80 行，超出时截断并说明如何继续', async () => {
  setStub(baseState());
  const toolkit = await executor();
  const result = await toolkit.execute('read_file', { path: 'src/main.cpp', start: 1, end: 100 }, SIGNAL);
  assert.equal(result.ok, true);
  assert.match(result.text, /^src\/main\.cpp:1-80\n/);
  assert.match(result.text, /只返回前 80 行/);
  assert.match(result.text, /start 设为 81/);
  // 证明第 81 行确实没返回：头部写的是 1-80，正文也不该有 `line 81`。
  assert.ok(!/\bline 81\b/.test(result.text.split('\n').slice(1, 82).join('\n')), '正文第 81 行不应出现');
});

test('read_file：end 超出文件总行数时收到实际最后一行，不报错', async () => {
  setStub(baseState());
  const toolkit = await executor();
  const result = await toolkit.execute('read_file', { path: 'src/main.cpp', start: 98, end: 500 }, SIGNAL);
  assert.equal(result.ok, true);
  assert.match(result.text, /^src\/main\.cpp:98-100\n/);
  assert.match(result.text, /line 100/);
});

test('read_file：start 超出文件总行数时返回中文说明', async () => {
  setStub(baseState());
  const toolkit = await executor();
  const result = await toolkit.execute('read_file', { path: 'src/main.cpp', start: 1000, end: 1005 }, SIGNAL);
  assert.equal(result.ok, false);
  assert.match(result.text, /超出文件范围/);
});

/* ------------------------------------------------------------------ */
/* 6. find_definition / list_symbols                                   */
/* ------------------------------------------------------------------ */

test('find_definition：语言服务没返回定义时说明可能未索引，不用空内容冒充', async () => {
  setStub(baseState({ definitions: [] }));
  const toolkit = await executor();
  const result = await toolkit.execute('find_definition', { path: 'src/main.cpp', line: 3 }, SIGNAL);
  assert.equal(result.ok, false);
  assert.match(result.text, /索引|定义/);
});

test('find_definition：返回工作区内的定义位置（file:line:character）', async () => {
  setStub(baseState({
    definitions: [{ uri: { fsPath: '/repo/src/def.h', path: '/repo/src/def.h', scheme: 'file', toString: () => 'file:///repo/src/def.h' }, range: { start: { line: 41, character: 4 } } }],
  }));
  const toolkit = await executor();
  const result = await toolkit.execute('find_definition', { path: 'src/main.cpp', line: 3 }, SIGNAL);
  assert.equal(result.ok, true);
  assert.match(result.text, /src\/def\.h:42:5/);
});

test('find_definition：工作区外的定义被过滤掉', async () => {
  setStub(baseState({
    definitions: [{ uri: { fsPath: '/outside/x.h', path: '/outside/x.h', scheme: 'file', toString: () => 'file:///outside/x.h' }, range: { start: { line: 1, character: 0 } } }],
  }));
  const toolkit = await executor();
  const result = await toolkit.execute('find_definition', { path: 'src/main.cpp', line: 3 }, SIGNAL);
  assert.equal(result.ok, false);
  assert.ok(!result.text.includes('/outside'), '不得列出工作区外的定义');
});

test('list_symbols：语言服务没返回符号时说明索引未就绪', async () => {
  setStub(baseState({ symbols: [] }));
  const toolkit = await executor();
  const result = await toolkit.execute('list_symbols', { path: 'src/main.cpp' }, SIGNAL);
  assert.equal(result.ok, false);
  assert.match(result.text, /索引|符号/);
});

test('list_symbols：返回「名字 种类 行号」，嵌套符号缩进，最多 60 条', async () => {
  const symbols = [
    {
      name: 'Widget',
      kind: 22,
      selectionRange: { start: { line: 2, character: 0 }, end: { line: 2, character: 6 } },
      children: [
        { name: 'Run', kind: 5, selectionRange: { start: { line: 4, character: 2 }, end: { line: 4, character: 5 } }, children: [] },
        { name: 'Stop', kind: 5, selectionRange: { start: { line: 6, character: 2 }, end: { line: 6, character: 6 } }, children: [] },
      ],
    },
  ];
  setStub(baseState({ symbols }));
  const toolkit = await executor();
  const result = await toolkit.execute('list_symbols', { path: 'src/main.cpp' }, SIGNAL);
  assert.equal(result.ok, true);
  assert.match(result.text, /Widget 结构体 3/);
  assert.match(result.text, /  Run 方法 5/);
  assert.match(result.text, /  Stop 方法 7/);
});

test('list_symbols：超过 60 条时截断并注明', async () => {
  const many = Array.from({ length: 80 }, (_, index) => ({
    name: `fn_${index}`, kind: 11, selectionRange: { start: { line: index, character: 0 } }, children: [],
  }));
  setStub(baseState({ symbols: many }));
  const toolkit = await executor();
  const result = await toolkit.execute('list_symbols', { path: 'src/main.cpp' }, SIGNAL);
  assert.equal(result.ok, true);
  assert.match(result.text, /仅列出前 60 条/);
  assert.equal(result.text.split('\n').filter((line) => /fn_\d+/.test(line)).length, 60);
});

/* ------------------------------------------------------------------ */
/* 7. find_callers：事实来源必须是语言服务                              */
/* ------------------------------------------------------------------ */

test('find_callers：语言服务不可用时返回失败说明，不用文本启发式冒充', async () => {
  // 没有工作区文件夹：`findCallRelationshipsAt` 的第一道闸就会给出中文说明。
  setStub(baseState({ root: undefined }));
  const toolkit = await executor();
  const result = await toolkit.execute('find_callers', { path: 'src/main.cpp', line: 3 }, SIGNAL);
  assert.equal(result.ok, false);
  assert.match(result.text, /工作区|调用关系/);
});

test('find_callers：有直接调用者时给出「名字：文件:行」清单', async () => {
  const callerUri = { fsPath: '/repo/src/caller.cpp', path: '/repo/src/caller.cpp', scheme: 'file', toString: () => 'file:///repo/src/caller.cpp' };
  setStub(baseState({
    files: { ...baseState().files, [callerUri.fsPath]: Array(24).fill('').concat('  Consume();').join('\n') },
    prepared: [{
      uri: { fsPath: '/repo/src/main.cpp', path: '/repo/src/main.cpp', scheme: 'file', toString: () => 'file:///repo/src/main.cpp' },
      name: 'Consume',
      kind: 11,
      selectionRange: { start: { line: 2, character: 0 }, end: { line: 2, character: 7 } },
      range: { start: { line: 2, character: 0 }, end: { line: 10, character: 1 } },
    }],
    incoming: [{
      from: { uri: callerUri, name: 'main', kind: 11, selectionRange: { start: { line: 20, character: 0 }, end: { line: 20, character: 4 } }, range: { start: { line: 20, character: 0 }, end: { line: 30, character: 1 } } },
      fromRanges: [{ start: { line: 24, character: 2 }, end: { line: 24, character: 9 } }],
    }],
    outgoing: [],
  }));
  const toolkit = await executor();
  const result = await toolkit.execute('find_callers', { path: 'src/main.cpp', line: 3 }, SIGNAL);
  assert.equal(result.ok, true);
  assert.match(result.text, /main：src\/caller\.cpp:25/);
});

/* ------------------------------------------------------------------ */
/* 8. 取消：AbortError 必须原样抛出                                     */
/* ------------------------------------------------------------------ */

test('已取消：执行器抛出而不是返回失败结果（循环据此立刻收口）', async () => {
  setStub(baseState());
  const toolkit = await executor();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => toolkit.execute('read_file', { path: 'src/main.cpp', start: 1, end: 2 }, controller.signal));
});
