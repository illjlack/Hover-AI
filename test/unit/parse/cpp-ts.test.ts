/**
 * `.ts` / `.ets` 语法家族解析用例（`docs/notes/m1-status.md` 裁定 6）。
 *
 * 背景：`cpp.ts` 原先只认 C++ 的节点名（`function_definition` / `class_specifier` /
 * `namespace_definition` …），而 TypeScript grammar 的节点名完全不同
 * （`function_declaration` / `method_definition` / `class_declaration` / `program` …），
 * 导致 `.ts` / `.ets` 文件里找不到任何符号。本文件验证新加的「语法家族」映射：
 *
 * - `.ts`：类方法、自由函数、嵌套命名空间、接口方法签名、枚举、type alias、变量；
 * - `.ets`：与 `.ts` 同一 grammar（ArkTS 是 TS 超集），用例逐条对齐；
 * - `findSymbolAt` 行号落点：函数体内 / 签名行 / 类体上；
 * - `findSymbolByName`：命中 / 未命中 / 同名多声明按 `startLine` 升序取第一个。
 *
 * 用真实 wasm 解析（`initSyntax`），不 mock——这一层的 bug 恰恰是「节点名不认识」，
 * mock 掉解析就测不出任何东西。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { findSymbolAt, findSymbolByName } from '../../../src/core/parse/cpp.ts';
import type { RawSymbol } from '../../../src/core/parse/cpp.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

const REPO_ROOT = process.cwd();
let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/** 解析一段内联源码（`relPath` 决定语言：`.ts` / `.ets` 都走 typescript grammar）。 */
function parse(source: string, relPath: string) {
  const tree = syntax.parse(source, relPath);
  assert.notEqual(tree, null, `应能解析 ${relPath}`);
  if (tree === null) throw new Error('unreachable');
  return tree;
}

function at(source: string, relPath: string, line: number): RawSymbol | null {
  return findSymbolAt(parse(source, relPath).rootNode, source, line);
}

function byName(source: string, relPath: string, name: string): RawSymbol | null {
  return findSymbolByName(parse(source, relPath).rootNode, source, name);
}

// ---------------------------------------------------------------------------
// 样本：与验收脚本 `/tmp/ets-sample.ts` 同形（类方法 + 自由函数）
// ---------------------------------------------------------------------------

const SAMPLE = `export class Counter {
  private value: number = 0;

  increment(step: number): void {
    this.value += step;
  }

  getCurrent(): number {
    return this.value;
  }
}

export function resetAll(counter: Counter): void {
  counter.increment(-counter.getCurrent());
}
`;

// ---------------------------------------------------------------------------
// 1. .ts：类方法 / 自由函数
// ---------------------------------------------------------------------------

test('.ts：类方法 getCurrent 判 method，scope 含类名 Counter', () => {
  // 第 9 行在 getCurrent 函数体内（样本 1-based）。
  const raw = at(SAMPLE, 'sample.ts', 9);
  assert.notEqual(raw, null);
  assert.equal(raw?.name, 'getCurrent');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.scope, 'Counter');
  assert.equal(raw?.inClassScope, true);
  // 函数体是去掉花括号的内部文本。
  assert.match(raw?.body ?? '', /return this\.value;/);
  assert.equal(raw?.isDefinition, true);
});

test('.ts：签名行（第 8 行）与函数体行（第 9 行）解析到同一符号', () => {
  const sig = at(SAMPLE, 'sample.ts', 8);
  const body = at(SAMPLE, 'sample.ts', 9);
  assert.equal(sig?.name, 'getCurrent');
  assert.equal(body?.name, 'getCurrent');
  assert.equal(sig?.startLine, body?.startLine);
});

test('.ts：自由函数 resetAll 判 function，scope 为 null', () => {
  const raw = at(SAMPLE, 'sample.ts', 14);
  assert.notEqual(raw, null);
  assert.equal(raw?.name, 'resetAll');
  assert.equal(raw?.kindTag, 'function');
  assert.equal(raw?.scope, null);
  assert.equal(raw?.inClassScope, false);
});

test('.ts：签名精确到 body 之前、剥掉花括号', () => {
  const raw = byName(SAMPLE, 'sample.ts', 'getCurrent');
  assert.equal(raw?.signature, 'getCurrent(): number');
  const fn = byName(SAMPLE, 'sample.ts', 'resetAll');
  assert.equal(fn?.signature, 'function resetAll(counter: Counter): void');
});

