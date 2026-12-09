/**
 * `src/vscode/fuzzy.ts` 的 `collectCandidates` 行为测试。
 *
 * 这个文件运行时 `import 'vscode'`，纯 Node 下不能直接 import，所以用与
 * `budget-wiring.test.ts` 相同的 `module.register` + data: URL 手法伪造 `vscode`，
 * 只实现被测路径真正会碰到的成员（`workspace.findFiles` / `fs.readFile` /
 * `commands.executeCommand` / `Uri` / `Range`）。测试通过 `globalThis` 上的可变
 * 状态配置每个用例的假数据、记录调用，**不启动编辑器**。
 *
 * 桩内部**每次调用都从 `globalThis` 取状态**（不在模块求值时缓存），否则测试体
 * 里 `resetState()` 与模块求值有先后依赖，会读到上一轮或 undefined 的状态。
 *
 * 守的是三条硬约束：
 * 1. 路径过滤：`node_modules` / `build` / `out` / 非源码扩展名都不读；
 * 2. 扫描文件数上限：最多读 400 个文件，且 `findFiles` 本身带上限；
 * 3. 候选总数上限：返回不超过 60 条。
 *
 * 另覆盖：符号 provider 的候选进入结果（有 clangd 时的最好来源）、`findFiles`
 * 抛错时降级、空查询、短/长查询判定、选区取值。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import { MAX_INDEX_CANDIDATES_PER_NAME } from '../../src/core/fuzzy.ts';

const STUB_URL = 'data:text/javascript,' + encodeURIComponent(`
function host() { return globalThis.__HOVER_FUZZY_STUB__; }

function makeUri(fsPath) {
  return {
    fsPath,
    path: fsPath,
    scheme: 'file',
    toString() { return 'file://' + fsPath; },
    with(change) { return makeUri(change && change.path !== undefined ? change.path : fsPath); },
  };
}

export const Uri = {
  file(fsPath) { return makeUri(fsPath); },
  joinPath(base, ...parts) { return makeUri([base.fsPath, ...parts].join('/')); },
  parse(value) {
    if (value.startsWith('file://')) return makeUri(decodeURIComponent(value.slice(7)));
    return makeUri(value);
  },
};

export class Range {
  constructor(startLine, startChar, endLine, endChar) {
    if (typeof startLine === 'object' && startLine !== null) {
      this.start = startLine;
      this.end = startChar;
    } else {
      this.start = { line: startLine, character: startChar };
      this.end = { line: endLine, character: endChar };
    }
  }
  contains() { return true; }
}

export class CancellationTokenSource {
  constructor() { this.token = { isCancellationRequested: false }; }
  cancel() { this.token.isCancellationRequested = true; }
  dispose() {}
}
export class Selection extends Range {}
export class Position {
  constructor(line, character) { this.line = line; this.character = character; }
}

export const SymbolKind = {
  File: 0, Module: 1, Namespace: 2, Package: 3, Class: 4, Method: 5, Property: 6,
  Field: 7, Constructor: 8, Enum: 9, Interface: 10, Function: 11, Variable: 12,
  Constant: 13, String: 14, Number: 15, Boolean: 16, Array: 17, Object: 18,
  Key: 19, Null: 20, EnumMember: 21, Struct: 22, Event: 23, Operator: 24,
  TypeParameter: 25,
};

export const TextEditorRevealType = { InCenter: 2 };

export const workspace = {
  get workspaceFolders() { return host().workspaceFolders; },
  getWorkspaceFolder(uri) {
    if (host().workspaceFolders?.length > 1) {
      return host().workspaceFolders.find((item) => uri.fsPath.startsWith(item.uri.fsPath + '/'));
    }
    const folder = host().folder;
    if (folder === undefined) return undefined;
    const root = folder.uri && folder.uri.fsPath ? String(folder.uri.fsPath) : '';
    const fsPath = uri && uri.fsPath ? String(uri.fsPath) : '';
    if (root === '') return folder;
    if (fsPath === root || fsPath.startsWith(root + '/')) return folder;
    return undefined;
  },
  async findFiles(include, exclude, maxResults) {
    host().findFilesCalls.push({ include, exclude, maxResults });
    if (host().findFilesError) throw host().findFilesError;
    if (host().findFilesWait) return host().findFilesWait;
    return host().files;
  },
  fs: {
    async readFile(uri) {
      host().readFiles.push(uri.fsPath);
      const content = host().fileContents[uri.fsPath];
      if (content === undefined) throw new Error('ENOENT ' + uri.fsPath);
      return new TextEncoder().encode(content);
    },
  },
  async openTextDocument(uri) {
    const open = host().openDocument;
    if (open) return open(uri);
    throw new Error('no document');
  },
};

export const commands = {
  async executeCommand(id, ...args) {
    host().executeCalls.push({ id, args });
    if (id === 'vscode.executeWorkspaceSymbolProvider') {
      if (host().symbolWait) return host().symbolWait;
      return host().symbols[String(args[0])] ?? [];
    }
    if (id === 'vscode.executeDefinitionProvider') {
      if (host().definitionError) throw host().definitionError;
      return host().definitions ?? [];
    }
    return undefined;
  },
};

export const window = {
  get activeTextEditor() { return host().activeEditor; },
  async showQuickPick(items, _options, token) {
    host().quickPicks.push(items);
    host().onQuickPick?.(token);
    return host().pickIndex === undefined ? undefined : items[host().pickIndex];
  },
  async showInformationMessage(message) { host().messages.push(message); return undefined; },
  async showTextDocument(document, options) {
    host().revealed.push({ document, options });
    return { revealRange() {} };
  },
};
`);

register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: ${JSON.stringify(STUB_URL)}, shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`),
);

interface StubUri {
  fsPath: string;
  path: string;
  scheme?: string;
  toString(): string;
}

interface StubSymbol {
  name: string;
  kind: number;
  containerName?: string;
  location: { uri: StubUri; range: { start: { line: number; character: number } } };
}

/** 假宿主的可变状态。每个用例重置。 */
interface StubState {
  symbolWait?: Promise<StubSymbol[]>;
  findFilesWait?: Promise<StubUri[]>;
  activeEditor?: { document: ReturnType<typeof fakeDocument>; selection: ReturnType<typeof fakeSelection> };
  pickIndex?: number;
  onQuickPick?: (token: { isCancellationRequested: boolean }) => void;
  quickPicks: unknown[][];
  messages: string[];
  revealed: unknown[];
  folder: { uri: { fsPath: string } } | undefined;
  /** `vscode.workspace.workspaceFolders`：软链兜底需要它枚举真实工作区根。 */
  workspaceFolders: { uri: { fsPath: string }; name: string }[] | undefined;
  files: StubUri[];
  fileContents: Record<string, string>;
  findFilesError: Error | undefined;
  findFilesCalls: { include: string; exclude: string; maxResults: number | undefined }[];
  readFiles: string[];
  executeCalls: { id: string; args: unknown[] }[];
  symbols: Record<string, StubSymbol[]>;
  /** `vscode.executeDefinitionProvider` 的返回；空数组表示语言服务没给出定义。 */
  definitions: { uri: StubUri; range: { start: { line: number; character: number } } }[] | undefined;
  /** 让定义 provider 抛错，模拟「没有语言服务」。 */
  definitionError: Error | undefined;
  openDocument: ((uri: unknown) => unknown) | undefined;
}

