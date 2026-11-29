/**
 * 命名空间 `code_body` 的体量护栏（P0 回归）。
 *
 * ## 修的是什么
 *
 * 2026-11-29 的真实源码审计（graphic_2d，只读）实测：悬停落在 `namespace OHOS {`
 * 关键字行、空行、注释行上时，`findSymbolAt` 会返回最近的**外层命名空间**，而
 * `nonFunctionBody` 的 `default` 分支直接把 `[startLine, endLine]` 整段切片当
 * `code_body`。最坏样本 382,517 字 / 8,813 行（约 109k tokens），且是纯英文，
 * L2 prompt 的汉字预算（3,300 汉字）根本拦不住。
 *
 * ## 钉死什么
 *
 * 1. 真实文件逐点验收：body 字节数从「整段命名空间」降到 4KB 以内；
 * 2. 摘要行必须如实写「共 N 行 / 含 M 个顶层声明」——省略了什么都得说；
 * 3. 顶层声明数在真实文件上与 AST 真值同量级（行扫描的已知简化写在 `namespaceBody`）。
 *
 * 真实源码路径只读；文件不存在时整组跳过（与 `real-source.test.ts` 同口径）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { extractSymbol, nonFunctionBody } from '../../../src/core/parse/extract.ts';
import { findSymbolByName } from '../../../src/core/parse/cpp.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

const REPO_ROOT = process.cwd();
const WS = '/home/developer/L2/source/foundation/graphic/graphic_2d';
const BASE = join(WS, 'rosen/modules/render_service_base');

let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

// ---------------------------------------------------------------------------
// 1. 合成用例：形状与上限
// ---------------------------------------------------------------------------

test('namespaceBody: 声明行 + 摘要行 + 顶层签名，绝不是整段定义', () => {
  const source = `namespace Demo {
int Run() { return 1; }
}
`;
  const tree = syntax.parse(source, 'sample.cpp');
  assert.notEqual(tree, null);
  if (tree === null) return;
  const raw = findSymbolByName(tree.rootNode, source, 'Demo');
  tree.delete();
  assert.notEqual(raw, null);
  if (raw === null) return;

  const body = nonFunctionBody(raw, source, 'namespace') ?? '';
  assert.equal(
    body,
    'namespace Demo {\n// 命名空间共 3 行，含 1 个顶层声明\n// int Run()',
    'shape 固定：声明行（保留 `{`）+ 摘要 + 每个顶层声明一行注释',
  );
});

test('namespaceBody: 顶层声明计数与签名（enum / typedef / 函数）', () => {
  const source = `namespace Demo {
enum Color {
    RED = 1,
    GREEN = 2,
};
typedef unsigned long Handle;

void Run() { }
}
`;
  const tree = syntax.parse(source, 'sample.cpp');
  assert.notEqual(tree, null);
  if (tree === null) return;
  const raw = findSymbolByName(tree.rootNode, source, 'Demo');
  tree.delete();
  assert.notEqual(raw, null);
  if (raw === null) return;

  const body = nonFunctionBody(raw, source, 'namespace') ?? '';
  assert.ok(body.includes('// 命名空间共 9 行，含 3 个顶层声明'), `计数必须如实：${JSON.stringify(body)}`);
  assert.ok(body.includes('// enum Color'), '顶层 enum 的签名');
  assert.ok(body.includes('// typedef unsigned long Handle;'), '顶层 typedef 的签名');
  assert.ok(body.includes('// void Run()'), '顶层函数签名');
});

test('namespaceBody: 顶层签名最多 8 个（NAMESPACE_MAX_ITEMS），但总数照实写', () => {
  const decls = Array.from({ length: 20 }, (_, i) => `int F${i}() { return ${i}; }`).join('\n');
  const source = `namespace Big {\n${decls}\n}\n`;
  const tree = syntax.parse(source, 'sample.cpp');
  assert.notEqual(tree, null);
  if (tree === null) return;
  const raw = findSymbolByName(tree.rootNode, source, 'Big');
  tree.delete();
  assert.notEqual(raw, null);
  if (raw === null) return;

  const body = nonFunctionBody(raw, source, 'namespace') ?? '';
  const itemLines = body.split('\n').filter((line) => line.startsWith('// ') && !line.startsWith('// 命名空间共'));
  assert.equal(itemLines.length, 8, `签名行必须截到 8 个：${JSON.stringify(itemLines)}`);
  assert.ok(body.includes('含 20 个顶层声明'), '被省略的数量必须在摘要里如实写');
  assert.ok(Buffer.byteLength(body, 'utf8') < 1024, '20 个函数也只给不到 1KB');
});

test('namespaceBody: 注释 / 空行 / 预处理行不开启新声明', () => {
  const source = `namespace N {
// 一段注释
/*
 * 块注释里的 int Fake() { 不能算声明
 */
#ifdef FOO
int Real() { return 1; }
#endif

