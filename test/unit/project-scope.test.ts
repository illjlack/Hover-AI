/**
 * `src/core/project/scope.ts` 的单元测试：项目会话范围。
 *
 * 问题 1 的原始形态：先问「图形子框架从哪开始读」，模型推荐了 `graphic_2d`，用户采纳；
 * 接着问「渲染节点这块呢」——这一问的输入与第一问**等价**（检索按整句做键，两句话
 * 不同），于是候选被应用示例占满，真正的引擎入口不见了。
 *
 * 修复是让「刚确认过的模块」成为显式状态。本文件钉住五件事：
 * 1. 有效期内沿用；过期 / 路径从地图里消失时不沿用；
 * 2. 用户明确说「换个模块 / 整个项目」时释放，且释放是**本轮**的，不清除历史；
 * 3. 范围只标注、不过滤（`isInScope` 是纯判断）；
 * 4. prompt 段只在有范围时出现（没有范围时输出为空串，保证 prompt 逐字节不变）；
 * 5. `scopeFromAnswer` 优先用模型给的 `scope`，算不出来时退回所选条目所在目录。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROJECT_SCOPE_TTL_MS,
  isInScope,
  parseScopeIntent,
  resolveProjectScope,
  scopeFromAnswer,
  scopeOfEntry,
  scopePromptBlock,
  scopeStillValid,
} from '../../src/core/project/scope.ts';
import type { ProjectScope } from '../../src/core/project/scope.ts';
import type { MapEntry } from '../../src/core/project/types.ts';

function dir(path: string, summary = ''): MapEntry {
  return { path, kind: 'dir', name: path.slice(path.lastIndexOf('/') + 1), summary, moduleId: '' };
}

function file(path: string): MapEntry {
  return { path, kind: 'target', name: path.slice(path.lastIndexOf('/') + 1), summary: '', moduleId: '', line: 1 };
}

const ENTRIES: readonly MapEntry[] = [
  dir('foundation'),
  dir('foundation/graphic'),
  dir('foundation/graphic/graphic_2d', '2D 渲染组件'),
  dir('applications/standard/app_samples'),
  file('foundation/graphic/graphic_2d/rosen/BUILD.gn'),
];

/**
 * 带 `rosen` 的一组条目。
 *
 * 单独一份而不是并进 `ENTRIES`：`rosen` 一旦存在，「最长祖先目录」这条规则就会
 * 把 `…/rosen/modules/...` 下的东西收在 `rosen`，另外几条用例的前提就变了。
 */
const ENTRIES_WITH_ROSEN: readonly MapEntry[] = [
  ...ENTRIES,
  dir('foundation/graphic/graphic_2d/rosen'),
];

const NOW = 1_000_000_000_000;

