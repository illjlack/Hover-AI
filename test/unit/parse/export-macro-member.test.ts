/**
 * 类内成员声明前带**无参数导出宏**时，`findSymbolAt` 必须认出成员函数名。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 缺陷（2026-11-29 全树探针实测，`graphic_2d` 里行首带导出宏的 121 行）
 * ─────────────────────────────────────────────────────────────────────────
 * `NATIVEEXPORT` 这类宏 grammar 不认识，被当成**第一个类型名**，一行源码被切成两个
 * 兄弟节点：
 *
 *     field_declaration  «NATIVEEXPORT uint32_t»   ← 假节点，光标落在行首时命中的就是它
 *     declaration        «GetCapacity();»          ← 真声明
 *
 * 修复前 `pixel_map.h:124` 返回 `field "uint32_t"`。全树 60 行答错（59 行假 field、
 * 1 行乱名），三种碎片形态（见 `cpp.ts` 里「导出宏夹在返回类型前面的成员声明」一节）：
 *
 * | # | 形态 | 例子 |
 * |---|---|---|
 * | A | 假 `field_declaration` + 同行兄弟 `declaration` / `function_definition` | `NATIVEEXPORT uint32_t GetCapacity();` |
 * | B | 假节点自带 `bitfield_clause`（`::` 被当成位域冒号） | `NATIVEEXPORT std::shared_ptr<X> G();` |
 * | C | 同 B，但 `call_expression` 藏在 `ERROR` 里 | `NATIVEEXPORT OHOS::X G();` |
 * | D | 同 B，但声明的是**字段**：尾巴是 declarator，没有 `call_expression` | `RSB_EXPORT static std::map<K, V> x_;`（错答 `field "std"`） |
 *
 * 修复后探针 120/120 正确（剩 1 行是 `#define` 内的文本，不在本节范围）。
 * 形态 D 另在 `graphic_2d` 全树另找到 8 行（`rs_render_node.h:1463` +
 * `rs_profiler.h:910/914/919-921/923/924`），修复后全部给出 `field` + 真名字。
 *
 * 本文件同时钉住**不能被误伤**的形态：普通成员函数、普通字段、带初始化器的字段、
 * 位域——以及文件作用域的 `NATIVEEXPORT void FreeFunc();`（修复前就正确）。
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
function at(source: string, line: number): { name: string; kind: string; scope: string | null } | null {
  const ctx = extractSymbol(source, 'fixture.cpp', line, { detail: 'brief', syntax });
  return ctx === null ? null : { name: ctx.name, kind: ctx.kind, scope: ctx.enclosingContext };
}

/* ------------------------------------------------------------------ */
/* 一、形态 A：同行兄弟 declaration / function_definition              */
/* ------------------------------------------------------------------ */

test('导出宏 + 基本类型返回：NATIVEEXPORT uint32_t GetCapacity(); → method', () => {
  // 真实样本 `pixel_map.h:86`。
  const src = ['class A {', 'public:', '  NATIVEEXPORT uint32_t GetCapacity();', '};'].join('\n');
  assert.deepEqual(at(src, 3), { name: 'GetCapacity', kind: 'method', scope: 'A' });
});

test('导出宏 + const 限定：NATIVEEXPORT uint32_t GetUniqueId() const → method', () => {
  // 真实样本 `pixel_map.h:145`（无分号，下一行是 `{`）。
  const src = ['class A {', 'public:', '  NATIVEEXPORT uint32_t GetUniqueId() const;', '};'].join('\n');
  assert.deepEqual(at(src, 3), { name: 'GetUniqueId', kind: 'method', scope: 'A' });
});

test('导出宏 + 引用参数：NATIVEEXPORT uint32_t GetMainColor(Color &c); → method', () => {
  // 真实样本 `color_picker.h:87`。
  const src = ['class A {', 'public:', '  NATIVEEXPORT uint32_t GetMainColor(Color &c);', '};'].join('\n');
  assert.deepEqual(at(src, 3), { name: 'GetMainColor', kind: 'method', scope: 'A' });
});

test('导出宏 + 带函数体（跨行）：NATIVEEXPORT uint32_t GetCapacity()\\n{ … }', () => {
  // 真实样本 `pixel_map.h:124`，碎片的兄弟是 function_definition 而不是 declaration。
  const src = [
    'class A {',
    'public:',
    '  NATIVEEXPORT uint32_t GetCapacity()',
    '  {',
    '    return 1;',
    '  }',
    '};',
  ].join('\n');
  assert.deepEqual(at(src, 3), { name: 'GetCapacity', kind: 'method', scope: 'A' });
});

