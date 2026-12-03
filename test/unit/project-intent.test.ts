/**
 * `src/core/project/intent.ts`：查询词 → 概念单元。
 *
 * 这个模块存在的唯一理由，是真实 L2 上的一次失败：中文查询「渲染节点」与英文标识符
 * `RSRenderNode` 没有任何字面重叠，纯 2-gram 打分把 `OpListHandle` 排到了第一。
 * 所以本文件的每个用例都对应那个失败的一个侧面：
 *
 * 1. 术语表把中文映射到英文词干；
 * 2. 虚词不进单元（否则「这块」能匹配 `Block`）；
 * 3. 大小写边界在转小写**之前**拆（否则 `RSRenderNode` 压成 `rsrendernode`）；
 * 4. 概念核心（`节点` → node）给双倍权重，把 `RSRenderNode` 与
 *    `RSSurfaceRenderNode` 区分开；
 * 5. 输出确定（同一输入两次相同），因为候选排序要可复现。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TERM_STEMS,
  conceptWords,
  intentWords,
  splitWords,
  wordMatchScore,
} from '../../src/core/project/intent.ts';

/* ------------------------------------------------------------------ */
/* 拆词                                                               */
/* ------------------------------------------------------------------ */

test('splitWords：CamelCase、连续大写前缀、下划线三种写法归一', () => {
  assert.deepEqual(splitWords('RSRenderNode'), ['rs', 'render', 'node']);
  assert.deepEqual(splitWords('rs_render_node'), ['rs', 'render', 'node']);
  assert.deepEqual(splitWords('XMLHttpRequest'), ['xml', 'http', 'request']);
  assert.deepEqual(splitWords('IOError'), ['io', 'error']);
});

/* ------------------------------------------------------------------ */
/* 术语表                                                            */
/* ------------------------------------------------------------------ */

test('术语表：中文名词映射到英文词干（真实仓库里只可能这样命中）', () => {
  assert.deepEqual(intentWords('渲染'), ['render', 'rendering']);
  assert.deepEqual(intentWords('音频服务'), ['audio', 'service']);
  assert.deepEqual(intentWords('管线'), ['pipeline']);
  // 一个中文词映射多个词干时全部产出（仓库里 draw / drawing 两种写法都有）。
  assert.ok(intentWords('绘制').includes('draw'));
  assert.ok(intentWords('绘制').includes('drawing'));
});

test('术语表：长词优先匹配（「绘制命令」不会退化成 draw + 2-gram）', () => {
  const units = intentWords('绘制命令');
  assert.ok(units.includes('cmd') || units.includes('command'));
});

test('术语表本身没有空值、没有大写键（匹配口径统一为小写）', () => {
  for (const [term, stems] of Object.entries(TERM_STEMS)) {
    assert.ok(term === term.toLowerCase(), `键必须小写：${term}`);
    assert.ok(stems.length > 0, `不能有空映射：${term}`);
    for (const stem of stems) assert.ok(stem === stem.toLowerCase(), `${term} → ${stem}`);
  }
});

/* ------------------------------------------------------------------ */
/* 虚词与兜底                                                          */
/* ------------------------------------------------------------------ */

test('虚词不产生单元（否则「这块」会去匹配 Block）', () => {
  const units = intentWords('这块呢从哪开始读');
  assert.ok(!units.includes('block'));
  assert.ok(!units.includes('这'));
});

test('词表外的中文保留 2-gram 兜底（只可能命中路径/摘要，不会污染符号名）', () => {
  const units = intentWords('膝盖');
  assert.deepEqual(units, ['膝盖']);
});

test('大小写边界在转小写之前拆开', () => {
  // 先 `toLowerCase()` 会把 `RSRenderNode` 压成 `rsrendernode`，边界永远找不回来。
  assert.deepEqual(intentWords('RSRenderNode'), ['node', 'render', 'rs']);
  assert.deepEqual(intentWords('render_node'), ['node', 'render']);
});

test('中英混排：两边都产出，且去重', () => {
  const units = intentWords('渲染节点 RSRenderNode');
  assert.deepEqual(units, ['node', 'render', 'rendering', 'rs']);
});

test('输出确定：同一查询两次完全相同', () => {
  assert.deepEqual(intentWords('渲染节点这块呢'), intentWords('渲染节点这块呢'));
});

/* ------------------------------------------------------------------ */
/* 概念核心                                                           */
/* ------------------------------------------------------------------ */

test('概念核心：中心词在句中也能识别（「渲染节点这块呢」→ node）', () => {
  assert.deepEqual(conceptWords('渲染节点这块呢'), ['node']);
  assert.deepEqual(conceptWords('渲染节点'), ['node']);
});

test('概念核心：只有中心词本身时不标（没有修饰语就没有「核心 vs 修饰」之分）', () => {
  assert.deepEqual(conceptWords('节点'), []);
  assert.deepEqual(conceptWords('线程'), []);
});

test('概念核心：英文标识符取末词（RenderNode → node）', () => {
  assert.deepEqual(conceptWords('RenderNode'), ['node']);
  assert.deepEqual(conceptWords('RSRenderNode'), ['node']);
});

test('概念核心：纯中文虚词句不产生核心', () => {
  assert.deepEqual(conceptWords('这块从哪开始读'), []);
});

/* ------------------------------------------------------------------ */
/* 匹配分                                                             */
/* ------------------------------------------------------------------ */

test('wordMatchScore：整词命中 +6，概念核心双倍', () => {
  const units = ['node', 'render'];
  assert.equal(wordMatchScore('RSRenderNode', units), 12);
  assert.equal(wordMatchScore('RSRenderNode', units, ['node']), 18);
});

test('wordMatchScore：整词 6 > 前缀 3；两字单元只按整词命中', () => {
  // pipeline 整词 +6，render 以 renderer 前缀 +3。
  assert.equal(wordMatchScore('RSPipelineRenderer', ['pipeline', 'render']), 9);
  // `rs` 只以**整词**形式命中（`RS` 前缀被拆成一个词），不做模糊前缀。
  assert.equal(wordMatchScore('RSTexture', ['rs']), 6);
  assert.equal(wordMatchScore('Texture', ['rs']), 0);
});

test('wordMatchScore：与查询无关的符号得 0 分', () => {
  assert.equal(wordMatchScore('OpListHandle', ['node', 'render'], ['node']), 0);
});
