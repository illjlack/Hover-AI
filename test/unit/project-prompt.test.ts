/**
 * `src/core/project/prompt.ts` 的单元测试：结构树、prompt 组装、白名单解析。
 *
 * 钉住的核心是**「中文说法 → 英文目录」这一步不能靠本地检索，必须靠模型 + 真实
 * 结构清单**。这带来三条硬性不变量：
 *
 * 1. 结构清单必须**完整覆盖前两层**——实测在 OpenHarmony 上，任何抽样规则
 *    （按深度、按上级限流、按一级目录轮转）都会让 `foundation/graphic/graphic_2d`
 *    进不了候选；只有完整树能保证它一定在。
 * 2. 模型能从结构清单里挑东西，所以**白名单必须包含结构候选的 id**，否则模型
 *    回答对了也会被丢弃。
 * 3. 模型编造的 id 仍然必须被丢弃——这是「不会跳到不存在的入口」的硬保证。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_OUTLINE_ENTRIES,
  MAX_PROJECT_PICKS,
  MAX_PROMPT_CANDIDATES,
  buildProjectPrompt,
  candidateId,
  candidateIndex,
  drillOutline,
  outlineCandidates,
  outlineTree,
  parseProjectPicks,
} from '../../src/core/project/prompt.ts';
import type { MapEntry, MapSearchResult } from '../../src/core/project/types.ts';
import type { ProjectScope } from '../../src/core/project/scope.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                               */
/* ------------------------------------------------------------------ */

function dir(path: string, summary = ''): MapEntry {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return { path, kind: 'dir', name, summary, moduleId: '' };
}

function bundle(dirPath: string, name: string, summary: string): MapEntry {
  return { path: `${dirPath}/bundle.json`, kind: 'bundle', name, summary, moduleId: '' };
}

/** 模拟一棵「子系统 / 组件 / 实现」三层的树，与真实大仓库的布局同构。 */
function makeEntries(): MapEntry[] {
  return [
    dir('foundation'),
    dir('foundation/graphic'),
    dir('foundation/graphic/graphic_2d', '2D 渲染组件'),
    bundle('foundation/graphic/graphic_2d', 'graphic_2d', '2D 渲染组件'),
    dir('foundation/graphic/graphic_surface', '图层管理组件'),
    dir('foundation/arkui'),
    dir('foundation/arkui/ace_engine', '声明式 UI 引擎'),
    dir('base'),
    dir('base/security'),
    dir('base/security/accesscontrol'),
    dir('arkcompiler'),
    dir('arkcompiler/ets_runtime'),
  ];
}

function searchResult(entries: readonly MapEntry[], query = '图形子框架'): MapSearchResult {
  return { query, entries, considered: entries.length, dropped: 0 };
}

/* ------------------------------------------------------------------ */
/* 一、结构树                                                          */
/* ------------------------------------------------------------------ */

test('outlineTree：默认给出「工作区根 + 每个顶层目录」两行，子目录名完整列出', () => {
  const tree = outlineTree(makeEntries());
  const byPath = new Map(tree.map((line) => [line.path, line]));
  assert.deepEqual([...byPath.keys()].sort(), ['', 'arkcompiler', 'base', 'foundation']);
  assert.deepEqual(byPath.get('')?.children, ['arkcompiler', 'base', 'foundation']);
  assert.deepEqual(byPath.get('foundation')?.children, ['arkui', 'graphic'], '第二层要完整列出名字');
  assert.equal(byPath.get('foundation/graphic'), undefined, '第三层默认不单独成行（交给下钻）');
});

test('outlineTree：下钻到子树时，该层的子目录名完整可见', () => {
  const tree = outlineTree(makeEntries(), { root: 'foundation/graphic' });
  assert.deepEqual(tree[0]?.children, ['graphic_2d', 'graphic_surface']);
});

test('outlineTree：depth=3 时把第三层也展开成独立行', () => {
  const tree = outlineTree(makeEntries(), { depth: 3 });
  const byPath = new Map(tree.map((line) => [line.path, line]));
  assert.deepEqual(byPath.get('foundation/graphic')?.children, ['graphic_2d', 'graphic_surface']);
});