declare global {
  // eslint-disable-next-line no-var
  var __HOVER_FUZZY_STUB__: StubState | undefined;
}

function resetState(overrides: Partial<StubState> = {}): StubState {
  const state: StubState = {
    quickPicks: [], messages: [], revealed: [],
    folder: { uri: { fsPath: '/ws' } },
    workspaceFolders: [{ uri: { fsPath: '/ws' }, name: 'ws' }],
    files: [],
    fileContents: {},
    findFilesError: undefined,
    findFilesCalls: [],
    readFiles: [],
    executeCalls: [],
    symbols: {},
    definitions: undefined,
    definitionError: undefined,
    openDocument: undefined,
    ...overrides,
  };
  globalThis.__HOVER_FUZZY_STUB__ = state;
  return state;
}

// 先放好状态再 import：虽然桩内部动态读取，但保持顺序能避免「模块求值期间就有人调桩」。
resetState();
const fuzzyPromise = import('../../src/vscode/fuzzy.ts');

/** 构造一个只含本路径用到的成员的假 `TextDocument`。 */
function fakeDocument(fsPath: string, source: string, selected?: string, wordAtCursor?: string) {
  const uri: StubUri = { fsPath, path: fsPath, scheme: 'file', toString: () => `file://${fsPath}` };
  return {
    uri,
    getText(range?: unknown) {
      if (range === undefined) return source;
      // 给了 range 就是按范围取文本：光标词优先，之后才退回选中文本。
      if (wordAtCursor !== undefined) return wordAtCursor;
      return selected ?? '';
    },
    getWordRangeAtPosition() {
      // 默认没有光标词（多数用例不关心）；给了 `wordAtCursor` 才模拟「光标停在某个符号上」。
      if (wordAtCursor === undefined) return undefined;
      return { start: { line: 0, character: 0 }, end: { line: 0, character: wordAtCursor.length }, __word: wordAtCursor };
    },
    lineCount: source.split('\n').length,
    lineAt(line: number) {
      return { text: source.split('\n')[line] ?? '' };
    },
  };
}

function fakeSelection(isEmpty: boolean, active = { line: 0, character: 0 }) {
  return { isEmpty, active };
}

function uriOf(fsPath: string): StubUri {
  return { fsPath, path: fsPath, scheme: 'file', toString: () => `file://${fsPath}` } as StubUri;
}

/** 一个含若干函数的 C++ 源文件内容。 */
function cppSource(names: readonly string[]): string {
  return names.map((name, index) => `int ${name}() {\n  return ${index};\n}`).join('\n');
}

test('无工作区：只扫当前文档，不调 findFiles', async () => {
  const { collectCandidates } = await fuzzyPromise;
  // `folder: undefined` 只让当前文档失去相对路径基准；`workspaceFolders` 也必须清空，
  // 否则「没有活动编辑器但有工作区文件夹」会按面板手输查询的口径去扫全工作区。
  const state = resetState({ folder: undefined, workspaceFolders: [] });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig', 'Unrelated']), 'ReadConfig');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  assert.equal(state.findFilesCalls.length, 0, '没有工作区时不应调用 findFiles');
  assert.deepEqual(result.map((item) => item.name), ['ReadConfig'], '短查询应只保留本地命中的定义');
});

test('长句查询：当前文档的 0 分候选也保留（供模型参考）', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const state = resetState({ folder: undefined, workspaceFolders: [] });
  const document = fakeDocument(
    '/ws/src/current.cpp',
    cppSource(['ReadConfig', 'Unrelated']),
    '读配置的那个 ReadConfig 函数',
  );
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  assert.equal(state.findFilesCalls.length, 0);
  assert.ok(result.length >= 2, `长句查询不应把 0 分候选过滤掉，实际 ${result.length}`);
});

test('路径过滤：node_modules / build / out / 非源码扩展名都不读', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const state = resetState({
    files: ['/ws/node_modules/pkg/a.cpp', '/ws/build/gen.cpp', '/ws/out/gen.c', '/ws/README.md', '/ws/src/real.cpp']
      .map(uriOf),
    fileContents: {
      '/ws/node_modules/pkg/a.cpp': 'int InNodeModules();',
      '/ws/build/gen.cpp': 'int InBuild();',
      '/ws/out/gen.c': 'int InOut();',
      '/ws/README.md': '# doc',
      '/ws/src/real.cpp': 'int ReadConfigHere();',
    },
  });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig']), 'ReadConfig');
  await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  assert.deepEqual(
    state.readFiles,
    ['/ws/src/real.cpp'],
    `只应读取真正的源码文件，实际 ${JSON.stringify(state.readFiles)}`,
  );
});

test('扫描文件数上限：findFiles 返回 500 条时最多读 400 个，且 findFiles 自带 maxResults', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const files = Array.from({ length: 500 }, (_, index) => uriOf(`/ws/src/f${index}.cpp`));
  const fileContents: Record<string, string> = {};
  for (const file of files) fileContents[file.fsPath] = 'int Something();';
  const state = resetState({ files, fileContents });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig']), 'ReadConfig');
  await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  assert.ok(state.readFiles.length <= 400, `最多读 400 个文件，实际 ${state.readFiles.length}`);
  assert.equal(state.findFilesCalls[0]?.maxResults, 400, 'findFiles 本身也应带上限');
});

test('候选总数硬上限：limit 给 500 也只返回 60 条', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const files = Array.from({ length: 30 }, (_, index) => uriOf(`/ws/src/g${index}.cpp`));
  const fileContents: Record<string, string> = {};
  for (const file of files) {
    fileContents[file.fsPath] = Array.from({ length: 40 }, (_, index) => `int ReadConfig${index}();`).join('\n');
  }
  const state = resetState({ files, fileContents });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig']), 'ReadConfig');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 500, new AbortController().signal);
  assert.equal(result.length, 60, `候选应截断到 60，实际 ${result.length}`);
  assert.ok(state.readFiles.length > 0);
});

test('工作区符号 provider 的结果进入候选池（行/列 1-based、种类映射）', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const state = resetState();
  state.symbols['ReadConfig'] = [{
    name: 'ReadConfig',
    kind: 11, // SymbolKind.Function
    containerName: 'Config',
    location: { uri: uriOf('/ws/include/config.h'), range: { start: { line: 41, character: 4 } } },
  }];
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfigOther']), 'ReadConfig');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  const fromProvider = result.find((item) => item.path === 'include/config.h');
  assert.ok(fromProvider !== undefined, '符号 provider 的候选应出现在结果里');
  assert.equal(fromProvider?.line, 42, '行号应为 1-based');
  assert.equal(fromProvider?.column, 5, '列号应为 1-based');
  assert.equal(fromProvider?.kind, 'function');
  assert.equal(fromProvider?.signature, 'Config::ReadConfig', '取不到文件行时退回 容器名::名字');
  assert.ok(state.executeCalls.some((call) => call.id === 'vscode.executeWorkspaceSymbolProvider'));
});

test('findFiles 抛错时降级：仍返回当前文档里的候选，不抛异常', async () => {
  const { collectCandidates } = await fuzzyPromise;
  resetState({ findFilesError: new Error('boom') });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig']), 'ReadConfig');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  assert.deepEqual(result.map((item) => item.name), ['ReadConfig']);
});

