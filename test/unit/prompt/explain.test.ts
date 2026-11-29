/**
 * `explain.ts` 的单元测试。
 *
 * 核心命题只有一条：**拼出来的 prompt 与设计文档逐字一致，且缺省处理真的按
 * `01` §2.6 的三条纪律执行**。三条纪律里最容易被写错的是 `null` vs `[]`：
 * 两者都填「未找到」的实现看起来能跑、测试也能过（如果只测空集合），但会把
 * "没查成"说成"查过没有"——那是往 prompt 里写假事实。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

import {
  buildExplainPrompt,
  TEMPLATES,
} from '../../../src/core/prompt/explain.ts';
import { P0_PREFIX_TEXT, PROJECT_BRIEF_TEXT } from '../../../src/core/prompt/project-profile.ts';
import { countChineseChars } from '../../../src/core/llm/tokens.ts';
import type { SymbolContext } from '../../../src/core/types.ts';

/**
 * 定位仓库根。同 `glossary.test.ts` 的理由：不用 `import.meta.dirname`
 * （tsconfig 按 CJS 检查会报 TS1470），改用 `process.cwd()` 向上找标志文件。
 */
function repoRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, 'docs', 'design', '01-content-layers.md'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`向上找到文件系统根仍未见 docs/design/01-content-layers.md（起点 ${process.cwd()}）`);
    dir = parent;
  }
}

/** 设计文档全文。缓存一份：同一次运行里定位与比对看到的是同一份快照。 */
let docCache: string | undefined;
function docText(): string {
  docCache ??= readFileSync(join(repoRoot(), 'docs', 'design', '01-content-layers.md'), 'utf8');
  return docCache;
}

/**
 * 从设计文档里切出一段（按行号区间，1-based，两端含），用于逐字比对。
 *
 * 行号版仍保留：`docBlock` 定位到块的边界后，最终仍由它按行号切出块内文本；
 * 也让需要临时排查的人能直接按行号取一段。新增断言**不要**再硬编码行号。
 */
function docLines(from: number, to: number, source: string = docText()): string {
  return source.split('\n').slice(from - 1, to).join('\n');
}

/** 一个围栏块在文档里的位置：行号 1-based，含两道围栏行本身。 */
interface FenceBlock {
  readonly openLine: number;
  readonly closeLine: number;
  readonly lang: string;
  readonly firstLine: string;
}

/**
 * 扫出文档里所有已闭合的 ``` 围栏块。
 *
 * 围栏判定锚死在行首/行尾：P0 正文里有一行「1. 只输出一个 JSON 对象……不用 ```
 * 代码围栏包裹。」，反引号不在行首，按 `/^```\s*$/` 判结束就不会误把正文当围栏。
 * 反过来若正文里出现独占一行的 ```，本扫法会误判——当前文档没有这种写法，将来
 * 若加，必须先改这里。尾部未闭合的块直接丢弃（文档本身有语法错，会由下面
 * 「找不到块」的报错连带暴露）。
 */
function fenceBlocks(source: string): FenceBlock[] {
  const lines = source.split('\n');
  const blocks: FenceBlock[] = [];
  let open: { readonly index: number; readonly lang: string } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (open === null) {
      if (/^```/.test(line)) open = { index, lang: line.slice(3).trim() };
      continue;
    }
    if (/^```\s*$/.test(line)) {
      blocks.push({
        openLine: open.index + 1,
        closeLine: index + 1,
        lang: open.lang,
        firstLine: lines[open.index + 1] ?? '',
      });
      open = null;
    }
  }
  return blocks;
}

/**
 * 按「块首行内容」在文档里定位一个 ``` 围栏块，返回块内文本（不含围栏行）。
 *
 * 为什么不用行号：文档每增删一段，硬编码行号就整体位移。位移后断言失败，报的却是
 * 「模板与文档不再逐字一致」——内容一个字都没改，诊断信息完全误导人（2026-11-27
 * 文档新增一段「质量口径」后，四条断言同时变红，查证成本全花在排除"内容被改坏"上）。
 * 首行是块的自然标识：它不随前后文增删而变，只在该块自身被改时才失效。
 *
 * 找不到、或同一首行命中多个块时**抛错**，不返回空串：
 * - 返回空串 + `assert.equal(常量, '')` 是一个永远失败的假红，报错还会把矛头指向常量；
 * - 若调用方顺势改成 `includes` 判断，又会变成永远通过的假绿（改了内容也不报）。
 * 两种都比「直接说明没找到块」差，所以这里硬失败，并把候选块的首行与行号全列出来。
 *
 * `source` 只为让测试注入合成文档而留，生产调用一律省略。
 */
