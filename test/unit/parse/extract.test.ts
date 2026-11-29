/**
 * `extractSymbol` / `nonFunctionBody` 的单元测试（05 §4.1 点名项）。
 *
 * 每个用例盯的都是「出错会静默给错答案」的点：
 * - 行号落在注释 / `#include` / 空行上时**不能**返回符号（宁可无悬停，不要猜）；
 * - 嵌套 lambda 取最外层具名函数（取到 lambda 会让解释针对一段没人看得懂的闭包）；
 * - 19 个字段的 `null` 与 `[]`（01 §2.6 纪律 2：两者的行为完全不同）；
 * - 非函数符号的 `code_body`（04 §4.4 的表；这里最容易退回 `null`）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { extractSymbol, nonFunctionBody } from '../../../src/core/parse/extract.ts';
import { findSymbolByName } from '../../../src/core/parse/cpp.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

// ---------------------------------------------------------------------------
// 一次性初始化：`Parser.init` 是进程级单例（T4 的说明）
// ---------------------------------------------------------------------------

/**
 * 仓库根。`scripts/run-tests.mjs` 不在子进程里改 cwd，所以 `process.cwd()` 就是
 * 仓库根；`import.meta` 在 `module: NodeNext` 的 CommonJS 判定下不被允许（TS1470）。
 */
const REPO_ROOT = process.cwd();
let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

// ---------------------------------------------------------------------------
// 1. 行号落点：函数体内 / 签名行 / 注释行 / 宏定义 / #include / 文件末尾空行
// ---------------------------------------------------------------------------

const POSITION_SOURCE = `/*
 * Copyright (c) 2021 Huawei Device Co., Ltd.
 */

#include <cstdio>

// 顶层注释：这一行不该解析出符号

#define MAX_ITEMS 8

int
compute(int a,
        int b)
{
    // 函数体内的注释
    return a + b;
}

`;

function at(source: string, line: number, detail: 'brief' | 'full' = 'full') {
  return extractSymbol(source, 'sample.cpp', line, { detail, syntax });
}

test('extractSymbol: 行号落在函数体内 → 返回该函数', () => {
  // 第 15 行是 `return a + b;`
  const ctx = at(POSITION_SOURCE, 15);
  assert.notEqual(ctx, null);
  assert.equal(ctx?.name, 'compute');
  assert.equal(ctx?.kind, 'function');
  assert.equal(ctx?.codeBody, '\n    // 函数体内的注释\n    return a + b;\n');
});

test('extractSymbol: 行号落在签名行 → 返回该函数', () => {
  // 第 11 行是 `int`，第 12 行是 `compute(int a,`
  for (const line of [11, 12, 13, 14]) {
    const ctx = at(POSITION_SOURCE, line);
    assert.equal(ctx?.name, 'compute', `第 ${line} 行应定位到 compute`);
  }
});

test('extractSymbol: 行号落在顶层注释行 → null（不猜最近的符号）', () => {
  // 第 7 行是顶层注释
  assert.equal(at(POSITION_SOURCE, 7), null);
});

test('extractSymbol: 行号落在函数体内的注释行 → 返回所在函数（注释属于函数的行范围）', () => {
  const ctx = at(POSITION_SOURCE, 14);
  assert.equal(ctx?.name, 'compute');
});

test('extractSymbol: 行号落在宏定义 → 返回 macro 而不是 null', () => {
  const ctx = at(POSITION_SOURCE, 9);
  assert.equal(ctx?.name, 'MAX_ITEMS');
  assert.equal(ctx?.kind, 'macro');
});

test('extractSymbol: 行号落在 #include → null', () => {
  assert.equal(at(POSITION_SOURCE, 5), null);
});

test('extractSymbol: 行号落在文件末尾空行 → null', () => {
  const lines = POSITION_SOURCE.split('\n');
  assert.equal(lines[lines.length - 1], '');
  assert.equal(at(POSITION_SOURCE, lines.length), null);
});

