/**
 * 两个「错答」缺陷的回归：
 *
 * 1. **命名空间别名**（`namespace skt = skia::textlayout;`）被错报成外层命名空间。
 * 2. **返回类型落在行首的 `struct` 关键字**被错报成那个返回类型。
 *
 * 两者都是**语法合法但对象错误**：用户看到 `namespace "SPText"` / `struct "Rect"`
 * 会当作正确的知识记住，比返回 null（「这一行没有可解释的符号」）更坏。
 *
 * ## 缺陷一：选方案 A（返回别名本身 `skt`），不选 B（返回 null）
 *
 * 依据（评估过的下游）：
 * - `kind` 的消费点只有三处：`KIND_NOUNS`（`core/prompt/presets.ts`，中文名词）、
 *   `core/panel-model.ts` 的副标题、`vscode/adapters.ts` 的 `kindLabel`；`core/render.ts`
 *   没有按 `SymbolKind` 分支（`kind` 在那里是三种块类型的判别字段，同名不同物）。
 * - `KIND_NOUNS` 里**没有**「命名空间别名」这一档，最接近的是「命名空间」。评估结论：
 *   复用 `namespace` 可接受——展示成「命名空间 · path:line」，对零基础读者解释成
 *   「这个名字指向一个命名空间」；**不精确但不撒谎**，而且明显好过原先错报外层
 *   `SPText`（那是指向另一个对象的错误事实）。
 * - 向下游的牵动面很小：`namespace_alias_definition` 只在悬停恰好落在该行时被命中，
 *   不会改变任何别的符号；索引列 (`ctags.ts` 的 `TagScopeKind`) 不读这个类型。
 *
 * 边界：真命名空间 `namespace OHOS {`、C++17 嵌套 `namespace A::B {`、匿名
 * `namespace {`（仍 null）均一字不改——后两者由 `namespace-nested.test.ts` 钉住。
 *
 * ## 缺陷二：区分「真定义」与「返回类型」靠 `body` 字段，不是父节点类型
 *
 * AST 实测：`class_specifier` / `struct_specifier` / `union_specifier` / `enum_specifier`
 * 在两种身份下都可能是外层声明的 `type` 字段：
 * - 真定义 `struct Foo { … };`：**有 `body`**（成员列表）；
 * - 返回类型 / 变量类型 `struct Region::Rect* GetRegionRect(…)` / `struct Foo* p;`：
 *   **没有 `body`**。
 * 所以判据是 `是外层 type 字段 && 没有 body`——满足时不就地返回，让上溯落到外层
 * `declaration` / `field_declaration` / `function_definition` 上。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { findSymbolAt, findSymbolByName } from '../../../src/core/parse/cpp.ts';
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

/** 解析一段内联 C++ 源码。 */
function parse(source: string) {
  const tree = syntax.parse(source, 'sample.cpp');
  assert.notEqual(tree, null, '应能解析 sample.cpp');
  if (tree === null) throw new Error('unreachable');
  return tree;
}

// ---------------------------------------------------------------------------
// 缺陷一：命名空间别名
// ---------------------------------------------------------------------------

test('namespace skt = skia::textlayout; 返回别名 skt（不是外层 SPText）', () => {
  // 真实样本：graphic_2d 的 paragraph_impl.h:41 / run_impl.cpp:24 / text_font_utils.h:31
  // 都在 `namespace SPText { … }` 里写这一行。
  const source = `namespace SPText {
namespace skt = skia::textlayout;
}
`;
  const tree = parse(source);
  const at = findSymbolAt(tree.rootNode, source, 2);
  assert.notEqual(at, null, '别名行必须能定位到符号');
  assert.equal(at?.name, 'skt', '名字应是别名本身 skt，不是右侧的 skia::textlayout，更不是外层 SPText');
  assert.equal(at?.kindTag, 'namespace', '复用 namespace 档（SymbolKind 无别名档）');
  assert.equal(at?.isDefinition, false, '别名声明不是定义（没有 { } 体）');
  assert.equal(at?.startLine, 2);
  assert.equal(at?.endLine, 2, '别名没有体，endLine = startLine');
  assert.equal(at?.scope, 'SPText', '别名的作用域是外层命名空间');
  // 外层命名空间那一行仍返回它自己（零影响守卫）。
  assert.equal(findSymbolAt(tree.rootNode, source, 1)?.name, 'SPText');
});

