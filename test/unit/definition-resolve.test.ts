/**
 * `src/vscode/definition.ts` 的行为单测：定义查询的三道校验、超时、静默降级，
 * 以及文档符号纠正的范围与名字。
 *
 * 为什么要有这个文件：这两个函数是「clangd 可以拖慢甚至搞坏悬停」的唯一入口。
 * 它们没有 UI，出错的形态是「悬停偶尔慢 150ms」或「定义位置指向无关代码」——
 * 后者读者根本看不出来是错的。所以每条失败路径都必须被钉死：
 * - 超时 / 异常 / 取消 → `null`，绝不抛；
 * - 非 `file` scheme、工作区外、目标行不含符号名、多处定义 → `null`；
 * - 正常命中 → 相对路径 + 1-based 行号 + trim 且 ≤120 字符的源码行；
 * - `probeDefinition` 的三态：`'ok'` / `'timeout'`（有编译库但没查到）/
 *   `'unavailable'`（没装扩展或没有编译库）。
 *
 * 为什么能纯 Node 跑：`definition.ts` 只在运行时碰 vscode 的
 * `commands.executeCommand`、`workspace.fs.stat`、`workspace.getWorkspaceFolder`、
 * `workspace.openTextDocument`、`extensions.getExtension` 与 `Uri.joinPath`。
 * 这里用 `module.register()` 把 `'vscode'` 解析成一个最小桩（手法与
 * `panel-controller.test.ts` 相同），行为由每个用例通过 `globalThis` 上的
 * `__HOVER_DEF_STUB__` 注入。
 *
 * 被测代码按 CommonJS 类型检查（顶层不能 await import），所以模块顶层只**发起**
 * dynamic import，具体用例内再 await。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import { definitionMarkdown } from '../../src/core/render.ts';

/** 桩模块源码：所有行为转交给 `globalThis.__HOVER_DEF_STUB__`。 */
const VSCODE_STUB = `
const st = () => globalThis.__HOVER_DEF_STUB__;

export const commands = {
  executeCommand: (...args) => st().executeCommand(...args),
};

export const workspace = {
  fs: { stat: (...args) => st().stat(...args) },
  getWorkspaceFolder: (...args) => st().getWorkspaceFolder(...args),
  openTextDocument: (...args) => st().openTextDocument(...args),
};

export const extensions = {
  getExtension: (...args) => st().getExtension(...args),
};

export const Uri = {
  file: (p) => ({ scheme: 'file', fsPath: p, path: p, toString: () => 'file://' + p }),
  joinPath: (base, ...parts) => {
    const fsPath = [base.fsPath, ...parts].join('/');
    return { scheme: 'file', fsPath, path: fsPath, toString: () => 'file://' + fsPath };
  },
};

export class Position {
  constructor(line, character) { this.line = line; this.character = character; }
}

export class Range {
  constructor(start, end) { this.start = start; this.end = end; }
  contains(p) {
    const afterStart = p.line > this.start.line
      || (p.line === this.start.line && p.character >= this.start.character);
    const beforeEnd = p.line < this.end.line
      || (p.line === this.end.line && p.character <= this.end.character);
    return afterStart && beforeEnd;
  }
  isEqual(o) {
    return o !== null && o !== undefined
      && o.start.line === this.start.line && o.start.character === this.start.character
      && o.end.line === this.end.line && o.end.character === this.end.character;
  }
}

export default { commands, workspace, extensions, Uri, Position, Range };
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

const definitionPromise = import('../../src/vscode/definition.ts');

/* ------------------------------------------------------------------ */
/* 桩与假文档                                                          */
/* ------------------------------------------------------------------ */

interface Stub {
  executeCommand: (command: string, ...args: unknown[]) => unknown;
  stat: (uri: unknown) => Promise<unknown>;
  getWorkspaceFolder: (uri: unknown) => unknown;
  openTextDocument: (uri: unknown) => Promise<unknown>;
  getExtension: (id: string) => unknown;
}

/** 工作区根（与假文档的绝对路径前缀一致）。 */
const ROOT = '/ws';

function uriOf(fsPath: string, scheme = 'file'): { scheme: string; fsPath: string; path: string; toString(): string } {
  return { scheme, fsPath, path: fsPath, toString: () => `${scheme}://${fsPath}` };
}

