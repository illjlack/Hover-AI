/**
 * 真实源码回归：kind 判定（function / method）与 declarator 名字解析。
 *
 * **为什么必须用真实源码**：这个文件锁的两条缺陷都是合成 toy 字符串当时测不出来的
 * 形态——OpenHarmony 的 C++ 几乎全部包在 `namespace OHOS { namespace Rosen { ... } }`
 * 里，而 toy 用例里的自由函数通常写在文件顶层（`scope === null`）。
 *
 * 缺陷 1（kind 判据）：`classify()` 曾用「`scope` 字符串是否为空」区分
 * `function` / `method`。`scope` 必须保留 namespace（`qual_name` 要完整限定名，
 * 04 §2.2.1 坑 ①），所以 `namespace OHOS::Rosen { static int64_t SystemTime() }`
 * 的 `scope` 非空 → 被判成 `method`。判据必须是「**作用域链里有没有类 / 结构体 /
 * 联合体**」，与 `scope` 是否为空无关。
 *
 * 缺陷 2（declarator 名字）：`RSOcclusionConfig& RSOcclusionConfig::GetInstance()`
 * 的 declarator 是 `reference_declarator → function_declarator → qualified_identifier`，
 * 而 `reference_declarator` 在 tree-sitter-cpp 0.23.4 里**没有 `declarator` 字段**。
 * 取不到名字 → `toRawSymbol` 返回 null → `findSymbolAt` 一路上溯，把外层
 * `namespace Rosen` 当成符号返回（kind=namespace，endLine 吞到文件末尾）。
 *
 * **为什么不再钉死行号**：这个文件原先按「实测行号 → 符号」写成文件快照断言
 * （`rs_main_thread.cpp` 5315 行版本）。2026-11-27 20:31 该树被 `.repo` 重新同步
 * （518 个仓库，manifest commit `df6407d7`），`rs_main_thread.cpp` 变成 5296 行
 * （工作区另有 HUANGLONG 本地补丁 +34 行），钉死的行号整体漂移：
 * `SystemTime` 300→268、`Compare` 307→275、`RSMainThread::Init` 521→489、
 * `RSMainThread::ConsumeAndUpdateAllNodes` 1568→1536。其中
 * `ConsumeFrozenSurfaceBuffers` 在新树与 git HEAD 里都已不存在（工作区
 * `grep -c` 与 `git show HEAD:` 均为 0），该样本已删除，不改成「新行号」。
 *
 * 现在的策略是「**按符号名定位 + 反向验证**」，对上游增删行免疫：
 * 先用 `findSymbolByName` 取当前树里的真实定义行，再用 `findSymbolAt(定义行)`
 * 断言能定位回同一个符号（同名、同行），并保留原来的 kind / scope / body /
 * inClassScope / signature 断言。上游改行号不会假红，而 `findSymbolAt` /
 * `classify()` 的真回归——取不到名字、kind 判据用错、scope 少级、body 吞到文件
 * 末尾——仍然会被抓到。
 *
 * 源码路径是只读的（`/home/developer/L2/source/...`）。文件不存在时整组跳过，
 * 不让缺失的外部依赖把 CI 弄红——但本机实测必须真的跑到，跳过会打印原因。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { findSymbolAt, findSymbolByName } from '../../../src/core/parse/cpp.ts';
import { extractSymbol } from '../../../src/core/parse/extract.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

const REPO_ROOT = process.cwd();

/** 只读的真实源码根（工作区根 = graphic_2d）。 */
const WS = '/home/developer/L2/source/foundation/graphic/graphic_2d';

/** `rs_main_thread.cpp/.h` 所在目录。 */
const MAIN_THREAD_DIR = join(
  WS,
  'rosen/modules/render_service/core/pipeline/main_thread',
);
/** `render_service_base` 的 pipeline 源码目录（缺陷 2 的样本在这里）。 */
const PIPELINE_DIR = join(WS, 'rosen/modules/render_service_base/src/pipeline');

const MAIN_CPP = join(MAIN_THREAD_DIR, 'rs_main_thread.cpp');
const MAIN_H = join(MAIN_THREAD_DIR, 'rs_main_thread.h');
const OCCLUSION_CPP = join(PIPELINE_DIR, 'rs_occlusion_config.cpp');