test('outlineTree：每行携带该目录自己的条目（摘要可见）', () => {
  // 默认 depth=2 只有「根 + 顶层」两行，摘要要出现在对应那一行上。
  const tree = outlineTree([dir('a', '顶层目录的摘要')]);
  assert.equal(tree.find((line) => line.path === 'a')?.entry?.summary, '顶层目录的摘要');
  // 下钻时该层自己也是起始行，摘要同样可见。
  const drilled = outlineTree(makeEntries(), { root: 'foundation/graphic/graphic_2d' });
  assert.equal(drilled[0]?.entry?.summary, '2D 渲染组件');
});

test('outlineTree：同目录的 bundle 与 dir 只留一条，dir 优先', () => {
  const tree = outlineTree(makeEntries(), { root: 'foundation/graphic/graphic_2d' });
  assert.equal(tree[0]?.entry?.kind, 'dir');
});

/* ------------------------------------------------------------------ */
/* 二、按检索结果下钻                                                  */
/* ------------------------------------------------------------------ */

test('drillOutline：检索命中最集中的第二层前缀被补成独立行', () => {
  // 「图形子框架」的检索结果落在 foundation/graphic 下，但两层树里没有这一行。
  const search = searchResult([
    dir('foundation/graphic/graphic_2d'),
    dir('foundation/graphic/graphic_surface'),
    dir('foundation/arkui/ace_engine'),
  ]);
  const { lines, roots } = drillOutline(makeEntries(), search);
  assert.deepEqual(roots, ['foundation/graphic']);
  const line = lines.find((item) => item.path === 'foundation/graphic');
  assert.deepEqual(line?.children, ['graphic_2d', 'graphic_surface'], '第三层要变成可跳转的候选');
  // 下钻后 `graphic_2d` 必须进得了白名单——这是这一步存在的唯一理由。
  assert.ok(outlineCandidates(lines).some((entry) => entry.path === 'foundation/graphic/graphic_2d'));
});

test('drillOutline：顶层目录不再展开（它的子目录名本来就在基础树里）', () => {
  const search = searchResult([
    dir('foundation/graphic/graphic_2d'),
    dir('foundation/arkui/ace_engine'),
    dir('foundation/graphic/graphic_surface'),
  ]);
  const { lines } = drillOutline(makeEntries(), search);
  const topLevel = lines.filter((line) => line.path === 'foundation');
  assert.equal(topLevel.length, 1, '同一目录不重复成行');
  assert.deepEqual(topLevel[0]?.children, ['arkui', 'graphic'], '顶层行保持原来的名字清单');
});

test('drillOutline：命中不足 2 条的子树不下钻（单条命中更可能是措辞巧合）', () => {
  const search = searchResult([dir('foundation/graphic/graphic_2d')]);
  const { roots } = drillOutline(makeEntries(), search);
  assert.deepEqual(roots, []);
});

test('drillOutline：没有检索结果时原样返回两层树', () => {
  const search = searchResult([]);
  const { lines, roots } = drillOutline(makeEntries(), search);
  assert.deepEqual(roots, []);
  assert.deepEqual(lines.map((line) => line.path), outlineTree(makeEntries()).map((line) => line.path));
});

test('drillOutline：下钻结果确定（同一输入两次完全一致）', () => {
  const search = searchResult([
    dir('base/security/accesscontrol'),
    dir('base/security/x'),
    dir('foundation/graphic/graphic_2d'),
    dir('foundation/graphic/graphic_surface'),
  ]);
  const a = drillOutline(makeEntries(), search);
  const b = drillOutline(makeEntries(), search);
  assert.deepEqual(a.roots, b.roots);
  assert.deepEqual(a.lines.map((line) => line.path), b.lines.map((line) => line.path));
});

test('buildProjectPrompt：不传 outline 时按检索结果自动下钻', () => {
  const search = searchResult([
    dir('foundation/graphic/graphic_2d'),
    dir('foundation/graphic/graphic_surface'),
  ]);
  const prompt = buildProjectPrompt({ query: '图形子框架', search, outlineEntries: makeEntries() });
  assert.deepEqual(prompt.meta.drilled, ['foundation/graphic']);
  assert.ok(prompt.user.includes('foundation/graphic/graphic_2d'), '下钻出来的目录要出现在 prompt 里');
});