function docBlock(firstLine: string, source: string = docText()): string {
  const blocks = fenceBlocks(source);
  const found = blocks.filter((block) => block.firstLine === firstLine);
  const [only, ...rest] = found;

  if (only === undefined) {
    const listing =
      blocks.length === 0
        ? '  （文档里一个 ``` 围栏块也没有）'
        : blocks
            .map((block) => `  L${block.openLine}-${block.closeLine} [${block.lang || '无语言'}] ${block.firstLine}`)
            .join('\n');
    throw new Error(
      `docBlock: 文档里没有首行为 ${JSON.stringify(firstLine)} 的 \`\`\` 围栏块。\n` +
        `文档中现有的块：\n${listing}`,
    );
  }

  if (rest.length > 0) {
    const locations = found.map((block) => `  L${block.openLine}-${block.closeLine}`).join('\n');
    throw new Error(
      `docBlock: 首行 ${JSON.stringify(firstLine)} 命中 ${found.length} 个块，锚点有歧义：\n${locations}\n` +
        '请改用能唯一确定目标块的首行，或调整文档使这些块的首行不再重复。',
    );
  }

  return docLines(only.openLine + 1, only.closeLine - 1, source);
}

/**
 * 四个块的锚点：块首行原文。
 *
 * 故意写死、不从 `P0_PREFIX_TEXT` / `TEMPLATES` 里取：锚点一旦跟着被测常量走，
 * 「常量首行被改」时锚点会跟着漂到另一处文本，比对就成了自己对自己。写死之后，
 * 常量首行被改会自动变成「内容不一致」并给出真实 diff；文档首行被改则会报
 * 「没找到块」并列出候选，两种失败都指向真正的改动点。
 */
const P0_FIRST_LINE = '你是 OpenHarmony 图形栈（graphic_2d / Rosen 渲染框架）的代码讲解员。';
const PROJECT_BRIEF_FIRST_LINE = '【项目背景（稳定事实，不必质疑）】';
const L0_FIRST_LINE = '【任务】用一句话说清「{{symbol_name}}」是什么。读者完全不认识它。';
const L1_FIRST_LINE = '【任务】解释「{{symbol_name}}」在当前项目流程中扮演的角色。';

/** md5 十六进制摘要。集中一处，四个逐字断言与负向验证共用同一算法。 */
function md5Hex(text: string): string {
  return createHash('md5').update(text, 'utf8').digest('hex');
}

/**
 * 把文档里首行为 `firstLine` 的块内容过一遍 `mutate`，返回**改后的整篇文档文本**。
 *
 * 只用于负向验证：在内存里的字符串副本上制造差异，**不碰文件**。若把文档写坏再改回来，
 * 中途任何一步失败（测试崩溃、进程被杀）都会把工作树留在损坏状态，而且「改回来」
 * 这一步本身无法被自动校验；副本方案没有这个风险。
 */
function mutateDocBlock(
  source: string,
  firstLine: string,
  mutate: (blockContent: string) => string,
): string {
  const lines = source.split('\n');
  const found = fenceBlocks(source).filter((block) => block.firstLine === firstLine);
  const [block] = found;
  if (found.length !== 1 || block === undefined) {
    throw new Error(
      `mutateDocBlock: 首行 ${JSON.stringify(firstLine)} 应唯一命中一个块，实际命中 ${found.length} 个。\n` +
        '这是测试自身的配置错误（锚点写错或文档有了重复块），不是被测代码的缺陷。',
    );
  }
  const content = lines.slice(block.openLine, block.closeLine - 1);
  // 切片索引（0-based）：开围栏在第 `openLine` 行 → 内容从索引 `openLine` 起；
  // 闭围栏在第 `closeLine` 行 → 内容到索引 `closeLine - 2` 止。
  return [
    ...lines.slice(0, block.openLine),
    ...mutate(content.join('\n')).split('\n'),
    ...lines.slice(block.closeLine - 1),
  ].join('\n');
}

/**
 * 构造一个"真实感"的 SymbolContext。
 *
 * 名字与文件走 05 §0.3 实测过的真实符号 `ConsumeFrozenSurfaceBuffers`
 * （`rs_main_thread.cpp:268`），这样拼出来的 prompt 读起来就是生产输入的样子；
 * 各字段的可选性由每个测试按需覆盖。
 */
