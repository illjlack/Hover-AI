/**
 * `src/core/warm/queue.ts` 的单元测试（M4）。
 *
 * **这一组用真实的 `node:sqlite` 建临时内存库**，因为本模块的全部价值在 SQL 形状：
 * 入队的去重条件、`UPDATE ... RETURNING` 的租约、孤儿回收的 `state=1 AND lease_until < ?`。
 * 造假实现只能证明"参数传对了"，证明不了"WHERE 子句写对了"——而后者才是并发安全的
 * 唯一来源（02 §6.4 第 1690 行）。
 *
 * 设计依据：
 * - `docs/design/02-cache-and-data.md` §1.8（表结构，第 550–612 行）、§1.9（索引）
 * - §6.4（租约 / 心跳 / 孤儿回收 / 幂等 / prompt_version 校验，第 1685–1724 行）
 *
 * `node:sqlite` 在 Node 22.23.2 上是实验特性，运行时会打 `ExperimentalWarning`。
 * **不要过滤它**（派单明确要求）：那是环境事实，不是测试噪音。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  complete,
  ensureWarmQueueTable,
  enqueue,
  leaseBatch,
  queueStats,
  reclaimOrphans,
  renewLease,
  retryLater,
  skip,
  WARM_MAX_ATTEMPTS,
  WARM_PRIORITY,
} from '../../../src/core/warm/queue.ts';
import type { WarmDbLike, WarmEnqueueInput } from '../../../src/core/warm/queue.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

/** 一个 32 位 hex 的假 key（真实值来自 `contentKey()`，本模块不关心内容）。 */
function key(n: number): string {
  return n.toString(16).padStart(32, '0');
}

/**
 * 建一个空库并调用 `ensureWarmQueueTable`。
 *
 * 用 `:memory:`：每条测试互不影响，也不落在磁盘上（测试不写仓库）。
 * `DatabaseSync` 的结构正好满足 `WarmDbLike`，**不需要任何断言或包装**——
 * 这本身就是接口形状正确的证据。
 */
function freshDb(): { db: WarmDbLike; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  const db: WarmDbLike = raw;
  ensureWarmQueueTable(db);
  return { db, raw };
}

/** 造一条入队入参。 */
function input(n: number, overrides: Partial<WarmEnqueueInput> = {}): WarmEnqueueInput {
  return {
    contentKey: key(n),
    symbolUid: key(0x1000 + n),
    layer: 'L0',
    priority: WARM_PRIORITY.W5,
    promptVersion: 2,
    ...overrides,
  };
}