test('buildProjectPrompt：显式传 outline 时不再自己下钻（调用方口径优先）', () => {
  const search = searchResult([
    dir('foundation/graphic/graphic_2d'),
    dir('foundation/graphic/graphic_surface'),
  ]);
  const prompt = buildProjectPrompt({
    query: 'x',
    search,
    outline: outlineTree(makeEntries()),
    outlineEntries: makeEntries(),
  });
  assert.deepEqual(prompt.meta.drilled, []);
});

test('outlineTree：只有 bundle 没有 dir 条目的目录，用 bundle 补齐（否则模型看不到它）', () => {
  const entries = [dir('a'), bundle('a/b', 'b_component', 'b 组件')];
  const tree = outlineTree(entries, { root: 'a' });
  const line = tree.find((item) => item.path === 'a/b');
  assert.ok(line !== undefined);
  assert.equal(line.entry?.summary, 'b 组件');
});

test('outlineTree：root 收紧后只展开该子树（第三次下钻用）', () => {
  const tree = outlineTree(makeEntries(), { root: 'foundation/graphic' });
  assert.equal(tree[0]?.path, 'foundation/graphic');
  assert.deepEqual(tree.map((line) => line.path), [
    'foundation/graphic',
    'foundation/graphic/graphic_2d',
    'foundation/graphic/graphic_surface',
  ]);
});

test('outlineTree：depth=1 时只给顶层，不给子目录', () => {
  const tree = outlineTree(makeEntries(), { depth: 1 });
  assert.equal(tree.length, 1);
  assert.deepEqual(tree[0]?.children, ['arkcompiler', 'base', 'foundation']);
});

test('outlineTree：子目录过多时截断并如实报告省略数', () => {
  const entries = [dir('a')];
  for (let index = 0; index < 30; index += 1) entries.push(dir(`a/d${String(index).padStart(2, '0')}`));
  const tree = outlineTree(entries, { maxChildren: 10 });
  const line = tree.find((item) => item.path === 'a');
  assert.equal(line?.children.length, 10);
  assert.equal(line?.omitted, 20);
});

test('outlineTree：行数受 limit 约束，不会因超大树而无上限膨胀', () => {
  const entries = [dir('a'), dir('b')];
  for (let index = 0; index < 50; index += 1) entries.push(dir(`a/c${index}`));
  const tree = outlineTree(entries, { limit: 5, depth: 3 });
  assert.equal(tree.length, 5);
});

test('outlineCandidates：把树上的目录展开成可被 picks 引用的条目', () => {
  const candidates = outlineCandidates(outlineTree(makeEntries(), { depth: 3 }));
  const paths = candidates.map((entry) => entry.path);
  assert.ok(paths.includes('foundation/graphic'));
  assert.ok(paths.includes('foundation/graphic/graphic_2d'));
  assert.ok(!paths.includes(''), '工作区根不是可跳转的目标');
});

test('outlineCandidates：保留下钻起始行的摘要（模型需要它来判断职责）', () => {
  const candidates = outlineCandidates(outlineTree(makeEntries(), { root: 'foundation/graphic/graphic_2d' }));
  const graphic2d = candidates.find((entry) => entry.path === 'foundation/graphic/graphic_2d');
  assert.equal(graphic2d?.summary, '2D 渲染组件');
});

test('outlineCandidates：没有对应条目的目录补一个空摘要条目，仍然可跳转', () => {
  const candidates = outlineCandidates(outlineTree(makeEntries()));
  const arkcompiler = candidates.find((entry) => entry.path === 'arkcompiler');
  assert.ok(arkcompiler !== undefined);
  assert.equal(arkcompiler.kind, 'dir');
});

/* ------------------------------------------------------------------ */
/* 二、prompt 组装                                                     */
/* ------------------------------------------------------------------ */

