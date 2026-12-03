/**
 * `src/core/render.ts` 的单元测试。
 *
 * 重点不在「函数能跑」，而在 01 §5.2 / 03 §3.3 里那几条**一旦失效也不会报错**的规则：
 * 超预算的固定砍序、L0 永不砍、符号块不含时效性文字、命令白名单、26 字/行的行数口径。
 * 这些规则写错只会让 hover 卡片悄悄变差，靠人眼看不出来，所以逐条用断言钉住。
 *
 * 测试说明里引用的是 `docs/design/01-content-layers.md` §5.2 与
 * `docs/design/03-extension-arch.md` §1.4 / §2.5.1 / §3.3 / §6。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALLOWED_COMMANDS,
  CHARS_PER_LINE,
  LOW_CONFIDENCE_NOTE,
  countRenderedLines,
  renderHoverModel,
  sanitizeModelText,
  type HoverViewModel,
  type RenderOptions,
} from '../../src/core/render.ts';
import { symbolFactsMarkdown } from '../../src/core/hover-state.ts';

/* ------------------------------------------------------------------ */
/* 工具                                                                 */
/* ------------------------------------------------------------------ */

/** 构造一个内容块，只写测试关心的字段，其余给固定值。 */
function contentVm(overrides: Partial<HoverViewModel> = {}): HoverViewModel {
  return {
    title: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · rs_main_thread.cpp:268',
    l0: '冻结期间把主线程上排队的帧逐个取出再立刻还回去。',
    l1: { what: '取出并归还这一帧占用的缓冲区。', why: '不归还的话下一帧会拿不到缓冲区而卡住。' },
    footnotes: [],
    links: [],
    truncated: false,
    kind: 'content',
    ...overrides,
  };
}

/** 默认渲染选项：宽窗口（>= 400px），不限行。 */
const WIDE: RenderOptions = { maxLines: 0, maxWidthPx: 500 };

/**
 * 按实现口径统计整块的渲染行数。
 *
 * 文本块用 `countRenderedLines`（26 字/行），链接块按实际换行数（链接行只看宽度，
 * 见 `render.ts` 文件头）——两者口径不同是设计如此，这里必须分开算才不会自欺。
 */
function renderedLines(blocks: readonly string[]): number {
  let total = 0;
  for (const block of blocks) {
    total += block.includes('](') ? block.split('\n').length : countRenderedLines(block);
  }
  return total;
}

/** 命令链接的目标部分（`[...](<target>)` 里括号内的内容）。 */
function linkTarget(block: string): string {
  const match = /\[[^\]\n]*\]\(([^)\n]*)\)/.exec(block);
  assert.ok(match !== null, `块里找不到链接：${block}`);
  return match[1] ?? '';
}

/* ------------------------------------------------------------------ */
/* 1. 行数口径：26 字/行的边界                                          */
/* ------------------------------------------------------------------ */

test('countRenderedLines：25 字 = 1 行，26 字 = 1 行，27 字 = 2 行', () => {
  assert.equal(CHARS_PER_LINE, 26, '每行 26 字是 01 §5.2 的口径，不能改');
  assert.equal(countRenderedLines('字'.repeat(25)), 1);
  assert.equal(countRenderedLines('字'.repeat(26)), 1);
  assert.equal(countRenderedLines('字'.repeat(27)), 2);
});

test('countRenderedLines：空串 0 行，空行占 1 行，多行按行分别折算', () => {
  assert.equal(countRenderedLines(''), 0);
  assert.equal(countRenderedLines('a\n\nb'), 3);
  assert.equal(countRenderedLines(`${'字'.repeat(26)}\n${'字'.repeat(27)}`), 3);
});

/* ------------------------------------------------------------------ */
/* 2. 超预算的固定砍序                                                  */
/* ------------------------------------------------------------------ */

/**
 * 构造一个恰好 20 渲染行的 vm（`maxWidthPx = 360` 的窄窗口，三个链接折成 2 行）：
 * 标题 1 + 副标题 2 + L0 2 + what 5 + why 6 + 两条脚注 2 + 链接 2 = 20。
 *
 * 每块字数都按 26 字/行凑过（副标题 27 字 = 2 行，`what` 含前缀 108 字 = 5 行），
 * 改动任何一处都会让下面的行数断言失效——这是故意的：砍序测试必须建立在行数精确可控的夹具上。
 */
function twentyLineVm(): HoverViewModel {
  return contentVm({
    title: 'Reset', // 5 字 = 1 行
    subtitle: '函数 · rs_main_thread.cpp:268', // 27 字 = 2 行
    l0: '字'.repeat(40), // 40 字 = 2 行
    l1: {
      what: '做'.repeat(100), // 前缀 8 字 + 100 = 108 字 = 5 行
      why: '为'.repeat(130), // 前缀 8 字 + 130 = 138 字 = 6 行
    },
    footnotes: ['术语甲：第一行的脚注', '术语乙：第二行的脚注'],
    links: [
      { label: '深入解释', command: 'hoverAi.explainDeeper', args: [] },
      { label: '调用关系', command: 'hoverAi.showRelations', args: [] },
      { label: '问一个问题', command: 'hoverAi.askAbout', args: [] },
    ],
  });
}

