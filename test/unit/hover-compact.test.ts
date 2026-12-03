/**
 * 极简悬停卡片（`src/core/render.ts` 的 `renderHoverCompact`）的单元测试。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么单开一个文件
 * ─────────────────────────────────────────────────────────────────────────
 * `render.test.ts` 逐字节钉住了**完整版** `renderHoverModel` 的每一种形态。极简版是
 * 与它并列的第二个入口（不是同一个函数上的开关），契约完全不同：
 *
 * 1. **5 行硬上限（按显示行数，不按数组长度）**。`01` §5.2 的「形态 A（首次悬停）」把安全
 *    高度写成 ≤5 行；本卡把其中的「脚注」换成了 clangd 声明原文（用户要「clangd 的解释和
 *    卡片在一起」）。多出来的那一行专门留给「真定义链接」——用户抱怨「跳转定义非常不理想」，
 *    根因是旧卡片把「符号被引用的行」当定义、还只给一句「请按 F12」。
 * 2. **缺字段不占位**。没有 L0、没有签名、没有定义时整行消失，不渲染空行。
 * 3. **命令降级**。`hoverAi.openEditorPanel` / `hoverAi.showRelations` 不在白名单时，
 *    链接退化成纯文本，而不是渲染一条点了会报「命令未找到」的死链。
 * 4. **开关语义**。`hoverAi.hoverCompact=false` 时输出必须与完整版**逐字节相同**——
 *    这是「改造没有破坏老路径」的判据。
 *
 * 行数口径用 `render.ts` 的 `visualLines`（CJK 满宽、西文半宽，26 汉字宽 = 1 行）。早先按
 * 数组元素数判 4 行，而卡片里中文一句话 + 西文签名各自折行，真实数据上 100% 超出。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALLOWED_COMMANDS,
  COMPACT_MAX_LINES,
  LOW_CONFIDENCE_NOTE,
  renderHoverCompact,
  renderHoverModel,
  visualLines,
  type HoverViewModel,
} from '../../src/core/render.ts';
import { DEFAULT_HOVER_SETTINGS, normalizeHoverSettings } from '../../src/core/config.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 内容块：副标题用真实的 `符号种类 · 相对路径:行号` 形态（`symbolSubtitle` 的产物）。
 * 注意副标题里的位置是**引用行**，不是定义行——极简卡不再从它推「定义位置」。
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

/** 只含标题 + 一句话 + 底部一行的基准卡（无签名、无定义）。 */
const BASE_FOOTER = '[详细解释](command:hoverAi.openEditorPanel) · [相关调用](command:hoverAi.showRelations)';

/**
 * 整卡的显示行数：链接行也按**标签宽度**量。
 *
 * 悬停里链接只显示方括号里的文字，命令目标（编码了整条符号身份）不占视觉宽度；但标签
 * 本身有宽度——带真定义的长文件名会让 footer 折成 2 行。早先这里把含链接的行一律算
 * 1 行，量出来比用户看到的少一行，于是「正文 4 行 + footer 2 行 = 6 行」漏过了上限。
 */
function displayLines(lines: readonly string[]): number {
  const linkToLabel = /\[((?:\\[\\[\]]|[^\]])*)\]\([^)\n]*\)/g;
  return lines
    .map((line) => line.replace(linkToLabel, '$1'))
    .reduce((sum, line) => sum + visualLines(line), 0);
}

/* ------------------------------------------------------------------ */
/* 1. 正常形态                                                          */
/* ------------------------------------------------------------------ */

test('极简版：标题 → 一句话 → 底部一行（详细解释 / 相关调用）', () => {
  const lines = renderHoverCompact(contentVm());

  assert.equal(COMPACT_MAX_LINES, 5, '5 行是 §5.2 形态 A 的安全高度上限，不能改');
  assert.deepEqual(lines, [
    '`ConsumeFrozenSurfaceBuffers` · 函数',
    '冻结期间把主线程上排队的帧逐个取出再立刻还回去。',
    BASE_FOOTER,
  ]);
});

