/**
 * `eval/rules.ts` 的单元测试（规则权威：01 §7.3；本文件只验实现是否照做）。
 *
 * 大部分样本内联，不依赖 `/home/developer/L2/source/`；末尾两条「真实样本」用例
 * 读 `eval/sets/v1.dev.jsonl` 与 `eval/fixtures/samples/` 下的真实副本，副本缺失时
 * 显式跳过并点名缺失文件（目录本身存在时一定会真跑）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CHECK_NAMES,
  PROPER_NOUN_BLACKLIST,
  UNEXPLAINED_NOUN_THRESHOLDS,
  analyzeProperNouns,
  checkRules,
} from '../../../eval/rules.ts';
import type { CheckOutcome, RuleCheckInput, RuleExpect } from '../../../eval/rules.ts';
import { FIELD_CHAR_LIMITS } from '../../../src/core/llm/schema.ts';
import { findSymbolAt } from '../../../src/core/parse/cpp.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

/** 一段内联 C++：两个函数，`RenderService` 在第一个函数体内，`DoSomethingTotallyFake` 只在第二个里。 */
const TWO_FUNCS = `void First() {
    RenderService service;
    service.Do();
}

void Second() {
    int DoSomethingTotallyFake = 2;
}
`;

/** 取指定名字的检查项；不存在则抛错（避免断言静默跳过）。 */
function check(result: { checks: CheckOutcome[] }, name: string): CheckOutcome {
  const found = result.checks.find((item) => item.name === name);
  if (found === undefined) {
    throw new Error(`没有名为「${name}」的检查项，实际：${result.checks.map((c) => c.name).join('、')}`);
  }
  return found;
}

/** 构造一份「其余维度都干净」的 L1 输入，便于只测一个变量。 */
function l1(overrides: Partial<RuleCheckInput> = {}): RuleCheckInput {
  return {
    fields: { what: '把新帧丢掉', why: '不丢的话冻结期间画面还在动' },
    terms: [],
    layer: 'L1',
    source: TWO_FUNCS,
    line: 2,
    bodyRange: { startLine: 1, endLine: 4 },
    symbolName: 'First',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. schema 合法性（01 §7.3 ①）
// ---------------------------------------------------------------------------

test('schema: L1 字段集合与上限都合法 → 通过', () => {
  const result = checkRules(l1());
  const outcome = check(result, CHECK_NAMES.schema);
  assert.equal(outcome.pass, true, outcome.detail);
  assert.match(outcome.detail, /L1/);
});

test('schema: 缺字段（L1 只有 what）→ 失败且点明缺 why', () => {
  const result = checkRules(l1({ fields: { what: '做什么' } }));
  const outcome = check(result, CHECK_NAMES.schema);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /缺少字段：why/);
});

test('schema: 多字段（L1 多一个 risk）→ 失败且点明多的字段', () => {
  const result = checkRules(l1({ fields: { what: '做什么', why: '为什么', risk: '风险' } }));
  const outcome = check(result, CHECK_NAMES.schema);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /多了字段：risk/);
});

test('schema: 字段改名（what → whatIsIt）→ 同时报缺少与多余', () => {
  const result = checkRules(l1({ fields: { whatIsIt: '做什么', why: '为什么' } }));
  const outcome = check(result, CHECK_NAMES.schema);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /缺少字段：what/);
  assert.match(outcome.detail, /多了字段：whatIsIt/);
});

test('schema: 超长（L1 what 61 字，上限 60）→ 失败且给出具体数值', () => {
  const result = checkRules(l1({ fields: { what: 'a'.repeat(61), why: '为什么' } }));
  const outcome = check(result, CHECK_NAMES.schema);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /what 超长：61 > 60/);
});

test('schema: 恰好 60 字（trim 后）→ 通过，口径与 parseLayerOutput 一致', () => {
  const result = checkRules(l1({ fields: { what: `${'a'.repeat(60)}   `, why: '为什么' } }));
  assert.equal(check(result, CHECK_NAMES.schema).pass, true);
});

test('schema: terms 非数组 → 失败', () => {
  const result = checkRules(l1({ terms: 'vsync' as unknown as string[] }));
  const outcome = check(result, CHECK_NAMES.schema);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /terms 不是数组/);
});

test('schema: terms 含非字符串元素 → 失败', () => {
  const result = checkRules(l1({ terms: ['ok', 42 as unknown as string] }));
  const outcome = check(result, CHECK_NAMES.schema);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /非字符串/);
});

// ---------------------------------------------------------------------------
// 2. 标识符存在性（S3：范围限定在该符号的行范围内）
// ---------------------------------------------------------------------------

test('标识符存在性: 提到的 RenderService 在符号行范围内 → 通过', () => {
  const result = checkRules(
    l1({ fields: { what: '给 RenderService 加一条绘制指令', why: '不加就不刷新' } }),
  );
  const outcome = check(result, CHECK_NAMES.identifiers);
  assert.equal(outcome.pass, true, outcome.detail);
  assert.deepEqual(result.unknownIdentifiers, []);
});

test('标识符存在性: 编造的 DoSomethingTotallyFake → 判失败', () => {
  const result = checkRules(
    l1({ fields: { what: '调用 DoSomethingTotallyFake 清理', why: '为了收尾' } }),
  );
  const outcome = check(result, CHECK_NAMES.identifiers);
  assert.equal(outcome.pass, false);
  assert.deepEqual(result.unknownIdentifiers, ['DoSomethingTotallyFake']);
  assert.match(outcome.detail, /DoSomethingTotallyFake/);
});

test('标识符存在性（S3 核心）: 名字出现在同文件的另一段代码里，仍然判失败', () => {
  // DoSomethingTotallyFake 确实出现在 source 里（Second 的函数体），但在 First 的行范围外。
  const result = checkRules(
    l1({
      fields: { what: '调用 DoSomethingTotallyFake 清理', why: '为了收尾' },
      line: 2,
      bodyRange: { startLine: 1, endLine: 4 },
    }),
  );
  assert.equal(check(result, CHECK_NAMES.identifiers).pass, false);
  assert.deepEqual(result.unknownIdentifiers, ['DoSomethingTotallyFake']);
});