function makeCtx(overrides: Partial<SymbolContext> = {}): SymbolContext {
  return {
    name: 'ConsumeFrozenSurfaceBuffers',
    kind: 'method',
    signature: 'void RSMainThread::ConsumeFrozenSurfaceBuffers()',
    relPath: 'rosen/modules/render_service/core/pipeline/rs_main_thread.cpp',
    moduleRole: 'render_service 服务端实现',
    enclosingContext: 'RSMainThread',
    codeBody: [
      'for (auto& surface : uiNodes_) {',
      '    while (surface->GetAvailableBufferCount() > 0) {',
      '        surface->RequestNextBuffer();',
      '    }',
      '}',
      'frozenSurfaceBufferCount_ = 0;',
    ].join('\n'),
    relatedConstants: [],
    callers: [],
    callees: null,
    siblingSymbols: [],
    fileHeaderComment: null,
    referencedTypes: null,
    declFile: null,
    alternatives: [],
    confidence: 'high',
    degraded: null,
    ...overrides,
  };
}

// -------------------------------------------------------- system 段逐字校验

test('system: P0 与设计文档 §2.0 逐字一致（md5 比对）', () => {
  const expected = docBlock(P0_FIRST_LINE);
  assert.equal(
    createHash('md5').update(P0_PREFIX_TEXT, 'utf8').digest('hex'),
    createHash('md5').update(expected, 'utf8').digest('hex'),
    'P0 前缀与 01 §2.0 不再逐字一致',
  );
});

test('system: 项目简报与设计文档 §2.0 逐字一致（md5 比对）', () => {
  const expected = docBlock(PROJECT_BRIEF_FIRST_LINE);
  assert.equal(
    createHash('md5').update(PROJECT_BRIEF_TEXT, 'utf8').digest('hex'),
    createHash('md5').update(expected, 'utf8').digest('hex'),
    '项目简报与 01 §2.0 不再逐字一致',
  );
});

test('system: 含 P0 的输出纪律特征串', () => {
  const { system } = buildExplainPrompt('L0', makeCtx(), '（本次无）');
  assert.ok(
    system.includes('【输出纪律（违反任意一条，输出即判为失败）】'),
    `system 缺 P0 特征串：\n${system}`,
  );
});

test('system: P0 在项目简报之前（顺序）', () => {
  // 顺序错了前缀缓存也会命中（内容一样只是位置不同），但 P0 的"纪律优先于背景"
  // 这层语义就没了。两边都断言位置，防的是"拼反了"。
  const { system } = buildExplainPrompt('L1', makeCtx(), '（本次无）', 'openharmony');
  const p0At = system.indexOf('【输出纪律（违反任意一条，输出即判为失败）】');
  const briefAt = system.indexOf('【项目背景（稳定事实，不必质疑）】');
  assert.ok(p0At >= 0, 'system 缺 P0');
  assert.ok(briefAt >= 0, 'system 缺项目简报');
  assert.ok(p0At < briefAt, `P0 必须排在项目简报之前：P0@${p0At}，简报@${briefAt}`);
});

test('system: 两段之间恰好一个空行', () => {
  // 多一个空行会让每次请求多 1 个字符；前后缀缓存吃的是逐字前缀，稳定性比美观重要。
  const { system } = buildExplainPrompt('L0', makeCtx(), '（本次无）', 'openharmony');
  assert.equal(system, `${P0_PREFIX_TEXT}\n\n${PROJECT_BRIEF_TEXT}`);
});

test('system: 默认按通用项目解释，不附 OpenHarmony 项目假设', () => {
  const { system } = buildExplainPrompt('L0', makeCtx(), '');
  assert.match(system, /根据提供的源代码/);
  assert.doesNotMatch(system, /OpenHarmony|Rosen|GN 构建/);
});

test('system: 项目简报里没有残留的 {{}} 占位符', () => {
  const { system } = buildExplainPrompt('L0', makeCtx(), '（本次无）');
  assert.ok(!system.includes('{{'), `system 不该有未替换的占位符：\n${system}`);
});

// -------------------------------------------------------- user 段模板逐字校验

/**
 * 把渲染结果还原成模板：把每个实际值换回它的占位符。
 *
 * 用 `split/join` 而不是 `String.replace`：`replace` 只替换第一个匹配，而
 * `{{symbol_name}}` 在 L0 模板里出现两次，漏一次就会得到假失败。
 * 替换顺序是先长后短：签名里同时含符号名与类名，先替换签名才不会把它们提前吃掉。
 */
