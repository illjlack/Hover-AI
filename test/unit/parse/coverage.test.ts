/**
 * `parse/` 三件套的补洞用例：函数覆盖率为 0 的那批分支，以及只有真实源码才有的形态。
 *
 * 这个文件补的是 T22 覆盖率缺口（`cpp.ts` 41% / `extract.ts` 29% / `treesitter.ts` 34% → 函数覆盖 0%）。
 * 选取原则：**只测真的有行为差异的路径**，凑行数没有意义。
 *
 * 三块：
 * 1. `cpp.ts` 的 declarator 变体（operator / 析构 / 模板 / 限定名 / 属性 / try 体）；
 * 2. `extract.ts` 的关键字与切点工具的边界（注释 / 字符串 / 块注释里的 return）；
 * 3. `treesitter.ts` 的失败路径（不支持的扩展名、dispose 之后、资源缺失时的中文报错）。
 *
 * 真实源码路径只读；缺失时用例显式跳过。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { findSymbolAt, findSymbolByName } from '../../../src/core/parse/cpp.ts';
import { extractSymbol, nonFunctionBody, truncateBody } from '../../../src/core/parse/extract.ts';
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

/** 解析一段内联源码（`relPath` 决定语言）。 */
function parse(source: string, relPath = 'sample.cpp') {
  const tree = syntax.parse(source, relPath);
  assert.notEqual(tree, null, `应能解析 ${relPath}`);
  return tree;
}

// ---------------------------------------------------------------------------
// 1. declarator 变体：名字解析必须覆盖 cpp grammar 的全部具名形态
// ---------------------------------------------------------------------------

test('cpp: operator_cast 取 `operator <类型>` 作为名字（不含参数与限定符）', () => {
  const source = `namespace N {
struct Booly {
    operator bool() const { return true; }
};
}
`;
  const tree = parse(source);
  assert.notEqual(tree, null);
  if (tree === null) return;
  const raw = findSymbolAt(tree.rootNode, source, 3);
  assert.notEqual(raw, null);
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.name, 'operator bool');
  assert.equal(raw?.scope, 'N::Booly');
});

test('cpp: operator_name 与 destructor_name 原样保留（`operator+` / `~C`）', () => {
  const source = `namespace N {
class C {
public:
    C& operator+=(int x) { return *this; }
    ~C() {}
};
}
`;
  const tree = parse(source);
  assert.notEqual(tree, null);
  if (tree === null) return;
  const plus = findSymbolAt(tree.rootNode, source, 4);
  assert.equal(plus?.name, 'operator+=');
  assert.equal(plus?.kindTag, 'method');
  const dtor = findSymbolAt(tree.rootNode, source, 5);
  assert.equal(dtor?.name, '~C');
});

test('cpp: 模板函数的模板头行落到真正的函数符号上', () => {
  const source = `template <typename T>
T Twice(T v)
{
    return v + v;
}
`;
  const tree = parse(source);
  assert.notEqual(tree, null);
  if (tree === null) return;
  // 第 1 行是模板头，不在 function_definition 范围内 → 走 firstNameableChild 分支。
  const raw = findSymbolAt(tree.rootNode, source, 1);
  assert.equal(raw?.name, 'Twice');
  assert.equal(raw?.kindTag, 'function');
});

test('cpp: try 体的函数（`void f() try { } catch (...) { }`）能取到体', () => {
  const source = `void Risky()
try {
    DoWork();
} catch (...) {
    Handle();
}
`;
  const tree = parse(source);
  assert.notEqual(tree, null);
  if (tree === null) return;
  const raw = findSymbolAt(tree.rootNode, source, 3);
  assert.equal(raw?.name, 'Risky');
  assert.equal(raw?.kindTag, 'function');
  assert.equal(raw?.isDefinition, true);
  assert.ok((raw?.body ?? '').includes('DoWork();'), 'try 体的内容要在 body 里');
});

test('cpp: 无 declarator 的 declaration（只声明类型）落到 named specifier', () => {
  const source = `struct OnlyType { int a; };
`;
  const tree = parse(source);
  assert.notEqual(tree, null);
  if (tree === null) return;
  const raw = findSymbolByName(tree.rootNode, source, 'OnlyType');
  assert.equal(raw?.kindTag, 'struct');
});

