/**
 * C++ 导出宏夹在 `class` / `struct` / `union` 与类名之间时的解析回归。
 *
 * 背景（tree-sitter-cpp 0.23.4 实测，`hasError` 居然是 false，不能靠 hasError 拦）：
 *
 * ```cpp
 * class DRAWING_API Matrix44 { public: void Set(int v); };
 * ```
 *
 * 会被解析成
 *
 * ```text
 * (function_definition
 *   type: (class_specifier name: (type_identifier))   ← 整个 class_specifier 被吸进 type 位
 *   declarator: (identifier)                          ← DRAWING_API 后面的名字成了“函数名”
 *   body: (compound_statement (labeled_statement ...))) ; public: 变成 label
 * ```
 *
 * 于是类体内的成员**不在 `class_specifier` 下**：`Set` 被判成 `function` 而不是 `method`，
 * `explicit operator Matrix() const` 这类转换运算符甚至抽不到。
 *
 * 修复位置是 `treesitter.ts` 的 `parse()`：喂给 tree-sitter 之前把类头里的导出宏名
 * **等长**替换成空格（`maskExportMacrosInClassHeads`）。这个文件把「修好了」和
 * 「不会误伤」都钉住，尤其钉住**等长**这个前提——`bodyOpenOffset` 与 `findSymbolAt`
 * 的行号都拿**原始** source 计算，一旦替换改变长度就会整体错位。
 *
 * 规模参考（`L2/source/foundation/graphic/graphic_2d` 只读统计）：`class <全大写宏> <类名>`
 * 形态 593 处 / 496 个文件，宏名 `RSB_EXPORT` / `RSC_EXPORT` / `DRAWING_API` /
 * `RS_EXPORT` / `RSB_EXPORT_TMP` / `FFI_EXPORT` / `TEXTING_API` / `PROPERTY_EXPORT`。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Tree } from 'web-tree-sitter';

import { findSymbolAt, findSymbolByName } from '../../../src/core/parse/cpp.ts';
import {
  initSyntax,
  maskExportMacrosInClassHeads,
} from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

const REPO_ROOT = process.cwd();

/** 只读的真实源码根（与 real-source.test.ts 同一份）。 */
const WS = '/home/developer/L2/source/foundation/graphic/graphic_2d';

let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/** 解析一段内联 C++ 源码；返回 `{ tree, source }`（source 是**原始**文本）。 */
function parseCpp(source: string) {
  const tree = syntax.parse(source, 'export-macro.cpp');
  assert.notEqual(tree, null, '应能解析 export-macro.cpp');
  if (tree === null) throw new Error('解析失败');
  return tree;
}

// ---------------------------------------------------------------------------
// 1. 主收益：宏夹在关键字与类名之间时，成员是 method 且 scope 正确
// ---------------------------------------------------------------------------

test('export-macro: class DRAWING_API M 的成员是 method，scope=M', () => {
  const source = `class DRAWING_API M {
public:
    void Set();
};`;
  const tree = parseCpp(source);
  // 修复的关键证据：类体回到 class_specifier 里（不是被吸进 function_definition）。
  assert.equal(tree.rootNode.namedChildren[0]?.type, 'class_specifier', '根节点下应是 class_specifier');
  assert.equal(tree.rootNode.hasError, false, '遮蔽后仍不应有语法错误');

  const set = findSymbolByName(tree.rootNode, source, 'Set');
  assert.notEqual(set, null, 'Set 应能抽到');
  assert.equal(set?.kindTag, 'method', 'Set 应是 method，不是 function');
  assert.equal(set?.inClassScope, true, 'Set 应处于类作用域');
  assert.equal(set?.scope, 'M');
});

test('export-macro: struct RSB_EXPORT S 的字段是 field，scope=S', () => {
  const source = `struct RSB_EXPORT S {
    int x;
    void Draw();
};`;
  const tree = parseCpp(source);

  const x = findSymbolByName(tree.rootNode, source, 'x');
  assert.equal(x?.kindTag, 'field', '字段 x 应判 field');
  assert.equal(x?.scope, 'S', '字段 scope 应是 S');

  const draw = findSymbolByName(tree.rootNode, source, 'Draw');
  assert.equal(draw?.kindTag, 'method', '成员函数 Draw 应判 method');
  assert.equal(draw?.scope, 'S');
});

