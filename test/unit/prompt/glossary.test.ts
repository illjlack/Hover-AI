/**
 * `glossary.ts` 与 `version.ts` 的单元测试。
 *
 * 重点不在"函数能跑"，而在**设计的过滤与排序规则真的生效**：
 * 层级过滤、`verified` 过滤、数量上限、权重排序。这几条任何一条失效都不会报错，
 * 只会让 prompt 里悄悄多出/少掉术语——正是最难靠人眼发现的那类问题。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  buildGlossaryBlock,
  loadGlossary,
  type GlossaryEntry,
} from '../../../src/core/prompt/glossary.ts';
import { glossaryVersion } from '../../../src/core/prompt/version.ts';

/** 构造一条合法条目，只写测试关心的字段，其余给固定值。 */
function entry(overrides: Partial<GlossaryEntry> & Pick<GlossaryEntry, 'id' | 'term'>): GlossaryEntry {
  return {
    id: overrides.id,
    term: overrides.term,
    aliases: overrides.aliases ?? [],
    kind: overrides.kind ?? 'concept',
    first_layer: overrides.first_layer ?? 0,
    one_line: overrides.one_line ?? `${overrides.term} 的一句话解释。`,
    analogy: overrides.analogy ?? '像某种日常东西。',
    detail: overrides.detail ?? `${overrides.term} 的详细说明。`,
    forbidden_in_one_line: overrides.forbidden_in_one_line ?? [],
    related: overrides.related ?? [],
    source_refs: overrides.source_refs ?? [],
    verified: overrides.verified ?? 'human',
    version: overrides.version ?? 1,
  };
}

/** 空集合，测试里高频出现。 */
const NO_SEEN: ReadonlySet<string> = new Set<string>();

/**
 * 定位仓库根。
 *
 * 不能用 `import.meta.dirname`：`tsconfig` 按 CJS 语义检查，`import.meta` 会触发
 * TS1470。用 `process.cwd()` 向上找含 `data/glossary.json` 的目录，无论
 * `node --test` 从仓库根还是从子目录启动都能找到。
 */
function repoRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, 'data', 'glossary.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`向上找到了文件系统根仍未见 data/glossary.json（起点 ${process.cwd()}）`);
    dir = parent;
  }
}

// ---------------------------------------------------------------- 数量上限

test('buildGlossaryBlock: L0 命中 5 条时只出 2 条（上限 L0:2）', () => {
  const material = 'surface buffer vsync node transaction composer';
  const entries = [
    entry({ id: 'surface', term: 'surface' }),
    entry({ id: 'buffer', term: 'buffer' }),
    entry({ id: 'vsync', term: 'vsync' }),
    entry({ id: 'node', term: 'node' }),
    entry({ id: 'transaction', term: 'transaction' }),
  ];

  const block = buildGlossaryBlock(entries, 'L0', material, NO_SEEN);
  assert.equal(block.split('\n').length, 2, `L0 应只出 2 条，实际输出：\n${block}`);
});

test('buildGlossaryBlock: L1 命中 5 条时只出 3 条（上限 L1:3）', () => {
  const material = 'surface buffer vsync node transaction composer';
  const entries = [
    entry({ id: 'surface', term: 'surface' }),
    entry({ id: 'buffer', term: 'buffer' }),
    entry({ id: 'vsync', term: 'vsync' }),
    entry({ id: 'node', term: 'node' }),
    entry({ id: 'transaction', term: 'transaction' }),
  ];

  const block = buildGlossaryBlock(entries, 'L1', material, NO_SEEN);
  assert.equal(block.split('\n').length, 3, `L1 应只出 3 条，实际输出：\n${block}`);
});

// ---------------------------------------------------------------- 层级过滤

test('buildGlossaryBlock: 过滤 first_layer 大于当前层的条目', () => {
  // `deep` 的 first_layer=2，L0（层号 0）与 L1（层号 1）都不该注入。
  // 防的是"完全不做 first_layer 比较"的实现：那种实现会把 deep 也吐出来。
  const entries = [
    entry({ id: 'surface', term: 'surface', first_layer: 0 }),
    entry({ id: 'deep', term: 'surface', first_layer: 2 }),
  ];

  const l0 = buildGlossaryBlock(entries, 'L0', 'surface', NO_SEEN);
  assert.ok(l0.includes('surface:'), l0);
  assert.ok(!l0.includes('deep:'), `L0 不该出现 first_layer=2 的条目：\n${l0}`);
});