test('导出宏 + 同行后续还有别的成员：只取紧随其后的那条声明', () => {
  const src = ['class A {', '  NATIVEEXPORT uint32_t GetNum();', '  int h;', '};'].join('\n');
  assert.deepEqual(at(src, 2), { name: 'GetNum', kind: 'method', scope: 'A' });
  assert.deepEqual(at(src, 3), { name: 'h', kind: 'field', scope: 'A' });
});

/* ------------------------------------------------------------------ */
/* 二、形态 B/C：整条声明被吞进 bitfield_clause                        */
/* ------------------------------------------------------------------ */

test('导出宏 + std::shared_ptr 返回：NATIVEEXPORT std::shared_ptr<X> G(); → method', () => {
  // 真实样本 `color_picker.h:86`。
  const src = ['class A {', 'public:', '  NATIVEEXPORT std::shared_ptr<X> GetScaledPixelMap();', '};'].join('\n');
  assert.deepEqual(at(src, 3), {
    name: 'GetScaledPixelMap',
    kind: 'method',
    scope: 'A',
  });
});

test('导出宏 + static + 嵌套模板参数：static std::shared_ptr<X> Create(const std::shared_ptr<Y>& p);', () => {
  // 真实样本 `color_picker.h:82` / `pixel_map.h:69`。
  const src = [
    'class A {',
    'public:',
    '  NATIVEEXPORT static std::shared_ptr<ColorPicker> CreateColorPicker(const std::shared_ptr<PixelMap>& pixmap);',
    '};',
  ].join('\n');
  assert.deepEqual(at(src, 3), {
    name: 'CreateColorPicker',
    kind: 'method',
    scope: 'A',
  });
});

test('导出宏 + 限定名返回（形态 C，call_expression 在 ERROR 里）：OHOS::ColorManager::ColorSpace G();', () => {
  // 真实样本 `pixel_map.h:163`（在 `#ifdef` 块内，见下一节）。
  const src = ['class A {', 'public:', '  NATIVEEXPORT OHOS::ColorManager::ColorSpace InnerGetGrColorSpace();', '};'].join('\n');
  assert.deepEqual(at(src, 3), {
    name: 'InnerGetGrColorSpace',
    kind: 'method',
    scope: 'A',
  });
});

test('导出宏 + 带函数体的 std::shared_ptr 返回：只取函数名', () => {
  // 真实样本 `pixel_map.h:164`：同一形态但有体。
  const src = [
    'class A {',
    'public:',
    '  NATIVEEXPORT std::shared_ptr<OHOS::ColorManager::ColorSpace> InnerGetPtr()',
    '  {',
    '    return ptr_;',
    '  }',
    '};',
  ].join('\n');
  assert.deepEqual(at(src, 3), { name: 'InnerGetPtr', kind: 'method', scope: 'A' });
});

test('导出宏 + std::vector 返回（跨行头）：NATIVEEXPORT std::vector<Color> GetTop(uint32_t n) const;', () => {
  const src = [
    'class A {',
    'public:',
    '  NATIVEEXPORT std::vector<ColorManager::Color> GetTopProportionColors(uint32_t n) const;',
    '};',
  ].join('\n');
  assert.deepEqual(at(src, 3), {
    name: 'GetTopProportionColors',
    kind: 'method',
    scope: 'A',
  });
});

/* ------------------------------------------------------------------ */
/* 三、`#ifdef` 包裹的成员列表（真实 pixel_map.h:160-169 的形态）      */
/* ------------------------------------------------------------------ */

test('类体里的 #ifdef 块：里面的导出宏成员仍要认出', () => {
  // 实测：`#ifdef` 会把分支内容收进 `preproc_ifdef` 节点，成员不再是
  // `field_declaration_list` 的直接子节点。只认后者会漏掉 `pixel_map.h:163/164`。
  const src = [
    'class A {',
    '#ifdef FLAG',
    '  NATIVEEXPORT uint32_t GetInner();',
    '  NATIVEEXPORT std::shared_ptr<X> GetInnerPtr()',
    '  {',
    '    return p_;',
    '  }',
    '#endif',
    '  int h;',
    '};',
  ].join('\n');
  assert.deepEqual(at(src, 3), { name: 'GetInner', kind: 'method', scope: 'A' });
  assert.deepEqual(at(src, 4), { name: 'GetInnerPtr', kind: 'method', scope: 'A' });
  assert.deepEqual(at(src, 9), { name: 'h', kind: 'field', scope: 'A' });
});

