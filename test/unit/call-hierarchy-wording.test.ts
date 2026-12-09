/**
 * 调用关系（L3）「为什么是空的」三种提示语的守卫。
 *
 * 为什么单独测这三句话：它们此前把两种完全不同的处境说成一句模糊的话——
 * 「当前符号没有可用的 C++ 调用层级。请启用 clangd 扩展」/「clangd 未能解析当前符号」。
 * 前者在扩展装了、只是没有编译数据库时也在教用户去「启用扩展」（已经启用了）；
 * 后者又把「没编译库」说成「解析失败」，让人去等索引。用户照着错的提示改，问题永远不消失。
 *
 * 现在的口径只按**已查证的事实**分三种：
 * 1. clangd 未激活 → 明确说要装扩展；
 * 2. 扩展在、工作区没有编译数据库 → 直说 `compile_commands.json` 缺失并给生成办法；
 * 3. 两者都在却仍空 → 只说「索引没就绪 / 该符号不可解析」，不再提配置。
 *
 * 被测函数是 `findCallRelationshipsAt` 的最早退出分支：它只依赖
 * `workspace.getWorkspaceFolder`、`workspace.fs`、`commands.executeCommand` 与
 * `extensions.getExtension`，用一个最小 vscode 桩就能在纯 Node 下驱动到。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { initSyntax } from '../../src/core/parse/treesitter.ts';

const VSCODE_STUB = `
const st = () => globalThis.__HOVER_CH_STUB__;

export const commands = {
  executeCommand: (...args) => st().executeCommand(...args),
};

export const SymbolKind = { Function: 11, Method: 5, Constructor: 8 };
export const workspace = {
  isTrusted: true,
  openTextDocument: (...args) => st().openTextDocument(...args),
  fs: {
    stat: (...args) => st().stat(...args),
    readFile: (...args) => st().readFile(...args),
  },
  getWorkspaceFolder: (...args) => st().getWorkspaceFolder(...args),
};

export const extensions = {
  getExtension: (...args) => st().getExtension(...args),
};

export const Uri = {
  file: (p) => {
    const uri = { scheme: 'file', fsPath: p, path: p, toString: () => 'file://' + p };
    uri.with = (patch) => {
      const next = { ...uri, ...patch };
      next.toString = () => 'file://' + next.path;
      return next;
    };
    return uri;
  },
  joinPath: (base, ...parts) => {
    const fsPath = [base.fsPath, ...parts].join('/');
    const uri = { scheme: 'file', fsPath, path: fsPath, toString: () => 'file://' + fsPath };
    uri.with = (patch) => {
      const next = { ...uri, ...patch };
      next.toString = () => 'file://' + next.path;
      return next;
    };
    return uri;
  },
};

export class Position {
  constructor(line, character) { this.line = line; this.character = character; }
  isAfter(o) {
    return this.line > o.line || (this.line === o.line && this.character > o.character);
  }
}

export class Range {
  constructor(start, end, l, c) { this.start = typeof start === "number" ? new Position(start,end) : start; this.end = typeof l === "number" ? new Position(l,c) : end; }
  contains(p) {
    if(p.start) return this.contains(p.start) && this.contains(p.end);
    const afterStart = p.line > this.start.line
      || (p.line === this.start.line && p.character >= this.start.character);
    const beforeEnd = p.line < this.end.line
      || (p.line === this.end.line && p.character <= this.end.character);
    return afterStart && beforeEnd;
  }
  isEqual(o) {
    return o != null && o.start.line === this.start.line && o.start.character === this.start.character
      && o.end.line === this.end.line && o.end.character === this.end.character;
  }
}

export default { commands, workspace, extensions, Uri, Position, Range };
`;

const VSCODE_STUB_URL = 'data:text/javascript,' + encodeURIComponent(VSCODE_STUB);
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: ${JSON.stringify(VSCODE_STUB_URL)}, shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`),
);

// 本仓库按 CommonJS 做类型检查，顶层不能 await import；钩子已同步注册。
const hierarchyPromise = import('../../src/vscode/call-hierarchy.ts');

const ROOT = '/ws';

function uriOf(fsPath: string) {
  const uri: { scheme: string; fsPath: string; path: string; toString(): string; with(patch: { path: string }): unknown } = {
    scheme: 'file',
    fsPath,
    path: fsPath,
    toString: () => 'file://' + fsPath,
    // `buildProjectOf` 会从文件目录一路 `with({ path })` 往上走；桩只需保持 shape。
    with(patch: { path: string }) {
      const next = { ...uri, ...patch };
      next.fsPath = next.path;
      return next;
    },
  };
  return uri;
}

interface Stub {
  executeCommand: (command: string, ...args: unknown[]) => unknown;
  stat: (uri: unknown) => Promise<unknown>;
  readFile: (uri: unknown) => Promise<unknown>;
  getWorkspaceFolder: (uri: unknown) => unknown;
  getExtension: (id: string) => unknown;
  openTextDocument: (uri: unknown) => unknown;
}

function installStub(overrides: Partial<Stub>): void {
  const defaults: Stub = {
    // 默认：clangd 在、prepareCallHierarchy 返回空、编译库存在。
    executeCommand: async () => [], openTextDocument: () => undefined,
    stat: async () => ({ type: 1 }),
    // 没有 CMakeLists（按「不是 CMake 工程」处理，buildProjectOf 回落到工作区根）。
    readFile: async () => Promise.reject(new Error('ENOENT')),
    getWorkspaceFolder: () => ({ uri: uriOf(ROOT), name: 'ws', index: 0 }),
    getExtension: () => ({ id: 'llvm-vs-code-extensions.vscode-clangd', isActive: true }),
  };
  (globalThis as Record<string, unknown>)['__HOVER_CH_STUB__'] = { ...defaults, ...overrides };
}

/** 驱动到「准备调用层级返回空」的最早退出分支，取回提示语。 */
async function messageOf(): Promise<string> {
  const { findCallRelationshipsAt } = await hierarchyPromise;
  const result = await findCallRelationshipsAt(
    uriOf(`${ROOT}/src/foo.cpp`) as never,
    { line: 1, character: 3 } as never,
    async () => null,
    new AbortController().signal,
  );
  const state = result.incoming;
  assert.equal(state.kind, 'message');
  return state.kind === 'message' ? state.message : '';
}

