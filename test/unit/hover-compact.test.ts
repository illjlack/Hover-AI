/**
 * 极简悬停卡片（`src/core/render.ts` 的 `renderHoverCompact`）的单元测试。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么单开一个文件
 * ─────────────────────────────────────────────────────────────────────────
 * `render.test.ts` 逐字节钉住了**完整版** `renderHoverModel` 的每一种形态。极简版是
 * 与它并列的第二个入口（不是同一个函数上的开关），契约完全不同：
 *
 * 1. **3 行硬上限**。这是产品需求里唯一可机器校验的数字，也是「信息过载」问题的
 *    唯一量化指标——一旦某次改动多渲染一行，卡片就重新回到「铺满」的状态。
 * 2. **缺字段不占位**。没有 L0、没有定义位置时，不是渲染一个空行，而是整行消失。
 * 3. **命令降级**。`hoverAi.openEditorPanel` 由另一条线实现，在它被注册之前（甚至
 *    白名单被收窄之后），链接必须退化成纯文本，而不是渲染一条点了会报「命令未找到」
 *    的死链。
 * 4. **开关语义**。`hoverAi.hoverCompact=false` 时输出必须与完整版**逐字节相同**——
 *    这是「改造没有破坏老路径」的判据。
 *
 * 行数口径沿用 `render.ts` 的 `countRenderedLines`（26 字/行）——极简版的目标是
 * 「短到不可能折行」，所以每一行都应当只占 1 个渲染行，测试里一并钉住。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALLOWED_COMMANDS,
  COMPACT_MAX_LINES,
  countRenderedLines,
  renderHoverCompact,
  renderHoverModel,
  type HoverViewModel,
} from '../../src/core/render.ts';
import { DEFAULT_HOVER_SETTINGS, normalizeHoverSettings } from '../../src/core/config.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 内容块：副标题用真实的 `符号种类 · 相对路径:行号` 形态（`symbolSubtitle` 的产物），
 * 否则定义位置那一行的解析测不到。
 */
function contentVm(overrides: Partial<HoverViewModel> = {}): HoverViewModel {
  return {
    title: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · src/rs_main_thread.cpp:268',
    l0: '冻结期间把主线程上排队的帧逐个取出再立刻还回去。',
    l1: { what: '取出并归还这一帧占用的缓冲区。', why: '不归还的话下一帧会拿不到缓冲区而卡住。' },
    footnotes: [],
    links: [
      { label: '讲解面板', command: 'hoverAi.openPanel', args: [] },
      { label: '深入解释', command: 'hoverAi.explainDeeper', args: [] },
      { label: '查看调用关系', command: 'hoverAi.showRelations', args: [] },
      { label: '问一个问题', command: 'hoverAi.askAbout', args: [] },
    ],
    truncated: false,
    kind: 'content',
    ...overrides,
  };
}

/** 整块的渲染行数：极简版的每一行都是纯文本或链接，统一按 `countRenderedLines` 计。 */
function renderedLines(blocks: readonly string[]): number {
  return blocks.reduce((total, block) => total + countRenderedLines(block), 0);
}

/* ------------------------------------------------------------------ */
/* 1. 正常形态：三行 + 一个空行                                         */
/* ------------------------------------------------------------------ */

test('极简版：完整字段时恰好 3 行——定义位置与「展开」让位规则见下一条', () => {
  const lines = renderHoverCompact(contentVm());

  assert.equal(lines.length, 3);
  assert.equal(COMPACT_MAX_LINES, 3, '3 行是产品需求的硬上限，不能改');
  assert.equal(lines[0], '`ConsumeFrozenSurfaceBuffers` · 函数');
  assert.equal(lines[1], '冻结期间把主线程上排队的帧逐个取出再立刻还回去。');
  assert.equal(lines[2], '[展开 L1 · L2 · L3](command:hoverAi.openEditorPanel)');
});