/** 从渲染结果读出当前停在砍序的第几步（0 未砍，1 砍脚注，2 砍 why，3 砍 what，4 压缩链接）。 */
function cutStage(blocks: readonly string[]): number {
  const footnoteLines = blocks.filter((b) => b.startsWith('$(info)')).length;
  const whyBlock = blocks.find((b) => b.startsWith('**为什么**：'));
  const whatBlock = blocks.find((b) => b.startsWith('**做什么**：'));
  const linkBlock = blocks.find((b) => b.includes('](command:hoverAi.'));

  if (footnoteLines > 0) return 0;
  if (whyBlock !== undefined && countRenderedLines(whyBlock) > 1) return 1;
  if (whatBlock !== undefined && countRenderedLines(whatBlock) > 1) return 2;
  // 压缩后的标签紧贴 `](`，用这个形态区分「深入」与「深入解释」（后者包含前者）。
  if (linkBlock !== undefined && linkBlock.includes('[深入](command:')) return 4;
  return 3;
}

test('砍序：20 行 vm 从 maxLines=20 降到 5，阶段严格按 脚注 → why → what → 链接压缩 前进', () => {
  const vm = twentyLineVm();
  const narrow = (maxLines: number): RenderOptions => ({ maxLines, maxWidthPx: 360 });

  // 先确认这个 vm 在充足预算下恰好 20 行，否则后面的砍序断言就没有意义。
  assert.equal(renderedLines(renderHoverModel(vm, narrow(20))), 20);
  assert.equal(cutStage(renderHoverModel(vm, narrow(20))), 0, '预算刚好时不该砍任何东西');

  const stages: number[] = [];
  let previous = 0;
  for (let maxLines = 20; maxLines >= 5; maxLines--) {
    const blocks = renderHoverModel(vm, narrow(maxLines));
    const stage = cutStage(blocks);
    // 阶段只前进不后退：若在某个 maxLines 下砍错了对象，这里会立刻暴露。
    assert.ok(stage >= previous, `maxLines=${maxLines} 时阶段从 ${previous} 退回到了 ${stage}`);
    if (stage !== previous) stages.push(stage);
    previous = stage;

    // L0 在任何 maxLines 下都必须原样存在（第 5 条：L0 永不砍）。
    assert.ok(blocks.includes(vm.l0 ?? ''), `maxLines=${maxLines} 时 L0 丢了`);
    // 标题与副标题也不在砍序里。
    assert.ok(blocks.includes('**Reset**'));
    assert.ok(blocks.includes(vm.subtitle));
  }

  assert.deepEqual(stages, [1, 2, 3, 4], '砍序必须是脚注 → why → what → 链接压缩');
});

test('砍序：脚注从末尾砍起，先砍最后一条', () => {
  // 每条脚注占 1 行、底部灰字入口净占 1 行：砍掉一条的净收益是 0 行，
  // 所以用「一条 3 行的脚注」作第一条，才能在砍掉第二条后看到「只保留第一条」的中间态。
  const vm = contentVm({
    title: 'Reset',
    subtitle: '函数 · rs_main_thread.cpp:268',
    l0: '字'.repeat(40),
    l1: { what: '做'.repeat(100), why: '为'.repeat(130) },
    footnotes: ['术语甲：' + '甲'.repeat(60), '术语乙：' + '乙'.repeat(28)],
    links: [
      { label: '深入解释', command: 'hoverAi.explainDeeper', args: [] },
      { label: '调用关系', command: 'hoverAi.showRelations', args: [] },
      { label: '问一个问题', command: 'hoverAi.askAbout', args: [] },
    ],
  });

  const full = renderHoverModel(vm, { maxLines: 0, maxWidthPx: 360 });
  const total = renderedLines(full);
  assert.equal(
    full.filter((b) => b.startsWith('$(info)')).length,
    2,
    '充足预算下两条脚注都在',
  );

  const trimmed = renderHoverModel(vm, { maxLines: total - 1, maxWidthPx: 360 });
  const footnotes = trimmed.filter((b) => b.startsWith('$(info)'));
  assert.deepEqual(footnotes, [`$(info) ${vm.footnotes[0] ?? ''}`], '应保留第一条、砍掉最后一条');
});

test('砍序：why 先被砍到 1 行，what 保持原样；再降预算才轮到 what', () => {
  const vm = twentyLineVm();

  const whyFirst = renderHoverModel(vm, { maxLines: 17, maxWidthPx: 360 });
  const whyBlock = whyFirst.find((b) => b.startsWith('**为什么**：'));
  const whatBlock = whyFirst.find((b) => b.startsWith('**做什么**：'));
  assert.ok(whyBlock !== undefined && whatBlock !== undefined);
  assert.equal(countRenderedLines(whyBlock), 1, 'why 应被砍到 1 行');
  assert.ok(countRenderedLines(whatBlock) > 1, '此时 what 还不该被砍');

  const whatThen = renderHoverModel(vm, { maxLines: 11, maxWidthPx: 360 });
  const whatBlock2 = whatThen.find((b) => b.startsWith('**做什么**：'));
  assert.ok(whatBlock2 !== undefined);
  assert.equal(countRenderedLines(whatBlock2), 1, 'what 此时才应被砍到 1 行');
});