test('buildGlossaryBlock: first_layer 等于当前层时保留（边界）', () => {
  const entries = [entry({ id: 'later', term: 'transaction', first_layer: 1 })];
  // L0 该滤掉，L1 该保留——两侧都断言，防的是把 `<=` 写成 `<` 或 `>`。
  assert.equal(buildGlossaryBlock(entries, 'L0', 'transaction', NO_SEEN), '（本次无）'); // 无命中
  const l1 = buildGlossaryBlock(entries, 'L1', 'transaction', NO_SEEN);
  assert.ok(l1.startsWith('later:'), l1);
});

// ---------------------------------------------------------------- verified 过滤

test('buildGlossaryBlock: L0 过滤 verified=model_draft', () => {
  const entries = [
    entry({ id: 'draft', term: 'surface', verified: 'model_draft' }),
    entry({ id: 'solid', term: 'buffer', verified: 'human' }),
  ];

  const block = buildGlossaryBlock(entries, 'L0', 'surface buffer', NO_SEEN);
  assert.ok(!block.includes('draft:'), `model_draft 条目不得进 L0：\n${block}`);
  assert.ok(block.includes('solid:'), block);
});

test('buildGlossaryBlock: 全部条目都是 model_draft 时返回（本次无）', () => {
  // 这条对应真实状态：data/glossary.json 现有 15 条全是 model_draft（T17 交付），
  // 按 01 §3.2「model_draft 的条目不得用于 L0/L1 注入」，注入必须为空。
  // 防的是把判断写成 `verified !== 'model_draft'` 之外的形式（比如完全忘了判）。
  const entries = [
    entry({ id: 'surface', term: 'Surface', verified: 'model_draft' }),
    entry({ id: 'buffer', term: 'Buffer', verified: 'model_draft' }),
  ];

  assert.equal(buildGlossaryBlock(entries, 'L0', 'Surface Buffer', NO_SEEN), '（本次无）');
  assert.equal(buildGlossaryBlock(entries, 'L1', 'Surface Buffer', NO_SEEN), '（本次无）');
});

test('buildGlossaryBlock: 换成 human 后同样的条目就能注入（证明过滤是真判断）', () => {
  const draft = [entry({ id: 'surface', term: 'Surface', verified: 'model_draft' })];
  const human = [entry({ id: 'surface', term: 'Surface', verified: 'human' })];

  // 两组只差 verified 一个字段，输出必须一空一有。只断言"空"是测不出过滤的：
  // 一个永远返回（本次无）的实现也能通过。
  assert.equal(buildGlossaryBlock(draft, 'L0', 'Surface', NO_SEEN), '（本次无）');
  assert.match(buildGlossaryBlock(human, 'L0', 'Surface', NO_SEEN), /^surface: /);
});

test('buildGlossaryBlock: 真实术语表（全为 model_draft）经 loadGlossary 后注入为空', () => {
  const glossary = loadGlossary(join(repoRoot(), 'data', 'glossary.json'));
  assert.ok(glossary.length > 0, '术语表不该是空的——空表会让这条测试失去意义');

  const material = glossary.map((item) => `${item.term} ${item.aliases.join(' ')}`).join(' ');
  const block = buildGlossaryBlock(glossary, 'L0', material, NO_SEEN);
  assert.equal(block, '（本次无）', `真实术语表应全部被 verified 过滤掉，实际：\n${block}`);
});

test('buildGlossaryBlock: 真实术语表（全为 model_draft）在 L2 开始注入（行为变化锁定）', () => {
  // 这条记录扩层的**真实后果**：`data/glossary.json` 的 15 条全是 model_draft，
  // 扩层前 L0/L1 注入恒为空；扩层后 L2/L3 会真的注入其中部分条目（条款上限 5/8）。
  // 若将来内容侧把条目转成 human、或把表清空，这条会红——提醒"行为又变了"，
  // 需要同步核对 `PROMPT_VERSIONS` 的 L2/L3 与 prompt 预算。
  const glossary = loadGlossary(join(repoRoot(), 'data', 'glossary.json'));
  assert.ok(glossary.length > 0, '术语表不该是空的——空表会让这条测试失去意义');

  const material = glossary.map((item) => `${item.term} ${item.aliases.join(' ')}`).join(' ');
  const block = buildGlossaryBlock(glossary, 'L2', material, NO_SEEN);
  assert.notEqual(block, '（本次无）', `L2 应允许注入 model_draft 条目，实际为空：\n${block}`);
  assert.ok(block.split('\n').length <= 5, `L2 上限 5 条：\n${block}`);
});