/** 造一个 range；`contains` 用真实的行列语义（`description.ts` 的符号树依赖它）。 */
function rangeOf(
  startLine: number, startCharacter: number, endLine: number, endCharacter: number,
): { start: { line: number; character: number }; end: { line: number; character: number }; contains(p: { line: number; character: number }): boolean; isEqual(o: unknown): boolean } {
  const start = { line: startLine, character: startCharacter };
  const end = { line: endLine, character: endCharacter };
  return {
    start,
    end,
    contains(p) {
      const afterStart = p.line > start.line || (p.line === start.line && p.character >= start.character);
      const beforeEnd = p.line < end.line || (p.line === end.line && p.character <= end.character);
      return afterStart && beforeEnd;
    },
    isEqual(o) {
      const other = o as { start: { line: number; character: number }; end: { line: number; character: number } };
      return other.start.line === start.line && other.start.character === start.character
        && other.end.line === end.line && other.end.character === end.character;
    },
  };
}

/** 从 `lines` 里按 range 取文本（与 vscode 的 `document.getText(range)` 同语义）。 */
function textInRange(lines: readonly string[], range: { start: { line: number; character: number }; end: { line: number; character: number } }): string {
  if (range.start.line === range.end.line) {
    return (lines[range.start.line] ?? '').slice(range.start.character, range.end.character);
  }
  const parts: string[] = [(lines[range.start.line] ?? '').slice(range.start.character)];
  for (let i = range.start.line + 1; i < range.end.line; i += 1) parts.push(lines[i] ?? '');
  parts.push((lines[range.end.line] ?? '').slice(0, range.end.character));
  return parts.join('\n');
}

/**
 * 假 `TextDocument`。
 *
 * 返回类型标成 `never`：这是**运行时**替身，只实现了被测代码真正会调用的四个成员
 * （`uri` / `version` / `lineCount` / `lineAt` / `getText` / `getWordRangeAtPosition`），
 * 无法也不打算满足完整 `TextDocument` 接口（`fileName`、`languageId` 等几十个成员与
 * 本测试无关）。用 `never` 让调用点免于逐处强转，同时明确这是测试替身而非真实文档。
 *
 * `getWordRangeAtPosition` 用与生产相同的正则口径在命中的那一行上找词：这样
 * `resolveDefinition` 的「目标行含符号名」校验与 `resolveHoverSymbolRange` 的
 * 窄范围逻辑走的是真实文本，而不是被桩喂出来的。
 */
function makeDocument(lines: readonly string[], fsPath = `${ROOT}/src/foo.cpp`): never {
  // 双重断言是**故意的**：这个对象只实现了被测代码会用到的那几个成员，形状上永远
  // 不满足完整 `TextDocument`。返回类型标成 `never` 让调用点免于逐处强转。
  return {
    uri: uriOf(fsPath),
    version: 1,
    lineCount: lines.length,
    lineAt(line: number) {
      if (!Number.isInteger(line) || line < 0 || line >= lines.length) throw new Error(`line out of range: ${line}`);
      return { text: lines[line] ?? '' };
    },
    getText(range?: { start: { line: number; character: number }; end: { line: number; character: number } }) {
      return range === undefined ? lines.join('\n') : textInRange(lines, range);
    },
    getWordRangeAtPosition(position: { line: number; character: number }, pattern?: RegExp) {
      const line = lines[position.line] ?? '';
      const source = pattern ?? /[\w:~]+/;
      const flags = source.flags.includes('g') ? source.flags : `${source.flags}g`;
      const re = new RegExp(source.source, flags);
      let match: RegExpExecArray | null;
      while ((match = re.exec(line)) !== null) {
        const start = match.index;
        const end = start + match[0].length;
        if (match[0].length === 0) {
          re.lastIndex += 1;
          continue;
        }
        if (position.character >= start && position.character <= end) return rangeOf(position.line, start, position.line, end);
        if (start > position.character) break;
      }
      return undefined;
    },
  } as never;
}