test('砍序：链接压缩只在窄窗口下才减少行数，宽窗口下不压缩', () => {
  const vm = twentyLineVm();

  // 宽窗口：链接本来 1 行，压缩无收益，因此不做（否则只是白白丢掉可读的标签）。
  const wideBlocks = renderHoverModel(vm, { maxLines: 1, maxWidthPx: 500 });
  const wideLink = wideBlocks.find((b) => b.includes('command:hoverAi.explainDeeper'));
  assert.ok(wideLink !== undefined);
  assert.ok(wideLink.includes('深入解释'), '宽窗口下不应压缩标签');

  // 窄窗口：三个链接折成 2 行，压缩后回到 1 行。
  const narrowBlocks = renderHoverModel(vm, { maxLines: 1, maxWidthPx: 360 });
  const narrowLink = narrowBlocks.find((b) => b.includes('command:hoverAi.explainDeeper'));
  assert.ok(narrowLink !== undefined);
  assert.ok(narrowLink.includes('深入'), '窄窗口超预算时应压成 2 字短标签');
  assert.ok(!narrowLink.includes('深入解释'));
});

test('L0 永不砍：maxLines=1 时 L0 仍在输出里', () => {
  const vm = twentyLineVm();
  const blocks = renderHoverModel(vm, { maxLines: 1, maxWidthPx: 360 });
  assert.ok(blocks.includes(vm.l0 ?? ''));
});

test('砍过东西时底部补一行灰字入口，未砍时不补', () => {
  const vm = twentyLineVm();
  const note = '[更完整的说明在侧边栏](command:hoverAi.openPanel)';

  assert.ok(!renderHoverModel(vm, { maxLines: 20, maxWidthPx: 360 }).includes(note));
  assert.ok(renderHoverModel(vm, { maxLines: 18, maxWidthPx: 360 }).includes(note));
});

test('入参 truncated=true 时，即使预算充足也补灰字入口', () => {
  const vm = contentVm({ truncated: true });
  const blocks = renderHoverModel(vm, WIDE);
  assert.equal(blocks[blocks.length - 1], '[更完整的说明在侧边栏](command:hoverAi.openPanel)');
});

/* ------------------------------------------------------------------ */
/* 3. 三种块的结构                                                      */
/* ------------------------------------------------------------------ */

test('symbol 块：只有标题 + 副标题 + file:// 定位链接，不含命令链接与 L0', () => {
  const vm: HoverViewModel = {
    title: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · rs_main_thread.cpp:268',
    l0: '这句不该出现在符号块里',
    l1: null,
    footnotes: [],
    links: [
      { label: '定位到本行', command: 'file:///src/rs_main_thread.cpp#L268', args: [] },
      { label: '深入解释', command: 'hoverAi.explainDeeper', args: [] },
    ],
    truncated: false,
    kind: 'symbol',
  };

  const blocks = renderHoverModel(vm, WIDE);
  assert.deepEqual(blocks, [
    '**ConsumeFrozenSurfaceBuffers**',
    '函数 · rs_main_thread.cpp:268',
    '[定位到本行](file:///src/rs_main_thread.cpp#L268)',
  ]);
});

test('symbol 块：即使 vm 里塞了时效性文字，输出也不含「正在」「加载中」', () => {
  const vm: HoverViewModel = {
    title: 'Reset',
    subtitle: '函数 · rs_main_thread.cpp:88',
    l0: '正在解释，请稍候…',
    l1: { what: '加载中', why: '加载中' },
    footnotes: ['正在加载中的术语'],
    links: [{ label: '定位到本行', command: 'file:///src/rs_main_thread.cpp#L88', args: [] }],
    truncated: false,
    kind: 'symbol',
  };

  const joined = renderHoverModel(vm, WIDE).join('\n\n');
  assert.doesNotMatch(joined, /正在/);
  assert.doesNotMatch(joined, /加载中/);
});

test('symbolFactsMarkdown：没有真定义时第三行只给「定位到本行」（不写 F12 提示）', () => {
  // `definitionUriOf` 只拼当前文档 + 当前行，点链接不会离开这一行，所以标签不能叫
  // 「定义在此」。旧版在这后面挂一句「转到定义请按 F12（需 clangd）」——那是在让用户
  // 自己去猜定义在哪，正是「跳转定义非常不理想」的根因；现在有真定义就渲染真链接
  // （见下一条），没有就只留定位，不再给口头提示。
  const lines = symbolFactsMarkdown(
    'ConsumeFrozenSurfaceBuffers',
    'rs_main_thread.cpp',
    268,
    'file:///src/rs_main_thread.cpp#L268',
    '函数',
  );

  assert.equal(lines.length, 3, '符号块必须仍是三行');
  assert.equal(lines[0], '**AI 解释** · `ConsumeFrozenSurfaceBuffers`');
  assert.equal(lines[1], '函数 · rs_main_thread.cpp:268');
  assert.equal(lines[2], '[定位到本行](file:///src/rs_main_thread.cpp#L268)');
  assert.ok(!lines[2].includes('定义在此'), '链接标签不得再叫「定义在此」（名不副实）');
  assert.ok(!lines[2].includes('F12'), '不再让用户按 F12 猜定义');
});