test('export-macro: 模板里的 class RSB_EXPORT Box 的成员是 method', () => {
  const source = `template <typename T>
class RSB_EXPORT Box {
public:
    void Put(T v);
};`;
  const tree = parseCpp(source);

  const put = findSymbolByName(tree.rootNode, source, 'Put');
  assert.equal(put?.kindTag, 'method', '模板类里的 Put 应判 method');
  assert.equal(put?.scope, 'Box');
  assert.equal(put?.inClassScope, true);
});

// ---------------------------------------------------------------------------
// 2. 最直接的收益：宏类里的转换运算符能抽到、且是 method
// ---------------------------------------------------------------------------

test('export-macro: 宏类里的 explicit operator Matrix() 能抽到且是 method', () => {
  const source = `class DRAWING_API Matrix44 {
public:
    void Set(int v);
    explicit operator Matrix() const;
};`;
  const tree = parseCpp(source);

  const conv = findSymbolByName(tree.rootNode, source, 'operator Matrix');
  assert.notEqual(conv, null, '转换运算符应能抽到（修复前是 undefined）');
  assert.equal(conv?.kindTag, 'method', '转换运算符应是 method');
  assert.equal(conv?.inClassScope, true);
  assert.equal(conv?.scope, 'Matrix44');
  // 名字只到目标类型，不含参数表与限定符。
  assert.equal(conv?.signature.includes('operator Matrix'), true, '签名应含 operator Matrix');
});

// ---------------------------------------------------------------------------
// 3. 偏移不变性（等长替换的前提，最容易在后续改动中被破坏）
// ---------------------------------------------------------------------------

test('export-macro: 遮蔽是等长替换，bodyOpenOffset 指向原字符串的 `{`', () => {
  const source = `class DRAWING_API Matrix44 {
public:
    void Set(int v);
};`;
  const masked = maskExportMacrosInClassHeads(source, 'cpp');
  assert.equal(masked.length, source.length, '遮蔽后长度必须完全相同');
  assert.equal(
    (masked.match(/\n/g) ?? []).length,
    (source.match(/\n/g) ?? []).length,
    '遮蔽不能增删换行',
  );
  // 只有宏名那几个字符变成空格，其余逐字相同。
  assert.equal(masked.replace(/ /g, ''), source.replace(/DRAWING_API/g, '').replace(/ /g, ''));

  const tree = parseCpp(source);
  const cls = findSymbolByName(tree.rootNode, source, 'Matrix44');
  assert.notEqual(cls, null, '类本身应能抽到');
  assert.equal(cls?.kindTag, 'class');
  assert.notEqual(cls?.bodyOpenOffset, null, '类应有成员列表的 `{` 偏移');
  // 这条断言是「坐标一致」的直接证明：用**原始** source 按 tree 给的偏移取字符。
  assert.equal(source[cls?.bodyOpenOffset as number], '{', 'bodyOpenOffset 必须指向原字符串的 {');
});

test('export-macro: 多行签名里的方法体偏移仍对齐原字符串', () => {
  const source = `class DRAWING_API Widget
{
public:
    int Compute(int a,
                int b) { return a + b; }
};`;
  const tree = parseCpp(source);
  const fn = findSymbolByName(tree.rootNode, source, 'Compute');
  assert.equal(fn?.kindTag, 'method', 'Compute 应是 method');
  assert.notEqual(fn?.bodyOpenOffset, null, 'Compute 应有函数体');
  assert.equal(source[fn?.bodyOpenOffset as number], '{', '函数体 `{` 偏移应落在原字符串');
  assert.equal(fn?.body, ' return a + b; ', '函数体文本取原字符串切片，不应错位');
});

// ---------------------------------------------------------------------------
// 4. 不误伤（这些形态本来解析正确，遮蔽逻辑必须放过它们）
// ---------------------------------------------------------------------------

