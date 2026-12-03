/**
 * `presets.ts` 与 `followup.ts` 的单元测试。
 *
 * 两张命题：
 * 1. **预置问题严格按 `03` §4.4 的表格生成**——六条来源各一条用例，外加「最多 3 条」
 *    「兜底永远存在」「空参数时锁那条跳过」「去重」。这几条失效都不会报错，只会让
 *    面板悄悄少一条或多一条推荐，是最难靠人眼发现的那类问题。
 * 2. **追问 prompt 的三条不变量**——`system` 逐字等于稳定前缀、符号上下文绝不进
 *    `system`、历史只带最近 2 轮。这三条失效的后果分别是：前缀缓存全不命中（花钱）、
 *    缓存同样全不命中（换一个符号换一次前缀）、注意力被稀释（`01` §8-E4）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  generatePresets,
  trapSubject,
  type PresetInput,
} from '../../../src/core/prompt/presets.ts';
import {
  buildFollowupPrompt,
  looksOffTopic,
  FOLLOWUP_ANSWER_CHAR_LIMIT,
  TRAIL_PROMPT_STEPS,
  type FollowupSymbolBlock,
  type FollowupTurn,
} from '../../../src/core/prompt/followup.ts';

/**
 * 定位仓库根。同 `explain.test.ts` 的理由：不用 `import.meta.dirname`
 * （tsconfig 按 CJS 检查会报 TS1470），改用 `process.cwd()` 向上找标志文件。
 */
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

/* ------------------------------------------------------------------ */
/* presets                                                             */
/* ------------------------------------------------------------------ */

/** 全空输入：除 `name` / `kind` / `paramNames` 的契约必填外，其余都取「没有」。 */
function emptyInput(overrides: Partial<PresetInput> = {}): PresetInput {
  return {
    trap: null,
    callerCount: null,
    name: 'DoSomething',
    returnType: null,
    paramNames: [],
    kind: 'function',
    ...overrides,
  };
}

test('presets: 来源 1 —— trap 非空时产出「XX 为什么是个坑？」', () => {
  const presets = generatePresets(
    emptyInput({ trap: '用实时值回写会让冻结期间的帧被覆盖' }),
  );
  assert.equal(presets[0], '用实时值回写为什么是个坑？');
});

test('presets: 来源 2 —— 有调用方时产出「谁调用它？」', () => {
  const presets = generatePresets(emptyInput({ callerCount: 3 }));
  assert.ok(presets.includes('谁调用它？在什么时机？'));
});

test('presets: 来源 2 —— callerCount 为 0 或 null 时不生成调用方那条', () => {
  const zero = generatePresets(emptyInput({ callerCount: 0 }));
  assert.ok(!zero.includes('谁调用它？在什么时机？'));
  const unknown = generatePresets(emptyInput({ callerCount: null }));
  assert.ok(!unknown.includes('谁调用它？在什么时机？'));
});

test('presets: 来源 3 —— *Thread* / *Task* 命名时产出线程那条', () => {
  const thread = generatePresets(emptyInput({ name: 'RsMainThread' }));
  assert.ok(thread.includes('它跑在哪个线程？会不会阻塞？'));
  const task = generatePresets(emptyInput({ name: 'RenderTaskRunner' }));
  assert.ok(task.includes('它跑在哪个线程？会不会阻塞？'));
});

test('presets: 来源 4 —— 返回 ErrCode / bool 时产出错误处理那条', () => {
  const errCode = generatePresets(emptyInput({ returnType: 'ErrCode' }));
  assert.ok(errCode.includes('失败时会发生什么？谁处理错误？'));
  const bool = generatePresets(emptyInput({ returnType: 'bool' }));
  assert.ok(bool.includes('失败时会发生什么？谁处理错误？'));
});

test('presets: 来源 4 —— 其他返回类型不生成错误处理那条', () => {
  const presets = generatePresets(emptyInput({ returnType: 'void' }));
  assert.ok(!presets.includes('失败时会发生什么？谁处理错误？'));
});

test('presets: 来源 5 —— 名字含 Lock/Mutex/Freeze，XX 优先取含 lock 的参数', () => {
  const presets = generatePresets(
    emptyInput({ name: 'AcquireLock', paramNames: ['node', 'instanceLock'] }),
  );
  assert.ok(presets.includes('它和 instanceLock 的锁是什么关系？'));
});

test('presets: 来源 5 —— 没有含 lock 的参数时退到第一个参数', () => {
  const presets = generatePresets(emptyInput({ name: 'MutexGuard', paramNames: ['node'] }));
  assert.ok(presets.includes('它和 node 的锁是什么关系？'));
});