test('clangd 未激活：明说要装扩展，并把受影响的能力点名', async () => {
  installStub({ getExtension: () => undefined });
  const message = await messageOf();
  assert.match(message, /clangd 扩展/);
  assert.match(message, /llvm-vs-code-extensions\.vscode-clangd/);
  assert.match(message, /定义位置/);
});

test('clangd 在、但没有 compile_commands.json：直说缺它并给生成办法', async () => {
  installStub({ stat: async () => Promise.reject(new Error('ENOENT')) });
  const message = await messageOf();
  assert.match(message, /compile_commands\.json/);
  assert.match(message, /CMAKE_EXPORT_COMPILE_COMMANDS=ON/);
  // 不能反过来让人去「装扩展」——扩展已经在了。
  assert.doesNotMatch(message, /安装 clangd 扩展/);
});

test('clangd 与编译库都在、仍解析不到：只说索引未就绪，不再给配置建议', async () => {
  installStub({});
  const message = await messageOf();
  assert.match(message, /clangd 未能解析当前符号/);
  assert.doesNotMatch(message, /compile_commands\.json/);
  assert.doesNotMatch(message, /安装 clangd 扩展/);
});

/** Test exact ranges against real C++ tree-sitter, not mocked token names. */
async function sourceDocument(source: string, path = '/ws/src/input.cpp') {
  const vs = await import('vscode');
  const lines = source.split('\n');
  const offsetAt = (p: import('vscode').Position) => lines.slice(0, p.line).reduce((n, s) => n + s.length + 1, 0) + p.character;
  const positionAt = (offset: number) => {
    const parts = source.slice(0, offset).split('\n');
    return new vs.Position(parts.length - 1, parts.at(-1)!.length);
  };
  return {
    uri: uriOf(path), version: 1, offsetAt, positionAt,
    lineAt: (n: number) => ({ text: lines[n] }),
    getText: (r?: import('vscode').Range) => r ? source.slice(offsetAt(r.start), offsetAt(r.end)) : source,
    validateRange: (r: import('vscode').Range) => r,
  } as unknown as import('vscode').TextDocument;
}