/* ------------------------------------------------------------------ */
/* 四、防回归：这些形态本来正确，修复不能改坏                          */
/* ------------------------------------------------------------------ */

test('普通成员函数：uint32_t NormalMember(); 仍是 method', () => {
  const src = ['class A {', 'public:', '  uint32_t NormalMember();', '};'].join('\n');
  assert.deepEqual(at(src, 3), { name: 'NormalMember', kind: 'method', scope: 'A' });
});

test('普通字段：uint32_t field_; 仍是 field "field_"（不能被误判成函数）', () => {
  const src = ['class A {', 'public:', '  uint32_t field_;', '};'].join('\n');
  assert.deepEqual(at(src, 3), { name: 'field_', kind: 'field', scope: 'A' });
});

test('带初始化器的字段：uint32_t x = 3; 仍是 field "x"', () => {
  const src = ['class A {', 'public:', '  uint32_t x = 3;', '};'].join('\n');
  assert.deepEqual(at(src, 3), { name: 'x', kind: 'field', scope: 'A' });
});

test('位域：uint32_t flag : 3; 仍是 field "flag"', () => {
  const src = ['class A {', 'public:', '  uint32_t flag : 3;', '};'].join('\n');
  assert.deepEqual(at(src, 3), { name: 'flag', kind: 'field', scope: 'A' });
});

test('宏 + 真字段（形态相同）：NATIVEEXPORT uint32_t field_; 不能变成函数', () => {
  // 与缺陷形态几乎一致，区别是假节点右边跟的是 `field_;`（没有函数声明器）。
  // 修复必须放过它——它声明的是字段。这里钉住 kind 不是 method/function，
  // 名字也不是返回类型或宏名（具体标签由既有 field 判定给出）。
  const src = ['class A {', 'public:', '  NATIVEEXPORT uint32_t field_;', '};'].join('\n');
  const got = at(src, 3);
  assert.notEqual(got, null, '至少要把这一行认成某个符号');
  assert.notEqual(got?.kind, 'method', '不能是 method');
  assert.notEqual(got?.kind, 'function', '不能是 function');
  assert.notEqual(got?.name, 'NATIVEEXPORT', '名字不能是宏名');
});

test('宏 + 带初始化器的字段：NATIVEEXPORT uint32_t x = 3; 不能变成函数', () => {
  const src = ['class A {', 'public:', '  NATIVEEXPORT uint32_t x = 3;', '};'].join('\n');
  const got = at(src, 3);
  assert.notEqual(got?.kind, 'method', '不能是 method');
  assert.notEqual(got?.kind, 'function', '不能是 function');
});

test('宏 + 位域：NATIVEEXPORT uint32_t flag : 3; 不能变成函数', () => {
  const src = ['class A {', 'public:', '  NATIVEEXPORT uint32_t flag : 3;', '};'].join('\n');
  const got = at(src, 3);
  assert.notEqual(got?.kind, 'method', '不能是 method');
  assert.notEqual(got?.kind, 'function', '不能是 function');
});

test('全大写类型名（不是宏）：struct FOO 的成员照常', () => {
  const src = ['struct FOO {', '  uint32_t Get();', '  int x;', '};'].join('\n');
  assert.deepEqual(at(src, 2), { name: 'Get', kind: 'method', scope: 'FOO' });
  assert.deepEqual(at(src, 3), { name: 'x', kind: 'field', scope: 'FOO' });
});

test('导出宏 + bool 返回（树把它放进 ERROR，修复前就正确）仍正确', () => {
  // `NATIVEEXPORT bool IsBlack(...) const;` 的 AST 是
  // `field_declaration(type_identifier, ERROR(bool), function_declarator)`，
  // 走常规路径即可，恢复逻辑不应改坏它。
  const src = ['class A {', 'public:', '  NATIVEEXPORT bool IsBlack(uint32_t c) const;', '};'].join('\n');
  assert.deepEqual(at(src, 3), { name: 'IsBlack', kind: 'method', scope: 'A' });
});

test('导出宏 + 指针返回（修复前就正确）仍正确', () => {
  const src = ['class A {', 'public:', '  NATIVEEXPORT const uint8_t *GetPixel(int32_t x, int32_t y);', '};'].join('\n');
  assert.deepEqual(at(src, 3), { name: 'GetPixel', kind: 'method', scope: 'A' });
});

/* ------------------------------------------------------------------ */
/* 五、文件作用域：不在类体内，不归本恢复逻辑管                        */
/* ------------------------------------------------------------------ */