test('极简版：底部一行是唯一含链接的行，且正文每行都不折行', () => {
  const lines = renderHoverCompact(contentVm());
  const linkLines = lines.filter((line) => line.includes(']('));
  assert.equal(linkLines.length, 1, '极简卡最多一条链接行（底部那一行）');
  // 正文（非链接行）用显示宽度量：中文满宽、西文半宽。夹具的一句话是 23 个汉字，1 行。
  for (const line of lines.filter((candidate) => !candidate.includes('](')).slice(1)) {
    assert.equal(visualLines(line), 1, `该行超过 26 汉字宽：${line}`);
  }
  // 标题行只含符号名与种类，不重复文件名 / 行号。
  assert.ok(!lines[0]?.includes('rs_main_thread.cpp'), '标题行不得重复文件路径');
  assert.ok(!lines[0]?.includes(':268'), '标题行不得重复行号');
});

test('极简版：整卡显示行数 ≤ 5（含标题、一句话、签名、footer）', () => {
  const vm = contentVm({
    title: 'OverlapBinaryFilePacker',
    subtitle: '类 · src/a.cpp:1',
    signature: 'class OverlapBinaryFilePacker : public IResourceCompiler',
    definition: { path: 'src/a.cpp', line: 1, uri: 'file:///w/src/a.cpp' },
  });
  const lines = renderHoverCompact(vm);
  const rendered = displayLines(lines);
  assert.ok(rendered <= COMPACT_MAX_LINES, `整卡应 ≤ ${COMPACT_MAX_LINES} 行，实际 ${rendered}：\n${lines.join('\n')}`);
});

test('极简版：拼成 markdown 时块之间是空行（块间隔由调用方 join 提供）', () => {
  const blocks = renderHoverCompact(contentVm());
  const text = blocks.join('\n\n');
  assert.equal(text.split('\n\n').length, blocks.length, '每个元素恰好一个块');
});

/* ------------------------------------------------------------------ */
/* 2. clangd 签名：单行才进卡                                            */
/* ------------------------------------------------------------------ */

test('极简版：签名放得下时占第三行，整卡 ≤5 行', () => {
  const lines = renderHoverCompact(contentVm({ signature: 'void Reset()' }));

  // 按**显示行数**断言，不用 `lines.length`：数组最多 4–5 个元素，`<= 5` 恒真，
  // 校验不了「标题/正文折行后整卡超过 5 行」这个唯一要防的东西。
  assert.ok(displayLines(lines) <= COMPACT_MAX_LINES, `实际 ${displayLines(lines)} 行`);
  assert.equal(lines[2], '`void Reset()`');
  assert.equal(lines[3], BASE_FOOTER);
});

test('极简版：西文签名按半宽判定——47 字符的声明仍放得下（真实仓库 85% 曾被误丢）', () => {
  // `class AppendCompiler : public IResourceCompiler` 是真实仓库里的签名，47 个 ASCII 字符。
  // 旧口径按 26 汉字/行判定，会把它算成 2 行而整条丢弃；真实宽度只有约 24 汉字宽，1 行放得下。
  const signature = 'class AppendCompiler : public IResourceCompiler';
  const vm = contentVm({ l0: null, signature, definition: { path: 'include/a.h', line: 1, uri: 'file:///w/include/a.h' } });
  const lines = renderHoverCompact(vm);
  assert.ok(lines.some((line) => line.includes('AppendCompiler : public')), '西文长签名应进卡');
});

test('极简版：签名折成两行时整行丢弃——宁可少一行事实，也不撑破 5 行', () => {
  const longSignature = 'void ConsumeFrozenSurfaceBuffers(uint32_t& count, SurfaceBufferQueue& queue)';
  const lines = renderHoverCompact(contentVm({ signature: longSignature }));

  assert.ok(displayLines(lines) <= COMPACT_MAX_LINES, `实际 ${displayLines(lines)} 行`);
  assert.ok(!lines.some((line) => line.includes('ConsumeFrozenSurfaceBuffers(uint32_t')), '长签名不得进卡');
});

test('极简版：签名是空白串时按缺失处理', () => {
  assert.deepEqual(renderHoverCompact(contentVm({ signature: '   ' })), renderHoverCompact(contentVm()));
});

test('极简版：emoji 按双宽计——拿它不是西文半宽，长为半行的签名不能冒充一行', () => {
  // emoji 在编辑器里是双宽字形。按半宽量会把 30 个 emoji 算成 15 个字符宽而放进卡里，
  // 实际渲染却折成两行。这条钉住「不是 ASCII 的字符不默认半宽」这条口径。
  assert.equal(visualLines('😀'.repeat(26)), 1, '26 个 emoji = 26 宽 = 1 行');
  assert.equal(visualLines('😀'.repeat(27)), 2, '27 个 emoji = 27 宽 = 2 行');

  const signature = `void F(${'😀'.repeat(30)})`;
  const lines = renderHoverCompact(contentVm({ signature }));
  assert.ok(!lines.some((line) => line.includes('😀')), '折两行的签名必须整条丢弃，不能撑破 5 行');
});

