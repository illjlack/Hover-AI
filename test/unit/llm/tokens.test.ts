import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveMaxTokens } from '../../../src/core/llm/tokens.ts';
import type { LayerName } from '../../../src/core/llm/schema.ts';

/** 各层 max_tokens 表（与 01 §2.0 的层字数上限对应）。 */
const LAYER_MAX: Readonly<Record<LayerName, number>> = {
  L0: 66,
  L1: 158,
  L2: 388,
  L3: 710,
  L4: 365,
};

test('resolveMaxTokens: L0 按层取值', () => {
  assert.equal(resolveMaxTokens('L0', undefined, LAYER_MAX, 800), 66);
});

test('resolveMaxTokens: L3 取最高层值', () => {
  assert.equal(resolveMaxTokens('L3', undefined, LAYER_MAX, 800), 710);
});

test('resolveMaxTokens: L4 取追问层值', () => {
  assert.equal(resolveMaxTokens('L4', undefined, LAYER_MAX, 800), 365);
});

test('resolveMaxTokens: 显式 override 优先于层表', () => {
  assert.equal(resolveMaxTokens('L3', 500, LAYER_MAX, 800), 500);
});

test('resolveMaxTokens: 无层名时退回全局 cap', () => {
  assert.equal(resolveMaxTokens(undefined, undefined, LAYER_MAX, 800), 800);
});

test('resolveMaxTokens: cap 调小时真的压低各层（min 生效）', () => {
  // 防的是"完全不看 cap、直接 return layerMaxTokens[layerId]"的实现：
  // 那种实现在这里会返回 L3 的 710，而正确答案是 cap=300。
  // 用户嫌贵把 cap 调到 300 时，L3 也不能还按 710 发。
  assert.equal(resolveMaxTokens('L3', undefined, LAYER_MAX, 300), 300);
});

test('resolveMaxTokens: cap 调大时不反向放大各层（min 不被放大）', () => {
  // 防的是把 min 写成 max、或直接用 cap 覆盖层值的实现：
  // 那种实现会返回 2000，而正确答案是 L0 自己的 66。
  // cap 只是上限，调大不该让 L0 超过它自己的层值。
  assert.equal(resolveMaxTokens('L0', undefined, LAYER_MAX, 2000), 66);
});