test('标识符存在性（S3 反向）: 同一名字若落在行范围内则通过', () => {
  // 把行范围放到 Second（L6–L8），同一个名字就「存在」了。
  const result = checkRules(
    l1({
      fields: { what: '调用 DoSomethingTotallyFake 清理', why: '为了收尾' },
      line: 7,
      bodyRange: { startLine: 6, endLine: 8 },
    }),
  );
  assert.equal(check(result, CHECK_NAMES.identifiers).pass, true);
});

test('标识符存在性: 未给 bodyRange 且未注入 syntax → 退化为整个 source 并在 detail 说明', () => {
  const result = checkRules(
    l1({
      fields: { what: '调用 DoSomethingTotallyFake 清理', why: '为了收尾' },
      bodyRange: undefined,
    }),
  );
  const outcome = check(result, CHECK_NAMES.identifiers);
  assert.equal(outcome.pass, true, '整个 source 里存在，故通过');
  assert.match(outcome.detail, /整个 source/);
});

test('标识符存在性: symbolName 与 glossaryTerms 不计入', () => {
  const result = checkRules(
    l1({
      fields: { what: 'First 会调用 RenderService', why: '因为 Surface 需要刷新' },
      symbolName: 'First',
      glossaryTerms: ['Surface'],
    }),
  );
  // First 是 symbolName、Surface 是术语，只剩 RenderService，且在范围内。
  assert.equal(check(result, CHECK_NAMES.identifiers).pass, true);
});

test('标识符存在性: 占位符 {{callers}} 内的内容豁免', () => {
  const result = checkRules(
    l1({ fields: { what: '被 {{FakeCaller}} 调用', why: '用于刷新' } }),
  );
  assert.equal(check(result, CHECK_NAMES.identifiers).pass, true);
});

// ---------------------------------------------------------------------------
// 3. expect：mustNotClaim / mustMention（05 §5.1）
// ---------------------------------------------------------------------------

test('expect: 命中 mustNotClaim → 判失败，detail 含禁述项', () => {
  const result = checkRules(
    l1({
      fields: { what: '把新帧丢掉', why: '会阻塞等待 fence，所以冻结' },
      expect: { mustMention: [], mustNotClaim: ['会阻塞等待 fence'], riskHints: [] },
    }),
  );
  const outcome = check(result, CHECK_NAMES.mustNotClaim);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /命中了禁述项：「会阻塞等待 fence」第 1 处/);
  assert.equal(result.pass, false);
});

// ---------------------------------------------------------------------------
// 3.1 mustNotClaim 的新判据：完整断言 + 否定检测（用户 2026-11-27 裁定）
// ---------------------------------------------------------------------------

/** 只测 mustNotClaim 一项：构造 L2 输入（四个字段合起来够放下长正文，schema 不抢戏）。 */
function mustNotClaimOf(body: string, claims: string[]): CheckOutcome {
  const result = checkRules({
    fields: { what: body, why: '为什么', trap: '隐患', note: '备注' },
    terms: [],
    layer: 'L2',
    source: TWO_FUNCS,
    line: 2,
    bodyRange: { startLine: 1, endLine: 4 },
    symbolName: 'First',
    expect: { mustMention: [], mustNotClaim: claims, riskHints: [] },
  });
  return check(result, CHECK_NAMES.mustNotClaim);
}

test('mustNotClaim: 「它不在主线程执行」不判违规（被否定的正确表述）', () => {
  const outcome = mustNotClaimOf('它不在主线程执行', ['在主线程执行']);
  assert.equal(outcome.pass, true, outcome.detail);
});

test('mustNotClaim: 「它在主线程执行」判违规', () => {
  const outcome = mustNotClaimOf('它在主线程执行', ['在主线程执行']);
  assert.equal(outcome.pass, false, outcome.detail);
  assert.match(outcome.detail, /在主线程执行/);
  assert.match(outcome.detail, /第 1 处/);
});

test('mustNotClaim: 「并非在主线程执行」不判违规', () => {
  assert.equal(mustNotClaimOf('并非在主线程执行', ['在主线程执行']).pass, true);
});

test('mustNotClaim: 「没有在主线程执行」不判违规', () => {
  assert.equal(mustNotClaimOf('没有在主线程执行', ['在主线程执行']).pass, true);
});

test('mustNotClaim: 同一 claim 既有被否定的一次、又有未被否定的一次 → 仍判违规', () => {
  const outcome = mustNotClaimOf(
    '它不在主线程执行，但旧实现确实在主线程执行',
    ['在主线程执行'],
  );
  assert.equal(outcome.pass, false, outcome.detail);
  // detail 应点出未被否定的那一处（第 2 处），且不把第 1 处（被否定）算作命中。
  assert.match(outcome.detail, /第 2 处/);
  assert.doesNotMatch(outcome.detail, /第 1 处/);
});

test('mustNotClaim: 正文开头就是否定词、窗口不足 6 字符 → 不判违规', () => {
  // 位置 0：窗口为空；位置 1（「在」前只有「不」）：窗口 = ['不']。
  assert.equal(mustNotClaimOf('不在主线程执行', ['在主线程执行']).pass, true);
});

test('mustNotClaim: 窗口外的否定词（第 7 个字符及更远）→ 仍判违规', () => {
  // 否定词「不」在 claim 前第 7 个字符（下标 0），窗口 [下标 1,6] 只有「，其实它确实」，
  // 不含否定词 → 必须判违规，证明窗口是 6 不是无限。
  const outcome = mustNotClaimOf('不，其实它确实在主线程执行', ['在主线程执行']);
  assert.equal(outcome.pass, false, outcome.detail);
});