test('文件作用域 NATIVEEXPORT void FreeFunc(); 不能崩，行为钉住', () => {
  // 实测：这种写法是一个完整的 `declaration`（`type_identifier(NATIVEEXPORT)` +
  // `ERROR(void)` + `function_declarator(FreeFunc)`），`findSymbolAt` 本来就能认出
  // `FreeFunc`。这里钉住「修复没有把它改坏」，不强求 kind 是 function（`ERROR` 节点
  // 的存在让 kind 判定的输入形态不如类内干净，但名字必须是函数名）。
  const src = 'NATIVEEXPORT void FreeFunc();';
  const got = at(src, 1);
  assert.notEqual(got, null, '不能返回 null');
  assert.equal(got?.name, 'FreeFunc', '名字必须是 FreeFunc');
});

test('文件作用域里连续两个导出宏函数：各自认出自己的名字', () => {
  const src = ['NATIVEEXPORT void FreeFunc();', 'NATIVEEXPORT uint32_t FreeRet();'].join('\n');
  assert.equal(at(src, 1)?.name, 'FreeFunc');
  assert.equal(at(src, 2)?.name, 'FreeRet');
});

test('函数体内的 #ifdef 局部声明：不能被当成员函数', () => {
  const src = [
    'class A {',
    '  void Outer()',
    '  {',
    '#ifdef FLAG',
    '    NATIVEEXPORT void Local();',
    '#endif',
    '  }',
    '};',
  ].join('\n');
  // 局部声明按 04 §1.5.3 应上溯到所在函数 Outer，而不是编出一个叫 Local 的成员。
  assert.equal(at(src, 5)?.name, 'Outer', '应上溯到所在函数 Outer');
});

/* ------------------------------------------------------------------ */
/* 六、命名空间里的类：scope 要完整                                    */
/* ------------------------------------------------------------------ */

test('命名空间里的类：NATIVEEXPORT uint32_t G(); 的 scope 含命名空间 + 类名', () => {
  const src = [
    'namespace OHOS {',
    'namespace Rosen {',
    'class Widget {',
    'public:',
    '  NATIVEEXPORT uint32_t GetWidth();',
    '};',
    '}',
    '}',
  ].join('\n');
  assert.deepEqual(at(src, 5), {
    name: 'GetWidth',
    kind: 'method',
    scope: 'OHOS::Rosen::Widget',
  });
});

/* ------------------------------------------------------------------ */
/* 七、形态 D：被切碎的真字段（`RSB_EXPORT static std::… x_;`）          */
/*                                                                      */
/* 与一~三同源：宏被当成第一个类型名，`::` 被当成位域冒号。区别是这些     */
/* 行声明的是**字段**而不是函数，错答是 `field "std"`（类型残片）而不是   */
/* 正确的字段名。修复必须给 `field` + 真名字，绝不能变成 method。         */
/* 真实样本：`rs_render_node.h:1463`、`rs_profiler.h:910/914/919-921/923/924`。 */
/* ------------------------------------------------------------------ */

test('真字段：RSB_EXPORT static std::map<…> x; → field 真名字', () => {
  // 真实样本 `rs_render_node.h:1463`。
  const src = [
    'class A {',
    '  RSB_EXPORT static std::map<NodeId, std::weak_ptr<P>> unpairedTransitions_;',
    '};',
  ].join('\n');
  assert.deepEqual(at(src, 2), { name: 'unpairedTransitions_', kind: 'field', scope: 'A' });
});

test('真字段：RSB_EXPORT static std::atomic<int8_t> x_; → field 真名字', () => {
  // 真实样本 `rs_profiler.h:914`。
  const src = ['class A {', '  RSB_EXPORT static std::atomic<int8_t> signalFlagChanged_;', '};'].join('\n');
  assert.deepEqual(at(src, 2), { name: 'signalFlagChanged_', kind: 'field', scope: 'A' });
});

test('真字段：NATIVEEXPORT std::string name; → field "name"', () => {
  // 最少见的形态：没有 `static`，`std::string` 一段，尾部是裸 identifier。
  const src = ['class A {', '  NATIVEEXPORT std::string name;', '};'].join('\n');
  assert.deepEqual(at(src, 2), { name: 'name', kind: 'field', scope: 'A' });
});