test('export-macro: class A : public B 不被误伤', () => {
  const source = `class A : public B {
    void F();
};`;
  const tree = parseCpp(source);
  const cls = findSymbolByName(tree.rootNode, source, 'A');
  assert.equal(cls?.kindTag, 'class', 'A 仍是 class');
  const fn = findSymbolByName(tree.rootNode, source, 'F');
  assert.equal(fn?.kindTag, 'method', 'F 仍是 method');
  assert.equal(fn?.scope, 'A');
});

test('export-macro: class Foo final 不被误伤', () => {
  const source = `class Foo final {
    void F();
};`;
  const tree = parseCpp(source);
  assert.equal(findSymbolByName(tree.rootNode, source, 'Foo')?.kindTag, 'class');
  const fn = findSymbolByName(tree.rootNode, source, 'F');
  assert.equal(fn?.kindTag, 'method', 'final 类里的 F 仍是 method');
});

test('export-macro: class __attribute__((...)) Foo 不被误伤', () => {
  const source = `class __attribute__((visibility("default"))) Foo {
    void F();
};`;
  const tree = parseCpp(source);
  assert.equal(findSymbolByName(tree.rootNode, source, 'Foo')?.kindTag, 'class');
  const fn = findSymbolByName(tree.rootNode, source, 'F');
  assert.equal(fn?.kindTag, 'method', 'attribute 类里的 F 仍是 method');
});

test('export-macro: 全大写类名本身（class FOO final）不被当成宏遮蔽', () => {
  const source = `class FOO final {
    void F();
};`;
  // 遮蔽函数必须原样返回（`FOO` 之后紧跟关键字 final，不是「宏 + 类名」）。
  assert.equal(maskExportMacrosInClassHeads(source, 'cpp'), source, '不应遮蔽');
  const tree = parseCpp(source);
  assert.equal(findSymbolByName(tree.rootNode, source, 'FOO')?.kindTag, 'class', 'FOO 仍是类名');
  assert.equal(findSymbolByName(tree.rootNode, source, 'F')?.kindTag, 'method');
});

test('export-macro: C 的 `struct TYPE var;` 不被遮蔽（不被误拆成类定义）', () => {
  const source = `struct HAL_UART_CFG_T config;
struct POINT pt;
struct AABB A, *PA;`;
  // 遮蔽函数必须原样返回：这是「类型 + 变量名」，不是「宏 + 类名」。
  assert.equal(maskExportMacrosInClassHeads(source, 'cpp'), source, '变量声明不应被遮蔽');

  // 行为对照：若错误遮蔽，`config` 会变成 struct 名、`HAL_UART_CFG_T` 消失。
  // 这里直接断言**未遮蔽**路径下 tree-sitter 的结果：`HAL_UART_CFG_T` 是 struct 名、
  // `config` 是变量。遮蔽关闭时，`struct HAL_UART_CFG_T config;` 解析为
  // `declaration(type: struct_specifier(name: HAL_UART_CFG_T), declarator: config)`。
  const tree = parseCpp(source);
  assert.equal(findSymbolByName(tree.rootNode, source, 'HAL_UART_CFG_T')?.kindTag, 'struct');
  // `config` 在本层会被抽成 `declaration → constant`（类型名不是 `config`）。
  assert.equal(findSymbolByName(tree.rootNode, source, 'config')?.kindTag, 'constant');
  assert.equal(findSymbolByName(tree.rootNode, source, 'HAL_UART_CFG_T')?.name, 'HAL_UART_CFG_T');
});

test('export-macro: `struct ITTAPI ITTAPI;` 这类同名写法不被遮蔽', () => {
  const source = `struct ITTAPI ITTAPI;
class SENS SENS;`;
  // `typedef struct X X;` 的写法：类型名与标签名相同，不是「宏 + 类名」。
  assert.equal(maskExportMacrosInClassHeads(source, 'cpp'), source, '同名 token 不应被当宏遮蔽');
});