test('另一真实样本：外层是 txt 时同样返回 skt（paragraph_path_test.cpp:33 形态）', () => {
  const source = `namespace txt {
namespace skt = skia::textlayout;
namespace {
int hidden;
}
}
`;
  const tree = parse(source);
  const at = findSymbolAt(tree.rootNode, source, 2);
  assert.equal(at?.name, 'skt');
  assert.equal(at?.scope, 'txt');
});

test('顶层命名空间别名（无外层）也返回别名，scope 为 null', () => {
  const source = 'namespace skt = skia::textlayout;\n';
  const tree = parse(source);
  const at = findSymbolAt(tree.rootNode, source, 1);
  assert.equal(at?.name, 'skt');
  assert.equal(at?.scope, null);
  assert.equal(at?.kindTag, 'namespace');
});

test('C++17 嵌套外层里的别名：名字是 skt、scope 是 OHOS::Rosen', () => {
  const source = `namespace OHOS::Rosen {
namespace skt = skia::textlayout;
}
`;
  const tree = parse(source);
  const at = findSymbolAt(tree.rootNode, source, 2);
  assert.equal(at?.name, 'skt');
  assert.equal(at?.scope, 'OHOS::Rosen');
});

test('`using ::skia::textlayout::Paragraph;` 不产生别名结果（返回 null）', () => {
  // `using` 声明不是 namespace_alias_definition，不应被当成某个别名返回。
  const source = `namespace skia {
namespace textlayout {
struct Paragraph {};
}
}
using ::skia::textlayout::Paragraph;
`;
  const tree = parse(source);
  assert.equal(
    findSymbolAt(tree.rootNode, source, 6),
    null,
    'using 声明行没有「别名」可返回，必须是 null，不能是 skia::textlayout 或 Paragraph',
  );
});

test('真命名空间 / 嵌套 / 匿名三态不受别名修复影响（与 namespace-nested.test.ts 同口径）', () => {
  // 只在本文件再压一遍关键三条，真正的完整回归由 namespace-nested.test.ts 负责。
  const plain = parse('namespace OHOS {\nint x;\n}\n');
  assert.equal(findSymbolAt(plain.rootNode, 'namespace OHOS {\nint x;\n}\n', 1)?.name, 'OHOS');

  const nestedSrc = 'namespace A::B {\nint f();\n}\n';
  assert.equal(findSymbolAt(parse(nestedSrc).rootNode, nestedSrc, 1)?.name, 'A::B');

  const anonSrc = 'namespace {\nint hidden;\n}\n';
  assert.equal(findSymbolAt(parse(anonSrc).rootNode, anonSrc, 1), null, '匿名 namespace 仍是 null');
});

// ---------------------------------------------------------------------------
// 缺陷二：行首 `struct` 落在返回类型上
// ---------------------------------------------------------------------------

test('struct Region::Rect* GetRegionRect(…) 返回 function "GetRegionRect"（不是 struct "Rect"）', () => {
  // 真实样本：swapchain_layer.cpp:1133。
  const decl = 'struct Region::Rect* GetRegionRect(int id);\n';
  const at = findSymbolAt(parse(decl).rootNode, decl, 1);
  assert.notEqual(at, null);
  assert.equal(at?.name, 'GetRegionRect');
  assert.equal(at?.kindTag, 'function', '不能是 struct "Rect"');
  assert.notEqual(at?.kindTag, 'struct');
});

test('带函数体的 struct 返回类型：行首与函数体行都落到函数本身', () => {
  const source = `struct Region::Rect* GetRegionRect(int id)
{
    return nullptr;
}
`;
  const tree = parse(source);
  const at = findSymbolAt(tree.rootNode, source, 1);
  assert.equal(at?.name, 'GetRegionRect');
  assert.equal(at?.kindTag, 'function');
  assert.equal(at?.isDefinition, true);
  assert.equal(at?.endLine, 4, '体范围覆盖到函数的 }（第 1 行签名、2 行 {、3 行 return、4 行 }）');
});