test('presets: 来源 5 —— paramNames 为空时锁那条整条跳过，不出现 undefined', () => {
  const presets = generatePresets(emptyInput({ name: 'RSSurfaceFreeze', paramNames: [] }));
  assert.ok(!presets.some((q) => q.includes('锁是什么关系')));
  assert.ok(!presets.some((q) => q.includes('undefined')));
});

test('presets: 来源 6 —— 全空输入仍至少返回 1 条（兜底总是存在）', () => {
  const presets = generatePresets(emptyInput({ kind: 'unknown' }));
  assert.deepEqual(presets, ['如果我要改它，要注意什么？']);
});

test('presets: 兜底按 kind 具体化措辞', () => {
  const presets = generatePresets(emptyInput({ kind: 'macro' }));
  assert.deepEqual(presets, ['如果我要改这个宏，要注意什么？']);
});

test('presets: 六条来源全命中时只取前 3 条，且顺序即表格顺序', () => {
  const presets = generatePresets({
    trap: '实时值回写会导致竞态',
    callerCount: 2,
    name: 'PostTaskAndLock',
    returnType: 'ErrCode',
    paramNames: ['mutex'],
    kind: 'method',
  });
  assert.equal(presets.length, 3);
  assert.deepEqual(presets, [
    '实时值回写为什么是个坑？',
    '谁调用它？在什么时机？',
    '它跑在哪个线程？会不会阻塞？',
  ]);
});

test('presets: 输出无重复句', () => {
  // 六条固定模板两两不同，现有输入无法真正撞出重复；这里断言的是**不变量**
  // （任何输入下同一句话不出现两次），而不是强行构造一个撞车输入。
  const presets = generatePresets({
    trap: '用实时值回写会导致竞态',
    callerCount: 1,
    name: 'LockThreadTask',
    returnType: 'bool',
    paramNames: ['lock'],
    kind: 'function',
  });
  assert.equal(new Set(presets).size, presets.length);
});

test('presets: 空模板被丢弃，不占 3 条名额', () => {
  // trap 只有标点 → 抽不出主语，来源 1 跳过；调用方与兜底照常。
  const presets = generatePresets(emptyInput({ trap: '，。！？', callerCount: 1 }));
  assert.deepEqual(presets, ['谁调用它？在什么时机？', '如果我要改这个函数，要注意什么？']);
});

test('trapSubject: 在第一个谓词处截断，取名词短语', () => {
  assert.equal(trapSubject('缓冲区会被丢弃，因为冻结了'), '缓冲区');
});

test('trapSubject: 剥掉句首连接词', () => {
  assert.equal(trapSubject('如果对象已经销毁'), '对象已经销毁');
});

test('trapSubject: 模板顺序是「XX 为什么是个坑？」而不是「为什么 XX 是个坑？」', () => {
  const question = generatePresets(emptyInput({ trap: '用快照值回写' }))[0] ?? '';
  assert.ok(question.startsWith('用快照值回写为什么是个坑？'));
  assert.ok(!question.startsWith('为什么'));
});

test('trapSubject: 纯标点返回 null，空串返回 null', () => {
  assert.equal(trapSubject('，。！'), null);
  assert.equal(trapSubject('   '), null);
});

test('trapSubject: 长主语截到 20 字以内，不会把整段塞进问题', () => {
  const subject = trapSubject('这是一个非常非常长的描述性句子用来测试截断行为');
  assert.ok(subject !== null);
  assert.ok(subject.length <= 20, `实际长度 ${subject.length}`);
});

/* ------------------------------------------------------------------ */
/* followup                                                            */
/* ------------------------------------------------------------------ */

/** 最小可用的符号上下文块。 */
function symbolBlock(overrides: Partial<FollowupSymbolBlock> = {}): FollowupSymbolBlock {
  return {
    symbolId: 'uid-abc',
    signature: 'void ConsumeFrozenSurfaceBuffers(RSSurface* surface)',
    codeBody: [
      'void ConsumeFrozenSurfaceBuffers(RSSurface* surface)',
      '{',
      '    for (auto& buffer : surface->GetBuffers()) {',
      '        if (IsFrozen(buffer)) { continue; }',
      '        Consume(buffer);',
      '    }',
      '}',
    ].join('\n'),
    l0: '冻结期间把应用新送来的帧丢掉。',
    l1Titles: ['它做什么', '为什么'],
    languageId: 'cpp',
    ...overrides,
  };
}

/** 一轮问答。 */
function turn(index: number): FollowupTurn {
  return { question: `第${index}个问题`, answer: `第${index}个回答` };
}

const SYSTEM_PREFIX = [
  '你是 OpenHarmony 图形栈的代码讲解员。',
  '',
  '【输出纪律】只输出 JSON。',
].join('\n');