test('选区相关定义：无语言服务时，从真实 C++ 调用表达式找到同文件定义，不把注释/字符串或调用点当作定义', async () => {
  const { Range } = await import('vscode');
  const { selectionNavigationTargets } = await hierarchyPromise;
  const syntax = await initSyntax(process.cwd());
  const doc = await sourceDocument('void first() {}\nvoid second() {}\nvoid fake() {}\nvoid caller() {\n  /* fake(); */ first(); second();\n}');
  installStub({});
  try {
    const targets = await selectionNavigationTargets(doc, new Range(4, 0, 5, 0), async () => syntax, new AbortController().signal);
    assert.deepEqual(targets.map((t) => [t.name, t.source, t.range.start.line, t.range.start.character]),
      [['first', 'local', 0, 5], ['second', 'local', 1, 5]]);
    assert.ok(targets.every((t) => t.document === doc && t.version === doc.version));
  } finally { syntax.dispose(); }
});

test('选区相关定义：限定名查成员坐标，provider 给出的精确符号范围优先，不采用同名文件的过期坐标', async () => {
  const { Range } = await import('vscode');
  const { selectionNavigationTargets } = await hierarchyPromise;
  const doc = await sourceDocument('void f() { Type::run(); }');
  const good = await sourceDocument('void run() {}', '/ws/alpha/worker.cpp');
  const stale = await sourceDocument('void runOnce() { run(); }', '/ws/beta/worker.cpp');
  let query: unknown;
  installStub({
    executeCommand: async (_cmd, _uri, position) => { query = position; return [
      { uri: good.uri, range: new Range(0, 5, 0, 8) },
      { uri: stale.uri, range: new Range(0, 5, 0, 8) },
    ]; },
    openTextDocument: (uri) => uri === good.uri ? good : stale,
  });
  const results = await selectionNavigationTargets(doc, new Range(0, 11, 0, 20), async () => null, new AbortController().signal);
  assert.deepEqual({ ...(query as object) }, { line: 0, character: 17 });
  assert.deepEqual(results.map((t) => [t.name, t.document.uri.fsPath, t.source, t.range.start.character]),
    [['run', '/ws/alpha/worker.cpp', 'provider', 5]]);
});

test('按行选择完整函数且包含下一行行首时，仍能查询所属函数的调用关系', async () => {
  const { Range } = await import('vscode');
  const { selectionFunctionPosition } = await hierarchyPromise;
  const doc = await sourceDocument('void first() {\n}\nvoid second() {}');
  installStub({ executeCommand: () => [
    { kind: 11, range: new Range(0, 0, 1, 1), selectionRange: new Range(0, 5, 0, 10), children: [] },
    { kind: 11, range: new Range(2, 0, 2, 16), selectionRange: new Range(2, 5, 2, 11), children: [] },
  ] });
  assert.deepEqual({ ...await selectionFunctionPosition(doc, new Range(0, 0, 2, 0)) }, { line: 0, character: 5 });
  assert.equal(await selectionFunctionPosition(doc, new Range(0, 0, 2, 15)), undefined);
});

test('相关定义：慢解析器不阻塞取消，旧结果不能落入新选区', async () => {
  const { Range } = await import('vscode');
  const { selectionNavigationTargets } = await hierarchyPromise;
  const doc = await sourceDocument('void f() { run(); }');
  const controller = new AbortController();
  installStub({});
  const task = selectionNavigationTargets(doc, new Range(0, 11, 0, 14), () => new Promise(() => {}), controller.signal);
  controller.abort();
  await assert.rejects(task, { name: 'AbortError' });
});

