/**
 * `parse/treesitter.ts` 的覆盖补齐：资源定位、回退路径与四条中文错误分支。
 *
 * 这个文件只补 `coverage.test.ts` 没走到的那批行——runtime cjs / wasm 的
 * `resolveAsset()` 回退与抛错、`loadRuntime()` 的两条失败分支、grammar 加载失败，
 * 以及 `usedFallback` 的两种取值。全部用临时目录造资源，不改仓库内任何文件。
 *
 * **两处关键构造约束**（都实测过，不是照抄文档）：
 *
 * 1. `parserInitDone` 是**进程级**单例。`initSyntax()` 里的 `Parser.init()` 只会在第一次
 *    调用时执行，`locateFile` 闭包也只在那一刻绑定给第一个 baseDir 的 wasm 路径。若
 *    后续用**另一个 baseDir** 再建 handle，`Parser.init` 不会重跑，但 `Language.load()`
 *    用的是新 baseDir 解析出来的 wasm 文件——一旦新目录的运行时 cjs 是**另一份模块
 *    实例**（例如 copy 了一份 `tree-sitter.cjs` 到临时目录），它的 `Language.load`
 *    拿不到已初始化的 wasm 运行时，会报 `loadWebAssemblyModule` 未定义。
 *    解法：临时目录里的 `dist/vendor` 一律 **symlink 回仓库的那一份**（`node_modules`
 *    同理），让所有 baseDir 共用同一个运行时实例。见 `makeDir()`。
 *
 * 2. **`Parser.init()` 失败分支（treesitter.ts 209-217）不测**：用坏掉的
 *    `tree-sitter.wasm` 时，`web-tree-sitter@0.25.10` 的 emscripten 会另起一条**异步
 *    reject**（`failed to asynchronously prepare wasm: ... Aborted`），这条 reject 在
 *    `initSyntax` 的 `try/await/catch` 之外抛出，直接让 node 进程非 0 退出——测不了，
 *    硬测会把整个测试进程带崩。这条只能靠 review + 生产构建验证，已在交付报告里写明。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { initSyntax, maskExportMacrosInClassHeads } from '../../../src/core/parse/treesitter.ts';
import { findSymbolByName } from '../../../src/core/parse/cpp.ts';

const REPO_ROOT = process.cwd();

/** 本轮创建的所有临时目录，测试结束统一删掉。 */
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * 造一个 baseDir。`dist/vendor` 与 `node_modules` **永远 symlink 回仓库**（共用同一份
 * 运行时实例，见文件头约束 1）；`media` 按需 symlink、不建、或替换成坏文件。
 */
