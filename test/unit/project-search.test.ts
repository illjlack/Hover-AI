/**
 * `src/core/project/search.ts` 的单元测试。
 *
 * 钉的是**在 OpenHarmony 真实目录树上实测出的三条缺陷**，不是语法细节：
 *
 * 1. 术语的 `source_refs` 用「目录名出现在 ref 里」判定，会让 `third_party/zxing-cpp/core`
 *    对术语 `renderservice` 命中——因为 ref 路径里有个 `core` 段。修正后只认相对路径
 *    前缀，或最后两段非通用名连续出现；
 * 2. FTS5 在中文上不可用（`unicode61` 把连续中文当一个 token），所以查询被拆成 2–4 字
 *    子串走倒排索引；
 * 3. 前缀查表要能命中 `graphic` → `graphic_2d`，但极短前缀不能把整张表倒出来。
 *
 * 另外钉住检索的**排序确定性**：同一输入永远同一输出（分数 → 路径 → 名字）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_SEARCH_RESULTS,
  buildMapIndex,
  dirOf,
  matchTerms,
  modulesOf,
  queryTokens,
  scoreEntry,
  searchMapIndex,
  searchProjectMap,
  segmentWords,
  termTouchesDir,
  tokenWeightsFor,
} from '../../src/core/project/search.ts';
import type { MapEntry, ProjectMap } from '../../src/core/project/types.ts';
import type { GlossaryEntry } from '../../src/core/prompt/glossary.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                               */
/* ------------------------------------------------------------------ */

function entry(overrides: Partial<MapEntry> & Pick<MapEntry, 'path' | 'name'>): MapEntry {
  return {
    kind: overrides.kind ?? 'dir',
    summary: overrides.summary ?? '',
    moduleId: overrides.moduleId ?? 'foundation/graphic/graphic_2d',
    ...(overrides.fileCount !== undefined ? { fileCount: overrides.fileCount } : {}),
    path: overrides.path,
    name: overrides.name,
  };
}

/** 一棵从真实 OpenHarmony 目录结构里抽出来的小树。 */
const ENTRIES: MapEntry[] = [
  entry({ path: 'foundation/graphic/graphic_2d', name: 'graphic_2d', kind: 'dir', summary: '图形子系统 2D 渲染组件' }),
  entry({ path: 'foundation/graphic/graphic_2d/bundle.json', name: 'graphic_2d', kind: 'bundle', summary: '图形子系统 2D 渲染组件' }),
  entry({ path: 'foundation/graphic/graphic_2d/BUILD.gn', name: 'rosen', kind: 'target' }),
  entry({ path: 'foundation/graphic/graphic_2d/README.md', name: 'Graphic 2D', kind: 'readme', summary: 'Graphic 2D provides drawing capabilities.' }),
  entry({ path: 'foundation/graphic/graphic_surface', name: 'graphic_surface', kind: 'dir' }),
  entry({ path: 'third_party/zxing-cpp/core', name: 'core', kind: 'dir' }),
  entry({ path: 'third_party/node', name: 'node', kind: 'dir' }),
  entry({ path: 'foundation/arkui/ace_engine', name: 'ace_engine', kind: 'dir', summary: 'ArkUI 的声明式 UI 引擎' }),
];

function makeMap(entries: readonly MapEntry[] = ENTRIES): ProjectMap {
  return {
    root: '/ws',
    entries,
    stats: { dirs: entries.length, files: 0, truncated: false, builtAt: 1, durationMs: 1 },
  };
}