/** 安装桩行为；未覆盖的成员走「一切正常」的默认值。 */
function installStub(overrides: Partial<Stub>): void {
  const defaults: Stub = {
    executeCommand: async () => [],
    // 默认：编译数据库存在（具体用例按需改成 reject）。
    stat: async () => ({ type: 1 }),
    getWorkspaceFolder: () => ({ uri: uriOf(ROOT), name: 'ws', index: 0 }),
    openTextDocument: async () => makeDocument(['']),
    getExtension: () => ({ id: 'llvm-vs-code-extensions.vscode-clangd', isActive: true }),
  };
  (globalThis as Record<string, unknown>)['__HOVER_DEF_STUB__'] = { ...defaults, ...overrides };
}

/** 光标位置（0-based）。运行时替身，理由同 `makeDocument`。 */
function at(line: number, character: number): never {
  return { line, character } as never;
}

/* ------------------------------------------------------------------ */
/* resolveDefinition：正常命中                                          */
/* ------------------------------------------------------------------ */

test('resolveDefinition：唯一且校验通过的定义 → 相对路径 + 1-based 行号 + 目标行原文', async () => {
  const { resolveDefinition } = await definitionPromise;
  const targetLines = ['#pragma once', '', 'class Foo {', ' public:', '  void init();', '};'];
  installStub({
    executeCommand: async () => [{ uri: uriOf(`${ROOT}/include/foo.h`), range: rangeOf(4, 7, 4, 11) }],
    openTextDocument: async () => makeDocument(targetLines, `${ROOT}/include/foo.h`),
  });

  const document = makeDocument(['void Foo::init() {', '}']);
  // 光标停在 `init` 上（限定名 `Foo::init` 的第 7 列）。
  const result = await resolveDefinition(document, at(0, 7));

  assert.deepEqual(result, { path: 'include/foo.h', line: 5, snippet: 'void init();' });
});

test('resolveDefinition：目标就是当前文档时不重开文档，行号按 1-based 返回', async () => {
  const { resolveDefinition } = await definitionPromise;
  let opened = 0;
  const lines = ['void init() {', '}'];
  const document = makeDocument(lines);
  installStub({
    executeCommand: async () => [{ uri: uriOf(`${ROOT}/src/foo.cpp`), range: rangeOf(0, 5, 0, 9) }],
    openTextDocument: async () => {
      opened += 1;
      return document;
    },
  });

  const result = await resolveDefinition(document, at(0, 6));
  assert.deepEqual(result, { path: 'src/foo.cpp', line: 1, snippet: 'void init() {' });
  assert.equal(opened, 0, '目标文件就是当前文档时不应再 openTextDocument');
});

test('resolveDefinition：目标行超过 120 字符时截断并补省略号', async () => {
  const { resolveDefinition } = await definitionPromise;
  const longLine = `  void init(); // ${'x'.repeat(200)}`;
  installStub({
    executeCommand: async () => [{ uri: uriOf(`${ROOT}/include/foo.h`), range: rangeOf(0, 7, 0, 11) }],
    openTextDocument: async () => makeDocument([longLine], `${ROOT}/include/foo.h`),
  });

  const result = await resolveDefinition(makeDocument(['void Foo::init();']), at(0, 7));
  assert.ok(result !== null);
  assert.equal(result.snippet.length, 120);
  assert.ok(result.snippet.endsWith('…'), '截断后应以省略号结尾');
});