let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/** 读一个真实文件并解析；文件不存在返回 null（用例内决定跳过还是失败）。 */
function parseFile(path: string): { source: string; tree: ReturnType<SyntaxHandle['parse']> } | null {
  if (!existsSync(path)) return null;
  const source = readFileSync(path, 'utf8');
  const tree = syntax.parse(source, path);
  assert.notEqual(tree, null, `${path} 应该能解析`);
  return { source, tree };
}

/** 真实源码缺失时的统一样式：显式跳过并打印路径。 */
function requireFile(path: string): boolean {
  if (existsSync(path)) return true;
  console.log(`（跳过）真实源码不存在：${path}`);
  return false;
}

// ---------------------------------------------------------------------------
// 1. 缺陷 1 回归：namespace 里的自由函数必须是 function
// ---------------------------------------------------------------------------

test('真实源码：匿名 namespace 里的自由函数判 function（不是 method）', (t) => {
  if (!requireFile(MAIN_CPP)) return t.skip('真实源码不存在');
  const parsed = parseFile(MAIN_CPP);
  assert.notEqual(parsed, null);
  if (parsed === null) return;
  const { source, tree } = parsed;
  assert.notEqual(tree, null);
  if (tree === null) return;

  // 不钉死行号（原因见文件头）：先用 `findSymbolByName` 取当前树里的真实定义行，
  // 再断言「按该行反查能命中它自己」——仍然覆盖「行 → 符号」的路径，但不依赖
  // 某一份文件快照。`ConsumeFrozenSurfaceBuffers` 已不在树中，样本已删除。
  const cases: { name: string; why: string }[] = [
    { name: 'SystemTime', why: '`static int64_t SystemTime()`，匿名 namespace 内' },
    { name: 'Compare', why: '`bool Compare(const unique_ptr<...>&, ...)`，匿名 namespace 内' },
  ];

  for (const { name, why } of cases) {
    const raw = findSymbolByName(tree.rootNode, source, name);
    assert.notEqual(raw, null, `${name} 应能在当前源码树里抽到（${why}）`);
    if (raw === null) continue;
    const at = findSymbolAt(tree.rootNode, source, raw.startLine);
    assert.notEqual(at, null, `${name} 的定义行 L${raw.startLine} 应能定位到符号`);
    assert.equal(at?.name, name, `${name} 的定义行 L${raw.startLine} 应能定位回它自己`);
    assert.equal(at?.startLine, raw.startLine, `${name} 反查的起点必须与定义起点一致`);
    assert.equal(
      at?.kindTag,
      'function',
      `${name}（${why}）必须是 function；判成 method 说明用了「scope 是否为空」的错误判据`,
    );
    // scope 本身保持原语义：含 namespace（含匿名层），不含自身。
    assert.equal(
      at?.scope,
      'OHOS::Rosen::<anonymous>',
      `${name} 的 scope 必须保留命名空间链（04 §2.2.1 坑 ①：qual_name 要完整限定名）`,
    );
    assert.ok(
      (at?.body ?? '').length > 0,
      `${name} 是定义，必须有函数体（不能只抽到声明）`,
    );
  }
});

test('真实源码：真正的类成员函数判 method（RSMainThread::Init / CalcOcclusion）', (t) => {
  if (!requireFile(MAIN_CPP)) return t.skip('真实源码不存在');
  const parsed = parseFile(MAIN_CPP);
  assert.notEqual(parsed, null);
  if (parsed === null || parsed.tree === null) return;
  const { source, tree } = parsed;

  const init = findSymbolByName(tree.rootNode, source, 'Init');
  assert.notEqual(init, null);
  if (init === null) return;
  // 两个 Init 重载之外还有 InitVulkanErrorCallback 等名字不同；`RSMainThread::Init`
  // 是带类限定名的定义，按名取 startLine 最小的一个即可。
  assert.equal(init?.kindTag, 'method', '带 `RSMainThread::` 限定名的定义是成员函数');
  assert.equal(init?.scope, 'OHOS::Rosen::RSMainThread');
  assert.equal(init?.isDefinition, true);
  assert.ok(
    (init?.signature ?? '').includes('RSMainThread::Init'),
    `签名应含限定名，实际：${init?.signature}`,
  );
  // 按定义行反查必须命中它自己（行 → 符号的反向路径）。
  assert.equal(findSymbolAt(tree.rootNode, source, init?.startLine ?? 0)?.name, 'Init');

  const calc = findSymbolByName(tree.rootNode, source, 'CalcOcclusion');
  assert.equal(calc?.kindTag, 'method');
  assert.equal(calc?.scope, 'OHOS::Rosen::RSMainThread');
  assert.equal(findSymbolAt(tree.rootNode, source, calc?.startLine ?? 0)?.name, 'CalcOcclusion');
});