test('followup: system 段逐字等于调用方给的稳定前缀', () => {
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock(),
    history: [],
    question: '为什么用快照值？',
    promptVersion: 1,
  });
  assert.equal(parts.system, SYSTEM_PREFIX);
});

test('followup: system 段不含 signature / codeBody 的任何 20 字子串', () => {
  const symbol = symbolBlock();
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol,
    history: [turn(1), turn(2)],
    question: '为什么用快照值？',
    promptVersion: 1,
  });

  // 逐字符滑动取全部 20 字窗口，不抽样：抽样窗口之间可能有洞，而"进 system"是
  // 二值事实，只要有一个窗口漏过去就等于整段泄漏。
  const snippets = [symbol.signature ?? '', symbol.codeBody ?? ''];
  let checked = 0;
  for (const snippet of snippets) {
    for (let i = 0; i + 20 <= snippet.length; i += 1) {
      const piece = snippet.slice(i, i + 20);
      checked += 1;
      assert.ok(!parts.system.includes(piece), `system 段泄漏了代码片段：${JSON.stringify(piece)}`);
    }
  }
  // 断言检查确实覆盖到了内容：代码体与签名都长于 20 字。
  assert.ok(checked > 0);
});

test('followup: 符号上下文与代码体只出现在 user 段', () => {
  const symbol = symbolBlock();
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol,
    history: [],
    question: '为什么用快照值？',
    promptVersion: 1,
  });
  assert.ok(parts.user.includes(symbol.codeBody ?? ''));
  assert.ok(parts.user.includes(symbol.signature ?? ''));
  assert.ok(!parts.system.includes(symbol.symbolId));
});

test('followup: 传 5 轮历史只保留最后 2 轮，且按时间正序', () => {
  const history = [turn(1), turn(2), turn(3), turn(4), turn(5)];
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock(),
    history,
    question: '第六个问题',
    promptVersion: 7,
  });

  assert.equal(parts.meta.historyTurns, 2);
  assert.ok(!parts.user.includes('第1个问题'));
  assert.ok(!parts.user.includes('第2个问题'));
  assert.ok(!parts.user.includes('第3个问题'));
  assert.ok(parts.user.includes('第4个问题'));
  assert.ok(parts.user.includes('第5个问题'));
  // 顺序：第 4 轮在前，第 5 轮在后。
  assert.ok(parts.user.indexOf('第4个问题') < parts.user.indexOf('第5个问题'));
});

test('followup: 空历史时给出「第一次追问」的占位，且 historyTurns 为 0', () => {
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock(),
    history: [],
    question: '这是什么？',
    promptVersion: 1,
  });
  assert.equal(parts.meta.historyTurns, 0);
  assert.ok(parts.user.includes('本轮是第一次追问'));
});

test('followup: meta 带 promptVersion 与字符预算', () => {
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock(),
    history: [],
    question: '这是什么？',
    promptVersion: 42,
  });
  assert.equal(parts.meta.promptVersion, 42);
  assert.equal(parts.meta.charBudget, FOLLOWUP_ANSWER_CHAR_LIMIT);
});

test('followup: prompt 含「不许给代码补丁（除非用户要求）」约束', () => {
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock(),
    history: [],
    question: '怎么改？',
    promptVersion: 1,
  });
  assert.ok(parts.user.includes('不许给代码补丁（除非用户要求）'));
});

test('followup: 代码体原样放入，本模块不做截断', () => {
  const codeBody = Array.from({ length: 300 }, (_v, i) => `line ${i};`).join('\n');
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock({ codeBody }),
    history: [],
    question: '这是什么？',
    promptVersion: 1,
  });
  assert.ok(parts.user.includes(codeBody));
});

test('followup: 缺失字段走占位，不出现「null」字样', () => {
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock({ signature: null, codeBody: null, l0: null, l1Titles: [] }),
    history: [],
    question: '这是什么？',
    promptVersion: 1,
  });
  assert.ok(!parts.user.includes('null'));
  assert.ok(parts.user.includes('（无签名）'));
  assert.ok(parts.user.includes('（无函数体）'));
  assert.ok(parts.user.includes('（未生成）'));
});

test('FOLLOWUP_ANSWER_CHAR_LIMIT: 值等于 01 §2.0 的 L4 正文汉字上限 300', () => {
  assert.equal(FOLLOWUP_ANSWER_CHAR_LIMIT, 300);

  // 出处核对：01 §2.0 的 max_tokens 按层取值表里 L4 行。
  const doc = readFileSync(join(repoRoot(), 'docs', 'design', '01-content-layers.md'), 'utf8');
  const line = doc
    .split('\n')
    .find((text) => /^\|\s*L4\s*\|/.test(text) && text.includes('365'));
  assert.ok(line !== undefined, '01 §2.0 的 max_tokens 表里应能找到 L4 行');
  assert.ok(line.includes('300'), `L4 行的正文汉字上限应为 300，实际：${line}`);
});