function term(overrides: Partial<GlossaryEntry> & Pick<GlossaryEntry, 'id' | 'term'>): GlossaryEntry {
  return {
    aliases: [],
    kind: 'concept',
    first_layer: 1,
    one_line: '',
    analogy: '',
    detail: '',
    forbidden_in_one_line: [],
    related: [],
    source_refs: [],
    verified: 'human',
    version: 1,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 一、查询词提取                                                      */
/* ------------------------------------------------------------------ */

test('queryTokens：中文拆成 2–4 字子串，「图形子框架」里必须出现「图形」', () => {
  const tokens = queryTokens('图形子框架');
  assert.ok(tokens.includes('图形'), '「图形」必须是一个查询词');
  assert.ok(tokens.includes('子框架'));
  assert.ok(tokens.includes('图形子框架'));
  // 单字不进候选（噪声太大）。
  assert.ok(!tokens.includes('图'));
});

test('queryTokens：中英混排两路都取', () => {
  const tokens = queryTokens('看看 Rosen 的渲染节点');
  assert.ok(tokens.includes('渲染'));
  assert.ok(tokens.includes('节点'));
  assert.ok(tokens.some((token) => token.toLowerCase() === 'rosen'));
});

test('queryTokens：空串与纯空白返回空数组', () => {
  assert.deepEqual(queryTokens(''), []);
  assert.deepEqual(queryTokens('   '), []);
});

test('queryTokens：去重（同一说法不重复出现）', () => {
  const tokens = queryTokens('渲染渲染');
  assert.equal(new Set(tokens).size, tokens.length);
});

test('segmentWords：下划线与驼峰都切开，整串也在（供前缀命中）', () => {
  const words = segmentWords('graphic_2d');
  assert.ok(words.includes('graphic'));
  assert.ok(words.includes('graphic_2d'));

  const camel = segmentWords('RSMainThread');
  assert.ok(camel.includes('rsmainthread'), '整串小写要在');
  assert.ok(camel.includes('rs'));
  assert.ok(camel.includes('main'));
  assert.ok(camel.includes('thread'));
});

/* ------------------------------------------------------------------ */
/* 二、目录归属                                                        */
/* ------------------------------------------------------------------ */

test('dirOf：目录条目取自身，文件条目取所在目录', () => {
  assert.equal(dirOf(ENTRIES[0] as MapEntry), 'foundation/graphic/graphic_2d');
  assert.equal(dirOf(ENTRIES[4] as MapEntry), 'foundation/graphic/graphic_surface');
  assert.equal(dirOf(entry({ path: 'a.cpp', name: 'a.cpp', kind: 'target' })), '');
  assert.equal(dirOf(entry({ path: 'a/b.cpp', name: 'b', kind: 'readme' })), 'a');
});

/* ------------------------------------------------------------------ */
/* 三、术语桥接——真实缺陷回归                                          */
/* ------------------------------------------------------------------ */

test('termTouchesDir：术语 source_refs 的前缀命中模块目录', () => {
  const renderService = term({
    id: 'term-rs', term: '渲染服务',
    source_refs: ['foundation/graphic/graphic_2d/rosen/modules/render_service/core/rs_main_thread.cpp'],
  });
  assert.equal(termTouchesDir(renderService, 'foundation/graphic/graphic_2d'), true);
  assert.equal(termTouchesDir(renderService, 'foundation/graphic/graphic_2d/rosen'), true);
});

test('termTouchesDir：通用目录名不能让第三方目录冒充——zxing-cpp/core 不得命中', () => {
  const renderService = term({
    id: 'term-rs', term: '渲染服务',
    source_refs: ['foundation/graphic/graphic_2d/rosen/modules/render_service/core/rs_main_thread.cpp'],
  });
  assert.equal(
    termTouchesDir(renderService, 'third_party/zxing-cpp/core'),
    false,
    'ref 里有一个 core 段，不代表 third_party/zxing-cpp/core 就是渲染模块',
  );
  assert.equal(termTouchesDir(renderService, 'foundation/graphic'), true, '前缀仍应命中');
});

test('termTouchesDir：最后两段非通用名连续出现时命中（graphic_2d/rosen）', () => {
  const renderService = term({
    id: 'term-rs', term: '渲染服务',
    source_refs: ['foundation/graphic/graphic_2d/rosen/modules/render_service/core/rs_main_thread.cpp'],
  });
  assert.equal(termTouchesDir(renderService, 'graphic_2d/rosen'), true);
});

test('termTouchesDir：目录与 ref 毫无关系时不为真', () => {
  const term1 = term({ id: 't', term: '渲染服务', source_refs: ['foundation/graphic/graphic_2d/x.cpp'] });
  assert.equal(termTouchesDir(term1, 'foundation/arkui/ace_engine'), false);
  assert.equal(termTouchesDir(term1, ''), false);
  assert.equal(termTouchesDir(term({ id: 'e', term: 't', source_refs: [] }), 'a/b'), false);
});

test('matchTerms：查询里出现术语正名或别名都算命中，长说法排在前面', () => {
  const glossary: GlossaryEntry[] = [
    term({ id: 'node', term: '渲染节点', aliases: ['节点'], source_refs: [] }),
    term({ id: 'surface', term: '图形表面', aliases: ['surface'], source_refs: [] }),
  ];
  const hits = matchTerms('我想看渲染节点', glossary);
  assert.equal(hits[0]?.entry.id, 'node');
  assert.equal(hits[0]?.matched, '渲染节点', '命中「渲染节点」而不是短别名「节点」');
});

test('matchTerms：2 字查询能带出更长的术语（图形 → 图形表面）', () => {
  const glossary: GlossaryEntry[] = [term({ id: 'surface', term: '图形表面', aliases: [] })];
  const hits = matchTerms('图形', glossary);
  assert.equal(hits.length, 1);
});

/* ------------------------------------------------------------------ */
/* 四、打分                                                            */
/* ------------------------------------------------------------------ */

test('scoreEntry：人工确认过的说法直接满分', () => {
  const result = scoreEntry({
    entry: ENTRIES[5] as MapEntry,
    dir: 'third_party/zxing-cpp/core',
    depth: 3,
    tokens: [],
    terms: [],
    learned: true,
  });
  assert.equal(result.score, 1);
  assert.equal(result.reason, 'learned');
});

test('scoreEntry：名字相等 > 名字前缀 > 名字包含 > 路径段 > 摘要', () => {
  const scoreOf = (candidate: MapEntry): number => scoreEntry({
    entry: candidate, dir: dirOf(candidate), depth: 1, tokens: ['graphic'], terms: [], learned: false,
  }).score;
  const exact = scoreOf(entry({ path: 'x/graphic', name: 'graphic' }));
  const prefix = scoreOf(entry({ path: 'x/graphic_2d', name: 'graphic_2d' }));
  const subset = scoreOf(entry({ path: 'x/a', name: 'mygraphiclib' }));
  const pathHit = scoreOf(entry({ path: 'graphic', name: 'other' }));
  const summaryHit = scoreOf(entry({ path: 'x/y', name: 'z', summary: 'a graphic thing' }));
  assert.ok(exact > prefix, `${exact} > ${prefix}`);
  assert.ok(prefix > subset, `${prefix} > ${subset}`);
  assert.ok(subset > pathHit, `${subset} > ${pathHit}`);
  assert.ok(pathHit > summaryHit, `${pathHit} > ${summaryHit}`);
  assert.ok(summaryHit > 0);
});

test('scoreEntry：完全不命中返回 0', () => {
  const result = scoreEntry({
    entry: entry({ path: 'a/b', name: 'b' }),
    dir: 'a',
    depth: 2,
    tokens: ['完全无关'],
    terms: [],
    learned: false,
  });
  assert.equal(result.score, 0);
});

test('scoreEntry：多种命中只叠加有限加成，不会超过 1', () => {
  const result = scoreEntry({
    entry: entry({ path: 'graphic/graphic', name: 'graphic', kind: 'bundle' }),
    dir: 'graphic',
    depth: 0,
    tokens: ['graphic', 'graphic_2d', 'graphics'],
    terms: [],
    learned: false,
  });
  assert.ok(result.score <= 1);
  assert.ok(result.score > 0.9);
});

/* ------------------------------------------------------------------ */
/* 五、整表检索                                                        */
/* ------------------------------------------------------------------ */

test('searchMapIndex：中文「图形」能把图形模块排到前面，第三方 noise 不入前列', () => {
  const index = buildMapIndex(makeMap());
  const result = searchMapIndex(index, '图形');
  assert.ok(result.entries.length > 0);
  assert.match(result.entries[0]?.path ?? '', /^foundation\/graphic\//u);
  assert.ok(!result.entries.slice(0, 3).some((item) => item.path.startsWith('third_party/')), '第三方目录不应进前 3');
});

test('searchMapIndex：「渲染节点」不得返回 third_party/node', () => {
  const index = buildMapIndex(makeMap());
  const result = searchMapIndex(index, '渲染节点');
  const paths = result.entries.map((item) => item.path);
  assert.ok(!paths.includes('third_party/node'), `third_party/node 不该因「节点」被命中：${paths.join(', ')}`);
});

test('searchMapIndex：术语桥接把「渲染服务」指向 graphic_2d', () => {
  const glossary: GlossaryEntry[] = [term({
    id: 'term-rs', term: '渲染服务',
    source_refs: ['foundation/graphic/graphic_2d/rosen/modules/render_service/core/rs_main_thread.cpp'],
  })];
  const result = searchProjectMap(makeMap(), '渲染服务', { glossary });
  assert.equal(result.entries[0]?.path, 'foundation/graphic/graphic_2d');
});

test('searchMapIndex：英文前缀「graphic」能命中 graphic_2d 与 graphic_surface', () => {
  const index = buildMapIndex(makeMap());
  const result = searchMapIndex(index, 'graphic');
  const paths = result.entries.map((item) => item.path);
  assert.ok(paths.some((path) => path.includes('graphic_2d')));
  assert.ok(paths.some((path) => path.includes('graphic_surface')));
});

test('searchMapIndex：摘要里的中文也能命中（ace_engine 的「声明式 UI 引擎」）', () => {
  const index = buildMapIndex(makeMap());
  const result = searchMapIndex(index, '声明式');
  assert.equal(result.entries[0]?.path, 'foundation/arkui/ace_engine');
});

test('searchMapIndex：learned 映射的路径置顶', () => {
  const index = buildMapIndex(makeMap());
  const learned = new Map([['图形', ['third_party/zxing-cpp/core']]]);
  const result = searchMapIndex(index, '图形', { learned });
  assert.equal(result.entries[0]?.path, 'third_party/zxing-cpp/core');
});

test('searchMapIndex：limit 生效，dropped 如实统计', () => {
  const index = buildMapIndex(makeMap());
  const result = searchMapIndex(index, 'graphic', { limit: 1 });
  assert.equal(result.entries.length, 1);
  assert.ok(result.dropped > 0);
});

test('searchMapIndex：同 path + name 去重（同一 BUILD.gn 的重复目标）', () => {
  const entries = [
    entry({ path: 'a/BUILD.gn', name: 'rosen', kind: 'target' }),
    entry({ path: 'a/BUILD.gn', name: 'rosen', kind: 'target' }),
  ];
  const index = buildMapIndex(makeMap(entries));
  const result = searchMapIndex(index, 'rosen');
  assert.equal(result.entries.length, 1);
});

test('searchMapIndex：无命中返回空，但保留原句', () => {
  const index = buildMapIndex(makeMap());
  const result = searchMapIndex(index, '完全不存在的模块');
  assert.deepEqual([...result.entries], []);
  assert.equal(result.query, '完全不存在的模块');
});

test('searchMapIndex：结果排序完全确定（两次调用逐条相同）', () => {
  const index = buildMapIndex(makeMap());
  const a = searchMapIndex(index, 'graphic').entries.map((item) => item.path);
  const b = searchMapIndex(index, 'graphic').entries.map((item) => item.path);
  assert.deepEqual(a, b);
});

test('searchMapIndex：默认上限是 MAX_SEARCH_RESULTS', () => {
  const many: MapEntry[] = [];
  for (let index = 0; index < 40; index += 1) {
    many.push(entry({ path: `mod${index}/graphic`, name: 'graphic' }));
  }
  const result = searchProjectMap(makeMap(many), 'graphic');
  assert.equal(result.entries.length, MAX_SEARCH_RESULTS);
  assert.ok(result.dropped > 0);
});

/* ------------------------------------------------------------------ */
/* 六、查询词权重                                                      */
/* ------------------------------------------------------------------ */

/** 一条覆盖率差异明显的树：「图形」稀有（2 个目录），「框架」通用（8 个目录）。 */
function weightMap(): ProjectMap {
  const entries: MapEntry[] = [
    entry({ path: 'foundation/graphic/graphic_2d', name: 'graphic_2d', summary: '图形子系统' }),
    entry({ path: 'foundation/graphic/graphic_surface', name: 'graphic_surface', summary: '图形表面' }),
  ];
  for (let at = 0; at < 8; at += 1) {
    entries.push(entry({ path: `base/mod${at}_framework`, name: `mod${at}_framework`, summary: '一个框架' }));
  }
  return makeMap(entries);
}

test('tokenWeightsFor：通用词权重低于稀有词，且稀有词取 1', () => {
  const weights = tokenWeightsFor(buildMapIndex(weightMap()), ['图形', '框架']);
  const rare = weights.get('图形');
  const common = weights.get('框架');
  assert.ok(rare !== undefined && common !== undefined);
  assert.equal(rare, 1);
  assert.ok(common < rare, `通用词 ${common} 应低于稀有词 ${rare}`);
  // 下限：通用词不被压到 0，它仍是两词查询里的证据之一。
  assert.ok(common >= 0.25);
});

test('tokenWeightsFor：所有词同样稀有（或只有一个词）时一律 1', () => {
  const index = buildMapIndex(weightMap());
  assert.deepEqual([...tokenWeightsFor(index, ['图形'])], [['图形', 1]]);
  const same = tokenWeightsFor(index, ['图形', '图形']);
  assert.deepEqual([...same.values()], [1]);
});

test('searchMapIndex：权重让「稀有词命中」压过「通用词命中」', () => {
  // 两个候选都只命中一个词、且都通过摘要命中，未加权时同分，只能靠路径字典序
  // （`base/...` 排在 `foundation/...` 前面）。加权后稀有词「图形」的命中应当胜出。
  const map = makeMap([
    entry({ path: 'foundation/graphic', name: 'graphic', summary: '图形能力' }),
    entry({ path: 'base/fw0', name: 'fw0', summary: '一个框架' }),
    ...Array.from({ length: 7 }, (_, at) => entry({ path: `base/fw${at + 1}`, name: `fw${at + 1}`, summary: '一个框架' })),
  ]);
  const weights = tokenWeightsFor(buildMapIndex(map), queryTokens('图形 框架'));
  assert.ok((weights.get('框架') ?? 1) < (weights.get('图形') ?? 0), '「框架」的权重应低于「图形」');
  const result = searchMapIndex(buildMapIndex(map), '图形 框架');
  assert.equal(result.entries[0]?.path, 'foundation/graphic');
});

/* ------------------------------------------------------------------ */
/* 七、模块汇总                                                        */
/* ------------------------------------------------------------------ */

test('modulesOf：去重并按出现顺序', () => {
  const modules = modulesOf([
    entry({ path: 'foundation/graphic/graphic_2d/a', name: 'a', moduleId: 'foundation/graphic/graphic_2d' }),
    entry({ path: 'foundation/graphic/graphic_2d/b', name: 'b', moduleId: 'foundation/graphic/graphic_2d' }),
    entry({ path: 'foundation/arkui/ace_engine/c', name: 'c', moduleId: 'foundation/arkui/ace_engine' }),
  ]);
  assert.deepEqual(modules, ['foundation/graphic/graphic_2d', 'foundation/arkui/ace_engine']);
});

/* ------------------------------------------------------------------ */
/* 七、索引复用                                                        */
/* ------------------------------------------------------------------ */

test('buildMapIndex：索引持有条目并与输入一致；连续查询不重复建索引', () => {
  const map = makeMap();
  const index = buildMapIndex(map);
  assert.equal(index.entries.length, map.entries.length);
  assert.equal(index.dirs.length, map.entries.length);
  assert.equal(index.depths.length, map.entries.length);

  const first = searchMapIndex(index, 'graphic').entries.map((item) => item.path);
  const second = searchMapIndex(index, 'graphic').entries.map((item) => item.path);
  assert.deepEqual(first, second);
});
