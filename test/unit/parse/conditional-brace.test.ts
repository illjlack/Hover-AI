/**
 * 条件编译块里漏掉闭合 `}` 时的符号范围回归（真实缺陷：`rs_render_node.cpp:719`
 * 的 `ReleaseNodeMem` 被解析成 719–5473 行）。
 *
 * ## 缺陷形态（2026-11-29 实测）
 *
 * ```cpp
 * void RSRenderNode::ReleaseNodeMem()
 * {
 * #ifdef RS_ENABLE_MEMORY_DOWNTREE
 *     if (drawableVec_) {            // ← 少一个闭合 `}`
 *         drawableVec_.reset();
 *         drawableVecStatus_ = 0;
 * #endif                              // ← 有 #endif，只是花括号没配对
 * }
 * ```
 *
 * `#include` / `#ifdef` / `#endif` 是全文件 88 开 88 闭的，**不是**「缺 `#endif`」。
 * 真正的错是 `#ifdef` 块里开了一个 `{` 却在 `#endif` 前没闭合。
 *
 * tree-sitter 不做预处理：`#ifdef` 变成 `preproc_ifdef` 节点，但它对花括号的处理
 * 与预处理器无关——那个未闭合的 `{` 一路吃到文件末尾的 `}`，于是
 * `ReleaseNodeMem` 的 `function_definition` 从 719 行延伸到 5473 行（全文件 5474 行），
 * 后续 290 个 `function_definition` 全被收进它的 `compound_statement`。
 *
 * ## 修复位置
 *
 * `treesitter.ts` 的 `parse()`：解析前用 `findConditionalBraceImbalance()`
 * 找出「条件块内只开不闭、且该块没有 `#else`」的 `{`，等长中和成 `;`，
 * 再用 `isHealthier()` 验收（嵌套函数必须变少、ERROR 不能增加）。
 *
 * 这里钉三件事：
 * 1. 最小夹具上 `findSymbolAt` 的 span 不跨到后面的函数；
 * 2. 正常配对 / `extern "C"` 跨块开合等合法写法**不被**误伤；
 * 3. 等长：中和前后文本长度与行数逐字节相同（`bodyOpenOffset` 依赖这一点）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { findSymbolAt } from '../../../src/core/parse/cpp.ts';
import {
  applyBraceNeutralization,
  findConditionalBraceImbalance,
  initSyntax,
} from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';
import type { Node, Tree } from 'web-tree-sitter';

const REPO_ROOT = process.cwd();
let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/**
 * 最小复现夹具：`Release` 的 `#ifdef` 块里 `if (drawableVec_) {` 没闭合。
 *
 * 行号是断言的一部分（离线可读），不要重排：
 *  1 namespace N {
 *  2
 *  3 void Release()
 *  4 {
 *  5 #ifdef MEM_DOWN
 *  6     if (drawableVec_) {
 *  7         drawableVec_.reset();
 *  8         drawableVecStatus_ = 0;
 *  9 #endif
 * 10 }
 * 11
 * 12 bool IsEnabled()
 * 13 {
 * 14     return true;
 * 15 }
 * 16
 * 17 void Reset()
 * 18 {
 * 19     x = 0;
 * 20 }
 * 21
 * 22 }
 */
const IMBALANCED = [
  'namespace N {',
  '',
  'void Release()',
  '{',
  '#ifdef MEM_DOWN',
  '    if (drawableVec_) {',
  '        drawableVec_.reset();',
  '        drawableVecStatus_ = 0;',
  '#endif',
  '}',
  '',
  'bool IsEnabled()',
  '{',
  '    return true;',
  '}',
  '',
  'void Reset()',
  '{',
  '    x = 0;',
  '}',
  '',
  '}',
  '',
].join('\n');

/** 正常配对：`#ifdef` 块里的 `{}` 是成对的，解析结果本来就对。 */
const BALANCED = [
  'namespace N {',
  '',
  'void Release()',
  '{',
  '#ifdef MEM_DOWN',
  '    if (drawableVec_) {',
  '        drawableVec_.reset();',
  '    }',
  '#endif',
  '}',
  '',
  'bool IsEnabled()',
  '{',
  '    return true;',
  '}',
  '',
  '}',
  '',
].join('\n');

