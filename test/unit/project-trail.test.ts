/**
 * `src/core/project/trail.ts` 的单元测试。
 *
 * 钉住三件事（每件都对应一种「路径失效后用户被误导」的形态）：
 *
 * 1. **去重是移动**：再次访问同一符号时把它移到末尾，而不是追加或忽略。追加会让
 *    路径里同一个函数出现五次，追问时模型以为「我们反复回到它」；忽略会让路径不
 *    反映真实顺序，「上一步是哪」答错。
 * 2. **上限从最旧那头截**：保留最近的是因为 prompt 只引用最近几步，更早的既读不到
 *    也不该挤掉新的。
 * 3. **`trailForPrompt` 不含当前符号**：prompt 的符号上下文块已经描述了它，路径再
 *    列一遍只会让模型把当前符号当成「之前看过的」。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EMPTY_TRAIL,
  isSameSymbol,
  previousStepOf,
  pushTrail,
  trailForPrompt,
} from '../../src/core/project/trail.ts';
import { MAX_TRAIL_STEPS } from '../../src/core/project/types.ts';
import { TRAIL_PROMPT_STEPS } from '../../src/core/prompt/followup.ts';

function sym(name: string, line = 1): { symbolId: string; name: string; relPath: string; line: number } {
  return { symbolId: `${name}@${line}`, name, relPath: `src/${name}.cpp`, line };
}

test('pushTrail：空路径 push 一步即只有它', () => {
  const trail = pushTrail(EMPTY_TRAIL, sym('A'), 'hover');
  assert.equal(trail.length, 1);
  assert.equal(trail[0]?.name, 'A');
  assert.equal(trail[0]?.from, 'hover');
});

test('pushTrail：新符号追加在末尾，顺序即访问顺序', () => {
  let trail = pushTrail(EMPTY_TRAIL, sym('A'), 'hover');
  trail = pushTrail(trail, sym('B'), 'fuzzy');
  trail = pushTrail(trail, sym('C'), 'panel');
  assert.deepEqual(trail.map((step) => step.name), ['A', 'B', 'C']);
});

test('pushTrail：重复访问把该步移到末尾，不追加第二份', () => {
  let trail = pushTrail(EMPTY_TRAIL, sym('A'), 'hover');
  trail = pushTrail(trail, sym('B'), 'fuzzy');
  trail = pushTrail(trail, sym('A'), 'panel');
  assert.deepEqual(trail.map((step) => step.name), ['B', 'A']);
  // 来源应当更新成最近一次。
  assert.equal(trail[1]?.from, 'panel');
});

test('pushTrail：超过上限时从最旧那头截断', () => {
  let trail = EMPTY_TRAIL;
  for (let at = 0; at < MAX_TRAIL_STEPS + 3; at += 1) {
    trail = pushTrail(trail, sym(`s${at}`), 'hover');
  }
  assert.equal(trail.length, MAX_TRAIL_STEPS);
  assert.equal(trail[trail.length - 1]?.name, `s${MAX_TRAIL_STEPS + 2}`, '最新的必须在');
  assert.equal(trail[0]?.name, 's3', '最早的三步被丢掉');
});

test('pushTrail：不可变，不修改入参', () => {
  const before = pushTrail(EMPTY_TRAIL, sym('A'), 'hover');
  const snapshot = [...before];
  pushTrail(before, sym('B'), 'hover');
  assert.deepEqual(before, snapshot);
});

test('previousStepOf：末尾是当前符号时返回前一步', () => {
  let trail = pushTrail(EMPTY_TRAIL, sym('A'), 'hover');
  trail = pushTrail(trail, sym('B'), 'fuzzy');
  const previous = previousStepOf(trail, sym('B').symbolId);
  assert.equal(previous?.name, 'A');
});

test('previousStepOf：当前符号是起点时返回 null', () => {
  const trail = pushTrail(EMPTY_TRAIL, sym('A'), 'hover');
  assert.equal(previousStepOf(trail, sym('A').symbolId), null);
});

test('previousStepOf：末尾不是当前符号（还没记进来）时返回 null', () => {
  let trail = pushTrail(EMPTY_TRAIL, sym('A'), 'hover');
  trail = pushTrail(trail, sym('B'), 'hover');
  assert.equal(previousStepOf(trail, 'C@1'), null);
});

test('trailForPrompt：排除当前符号，只留其他步骤', () => {
  let trail = pushTrail(EMPTY_TRAIL, sym('A'), 'hover');
  trail = pushTrail(trail, sym('B'), 'hover');
  trail = pushTrail(trail, sym('C'), 'hover');
  const forPrompt = trailForPrompt(trail, sym('C').symbolId);
  assert.deepEqual(forPrompt.map((step) => step.name), ['A', 'B']);
});

test('trailForPrompt：当前符号在中间时也被排除，其余顺序不变', () => {
  let trail = pushTrail(EMPTY_TRAIL, sym('A'), 'hover');
  trail = pushTrail(trail, sym('B'), 'hover');
  trail = pushTrail(trail, sym('C'), 'hover');
  const forPrompt = trailForPrompt(trail, sym('B').symbolId);
  assert.deepEqual(forPrompt.map((step) => step.name), ['A', 'C']);
});

test('trailForPrompt：最多返回 TRAIL_PROMPT_STEPS 步，且取最近的', () => {
  let trail = EMPTY_TRAIL;
  for (let at = 0; at < MAX_TRAIL_STEPS; at += 1) {
    trail = pushTrail(trail, sym(`s${at}`), 'hover');
  }
  const forPrompt = trailForPrompt(trail, 'nowhere');
  assert.equal(forPrompt.length, TRAIL_PROMPT_STEPS);
  assert.equal(forPrompt[forPrompt.length - 1]?.name, `s${MAX_TRAIL_STEPS - 1}`);
});

test('isSameSymbol：按 symbolId 判定，不按位置', () => {
  const a = sym('A', 10);
  const sameIdOtherLine = { ...sym('A', 99), symbolId: a.symbolId };
  assert.equal(isSameSymbol(a, sameIdOtherLine), true);
  assert.equal(isSameSymbol(a, sym('A', 11)), false);
  assert.equal(isSameSymbol(a, null), false);
  assert.equal(isSameSymbol(null, null), false);
});