// ---------------------------------------------------------------- 排序

test('buildGlossaryBlock: mechanism 权重高于 class（同出现次数）', () => {
  // 两条各出现 1 次。class 权重 1、mechanism 权重 3，所以 mechanism 必须排前面。
  // 防的是"只按出现次数排序"或权重表写反的实现。
  const entries = [
    entry({ id: 'a_class', term: 'alpha', kind: 'class' }),
    entry({ id: 'b_mech', term: 'beta', kind: 'mechanism' }),
  ];

  const block = buildGlossaryBlock(entries, 'L1', 'alpha beta', NO_SEEN);
  const lines = block.split('\n');
  assert.equal(lines[0]?.startsWith('b_mech:'), true, `mechanism 应排第一：\n${block}`);
  assert.equal(lines[1]?.startsWith('a_class:'), true, block);
});

test('buildGlossaryBlock: concept 权重高于 class（同出现次数）', () => {
  const entries = [
    entry({ id: 'a_class', term: 'alpha', kind: 'class' }),
    entry({ id: 'b_concept', term: 'beta', kind: 'concept' }),
  ];

  const block = buildGlossaryBlock(entries, 'L1', 'alpha beta', NO_SEEN);
  assert.equal(block.split('\n')[0]?.startsWith('b_concept:'), true, block);
});

test('buildGlossaryBlock: 同权重时出现次数多者优先', () => {
  const entries = [
    entry({ id: 'rare', term: 'alpha', kind: 'concept' }),
    entry({ id: 'often', term: 'beta', kind: 'concept' }),
  ];

  const block = buildGlossaryBlock(entries, 'L1', 'alpha beta beta beta', NO_SEEN);
  assert.equal(block.split('\n')[0]?.startsWith('often:'), true, block);
});

test('buildGlossaryBlock: 输出顺序稳定（同输入两次结果一致）', () => {
  // 顺序抖动会让 prompt 不稳定，进而让前缀缓存命中率下降。同分同权重时按 id 定序。
  const entries = [
    entry({ id: 'zeta', term: 'alpha', kind: 'concept' }),
    entry({ id: 'alpha', term: 'beta', kind: 'concept' }),
  ];
  const once = buildGlossaryBlock(entries, 'L1', 'alpha beta', NO_SEEN);
  const twice = buildGlossaryBlock([...entries].reverse(), 'L1', 'alpha beta', NO_SEEN);
  assert.equal(once, twice);
  assert.equal(once.split('\n')[0]?.startsWith('alpha:'), true, once);
});

// ---------------------------------------------------------------- seen 与匹配

test('buildGlossaryBlock: 排除本次会话已解释过的 id', () => {
  const entries = [
    entry({ id: 'surface', term: 'surface' }),
    entry({ id: 'buffer', term: 'buffer' }),
  ];

  const block = buildGlossaryBlock(entries, 'L1', 'surface buffer', new Set(['surface']));
  assert.ok(!block.includes('surface:'), block);
  assert.ok(block.includes('buffer:'), block);
});

test('buildGlossaryBlock: 无命中返回（本次无）', () => {
  const entries = [entry({ id: 'surface', term: 'surface' })];
  assert.equal(buildGlossaryBlock(entries, 'L0', '完全无关的材料', NO_SEEN), '（本次无）');
});

test('buildGlossaryBlock: 别名命中同样算候选', () => {
  const entries = [entry({ id: 'surface', term: 'Surface', aliases: ['图形表面'] })];
  assert.match(buildGlossaryBlock(entries, 'L0', '这块图形表面', NO_SEEN), /^surface: /);
});

test('buildGlossaryBlock: 大小写不敏感', () => {
  const entries = [entry({ id: 'surface', term: 'Surface' })];
  assert.match(buildGlossaryBlock(entries, 'L0', 'SURFACE 与 surface 都算', NO_SEEN), /^surface: /);
});