// ---------------------------------------------------------------------------
// 2. .ets：同一 grammar（ArkTS 是 TS 超集），行为应与 .ts 一致
// ---------------------------------------------------------------------------

test('.ets：与 .ts 解析结果一致（同一 typescript grammar）', () => {
  for (const name of ['getCurrent', 'resetAll', 'increment']) {
    const ts = byName(SAMPLE, 'sample.ts', name);
    const ets = byName(SAMPLE, 'sample.ets', name);
    assert.notEqual(ts, null, `ts 应找到 ${name}`);
    assert.notEqual(ets, null, `ets 应找到 ${name}`);
    assert.equal(ets?.name, ts?.name);
    assert.equal(ets?.kindTag, ts?.kindTag);
    assert.equal(ets?.scope, ts?.scope);
    assert.equal(ets?.startLine, ts?.startLine);
    assert.equal(ets?.endLine, ts?.endLine);
    assert.equal(ets?.signature, ts?.signature);
  }
});

test('.ets：类方法行号落点与 .ts 相同', () => {
  const raw = at(SAMPLE, 'sample.ets', 9);
  assert.equal(raw?.name, 'getCurrent');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.scope, 'Counter');
});

// ---------------------------------------------------------------------------
// 3. 嵌套类 / 命名空间 / 接口方法签名
// ---------------------------------------------------------------------------

const NESTED = `namespace Outer {
  export namespace Inner {
    export function leaf(): void {}
  }
}

class A {
  methodA(): void {
    class B {
      methodB(): void {}
    }
  }
}
`;

test('.ts：namespace 内的自由函数判 function，scope 逐级拼接（含命名空间）', () => {
  // 第 3 行 `export function leaf` 在 namespace Outer::Inner 里。
  const raw = at(NESTED, 'sample.ts', 3);
  assert.notEqual(raw, null);
  assert.equal(raw?.name, 'leaf');
  assert.equal(raw?.kindTag, 'function');
  assert.equal(raw?.scope, 'Outer::Inner');
  assert.equal(raw?.inClassScope, false);
});

test('.ts：嵌套类 B 的方法 methodB 判 method，scope 含外层类 A', () => {
  // 第 9 行在 `class A { methodA() { class B { methodB() {} } } }` 上。
  // methodB 的祖先链是 B → A（嵌套类），scope 应为 `A::B`。
  const raw = byName(NESTED, 'sample.ts', 'methodB');
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.scope, 'A::B');
});

const IFACE = `export interface IFoo {
  bar(x: number): string;
  baz: number;
}
`;

test('.ts：interface 里的方法签名判 method，scope 为接口名', () => {
  const bar = byName(IFACE, 'sample.ts', 'bar');
  assert.notEqual(bar, null);
  assert.equal(bar?.kindTag, 'method');
  assert.equal(bar?.scope, 'IFoo');
  // 无体（纯签名）：isDefinition=false，endLine 收成 startLine。
  assert.equal(bar?.isDefinition, false);
  assert.equal(bar?.endLine, bar?.startLine);
  assert.equal(bar?.body, null);
});

test('.ts：interface 里的字段属性判 field', () => {
  const baz = byName(IFACE, 'sample.ts', 'baz');
  assert.notEqual(baz, null);
  assert.equal(baz?.kindTag, 'field');
  assert.equal(baz?.scope, 'IFoo');
});

// ---------------------------------------------------------------------------
// 4. 抽象方法 / 生成器 / 函数重载签名 / 枚举 / type alias / 变量
// ---------------------------------------------------------------------------

const MISC = `export abstract class Base {
  abstract run(): void;
}

export function* genFunc(): Generator<number> { yield 1; }

export function overloaded(x: number): number;
export function overloaded(x: string): string;
export function overloaded(x: unknown): unknown { return x; }

export enum Color { Red, Green = 2 }

export type Alias = number | string;

const topLevel = 1;
`;

test('.ts：抽象方法 run 判 method 且无体', () => {
  const raw = byName(MISC, 'sample.ts', 'run');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, false);
  assert.equal(raw?.scope, 'Base');
});

test('.ts：生成器函数 genFunc 判 function', () => {
  const raw = byName(MISC, 'sample.ts', 'genFunc');
  assert.equal(raw?.name, 'genFunc');
  assert.equal(raw?.kindTag, 'function');
  assert.equal(raw?.isDefinition, true);
});

test('.ts：函数重载签名与实现同名——findSymbolByName 取 startLine 最小的那个', () => {
  const raw = byName(MISC, 'sample.ts', 'overloaded');
  assert.notEqual(raw, null);
  // 第一条重载签名在实现之前，startLine 最小。
  assert.equal(raw?.kindTag, 'function');
  assert.equal(raw?.isDefinition, false);
});

