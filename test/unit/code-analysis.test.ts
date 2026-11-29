import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDiffAnalysis, explainCodeAnalysis } from '../../src/core/code-analysis.ts';
import type { CompletionResult } from '../../src/core/llm/client.ts';

test('Diff 有选区时只保留相交的改动块，同时保留该块的旧值和新值', () => {
  const gap = Array.from({ length: 14 }, (_, i) => `// context ${i}\n`).join('');
  const before = `int retry = 1;\n${gap}int capacity = 32;\n`;
  const after = `int retry = 3;\n${gap}int capacity = 64;\n`;
  for (const side of ['original', 'modified'] as const) {
    const result = buildDiffAnalysis('sample.cpp', before, after, { side, start: 1, end: 1 });
    assert.match(result.material, /-int retry = 1;/);
    assert.match(result.material, /\+int retry = 3;/);
    assert.doesNotMatch(result.material, /capacity/);
  }
  assert.match(buildDiffAnalysis('sample.cpp', before, after).material, /\+int capacity = 64;/);
  assert.throws(() => buildDiffAnalysis('sample.cpp', before, after, { side: 'modified', start: 8, end: 8 }), /没有覆盖改动块/);
});

test('从修改侧选中删除位置时，Diff 保留被删除的代码', () => {
  const before = 'void run() {\n  prepare();\n  reboot();\n  wait();\n}\n';
  const after = 'void run() {\n  prepare();\n  wait();\n}\n';
  const result = buildDiffAnalysis('run.cpp', before, after, { side: 'modified', start: 3, end: 3 });
  assert.match(result.material, /-  reboot\(\);/);
});

test('仅换行格式变化不生成 Diff', () => {
  assert.throws(() => buildDiffAnalysis('sample.cpp', 'int x = 0;\r\n', 'int x = 0;\n'), /没有文本改动/);
});

test('选区和 Diff 使用不同的任务，并把所选材料作为数据传入', async () => {
  const signal = new AbortController().signal;
  const response = { text: '{"what":"概括","behavior":"过程","impact":"影响"}' } as CompletionResult;
  for (const kind of ['selection', 'diff'] as const) {
    const input = { kind, subtitle: 'main.cpp:7', material: 'return value;' };
    const sections = await explainCodeAnalysis(input, async (options) => {
      assert.equal(options.signal, signal);
      assert.equal(options.jsonMode, true);
      assert.deepEqual(JSON.parse(options.messages[1]?.content ?? '{}'), input);
      assert.match(options.messages[0]?.content ?? '', kind === 'selection' ? /选中的 C\/C\+\+/ : /对比改动前和改动后/);
      return response;
    }, signal);
    assert.deepEqual(sections, { what: '概括', behavior: '过程', impact: '影响' });
  }
  await assert.rejects(
    () => explainCodeAnalysis({ kind: 'selection', subtitle: 'main.cpp', material: 'return;' },
      async () => ({ text: '{"what":"缺少字段"}' } as CompletionResult), signal),
    /讲解格式不完整/,
  );
});
