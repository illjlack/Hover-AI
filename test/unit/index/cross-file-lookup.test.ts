/**
 * 跨文件 callers 的合并逻辑（`calls.ts` 的 `mergeCallers` / `callersStatusOf`）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 这份测试要钉住的六件事
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **不传 `crossFile` → 逐字段不变**：`mergeCallers(sameFile, undefined)` 的 `edges`
 *    与 `sameFile` 深度相等、`queried = false`、状态仍是 `'deferred'`。这是
 *    `CallGraphOptions.crossFile` 的硬约束（不传它的调用方行为不能漂移）。
 * 2. **`[]` 与「没查」在类型上不可互换**：`crossFile = []` 时 `queried = true`、
 *    `edges = []`、状态 `'ok'`；`crossFile = null` / `undefined` 时 `queried = false`、
 *    状态 `'deferred'`。返回结构里用 `queried: boolean` 把两者区分开。
 * 3. **去重**按 `relPath + line + name`：同一位置在两边都出现只保留一条。
 * 4. **截断到 8 条**并带固定 note（`CALLERS_TRUNCATED_NOTE` 逐字）。
 * 5. **截断优先级：同文件优先、按输入顺序，不重排**（理由见 `mergeCallers` 的说明）。
 * 6. **覆盖范围 note 随查询状态切换**：没查成 → `SAME_FILE_SCOPE_NOTE`；查成 →
 *    `PROJECT_SCOPE_NOTE`，且**不再**出现「跨文件调用方未查」那一句。
 *
 * 用真实 `collectSameFileCalls` 再走一遍「不传 crossFile」的端到端路径，证明选项
 * 新增字段没有改动同步扫描的产出（不仅合并函数本身对）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';
import {
  CALLERS_TRUNCATED_NOTE,
  MAX_CALL_EDGES,
  PROJECT_SCOPE_NOTE,
  SAME_FILE_SCOPE_NOTE,
  callersStatusOf,
  collectSameFileCalls,
  mergeCallers,
} from '../../../src/core/index/calls.ts';
import type { CallEdge } from '../../../src/core/types.ts';

const REPO_ROOT = process.cwd();
let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/** 造一条边；`relPath` 缺省用 `src/a.cpp`。 */
function edge(name: string, line: number, relPath = 'src/a.cpp'): CallEdge {
  return { name, relPath, line };
}

/** 从 1 开始造 n 条互不相同的同文件边。 */
function edges(n: number, prefix = 'Same'): CallEdge[] {
  return Array.from({ length: n }, (_, i) => edge(`${prefix}${i + 1}`, i + 1));
}

/* ------------------------------------------------------------------ */
/* 1. 不传 crossFile：逐字段与现状相同                                   */
/* ------------------------------------------------------------------ */

test('不传 crossFile：edges 与 sameFile 逐字段相等，queried=false，状态仍 deferred', () => {
  const sameFile = [edge('Caller', 4), edge('Other', 9)];
  const merged = mergeCallers(sameFile, undefined);

  assert.deepEqual(merged.edges, sameFile, '不传 crossFile 时合并结果必须与同文件结果逐字段相等');
  assert.notEqual(merged.edges, sameFile, '返回的是副本，调用方改返回值不应污染入参');
  assert.equal(merged.queried, false);
  assert.equal(callersStatusOf(merged), 'deferred', '没查跨文件就不许标 ok');

  const nullMerged = mergeCallers(null, undefined);
  assert.equal(nullMerged.edges, null, '同文件为 null（没找到）时仍是 null，不是 []');
  assert.equal(nullMerged.queried, false);
  assert.deepEqual(nullMerged.notes, []);
});

test('crossFile=null（查过但没查成）与 undefined 同义：queried=false、edges 不变', () => {
  const sameFile = [edge('Caller', 4)];
  const merged = mergeCallers(sameFile, null);
  assert.deepEqual(merged.edges, sameFile);
  assert.equal(merged.queried, false);
  assert.equal(callersStatusOf(merged), 'deferred');
});

test('不传 crossFile 时同文件边仍带覆盖范围 note（措辞是 SAME_FILE_SCOPE_NOTE）', () => {
  const merged = mergeCallers([edge('Caller', 4)], undefined);
  assert.deepEqual(merged.notes, [SAME_FILE_SCOPE_NOTE], '没查跨文件就必须说明只覆盖当前文件');
});

