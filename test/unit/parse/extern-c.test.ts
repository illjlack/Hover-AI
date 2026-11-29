/**
 * `extern "C"` 内联函数定义在**定位路径**上的回归。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的缺陷（2026-11-29 全量抽样实测，是当前最高频的真实失败）
 * ─────────────────────────────────────────────────────────────────────────
 * 在 graphic_2d 抽样 1500 个文件 / 16,565 个真实具名声明行上，`extractSymbol`
 * 失败 122 行。其中 **114 行（93.4%）是同一个形态**：
 *
 *     extern "C" int LLVMFuzzerTestOneInput(const uint8_t* data, size_t size)
 *
 * 根因在 AST 结构上，不是「extern 关键字不认识」：
 *
 *     linkage_specification [25:0 - 28:1]
 *         child string_literal      [25:7  - 25:10]
 *         child function_definition [25:11 - 28:1]
 *
 * 光标落在行首的 `extern` token 上，它属于 `linkage_specification`；而
 * `linkage_specification` **不具名**（不在 `NAMEABLE_TYPES` 里），于是
 * `findSymbolAt` 的 while 上溯循环一路越过它，到达 `translation_unit` 后返回
 * `null`（在命名空间内则错返回那个命名空间）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 修复口径
 * ─────────────────────────────────────────────────────────────────────────
 * 与既有的 `template_declaration` 处理同构：容器节点本身不具名时，**向下**取第一个
 * 具名子节点（`firstNameableChild`）。
 *
 * 反向验证（手工执行过，保留在此供复核）：把 `cpp.ts` 里那行条件改回只认
 * `template_declaration`，本文件前 4 条全部变红（返回 null 或错返命名空间），
 * 后 2 条块式用例仍绿；恢复后 `diff -q` 逐字节一致。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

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

/** 取第 `line`（1-based）行的识别结果；`null` 表示没认出。 */
function at(source: string, line: number): { name: string; kind: string } | null {
  const ctx = extractSymbol(source, 'fixture.cpp', line, { detail: 'brief', syntax });
  return ctx === null ? null : { name: ctx.name, kind: ctx.kind };
}

/* ------------------------------------------------------------------ */
/* 一、inline 式：extern "C" 与函数定义同一行（真实失败形态）           */
/* ------------------------------------------------------------------ */

test('extern "C"：与函数定义同一行 → 必须认出函数名，不是 null', () => {
  const src = [
    'extern "C" int LLVMFuzzerTestOneInput(const unsigned char* data, unsigned long size)',
    '{',
    '  return 0;',
    '}',
  ].join('\n');
  assert.deepEqual(at(src, 1), { name: 'LLVMFuzzerTestOneInput', kind: 'function' });
});

test('extern "C"：带 __attribute__ 的注册函数同样要认出', () => {
  // 真实 L2 里 `hdr_capability_module.cpp:26` 的形态（属性宏夹在中间）。
  const src = [
    'extern "C" __attribute__((constructor)) void NAPI_application_HdrCapability_AotoRegister(void)',
    '{',
    '  Register();',
    '}',
  ].join('\n');
  assert.deepEqual(at(src, 1), {
    name: 'NAPI_application_HdrCapability_AotoRegister',
    kind: 'function',
  });
});

test('extern "C"：在命名空间内 → 返回函数，不是错返回命名空间', () => {
  // 修复前的另一条失败路径：上溯先撞到命名空间，于是错返回 `OHOS` 这类外层名字。
  const src = [
    'namespace OHOS {',
    'extern "C" int CEntry(int a)',
    '{',
    '  return a;',
    '}',
    '}',
  ].join('\n');
  assert.deepEqual(at(src, 2), { name: 'CEntry', kind: 'function' });
});

test('extern "C"：函数头跨多行，光标停在 extern 那一行仍能认出', () => {
  const src = [
    'extern "C"',
    'int MultiLineEntry(void)',
    '{',
    '  return 1;',
    '}',
  ].join('\n');
  assert.deepEqual(at(src, 1), { name: 'MultiLineEntry', kind: 'function' });
});

/* ------------------------------------------------------------------ */
/* 二、块式写法：原本就正确，不能被修复改坏                            */
/* ------------------------------------------------------------------ */

test('extern "C" { } 块式：块内函数仍按原样识别', () => {
  const src = [
    'extern "C" {',
    'int BlockStyleFunc(int a)',
    '{',
    '  return a;',
    '}',
    '}',
  ].join('\n');
  assert.deepEqual(at(src, 2), { name: 'BlockStyleFunc', kind: 'function' });
});

test('extern "C" { } 块式：光标停在块起始行，返回 null 而不是臆造符号', () => {
  // `extern "C" {` 这一行在 `linkage_specification` 上是 `extern` token 与
  // `declaration_list`，没有可下钻的具名子节点（`firstNameableChild` 只看
  // function_definition / declaration，`declaration_list` 不在其中），因此
  // 行为与修复前一致：上溯到 translation_unit → null。
  // 钉住它，是防止「只要遇到 extern 就往下找」的粗暴写法在这里造出一个名字。
  const src = [
    'extern "C" {',
    'int BlockStyleFunc(int a)',
    '{',
    '  return a;',
    '}',
    '}',
  ].join('\n');
  assert.equal(at(src, 1), null);
});
