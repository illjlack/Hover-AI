/**
 * 函数指针的 kind 判定（04 §2.2.2 第 1 条的边界）。
 *
 * 背景：`04 §2.2.2` 原文只写「节点含 function_declarator（或 pointer/reference 链）→
 * 函数类别」，没区分「函数声明」与「函数指针变量」。实测真实源码
 * `rs_system_properties.h:143` 的 `bool (*ComponentHybridSwitch)();` 被判成 `method`，
 * 模型会把一个可替换的回调槽位解释成「这个方法做某件事」。
 *
 * 本文件把两种形态的 AST 形状钉死（tree-sitter-cpp 0.23.4 实测）：
 *
 * | 源码 | declarator 链 |
 * |---|---|
 * | `void CalcOcclusion();` | `function_declarator → field_identifier` |
 * | `void (f)();` | `function_declarator → parenthesized → field_identifier` |
 * | `void (*cb)();` | `function_declarator → parenthesized → pointer → field_identifier` |
 * | `bool (*arr[3])();` | `function_declarator → parenthesized → pointer → array → name` |
 * | `void ((*f))();` | `function_declarator → parenthesized → parenthesized → pointer → name` |
 * | `void (*getHandler())(int);` | 外层 `function_declarator → parenthesized → pointer → 内层 function_declarator → name` |
 * | `int *f();` | `pointer_declarator → function_declarator → name` |
 *
 * 判据：沿名字链走，名字被 `pointer_declarator` / `reference_declarator` 包着 → 变量。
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
  const tree = syntax.parse(source, 'funcptr.cpp');
  assert.notEqual(tree, null, '应能解析 funcptr.cpp');
  if (tree === null) throw new Error('解析失败');
  return tree;
}

// ---------------------------------------------------------------------------
// 1. 类内：函数指针成员变量 → field；真函数声明/定义 → method
// ---------------------------------------------------------------------------

test('funcptr: 类内函数指针成员变量 → field（04 §2.2.2 的漏洞）', () => {
  const source = `namespace OHOS::Rosen {
struct GetComponentSwitch {
    ComponentEnableSwitch type;
    bool (*ComponentHybridSwitch)();
};
}
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'ComponentHybridSwitch');
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'field', '`bool (*f)();` 是成员变量，不是方法');
  assert.equal(raw?.isDefinition, false);
  assert.equal(raw?.scope, 'OHOS::Rosen::GetComponentSwitch');
});

test('funcptr: 类内函数指针成员变量（带参数）→ field', () => {
  // 真实源码 rs_hpae_ffrt_pattern_manager.h:60 的形态。
  const source = `struct HpaeFfrtPatternManager {
    void (*execute)(void*);
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'execute');
  assert.equal(raw?.kindTag, 'field');
  assert.equal(raw?.name, 'execute');
});

test('funcptr: 类内函数指针成员变量带初始化器 → field', () => {
  const source = `struct A {
    void (*cb)() = nullptr;
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'cb');
  assert.equal(raw?.kindTag, 'field');
  assert.equal(raw?.isDefinition, false);
});

test('funcptr: 函数指针数组（类内成员）→ field', () => {
  const source = `struct A {
    bool (*arr[3])();
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'arr');
  assert.equal(raw?.kindTag, 'field', '`bool (*arr[3])();` 是函数指针数组');
});

test('funcptr: 多层括号的函数指针成员 → field（不被 ((…)) 绕过）', () => {
  const source = `struct A {
    void ((*f))();
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'f');
  assert.equal(raw?.kindTag, 'field');
});

test('funcptr: 类内真函数声明 `void f();` → method', () => {
  const source = `struct A {
    void f();
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'f');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, false);
});

test('funcptr: 类内真函数定义 `void f() {}` → method 且 isDefinition', () => {
  const source = `struct A {
    void f() { }
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'f');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, true);
});

test('funcptr: 名字外多余括号的真函数 `void (f)();` → 仍是 method', () => {
  const source = `struct A {
    void (f)();
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'f');
  assert.equal(raw?.kindTag, 'method', '括号里没有指针，仍是函数声明');
});

test('funcptr: 返回指针的函数 `int *f();` → method（指针在函数声明器外层）', () => {
  const source = `struct A {
    int *f();
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'f');
  assert.equal(raw?.kindTag, 'method', '`int *f();` 是返回指针的函数，不是变量');
});

test('funcptr: 参数里写函数指针不影响外层是 method `void f(void (*cb)());`', () => {
  const source = `struct A {
    void f(void (*cb)());
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'f');
  assert.equal(raw?.kindTag, 'method', '参数里的函数指针不属于 f 的声明器名字链');
});

test('funcptr: 纯虚函数 `virtual void g() = 0;` → method', () => {
  const source = `struct A {
    virtual void g() = 0;
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'g');
  assert.equal(raw?.kindTag, 'method');
});

test('funcptr: operator() 与 operator== 不受影响 → method', () => {
  const source = `struct A {
    void operator()();
    bool operator==(const A&) const;
};
`;
  const node = parse(source).rootNode;
  assert.equal(findSymbolByName(node, source, 'operator()')?.kindTag, 'method');
  assert.equal(findSymbolByName(node, source, 'operator==')?.kindTag, 'method');
});

// ---------------------------------------------------------------------------
// 2. 陷阱：返回函数指针的函数 → 必须是 method，不能误判成 field
// ---------------------------------------------------------------------------

test('funcptr: `void (*getHandler())(int);` 是返回函数指针的函数 → method', () => {
  const source = `struct A {
    void (*getHandler())(int);
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'getHandler');
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'method', '外层 function_declarator 的名字前有指针，但声明的确实是函数');
});

test('funcptr: 自由函数返回函数指针 → function', () => {
  const source = `namespace N {
void (*getHandler())(int);
}
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'getHandler');
  assert.equal(raw?.kindTag, 'function');
  assert.equal(raw?.scope, 'N');
});

test('funcptr: 返回函数指针函数的定义（带体）→ function 且 isDefinition', () => {
  const source = `void (*getHandler())(int)
{
    return nullptr;
}
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'getHandler');
  assert.equal(raw?.kindTag, 'function');
  assert.equal(raw?.isDefinition, true);
});

// ---------------------------------------------------------------------------
// 3. 类型别名：using / typedef 两种写法都必须是 typedef
// ---------------------------------------------------------------------------

test('funcptr: `using X = void(*)(…)` → typedef', () => {
  // 真实源码 rs_system_properties.h:146。
  const source = `namespace OHOS::Rosen {
using OnSystemPropertyChanged = void(*)(const char*, const char*, void*);
}
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'OnSystemPropertyChanged');
  assert.equal(raw?.kindTag, 'typedef', 'using 函数指针类型是类型别名，不是方法');
});

test('funcptr: `typedef void (*Y)();`（老写法）→ typedef', () => {
  const source = `typedef void (*Callback)();
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'Callback');
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'typedef', 'typedef 函数指针类型是类型别名，不是方法');
  assert.equal(raw?.name, 'Callback');
});

test('funcptr: `typedef void Callback();`（函数类型别名）→ typedef', () => {
  const source = `typedef void Callback();
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'Callback');
  assert.equal(raw?.kindTag, 'typedef');
});

// ---------------------------------------------------------------------------
// 4. 自由函数指针变量（namespace / 文件作用域）→ constant
// ---------------------------------------------------------------------------

test('funcptr: namespace 内函数指针变量 → constant（declaration 的既有映射）', () => {
  // 与 `declaration` 的其它变量一致（02 §1.10 里 variable / constant 同为 kind=8）。
  const source = `namespace N {
void (*handler)(int);
}
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'handler');
  assert.equal(raw?.kindTag, 'constant');
  assert.equal(raw?.scope, 'N');
});

test('funcptr: 文件作用域函数指针变量 → constant', () => {
  const source = `static void (*g_handler)(int);
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'g_handler');
  assert.equal(raw?.kindTag, 'constant');
  assert.equal(raw?.scope, null);
});

// ---------------------------------------------------------------------------
// 5. 行内定位（用户实际悬停走的路径）
// ---------------------------------------------------------------------------

test('funcptr: 悬停在函数指针成员那一行 → field（端到端形状）', () => {
  const source = `namespace OHOS::Rosen {
struct GetComponentSwitch {
    ComponentEnableSwitch type;
    bool (*ComponentHybridSwitch)();
};
}
`;
  // 第 4 行就是函数指针成员。
  const raw = findSymbolAt(parse(source).rootNode, source, 4);
  assert.equal(raw?.name, 'ComponentHybridSwitch');
  assert.equal(raw?.kindTag, 'field');
});

// ---------------------------------------------------------------------------
// 6. 转换运算符 `operator T()`：声明器是 `operator_cast`，不是 `function_declarator`
// ---------------------------------------------------------------------------
//
// 实测 AST（tree-sitter-cpp 0.23.4）：四种写法的 declarator 字段**完全相同**，都是
// `operator_cast → abstract_function_declarator`，差异只在父节点与额外子节点：
//
// | 源码 | 父节点 | 额外子节点 |
// |---|---|---|
// | `operator bool() const;` | `declaration` | — |
// | `operator bool() const { … }` | `function_definition` | `body` |
// | `virtual operator double() const = 0;` | `declaration` | `default_value: 0` |
// | `explicit operator int() const;` | `declaration` | `explicit_function_specifier` |
// | `operator long() const = delete;` | `declaration` | `default_value: delete_expression` |
//
// 类外的定义 `Widget::operator bool() const { … }` 是
// `qualified_identifier → operator_cast`。
//
// 对照组：`operator=` / `operator()` 是 `operator_name`（在 `function_declarator` 下），
// 与 `operator_cast` 是**两种不同节点**，走的是完全不同的判据。

test('opcast: 无体转换运算符 `operator bool() const;` → method', () => {
  const source = `class W {
public:
    operator bool() const;
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'operator bool');
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'method', '无体转换运算符是成员函数声明，不是常量');
  assert.equal(raw?.isDefinition, false);
  assert.equal(raw?.scope, 'W');
});

test('opcast: 纯虚转换运算符 `virtual operator double() const = 0;` → method', () => {
  const source = `class W {
public:
    virtual operator double() const = 0;
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'operator double');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, false);
});

test('opcast: `explicit operator int() const;` → method（explicit 不改节点结构）', () => {
  const source = `class W {
public:
    explicit operator int() const;
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'operator int');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, false);
});

test('opcast: `operator long() const = delete;` → method（是声明，不是定义）', () => {
  const source = `class W {
public:
    operator long() const = delete;
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'operator long');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, false);
});

test('opcast: 有体转换运算符 → method 且 isDefinition（回归，不能改坏）', () => {
  const source = `class W {
public:
    operator bool() const { return true; }
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'operator bool');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, true);
});

test('opcast: 类外定义 `Widget::operator bool() const { … }` → method', () => {
  // 声明器是 `qualified_identifier → operator_cast`，不是顶层 `operator_cast`。
  const source = `Widget::operator bool() const
{
    return true;
}
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'operator bool');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, true);
  assert.equal(raw?.scope, 'Widget');
});

test('opcast: namespace 作用域的转换运算符声明 → function（不是 method）', () => {
  const source = `namespace N {
operator bool() const;
}
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'operator bool');
  assert.equal(raw?.kindTag, 'function');
  assert.equal(raw?.scope, 'N');
});

test('opcast: `operator=` / `operator()` / `operator==`（operator_name）仍是 method', () => {
  // 这三种不是转换运算符，节点是 `operator_name`；确保新判据没有把它们卷进来。
  const source = `class W {
public:
    W& operator=(const W&);
    int operator()(int);
    bool operator==(const W&) const;
};
`;
  const node = parse(source).rootNode;
  for (const name of ['operator=', 'operator()', 'operator==']) {
    const raw = findSymbolByName(node, source, name);
    assert.equal(raw?.kindTag, 'method', `${name} 是重载运算符成员函数`);
    assert.equal(raw?.isDefinition, false);
  }
});

test('opcast: 普通无体成员函数 `void RealMethod();` 仍是 method（回归）', () => {
  const source = `class W {
public:
    operator bool() const;
    void RealMethod();
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'RealMethod');
  assert.equal(raw?.kindTag, 'method');
});

test('opcast: 参数里出现 `operator bool` 不会让外层函数变成转换运算符', () => {
  // 只沿名字链扫，不看 `parameters`。
  const source = `class W {
public:
    void takes(operator bool);
};
`;
  const raw = findSymbolByName(parse(source).rootNode, source, 'takes');
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.isDefinition, false);
});

test('opcast: 悬停在无体转换运算符那一行 → method（端到端形状）', () => {
  const source = `class W {
public:
    operator bool() const;
    void After();
};
`;
  const root = parse(source).rootNode;
  const at3 = findSymbolAt(root, source, 3);
  assert.equal(at3?.name, 'operator bool');
  assert.equal(at3?.kindTag, 'method');
  // 下一行的普通方法不能被上一行的符号吞掉。
  const at4 = findSymbolAt(root, source, 4);
  assert.equal(at4?.name, 'After');
});