test('极简版：L0 与标题之外只有一行「展开」链接，不折成多行（链接行按宽度计，见 render.ts 文件头）', () => {
  // 标题行的长度取决于符号名本身：真实 C++ 符号最长约 30 字符（`**` 与种类另算），
  // 26 字/行口径下必然折成 2 行——这不是极简版引入的问题（完整版副标题同理），
  // 所以这里只钉住「除标题外的每一行都在一行内」，标题行另按「只有符号名 + 种类、
  // 不重复路径与行号」的语义约束（见下一条）。
  const lines = renderHoverCompact(contentVm());
  // 链接行与 `render.ts` 同一口径：只看 `maxWidthPx`，不按字符折行（500px 下恒 1 行）。
  const linkLines = lines.filter((line) => line.includes(']('));
  assert.equal(linkLines.length, 1, '极简卡最多一条链接');
  for (const line of lines.filter((candidate) => !candidate.includes('](')).slice(1)) {
    assert.equal(countRenderedLines(line), 1, `该行超过 26 字：${line}`);
  }
  // 标题行只含符号名与种类，不再重复文件名 / 行号（位置由定义位置行承担或按预算舍弃）。
  assert.ok(!lines[0]?.includes('rs_main_thread.cpp'), '标题行不得重复文件路径');
  assert.ok(!lines[0]?.includes(':268'), '标题行不得重复行号');
});

test('极简版：拼成 markdown 时是 3 行正文 + 1 个空行（块间隔由调用方 join 提供）', () => {
  // `hoverFromLines` 用 `join('\n\n')` 拼块。这里模拟同一步，确认最终高度就是
  // 「3 行 + 1 空行」= 4 个物理行（3 个块之间的 2 个空行各占 1 行，但视觉上是一段）。
  const text = renderHoverCompact(contentVm()).join('\n\n');
  assert.equal(text.split('\n').length, 5, '3 个块 + 2 个空行 = 5 个物理行');
  assert.equal(text.split('\n\n').length, 3, '恰好 3 个块');
});

/* ------------------------------------------------------------------ */
/* 2. 定义位置：从副标题解析，受 3 行上限约束                            */
/* ------------------------------------------------------------------ */

test('极简版：副标题里有 `path:line` 时，定义位置占掉「展开」前的一行，仍不超 3 行', () => {
  const lines = renderHoverCompact(contentVm());

  // 完整字段（标题 + L0 + 定义位置 + 展开）会是 4 行，超了上限：定义位置先走。
  assert.equal(lines.length, COMPACT_MAX_LINES);
  assert.ok(!lines.some((line) => line.startsWith('定义位置：')), '超上限时应先丢定义位置');
  assert.ok(lines.includes('[展开 L1 · L2 · L3](command:hoverAi.openEditorPanel)'), '展开链接永不丢');
});

test('极简版：没有 L0 时定义位置补位，仍是 3 行', () => {
  const lines = renderHoverCompact(contentVm({ l0: null, subtitle: '函数 · src/rs_main_thread.cpp:268' }));

  assert.equal(lines.length, 3);
  assert.equal(lines[0], '`ConsumeFrozenSurfaceBuffers` · 函数');
  assert.equal(lines[1], '定义位置：src/rs_main_thread.cpp:268');
  assert.equal(lines[2], '[展开 L1 · L2 · L3](command:hoverAi.openEditorPanel)');
});

test('极简版：副标题不是 `path:line` 形态时不渲染定义位置，不留空标签', () => {
  const lines = renderHoverCompact(contentVm({ subtitle: '函数 · 未知位置' }));

  assert.equal(lines.length, 3, '标题 + L0 + 展开；位置解析失败时不补空位');
  assert.ok(!lines.some((line) => line.includes('定义位置')));
});

/* ------------------------------------------------------------------ */
/* 3. 缺字段：整行跳过，不占位                                          */
/* ------------------------------------------------------------------ */

test('极简版：没有 L0 时只有标题与展开两行，中间不留空白块', () => {
  // `symbolSubtitle` 在 `kindLabel === null` 时只给 `a.cpp:1`，没有种类标签——
  // 这正是「没有 L0、也没有可解析的种类」的真实组合。
  const lines = renderHoverCompact(contentVm({ l0: null, subtitle: 'src/a.cpp:1' }));

  // 位置解析成功 → 标题 + 定义位置 + 展开（3 行，恰好在上限内）。
  assert.equal(lines.length, 3);
  assert.equal(lines[0], '`ConsumeFrozenSurfaceBuffers` · 符号');
  assert.equal(lines[1], '定义位置：src/a.cpp:1');
  assert.equal(lines[2], '[展开 L1 · L2 · L3](command:hoverAi.openEditorPanel)');
  assert.ok(!lines.includes(''), '不得出现空字符串块');
});

