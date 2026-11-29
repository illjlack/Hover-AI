/**
 * C++17 嵌套命名空间（`namespace A::B {`）在**取名路径**上的回归。
 *
 * 缺陷：`toRawSymbol` 对 `namespace_definition` 取 `nodeName(name)`，而 C++17 写法的
 * `name` 字段是 `nested_namespace_specifier`——`nodeName()` 没有这个 case，返回 null，
 * 整个 `toRawSymbol` 因此返回 null，`findSymbolAt` 悬停到 `namespace OHOS::Rosen {`
 * 这一行时拿不到符号（实测 4 个真实 L2 文件 100% 失手）。
 *
 * 修复口径（本文件钉死）：
 * - **`name` 取展开后的完整路径**（`OHOS::Rosen`），不是最后一段 `Rosen`。
 *   理由见下面用例 5 与 `cpp.ts` 里 `namespaceParts()` 的注释：`scopeOf()` 拼的是
 *   **祖先链**（不含自身），顶层 `namespace OHOS::Rosen` 的 `scope` 本来就是 null；
 *   若只把最后一段当名字，`OHOS` 这一级就丢了，`SymbolContext.name` 会显示成
 *   「顶层 Rosen」，而三层的 `OHOS::Text::ANI` 更只剩 `ANI`。取全路径既保住信息，
 *   又不会与 `scope` 打架（`scope` 只来自祖先，不会出现 `OHOS::Rosen::Rosen`）。
 * - **匿名 `namespace {` 仍然返回 null**：它没有可从源码引用的名字，`scopeOf()`
 *   已在「包含在匿名命名空间里的符号」的 `scope` 上标注 `<anonymous>`；再给
 *   `namespace_definition` 本身造一个名字，会让一个无法书写的符号进入索引与 prompt。
 *   这是一个**决定**，用例 4 把它钉住，防止将来有人「顺手修好」引入无名符号。
 *
 * 老式嵌套（`namespace A { namespace B {`）、`inline namespace`、`namespace A::B`
 * 里再嵌老式命名空间这三种形态不在本次缺陷路径上，但同样用用例压住，避免修复
 * 把既有行为改坏。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { findSymbolAt, findSymbolByName } from '../../../src/core/parse/cpp.ts';
import { extractSymbol } from '../../../src/core/parse/extract.ts';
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

/** 解析一段内联源码（`relPath` 决定语言：`.cpp` 走 cpp grammar）。 */
function parse(source: string) {
  const tree = syntax.parse(source, 'sample.cpp');
  assert.notEqual(tree, null, '应能解析 sample.cpp');
  if (tree === null) throw new Error('unreachable');
  return tree;
}

// ---------------------------------------------------------------------------
// 1–2. C++17 嵌套写法：按行反查（用户真实悬停路径）与按名定位都要取到名字
// ---------------------------------------------------------------------------

test('namespace OHOS::Rosen { 应取到符号，名字是展开后的 OHOS::Rosen', () => {
  const source = `namespace OHOS::Rosen {
class C { void F(); };
}
`;
  const tree = parse(source);
  // 用户悬停的就是 `namespace OHOS::Rosen {` 这一行（第 1 行）。
  const at = findSymbolAt(tree.rootNode, source, 1);
  assert.notEqual(at, null, 'C++17 嵌套命名空间行必须能定位到符号（修复前这里是 null）');
  assert.equal(at?.name, 'OHOS::Rosen', '名字取展开后的完整路径，不是最后一段 Rosen');
  assert.equal(at?.kindTag, 'namespace');
  assert.equal(at?.isDefinition, true);
  assert.equal(
    at?.scope,
    null,
    '顶层嵌套命名空间的 scope 是 null（scopeOf 只拼祖先链，不含自身）',
  );

  // 按名路径同一口径：`findSymbolByName` 比较的是裸名，这里名字本身就是完整路径。
  const byName = findSymbolByName(tree.rootNode, source, 'OHOS::Rosen');
  assert.notEqual(byName, null, '按名也应能取到');
  assert.equal(byName?.startLine, 1);
  assert.equal(byName?.name, 'OHOS::Rosen');
});