for (const mode of ['masked-empty', 'not-implemented'] as const) {
  test(`出调用 ${mode}：从声明解析实际函数体，验证直接调用的两端，不吞来电或错用头文件行号`, async () => {
    const vs = await import('vscode');
    const { findCallRelationshipsAt, revealCallLocation } = await hierarchyPromise;
    const syntax = await initSyntax(process.cwd());
    const header = await sourceDocument('void work();', '/ws/include/mod.h');
    const impl = await sourceDocument('void work() {\n  call(); /* ghost(); */ (void)sizeof(unevaluated());\n  auto f = [] { hidden(); };\n  call();\n}', '/ws/src/mod.cpp');
    const def = await sourceDocument('void call() {}\nvoid hidden() {}', '/ws/src/defs.cpp');
    let looked = 0;
    const r = (line: number, col: number, length: number) => new vs.Range(line, col, line, col + length);
    const target = { name: 'work', uri: header.uri, selectionRange: r(0, 5, 4), range: r(0, 0, 12) };
    installStub({
      openTextDocument: (u) => [header, impl, def].find((doc) => doc.uri === u),
      executeCommand: (_command, uri, arg) => {
        if (_command === 'vscode.prepareCallHierarchy') return [target];
        if (_command === 'vscode.provideIncomingCalls') return [{ from: { name: 'main', uri: impl.uri }, fromRanges: [r(0, 5, 4)] }];
        if (_command === 'vscode.provideOutgoingCalls') {
          if (mode === 'not-implemented') throw Object.assign(new Error('method not found'), { code: -32601 });
          return [];
        }
        assert.equal(_command, 'vscode.executeDefinitionProvider');
        if (uri === header.uri) return [{ uri: impl.uri, range: r(0, 5, 4) }];
        assert.equal(uri, impl.uri);
        const p = arg as import('vscode').Position;
        assert.ok([1, 3].includes(p.line), '不能把注释/lambda 算作直接调用');
        assert.equal(p.character, 2);
        looked++;
        return [{ targetUri: def.uri, targetRange: r(0, 0, 14), targetSelectionRange: r(0, 5, 4) }];
      },
    });
    try {
      const calls = await findCallRelationshipsAt(impl.uri, new vs.Position(0, 5), async () => syntax, new AbortController().signal);
      assert.equal(calls.incoming.kind, 'ready');
      assert.equal(looked, 2);
      assert.equal(calls.outgoing.kind, 'ready');
      const group = calls.outgoing.kind === 'ready' ? calls.outgoing.groups[0] : undefined;
      assert.equal(group?.name, 'call');
      assert.deepEqual(group?.sites.map((s) => [s.label, s.column]), [['src/mod.cpp:2', 3], ['src/mod.cpp:4', 3]]);
      const dest = calls.locations.get(group!.definitionId!)!;
      assert.equal(dest.uri, impl.uri);
      assert.equal(dest.definition?.target.uri, def.uri);
      assert.deepEqual(dest.definition?.target.selectionRange, r(0, 5, 4));
      const incomingId = calls.incoming.kind === 'ready' ? calls.incoming.groups[0]!.sites[0]!.id : '';
      const incomingTarget = calls.locations.get(incomingId)!;
      assert.equal(incomingTarget.snapshot?.document, impl);
      (impl as unknown as { version: number }).version++;
      await assert.rejects(revealCallLocation(incomingTarget, async () => syntax, new AbortController().signal), /刷新/);
      // A stale but still in-bounds column is not a valid navigation location.
      (def as unknown as { version: number }).version++;
      await assert.rejects(revealCallLocation(dest, async () => syntax, new AbortController().signal), /刷新/);
    } finally { syntax.dispose(); }
  });
}

test('出调用无法确认、越界工程、同名重载或递归调用点冒充实现：不猜，不声称没有调用', async () => {
  const vs = await import('vscode');
  const { findCallRelationshipsAt } = await hierarchyPromise;
  const syntax = await initSyntax(process.cwd());
  const source = 'void f() { overloaded(); outside(); wrong(); }';
  const caller = await sourceDocument(source, '/ws/module/main.cpp');
  const targets = await sourceDocument('void overloaded() {}\nvoid overloaded(float);\nvoid wrong() { wrong(); }', '/ws/module/lib.cpp');
  const elsewhere = await sourceDocument('void outside() {}', '/ws/other/lib.cpp');
  const r = (line: number, col: number) => new vs.Range(line, col, line, col + 1);
  const visited: unknown[] = [];
  installStub({
    readFile: async (raw) => {
      const { fsPath } = raw as { fsPath: string };
      if (fsPath === '/ws/module/CMakeLists.txt') return Buffer.from('project(module)');
      throw new Error('ENOENT');
    },
    openTextDocument: (uri) => { visited.push(uri); return [caller, targets, elsewhere].find((doc) => doc.uri === uri); },
    executeCommand: (cmd, _uri, pos) => {
      if (cmd === 'vscode.prepareCallHierarchy') return [{ name: 'f', uri: caller.uri, selectionRange: r(0, 5) }];
      if (cmd !== 'vscode.executeDefinitionProvider') return [];
      switch ((pos as import('vscode').Position).character) {
        case source.indexOf('overloaded'): return [{ uri: targets.uri, range: r(0, 5) }, { uri: targets.uri, range: r(1, 5) }];
        case source.indexOf('outside'): return [{ uri: elsewhere.uri, range: r(0, 5) }];
        case source.indexOf('wrong'): return [{ uri: targets.uri, range: r(2, 15) }]; // an actual recursive use, not its definition
      }
      return [];
    },
  });
  try {
    const result = await findCallRelationshipsAt(caller.uri, new vs.Position(0, 5), async () => syntax, new AbortController().signal);
    assert.equal(result.outgoing.kind, 'message');
    assert.match(result.outgoing.kind === 'message' ? result.outgoing.message : '', /未能确认/);
    assert.equal(result.locations.size, 0);
    assert.ok(!visited.includes(elsewhere.uri));
  } finally { syntax.dispose(); }
});