function restore(text: string, pairs: readonly (readonly [string, string])[]): string {
  let out = text;
  // 按值的长度降序：先换长的。否则 `RSMainThread` 会先把
  // `RSMainThread::Instance` 咬掉一半，剩下的 `{{enclosing_context}}::Instance`
  // 就再也匹配不上了——这是还原式断言最容易踩的坑。
  const ordered = [...pairs].sort((a, b) => b[0].length - a[0].length);
  for (const [value, placeholder] of ordered) {
    if (value === '') continue;
    out = out.split(value).join(placeholder);
  }
  return out;
}

test('user: L0 模板去掉占位符后与文档 §2.1 一致（逐行比对）', () => {
  const ctx = makeCtx({
    // 给一个非 null 的 degraded，让「数据完整性」段保留——这样还原后能整段对回模板。
    degraded: { index: 'missing', notes: ['部分信息因超时未取到'] },
  });
  const { user } = buildExplainPrompt('L0', ctx, 'surface: 一句话。');
  const restored = restore(user, [
    [ctx.signature ?? '', '{{signature}}'],
    [ctx.codeBody ?? '', '{{code_body}}'],
    [ctx.name, '{{symbol_name}}'],
    [ctx.kind, '{{symbol_kind}}'],
    [ctx.relPath, '{{file_path}}'],
    [ctx.moduleRole ?? '', '{{module_role}}'],
    ['surface: 一句话。', '{{glossary_block}}'],
    ['部分信息因超时未取到', '{{completeness_note}}'],
  ]);

  assert.equal(restored, TEMPLATES.L0, 'L0 渲染结果无法还原成文档模板，模板可能被改过');
  assert.equal(TEMPLATES.L0, docBlock(L0_FIRST_LINE), 'L0 模板与 01 §2.1 不再逐字一致');
});

test('user: L1 模板去掉占位符后与文档 §2.2 一致（逐行比对）', () => {
  const ctx = makeCtx({
    relatedConstants: [{ name: 'kMaxBufferCount', value: '3', defLine: 42 }],
    callers: [{ name: 'RSMainThread::Instance', relPath: null, line: 100 }],
    degraded: { index: 'missing', notes: ['部分信息因超时未取到'] },
  });
  const { user } = buildExplainPrompt('L1', ctx, '（本次无）');
  const restored = restore(user, [
    // 签名先换：它里面同时含 `RSMainThread`（enclosing_context）与符号名。
    [ctx.signature ?? '', '{{signature}}'],
    [ctx.codeBody ?? '', '{{code_body}}'],
    [ctx.name, '{{symbol_name}}'],
    [ctx.kind, '{{symbol_kind}}'],
    [ctx.relPath, '{{file_path}}'],
    [ctx.moduleRole ?? '', '{{module_role}}'],
    [ctx.enclosingContext, '{{enclosing_context}}'],
    ['kMaxBufferCount = 3', '{{related_constants}}'],
    ['RSMainThread::Instance', '{{callers}}'],
    ['（本次无）', '{{glossary_block}}'],
    ['部分信息因超时未取到', '{{completeness_note}}'],
  ]);

  assert.equal(restored, TEMPLATES.L1, 'L1 渲染结果无法还原成文档模板，模板可能被改过');
  assert.equal(TEMPLATES.L1, docBlock(L1_FIRST_LINE), 'L1 模板与 01 §2.2 不再逐字一致');
});

// -------------------------------------------------------- 负向验证：严格比对真的会失败

/**
 * 这几条守的是**测试本身不是假绿**：上一节把「按行号取」换成了「按锚点取」，
 * 若新定位法实际上放宽了比对（比如悄悄截短、或对空内容默默放行），断言仍然常绿，
 * 但那已经不是逐字在比了。这里在内存副本上真改一个字，证明比对确实会报错。
 * 全程不写文件，文档保持原样。
 */

