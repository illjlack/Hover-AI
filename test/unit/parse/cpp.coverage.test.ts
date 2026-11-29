/**
 * `parse/cpp.ts` 的覆盖补齐：`classify()` 的每条 kind 分支、`scopeOf()` 的拼接、
 * `nodeName()` / `declarator` 解析的冷门形态，以及 `findSymbolAt` / `findSymbolByName`
 * 的落点与选取规则。
 *
 * 这个文件只补 `coverage.test.ts` / `real-source.test.ts` 没走到的行为差异点：
 * - `classify()` 的 13 个 kind 标签，逐条来自 02 §1.10；
 * - `scopeOf()`：namespace 套 class、class 套 class、匿名 namespace；
 * - `findSymbolByName`：未命中、同名取 startLine 最小；
 * - `toRawSymbol` 的 `bodyOpenOffset`：函数体 / 类体 / 纯声明三种；
 * - `typename` 里的函数指针陷阱（`std::function<void()>` 字段不能判成 method）。
 *
 * 用到的 `RawSymbol` 字段以当前接口为准（含 `inClassScope`）。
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

/** 解析一段内联源码，`relPath` 决定语言。 */
function parse(source: string, relPath = 'sample.cpp') {
  const tree = syntax.parse(source, relPath);
  assert.notEqual(tree, null, `应能解析 ${relPath}`);
  // 断言已经排除 null，但 TS 不知道，这里显式收窄。
  if (tree === null) throw new Error('unreachable');
  return tree;
}

/** 按名字取一个符号（命中不了就返回 null，让调用方断言）。 */
function byName(source: string, name: string) {
  return findSymbolByName(parse(source).rootNode, source, name);
}

// ---------------------------------------------------------------------------
// 1. classify：13 个 kind 标签逐条
// ---------------------------------------------------------------------------

test('cpp: classify 逐条 —— class / struct / union / enum 都给 isDefinition=true', () => {
  const source = `class C { int a; };\nstruct S { int a; };\nunion U { int a; };\nenum E { A };\n`;
  const expected = [
    ['C', 'class', 1],
    ['S', 'struct', 2],
    ['U', 'union', 3],
    ['E', 'enum', 4],
  ] as const;
  for (const [name, kind, line] of expected) {
    const raw = byName(source, name);
    assert.notEqual(raw, null, `${name} 应被抽出`);
    assert.equal(raw?.kindTag, kind, `${name} 的 kindTag`);
    assert.equal(raw?.isDefinition, true, `${kind} 有成员列表，算定义`);
    assert.equal(raw?.startLine, line);
  }
});

test('cpp: classify —— enumerator / typedef / alias 都给 typedef 与 enumerator 标签且 isDefinition=false', () => {
  const source = `enum E { RED, GREEN };\ntypedef unsigned long Handle;\nusing Vec = int;\n`;
  const red = byName(source, 'RED');
  assert.equal(red?.kindTag, 'enumerator');
  assert.equal(red?.isDefinition, false);

  const handle = byName(source, 'Handle');
  assert.equal(handle?.kindTag, 'typedef');
  assert.equal(handle?.isDefinition, false);

  // `using Vec = int;` 是 alias_declaration，按二 §1.10 也归 typedef。
  const vec = byName(source, 'Vec');
  assert.equal(vec?.kindTag, 'typedef');
});

test('cpp: classify —— namespace 判 namespace / isDefinition=true', () => {
  const raw = byName('namespace Demo { int x; }\n', 'Demo');
  assert.equal(raw?.kindTag, 'namespace');
  assert.equal(raw?.isDefinition, true);
  assert.equal(raw?.inClassScope, false);
});

test('cpp: classify —— 对象宏与函数宏都是 macro / isDefinition=true', () => {
  const source = '#define LIMIT 8\n#define MAX(a, b) ((a) > (b) ? (a) : (b))\n';
  const limit = byName(source, 'LIMIT');
  assert.equal(limit?.kindTag, 'macro');
  assert.equal(limit?.isDefinition, true);

  const max = byName(source, 'MAX');
  assert.equal(max?.kindTag, 'macro');
  assert.equal(max?.isDefinition, true);
  // 宏没有 `{` 体：body 与 bodyOpenOffset 都是 null。
  assert.equal(max?.body, null);
  assert.equal(max?.bodyOpenOffset, null);
});