test('buildProjectPrompt：结构清单完整进入 user 段（含 foundation → graphic）', () => {
  const search = searchResult([dir('applications/sample')]);
  const prompt = buildProjectPrompt({ query: '图形子框架', search, outline: outlineTree(makeEntries()) });
  assert.ok(prompt.user.includes('图形子框架'));
  assert.ok(prompt.user.includes('项目结构'), '必须有一段独立的结构清单');
  assert.match(prompt.user, /foundation \(2\): arkui, graphic/u);
});

test('buildProjectPrompt：system 段逐字稳定（能命中网关前缀缓存）', () => {
  const a = buildProjectPrompt({ query: '图形', search: searchResult([dir('x')]), outline: [] });
  const b = buildProjectPrompt({ query: '音频模块', search: searchResult([dir('y')]), outline: outlineTree(makeEntries()) });
  assert.equal(a.system, b.system);
});

test('buildProjectPrompt：检索结果超过上限时截断并注明', () => {
  const many = Array.from({ length: MAX_PROMPT_CANDIDATES + 8 }, (_, index) => dir(`m${index}`));
  const prompt = buildProjectPrompt({ query: 'x', search: searchResult(many), outline: [] });
  assert.equal(prompt.meta.listed, MAX_PROMPT_CANDIDATES);
  assert.equal(prompt.meta.truncated, true);
  assert.ok(prompt.user.includes(`前 ${MAX_PROMPT_CANDIDATES} 条`));
});

test('buildProjectPrompt：没有检索命中时如实说明，不伪造候选', () => {
  const prompt = buildProjectPrompt({
    query: '图形子框架', search: searchResult([]), outline: outlineTree(makeEntries()),
  });
  assert.ok(prompt.user.includes('本地检索没有命中'));
  assert.ok(prompt.user.includes('项目结构'));
});

test('buildProjectPrompt：learned 里的历史入口进入 prompt 并标为优先沿用', () => {
  const prompt = buildProjectPrompt({
    query: '还是那块',
    search: searchResult([]),
    outline: [],
    learned: [dir('foundation/graphic/graphic_2d', '2D 渲染组件')],
  });
  assert.ok(prompt.user.includes('优先沿用'));
  assert.ok(prompt.user.includes('foundation/graphic/graphic_2d'));
});

test('buildProjectPrompt：projectShape 被带上（给模型全局感）', () => {
  const prompt = buildProjectPrompt({
    query: 'x', search: searchResult([]), outline: [], projectShape: 'C++ 单体仓库，约 43 个子系统',
  });
  assert.ok(prompt.user.includes('43 个子系统'));
});

test('buildProjectPrompt：结构清单条数受 MAX_OUTLINE_ENTRIES 约束', () => {
  // 造一棵「每层都有很多目录」的树，让 outlineTree 只受 limit 约束（不受实际规模约束）。
  const entries = [dir('root')];
  for (let index = 0; index < MAX_OUTLINE_ENTRIES + 30; index += 1) {
    entries.push(dir(`root/c${index}`));
    entries.push(dir(`root/c${index}/leaf`));
  }
  const tree = outlineTree(entries, { limit: 5000, maxChildren: 500, depth: 3 });
  assert.ok(tree.length > MAX_OUTLINE_ENTRIES, '前置：树本身要比上限大');
  const prompt = buildProjectPrompt({ query: 'x', search: searchResult([]), outline: tree });
  assert.equal(prompt.meta.outlineListed, MAX_OUTLINE_ENTRIES);
});

test('buildProjectPrompt：结构清单里的摘要被保留（下钻到该层时）', () => {
  const deep: MapEntry[] = [
    dir('a'),
    dir('a/b', '很深的模块摘要'),
  ];
  const prompt = buildProjectPrompt({
    query: 'x', search: searchResult([]), outline: outlineTree(deep, { root: 'a' }),
  });
  assert.ok(prompt.user.includes('很深的模块摘要'));
});

/* ------------------------------------------------------------------ */
/* 三、白名单解析                                                      */
/* ------------------------------------------------------------------ */

function firstPick(): string {
  return candidateId(dir('foundation/graphic'));
}