test('空查询返回空数组（命令层会提示先选中）', async () => {
  const { collectCandidates } = await fuzzyPromise;
  resetState({ folder: undefined });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig']));
  const result = await collectCandidates(document as never, fakeSelection(true) as never, 60, new AbortController().signal);
  assert.deepEqual(result, []);
});

test('isShortQuery：≤64 字符且不含空白才算短查询', async () => {
  const { isShortQuery } = await fuzzyPromise;
  assert.equal(isShortQuery('ReadConfig'), true);
  assert.equal(isShortQuery('读配置的那个函数'), true, '不含空白的短中文也算短查询');
  assert.equal(isShortQuery('x'.repeat(65)), false, '超过 64 字符不算');
  assert.equal(isShortQuery('read config'), false, '含空白不算');
});

test('queryTextFrom：有选区取选区，空选区取光标词，都空返回空串', async () => {
  const { queryTextFrom } = await fuzzyPromise;
  const document = fakeDocument('/ws/src/a.cpp', 'int ReadConfig();', 'ReadConfig');
  assert.equal(queryTextFrom(document as never, fakeSelection(false) as never), 'ReadConfig');

  // 空选区、光标处也没有词：文档里没有选区文本，取词又落空 → 空串。
  const noWord = { ...fakeDocument('/ws/src/a.cpp', 'int ReadConfig();'), getWordRangeAtPosition: () => undefined };
  assert.equal(queryTextFrom(noWord as never, fakeSelection(true) as never), '');
});

/* ------------------------------------------------------------------------- */
/* 跳到定义：光标处的语言服务答案必须进候选池（2026-12-02 用户报障的真实形态） */
/* ------------------------------------------------------------------------- */

test('定义 provider：中文查询打 0 分时，光标处符号的定义仍排在第一位', async () => {
  const { collectCandidates } = await fuzzyPromise;
  // 复现用户场景：光标停在 SetTransactionFlags 调用上，查询是一句中文；
  // 同时 clangd 后台索引尚未建好 → workspace/symbol 返回空。
  const state = resetState({
    definitions: [{
      uri: uriOf('/ws/src/frame_rate_vote.cpp'),
      range: { start: { line: 51, character: 5 } },
    }],
    openDocument: () => ({ lineCount: 200, lineAt: () => ({ text: 'void RSFrameRateVote::SetTransactionFlags(const std::string& f)' }) }),
  });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['Unrelated']), '这个函数在哪定义', 'SetTransactionFlags');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);

  assert.ok(
    state.executeCalls.some((call) => call.id === 'vscode.executeDefinitionProvider'),
    '必须先问语言服务「光标处符号的定义在哪」；漏掉它就是用户报的「跳转到相关定义还是不行」',
  );
  const pinned = result.filter((item) => item.pinned === true);
  assert.equal(pinned.length, 1, `只应有 1 条权威定义，实际 ${pinned.length}`);
  assert.equal(pinned[0]?.path, 'src/frame_rate_vote.cpp');
  assert.equal(pinned[0]?.line, 52, '行号应为 1-based');
  assert.equal(pinned[0]?.name, 'SetTransactionFlags', '名字取自光标词');
  assert.equal(pinned[0]?.signature, 'void RSFrameRateVote::SetTransactionFlags(const std::string& f)', '签名取目标行原文');

  // 中文查询与任何符号名都打 0 分，但权威定义仍必须排第一。
  assert.equal(result[0]?.pinned, true, `权威定义应排第一，实际首条是 ${result[0]?.name}`);
});

test('限定名按实际光标查询：类名和成员名分别交给语言服务', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const source = 'RSRenderNodeGC::Instance();';
  const state = resetState();
  const document = {
    ...fakeDocument('/ws/a.cpp', source),
    getWordRangeAtPosition(at: { character: number }, pattern: RegExp) {
      const hit = [...source.matchAll(new RegExp(pattern.source, 'g'))].find(
        (match) => match.index <= at.character && at.character < match.index + match[0].length,
      );
      if (!hit) return undefined;
      return { start: { line: 0, character: hit.index }, end: { line: 0, character: hit.index + hit[0].length } };
    },
    getText(range?: { start: { character: number }; end: { character: number } }) {
      return range ? source.slice(range.start.character, range.end.character) : source;
    },
  };
  for (const token of ['RSRenderNodeGC', 'Instance']) {
    const start = source.indexOf(token);
    await collectCandidates(document as never, fakeSelection(true, { line: 0, character: start + 2 }) as never);
    const call = state.executeCalls.filter((entry) => entry.id === 'vscode.executeDefinitionProvider').at(-1);
    assert.deepEqual(call?.args[1], { line: 0, character: start });
  }

  // 反向拖选时 active 在左端，完整限定名仍解析末段。
  const start = { line: 0, character: 0 };
  const length = source.indexOf('(');
  const end = { line: 0, character: length, translate: (_line: number, delta: number) => ({ line: 0, character: length + delta }) };
  for (const active of [start, end]) {
    const selection = { isEmpty: false, isSingleLine: true, start, end, active };
    await collectCandidates(document as never, selection as never);
    const call = state.executeCalls.filter((entry) => entry.id === 'vscode.executeDefinitionProvider').at(-1);
    assert.deepEqual(call?.args[1], { line: 0, character: source.indexOf('Instance') });
  }
});

test('定义 provider：跨目录定义也能进候选（不受 findFiles 前 400 个文件限制）', async () => {
  const { collectCandidates } = await fuzzyPromise;
  resetState({
    // 前 400 个文件全是别的子系统，`foundation/graphic` 一个都轮不到。
    files: Array.from({ length: 400 }, (_, index) => uriOf(`/ws/arkcompiler/f${index}.cpp`)),
    fileContents: Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`/ws/arkcompiler/f${index}.cpp`, 'int Unrelated();'])),
    definitions: [{
      uri: uriOf('/ws/foundation/graphic/rs_render_node.h'),
      range: { start: { line: 84, character: 6 } },
    }],
    openDocument: () => ({ lineCount: 100, lineAt: () => ({ text: 'class RSB_EXPORT RSRenderNode : public RSRenderNodeBase {' }) }),
  });
  const document = fakeDocument('/ws/arkcompiler/current.cpp', cppSource(['Unrelated']), 'RSRenderNode', 'RSRenderNode');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  const hit = result.find((item) => item.path === 'foundation/graphic/rs_render_node.h');
  assert.ok(hit !== undefined, '定义在 findFiles 抽样范围外时，定义 provider 仍应把它带进候选');
  assert.equal(hit?.pinned, true);
});

test('定义 provider：抛错 / 返回空时不影响其余三个来源', async () => {
  const { collectCandidates } = await fuzzyPromise;
  resetState({ definitionError: new Error('no language server') });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig']), 'ReadConfig', 'ReadConfig');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  assert.deepEqual(result.map((item) => item.name), ['ReadConfig'], '没有语言服务时应退回正则扫描');
});

test('定义 provider：工作区外的定义不放进候选（跳过去没有模块上下文）', async () => {
  const { collectCandidates } = await fuzzyPromise;
  resetState({
    definitions: [{
      uri: uriOf('/elsewhere/sdk/include/foo.h'),
      range: { start: { line: 9, character: 0 } },
    }],
  });
  // getWorkspaceFolder 对 /elsewhere/... 返回 undefined（桩的 folder 是 /ws 前缀判断）
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig']), 'ReadConfig', 'ReadConfig');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  assert.equal(result.some((item) => item.path.includes('elsewhere')), false, '工作区外的定义不应出现在候选里');
});

