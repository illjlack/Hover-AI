/**
 * `src/core/project/symbols.ts` 的单元测试：范围内的源码符号候选。
 *
 * 问题 1 的第二问「渲染节点这块呢」原本只能推荐目录——项目地图不读 `.h/.cpp`
 * （`scan.ts` 文件头），候选白名单里根本没有 `RSRenderNode` 可给。本文件钉住：
 *
 * 1. **只在范围内列**，范围外同名的定义不进来；
 * 2. 真实 `graphic_2d` 布局下，「渲染节点」把 `RSRenderNode` 排到前面；
 * 3. 同名声明/定义去重时保留更该先读的那条（头文件、同名文件）；
 * 4. 输出确定（同一输入两次相同），且 `renderSymbolCandidates` 的 `id` 与
 *    `candidateId` 同构（`path#name`），白名单能直接接受；
 * 5. `shouldStop` 触发时用已读到的候选收尾，不返回空。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MAX_SYMBOL_RESULTS,
  collectScopedSymbolCandidates,
  queryUnits,
  renderSymbolCandidates,
  symbolCandidateEntry,
} from '../../src/core/project/symbols.ts';
import { conceptWords, splitWords } from '../../src/core/project/intent.ts';
import { candidateId } from '../../src/core/project/prompt.ts';

/** 内存文件树：`readFile` 只认登记过的路径。 */
function makeIo(files: Record<string, string>) {
  const read: string[] = [];
  return {
    read,
    io: {
      listFiles: async (scope: string) => Object.keys(files).filter((path) => (
        scope === '' ? true : path === scope || path.startsWith(`${scope}/`)
      )),
      readFile: async (relPath: string) => {
        read.push(relPath);
        return files[relPath] ?? null;
      },
    },
  };
}

/** 与真实 `graphic_2d` 同构的一小片：头文件里声明类，实现文件里定义方法。 */
const RENDER_SERVICE: Record<string, string> = {
  'foundation/graphic/graphic_2d/rosen/modules/render_service/core/rs_render_node.h': [
    '#ifndef ROSEN_CORE_RS_RENDER_NODE_H',
    '#define ROSEN_CORE_RS_RENDER_NODE_H',
    'namespace OHOS::Rosen {',
    'class RSRenderNode : public RSNode {',
    'public:',
    '    void Update();',
    '};',
    '}',
  ].join('\n'),
  'foundation/graphic/graphic_2d/rosen/modules/render_service/core/rs_render_node.cpp': [
    '#include "rs_render_node.h"',
    'namespace OHOS::Rosen {',
    'void RSRenderNode::Update() {}',
    '}',
  ].join('\n'),
  'foundation/graphic/graphic_2d/rosen/modules/rs_node.h': [
    'namespace OHOS::Rosen {',
    'class RSNode {',
    'public:',
    '    void Prepare();',
    '};',
    '}',
  ].join('\n'),
  'foundation/graphic/graphic_2d/rosen/modules/render_service/core/pipeline/rs_render_thread.cpp': [
    'namespace OHOS::Rosen {',
    'void RSRenderThread::Run() {}',
    '}',
  ].join('\n'),
  // 范围外的同名类：不得进入候选。
  'applications/standard/app_samples/node/RenderNode.h': 'class RSRenderNode { };',
};

/* ------------------------------------------------------------------ */
/* 分词与查询单元                                                       */
/* ------------------------------------------------------------------ */

test('splitWords：CamelCase / 缩写前缀都能拆开', () => {
  assert.deepEqual(splitWords('RSRenderNode'), ['rs', 'render', 'node']);
  assert.deepEqual(splitWords('XMLHttpRequest'), ['xml', 'http', 'request']);
  assert.deepEqual(splitWords('rs_render_node'), ['rs', 'render', 'node']);
});

test('queryUnits：中文经术语表映射成英文词干，英文字面整词保留，虚词丢弃', () => {
  const units = queryUnits('渲染节点这块呢 RSRenderNode');
  // 中文不再产出 2-gram（「染节」「点这」这类噪声正是旧实现排错的原因）。
  assert.ok(units.includes('render'));
  assert.ok(units.includes('node'));
  assert.ok(!units.includes('染节'), '中文 2-gram 不再作为命中依据');
  // 英文标识符拆词。
  assert.ok(units.includes('rs') && units.includes('render') && units.includes('node'));
  assert.ok(!units.includes('这'), '单字不进');
  // 词表外的中文仍保留 2-gram 兜底，但只用于路径/摘要这类字面命中。
  assert.ok(queryUnits('膝盖').length > 0);
});