test('极简版：一句话被夹到 1 行时不会切断 emoji 的代理对', () => {
  // `clipToSingleLine` 早先用 `slice`（UTF-16 code unit）截断：emoji 占两个 code unit，
  // 正好落在切口上就留下半个代理对，悬停里渲染成 `�`。用码点截断后不可能出现孤立代理项。
  const l0 = 'a' + '😀'.repeat(13) + '好'.repeat(40);
  const lines = renderHoverCompact(contentVm({ confidence: 'low', l0, signature: 'void Reset()' }));
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  assert.ok(!lines.some((line) => loneSurrogate.test(line)), `出现半个代理对：${JSON.stringify(lines)}`);
  const rendered = displayLines(lines);
  assert.ok(rendered <= COMPACT_MAX_LINES, `实际 ${rendered} 行`);
});

/* ------------------------------------------------------------------ */
/* 3. 真定义：只认 vm.definition，不从副标题猜                            */
/* ------------------------------------------------------------------ */

test('极简版：有真定义时底部一行以「定义：文件名:行」开头，链接指向实现处', () => {
  const lines = renderHoverCompact(
    contentVm({ definition: { path: 'src/rs_main_thread.cpp', line: 268, uri: 'file:///w/src/rs_main_thread.cpp' } }),
  );

  // 极简卡只写文件名：完整相对路径在 500px 悬停框里要折两三行，会重新变成「太冗杂」；
  // 完整路径仍在链接目标里，点过去落点由 URI 决定。
  assert.equal(
    lines.at(-1),
    '[定义：rs_main_thread.cpp:268](file:///w/src/rs_main_thread.cpp#L268) · ' + BASE_FOOTER,
  );
  assert.ok(!lines.some((line) => line.startsWith('定义位置：')), '不再使用不可点击的「定义位置」纯文本');
});

test('极简版：真定义带长文件名使 footer 折成 2 行时，仍然守住 5 行', () => {
  // footer 显示成「定义：i_resource_compiler.h:128 · 详细解释 · 相关调用」，41 个半宽单位，
  // 超过 26 会折成 2 行。早先 footer 固定按 1 行计，于是「正文 4 行 + footer 2 行」放出
  // 6 行的卡——真实仓库 78 个文件名里有 24 个会这样。
  const vm = contentVm({
    title: 'AppendCompiler',
    l0: '把配置文件里的字段读进内存，并按照声明的顺序逐个写入二进制文件。',
    signature: 'class AppendCompiler : public IResourceCompiler',
    definition: { path: 'include/i_resource_compiler.h', line: 128, uri: 'file:///w/include/i_resource_compiler.h' },
  });
  const lines = renderHoverCompact(vm);

  // 显示行数要把链接还原成方括号里的文字再量（命令目标不占视觉宽度）。
  const shown = lines.map((line) => line.replace(/\[((?:\\[\\[\]]|[^\]])*)\]\([^)\n]*\)/g, '$1'));
  const rendered = shown.reduce((sum, line) => sum + visualLines(line), 0);
  assert.ok(rendered <= COMPACT_MAX_LINES, `整卡应 ≤ ${COMPACT_MAX_LINES} 行，实际 ${rendered}：\n${lines.join('\n')}`);
  assert.ok(lines.some((line) => line.includes('定义：i_resource_compiler.h')), '真定义永不整行删除');
  assert.ok(lines.some((line) => line.includes('详细解释')), '「详细解释」入口保留');
  assert.ok(lines.some((line) => line.includes('相关调用')), '丢签名后正好放得下，「相关调用」不必让位');
  assert.ok(!lines.some((line) => line.includes('IResourceCompiler')), '让位的是签名——它在 clangd 自己的悬停里仍能看到');
});

test('极简版：定义路径里的方括号被转义，链接文字不会提前结束', () => {
  // Linux 上 `a].cpp` 是合法文件名。不转义时 `[定义：a].cpp:5](…)` 的链接文字在 `]` 处
  // 提前结束，整条链接渲染成畸形 markdown。
  const lines = renderHoverCompact(contentVm({
    definition: { path: 'src/a].cpp', line: 5, uri: 'file:///w/src/a%5D.cpp' },
  }));
  assert.ok(lines.at(-1)?.startsWith('[定义：a\\].cpp:5](file:///w/src/a%5D.cpp#L5)'), lines.at(-1));
});