test('cpp: 匿名 struct 不贡献作用域层级，但成员仍是 method', () => {
  const source = `struct {
    void Inner() { }
} anonInstance;
`;
  const tree = parse(source);
  assert.notEqual(tree, null);
  if (tree === null) return;
  const inner = findSymbolByName(tree.rootNode, source, 'Inner');
  assert.equal(inner?.kindTag, 'method', '匿名 struct 里的成员仍是成员函数');
  assert.equal(inner?.scope, null, '匿名 struct 没有名字，不产生 `::` 空段');
});

test('cpp: static 自由函数与普通自由函数在顶层都判 function', () => {
  const source = `static int HelperA() { return 1; }
int HelperB() { return 2; }
namespace N { static int HelperC() { return 3; } }
`;
  const tree = parse(source);
  assert.notEqual(tree, null);
  if (tree === null) return;
  for (const [name, scope] of [
    ['HelperA', null],
    ['HelperB', null],
    ['HelperC', 'N'],
  ] as const) {
    const raw = findSymbolByName(tree.rootNode, source, name);
    assert.equal(raw?.kindTag, 'function', `${name} 是自由函数`);
    assert.equal(raw?.scope, scope, `${name} 的 scope`);
  }
});

// ---------------------------------------------------------------------------
// 2. 截断工具：注释 / 字符串里的关键字不参与统计
// ---------------------------------------------------------------------------

test('extract: 行注释里的 return/throw 不计入 K', () => {
  const lines = [''];
  for (let i = 1; i < 100; i++) {
    lines.push(i === 45 ? '    // return x;' : `    step${i}();`);
  }
  lines.push('');
  const r = truncateBody(lines.join('\n'), 'full');
  assert.equal(r.truncation?.returns, 0);
});

test('extract: 字符串字面量里的 return/throw 与引号内的 // 不被当成代码', () => {
  const lines = [''];
  for (let i = 1; i < 100; i++) {
    lines.push(i === 45 ? '    Log("return soon");' : `    step${i}();`);
  }
  lines.push('');
  const r = truncateBody(lines.join('\n'), 'full');
  assert.equal(r.truncation?.returns, 0);
});

test('extract: 单行的块注释里的 return 不计入 K', () => {
  const lines = [''];
  for (let i = 1; i < 100; i++) {
    lines.push(i === 45 ? '    /* return soon */ DoIt();' : `    step${i}();`);
  }
  lines.push('');
  const r = truncateBody(lines.join('\n'), 'full');
  assert.equal(r.truncation?.returns, 0);
});

test('extract: 一行里出现多次 return/throw 只计 1 处（按行计）', () => {
  const lines = [''];
  for (let i = 1; i < 100; i++) {
    lines.push(i === 45 ? '    if (x) return 1; else throw 2;' : `    step${i}();`);
  }
  lines.push('');
  const r = truncateBody(lines.join('\n'), 'full');
  assert.equal(r.truncation?.returns, 1);
});

test('extract: 转义引号不破坏字符串识别（`\\"` 之后的关键字仍在字符串内）', () => {
  const lines = [''];
  for (let i = 1; i < 100; i++) {
    lines.push(i === 45 ? '    Log("say \\"return\\" now");' : `    step${i}();`);
  }
  lines.push('');
  const r = truncateBody(lines.join('\n'), 'full');
  assert.equal(r.truncation?.returns, 0);
});

// ---------------------------------------------------------------------------
// 3. 非函数符号的 code_body（04 §4.4）：field / typedef / enumerator / namespace
// ---------------------------------------------------------------------------

test('extract: field 的 code_body 取相邻同级字段，注释行不计数', () => {
  const source = `struct S {
    int a;
    int b;

    int target;
    // 注释行不参与
    int c;
    int d;
    int e;
};
`;
  const tree = parse(source);
  assert.notEqual(tree, null);
  if (tree === null) return;
  const raw = findSymbolByName(tree.rootNode, source, 'target');
  assert.notEqual(raw, null);
  if (raw === null) return;
  assert.equal(raw.kindTag, 'field');
  const body = nonFunctionBody(raw, source, 'field') ?? '';
  const lines = body.split('\n');
  assert.ok(lines.includes('    int target;'), '必须含自身声明行');
  assert.ok(!body.includes('// 注释行不参与'), '注释行不算同层字段');
  // 「声明行 + 相邻 3 个字段」的上限是 4 行（04 §4.4）。
  assert.ok(lines.length <= 4, `field 的 code_body 不得多于 4 行，实际 ${lines.length}`);
  assert.ok(lines.length >= 2, '两侧有同级字段时应当取到邻居');
});