test('symbolFactsMarkdown：有 clangd 校验过的真定义时，第三行是可点击的定义链接', () => {
  const definition = { path: 'src/rs_main_thread.cpp', line: 268, uri: 'file:///w/src/rs_main_thread.cpp' };
  const lines = symbolFactsMarkdown(
    'ConsumeFrozenSurfaceBuffers',
    'rs_main_thread.cpp',
    268,
    'file:///src/rs_main_thread.cpp#L268',
    '函数',
    null,
    definition,
  );

  assert.equal(lines.length, 3);
  assert.equal(
    lines[2],
    '[定义：src/rs_main_thread.cpp:268](file:///w/src/rs_main_thread.cpp#L268)',
    '真定义要取代「定位到本行」成为第三行',
  );
  assert.ok(!lines[2].includes('定位到本行'), '有真定义时不再同时给两个位置');
});

test('symbolFactsMarkdown：定义路径里的方括号同样被转义（与内容块共用一条构造）', () => {
  // 符号块早先自己手拼定义链接，于是「路径含 `]` 时链接文字提前结束」这条修复只落在
  // 内容块上。现在两者都走 `render.ts` 的 `definitionMarkdown`，用同一条断言把它钉住。
  const lines = symbolFactsMarkdown(
    'Reset',
    'src/a.cpp',
    3,
    'file:///w/src/a.cpp#L3',
    '函数',
    null,
    { path: 'src/a].cpp', line: 5, uri: 'file:///w/src/a%5D.cpp' },
  );

  assert.equal(lines[2], '[定义：src/a\\].cpp:5](file:///w/src/a%5D.cpp#L5)');
});

test('symbolFactsMarkdown：链接目标里的括号被百分号编码（否则 markdown 在第一个 `)` 截断）', () => {
  // `Uri.toString()` 不会把路径里的 `(` / `)` 百分号编码，而 Linux 上 `foo(copy).cpp`
  // 是合法文件名。不编码时 `](file:///w/src/foo(copy).cpp#L5)` 会在 `(copy` 后的 `)`
  // 处截断，点击目标是 `file:///w/src/foo(copy`——跳转失败，读者还看不出为什么。
  const lines = symbolFactsMarkdown(
    'Copy',
    'src/foo(copy).cpp',
    5,
    'file:///w/src/foo(copy).cpp#L5',
    '函数',
    null,
    { path: 'src/foo(copy).cpp', line: 5, uri: 'file:///w/src/foo(copy).cpp' },
  );

  // 标签里的括号是普通字符（`[...]` 不靠括号定界），只有**目标**必须编码。
  assert.equal(lines[2], '[定义：src/foo(copy).cpp:5](file:///w/src/foo%28copy%29.cpp#L5)');
});

test('symbolFactsMarkdown：定义路径里的 `*` 与反引号按格式字符转义（`_` 保持原样）', () => {
  // `*` 与 `` ` `` 在链接文字里会被 markdown 当格式标记；`_` 在词内不构成强调，不转义，
  // 否则 `rs_main_thread.cpp` 会变成满屏的 `rs\_main\_thread.cpp`。
  const lines = symbolFactsMarkdown(
    'T',
    'src/a.cpp',
    1,
    'file:///w/src/a.cpp#L1',
    '函数',
    null,
    { path: 'src/a*b`c_d.cpp', line: 1, uri: 'file:///w/src/a.cpp' },
  );
  assert.ok(lines[2]?.includes('src/a\\*b\\`c_d.cpp'), lines[2]);
});

/* ------------------------------------------------------------------ */
/* 3b. 低置信度提示行（confidence = 'low'）                             */
/* ------------------------------------------------------------------ */

/**
 * 这一组的来由：`SymbolContext.confidence` 原本只写进 `degraded.notes`，而 notes 只进
 * prompt、不进卡片——于是「符号位置被判错、由范围算出的调用关系随之全错」的那些符号在界面上
 * 与正常符号一模一样。本项目硬原则是「错的答案比没有答案危险得多」，所以这里钉住两件事：
 * `low` 必须出现提示行且文案正确；`high` / 缺省**一个字符都不能多**（行数也不变）。
 */

