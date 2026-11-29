/**
 * `src/core/cache/memory.ts` 的单元测试（M3）。
 *
 * 覆盖点来自 `docs/design/05-engineering.md` §1 的 M3 交付物（内存 LRU 500 条）与
 * `docs/design/02-cache-and-data.md` §4.2 / `03` §2.5 的定位（进程内镜像，不是缓存层级）。
 *
 * 断言都落在「顺序 / 计数 / 返回值」上，不弱化成「能跑通」：
 * - 容量淘汰顺序（最旧先出）；
 * - `get` 命中提升到最新；
 * - `stats` 的 hits / misses / evictions 各自只在对应动作时变化；
 * - `clear` 返回条数且不重置累计计数；
 * - 容量 1 / 0 的边界。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createMemoryLru, DEFAULT_MEMORY_LRU_CAPACITY } from '../../../src/core/cache/memory.ts';

test('createMemoryLru: 默认容量 500', () => {
  assert.equal(DEFAULT_MEMORY_LRU_CAPACITY, 500);
  const lru = createMemoryLru<number>();
  assert.equal(lru.size, 0);
  assert.equal(lru.stats().capacity, 500);
});

test('createMemoryLru: 可构造参数覆盖容量', () => {
  const lru = createMemoryLru<number>({ capacity: 3 });
  assert.equal(lru.stats().capacity, 3);
  lru.set('a', 1);
  lru.set('b', 2);
  lru.set('c', 3);
  assert.equal(lru.size, 3);
  lru.set('d', 4);
  assert.equal(lru.size, 3, '超过容量后条数应保持在上限');
});

test('createMemoryLru: 非法容量抛 RangeError（容量是编程错误，不是用户配置）', () => {
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createMemoryLru({ capacity: bad }), RangeError, `capacity=${bad} 应抛 RangeError`);
  }
});

// ---------------------------------------------------------------- 基本读写

test('get / set / has / delete: 基本语义', () => {
  const lru = createMemoryLru<string>({ capacity: 10 });
  lru.set('k', 'v');

  assert.equal(lru.has('k'), true);
  assert.equal(lru.get('k'), 'v');
  assert.equal(lru.has('missing'), false);
  assert.equal(lru.get('missing'), undefined);

  assert.equal(lru.delete('k'), true, '删存在的键返回 true');
  assert.equal(lru.delete('k'), false, '删不存在的键返回 false');
  assert.equal(lru.has('k'), false);
  assert.equal(lru.size, 0);
});

test('set: 重复写同一键是更新而非新增（条数不变、值替换）', () => {
  const lru = createMemoryLru<number>({ capacity: 10 });
  lru.set('k', 1);
  lru.set('k', 2);
  assert.equal(lru.size, 1);
  assert.equal(lru.get('k'), 2);
  assert.equal(lru.stats().evictions, 0, '更新不是淘汰');
});

test('值允许是 undefined，仍能区分「存在但值为 undefined」与「不存在」', () => {
  const lru = createMemoryLru<number | undefined>({ capacity: 10 });
  lru.set('k', undefined);
  assert.equal(lru.has('k'), true);
  assert.equal(lru.size, 1);
  // 命中但值为 undefined：按接口语义返回 undefined，且计入 hit 而非 miss。
  assert.equal(lru.get('k'), undefined);
  assert.deepEqual(
    { hits: lru.stats().hits, misses: lru.stats().misses },
    { hits: 1, misses: 0 },
  );
  // 再次 set 同一键（值为 undefined）仍是更新，不新增条目。
  lru.set('k', undefined);
  assert.equal(lru.size, 1);
});

// ---------------------------------------------------------------- LRU 顺序

test('LRU: 超容量时淘汰最旧的（先写先出）', () => {
  const lru = createMemoryLru<number>({ capacity: 3 });
  lru.set('a', 1);
  lru.set('b', 2);
  lru.set('c', 3);
  lru.set('d', 4); // 容量 3 → 淘汰 a

  assert.equal(lru.has('a'), false, 'a 是最旧的，应被淘汰');
  assert.equal(lru.has('b'), true);
  assert.equal(lru.has('c'), true);
  assert.equal(lru.has('d'), true);
  assert.equal(lru.stats().evictions, 1);
});

test('LRU: get 命中把该条提升到最新，改变淘汰顺序', () => {
  const lru = createMemoryLru<number>({ capacity: 3 });
  lru.set('a', 1);
  lru.set('b', 2);
  lru.set('c', 3);

  // 访问 a，a 变为最新；此时最旧是 b。
  assert.equal(lru.get('a'), 1);

  lru.set('d', 4); // 淘汰最旧的 b，而不是 a
  assert.equal(lru.has('a'), true, 'a 被 get 提升后不应被淘汰');
  assert.equal(lru.has('b'), false, 'b 成为最旧的，应被淘汰');
  assert.equal(lru.has('c'), true);
  assert.equal(lru.has('d'), true);
});

test('LRU: set 更新已有键也算「最近使用」，会把它移到最新', () => {
  const lru = createMemoryLru<number>({ capacity: 3 });
  lru.set('a', 1);
  lru.set('b', 2);
  lru.set('c', 3);

  lru.set('a', 10); // 更新 a → a 变为最新
  lru.set('d', 4); // 淘汰 b

  assert.equal(lru.has('a'), true);
  assert.equal(lru.has('b'), false);
  assert.equal(lru.get('a'), 10);
});

test('LRU: has 不提升顺序（只读探测）', () => {
  const lru = createMemoryLru<number>({ capacity: 2 });
  lru.set('a', 1);
  lru.set('b', 2);

  assert.equal(lru.has('a'), true); // 不提升 a

  lru.set('c', 3); // 仍淘汰最旧的 a
  assert.equal(lru.has('a'), false, 'has 不应改变淘汰顺序');
  assert.equal(lru.has('b'), true);
});

test('LRU: 删除后腾出的空间可被新键使用', () => {
  const lru = createMemoryLru<number>({ capacity: 2 });
  lru.set('a', 1);
  lru.set('b', 2);
  lru.delete('a');
  lru.set('c', 3);

  assert.equal(lru.has('b'), true);
  assert.equal(lru.has('c'), true);
  assert.equal(lru.size, 2);
  assert.equal(lru.stats().evictions, 0, 'delete 不是淘汰');
});

// ---------------------------------------------------------------- 统计

test('stats: get 命中计 hits、未命中计 misses，has 不计入两者', () => {
  const lru = createMemoryLru<number>({ capacity: 5 });
  lru.set('a', 1);

  lru.get('a'); // hit
  lru.get('a'); // hit
  lru.get('nope'); // miss
  lru.has('a'); // 不计
  lru.has('nope'); // 不计

  assert.deepEqual(lru.stats(), { hits: 2, misses: 1, evictions: 0, size: 1, capacity: 5 });
});

test('stats: 返回快照，改它不影响内部计数', () => {
  const lru = createMemoryLru<number>({ capacity: 5 });
  lru.set('a', 1);
  lru.get('a');

  const snapshot = lru.stats();
  snapshot.hits = 999;
  assert.equal(lru.stats().hits, 1);
});

test('stats: get 返回的 undefined 值仍计 hit（不是 miss）', () => {
  const lru = createMemoryLru<number | undefined>({ capacity: 5 });
  lru.set('a', undefined);
  lru.get('a');
  lru.get('b');
  assert.deepEqual(
    { hits: lru.stats().hits, misses: lru.stats().misses },
    { hits: 1, misses: 1 },
  );
});

// ---------------------------------------------------------------- clear

test('clear: 返回清掉的条数，并清空内容', () => {
  const lru = createMemoryLru<number>({ capacity: 5 });
  lru.set('a', 1);
  lru.set('b', 2);
  lru.set('c', 3);

  assert.equal(lru.clear(), 3);
  assert.equal(lru.size, 0);
  assert.equal(lru.clear(), 0, '空的时候再清返回 0');
  assert.equal(lru.has('a'), false);
});

test('clear: 累计计数（hits/misses/evictions）不重置', () => {
  const lru = createMemoryLru<number>({ capacity: 1 });
  lru.set('a', 1);
  lru.set('b', 2); // 淘汰 a
  lru.get('a'); // miss
  lru.get('b'); // hit

  lru.clear('用户执行清空缓存命令');

  assert.deepEqual(lru.stats(), { hits: 1, misses: 1, evictions: 1, size: 0, capacity: 1 });
});

// ---------------------------------------------------------------- 边界：容量 1 / 0

test('边界：容量 1 时每次 set 新键都淘汰上一条', () => {
  const lru = createMemoryLru<string>({ capacity: 1 });
  lru.set('a', '1');
  assert.equal(lru.get('a'), '1');

  lru.set('b', '2');
  assert.equal(lru.has('a'), false);
  assert.equal(lru.has('b'), true);
  assert.equal(lru.size, 1);
  assert.equal(lru.stats().evictions, 1);

  // 容量 1 下 get 提升后再 set 另一个键，仍然只剩最新的那条。
  lru.get('b');
  lru.set('c', '3');
  assert.equal(lru.size, 1);
  assert.equal(lru.has('c'), true);
  assert.equal(lru.stats().evictions, 2);
});

test('边界：容量 0 时 set 是空操作，不存任何东西也不产生 evictions', () => {
  const lru = createMemoryLru<number>({ capacity: 0 });
  lru.set('a', 1);
  assert.equal(lru.size, 0);
  assert.equal(lru.has('a'), false);
  assert.equal(lru.get('a'), undefined);
  assert.equal(lru.stats().evictions, 0, '容量 0 不是「淘汰」，是「从未存进去」');
  assert.equal(lru.clear(), 0);
});

test('边界：容量 0 时 misses 照常累计（查询仍会发生）', () => {
  const lru = createMemoryLru<number>({ capacity: 0 });
  lru.get('a');
  lru.get('b');
  assert.deepEqual(
    { hits: lru.stats().hits, misses: lru.stats().misses },
    { hits: 0, misses: 2 },
  );
});

// ---------------------------------------------------------------- 规模行为

test('默认容量 500：写满 500 条后第 501 条淘汰最早写入的一条', () => {
  const lru = createMemoryLru<number>();
  for (let i = 0; i < 500; i++) lru.set(`k${i}`, i);
  assert.equal(lru.size, 500);
  assert.equal(lru.has('k0'), true);

  lru.set('k500', 500);
  assert.equal(lru.size, 500);
  assert.equal(lru.has('k0'), false, 'k0 是最早写入的，应被淘汰');
  assert.equal(lru.has('k500'), true);
  assert.equal(lru.stats().evictions, 1);
});

test('键是字符串：数字样式的字符串与数字不混淆（类型层面已保证，运行时按原样存）', () => {
  const lru = createMemoryLru<string>({ capacity: 5 });
  lru.set('1', 'one');
  lru.set('01', 'zero-one');
  assert.equal(lru.get('1'), 'one');
  assert.equal(lru.get('01'), 'zero-one');
  assert.equal(lru.size, 2);
});
