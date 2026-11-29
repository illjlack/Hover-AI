import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FIELD_CHAR_LIMITS,
  LAYER_CHAR_LIMITS,
  parseExplainOutput,
  parseLayerOutput,
} from '../../../src/core/llm/schema.ts';
import { GatewayError } from '../../../src/core/llm/errors.ts';

/** 断言调用抛 bad-json，且消息包含指定片段（T14 结构错误的统一判据）。 */
function assertBadJson(fn: () => unknown, snippet: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof GatewayError, `期望 GatewayError，实际 ${String(err)}`);
    assert.equal(err.kind, 'bad-json');
    assert.ok(err.message.includes(snippet), `消息应包含「${snippet}」，实际：${err.message}`);
    return true;
  });
}

test('parseLayerOutput: L0 正常返回 text 字段', () => {
  const out = parseLayerOutput(JSON.stringify({ text: '把新帧丢掉', terms: ['vsync'] }), 'L0');
  assert.deepEqual(out, {
    fields: { text: '把新帧丢掉' },
    terms: ['vsync'],
    truncatedFields: [],
  });
});

test('parseLayerOutput: L1 正常返回 what / why 两个字段', () => {
  const out = parseLayerOutput(JSON.stringify({ what: '做什么', why: '为什么', terms: [] }), 'L1');
  assert.deepEqual(out.fields, { what: '做什么', why: '为什么' });
  assert.deepEqual(out.terms, []);
  assert.deepEqual(out.truncatedFields, []);
});

test('parseLayerOutput: L1 缺 why 抛 bad-json 且消息含 why', () => {
  assertBadJson(() => parseLayerOutput(JSON.stringify({ what: '做什么' }), 'L1'), 'why');
});

test('parseLayerOutput: 字段超长被截断且记入 truncatedFields', () => {
  // L1 why 上限 60，给 80 字。
  const longWhy = '为'.repeat(80);
  const out = parseLayerOutput(JSON.stringify({ what: '做什么', why: longWhy }), 'L1');
  const why = out.fields['why'];
  if (typeof why !== 'string') throw new Error('why 字段缺失');
  assert.equal(why.length, FIELD_CHAR_LIMITS.L1.why, '截断后长度应等于上限');
  assert.ok(why.endsWith('…'), '截断后应以省略号结尾');
  assert.deepEqual(out.truncatedFields, ['why']);
});

test('parseLayerOutput: 带 ```json 围栏能解析', () => {
  const raw = '```json\n{"text":"一句话"}\n```';
  assert.deepEqual(parseLayerOutput(raw, 'L0').fields, { text: '一句话' });
});

test('parseLayerOutput: 顶层是数组抛 bad-json', () => {
  assertBadJson(() => parseLayerOutput('[1,2,3]', 'L0'), 'JSON 对象');
});

test('parseLayerOutput: 乱码不是 JSON 抛 bad-json', () => {
  assertBadJson(() => parseLayerOutput('这不是 json <<<>>>', 'L0'), '不是合法 JSON');
});

test('parseLayerOutput: 字段是空字符串抛 bad-json', () => {
  assertBadJson(() => parseLayerOutput(JSON.stringify({ text: '   ' }), 'L0'), 'text');
});

test('parseLayerOutput: terms 缺失返回空数组，非字符串元素被过滤', () => {
  assert.deepEqual(parseLayerOutput(JSON.stringify({ text: '一句话' }), 'L0').terms, []);
  const mixed = parseLayerOutput(
    JSON.stringify({ text: '一句话', terms: ['a', 1, null] }),
    'L0',
  );
  assert.deepEqual(mixed.terms, ['a']);
});

test('parseExplainOutput: L0 回归——旧接口仍返回 { text, terms }', () => {
  const out = parseExplainOutput(JSON.stringify({ text: '把新帧丢掉', terms: ['vsync'] }), 'L0');
  assert.deepEqual(out, { text: '把新帧丢掉', terms: ['vsync'] });
});

test('LAYER_CHAR_LIMITS: 五个取值未被改动（其他模块依赖）', () => {
  assert.equal(LAYER_CHAR_LIMITS.L0, 40);
  assert.equal(LAYER_CHAR_LIMITS.L1, 120);
  assert.equal(LAYER_CHAR_LIMITS.L2, 320);
  assert.equal(LAYER_CHAR_LIMITS.L3, 600);
  assert.equal(LAYER_CHAR_LIMITS.L4, 300);
});

test('parseLayerOutput: L2 正常解析四个字段', () => {
  const out = parseLayerOutput(
    JSON.stringify({ what: 'w', why: 'y', trap: 't', note: 'n', terms: ['ipc'] }),
    'L2',
  );
  assert.deepEqual(out.fields, { what: 'w', why: 'y', trap: 't', note: 'n' });
  assert.deepEqual(out.terms, ['ipc']);
  assert.deepEqual(out.truncatedFields, []);
});

test('parseLayerOutput: L3 正常解析三个字段', () => {
  const out = parseLayerOutput(
    JSON.stringify({ upstream: 'u', itself: 'i', downstream: 'd' }),
    'L3',
  );
  assert.deepEqual(out.fields, { upstream: 'u', itself: 'i', downstream: 'd' });
  assert.deepEqual(out.truncatedFields, []);
});

test('parseLayerOutput: L4 正常解析 answer 字段', () => {
  const out = parseLayerOutput(JSON.stringify({ answer: '答' }), 'L4');
  assert.deepEqual(out.fields, { answer: '答' });
  assert.deepEqual(out.truncatedFields, []);
});
