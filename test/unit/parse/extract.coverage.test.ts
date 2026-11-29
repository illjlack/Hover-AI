/**
 * `parse/extract.ts` 的覆盖补齐：切点回退的远距离分支、结构摘要的条件形态、
 * `nonFunctionBody` 的每个 kind、`memberNameFromLine` 的各种成员写法、
 * `siblingSymbols` / `fileHeaderComment` 的边界，以及 `extractSymbol` 的降级构造。
 *
 * 只补 `extract.test.ts` / `truncate.test.ts` / `coverage.test.ts` 没走到、且**行为有差异**
 * 的路径。不重复已有的四档边界（79/80/81、200/201、500/501、2000/2001）与 brief 长度规则。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { extractSymbol, nonFunctionBody, truncateBody } from '../../../src/core/parse/extract.ts';
import { findSymbolByName } from '../../../src/core/parse/cpp.ts';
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

function byName(source: string, name: string) {
  const tree = syntax.parse(source, 'sample.cpp');
  assert.notEqual(tree, null);
  if (tree === null) throw new Error('unreachable');
  return findSymbolByName(tree.rootNode, source, name);
}

/** 造 `n` 行 body；`marks` 用下标覆盖特定行内容。 */
function makeLines(n: number, marks: Record<number, string> = {}): string[] {
  const lines: string[] = [];
  for (let i = 0; i < n; i++) lines.push(marks[i] ?? `  cont${i}`);
  return lines;
}

// ---------------------------------------------------------------------------
// 1. 切点回退：预算内找不到时走「远距离」分支
// ---------------------------------------------------------------------------

test('truncateBody: 5 行预算内无任何合法切点时，前段向远处找完整语句收尾（far fallback）', () => {
  // 201–500 档，名义前段 20 行。第 15–19 行都以 `cont` 结尾（不是语句收尾、也不是空行），
  // 逼 `backToLegalCut` 走出 5 行预算；远处只有「以 `;` 结尾」的兜底切点。
  const lines = makeLines(300);
  for (let i = 0; i < 15; i++) lines[i] = `  done${i};`;
  const r = truncateBody(lines.join('\n'), 'full');
  assert.notEqual(r.truncation, null);
  // 前段回退到第 15 行之后（第一个不满足条件的行之前），省略数随之变大。
  assert.equal(r.truncation?.total, 300);
  assert.ok((r.truncation?.omitted ?? 0) > 280, `N 应反映远距离回退，实际 ${r.truncation?.omitted}`);
  // 被保留的前段必须都是完整语句（以 `;` 结尾），不含半截 `cont`。
  const head = r.codeBody.split('\n').slice(0, 15);
  assert.ok(head.every((line) => line.trimEnd().endsWith(';')), `前段必须停在完整语句后：${JSON.stringify(head)}`);
});