test('极简版：没有 L0 且位置不可解析时只有标题与展开两行', () => {
  const lines = renderHoverCompact(contentVm({ l0: null, subtitle: '函数 · 未知位置' }));

  assert.equal(lines.length, 2);
  assert.equal(lines[0], '`ConsumeFrozenSurfaceBuffers` · 函数');
  assert.equal(lines[1], '[展开 L1 · L2 · L3](command:hoverAi.openEditorPanel)');
  assert.ok(!lines.includes(''), '不得出现空字符串块');
});

test('极简版：L0 是空白串时按缺失处理（normalize 的口径）', () => {
  const lines = renderHoverCompact(contentVm({ l0: '   ', subtitle: '函数' }));
  assert.ok(!lines.some((line) => line.trim() === ''));
  assert.equal(lines.length, 2);
});

test('极简版：副标题里没有种类标签时标题退成「符号」，不留半句', () => {
  // `kindLabel === null` 时 `symbolSubtitle` 只给 `a.cpp:1`，没有种类。
  const lines = renderHoverCompact(contentVm({ subtitle: 'src/a.cpp:1' }));

  assert.equal(lines[0], '`ConsumeFrozenSurfaceBuffers` · 符号');
  // 位置仍能被解析出来并占位（当 L0 缺失时）。
  const noL0 = renderHoverCompact(contentVm({ l0: null, subtitle: 'src/a.cpp:1' }));
  assert.ok(noL0.includes('定义位置：src/a.cpp:1'));
});

/* ------------------------------------------------------------------ */
/* 4. 命令白名单与降级                                                  */
/* ------------------------------------------------------------------ */

test('极简版：首选命令不在白名单时退到 openPanel', () => {
  const lines = renderHoverCompact(contentVm(), { allowedCommands: ['hoverAi.openPanel'] });
  assert.equal(lines[2], '[展开](command:hoverAi.openPanel)');
});

test('极简版：两个命令都不在白名单时退化为纯文本「展开」', () => {
  const lines = renderHoverCompact(contentVm(), { allowedCommands: ['hoverAi.explainDeeper'] });

  assert.equal(lines[2], '展开');
  assert.ok(!lines[2]?.includes(']('), '不得渲染成链接');
  assert.ok(!lines[2]?.includes('command:'), '不得泄露命令名');
});

test('极简版：白名单为空数组时同样退化为纯文本（空集合不是「不传」）', () => {
  const lines = renderHoverCompact(contentVm(), { allowedCommands: [] });
  assert.equal(lines[2], '展开');
});

test('极简版：不传 allowedCommands 时用 ALLOWED_COMMANDS，新命令默认可用', () => {
  assert.ok(ALLOWED_COMMANDS.includes('hoverAi.openEditorPanel'));
  assert.ok(ALLOWED_COMMANDS.includes('hoverAi.openPanel'));
  const lines = renderHoverCompact(contentVm());
  assert.ok(lines[2]?.includes('command:hoverAi.openEditorPanel'));
});

test('ALLOWED_COMMANDS：恰好 8 条，含 openEditorPanel（命令注册在另一条线，白名单先放行）', () => {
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
});

/* ------------------------------------------------------------------ */
/* 5. 非内容块：不改变既有行为                                          */
/* ------------------------------------------------------------------ */
test('极简版：符号块直接复用完整版渲染（本来就是三行恒定事实）', () => {
  const vm: HoverViewModel = {
    title: 'Reset',
    subtitle: '函数 · a.cpp:88',
    l0: null,
    l1: null,
    footnotes: [],
    links: [{ label: '定位到本行', command: 'file:///src/a.cpp#L88', args: [] }],
    truncated: false,
    kind: 'symbol',
  };
  assert.deepEqual(renderHoverCompact(vm), renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 }));
});

test('极简版：离线块直接复用完整版渲染（必须自包含，不能被砍到三行）', () => {
  const vm: HoverViewModel = {
    title: 'Reset',
    subtitle: '函数 · a.cpp:88',
    l0: 'AI 解释超时，可点击重试',
    l1: null,
    footnotes: [],
    links: [{ label: '重试', command: 'hoverAi.retryThis', args: [] }],
    truncated: false,
    kind: 'offline',
  };
  assert.deepEqual(renderHoverCompact(vm), renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 }));
});