test('cpp: classify —— 变量 / 常量（declaration）一律 constant / isDefinition=false', () => {
  const source = 'static const int kMax = 8;\nint g_counter = 0;\n';
  for (const name of ['kMax', 'g_counter']) {
    const raw = byName(source, name);
    assert.equal(raw?.kindTag, 'constant', `${name} 归 constant`);
    assert.equal(raw?.isDefinition, false);
    assert.equal(raw?.endLine, raw?.startLine, '无体时 endLine = startLine');
  }
});

test('cpp: classify —— 含 function_declarator 的 field_declaration 判 method 而不是 field', () => {
  // 这是 04 §2.2.2 第 1 条先于第 2 条的存在理由（头文件里 52% 的 field_declaration 是成员函数）。
  const source = 'struct S {\n    void CalcOcclusion();\n    int count;\n};\n';
  const method = byName(source, 'CalcOcclusion');
  assert.equal(method?.kindTag, 'method', '带 function_declarator 的成员声明是 method');
  assert.equal(method?.isDefinition, false, '没有函数体');
  assert.equal(method?.endLine, method?.startLine);

  const field = byName(source, 'count');
  assert.equal(field?.kindTag, 'field', '没有 function_declarator 的才是 field');
});

test('cpp: classify —— 函数指针字段（`void (*cb)(int);`）是指针变量，不是 method', () => {
  // 陷阱：`void (*cb)(int)` 的 declarator 链里也有 function_declarator，若不看指针
  // 夹在名字外层还是内层，会把函数指针字段错判成成员函数（isPointerToFunctionDeclarator 的职责）。
  const source = 'struct S {\n    void (*cb)(int);\n};\n';
  const raw = byName(source, 'cb');
  assert.equal(raw?.kindTag, 'field', '函数指针变量归 field');
  assert.equal(raw?.isDefinition, false);
});

test('cpp: classify —— `std::function<void()>` 字段不是 method（模板实参里的 function_declarator 不算）', () => {
  // 这是 04 §2.2.2 的误判陷阱：模板实参里出现 `void()` 形状，但它不是候选的声明器。
  const source = 'struct S {\n    std::function<void()> cb;\n    void Run();\n};\n';
  const field = byName(source, 'cb');
  assert.equal(field?.kindTag, 'field', 'std::function 字段仍是 field');

  const run = byName(source, 'Run');
  assert.equal(run?.kindTag, 'method', '真正的成员函数声明仍是 method');
});

test('cpp: classify —— 返回指针的函数（`int *f();`）仍是 function，不是指针变量', () => {
  const raw = byName('int *f();\n', 'f');
  assert.equal(raw?.kindTag, 'function', '指针在函数声明器外层 → 函数');
  assert.equal(raw?.isDefinition, false);
});

test('cpp: classify —— 返回函数指针的函数（`void (*getHandler())(int);`）仍是 function', () => {
  // declarator 链：function_declarator → parenthesized → pointer → function_declarator。
  // 名字在里层 function_declarator 上，指向的是返回值，不是名字本身。
  const raw = byName('void (*getHandler())(int);\n', 'getHandler');
  assert.equal(raw?.kindTag, 'function');
});

// ---------------------------------------------------------------------------
// 2. scopeOf：外层作用域拼接（不含自身）
// ---------------------------------------------------------------------------

test('cpp: scope —— namespace 套 class：scope 是 `N::C`，且 inClassScope=true', () => {
  const source = 'namespace N {\nclass C {\n    void F();\n};\n}\n';
  const raw = byName(source, 'F');
  assert.equal(raw?.scope, 'N::C', '外层作用域逐级拼接');
  assert.equal(raw?.inClassScope, true);
  assert.equal(raw?.kindTag, 'method');
});

test('cpp: scope —— class 套 class：`Outer::Inner`', () => {
  const source = 'class Outer {\n    class Inner {\n        void G();\n    };\n};\n';
  const raw = byName(source, 'G');
  assert.equal(raw?.scope, 'Outer::Inner');
  assert.equal(raw?.kindTag, 'method');
});