test('真实源码：namespace 在 scope 里逐级拼全（含 C++17 嵌套写法）', (t) => {
  if (!requireFile(MAIN_CPP)) return t.skip('真实源码不存在');
  const parsed = parseFile(MAIN_CPP);
  assert.notEqual(parsed, null);
  if (parsed === null || parsed.tree === null) return;
  const { source, tree } = parsed;

  // 匿名 namespace 必须标成 `<anonymous>`（04 §8.2 第 6 行）。
  // 按名定位：行号会随上游同步漂移，名字不会。
  const systemTime = findSymbolByName(tree.rootNode, source, 'SystemTime');
  assert.notEqual(systemTime, null, 'SystemTime 应能在当前源码树里抽到');
  assert.ok(
    systemTime?.scope?.endsWith('<anonymous>'),
    `匿名 namespace 必须标注，实际 scope：${systemTime?.scope}`,
  );
  assert.equal(
    findSymbolAt(tree.rootNode, source, systemTime?.startLine ?? 0)?.name,
    'SystemTime',
    '按 SystemTime 的定义行反查必须命中它自己',
  );

  // rs_main_thread.h 用的是 C++17 的 `namespace OHOS::Rosen {`（nested_namespace_specifier），
  // 只认 namespace_identifier 会把这两级名字整个丢掉。
  if (!requireFile(MAIN_H)) return;
  const header = parseFile(MAIN_H);
  if (header === null || header.tree === null) return;
  // `template<typename Task, ...> std::future<Return> ScheduleTask(...) { ... }`
  // 是类内定义的成员，按名取后再按定义行反查。
  const inlineDecl = findSymbolByName(header.tree.rootNode, header.source, 'ScheduleTask');
  assert.notEqual(inlineDecl, null, 'ScheduleTask 应能从头文件里抽到');
  assert.equal(inlineDecl?.isDefinition, true, 'ScheduleTask 是类内定义（带函数体）');
  const inlineMember = findSymbolAt(
    header.tree.rootNode,
    header.source,
    inlineDecl?.startLine ?? 0,
  );
  assert.equal(inlineMember?.name, 'ScheduleTask', '按定义行反查必须命中 ScheduleTask 自己');
  assert.equal(
    inlineMember?.scope,
    'OHOS::Rosen::RSMainThread',
    `嵌套命名空间写法下 scope 不得少级，实际：${inlineMember?.scope}`,
  );
});

test('RawSymbol.inClassScope 与 scope 正交：scope 语义（含 namespace）完全不变', (t) => {
  if (!requireFile(MAIN_CPP)) return t.skip('真实源码不存在');
  const parsed = parseFile(MAIN_CPP);
  assert.notEqual(parsed, null);
  if (parsed === null || parsed.tree === null) return;
  const { source, tree } = parsed;

  // 自由函数：scope 非空（含 namespace），但 inClassScope === false。
  // 按名定位而不是钉死行号：L2 源码树随 SDK 升级重同步后行号会整体漂移。
  const free = findSymbolByName(tree.rootNode, source, 'SystemTime');
  assert.equal(free?.scope, 'OHOS::Rosen::<anonymous>');
  assert.equal(free?.inClassScope, false, 'namespace 里的自由函数不是类作用域');
  assert.equal(free?.kindTag, 'function');

  // 成员函数：scope 非空，inClassScope === true。
  const member = findSymbolByName(tree.rootNode, source, 'CalcOcclusion');
  assert.equal(member?.scope, 'OHOS::Rosen::RSMainThread');
  assert.equal(member?.inClassScope, true);
  assert.equal(member?.kindTag, 'method');
});