test('buildGlossaryBlock: 整词匹配——标识符碎片不算命中', () => {
  // `surface_handler` 里含 surface，但它是另一个标识符（真实术语表里另有一条
  // id=surface_handler）。若用子串匹配，hover `RSSurfaceHandler` 会把 surface 也拉进来。
  const entries = [entry({ id: 'surface', term: 'surface' })];
  const block = buildGlossaryBlock(entries, 'L0', 'RSSurfaceHandler surface_handler', NO_SEEN);
  assert.equal(block, '（本次无）', `不该把标识符碎片当命中：\n${block}`);
});

test('buildGlossaryBlock: 中文术语在中文串中间能命中（中文没有 \\b 边界）', () => {
  // 这条防的是"用 \b 做边界"的实现：CJK 不是 \w，`\b图形表面\b` 在中文里永不命中。
  const entries = [entry({ id: 'surface', term: '图形表面' })];
  assert.match(buildGlossaryBlock(entries, 'L0', '这块图形表面很大', NO_SEEN), /^surface: /);
});

test('buildGlossaryBlock: 术语含正则元字符时不抛错且精确匹配', () => {
  const entries = [entry({ id: 'cpp', term: 'C++' })];
  // 不转义的话 `C++` 会变成 "C 后面跟一个或多个 +"，且 `+` 量词落在末尾会抛
  // "Nothing to repeat"。
  assert.match(buildGlossaryBlock(entries, 'L0', '用 C++ 写的', NO_SEEN), /^cpp: /);
});

// ---------------------------------------------------------------- L2 / L3 扩层

/**
 * 10 条互不相同的命中候选（`term` 两两不同、在同一段材料里各出现 1 次）。
 *
 * 用 10 条而不是 5 条：L3 的上限是 8，候选数必须严格多于 8，才能证明"取 8 条"
 * 是真截断而不是"碰巧只有 8 条"。
 */
function tenHits(overrides: Partial<GlossaryEntry> = {}): { entries: GlossaryEntry[]; material: string } {
  const terms = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet'];
  const entries = terms.map((term) => entry({ id: term, term, ...overrides }));
  return { entries, material: terms.join(' ') };
}

test('buildGlossaryBlock: L2/L3 的数量上限分别是 5 / 8（01 §3.3 第 4 步）', () => {
  // 四层一起断言，是因为上表任何一格写错（比如把 L2 写成 L1 的 3、把 L3 写成 L4 的 5）
  // 都不会报错，只会让 prompt 里的术语条数悄悄不对。
  const { entries, material } = tenHits();

  const l0 = buildGlossaryBlock(entries, 'L0', material, NO_SEEN).split('\n');
  const l1 = buildGlossaryBlock(entries, 'L1', material, NO_SEEN).split('\n');
  const l2 = buildGlossaryBlock(entries, 'L2', material, NO_SEEN).split('\n');
  const l3 = buildGlossaryBlock(entries, 'L3', material, NO_SEEN).split('\n');

  assert.equal(l0.length, 2, `L0 应取 2 条，实际 ${l0.length}：\n${l0.join('\n')}`);
  assert.equal(l1.length, 3, `L1 应取 3 条，实际 ${l1.length}：\n${l1.join('\n')}`);
  assert.equal(l2.length, 5, `L2 应取 5 条，实际 ${l2.length}：\n${l2.join('\n')}`);
  assert.equal(l3.length, 8, `L3 应取 8 条，实际 ${l3.length}：\n${l3.join('\n')}`);
});

test('buildGlossaryBlock: first_layer=3 的条目 L2 不出现、L3 出现', () => {
  // 防的是"扩层时只改了上限没改层号映射"：那样 LAYER_INDEX 仍只到 L1，
  // `LAYER_INDEX['L2']` 是 undefined，`first_layer > undefined` 恒为 false——
  // 层级过滤会整个失效，连 first_layer=3 的条目都会漏进来。
  const entries = [entry({ id: 'deep', term: 'transaction', first_layer: 3 })];

  const l2 = buildGlossaryBlock(entries, 'L2', 'transaction', NO_SEEN);
  const l3 = buildGlossaryBlock(entries, 'L3', 'transaction', NO_SEEN);

  assert.equal(l2, '（本次无）', `first_layer=3 不得进 L2：\n${l2}`);
  assert.match(l3, /^deep: /, `first_layer=3 应进 L3：\n${l3}`);
});