test('export-macro: 注释与字符串字面量里的同形文本无害（长度与行号不变）', () => {
  const source = `// class DRAWING_API Fake
const char* s = "class DRAWING_API Fake2";
class DRAWING_API Real {
    void F();
};`;
  const masked = maskExportMacrosInClassHeads(source, 'cpp');
  assert.equal(masked.length, source.length, '注释/字面量命中时也必须等长');
  const tree = parseCpp(source);
  // 注释/字面量不影响真实类：类与成员照常。
  assert.equal(findSymbolByName(tree.rootNode, source, 'Real')?.kindTag, 'class');
  const fn = findSymbolByName(tree.rootNode, source, 'F');
  assert.equal(fn?.kindTag, 'method');
  assert.equal(fn?.startLine, 4, '行号应与原字符串一致（第 4 行）');
});

// ---------------------------------------------------------------------------
// 5. 语言边界：`.ts` / `.ets` 一行都不许动
// ---------------------------------------------------------------------------

test('export-macro: `.ts` / `.ets` 不做遮蔽（纯函数层）', () => {
  const source = 'class DRAWING_API Matrix44 { }';
  assert.equal(maskExportMacrosInClassHeads(source, 'ts'), source, '.ts 原样返回');
  assert.equal(maskExportMacrosInClassHeads(source, 'ets'), source, '.ets 原样返回');
  assert.notEqual(maskExportMacrosInClassHeads(source, 'cpp'), source, '.cpp 才遮蔽');
  assert.notEqual(maskExportMacrosInClassHeads(source, 'c'), source, '.c 也遮蔽');

  // 端到端：`.ts` 里这段就是合法的 `class DRAWING_API`（类名 DRAWING_API 后跟类体），
  // 解析结果与遮蔽逻辑无关，只要 `program` 能出来即可。
  const tsTree = syntax.parse('class A { m() { return 1; } }\n', 'x.ts');
  assert.equal(tsTree?.rootNode.type, 'program');
});

// ---------------------------------------------------------------------------
// 6. 回归：无宏的普通类仍然 method / inClassScope
// ---------------------------------------------------------------------------

test('export-macro 回归: 无宏的普通类成员仍是 method', () => {
  const source = `class Matrix44 {
public:
    void Set(int v);
};`;
  assert.equal(maskExportMacrosInClassHeads(source, 'cpp'), source, '无宏不应被改动');
  const tree = parseCpp(source);
  const set = findSymbolByName(tree.rootNode, source, 'Set');
  assert.equal(set?.kindTag, 'method');
  assert.equal(set?.inClassScope, true);
  assert.equal(set?.scope, 'Matrix44');
});

test('export-macro 回归: 文件作用域的同名自由函数仍是 function', () => {
  const source = `void Set(int v);

class DRAWING_API M {
public:
    void Set(int v);
};`;
  const tree = parseCpp(source);
  const set = findSymbolByName(tree.rootNode, source, 'Set');
  // findSymbolByName 按 startLine 取第一个 → 文件作用域那条。
  assert.equal(set?.kindTag, 'function', '文件作用域的同名 Set 仍是 function');
  assert.equal(set?.inClassScope, false);
});

test('export-macro: findSymbolAt 在宏类成员行上定位到 method', () => {
  const source = `class DRAWING_API M {
public:
    void Set(int v);
    explicit operator Matrix() const;
};`;
  const tree = parseCpp(source);
  const atSet = findSymbolAt(tree.rootNode, source, 3);
  assert.equal(atSet?.name, 'Set');
  assert.equal(atSet?.kindTag, 'method');
  assert.equal(atSet?.scope, 'M');

  const atConv = findSymbolAt(tree.rootNode, source, 4);
  assert.equal(atConv?.name, 'operator Matrix', '第 4 行应定位到转换运算符');
  assert.equal(atConv?.kindTag, 'method');
});

// ---------------------------------------------------------------------------
// 7. 真实源码（只读）：修复前后的差异
// ---------------------------------------------------------------------------

