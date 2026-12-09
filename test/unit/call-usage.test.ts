import assert from 'node:assert/strict';
import test from 'node:test';
import { explainCallUsages } from '../../src/core/call-usage.ts';
import type { CallUsageInput } from '../../src/core/call-usage.ts';
import type { CompleteOptions, CompletionResult } from '../../src/core/llm/client.ts';

const usage: CallUsageInput = {
  id: 'caller-1', caller: 'Render', file: 'src/render.cpp', line: 17,
  source: 'if (ShouldDraw(node)) {\n  Draw(node);\n}\n',
};
const completion = (value: unknown): CompletionResult => ({ text: JSON.stringify(value) } as CompletionResult);

test('调用用途只发一轮请求，真实调用片段和函数材料作为数据传入', async () => {
  const signal = new AbortController().signal;
  const subject = { name: 'Draw', source: 'void Draw(Node* node) { node->Paint(); }' };
  let count = 0;
  const result = await explainCallUsages(subject, [usage], async (options) => {
    ++count;
    assert.equal(options.signal, signal);
    assert.equal(options.jsonMode, true);
    assert.deepEqual(Object.keys(options).sort(), ['jsonMode', 'messages', 'signal']);
    assert.deepEqual(JSON.parse(options.messages[1]?.content ?? '{}'), { subject, usages: [usage] });
    assert.match(options.messages[0]?.content ?? '', /不猜测业务目的/);
    assert.match(options.messages[0]?.content ?? '', /不要生成文件路径、行号、跳转链接/);
    return completion({ usages: [{ id: usage.id, explanation: '在满足绘制条件时把当前节点交给 Draw 绘制。' }] });
  }, signal);
  assert.equal(count, 1);
  assert.deepEqual(result, { 'caller-1': '在满足绘制条件时把当前节点交给 Draw 绘制。' });
});

test('最多发送五个不同调用点，模型新增路径和陌生 ID 均不能进入结果', async () => {
  const usages = Array.from({ length: 7 }, (_, i) => ({ ...usage, id: `site-${i}` }));
  let sent: CallUsageInput[] = [];
  const result = await explainCallUsages({ name: 'Draw' }, [usages[0]!, ...usages], async (options) => {
    sent = (JSON.parse(options.messages[1]?.content ?? '{}') as { usages: CallUsageInput[] }).usages;
    return completion({ usages: [
      { id: 'site-0', explanation: '  把节点交给 Draw。\n  ' },
      { id: 'site-0', explanation: '重复结果应忽略。' },
      { id: 'site-4', explanation: '绘制节点。', file: '/invented.cpp', line: 999 },
      { id: 'site-5', explanation: '第六处未发送，不能接收。' },
      { id: 'unknown', explanation: '模型虚构的位置。' },
    ], file: '/invented.cpp', line: 999 });
  }, new AbortController().signal);
  assert.deepEqual(sent.map((item) => item.id), ['site-0', 'site-1', 'site-2', 'site-3', 'site-4']);
  assert.deepEqual(result, { 'site-0': '把节点交给 Draw。', 'site-4': '绘制节点。' });
});

test('过滤空内容和错误字段，重复 ID 只接受第一条有效解释并限制 180 字符', async () => {
  const signal = new AbortController().signal;
  const result = await explainCallUsages({ name: 'Draw' }, [usage], async () => completion({ usages: [
    null, [], 123, { id: 9, explanation: 'wrong ID type' },
    { id: usage.id, explanation: ' \n ' },
    { id: usage.id, explanation: 22 },
    { id: usage.id, explanation: '用途'.repeat(110) },
    { id: usage.id, explanation: '后来的重复内容' },
  ] }), signal);
  assert.equal(result[usage.id], '用途'.repeat(90));
  assert.equal(result[usage.id]?.length, 180);
  const emoji = await explainCallUsages({ name: 'Draw' }, [usage], async () => completion({ usages: [
    { id: usage.id, explanation: 'a'.repeat(179) + '😀' },
  ] }), signal);
  assert.equal(emoji[usage.id], 'a'.repeat(179));
});

test('无调用点不发请求，特殊不透明 ID 不污染返回对象原型', async () => {
  const signal = new AbortController().signal;
  let calls = 0;
  const complete = async (_options: CompleteOptions) => {
    ++calls;
    return completion({ usages: [{ id: '__proto__', explanation: '返回绘制状态。' }] });
  };
  assert.deepEqual(await explainCallUsages({ name: 'Draw' }, [], complete, signal), {});
  assert.equal(calls, 0);
  const result = await explainCallUsages({ name: 'Draw' }, [{ ...usage, id: '__proto__' }], complete, signal);
  assert.equal(calls, 1);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.equal(Object.hasOwn(result, '__proto__'), true);
  assert.equal(result['__proto__'], '返回绘制状态。');
});

test('非法 JSON 和错误顶层结构明确失败，模型原始文本不进入错误消息', async () => {
  const signal = new AbortController().signal;
  for (const text of ['not-json-secret', 'null', '[]', '{}', '{"usages":null}', '{"usages":{}}']) {
    await assert.rejects(
      explainCallUsages({ name: 'Draw' }, [usage], async () => ({ text } as CompletionResult), signal),
      (error: unknown) => error instanceof Error && error.message === '模型返回的调用用途格式不完整，请重试。',
    );
  }
});

test('请求前中止、响应到达时中止和网关异常都向上传播，不转换成空结果', async () => {
  const stopped = new AbortController();
  const reason = new Error('fixture stopped');
  stopped.abort(reason);
  let calls = 0;
  await assert.rejects(explainCallUsages({ name: 'Draw' }, [], async () => {
    ++calls;
    return completion({ usages: [] });
  }, stopped.signal), (error: unknown) => error === reason);
  assert.equal(calls, 0);
  const during = new AbortController();
  await assert.rejects(explainCallUsages({ name: 'Draw' }, [usage], async () => {
    during.abort(reason);
    return completion({ usages: [{ id: usage.id, explanation: '迟到结果' }] });
  }, during.signal), (error: unknown) => error === reason);
  const gatewayError = new Error('fixture gateway error');
  await assert.rejects(explainCallUsages({ name: 'Draw' }, [usage], async () => { throw gatewayError; },
    new AbortController().signal), (error: unknown) => error === gatewayError);
});