test('buildGlossaryBlock: model_draft 在 L1 被排除、在 L2 被注入（扩层核心语义）', () => {
  // 本任务是"扩层"，最关键的一条规范语义：`01` §3.3 第 2 步「排除
  // `verified=model_draft`（**L0/L1 时**）」——括号限定了作用范围，`01` §3.2 字段
  // 约束同口径（"不得用于 L0/L1 注入"）。所以 L2/L3 允许 model_draft。
  //
  // 这条测试同时防两个反向错误：
  // - 把过滤原样保留成无条件 `verified !== 'human'`：L2 侧断言会红（永远（本次无））。
  // - 扩层时把过滤整个删掉：L1 侧断言会红（model_draft 漏进 L1）。
  const draft = [entry({ id: 'draft', term: 'surface', verified: 'model_draft' })];

  assert.equal(buildGlossaryBlock(draft, 'L0', 'surface', NO_SEEN), '（本次无）', 'L0 不得注入 model_draft');
  assert.equal(buildGlossaryBlock(draft, 'L1', 'surface', NO_SEEN), '（本次无）', 'L1 不得注入 model_draft');
  assert.match(buildGlossaryBlock(draft, 'L2', 'surface', NO_SEEN), /^draft: /, 'L2 应允许 model_draft');
  assert.match(buildGlossaryBlock(draft, 'L3', 'surface', NO_SEEN), /^draft: /, 'L3 应允许 model_draft');
});

test('buildGlossaryBlock: L2/L3 中 human 与 model_draft 同等参与排序', () => {
  // 扩层不能把 model_draft 做成"允许但降权"或"排在 human 之后"——规范没有这条。
  // 这里两条同 kind 同出现次数，只按 id 定序；若实现里偷偷加了 verified 偏好，
  // 顺序会变。
  const entries = [
    entry({ id: 'aaa_draft', term: 'alpha', kind: 'concept', verified: 'model_draft' }),
    entry({ id: 'zzz_human', term: 'beta', kind: 'concept', verified: 'human' }),
  ];

  const l2 = buildGlossaryBlock(entries, 'L2', 'alpha beta', NO_SEEN).split('\n');
  assert.equal(l2.length, 2, l2.join('\n'));
  assert.equal(l2[0]?.startsWith('aaa_draft:'), true, `同分时仍按 id 定序：\n${l2.join('\n')}`);
});

test('buildGlossaryBlock: first_layer=4 的条目在任何层都不出现（L4 不在本函数表内）', () => {
  // `GlossaryLayer` 不含 L4：追问路径不调本函数（`02` §1.4 的 chat_messages）。
  // 所以 first_layer=4 的条目对 L0–L3 全部不可见，包括最高层 L3。
  const entries = [entry({ id: 'follow_up', term: 'transaction', first_layer: 4 })];

  for (const layer of ['L0', 'L1', 'L2', 'L3'] as const) {
    const block = buildGlossaryBlock(entries, layer, 'transaction', NO_SEEN);
    assert.equal(block, '（本次无）', `${layer} 不得出现 first_layer=4 的条目：\n${block}`);
  }
});

test('buildGlossaryBlock: L2 扩层后无命中仍是（本次无）', () => {
  // 扩层改了过滤与上限，兜底文本不能被顺手改掉（`buildDeepPrompt` 依赖它归一化）。
  const entries = [entry({ id: 'surface', term: 'surface', verified: 'model_draft' })];
  assert.equal(buildGlossaryBlock(entries, 'L2', '完全无关的材料', NO_SEEN), '（本次无）');
  assert.equal(buildGlossaryBlock(entries, 'L3', '完全无关的材料', NO_SEEN), '（本次无）');
});

// ---------------------------------------------------------------- loadGlossary

test('loadGlossary: 文件不存在返回空数组（M1 允许空表）', () => {
  assert.deepEqual(loadGlossary(join(tmpdir(), 'definitely-not-here-hover-ai.json')), []);
});