test('collectSameFileCalls 不因新增 crossFile 选项改变产出（options.crossFile 不被调用）', async () => {
  const source = [
    'namespace OHOS {',
    'int Helper() { return 1; }',
    'void Caller() {',
    '    Helper();',
    '}',
    '} // namespace OHOS',
    '',
  ].join('\n');
  const tree = syntax.parse(source, 'src/a.cpp');
  assert.notEqual(tree, null);
  const root = tree?.rootNode;
  assert.notEqual(root, undefined);

  let calls = 0;
  const crossFile = {
    findCallers: async (): Promise<CallEdge[] | null> => {
      calls += 1;
      return [];
    },
  };
  const raw = { name: 'Helper', scope: 'OHOS', startLine: 2, endLine: 2 } as never;
  const withOption = collectSameFileCalls(root as never, raw, 'src/a.cpp', { crossFile });
  const withoutOption = collectSameFileCalls(root as never, raw, 'src/a.cpp');
  // 同步扫描不 await、不调用注入点；带不带 crossFile 产出逐字段相同。
  assert.deepEqual(withOption, withoutOption);
  assert.deepEqual(withOption.callers, [edge('Caller', 3)]);
  assert.equal(calls, 0, 'collectSameFileCalls 是同步函数，不应调用异步注入点');
  tree?.delete();
});

/* ------------------------------------------------------------------ */
/* 2. [] 与「没查」不可互换                                             */
/* ------------------------------------------------------------------ */

test('crossFile=[]（查过、没有）：同文件照样有，queried=true，状态 ok', () => {
  const sameFile = [edge('Caller', 4)];
  const merged = mergeCallers(sameFile, []);
  assert.deepEqual(merged.edges, sameFile, '跨文件为空不影响同文件结果');
  assert.equal(merged.queried, true, '[] 是查过的事实，必须与 null 区分');
  assert.equal(callersStatusOf(merged), 'ok');
  assert.deepEqual(merged.notes, [PROJECT_SCOPE_NOTE]);
});

test('crossFile=[] 且同文件为 null → edges=[]（查过确实没有），不是 null', () => {
  const merged = mergeCallers(null, []);
  assert.deepEqual(merged.edges, [], '两层都查过且都没有 → []，这是「确实没有」');
  assert.equal(merged.queried, true);
  assert.equal(callersStatusOf(merged), 'ok');
});

test('queried 字段让 [] 与「没查」在类型上不可互换（同输入的不同分支产出不同 queried）', () => {
  const queriedEmpty = mergeCallers(null, []);
  const notQueried = mergeCallers(null, null);
  assert.notEqual(queriedEmpty.queried, notQueried.queried);
  assert.notDeepEqual(queriedEmpty.edges, notQueried.edges, '[] 与 null 不能混为一谈');
  assert.notEqual(callersStatusOf(queriedEmpty), callersStatusOf(notQueried));
});

/* ------------------------------------------------------------------ */
/* 3. 去重                                                              */
/* ------------------------------------------------------------------ */

test('去重：同一 relPath + line + name 在两处都出现只保留一条', () => {
  const same = [edge('Caller', 4, 'src/a.cpp')];
  const cross = [edge('Caller', 4, 'src/a.cpp'), edge('Far', 7, 'src/b.cpp')];
  const merged = mergeCallers(same, cross);
  assert.deepEqual(merged.edges, [edge('Caller', 4, 'src/a.cpp'), edge('Far', 7, 'src/b.cpp')]);
});

test('去重键是三段：name 相同但位置不同 / 位置相同但 name 不同都保留', () => {
  const same = [edge('Caller', 4, 'src/a.cpp')];
  const cross = [
    edge('Caller', 4, 'src/b.cpp'), // 位置不同 → 保留
    edge('CallerOther', 4, 'src/a.cpp'), // name 不同 → 保留
  ];
  const merged = mergeCallers(same, cross);
  assert.equal(merged.edges?.length, 3);
});