test('extractSymbol: 行号越界（负数 / 0 / 远超文件行数）→ null', () => {
  assert.equal(at(POSITION_SOURCE, 0), null);
  assert.equal(at(POSITION_SOURCE, -3), null);
  assert.equal(at(POSITION_SOURCE, 9999), null);
});

// ---------------------------------------------------------------------------
// 2. 嵌套 lambda 取最外层具名函数
// ---------------------------------------------------------------------------

const LAMBDA_SOURCE = `void outer()
{
    auto cb = [](int x) {
        auto inner = [](int y) {
            return y * 2;
        };
        return inner(x) + 1;
    };
    cb(3);
}
`;

test('extractSymbol: 嵌套 lambda 内取最外层具名函数', () => {
  for (const line of [3, 5, 10]) {
    const ctx = at(LAMBDA_SOURCE, line);
    assert.equal(ctx?.name, 'outer', `第 ${line} 行应定位到 outer 而不是 lambda`);
    assert.equal(ctx?.kind, 'function');
  }
  // lambda 的闭包体必须在 codeBody 里（不是被剪掉）
  const ctx = at(LAMBDA_SOURCE, 5);
  assert.ok(ctx?.codeBody?.includes('auto inner = [](int y) {'));
});

// ---------------------------------------------------------------------------
// 3. 模板函数
// ---------------------------------------------------------------------------

const TEMPLATE_SOURCE = `template <typename T>
T twice(T v)
{
    return v + v;
}

template <typename T, int N>
class Buffer {
public:
    T data[N];
};
`;

test('extractSymbol: 模板函数能定位、签名含模板参数、codeBody 只含函数体', () => {
  const ctx = at(TEMPLATE_SOURCE, 4);
  assert.equal(ctx?.name, 'twice');
  assert.equal(ctx?.kind, 'function');
  assert.ok(
    ctx?.signature?.includes('T twice(T v)'),
    `签名应含函数 declarator，实际：${ctx?.signature}`,
  );
  // codeBody 只含函数体，不含签名行（01 §2.6）
  assert.equal(ctx?.codeBody, '\n    return v + v;\n');
  assert.ok(!ctx?.codeBody?.includes('template'), 'codeBody 不得包含签名行的模板前缀');
});

test('extractSymbol: 模板类能定位为 class', () => {
  // 第 9 行是 `class Buffer {`（第 10 行是成员 `T data[N];`，那是最内层的 field）
  const ctx = at(TEMPLATE_SOURCE, 9);
  assert.equal(ctx?.name, 'Buffer');
  assert.equal(ctx?.kind, 'class');
});

// ---------------------------------------------------------------------------
// 4. 19 个字段的填法与 M1 缺省值（04 §8.2 / 契约 §3.3）
// ---------------------------------------------------------------------------

test('extractSymbol: callers / callees 是 null 而不是 []，relatedConstants 是 []', () => {
  const ctx = at(POSITION_SOURCE, 15);
  assert.notEqual(ctx, null);
  // 04 §8.2 第 9/10 行：null = 没查成；[] = 查过确实没有。M1 一律没查。
  assert.equal(ctx?.callers, null);
  assert.equal(ctx?.callees, null);
  // 04 §8.2 第 8 行：查过没有给 []
  assert.deepEqual(ctx?.relatedConstants, []);
  // 04 §8.2 第 15 行
  assert.deepEqual(ctx?.alternatives, []);
  // 04 §8.2 第 13/14 行
  assert.equal(ctx?.referencedTypes, null);
  assert.equal(ctx?.declFile, null);
  // 04 §8.2 第 5 行：M1 不做模块映射表
  assert.equal(ctx?.moduleRole, null);
});

test('extractSymbol: callers=null 时 degraded.callers=deferred 且首帧不写 note', () => {
  const ctx = at(POSITION_SOURCE, 15);
  assert.equal(ctx?.degraded?.callers, 'deferred');
  assert.deepEqual(
    ctx?.degraded?.notes,
    [],
    '没有截断、没有解析错误时 notes 必须是空的（04 §7.6.1 最后一行：首帧不写 note）',
  );
});