test('user: L0 模板比对能真正发现差异（负向验证）', () => {
  // 取文档里的 L0 块，在正文里改**一个字符**。若比对是 `includes` 或近似匹配，
  // 这条会假通过；只有逐字比对才会让两者不同。
  //
  // 注入点从**文档块自己**取，不钉死某句文案、也不从模板取：前者让本测试随文档措辞
  // 变化而红（本测试不管文档怎么写，只管比对机制是否真的在比），后者在「模板已与
  // 文档不一致」时会连带失败，把两件事搅在一起。
  //
  // 必须**避开首行**：首行是 `docBlock` 的锚点，改它会让块定位不到，本测试就变成了
  // 「锚点找不到」的重复，而不是在验证比对。所以只在首行之后的正文里取第一个汉字，
  // 一对一换成另一个汉字（长度不变，差异只落在这一处）。
  const original = docBlock(L0_FIRST_LINE);
  const anchorEnd = L0_FIRST_LINE.length;
  const changed = mutateDocBlock(docText(), L0_FIRST_LINE, (block) => {
    const rest = block.slice(anchorEnd);
    const offset = rest.search(/[一-鿿]/);
    assert.ok(offset >= 0, 'L0 块首行之后应至少有一个汉字，否则无法做单字符负向验证');
    const index = anchorEnd + offset;
    const needle = block[index] ?? '';
    const replacement = needle === '共' ? '总' : '共';
    const next = `${block.slice(0, index)}${replacement}${block.slice(index + 1)}`;
    // 必须是精确的一对一替换：改完长度不变、只差这一个位置。
    assert.equal(next.length, block.length, '替换改变了长度，负向验证不成立（不是单字符差异）');
    assert.notEqual(next, block, '替换没有生效');
    assert.equal(next.slice(0, anchorEnd), block.slice(0, anchorEnd), '首行锚点被改到了，定位会失效');
    return next;
  });
  const mutatedBlock = docBlock(L0_FIRST_LINE, changed);

  assert.notEqual(mutatedBlock, original, '改了一个字后块内容应不同');
  assert.equal(
    mutatedBlock.length,
    original.length,
    '单字符替换不该改变长度——长度变了说明替换不是一对一，负向验证不成立',
  );
  assert.notEqual(md5Hex(mutatedBlock), md5Hex(original), '逐字比对（md5）没发现一个字符的差异——比对逻辑被放宽了');
  // 证明**只在这一处**不同：两串除该位置外完全相同。这样「不相等」不可能来自
  // 长度、换行、尾部空白之类的顺带差异，只能是比对看见了那一个字符。
  let firstDiff = 0;
  while (firstDiff < original.length && original[firstDiff] === mutatedBlock[firstDiff]) firstDiff += 1;
  assert.equal(
    original.slice(firstDiff + 1),
    mutatedBlock.slice(firstDiff + 1),
    '改动的第一个差异点之后仍有差异——负向验证的前提（只改一个字）被破坏',
  );
  // 判据判别力：确认这不是「顺带的差异」而是真正的一处内容差异——
  // 两串长度相同、仅一个位置不同。`includes` 或按行数/长度比对的弱实现都看不见
  // 这种差异（长度一样、行数一样），只有逐字比对才看得见。
  // 关键一条：用**正式断言本身**（`assert.equal(TEMPLATES.L0, docBlock(...))`）去比
  // 改后的块，必须抛错。只断言 `!==` 还不够——若有人把正式断言降级成
  // `assert.ok(a.includes(b))`，`!==` 仍然成立而正式断言已经悄悄放行。
  // 这里用的就是正式断言的左右两侧，证明「改动一个字符后它会红」。
  assert.throws(
    () => assert.equal(TEMPLATES.L0, mutatedBlock, 'L0 改了字却没报错'),
    /L0 改了字却没报错/,
    '把块改一个字后，正式断言的 assert.equal 没抛错——逐字比对已失效',
  );
  // 反向确认「同一条断言在未改动时是绿的」，且不依赖文档此刻是否正确：
  // 用同一个 `mutateDocBlock` 管线做一次**恒等替换**（改成自己），再比。
  // 若直接拿 `TEMPLATES.L0` 与重读的文档比，本测试就变成了正式断言的副本，
  // 文档一改它也红，「比对机制是否有效」和「文档是否正确」搅在一起。
  const identity = docBlock(L0_FIRST_LINE, mutateDocBlock(docText(), L0_FIRST_LINE, (block) => block));
  assert.equal(identity, original, '恒等替换后内容竟然变了，说明 mutateDocBlock 本身会改坏文本');
});

test('docBlock: 锚点找不到时抛错并列出候选块（不静默返回空串）', () => {
  // 返回空串 + `assert.equal(常量, '')` 会变成永远失败的假红（且报错指向常量）；
  // 若调用方改成 `includes('')` 又永远是 true（假绿）。所以必须硬失败。
  assert.throws(
    () => docBlock('这一行在文档里根本不存在（负向验证用）'),
    (error: unknown) => {
      assert.ok(error instanceof Error, '应抛 Error');
      // 报错里要说明找的是哪个首行，并列出文档里现有的块，便于直接定位。
      assert.ok(error.message.includes('这一行在文档里根本不存在'), `报错缺被找的首行：${error.message}`);
      assert.ok(error.message.includes(P0_FIRST_LINE), `报错没列出现有块的首行（P0 那条应出现）：${error.message}`);
      assert.match(error.message, /L\d+-\d+/, `报错没列出候选块行号：${error.message}`);
      return true;
    },
  );
});