/* ------------------------------------------------------------------ */
/* resolveDefinition：失败路径一律 null，永不抛                          */
/* ------------------------------------------------------------------ */

test('resolveDefinition：超时（默认 150ms 上限）→ null，且不会等到命令返回', async () => {
  const { resolveDefinition } = await definitionPromise;
  installStub({
    // 永不结算：模拟 clangd 索引未就绪时命令挂住。
    executeCommand: () => new Promise(() => {}),
  });

  const start = Date.now();
  const result = await resolveDefinition(makeDocument(['void init();']), at(0, 5), undefined, 20);
  const elapsed = Date.now() - start;

  assert.equal(result, null);
  assert.ok(elapsed < 1000, `超时应当很快返回，实际 ${elapsed}ms`);
});

test('resolveDefinition：命令抛异常 → null（悬停不能因此消失）', async () => {
  const { resolveDefinition } = await definitionPromise;
  installStub({
    executeCommand: () => {
      throw new Error('provider exploded');
    },
  });

  assert.equal(await resolveDefinition(makeDocument(['void init();']), at(0, 5)), null);
});

test('resolveDefinition：命令返回 rejected promise → null', async () => {
  const { resolveDefinition } = await definitionPromise;
  installStub({ executeCommand: async () => Promise.reject(new Error('boom')) });

  assert.equal(await resolveDefinition(makeDocument(['void init();']), at(0, 5)), null);
});

test('resolveDefinition：取消信号已触发 → null，且不发起查询', async () => {
  const { resolveDefinition } = await definitionPromise;
  let calls = 0;
  installStub({
    executeCommand: async () => {
      calls += 1;
      return [];
    },
  });

  const controller = new AbortController();
  controller.abort();
  assert.equal(await resolveDefinition(makeDocument(['void init();']), at(0, 5), controller.signal), null);
  assert.equal(calls, 0);
});

test('resolveDefinition：非 file scheme（git diff / untitled）→ null', async () => {
  const { resolveDefinition } = await definitionPromise;
  installStub({
    executeCommand: async () => [{ uri: uriOf(`${ROOT}/src/foo.cpp`, 'git'), range: rangeOf(0, 5, 0, 9) }],
  });

  assert.equal(await resolveDefinition(makeDocument(['void init();']), at(0, 5)), null);
});

test('resolveDefinition：定义落在工作区外 → null', async () => {
  const { resolveDefinition } = await definitionPromise;
  installStub({
    executeCommand: async () => [{ uri: uriOf('/elsewhere/include/foo.h'), range: rangeOf(0, 7, 0, 11) }],
    getWorkspaceFolder: () => undefined,
  });

  assert.equal(await resolveDefinition(makeDocument(['void Foo::init();']), at(0, 7)), null);
});

test('resolveDefinition：目标行号越界（文档里没有这一行）→ null', async () => {
  const { resolveDefinition } = await definitionPromise;
  installStub({
    executeCommand: async () => [{ uri: uriOf(`${ROOT}/include/foo.h`), range: rangeOf(999, 0, 999, 4) }],
    openTextDocument: async () => makeDocument(['void init();'], `${ROOT}/include/foo.h`),
  });

  assert.equal(await resolveDefinition(makeDocument(['void Foo::init();']), at(0, 7)), null);
});

test('resolveDefinition：目标行不含符号名（clangd 跳偏）→ null', async () => {
  const { resolveDefinition } = await definitionPromise;
  installStub({
    executeCommand: async () => [{ uri: uriOf(`${ROOT}/include/foo.h`), range: rangeOf(0, 0, 0, 4) }],
    openTextDocument: async () => makeDocument(['int unrelated = 0;'], `${ROOT}/include/foo.h`),
  });

  assert.equal(await resolveDefinition(makeDocument(['void Foo::init();']), at(0, 7)), null);
});

