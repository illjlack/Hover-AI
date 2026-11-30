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
  parse(value) { return makeUri(value); },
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
  getWorkspaceFolder() { return host().folder; },
  async findFiles(include, exclude, maxResults) {
    host().findFilesCalls.push({ include, exclude, maxResults });
    if (host().findFilesError) throw host().findFilesError;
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
      return host().symbols[String(args[0])] ?? [];
    }
    return undefined;
  },
};

export const window = {
  activeTextEditor: undefined,
  async showQuickPick() { return undefined; },
  async showInformationMessage() { return undefined; },
  async showTextDocument() { throw new Error('not used'); },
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
  folder: { uri: { fsPath: string } } | undefined;
  files: StubUri[];
  fileContents: Record<string, string>;
  findFilesError: Error | undefined;
  findFilesCalls: { include: string; exclude: string; maxResults: number | undefined }[];
  readFiles: string[];
  executeCalls: { id: string; args: unknown[] }[];
  symbols: Record<string, StubSymbol[]>;
  openDocument: ((uri: unknown) => unknown) | undefined;
}

declare global {
  // eslint-disable-next-line no-var
  var __HOVER_FUZZY_STUB__: StubState | undefined;
}

function resetState(overrides: Partial<StubState> = {}): StubState {
  const state: StubState = {
    folder: { uri: { fsPath: '/ws' } },
    files: [],
    fileContents: {},
    findFilesError: undefined,
    findFilesCalls: [],
    readFiles: [],
    executeCalls: [],
    symbols: {},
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
function fakeDocument(fsPath: string, source: string, selected?: string) {
  const uri: StubUri = { fsPath, path: fsPath, toString: () => `file://${fsPath}` };
  return {
    uri,
    getText(range?: unknown) {
      return range === undefined ? source : (selected ?? '');
    },
    getWordRangeAtPosition() {
      return undefined;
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
  return { fsPath, path: fsPath, toString: () => `file://${fsPath}` };
}

/** 一个含若干函数的 C++ 源文件内容。 */
function cppSource(names: readonly string[]): string {
  return names.map((name, index) => `int ${name}() {\n  return ${index};\n}`).join('\n');
}

test('无工作区：只扫当前文档，不调 findFiles', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const state = resetState({ folder: undefined });
  const document = fakeDocument('/ws/src/current.cpp', cppSource(['ReadConfig', 'Unrelated']), 'ReadConfig');
  const result = await collectCandidates(document as never, fakeSelection(false) as never, 60, new AbortController().signal);
  assert.equal(state.findFilesCalls.length, 0, '没有工作区时不应调用 findFiles');
  assert.deepEqual(result.map((item) => item.name), ['ReadConfig'], '短查询应只保留本地命中的定义');
});

test('长句查询：当前文档的 0 分候选也保留（供模型参考）', async () => {
  const { collectCandidates } = await fuzzyPromise;
  const state = resetState({ folder: undefined });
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
