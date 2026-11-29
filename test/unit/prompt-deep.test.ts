/**
 * L2 / L3 prompt 组装（`src/core/prompt/deep.ts`）的单元测试。
 *
 * 核心命题与 `explain.test.ts` 同源，但对象是 §2.3 / §2.4：
 * 1. **模板逐字等于设计文档**——直接从 `01-content-layers.md` 的围栏块取原文比对，
 *    不把模板文本抄进测试（抄进来就成了"两份都在错"的假绿）；
 * 2. **system 段与 L0/L1 逐字相同**——这是网关前缀缓存命中的唯一前提，失效后果
 *    是每层都按全价计费，且没有任何报错；
 * 3. **`prev` 为 `null` 时按 §2.6 删行/留空**，prompt 里不得出现 `undefined` / `null`
 *    这些 JS 字面量；
 * 4. **3300 汉字兜底**真的会裁，且裁后不超预算；
 * 5. 关键硬性要求逐条钉住，防止以后有人"精简"模板。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { buildDeepPrompt, DEEP_TEMPLATES, USER_CHINESE_BUDGET } from '../../src/core/prompt/deep.ts';
import type { PrevLayers } from '../../src/core/prompt/deep.ts';
import { buildExplainPrompt } from '../../src/core/prompt/explain.ts';
import { countChineseChars } from '../../src/core/llm/tokens.ts';
import { PROMPT_VERSIONS } from '../../src/core/prompt/version.ts';
import type { SymbolContext } from '../../src/core/types.ts';

/** 定位仓库根。理由同 `explain.test.ts`：不走 `import.meta.dirname`（CJS 检查报 TS1470）。 */
function repoRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, 'docs', 'design', '01-content-layers.md'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`向上找到文件系统根仍未见 docs/design/01-content-layers.md（起点 ${process.cwd()}）`);
    }
    dir = parent;
  }
}

/** 设计文档全文（缓存一份，保证同一次运行里比对的是同一份快照）。 */
let docCache: string | undefined;
function docText(): string {
  docCache ??= readFileSync(join(repoRoot(), 'docs', 'design', '01-content-layers.md'), 'utf8');
  return docCache;
}

/**
 * 取 `## 章节` 之后**第一个** ```text 围栏块的内容（不含围栏行本身）。
 *
 * 按标题定位而不是按行号：行号会随文档增删一行就整体漂移，那种测试一改文档就红，
 * 而且红的是"行号变了"而不是"模板变了"。
 */
function sectionFenceText(section: string): string {
  const source = docText();
  const start = source.indexOf(section);
  assert.ok(start >= 0, `设计文档里找不到章节 ${JSON.stringify(section)}`);
  const after = source.slice(start);
  const open = after.indexOf('```text');
  assert.ok(open >= 0, `章节 ${JSON.stringify(section)} 之后找不到 \`\`\`text 围栏块`);
  const bodyStart = after.indexOf('\n', open) + 1;
  const close = after.indexOf('\n```', bodyStart);
  assert.ok(close >= 0, `章节 ${JSON.stringify(section)} 的 \`\`\`text 围栏块没有闭合`);
  return after.slice(bodyStart, close);
}

/** 一份字段齐全的 `SymbolContext`。 */
function makeCtx(overrides: Partial<SymbolContext> = {}): SymbolContext {
  return {
    name: 'ConsumeFrozenSurfaceBuffers',
    kind: 'method',
    signature: 'bool RSMainThread::ConsumeFrozenSurfaceBuffers()',
    relPath: 'rosen/modules/render_service/core/pipeline/main_thread/rs_main_thread.cpp',
    moduleRole: 'render_service 服务端实现',
    enclosingContext: 'OHOS::Rosen::RSMainThread',
    codeBody: '{ return SetAvailableBufferCount(0); }',
    relatedConstants: [{ name: 'kMaxBufferCount', value: '3', defLine: 42 }],
    callers: [{ name: 'RSMainThread::MainLoop', relPath: null, line: 10 }],
    callees: [{ name: 'SetAvailableBufferCount', relPath: null, line: 20 }],
    siblingSymbols: ['MainLoop', 'CheckFastCompose'],
    fileHeaderComment: '// Render service main thread.',
    referencedTypes: null,
    declFile: null,
    alternatives: [],
    confidence: 'high',
    degraded: null,
    ...overrides,
  };
}