test('mustNotClaim: 窗口内否定词在任意位置都算（不要求以否定词开头）', () => {
  // claim 前 3 个字符是「它确实不」，否定词「不」在窗口末尾。
  assert.equal(mustNotClaimOf('它确实不在主线程执行', ['在主线程执行']).pass, true);
});

test('mustNotClaim: 窗口以字符（code point）为单位，emoji 不会被拦腰截断', () => {
  // claim 在 code point 下标 5，前 6 个字符窗口 = 「不😀😀😀它」，含「不」→ 不判违规。
  // 若按 UTF-16 码元取窗口（claim 的码元下标 8，窗口从码元 2 起），窗口会从代理对中间
  // 起切、只剩「😀😀它」，丢掉「不」→ 误判违规。这条用例能区分两种口径。
  assert.equal(mustNotClaimOf('不😀😀😀它在主线程执行', ['在主线程执行']).pass, true);
});

test('mustNotClaim: 空 claim 数组 → pass 且 detail 说明跳过', () => {
  const outcome = mustNotClaimOf('它不在主线程执行', []);
  assert.equal(outcome.pass, true);
  assert.match(outcome.detail, /跳过/);
});

// --- 回归：否定字落在更长实词里（NOT_A_NEGATION），必须仍判违规 ---
//
// 这三条是防止将来有人把 NOT_A_NEGATION 排除表删掉的守卫：没有排除表时，「非常」的「非」、
// 「不少」的「不」、「未来」的「未」会被当成否定词，导致明显的错误陈述被静默放行（漏报）。
// 漏报比误杀更危险——误杀看得见（正确解释被冤枉），漏报看不见（错解释过关）。

test('mustNotClaim 回归: 「非常明确它在主线程执行」必须判违规（「非常」里的「非」不是否定）', () => {
  const outcome = mustNotClaimOf('非常明确它在主线程执行', ['在主线程执行']);
  assert.equal(outcome.pass, false, outcome.detail);
});

test('mustNotClaim 回归: 「不少情况它在主线程执行」必须判违规（「不少」里的「不」不是否定）', () => {
  const outcome = mustNotClaimOf('不少情况它在主线程执行', ['在主线程执行']);
  assert.equal(outcome.pass, false, outcome.detail);
});

test('mustNotClaim 回归: 「未来会在主线程执行」必须判违规（「未来」里的「未」不是否定）', () => {
  const outcome = mustNotClaimOf('未来会在主线程执行', ['在主线程执行']);
  assert.equal(outcome.pass, false, outcome.detail);
});

test('mustNotClaim: 其余排除表条目（不断/不同/不仅/不但/不过/除非/莫非/没有关系）都不算否定', () => {
  for (const body of [
    '不断在主线程执行',
    '不同分支都在主线程执行',
    '不仅它在主线程执行',
    '不但它在主线程执行',
    '不过它在主线程执行',
    '除非它在主线程执行',
    '莫非它在主线程执行',
    '没有关系，它在主线程执行',
  ]) {
    assert.equal(mustNotClaimOf(body, ['在主线程执行']).pass, false, `${body} 应判违规`);
  }
});

test('mustNotClaim: 实词被排除后，紧跟其后的真否定仍然算（「非常不在主线程执行」放行）', () => {
  // 若排除逻辑写成「附近出现实词就算排除」，「不」会被「非常」连带排除 → 误杀。
  assert.equal(mustNotClaimOf('非常不在主线程执行', ['在主线程执行']).pass, true);
  assert.equal(mustNotClaimOf('不但不在主线程执行', ['在主线程执行']).pass, true);
});

// --- 回归：否定词与 claim 跨句（中间夹句读且间隔 ≥2 字），不算否定 ---

test('mustNotClaim: 否定词在上一句（「不。它在主线程执行」）→ 仍判违规', () => {
  assert.equal(mustNotClaimOf('不。它在主线程执行', ['在主线程执行']).pass, false);
  assert.equal(mustNotClaimOf('不，它在主线程执行', ['在主线程执行']).pass, false);
});

test('mustNotClaim: 紧邻的否定词永远算否定（中间无标点），不受句读规则影响', () => {
  for (const body of [
    '它不在主线程执行',
    '它确实不在主线程执行',
    '并非在主线程执行',
    '没有在主线程执行',
  ]) {
    assert.equal(mustNotClaimOf(body, ['在主线程执行']).pass, true, `${body} 应放行`);
  }
});

// --- 裁定 47：排除表补 8 个词（实词 6 + 副词/语气词 2），每个一条守卫 ---
//
// 这一组是「观察哨」的回归钉：删掉排除表或改坏「被完整包住」的判定，这 8 条立刻变红。
// 但注意：排除表按定义必漏（见契约 §3.5「已知限制」），这 8 条全绿**不证明**判据完备。

test('mustNotClaim 裁定47: 「不良情况它在主线程执行」必须判违规（「不良」是实词）', () => {
  assert.equal(mustNotClaimOf('不良情况它在主线程执行', ['在主线程执行']).pass, false);
});

test('mustNotClaim 裁定47: 「不免让人以为它在主线程执行」必须判违规（「不免」是实词）', () => {
  assert.equal(mustNotClaimOf('不免让人以为它在主线程执行', ['在主线程执行']).pass, false);
});

test('mustNotClaim 裁定47: 「不禁让人以为它在主线程执行」必须判违规（「不禁」是实词）', () => {
  assert.equal(mustNotClaimOf('不禁让人以为它在主线程执行', ['在主线程执行']).pass, false);
});

test('mustNotClaim 裁定47: 「殊不知它在主线程执行」必须判违规（「殊不知」是实词）', () => {
  assert.equal(mustNotClaimOf('殊不知它在主线程执行', ['在主线程执行']).pass, false);
});

test('mustNotClaim 裁定47: 「未尝它在主线程执行」必须判违规（「未尝」是实词）', () => {
  assert.equal(mustNotClaimOf('未尝它在主线程执行', ['在主线程执行']).pass, false);
});