test('symbolFactsMarkdown：confidence="low" 时追加提示行，前三行逐字不变', () => {
  const lines = symbolFactsMarkdown(
    'ReleaseNodeMem',
    'rs_render_node.cpp',
    719,
    'file:///src/rs_render_node.cpp#L719',
    '函数',
    'low',
  );

  assert.equal(lines.length, 4, 'low 时必须多出提示行');
  // 前三行与 high 分支逐字相同：提示是「追加」，不是「改写」。
  assert.equal(lines[0], '**AI 解释** · `ReleaseNodeMem`');
  assert.equal(lines[1], '函数 · rs_render_node.cpp:719');
  assert.equal(
    lines[2],
    '[定位到本行](file:///src/rs_render_node.cpp#L719)',
  );
  assert.equal(lines[3], LOW_CONFIDENCE_NOTE, '第四行必须是共用的提示常量');
  // 文案要求：对零基础读者可读，说清「定位/调用关系」不可信，不能是机器话。
  const note = lines[3] ?? '';
  assert.match(note, /位置/);
  assert.match(note, /调用关系/);
  assert.doesNotMatch(note, /confidence/i, '不许出现 confidence 这种机器话');
  assert.doesNotMatch(note, /置信度/);
});

test('symbolFactsMarkdown：confidence="high"/缺省/ null 时仍恰好三行，不出现提示', () => {
  const high = symbolFactsMarkdown('F', 'a.cpp', 1, 'file:///a.cpp#L1', '函数', 'high');
  // 缺省与显式 null 是符号块两条真实的入口（symbolProvider 拿不到置信度时即缺省）。
  const omitted = symbolFactsMarkdown('F', 'a.cpp', 1, 'file:///a.cpp#L1', '函数');
  const explicitNull = symbolFactsMarkdown('F', 'a.cpp', 1, 'file:///a.cpp#L1', '函数', null);

  for (const [label, lines] of [['high', high], ['缺省', omitted], ['null', explicitNull]] as const) {
    assert.equal(lines.length, 3, `${label} 时符号块必须仍是三行`);
    assert.ok(!lines.includes(LOW_CONFIDENCE_NOTE), `${label} 时不得出现提示行`);
  }
});

test('symbol 块：confidence="low" 时在副标题与定位链接之后追加提示行', () => {
  const vm: HoverViewModel = {
    title: 'ReleaseNodeMem',
    subtitle: '函数 · rs_render_node.cpp:719',
    l0: null,
    l1: null,
    footnotes: [],
    links: [{ label: '定位到本行', command: 'file:///src/rs_render_node.cpp#L719', args: [] }],
    truncated: false,
    kind: 'symbol',
    confidence: 'low',
  };

  assert.deepEqual(renderHoverModel(vm, WIDE), [
    '**ReleaseNodeMem**',
    '函数 · rs_render_node.cpp:719',
    '[定位到本行](file:///src/rs_render_node.cpp#L719)',
    LOW_CONFIDENCE_NOTE,
  ]);
});

test('symbol 块：confidence 缺省或="high" 时输出与改造前逐字相同（不加任何行）', () => {
  const base: HoverViewModel = {
    title: 'Reset',
    subtitle: '函数 · a.cpp:88',
    l0: null,
    l1: null,
    footnotes: [],
    links: [{ label: '定位到本行', command: 'file:///src/a.cpp#L88', args: [] }],
    truncated: false,
    kind: 'symbol',
  };
  const expected = [
    '**Reset**',
    '函数 · a.cpp:88',
    '[定位到本行](file:///src/a.cpp#L88)',
  ];
  assert.deepEqual(renderHoverModel(base, WIDE), expected);
  assert.deepEqual(renderHoverModel({ ...base, confidence: 'high' }, WIDE), expected);
});

test('content 块：confidence="low" 时提示行紧跟副标题、L0 之前；="high" 时不出现且行数不变', () => {
  const lowBlocks = renderHoverModel(contentVm({ confidence: 'low' }), WIDE);
  const highBlocks = renderHoverModel(contentVm({ confidence: 'high' }), WIDE);
  const omittedBlocks = renderHoverModel(contentVm(), WIDE);

  assert.equal(lowBlocks[0], '**ConsumeFrozenSurfaceBuffers**');
  assert.equal(lowBlocks[1], '函数 · rs_main_thread.cpp:268');
  assert.equal(lowBlocks[2], LOW_CONFIDENCE_NOTE, '提示必须在副标题之后、正文之前');

  // high / 缺省完全一致：不出现提示，块数与内容都一样（这是「一个字符都不能多」的落点）。
  assert.deepEqual(highBlocks, omittedBlocks);
  assert.ok(!highBlocks.includes(LOW_CONFIDENCE_NOTE));
  assert.equal(lowBlocks.length, highBlocks.length + 1, 'low 比 high 恰好多一个块');
});

test('content 块：confidence="low" 时提示行计入行数预算，先砍脚注而不是超预算', () => {
  // 同一份内容分别按 high / low 渲染：low 恰好多一行提示。用 high 的实际行数作预算，
  // low 必须靠「砍掉一条脚注」把多出来的提示行塞进同一预算——若提示行没进 measure()，
  // low 就会悄悄超出预算（多砍不到东西，渲染行数 > 预算）。
  const base = contentVm({
    footnotes: ['术语甲：第一条脚注', '术语乙：第二条脚注'],
    links: [],
  });
  const highBlocks = renderHoverModel({ ...base, confidence: 'high' }, WIDE);
  const budget = renderedLines(highBlocks); // high 恰好铺满这么多行、无需裁剪

  const lowBlocks = renderHoverModel({ ...base, confidence: 'low' }, { maxLines: budget, maxWidthPx: 500 });
  const footnoteCount = lowBlocks.filter((b) => b.startsWith('$(info)')).length;
  assert.ok(lowBlocks.includes(LOW_CONFIDENCE_NOTE), '提示行不可被砍');
  assert.ok(
    footnoteCount < 2,
    `预算被提示行占去一行后应砍掉脚注，实际保留 ${footnoteCount} 条`,
  );
  assert.ok(renderedLines(lowBlocks) <= budget, '整块渲染行数必须落在预算内');
});