test('extractSymbol: enclosingContext 取外层作用域，全局函数填「全局」', () => {
  const globalCtx = at(POSITION_SOURCE, 15);
  assert.equal(globalCtx?.enclosingContext, '全局');

  const memberSource = `namespace OHOS {
class Widget {
public:
    void Run();
};
}
`;
  const member = at(memberSource, 4);
  assert.equal(member?.name, 'Run');
  assert.equal(member?.enclosingContext, 'OHOS::Widget');
  assert.equal(member?.kind, 'method');
});

test('extractSymbol: signature 已剥块注释（04 §2.2.4）', () => {
  const source = `static int /* I - Byte from stream */ readBytes(int n)
{
    return n;
}
`;
  const ctx = at(source, 3);
  assert.equal(ctx?.signature, 'static int readBytes(int n)');
  assert.ok(!ctx?.signature?.includes('/*'), '签名里不得残留块注释');
});

test('extractSymbol: siblingSymbols 是同文件前后各 3 个符号名', () => {
  const source = `static int a1() { return 1; }
static int a2() { return 2; }
static int a3() { return 3; }
static int target() { return 0; }
static int b1() { return 1; }
static int b2() { return 2; }
static int b3() { return 3; }
static int b4() { return 4; }
`;
  const ctx = at(source, 4);
  assert.equal(ctx?.name, 'target');
  assert.deepEqual(ctx?.siblingSymbols, ['a1', 'a2', 'a3', 'b1', 'b2', 'b3']);
});

test('extractSymbol: 文件开头没有足够兄弟时只取实际存在的', () => {
  const source = `static int first() { return 1; }
static int second() { return 2; }
static int third() { return 3; }
`;
  const ctx = at(source, 1);
  assert.equal(ctx?.name, 'first');
  assert.deepEqual(ctx?.siblingSymbols, ['second', 'third']);
});

test('extractSymbol: fileHeaderComment 取前 15 行的注释块，纯版权头不算设计意图', () => {
  // 2026-11-29：纯许可/版权块（真实 graphic_2d 树 5,067/5,067 个文件都是这种）
  // 不再作为「可能含设计意图」的注释返回，否则 prompt 每帧白付一段许可证。
  // 这里只有一个版权行 → 去噪后为空 → null（deep.ts 渲染成「（无）」）。
  const withHeader = at(POSITION_SOURCE, 15);
  assert.equal(
    withHeader?.fileHeaderComment,
    null,
    '只有版权行的文件头：去掉版权行后没有内容，应给 null 而不是版权原文',
  );

  const noHeader = at(`int f()
{
    return 1;
}
`, 3);
  assert.equal(noHeader?.fileHeaderComment, null, '没有注释给 null（01 填「（无）」）');
});

test('extractSymbol: confidence 默认 high；符号自身范围内有 ERROR 时记 low', () => {
  const ok = at(POSITION_SOURCE, 15);
  assert.equal(ok?.confidence, 'high');
  assert.equal(
    ok?.degraded?.notes?.length,
    0,
    '正常文件不该出现「解析失败」note',
  );

  // `@@` 是非法记号 → tree-sitter 在该行产出 ERROR，区间落在符号范围内
  const broken = `int broken(int a)
{
    @@ bad @@
    return 0;
}
`;
  const ctx = at(broken, 2);
  assert.notEqual(ctx, null);
  assert.equal(ctx?.confidence, 'low', 'ERROR 落在符号范围内必须降置信度');
  assert.ok(
    ctx?.degraded?.notes?.includes('该符号所在区域有解析失败，函数体结构可能不准确'),
    `degraded.notes 必须含固定措辞，实际：${JSON.stringify(ctx?.degraded?.notes)}`,
  );
});