test('mustNotClaim 裁定47: 「未尝不可在主线程执行」必须判违规，且长词优先不被拆成「未尝」', () => {
  const outcome = mustNotClaimOf('未尝不可在主线程执行', ['在主线程执行']);
  assert.equal(outcome.pass, false, outcome.detail);
});

test('mustNotClaim 裁定47: 「不得不说它在主线程执行」必须判违规（「不得不」否定的是别的谓词）', () => {
  assert.equal(mustNotClaimOf('不得不说它在主线程执行', ['在主线程执行']).pass, false);
});

test('mustNotClaim 裁定47: 「不巧它在主线程执行」必须判违规（「不巧」是副词）', () => {
  assert.equal(mustNotClaimOf('不巧它在主线程执行', ['在主线程执行']).pass, false);
});

test('mustNotClaim 裁定47: 「不得不」不连带吃掉紧邻的真否定（「不得不承认它不在主线程执行」放行）', () => {
  // 正文：不(0)得(1)不(2)承(3)认(4)它(5)不(6)在(7)…
  // 「不得不」只包住前两处「不」（下标 0、2）；下标 6 的「不」与 claim 紧邻，
  // 既不落入「不得不」也不跨句，必须被认作否定。若排除逻辑按「附近有实词就排除」写，
  // 下标 6 的「不」会被连带排除 → 正确表述被误杀。
  assert.equal(mustNotClaimOf('不得不承认它不在主线程执行', ['在主线程执行']).pass, true);
  // 跨句规则在「不得不」存在时同样成立：否定词在上一句 → 仍判违规。
  assert.equal(mustNotClaimOf('不得不承认。它在主线程执行', ['在主线程执行']).pass, false);
  // 「不得不」在 claim 前、且后面没有真否定时，claim 是断言 → 判违规。
  assert.equal(mustNotClaimOf('它不得不在主线程执行', ['在主线程执行']).pass, false);
});

// --- 裁定 49：后置否定前瞻（8 句必须 PASS，C 项陷阱必须 FIRE）--------------
//
// 前置窗口看不到「否定在后」的写法，裁定 49 前这 8 句 8/8 全被误杀（正确表述判违规）。
// 后置前瞻只做固定搭配的字面匹配，不做句法分析。

test('mustNotClaim 裁定49: 「与后处理特效无关」→ 不判违规（否定在 claim 之后）', () => {
  const outcome = mustNotClaimOf('它是 Prepare 阶段的收尾，与后处理特效无关。', ['后处理特效']);
  assert.equal(outcome.pass, true, outcome.detail);
});

test('mustNotClaim 裁定49: 「跟后处理特效没有关系」→ 不判违规', () => {
  assert.equal(mustNotClaimOf('它是收尾，跟后处理特效没有关系。', ['后处理特效']).pass, true);
});

test('mustNotClaim 裁定49: 「后处理特效并非它的职责」→ 不判违规', () => {
  assert.equal(mustNotClaimOf('这是收尾阶段，后处理特效并非它的职责。', ['后处理特效']).pass, true);
});

test('mustNotClaim 裁定49: 「在主线程执行不在它的范围内」→ 不判违规（两段式搭配）', () => {
  assert.equal(mustNotClaimOf('它属于渲染线程，在主线程执行不在它的范围内。', ['在主线程执行']).pass, true);
});

test('mustNotClaim 裁定49: 「是物理屏？不是」→ 不判违规（反问句）', () => {
  assert.equal(mustNotClaimOf('它创建的是虚拟屏，是物理屏？不是。', ['是物理屏']).pass, true);
});

test('mustNotClaim 裁定49: 「可以拷贝构造？不能」→ 不判违规（反问句）', () => {
  assert.equal(mustNotClaimOf('它禁止拷贝构造，可以拷贝构造？不能。', ['可以拷贝构造']).pass, true);
});

test('mustNotClaim 裁定49: 「带返回值的是另一个宏」→ 不判违规', () => {
  assert.equal(mustNotClaimOf('它不返回任何值，带返回值的是另一个宏。', ['带返回值']).pass, true);
});

test('mustNotClaim 裁定49: 「与创建物理屏的另一个接口是两回事」→ 不判违规', () => {
  assert.equal(
    mustNotClaimOf('它只创建虚拟屏，与创建物理屏的另一个接口是两回事。', ['创建物理屏']).pass,
    true,
  );
});

test('mustNotClaim 裁定49 C 项陷阱: 「它是后处理特效，与渲染无关」必须判违规', () => {
  // 后置前瞻最容易写错的地方：这里 claim 被断言，「与渲染无关」否定的是别的东西。
  // 若把「窗口内任意位置出现后置否定短语」当作已否定，这句会被误放行。
  const outcome = mustNotClaimOf('它是后处理特效，与渲染无关。', ['后处理特效']);
  assert.equal(outcome.pass, false, outcome.detail);
});

test('mustNotClaim 裁定49 C 项陷阱: 无任何否定的断言仍判违规', () => {
  assert.equal(mustNotClaimOf('它是图像后处理特效的入口。', ['后处理特效']).pass, false);
});

test('mustNotClaim 裁定49: 「它是物理屏，不是虚拟屏」必须判违规（逗号引导，不是反问）', () => {
  // 「不是」按 question 模式要求引导只有反问标点；这里是 `，` 引导 → 不算反问 → claim 是断言。
  assert.equal(mustNotClaimOf('它是物理屏，不是虚拟屏。', ['是物理屏']).pass, false);
});

test('mustNotClaim 裁定49: 「范围内」单独出现不算否定（避免误放行）', () => {
  assert.equal(mustNotClaimOf('它在一定范围内执行。', ['在一定范围']).pass, false);
});

test('mustNotClaim 裁定49: 后置窗口上限的守门用例（窗口放大到 11 时这句会变成假阴性）', () => {
  // 实测：POST_CLAIM_LOOKAHEAD_CHARS 取 6/7/8/9/10 时本句正确 FIRE，取 11 起变 PASS。
  // 原因：「两回事」落在 11 字窗口内，引导「，与创建虚拟屏是」被 any 模式放行。
  // 它是把窗口钉在 10 的那条用例——**不要为了让别的句子过而放大窗口**。
  assert.equal(mustNotClaimOf('它创建物理屏，与创建虚拟屏是两回事。', ['创建物理屏']).pass, false);
});