test('truncateBody: 5 行预算内无合法切点时，后段向远处找（forward far fallback）', () => {
  // 名义后段起点 290，290–295 都不是合法切点；远处第一个合法点是 296（前一行
  // `done295;` 是完整语句）。排列顺序是「标记 → 结构摘要块 → 后段」（见
  // `truncateBody` 档 3 的 codeBody 拼装），所以后段之前一定夹着摘要结束标记。
  const lines = makeLines(300);
  for (let i = 295; i < 300; i++) lines[i] = `  done${i};`;
  const r = truncateBody(lines.join('\n'), 'full');
  assert.notEqual(r.truncation, null);
  const bodyLines = r.codeBody.split('\n');
  // 标记已改为不含产品名的 `// [已截断]` / `// [结构摘要…]`（2026-11-29，避免术语表反向命中）。
  const tail = bodyLines.filter((line) => !/^\/\/ \[(已截断|结构摘要)/.test(line));
  // 前段整段（0–19）都没有合法切点 → 一行都不给（§4.7：绝不截在不完整位置）；
  // 后段从 296 起，只有 296–299 这 4 行完整语句。
  assert.deepEqual(
    tail,
    ['  done296;', '  done297;', '  done298;', '  done299;'],
    `只应保留可完整切出的后段：${JSON.stringify(bodyLines)}`,
  );
  assert.ok(
    !bodyLines.some((line) => /(?:^|\s)cont\d/.test(line)),
    '半截的 cont 行一行都不能留（前段、摘要、后段都不行）',
  );
  assert.equal(r.truncation?.total, 300);
});

// ---------------------------------------------------------------------------
// 2. 结构摘要：条件表达式（if / for / while / switch）的边界
// ---------------------------------------------------------------------------

test('truncateBody: 结构摘要对跨行 / 空 / 超长条件的降级（(...) / 截断）', () => {
  // 300 行 → 201–500 档，会生成结构摘要块。
  const lines = makeLines(300, {
    // 跨行条件（没闭合括号）：给 `(...)`。
    5: '  if (a && b',
    // 空条件：给 `(...)`。
    6: '  if ()',
    // 超长条件：截到 100 字符，不加省略号。
    7: `  while (${'cond && '.repeat(30)}last)`,
    // 缩进 > 4：不参与骨架。
    8: '        if (deeplyIndented)',
    // 非控制关键字：不进骨架，只可能进调用链。
    9: '  return helper();',
  });
  const r = truncateBody(lines.join('\n'), 'full');
  const summary = r.codeBody.split('\n').filter((line) => !line.startsWith('  ') && line !== '');
  const joined = summary.join('\n');
  assert.ok(joined.includes('if (...)'), `跨行/空条件折叠成 (...)：\n${joined}`);
  assert.ok(joined.includes('while ('), 'while 应进骨架');
  assert.ok(!joined.includes('deeplyIndented'), '缩进 > 4 的行不进骨架');
  // 超长条件被截到 100 字符以内（含外层括号）。
  const whileLine = summary.find((line) => line.startsWith('while '));
  assert.notEqual(whileLine, undefined);
  assert.ok((whileLine?.length ?? 0) < 120, `超长条件应被截断，实际长度 ${whileLine?.length}`);
});

test('truncateBody: 结构摘要的被调链去重、且排除控制流关键字', () => {
  const lines = makeLines(300, {
    5: '  if (Ready()) { Alpha(); }',
    6: '  Beta()->Gamma();',
    7: '  Alpha();',
    // `sizeof(` / `return(` 这类不能算成被调链。
    8: '  x = sizeof(y);',
  });
  const r = truncateBody(lines.join('\n'), 'full');
  const bodyLines = r.codeBody.split('\n');
  const start = bodyLines.findIndex((line) => line.startsWith('// [结构摘要]'));
  const end = bodyLines.findIndex((line) => line === '// [结构摘要结束]');
  assert.ok(start >= 0 && end > start, `必须生成结构摘要块：${JSON.stringify(bodyLines)}`);
  // 只检查摘要块本身：前段 20 行里也有 `x = sizeof(y);`，那是原文，不算"被调链"。
  const summary = bodyLines.slice(start + 1, end);
  // 控制流骨架在前：`if (Ready()) { Alpha(); }` 的条件括号完整且很短，原样折叠成 `if (Ready())`。
  assert.deepEqual(summary.slice(0, 1), ['if (Ready())'], `控制流骨架在前：${JSON.stringify(summary)}`);
  // 被调链：`Ready`（条件里）、`Alpha`（去重后只 1 次）、`Beta` + `Gamma`（`->` 拆链）。
  const calls = summary.slice(1);
  assert.deepEqual(calls, ['Ready', 'Alpha', 'Beta', 'Gamma'], `被调链去重与拆链：${JSON.stringify(calls)}`);
  assert.ok(!summary.includes('sizeof'), 'sizeof 在 NON_CALL_WORDS 里，不得作为被调链');
  // `if` 只作为骨架出现一次，且形态是 `if (…)`，不会作为被调链出现。
  assert.equal(summary.filter((item) => item === 'if (Ready())').length, 1, 'if 只进骨架一次');
});

// ---------------------------------------------------------------------------
// 3. nonFunctionBody：每种 kind 的 code_body 形状
// ---------------------------------------------------------------------------

test('extract: nonFunctionBody —— struct / union 也只给声明行 + 成员名（不给完整类体）', () => {
  // 04 §4.4 的表明确要求 class/struct/union 给「声明行 + 成员名清单」，不给完整类体。
  // 成员扫描从 `{` 所在行的下一行开始（classBody 的 braceLine），因此 fixture 必须
  // 是多行体——单行 `struct P { int x; };` 的成员全在 `{` 那一行，扫不到。
  for (const [source, name, kind, head, members] of [
    ['struct P {\n    int x;\n    int y;\n};\n', 'P', 'struct', 'struct P', 'x, y'],
    ['union V {\n    int i;\n    float f;\n};\n', 'V', 'union', 'union V', 'i, f'],
  ] as const) {
    const raw = byName(source, name);
    assert.notEqual(raw, null);
    if (raw === null) continue;
    const body = nonFunctionBody(raw, source, kind) ?? '';
    assert.ok(body.includes(head), `${kind} 声明行必须在`);
    assert.ok(body.includes(`// 本类成员：${members}`), `${kind} 要给成员名清单：${JSON.stringify(body)}`);
    assert.ok(!body.includes('{'), `${kind} 不给完整类体（含花括号）`);
  }
});

test('extract: nonFunctionBody —— enum 给完整定义（含每个枚举值）', () => {
  const source = 'enum Color {\n    RED = 1,\n    GREEN = 2,\n};\n';
  const raw = byName(source, 'Color');
  assert.notEqual(raw, null);
  if (raw === null) return;
  const body = nonFunctionBody(raw, source, 'enum') ?? '';
  assert.ok(body.includes('RED = 1') && body.includes('GREEN = 2'));
});

test('extract: nonFunctionBody —— namespace 给声明行 + 摘要，不给整段定义', () => {
  // P0 修复：namespace 不再走 `default` 的整段切片（真实树上会把 200k 字命名空间
  // 塞进 prompt，见 extract-namespace.test.ts）。小命名空间也一律给「声明行 + 摘要」。
  const source = 'namespace Demo {\nint Run() { return 1; }\n}\n';
  const raw = byName(source, 'Demo');
  assert.notEqual(raw, null);
  if (raw === null) return;
  const body = nonFunctionBody(raw, source, 'namespace') ?? '';
  assert.ok(body.startsWith('namespace Demo {'), `声明行必须在：${JSON.stringify(body)}`);
  // 顶层声明数如实写出来；`Run` 的签名以注释形式出现在摘要里（不是原样代码）。
  assert.ok(body.includes('// 命名空间共 3 行，含 1 个顶层声明'), `摘要行必须在：${JSON.stringify(body)}`);
  assert.ok(body.includes('// int Run()'), `摘要里应列出顶层函数签名：${JSON.stringify(body)}`);
});

test('extract: nonFunctionBody —— macro 只跟进尾部 `\\` 续行，遇到普通行就停', () => {
  const source = '#define PAIR(a, b) \\\n    first(a); \\\n    second(b)\nint after;\n';
  const raw = byName(source, 'PAIR');
  assert.notEqual(raw, null);
  if (raw === null) return;
  const body = nonFunctionBody(raw, source, 'macro') ?? '';
  assert.equal(body, '#define PAIR(a, b) \\\n    first(a); \\\n    second(b)');
  assert.ok(!body.includes('int after'), '续行结束后不能吞掉后面的代码');
});

test('extract: nonFunctionBody —— constant / enumerator / typedef 各给对应行', () => {
  const source = 'const int kLimit = 10;\nenum E {\n    RED\n};\ntypedef unsigned long Handle;\n';
  const limit = byName(source, 'kLimit');
  assert.notEqual(limit, null);
  if (limit === null) return;
  assert.equal(nonFunctionBody(limit, source, 'constant'), 'const int kLimit = 10;');

  const red = byName(source, 'RED');
  assert.notEqual(red, null);
  if (red === null) return;
  // enumerator 给所在 enum 的值行（含缩进），不是 `enum E { RED }` 整行。
  assert.equal(nonFunctionBody(red, source, 'enumerator'), '    RED');

  const handle = byName(source, 'Handle');
  assert.notEqual(handle, null);
  if (handle === null) return;
  assert.equal(nonFunctionBody(handle, source, 'typedef'), 'typedef unsigned long Handle;');
});

// ---------------------------------------------------------------------------
// 4. memberNameFromLine：classBody 里成员名的各种写法
// ---------------------------------------------------------------------------

test('extract: classBody 成员名覆盖构造/析构/数组/using/friend/static 等写法', () => {
  const source = `class Big {
public:
    Big();
    virtual ~Big();
    void Run();
    int value = 0;
    int arr[3];
    using Alias = int;
    friend class Other;
    static int Count;
};
`;
  const raw = byName(source, 'Big');
  assert.notEqual(raw, null);
  if (raw === null) return;
  const body = nonFunctionBody(raw, source, 'class') ?? '';
  const memberLine = body.split('\n').find((line) => line.startsWith('// 本类成员'));
  assert.notEqual(memberLine, undefined, '应有成员名清单');
  const names = (memberLine ?? '').replace(/^\/\/ 本类成员[^：]*：/, '').split(', ');
  // 构造/析构与类同名，不占成员名额（否则真实 RSNode 的前 20 个里会挤进 3 个 `RSNode`）。
  // `= delete` 的不可拷贝语义由声明行/code_body 承载，成员名列表不重复它。
  assert.ok(!names.includes('Big'), '构造/析构不占名额');
  assert.ok(names.includes('Run'), '普通成员函数');
  assert.ok(names.includes('value'), '带初始化器的字段');
  assert.ok(names.includes('arr'), '数组字段');
  assert.ok(names.includes('Alias'), 'using 别名');
  assert.ok(names.includes('Count'), 'static 成员');
  assert.ok(!names.includes('Other'), 'friend 声明不算成员');
  assert.ok(!names.includes('public'), '访问说明符不算成员');
});

test('extract: classBody —— `using namespace` / `typedef` / `template` 行被跳过', () => {
  // 三种被 `memberNameFromLine` 直接判 null 的写法，夹在一个真成员 `real` 之间：
  // 跳过它们之后，成员清单只剩 `real`。
  const source = `class Skip {
    using namespace std;
    typedef int MyInt;
    template <class T> void Tpl(T v);
    int real;
};
`;
  const raw = byName(source, 'Skip');
  assert.notEqual(raw, null);
  if (raw === null) return;
  const body = nonFunctionBody(raw, source, 'class') ?? '';
  const memberLine = body.split('\n').find((line) => line.startsWith('// 本类成员')) ?? '';
  assert.ok(!memberLine.includes('namespace'), 'using namespace 行不算成员');
  assert.ok(!memberLine.includes('MyInt'), 'typedef 行不算成员');
  assert.ok(!memberLine.includes('Tpl'), 'template 行整行跳过，不解析其中的成员模板');
  assert.ok(memberLine.endsWith('real'), `只剩真成员 real：${memberLine}`);
});

// ---------------------------------------------------------------------------
// 5. fieldBody：相邻同级字段的取舍
// ---------------------------------------------------------------------------

test('extract: fieldBody —— 只在已经取到更近字段后才被非字段行隔断', () => {
  // fieldBody 的向前扫描规则：空行 / 非字段行在 `before` 为空时只是 continue；
  // 只有**已经取到至少 1 个更近字段之后**才触发 break。所以 target 上方紧邻的
  // `void Run();` 拦不住再往前的 `int a;`——两者都会被收进来。这正是 M1 的
  // 「声明行 + 相邻 3 个字段」在真实头文件里遇到「字段 / 成员函数 / 字段」交错
  // 时的实际形状：它按行取，不按语义过滤。
  const source = `struct S {
    int a;
    void Run();
    int target;
    int b;
};
`;
  const raw = byName(source, 'target');
  assert.notEqual(raw, null);
  if (raw === null) return;
  const body = nonFunctionBody(raw, source, 'field') ?? '';
  const lines = body.split('\n');
  assert.deepEqual(
    lines,
    ['    int a;', '    void Run();', '    int target;', '    int b;'],
    `before 为空时非字段行只 continue：${JSON.stringify(body)}`,
  );
});

test('extract: fieldBody —— 取到更近字段后，再遇空行 / 不同缩进即停止', () => {
  // `int x;` 之后先遇到空行 → break，`int far;` 不取；向后遇到缩进更浅的行 → 也停。
  const source = `struct S {
    int far;

    int x;
    int target;
};
`;
  const raw = byName(source, 'target');
  assert.notEqual(raw, null);
  if (raw === null) return;
  const body = nonFunctionBody(raw, source, 'field') ?? '';
  assert.deepEqual(
    body.split('\n'),
    ['    int x;', '    int target;'],
    `空行隔断之前的字段：${JSON.stringify(body)}`,
  );
});

test('extract: fieldBody —— tab 缩进按 4 空格计，同级判定不受影响', () => {
  const source = 'struct T {\n\tint a;\n\tint b;\n\tint target;\n};\n';
  const raw = byName(source, 'target');
  assert.notEqual(raw, null);
  if (raw === null) return;
  const body = nonFunctionBody(raw, source, 'field') ?? '';
  assert.ok(body.includes('\tint a;') && body.includes('\tint b;') && body.includes('\tint target;'));
});

// ---------------------------------------------------------------------------
// 6. siblingSymbols：operator / 名字对不上时按行号兜底 / 去重
// ---------------------------------------------------------------------------

test('extract: siblingSymbols 收集 operator 名，并去掉与自身同名的兄弟', () => {
  const source = 'void alpha() {}\nint operator+(int a, int b) { return a + b; }\nvoid gamma() {}\n';
  const ctx = extractSymbol(source, 'sample.cpp', 1, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  assert.ok(ctx?.siblingSymbols?.includes('operator+'), 'operator 名应入兄弟列表');
  assert.ok(ctx?.siblingSymbols?.includes('gamma'));
  assert.ok(!ctx?.siblingSymbols?.includes('alpha'), '不应包含自身');
});

test('extract: siblingSymbols —— 自身不在文件级符号表里时返回空数组（不抛错）', () => {
  // 一个类内成员函数：collectFileSymbols 只收文件级符号，成员函数不在其中，
  // 行号也匹配不上 → index === -1 → 返回 []。
  const source = 'class C {\n    void Member() {}\n};\n';
  const ctx = extractSymbol(source, 'sample.cpp', 2, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  assert.deepEqual(ctx?.siblingSymbols, []);
});

// ---------------------------------------------------------------------------
// 7. fileHeaderComment：`//` 连续块与块注释的收尾
// ---------------------------------------------------------------------------

test('extract: fileHeaderComment —— 版权行被剔除，其余正文保留', () => {
  // 按行删许可/版权噪声（见 extract.ts 的 fileHeaderComment）：`Copyright` 行不算
  // 设计意图，`Author X` 这类徽标行也不像设计说明但不在许可特征里，原样保留。
  const source = '// Copyright 2021\n// Author X\nint f() { return 1; }\n';
  const ctx = extractSymbol(source, 'sample.cpp', 3, { detail: 'full', syntax });
  assert.equal(ctx?.fileHeaderComment, 'Author X');
});

test('extract: fileHeaderComment —— 跨行块注释去掉 `*` 与收尾 `*/`', () => {
  const source = '/*\n * One\n *\n * Two\n */\nint f() { return 1; }\n';
  const ctx = extractSymbol(source, 'sample.cpp', 6, { detail: 'full', syntax });
  // 空 `*` 行被丢掉，正文两行保留。
  assert.equal(ctx?.fileHeaderComment, 'One\nTwo');
});

test('extract: fileHeaderComment —— 单行块注释与「没有注释」两种结果', () => {
  const inline = extractSymbol('/* Single */\nint f() { return 1; }\n', 'sample.cpp', 2, {
    detail: 'full',
    syntax,
  });
  assert.equal(inline?.fileHeaderComment, 'Single');

  const none = extractSymbol('int f() { return 1; }\n', 'sample.cpp', 1, { detail: 'full', syntax });
  assert.equal(none?.fileHeaderComment, null, '没有注释时给 null（不是空串）');
});

// ---------------------------------------------------------------------------
// 8. extractSymbol：找不到就 null / unsupported 扩展名 / degraded 构造
// ---------------------------------------------------------------------------

test('extractSymbol: 未支持的扩展名返回 null（syntax.parse 给 null）', () => {
  assert.equal(extractSymbol('int x;\n', 'notes.txt', 1, { detail: 'full', syntax }), null);
});

test('extractSymbol: 行号落在空行/注释上定位不到符号时返回 null', () => {
  const source = '// only a comment\n\nint f() { return 1; }\n';
  assert.equal(extractSymbol(source, 'sample.cpp', 1, { detail: 'full', syntax }), null);
});

test('extractSymbol: 未截断时 degraded.notes 为空、callers=deferred、confidence=high', () => {
  const source = 'int Small() { return 1; }\n';
  const ctx = extractSymbol(source, 'sample.cpp', 1, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  assert.equal(ctx?.degraded?.index, 'ok');
  assert.equal(ctx?.degraded?.callers, 'deferred');
  assert.deepEqual(ctx?.degraded?.notes, []);
  assert.equal(ctx?.confidence, 'high');
  assert.equal(ctx?.callers, null);
  assert.deepEqual(ctx?.relatedConstants, []);
});

test('extractSymbol: 截断时 degraded.notes 至少 1 条（B 族），callers 恒 deferred', () => {
  const bodyLines: string[] = [];
  for (let i = 0; i < 300; i++) bodyLines.push(`    Step${i}();`);
  const source = `int Long()\n{\n${bodyLines.join('\n')}\n}\n`;
  const ctx = extractSymbol(source, 'sample.cpp', 1, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  assert.ok((ctx?.degraded?.notes?.length ?? 0) >= 1, '截断必须写 note');
  assert.equal(ctx?.degraded?.callers, 'deferred', 'callers 恒 deferred（M1 不解析调用图）');
  assert.equal(ctx?.degraded?.index, 'ok');
});

test('extractSymbol: 纯函数声明（无体）的 codeBody 是 null，但 degraded 仍完整', () => {
  const ctx = extractSymbol('void Declare(int);\n', 'sample.cpp', 1, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  assert.equal(ctx?.codeBody, null, '无体函数不给 codeBody');
  assert.equal(ctx?.degraded?.callers, 'deferred');
  assert.equal(ctx?.kind, 'function');
});

test('extractSymbol: enclosingContext 无外层作用域时填「全局」', () => {
  const ctx = extractSymbol('void TopLevel() {}\n', 'sample.cpp', 1, { detail: 'full', syntax });
  assert.equal(ctx?.enclosingContext, '全局');
});