function scope(overrides: Partial<ProjectScope> = {}): ProjectScope {
  return {
    path: 'foundation/graphic/graphic_2d',
    name: 'graphic_2d',
    summary: '2D 渲染组件',
    source: 'user-confirm',
    phrase: '图形子框架从哪开始读',
    confirmedAt: NOW,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 有效期                                                              */
/* ------------------------------------------------------------------ */

test('范围：有效期内沿用', () => {
  const resolved = resolveProjectScope({
    query: '渲染节点这块呢', current: scope(), entries: ENTRIES, now: NOW + 60_000,
  });
  assert.equal(resolved?.path, 'foundation/graphic/graphic_2d');
});

test('范围：超过 TTL 不再沿用（用户很可能已经换了任务）', () => {
  const resolved = resolveProjectScope({
    query: '渲染节点这块呢', current: scope(), entries: ENTRIES, now: NOW + PROJECT_SCOPE_TTL_MS + 1,
  });
  assert.equal(resolved, null);
});

test('范围：地图里已经没有这个路径时不再沿用（重建后目录可能消失）', () => {
  assert.equal(scopeStillValid(scope({ path: 'gone/module' }), { entries: ENTRIES, now: NOW }), false);
  assert.equal(scopeStillValid(scope(), { entries: ENTRIES, now: NOW }), true);
});

test('范围：沿用时不刷新时间戳（否则 TTL 永远不到期）', () => {
  const confirmed = scope();
  const resolved = resolveProjectScope({
    query: '继续', current: confirmed, entries: ENTRIES, now: NOW + 1000,
  });
  assert.equal(resolved?.confirmedAt, NOW);
});

/* ------------------------------------------------------------------ */
/* 显式切换                                                            */
/* ------------------------------------------------------------------ */

test('范围：用户说「换个模块」时本轮释放，问题文本去掉噪声', () => {
  const resolved = resolveProjectScope({
    query: '换个模块，看看音频', current: scope(), entries: ENTRIES, now: NOW + 1000,
  });
  assert.equal(resolved, null);
  const intent = parseScopeIntent('换个模块，看看音频');
  assert.equal(intent.released, true);
  assert.equal(intent.rest, '看看音频');
});

test('范围：范围名词后面的方位词也剥掉（「其他模块里找找」→「找找」）', () => {
  assert.equal(parseScopeIntent('其他模块里找找').rest, '找找');
  assert.equal(parseScopeIntent('其他模块里面看看音频').rest, '看看音频');
  // 剥完只剩方位词 → 回退到整句，不产生空问题。
  assert.equal(parseScopeIntent('换个模块里').rest, '换个模块里');
});

test('范围：「整个项目」也是显式释放', () => {
  assert.equal(parseScopeIntent('整个项目里搜一下 render_node').released, true);
  assert.equal(resolveProjectScope({
    query: '整个项目里搜一下 render_node', current: scope(), entries: ENTRIES, now: NOW + 1000,
  }), null);
});

test('范围：普通追问不触发释放', () => {
  for (const query of ['渲染节点这块呢', '它和 RSNode 什么关系', '这里为什么传下去']) {
    assert.equal(parseScopeIntent(query).released, false, query);
  }
});

test('范围：「看看 / 看一下」是中性引导词，不得当成释放', () => {
  // 中文里最常见的说法，含义是「在当前这块里看看 X」。把它们当释放，等于每一次
  // 普通追问都丢掉刚确认的模块——问题 1 的原始形态。
  for (const query of ['看看渲染节点', '看一下渲染节点', '看看这个类', '看一下动画模块']) {
    assert.equal(parseScopeIntent(query).released, false, query);
    assert.notEqual(resolveProjectScope({
      query, current: scope(), entries: ENTRIES, now: NOW + 1000,
    }), null, query);
  }
});

test('范围：范围词单独出现在句首时不算释放（整个渲染节点 / 所有调用者 / 其他语言）', () => {
  // 这些词单独出现大多是范围内的普通追问。旧版把「项目/模块」这半截写成可选，
  // 于是这几句会被判成「换范围」，下一问的范围与符号扫描全丢——问题 1 的复现。
  for (const query of [
    '整个渲染节点这块呢',
    '所有调用者怎么处理',
    '其他语言怎么对接',
    '全部入口在哪',
    '换个思路看看',
  ]) {
    assert.equal(parseScopeIntent(query).released, false, query);
    assert.notEqual(resolveProjectScope({
      query, current: scope(), entries: ENTRIES, now: NOW + 1000,
    }), null, query);
  }
});

test('范围：确实带范围名词时仍然释放（整个项目 / 换个模块 / 其他模块）', () => {
  for (const query of ['整个项目', '换个模块', '其他模块里找找', '全部模块搜一下']) {
    assert.equal(parseScopeIntent(query).released, true, query);
  }
});

test('范围：「看看别的 / 别的地方」是显式释放', () => {
  for (const query of ['看看别的', '别的地方找找', '换个模块']) {
    assert.equal(parseScopeIntent(query).released, true, query);
  }
});

test('范围：释放在缺省文字时原样返回整句（不产生空问题）', () => {
  const intent = parseScopeIntent('换个模块');
  assert.equal(intent.released, true);
  assert.equal(intent.rest, '换个模块');
});

/* ------------------------------------------------------------------ */
/* 标注而不是过滤                                                       */
/* ------------------------------------------------------------------ */

test('isInScope：自身与子树算在内，兄弟模块算在外', () => {
  const current = scope();
  assert.equal(isInScope('foundation/graphic/graphic_2d', current), true);
  assert.equal(isInScope('foundation/graphic/graphic_2d/rosen/x.cpp', current), true);
  assert.equal(isInScope('foundation/graphic/graphic_2d_extra/x', current), false);
  assert.equal(isInScope('applications/standard/app_samples', current), false);
});

test('isInScope：没有范围 / 范围是工作区根时一律算在内', () => {
  assert.equal(isInScope('anywhere/x', null), true);
  assert.equal(isInScope('anywhere/x', scope({ path: '' })), true);
});

/* ------------------------------------------------------------------ */
/* prompt 段                                                           */
/* ------------------------------------------------------------------ */

test('scopePromptBlock：没有范围时返回空串（prompt 逐字节不变的前提）', () => {
  assert.equal(scopePromptBlock(null), '');
});

test('scopePromptBlock：有范围时点名路径与摘要，并说清是「默认」而不是硬限制', () => {
  const block = scopePromptBlock(scope());
  assert.ok(block.includes('【当前会话范围】foundation/graphic/graphic_2d：2D 渲染组件'));
  assert.ok(block.includes('范围外'));
  assert.ok(block.includes('默认'));
  // 不能出现「禁止 / 只能 / 不许选」这类硬限制措辞：范围是软约束。
  assert.ok(!/禁止|只能选|不许选/u.test(block));
});

test('scopePromptBlock：工作区根范围显示为「（工作区根）」', () => {
  assert.ok(scopePromptBlock(scope({ path: '', name: '', summary: '' })).includes('（工作区根）'));
});

/* ------------------------------------------------------------------ */
/* 从所选条目建立范围                                                   */
/* ------------------------------------------------------------------ */

test('scopeOfEntry：目录条目取它自己，名字与摘要来自最近的带摘要祖先', () => {
  const established = scopeOfEntry(dir('foundation/graphic/graphic_2d'), ENTRIES, '图形子框架', NOW);
  assert.equal(established?.path, 'foundation/graphic/graphic_2d');
  assert.equal(established?.name, 'graphic_2d');
  assert.equal(established?.summary, '2D 渲染组件');
});

test('scopeOfEntry：文件条目取它所在目录', () => {
  const established = scopeOfEntry(
    file('foundation/graphic/graphic_2d/rosen/BUILD.gn'), ENTRIES_WITH_ROSEN, '构建目标', NOW,
  );
  assert.equal(established?.path, 'foundation/graphic/graphic_2d/rosen');
  // rosen 没有摘要，向上找到 graphic_2d 的。
  assert.equal(established?.summary, '2D 渲染组件');
});

test('scopeFromAnswer：优先用模型给的 scope（与候选目录精确一致时采用它）', () => {
  const answer = { module: 'graphic_2d', scope: 'foundation/graphic/graphic_2d', responsibility: '', picks: [], uncertain: [] };
  const established = scopeFromAnswer(answer, dir('applications/standard/app_samples'), ENTRIES, '图形', NOW);
  assert.equal(established?.path, 'foundation/graphic/graphic_2d', '模型给的目录必须压过所选条目');
});

test('scopeFromAnswer：模型没给 scope 时退回所选条目所在目录', () => {
  const answer = { module: 'x', scope: '', responsibility: '', picks: [], uncertain: [] };
  const established = scopeFromAnswer(answer, dir('applications/standard/app_samples'), ENTRIES, '应用示例', NOW);
  assert.equal(established?.path, 'applications/standard/app_samples');
});

test('scopeFromAnswer：答案为空（模型不可用）时同样退回所选条目', () => {
  const established = scopeFromAnswer(null, dir('foundation/graphic'), ENTRIES, '图形', NOW);
  assert.equal(established?.path, 'foundation/graphic');
});

test('scopeFromAnswer：scope 是文件路径时取最长祖先目录，而不是第一个命中', () => {
  // 旧实现用 `entries.find(前缀)`：条目按扫描顺序排列，`foundation` 这种一层宽目录
  // 往往先出现，于是范围被收窄到整个 foundation——符号扫描从 graphic_2d 放大到全图形栈。
  const answer = {
    module: 'render node',
    scope: 'foundation/graphic/graphic_2d/rosen/modules/render_service_base/include/pipeline/rs_render_node.h',
    responsibility: '',
    picks: [],
    uncertain: [],
  };
  const established = scopeFromAnswer(answer, dir('foundation'), ENTRIES, '渲染节点', NOW);
  assert.equal(established?.path, 'foundation/graphic/graphic_2d',
    '必须取最具体的祖先目录，不能停在 foundation 或 foundation/graphic');
  assert.equal(established?.summary, '2D 渲染组件', '摘要应来自最具体那一层目录');
});

test('scopeFromAnswer：选中源码符号时范围落到地图里确实存在的最近祖先目录', () => {
  // 符号路径来自现场扫描，父目录（`…/include/pipeline`）没有 marker 文件，不在
  // 地图里。若把范围写成它，`scopeStillValid` 下一问直接判失效——刚确认的模块丢了。
  const symbol: MapEntry = {
    path: 'foundation/graphic/graphic_2d/rosen/modules/render_service_base/include/pipeline/rs_render_node.h',
    kind: 'symbol',
    name: 'RSRenderNode',
    summary: '',
    moduleId: '',
    line: 85,
  };
  const established = scopeFromAnswer(null, symbol, ENTRIES, '渲染节点', NOW);
  assert.equal(established?.path, 'foundation/graphic/graphic_2d',
    'include/pipeline 不在地图里，必须上提到最近的已收录目录');
  assert.equal(established?.name, 'graphic_2d');
  // 下一问必须仍然沿用这个范围（这是缺陷的最终判据，不是中间状态）。
  assert.equal(scopeStillValid(established, { entries: ENTRIES, now: NOW + 30_000 }), true);
  assert.equal(resolveProjectScope({
    query: '它的调用者呢', current: established, entries: ENTRIES, now: NOW + 30_000,
  })?.path, 'foundation/graphic/graphic_2d');
});

test('scopeFromAnswer：符号父目录本身在地图里时不做上提', () => {
  const symbol: MapEntry = {
    path: 'foundation/graphic/graphic_2d/rosen/rs_node.cpp',
    kind: 'symbol',
    name: 'RSNode',
    summary: '',
    moduleId: '',
    line: 1,
  };
  const established = scopeFromAnswer(null, symbol, ENTRIES_WITH_ROSEN, '节点', NOW);
  assert.equal(established?.path, 'foundation/graphic/graphic_2d/rosen');
});

test('scopeFromAnswer：scope 前缀不匹配任何目录时退回所选条目', () => {
  const answer = { module: 'x', scope: 'elsewhere/unknown/deep/file.cc', responsibility: '', picks: [], uncertain: [] };
  const established = scopeFromAnswer(answer, dir('foundation/graphic'), ENTRIES, '图形', NOW);
  assert.equal(established?.path, 'foundation/graphic');
});

test('端到端：第一问确认 graphic_2d，第二问「渲染节点这块呢」带着它进入检索', () => {
  // 模拟两次 askProject 之间的状态：第一问把范围写进 store，第二问读回来。
  const store: { value: ProjectScope | null } = { value: null };
  const first = scopeFromAnswer(
    { module: 'graphic_2d', scope: 'foundation/graphic/graphic_2d', responsibility: '', picks: [], uncertain: [] },
    dir('foundation/graphic/graphic_2d'),
    ENTRIES,
    '图形子框架从哪开始读',
    NOW,
  );
  store.value = first;
  const second = resolveProjectScope({
    query: '渲染节点这块呢', current: store.value, entries: ENTRIES, now: NOW + 30_000,
  });
  assert.equal(second?.path, 'foundation/graphic/graphic_2d', '第二问必须继承第一问确认的模块');
  assert.ok(scopePromptBlock(second).includes('foundation/graphic/graphic_2d'));
});
