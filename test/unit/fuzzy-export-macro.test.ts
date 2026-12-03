/**
 * 回归：C/C++ 定义行的**导出宏遮蔽**（`core/fuzzy.ts` 的 `class` 模式）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 这个缺陷为什么值得单独钉
 * ─────────────────────────────────────────────────────────────────────────
 * `class RSB_EXPORT RSRenderNode : public RSNode {` 是 OpenHarmony 里最常见的类声明
 * 写法。没有显式吃掉导出宏时，正则把 `RSB_EXPORT` 捕获成类名——于是在「渲染节点」
 * 这一问里，`graphic_2d` 子树捞出来的候选名全是 `RSB_EXPORT` / `RSC_EXPORT` 这类
 * 宏，`RSRenderNode` 一个都不出现。问题 1 的符号候选（`core/project/symbols.ts`）
 * 直接复用 `scanDefinitions`，所以这条正则的准确性**决定**了候选能不能用。
 *
 * 实测被遮蔽的样本（修复前）：
 * - `rosen/modules/render_service/core/rs_render_node.h:85` → `RSB_EXPORT`（应为 `RSRenderNode`）
 * - `rosen/modules/rs_node.h:90` → `RSC_EXPORT`（应为 `RSNode`）
 * 修复后两者都正确；`class TestAPI {` 这类「首字母大写但不是全大写宏」的类名不受影响。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { scanDefinitions } from '../../src/core/fuzzy.ts';

/** 在给定源码里找某个名字的定义行（1-based）。 */
function find(source: string, path: string, name: string) {
  return scanDefinitions(source, path).find((definition) => definition.name === name);
}

/* ------------------------------------------------------------------ */
/* 三种真实写法                                                        */
/* ------------------------------------------------------------------ */

test('导出宏在类名之前：`class RSB_EXPORT RSRenderNode` → 捕获 RSRenderNode', () => {
  const source = [
    'namespace OHOS::Rosen {',
    'class RSB_EXPORT RSRenderNode : public RSNode {',
    'public:',
    '    RSRenderNode();',
    '};',
    '}',
  ].join('\n');
  const hit = find(source, 'rosen/modules/render_service/core/rs_render_node.h', 'RSRenderNode');
  assert.ok(hit !== undefined, '必须捕获真正的类名');
  assert.equal(hit.line, 2);
  assert.equal(hit.kind, 'class');
  assert.equal(scanDefinitions(source, 'x.h').some((d) => d.name === 'RSB_EXPORT'), false,
    '导出宏不得被当成符号名');
});

test('`struct RSC_EXPORT RSNode` 同样不被宏遮蔽', () => {
  const source = 'struct RSC_EXPORT RSNode : public RSBaseNode { };';
  const hits = scanDefinitions(source, 'rosen/modules/rs_node.h');
  assert.deepEqual(hits.map((hit) => hit.name), ['RSNode']);
});

test('两个宏叠加时也能取到类名（`class A_EXPORT B_EXPORT Foo`）', () => {
  const source = 'class FOO_EXPORT BAR_EXPORT Widget { };';
  assert.equal(find(source, 'x.h', 'Widget')?.column, source.indexOf('Widget') + 1);
});

test('全大写类名后的 final 是关键字', () => {
  assert.equal(scanDefinitions('class POINT final { };', 'x.h')[0]?.name, 'POINT');
});

test('返回类型和符号同名时定位到定义名，折行签名使用相同列号', () => {
  for (const source of ['Value Value();', 'Value Value(int first,\n    int second);']) {
    assert.equal(find(source, 'x.h', 'Value')?.column, 7);
  }
});

/* ------------------------------------------------------------------ */
/* 不能误伤                                                            */
/* ------------------------------------------------------------------ */

test('首字母大写但不是全大写宏的类名不被吃掉：`class TestAPI` → TestAPI', () => {
  const hits = scanDefinitions('class TestAPI { };', 'x.h');
  assert.equal(hits[0]?.name, 'TestAPI');
});

test('普通类与模板类名不受影响', () => {
  assert.equal(scanDefinitions('class RSNode { };', 'x.h')[0]?.name, 'RSNode');
  assert.equal(scanDefinitions('template <typename T> class Box { };', 'x.h')[0]?.name, 'Box');
  // 模板参数里的 `>` 不能挡住类名（`template <class T>` 的 `class` 不是定义）。
  assert.equal(find('template <typename T, typename U> class Pair { };', 'x.h', 'Pair')?.kind, 'class');
});

test('全大写、但确实是类名的 `struct POINT` 不被当作宏吃掉', () => {
  // 宏遮蔽的判据是「一个全大写 token 后面**还有**一个标识符」，不是「全大写就像宏」。
  // `struct POINT {` 里 `POINT` 是行内唯一的类名，必须原样捕获。
  assert.equal(scanDefinitions('struct POINT { int x; };', 'x.h')[0]?.name, 'POINT');
});