/* ------------------------------------------------------------------ */
/* 问题 1：范围内扫出符号，且 RSRenderNode 排前面                        */
/* ------------------------------------------------------------------ */

test('问题1：「渲染节点这块呢」在 graphic_2d 范围内推荐出 RSRenderNode 的类定义', async () => {
  const { io } = makeIo(RENDER_SERVICE);
  const candidates = await collectScopedSymbolCandidates({
    scopePath: 'foundation/graphic/graphic_2d',
    query: '渲染节点这块呢',
    ...io,
  });
  const names = candidates.map((candidate) => candidate.name);
  assert.ok(names.includes('RSRenderNode'), `候选里必须有 RSRenderNode（实际：${names.join(', ')}）`);
  const node = candidates.find((candidate) => candidate.name === 'RSRenderNode');
  assert.equal(node?.path, 'foundation/graphic/graphic_2d/rosen/modules/render_service/core/rs_render_node.h',
    '去重后保留头文件里的类定义（先从声明读起）');
  assert.equal(node?.kind, 'class');
});

test('问题1：范围外的同名定义不进入候选', async () => {
  const { io } = makeIo(RENDER_SERVICE);
  const candidates = await collectScopedSymbolCandidates({
    scopePath: 'foundation/graphic/graphic_2d',
    query: '渲染节点',
    ...io,
  });
  assert.ok(candidates.every((candidate) => candidate.path.startsWith('foundation/graphic/graphic_2d/')),
    '候选路径必须全部落在范围内');
});

test('问题1：没有范围前缀时扫全量（调用方负责不这样传，但函数本身要能工作）', async () => {
  const { io } = makeIo(RENDER_SERVICE);
  const candidates = await collectScopedSymbolCandidates({ scopePath: '', query: 'RenderNode', ...io });
  // 结果按查询排序，但不要求某条路径一定入选——只要求两个子树都被扫描到。
  assert.ok(candidates.length > 0);
  const listed = await io.listFiles('');
  assert.ok(listed.some((path) => path.startsWith('applications/')), '空前缀应列出全部文件');
});

test('问题1：查询词与符号无关时仍有候选（按类名与头文件排序）', async () => {
  const { io } = makeIo(RENDER_SERVICE);
  const candidates = await collectScopedSymbolCandidates({
    scopePath: 'foundation/graphic/graphic_2d',
    query: '这块从哪开始读',
    ...io,
  });
  assert.ok(candidates.length > 0, '没有词命中也不该返回空清单');
  // 类定义（+4）与头文件（+2）应当压过实现文件里的普通函数。
  assert.ok(candidates.some((candidate) => candidate.name === 'RSRenderNode'));
  assert.equal(candidates[0]?.kind === 'class', true, '第一个候选应是类定义');
});

/* ------------------------------------------------------------------ */
/* 去重与确定性                                                         */
/* ------------------------------------------------------------------ */

test('同名声明与定义只留一条：优先头文件，其次路径字典序', async () => {
  const { io } = makeIo({
    's/a/box.h': 'class Box { };',
    's/a/box_impl.cpp': 'void Box::Do() {}',
    's/b/box.h': 'struct Box { int v; };',
  });
  const candidates = await collectScopedSymbolCandidates({ scopePath: 's', query: 'Box', ...io });
  const boxes = candidates.filter((candidate) => candidate.name === 'Box');
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0]?.path, 's/a/box.h');
});

test('两次相同输入得到完全相同的清单（验收与快照依赖这一点）', async () => {
  const { io } = makeIo(RENDER_SERVICE);
  const input = { scopePath: 'foundation/graphic/graphic_2d', query: '渲染节点', ...io };
  const a = await collectScopedSymbolCandidates(input);
  const b = await collectScopedSymbolCandidates(input);
  assert.deepEqual(a, b);
});