test('cpp: scope —— C++17 嵌套命名空间写法 `namespace A::B::C` 逐级展开', () => {
  const raw = byName('namespace A::B::C {\nint F();\n}\n', 'F');
  assert.equal(raw?.scope, 'A::B::C');
  assert.equal(raw?.inClassScope, false, 'namespace 不是类作用域 → 自由函数');
  assert.equal(raw?.kindTag, 'function');
});

test('cpp: scope —— 匿名 namespace 记作 `<anonymous>`，成员仍是自由函数', () => {
  const raw = byName('namespace {\nint Free();\n}\n', 'Free');
  assert.equal(raw?.scope, '<anonymous>');
  assert.equal(raw?.inClassScope, false);
  assert.equal(raw?.kindTag, 'function');
});

test('cpp: scope —— 顶层符号 scope 为 null（不是空字符串）', () => {
  const raw = byName('void TopLevel() {}\n', 'TopLevel');
  assert.equal(raw?.scope, null, '无外层作用域必须是 null');
  assert.equal(raw?.inClassScope, false);
});

test('cpp: scope —— namespace 里的自由函数 scope 非空但 inClassScope=false', () => {
  // 这正是 04 §2.2.4「function vs method 靠 scope 是否为空」在实现层要拆开的反例。
  const raw = byName('namespace OHOS::Rosen {\nstatic int64_t SystemTime() { return 0; }\n}\n', 'SystemTime');
  assert.equal(raw?.scope, 'OHOS::Rosen');
  assert.equal(raw?.inClassScope, false);
  assert.equal(raw?.kindTag, 'function', 'scope 非空不等于 method');
});

// ---------------------------------------------------------------------------
// 3. findSymbolAt：落点与边界
// ---------------------------------------------------------------------------

const POSITION_SOURCE = `// 顶层注释
#include <cstdio>

#define LIMIT 8

class Widget {
public:
    void Draw() { Render(); }
};

`;

test('cpp: findSymbolAt —— 函数体内 / 签名行 / 成员声明行分别落到正确符号', () => {
  const tree = parse(POSITION_SOURCE);
  // 第 8 行 `void Draw() { Render(); }` 是函数体行 → method。
  const inBody = findSymbolAt(tree.rootNode, POSITION_SOURCE, 8);
  assert.equal(inBody?.name, 'Draw');
  assert.equal(inBody?.kindTag, 'method');
  assert.equal(inBody?.inClassScope, true);

  // 第 6 行 `class Widget {` → class。
  const classLine = findSymbolAt(tree.rootNode, POSITION_SOURCE, 6);
  assert.equal(classLine?.name, 'Widget');
  assert.equal(classLine?.kindTag, 'class');
});

test('cpp: findSymbolAt —— 顶层注释行 / #include 行返回 null（不猜最近的符号）', () => {
  const tree = parse(POSITION_SOURCE);
  assert.equal(findSymbolAt(tree.rootNode, POSITION_SOURCE, 1), null, '顶层注释');
  assert.equal(findSymbolAt(tree.rootNode, POSITION_SOURCE, 2), null, '#include');
});

test('cpp: findSymbolAt —— 宏定义行落到 macro', () => {
  const tree = parse(POSITION_SOURCE);
  const raw = findSymbolAt(tree.rootNode, POSITION_SOURCE, 4);
  assert.equal(raw?.name, 'LIMIT');
  assert.equal(raw?.kindTag, 'macro');
});

test('cpp: findSymbolAt —— 文件末尾空行 / 行号越界 / NaN / Infinity 都返回 null', () => {
  const tree = parse(POSITION_SOURCE);
  const totalLines = POSITION_SOURCE.split('\n').length;
  assert.equal(findSymbolAt(tree.rootNode, POSITION_SOURCE, totalLines), null, '末尾空行');
  assert.equal(findSymbolAt(tree.rootNode, POSITION_SOURCE, 9999), null, '远超文件');
  assert.equal(findSymbolAt(tree.rootNode, POSITION_SOURCE, 0), null, '行号 0');
  assert.equal(findSymbolAt(tree.rootNode, POSITION_SOURCE, -3), null, '负数行号');
  assert.equal(findSymbolAt(tree.rootNode, POSITION_SOURCE, Number.NaN), null, 'NaN');
  assert.equal(findSymbolAt(tree.rootNode, POSITION_SOURCE, Number.POSITIVE_INFINITY), null, 'Infinity');
});