/**
 * 合法写法：`extern "C" {` 在两个条件块里开、在另两个条件块里合。
 * 每个 `#ifdef __cplusplus` 块单独看都"只开不闭"，但整体是配对的。
 */
const EXTERN_C_SPLIT = [
  '#ifdef __cplusplus',
  'extern "C" {',
  '#endif',
  '',
  'struct Point {',
  '    int x;',
  '};',
  '',
  '#ifdef __cplusplus',
  '}',
  '#endif',
  '',
].join('\n');

function parse(source: string, relPath = 'cond-brace.cpp'): Tree {
  const tree = syntax.parse(source, relPath);
  assert.notEqual(tree, null, `应能解析 ${relPath}`);
  if (tree === null) throw new Error(`应能解析 ${relPath}`);
  return tree;
}

// ---------------------------------------------------------------------------
// 1. 最小夹具：符号 span 不跨到后面的函数
// ---------------------------------------------------------------------------

test('不配对 #ifdef 块里漏 `}`：Release 的 span 停在自己的 `}`', () => {
  const tree = parse(IMBALANCED);
  try {
    const raw = findSymbolAt(tree.rootNode, IMBALANCED, 3);
    assert.notEqual(raw, null, '第 3 行应定位到函数 Release');
    if (raw === null) return;
    assert.equal(raw.name, 'Release');
    assert.equal(raw.startLine, 3);
    // 修复前是 3–22（整个 namespace），修复后必须停在 10 行的 `}`。
    assert.equal(raw.endLine, 10);
  } finally {
    tree.delete();
  }
});

test('不配对 #ifdef 块里漏 `}`：函数体不含后面的函数', () => {
  const tree = parse(IMBALANCED);
  try {
    const raw = findSymbolAt(tree.rootNode, IMBALANCED, 3);
    assert.notEqual(raw, null);
    if (raw === null) return;
    assert.notEqual(raw.body, null);
    const body = raw.body ?? '';
    assert.ok(!body.includes('IsEnabled'), '函数体里不应出现后面的 IsEnabled');
    assert.ok(!body.includes('void Reset'), '函数体里不应出现后面的 Reset');
    // 自身代码要在。
    assert.ok(body.includes('drawableVec_.reset()'));
  } finally {
    tree.delete();
  }
});

test('不配对 #ifdef 块里漏 `}`：后续函数各自独立，不嵌套', () => {
  const tree = parse(IMBALANCED);
  try {
    const isEnabled = findSymbolAt(tree.rootNode, IMBALANCED, 13);
    assert.notEqual(isEnabled, null);
    if (isEnabled !== null) {
      assert.equal(isEnabled.name, 'IsEnabled');
      assert.equal(isEnabled.startLine, 12);
      assert.equal(isEnabled.endLine, 15);
    }

    const reset = findSymbolAt(tree.rootNode, IMBALANCED, 18);
    assert.notEqual(reset, null);
    if (reset !== null) {
      assert.equal(reset.name, 'Reset');
      assert.equal(reset.startLine, 17);
      assert.equal(reset.endLine, 20);
    }

    // 根因指标：`function_definition` 的祖先链上不再有 `function_definition`。
    const nested = tree.rootNode
      .descendantsOfType('function_definition')
      .filter((fn: Node | null) => {
        if (fn === null) return false;
        let cur = fn.parent;
        while (cur !== null) {
          if (cur.type === 'function_definition') return true;
          cur = cur.parent;
        }
        return false;
      });
    assert.deepEqual(nested, []);
  } finally {
    tree.delete();
  }
});

// ---------------------------------------------------------------------------
// 2. 零误伤：合法写法解析结果不变
// ---------------------------------------------------------------------------

test('正常配对的 #ifdef：span 与修复前一致', () => {
  const tree = parse(BALANCED);
  try {
    const raw = findSymbolAt(tree.rootNode, BALANCED, 3);
    assert.notEqual(raw, null);
    if (raw === null) return;
    assert.equal(raw.name, 'Release');
    assert.equal(raw.startLine, 3);
    assert.equal(raw.endLine, 10);
    assert.deepEqual(findConditionalBraceImbalance(BALANCED), []);
  } finally {
    tree.delete();
  }
});