test('docBlock: 同一首行命中多个块时报歧义（不随便挑一个）', () => {
  // 把 L0 整块（含围栏行）再拼一份到文档末尾，制造两个首行相同的块。
  // 若定位法「取第一个匹配」就会静默挑错块——文档里真出现重复块时，比对目标
  // 可能悄悄变成另一块，而测试照样绿。
  const blockBody = docBlock(L0_FIRST_LINE);
  const duplicated = `${docText()}\n\n\`\`\`text\n${blockBody}\n\`\`\`\n`;

  assert.throws(
    () => docBlock(L0_FIRST_LINE, duplicated),
    (error: unknown) => {
      assert.ok(error instanceof Error, '应抛 Error');
      assert.ok(error.message.includes('2 个块'), `报错应说明命中数量：${error.message}`);
      // 两处行号都要列出来，否则不知道重复在哪。
      const locations = [...error.message.matchAll(/L(\d+)-\d+/g)].map((match) => Number(match[1]));
      assert.equal(locations.length, 2, `应列出两个块的行号：${error.message}`);
      assert.ok((locations[0] ?? 0) < (locations[1] ?? 0), `行号应升序：${error.message}`);
      return true;
    },
  );
});

test('docBlock: 块前增删段落不影响定位（行号位移免疫）', () => {
  // 这条直接证明本次改法的目的：文档在前面加/删段落导致整块下移时，定位结果不变。
  // 旧实现（硬编码行号）在这种情况下会切到相邻文本并报「内容不一致」，
  // 让人误以为内容被改坏——2026-11-27 文档加「质量口径」段后四条断言同时变红即是此症。
  const original = docBlock(L0_FIRST_LINE);

  // 在前面插入若干行：块整体下移，但块边界应重新算对。
  const shiftedDown = `${'新插入的无关段落。\n'.repeat(7)}\n${docText()}`;
  assert.equal(docBlock(L0_FIRST_LINE, shiftedDown), original, '块前插入 7 行后定位结果变了——定位仍在依赖行号');

  // 删除 L0 块之前的所有内容：块仍然可定位。前缀按 L0 块自身的开围栏裁，
  // 不假设它与别的块谁先谁后（文档顺序调整不该让这条测试变红）。
  const l0Block = fenceBlocks(docText()).find((block) => block.firstLine === L0_FIRST_LINE);
  assert.ok(l0Block !== undefined, '文档里应有一个首行为 L0_FIRST_LINE 的块，否则先修正式断言');
  const tailFromL0 = docText()
    .split('\n')
    .slice(l0Block.openLine - 1)
    .join('\n');
  assert.equal(docBlock(L0_FIRST_LINE, tailFromL0), original, '裁掉块之前的前缀后定位结果变了——定位仍在依赖行号');
});

test('user: L0 的【硬性要求】段存在且输出骨架逐字存在', () => {
  const { user } = buildExplainPrompt('L0', makeCtx(), '（本次无）');
  assert.ok(user.includes('\n【硬性要求】\n'), '缺【硬性要求】段');
  assert.ok(user.includes('- 总共不超过 40 个汉字（含标点）。'), '硬性要求第一条被改');
  // 输出骨架必须逐字：它决定模型返回的 JSON 形状，改一个字符都可能让解析失败。
  assert.ok(
    user.includes('{"text": "一句话", "terms": ["用到的术语表 id"]}'),
    `缺 L0 输出骨架：\n${user}`,
  );
});

test('user: L1 的输出骨架逐字存在', () => {
  const { user } = buildExplainPrompt('L1', makeCtx(), '（本次无）');
  assert.ok(
    user.includes('{"what": "它做的那件事", "why": "不做会怎样", "terms": ["用到的术语表 id"]}'),
    `缺 L1 输出骨架：\n${user}`,
  );
});

test('user: 占位符全部被替换，没有残留 {{}}', () => {
  // L0 的 `{{能观察到的事实}}` 不是变量而是给模型的填空示范，按设计保持原样，
  // 所以只排除它一个。
  const ctx = makeCtx();
  const { user } = buildExplainPrompt('L1', ctx, '（本次无）');
  assert.ok(!user.includes('{{'), `L1 不该有残留占位符：\n${user}`);

  const l0 = buildExplainPrompt('L0', ctx, '（本次无）').user;
  const leftovers = [...l0.matchAll(/\{\{[^}]+\}\}/g)].map((match) => match[0]);
  assert.deepEqual(leftovers, ['{{能观察到的事实}}'], `L0 残留占位符不对：${leftovers.join(', ')}`);
});