test('定义 provider：与正则扫描命中同一行时合并成一条并标 pinned，不产生重复', async () => {
  const { collectCandidates } = await fuzzyPromise;
  resetState({
    definitions: [{
      uri: uriOf('/ws/src/current.cpp'),
      range: { start: { line: 0, character: 4 } }, // 与下面 cppSource 的 ReadConfig 同一行
    }],
  });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig', 'Other']), 'ReadConfig', 'ReadConfig');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  const sameLine = result.filter((item) => item.path === 'src/current.cpp' && item.line === 1);
  assert.equal(sameLine.length, 1, `同一 path:line 只应有一条，实际 ${sameLine.length}`);
  assert.equal(sameLine[0]?.pinned, true, '合并后应保留权威标记');
  assert.equal(sameLine[0]?.name, 'ReadConfig', '合并时保留先来的候选与其名字');
});

test('workspaceRelativePath：工作区是软链、语言服务回真实路径时仍算工作区内', async () => {
  const { workspaceRelativePath, workspaceFolderForUri, collectCandidates } = await fuzzyPromise;
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const nodePath = await import('node:path');

  // 造一个和用户现场同构的目录：/tmp/xxx/L2 -> /tmp/xxx/real，工作区用软链打开。
  const base = mkdtempSync(nodePath.join(tmpdir(), 'hover-link-'));
  const real = nodePath.join(base, 'real');
  mkdirSync(nodePath.join(real, 'src'), { recursive: true });
  writeFileSync(nodePath.join(real, 'src', 'a.cpp'), 'int A();\n');
  const link = nodePath.join(base, 'L2');
  symlinkSync(real, link);

  // 桩的 getWorkspaceFolder 只做字面前缀比较，与真实 vscode 一致：真实路径判为「不在」
  resetState({
    folder: { uri: { fsPath: link } },
    workspaceFolders: [{ uri: { fsPath: link }, name: 'L2' }],
  });

  const realFile = realpathSync.native(nodePath.join(real, 'src', 'a.cpp'));
  assert.equal(
    workspaceRelativePath({ fsPath: realFile, path: realFile, scheme: 'file', toString: () => 'file://' } as never),
    'src/a.cpp',
    '真实路径应换算成工作区内的相对路径，而不是退化成纯文件名',
  );
  // 软链自己的路径仍按字面走。
  assert.equal(
    workspaceRelativePath({ fsPath: nodePath.join(link, 'src', 'a.cpp'), path: '', scheme: 'file', toString: () => 'file://' } as never),
    'src/a.cpp',
  );

  // 根目录和子目录都以软链为入口，真实 URI 应匹配到最深的一层。
  const nested = { uri: { fsPath: nodePath.join(link, 'src') }, name: 'module' };
  const state = resetState({
    folder: { uri: { fsPath: link } },
    workspaceFolders: [{ uri: { fsPath: link }, name: 'root' }, nested],
  });
  const document = fakeDocument(realFile, 'int A();', 'A');
  assert.equal(workspaceFolderForUri(document.uri as never), nested);
  assert.equal(workspaceRelativePath(document.uri as never), 'a.cpp');
  let received: unknown;
  await collectCandidates(document as never, fakeSelection(false) as never, 60, undefined, {
    tagIndex: (uri) => { received = uri; return []; },
  });
  assert.equal(received, document.uri);
  assert.equal(state.findFilesCalls.length, 1);
});

test('定义 provider：定义在工作区内时，不受「工作区外」过滤影响（软链归一化后的路径）', async () => {
  const { collectCandidates } = await fuzzyPromise;
  resetState({
    definitions: [{
      uri: uriOf('/ws/src/real_target.cpp'),
      range: { start: { line: 19, character: 2 } },
    }],
  });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['Unrelated']), 'Unrelated', 'ReadConfig');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  const hit = result.find((item) => item.path === 'src/real_target.cpp');
  assert.ok(hit !== undefined, `工作区内的定义必须进候选，实际 ${JSON.stringify(result.map((i) => i.path))}`);
  assert.equal(hit?.pinned, true);
  assert.equal(hit?.line, 20);
});

/* ------------------------------------------------------------------ */
/* tags 索引来源（第五个来源）                                           */
/* ------------------------------------------------------------------ */

/**
 * 在临时目录造一份 tags 并把 `file` 写成**工作区内**的绝对路径，返回索引实例。
 *
 * 为什么不复用 `resetState` 的 `/ws` 假根造文件：`createTagIndex` 打开的是**tags
 * 文件本身**（必须真实存在），而它记的 `file` 只是被下游拿去算相对路径，不需要
 * 源文件存在（`pushIndexResults` 不做纠偏，不读源文件）。所以 tags 落在 tmpdir、
 * `file` 写 `/ws/...` 是最贴近真实布局又不需要建整棵假源码树的办法。
 */
async function makeWorkspaceIndex(rows: readonly string[]): Promise<{ close(): void }> {
  const { createTagIndex } = await import('../../src/core/index/ctags.ts');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const nodePath = await import('node:path');
  const dir = mkdtempSync(nodePath.join(tmpdir(), 'hover-ai-fuzzy-index-'));
  const tagsPath = nodePath.join(dir, 'tags');
  writeFileSync(
    tagsPath,
    ['!_TAG_FILE_FORMAT\t2\t/extended format/', '!_TAG_FILE_SORTED\t1\t/0=unsorted, 1=sorted, 2=foldcase/', ...rows, ''].join('\n'),
  );
  return createTagIndex(tagsPath, { rootDir: '/ws' });
}

test('tags 索引：clangd 全面失效时仍能给出跨目录定义（符号 provider 空、findFiles 空）', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const index = await makeWorkspaceIndex([
    'SetTransactionFlags\t/ws/foundation/graphic/rosen/modules/frame_rate_vote.cpp\t51;"\tf\tline:51\tclass:RSFrameRateVote',
  ]);
  try {
    resetState({ symbols: {}, files: [] });
    const document = fakeDocument('/ws/arkcompiler/current.cpp', cppSource(['Unrelated']), 'SetTransactionFlags');
    const result = await collectCandidates(
      document as never,
      fakeSelection(false) as never,
      60,
      new AbortController().signal,
      { tagIndex: () => [index] as never },
    );
    const hit = result.find((item) => item.path === 'foundation/graphic/rosen/modules/frame_rate_vote.cpp');
    assert.ok(hit !== undefined, `索引应补上其余来源的空缺，实际 ${JSON.stringify(result)}`);
    assert.equal(hit?.line, 51);
    assert.equal(hit?.kind, 'function', 'ctags 的 f 要映射成 function（不是单字母）');
    assert.equal(hit?.signature, 'RSFrameRateVote::SetTransactionFlags', '签名用 scope::name（索引里没有参数表）');
  } finally {
    index.close();
  }
});

test('tags 索引：长句查询按句中标识符查，不用整句', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const index = await makeWorkspaceIndex([
    'ReadConfig\t/ws/foundation/graphic/config.cpp\t12;"\tf\tline:12\tnamespace:OHOS::Rosen',
    'WriteConfig\t/ws/foundation/graphic/config.cpp\t30;"\tf\tline:30',
  ]);
  try {
    resetState({ symbols: {}, files: [] });
    const document = fakeDocument('/ws/src/current.cpp', 'int Unrelated();', 'ReadConfig 在哪里定义的');
    const result = await collectCandidates(
      document as never,
      fakeSelection(false) as never,
      60,
      new AbortController().signal,
      { tagIndex: () => [index] as never },
    );
    assert.equal(result.some((item) => item.name === 'ReadConfig'), true, '整句喂给索引只会空手而归');
  } finally {
    index.close();
  }
});