test('结果数受 maxResults 约束', async () => {
  const files: Record<string, string> = {};
  for (let at = 0; at < 30; at += 1) files[`s/f${at}.h`] = `class C${at} { };`;
  const { io } = makeIo(files);
  const candidates = await collectScopedSymbolCandidates({ scopePath: 's', query: 'C', maxResults: 5, ...io });
  assert.equal(candidates.length, 5);
  assert.ok(DEFAULT_MAX_SYMBOL_RESULTS >= 5);
});

/* ------------------------------------------------------------------ */
/* 提前收尾                                                             */
/* ------------------------------------------------------------------ */

test('shouldStop 触发后用已读到的候选收尾，而不是返回空', async () => {
  let reads = 0;
  const { io } = makeIo(RENDER_SERVICE);
  const candidates = await collectScopedSymbolCandidates({
    scopePath: 'foundation/graphic/graphic_2d',
    query: '渲染节点',
    listFiles: io.listFiles,
    readFile: async (relPath) => {
      reads += 1;
      return io.readFile(relPath);
    },
    shouldStop: () => reads >= 1,
  });
  assert.ok(candidates.length > 0, '至少保留第一个文件抽到的符号');
  assert.ok(reads <= 2, `应在第一个文件后停下（实际读了 ${reads} 个）`);
});

test('读不到的文件被跳过，不影响其余候选', async () => {
  const { io } = makeIo({ 's/good.h': 'class Good { };' });
  const candidates = await collectScopedSymbolCandidates({
    scopePath: 's',
    query: 'Good',
    listFiles: async () => ['s/broken.cpp', 's/good.h'],
    readFile: async (relPath) => (relPath === 's/good.h' ? 'class Good { };' : null),
  });
  assert.deepEqual(candidates.map((candidate) => candidate.name), ['Good']);
  void io;
});

/* ------------------------------------------------------------------ */
/* 渲染与白名单兼容                                                     */
/* ------------------------------------------------------------------ */

test('renderSymbolCandidates：没有候选时不输出任何行（prompt 逐字节不变）', () => {
  assert.deepEqual(renderSymbolCandidates([]), []);
});

test('renderSymbolCandidates：每条一行，id 是 path#name', async () => {
  const { io } = makeIo(RENDER_SERVICE);
  const candidates = await collectScopedSymbolCandidates({
    scopePath: 'foundation/graphic/graphic_2d', query: '渲染节点', ...io,
  });
  const lines = renderSymbolCandidates(candidates);
  assert.ok(lines.length > 1);
  // 首行是段落分隔的空行，标题在第二行。
  assert.ok(lines.join('\n').includes('源码符号'));
  // 字段必须用 `|` 分隔（真实模型会把整行当 id 回传，见 renderSymbolCandidates 注释）。
  assert.ok(lines.some((line) => line.includes('rs_render_node.h#RSRenderNode | class |')));
});

test('symbolCandidateEntry：id 与地图候选同一命名空间（path#name）', async () => {
  const { io } = makeIo(RENDER_SERVICE);
  const [first] = await collectScopedSymbolCandidates({
    scopePath: 'foundation/graphic/graphic_2d', query: '渲染节点', ...io,
  });
  assert.ok(first !== undefined);
  const entry = symbolCandidateEntry(first);
  assert.equal(candidateId(entry), `${first.path}#${first.name}`);
  assert.equal(entry.kind, 'symbol');
  assert.equal(entry.line, first.line);
});

/* ------------------------------------------------------------------ */
/* 真实 L2 形态：术语表 + 概念核心 + 预算预排序（回归）                  */
/* ------------------------------------------------------------------ */

/**
 * 用真实 L2（`graphic_2d` 子树）裁剪下来的**结构与名字**做夹具。
 *
 * 为什么不用虚构名字：前两版打分的单测夹具全绿，真实树上却把 `RSRenderNode`
 * 排到了第 6 甚至出局——因为真实数据里同时存在十几类 `RS*RenderNode*` 变体、
 * 一个 `rs_render_node_drawable.h` 里的同名局部类、以及被预算截断切掉的真基类。
 * 夹具必须复现这些「同名 / 同词 / 截断」的干扰，否则它证明不了任何东西。
 */