test('AST 补查最多验证 12 个调用点，单点失败不掩盖其余已确认结果', async () => {
  const vs = await import('vscode');
  const { findCallRelationshipsAt } = await hierarchyPromise;
  const syntax = await initSyntax(process.cwd());
  const caller = await sourceDocument('void f() { ' + 't(); '.repeat(20) + '}\nvoid t() {}');
  let lookups = 0;
  installStub({
    openTextDocument: () => caller,
    executeCommand: (cmd) => {
      if (cmd === 'vscode.prepareCallHierarchy') return [{ name: 'f', uri: caller.uri, selectionRange: new vs.Range(0, 5, 0, 6) }];
      if (cmd !== 'vscode.executeDefinitionProvider') return [];
      lookups++;
      if (lookups === 3) throw new Error('index not ready');
      return [{ uri: caller.uri, range: new vs.Range(1, 5, 1, 6) }];
    },
  });
  try {
    const result = await findCallRelationshipsAt(caller.uri, new vs.Position(0, 5), async () => syntax, new AbortController().signal);
    assert.equal(lookups, 12);
    assert.equal(result.outgoing.kind === 'ready' && result.outgoing.groups[0]?.sites.length, 11);
  } finally { syntax.dispose(); }
});

test('出调用补查过程中编辑调用方：丢弃旧的行列与语义回复，来电仍可单独返回', async () => {
  const vs = await import('vscode');
  const { findCallRelationshipsAt } = await hierarchyPromise;
  const syntax = await initSyntax(process.cwd());
  const caller = await sourceDocument('void f() { t(); }\nvoid t() {}');
  let checked = 0;
  installStub({
    openTextDocument: () => caller,
    executeCommand: (cmd) => {
      if (cmd === 'vscode.prepareCallHierarchy') return [{ name: 'f', uri: caller.uri, selectionRange: new vs.Range(0, 5, 0, 6) }];
      if (cmd === 'vscode.provideIncomingCalls') return [{ from: { name: 'main', uri: caller.uri }, fromRanges: [new vs.Range(0, 5, 0, 6)] }];
      if (cmd !== 'vscode.executeDefinitionProvider') return [];
      checked++;
      (caller as unknown as { version: number }).version++;
      return [{ uri: caller.uri, range: new vs.Range(1, 5, 1, 6) }];
    },
  });
  try {
    const result = await findCallRelationshipsAt(caller.uri, new vs.Position(0, 5), async () => syntax, new AbortController().signal);
    assert.equal(checked, 1);
    assert.equal(result.incoming.kind, 'ready');
    assert.equal(result.outgoing.kind, 'message');
    assert.equal([...result.locations.values()].filter((loc) => loc.definition).length, 0);
  } finally { syntax.dispose(); }
});


test('传出点击：语言服务不再解析时，不退回旧坐标的另一个同名函数体', async () => {
  const vs = await import('vscode'), {revealCallLocation} = await hierarchyPromise;
  const syntax = await initSyntax(process.cwd());
  const caller = await sourceDocument('void f() { draw(1); }', '/ws/src/caller.cpp');
  const wrong = await sourceDocument('void draw(double d) {}', '/ws/src/overload.cpp');
  const attempted: unknown[] = [];
  installStub({openTextDocument:u=>{attempted.push(u); return wrong;}, executeCommand:()=>[]});
  try {
    await assert.rejects(revealCallLocation({uri:caller.uri,range:new vs.Range(0,11,0,15),definition:{
      scope:uriOf('/ws') as unknown as import('vscode').Uri,
      target:{uri:wrong.uri,name:'draw',selectionRange:new vs.Range(0,5,0,9)},
    }},async()=>syntax,new AbortController().signal),/没有找到/);
    assert.equal(attempted.length,0);
  } finally { syntax.dispose(); }
});
