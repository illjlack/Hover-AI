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

const VSCODE_STUB = `
const st = () => globalThis.__HOVER_CH_STUB__;

export const commands = {
  executeCommand: (...args) => st().executeCommand(...args),
};

export const workspace = {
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
  constructor(start, end) { this.start = start; this.end = end; }
  contains(p) {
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
}

function installStub(overrides: Partial<Stub>): void {
  const defaults: Stub = {
    // 默认：clangd 在、prepareCallHierarchy 返回空、编译库存在。
    executeCommand: async () => [],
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