test('cpp: findSymbolAt —— 函数体内的局部变量不当作悬停目标（跳回所在函数）', () => {
  const source = 'void Outer()\n{\n    int local = 1;\n    Use(local);\n}\n';
  const tree = parse(source);
  const raw = findSymbolAt(tree.rootNode, source, 3);
  assert.equal(raw?.name, 'Outer', '局部声明应跳回所在函数');
  assert.equal(raw?.kindTag, 'function');
});

test('cpp: findSymbolAt —— 模板头行落到模板声明里的真正符号', () => {
  const source = 'template <typename T>\nT TwiceOf(T v) { return v + v; }\n';
  const tree = parse(source);
  const raw = findSymbolAt(tree.rootNode, source, 1);
  assert.equal(raw?.name, 'TwiceOf', '模板头行应定位到函数');
  assert.equal(raw?.kindTag, 'function');
});

// ---------------------------------------------------------------------------
// 4. findSymbolByName：命中 / 未命中 / 同名取最小行
// ---------------------------------------------------------------------------

test('cpp: findSymbolByName —— 未命中返回 null，空名字也返回 null', () => {
  const tree = parse('int a;\n');
  assert.equal(findSymbolByName(tree.rootNode, 'int a;\n', 'doesNotExist'), null);
  assert.equal(findSymbolByName(tree.rootNode, 'int a;\n', ''), null, '空名字直接 null');
});

test('cpp: findSymbolByName —— 同名多个取 startLine 最小的那个', () => {
  const source = 'void dup() { First(); }\nvoid other() {}\nvoid dup() { Second(); }\n';
  const raw = byName(source, 'dup');
  assert.equal(raw?.startLine, 1, '应取第一个定义');
  assert.ok((raw?.body ?? '').includes('First'), '拿到的应是第 1 行的那个 dup');
});

test('cpp: findSymbolByName —— 只匹配裸名，不匹配限定名', () => {
  // 契约：name 是裸名，`C::f` 不匹配，调用方先按最后一个 `::` 切开。
  const source = 'class C {\n    void f() {}\n};\n';
  const tree = parse(source);
  assert.notEqual(findSymbolByName(tree.rootNode, source, 'f'), null, '裸名 f 应命中');
  assert.equal(findSymbolByName(tree.rootNode, source, 'C::f'), null, '限定名不该命中');
});

// ---------------------------------------------------------------------------
// 5. bodyOpenOffset / body / signature：三种形态
// ---------------------------------------------------------------------------

test('cpp: bodyOpenOffset —— 函数体给出 `{` 的偏移，body 是花括号内部文本', () => {
  const source = 'int Add(int a, int b)\n{\n    return a + b;\n}\n';
  const raw = byName(source, 'Add');
  assert.notEqual(raw?.bodyOpenOffset, null, '有体函数必须有 bodyOpenOffset');
  assert.equal(source[raw?.bodyOpenOffset ?? 0], '{', 'bodyOpenOffset 必须指向 `{`');
  assert.equal(raw?.body, '\n    return a + b;\n', 'body 不含花括号本身');
  assert.equal(raw?.isDefinition, true);
});

test('cpp: bodyOpenOffset —— 纯声明（`;` 结尾）body 与 bodyOpenOffset 都是 null', () => {
  const raw = byName('void Declare(int);\n', 'Declare');
  assert.equal(raw?.body, null);
  assert.equal(raw?.bodyOpenOffset, null);
  assert.equal(raw?.isDefinition, false);
});

test('cpp: bodyOpenOffset —— 类给了成员列表 `{` 的偏移但 body 为 null', () => {
  // 类体不是"函数体"，04 §4.4 归 nonFunctionBody；但 bodyOpenOffset 仍要给（上层切片用）。
  const source = 'class C {\n    int a;\n};\n';
  const raw = byName(source, 'C');
  assert.notEqual(raw?.bodyOpenOffset, null);
  assert.equal(source[raw?.bodyOpenOffset ?? 0], '{');
  assert.equal(raw?.body, null, '类体不是函数体');
});