test('extractSymbol: 解析出 ERROR 不等于整个文件失败（不能因 hasError 就返回 null）', () => {
  // 文件里有一处坏语法，但目标函数完整且不在 ERROR 范围内。
  const source = `int good(int a)
{
    return a;
}

int bad(int b)
{
    x = ) ;
    return b;
}
`;
  const ctx = at(source, 2);
  assert.notEqual(ctx, null, '同文件别处有 ERROR 不得让 good 失效');
  assert.equal(ctx?.name, 'good');
  assert.equal(ctx?.confidence, 'high');
});

// ---------------------------------------------------------------------------
// 5. codeBody 的截断与 degraded.notes 的 B 族
// ---------------------------------------------------------------------------

/** 造一个长函数源码：`bodyLines` 是 `{` 与 `}` 之间的行数。 */
function makeLongFunction(bodyLines: number, name = 'huge'): string {
  const lines = [`int ${name}()`];
  lines.push('{');
  for (let i = 0; i < bodyLines - 2; i++) {
    lines.push(i % 9 === 0 ? '' : `    step${i}();`);
  }
  lines.push('}');
  return lines.join('\n') + '\n';
}

test('extractSymbol: 发生截断时 degraded.notes 写入 B 族句子，N/M 与 A 族一致', () => {
  // 函数体（`{` 到 `}` 之间）行数：M 行 —— `{` 行剩余部分 + 中间行 + `}` 行前半部分
  const source = makeLongFunction(180);
  const ctx = at(source, 2);
  assert.notEqual(ctx, null);
  const codeBody = ctx?.codeBody ?? '';
  const marker = codeBody
    .split('\n')
    .find((line) => line.startsWith('// [已截断] '));
  assert.notEqual(marker, undefined, '180 行的函数体必须截断');

  const parsed = /已省略 (\d+) 行，共 (\d+) 行/.exec(marker ?? '');
  assert.notEqual(parsed, null);
  const note = `函数体已截断（省略 ${parsed?.[1]} 行，共 ${parsed?.[2]} 行）`;
  assert.ok(
    ctx?.degraded?.notes?.includes(note),
    `B 族句子必须是「${note}」，实际：${JSON.stringify(ctx?.degraded?.notes)}`,
  );
});

