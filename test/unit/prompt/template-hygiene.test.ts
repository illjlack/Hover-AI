/**
 * 模板卫生：渲染出的 prompt 里**不得出现写给编辑者的批注**。
 *
 * 背景：`L0_TEMPLATE` / `L1_TEMPLATE` 是逐字照抄 `01-content-layers.md` §2.1 /
 * §2.2 的 user 段（契约 §4.3）。设计文档的模板块曾混进两类批注：
 *   1. 指向文档章节的说明（`← 13 个取值见 §2.6 …`、`§7.3 ②`）；
 *   2. 给评审脚本看的计分规则（`只点名不解释才算未解释专名，L1 阈值 1`）。
 * 逐字照抄会把它们原样发给模型——既是噪声、白烧 token，第 2 类还等于告诉模型
 * "怎么表演能得分"，反而拉低真实质量。
 *
 * 这里断言的是**不变量**（"不含批注痕迹"），不是"等于某个完整字符串"：后者一改
 * 模板就碎，前者才守得住真正要守的东西。断言用的是真实 `buildExplainPrompt` 与
 * 真实模板，不复制任何模板文本进来。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildExplainPrompt } from '../../../src/core/prompt/explain.ts';
import type { SymbolContext } from '../../../src/core/types.ts';

/**
 * 批注痕迹的特征串。任一出现即说明有编辑批注漏进了 prompt。
 *
 * - `←`：设计文档里给编辑者看的行内批注标记（`种类：… ← 说明`）。
 * - `§2.6` / `§7.3`：指向设计文档章节的引用，模型读不懂也没有用途。
 * - `不要把它们归到`：变量的取值归类说明，是给实现者的提醒。
 * - `计分对象`：评审规则（§7.3 ②）的措辞，泄漏会让模型为得分表演。
 */
const ANNOTATION_MARKERS: readonly string[] = [
  '←',
  '§2.6',
  '§7.3',
  '不要把它们归到',
  '计分对象',
];

/** 最小可用的 `SymbolContext`：字段值不关心，只要形状合法。 */
function makeCtx(overrides: Partial<SymbolContext> = {}): SymbolContext {
  return {
    name: 'ConsumeFrozenSurfaceBuffers',
    kind: 'method',
    signature: 'void RSMainThread::ConsumeFrozenSurfaceBuffers()',
    relPath: 'rosen/modules/render_service/core/pipeline/rs_main_thread.cpp',
    moduleRole: 'render_service 服务端实现',
    enclosingContext: 'RSMainThread',
    codeBody: ['frozenSurfaceBufferCount_ = 0;'].join('\n'),
    relatedConstants: [{ name: 'kMaxBufferCount', value: '3', defLine: 42 }],
    callers: [{ name: 'RSMainThread::MainLoop', relPath: null, line: 10 }],
    callees: null,
    siblingSymbols: [],
    fileHeaderComment: null,
    referencedTypes: null,
    declFile: null,
    alternatives: [],
    confidence: 'high',
    degraded: { index: 'ok', notes: ['部分信息因超时未取到'] },
    ...overrides,
  };
}

for (const layer of ['L0', 'L1'] as const) {
  test(`${layer}: 渲染结果（system + user）不含编辑批注痕迹`, () => {
    const { system, user } = buildExplainPrompt(layer, makeCtx(), 'surface: 能画东西的图像内存。');
    const rendered = `${system}\n${user}`;
    for (const marker of ANNOTATION_MARKERS) {
      assert.ok(
        !rendered.includes(marker),
        `${layer} 的 prompt 含编辑批注痕迹 ${JSON.stringify(marker)}，它会被原样发给模型：\n${rendered}`,
      );
    }
  });

  test(`${layer}: 种类行只写取值本身`, () => {
    // 更贴身的断言：`种类：` 那行必须以取值结束，行尾不得拖批注。
    const { user } = buildExplainPrompt(layer, makeCtx(), '（本次无）');
    const line = user.split('\n').find((item) => item.startsWith('种类：'));
    assert.ok(line !== undefined, `${layer} 缺「种类：」行：\n${user}`);
    assert.equal(line, '种类：method', `${layer} 的「种类：」行被改：${JSON.stringify(line)}`);
  });
}

test('L1: 「最多提到 2 个其他符号名」这条要求不含计分规则', () => {
  const { user } = buildExplainPrompt('L1', makeCtx(), '（本次无）');
  const line = user.split('\n').find((item) => item.includes('最多提到 2 个其他符号名'));
  assert.ok(line !== undefined, `L1 缺「最多提到 2 个其他符号名」这条要求：\n${user}`);
  assert.equal(
    line,
    '- 最多提到 2 个其他符号名，且每个都要紧跟一句"它是什么"。',
    `这条要求被改：${JSON.stringify(line)}`,
  );
});