test('tags 索引：工作区外的条目被过滤（与其余来源口径一致）', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const index = await makeWorkspaceIndex([
    'ReadConfig\t/elsewhere/sdk/config.cpp\t12;"\tf\tline:12',
  ]);
  try {
    resetState({ symbols: {}, files: [] });
    const document = fakeDocument('/ws/src/current.cpp', 'int Unrelated();', 'ReadConfig');
    const result = await collectCandidates(
      document as never,
      fakeSelection(false) as never,
      60,
      new AbortController().signal,
      { tagIndex: () => [index] as never },
    );
    assert.equal(result.some((item) => item.path.includes('elsewhere')), false);
  } finally {
    index.close();
  }
});

test('tags 索引：同名定义超过 MAX_INDEX_CANDIDATES_PER_NAME 时截断', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const rows = Array.from({ length: 30 }, (_, i) => {
    const n = String(i).padStart(2, '0');
    return `Instance\t/ws/foundation/graphic/m${n}.cpp\t${String(i + 1)};"\tf\tline:${String(i + 1)}`;
  });
  const index = await makeWorkspaceIndex(rows);
  try {
    resetState({ symbols: {}, files: [] });
    const document = fakeDocument('/ws/src/current.cpp', 'int Unrelated();', 'Instance');
    const result = await collectCandidates(
      document as never,
      fakeSelection(false) as never,
      60,
      new AbortController().signal,
      { tagIndex: () => [index] as never },
    );
    const fromIndex = result.filter((item) => item.name === 'Instance');
    assert.equal(
      fromIndex.length,
      MAX_INDEX_CANDIDATES_PER_NAME,
      `单名最多 ${String(MAX_INDEX_CANDIDATES_PER_NAME)} 条，实际 ${String(fromIndex.length)}`,
    );
  } finally {
    index.close();
  }
});

test('tags 索引：缺省时完全不碰索引（行为与改造前一致）', async () => {
  const { collectCandidates } = await fuzzyPromise;
  resetState({ symbols: {}, files: [] });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig']), 'ReadConfig');
  const without = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  const withNull = await collectCandidates(
    document as never, fakeSelection(false) as never, 60, new AbortController().signal, { tagIndex: () => null },
  );
  assert.deepEqual(withNull.map((item) => item.name), without.map((item) => item.name));
});

test('tags 索引：多个索引按序互补，小索引没命中时大索引兜底并去重', async () => {
  const { collectCandidates } = await fuzzyPromise;
  // graphic 只覆盖 graphic 子树（索引里没有 FrameRateVote），all 覆盖全仓。
  const graphic = await makeWorkspaceIndex([
    'SetTransactionFlags\t/ws/foundation/graphic/frame_rate_vote.cpp\t51;"\tf\tline:51\tclass:RSFrameRateVote',
  ]);
  const all = await makeWorkspaceIndex([
    'FrameRateVote\t/ws/foundation/hyper_graphic_manager/module.cpp\t7;"\tc\tline:7',
    'SetTransactionFlags\t/ws/foundation/graphic/frame_rate_vote.cpp\t51;"\tf\tline:51\tclass:RSFrameRateVote',
  ]);
  try {
    resetState({ symbols: {}, files: [] });
    const document = fakeDocument('/ws/arkcompiler/current.cpp', 'int Unrelated();', 'FrameRateVote');
    const result = await collectCandidates(
      document as never,
      fakeSelection(false) as never,
      60,
      new AbortController().signal,
      { tagIndex: () => [graphic, all] as never },
    );
    const hit = result.find((item) => item.name === 'FrameRateVote');
    assert.ok(hit !== undefined, '小索引没命中时必须继续查大索引，否则 graphic 之外的模块就是 0 候选');
    assert.equal(hit?.path, 'foundation/hyper_graphic_manager/module.cpp');

    // 两个索引都登记的同一个定义只出现一次。
    const dup = await collectCandidates(
      fakeDocument('/ws/arkcompiler/current.cpp', 'int Unrelated();', 'SetTransactionFlags') as never,
      fakeSelection(false) as never,
      60,
      new AbortController().signal,
      { tagIndex: () => [graphic, all] as never },
    );
    assert.equal(dup.filter((item) => item.path.endsWith('frame_rate_vote.cpp')).length, 1, '跨索引重叠条目要按 file:line 去重');
  } finally {
    graphic.close();
    all.close();
  }
});

/* ------------------------------------------------------------------ */
/* 选中后的行号纠偏（索引漂移）                                          */
/* ------------------------------------------------------------------ */

test('索引候选漂移时：选中后按符号名找回真实定义行，不落在函数外面', async () => {
  const { candidateSelection } = await fuzzyPromise;
  const source = [
    'RS_TRACE_NAME("Owner::Run");',
    'Run(items);',
    'void Other::Run() {',
    'void Owner::RunAll() {',
    'void Owner::Run(int first,',
    '    int second) {',
  ].join('\n');
  const document = fakeDocument('/ws/main.cpp', source);
  const candidate = {
    id: 'run', name: 'Owner::Run', path: 'main.cpp', line: 2, column: 1,
    kind: 'function', signature: 'Owner::Run', fromTagIndex: true,
  };
  for (const line of [1, 2, 3, 5]) {
    const selection = candidateSelection({ ...candidate, line }, document as never);
    assert.ok(selection);
    assert.deepEqual(selection.start, { line: 4, character: 12 });
    assert.deepEqual(selection.end, { line: 4, character: 15 });
  }
  const missing = candidateSelection({ ...candidate, name: 'Missing' }, document as never);
  assert.equal(missing, undefined, '目标不存在时不应打开原行');
});

test('字段索引漂移时匹配完整标识符并保留原始列号', async () => {
  const { candidateSelection } = await fuzzyPromise;
  const target = 'const char* s = "value"; int value;';
  const document = fakeDocument('/ws/mod.h', ['int valueLong;', '// value', target].join('\n'));
  const candidate = { id: 'field', name: 'value', kind: 'field', path: 'mod.h', line: 1,
    column: 1, signature: 'Foo::value', fromTagIndex: true };
  const selection = candidateSelection(candidate, document as never);
  assert.ok(selection);
  assert.deepEqual(selection.start, { line: 2, character: target.lastIndexOf('value') });
  assert.equal(selection.end.character, target.lastIndexOf('value') + 'value'.length);
});

test('语言服务别名保留实际宽度，过期位置不钳制到最后一行', async () => {
  const { candidateSelection } = await fuzzyPromise;
  const document = fakeDocument('/ws/mod.ts', 'const LongName = 0;');
  const candidate = { id: 'alias', name: 'X', kind: 'symbol', path: 'mod.ts',
    line: 1, column: 7, endColumn: 15, signature: 'const LongName = 0;', pinned: true, selectedText: 'LongName' };
  const selection = candidateSelection(candidate, document as never);
  assert.ok(selection);
  assert.deepEqual(selection.start, { line: 0, character: 6 });
  assert.deepEqual(selection.end, { line: 0, character: 14 });
  assert.equal(candidateSelection({ ...candidate, line: 3 }, document as never), undefined);
});