test('.ts：枚举 Color 判 enum', () => {
  const raw = byName(MISC, 'sample.ts', 'Color');
  assert.equal(raw?.name, 'Color');
  assert.equal(raw?.kindTag, 'enum');
});

test('.ts：枚举的有值成员 Green 判 enumerator', () => {
  const raw = byName(MISC, 'sample.ts', 'Green');
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'enumerator');
});

test('.ts：枚举的无值成员 Red 判 enumerator（裸 property_identifier）', () => {
  // `enum Color { Red, Green = 2 }` 里 Red 无值，节点是裸 `property_identifier`，
  // 只有父节点是 `enum_body` 时才判 enumerator。
  const raw = byName(MISC, 'sample.ts', 'Red');
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'enumerator');
});

test('.ts：type alias 判 typedef', () => {
  const raw = byName(MISC, 'sample.ts', 'Alias');
  assert.equal(raw?.name, 'Alias');
  assert.equal(raw?.kindTag, 'typedef');
});

test('.ts：顶层 const 变量判 constant', () => {
  const raw = byName(MISC, 'sample.ts', 'topLevel');
  assert.equal(raw?.name, 'topLevel');
  assert.equal(raw?.kindTag, 'constant');
  assert.equal(raw?.scope, null);
});

// ---------------------------------------------------------------------------
// 5. 同名多声明按 startLine 升序取第一个
// ---------------------------------------------------------------------------

const DUPS = `export function pick(x: number): number { return x; }

export function pick(x: string): string { return x; }
`;

test('findSymbolByName：同名函数按 startLine 升序取第一个', () => {
  const raw = byName(DUPS, 'sample.ts', 'pick');
  assert.notEqual(raw, null);
  assert.equal(raw?.startLine, 1);
});

// ---------------------------------------------------------------------------
// 6. findSymbolAt / findSymbolByName 未命中
// ---------------------------------------------------------------------------

test('findSymbolByName：不存在返回 null', () => {
  assert.equal(byName(SAMPLE, 'sample.ts', 'doesNotExist'), null);
});

test('findSymbolAt：类体空行（类声明行）落到类本身', () => {
  // 第 1 行 `export class Counter {` → Counter。
  const raw = at(SAMPLE, 'sample.ts', 1);
  assert.equal(raw?.name, 'Counter');
  assert.equal(raw?.kindTag, 'class');
});

test('findSymbolAt：空行 / 行号越界 / 非有限数返回 null 或外层符号，不抛异常', () => {
  // 越界行号：不应崩溃。
  assert.equal(at(SAMPLE, 'sample.ts', 999), null);
  assert.equal(at(SAMPLE, 'sample.ts', 0), null);
  assert.equal(at(SAMPLE, 'sample.ts', Number.NaN), null);
});

// ---------------------------------------------------------------------------
// 7. 局部变量不抢符号（悬停在函数体里的局部声明仍返回所在函数）
// ---------------------------------------------------------------------------

const LOCAL = `export function outer(x: number): void {
  const local = x + 1;
  {
    const nested = local + 1;
  }
}
`;

test('.ts：函数体内的局部变量不成为悬停符号，返回外层函数', () => {
  // 第 2 行 `const local = ...` 是函数体里的局部声明。
  const raw = at(LOCAL, 'sample.ts', 2);
  assert.notEqual(raw, null);
  assert.equal(raw?.name, 'outer');
  assert.equal(raw?.kindTag, 'function');
});

// ---------------------------------------------------------------------------
// 8. 箭头函数不单独成符号：落到外层变量（constant）
// ---------------------------------------------------------------------------

const ARROW = `const arrow = (x: number) => x * 2;
`;

test('.ts：箭头函数不单独成符号，findSymbolByName 用变量名命中', () => {
  assert.equal(byName(ARROW, 'sample.ts', 'arrow')?.kindTag, 'constant');
});

test('.ts：悬停顶层 const 声明行（关键字 token）落到该变量', () => {
  // 第 1 行是 `const arrow = …`，光标落在 `const` 关键字上——名字在子节点
  // `variable_declarator` 上，需要从变量声明容器向下取。
  const raw = at(ARROW, 'sample.ts', 1);
  assert.notEqual(raw, null);
  assert.equal(raw?.name, 'arrow');
  assert.equal(raw?.kindTag, 'constant');
});