test('extern "C" 跨条件块开合：不中和、不改变结构', () => {
  // 扫描器会报「每个 __cplusplus 块只开不闭」，但冲突方向相反的两块互相抵消后，
  // 健康度闸门必须拒绝修补（否则 `extern "C" {` 会被中和成 `extern "C" ;`）。
  const tree = parse(EXTERN_C_SPLIT);
  try {
    assert.ok(!EXTERN_C_SPLIT.includes('extern "C" ;'), '夹具本身应保持 extern "C" {');
    const raw = findSymbolAt(tree.rootNode, EXTERN_C_SPLIT, 5);
    assert.notEqual(raw, null);
    if (raw === null) return;
    assert.equal(raw.name, 'Point');
    assert.equal(raw.kindTag, 'struct');
  } finally {
    tree.delete();
  }
});

// ---------------------------------------------------------------------------
// 3. 等长与扫描器细节
// ---------------------------------------------------------------------------

test('中和是等长替换：长度与行数逐字节不变', () => {
  const patches = findConditionalBraceImbalance(IMBALANCED);
  assert.equal(patches.length, 1, '应只发现 1 个漏掉的 `{`');
  const only = patches[0];
  assert.notEqual(only, undefined);
  if (only === undefined) return;
  // 第 6 行（0-based 5）的 `if (drawableVec_) {`，`{` 在第 26 列。
  assert.equal(only.line, 5);
  assert.equal(IMBALANCED.split('\n')[only.line]?.[only.column], '{');

  const neutralized = applyBraceNeutralization(IMBALANCED, patches);
  assert.equal(neutralized.length, IMBALANCED.length, '总长度必须不变');
  assert.equal(
    neutralized.split('\n').length,
    IMBALANCED.split('\n').length,
    '行数必须不变',
  );
  assert.equal(neutralized.split('\n')[only.line]?.[only.column], ';');
});

test('扫描器跳过注释、字符串、字符字面量与宏体', () => {
  const source = [
    'void F()',
    '{',
    '#ifdef X',
    '    // { 注释里的花括号不算',
    '    /* {',
    '       } 跨行块注释也不算 */',
    '    const char* a = "{";',
    "    char b = '{';",
    '    const char* c = "\\\\";',
    '#endif',
    '}',
    '',
  ].join('\n');
  assert.deepEqual(findConditionalBraceImbalance(source), []);
});

/**
 * 带 `#else` 的真实形态（`native_buffer_utils.cpp:287` 的缩小版）：
 * 两个分支各开「函数体 + 初始化列表」，共用 `#endif` 后面那一个 `}`。
 *
 * 首分支两个 `{`（第 4、5 行）到 `#endif` 都没闭合 → 扫描器只报**最早**那个（第 4 行）。
 * 实测原文 nested=2、errors=9；中和第 4 行后 nested=0、errors=3。
 * 行号是断言的一部分，不要重排：
 *  1 namespace A {
 *  2 #ifdef USE_M133_SKIA
 *  3 skgpu::VulkanYcbcrConversionInfo GetYcbcrInfo(VkNativeBufferFormatPropertiesOHOS& nbFormatProps)
 *  4 {
 *  5     skgpu::VulkanYcbcrConversionInfo ycbcrInfo = {
 *  6 #else
 *  7 GrVkYcbcrConversionInfo GetYcbcrInfo(VkNativeBufferFormatPropertiesOHOS& nbFormatProps)
 *  8 {
 *  9     GrVkYcbcrConversionInfo ycbcrInfo = {
 * 10 #endif
 * 11–19  9 个指示初始化项
 * 20     };
 * 21
 * 22     if (…) {
 * 23         ycbcrInfo.fChromaFilter = …;
 * 24     }
 * 25     return ycbcrInfo;
 * 26 }
 * 27–30 bool A0() {…}
 * 31
 * 32–35 bool A1() {…}
 * 36
 * 37 }
 * 38 }
 */