test('QuickPick 不把占据原行的同名重载当成原定义', async () => {
  const { candidateSelection } = await fuzzyPromise;
  const path = '/ws/render.cpp';
  const original = 'int Render(int value) {';
  const other = 'int Render(double value) {';
  const candidate = { id: 'render', name: 'Render', kind: 'function', path, line: 1, column: 5, signature: original };
  assert.equal(candidateSelection(candidate, fakeDocument(path, other) as never), undefined);
  const moved = candidateSelection(candidate, fakeDocument(path, other + '\n' + original) as never);
  assert.deepEqual(moved?.start, { line: 1, character: 4 });
});

test('stripStringsAndComments：字符串与行注释里的名字不算命中', async () => {
  const { stripStringsAndComments } = await fuzzyPromise;
  assert.equal(
    stripStringsAndComments('  RS_TRACE_NAME("RSMainThread::CheckAndUpdateTransactionIndex x");').includes('CheckAndUpdateTransactionIndex'),
    false,
    '字符串字面量里的名字不是定义',
  );
  assert.equal(
    stripStringsAndComments('// void Foo::Bar();').includes('Bar'),
    false,
    '行注释里的名字不是定义',
  );
  assert.equal(
    stripStringsAndComments('void RSMainThread::CheckAndUpdateTransactionIndex(std::shared_ptr<TransactionDataMap>& data) {').includes('CheckAndUpdateTransactionIndex'),
    true,
    '真实的定义行要能被认出来',
  );
  // 用 String.fromCharCode 构造而不是字面量：本文件被 node 的类型剥离器解析，
  // 嵌套引号转义在那一步就通不过。
  const escapedQuote = String.fromCharCode(39, 92, 34, 39); // '"'
  assert.equal(
    stripStringsAndComments(`const char k = ${escapedQuote}; void Foo()`).includes('Foo'),
    true,
    '转义引号不应把后面的代码吞掉',
  );
});

test('同名同分的跨文件定义优先选择调用方所在源码树，两份实现都可选', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const dirs = ['source/render/core', 'tmp/experiment/source/render/core'];
  const targets = dirs.map((dir) => '/ws/' + dir + '/target.cpp');
  resetState({
    files: targets.map(uriOf),
    fileContents: Object.fromEntries(targets.map((file) => [file, cppSource(['DrawFrame'])])),
  });
  for (const [index, dir] of dirs.entries()) {
    const doc = fakeDocument('/ws/' + dir + '/caller.cpp', 'DrawFrame();', 'DrawFrame');
    const hits = await collectCandidates(doc as never, fakeSelection(false) as never);
    assert.deepEqual(hits.map((hit) => hit.fsPath), [targets[index], targets[1 - index]]);
  }
});

test('多根工作区中的同名文件同一行保留两个目标，公用目录只在活动根内计算', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const roots = ['/one/project', '/two/project'];
  const folders = roots.map((root, index) => ({ index, name: 'project', uri: { fsPath: root } }));
  const targets = roots.map((root) => root + '/render/core/target.cpp');
  resetState({
    workspaceFolders: folders,
    files: targets.map(uriOf),
    fileContents: Object.fromEntries(targets.map((file) => [file, cppSource(['DrawFrame'])])),
  });
  for (const [index, root] of roots.entries()) {
    const doc = fakeDocument(root + '/render/core/caller.cpp', 'DrawFrame();', 'DrawFrame');
    const hits = await collectCandidates(doc as never, fakeSelection(false) as never);
    assert.deepEqual(hits.map((hit) => hit.fsPath), [targets[index], targets[1 - index]]);
    assert.deepEqual(hits.map((hit) => hit.sharedDirectoryDepth), [2, -1]);
    assert.equal(new Set(hits.map((hit) => hit.id)).size, 2);
  }
});

test('跨工作区根的平局：调用与本根定义不共享子目录时，仍应优先本根', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const roots = ['/one/project', '/two/project'];
  const targets = roots.map((root) => root + '/include/target.cpp');
  const state = resetState({
    workspaceFolders: roots.map((root, index) => ({ index, name: 'project', uri: { fsPath: root } })),
    files: targets.map(uriOf),
    fileContents: Object.fromEntries(targets.map((file) => [file, cppSource(['DrawFrame'])])),
  });
  for (const caller of ['caller.cpp', 'src/caller.cpp']) {
    for (const [index, root] of roots.entries()) {
      const doc = fakeDocument(root + '/' + caller, 'DrawFrame();', 'DrawFrame');
      const hits = await collectCandidates(doc as never, fakeSelection(false) as never);
      assert.deepEqual(hits.map((hit) => hit.fsPath), [targets[index], targets[1 - index]], doc.uri.fsPath);
    }
  }
  const symbol = (file: string) => ({
    name: 'DrawFrame', kind: 11, location: { uri: uriOf(file), range: { start: { line: 0, character: 4 } } },
  });
  const outside = fakeDocument('/outside/caller.cpp', 'DrawFrame();', 'DrawFrame');
  state.symbols.DrawFrame = targets.map(symbol).reverse();
  const hits = await collectCandidates(outside as never, fakeSelection(false) as never);
  assert.deepEqual(hits.map((hit) => hit.fsPath), [...targets].reverse(), '活动文件在根外时保留原顺序');
});

test('定义快速路径：目标文档读不到也保留语义位置，不再等待其它provider和文件扫描', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const state = resetState({
    definitions: [{ uri: uriOf('/ws/src/target.cpp'), range: { start: { line: 20, character: 2 } } }],
    openDocument: () => new Promise(() => {}),
    symbolWait: new Promise(() => {}), findFilesWait: new Promise(() => {}),
  });
  const doc = fakeDocument('/ws/current.cpp', 'Target();', 'Target', 'Target');
  const started = Date.now();
  const hits = await collectCandidates(doc as never, fakeSelection(false) as never);
  assert.ok(Date.now() - started < 1000, '语义答案不应等到总收集超时');
  assert.equal(hits[0]?.pinned, true);
  assert.equal(hits[0]?.path, 'src/target.cpp');
  assert.equal(hits[0]?.line, 21);
  assert.equal(state.executeCalls.some((call) => call.id === 'vscode.executeWorkspaceSymbolProvider'), false);
  assert.equal(state.findFilesCalls.length, 0);
});

test('收集有实际截止时间：永不返回的工作区provider仍交付已有本地候选', async () => {
  const { collectCandidates, FUZZY_COLLECT_TIMEOUT_MS } = await fuzzyPromise;
  const state = resetState({ symbolWait: new Promise(() => {}) });
  const doc = fakeDocument('/ws/current.cpp', cppSource(['ReadConfig']), 'ReadConfig');
  const started = Date.now();
  const hits = await collectCandidates(doc as never, fakeSelection(false) as never);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= FUZZY_COLLECT_TIMEOUT_MS - 50);
  assert.ok(elapsed < FUZZY_COLLECT_TIMEOUT_MS + 2000, '不支持取消的provider不能吊住调用者');
  assert.deepEqual(hits.map((hit) => hit.name), ['ReadConfig']);
  assert.equal(state.findFilesCalls.length, 0, '截止后不再发起下一阶段扫描');
});