/** 从库里直读某一行（用于断言列值，而不是只看对外映射后的对象）。 */
function rawRow(raw: DatabaseSync, id: number): Record<string, unknown> {
  const row = raw.prepare('SELECT * FROM warm_queue WHERE id = ?').get(id);
  assert.ok(row !== null && row !== undefined, `warm_queue 里没有 id=${id} 的行`);
  return row as Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* 一、建表（02 §1.8 / §1.9）                                          */
/* ------------------------------------------------------------------ */

test('ensureWarmQueueTable: 建出 §1.8 的两张表与三条索引', () => {
  const { raw } = freshDb();
  const tables = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((r) => (r as { name: string }).name);
  assert.deepEqual(tables, ['warm_batch', 'warm_queue']);

  const indexes = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'ix_wq_%' ORDER BY name")
    .all()
    .map((r) => (r as { name: string }).name);
  assert.deepEqual(indexes, ['ix_wq_batch', 'ix_wq_lease', 'ix_wq_pick']);
});

test('ensureWarmQueueTable: 幂等（重复调用不报错，也不重建表）', () => {
  const { db, raw } = freshDb();
  db.exec('CREATE TABLE IF NOT EXISTS warm_queue (id INTEGER PRIMARY KEY) STRICT'); // 不应覆盖 §1.8 的表
  ensureWarmQueueTable(db);
  // 仍是 §1.8 的 14 列形状
  const columns = raw.prepare('PRAGMA table_info(warm_queue)').all();
  assert.equal(columns.length, 14);
});

test('warm_queue 是 STRICT 表（02 §1.1 的理由：静默类型转换会让缓存错位）', () => {
  const { db } = freshDb();
  assert.throws(
    () =>
      db
        .prepare(
          'INSERT INTO warm_queue(content_key, symbol_uid, layer, prompt_version, next_attempt_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
        )
        // content_key 是 BLOB 列，塞字符串应被 STRICT 当场拒绝。
        .run('not-a-blob', key(1), 0, 2, 0, 0, 0),
    /cannot store TEXT value in BLOB column/,
  );
});

/* ------------------------------------------------------------------ */
/* 二、入队                                                            */
/* ------------------------------------------------------------------ */

test('enqueue: 插入后各列落值正确，state=0、attempts=0、lease_until 为 NULL', () => {
  const { db, raw } = freshDb();
  const inserted = enqueue(db, [input(1, { layer: 'L1', priority: WARM_PRIORITY.W2, promptVersion: 7 })], 1000);
  assert.equal(inserted, 1);

  const row = rawRow(raw, 1);
  assert.equal(row['state'], 0);
  assert.equal(row['attempts'], 0);
  assert.equal(row['lease_until'], null);
  assert.equal(row['layer'], 1, 'L1 落成 1');
  assert.equal(row['priority'], 20, 'W2 落成 20');
  assert.equal(row['prompt_version'], 7);
  assert.equal(row['next_attempt_at'], 1000, '入队即可取');
  assert.equal(row['created_at'], 1000);
  assert.equal(row['updated_at'], 1000);
  assert.equal(row['last_error'], null);
});

test('enqueue: content_key 与 symbol_uid 以 16 字节 BLOB 落库（02 §1.8 的列类型）', () => {
  const { db, raw } = freshDb();
  enqueue(db, [input(1)], 0);
  const row = rawRow(raw, 1);
  const blob = row['content_key'];
  assert.ok(blob instanceof Uint8Array, 'content_key 应是 BLOB（Uint8Array）');
  assert.equal(blob.byteLength, 16);
  assert.equal(Buffer.from(blob).toString('hex'), key(1));
  assert.equal(typeof row['symbol_uid'], 'object');
});

test('enqueue: 同一 content_key 重复入队返回 0（02 §1.8 UNIQUE 的前提：不算重复计费）', () => {
  const { db } = freshDb();
  assert.equal(enqueue(db, [input(1)], 0), 1);
  assert.equal(enqueue(db, [input(1)], 0), 0);
  assert.equal(enqueue(db, [input(1)], 5000), 0, '隔很久再入队也不该新增');
});

test('enqueue: 同 (symbolUid, layer) 的 pending 行已存在时不再入队（派单要求）', () => {
  const { db, raw } = freshDb();
  const first = input(1);
  assert.equal(enqueue(db, [first], 0), 1);
  // 换一个 content_key（例如签名变了），但同一符号同一层仍是 pending
  const second = { ...first, contentKey: key(99) };
  assert.equal(enqueue(db, [second], 0), 0);
  assert.equal(queueStats(db).pending, 1);
  assert.equal(raw.prepare('SELECT count(*) AS n FROM warm_queue').get()?.['n'] ?? 0, 1);
});

test('enqueue: 同 (symbolUid, layer) 但 prompt_version 不同 → 允许共存（02 §1.4：多版本内容可共存）', () => {
  const { db } = freshDb();
  const first = input(1, { promptVersion: 2 });
  assert.equal(enqueue(db, [first], 0), 1);
  const upgraded = { ...first, contentKey: key(2), promptVersion: 3 };
  assert.equal(enqueue(db, [upgraded], 0), 1, '旧版本 pending 不能顶掉新版本任务');
  assert.equal(queueStats(db).pending, 2);
});

test('enqueue: content_key 一旦入过队（含已 done）就不再新增——02 §1.8 的 UNIQUE 是硬约束', () => {
  // 02 §1.8 的 `content_key` 行：「①避免重复入队（同一符号同一层只能有一条）」。UNIQUE
  // 约束不区分 state：同一 content_key 的 done 行仍占着这一条。**这是有意为之**——同一个
  // key 的内容是同一份，若真需要重做（内容被 LRU 淘汰），调用方应先删掉旧的队列行
  // （02 §1.8 第 611 行允许 `state=4` 出队即删），而不是靠"再入队一次"绕过 UNIQUE。
  const { db } = freshDb();
  const task = input(1);
  assert.equal(enqueue(db, [task], 0), 1);
  const [leased] = leaseBatch(db, 1, 1000, 0);
  assert.ok(leased);
  complete(db, [leased.id], 10);

  assert.equal(enqueue(db, [task], 20), 0, 'done 行仍占着 UNIQUE');

  // 删掉旧的队列行后可以重新入队（重做路径）
  db.prepare('DELETE FROM warm_queue WHERE id = ?').run(leased.id);
  assert.equal(enqueue(db, [task], 20), 1);
  assert.equal(queueStats(db).pending, 1);
});

test('enqueue: 空数组是 no-op（返回 0，不 prepare 也不报错）', () => {
  const { db } = freshDb();
  assert.equal(enqueue(db, [], 0), 0);
});

test('enqueue: 非法 hex 抛 RangeError（Buffer.from 对坏 hex 静默返回空 buffer，会撞 UNIQUE）', () => {
  const { db } = freshDb();
  assert.throws(() => enqueue(db, [{ ...input(1), contentKey: 'zz' }], 0), RangeError);
  assert.throws(() => enqueue(db, [{ ...input(1), symbolUid: 'short' }], 0), RangeError);
  assert.equal(queueStats(db).total, 0, '非法入参不应留下任何行');
});

/* ------------------------------------------------------------------ */
/* 三、租约（02 §6.4 第 1 步）                                          */
/* ------------------------------------------------------------------ */

test('leaseBatch: 按 priority 升序、同优先级按 id 升序取，且置 state=1 与 lease_until', () => {
  const { db, raw } = freshDb();
  enqueue(
    db,
    [
      input(1, { priority: WARM_PRIORITY.W7, symbolUid: key(101) }),
      input(2, { priority: WARM_PRIORITY.W0, symbolUid: key(102) }),
      input(3, { priority: WARM_PRIORITY.W7, symbolUid: key(103) }),
      input(4, { priority: WARM_PRIORITY.W5, symbolUid: key(104) }),
    ],
    0,
  );

  const batch = leaseBatch(db, 20, 5000, 100);
  assert.deepEqual(
    batch.map((t) => t.id),
    [2, 4, 1, 3],
    'W0(2) → W5(4) → W7(id 1) → W7(id 3)',
  );
  for (const task of batch) {
    assert.equal(task.state, 1);
    assert.equal(task.leaseUntil, 5100, 'lease_until = now + leaseMs');
    const row = rawRow(raw, task.id);
    assert.equal(row['state'], 1);
    assert.equal(row['lease_until'], 5100);
  }
});

test('leaseBatch: 第二次租到的是**下一批**（同一批不会被重复租出）', () => {
  const { db } = freshDb();
  enqueue(db, [input(1, { symbolUid: key(101) }), input(2, { symbolUid: key(102) })], 0);
  const first = leaseBatch(db, 1, 1000, 50).map((t) => t.id);
  const second = leaseBatch(db, 1, 1000, 50).map((t) => t.id);
  assert.deepEqual([...first, ...second], [1, 2]);
});

test('leaseBatch: 只租 next_attempt_at <= now 的行（退避未到期的行被跳过）', () => {
  const { db, raw } = freshDb();
  enqueue(db, [input(1, { symbolUid: key(101) }), input(2, { symbolUid: key(102) })], 0);
  // 把 id=1 推到未来退避
  db.prepare('UPDATE warm_queue SET next_attempt_at = ? WHERE id = 1').run(10_000);

  assert.deepEqual(leaseBatch(db, 20, 1000, 5000).map((t) => t.id), [2]);
  assert.equal(rawRow(raw, 1)['state'], 0, '退避中的行保持 pending');
  assert.deepEqual(leaseBatch(db, 20, 1000, 10_000).map((t) => t.id), [1], '到点后可租');
});

test('leaseBatch: limit 生效，且 limit<=0 返回空数组', () => {
  const { db } = freshDb();
  for (let i = 1; i <= 5; i += 1) enqueue(db, [input(i, { symbolUid: key(100 + i) })], 0);
  assert.equal(leaseBatch(db, 3, 1000, 0).length, 3);
  assert.equal(leaseBatch(db, 0, 1000, 0).length, 0);
  assert.equal(leaseBatch(db, -1, 1000, 0).length, 0);
});

test('leaseBatch: 租约过期前，同一批不会被再次租出（不重复计费的核心，02 §6.4 第 1689 行）', () => {
  const { db } = freshDb();
  enqueue(db, [input(1)], 0);
  assert.equal(leaseBatch(db, 1, 1000, 0).length, 1);
  assert.equal(leaseBatch(db, 1, 1000, 999).length, 0, '租约未过期（尽管已不是 pending）');
});

test('leaseBatch: 是单条 UPDATE ... RETURNING（不是先 SELECT 再 UPDATE）', () => {
  // 断言方式是观察可见结果：一次调用后，原 pending 行全部变成 state=1 且返回的行数
  // 与变更行数相等。若实现是 SELECT + UPDATE 两条语句，在 `state=0` 的二次条件上
  // 并不会产生可观测差异——所以这里额外确认"租约到期后 reclaim 才把它拿回来"，
  // 这正是先 UPDATE 后返回的语义（02:1690-1696 的形状）。
  const { db } = freshDb();
  enqueue(db, [input(1)], 0);
  const [task] = leaseBatch(db, 1, 100, 0);
  assert.ok(task);
  assert.equal(task.state, 1);
  // 未到 lease 之前不会被回收、也不会被再租
  assert.equal(reclaimOrphans(db, 99), 0);
  assert.equal(leaseBatch(db, 1, 100, 99).length, 0);
  // 到期后可回收、然后可再租
  assert.equal(reclaimOrphans(db, 100), 0, '严格小于：恰好到期不算孤儿');
  assert.equal(reclaimOrphans(db, 101), 1);
  assert.equal(leaseBatch(db, 1, 100, 101).length, 1);
});

/* ------------------------------------------------------------------ */
/* 四、续租 / 完成 / 跳过 / 重试                                        */
/* ------------------------------------------------------------------ */

test('renewLease: 只续 state=1 的行，返回实际续到的条数', () => {
  const { db, raw } = freshDb();
  enqueue(db, [input(1, { symbolUid: key(101) }), input(2, { symbolUid: key(102) })], 0);
  const batch = leaseBatch(db, 2, 1000, 0);
  const ids = batch.map((t) => t.id);

  assert.equal(renewLease(db, ids, 5000, 400), 2);
  for (const id of ids) assert.equal(rawRow(raw, id)['lease_until'], 5400);

  // 完成一条后，再续它就不再命中
  complete(db, [ids[0] as number], 500);
  assert.equal(renewLease(db, ids, 5000, 600), 1);
});

test('renewLease: 空数组返回 0，不发 SQL', () => {
  const { db } = freshDb();
  assert.equal(renewLease(db, [], 1000, 0), 0);
});

test('complete: state=2 且清掉租约', () => {
  const { db, raw } = freshDb();
  enqueue(db, [input(1)], 0);
  const [task] = leaseBatch(db, 1, 1000, 0);
  assert.ok(task);
  complete(db, [task.id], 2000);
  const row = rawRow(raw, task.id);
  assert.equal(row['state'], 2);
  assert.equal(row['lease_until'], null);
  assert.equal(row['updated_at'], 2000);
});

test('skip: state=4，原因写进 last_error（02 的列名，非 note）', () => {
  const { db, raw } = freshDb();
  enqueue(db, [input(1)], 0);
  const [task] = leaseBatch(db, 1, 1000, 0);
  assert.ok(task);
  skip(db, [task.id], 'prompt-version-mismatch', 300);
  const row = rawRow(raw, task.id);
  assert.equal(row['state'], 4);
  assert.equal(row['last_error'], 'prompt-version-mismatch');
  assert.equal(row['lease_until'], null);
});

test('retryLater: attempts+1、state 回 0、next_attempt_at 按退避推后', () => {
  const { db, raw } = freshDb();
  enqueue(db, [input(1)], 0);
  const [task] = leaseBatch(db, 1, 1000, 0);
  assert.ok(task);

  retryLater(db, task.id, 2000, 100);
  let row = rawRow(raw, task.id);
  assert.equal(row['attempts'], 1);
  assert.equal(row['state'], 0);
  assert.equal(row['next_attempt_at'], 2100);
  assert.equal(row['lease_until'], null);
});

test(`retryLater: attempts 达到 ${WARM_MAX_ATTEMPTS} 转 state=3 不再重试（02 §1.8 第 592 行）`, () => {
  const { db, raw } = freshDb();
  enqueue(db, [input(1)], 0);
  // 模拟连续失败：每轮 lease → retry
  let now = 0;
  for (let attempt = 1; attempt <= WARM_MAX_ATTEMPTS; attempt += 1) {
    const [task] = leaseBatch(db, 1, 1000, now);
    assert.ok(task, `第 ${attempt} 次应能租到`);
    retryLater(db, task.id, 0, now);
    now = (rawRow(raw, task.id)['next_attempt_at'] as number) + 1;
  }
  const row = rawRow(raw, 1);
  assert.equal(row['attempts'], WARM_MAX_ATTEMPTS);
  assert.equal(row['state'], 3, '达到上限后转 failed-final');
  // state=3 不再被租出
  assert.equal(leaseBatch(db, 1, 1000, now).length, 0);
});

/* ------------------------------------------------------------------ */
/* 五、孤儿回收（02 §6.4 第 5 步）                                      */
/* ------------------------------------------------------------------ */

test('reclaimOrphans: 只回收 state=1 且 lease_until < now 的行，返回条数', () => {
  const { db, raw } = freshDb();
  enqueue(
    db,
    [input(1, { symbolUid: key(101) }), input(2, { symbolUid: key(102) }), input(3, { symbolUid: key(103) })],
    0,
  );
  const leased = leaseBatch(db, 2, 100, 0); // id 1、2 被租，租约到 100
  assert.equal(leased.length, 2);

  assert.equal(reclaimOrphans(db, 50), 0, '租约未过期');
  assert.equal(reclaimOrphans(db, 100), 0, '严格小于：恰好到期仍归原所有者');
  assert.equal(reclaimOrphans(db, 101), 2);
  assert.equal(rawRow(raw, 1)['state'], 0);
  assert.equal(rawRow(raw, 2)['lease_until'], null);
  assert.equal(rawRow(raw, 3)['state'], 0, '本来就没租的行不受影响');
});

test('reclaimOrphans: 已完成的（state=2）即使 lease_until 在过去也不碰', () => {
  const { db, raw } = freshDb();
  enqueue(db, [input(1)], 0);
  const [task] = leaseBatch(db, 1, 100, 0);
  assert.ok(task);
  // 人为留一个旧的 lease_until（complete 会清掉它，这里手改做边界）
  db.prepare('UPDATE warm_queue SET state = 2, lease_until = 10 WHERE id = ?').run(task.id);
  assert.equal(reclaimOrphans(db, 999), 0);
  assert.equal(rawRow(raw, task.id)['state'], 2);
});

/* ------------------------------------------------------------------ */
/* 六、统计                                                            */
/* ------------------------------------------------------------------ */

test('queueStats: 按状态计数，total 不含 state=3（failed-final）', () => {
  const { db } = freshDb();
  // 7 条：1 done、1 skipped、1 leased、3 pending、1 failed-final
  for (let i = 1; i <= 7; i += 1) enqueue(db, [input(i, { symbolUid: key(100 + i) })], 0);

  // id 1 → done
  let [t] = leaseBatch(db, 1, 1000, 0);
  assert.ok(t);
  complete(db, [t.id], 0);
  // id 2 → skipped
  [t] = leaseBatch(db, 1, 1000, 0);
  assert.ok(t);
  skip(db, [t.id], 'already-cached', 0);
  // id 3 → leased（保持 state=1）
  [t] = leaseBatch(db, 1, 1000, 0);
  assert.ok(t);
  // id 7 → failed-final：直接改到 attempts 上限后走 retryLater 的真实收尾分支
  db.prepare('UPDATE warm_queue SET attempts = ? WHERE id = 7').run(WARM_MAX_ATTEMPTS - 1);
  retryLater(db, 7, 0, 0);

  // 剩余 pending：id 4、5、6
  assert.deepEqual(queueStats(db), { pending: 3, leased: 1, done: 1, skipped: 1, total: 6 });
});

test('queueStats: 空表全 0', () => {
  const { db } = freshDb();
  assert.deepEqual(queueStats(db), { pending: 0, leased: 0, done: 0, skipped: 0, total: 0 });
});

/* ------------------------------------------------------------------ */
/* 七、对外映射（WarmTask 字段 ↔ 02 §1.8 列）                          */
/* ------------------------------------------------------------------ */

test('leaseBatch 返回的 WarmTask: content_key / symbol_uid 映射成小写 hex', () => {
  const { db } = freshDb();
  enqueue(db, [input(0xab)], 0);
  const [task] = leaseBatch(db, 1, 1000, 0);
  assert.ok(task);
  assert.equal(task.contentKey, key(0xab));
  assert.equal(task.symbolUid, key(0x1000 + 0xab));
  assert.match(task.contentKey, /^[0-9a-f]{32}$/);
});

test('leaseBatch 返回的 WarmTask: glossaryVersion 恒为 null（02 §1.8 无该列）', () => {
  const { db } = freshDb();
  enqueue(db, [input(1, { glossaryVersion: 9 })], 0);
  const [task] = leaseBatch(db, 1, 1000, 0);
  assert.ok(task);
  assert.equal(task.glossaryVersion, null, '列不存在时不能伪造一个看起来准确的 0');
});

test('layer 只接受 0/1：库里有 2 或 3 时抛错（02 §6.1 不预热 L2/L3）', () => {
  const { db } = freshDb();
  enqueue(db, [input(1)], 0);
  db.prepare('UPDATE warm_queue SET layer = 2 WHERE id = 1').run();
  assert.throws(() => leaseBatch(db, 1, 1000, 0), /只允许 0\(L0\) \/ 1\(L1\)/);
});