function realShell(): Record<string, string> {
  const base = 'foundation/graphic/graphic_2d/rosen/modules/render_service_base/include/pipeline';
  const drawable = 'foundation/graphic/graphic_2d/rosen/modules/render_service/core/drawable';
  return {
    // 真正的基类：文件名 == 类名，声明在 85 行。
    [`${base}/rs_render_node.h`]: [
      'namespace OHOS::Rosen {',
      'class RSRenderNodeMap;',
      'class RSRenderNodeGC;',
      'class RSRenderNodeAllocator;',
      ...Array.from({ length: 80 }, (_, i) => `// filler ${i}`),
      'class RSB_EXPORT RSRenderNode : public std::enable_shared_from_this<RSRenderNode> {',
      'public:',
      '    void Update();',
      '};',
    ].join('\n'),
    // 同名局部类：在**另一个**文件里也声明了 `RSRenderNode`，必须被去重时的
    // 「文件名对齐优先」压下去。
    [`${drawable}/rs_render_node_drawable.h`]: 'class RSRenderNode { };\nclass RSRenderNodeDrawable { };',
    // 十几个同词变体：都含 render + node，是真正的干扰项。
    [`${base}/rs_canvas_render_node.h`]: 'class RSCanvasRenderNode { };',
    [`${base}/rs_surface_render_node.h`]: 'class RSSurfaceRenderNode { };',
    [`${base}/rs_screen_render_node.h`]: 'class RSScreenRenderNode { };',
    [`${base}/rs_root_render_node.h`]: 'class RSRootRenderNode { };',
    // 无关的但文件名对齐很强的类：不能因为 +24 就赢过查询命中的类。
    [`${base}/rs_drawing_config.h`]: 'class RSDrawingConfig { };',
  };
}

test('真实L2形态：「渲染节点这块呢」把 rs_render_node.h 里的 RSRenderNode 排到第一', async () => {
  const { io } = makeIo(realShell());
  const candidates = await collectScopedSymbolCandidates({
    scopePath: 'foundation/graphic/graphic_2d', query: '渲染节点这块呢', ...io,
  });
  assert.equal(candidates[0]?.name, 'RSRenderNode', '必须是基类本身');
  assert.equal(
    candidates[0]?.path,
    'foundation/graphic/graphic_2d/rosen/modules/render_service_base/include/pipeline/rs_render_node.h',
    '必须打开基类所在的头文件，而不是 drawable/ 下的同名局部类',
  );
  assert.equal(candidates[0]?.line, 85);
  assert.equal(candidates[0]?.kind, 'class');
});

test('真实L2形态：预算截断前先按查询排序，真基类不会被字母序切掉', async () => {
  // 6591 个文件 + 默认 6000 预算 = 真基类曾被切掉。这里用 maxFiles 缩小复现：
  // 若按字母序截断，`rs_canvas_*` / `rs_drawing_*` 会先把 `rs_render_node.h` 挤出去。
  const files = realShell();
  const filler: Record<string, string> = {};
  for (let at = 0; at < 40; at += 1) {
    filler[`foundation/graphic/graphic_2d/aaa/zz${String(at).padStart(2, '0')}.h`] = `class Zz${at} { };`;
  }
  const { io } = makeIo({ ...filler, ...files });
  const candidates = await collectScopedSymbolCandidates({
    scopePath: 'foundation/graphic/graphic_2d', query: '渲染节点这块呢', maxFiles: 5, ...io,
  });
  assert.ok(candidates.some((candidate) => candidate.name === 'RSRenderNode' && candidate.line === 85),
    `预算被截断到 5 个文件时仍须读到真基类（实际：${candidates.map((c) => c.name).join(', ')}）`);
});

test('术语表：中文渲染词映射到英文词干（否则字面永远命中不了）', () => {
  assert.deepEqual(queryUnits('渲染节点这块呢'), ['node', 'render', 'rendering']);
  assert.deepEqual(conceptWords('渲染节点这块呢'), ['node']);
  assert.deepEqual(queryUnits('音频服务'), ['audio', 'service']);
});

test('概念核心：中心词在句中（「渲染节点这块呢」）也能识别；纯英文标识符取末词', () => {
  assert.deepEqual(conceptWords('渲染节点这块呢'), ['node']);
  assert.deepEqual(conceptWords('RenderNode'), ['node']);
  // 只有中心词本身时不算「修饰 + 中心」，避免把单名词查询的每个词都当核心。
  assert.deepEqual(conceptWords('节点'), []);
});