test('真字段 + 无模板的 std 类型：RSB_EXPORT static std::atomic_uint32_t mode_;', () => {
  // 真实样本 `rs_profiler.h:910`——`atomic_uint32_t` 不是模板，`::` 后面直接跟名字。
  const src = ['class A {', '  RSB_EXPORT static std::atomic_uint32_t mode_;', '};'].join('\n');
  assert.deepEqual(at(src, 2), { name: 'mode_', kind: 'field', scope: 'A' });
});

test('真字段 + 数组：RSB_EXPORT static std::vector<int> arr[4]; → field "arr"', () => {
  const src = ['class A {', '  RSB_EXPORT static std::vector<int> arr[4];', '};'].join('\n');
  assert.deepEqual(at(src, 2), { name: 'arr', kind: 'field', scope: 'A' });
});

test('真字段 + 指针 / 引用：std::string* ptr_; / std::string& ref_;', () => {
  const src = [
    'class A {',
    '  RSB_EXPORT static std::string* ptr_;',
    '  RSB_EXPORT static std::string& ref_;',
    '};',
  ].join('\n');
  assert.deepEqual(at(src, 2), { name: 'ptr_', kind: 'field', scope: 'A' });
  assert.deepEqual(at(src, 3), { name: 'ref_', kind: 'field', scope: 'A' });
});

test('真字段 + 初始化器：RSB_EXPORT static std::atomic<int> x_ = 3; → field "x_"', () => {
  const src = ['class A {', '  RSB_EXPORT static std::atomic<int> x_ = 3;', '};'].join('\n');
  assert.deepEqual(at(src, 2), { name: 'x_', kind: 'field', scope: 'A' });
});

test('真字段 + 模板里有函数类型参数：std::map<K, std::function<void()>> cb_;', () => {
  // `std::function<void()>` 里有 `call_expression«void()»`，但它的 `function` 是
  // `primitive_type` 不是 `identifier`，形态 B/C 不会误认（`callExpressionInFakeField`
  // 的 `fn.type !== 'identifier'` 保险）；字段名必须是 `cb_` 而不是 `std`。
  const src = [
    'class A {',
    '  RSB_EXPORT static std::map<K, std::function<void()>> cb_;',
    '};',
  ].join('\n');
  assert.deepEqual(at(src, 2), { name: 'cb_', kind: 'field', scope: 'A' });
});

test('真字段 + 真位域：RSB_EXPORT static std::atomic<int> flag : 3; → field "flag"', () => {
  // `::` 与真位宽冒号同时出现：名字在 `ERROR«::atomic<int> flag»` 尾巴上，
  // 最后一个 `bitfield_clause` 只是位宽 `3`。
  const src = ['class A {', '  RSB_EXPORT static std::atomic<int> flag : 3;', '};'].join('\n');
  assert.deepEqual(at(src, 2), { name: 'flag', kind: 'field', scope: 'A' });
});

test('反向：RSB_EXPORT static bool IsBlack(uint32_t c) const; 仍是 method（不能被字段逻辑抢走）', () => {
  // 与字段形态只差「有参数表」——若字段恢复不检查 `function_declarator`，
  // 会从 `ERROR«bool»` 里读出一个叫 `bool` 的字段。
  const src = ['class A {', '  RSB_EXPORT static bool IsBlack(uint32_t c) const;', '};'].join('\n');
  assert.deepEqual(at(src, 2), { name: 'IsBlack', kind: 'method', scope: 'A' });
});

test('反向：RSB_EXPORT static std::shared_ptr<X> Create(); 仍是 method', () => {
  const src = ['class A {', '  RSB_EXPORT static std::shared_ptr<X> Create();', '};'].join('\n');
  assert.deepEqual(at(src, 2), { name: 'Create', kind: 'method', scope: 'A' });
});

test('回归：普通字段 uint32_t plainField_; 不受影响', () => {
  const src = ['class A {', 'public:', '  uint32_t plainField_;', '};'].join('\n');
  assert.deepEqual(at(src, 3), { name: 'plainField_', kind: 'field', scope: 'A' });
});

test('保守：多声明 RSB_EXPORT static int a, b; 不猜（保持修复前行为）', () => {
  // 用户可能悬停 a 或 b，单挑一个都是猜；这里钉住「没有变成 method/function，
  // 也没有报出 b」。修复前后一致（仍返回类型残片），留给后续单独处理。
  const src = ['class A {', '  RSB_EXPORT static int a, b;', '};'].join('\n');
  const got = at(src, 2);
  assert.notEqual(got?.kind, 'method', '不能是 method');
  assert.notEqual(got?.kind, 'function', '不能是 function');
  assert.notEqual(got?.name, 'b', '不能只挑最后一个名字');
});