test('namespace OHOS::Text::ANI {（三层）应取到 OHOS::Text::ANI', () => {
  const source = `namespace OHOS::Text::ANI {
int Run();
}
`;
  const tree = parse(source);
  const at = findSymbolAt(tree.rootNode, source, 1);
  assert.notEqual(at, null, '三层嵌套命名空间行必须能定位到符号');
  assert.equal(at?.name, 'OHOS::Text::ANI', '三层要保持完整，不能只剩 ANI');
  assert.equal(at?.kindTag, 'namespace');
  assert.equal(at?.scope, null);

  // 里面符号的 scope 也必须逐级展开（与取名路径同源，都是 namespaceParts）。
  const run = findSymbolByName(tree.rootNode, source, 'Run');
  assert.equal(run?.scope, 'OHOS::Text::ANI', '成员函数的 scope 逐级拼接');
});

// ---------------------------------------------------------------------------
// 3. 零影响守卫：普通 namespace 的名字与 scope 行为一字不改
// ---------------------------------------------------------------------------

test('普通 namespace OHOS { 行为不变（零影响守卫）', () => {
  const source = `namespace OHOS {
int x;
}
`;
  const tree = parse(source);
  const at = findSymbolAt(tree.rootNode, source, 1);
  assert.notEqual(at, null);
  // 下面这些字面量取自既有用例（cpp.coverage.test.ts 的 `namespace Demo` 口径），
  // 用来证明修复没有顺带改变非嵌套写法的任何一个字段。
  assert.equal(at?.name, 'OHOS');
  assert.equal(at?.scope, null);
  assert.equal(at?.kindTag, 'namespace');
  assert.equal(at?.isDefinition, true);
  assert.equal(at?.startLine, 1);
  assert.equal(at?.endLine, 3);
  assert.equal(at?.signature, 'namespace OHOS');
});

// ---------------------------------------------------------------------------
// 4. 匿名 namespace：钉住 null（这是决定，不是漏改）
// ---------------------------------------------------------------------------

test('匿名 namespace { 仍返回 null（无名字可引用，不当成符号）', () => {
  const source = `namespace {
int hidden;
}
`;
  const tree = parse(source);
  // 理由（也是 `cpp.ts` toRawSymbol 注释里的同一段算术）：
  // 1. 匿名命名空间没有名字，源码里写不出引用它的限定名，交给 `name` 的任何字符串
  //    都是伪造的标识符；
  // 2. 匿名层的语义已经由 `scopeOf()` 在**包含其中的符号**的 `scope` 上标注为
  //    `<anonymous>`（04 §8.2 第 6 行），不需要再造一个同名符号；
  // 3. 一旦给它名字，`findSymbolAt` 会令其 codeBody 覆盖整个匿名块、并让它进入
  //    符号索引与 prompt——那是「把无说成有」。
  assert.equal(findSymbolAt(tree.rootNode, source, 1), null, '匿名 namespace 行必须是 null');

  // 但匿名层里的符号仍要把匿名层标进 scope（这是既有行为，不能被本次修复带坏）。
  const hidden = findSymbolByName(tree.rootNode, source, 'hidden');
  assert.equal(hidden?.scope, '<anonymous>');
});

// ---------------------------------------------------------------------------
// 5. 最容易出错的一条：嵌套命名空间里再放 class，enclosingContext 不得重复
// ---------------------------------------------------------------------------