test('文件搜索永不返回且无候选：超时后明确提示并记录停留阶段', async () => {
  const { gotoFuzzy, FUZZY_COLLECT_TIMEOUT_MS } = await fuzzyPromise;
  const doc = fakeDocument('/ws/current.cpp', '// no definition here', 'MissingSymbol');
  const state = resetState({ findFilesWait: new Promise(() => {}), activeEditor: { document: doc, selection: fakeSelection(false) } });
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { events.push({ event, fields }); };
  const started = Date.now();
  await gotoFuzzy({ logger: { info: log, warn: log, error: log }, statusBar: { set() {} } });
  assert.ok(Date.now() - started < FUZZY_COLLECT_TIMEOUT_MS + 2000);
  assert.equal(state.quickPicks.length, 0);
  assert.ok(state.messages.some((message) => /超时/.test(message)));
  assert.equal(events.find((entry) => entry.event === 'command.gotoFuzzy.timeout')?.fields?.stage, 'find-files');
  assert.equal(events.find((entry) => entry.event === 'command.gotoFuzzy.collect-ready')?.fields?.timedOut, true);
  assert.ok(events.some((entry) => entry.event === 'command.gotoFuzzy.no-candidates'));
});

test('长选区已有语义定义时直接本地列表，选中后定位并记录各阶段，不调AI', async () => {
  const { gotoFuzzy } = await fuzzyPromise;
  const query = '请解释这段较长的代码并找到相关定义，这里使用特殊源码标记 SOURCE_CONTENT_PRIVATE';
  const base = fakeDocument('/ws/current.cpp', 'Target();', query, 'Target');
  const doc = { ...base, getText(range?: unknown) {
    if (range === undefined) return 'Target();';
    return (range as { __word?: string }).__word ? 'Target' : query;
  } };
  const target = fakeDocument('/ws/src/target.cpp', 'void Target() {}');
  const state = resetState({
    definitions: [{ uri: uriOf('/ws/src/target.cpp'), range: { start: { line: 0, character: 5 } } }],
    activeEditor: { document: doc, selection: fakeSelection(false) }, pickIndex: 0,
    openDocument: () => target,
  });
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { events.push({ event, fields }); };
  let modelReads = 0;
  await gotoFuzzy({ logger: { info: log, warn: log, error: log }, statusBar: { set() {} },
    createComplete: async () => { modelReads += 1; return null; } });
  assert.equal(modelReads, 0);
  assert.equal(state.quickPicks.length, 1);
  assert.equal(state.revealed.length, 1);
  for (const stage of ['start', 'collect-ready', 'selected', 'goto']) {
    assert.ok(events.some((entry) => entry.event === `command.gotoFuzzy.${stage}`), `缺少${stage}阶段记录`);
  }
  assert.equal(JSON.stringify(events).includes('SOURCE_CONTENT_PRIVATE'), false, '日志不得记录查询源码');
});

test('用户取消定义列表有明确阶段记录，不执行跳转', async () => {
  const { gotoFuzzy } = await fuzzyPromise;
  const doc = fakeDocument('/ws/current.cpp', cppSource(['ReadConfig']), 'ReadConfig');
  const state = resetState({ activeEditor: { document: doc, selection: fakeSelection(false) } });
  const events: { event: string; fields?: Record<string, unknown> }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => { events.push({ event, fields }); };
  await gotoFuzzy({ logger: { info: log, warn: log, error: log }, statusBar: { set() {} } });
  assert.equal(state.quickPicks.length, 1);
  assert.equal(state.revealed.length, 0);
  assert.equal(events.find((entry) => entry.event === 'command.gotoFuzzy.cancel')?.fields?.stage, 'quick-pick');
});
/* ------------------------------------------------------------------ */
/* 面板常驻输入框：按手输查询找定义                                      */
/* ------------------------------------------------------------------ */

test('面板查询：没有活动编辑器也能用 tags + 文件扫描找到定义', async () => {
  const { collectCandidatesForQuery } = await fuzzyPromise;
  const index = await makeWorkspaceIndex([
    'OnBackground\t/ws/foundation/ability/ability_runtime/ui_ability.cpp\t894;"\tf\tline:894\tclass:OHOS::AbilityRuntime::UIAbility',
  ]);
  try {
    // `activeEditor` 留空：面板里手输查询、编辑器一个文件都没开，是真实场景。
    resetState({
      symbols: {},
      files: [uriOf('/ws/foundation/ability/ui_ability.cpp')],
      fileContents: { '/ws/foundation/ability/ui_ability.cpp': 'void UIAbility::OnBackground() {\n}' },
      activeEditor: undefined,
    });
    const result = await collectCandidatesForQuery(
      'OnBackground',
      undefined,
      { tagIndex: () => [index] as never },
    );
    const fromTags = result.find((item) => item.path.endsWith('ui_ability.cpp') && item.line === 894);
    assert.ok(fromTags !== undefined, `tags 索引应能用，实际 ${JSON.stringify(result.map((item) => item.path))}`);
    assert.equal(fromTags?.scope, 'OHOS::AbilityRuntime::UIAbility', '作用域要带出，限定名打分靠它');
    const fromScan = result.find((item) => item.path === 'foundation/ability/ui_ability.cpp');
    assert.ok(fromScan !== undefined, '没有活动文档时也要扫工作区文件，不能被 canScan 挡掉');
  } finally {
    index.close();
  }
});

test('面板查询：限定名 UIAbility::OnBackground 只留该类的方法，同名条目按作用域分档', async () => {
  const { collectCandidatesForQuery } = await fuzzyPromise;
  const index = await makeWorkspaceIndex([
    'OnBackground\t/ws/ability/ui_ability.cpp\t894;"\tf\tline:894\tclass:OHOS::AbilityRuntime::UIAbility',
    'OnBackground\t/ws/ability/service_extension.cpp\t120;"\tf\tline:120\tclass:OHOS::AbilityRuntime::ServiceExtension',
    'OnBackground\t/ws/ability/free.cpp\t9;"\tf\tline:9',
  ]);
  try {
    resetState({ symbols: {}, files: [], activeEditor: undefined });
    const result = await collectCandidatesForQuery(
      'UIAbility::OnBackground',
      undefined,
      { tagIndex: () => [index] as never },
    );
    const names = result.map((item) => `${item.scope ?? '-'}@${item.path}`);
    assert.ok(
      names.includes('OHOS::AbilityRuntime::UIAbility@ability/ui_ability.cpp'),
      `属主的同名方法必须保留，实际 ${JSON.stringify(names)}`,
    );
    // 其它类的同名方法**保留但降到最低一档**（用户可能记错类名，直接砍掉就搜不到了）：
    // 按分数排序后属主精确命中的那条必须在它前面。
    const ownerIndex = names.indexOf('OHOS::AbilityRuntime::UIAbility@ability/ui_ability.cpp');
    const otherIndex = names.findIndex((entry) => entry.includes('ServiceExtension'));
    if (otherIndex !== -1) {
      assert.ok(ownerIndex < otherIndex, `属主的方法必须排在其它类前面，实际 ${JSON.stringify(names)}`);
    }
    assert.ok(
      !names.includes('-@ability/free.cpp'),
      `没有作用域的裸同名条目在限定名查询里应被过滤，实际 ${JSON.stringify(names)}`,
    );
    assert.equal(result[0]?.path, 'ability/ui_ability.cpp', '属主精确命中的条目应排在最前');
  } finally {
    index.close();
  }
});