test('resolveDefinition：同一符号有多处定义（重载/条件编译）→ null，不猜', async () => {
  const { resolveDefinition } = await definitionPromise;
  installStub({
    executeCommand: async () => [
      { uri: uriOf(`${ROOT}/include/a.h`), range: rangeOf(0, 7, 0, 11) },
      { uri: uriOf(`${ROOT}/include/b.h`), range: rangeOf(0, 7, 0, 11) },
    ],
    openTextDocument: async () => makeDocument(['void init();'], `${ROOT}/include/a.h`),
  });

  assert.equal(await resolveDefinition(makeDocument(['void Foo::init();']), at(0, 7)), null);
});

test('resolveDefinition：LocationLink 形状（targetUri/targetSelectionRange）同样识别', async () => {
  const { resolveDefinition } = await definitionPromise;
  installStub({
    executeCommand: async () => [{
      targetUri: uriOf(`${ROOT}/include/foo.h`),
      targetRange: rangeOf(4, 2, 4, 20),
      targetSelectionRange: rangeOf(4, 7, 4, 11),
    }],
    openTextDocument: async () => makeDocument(['', '', '', '', '  void init();'], `${ROOT}/include/foo.h`),
  });

  assert.deepEqual(
    await resolveDefinition(makeDocument(['void Foo::init();']), at(0, 7)),
    { path: 'include/foo.h', line: 5, snippet: 'void init();' },
  );
});

/* ------------------------------------------------------------------ */
/* probeDefinition：三态                                                */
/* ------------------------------------------------------------------ */

test('probeDefinition：没装 clangd → unavailable，且不发起定义查询', async () => {
  const { probeDefinition } = await definitionPromise;
  let calls = 0;
  installStub({
    getExtension: () => undefined,
    executeCommand: async () => {
      calls += 1;
      return [];
    },
  });

  assert.deepEqual(await probeDefinition(makeDocument(['void init();']), at(0, 5)), {
    definition: null,
    clangd: 'unavailable',
  });
  assert.equal(calls, 0, '没有 clangd 时不应白等一次查询');
});

test('probeDefinition：clangd 在、查到定义 → ok（不依赖编译库探测结果）', async () => {
  const { probeDefinition } = await definitionPromise;
  installStub({
    // 即使编译库探测失败，只要能查到定义就说明语言服务在工作。
    stat: async () => Promise.reject(new Error('ENOENT')),
    executeCommand: async () => [{ uri: uriOf(`${ROOT}/src/foo.cpp`), range: rangeOf(0, 5, 0, 9) }],
  });

  const result = await probeDefinition(makeDocument(['void init();', '}']), at(0, 6));
  assert.equal(result.clangd, 'ok');
  assert.deepEqual(result.definition, { path: 'src/foo.cpp', line: 1, snippet: 'void init();' });
  // 宿主顺手把可点的地址交给渲染层（目标文件自己的 Uri），渲染层在它后面接 `#L<line>`。
  assert.equal(result.uri, 'file:///ws/src/foo.cpp', '成功分支必须带上目标文件的 file: URI');
});

test('probeDefinition：多根工作区里定义落在另一个根 → 用目标文件自己的 Uri，不用当前文档的根拼', async () => {
  const { probeDefinition } = await definitionPromise;
  // 典型的双根布局：当前文档在 `/ws`（A 根），定义在 `/ws2`（B 根）。
  // 两者都「在某个工作区内」，`workspaceRelativePath` 按各自的根算出相对路径。
  const ROOT_B = '/ws2';
  installStub({
    getWorkspaceFolder: (uri: unknown) => {
      const fsPath = (uri as { fsPath: string }).fsPath;
      return fsPath.startsWith(ROOT_B)
        ? { uri: uriOf(ROOT_B), name: 'b', index: 1 }
        : { uri: uriOf(ROOT), name: 'a', index: 0 };
    },
    executeCommand: async () => [{ uri: uriOf(`${ROOT_B}/include/foo.h`), range: rangeOf(0, 7, 0, 11) }],
    openTextDocument: async () => makeDocument(['  void init();'], `${ROOT_B}/include/foo.h`),
  });

  const result = await probeDefinition(makeDocument(['void Foo::init();']), at(0, 7));
  assert.equal(result.clangd, 'ok');
  assert.deepEqual(result.definition, { path: 'include/foo.h', line: 1, snippet: 'void init();' },
    '相对路径是相对目标所属根（B 根）算的');
  assert.equal(
    result.uri, 'file:///ws2/include/foo.h',
    'URI 必须来自目标文件：用当前文档的根（/ws）拼会得到一个不存在的地址，点击后跳转失败',
  );
});