test('嵌套命名空间里的类，enclosingContext 是 OHOS::Rosen 而不是 OHOS::Rosen::Rosen', () => {
  // 两条独立路径都要断言，缺一不可：
  // - 第 2 行（类）= `extractSymbol` 端到端，锁「子符号的 enclosingContext」；
  // - 第 1 行（命名空间自身）= `extractSymbol` 端到端，锁「符号自己的限定名」。
  // 只锁前者会漏掉「name 取末段 + scope 取全路径」的错误变体：那个变体里类仍在
  // `OHOS::Rosen` 下（class 的 scope 来自祖先，不受影响），重复只发生在命名空间
  // 符号自己身上（`OHOS::Rosen` + `Rosen`）——反向验证时正是这条先报错才暴露出来。
  const source = `namespace OHOS::Rosen {
class Carbon {
    void F();
};
}
`;
  // 走端到端 extractSymbol（用户悬停走的正是这条路）：第 2 行是类声明行。
  // 不能取第 3 行——那是类里的成员函数声明行，会抽到 `F` 而不是类，
  // 测不到本次的重复问题。
  const ctx = extractSymbol(source, 'x.cpp', 2, { detail: 'brief', syntax });
  assert.notEqual(ctx, null, '类声明行必须能抽到上下文');
  assert.equal(ctx?.name, 'Carbon');
  assert.equal(
    ctx?.enclosingContext,
    'OHOS::Rosen',
    `enclosingContext 必须恰好是外层命名空间路径一次，实际：${ctx?.enclosingContext}`,
  );
  assert.notEqual(
    ctx?.enclosingContext,
    'OHOS::Rosen::Rosen',
    '重复形态（名字取末段又把它拼进 scope）是本次修复最该避免的错',
  );

  // 命名空间符号自身也不能把路径拼两遍。`explain.ts` / `build.ts` 用
  // `${enclosingContext}::${name}`（enclosingContext 为「全局」时不拼）组成限定名，
  // 所以先按该规则算出限定名再断言——这样「name 取末段 + scope 取全路径」的变体会
  // 直接以 `OHOS::Rosen::Rosen` 报红，而不是绕到 name 单字段断言上。
  const nsCtx = extractSymbol(source, 'x.cpp', 1, { detail: 'brief', syntax });
  assert.notEqual(nsCtx, null);
  const nsQual =
    nsCtx?.enclosingContext === '全局'
      ? nsCtx?.name
      : `${nsCtx?.enclosingContext}::${nsCtx?.name}`;
  assert.equal(
    nsQual,
    'OHOS::Rosen',
    '命名空间自身的限定名不得把路径拼两遍'
      + `（名字取末段 + scope 取全路径会得到 OHOS::Rosen::Rosen），实际：${nsQual}`,
  );
  assert.equal(nsCtx?.name, 'OHOS::Rosen');
  assert.equal(nsCtx?.enclosingContext, '全局', '顶层命名空间没有外层，缺失填「全局」');
});

// ---------------------------------------------------------------------------
// 6–8. 相邻写法：不回归，也不顺手改（只记录当前口径）
// ---------------------------------------------------------------------------

test('老式嵌套 namespace A { namespace B { 的名字口径不变', () => {
  const source = `namespace A {
namespace B {
int f();
}
}
`;
  const tree = parse(source);
  const outer = findSymbolAt(tree.rootNode, source, 1);
  const inner = findSymbolAt(tree.rootNode, source, 2);
  assert.equal(outer?.name, 'A');
  assert.equal(outer?.scope, null);
  assert.equal(inner?.name, 'B');
  assert.equal(inner?.scope, 'A', '老式嵌套里内层命名空间的 scope 是外层名字');
  assert.equal(findSymbolByName(tree.rootNode, source, 'f')?.scope, 'A::B');
});

test('inline namespace V1 { 仍取 V1（本次不涉及、行为不变）', () => {
  const source = `inline namespace V1 {
int f();
}
`;
  const tree = parse(source);
  const at = findSymbolAt(tree.rootNode, source, 1);
  assert.equal(at?.name, 'V1');
  assert.equal(at?.scope, null);
  assert.equal(at?.kindTag, 'namespace');
  assert.equal(findSymbolByName(tree.rootNode, source, 'f')?.scope, 'V1');
});

test('namespace A::B 里再嵌老式 namespace C：scope 逐级拼接、四层也展开', () => {
  const source = `namespace A::B {
namespace C {
int f();
}
}
namespace W::X::Y::Z {
int g();
}
`;
  const tree = parse(source);
  // 混合写法：`A::B` 是一个节点，`C` 是它的老式子节点。
  assert.equal(findSymbolAt(tree.rootNode, source, 1)?.name, 'A::B');
  assert.equal(findSymbolAt(tree.rootNode, source, 2)?.scope, 'A::B');
  assert.equal(findSymbolByName(tree.rootNode, source, 'f')?.scope, 'A::B::C');
  // 四层 C++17 写法（grammar 是左嵌套，递归展开天然覆盖）。
  const four = findSymbolAt(tree.rootNode, source, 6);
  assert.equal(four?.name, 'W::X::Y::Z');
  assert.equal(findSymbolByName(tree.rootNode, source, 'g')?.scope, 'W::X::Y::Z');
});