test('content 块：L1 用 **做什么**/**为什么** 前缀，各占一段，不加 ###', () => {
  const vm = contentVm();
  const blocks = renderHoverModel(vm, WIDE);

  // 每个数组元素是一个块，段间空行由调用方的 join('\n\n') 提供。
  const whatBlock = blocks.find((b) => b.startsWith('**做什么**：'));
  const whyBlock = blocks.find((b) => b.startsWith('**为什么**：'));
  assert.ok(whatBlock !== undefined && whyBlock !== undefined);
  assert.ok(whatBlock.includes(vm.l1?.what ?? ''));
  assert.ok(whyBlock.includes(vm.l1?.why ?? ''));
  assert.ok(!blocks.some((b) => b.startsWith('#')), 'L1 不许用 ### 标题');
});

test('content 块：脚注用 $(info) 前缀，紧跟 L1 之后、链接之前', () => {
  const vm = contentVm({ footnotes: ['vsync：垂直同步信号'] });
  const blocks = renderHoverModel(vm, WIDE);
  const footnoteIndex = blocks.findIndex((b) => b === '$(info) vsync：垂直同步信号');
  assert.ok(footnoteIndex > 0);
  assert.equal(footnoteIndex, blocks.length - 1, '无链接时脚注是最后一块');
});

test('content 块：没有 L1 时不渲染空段，也不出现前缀', () => {
  const vm = contentVm({ l1: null });
  const blocks = renderHoverModel(vm, WIDE);
  assert.ok(!blocks.some((b) => b.includes('**做什么**') || b.includes('**为什么**')));
});

test('offline 块：鉴权失败时给提示与设置令牌链接', () => {
  const vm: HoverViewModel = {
    title: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · rs_main_thread.cpp:268',
    l0: '网关鉴权失败，点击设置令牌',
    l1: null,
    footnotes: [],
    links: [{ label: '设置令牌', command: 'hoverAi.setToken', args: [] }],
    truncated: false,
    kind: 'offline',
  };

  const blocks = renderHoverModel(vm, WIDE);
  assert.deepEqual(blocks, [
    '**ConsumeFrozenSurfaceBuffers**',
    '函数 · rs_main_thread.cpp:268',
    '网关鉴权失败，点击设置令牌',
    '[设置令牌](command:hoverAi.setToken)',
  ]);
});

test('offline 块：网关不可达时给重试链接', () => {
  const vm: HoverViewModel = {
    title: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · rs_main_thread.cpp:268',
    l0: 'AI 解释暂不可用，当前为离线模式',
    l1: null,
    footnotes: [],
    links: [{ label: '重试', command: 'hoverAi.retryThis', args: [] }],
    truncated: false,
    kind: 'offline',
  };

  const joined = renderHoverModel(vm, WIDE).join('\n\n');
  assert.match(joined, /离线模式/);
  assert.match(joined, /\[重试\]\(command:hoverAi\.retryThis\)/);
});

test('offline 块：超时短块自包含（带符号名与位置），且不受行数预算裁剪', () => {
  const vm: HoverViewModel = {
    title: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · rs_main_thread.cpp:268',
    l0: 'AI 解释超时，可点击重试',
    l1: null,
    footnotes: [],
    links: [{ label: '重试', command: 'hoverAi.retryThis', args: [] }],
    truncated: false,
    kind: 'offline',
  };

  const blocks = renderHoverModel(vm, { maxLines: 1, maxWidthPx: 360 });
  assert.deepEqual(blocks, [
    '**ConsumeFrozenSurfaceBuffers**',
    '函数 · rs_main_thread.cpp:268',
    'AI 解释超时，可点击重试',
    '[重试](command:hoverAi.retryThis)',
  ]);
});

test('offline 块：展示低置信度缓存内容时仍带警告行', () => {
  // 离线/额度块命中缓存时展示的就是那份缓存内容，抽取层标了 `low` 这件事不能因为
  // 网关不可达而消失；本块不参与裁剪，多一行是安全的（与内容块同一句提示）。
  const vm: HoverViewModel = {
    title: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · rs_main_thread.cpp:268',
    l0: 'AI 解释暂不可用，当前为离线模式',
    l1: null,
    footnotes: [],
    links: [{ label: '重试', command: 'hoverAi.retryThis', args: [] }],
    truncated: false,
    kind: 'offline',
    confidence: 'low',
  };

  const blocks = renderHoverModel(vm, { maxLines: 1, maxWidthPx: 360 });
  assert.equal(blocks[2], LOW_CONFIDENCE_NOTE, '警告紧跟在标题与副标题之后、缓存内容之前');
  assert.ok(blocks.includes('AI 解释暂不可用，当前为离线模式'), '状态说明仍在');
});