function makeDir(opts: { media: 'link' | 'none'; corruptGrammar?: string }): string {
  const dir = makeTempDir('hover-ai-ts-');
  mkdirSync(join(dir, 'dist'), { recursive: true });
  symlinkSync(join(REPO_ROOT, 'dist', 'vendor'), join(dir, 'dist', 'vendor'), 'dir');
  symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');

  if (opts.media === 'link') {
    symlinkSync(join(REPO_ROOT, 'media'), join(dir, 'media'), 'dir');
  } else if (opts.corruptGrammar !== undefined) {
    // 运行时 wasm 必须是真的（Parser.init 要成功，才能走到 Language.load），
    // 只把指定的 grammar 换成垃圾内容。
    mkdirSync(join(dir, 'media'), { recursive: true });
    copyFileSync(join(REPO_ROOT, 'media', 'tree-sitter.wasm'), join(dir, 'media', 'tree-sitter.wasm'));
    for (const name of ['tree-sitter-cpp.wasm', 'tree-sitter-c.wasm', 'tree-sitter-typescript.wasm']) {
      if (name === opts.corruptGrammar) {
        writeFileSync(join(dir, 'media', name), 'this is not wasm');
      } else {
        symlinkSync(join(REPO_ROOT, 'media', name), join(dir, 'media', name));
      }
    }
  }
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 1. usedFallback 的两条取值路径
// ---------------------------------------------------------------------------

test('treesitter: 资源全来自 node_modules 时 usedFallback=true，且仍能解析', async () => {
  // 没有 media/：runtime cjs、运行时 wasm、四个 grammar 全部走 node_modules 回退。
  const handle = await initSyntax(makeDir({ media: 'none' }));
  assert.equal(handle.usedFallback, true, '回退路径必须标注 usedFallback');
  // 回退路径下 parse 的行为与生产路径一致：真能出语法树。
  const tree = handle.parse('int Add(int a, int b) { return a + b; }\n', 'x.cpp');
  assert.equal(tree?.rootNode.type, 'translation_unit');
  handle.dispose();
});

test('treesitter: dist/vendor + media 齐备时 usedFallback=false（生产路径）', async () => {
  const handle = await initSyntax(makeDir({ media: 'link' }));
  assert.equal(handle.usedFallback, false, '生产资源齐全时不得标回退');
  assert.equal(handle.parse('int x;\n', 'x.cpp')?.rootNode.type, 'translation_unit');
  handle.dispose();
});

// ---------------------------------------------------------------------------
// 2. 扩展名 → lang：每个分支都要真正加载对应 grammar 才算是走对
// ---------------------------------------------------------------------------

test('treesitter: `.cpp/.cc/.cxx/.h/.hpp` 都走 cpp grammar', async () => {
  const handle = await initSyntax(REPO_ROOT);
  // 判别依据：`class` 只有 cpp grammar 才稳定给出 `class_specifier`。
  const source = 'class Probe { int v; };\n';
  for (const name of ['a.cpp', 'a.cc', 'a.cxx', 'a.h', 'a.hpp']) {
    const tree = handle.parse(source, name);
    assert.equal(tree?.rootNode.type, 'translation_unit', `${name} 应是 translation_unit`);
    assert.equal(
      tree?.rootNode.namedChildren[0]?.type,
      'class_specifier',
      `${name} 应按 cpp grammar 解析出 class_specifier`,
    );
  }
  handle.dispose();
});

test('treesitter: `.c` 走 c grammar（`struct` 仍解析成 struct_specifier）', async () => {
  const handle = await initSyntax(REPO_ROOT);
  const tree = handle.parse('struct S { int v; };\n', 'a.c');
  assert.equal(tree?.rootNode.type, 'translation_unit');
  assert.equal(tree?.rootNode.namedChildren[0]?.type, 'struct_specifier');
  handle.dispose();
});

test('treesitter: `.ts` 与 `.ets` 共用 typescript grammar（根节点是 program）', async () => {
  const handle = await initSyntax(REPO_ROOT);
  for (const name of ['a.ts', 'a.ets']) {
    const tree = handle.parse('const answer: number = 1;\n', name);
    assert.equal(tree?.rootNode.type, 'program', `${name} 应是 program 根节点`);
  }
  handle.dispose();
});

test('treesitter: 未支持 / 无扩展名一律返回 null（不抛错）', async () => {
  const handle = await initSyntax(REPO_ROOT);
  for (const name of ['README.md', 'Makefile', 'archive.cpp.bak']) {
    assert.equal(handle.parse('int x;\n', name), null, `${name} 不该被解析`);
  }
  handle.dispose();
});

// ---------------------------------------------------------------------------
// 3. resolveAsset：media 缺失时回退；两处都没有就抛中文错误
// ---------------------------------------------------------------------------

test('treesitter: media 缺失时 resolveAsset 走 node_modules 回退（.c grammar 也能加载）', async () => {
  const handle = await initSyntax(makeDir({ media: 'none' }));
  // 回退状态下每个 lang 的 grammar 都要真的可用，不只是标了 flag。
  assert.equal(handle.parse('int x;\n', 'x.c')?.rootNode.type, 'translation_unit');
  assert.equal(handle.parse('const a = 1;\n', 'x.ts')?.rootNode.type, 'program');
  handle.dispose();
});

test('treesitter: runtime cjs 无处可寻时抛中文错误并指出两个搜索路径', async () => {
  const dir = makeTempDir('hover-ai-ts-none-');
  await assert.rejects(
    () => initSyntax(dir),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('找不到 tree-sitter 运行时模块 tree-sitter.cjs'), err.message);
      // 两条已尝试路径都要写出来，否则用户不知道该往哪放文件。
      assert.ok(err.message.includes(join(dir, 'dist', 'vendor', 'tree-sitter.cjs')));
      assert.ok(err.message.includes(join(dir, 'node_modules', 'web-tree-sitter', 'tree-sitter.cjs')));
      assert.ok(err.message.includes('npm run build'), '必须给出修复方式');
      return true;
    },
  );
});