test('面板查询：gotoDefinitionForQuery 选中后跳转，并用注入的 notify 出提示（不弹信息框）', async () => {
  const { gotoDefinitionForQuery } = await fuzzyPromise;
  const doc = fakeDocument('/ws/current.cpp', cppSource(['ReadConfig']), 'ReadConfig');
  const state = resetState({
    activeEditor: undefined, pickIndex: 0, openDocument: (uri) => {
      assert.equal((uri as StubUri).fsPath, '/ws/current.cpp');
      return doc;
    },
  });
  const notices: string[] = [];
  const result = await gotoDefinitionForQuery(
    'ReadConfig',
    { logger: { info() {}, warn() {}, error() {} }, statusBar: { set() {} }, notify: (message) => notices.push(message) },
    { document: doc as never },
  );
  assert.equal(result, 'picked');
  assert.equal(state.quickPicks.length, 1);
  assert.equal(state.revealed.length, 1, '选中后必须真的打开并定位');
  assert.deepEqual(notices, [], '成功路径不应有任何提示');
});

test('面板查询：没有候选时走注入的 notify，不弹信息框、状态栏也不改', async () => {
  const { gotoDefinitionForQuery } = await fuzzyPromise;
  // 没有活动编辑器、没有工作区文件、没有索引：必然 0 候选。
  const state = resetState({ symbols: {}, files: [], activeEditor: undefined });
  const notices: string[] = [];
  const statusCalls: string[] = [];
  const result = await gotoDefinitionForQuery('DefinitelyMissingSymbol', {
    logger: { info() {}, warn() {}, error() {} },
    statusBar: { set(status) { statusCalls.push(status); } },
    notify: (message) => notices.push(message),
  });
  assert.equal(result, 'empty', '没有候选应返回 empty，让调用方与「用户取消」区分开');
  assert.equal(notices.length, 1);
  assert.match(notices[0] ?? '', /没有找到匹配的定义/);
  assert.deepEqual(state.messages, [], '面板入口不该再弹一条系统信息框');
  assert.deepEqual(statusCalls, [], '面板入口不改状态栏');
});

test('面板查询：空查询直接提示，不跑候选收集', async () => {
  const { gotoDefinitionForQuery } = await fuzzyPromise;
  const state = resetState({});
  const notices: string[] = [];
  const result = await gotoDefinitionForQuery('   ', {
    logger: { info() {}, warn() {}, error() {} },
    statusBar: { set() {} },
    notify: (message) => notices.push(message),
  });
  assert.equal(result, 'cancelled');
  assert.equal(notices.length, 1);
  assert.equal(state.executeCalls.length, 0, '空查询不该触发任何 provider 调用');
});

const quietFuzzyDeps = { logger: { info() {}, warn() {}, error() {} }, statusBar: { set() {} }, notify() {} };

test('stale scoped ctags entry never opens the other inline owner; a matching owner can relocate', async () => {
  const { gotoDefinitionForQuery } = await fuzzyPromise;
  const { initSyntax } = await import('../../src/core/parse/treesitter.ts');
  const syntax = await initSyntax(process.cwd());
  const index = await makeWorkspaceIndex(['Run\t/ws/main.hpp\t2;"\tf\tline:2\tclass:Owner']);
  try {
    for (const valid of [false, true]) {
      const source = ['struct Other {', '  void Run() {', '  }', '};', 'struct Owner {',
        valid ? '  void Run() {' : '  void Stop() {', '  }', '};'].join('\n');
      const doc = fakeDocument('/ws/main.hpp', source);
      const state = resetState({ pickIndex: 0, openDocument: () => doc });
      const result = await gotoDefinitionForQuery('Owner::Run', {
        ...quietFuzzyDeps, syntax: async () => syntax, tagIndex: () => [index] as never,
      });
      assert.equal(result, valid ? 'picked' : 'failed');
      const reveals = state.revealed as { options: { selection: { start: { line: number } } } }[];
      assert.deepEqual(reveals.map(r => r.options.selection.start.line), valid ? [5] : []);
    }
  } finally { syntax.dispose(); index.close(); }
});

test('same basename and row from distinct SDK directories remain separate, visibly identifiable selections', async () => {
  const { gotoDefinitionForQuery } = await fuzzyPromise;
  const targets = ['/sdk/v1/common.h', '/sdk/v2/common.h'];
  const state = resetState({ pickIndex: 1,
    symbols: { DoWork: targets.map(target => ({
      name: 'DoWork', kind: 11, location: { uri: uriOf(target), range: { start: { line: 0, character: 5 } } },
    })) },
    openDocument: uri => fakeDocument((uri as StubUri).fsPath, 'void DoWork();'),
  });
  assert.equal(await gotoDefinitionForQuery('DoWork', quietFuzzyDeps), 'picked');
  const items = state.quickPicks[0] as { description: string; candidate: { id: string } }[];
  assert.equal(items.length, 2);
  assert.ok(items[0]?.description.includes('/v1/common.h:1') && items[1]?.description.includes('/v2/common.h:1'));
  assert.ok(items.every(item => !item.candidate.id.includes('/sdk')), 'opaque model IDs must not expose absolute paths');
  assert.deepEqual((state.revealed as { document: { uri: StubUri } }[]).map(r => r.document.uri.fsPath), [targets[1]]);
});

test('superseded typed query cannot show a late picker, emit notices or reopen the old target', async () => {
  const { gotoDefinitionForQuery } = await fuzzyPromise;
  const oldDoc = fakeDocument('/ws/old.cpp', cppSource(['OldThing']));
  const newDoc = fakeDocument('/ws/new.cpp', cppSource(['NewThing']));
  let resume!: (rows: StubSymbol[]) => void;
  const state = resetState({ symbolWait: new Promise(r => { resume = r; }), pickIndex: 0,
    openDocument: uri => (uri as StubUri).fsPath.endsWith('old.cpp') ? oldDoc : newDoc });
  const oldSignal = new AbortController(), notices: string[] = [];
  const deps = { ...quietFuzzyDeps, notify: (s: string) => notices.push(s) };
  const old = gotoDefinitionForQuery('OldThing', deps, { document: oldDoc as never, signal: oldSignal.signal });
  assert.deepEqual(state.executeCalls[0]?.args, ['OldThing']);
  oldSignal.abort();
  state.symbolWait = undefined;
  assert.equal(await gotoDefinitionForQuery('NewThing', deps, { document: newDoc as never }), 'picked');
  resume([]);
  assert.equal(await old, 'cancelled');
  assert.equal(state.quickPicks.length, 1);
  assert.deepEqual((state.revealed as { document: { uri: StubUri } }[]).map(r => r.document.uri.fsPath), ['/ws/new.cpp']);
  assert.deepEqual(notices, []);
});

test('supersession cancels an already visible native picker before accepting its target', async () => {
  const { gotoDefinitionForQuery } = await fuzzyPromise;
  const controller = new AbortController();
  const doc = fakeDocument('/ws/old.cpp', cppSource(['OldThing']));
  const state = resetState({ pickIndex: 0, openDocument: () => doc,
    onQuickPick: token => { assert.equal(token.isCancellationRequested, false); controller.abort(); assert.equal(token.isCancellationRequested, true); } });
  assert.equal(await gotoDefinitionForQuery('OldThing', quietFuzzyDeps, { document: doc as never, signal: controller.signal }), 'cancelled');
  assert.equal(state.quickPicks.length, 1);
  assert.equal(state.revealed.length, 0);
});