test('offline 块：confidence 缺省或 high 时不出现警告（不凭空多一行）', () => {
  const base: HoverViewModel = {
    title: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · rs_main_thread.cpp:268',
    l0: 'AI 解释暂不可用，当前为离线模式',
    l1: null,
    footnotes: [],
    links: [{ label: '重试', command: 'hoverAi.retryThis', args: [] }],
    truncated: false,
    kind: 'offline',
  };
  const plain = renderHoverModel(base, WIDE);
  const high = renderHoverModel({ ...base, confidence: 'high' }, WIDE);
  assert.deepEqual(high, plain);
  assert.ok(!plain.includes(LOW_CONFIDENCE_NOTE));
});

test('offline 块：缓存里带着真定义时渲染「定义」链接（离线最需要能跳到实现）', () => {
  // 真定义来自 clangd，与网关是否可用无关。离线块此前只渲染标题/副标题/正文/术语/链接，
  // 于是「有缓存定义、但网关断了」时用户手上明明有可点的地址却看不到。
  const base: HoverViewModel = {
    title: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · rs_main_thread.cpp:268',
    l0: 'AI 解释暂不可用，当前为离线模式',
    l1: null,
    footnotes: [],
    links: [{ label: '重试', command: 'hoverAi.retryThis', args: [] }],
    truncated: false,
    kind: 'offline',
    definition: { path: 'src/rs_main_thread.cpp', line: 268, uri: 'file:///w/src/rs_main_thread.cpp' },
  };
  const blocks = renderHoverModel(base, WIDE);
  assert.ok(
    blocks.includes('[定义：src/rs_main_thread.cpp:268](file:///w/src/rs_main_thread.cpp#L268)'),
    `离线块应渲染真定义链接：\n${blocks.join('\n')}`,
  );

  // 没有定义时逐字节不变（不得因此多一行）。
  const without = { ...base } as Partial<HoverViewModel>;
  delete without.definition;
  assert.deepEqual(
    renderHoverModel(without as HoverViewModel, WIDE),
    renderHoverModel({ ...base, definition: null }, WIDE),
  );
  assert.ok(!renderHoverModel({ ...base, definition: null }, WIDE).some((b) => b.includes('定义：')));
});

test('纯函数：同样输入给同样输出（两次渲染深相等）', () => {
  const vm = twentyLineVm();
  const first = renderHoverModel(vm, { maxLines: 12, maxWidthPx: 360 });
  const second = renderHoverModel(vm, { maxLines: 12, maxWidthPx: 360 });
  assert.deepEqual(first, second);
});

/* ------------------------------------------------------------------ */
/* 4. 命令链接与参数编码                                                */
/* ------------------------------------------------------------------ */

test('ALLOWED_COMMANDS：只放行指定的 Hover AI 命令', () => {
  assert.deepEqual([...ALLOWED_COMMANDS].sort(), [
    'hoverAi.askAbout',
    'hoverAi.configureConnection',
    'hoverAi.explainDeeper',
    'hoverAi.openEditorPanel',
    'hoverAi.openPanel',
    'hoverAi.retryThis',
    'hoverAi.setToken',
    'hoverAi.showRelations',
  ]);
  for (const command of ALLOWED_COMMANDS) {
    assert.ok(command.startsWith('hoverAi.'), `${command} 不是我们自己的命令`);
  }
});

test('链接 args=[] 时不带 `?`', () => {
  const vm = contentVm({
    links: [{ label: '深入解释', command: 'hoverAi.explainDeeper', args: [] }],
  });
  const blocks = renderHoverModel(vm, WIDE);
  const last = blocks[blocks.length - 1] ?? '';
  assert.equal(last, '[深入解释](command:hoverAi.explainDeeper)');
  assert.ok(!last.includes('?'));
});

test('链接 args 非空时是合法的 URI 编码 JSON，可原样解析回来', () => {
  const args = [{ relPath: 'a/b.cpp', line: 268 }, 'plain', 42];
  const vm = contentVm({
    links: [{ label: '问一个问题', command: 'hoverAi.askAbout', args }],
  });
  const blocks = renderHoverModel(vm, WIDE);
  const target = linkTarget(blocks[blocks.length - 1] ?? '');

  assert.ok(target.startsWith('command:hoverAi.askAbout?'));
  const encoded = target.slice('command:hoverAi.askAbout?'.length);
  assert.deepEqual(JSON.parse(decodeURIComponent(encoded)), args);
});

test('链接参数里的括号被转义，不会提前结束 markdown 链接', () => {
  const args = ['f(a)b'];
  const vm = contentVm({
    links: [{ label: '面板', command: 'hoverAi.openPanel', args }],
  });
  const blocks = renderHoverModel(vm, WIDE);
  const target = linkTarget(blocks[blocks.length - 1] ?? '');
  assert.ok(!target.includes('('), '编码后的目标里不能有裸括号');
  assert.ok(!target.includes(')'));
  const encoded = target.slice('command:hoverAi.openPanel?'.length);
  assert.deepEqual(JSON.parse(decodeURIComponent(encoded)), args);
});