// ---------------------------------------------------------------------------
// 2. 缺陷 2 回归：引用返回类型 + 限定名，不能落成 namespace
// ---------------------------------------------------------------------------
test('真实源码：`RSOcclusionConfig& RSOcclusionConfig::GetInstance()` 判 method 且体范围不吞到文件末尾', (t) => {
  if (!requireFile(OCCLUSION_CPP)) return t.skip('真实源码不存在');
  const parsed = parseFile(OCCLUSION_CPP);
  assert.notEqual(parsed, null);
  if (parsed === null || parsed.tree === null) return;
  const { source, tree } = parsed;

  // 按名定位（不钉死文件快照）：先用 findSymbolByName 取当前树里的真实定义行，
  // 再按该行反查。缺陷形态是「取不到名字 → 一路回溯到外层 namespace Rosen」
  // （kindTag=namespace / 体范围吞到文件末尾），所以两条路径都要断言。
  const named = findSymbolByName(tree.rootNode, source, 'GetInstance');
  assert.notEqual(named, null, 'GetInstance 应能在当前源码树里抽到');
  if (named === null) return;
  const raw = findSymbolAt(tree.rootNode, source, named.startLine);
  assert.notEqual(raw, null);
  assert.equal(
    raw?.name,
    'GetInstance',
    `按定义行 L${named.startLine} 反查必须命中 GetInstance 自己，不能上溯成外层符号`,
  );
  assert.notEqual(
    raw?.kindTag,
    'namespace',
    '取不到名字时会一路上溯到外层 namespace——这是缺陷形态，不是预期结果',
  );
  assert.equal(raw?.kindTag, 'method');
  assert.equal(raw?.scope, 'OHOS::Rosen::RSOcclusionConfig');
  assert.equal(raw?.startLine, named.startLine, '反查的起点必须与按名定位的起点一致');
  // 体范围不能吞到文件末尾（原缺陷形态 endLine=49 就是文件末行）。用两个与快照无关
  // 的断言表达：结束行必须是函数自己的 `}`；且结束行必须远在文件末尾之前。
  const lines = source.split('\n');
  assert.equal(
    lines[(raw?.endLine ?? 0) - 1]?.trim(),
    '}',
    `体范围必须结束在函数自己的 \`}\` 上，实际结束行 L${raw?.endLine}`,
  );
  assert.ok(
    raw?.endLine !== undefined && raw.endLine < lines.length - 1,
    `体范围不得吞到文件末尾（文件 ${lines.length} 行，实际 ${raw?.startLine}–${raw?.endLine}）`,
  );
  assert.equal(raw?.isDefinition, true);
  assert.equal(
    raw?.signature,
    'RSOcclusionConfig& RSOcclusionConfig::GetInstance()',
    '引用返回类型的签名要完整保留',
  );
  assert.equal(
    (raw?.body ?? '').trim(),
    'static RSOcclusionConfig instance;\n    return instance;',
    'body 只含函数体（不含花括号、不含签名）',
  );

  // 端到端（extractSymbol）：codeBody 也只能是这 3 行 body。
  const ctx = extractSymbol(source, 'rs_occlusion_config.cpp', named.startLine, {
    detail: 'brief',
    syntax,
  });
  assert.equal(ctx?.kind, 'method');
  assert.equal(ctx?.enclosingContext, 'OHOS::Rosen::RSOcclusionConfig');
  assert.ok(
    (ctx?.codeBody ?? '').includes('return instance;'),
    'codeBody 必须含真实函数体',
  );
  assert.ok(
    !(ctx?.codeBody ?? '').includes('IsLeashWindow'),
    'codeBody 不得含下一个函数（体范围被吞的典型症状）',
  );
});