/** 读者看过两层。 */
const PREV_FULL: PrevLayers = {
  l0: '它把冻结期间新到的帧原地丢掉。',
  l1: { what: '它负责在冻结时精确回收可用帧数。', why: '不做会让下一轮按过期数量循环。' },
};

/** 读者什么都没看过。 */
const PREV_EMPTY: PrevLayers = { l0: null, l1: null };

const GLOSSARY = 'surface: 一块可以被绘制、随后交给屏幕显示的图像内存。';

/* ------------------------------------------------------------------ */
/* 1. 模板逐字等于设计文档                                            */
/* ------------------------------------------------------------------ */

test('L2 模板逐字等于 01 §2.3 的模板块（未替换占位符的原样文本）', () => {
  assert.equal(DEEP_TEMPLATES.L2, sectionFenceText('### 2.3 L2'), 'L2 模板被改动，与 01 §2.3 不一致');
});

test('L3 模板逐字等于 01 §2.4 的模板块（未替换占位符的原样文本）', () => {
  assert.equal(DEEP_TEMPLATES.L3, sectionFenceText('### 2.4 L3'), 'L3 模板被改动，与 01 §2.4 不一致');
});

/* ------------------------------------------------------------------ */
/* 2. 基本占位符替换                                                  */
/* ------------------------------------------------------------------ */

test('L2: user 里出现符号名、签名与术语内容', () => {
  const { user } = buildDeepPrompt('L2', makeCtx(), GLOSSARY, PREV_FULL);
  assert.ok(user.includes('ConsumeFrozenSurfaceBuffers'), `缺符号名：\n${user}`);
  assert.ok(user.includes('bool RSMainThread::ConsumeFrozenSurfaceBuffers()'), `缺签名：\n${user}`);
  assert.ok(user.includes(GLOSSARY), `缺术语块内容：\n${user}`);
  assert.ok(user.includes('kMaxBufferCount = 3'), `缺常量段：\n${user}`);
});

test('L3: user 里出现 {{layer1_what}} 填入的值', () => {
  const { user } = buildDeepPrompt('L3', makeCtx(), GLOSSARY, PREV_FULL);
  assert.ok(user.includes(PREV_FULL.l1!.what), `L3 的引导句没带上 L1 的 what：\n${user}`);
  assert.ok(user.includes('读者已经知道它的角色'), `L3 缺「读者已经知道它的角色」引导句：\n${user}`);
  assert.ok(user.includes(GLOSSARY), `缺术语块内容：\n${user}`);
});

test('L3: 同文件邻近符号与调用/被调用名单都进材料', () => {
  const { user } = buildDeepPrompt('L3', makeCtx(), GLOSSARY, PREV_FULL);
  assert.ok(user.includes('MainLoop、CheckFastCompose'), `缺邻近符号：\n${user}`);
  assert.ok(user.includes('RSMainThread::MainLoop'), `缺调用方：\n${user}`);
  assert.ok(user.includes('SetAvailableBufferCount'), `缺被调用方：\n${user}`);
});

/* ------------------------------------------------------------------ */
/* 3. prev 为 null：按 §2.6 删行/留空，且不出现 undefined/null        */
/* ------------------------------------------------------------------ */