test('probeDefinition：失败分支不带 uri 键（「没有定义」只有一种形状）', async () => {
  const { probeDefinition } = await definitionPromise;
  installStub({ executeCommand: async () => [] });
  const result = await probeDefinition(makeDocument(['void init();']), at(0, 5));
  assert.equal('uri' in result, false, '没有定义时不得写 uri（不是 uri: undefined）');
});

test('probeDefinition：clangd 在、有编译库但查不到 → timeout（索引没就绪）', async () => {
  const { probeDefinition } = await definitionPromise;
  installStub({ executeCommand: async () => [] });

  assert.deepEqual(await probeDefinition(makeDocument(['void init();']), at(0, 5)), {
    definition: null,
    clangd: 'timeout',
  });
});

test('probeDefinition：clangd 在、但没有编译库也查不到 → unavailable（不是慢，是没有可索引的东西）', async () => {
  const { probeDefinition } = await definitionPromise;
  installStub({
    executeCommand: async () => [],
    stat: async () => Promise.reject(new Error('ENOENT')),
  });

  assert.deepEqual(await probeDefinition(makeDocument(['void init();']), at(0, 5)), {
    definition: null,
    clangd: 'unavailable',
  });
});

test('probeDefinition：不在任何工作区内 → unavailable，不发起查询', async () => {
  const { probeDefinition } = await definitionPromise;
  let calls = 0;
  installStub({
    getWorkspaceFolder: () => undefined,
    executeCommand: async () => {
      calls += 1;
      return [];
    },
  });

  assert.equal((await probeDefinition(makeDocument(['void init();']), at(0, 5))).clangd, 'unavailable');
  assert.equal(calls, 0);
});

/* ------------------------------------------------------------------ */
/* resolveHoverSymbolRange                                             */
/* ------------------------------------------------------------------ */

test('resolveHoverSymbolRange：命中包含光标的最内层符号 → 返回其名字与 selectionRange', async () => {
  const { resolveHoverSymbolRange } = await definitionPromise;
  const lines = [
    'class Application {',
    ' public:',
    '  void init();',
    '};',
  ];
  installStub({
    executeCommand: async () => [{
      name: 'Application',
      range: rangeOf(0, 0, 3, 2),
      selectionRange: rangeOf(0, 6, 0, 17),
      children: [{
        name: 'Application::init',
        range: rangeOf(2, 2, 2, 14),
        selectionRange: rangeOf(2, 7, 2, 11),
        children: [],
      }],
    }],
  });

  // 光标停在 `init`（第 2 行第 8 列）。
  const result = await resolveHoverSymbolRange(makeDocument(lines), at(2, 8));
  assert.ok(result !== null);
  assert.equal(result.word, 'init');
  assert.equal((result.wordRange as { start: { line: number; character: number } }).start.line, 2);
  assert.equal((result.wordRange as { start: { line: number; character: number } }).start.character, 7);
});

test('resolveHoverSymbolRange：光标不在任何符号内 → null（回落正则）', async () => {
  const { resolveHoverSymbolRange } = await definitionPromise;
  installStub({
    executeCommand: async () => [{
      name: 'Application',
      range: rangeOf(0, 0, 1, 2),
      selectionRange: rangeOf(0, 6, 0, 17),
      children: [],
    }],
  });

  assert.equal(await resolveHoverSymbolRange(makeDocument(['class Application {', '};', '', 'int x;']), at(3, 4)), null);
});

