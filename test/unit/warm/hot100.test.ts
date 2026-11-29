/**
 * `src/core/warm/hot100.ts` 的单元测试（M4 的 hot-100 首启预热，02 §6.1 的 W5）。
 *
 * 覆盖点：
 * - `selectHotFiles`：降序 + 同值按 relPath 升序（稳定可复现）、`topN<=0`；
 * - `estimateHot100Cost`：`calls = symbols × layers`、`hours = calls × interval / 3600000`，
 *   并**用 02 §6.5 的实测数当标尺**（4,966 符号 × L0+L1 × 1.1s ≈ 3.0h）——这条标尺能抓出
 *   "把并发当除数"的实现错误（那种写法的结果是 0.76h）；
 * - `buildFirstRunPrompt`：小时数由 `est` 算出，不是写死的 "3.0"；
 * - `needsFirstRunPrompt` / `markFirstRunDone` / `markFirstRunSkipped`：`meta` 键的读写；
 * - 两条路都要有：`selectHotFiles` / `estimate` / `buildFirstRunPrompt` 是纯函数（无需 DB），
 *   `meta` 一组用**真实** `node:sqlite` 建临时库（这些函数的价值就在 SQL）。
 *
 * 设计依据：
 * - `docs/design/02-cache-and-data.md` §6.1（第 1614–1625 行，W5 与实测依据）、§6.5（第 1724–1745 行）
 * - `docs/design/05-engineering.md` §M4（第 215、225、235 行）
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  buildFirstRunPrompt,
  estimateHot100Cost,
  HOT100_META_KEY,
  markFirstRunDone,
  markFirstRunSkipped,
  needsFirstRunPrompt,
  readFirstRunState,
  selectHotFiles,
} from '../../../src/core/warm/hot100.ts';
import type { ChurnFile } from '../../../src/core/warm/hot100.ts';
import type { WarmDbLike } from '../../../src/core/warm/queue.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

function churn(relPath: string, commitTouchCount: number, functionCount: number): ChurnFile {
  return { relPath, commitTouchCount, functionCount };
}

/**
 * 02 §6.5 第 1746 行的实测值（W5 的标尺）：
 * top-100 churn 文件（89 个 cpp/h）含 **4,966 个函数定义**，L0+L1 = 9,932 次请求，
 * 4,966 × 1.1s = 5,463s = 1.52h；9,932 × 1.1s = 10,925s = 3.03h。
 */
const MEASURED_HOT_FILES: readonly ChurnFile[] = [
  churn('foundation/graphic/graphic_2d/a.cpp', 400, 3000),
  churn('foundation/graphic/graphic_2d/b.cpp', 300, 1500),
  churn('foundation/graphic/graphic_2d/c.h', 200, 466),
  // 合计 4,966 个函数定义
];

/** 真实 `node:sqlite` 的临时库。`DatabaseSync` 的结构直接满足 `WarmDbLike`。 */
function freshDb(): { db: WarmDbLike; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  return { db: raw, raw };
}

/* ------------------------------------------------------------------ */
/* 一、selectHotFiles                                                  */
/* ------------------------------------------------------------------ */

test('selectHotFiles: 按 commitTouchCount 降序，同值按 relPath 升序（稳定可复现）', () => {
  const files = [
    churn('z.cpp', 10, 1),
    churn('b.cpp', 30, 1),
    churn('a.cpp', 30, 1),
    churn('m.cpp', 20, 1),
    churn('c.cpp', 30, 1),
  ];
  const picked = selectHotFiles(files, 5);
  assert.deepEqual(
    picked.map((f) => f.relPath),
    ['a.cpp', 'b.cpp', 'c.cpp', 'm.cpp', 'z.cpp'],
    '30 次的按 relPath 升序（a<b<c），再 20、再 10',
  );
});

test('selectHotFiles: 输入顺序不同但内容相同 → 结果逐项相同（可复现）', () => {
  // 这一条是"两台机器预热同一集合"的前提：同分文件的次序不能依赖输入顺序。
  const a = [churn('x.cpp', 5, 1), churn('y.cpp', 5, 1), churn('z.cpp', 5, 1)];
  const b = [churn('z.cpp', 5, 1), churn('x.cpp', 5, 1), churn('y.cpp', 5, 1)];
  assert.deepEqual(selectHotFiles(a, 3), selectHotFiles(b, 3));
  assert.deepEqual(
    selectHotFiles(a, 3).map((f) => f.relPath),
    ['x.cpp', 'y.cpp', 'z.cpp'],
  );
});

test('selectHotFiles: topN 截断到前 N 个', () => {
  const files = [churn('a.cpp', 3, 1), churn('b.cpp', 2, 1), churn('c.cpp', 1, 1)];
  assert.deepEqual(
    selectHotFiles(files, 2).map((f) => f.relPath),
    ['a.cpp', 'b.cpp'],
  );
});

test('selectHotFiles: topN <= 0 返回空数组（0 表示"关掉"）', () => {
  const files = [churn('a.cpp', 3, 1)];
  assert.deepEqual(selectHotFiles(files, 0), []);
  assert.deepEqual(selectHotFiles(files, -5), []);
});