test('L2: prev.l1 === null 时「一句话 / 角色」两行留空，且 prompt 无 undefined/null 字样', () => {
  const { user } = buildDeepPrompt('L2', makeCtx(), GLOSSARY, PREV_EMPTY);
  const lines = user.split('\n');
  assert.ok(lines.includes('- 一句话：'), `「一句话」行应按 §2.6 留空：\n${user}`);
  assert.ok(lines.includes('- 角色：'), `「角色」行应留空标签（无悬空 /）：\n${user}`);
  // 模板自带的兜底句必须还在：读者没看过时，模型要靠它在 what 里补一句"它是什么"。
  assert.ok(
    user.includes('若上面两行为空，说明读者还没看过，你要在 what 里用一句话补上"它是什么"'),
    `L2 缺「若上面两行为空…」兜底句：\n${user}`,
  );
  for (const literal of ['undefined', 'null', '[object Object]']) {
    assert.ok(!user.includes(literal), `prompt 里出现 JS 字面量 ${JSON.stringify(literal)}：\n${user}`);
  }
});

test('L3: prev.l1 === null 时整句读者状态声明被移除，且 prompt 无 undefined/null 字样', () => {
  const { user } = buildDeepPrompt('L3', makeCtx(), GLOSSARY, PREV_EMPTY);
  assert.ok(
    !user.includes('读者已经知道它的角色'),
    `读者没看过 L1，却仍声称「读者已经知道它的角色」：\n${user}`,
  );
  // 任务句的符号名部分必须还在（只删掉了读者状态子句）。
  assert.ok(user.includes('画出「ConsumeFrozenSurfaceBuffers」在系统中的上下游关系与数据流向。'));
  for (const literal of ['undefined', 'null', '[object Object]']) {
    assert.ok(!user.includes(literal), `prompt 里出现 JS 字面量 ${JSON.stringify(literal)}：\n${user}`);
  }
});

test('L3: 读者状态声明在看过 L1 时保留原文', () => {
  const { user } = buildDeepPrompt('L3', makeCtx(), GLOSSARY, PREV_FULL);
  assert.ok(user.includes('读者已经知道它的角色'), `看过 L1 时应保留读者状态声明：\n${user}`);
});

/* ------------------------------------------------------------------ */
/* 4. 硬性要求逐条仍在（删一条就红）                                  */
/* ------------------------------------------------------------------ */

/** L2【硬性要求】/【输出】段里必须逐字存在的关键句（取自 01 §2.3 原文）。 */
const L2_REQUIRED = [
  '- 总共不超过 320 个汉字（含标点）。',
  '- 结构固定为四个字段，每个字段都必须有内容：',
  '  trap  ：一个真实存在的隐患或易错点，要写清"什么条件下触发、触发后看到什么现象"；',
  '          如果没有可靠依据，写"从当前代码看不出明确隐患"，不要硬凑；',
  '- 只讲能从给定代码推出来的东西。不许引用未给出的函数实现内部逻辑。',
  '- 不加改进建议，不说"应该重构成……"。',
  '材料看不出就写"当前材料无法判断线程"），不许写"多线程环境下"。',
  '- 每条结论尽量带一个具体名字（函数名、变量名、常量名），不要只讲抽象道理。',
  '- 不重复签名、不罗列参数含义。',
  '【输出】只输出 JSON：',
  '{"what": "...", "why": "...", "trap": "...", "note": "...", "terms": ["术语表 id，只能从上面【术语参考】里逐字挑选；没有合适的就填 []"]}',
  // terms 的来源约束单独钉一条：只写 ["..."] 时模型会编造 id（实测合法率 12.5%），
  // 这句是 L2 术语脚注唯一的生效前提，被"精简"掉的后果没有任何报错。
  '术语表 id，只能从上面【术语参考】里逐字挑选；没有合适的就填 []',
  '【数据完整性（必须是事实，不是推测）】',
];

test('L2: 【硬性要求】与【输出】的关键句逐条仍在', () => {
  // 用带 degraded.notes 的 ctx：`degraded === null` 时按 §2.6 整段删，这里要测的是
  // 「段在时其内文一字不改」，故给一条 note 让小标题留下来。
  const ctx = makeCtx({ degraded: { index: 'ok', notes: ['部分信息因超时未取到'] } });
  const { user } = buildDeepPrompt('L2', ctx, GLOSSARY, PREV_FULL);
  for (const sentence of L2_REQUIRED) {
    assert.ok(user.includes(sentence), `L2 缺关键句 ${JSON.stringify(sentence)}：\n${user}`);
  }
});