test('resolveHoverSymbolRange：提供者返回空数组 / 抛异常 / 超时 → null', async () => {
  const { resolveHoverSymbolRange } = await definitionPromise;

  installStub({ executeCommand: async () => [] });
  assert.equal(await resolveHoverSymbolRange(makeDocument(['int x;']), at(0, 4)), null);

  installStub({ executeCommand: async () => Promise.reject(new Error('no provider')) });
  assert.equal(await resolveHoverSymbolRange(makeDocument(['int x;']), at(0, 4)), null);

  installStub({ executeCommand: () => new Promise(() => {}) });
  const start = Date.now();
  assert.equal(await resolveHoverSymbolRange(makeDocument(['int x;']), at(0, 4), 20), null);
  assert.ok(Date.now() - start < 1000);
});

test('resolveHoverSymbolRange：选中范围与符号名对不上 → null（不放错范围进悬停）', async () => {
  const { resolveHoverSymbolRange } = await definitionPromise;
  installStub({
    executeCommand: async () => [{
      name: 'init',
      range: rangeOf(0, 0, 0, 20),
      // 选中范围落在完全无关的文本上。
      selectionRange: rangeOf(0, 0, 0, 5),
      children: [],
    }],
  });

  const document = makeDocument(['abcdefghij init() {}']);
  assert.equal(await resolveHoverSymbolRange(document, at(0, 12)), null);
});

test('resolveHoverSymbolRange：光标在函数体内（调用点）时不返回外层函数 → null，回落正则', async () => {
  const { resolveHoverSymbolRange } = await definitionPromise;
  // 真实形状：符号树里外层函数的 range 覆盖整个函数体，selectionRange 只在声明处的函数名上。
  installStub({
    executeCommand: async () => [{
      name: 'run',
      range: rangeOf(0, 0, 4, 1),
      selectionRange: rangeOf(0, 5, 0, 8), // 第 0 行第 5..8 列是 `run`
      children: [],
    }],
  });
  // 光标在第 2 行的 `Application::init` 上——它落在外层函数的 range 内，但不在其
  // selectionRange 内。若只判 range，这里会把外层函数 `run` 的声明范围交给悬停，
  // 读者悬停 `init` 却高亮到第 0 行的 `run`。
  const document = makeDocument([
    'void run() {',
    '  // ...',
    '  Application::init();',
    '  // ...',
    '}',
  ]);
  assert.equal(await resolveHoverSymbolRange(document, at(2, 17)), null);
});

/* ------------------------------------------------------------------ */
/* 真实 clangd 形状（2026-12-02 在 L2 上实测）                          */
/* ------------------------------------------------------------------ */

/**
 * 下面三条用例的输入形状**逐字**来自真实 clangd（`prebuilts/clang/ohos/.../bin/clangd`
 * + `out/shaolinfist/compile_commands.json`）对 `foundation/graphic/graphic_2d` 的回答：
 *
 * - 返回值是 `Location[]`（不是 `LocationLink[]`），字段是 `{ uri, range }`；
 * - `uri` 是绝对路径的 `file://`，`range.start` 是声明处（0-based）；
 * - 呼应「顺手核对真实 clangd 环境下悬停的定义链接能否点到正确位置」：
 *   `resolveDefinition` 原样给出目标文件与行号，`definitionMarkdown` 把它拼成
 *   `file://…/rs_render_node.h#L85`。
 */
const REAL_ROOT = '/srv/projects/L2/source/foundation/graphic/graphic_2d';
const REAL_HEADER = `${REAL_ROOT}/rosen/modules/render_service_base/include/pipeline/rs_render_node.h`;
const REAL_HEADER_LINE = 'class RSB_EXPORT RSRenderNode : public std::enable_shared_from_this<RSRenderNode> {';