/** 真实源码不存在时跳过（不让缺失的外部依赖弄红 CI，但本机必须真的跑到）。 */
function readReal(rel: string): string | null {
  const file = join(WS, rel);
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

/** 不做任何遮蔽的解析，用来观察「修复前」的行为。
 *
 *  `parse()` 会无条件遮蔽 `class <全大写> <类名>`，无法从外部关掉。这里把宏名**降为小写**
 * 再解析：既不属于 `[A-Z][A-Z0-9_]*`（不触发遮蔽），也不改变长度与行号，而 tree-sitter
 * 对 `class drawing_api Matrix44` 的误判与 `class DRAWING_API Matrix44` 完全相同
 * （实测：两者都被解析成 `function_definition(type: class_specifier, body: compound_statement)`）。
 */
function parseRaw(source: string): Tree | null {
  const rawLike = source.replace(
    /\b(class|struct|union)(\s+)([A-Z][A-Z0-9_]*)(\s+)([A-Za-z_]\w*)/g,
    (_m: string, kw: string, s1: string, macro: string, s2: string, name: string) =>
      kw + s1 + macro.toLowerCase() + s2 + name,
  );
  return syntax.parse(rawLike, 'real-raw.cpp');
}

test('export-macro 真实源码: matrix44.h —— SetCol / operator Matrix 的 kind 变化', (t) => {
  const source = readReal('rosen/modules/2d_graphics/include/utils/matrix44.h');
  if (source === null) {
    t.skip(`真实源码不存在：${join(WS, 'rosen/modules/2d_graphics/include/utils/matrix44.h')}`);
    return;
  }
  assert.match(source, /class DRAWING_API Matrix44/, '样本应含 class DRAWING_API Matrix44');

  const before = parseRaw(source);
  const after = parseCpp(source);
  assert.notEqual(before, null);
  assert.notEqual(after, null);
  if (before === null || after === null) return;

  // 修复前：类体不在 class_specifier 下，成员被判 function（scope 里没有 Matrix44）。
  // `operator Matrix` 在这个文件里能被扫到，但同样被标成 function、scope 缺类名。
  const beforeSet = findSymbolByName(before.rootNode, source, 'SetCol');
  assert.equal(beforeSet?.kindTag, 'function', '修复前 SetCol 是 function（缺陷复现）');
  assert.equal(beforeSet?.inClassScope, false);
  assert.equal(beforeSet?.scope, 'OHOS::Rosen::Drawing', '修复前 scope 里没有类名');

  const beforeConv = findSymbolByName(before.rootNode, source, 'operator Matrix');
  assert.equal(beforeConv?.kindTag, 'function', '修复前转换运算符被标成 function');
  assert.equal(beforeConv?.inClassScope, false);
  assert.equal(beforeConv?.scope, 'OHOS::Rosen::Drawing', '修复前转换运算符 scope 里没有类名');

  // 修复后：SetCol 是 method、scope 含 Matrix44，operator Matrix 也是 method。
  const afterSet = findSymbolByName(after.rootNode, source, 'SetCol');
  assert.equal(afterSet?.kindTag, 'method', '修复后 SetCol 应是 method');
  assert.equal(afterSet?.inClassScope, true);
  assert.equal(afterSet?.scope, 'OHOS::Rosen::Drawing::Matrix44');
  const afterConv = findSymbolByName(after.rootNode, source, 'operator Matrix');
  assert.notEqual(afterConv, null, '修复后应能抽到 operator Matrix');
  assert.equal(afterConv?.kindTag, 'method');
  assert.equal(afterConv?.scope, 'OHOS::Rosen::Drawing::Matrix44');
});

test('export-macro 真实源码: RSB_EXPORT / RSC_EXPORT 头文件的成员是 method', (t) => {
  const rel = 'rosen/modules/render_service_base/include/modifier/rs_animatable_arithmetic.h';
  const source = readReal(rel);
  if (source === null) {
    t.skip(`真实源码不存在：${join(WS, rel)}`);
    return;
  }
  const tree = parseCpp(source);
  assert.notEqual(tree, null);
  if (tree === null) return;

  // 该头文件里 `class RSB_EXPORT ...` 形态的类，其成员应是 method。
  const m = /class\s+RSB_EXPORT\s+([A-Za-z_]\w*)/.exec(source);
  assert.notEqual(m, null, '样本应含 class RSB_EXPORT');
  const clsName = m?.[1] ?? '';
  assert.notEqual(clsName, '');

  // 找该类下的一个方法名（第一个 `void Name(` 或 `Name(` 形态）。
  const classStart = source.indexOf(`class RSB_EXPORT ${clsName}`);
  const classBody = source.slice(classStart, classStart + 4000);
  const methodMatch = /\b(?:virtual\s+|static\s+|explicit\s+)?[A-Za-z_][\w:<>,&\s*]*?\b([A-Z]\w+)\s*\(/g;
  let methodName: string | null = null;
  for (const mm of classBody.matchAll(methodMatch)) {
    const cand = mm[1];
    if (cand !== undefined && cand !== clsName && !['RSB_EXPORT', 'RSB_EXPORT_TMP'].includes(cand)) {
      methodName = cand;
      break;
    }
  }
  assert.notEqual(methodName, null, `应在 ${clsName} 里找到一个构造函数/方法名`);
  if (methodName === null) return;

  const sym = findSymbolByName(tree.rootNode, source, methodName);
  assert.notEqual(sym, null, `${clsName} 的成员 ${methodName} 应能抽到`);
  assert.equal(sym?.inClassScope, true, `${methodName} 应处于类作用域（修复前是 false）`);
  assert.equal(sym?.scope?.includes(clsName), true, `${methodName} 的 scope 应含 ${clsName}`);
});

test('export-macro 真实源码: RSC_EXPORT 头文件与 matrix.h 的前后对比', (t) => {
  // 第三个样本：RSC_EXPORT。类名 + 一个方法名在这里手写死，方便断言前后对比。
  const rel = 'rosen/modules/render_service_base/include/feature/capture/rs_capture_pixelmap_manager.h';
  const source = readReal(rel);
  if (source === null) {
    t.skip(`真实源码不存在：${join(WS, rel)}`);
    return;
  }
  assert.match(source, /class RSC_EXPORT RSCapturePixelMap/, '样本应含 class RSC_EXPORT RSCapturePixelMap');

  const before = parseRaw(source);
  const after = parseCpp(source);
  if (before === null || after === null) return;

  const beforeCls = findSymbolByName(before.rootNode, source, 'RSCapturePixelMap');
  assert.equal(beforeCls?.kindTag, 'function', '修复前类本身被判成 function');
  assert.equal(findSymbolByName(before.rootNode, source, 'GetPixelMap')?.inClassScope, false);

  const afterCls = findSymbolByName(after.rootNode, source, 'RSCapturePixelMap');
  assert.equal(afterCls?.kindTag, 'class', '修复后类本身是 class');
  const afterFn = findSymbolByName(after.rootNode, source, 'GetPixelMap');
  assert.equal(afterFn?.kindTag, 'method', '修复后 GetPixelMap 是 method');
  assert.equal(afterFn?.scope, 'OHOS::Rosen::RSCapturePixelMap');
});

test('export-macro 真实源码: DRAWING_API matrix.h 的 Set 判 method', (t) => {
  const rel = 'rosen/modules/2d_graphics/include/utils/matrix.h';
  const source = readReal(rel);
  if (source === null) {
    t.skip(`真实源码不存在：${join(WS, rel)}`);
    return;
  }
  assert.match(source, /class DRAWING_API Matrix \{/, '样本应含 class DRAWING_API Matrix');

  const before = parseRaw(source);
  const after = parseCpp(source);
  if (before === null || after === null) return;

  assert.equal(findSymbolByName(before.rootNode, source, 'Set')?.kindTag, 'function');
  const afterSet = findSymbolByName(after.rootNode, source, 'Set');
  assert.equal(afterSet?.kindTag, 'method', '修复后 Set 是 method');
  assert.equal(afterSet?.scope, 'OHOS::Rosen::Drawing::Matrix');
  assert.equal(findSymbolByName(after.rootNode, source, 'Matrix')?.kindTag, 'class');
});