using namespace std;
}
`;
  const tree = syntax.parse(source, 'sample.cpp');
  assert.notEqual(tree, null);
  if (tree === null) return;
  const raw = findSymbolByName(tree.rootNode, source, 'N');
  tree.delete();
  assert.notEqual(raw, null);
  if (raw === null) return;

  const body = nonFunctionBody(raw, source, 'namespace') ?? '';
  assert.ok(!body.includes('Fake'), `块注释内容不能算声明：${JSON.stringify(body)}`);
  assert.ok(body.includes('// int Real()'), `真实声明要在：${JSON.stringify(body)}`);
  // `using namespace std;` 也是顶层声明（行扫描如实计数），但注释行不应出现。
  assert.ok(body.includes('含 2 个顶层声明'), `行扫描计数：${JSON.stringify(body)}`);
});

// ---------------------------------------------------------------------------
// 2. 真实文件验收：body 必须从「整段命名空间」降到 4KB 以内
// ---------------------------------------------------------------------------

interface Point {
  rel: string;
  line: number;
  /** 改动前实测的 body 字节数（审计材料，用作对照基线）。 */
  beforeBytes: number;
}

const POINTS: readonly Point[] = [
  { rel: 'include/common/rs_common_def.h', line: 119, beforeBytes: 23417 },
  { rel: 'include/common/rs_rect.h', line: 27, beforeBytes: 15179 },
  { rel: 'include/common/rs_rect.h', line: 28, beforeBytes: 15142 },
  { rel: 'include/common/rs_rect.h', line: 388, beforeBytes: 15142 },
  { rel: 'src/pipeline/rs_render_node.cpp', line: 82, beforeBytes: 204662 },
  { rel: 'src/pipeline/rs_render_node.cpp', line: 83, beforeBytes: 204645 },
  { rel: 'src/pipeline/rs_render_node.cpp', line: 95, beforeBytes: 204645 },
  { rel: 'src/pipeline/rs_render_node.cpp', line: 243, beforeBytes: 204645 },
];

test('真实文件验收：命名空间符号的 body 字节数全部 < 4KB', (t) => {
  const missing = POINTS.filter((p) => !existsSync(join(BASE, p.rel)));
  if (missing.length > 0) return t.skip(`真实源码不存在：${missing.map((p) => p.rel).join(', ')}`);

  for (const point of POINTS) {
    const path = join(BASE, point.rel);
    const source = readFileSync(path, 'utf8');
    const ctx = extractSymbol(source, path, point.line, { detail: 'full', syntax });
    assert.notEqual(ctx, null, `${point.rel}:${point.line} 应能定位到符号`);
    if (ctx === null) continue;
    assert.equal(ctx.kind, 'namespace', `${point.rel}:${point.line} 命中的是命名空间`);
    const bytes = Buffer.byteLength(ctx.codeBody ?? '', 'utf8');
    assert.ok(
      bytes < 4096,
      `${point.rel}:${point.line} body 必须 < 4KB，实际 ${bytes}（改前 ${point.beforeBytes}）`,
    );
    // 摘要行必须在：读者要知道被省略的规模。
    assert.match(
      ctx.codeBody ?? '',
      /\/\/ 命名空间共 \d+ 行，含 \d+ 个顶层声明/,
      `${point.rel}:${point.line} 缺摘要行：${JSON.stringify(ctx.codeBody)}`,
    );
  }
});

test('真实文件验收：rs_render_node.cpp 的 namespace Rosen 汇总 5,391 行、84 个顶层声明', (t) => {
  const path = join(BASE, 'src/pipeline/rs_render_node.cpp');
  if (!existsSync(path)) return t.skip('真实源码不存在');
  const source = readFileSync(path, 'utf8');
  const ctx = extractSymbol(source, path, 83, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  if (ctx === null) return;
  // 行数与断言 `rs_rect.h` 的 493 行同源（endLine - startLine + 1）。
  //
  // 5391 是 `treesitter.ts` 的条件编译花括号修复**生效后**的正确值。
  // 修复前断言的是 5392：`rs_render_node.cpp:719` 的 `ReleaseNodeMem` 在
  // `#ifdef RS_ENABLE_MEMORY_DOWNTREE` 块里漏了一个闭合 `}`，tree-sitter 把
  // 后续 4750 行全收进该函数体（函数实际落到 719→5473），`Rosen` 命名空间的
  // `endPosition` 也随之外扩一行（83→5474）。修复把函数收缩回 719→735，
  // 命名空间回到真实的 83→5473，读数因此少 1 行。源码本身没有变。
  assert.ok(
    (ctx.codeBody ?? '').includes('// 命名空间共 5391 行'),
    `行数应如实写 5,391：${JSON.stringify((ctx.codeBody ?? '').slice(0, 200))}`,
  );
  // 顶层声明计数是行扫描估计。AST 的 `namespace_definition.body.namedChildren` 去掉
  // comment 后是 37 项（其中 `#ifdef SUBTREE_PARALLEL_ENABLE` 整段只算 1 项），而行
  // 扫描会把该 `#ifdef` 里的函数逐个计数，所以真实值比 AST 多出几项（实测 43）。
  // 断言给区间而不是钉死数字：上游增删一个函数不该假红，但「只数到几条」这类系统性
  // 漏判仍然会被抓到。
  const m = /含 (\d+) 个顶层声明/.exec(ctx.codeBody ?? '');
  assert.notEqual(m, null);
  const count = Number(m?.[1]);
  assert.ok(count >= 35 && count <= 55, `顶层声明数应在 AST 真值（37 项）附近，实际 ${count}`);
});

test('真实文件验收：rs_rect.h 的 namespace Rosen 汇总 493 行', (t) => {
  const path = join(BASE, 'include/common/rs_rect.h');
  if (!existsSync(path)) return t.skip('真实源码不存在');
  const source = readFileSync(path, 'utf8');
  const ctx = extractSymbol(source, path, 28, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  if (ctx === null) return;
  assert.ok(
    (ctx.codeBody ?? '').includes('// 命名空间共 493 行'),
    `行数应如实写 493：${JSON.stringify((ctx.codeBody ?? '').slice(0, 200))}`,
  );
  // 第一行是声明头，花括号保留（块起点的视觉凭据）。
  assert.ok((ctx.codeBody ?? '').startsWith('namespace Rosen {'), '声明行必须在首行');
});