test('selectHotFiles: topN 大于文件数时返回全部', () => {
  const files = [churn('a.cpp', 1, 1), churn('b.cpp', 2, 1)];
  assert.equal(selectHotFiles(files, 100).length, 2);
});

test('selectHotFiles: 不修改入参数组的顺序', () => {
  const files = [churn('b.cpp', 1, 1), churn('a.cpp', 2, 1)];
  const before = files.map((f) => f.relPath);
  selectHotFiles(files, 2);
  assert.deepEqual(
    files.map((f) => f.relPath),
    before,
    '排序必须在副本上做',
  );
});

test('selectHotFiles: 空输入返回空数组', () => {
  assert.deepEqual(selectHotFiles([], 100), []);
});

/* ------------------------------------------------------------------ */
/* 二、estimateHot100Cost（02 §6.5 的算式）                             */
/* ------------------------------------------------------------------ */

test('estimateHot100Cost: calls = symbols × layersPerSymbol', () => {
  const files = [churn('a.cpp', 10, 100), churn('b.cpp', 5, 50)];
  assert.equal(estimateHot100Cost(files, { layersPerSymbol: 1, intervalMs: 1100 }).calls, 150);
  assert.equal(estimateHot100Cost(files, { layersPerSymbol: 2, intervalMs: 1100 }).calls, 300);
});

test('estimateHot100Cost: wallClockHours = calls × intervalMs / 3600000', () => {
  const files = [churn('a.cpp', 1, 1000)];
  // 2000 次 × 1100ms = 2,200,000ms = 0.6111h
  const est = estimateHot100Cost(files, { layersPerSymbol: 2, intervalMs: 1100 });
  assert.equal(est.symbols, 1000);
  assert.equal(est.calls, 2000);
  assert.ok(Math.abs(est.wallClockHours - 2_200_000 / 3_600_000) < 1e-9);
});

test('estimateHot100Cost: 与 02 §6.5 的实测标尺对齐（4,966 符号 × L0+L1 × 1.1s ≈ 3.03h）', () => {
  // 这条是"抓实现错误"的标尺：若有人把并发当除数（calls × interval / 4），
  // 结果会是 0.76h，与文档的 3.0h 差 4 倍——这正是 02 §6.5 第 1742 行明确否定的算法。
  const est = estimateHot100Cost(MEASURED_HOT_FILES, { layersPerSymbol: 2, intervalMs: 1100 });
  assert.equal(est.symbols, 4966);
  assert.equal(est.calls, 9932);
  assert.ok(
    Math.abs(est.wallClockHours - 3.03) < 0.01,
    `应为 3.03h（9,932 × 1.1s），实际 ${est.wallClockHours}h；若得到 0.76h 说明把并发当了除数`,
  );
  // 单层 4,966 × 1.1s = 1.52h
  const single = estimateHot100Cost(MEASURED_HOT_FILES, { layersPerSymbol: 1, intervalMs: 1100 });
  assert.ok(Math.abs(single.wallClockHours - 1.52) < 0.01);
});

test('estimateHot100Cost: intervalMs 变短时墙钟按比例缩短（仍是线性，无"÷并发"）', () => {
  const files = [churn('a.cpp', 1, 100)];
  const at1100 = estimateHot100Cost(files, { layersPerSymbol: 1, intervalMs: 1100 });
  const at2200 = estimateHot100Cost(files, { layersPerSymbol: 1, intervalMs: 2200 });
  assert.ok(Math.abs(at2200.wallClockHours / at1100.wallClockHours - 2) < 1e-9, '间隔翻倍 → 时间翻倍');
});

test('estimateHot100Cost: 空集合 → 0 符号 0 调用 0 小时', () => {
  const est = estimateHot100Cost([], { layersPerSymbol: 2, intervalMs: 1100 });
  assert.deepEqual(est, { symbols: 0, calls: 0, wallClockHours: 0 });
});

test('estimateHot100Cost: 负 functionCount 被夹到 0（外部统计可能有脏值）', () => {
  const est = estimateHot100Cost([churn('a.cpp', 1, -50)], { layersPerSymbol: 1, intervalMs: 1100 });
  assert.equal(est.symbols, 0);
  assert.equal(est.calls, 0);
});

/* ------------------------------------------------------------------ */
/* 三、buildFirstRunPrompt（05 §M4 DoD 第 235 行）                      */
/* ------------------------------------------------------------------ */

test('buildFirstRunPrompt: 文案里的小时数由 est 算出，不是写死的 3.0', () => {
  const est = estimateHot100Cost(MEASURED_HOT_FILES, { layersPerSymbol: 2, intervalMs: 1100 });
  const prompt = buildFirstRunPrompt(est);
  assert.match(prompt.message, /3\.0 小时/, '4,966 符号 L0+L1 → 3.0 小时');
  assert.match(prompt.message, /4966 个符号/);
  assert.match(prompt.message, /9932 次调用/);

  // 换一个集合：文案必须跟着变，不能还是 3.0
  const small = estimateHot100Cost([churn('a.cpp', 1, 100)], { layersPerSymbol: 1, intervalMs: 1100 });
  const smallPrompt = buildFirstRunPrompt(small);
  assert.doesNotMatch(smallPrompt.message, /3\.0 小时/, '小集合不应出现 3.0 小时');
  assert.match(smallPrompt.message, /0\.0 小时/, '100 次 × 1.1s ≈ 0.03h → 0.0');
});