test('extractSymbol: 切点回退时 A 族与 B 族的 N 仍逐字相同', () => {
  // 前 40 行全是未结束的表达式行（以 `,` 结尾），切点必须回退——此时名义省略数与
  // 实际省略数不同，正是「A 族写实际值、B 族跟着写同一个值」的检验场景。
  const lines = ['int back()', '{'];
  for (let i = 0; i < 44; i++) lines.push('    a + b,');
  for (let i = 0; i < 120; i++) lines.push(`    step${i}();`);
  lines.push('}');
  const source = lines.join('\n') + '\n';

  const ctx = at(source, 2);
  assert.notEqual(ctx, null);
  const codeBody = ctx?.codeBody ?? '';
  const marker = codeBody
    .split('\n')
    .find((line) => line.startsWith('// [已截断] '));
  assert.notEqual(marker, undefined);
  const parsed = /已省略 (\d+) 行，共 (\d+) 行/.exec(marker ?? '');
  assert.notEqual(parsed, null);
  const note = `函数体已截断（省略 ${parsed?.[1]} 行，共 ${parsed?.[2]} 行）`;
  assert.ok(
    ctx?.degraded?.notes?.includes(note),
    `B 族必须与 A 族逐字相同，期望「${note}」，实际：${JSON.stringify(ctx?.degraded?.notes)}`,
  );

  // N 必须是实际省略行数：M − 实际给出的 body 行数（回退让这个数偏离名义值）。
  const bodyLines = codeBody
    .split('\n')
    // 标记行（`// [已截断]` / `// [结构摘要]` / `// [结构摘要结束]`）都不计入正文行数。
    .filter((line) => !/^\/\/ \[(已截断|结构摘要)/.test(line))
    .length;
  const total = marker === undefined ? -1 : Number(parsed?.[2]);
  assert.equal(
    Number(parsed?.[1]),
    total - bodyLines,
    'N 必须等于「M − 实际给出的 body 行数」，不是名义值',
  );
  assert.notEqual(
    Number(parsed?.[1]),
    total - 40 - 20,
    '这个用例里回退必须真的发生（N 不同于名义的 M−60）',
  );
});

test('extractSymbol: 短函数不截断、degraded.notes 为空', () => {
  const source = makeLongFunction(40);
  const ctx = at(source, 2);
  assert.equal(ctx?.codeBody?.includes('[已截断]'), false);
  assert.equal(ctx?.degraded?.notes?.length, 0);
});

test('extractSymbol: detail=brief 时 code_body 只给前 10 行但同样写 B 族 note', () => {
  const source = makeLongFunction(180);
  const brief = at(source, 2, 'brief');
  const full = at(source, 2, 'full');
  assert.ok((brief?.codeBody?.split('\n').length ?? 0) < (full?.codeBody?.split('\n').length ?? 0));
  assert.ok(brief?.codeBody?.includes('[已截断]'));
  assert.ok(
    brief?.degraded?.notes?.some((note) => note.startsWith('函数体已截断（省略 ')),
    'brief 的截断同样要写 B 族 note（04 §4.3.1）',
  );
});

// ---------------------------------------------------------------------------
// 6. 非函数符号的 code_body（04 §4.4 的表）
// ---------------------------------------------------------------------------

const NON_FN_SOURCE = `#define LOG_PAIR(a, b) \\
    do_log(a); \\
    do_log(b)

#define MAX_LEN 32

const int kLimit = 10;

enum Color {
    RED = 1,
    GREEN = 2,
    BLUE = 3,
};

typedef unsigned long Handle;

struct Point {
    int x;
    int y;
    int z;
    int w;
};

class Base {};

class Derived : public Base {
public:
    void Run();
    int count;
    static const int kMax = 3;
};
`;

/** 按名字取一个 `RawSymbol`（`findSymbolByName` 是契约 §3.2 的入口）。 */
function rawByName(name: string) {
  const tree = syntax.parse(NON_FN_SOURCE, 'sample.cpp');
  assert.notEqual(tree, null);
  if (tree === null) return null;
  return findSymbolByName(tree.rootNode, NON_FN_SOURCE, name);
}

test('nonFunctionBody: macro 给定义行 + 尾部续行', () => {
  const raw = rawByName('LOG_PAIR');
  assert.notEqual(raw, null);
  const body = nonFunctionBody(raw!, NON_FN_SOURCE, 'macro');
  assert.equal(body, '#define LOG_PAIR(a, b) \\\n    do_log(a); \\\n    do_log(b)');
});

test('nonFunctionBody: constant 只给定义行', () => {
  const raw = rawByName('kLimit');
  assert.notEqual(raw, null);
  assert.equal(nonFunctionBody(raw!, NON_FN_SOURCE, 'constant'), 'const int kLimit = 10;');
});

test('nonFunctionBody: enum 给整个定义（含所有枚举值）', () => {
  const raw = rawByName('Color');
  assert.notEqual(raw, null);
  const body = nonFunctionBody(raw!, NON_FN_SOURCE, 'enum');
  assert.equal(
    body,
    'enum Color {\n    RED = 1,\n    GREEN = 2,\n    BLUE = 3,\n};',
  );
});

test('nonFunctionBody: field 给声明行 + 相邻 3 个字段', () => {
  const raw = rawByName('y');
  assert.notEqual(raw, null);
  const body = nonFunctionBody(raw!, NON_FN_SOURCE, 'field');
  const lines = (body ?? '').split('\n');
  assert.equal(lines.length, 4, `应给 4 行（自己 + 相邻 3 个），实际：${JSON.stringify(lines)}`);
  assert.ok(lines.includes('    int y;'), '必须包含自身声明行');
  assert.ok(
    lines.filter((line) => /^\s*int \w+;$/.test(line)).length === 4,
    '4 行都应是同层字段声明',
  );
});

test('nonFunctionBody: class 不给完整类体，给声明行 + 继承列表 + 成员名', () => {
  const raw = rawByName('Derived');
  assert.notEqual(raw, null);
  const body = nonFunctionBody(raw!, NON_FN_SOURCE, 'class') ?? '';
  // 不给完整类体：member 的方法体 / 花括号内容都不出现
  assert.ok(!body.includes('{'), 'class 的 code_body 不得含 `{`（否则是不配对的类体）');
  assert.ok(body.includes('class Derived'), '必须给声明行');
  assert.ok(body.includes('public Base'), '必须给继承列表');
  assert.ok(body.includes('Run') && body.includes('count') && body.includes('kMax'), '必须给成员名');
});

test('nonFunctionBody: class 的成员名最多 20 个', () => {
  const members = Array.from({ length: 50 }, (_unused, i) => `    int m${i};`);
  const source = `class Wide {\npublic:\n${members.join('\n')}\n};\n`;
  const tree = syntax.parse(source, 'sample.cpp');
  assert.notEqual(tree, null);
  if (tree === null) return;
  const raw = findSymbolByName(tree.rootNode, source, 'Wide');
  assert.notEqual(raw, null);
  const body = nonFunctionBody(raw!, source, 'class') ?? '';
  const memberLine = body.split('\n').find((line) => line.includes('成员')) ?? '';
  // 标记形如 `// 本类成员（共 50 个，此处列出前 20 个）：m0, m1, …`
  // （2026-11-29 起不再用 `[hover-ai 成员]`：产品名会被术语表反向命中）
  const names = memberLine
    .replace(/^\/\/ 本类成员/, '')
    .replace(/（共 \d+ 个.*?）/, '')
    .replace(/^：/, '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  assert.equal(names.length, 20, `成员名必须截到 20 个，实际 ${names.length} 个`);
  assert.equal(names[0], 'm0', '按声明顺序取前 20 个');
  // 总数提示：让模型知道还有更多（与 04 §4.4 的「top 20」意图一致）
  assert.ok(memberLine.includes('共 50 个'), `应写明成员总数，实际：${memberLine}`);
});

test('nonFunctionBody: 非函数符号一律给定义行/定义块，不给 null（04 §4.4）', () => {
  for (const [name, kind] of [
    ['LOG_PAIR', 'macro'],
    ['MAX_LEN', 'macro'],
    ['kLimit', 'constant'],
    ['Color', 'enum'],
    ['Handle', 'typedef'],
    ['Base', 'class'],
  ] as const) {
    const raw = rawByName(name);
    assert.notEqual(raw, null, `${name} 应能按名找到`);
    const body = nonFunctionBody(raw!, NON_FN_SOURCE, kind);
    assert.notEqual(body, null, `${name}（${kind}）不得给 null`);
    assert.notEqual(body, '', `${name}（${kind}）不得给空串`);
  }
});

test('extractSymbol: 非函数符号的 codeBody 走 §4.4 而不是四档截断', () => {
  const ctx = at(NON_FN_SOURCE, 9); // enum Color 的第一行
  assert.equal(ctx?.name, 'Color');
  assert.equal(ctx?.kind, 'enum');
  assert.ok(ctx?.codeBody?.includes('RED = 1'), 'enum 的 code_body 必须含枚举值');
  // 非函数符号不产生 truncation note
  assert.equal(ctx?.degraded?.notes?.length, 0);
});

// ---------------------------------------------------------------------------
// 7. 纯声明：codeBody = null（04 §2.4 的统一口径）
// ---------------------------------------------------------------------------

test('extractSymbol: 纯函数声明（无体）codeBody = null，但其余字段仍填', () => {
  const source = `class Widget {
public:
    void Run();
};
`;
  const ctx = at(source, 3);
  assert.equal(ctx?.name, 'Run');
  assert.equal(ctx?.signature, 'void Run();');
  assert.equal(ctx?.codeBody, null, '取不到函数体才给 null');

  const decl = at(`void Free(int a);\n`, 1);
  assert.equal(decl?.name, 'Free');
  assert.equal(decl?.codeBody, null);
});