test('真实源码：pipeline 目录里每个 function_definition 都能按定义行定位到自己', (t) => {
  if (!requireFile(PIPELINE_DIR)) return t.skip('真实源码目录不存在');
  // 这是缺陷 2 的批量验证：逐个真实函数定义，按它自己的起始行反查，
  // 断言拿到的就是它（同名、同行、同体范围），且 kind 与「有没有类祖先」一致。
  const files = [
    'rs_occlusion_config.cpp',
    'rs_render_node.cpp',
    'rs_paint_filter_canvas.cpp',
    'rs_surface_render_node.cpp',
    'rs_render_node_map.cpp',
    'rs_task_dispatcher.cpp',
    'sk_resource_manager.cpp',
  ];

  let checked = 0;
  for (const file of files) {
    const path = join(PIPELINE_DIR, file);
    if (!requireFile(path)) continue;
    const parsed = parseFile(path);
    if (parsed === null || parsed.tree === null) continue;
    const { source, tree } = parsed;

    const stack = [tree.rootNode];
    while (stack.length > 0) {
      const node = stack.pop();
      if (node === undefined) continue;
      if (node.type === 'function_definition') {
        const startLine = node.startPosition.row + 1;
        const endLine = node.endPosition.row + 1;
        const raw = findSymbolAt(tree.rootNode, source, startLine);
        assert.notEqual(raw, null, `${file}:${startLine} 必须能定位到符号`);
        assert.equal(
          raw?.startLine,
          startLine,
          `${file}:${startLine} 定位到的符号起点必须就是它自己，实际 ${raw?.startLine}（${raw?.name}）`,
        );
        assert.equal(raw?.endLine, endLine, `${file}:${startLine} 体范围必须精确`);
        // 「有类祖先」或「限定 declarator（`A::f`）」→ method；否则 function。
        // 判据必须看 declarator 链，不能看签名文本——签名里的 `::` 也可能来自
        // 返回类型（实测 `rs_render_node.cpp` 的 `DrawNodeTypeToString` 返回类型含 `::`，
        // 位置随上游漂移，不钉行号）。
        let inClass = false;
        for (let p = node.parent; p !== null; p = p.parent) {
          if (
            p.type === 'class_specifier' ||
            p.type === 'struct_specifier' ||
            p.type === 'union_specifier'
          ) {
            inClass = true;
            break;
          }
        }
        let qualified = false;
        let cursor = node.childForFieldName('declarator');
        for (let guard = 0; cursor !== null && guard < 16; guard++) {
          if (cursor.type === 'qualified_identifier') {
            qualified = true;
            break;
          }
          const next =
            cursor.childForFieldName('declarator') ??
            cursor.namedChildren.find((c) => c !== null && c.type.endsWith('declarator')) ??
            null;
          if (next === null) break;
          cursor = next;
        }
        const expected = inClass || qualified ? 'method' : 'function';
        assert.equal(
          raw?.kindTag,
          expected,
          `${file}:${startLine} ${raw?.name} 应为 ${expected}，实际 ${raw?.kindTag}`,
        );
        checked++;
      }
      for (const child of node.namedChildren) {
        if (child !== null) stack.push(child);
      }
    }
  }
  assert.ok(checked > 100, `真实文件里应覆盖上百个函数定义，实际只检查了 ${checked} 个`);
});

// ---------------------------------------------------------------------------
// 3. 头文件：函数声明 vs 字段（04 §2.2.2），以及类内定义
// ---------------------------------------------------------------------------

test('真实头文件：含 function_declarator 的 field_declaration 判函数类别，纯字段判 field', (t) => {
  if (!requireFile(MAIN_H)) return t.skip('真实源码不存在');
  const parsed = parseFile(MAIN_H);
  assert.notEqual(parsed, null);
  if (parsed === null || parsed.tree === null) return;
  const { source, tree } = parsed;

  // `void CalcOcclusion();` —— 04 §2.2.2 的经典坑：385 个 field_declaration 里
  // 过半是成员函数声明，先查 field 会把它们全标成字段。
  const decl = findSymbolByName(tree.rootNode, source, 'CalcOcclusion');
  assert.equal(decl?.kindTag, 'method');
  assert.equal(decl?.isDefinition, false);
  assert.equal(decl?.endLine, decl?.startLine, '纯声明 endLine = startLine（04 §2.2.1）');
  assert.equal(decl?.scope, 'OHOS::Rosen::RSMainThread');
  assert.equal(decl?.signature, 'void CalcOcclusion();');
  assert.equal(decl?.body, null);

  // 类内带函数体的成员定义 → method + isDefinition=true。按名定位后按定义行反查。
  const namedInline = findSymbolByName(tree.rootNode, source, 'GetRenderEngine');
  assert.notEqual(namedInline, null, 'GetRenderEngine 应能从头文件里抽到');
  if (namedInline === null) return;
  const inline = findSymbolAt(tree.rootNode, source, namedInline.startLine);
  assert.equal(inline?.name, 'GetRenderEngine');
  assert.equal(inline?.kindTag, 'method');
  assert.equal(inline?.isDefinition, true);
  assert.equal(inline?.scope, 'OHOS::Rosen::RSMainThread');
  assert.equal(inline?.startLine, namedInline.startLine, '反查的起点必须与按名定位的起点一致');
});