test('mustNotClaim 裁定49 B 项不退化: 裁定 47 的核心放行 4 句仍放行', () => {
  for (const body of [
    '它不在主线程执行',
    '它确实不在主线程执行',
    '并非在主线程执行',
    '没有在主线程执行',
  ]) {
    assert.equal(mustNotClaimOf(body, ['在主线程执行']).pass, true, `${body} 应放行`);
  }
});

test('mustNotClaim 裁定49 B 项不退化: 裁定 47 的真错句 6 句仍判违规', () => {
  for (const body of [
    '非常明确它在主线程执行',
    '不少情况它在主线程执行',
    '不断在主线程执行',
    '不同分支都在主线程执行',
    '不仅它在主线程执行',
    '未来会在主线程执行',
  ]) {
    assert.equal(mustNotClaimOf(body, ['在主线程执行']).pass, false, `${body} 应判违规`);
  }
});

test('expect: mustMention 全部未命中 → 判失败', () => {
  const result = checkRules(
    l1({
      fields: { what: '把新帧丢掉', why: '避免画面闪动' },
      expect: { mustMention: ['冻结', '缓冲区', '释放'], mustNotClaim: [], riskHints: [] },
    }),
  );
  const outcome = check(result, CHECK_NAMES.mustMention);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /未提及任何必须提到的关键词/);
});

test('expect: mustMention 命中一条即通过（弱约束）', () => {
  const result = checkRules(
    l1({
      fields: { what: '把新帧丢掉', why: '冻结期间不刷新画面' },
      expect: { mustMention: ['冻结', '缓冲区'], mustNotClaim: [], riskHints: [] },
    }),
  );
  const outcome = check(result, CHECK_NAMES.mustMention);
  assert.equal(outcome.pass, true, outcome.detail);
  assert.match(outcome.detail, /命中 1\/2/);
});

test('expect: mustMention 全未命中 → detail 同时列出关键词候选（区分跑题与换词）', () => {
  const result = checkRules(
    l1({
      fields: { what: '把新帧丢掉', why: '冻结期间不刷新画面' },
      expect: { mustMention: ['缓冲区', '释放'], mustNotClaim: [], riskHints: [] },
    }),
  );
  const outcome = check(result, CHECK_NAMES.mustMention);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /未提及任何必须提到的关键词/);
  assert.match(outcome.detail, /正文实际出现的关键词候选/);
  // 正文里的中文片段应被列出（≥4 连续汉字）。
  assert.match(outcome.detail, /冻结期间不刷新画面|影/);
});

test('expect: mustMention 全未命中且正文候选不足 4 字 → 退化为正文前 80 字', () => {
  const result = checkRules(
    l1({
      fields: { what: '坏', why: '糟' },
      expect: { mustMention: ['冻结'], mustNotClaim: [], riskHints: [] },
    }),
  );
  const outcome = check(result, CHECK_NAMES.mustMention);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /正文前 80 字/);
});

test('expect: 未提供 expect 时两项仍出现且按通过计（报告行对齐）', () => {
  const result = checkRules(l1());
  assert.equal(check(result, CHECK_NAMES.mustNotClaim).pass, true);
  assert.equal(check(result, CHECK_NAMES.mustMention).pass, true);
  assert.match(check(result, CHECK_NAMES.mustMention).detail, /跳过/);
});

// ---------------------------------------------------------------------------
// 4. 未解释专名（01 §7.3 ②）
// ---------------------------------------------------------------------------

test('专名: L0 一个未解释专名 → 失败（阈值 0）', () => {
  // 专名后只有 3 个连续汉字（< 6），按规则 3 的兜底判据仍属「只点名」。
  const result = checkRules({
    fields: { text: 'RenderService 很关键。' },
    terms: [],
    layer: 'L0',
    source: TWO_FUNCS,
    line: 2,
    bodyRange: { startLine: 1, endLine: 4 },
    symbolName: 'First',
  });
  assert.equal(result.properNouns.total, 1);
  assert.deepEqual(result.properNouns.unexplained, ['RenderService']);
  assert.equal(result.properNouns.threshold, 0);
  assert.equal(result.properNouns.pass, false);
});

test('专名: L1 一个未解释专名 → 通过（阈值 1）', () => {
  const result = checkRules(
    l1({ fields: { what: 'RenderService 负责送画面', why: '不送就不显示' } }),
  );
  assert.equal(result.properNouns.unexplained.length, 1);
  assert.equal(result.properNouns.threshold, 1);
  assert.equal(result.properNouns.pass, true);
});

test('专名: L1 两个未解释专名 → 失败（超过阈值 1）', () => {
  const result = checkRules(
    l1({
      fields: { what: 'RenderService 和 RSSurfaceHandler 一起工作', why: '不送就不显示' },
      symbolName: 'First',
    }),
  );
  // RSSurfaceHandler 不在源码里，标识符检查也会失败；这里只断言专名项。
  assert.deepEqual(result.properNouns.unexplained, ['RenderService', 'RSSurfaceHandler']);
  assert.equal(result.properNouns.pass, false);
  const outcome = check(result, CHECK_NAMES.properNouns);
  assert.match(outcome.detail, /分子 2 \/ 分母 2/);
});

test('专名: 同一个未解释专名出现 3 次只算 1 次未解释', () => {
  const text = 'RenderService 很重要。RenderService 会刷新。RenderService 还会合成。';
  const stats = analyzeProperNouns(text, { symbolName: 'x', glossaryTerms: [] });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.unexplained, ['RenderService']);
});

test('专名: 同句括号解释 → 不计未解释', () => {
  const stats = analyzeProperNouns('Foo（负责管理绘制节点）会刷新屏幕。', {
    symbolName: 'x',
    glossaryTerms: [],
  });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.unexplained, []);
});