test('extract: typedef / enumerator / namespace 的 code_body', () => {
  const source = `namespace Demo {
enum Color {
    RED = 1,
    GREEN = 2,
};
typedef unsigned long Handle;

void Run() { }
}
`;
  const tree = parse(source);
  assert.notEqual(tree, null);
  if (tree === null) return;

  const td = findSymbolByName(tree.rootNode, source, 'Handle');
  assert.notEqual(td, null);
  assert.equal(nonFunctionBody(td!, source, 'typedef'), 'typedef unsigned long Handle;');

  const en = findSymbolByName(tree.rootNode, source, 'GREEN');
  assert.notEqual(en, null);
  assert.equal(nonFunctionBody(en!, source, 'enumerator'), '    GREEN = 2,');

  const ns = findSymbolByName(tree.rootNode, source, 'Demo');
  assert.notEqual(ns, null);
  // namespace 有专门的 `case 'namespace'`：声明行 + 摘要，**不给整段定义**
  // （P0 修复，见 extract-namespace.test.ts 的真实文件验收）。
  const nsBody = nonFunctionBody(ns!, source, 'namespace') ?? '';
  assert.ok(nsBody.startsWith('namespace Demo {'));
  assert.ok(nsBody.includes('// 命名空间共 9 行，含 3 个顶层声明'), `摘要行必须如实写行数/声明数：${JSON.stringify(nsBody)}`);
  assert.ok(nsBody.includes('// enum Color'), '摘要应列出顶层 enum');
  assert.ok(nsBody.includes('// typedef unsigned long Handle;'), '摘要应列出顶层 typedef');
  assert.ok(nsBody.includes('// void Run()'), '摘要应列出顶层函数签名');

  // unknown 走 default 分支：短定义给整段，单行给单行。
  const run = findSymbolByName(tree.rootNode, source, 'Run');
  assert.notEqual(run, null);
  assert.equal(nonFunctionBody(run!, source, 'unknown'), 'void Run() { }');
});

test('extract: class 的声明行跨行到 `;` 为止（前向声明不吞后续代码）', () => {
  const source = `class Forward;
class Real {
public:
    using Alias = int;
    void Go();
};
`;
  const tree = parse(source);
  assert.notEqual(tree, null);
  if (tree === null) return;
  const fwd = findSymbolByName(tree.rootNode, source, 'Forward');
  assert.notEqual(fwd, null);
  const body = nonFunctionBody(fwd!, source, 'class') ?? '';
  assert.equal(body, 'class Forward;', '前向声明只给那一行');
  assert.ok(!body.includes('Real'), '不得吞掉下一个类');

  const real = findSymbolByName(tree.rootNode, source, 'Real');
  assert.notEqual(real, null);
  const realBody = nonFunctionBody(real!, source, 'class') ?? '';
  assert.ok(realBody.includes('Alias'), '`using` 别名要进成员清单');
  assert.ok(realBody.includes('Go'), '成员函数名要进成员清单');
});

// ---------------------------------------------------------------------------
// 4. treesitter：不支持的扩展名 / dispose 之后 / 语言缺失
// ---------------------------------------------------------------------------

test('treesitter: 未支持的扩展名返回 null（不抛错）', () => {
  assert.equal(syntax.parse('x = 1\n', 'notes.txt'), null);
  assert.equal(syntax.parse('x = 1\n', 'noext'), null);
});

test('treesitter: `.h` 走 cpp、`.c` 走 c、`.ets` 走 typescript、`.ts` 走 typescript', () => {
  // 只有 grammar 加载成功并 setLanguage 才会产出对应语言的根节点形状。
  const cppTree = syntax.parse('class A { int x; };\n', 'a.h');
  assert.equal(cppTree?.rootNode.type, 'translation_unit');
  assert.equal(cppTree?.rootNode.namedChildren[0]?.type, 'class_specifier');

  const cTree = syntax.parse('struct S { int x; };\n', 'a.c');
  assert.equal(cTree?.rootNode.namedChildren[0]?.type, 'struct_specifier');

  const etsTree = syntax.parse('const a = 1;\n', 'a.ets');
  assert.equal(etsTree?.rootNode.type, 'program');

  const tsTree = syntax.parse('const a = 1;\n', 'a.ts');
  assert.equal(tsTree?.rootNode.type, 'program');
});