// -------------------------------------------------------- degraded 处理

test('degraded === null 时 user 不含【数据完整性（整段连标题删除）', () => {
  const { user } = buildExplainPrompt('L0', makeCtx({ degraded: null }), '（本次无）');
  assert.ok(!user.includes('【数据完整性'), `degraded=null 必须整段删除：\n${user}`);
  // 连占位符行也不该留下——留一个空标题会诱导模型编造不完整性（01 §2.6 末段）。
  assert.ok(!user.includes('{{completeness_note}}'), user);
});

test('degraded 非 null 时 user 含【数据完整性且 notes 逐行出现', () => {
  const notes = [
    '当前符号不在索引中，以下内容由就地解析得出，可能不含跨文件信息',
    '函数体已截断（省略 120 行，共 183 行）',
  ];
  const { user } = buildExplainPrompt(
    'L0',
    makeCtx({ degraded: { index: 'missing', callers: 'deferred', notes } }),
    '（本次无）',
  );
  assert.ok(user.includes('【数据完整性（必须是事实，不是推测）】'), `缺数据完整性标题：\n${user}`);
  for (const note of notes) {
    assert.ok(user.includes(note), `notes 缺一行：${note}\n\n完整 user：\n${user}`);
  }
  // 两行必须各占一行（不是被逗号拼成一句），否则模型读不出是两条独立事实。
  assert.ok(user.includes(notes.join('\n')), `notes 应逐行拼接：\n${user}`);
});

test('degraded 非 null 但 notes 为空时同样整段删除', () => {
  // 空标题比没有标题更糟：模型会去补一个"数据可能不完整"。
  const { user } = buildExplainPrompt(
    'L1',
    makeCtx({ degraded: { index: 'ok', notes: [] } }),
    '（本次无）',
  );
  assert.ok(!user.includes('【数据完整性'), user);
});

// -------------------------------------------------------- callers null vs []

test('callers === null 时 user 不含「谁调用它」（整行连标签删除）', () => {
  const { user } = buildExplainPrompt('L1', makeCtx({ callers: null }), '（本次无）');
  assert.ok(!user.includes('谁调用它'), `callers=null 必须删整行：\n${user}`);
  assert.ok(!user.includes('（未找到）'), `callers=null 不该出现「（未找到）」：\n${user}`);
});

test('callers === [] 时 user 含「谁调用它」且填「（未找到）」', () => {
  // 与上一条只差 null / []，输出必须不同。这正是 01 §2.6 纪律 2：
  // null 是"不知道"，[] 是"查过确实没有"，后者要如实告诉模型。
  const { user } = buildExplainPrompt('L1', makeCtx({ callers: [] }), '（本次无）');
  assert.ok(user.includes('谁调用它'), `callers=[] 应保留标签：\n${user}`);
  assert.ok(
    user.includes('谁调用它（只有名字，没有代码）：（未找到）'),
    `callers=[] 应填「（未找到）」在同一行：\n${user}`,
  );
});

test('callers 非空时拼名字列表', () => {
  const { user } = buildExplainPrompt(
    'L1',
    makeCtx({
      callers: [
        { name: 'RSMainThread::MainLoop', relPath: null, line: 10 },
        { name: 'RSMainThread::Instance', relPath: null, line: 20 },
      ],
    }),
    '（本次无）',
  );
  assert.ok(user.includes('RSMainThread::MainLoop、RSMainThread::Instance'), user);
});

test('L0 模板没有 callers 段（调用方只在 L1 出现）', () => {
  const { user } = buildExplainPrompt('L0', makeCtx({ callers: [] }), '（本次无）');
  assert.ok(!user.includes('谁调用它'), `L0 不该有调用方段：\n${user}`);
});

// -------------------------------------------------------- 其余缺省值

test('signature === null 时填「（无签名）」', () => {
  const { user } = buildExplainPrompt('L0', makeCtx({ signature: null }), '（本次无）');
  assert.ok(user.includes('签名：（无签名）'), user);
});

test('moduleRole === null 时填「所属模块未知」', () => {
  const { user } = buildExplainPrompt('L0', makeCtx({ moduleRole: null }), '（本次无）');
  assert.ok(user.includes('所在模块的角色：所属模块未知'), user);
});