/* ------------------------------------------------------------------ */
/* 6. 开关：hoverAi.hoverCompact=false 时等价于完整版                    */
/* ------------------------------------------------------------------ */

test('配置：hoverAi.hoverCompact 默认 true，关闭时归一化为 false、无 notice', () => {
  assert.equal(DEFAULT_HOVER_SETTINGS.hoverCompact, true);

  const off = normalizeHoverSettings({ hoverCompact: false });
  assert.equal(off.settings.hoverCompact, false);
  assert.deepEqual(off.notices, []);

  const on = normalizeHoverSettings({ hoverCompact: true });
  assert.equal(on.settings.hoverCompact, true);
  assert.deepEqual(on.notices, []);
});

test('配置：hoverAi.hoverCompact 非布尔值回退默认值并记一条 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ hoverCompact: 'false' });
  assert.equal(settings.hoverCompact, true, '字符串 "false" 不是布尔 false，必须回退默认值');
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.key, 'hoverCompact');
  assert.equal(notices[0]?.used, true);
});

test('开关=false 时 hover.ts 的渲染结果必须等于完整版（逐字节）', () => {
  // `hover.ts` 的开关分支是 `snapshot.hoverCompact ? renderHoverCompact(...) : renderHoverModel(...)`。
  // 这里在纯 Node 下复刻同一决策，钉住「关掉开关 = 回到今天的行为」这条契约：
  // 完整版输出不依赖极简版的任何代码，两者只在调用点上二选一。
  const vm = contentVm();
  const opt = { maxLines: 10, maxWidthPx: 500 };
  const snapshot = normalizeHoverSettings({ hoverCompact: false, hoverMaxLines: 10 }).settings;

  const rendered = snapshot.hoverCompact
    ? renderHoverCompact(vm, { allowedCommands: ALLOWED_COMMANDS })
    : renderHoverModel(vm, opt);

  assert.deepEqual(rendered, renderHoverModel(vm, opt));
  assert.ok(rendered.length > COMPACT_MAX_LINES, '完整版必须铺满（>3 块），否则这条用例没有区分力');
  assert.ok(rendered.some((block) => block.startsWith('**做什么**：')), '完整版含 L1 的 what');
  assert.ok(rendered.some((block) => block.startsWith('**为什么**：')), '完整版含 L1 的 why');
});

test('开关=true 时 hover.ts 的渲染结果等于极简版', () => {
  const vm = contentVm();
  const snapshot = normalizeHoverSettings({ hoverCompact: true }).settings;

  const rendered = snapshot.hoverCompact
    ? renderHoverCompact(vm, { allowedCommands: ALLOWED_COMMANDS })
    : renderHoverModel(vm, { maxLines: 10, maxWidthPx: 500 });

  assert.deepEqual(rendered, renderHoverCompact(vm, { allowedCommands: ALLOWED_COMMANDS }));
  assert.equal(rendered.length, COMPACT_MAX_LINES);
});

test('极简版：L0 带换行时压成单行，3 行上限仍然成立', () => {
  // 模型的 L0 偶尔写成两行。`sanitizeModelText` 不折叠换行（它只删 Markdown 标记），
  // 若原样拼进去，数组长度仍是 3、渲染出来却是 4 行——上限就被绕过了。
  const vm = contentVm({
    l0: '冻结期间把主线程上排队的帧取出，\n再立刻还回去。',
    subtitle: '函数 · src/rs_main_thread.cpp:268',
  });
  const lines = renderHoverCompact(vm);
  assert.equal(lines.length, COMPACT_MAX_LINES);
  assert.equal(lines[1], '冻结期间把主线程上排队的帧取出， 再立刻还回去。', '换行应压成一个空格');
  assert.ok(!lines[1]?.includes('\n'), 'L0 行不得含换行');
});

test('极简版：L0 多行 + 有定义位置时，先丢定义位置，总行数仍为 3', () => {
  const vm = contentVm({ l0: '第一句。\n第二句。', subtitle: '函数 · src/a.cpp:9' });
  const lines = renderHoverCompact(vm);
  assert.equal(lines.length, COMPACT_MAX_LINES);
  assert.ok(!lines.some((line) => line.startsWith('定义位置：')), '超限时应先丢定义位置');
  assert.ok(lines.every((line) => !line.includes('\n')), '任何一行都不得含换行');
});