test('parseProjectPicks：合法回答被完整解析', () => {
  const allowed = candidateIndex(outlineCandidates(outlineTree(makeEntries(), { depth: 3 })));
  const raw = JSON.stringify({
    module: '图形子系统',
    scope: 'foundation/graphic',
    responsibility: '负责 2D/3D 图形渲染与图层管理。',
    picks: [{ id: firstPick(), why: '从这里能看到子系统下有哪些组件' }],
    uncertain: ['不确定用户要 2D 还是 3D'],
  });
  const answer = parseProjectPicks(raw, allowed);
  assert.equal(answer?.module, '图形子系统');
  assert.equal(answer?.scope, 'foundation/graphic');
  assert.equal(answer?.picks.length, 1);
  assert.deepEqual(answer?.uncertain, ['不确定用户要 2D 还是 3D']);
});

test('parseProjectPicks：模型编造的 id 一律丢弃（白名单是硬保证）', () => {
  const allowed = candidateIndex(outlineCandidates(outlineTree(makeEntries(), { depth: 3 })));
  const raw = JSON.stringify({
    module: 'x',
    scope: '',
    responsibility: '某模块',
    picks: [{ id: 'foundation/does/not/exist#nope', why: '编的' }],
    uncertain: [],
  });
  const answer = parseProjectPicks(raw, allowed);
  assert.deepEqual(answer?.picks, []);
  assert.ok(answer !== null, 'responsibility 非空时仍返回（界面可只显示职责）');
});

test('parseProjectPicks：结构清单里的 id 必须被接受（否则模型答对也白答）', () => {
  const allowed = candidateIndex(outlineCandidates(outlineTree(makeEntries(), { depth: 3 })));
  const raw = JSON.stringify({
    module: 'graphic',
    scope: 'foundation/graphic',
    responsibility: '图形子系统',
    picks: [{ id: 'foundation/graphic#graphic', why: '子系统入口' }],
  });
  assert.equal(parseProjectPicks(raw, allowed)?.picks.length, 1);
});

test('parseProjectPicks：picks 去重且上限为 MAX_PROJECT_PICKS', () => {
  const entries = [dir('a'), dir('b'), dir('c'), dir('d')];
  const allowed = candidateIndex(entries);
  const raw = JSON.stringify({
    responsibility: 'x',
    picks: [
      { id: 'a#a', why: '1' }, { id: 'a#a', why: 'duplicate' },
      { id: 'b#b', why: '2' }, { id: 'c#c', why: '3' }, { id: 'd#d', why: '4' },
    ],
  });
  const answer = parseProjectPicks(raw, allowed);
  assert.equal(answer?.picks.length, MAX_PROJECT_PICKS);
  assert.deepEqual(answer?.picks.map((pick) => pick.id), ['a#a', 'b#b', 'c#c']);
});

test('parseProjectPicks：scope 指向不存在的路径时退回第一个 pick 的目录', () => {
  const allowed = candidateIndex([dir('foundation/graphic')]);
  const raw = JSON.stringify({
    scope: 'invented/path',
    responsibility: 'x',
    picks: [{ id: 'foundation/graphic#graphic', why: '入口' }],
  });
  assert.equal(parseProjectPicks(raw, allowed)?.scope, 'foundation/graphic');
});

test('parseProjectPicks：相对 scope 能对齐到真实目录', () => {
  const allowed = candidateIndex([dir('foundation/graphic/graphic_2d')]);
  const raw = JSON.stringify({
    scope: 'foundation/graphic/graphic_2d/rosen',
    responsibility: 'x',
    picks: [{ id: 'foundation/graphic/graphic_2d#graphic_2d', why: '入口' }],
  });
  assert.equal(parseProjectPicks(raw, allowed)?.scope, 'foundation/graphic/graphic_2d');
});

test('parseProjectPicks：```json 围栏被剥掉', () => {
  const allowed = candidateIndex([dir('a')]);
  const raw = '```json\n{"responsibility":"x","picks":[{"id":"a#a","why":"w"}]}\n```';
  assert.equal(parseProjectPicks(raw, allowed)?.picks.length, 1);
});