test('buildFirstRunPrompt: 文案能区分 L0 单层与 L0+L1 两层', () => {
  const files = [churn('a.cpp', 1, 100)];
  const single = buildFirstRunPrompt(estimateHot100Cost(files, { layersPerSymbol: 1, intervalMs: 1100 }));
  const double = buildFirstRunPrompt(estimateHot100Cost(files, { layersPerSymbol: 2, intervalMs: 1100 }));
  assert.match(single.message, /L0 一层/);
  assert.match(double.message, /L0\+L1 两层/);
});

test('buildFirstRunPrompt: 提供"开始/跳过"两个按钮文案，且说明可中断、可续跑、跳过不阻塞', () => {
  const est = estimateHot100Cost(MEASURED_HOT_FILES, { layersPerSymbol: 2, intervalMs: 1100 });
  const prompt = buildFirstRunPrompt(est);
  assert.equal(prompt.startLabel, '开始预热');
  assert.equal(prompt.skipLabel, '跳过');
  assert.match(prompt.message, /可随时暂停或中断/);
  assert.match(prompt.message, /续跑/);
  assert.match(prompt.message, /跳过不影响悬停/);
});

/* ------------------------------------------------------------------ */
/* 四、首启标记（meta 表，真实 SQLite 临时库）                           */
/* ------------------------------------------------------------------ */

test('meta 键名：warm.hot100_state（02 §1.1 未定义，本模块新增）', () => {
  assert.equal(HOT100_META_KEY, 'warm.hot100_state');
});

test('needsFirstRunPrompt: 空库 → true（要问）', () => {
  const { db } = freshDb();
  assert.equal(needsFirstRunPrompt(db), true);
  assert.equal(readFirstRunState(db), null);
});

test('markFirstRunDone: 之后不再问，状态为 done，updated_at 落值', () => {
  const { db, raw } = freshDb();
  markFirstRunDone(db, 12345);
  assert.equal(needsFirstRunPrompt(db), false);
  assert.equal(readFirstRunState(db), 'done');
  const row = raw.prepare('SELECT value, updated_at FROM meta WHERE key = ?').get(HOT100_META_KEY);
  assert.deepEqual({ ...(row as Record<string, unknown>) }, { value: 'done', updated_at: 12345 });
});

test('markFirstRunSkipped: 之后不再问，状态为 skipped（跳过只问一次，05 §7.3 第 1485 行）', () => {
  const { db } = freshDb();
  markFirstRunSkipped(db, 777);
  assert.equal(needsFirstRunPrompt(db), false);
  assert.equal(readFirstRunState(db), 'skipped');
});

test('标记可覆盖：先 skipped 再 done（用户后来手动开始了）只留一行', () => {
  const { db, raw } = freshDb();
  markFirstRunSkipped(db, 1);
  markFirstRunDone(db, 2);
  assert.equal(readFirstRunState(db), 'done');
  const count = raw.prepare('SELECT count(*) AS n FROM meta WHERE key = ?').get(HOT100_META_KEY);
  assert.equal((count as Record<string, unknown>)['n'], 1, 'ON CONFLICT DO UPDATE 不应留下两行');
});

test('meta 表不存在时自动建（幂等，且与 §1.1 的 DDL 同形）', () => {
  const { db, raw } = freshDb();
  // 空库：needsFirstRunPrompt 自己会建表
  assert.equal(needsFirstRunPrompt(db), true);
  const columns = raw.prepare('PRAGMA table_info(meta)').all();
  assert.equal(columns.length, 3, 'key / value / updated_at');
});

test('meta 是不可信数据源：未知取值当作"没问过"（宁可多问一次，不静默烧钱）', () => {
  const { db } = freshDb();
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT, WITHOUT ROWID`);
  db.prepare('INSERT INTO meta(key, value, updated_at) VALUES(?,?,?)').run(HOT100_META_KEY, 'garbage', 0);
  assert.equal(readFirstRunState(db), null);
  assert.equal(needsFirstRunPrompt(db), true);
});

test('meta.value 是 STRICT 的 TEXT 列：本模块写入的确实是字符串', () => {
  const { db, raw } = freshDb();
  markFirstRunDone(db, 0);
  const row = raw.prepare('SELECT typeof(value) AS t FROM meta WHERE key = ?').get(HOT100_META_KEY);
  assert.equal((row as Record<string, unknown>)['t'], 'text');
});

test('两处 meta 常识互不影响：meta 里其它键不会干扰首启判定', () => {
  const { db } = freshDb();
  db.exec(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT, WITHOUT ROWID`);
  db.prepare('INSERT INTO meta(key, value, updated_at) VALUES(?,?,?)').run('schema_version', '1', 0);
  assert.equal(needsFirstRunPrompt(db), true, '只有 schema_version 时仍要问');
});