test('专名: 「，用来…」形式算已解释', () => {
  const stats = analyzeProperNouns('Foo，用来把绘制节点排好序。', { symbolName: 'x', glossaryTerms: [] });
  assert.deepEqual(stats.unexplained, []);
});

test('专名: 「，即…」形式算已解释', () => {
  const stats = analyzeProperNouns('HGM，即统一内存管理。', { symbolName: 'x', glossaryTerms: [] });
  assert.deepEqual(stats.unexplained, []);
});

test('专名: 跨句解释不算同句（Foo 很重要。它负责…）', () => {
  const stats = analyzeProperNouns('Foo 很重要。它负责管理绘制节点。', {
    symbolName: 'x',
    glossaryTerms: [],
  });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.unexplained, ['Foo']);
});

// ── 规则 3 第三形式「同句 ≥6 个连续汉字」的 5 条裁定用例（2026-11-27 指挥官裁定）──

test('专名（裁定 3-1）: `Foo，它负责管理绘制节点。` → 同句 9 个连续汉字，算已解释', () => {
  const stats = analyzeProperNouns('Foo，它负责管理绘制节点。', { symbolName: 'x', glossaryTerms: [] });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.unexplained, []);
});

test('专名（裁定 3-2）: `Foo 很重要。` → 只有 3 个连续汉字，仍计未解释', () => {
  const stats = analyzeProperNouns('Foo 很重要。', { symbolName: 'x', glossaryTerms: [] });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.unexplained, ['Foo']);
});

test('专名（裁定 3-3）: `Foo 是渲染服务。` → 只有 5 个连续汉字，仍计未解释（偏严，可接受）', () => {
  const stats = analyzeProperNouns('Foo 是渲染服务。', { symbolName: 'x', glossaryTerms: [] });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.unexplained, ['Foo']);
});

test('专名（裁定 3-4）: `Foo 很重要，它负责管理绘制节点。` → 后半段 9 字，算已解释', () => {
  const stats = analyzeProperNouns('Foo 很重要，它负责管理绘制节点。', {
    symbolName: 'x',
    glossaryTerms: [],
  });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.unexplained, []);
});

test('专名（裁定 3-5）: `Foo 很重要。它负责管理绘制节点。` → 解释在下一句，跨句不算', () => {
  const stats = analyzeProperNouns('Foo 很重要。它负责管理绘制节点。', {
    symbolName: 'x',
    glossaryTerms: [],
  });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.unexplained, ['Foo']);
});

test('专名: 括号里没有汉字（纯英文）不算解释', () => {
  const stats = analyzeProperNouns('Foo（note）会刷新。', { symbolName: 'x', glossaryTerms: [] });
  assert.deepEqual(stats.unexplained, ['Foo']);
});

test('专名: 括号里出现的专名本身也进专名池（01 §7.3 ② 未豁免括号内容）', () => {
  const stats = analyzeProperNouns('Foo（RS）会刷新。', { symbolName: 'x', glossaryTerms: [] });
  assert.equal(stats.total, 2);
  assert.deepEqual(stats.unexplained, ['Foo', 'RS']);
});

test('专名: 黑名单 RS 即使只有两个大写字母也进专名池', () => {
  assert.ok(PROPER_NOUN_BLACKLIST.includes('RS'));
  // 专名后只有 3 个连续汉字（「很关键」），兜底判据不成立 → 计未解释。
  const stats = analyzeProperNouns('RS 很关键。', {
    symbolName: 'x',
    glossaryTerms: [],
  });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.unexplained, ['RS']);
});

test('专名: 黑名单 RS 后紧跟括号注也算已解释', () => {
  const stats = analyzeProperNouns('RS（渲染服务）负责把绘制结果交给屏幕。', {
    symbolName: 'x',
    glossaryTerms: [],
  });
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.unexplained, []);
});

test('专名: 豁免 symbolName 自身', () => {
  const stats = analyzeProperNouns('ConsumeFrozenSurfaceBuffers 会丢掉新帧。', {
    symbolName: 'ConsumeFrozenSurfaceBuffers',
    glossaryTerms: [],
  });
  assert.equal(stats.total, 0);
  assert.deepEqual(stats.unexplained, []);
});

test('专名: 豁免 glossaryTerms（大小写不敏感）', () => {
  const stats = analyzeProperNouns('Vsync 决定什么时候画。', {
    symbolName: 'x',
    glossaryTerms: ['vsync'],
  });
  assert.equal(stats.total, 0);
});

test('专名: 中文、标点、普通英文单词、小驼峰都不参与', () => {
  const stats = analyzeProperNouns('这里调用 newFrame() 并把它送出去，ok。', {
    symbolName: 'x',
    glossaryTerms: [],
  });
  assert.equal(stats.total, 0);
});

test('专名: 空正文 total=0、ratio=0、按通过处理', () => {
  const result = checkRules(l1({ fields: { what: '', why: '' } }));
  assert.equal(result.properNouns.total, 0);
  assert.equal(result.properNouns.ratio, 0);
  assert.equal(result.properNouns.pass, true);
});

test('专名: 分号切句 —— Foo；它负责… 的后半句解释不算同句', () => {
  const stats = analyzeProperNouns('Foo；它负责管理绘制节点。', { symbolName: 'x', glossaryTerms: [] });
  assert.deepEqual(stats.unexplained, ['Foo']);
});

test('专名: 跨字段的两半句不同句（what 点名、why 解释）', () => {
  const result = checkRules(
    l1({ fields: { what: 'RenderService 会刷新屏幕', why: '它负责把绘制结果送上屏' } }),
  );
  assert.deepEqual(result.properNouns.unexplained, ['RenderService']);
});

// ---------------------------------------------------------------------------
// 5. 禁用词（05 §5.2 第一层）
// ---------------------------------------------------------------------------

