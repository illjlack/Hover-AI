/**
 * `src/core/inflight.ts` 的单元测试（`docs/design/03-extension-arch.md` §5.5）。
 *
 * 断言口径说明：这里**不测「能跑通」**，只测三件会静默出错的事——
 * 1. 合流是否真的返回**同一个 promise 对象**（返回不同的对象时，`await` 仍能拿到
 *    结果，但「剩余等待时间」的语义已经丢了，测试不会红）；
 * 2. 落定后条目是否真的删除（不删时 `peek` 会把一个已完成的旧 promise 交给悬停
 *    路径，用户会看到过期内容）；
 * 3. 被取消 / 失败的 promise 是否会产生 unhandledRejection（Node 默认会因此
 *    终止进程，而预取失败本应完全静默，03 §5.4）。
 *
 * 第 3 条必须用真实的 `process.on('unhandledRejection')` 观察：`assert.rejects`
 * 只能证明「调用方拿到错误」，证明不了「没有第二个 observer 漏在外面」。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { InflightMap } from '../../src/core/inflight.ts';

/** 让出两轮事件循环：一次给 promise 的 then 回调，一次给 Node 的 unhandled 检测。 */
function settleTicks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

// ---------------------------------------------------------------- 合流

test('run: 同 key 两次返回同一个 promise 对象，并触发 onJoin', async () => {
  const joins: string[] = [];
  const starts: string[] = [];
  const map = new InflightMap<number>({
    onJoin: (key) => joins.push(key),
    onStart: (key) => starts.push(key),
  });

  let resolveFactory!: (value: number) => void;
  const factoryPromise = new Promise<number>((resolve) => {
    resolveFactory = resolve;
  });
  let factoryCalls = 0;

  const first = map.run('k', () => {
    factoryCalls += 1;
    return factoryPromise;
  });
  const second = map.run('k', () => {
    factoryCalls += 1;
    return factoryPromise;
  });

  // 必须是同一个对象，不是「两个都能 resolve 成 7 的 promise」。
  assert.equal(first, second);
  assert.equal(first, factoryPromise);
  assert.equal(factoryCalls, 1, '同 key 只允许调一次 factory');
  assert.deepEqual(starts, ['k']);
  assert.deepEqual(joins, ['k']);

  resolveFactory(7);
  assert.equal(await second, 7);
});

test('run: 不同 key 各发一次，互不合流', async () => {
  const map = new InflightMap<string>();
  let calls = 0;
  const make = (): Promise<string> => {
    calls += 1;
    return Promise.resolve('v');
  };

  const a = map.run('a', make);
  const b = map.run('b', make);
  assert.notEqual(a, b);
  assert.equal(calls, 2);
  assert.deepEqual(await Promise.all([a, b]), ['v', 'v']);
});

test('run: 落定后条目删除，peek 返回 undefined、size 归零', async () => {
  const settles: [string, string][] = [];
  const map = new InflightMap<number>({ onSettle: (key, outcome) => settles.push([key, outcome]) });

  const p = map.run('k', () => Promise.resolve(1));
  assert.equal(map.has('k'), true);
  assert.equal(map.size, 1);
  // 落定前 peek 拿到的就是 run 返回的那个对象（§5.5 的合流入口）。
  assert.equal(map.peek('k'), p);

  assert.equal(await p, 1);
  // 观察者先于 await 的续体执行，所以这里条目已经删了；再等一轮保险。
  await settleTicks();
  assert.equal(map.peek('k'), undefined, '已完成的 promise 不得再被 peek 到');
  assert.equal(map.has('k'), false);
  assert.equal(map.size, 0);
  assert.deepEqual(settles, [['k', 'ok']]);
});

// ---------------------------------------------------------------- 失败路径

test('run: factory reject 时调用方仍可 await assert.rejects，且表里已清理', async () => {
  const settles: [string, string][] = [];
  const map = new InflightMap<number>({ onSettle: (key, outcome) => settles.push([key, outcome]) });

  const err = new Error('网关 500');
  const p = map.run('k', () => Promise.reject(err));

  await assert.rejects(p, (e: unknown) => e === err);
  await settleTicks();

  assert.equal(map.has('k'), false, '失败的条目也必须删除，否则 size 永久不降');
  assert.equal(map.size, 0);
  assert.deepEqual(settles, [['k', 'error']]);
});

test('run: factory 同步抛错时不留在表里，返回 rejected promise', async () => {
  const map = new InflightMap<number>();
  const p = map.run('k', () => {
    throw new Error('同步炸了');
  });

  assert.equal(map.has('k'), false, '同步抛错发生在入表之前');
  assert.equal(map.size, 0);
  await assert.rejects(p, /同步炸了/);
});