test('parseProjectPicks：坏 JSON / 空 / 非对象返回 null（调用方据此降级）', () => {
  const allowed = candidateIndex([dir('a')]);
  assert.equal(parseProjectPicks('{ bad', allowed), null);
  assert.equal(parseProjectPicks('', allowed), null);
  assert.equal(parseProjectPicks('[]', allowed), null);
  assert.equal(parseProjectPicks('"str"', allowed), null);
});

test('parseProjectPicks：没有任何内容时返回 null（不返回空壳回答）', () => {
  const answer = parseProjectPicks(JSON.stringify({ module: '', responsibility: '', picks: [] }), new Map());
  assert.equal(answer, null);
});

test('parseProjectPicks：字段超长被裁剪，不会把整段回答带进界面', () => {
  const allowed = candidateIndex([dir('a')]);
  const answer = parseProjectPicks(JSON.stringify({
    responsibility: '这'.repeat(2000),
    picks: [{ id: 'a#a', why: '为'.repeat(1000) }],
  }), allowed);
  assert.ok((answer?.responsibility.length ?? 0) <= 600);
  assert.ok((answer?.picks[0]?.why.length ?? 0) <= 200);
});

/* ------------------------------------------------------------------ */
/* 四、会话范围与源码符号候选（问题 1）                                 */
/* ------------------------------------------------------------------ */

function scope(path = 'foundation/graphic/graphic_2d'): ProjectScope {
  return {
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    summary: '2D 渲染组件',
    source: 'user-confirm',
    phrase: '图形子框架从哪开始读',
    confirmedAt: 1_000_000_000_000,
  };
}

test('问题1：没有会话范围时，prompt 与不带该字段时逐字节相同', () => {
  // 这是网关前缀缓存与既有快照的前提：不带范围的新增默认必须是「零输出」。
  const input = { query: '图形', search: searchResult([dir('foundation/graphic/graphic_2d')]), outline: [] };
  const withoutField = buildProjectPrompt(input);
  const withNull = buildProjectPrompt({ ...input, sessionScope: null });
  assert.equal(withNull.user, withoutField.user);
  assert.equal(withNull.meta.scoped, false);
});

test('问题1：有会话范围时，范围段紧跟问题、在候选目录之前', () => {
  const prompt = buildProjectPrompt({
    query: '渲染节点这块呢',
    search: searchResult([dir('applications/standard/app_samples')]),
    outline: [],
    sessionScope: scope(),
  });
  const user = prompt.user;
  const questionAt = user.indexOf('用户问题：');
  const scopeAt = user.indexOf('【当前会话范围】');
  const candidatesAt = user.indexOf('候选目录');
  assert.ok(questionAt >= 0 && scopeAt > questionAt, '范围段必须在问题之后');
  assert.ok(candidatesAt > scopeAt, '范围段必须在候选列表之前（模型读候选时才知道限定）');
  assert.ok(user.includes('foundation/graphic/graphic_2d'));
  assert.equal(prompt.meta.scoped, true);
});

test('问题1：范围外的候选被标注「范围外」，范围内的不标', () => {
  const prompt = buildProjectPrompt({
    query: '渲染节点这块呢',
    search: searchResult([
      dir('applications/standard/app_samples', '应用示例'),
      dir('foundation/graphic/graphic_2d', '2D 渲染组件'),
    ]),
    outline: [],
    sessionScope: scope(),
  });
  const lines = prompt.user.split('\n');
  const inScopeLine = lines.find((line) => line.includes('foundation/graphic/graphic_2d') && line.startsWith('- '));
  const outScopeLine = lines.find((line) => line.includes('applications/standard/app_samples') && line.startsWith('- '));
  assert.ok(inScopeLine !== undefined && !inScopeLine.includes('范围外'));
  assert.ok(outScopeLine !== undefined && outScopeLine.includes('范围外'));
});