test('cpp: signature —— 已 trim，且以 body 的 `{` 为界（不含函数体）', () => {
  const source = 'int Add(int a, int b)\n{\n    return a + b;\n}\n';
  const raw = byName(source, 'Add');
  assert.equal(raw?.signature, 'int Add(int a, int b)');
  assert.ok(!(raw?.signature ?? '').includes('return'), '签名不含函数体');
});

test('cpp: signature —— 剥块注释并折叠其留下的多余空格', () => {
  const source = 'static int /* block */ ReadBytes(int n) { return n; }\n';
  const raw = byName(source, 'ReadBytes');
  assert.equal(raw?.signature, 'static int ReadBytes(int n)');
  assert.ok(!(raw?.signature ?? '').includes('/*'), '签名里不得残留块注释');
});

test('cpp: endLine —— 多行函数体用 endPosition 行号；宏定义不多算一行', () => {
  const fnSource = 'int Long()\n{\n    One();\n    Two();\n}\n';
  const fn = byName(fnSource, 'Long');
  assert.equal(fn?.startLine, 1);
  assert.equal(fn?.endLine, 5, '结束行是 `}` 所在行');

  // 宏的 endPosition.column === 0 且跨行时，实现会把行号回退一行（见 toRawSymbol 注释）。
  const macroSource = '#define MULTI(a) \\\n    do_a(a); \\\n    do_b(a)\nint after;\n';
  const macro = byName(macroSource, 'MULTI');
  assert.equal(macro?.startLine, 1);
  assert.equal(macro?.endLine, 3, '宏定义结束行不含换行到下一行的那一行');
});

// ---------------------------------------------------------------------------
// 6. 模板 / 限定名：名字解析的冷门形态
// ---------------------------------------------------------------------------

test('cpp: 限定名 `Box<T>::Put` 判 method，scope=Box（template_type 作为限定前缀）', () => {
  const source = 'template <class T>\nvoid Box<T>::Put(T v) {}\n';
  const raw = byName(source, 'Put');
  assert.equal(raw?.name, 'Put', '裸名按最后一个 `::` 切开');
  assert.equal(raw?.scope, 'Box');
  assert.equal(raw?.inClassScope, true, '限定 declarator 的前缀是类作用域');
  assert.equal(raw?.kindTag, 'method');
});

test('cpp: 多层限定名 `A::B::f` 的 scope 是 A::B', () => {
  const source = 'void A::B::f() {}\n';
  const raw = byName(source, 'f');
  assert.equal(raw?.name, 'f');
  assert.equal(raw?.scope, 'A::B');
});

test('cpp: 模板别名 `template <class T> using Vec = T*;` 判 typedef', () => {
  const raw = byName('template <class T>\nusing Vec = T*;\n', 'Vec');
  assert.equal(raw?.kindTag, 'typedef');
  assert.equal(raw?.isDefinition, false);
});

test('cpp: operator 与析构函数的名字原样保留', () => {
  const source = 'class C {\npublic:\n    C& operator+=(int x);\n    ~C();\n};\n';
  const plus = byName(source, 'operator+=');
  assert.equal(plus?.kindTag, 'method');
  assert.equal(plus?.scope, 'C');

  const dtor = byName(source, '~C');
  assert.equal(dtor?.name, '~C');
  assert.equal(dtor?.kindTag, 'method');
});

test('cpp: operator_cast 取 `operator <目标类型>` 作为名字（有体时判 method）', () => {
  const source = 'class Booly {\npublic:\n    operator bool() const { return true; }\n};\n';
  const raw = byName(source, 'operator bool');
  assert.equal(raw?.name, 'operator bool', '只取到目标类型，不含参数与 const');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, true);
});

test('cpp: operator_cast 无体转换运算符（`operator bool() const;`）判 method', () => {
  // 曾经的实现 bug（本轮修复）：转换运算符的声明器是
  // `operator_cast → abstract_function_declarator`，不含 `function_declarator`；
  // `declaration` 容器又只在有体（`function_definition`）时兜底，所以无体版本落到
  // `declaration → constant`。这里改为真断言，不再 skip。
  const raw = byName('class Booly {\npublic:\n    operator bool() const;\n};\n', 'operator bool');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, false, '无体的纯声明不是 definition');
});