test('去重同样作用于跨文件结果内部', () => {
  const cross = [edge('Dup', 3, 'src/x.cpp'), edge('Dup', 3, 'src/x.cpp'), edge('Dup', 5, 'src/x.cpp')];
  const merged = mergeCallers([], cross);
  assert.deepEqual(merged.edges, [edge('Dup', 3, 'src/x.cpp'), edge('Dup', 5, 'src/x.cpp')]);
});

/* ------------------------------------------------------------------ */
/* 4. 截断                                                              */
/* ------------------------------------------------------------------ */

test(`截断：总数超过 ${MAX_CALL_EDGES} 条时截到 ${MAX_CALL_EDGES} 条并加固定 note`, () => {
  assert.equal(MAX_CALL_EDGES, 8, '上限是 04 §4.4 的契约值，改动需同步设计文档');
  const same = edges(5, 'Same');
  const cross = edges(10, 'Cross');
  const merged = mergeCallers(same, cross);
  assert.equal(merged.edges?.length, 8);
  assert.ok(merged.notes.includes(CALLERS_TRUNCATED_NOTE), '截断必须带固定措辞的 note');
  assert.equal(CALLERS_TRUNCATED_NOTE, '调用方仅列出前 8 个，可能存在更多');
});

test('刚好等于上限时不标截断', () => {
  const merged = mergeCallers(edges(4, 'Same'), edges(4, 'Cross'));
  assert.equal(merged.edges?.length, 8);
  assert.ok(!merged.notes.includes(CALLERS_TRUNCATED_NOTE), '没丢边就不许说「可能存在更多」');
});

test('截断后去掉重复项仍会标截断（被挤掉的不是重复项）', () => {
  const same = edges(8, 'Same');
  const cross = [edge('Same1', 1), edge('Extra', 99, 'src/b.cpp')]; // 一条重复 + 一条新的
  const merged = mergeCallers(same, cross);
  assert.equal(merged.edges?.length, 8);
  assert.ok(merged.notes.includes(CALLERS_TRUNCATED_NOTE));
});

/* ------------------------------------------------------------------ */
/* 5. 截断优先级：同文件优先，按输入顺序，不重排                          */
/* ------------------------------------------------------------------ */

test('截断优先级：同文件的边先占名额，跨文件的边先被丢掉', () => {
  const same = edges(8, 'Same');
  const cross = [edge('Cross1', 1, 'src/z.cpp')];
  const merged = mergeCallers(same, cross);
  // 8 条同文件全保留、那条跨文件被挤掉；顺序也没变。
  assert.deepEqual(merged.edges, same);
  assert.ok(merged.notes.includes(CALLERS_TRUNCATED_NOTE));
});

test('截断优先级：同文件不足上限时跨文件按给定顺序补齐（不按路径重排）', () => {
  const same = [edge('ZLast', 30, 'src/z.cpp')];
  const cross = [edge('AFirst', 1, 'src/a.cpp'), edge('M', 2, 'src/m.cpp')];
  const merged = mergeCallers(same, cross);
  assert.deepEqual(merged.edges, [
    edge('ZLast', 30, 'src/z.cpp'),
    edge('AFirst', 1, 'src/a.cpp'),
    edge('M', 2, 'src/m.cpp'),
  ], '按输入顺序（同文件在前），不按路径/行号排序');
});

/* ------------------------------------------------------------------ */
/* 6. notes / degraded.callers 的语义                                   */
/* ------------------------------------------------------------------ */

test('查成时 note 换成 PROJECT_SCOPE_NOTE，且不再出现「跨文件调用方未查」', () => {
  const merged = mergeCallers([edge('Caller', 4)], []);
  assert.ok(merged.notes.includes(PROJECT_SCOPE_NOTE));
  assert.ok(!merged.notes.includes(SAME_FILE_SCOPE_NOTE), '查过之后再说「未查」是假事实');
  assert.ok(!merged.notes.some((n) => n.includes('跨文件调用方未查')));
});

test('不传 crossFile：degraded.callers 仍是 deferred（与本模块现状一致）', () => {
  assert.equal(callersStatusOf(mergeCallers([edge('Caller', 4)], undefined)), 'deferred');
  assert.equal(callersStatusOf(mergeCallers(null, undefined)), 'deferred');
});