test('enclosingContext 为空串时填「全局」', () => {
  const { user } = buildExplainPrompt('L1', makeCtx({ enclosingContext: '' }), '（本次无）');
  assert.ok(user.includes('所属类/命名空间：全局'), user);
});

test('codeBody === null 时 user 不含「代码：」标签（整段连标签删除）', () => {
  const { user } = buildExplainPrompt('L0', makeCtx({ codeBody: null }), '（本次无）');
  assert.ok(!user.includes('代码：'), `codeBody=null 必须连「代码：」一起删：\n${user}`);
  // 删完要保证材料段仍然连贯：术语参考段还在。
  assert.ok(user.includes('【术语参考（这些词你可以直接用，用户会看到对应解释）】'), user);
});

test('relatedConstants === [] 时填「（无）」', () => {
  const { user } = buildExplainPrompt('L1', makeCtx({ relatedConstants: [] }), '（本次无）');
  assert.ok(user.includes('直接相关的常量/宏：\n（无）'), user);
});

test('relatedConstants 非空时拼「名字 = 值」', () => {
  const { user } = buildExplainPrompt(
    'L1',
    makeCtx({
      relatedConstants: [
        { name: 'kMaxCount', value: '3', defLine: 1 },
        { name: 'kFrozen', value: 'true', defLine: 2 },
      ],
    }),
    '（本次无）',
  );
  assert.ok(user.includes('kMaxCount = 3\nkFrozen = true'), user);
});

test('glossaryBlock 原样出现（占位符替换不吞内容）', () => {
  const block = 'surface: 能画东西的图像内存。\nbuffer: 图像内存里的一帧。';
  const { user } = buildExplainPrompt('L0', makeCtx(), block);
  assert.ok(user.includes(block), `术语块应原样出现在 user 里：\n${user}`);
  // 且必须落在术语参考标题之后（位置错了模型看不到"这些词可以用"的授权）。
  const titleAt = user.indexOf('【术语参考（这些词你可以直接用，用户会看到对应解释）】');
  assert.ok(titleAt >= 0 && user.indexOf(block) > titleAt, user);
});

test('glossaryBlock 为空串时填「（本次无）」', () => {
  const { user } = buildExplainPrompt('L0', makeCtx(), '');
  assert.ok(user.includes('（本次无）'), user);
});

// -------------------------------------------------------- 汉字统计

test('userChineseChars 与实际汉字数一致（countChineseChars 交叉验证）', () => {
  // 统计口径必须与 05 §1 的判据同源，否则"≤3300"这条闸就是两套数各说各话。
  const ctx = makeCtx();
  const parts = buildExplainPrompt('L0', ctx, 'surface: 能画东西的图像内存。');
  assert.equal(parts.userChineseChars, countChineseChars(parts.user));
  assert.ok(parts.userChineseChars > 0);
  assert.equal(parts.truncated, false, '正常输入不该触发 3300 兜底');
});

test('超长 codeBody 触发 3300 兜底截断，且【输出】段仍完整', () => {
  // 700 行中文注释约 7000 汉字，必然超预算。
  const body = Array.from({ length: 700 }, (_unused, index) => `    // 第 ${index} 行的中文注释说明这一行在做什么事情`).join('\n');
  const { user, userChineseChars, truncated } = buildExplainPrompt('L0', makeCtx({ codeBody: body }), '（本次无）');

  assert.equal(truncated, true, '这么长的材料应触发兜底');
  assert.ok(userChineseChars <= 3300, `截断后仍在预算外：${userChineseChars}`);
  // 截断最怕把输出骨架切掉：切掉后模型不知道该输出什么，请求必然失败。
  assert.ok(user.includes('{"text": "一句话", "terms": ["用到的术语表 id"]}'), `【输出】段被截断：\n${user}`);
  assert.ok(user.includes('- 总共不超过 40 个汉字（含标点）。'), '【硬性要求】被截断');
});

test('3300 兜底优先砍代码而不是砍规范段（截断顺序）', () => {
  const body = Array.from({ length: 700 }, (_unused, index) => `    // 第 ${index} 行的中文注释说明这一行在做什么事情`).join('\n');
  const block = 'surface: 能画东西的图像内存。';
  const { user } = buildExplainPrompt('L0', makeCtx({ codeBody: body }), block);

  assert.ok(user.includes(block), `术语块应保留（代码先被砍）：\n${user.slice(0, 800)}`);
  assert.ok(user.includes('第 0 行的中文注释'), '代码应从尾部截，头部要保留');
  assert.ok(!user.includes('第 699 行的中文注释'), '代码尾部应被截掉');
});
