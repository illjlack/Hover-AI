import assert from 'node:assert/strict';
import test from 'node:test';
import { askCodeAnalysis, explainCodeAnalysis } from '../../src/core/code-analysis.ts';
import type { CompletionResult } from '../../src/core/llm/client.ts';
import { GatewayError } from '../../src/core/llm/errors.ts';

test('选区讲解和提交历史使用不同的任务，并把材料作为数据传入', async () => {
  const signal = new AbortController().signal;
  const response = { text: '{"what":"概括","behavior":"过程","impact":"影响"}' } as CompletionResult;
  for (const kind of ['selection', 'history'] as const) {
    const input = { kind, subtitle: 'main.cpp:7–8', material: 'value++;\nreturn value;', range: { start: 7, end: 8 } };
    const sections = await explainCodeAnalysis(input, async (options) => {
      assert.equal(options.signal, signal);
      assert.equal(options.jsonMode, true);
      assert.deepEqual(JSON.parse(options.messages[1]?.content ?? '{}'), input);
      assert.match(options.messages[0]?.content ?? '', kind === 'selection' ? /选中的 C\/C\+\+/ : /提交明说的理由和从代码推测的理由/);
      if (kind === 'history') return { ...response, text: '{"what":"概括","behavior":"过程","impact":"影响","before":" ","after":"  验证返回整数  "}' };
      return { ...response, text: JSON.stringify({
        summary: '递增并返回',
        steps: [
          { start: 8, end: 8, explanation: '返回结果' },
          { start: 4, end: 4, explanation: '选区外' },
          { start: 7, end: 7, explanation: '增加一次' },
        ],
        variables: [{ name: 'value', purpose: '本次累加的值' }],
      }) };
    }, signal);
    if (kind === 'history') assert.deepEqual(sections, { sections: { what: '概括', behavior: '过程', impact: '影响', after: '验证返回整数' } });
    else {
      assert.equal(sections.reading?.summary, '递增并返回');
      assert.deepEqual(sections.reading?.steps.map((step) => step.start), [7, 8]);
      assert.deepEqual(sections.reading?.variables.map((variable) => variable.name), ['value']);
    }
  }
  await assert.rejects(
    () => explainCodeAnalysis({ kind: 'selection', subtitle: 'main.cpp', material: 'return;' },
      async () => ({ text: '{"what":"缺少字段"}' } as CompletionResult), signal),
    /讲解格式不完整/,
  );
});

test('历史追问保留原选区行号、提交证据和当前讲解，并只带最近两轮', async () => {
  const signal = new AbortController().signal;
  const analysis = { kind: 'history', subtitle: 'read.c:7', material: 'return ++length;', range: { start: 7, end: 7 },
    historySide: 'after', commits: [{ hash: '1234567', message: '更新长度', patch: '@@ -7 +7 @@\n-return length;\n+return ++length;' }] } as const;
  const explanation = { sections: { what: '增加长度', behavior: '先递增', impact: '返回值加一' } };
  const turns = ['a', 'b', 'c'].map((question) => ({ question, answer: question.toUpperCase(), at: 0 }));
  const question = '长度在哪一行更新？';
  const answer = await askCodeAnalysis(analysis, explanation, question, turns, async (options) => {
    assert.equal(options.signal, signal);
    assert.deepEqual(JSON.parse(options.messages[1]?.content ?? '{}'), {
      analysis, explanation, history: [{ question: 'b', answer: 'B' }, { question: 'c', answer: 'C' }], question,
    });
    return { text: '{"answer":"第 7 行前置递增。"}' } as CompletionResult;
  }, signal);
  assert.equal(answer, '第 7 行前置递增。');
});

test('选区讲解被截断时用精简格式重试一次', async () => {
  const input = { kind: 'selection', subtitle: 'main.cpp:7', material: 'return value;', range: { start: 7, end: 7 } } as const;
  let attempts = 0;
  const result = await explainCodeAnalysis(input, async (request) => {
    if (++attempts === 1) throw new GatewayError('truncated', 'fixture response was truncated', { retryable: true });
    assert.match(request.messages[0]?.content ?? '', /上次结果被截断/);
    return { text: JSON.stringify({ summary: '返回当前值', steps: [], variables: [] }) } as CompletionResult;
  }, new AbortController().signal);
  assert.equal(attempts, 2);
  assert.equal(result.reading?.summary, '返回当前值');
});