/** L3【硬性要求】/【输出】段里必须逐字存在的关键句（取自 01 §2.4 原文）。 */
const L3_REQUIRED = [
  '【任务】画出「ConsumeFrozenSurfaceBuffers」在系统中的上下游关系与数据流向。',
  '- 总共不超过 600 个汉字（含标点）。',
  '- 结构固定三个字段：',
  '  downstream：它的结果被谁消费、拿去做什么（最多 3 个环节）。',
  '不能只写"上游模块"这种空话；',
  '不确定就写"无法从当前材料判断是否跨线程"。',
  '- 不许编造调用链。材料里调用方为空时，写"当前索引里没有找到调用方"，然后只写它在文件内的位置。',
  '- 不画 ASCII 图，不用箭头符号。',
  '【输出】只输出 JSON：',
  '{"upstream": "...", "itself": "...", "downstream": "...", "terms": ["术语表 id，只能从上面【术语参考】里逐字挑选；没有合适的就填 []"]}',
  // 同 L2：来源约束是 terms 可用的前提，纳入守护范围。
  '术语表 id，只能从上面【术语参考】里逐字挑选；没有合适的就填 []',
  '【数据完整性（必须是事实，不是推测）】',
];

test('L3: 【任务】【硬性要求】与【输出】的关键句逐条仍在', () => {
  const ctx = makeCtx({ degraded: { index: 'ok', notes: ['部分信息因超时未取到'] } });
  const { user } = buildDeepPrompt('L3', ctx, GLOSSARY, PREV_FULL);
  for (const sentence of L3_REQUIRED) {
    assert.ok(user.includes(sentence), `L3 缺关键句 ${JSON.stringify(sentence)}：\n${user}`);
  }
});

/* ------------------------------------------------------------------ */
/* 5. system 段与 L0/L1 逐字相同（前缀缓存命中前提）                  */
/* ------------------------------------------------------------------ */

test('L2: system 与 buildExplainPrompt(L0).system 逐字相等', () => {
  const { system } = buildDeepPrompt('L2', makeCtx(), GLOSSARY, PREV_FULL);
  assert.equal(system, buildExplainPrompt('L0', makeCtx(), GLOSSARY).system);
});

test('L3: system 与 buildExplainPrompt(L1).system 逐字相等', () => {
  const { system } = buildDeepPrompt('L3', makeCtx(), GLOSSARY, PREV_FULL);
  assert.equal(system, buildExplainPrompt('L1', makeCtx(), GLOSSARY).system);
});

/* ------------------------------------------------------------------ */
/* 6. 3300 汉字兜底裁剪                                               */
/* ------------------------------------------------------------------ */

/** 造一段超长代码体：`lines` 行、每行 `perLine` 个汉字，总计约 lines × perLine 汉字。 */
function longCode(lines: number, perLine: number): string {
  const line = '这是用来填充预算的一段重复中文代码注释'.repeat(Math.ceil(perLine / 18)).slice(0, perLine);
  return Array.from({ length: lines }, () => line).join('\n');
}

test('L2: 超长 codeBody 触发裁剪，truncated 为 true 且不超过预算', () => {
  const ctx = makeCtx({ codeBody: longCode(120, 60) }); // ≈7200 汉字
  assert.ok(countChineseChars(ctx.codeBody!) > USER_CHINESE_BUDGET, '测试输入本身没超预算，用例无效');
  const parts = buildDeepPrompt('L2', ctx, GLOSSARY, PREV_FULL);
  assert.equal(parts.truncated, true, `应报告截断：${parts.userChineseChars}`);
  assert.ok(parts.userChineseChars <= USER_CHINESE_BUDGET, `裁剪后仍超预算：${parts.userChineseChars}`);
  assert.ok(parts.user.includes('【输出】只输出 JSON：'), '裁剪不许砍掉【输出】段');
});