test('真实 clangd 形状：基类名 `RSRenderNode` → 声明所在 rs_render_node.h 第 85 行', async () => {
  const { resolveDefinition } = await definitionPromise;
  // 在 `rs_canvas_render_node.h:35` 的 `class RSCanvasRenderNode : public RSRenderNode {`
  // 上悬停 `RSRenderNode` 时 clangd 的原始回答（字段与行号均为实测值）。
  installStub({
    getWorkspaceFolder: () => ({ uri: uriOf(REAL_ROOT), name: 'source', index: 0 }),
    executeCommand: async () => [{
      uri: uriOf(REAL_HEADER),
      range: rangeOf(84, 17, 84, 29),
    }],
    // 目标文档必须有 85 行，第 85 行（下标 84）才是那条声明——行号取真实值，
    // 若文档长度不够，`lineTextAt` 会判越界并回 null（这正是「指错地方一律不给」）。
    openTextDocument: async () => makeDocument(
      [...Array(84).fill(''), REAL_HEADER_LINE], REAL_HEADER,
    ),
  });

  const document = makeDocument(
    ['class RSCanvasRenderNode : public RSRenderNode {'],
    `${REAL_ROOT}/rosen/modules/render_service_base/include/pipeline/rs_canvas_render_node.h`,
  );
  const result = await resolveDefinition(document, at(0, 35));

  assert.deepEqual(result, {
    path: 'rosen/modules/render_service_base/include/pipeline/rs_render_node.h',
    line: 85,
    snippet: REAL_HEADER_LINE,
  });
});

test('真实 clangd 形状：定义链接指向声明文件与声明行（`#L85`），而不是当前行', async () => {
  // 这条用例把「宿主给的事实」与「渲染出的链接」接在一起：前一条钉住 resolveDefinition
  // 的输出，这一条钉住它在卡片上落成的可点地址。真实失败形态是链接停在悬停所在行
  // （`rs_canvas_render_node.h#L35`），读者以为跳过去了、其实没离开。
  const definition = {
    path: 'rosen/modules/render_service_base/include/pipeline/rs_render_node.h',
    line: 85,
    uri: `file://${REAL_HEADER}`,
  };
  const markdown = definitionMarkdown(definition);

  assert.equal(
    markdown,
    `[定义：rosen/modules/render_service_base/include/pipeline/rs_render_node.h:85](file://${REAL_HEADER}#L85)`,
  );
  assert.ok(!markdown.includes('rs_canvas_render_node.h'), '链接必须离开悬停所在的文件');
});

test('真实 clangd 形状：多份定义（重载）时宁可不给链接，也不猜', async () => {
  // clangd 的 `RSRenderNode` 目前只回一份；但同一接口在别的符号上可能回多份（重载、
  // 条件编译）。既有用例已钉住「两份 → null」，这里补的是**同一文件内的两份**——
  // 早先的 `unique` 键把 uri 与行列一起拼，同文件不同行本来就是两个键，不会误合并；
  // 这条用例是对它的一次显式回归，避免以后有人把键简化成只留 `uri`。
  const { resolveDefinition } = await definitionPromise;
  installStub({
    getWorkspaceFolder: () => ({ uri: uriOf(REAL_ROOT), name: 'source', index: 0 }),
    executeCommand: async () => [
      { uri: uriOf(REAL_HEADER), range: rangeOf(84, 17, 84, 29) },
      { uri: uriOf(REAL_HEADER), range: rangeOf(213, 5, 213, 17) },
    ],
    openTextDocument: async () => makeDocument([...Array(214).fill(''), 'RSRenderNode('], REAL_HEADER),
  });

  assert.equal(
    await resolveDefinition(makeDocument(['class RSCanvasRenderNode : public RSRenderNode {']), at(0, 35)),
    null,
  );
});