test('真实头文件：`.h` 按 cpp 解析（04 §2.2.1 映射表）', (t) => {
  if (!requireFile(MAIN_H)) return t.skip('真实源码不存在');
  const source = readFileSync(MAIN_H, 'utf8');
  const tree = syntax.parse(source, 'rs_main_thread.h');
  assert.notEqual(tree, null, '`.h` 必须走 cpp grammar');
  if (tree === null) return;
  // 用 cpp 专有语法（模板 + 类）做正向证明：拿到 class_specifier 说明走的是 cpp 而非 c。
  const cls = findSymbolByName(tree.rootNode, source, 'RSMainThread');
  assert.equal(cls?.kindTag, 'class');
  assert.equal(cls?.scope, 'OHOS::Rosen');
});

// ---------------------------------------------------------------------------
// 4. union / 结构体 / 枚举的 kind
// ---------------------------------------------------------------------------

test('union_specifier 判 union（不并进 struct）；匿名 union 也算类作用域', () => {
  const source = `namespace N {
union Data { int i; float f; };
struct Holder {
    union { int a; float b; } value;
    void Use() { value.a = 1; }
};
}
`;
  const tree = syntax.parse(source, 'x.cpp');
  assert.notEqual(tree, null);
  if (tree === null) return;

  const data = findSymbolByName(tree.rootNode, source, 'Data');
  assert.equal(data?.kindTag, 'union', 'union 不得并进 struct（02 §1.10 的 kind=6）');
  assert.equal(data?.scope, 'N');

  const use = findSymbolByName(tree.rootNode, source, 'Use');
  assert.equal(use?.kindTag, 'method', '匿名 union 之外的 struct 成员仍是 method');
  assert.equal(use?.scope, 'N::Holder');
});

// ---------------------------------------------------------------------------
// 5. rootNode.hasError 不是解析失败判据（rs_main_thread.cpp 因 PRIu64 恒为 true）
// ---------------------------------------------------------------------------

test('真实源码：rs_main_thread.cpp 的 rootNode.hasError 为 true，但符号仍能正常解析', (t) => {
  if (!requireFile(MAIN_CPP)) return t.skip('真实源码不存在');
  const parsed = parseFile(MAIN_CPP);
  assert.notEqual(parsed, null);
  if (parsed === null || parsed.tree === null) return;
  const { source, tree } = parsed;

  // ERROR 全在 `"..." PRIu64 "..."` 宏拼接字符串上，是 grammar 对 C 整型格式宏的固有误判
  // （当前树实测 40 个 ERROR 节点，状态随上游行数/宏用法变化，这里只钉「有 ERROR」）。
  assert.equal(tree.rootNode.hasError, true, '基准文件实测 hasError=true');
  // 若把 hasError 当判据，这里全都会失败 / 返回 null。定位按名取（不钉死文件快照）。
  const anchor = findSymbolByName(tree.rootNode, source, 'SystemTime');
  assert.notEqual(anchor, null, 'hasError=true 时 findSymbolByName 仍必须能抽到 SystemTime');
  if (anchor === null) return;
  assert.equal(
    findSymbolAt(tree.rootNode, source, anchor.startLine)?.name,
    'SystemTime',
    'hasError=true 时按定义行反查仍必须命中它自己',
  );
  const ctx = extractSymbol(source, 'rs_main_thread.cpp', anchor.startLine, {
    detail: 'brief',
    syntax,
  });
  assert.notEqual(ctx, null, 'hasError=true 不得让符号解析失败');
  assert.equal(ctx?.name, 'SystemTime');
  assert.equal(ctx?.kind, 'function');
  assert.equal(ctx?.confidence, 'high', '宏误判不应把符号降成 low（ERROR 不在符号自身范围内）');
});