test('禁用词: 出现「作为AI」→ 判失败', () => {
  const result = checkRules(l1({ fields: { what: '作为AI，我可以解释这段代码', why: '用于刷新' } }));
  const outcome = check(result, CHECK_NAMES.forbidden);
  assert.equal(outcome.pass, false);
  assert.match(outcome.detail, /作为AI/);
  assert.equal(result.pass, false);
});

test('禁用词: 出现「根据您提供的代码」→ 判失败', () => {
  const result = checkRules(
    l1({ fields: { what: '根据您提供的代码，它负责刷新', why: '用于刷新' } }),
  );
  assert.equal(check(result, CHECK_NAMES.forbidden).pass, false);
});

test('禁用词: 干净正文 → 通过', () => {
  assert.equal(check(checkRules(l1()), CHECK_NAMES.forbidden).pass, true);
});

// ---------------------------------------------------------------------------
// 6. 整体形状
// ---------------------------------------------------------------------------

test('checkRules: 检查项顺序固定（报告按此对齐）', () => {
  const result = checkRules(l1());
  assert.deepEqual(
    result.checks.map((c) => c.name),
    [
      CHECK_NAMES.schema,
      CHECK_NAMES.properNouns,
      CHECK_NAMES.identifiers,
      CHECK_NAMES.forbidden,
      CHECK_NAMES.mustNotClaim,
      CHECK_NAMES.mustMention,
    ],
  );
});

test('checkRules: pass = 所有 checks 都 pass', () => {
  const ok = checkRules(l1());
  assert.equal(ok.pass, ok.checks.every((c) => c.pass));
  const bad = checkRules(l1({ fields: { what: '我无法解释', why: '不知道' } }));
  assert.equal(bad.pass, false);
});

test('阈值常量: 与 01 §7.3 ② 规则 7 一致', () => {
  assert.deepEqual(UNEXPLAINED_NOUN_THRESHOLDS, { L0: 0, L1: 1, L2: 3, L3: 5, L4: 5 });
});

test('L2–L4: 字段集合取自 FIELD_CHAR_LIMITS（各层合法样本通过 schema）', () => {
  const source = TWO_FUNCS;
  const range = { startLine: 1, endLine: 4 };
  const l2 = checkRules({
    fields: { what: '做什么', why: '为什么', trap: '隐患', note: '备注' },
    terms: [],
    layer: 'L2',
    source,
    line: 2,
    bodyRange: range,
    symbolName: 'First',
  });
  assert.equal(check(l2, CHECK_NAMES.schema).pass, true);

  const l3 = checkRules({
    fields: { upstream: '谁调它', itself: '它做什么', downstream: '它调谁' },
    terms: [],
    layer: 'L3',
    source,
    line: 2,
    bodyRange: range,
    symbolName: 'First',
  });
  assert.equal(check(l3, CHECK_NAMES.schema).pass, true);

  const l4 = checkRules({
    fields: { answer: '答' },
    terms: [],
    layer: 'L4',
    source,
    line: 2,
    bodyRange: range,
    symbolName: 'First',
  });
  assert.equal(check(l4, CHECK_NAMES.schema).pass, true);
});

test('标识符存在性: 注入 syntax 且不给 bodyRange → 用 findSymbolAt 推断符号体行范围（S3）', async () => {
  const { initSyntax } = await import('../../../src/core/parse/treesitter.ts');
  const syntax = await initSyntax(process.cwd());
  try {
    const result = checkRules(
      l1({
        fields: { what: '调用 DoSomethingTotallyFake 清理', why: '为了收尾' },
        bodyRange: undefined,
        syntax,
        relPath: 'sample.cpp',
      }),
    );
    const outcome = check(result, CHECK_NAMES.identifiers);
    // 第 2 行落在 First 里（L1–L4），DoSomethingTotallyFake 在 Second 里 → 找不到。
    assert.equal(outcome.pass, false, outcome.detail);
    assert.match(outcome.detail, /findSymbolAt/);
    assert.deepEqual(result.unknownIdentifiers, ['DoSomethingTotallyFake']);
  } finally {
    syntax.dispose();
  }
});

// ---------------------------------------------------------------------------
// 7. 真实样本端到端（数据集 + 真实副本 + 真实 tree-sitter）
//
// 数据集与真实源码副本由本地测试环境提供。缺少语料时跳过这组端到端规则测试。
// ---------------------------------------------------------------------------

/** `v1.dev.jsonl` 里本文件用到的字段（其余字段与本测试无关）。 */
interface DevSample {
  id: string;
  file: string;
  line: number;
  rangeHint: string;
  modelOutput: string;
  expect: RuleExpect;
}

const DEV_SET_PATH = join(process.cwd(), 'eval', 'sets', 'v1.dev.jsonl');
const SAMPLES_PREFIX = 'eval/fixtures/samples/';

/** 读数据集第一行样本。存在的样本必须通过结构检查。 */
function loadFirstDevSample(t: TestContext): DevSample | null {
  if (!existsSync(DEV_SET_PATH)) {
    t.skip('真实项目数据集未配置');
    return null;
  }
  const firstLine = readFileSync(DEV_SET_PATH, 'utf8')
    .split('\n')
    .find((line) => line.trim() !== '');
  assert.ok(firstLine !== undefined, `${DEV_SET_PATH} 里没有任何样本行`);
  const sample = JSON.parse(firstLine) as DevSample;
  assert.ok(typeof sample.id === 'string' && sample.id !== '', '样本缺少 id');
  assert.ok(
    typeof sample.file === 'string' && sample.file.startsWith(SAMPLES_PREFIX),
    `样本 ${sample.id} 的 file 必须在 ${SAMPLES_PREFIX} 下，实际 ${String(sample.file)}`,
  );
  assert.ok(
    typeof sample.modelOutput === 'string' && sample.modelOutput !== '',
    `样本 ${sample.id} 缺少 modelOutput，无法做真实样本规则检查`,
  );
  assert.ok(Number.isInteger(sample.line) && sample.line >= 1, `样本 ${sample.id} 的 line 不合法`);
  if (!existsSync(join(process.cwd(), sample.file))) {
    t.skip(`样本 ${sample.id} 的副本文件缺失，跳过（不因此失败）：${sample.file}`);
    return null;
  }
  return sample;
}