/* ------------------------------------------------------------------ */
/* 5. sanitizeModelText                                                 */
/* ------------------------------------------------------------------ */

test('sanitize：白名单内的 command 链接保留，白名单外的替换为纯文字', () => {
  const kept = '[打开](command:hoverAi.openPanel)';
  assert.equal(sanitizeModelText(kept, ALLOWED_COMMANDS), kept);

  assert.equal(
    sanitizeModelText('[点我](command:workbench.action.terminal.sendSequence?%7B%7D)', ALLOWED_COMMANDS),
    '点我',
  );
  assert.equal(
    sanitizeModelText('[打开](command:vscode.open?%5B%22https%3A%2F%2Fx%22%5D)', ALLOWED_COMMANDS),
    '打开',
  );
});

test('sanitize：http 链接整条替换为纯文字', () => {
  assert.equal(
    sanitizeModelText('详见[文档](https://example.com/a?b=1)。', ALLOWED_COMMANDS),
    '详见文档。',
  );
});

test('sanitize：图片语法删除，保留 alt 文本', () => {
  assert.equal(
    sanitizeModelText('前缀 ![架构图](https://example.com/a.png) 后缀', ALLOWED_COMMANDS),
    '前缀 架构图 后缀',
  );
  // 带 ALT 空文本的图片也要整条删掉。
  assert.equal(sanitizeModelText('a![](x.png)b', ALLOWED_COMMANDS), 'ab');
});

test('sanitize：HTML 标签转义为 &lt;...&gt;', () => {
  assert.equal(
    sanitizeModelText('模板 <T> 与 <b>粗体</b>', ALLOWED_COMMANDS),
    '模板 &lt;T&gt; 与 &lt;b&gt;粗体&lt;/b&gt;',
  );
});

test('sanitize：`#` 开头的行去掉井号，保留文字；行内井号不动', () => {
  assert.equal(
    sanitizeModelText('# 标题\n### 三级\n正文 #hashtag', ALLOWED_COMMANDS),
    '标题\n三级\n正文 #hashtag',
  );
});

test('sanitize：代码围栏行删除，内容保留为行内代码', () => {
  const input = ['说明：', '```cpp', 'int x = f(1);', '```', '结束'].join('\n');
  const output = sanitizeModelText(input, ALLOWED_COMMANDS);
  assert.equal(output, ['说明：', '`int x = f(1);`', '结束'].join('\n'));
  assert.ok(!output.includes('```'));
});

test('sanitize：表格分隔行连同表头与表体整段删除，表格外的管道符不动', () => {
  const input = [
    '上面一段',
    '| 层 | 字数 |',
    '|---|---|',
    '| L0 | 40 |',
    '下面一段',
    'a | b 不是表格',
  ].join('\n');
  assert.equal(
    sanitizeModelText(input, ALLOWED_COMMANDS),
    ['上面一段', '下面一段', 'a | b 不是表格'].join('\n'),
  );
});

/* ------------------------------------------------------------------ */
/* 5. 术语脚注（01 §3.2 / §3.5）                                        */
/* ------------------------------------------------------------------ */

test('termFootnotes：按传入顺序取，最多 2 条，超出丢弃而不是截断', async () => {
  const { termFootnotes } = await import('../../src/core/render.ts');
  const entries = [
    { term: 'Surface', oneLine: '能画东西的图像内存', analogy: '照片' },
    { term: 'VSync', oneLine: '屏幕的刷新节拍', analogy: '心跳' },
    { term: 'Node', oneLine: '一个能单独摆放的小块', analogy: '积木' },
  ];
  assert.deepEqual(termFootnotes(entries), ['Surface：能画东西的图像内存', 'VSync：屏幕的刷新节拍']);
  assert.deepEqual(termFootnotes(entries, 1), ['Surface：能画东西的图像内存']);
  assert.deepEqual(termFootnotes(entries, 0), []);
});

test('termFootnotes：单条超过一行（26 字）整条丢弃，不产出半句话', async () => {
  const { termFootnotes } = await import('../../src/core/render.ts');
  const long = '啊'.repeat(40);
  assert.deepEqual(termFootnotes([{ term: 'X', oneLine: long, analogy: '' }]), []);
  // 恰好 26 字要保留（边界：不超过 26 才能放进一行）
  const exact = 'b'.repeat(26 - 'X：'.length);
  assert.deepEqual(termFootnotes([{ term: 'X', oneLine: exact, analogy: '' }]), [`X：${exact}`]);
});

test('termFootnotes：oneLine 为空时退化成类比；两者都空则跳过该条', async () => {
  const { termFootnotes } = await import('../../src/core/render.ts');
  assert.deepEqual(
    termFootnotes([
      { term: 'Buffer', oneLine: '', analogy: '一块可以反复写的纸' },
      { term: '空', oneLine: '', analogy: '' },
      { term: '', oneLine: '有解释但没名字', analogy: '' },
    ]),
    ['Buffer：一块可以反复写的纸'],
  );
});