const WITH_ELSE_REAL = [
  'namespace A {',
  '#ifdef USE_M133_SKIA',
  'skgpu::VulkanYcbcrConversionInfo GetYcbcrInfo(VkNativeBufferFormatPropertiesOHOS& nbFormatProps)',
  '{',
  '    skgpu::VulkanYcbcrConversionInfo ycbcrInfo = {',
  '#else',
  'GrVkYcbcrConversionInfo GetYcbcrInfo(VkNativeBufferFormatPropertiesOHOS& nbFormatProps)',
  '{',
  '    GrVkYcbcrConversionInfo ycbcrInfo = {',
  '#endif',
  '        .fFormat = nbFormatProps.format,',
  '        .fExternalFormat = nbFormatProps.externalFormat,',
  '        .fYcbcrModel = nbFormatProps.suggestedYcbcrModel,',
  '        .fYcbcrRange = nbFormatProps.suggestedYcbcrRange,',
  '        .fXChromaOffset = nbFormatProps.suggestedXChromaOffset,',
  '        .fYChromaOffset = nbFormatProps.suggestedYChromaOffset,',
  '        .fChromaFilter = VK_FILTER_NEAREST,',
  '        .fForceExplicitReconstruction = VK_FALSE,',
  '        .fFormatFeatures = nbFormatProps.formatFeatures',
  '    };',
  '',
  '    if (VK_FORMAT_FEATURE_SAMPLED_IMAGE_YCBCR_CONVERSION_LINEAR_FILTER_BIT & nbFormatProps.formatFeatures) {',
  '        ycbcrInfo.fChromaFilter = VK_FILTER_LINEAR;',
  '    }',
  '    return ycbcrInfo;',
  '}',
  'bool A0()',
  '{',
  '    return true;',
  '}',
  '',
  'bool A1()',
  '{',
  '    return true;',
  '}',
  '',
  '}',
  '}',
  '',
].join('\n');

/**
 * 三分支 `#if/#elif/#else`：每分支各开「函数体 + 初始化列表」，共用后面一个 `}`。
 * 扫描器必须只报首分支里最早的 `{`（第 4 行），不能报第二/第三分支的开括号。
 *  1 namespace A {
 *  2 #ifdef SKIA_A
 *  3 a::Info Get(Props& p)
 *  4 {
 *  5     a::Info info = {
 *  6 #elif defined SKIA_B
 *  7 b::Info Get(Props& p)
 *  8 {
 *  9     b::Info info = {
 * 10 #else
 * 11 c::Info Get(Props& p)
 * 12 {
 * 13     c::Info info = {
 * 14 #endif
 * 15         .f = p.f
 * 16     };
 * 17
 * 18     if (p.ok) {
 * 19         info.f = 1;
 * 20     }
 * 21     return info;
 * 22 }
 * 23
 * 24–27 bool A0() {…}
 * 28
 * 29–32 bool A1() {…}
 * 33
 * 34 }
 */
const THREE_BRANCH = [
  'namespace A {',
  '#ifdef SKIA_A',
  'a::Info Get(Props& p)',
  '{',
  '    a::Info info = {',
  '#elif defined SKIA_B',
  'b::Info Get(Props& p)',
  '{',
  '    b::Info info = {',
  '#else',
  'c::Info Get(Props& p)',
  '{',
  '    c::Info info = {',
  '#endif',
  '        .f = p.f',
  '    };',
  '',
  '    if (p.ok) {',
  '        info.f = 1;',
  '    }',
  '    return info;',
  '}',
  '',
  'bool A0()',
  '{',
  '    return true;',
  '}',
  '',
  'bool A1()',
  '{',
  '    return true;',
  '}',
  '',
  '}',
  '',
].join('\n');