test('loadGlossary: 能读出真实术语表，字段齐全', () => {
  const glossary = loadGlossary(join(repoRoot(), 'data', 'glossary.json'));
  assert.ok(glossary.length > 0);
  for (const item of glossary) {
    assert.equal(typeof item.id, 'string');
    assert.equal(typeof item.one_line, 'string');
    assert.ok(item.aliases.length > 0 || item.term.length > 0);
  }
});

test('loadGlossary: 非法 JSON 抛出带路径的中文错误', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-glossary-'));
  try {
    const file = join(dir, 'broken.json');
    writeFileSync(file, '{ not json', 'utf8');
    assert.throws(
      () => loadGlossary(file),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /术语表不是合法 JSON/);
        assert.ok(err.message.includes(file), `错误里应带路径：${err.message}`);
        assert.match(err.message, /01 §3\.2/, '错误里应提示期望结构出处');
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadGlossary: 顶层不是数组时抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-glossary-'));
  try {
    const file = join(dir, 'object.json');
    writeFileSync(file, JSON.stringify({ surface: {} }), 'utf8');
    assert.throws(() => loadGlossary(file), /顶层必须是数组/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadGlossary: 条目缺字段时抛错并指出是第几条', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-glossary-'));
  try {
    const file = join(dir, 'missing.json');
    writeFileSync(file, JSON.stringify([{ id: 'surface', term: 'Surface' }]), 'utf8');
    assert.throws(() => loadGlossary(file), /第 1 条缺少字符串字段 one_line/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadGlossary: kind 不在枚举内时抛错', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-glossary-'));
  try {
    const file = join(dir, 'badkind.json');
    writeFileSync(file, JSON.stringify([{ ...entry({ id: 'x', term: 'X' }), kind: 'widget' }]), 'utf8');
    assert.throws(() => loadGlossary(file), /kind 不是/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- glossaryVersion

test('glossaryVersion: 内容相同 → 版本相同', () => {
  const a = [entry({ id: 'surface', term: 'Surface' })];
  const b = [entry({ id: 'surface', term: 'Surface' })];
  assert.equal(glossaryVersion(a), glossaryVersion(b));
});

test('glossaryVersion: 内容改一个字符 → 版本变', () => {
  const a = [entry({ id: 'surface', term: 'Surface', one_line: '能画东西的图像内存。' })];
  const b = [entry({ id: 'surface', term: 'Surface', one_line: '能画东西的图像内存！' })];
  // 这条是"手填会忘"的直接防线：只改一句话不改版本号时，派生值必须自己变。
  assert.notEqual(glossaryVersion(a), glossaryVersion(b));
});

test('glossaryVersion: 空表也是稳定值（可进 key）', () => {
  assert.equal(glossaryVersion([]), glossaryVersion([]));
  assert.equal(typeof glossaryVersion([]), 'number');
});

test('glossaryVersion: 落在 SQLite INTEGER 可存的正整数范围', () => {
  const value = glossaryVersion([entry({ id: 'surface', term: 'Surface' })]);
  assert.ok(Number.isInteger(value) && value >= 0 && value <= 0xffffffff, `越界：${value}`);
});

test('glossaryVersion: 与 sha256 前 4 字节一致（口径可复算）', () => {
  // 固定序列化口径写死在测试里：将来有人改动分隔符或字段顺序，这条会红，
  // 提醒"这会让所有已缓存内容换 key"。
  const item = entry({
    id: 'surface',
    term: 'Surface',
    aliases: ['surface', '图形表面'],
    kind: 'concept',
    first_layer: 0,
    one_line: '能画东西的图像内存。',
    analogy: '像一张照片。',
    detail: '详细说明。',
    forbidden_in_one_line: ['buffer'],
    related: ['buffer'],
    source_refs: ['a/b.h'],
    verified: 'human',
    version: 3,
  });
  const canonical = [
    item.id,
    item.term,
    item.aliases.join('\u0000'),
    item.kind,
    String(item.first_layer),
    item.one_line,
    item.analogy,
    item.detail,
    item.forbidden_in_one_line.join('\u0000'),
    item.related.join('\u0000'),
    item.source_refs.join('\u0000'),
    item.verified,
    String(item.version),
  ].join('\u0000');

  const expected = createHash('sha256').update(canonical, 'utf8').digest().readUInt32BE(0);
  assert.equal(glossaryVersion([item]), expected);
});