test('极简版：副标题里的 path:line 不会被当成定义（那是引用行）', () => {
  const lines = renderHoverCompact(contentVm({ l0: null, subtitle: '函数 · src/a.cpp:9' }));

  assert.equal(lines.length, 2, '标题 + 底部一行；不得凭副标题补定义');
  assert.ok(!lines.some((line) => line.includes('定义：')), '不得凭副标题猜定义');
});

test('极简版：没有 L0 且没有定义时只有标题与底部一行', () => {
  const lines = renderHoverCompact(contentVm({ l0: null, subtitle: '函数 · 未知位置' }));

  assert.deepEqual(lines, ['`ConsumeFrozenSurfaceBuffers` · 函数', BASE_FOOTER]);
  assert.ok(!lines.includes(''), '不得出现空字符串块');
});

test('极简版：L0 是空白串时按缺失处理（normalize 的口径）', () => {
  const lines = renderHoverCompact(contentVm({ l0: '   ', subtitle: '函数' }));
  assert.equal(lines.length, 2);
  assert.ok(!lines.some((line) => line.trim() === ''));
});

test('极简版：副标题里没有种类标签时标题退成「符号」，不留半句', () => {
  const lines = renderHoverCompact(contentVm({ subtitle: 'src/a.cpp:1' }));
  assert.equal(lines[0], '`ConsumeFrozenSurfaceBuffers` · 符号');
});

/* ------------------------------------------------------------------ */
/* 4. 命令白名单与降级                                                  */
/* ------------------------------------------------------------------ */

test('极简版：同命令链接缺失时，参数退到 openPanel 那条的身份参数', () => {
  const vm = contentVm({
    links: [{ label: '讲解面板', command: 'hoverAi.openPanel', args: ['doc', 'ConsumeFrozenSurfaceBuffers'] }],
  });
  const lines = renderHoverCompact(vm);
  // 参数是 `JSON.stringify` 后整体 `encodeURIComponent`（`render.ts` 的 `encodeArgs`）。
  const expectedArgs = encodeURIComponent(JSON.stringify(['doc', 'ConsumeFrozenSurfaceBuffers']));
  assert.equal(
    lines.at(-1),
    `[详细解释](command:hoverAi.openEditorPanel?${expectedArgs}) · [相关调用](command:hoverAi.showRelations?${expectedArgs})`,
    '两个入口共用同一份符号身份，命令在点击时不再读光标',
  );
});

test('极简版：两个命令都不在白名单时退化为纯文本标签', () => {
  const lines = renderHoverCompact(contentVm(), { allowedCommands: ['hoverAi.explainDeeper'] });

  assert.equal(lines.at(-1), '详细解释 · 相关调用');
  assert.ok(!lines.at(-1)?.includes(']('), '不得渲染成链接');
  assert.ok(!lines.at(-1)?.includes('command:'), '不得泄露命令名');
});

test('极简版：白名单为空数组时同样退化为纯文本（空集合不是「不传」）', () => {
  const lines = renderHoverCompact(contentVm(), { allowedCommands: [] });
  assert.equal(lines.at(-1), '详细解释 · 相关调用');
});