test('treesitter: wasm 缺失时 resolveAsset 抛中文错误（两个路径 + 缺哪个文件 + 修复方式）', async () => {
  // cjs 放到位（用真文件，避免先挂在 loadRuntime），但 media/ 与 node_modules 里都
  // 没有 tree-sitter.wasm → 走到 resolveAsset 的 throw 分支。
  const dir = makeTempDir('hover-ai-ts-nowasm-');
  mkdirSync(join(dir, 'dist', 'vendor'), { recursive: true });
  copyFileSync(
    join(REPO_ROOT, 'node_modules', 'web-tree-sitter', 'tree-sitter.cjs'),
    join(dir, 'dist', 'vendor', 'tree-sitter.cjs'),
  );
  await assert.rejects(
    () => initSyntax(dir),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('找不到 tree-sitter 资源「tree-sitter.wasm」'), err.message);
      assert.ok(err.message.includes(join(dir, 'media', 'tree-sitter.wasm')), '要写出 media 路径');
      assert.ok(
        err.message.includes(join(dir, 'node_modules', 'web-tree-sitter', 'tree-sitter.wasm')),
        '要写出 node_modules 回退路径（该 wasm 属于 web-tree-sitter 包）',
      );
      assert.ok(err.message.includes('Parser.init 必需'), '要说明这个 wasm 为什么必需');
      assert.ok(err.message.includes('npm run build'), '必须给出修复方式');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 4. loadRuntime：cjs 存在但载入抛错 / 载入后结构异常
// ---------------------------------------------------------------------------

test('treesitter: cjs 存在但载入即抛错时，错误信息带上原始错误', async () => {
  const dir = makeTempDir('hover-ai-ts-throw-');
  mkdirSync(join(dir, 'dist', 'vendor'), { recursive: true });
  writeFileSync(join(dir, 'dist', 'vendor', 'tree-sitter.cjs'), 'throw new Error("boom-xyz");\n');
  await assert.rejects(
    () => initSyntax(dir),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('加载 tree-sitter 运行时失败'), err.message);
      assert.ok(err.message.includes('boom-xyz'), '原始错误必须透传，便于定位');
      return true;
    },
  );
});