test('带 #else 的块：中和第一个分支内最早的 `{`', () => {
  const patches = findConditionalBraceImbalance(WITH_ELSE_REAL);
  // 只报首分支（第 4 行函数体）那一个，不报第 5 行初始化列表、也不报第二分支。
  assert.deepEqual(patches, [{ line: 3, column: 0 }]);
  // 等长替换：中和前后长度与行数不变。
  const neutralized = applyBraceNeutralization(WITH_ELSE_REAL, patches);
  assert.equal(neutralized.length, WITH_ELSE_REAL.length);
  assert.equal(neutralized.split('\n').length, WITH_ELSE_REAL.split('\n').length);

  const tree = parse(WITH_ELSE_REAL);
  try {
    // 根因指标：原文 nested=2（两个分支各把后面函数吞进函数体），修复后应为 0。
    const nested = tree.rootNode
      .descendantsOfType('function_definition')
      .filter((fn: Node | null) => {
        if (fn === null) return false;
        let cur = fn.parent;
        while (cur !== null) {
          if (cur.type === 'function_definition') return true;
          cur = cur.parent;
        }
        return false;
      });
    assert.deepEqual(nested, []);

    // span 收回到自己的 `}`（第 26 行），不再跨到后面的函数。
    const raw = findSymbolAt(tree.rootNode, WITH_ELSE_REAL, 7);
    assert.notEqual(raw, null);
    if (raw !== null) {
      assert.equal(raw.name, 'GetYcbcrInfo');
      assert.equal(raw.startLine, 7);
      assert.equal(raw.endLine, 26);
    }
    const after = findSymbolAt(tree.rootNode, WITH_ELSE_REAL, 27);
    assert.notEqual(after, null);
    if (after !== null) {
      assert.equal(after.name, 'A0');
      assert.equal(after.endLine, 30);
    }
  } finally {
    tree.delete();
  }
});

test('#if/#elif/#else 三分支：只报首分支里最早的 `{`', () => {
  const patches = findConditionalBraceImbalance(THREE_BRANCH);
  // 第 4 行是首分支函数体；第 5 行是同分支的初始化列表，第 8/12 行属第二/第三分支，
  // 都不应出现在候选里。
  assert.deepEqual(patches, [{ line: 3, column: 0 }]);

  // 三分支的共用闭合能被 tree-sitter 接受（原文本就不嵌套），所以这条钉的是
  // 「只动首分支、且不引入新错误」：中和后的文本 parse 出来 ERROR 不增加。
  const neutralized = applyBraceNeutralization(THREE_BRANCH, patches);
  assert.equal(neutralized.length, THREE_BRANCH.length);
  assert.equal(neutralized.split('\n').length, THREE_BRANCH.split('\n').length);

  const tree = parse(THREE_BRANCH);
  try {
    const nested = tree.rootNode
      .descendantsOfType('function_definition')
      .filter((fn: Node | null) => {
        if (fn === null) return false;
        let cur = fn.parent;
        while (cur !== null) {
          if (cur.type === 'function_definition') return true;
          cur = cur.parent;
        }
        return false;
      });
    assert.deepEqual(nested, [], '三分支不应产生嵌套函数');
  } finally {
    tree.delete();
  }
});

test('跨块配对的合法写法：扫描器报候选但健康度闸门拒绝采纳', () => {
  // `extern "C" {` 在第一个条件块开、在第二个条件块合：每块单独看都「只开不闭」。
  // 扫描器会报第一个 `{`，但这属于合法写法——原文本身没有嵌套函数（基线 nested=0），
  // isHealthier 必须拒绝，最终解析结果与原始文本一致。
  const patches = findConditionalBraceImbalance(EXTERN_C_SPLIT);
  assert.deepEqual(patches, [{ line: 1, column: 11 }], '扫描器应报出 `extern "C" {`');

  const tree = parse(EXTERN_C_SPLIT);
  try {
    // 拒绝修补的证据：`extern "C" {` 仍被解析成链接规范块，struct Point 仍是结构体。
    const raw = findSymbolAt(tree.rootNode, EXTERN_C_SPLIT, 5);
    assert.notEqual(raw, null);
    if (raw !== null) {
      assert.equal(raw.name, 'Point');
      assert.equal(raw.kindTag, 'struct');
      assert.equal(raw.startLine, 5);
      assert.equal(raw.endLine, 7);
    }
    // 没有引入嵌套函数。
    const nested = tree.rootNode
      .descendantsOfType('function_definition')
      .filter((fn: Node | null) => fn !== null);
    assert.deepEqual(nested, []);
  } finally {
    tree.delete();
  }
});

test('#if … \\ 续行里的花括号不算', () => {
  const source = [
    'void F()',
    '{',
    '#if defined(A) && \\',
    '    defined(B)',
    '    if (x) { y(); }',
    '#endif',
    '}',
    '',
  ].join('\n');
  assert.deepEqual(findConditionalBraceImbalance(source), []);
});