test('极简版：不传 allowedCommands 时用 ALLOWED_COMMANDS，新命令默认可用', () => {
  assert.ok(ALLOWED_COMMANDS.includes('hoverAi.openEditorPanel'));
  assert.ok(ALLOWED_COMMANDS.includes('hoverAi.showRelations'));
  const lines = renderHoverCompact(contentVm());
  assert.ok(lines.at(-1)?.includes('command:hoverAi.openEditorPanel'));
  assert.ok(lines.at(-1)?.includes('command:hoverAi.showRelations'));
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

test('极简版：离线块直接复用完整版渲染（必须自包含，不能被裁到 5 行）', () => {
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
  // 这里在纯 Node 下复刻同一决策，钉住「关掉开关 = 回到今天的行为」这条契约。
  const vm = contentVm();
  const opt = { maxLines: 10, maxWidthPx: 500 };
  const snapshot = normalizeHoverSettings({ hoverCompact: false, hoverMaxLines: 10 }).settings;

  const rendered = snapshot.hoverCompact
    ? renderHoverCompact(vm, { allowedCommands: ALLOWED_COMMANDS })
    : renderHoverModel(vm, opt);

  assert.deepEqual(rendered, renderHoverModel(vm, opt));
  assert.ok(rendered.length > COMPACT_MAX_LINES, '完整版必须铺满（>4 块），否则这条用例没有区分力');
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
  assert.ok(displayLines(rendered) <= COMPACT_MAX_LINES, `实际 ${displayLines(rendered)} 行`);
});

/* ------------------------------------------------------------------ */
/* 8. 低置信度警告：换渲染形态不能让它消失                              */
/* ------------------------------------------------------------------ */

test('极简版：confidence="low" 时警告紧跟标题，且仍不超过 5 行', () => {
  // `hoverCompact` 时符号块让位（`hover.ts`），这条警告没有别的路径能到达读者。
  const lines = renderHoverCompact(contentVm({ confidence: 'low' }));

  assert.equal(lines[1], LOW_CONFIDENCE_NOTE, '警告必须在标题之后、一句话之前');
  const rendered = displayLines(lines);
  assert.ok(rendered <= COMPACT_MAX_LINES, `带警告时整卡仍须 ≤ ${COMPACT_MAX_LINES} 行，实际 ${rendered}`);
});

test('极简版：confidence="high" / 缺省时输出逐字相同（不凭空多一行）', () => {
  const plain = renderHoverCompact(contentVm());
  assert.deepEqual(renderHoverCompact(contentVm({ confidence: 'high' })), plain);
  assert.ok(!plain.includes(LOW_CONFIDENCE_NOTE));
});

test('极简版：警告占掉的行数从签名 / 一句话里让出来，而不是撑破上限', () => {
  // 警告（1 行）+ 标题 + 一句话 + 签名 + footer = 5 行，恰好放得下；
  // 若一句话折成两行，签名应先被丢，警告与一句话必须保留。
  const longL0 = '冻结期间把主线程上排队的帧逐个取出，压缩、拷贝、再交还给渲染管线，最后立刻还回去。';
  const lines = renderHoverCompact(contentVm({
    confidence: 'low',
    l0: longL0,
    signature: 'void Reset()',
    definition: { path: 'src/a.cpp', line: 9, uri: 'file:///w/src/a.cpp' },
  }));

  assert.equal(lines[1], LOW_CONFIDENCE_NOTE);
  assert.ok(!lines.some((line) => line.includes('`void Reset()`')), '放不下时先丢签名');
  const rendered = displayLines(lines);
  assert.ok(rendered <= COMPACT_MAX_LINES, `实际 ${rendered} 行`);
});

/* ------------------------------------------------------------------ */
/* 9. 换行与溢出兜底                                                    */
/* ------------------------------------------------------------------ */

test('极简版：L0 带换行时压成单行，5 行上限仍然成立', () => {
  // `sanitizeModelText` 只删 Markdown 标记、不折叠换行（`sanitizeField` 只 `trim()`）。
  // 若原样拼进去，数组长度不变、渲染出来却多一行——上限就被绕过。
  const vm = contentVm({
    l0: '冻结期间把主线程上排队的帧取出，\n再立刻还回去。',
    signature: 'void Reset()',
    definition: { path: 'src/a.cpp', line: 9, uri: 'file:///w/src/a.cpp' },
  });
  const lines = renderHoverCompact(vm);
  const rendered = displayLines(lines);
  assert.ok(rendered <= COMPACT_MAX_LINES, `整卡应 ≤ ${COMPACT_MAX_LINES} 行，实际 ${rendered}`);
  assert.equal(lines[1], '冻结期间把主线程上排队的帧取出， 再立刻还回去。', '换行应压成一个空格');
  assert.ok(lines.every((line) => !line.includes('\n')), '任何一行都不得含换行');
});

test('极简版：签名 + 真定义 + 两个入口同时存在时恰好 4 块，一个都不丢', () => {
  const lines = renderHoverCompact(contentVm({
    signature: 'void Reset()',
    definition: { path: 'src/a.cpp', line: 9, uri: 'file:///w/src/a.cpp' },
  }));
  assert.deepEqual(lines, [
    '`ConsumeFrozenSurfaceBuffers` · 函数',
    '冻结期间把主线程上排队的帧逐个取出再立刻还回去。',
    '`void Reset()`',
    '[定义：a.cpp:9](file:///w/src/a.cpp#L9) · ' + BASE_FOOTER,
  ]);
});