test('treesitter: cjs 载入成功但缺少 Parser.init / Language.load 时判结构异常', async () => {
  const dir = makeTempDir('hover-ai-ts-shape-');
  mkdirSync(join(dir, 'dist', 'vendor'), { recursive: true });
  // 合法 JS 模块，但导出对象不满足 TreeSitterRuntime 的形状。
  writeFileSync(
    join(dir, 'dist', 'vendor', 'tree-sitter.cjs'),
    'module.exports = { NotAParser: true };\n',
  );
  await assert.rejects(
    () => initSyntax(dir),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('运行时模块结构异常'), err.message);
      assert.ok(err.message.includes('web-tree-sitter@0.25.10'), '应提示锁定版本');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 5. Language.load：grammar wasm 损坏
// ---------------------------------------------------------------------------

test('treesitter: grammar wasm 损坏时抛「grammar 加载失败」而不是静默返回', async () => {
  await assert.rejects(
    () => initSyntax(makeDir({ media: 'none', corruptGrammar: 'tree-sitter-cpp.wasm' })),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes('tree-sitter grammar 加载失败'), err.message);
      assert.ok(err.message.includes('Language.load'), '应点名失败的调用');
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 6. dispose：之后 parse 一律 null，且重复 dispose 幂等
// ---------------------------------------------------------------------------

test('treesitter: dispose 后 parse 恒为 null，二次 dispose 不抛错', async () => {
  const handle = await initSyntax(REPO_ROOT);
  assert.notEqual(handle.parse('int x;\n', 'x.cpp'), null, 'dispose 前应能解析');
  handle.dispose();
  assert.equal(handle.parse('int x;\n', 'x.cpp'), null, 'dispose 后必须返回 null');
  // 二次 dispose 不应抛（幂等）。
  handle.dispose();
});

// ---------------------------------------------------------------------------
// 7. maskExportMacrosInClassHeads：类头导出宏等长遮蔽
// ---------------------------------------------------------------------------
//
// `class DRAWING_API Foo {` 里的 `DRAWING_API` 对 tree-sitter 来说是语法噪音，
// 不遮蔽会让整条 class_specifier 解析失败（`Foo` 抽不到名字）。遮蔽判据见
// `maskExportMacrosInClassHeads` 的文档注释；这里逐条把边界钉死。

test('treesitter: 类头导出宏遮蔽——命中的形态等长替换、不命中的原样返回', () => {
  const mask = maskExportMacrosInClassHeads;

  // 命中：一个 / 连续多个全大写宏名都被换成等长空格（等长是硬要求，否则偏移与行号错位）。
  const one = mask('class DRAWING_API Foo {', 'cpp');
  assert.equal(one, 'class             Foo {');
  assert.equal(one.length, 'class DRAWING_API Foo {'.length, '遮蔽必须等长');

  const two = mask('class V8_EXPORT V8_NODISCARD Scope {', 'cpp');
  assert.equal(two, 'class                        Scope {');
  assert.equal(two.length, 'class V8_EXPORT V8_NODISCARD Scope {'.length);

  // 关键字是 struct / union 也一样（不只是 class）。
  assert.equal(mask('struct OHOS_API Rect {', 'cpp'), 'struct          Rect {');

  // 语义负例（文档里的「防误伤」）：没有宏 / 小写名后是 `;` / 大写名后是 `final`。
  assert.equal(mask('class A : public B {', 'cpp'), 'class A : public B {', '没有宏 → 不动');
  assert.equal(
    mask('struct HAL_UART_CFG_T config;', 'cpp'),
    'struct HAL_UART_CFG_T config;',
    '小写名后是 `;` 是「类型 + 变量名」，不是宏 + 类名',
  );
  assert.equal(mask('class FOO final {', 'cpp'), 'class FOO final {', '`final` 是关键字，不是类名');
  assert.equal(mask('class DRAWING_API final {', 'cpp'), 'class DRAWING_API final {', '同上，不遮蔽');
  assert.equal(mask('class __attribute__((x)) Foo {', 'cpp'), 'class __attribute__((x)) Foo {', '双下划线不是宏形态');
  // `,` / `)` / `=` 后面跟的是变量名 / 初值，不是类定义。
  assert.equal(mask('struct AABB A, *PA;', 'cpp'), 'struct AABB A, *PA;', '`struct AABB A,` 是变量声明');
  assert.equal(mask('struct AABB A)', 'cpp'), 'struct AABB A)');
  assert.equal(mask('struct TYPE NAME = { 1 };', 'cpp'), 'struct TYPE NAME = { 1 };', '宏体里的「类型 + 变量」');
});

test('treesitter: 类头导出宏遮蔽——模板前缀照常遮蔽', () => {
  // 只匹配 `class` 那一段，`template <typename T>` 前缀原样保留。
  assert.equal(
    maskExportMacrosInClassHeads('template <typename T> class RSB_EXPORT Box {', 'cpp'),
    'template <typename T> class            Box {',
  );
});

test('treesitter: 类头导出宏遮蔽——大小写类名用不同 continuation 判据', () => {
  const mask = maskExportMacrosInClassHeads;
  // 大写开头类名走 CLASS_DEFINITION_CONTINUATION：`{` / `:` / `;`（前向声明）/ `final`
  // / 注释 / 文本结尾都算证据。
  assert.equal(mask('class DRAWING_API Foo;', 'cpp'), 'class             Foo;', '前向声明遮蔽');
  assert.equal(mask('class DRAWING_API Foo', 'cpp'), 'class             Foo', '文本结尾遮蔽');
  assert.equal(mask('class DRAWING_API Foo/*x*/ {', 'cpp'), 'class             Foo/*x*/ {', '注释算证据');
  assert.equal(
    mask('class DRAWING_API Foo : public B {', 'cpp'),
    'class             Foo : public B {',
    '基类子句算证据',
  );
  assert.equal(mask('class DRAWING_API Foo final {', 'cpp'), 'class             Foo final {');
  // 小写开头类名只接受 `{` / `:`：`class EXPORT foo {` 遮蔽，`class EXPORT foo;` /
  // `class EXPORT foo final {` 不遮蔽（小写名后跟 `;` / `final` 更像变量声明）。
  assert.equal(mask('class EXPORT foo {', 'cpp'), 'class        foo {');
  assert.equal(mask('class EXPORT foo;', 'cpp'), 'class EXPORT foo;');
  assert.equal(mask('class EXPORT foo final {', 'cpp'), 'class EXPORT foo final {');
  // 跨行写法：换行与行内位置都不变（只把宏名换成空格）。
  const multi = mask('class\n    DRAWING_API\n    Foo\n{', 'cpp');
  assert.equal(multi.split('\n').length, 4, '行数不变');
  assert.ok(!multi.includes('DRAWING_API'), '宏名被抹掉');
  assert.ok(multi.includes('Foo'), '类名保留');
});

test('treesitter: 类头导出宏遮蔽只对 cpp / c 生效（ts / ets 一行都不动）', () => {
  const src = 'class DRAWING_API Foo {';
  assert.equal(maskExportMacrosInClassHeads(src, 'ts'), src, 'TypeScript 语义不同，不得处理');
  assert.equal(maskExportMacrosInClassHeads(src, 'ets'), src, 'ets 同理');
  // c 也要处理（C 里也有 `struct OHOS_API Foo {`）。
  assert.equal(maskExportMacrosInClassHeads(src, 'c'), 'class             Foo {');
});

test('treesitter: 导出宏遮蔽后真能抽出类名（端到端，宏不在语法树里留 ERROR）', async () => {
  const handle = await initSyntax(REPO_ROOT);
  for (const [source, expectedType, name] of [
    ['class DRAWING_API Foo {\n    int a;\n};\n', 'class_specifier', 'Foo'],
    ['class V8_EXPORT V8_NODISCARD Scope {\n    int a;\n};\n', 'class_specifier', 'Scope'],
    ['struct OHOS_API Rect {\n    int a;\n};\n', 'struct_specifier', 'Rect'],
  ] as const) {
    const tree = handle.parse(source, 'probe.cpp');
    assert.notEqual(tree, null);
    if (tree === null) continue;
    assert.equal(tree.rootNode.hasError, false, `遮蔽后不应留 ERROR：${source.split('\n')[0]}`);
    assert.equal(tree.rootNode.namedChildren[0]?.type, expectedType);
    const raw = findSymbolByName(tree.rootNode, source, name);
    assert.equal(raw?.name, name, `${name} 应被抽出（宏连同语法噪音一起消失了）`);
  }
  handle.dispose();
});