test('looksOffTopic: 极短且无标识符的问题判为可能跑题', () => {
  assert.equal(looksOffTopic('这个呢？', symbolBlock()), true);
});

test('looksOffTopic: 提到符号名的问题判为相关', () => {
  assert.equal(looksOffTopic('ConsumeFrozenSurfaceBuffers 会阻塞吗？', symbolBlock()), false);
});

test('looksOffTopic: 中等长度的中文问题不误报', () => {
  assert.equal(looksOffTopic('冻结期间新送来的帧为什么不直接丢弃而是覆盖？', symbolBlock()), false);
});

test('looksOffTopic: 空问题判为跑题（面板上等价于没问）', () => {
  assert.equal(looksOffTopic('   ', symbolBlock()), true);
});

/* ------------------------------------------------------------------ */
/* 阅读路径                                                            */
/* ------------------------------------------------------------------ */

test('trail: 不传 trail 时 prompt 与传空数组逐字节相同，且不出现路径段标题', () => {
  const base = {
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock(),
    history: [turn(1)],
    question: '为什么用快照值？',
    promptVersion: 1,
  };
  const withoutKey = buildFollowupPrompt(base);
  const withEmpty = buildFollowupPrompt({ ...base, trail: [] });
  assert.equal(withEmpty.user, withoutKey.user, '空路径不得改变任何一个字节');
  assert.ok(!withoutKey.user.includes('阅读路径'));
  assert.equal(withoutKey.meta.trailSteps, 0);
});

test('trail: 有路径时写出每一步的名字、位置与来源', () => {
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock(),
    history: [],
    question: '这里为什么要把这个对象传下去？',
    promptVersion: 1,
    trail: [
      { name: 'RSMainThread::Run', relPath: 'rosen/modules/a.cpp', line: 120, from: '从悬停卡片打开' },
      { name: 'RSSurface::Consume', relPath: 'rosen/modules/b.cpp', line: 44 },
    ],
  });
  assert.equal(parts.meta.trailSteps, 2);
  // 段标题从「阅读路径」改成「阅读历史（都不是当前符号…）」：旧标题旁边那句
  // “末项是当前符号”把上一步说成了当前符号（问题 4 的原始形态）。
  assert.ok(parts.user.includes('【阅读历史（都不是当前符号，从早到晚）】'));
  assert.ok(parts.user.includes('RSMainThread::Run — rosen/modules/a.cpp:120（从悬停卡片打开）'));
  assert.ok(parts.user.includes('RSSurface::Consume — rosen/modules/b.cpp:44'));
  // 没有来源时不能出现空括号。
  assert.ok(!parts.user.includes('（)') && !parts.user.includes('（）'));
});

test('trail: 旧标题那句「末项是当前符号」不得再出现', () => {
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock(),
    history: [],
    question: '这里为什么要传下去？',
    promptVersion: 1,
    trail: [{ name: '上一站', relPath: 'a/b.cpp', line: 7 }],
  });
  assert.ok(!parts.user.includes('最后一项'), '不得再断言末项是谁');
  assert.ok(parts.user.includes('以上只是背景'), '应当明确「这里」指的是符号上下文块');
});

test('trail: 多于 TRAIL_PROMPT_STEPS 步只带最近的几步', () => {
  const many = Array.from({ length: TRAIL_PROMPT_STEPS + 3 }, (_, at) => ({
    name: `step${at}`,
    relPath: `a/${at}.cpp`,
    line: at + 1,
  }));
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock(),
    history: [],
    question: '继续',
    promptVersion: 1,
    trail: many,
  });
  assert.equal(parts.meta.trailSteps, TRAIL_PROMPT_STEPS);
  assert.ok(!parts.user.includes('step0'), '最旧的应当被丢掉');
  assert.ok(parts.user.includes(`step${TRAIL_PROMPT_STEPS + 2}`), '最新的必须在');
});

test('trail: 路径段只进 user，不进 system', () => {
  const parts = buildFollowupPrompt({
    systemPrefix: SYSTEM_PREFIX,
    symbol: symbolBlock(),
    history: [],
    question: '继续',
    promptVersion: 1,
    trail: [{ name: 'SecretStep', relPath: 'x/y.cpp', line: 9 }],
  });
  assert.ok(!parts.system.includes('SecretStep'));
  assert.ok(parts.user.includes('SecretStep'));
});