test('问题1：源码符号候选进入 prompt（排在结构清单之后），并给出去重后的合法 id', () => {
  const candidates = [
    {
      path: 'foundation/graphic/graphic_2d/rosen/modules/render_service/core/rs_render_node.h',
      line: 85, name: 'RSRenderNode', kind: 'class', score: 20,
    },
    {
      path: 'foundation/graphic/graphic_2d/rosen/modules/rs_node.h',
      line: 90, name: 'RSNode', kind: 'class', score: 12,
    },
  ];
  const prompt = buildProjectPrompt({
    query: '渲染节点这块呢',
    search: searchResult([dir('foundation/graphic/graphic_2d')]),
    outline: [],
    sessionScope: scope(),
    symbolCandidates: candidates,
  });
  assert.ok(prompt.user.includes('范围内可选的源码符号'));
  assert.ok(prompt.user.includes('rs_render_node.h#RSRenderNode | class |'));
  // 结构清单之后：符号段在候选目录段之后。
  assert.ok(prompt.user.indexOf('范围内可选的源码符号') > prompt.user.indexOf('候选目录'));
  assert.equal(prompt.meta.symbolsListed, 2);

  // 白名单必须接受这些 id，否则模型答对也白答。
  const allowed = candidateIndex([
    dir('foundation/graphic/graphic_2d'),
    ...candidates.map((candidate) => ({
      path: candidate.path,
      kind: 'symbol' as const,
      name: candidate.name,
      summary: '',
      moduleId: '',
      line: candidate.line,
    })),
  ]);
  const answer = parseProjectPicks(JSON.stringify({
    module: 'graphic_2d',
    scope: 'foundation/graphic/graphic_2d',
    responsibility: '渲染节点',
    picks: [{ id: 'foundation/graphic/graphic_2d/rosen/modules/render_service/core/rs_render_node.h#RSRenderNode', why: '类定义' }],
  }), allowed);
  assert.equal(answer?.picks.length, 1, '模型给出的符号 id 必须被接受');
});

test('问题1：没有符号候选时不输出符号段（meta 为 0）', () => {
  const prompt = buildProjectPrompt({
    query: 'x', search: searchResult([dir('a')]), outline: [], symbolCandidates: [],
  });
  assert.ok(!prompt.user.includes('范围内可选的源码符号'));
  assert.equal(prompt.meta.symbolsListed, 0);
});

test('问题1：符号行带 `|` 分隔，模型把整行当 id 时的回答会被白名单挡住（真实模型实测形态）', () => {
  // 2026-12-02 在真实 L2 + 真实网关上实测到的失败：早先符号候选行写成
  // `- path#name class path:line`（无分隔符），模型整行照抄当 id——
  //   "…/rs_render_node.h#RSRenderNode class …/rs_render_node.h:85"
  // 三条 picks 全被白名单丢弃，用户看到「模型推荐了 0 个入口」。
  // 这条用例把「渲染格式」与「解析口径」钉在一起：谁改单边都会红。
  const candidate = {
    path: 'foundation/graphic/graphic_2d/rosen/modules/render_service_base/include/pipeline/rs_render_node.h',
    line: 85, name: 'RSRenderNode', kind: 'class' as const, score: 20,
  };
  const prompt = buildProjectPrompt({
    query: '渲染节点这块呢',
    search: searchResult([dir('foundation/graphic/graphic_2d')]),
    outline: [],
    sessionScope: scope(),
    symbolCandidates: [candidate],
  });
  const line = prompt.user.split('\n').find((text) => text.includes('#RSRenderNode'));
  assert.ok(line !== undefined);
  // id 必须是第一段，且后面紧跟 `|`——模型只要按 `|` 读就不会吞掉后续字段。
  assert.ok(line.startsWith(`- ${candidate.path}#RSRenderNode | class |`), line);

  const allowed = candidateIndex([{
    path: candidate.path, kind: 'symbol' as const, name: candidate.name,
    summary: '', moduleId: '', line: candidate.line,
  }]);
  const edit = (id: string) => JSON.stringify({
    module: 'x', scope: '', responsibility: 'y',
    picks: [{ id, why: 'z' }],
  });
  // 整行照抄：丢弃（这就是真实模型当初的回答）。
  assert.deepEqual(
    parseProjectPicks(edit(line.slice(2)), allowed)?.picks ?? [],
    [],
    '整行不是合法 id，必须被丢弃——不同时把格式改对，这条会红',
  );
  // 只取第一段：接受。
  assert.equal(
    parseProjectPicks(edit(`${candidate.path}#RSRenderNode`), allowed)?.picks.length,
    1,
  );
});
