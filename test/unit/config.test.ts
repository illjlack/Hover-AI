import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG, makeConfig } from '../../src/core/config.ts';

test('DEFAULT_CONFIG: 网关与模型为内部网关默认值', () => {
  assert.equal(DEFAULT_CONFIG.baseUrl, 'http://gateway.example.invalid');
  assert.equal(DEFAULT_CONFIG.model, 'deepseek-v4.1-flash');
});

test('DEFAULT_CONFIG: 每层 max_tokens 逐条对齐 01 §2.0', () => {
  // 这五个数不是"大概"，是缓存键与截断行为的输入。任何一项漂移都会让
  // L2/L3 的输出被截断，截断后 JSON 必非法（K2 的根因）。
  assert.equal(DEFAULT_CONFIG.layerMaxTokens.L0, 66);
  assert.equal(DEFAULT_CONFIG.layerMaxTokens.L1, 158);
  assert.equal(DEFAULT_CONFIG.layerMaxTokens.L2, 388);
  assert.equal(DEFAULT_CONFIG.layerMaxTokens.L3, 710);
  assert.equal(DEFAULT_CONFIG.layerMaxTokens.L4, 365);
});

test('DEFAULT_CONFIG: 全局 cap 必须 ≥ 最高层 L3', () => {
  assert.equal(DEFAULT_CONFIG.maxOutputTokens, 800);
  assert.ok(
    DEFAULT_CONFIG.maxOutputTokens >= DEFAULT_CONFIG.layerMaxTokens.L3,
    `cap=${DEFAULT_CONFIG.maxOutputTokens} 小于 L3=${DEFAULT_CONFIG.layerMaxTokens.L3}，L3 会被压`,
  );
});

test('DEFAULT_CONFIG: 其余行为参数取值固定', () => {
  assert.equal(DEFAULT_CONFIG.temperature, 0.2);
  assert.equal(DEFAULT_CONFIG.timeoutMs, 20_000);
  assert.equal(DEFAULT_CONFIG.maxRetries, 2);
  assert.equal(DEFAULT_CONFIG.minCacheablePrefixTokens, 128);
});

test('DEFAULT_CONFIG: 顶层被冻结，写入不生效', () => {
  assert.equal(Object.isFrozen(DEFAULT_CONFIG), true);
  // 类型上是 readonly，运行时也要挡住（ts 类型不在运行时生效）。
  assert.throws(() => {
    (DEFAULT_CONFIG as unknown as { model: string }).model = '被篡改';
  }, TypeError);
  assert.equal(DEFAULT_CONFIG.model, 'deepseek-v4.1-flash');
});

test('DEFAULT_CONFIG: 层表也被冻结，杜绝下游就地改值', () => {
  assert.equal(Object.isFrozen(DEFAULT_CONFIG.layerMaxTokens), true);
  assert.throws(() => {
    (DEFAULT_CONFIG.layerMaxTokens as unknown as Record<string, number>)['L0'] = 999;
  }, TypeError);
  assert.equal(DEFAULT_CONFIG.layerMaxTokens.L0, 66);
});

test('makeConfig: 无参数等价于默认值', () => {
  assert.deepEqual(makeConfig(), { ...DEFAULT_CONFIG });
});

test('makeConfig: 只改指定字段，其余保持默认', () => {
  const config = makeConfig({ model: 'x' });
  assert.equal(config.model, 'x');
  assert.equal(config.baseUrl, DEFAULT_CONFIG.baseUrl);
  assert.equal(config.maxOutputTokens, 800);
  assert.equal(config.timeoutMs, 20_000);
  assert.deepEqual(config.layerMaxTokens, DEFAULT_CONFIG.layerMaxTokens);
});

test('makeConfig: undefined 被忽略，不覆盖默认值', () => {
  // 调用方常写成 { ...opts }，把"没传"变成显式 undefined。若实现用
  // `{ ...DEFAULT_CONFIG, ...overrides }`，model 会变成 undefined。
  const config = makeConfig({ model: undefined });
  assert.equal(config.model, DEFAULT_CONFIG.model);
});

test('makeConfig: falsy 但"已定义"的值必须生效（maxRetries: 0）', () => {
  // 过滤条件若写成 `if (value)`，0 会被丢掉，用户设"不重试"就失效。
  const config = makeConfig({ maxRetries: 0 });
  assert.equal(config.maxRetries, 0);
});

test('makeConfig: 多次调用不污染 DEFAULT_CONFIG', () => {
  makeConfig({ model: 'a' });
  makeConfig({ maxOutputTokens: 1 });
  assert.equal(DEFAULT_CONFIG.model, 'deepseek-v4.1-flash');
  assert.equal(DEFAULT_CONFIG.maxOutputTokens, 800);
});

test('makeConfig: 返回值是新对象，改它不影响默认值', () => {
  const config = makeConfig();
  assert.notEqual(config as unknown, DEFAULT_CONFIG as unknown);
  config.temperature = 1;
  assert.equal(DEFAULT_CONFIG.temperature, 0.2);
});