test('类内成员：struct 返回类型行落到 method，scope 是类名', () => {
  const source = `class C {
    struct Region::Rect* GetRegionRect(int id);
};
`;
  const tree = parse(source);
  const at = findSymbolAt(tree.rootNode, source, 2);
  assert.equal(at?.name, 'GetRegionRect');
  assert.equal(at?.kindTag, 'method');
  assert.equal(at?.scope, 'C');
});

test('struct 变量指针声明：落到变量（constant），不是 struct "Foo"', () => {
  const source = 'struct Foo* p;\n';
  const at = findSymbolAt(parse(source).rootNode, source, 1);
  assert.equal(at?.name, 'p', '光标在 struct 上，问的是这一行声明的变量 p');
  assert.equal(at?.kindTag, 'constant');
});

test('真定义 class / struct 仍返回类型本身（有 body 不被当作返回类型）', () => {
  const cls = 'class Foo {\n    int x;\n};\n';
  const atCls = findSymbolAt(parse(cls).rootNode, cls, 1);
  assert.equal(atCls?.name, 'Foo');
  assert.equal(atCls?.kindTag, 'class');
  assert.equal(atCls?.isDefinition, true);

  const st = 'struct Bar {\n    int y;\n};\n';
  const atSt = findSymbolAt(parse(st).rootNode, st, 1);
  assert.equal(atSt?.name, 'Bar');
  assert.equal(atSt?.kindTag, 'struct');
  assert.equal(atSt?.isDefinition, true);
});

test('enum class Color : int { Red }; 仍返回 enum "Color"', () => {
  const source = 'enum class Color : int { Red };\n';
  const at = findSymbolAt(parse(source).rootNode, source, 1);
  assert.equal(at?.name, 'Color');
  assert.equal(at?.kindTag, 'enum');
  assert.equal(at?.isDefinition, true);
});

test('union 返回类型：union U* G(); 落到 function "G"', () => {
  const source = 'union U* G();\n';
  const at = findSymbolAt(parse(source).rootNode, source, 1);
  assert.equal(at?.name, 'G');
  assert.equal(at?.kindTag, 'function');
});

test('enum 返回类型：enum Color GetColor(); 落到 function "GetColor"', () => {
  const source = 'enum Color GetColor();\n';
  const at = findSymbolAt(parse(source).rootNode, source, 1);
  assert.equal(at?.name, 'GetColor');
  assert.equal(at?.kindTag, 'function');
});

test('匿名结构体指针返回：struct { int x; }* F(); 落到 function "F"（钉住当前行为）', () => {
  // 匿名 specifier 无名字，本来就会继续上溯；本次改动后行为不变，仍是 function "F"。
  const source = 'struct { int x; }* F();\n';
  const at = findSymbolAt(parse(source).rootNode, source, 1);
  assert.equal(at?.name, 'F');
  assert.equal(at?.kindTag, 'function');
});

test('`struct S { … };` 后紧跟 `struct S s;`：定义行给 struct，变量行给变量', () => {
  const source = `struct S { int a; };
struct S s;
`;
  const tree = parse(source);
  const def = findSymbolAt(tree.rootNode, source, 1);
  assert.equal(def?.name, 'S');
  assert.equal(def?.kindTag, 'struct');
  assert.equal(def?.isDefinition, true);

  const use = findSymbolAt(tree.rootNode, source, 2);
  assert.equal(use?.name, 's', '使用处声明的是变量 s，不是类型 S');
  assert.equal(use?.kindTag, 'constant');
});

// ---------------------------------------------------------------------------
// findSymbolByName 不受影响：真定义仍按名字取得到（本次只改 findSymbolAt 的悬停路径）
// ---------------------------------------------------------------------------

test('findSymbolByName 仍能按名取到 struct / class 真定义', () => {
  const source = `struct Region::Rect { int x; };
class Local {};
`;
  const tree = parse(source);
  assert.equal(findSymbolByName(tree.rootNode, source, 'Rect')?.kindTag, 'struct');
  assert.equal(findSymbolByName(tree.rootNode, source, 'Local')?.kindTag, 'class');
});