test('L3: 超长 codeBody 触发裁剪，truncated 为 true 且不超过预算', () => {
  const ctx = makeCtx({ codeBody: longCode(120, 60) });
  const parts = buildDeepPrompt('L3', ctx, GLOSSARY, PREV_FULL);
  assert.equal(parts.truncated, true, `应报告截断：${parts.userChineseChars}`);
  assert.ok(parts.userChineseChars <= USER_CHINESE_BUDGET, `裁剪后仍超预算：${parts.userChineseChars}`);
  assert.ok(parts.user.includes('【输出】只输出 JSON：'), '裁剪不许砍掉【输出】段');
});

test('正常长度的输入不标记截断', () => {
  const parts = buildDeepPrompt('L2', makeCtx(), GLOSSARY, PREV_FULL);
  assert.equal(parts.truncated, false);
  assert.equal(parts.userChineseChars, countChineseChars(parts.user));
});

/* ------------------------------------------------------------------ */
/* 7. 版本号                                                          */
/* ------------------------------------------------------------------ */

test('PROMPT_VERSIONS: L2/L3 首次落地取 1，且恰好四个层', () => {
  assert.equal(PROMPT_VERSIONS.L2, 1);
  assert.equal(PROMPT_VERSIONS.L3, 1);
  assert.equal(Object.keys(PROMPT_VERSIONS).length, 4);
  assert.deepEqual(Object.keys(PROMPT_VERSIONS).sort(), ['L0', 'L1', 'L2', 'L3']);
});

/* ------------------------------------------------------------------ */
/* 8. 调用关系缺失时的语义（M1 恒 null / ArkTS disabled）             */
/* ------------------------------------------------------------------ */

test('M1: callers/callees 为 null 时整行删除，不写「未找到」', () => {
  const ctx = makeCtx({ callers: null, callees: null });
  const anchors: Record<'L2' | 'L3', readonly string[]> = {
    L2: ['调用方（名字）：', '被调用方（名字）：'],
    L3: ['调用方（名字 + 文件，可能不全）：', '被调用方（名字 + 文件，可能不全）：'],
  };
  for (const layer of ['L2', 'L3'] as const) {
    const { user } = buildDeepPrompt(layer, ctx, GLOSSARY, PREV_FULL);
    for (const label of anchors[layer]) {
      assert.ok(!user.includes(label), `${layer}: null 时不应保留 ${JSON.stringify(label)} 行：\n${user}`);
    }
    assert.ok(!user.includes('（未找到）'), `${layer}: null 是「没查」不是「查过没有」，不得写（未找到）：\n${user}`);
  }
});

test('查过确实为空（[]）时填「（未找到）」', () => {
  const ctx = makeCtx({ callers: [], callees: [] });
  const { user } = buildDeepPrompt('L3', ctx, GLOSSARY, PREV_FULL);
  assert.ok(user.includes('调用方（名字 + 文件，可能不全）：（未找到）'), `[] 应填（未找到）：\n${user}`);
});

test('ArkTS（degraded.callers=disabled）时填「不支持」而非「未找到」', () => {
  // 运行时会给出 'disabled'，静态类型没列，用强转模拟接线层透传的真实形状。
  const ctx = makeCtx({
    callers: null,
    callees: null,
    degraded: { index: 'ok', callers: 'disabled' as never, notes: ['当前语言暂不支持调用关系（01 §6.5）'] },
  });
  const { user } = buildDeepPrompt('L3', ctx, GLOSSARY, PREV_FULL);
  assert.ok(user.includes('（当前语言暂不支持调用关系）'), `ArkTS 应说明不支持：\n${user}`);
  assert.ok(!user.includes('（未找到）'), `ArkTS 不应误填（未找到）：\n${user}`);
});