/** 按字段集合反推层（与 `scripts/verify-eval-dataset.mjs` 的 inferLayer 同一口径）。 */
function inferLayer(fields: Record<string, string>): RuleCheckInput['layer'] {
  const keys = Object.keys(fields)
    .filter((key) => key !== 'terms')
    .sort()
    .join(',');
  for (const [layer, limits] of Object.entries(FIELD_CHAR_LIMITS)) {
    if (Object.keys(limits).sort().join(',') === keys) {
      return layer as RuleCheckInput['layer'];
    }
  }
  throw new Error(`modelOutput 的字段集合 ${keys} 不匹配任何内容层`);
}

/** 解析样本的 modelOutput（原始 JSON 文本），得到 fields / terms。 */
function sampleOutput(sample: DevSample): { fields: Record<string, string>; terms: string[] } {
  const raw = JSON.parse(sample.modelOutput) as Record<string, unknown>;
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'terms') fields[key] = typeof value === 'string' ? value : String(value ?? '');
  }
  const terms = Array.isArray(raw['terms']) ? (raw['terms'] as string[]) : [];
  return { fields, terms };
}

/**
 * 用真实副本 + 真实 tree-sitter 组装一条 `RuleCheckInput`：
 * 读副本 → 按样本 `line` 用 `findSymbolAt` 定位符号 → 取符号体行范围作 `bodyRange`。
 * `fieldOverrides` 在样本自己的 fields 上做**局部覆盖**（负向用例注入幻觉标识符时用），
 * 其余字段保持样本原样，避免 schema 因缺字段先失败而掩盖标识符检查。
 */
function realSampleInput(
  sample: DevSample,
  syntax: SyntaxHandle,
  fieldOverrides: Record<string, string> = {},
): RuleCheckInput {
  const source = readFileSync(join(process.cwd(), sample.file), 'utf8');
  const tree = syntax.parse(source, sample.file);
  assert.ok(tree !== null, `副本 ${sample.file} 无法被 tree-sitter 解析（语言不受支持？）`);
  const symbol = findSymbolAt(tree.rootNode, source, sample.line);
  assert.ok(symbol !== null, `样本 ${sample.id} 第 ${sample.line} 行定位不到符号`);
  const output = sampleOutput(sample);
  const fields = { ...output.fields, ...fieldOverrides };
  return {
    fields,
    terms: output.terms,
    layer: inferLayer(output.fields),
    source,
    line: sample.line,
    bodyRange: { startLine: symbol.startLine, endLine: symbol.endLine },
    symbolName: symbol.name,
    expect: sample.expect,
    syntax,
    relPath: sample.file,
  };
}

/** `detail` 形如「N 个标识符在源码 …内均能找到」；取 N 用于防「0 个标识符的空通过」。 */
function identifierCount(outcome: CheckOutcome): number {
  const match = /^(\d+) 个标识符/.exec(outcome.detail);
  assert.ok(match !== null, `标识符检查的 detail 格式不符：${outcome.detail}`);
  return Number(match[1]);
}

test('真实样本: v1.dev.jsonl 第一条的 modelOutput 能过标识符存在性检查', async (t) => {
  const sample = loadFirstDevSample(t);
  if (sample === null) return;

  const { initSyntax } = await import('../../../src/core/parse/treesitter.ts');
  const syntax = await initSyntax(process.cwd());
  try {
    const input = realSampleInput(sample, syntax);
    // 符号定位与样本记录一致（rangeHint 是「期望命中的符号名」）。
    assert.equal(input.symbolName, sample.rangeHint, `第 ${sample.line} 行定位到 ${input.symbolName}`);
    assert.ok(input.bodyRange !== undefined, '应已从 findSymbolAt 取得符号体行范围');

    const result = checkRules(input);
    const outcome = check(result, CHECK_NAMES.identifiers);
    assert.equal(outcome.pass, true, outcome.detail);
    assert.ok(identifierCount(outcome) > 0, '样本正文没提到任何标识符，本用例会变成空通过');
    assert.deepEqual(result.unknownIdentifiers, []);
    // schema 也应由这份真实输出原样通过（modelOutput 是录制下来的合格输出）。
    assert.equal(check(result, CHECK_NAMES.schema).pass, true, check(result, CHECK_NAMES.schema).detail);
  } finally {
    syntax.dispose();
  }
});

test('真实样本负向: 在 what 里注入不存在的符号 → 标识符存在性必须判失败并点名', async (t) => {
  const sample = loadFirstDevSample(t);
  if (sample === null) return;

  const { initSyntax } = await import('../../../src/core/parse/treesitter.ts');
  const syntax = await initSyntax(process.cwd());
  const hallucinated = 'ThisSymbolDoesNotExistAnywhere';
  try {
    const clean = realSampleInput(sample, syntax);
    // 先证明这个名字确实不在整份副本里，负向用例才有意义。
    assert.equal(clean.source.includes(hallucinated), false, `副本 ${sample.file} 里竟含有 ${hallucinated}`);

    // 只替换 what：保留样本自己的 why/expect，让差异只来自注入的名字。
    const dirty = realSampleInput(sample, syntax, {
      what: `调用 ${hallucinated} 来完成这一帧的调度。`,
    });
    // 注入后的 what 仍须满足 L1 schema（否则失败原因会被 schema 抢走）。
    assert.equal(check(checkRules(dirty), CHECK_NAMES.schema).pass, true);

    const result = checkRules(dirty);
    const outcome = check(result, CHECK_NAMES.identifiers);
    assert.equal(outcome.pass, false, '注入不存在的符号后标识符检查仍通过，说明它没有真在检查');
    assert.match(outcome.detail, new RegExp(hallucinated));
    assert.deepEqual(result.unknownIdentifiers, [hallucinated]);
  } finally {
    syntax.dispose();
  }
});