test('treesitter: dispose 之后 parse 一律返回 null', async () => {
  // 用独立实例，避免影响共享的 syntax（Parser.init 是进程级单例，可重复 init）。
  const local = await initSyntax(REPO_ROOT);
  assert.equal(local.parse('int f() { return 1; }\n', 'x.cpp')?.rootNode.type, 'translation_unit');
  local.dispose();
  assert.equal(local.parse('int f() { return 1; }\n', 'x.cpp'), null);
  // 二次 dispose 是幂等的。
  local.dispose();
});

test('treesitter: 资源缺失时给中文错误并说明修复方式', async () => {
  await assert.rejects(
    () => initSyntax('/nonexistent-hover-ai-build-dir'),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(
        err.message.includes('找不到 tree-sitter'),
        `错误信息应说明找不到什么，实际：${err.message}`,
      );
      assert.ok(err.message.includes('npm run build'), '应给出修复方式');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 4. 真实源码：非函数符号的 code_body 与 extractSymbol 的完整字段
// ---------------------------------------------------------------------------

const PIPELINE_DIR = '/home/developer/L2/source/foundation/graphic/graphic_2d/rosen/modules/render_service_base/src/pipeline';

test('真实源码：rs_occlusion_config.cpp 的其余成员函数也都解析正确', (t) => {
  const path = join(PIPELINE_DIR, 'rs_occlusion_config.cpp');
  if (!existsSync(path)) return t.skip('真实源码不存在');
  const source = readFileSync(path, 'utf8');
  const tree = syntax.parse(source, path);
  assert.notEqual(tree, null);
  if (tree === null) return;

  const expected = [
    ['GetInstance', 19, 23],
    ['IsLeashWindow', 25, 28],
    ['IsStartingWindow', 30, 33],
    ['IsAlphaWindow', 35, 43],
  ] as const;
  for (const [name, start, end] of expected) {
    const raw = findSymbolAt(tree.rootNode, source, start);
    assert.equal(raw?.name, name);
    assert.equal(raw?.kindTag, 'method');
    assert.equal(raw?.startLine, start);
    assert.equal(raw?.endLine, end);
    assert.ok((raw?.body ?? '').length > 0);
  }
});

test('真实头文件：非函数符号（class / static 成员）的 code_body 走 §4.4', (t) => {
  const path = '/home/developer/L2/source/foundation/graphic/graphic_2d/rosen/modules/render_service/core/pipeline/main_thread/rs_main_thread.h';
  if (!existsSync(path)) return t.skip('真实源码不存在');
  const source = readFileSync(path, 'utf8');
  const tree = syntax.parse(source, path);
  assert.notEqual(tree, null);
  if (tree === null) return;

  const cls = findSymbolByName(tree.rootNode, source, 'RSMainThread');
  assert.notEqual(cls, null);
  if (cls === null) return;
  const body = nonFunctionBody(cls, source, 'class');
  assert.notEqual(body, null);
  assert.ok((body ?? '').includes('class RSMainThread'), '类声明行必须在');
  assert.ok((body ?? '').includes('// 本类成员'), '成员名清单必须在');
  assert.ok(!(body ?? '').includes('{'), '不得给完整类体');
});

test('真实源码：一个长函数走四档截断，codeBody 与 truncation 自洽', (t) => {
  const path = '/home/developer/L2/source/foundation/graphic/graphic_2d/rosen/modules/render_service/core/pipeline/main_thread/rs_main_thread.cpp';
  if (!existsSync(path)) return t.skip('真实源码不存在');
  const source = readFileSync(path, 'utf8');
  // L521 `RSMainThread::Init` 有 300+ 行，必进「前 20 + 摘要 + 后 10」档。
  const ctx = extractSymbol(source, 'rs_main_thread.cpp', 521, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  assert.equal(ctx?.kind, 'method');
  const codeBody = ctx?.codeBody ?? '';
  assert.ok(codeBody.includes('[已截断]'), '长函数必须截断');
  assert.ok(codeBody.includes('[结构摘要]'), '201–500 档必须有结构摘要');
  const marker = codeBody.split('\n').find((line) => line.startsWith('// [已截断] '));
  const parsed = /已省略 (\d+) 行，共 (\d+) 行；省略区间含 (\d+) 处 return\/throw$/.exec(marker ?? '');
  assert.notEqual(parsed, null, `标记格式必须逐字匹配，实际：${marker}`);
  const note = `函数体已截断（省略 ${parsed?.[1]} 行，共 ${parsed?.[2]} 行）`;
  assert.ok(
    ctx?.degraded?.notes?.includes(note),
    `B 族必须与 A 族逐字相同，实际：${JSON.stringify(ctx?.degraded?.notes)}`,
  );
});