test('cancel: 被取消的条目落定时的 reject 不产生 unhandledRejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const settles: [string, string][] = [];
    const map = new InflightMap<number>({ onSettle: (key, outcome) => settles.push([key, outcome]) });

    let rejectFactory!: (e: unknown) => void;
    // 故意不保存 run 的返回值：模拟「预取请求已无人 await」的真实场景。
    map.run('k', () => new Promise<number>((_resolve, reject) => {
      rejectFactory = reject;
    }));

    assert.equal(map.cancel('k'), true);
    assert.equal(map.has('k'), false, 'cancel 必须立刻从表里移除，不等落定');

    // factory 的 promise 随后以 AbortError 落定——这一步在真实路径里由 fetch 触发。
    rejectFactory(new Error('AbortError'));
    await settleTicks();
    assert.deepEqual(unhandled, [], '取消路径的 reject 不得冒到 process');
    assert.deepEqual(settles, [['k', 'error']], '被取消也要记一次 error 落定统计');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('onSettle 抛错不影响合流结果', async () => {
  const map = new InflightMap<number>({
    onSettle: () => {
      throw new Error('统计回调自己炸了');
    },
  });
  const p = map.run('k', () => Promise.resolve(3));
  assert.equal(await p, 3);
  await settleTicks();
  assert.equal(map.size, 0);
});

// ---------------------------------------------------------------- 取消

test('cancel: 调注册的 abort，没有条目时返回 false', () => {
  const map = new InflightMap<number>();
  let aborted = 0;

  assert.equal(map.cancel('missing'), false);

  map.run('k', () => new Promise<number>(() => {}));
  map.registerAbort('k', () => {
    aborted += 1;
  });

  assert.equal(map.cancel('k'), true);
  assert.equal(aborted, 1);
  assert.equal(map.cancel('k'), false, '第二次取消同一 key 返回 false');
});

test('cancel: abort 回调自己抛错被吞掉，cancel 仍返回 true', () => {
  const map = new InflightMap<number>();
  map.run('k', () => new Promise<number>(() => {}));
  map.registerAbort('k', () => {
    throw new Error('controller 坏了');
  });

  assert.ok(map.cancel('k'));
  assert.equal(map.has('k'), false);
});

test('cancelAll: 取消全部并返回个数（窗口失焦、deactivate）', () => {
  const map = new InflightMap<number>();
  const aborted: string[] = [];
  for (const key of ['a', 'b', 'c']) {
    map.run(key, () => new Promise<number>(() => {}));
    map.registerAbort(key, () => aborted.push(key));
  }
  assert.equal(map.size, 3);

  assert.equal(map.cancelAll(), 3);
  assert.equal(map.size, 0);
  assert.deepEqual(aborted.sort(), ['a', 'b', 'c']);
  assert.equal(map.cancelAll(), 0);
});

test('cancel 后立即重发：旧 promise 迟到落定不得删掉新条目', async () => {
  const map = new InflightMap<string>();
  let resolveOld!: (v: string) => void;

  map.run('k', () => new Promise<string>((resolve) => {
    resolveOld = resolve;
  }));
  map.cancel('k');

  // 取消后同一 key 立刻重发（用户又移回这个符号）。
  const fresh = map.run('k', () => Promise.resolve('new'));
  assert.equal(map.has('k'), true);

  // 旧 promise 此时才落定：身份比较必须让它不删新条目。
  resolveOld('old');
  await settleTicks();
  assert.equal(map.has('k'), false, '新条目在它自己的落定后删除');
  assert.equal(await fresh, 'new');
});

// ---------------------------------------------------------------- registerAbort 约定

test('registerAbort: 条目不存在时忽略，不暂存给未来的 key', () => {
  const map = new InflightMap<number>();
  let aborted = 0;
  map.registerAbort('k', () => {
    aborted += 1;
  });

  // 之后的 run 不应该捡到上面那个注册。
  map.run('k', () => new Promise<number>(() => {}));
  map.cancel('k');
  assert.equal(aborted, 0);
});

test('registerAbort: 首次注册生效，后来的不覆盖（合流方不夺走取消权）', () => {
  const map = new InflightMap<number>();
  const calls: string[] = [];
  map.run('k', () => new Promise<number>(() => {}));

  map.registerAbort('k', () => calls.push('owner'));
  map.registerAbort('k', () => calls.push('joiner'));
  map.cancel('k');

  assert.deepEqual(calls, ['owner']);
});

test('registerAbort: 落定后旧 abort 不会再被调用', async () => {
  const map = new InflightMap<number>();
  let aborted = 0;
  map.run('k', () => Promise.resolve(1));
  map.registerAbort('k', () => {
    aborted += 1;
  });

  await settleTicks();
  assert.equal(map.has('k'), false);
  assert.equal(aborted, 0, '已落定的条目不应再触发 abort');
});
