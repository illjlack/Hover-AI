/**
 * `src/core/cache/sqlite.ts` 的单元测试（M4）。
 *
 * 规格依据：`docs/design/02-cache-and-data.md` §1.0（PRAGMA / 只读连接 / 外键默认值）、
 * §1.3（`ON CONFLICT DO UPDATE` vs `INSERT OR REPLACE` 的 CASCADE 坑，R3）、
 * §3.5（容量与 LRU）、§8.1 / §8.2（迁移、打开别的库）。
 *
 * **全部用真实的 `node:sqlite` 跑**（Node 22 自带；`node --test` 下会打一条
 * `ExperimentalWarning`，属预期）。每个用例一个独立临时目录，结束时删除，
 * 仓库里不落 `.db` 文件。
 *
 * 重点不是"能跑通"，而是 02 里那几条"会让数据静默消失"的坑：
 * - `INSERT OR REPLACE` 触发 `layer_contents` 的 CASCADE（R3）——**对照测试证明坑是真的**；
 * - `foreign_keys` 默认 ON 是断言不是开关；
 * - `application_id` 用于识别"不是本插件的库"；
 * - STRICT 让类型错误当场抛出，而不是静默转换。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DatabaseSync } from 'node:sqlite';

import {
  deleteExpired,
  evictIfOverSize,
  migrate,
  openDatabase,
} from '../../../src/core/cache/sqlite.ts';
import type { DbHandle } from '../../../src/core/cache/sqlite.ts';
import { APPLICATION_ID, SCHEMA_VERSION } from '../../../src/core/cache/schema.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

/** 建一个临时目录 + 库文件路径。 */
function tempDb(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-sqlite-'));
  return { dir, file: join(dir, 'hover-ai.db') };
}

/**
 * 打开一个临时库，跑完回调后关闭并删除目录。
 * 回调里允许提前 `db.close()`（例如测只读重开），收尾时忽略重复关闭。
 */
function withDb<T>(
  fn: (db: DbHandle, ctx: { dir: string; file: string }) => T,
  opts: { readOnly?: boolean } = {},
): T {
  const ctx = tempDb();
  let db: DbHandle | undefined;
  try {
    db = openDatabase({ file: ctx.file, readOnly: opts.readOnly });
    return fn(db, ctx);
  } finally {
    try {
      db?.close();
    } catch {
      // 已提前关闭。
    }
    rmSync(ctx.dir, { recursive: true, force: true });
  }
}

/** 取真实 `node:sqlite`（用来构造"别人的库"与绕过封装的对照连接）。 */
function openRaw(file: string, opts: { readOnly?: boolean } = {}): DatabaseSync {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (sqlite === undefined) throw new Error('本测试需要带内置 SQLite 的 Node（>= 22.5）');
  return new sqlite.DatabaseSync(file, { readOnly: opts.readOnly === true });
}

/** 插入 1 个 repo + 1 个 files 行，返回 file_id（固定为 1）。 */
function insertFile(db: DbHandle, relPath = 'a/b.cpp'): number {
  db.raw.prepare('INSERT INTO repo(root_path, last_seen_at) VALUES (?, ?)').run('/workspace', 1);
  db.raw
    .prepare(
      'INSERT INTO files(repo_id, path, rel_path, lang, size, mtime_ms, content_hash) VALUES (?,?,?,?,?,?,?)',
    )
    .run(1, '/workspace/' + relPath, relPath, 'cpp', 100, 1, Buffer.alloc(32, 0xaa));
  return 1;
}

/** 02 §1.3 的 upsert（唯一允许的写法），13 个占位符。 */
const UPSERT_SYMBOL = `INSERT INTO symbols(file_id, uid, gkey, name, qual_name, ordinal, lang, kind, signature,
                    start_line, end_line, is_definition, body_hash)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(uid) DO UPDATE SET
  file_id=excluded.file_id, gkey=excluded.gkey, name=excluded.name,
  qual_name=excluded.qual_name, ordinal=excluded.ordinal, lang=excluded.lang,
  kind=excluded.kind,
  signature=excluded.signature, start_line=excluded.start_line,
  end_line=excluded.end_line, is_definition=excluded.is_definition,
  body_hash=excluded.body_hash`;

/** 02 §1.3 **禁止**的写法，只用于对照测试证明坑存在。 */
const REPLACE_SYMBOL = `INSERT OR REPLACE INTO symbols(file_id, uid, gkey, name, qual_name, ordinal, lang, kind, signature,
                    start_line, end_line, is_definition, body_hash)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`;

/** upsert 一次符号。`name` 可改，用来观察更新是否生效。 */
function upsertSymbol(db: DbHandle, uid: Uint8Array, name = 'SetVisible'): void {
  db.raw
    .prepare(UPSERT_SYMBOL)
    .run(1, uid, Buffer.alloc(16, 0xbb), name, 'RSNode::SetVisible', 0, 'cpp', 0, 'void SetVisible(bool)', 10, 20, 1, Buffer.alloc(16, 0xcc));
}

/** 给一个符号插入一批分层内容（`used_at` 递增）。 */
function insertLayers(
  db: DbHandle,
  uid: Uint8Array,
  count: number,
  opts: { byteLen?: number; firstUsedAt?: number } = {},
): void {
  const byteLen = opts.byteLen ?? 100;
  const first = opts.firstUsedAt ?? 1;
  const stmt = db.raw.prepare(
    'INSERT INTO layer_contents(content_key, symbol_uid, layer, content, byte_len, prompt_version, key_version, created_at, used_at) VALUES (?,?,?,?,?,?,?,?,?)',
  );
  for (let i = 0; i < count; i++) {
    const key = Buffer.alloc(16);
    key.writeUInt32BE(i + 1, 12);
    stmt.run(key, uid, i % 3, Buffer.from(`内容 ${i}`), byteLen, 2, 2, 1000, first + i);
  }
}

/** `SELECT count(*)` 之类的一次标量读。 */
function scalar(db: DbHandle, sql: string, ...params: (string | number | Uint8Array)[]): unknown {
  const row = db.raw.prepare(sql).get(...params);
  return row === undefined ? undefined : Object.values(row)[0];
}

/* ------------------------------------------------------------------ */
/* 建库与连接级断言                                                     */
/* ------------------------------------------------------------------ */

test('openDatabase：新文件建库，isOwnDatabase=true、schemaVersion=1、9 条 meta 种子', () => {
  withDb((db, ctx) => {
    assert.equal(db.isOwnDatabase, true);
    assert.equal(db.schemaVersion, SCHEMA_VERSION);
    assert.equal(scalar(db, 'SELECT count(*) FROM meta'), 9);
    assert.equal(scalar(db, "SELECT value FROM meta WHERE key='key_version'"), '2');
    assert.ok(existsSync(ctx.file), '库文件应已落盘');
  });
});

test('openDatabase：foreign_keys 回读为 1，application_id 回读为本插件值，journal_mode=wal', () => {
  withDb((db) => {
    assert.equal(scalar(db, 'PRAGMA foreign_keys'), 1);
    assert.equal(scalar(db, 'PRAGMA application_id'), APPLICATION_ID);
    assert.equal(String(scalar(db, 'PRAGMA journal_mode')).toLowerCase(), 'wal');
  });
});

test('openDatabase：只读连接打开本插件的库成功，且不建库/不改版本号', () => {
  withDb((db, ctx) => {
    const before = db.schemaVersion;
    db.close();
    const ro = openDatabase({ file: ctx.file, readOnly: true });
    try {
      assert.equal(ro.isOwnDatabase, true);
      assert.equal(ro.schemaVersion, before);
      assert.equal(scalar(ro, 'SELECT count(*) FROM symbols'), 0);
    } finally {
      ro.close();
    }
  });
});

test('openDatabase：只读连接下文件不存在 → 抛中文错误，且不创建文件', () => {
  const ctx = tempDb();
  try {
    const missing = join(ctx.dir, 'nope.db');
    assert.throws(
      () => openDatabase({ file: missing, readOnly: true }),
      (err: unknown) =>
        err instanceof Error && /只读打开缓存库失败：文件不存在/.test(err.message) && /index build/.test(err.message),
    );
    assert.equal(existsSync(missing), false, '只读打开不得创建库文件');
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('openDatabase：只读连接不接受 :memory:', () => {
  assert.throws(() => openDatabase({ file: ':memory:', readOnly: true }), /只读连接不能打开 :memory: 库/);
});

test('openDatabase：打开别的扩展的库（application_id 不同）→ 中文错误且不碰它', () => {
  const ctx = tempDb();
  const foreign = join(ctx.dir, 'agent-host.db');
  const raw = openRaw(foreign);
  try {
    raw.exec('PRAGMA application_id = 987654321');
    raw.exec('CREATE TABLE theirs(x INTEGER) STRICT');
  } finally {
    raw.close();
  }

  try {
    assert.throws(
      () => openDatabase({ file: foreign }),
      (err: unknown) =>
        err instanceof Error &&
        /不是本插件的库/.test(err.message) &&
        /987654321/.test(err.message) &&
        /HSAA/.test(err.message),
    );

    // 只读也一样拒绝。
    assert.throws(
      () => openDatabase({ file: foreign, readOnly: true }),
      /不是本插件的库/,
    );

    // 原来的库结构没被改写（没有 meta 表）。
    const check = openRaw(foreign, { readOnly: true });
    try {
      const tables = (
        check.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as {
          name: string;
        }[]
      ).map((r) => r.name);
      assert.deepEqual(tables, ['theirs']);
    } finally {
      check.close();
    }
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('openDatabase：application_id 为 0 但已有别的工具的表的库 → 拒绝在其上建库', () => {
  const ctx = tempDb();
  const foreign = join(ctx.dir, 'other.db');
  const raw = openRaw(foreign);
  try {
    raw.exec('CREATE TABLE other_tool(id INTEGER PRIMARY KEY) STRICT');
  } finally {
    raw.close();
  }
  try {
    assert.throws(
      () => openDatabase({ file: foreign }),
      (err: unknown) =>
        err instanceof Error && /application_id 未设置且已有 1 张表/.test(err.message),
    );
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('openDatabase：损坏 / 非 SQLite 文件 → 中文错误（不自动删用户数据）', () => {
  const ctx = tempDb();
  const junk = join(ctx.dir, 'junk.db');
  try {
    // 先写一个带表头的假库再把文件内容改坏：直接写垃圾字节也行（SQLITE_NOTADB）。
    const fs = process.getBuiltinModule('node:fs');
    fs.writeFileSync(junk, Buffer.from('this is definitely not a sqlite database file'.repeat(10)));
    assert.throws(
      () => openDatabase({ file: junk }),
      (err: unknown) =>
        err instanceof Error &&
        (/不是有效的 SQLite 库/.test(err.message) || /不是本插件的库/.test(err.message)),
    );
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

test('openDatabase：建库是单事务——DDL 中途失败时不留半成品表', () => {
  const ctx = tempDb();
  try {
    // 注入一个代理连接：执行到某个 DDL 语句时抛错，其余原样透传。
    const openInjected = (file: string, opts: { readOnly: boolean }): DatabaseSync => {
      const real = openRaw(file, opts);
      return new Proxy(real, {
        get(target, prop, receiver) {
          if (prop === 'exec') {
            return (sql: string): void => {
              if (sql.includes('CREATE TABLE glossary')) throw new Error('注入的建库失败');
              target.exec(sql);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as DatabaseSync;
    };

    assert.throws(
      () => openDatabase({ file: join(ctx.dir, 'tx.db'), openDatabase: openInjected }),
      /注入的建库失败/,
    );

    // 回滚后文件里不应留下任何用户表，也不应留下 user_version=1 / application_id。
    const check = openRaw(join(ctx.dir, 'tx.db'));
    try {
      assert.equal(scalarFromRaw(check, "SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"), 0);
    } finally {
      check.close();
    }
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

/** `scalar` 的 raw 版本（夹具里的 check 连接不是 DbHandle）。 */
function scalarFromRaw(db: DatabaseSync, sql: string): unknown {
  const row = db.prepare(sql).get();
  return row === undefined ? undefined : Object.values(row)[0];
}

test('openDatabase：上次建库回滚后残留的空壳库（有 application_id、无表）会被补建，而不是留成空库', () => {
  const ctx = tempDb();
  try {
    // 只执行连接级 PRAGMA（application_id 写进库头、且不随 DDL 事务回滚），不建表：
    // 这正是 createSchema 回滚后文件的实际状态。
    const raw = openRaw(ctx.file);
    try {
      raw.exec('PRAGMA application_id = 1213415745');
      raw.exec('PRAGMA journal_mode = WAL');
    } finally {
      raw.close();
    }

    const db = openDatabase({ file: ctx.file });
    try {
      assert.equal(db.isOwnDatabase, true);
      assert.equal(scalar(db, 'SELECT count(*) FROM meta'), 9, '空壳库必须补建 schema');
      assert.equal(db.schemaVersion, SCHEMA_VERSION);
    } finally {
      db.close();
    }
  } finally {
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* R3：ON CONFLICT DO UPDATE 不触发 CASCADE；INSERT OR REPLACE 会                */
/* ------------------------------------------------------------------ */

test('R3：ON CONFLICT DO UPDATE 更新符号不删缓存内容（3 行 → 3 行）', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0x11);
    upsertSymbol(db, uid);
    insertLayers(db, uid, 3);

    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 3);

    // 第二次 upsert 走 ON CONFLICT(uid) DO UPDATE 分支，更新 name。
    upsertSymbol(db, uid, 'SetVisibleV2');

    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 3, 'ON CONFLICT 不得级联删内容');
    assert.equal(scalar(db, "SELECT name FROM symbols WHERE uid = ?", uid), 'SetVisibleV2');
  });
});

test('R3 对照：INSERT OR REPLACE 会先 DELETE 再 INSERT，把 layer_contents 全清空（证明坑是真的）', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0x22);
    upsertSymbol(db, uid);
    insertLayers(db, uid, 3);
    // 模拟"该符号已有 L0 内容"：documented=1、content_key 非空。
    db.raw.prepare('UPDATE symbols SET documented = 1, content_key = ? WHERE uid = ?').run(Buffer.alloc(16, 0xdd), uid);

    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 3);

    // 用 02 §1.3 明令禁止的写法更新同一 uid。
    db.raw
      .prepare(REPLACE_SYMBOL)
      .run(1, uid, Buffer.alloc(16, 0xbb), 'SetVisible', 'RSNode::SetVisible', 0, 'cpp', 0, 'void SetVisible(bool)', 10, 20, 1, Buffer.alloc(16, 0xcc));

    // 坑：CASCADE 把 3 行内容全删了。
    assert.equal(
      scalar(db, 'SELECT count(*) FROM layer_contents'),
      0,
      'INSERT OR REPLACE 应触发 CASCADE 删光内容——若这里不是 0，说明 CASCADE 没生效（更糟）',
    );
    // 坑：documented 与 content_key 也被重置，UI 会显示"未生成"。
    assert.equal(scalar(db, 'SELECT documented FROM symbols WHERE uid = ?', uid), 0);
    assert.equal(scalar(db, 'SELECT content_key FROM symbols WHERE uid = ?', uid), null);
  });
});

/* ------------------------------------------------------------------ */
/* 外键与级联                                                           */
/* ------------------------------------------------------------------ */

test('外键：删 files 行 → symbols 与 layer_contents 被级联删除（失效策略的基础）', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0x33);
    upsertSymbol(db, uid);
    insertLayers(db, uid, 2);

    db.raw.prepare('DELETE FROM files WHERE id = 1').run();

    assert.equal(scalar(db, 'SELECT count(*) FROM symbols'), 0);
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 0);
    assert.deepEqual(db.raw.prepare('PRAGMA foreign_key_check').all(), []);
  });
});

test('外键：删 symbols 行 → layer_contents 被级联删除', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0x34);
    upsertSymbol(db, uid);
    insertLayers(db, uid, 2);

    db.raw.prepare('DELETE FROM symbols WHERE uid = ?').run(uid);
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 0);
  });
});

test('STRICT：往 INTEGER 列塞字符串必须当场报错（不静默转换）', () => {
  withDb((db) => {
    insertFile(db);
    assert.throws(
      () =>
        db.raw
          .prepare(
            'INSERT INTO symbols(file_id, uid, gkey, name, ordinal, lang, kind, start_line, end_line) VALUES (?,?,?,?,?,?,?,?,?)',
          )
          .run(1, Buffer.alloc(16, 0x44), Buffer.alloc(16, 0x45), 'f', 'not-a-number', 'cpp', 0, 1, 2),
      /cannot store TEXT value in INTEGER column/i,
    );
  });
});

/* ------------------------------------------------------------------ */
/* 迁移                                                                 */
/* ------------------------------------------------------------------ */

test('migrate：版本一致时什么都不做；连跑两次第二次 steps 为空数组（幂等）', () => {
  withDb((db) => {
    const first = migrate(db);
    assert.deepEqual(first, { from: SCHEMA_VERSION, to: SCHEMA_VERSION, steps: [] });
    const second = migrate(db);
    assert.deepEqual(second, { from: SCHEMA_VERSION, to: SCHEMA_VERSION, steps: [] });
    assert.equal(db.schemaVersion, SCHEMA_VERSION);
  });
});

test('migrate：user_version 高于本版本（插件降级）→ 抛错要求备份重建，不擅自降级', () => {
  withDb((db, ctx) => {
    db.raw.exec('PRAGMA user_version = 99');
    db.close();
    // 重新打开：openDatabase 不能把 99 改回 1（否则降级永远检测不到）。
    const again = openDatabase({ file: ctx.file });
    try {
      assert.equal(again.schemaVersion, 99);
      assert.throws(() => migrate(again), /高于本版本支持的 1/);
    } finally {
      again.close();
    }
  });
});

test('migrate：user_version=0 的句柄（未建库）→ 抛错提示先建库', () => {
  const ctx = tempDb();
  const raw = openRaw(ctx.file);
  try {
    // 绕过 openDatabase 得到一个"空库句柄"，模拟异常路径。
    const handle: DbHandle = { raw, schemaVersion: 0, isOwnDatabase: false, close: () => raw.close() };
    assert.throws(() => migrate(handle), /user_version=0/);
  } finally {
    try {
      raw.close();
    } catch {
      // ignore
    }
    rmSync(ctx.dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 容量与 LRU                                                           */
/* ------------------------------------------------------------------ */

test('evictIfOverSize：未超限时不动任何行（before=after，deleted=0）', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0x55);
    upsertSymbol(db, uid);
    insertLayers(db, uid, 3, { byteLen: 1000 });

    const result = evictIfOverSize(db, 1);
    assert.deepEqual(result, { before: 3000, after: 3000, deleted: 0 });
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 3);
  });
});

test('evictIfOverSize：超限时按 used_at 升序淘汰最旧的，计数与前后字节数正确', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0x66);
    upsertSymbol(db, uid);
    // 5 行 × 1000 字节 = 5000；used_at 1..5。
    insertLayers(db, uid, 5, { byteLen: 1000 });

    // 上限 2097 字节（约 0.002 MiB）：删到剩 ≤ 2097 → 删 3 行、剩 2000。
    const result = evictIfOverSize(db, 2097 / (1024 * 1024));
    assert.equal(result.before, 5000);
    assert.equal(result.after, 2000);
    assert.equal(result.deleted, 3);
    assert.equal(result.before - result.after, 3000);

    const remaining = (
      db.raw.prepare('SELECT used_at FROM layer_contents ORDER BY used_at').all() as {
        used_at: number;
      }[]
    ).map((r) => r.used_at);
    assert.deepEqual(remaining, [4, 5], '必须淘汰最旧的 used_at（1,2,3），保留 4,5');
  });
});

test('evictIfOverSize：只删 layer_contents，symbols / files 行保留（查询前提不能删）', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0x77);
    upsertSymbol(db, uid);
    insertLayers(db, uid, 4, { byteLen: 1000 });

    evictIfOverSize(db, 1000 / (1024 * 1024));
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 1);
    assert.equal(scalar(db, 'SELECT count(*) FROM symbols'), 1);
    assert.equal(scalar(db, 'SELECT count(*) FROM files'), 1);
  });
});

test('evictIfOverSize：maxMb <= 0 视为不淘汰', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0x88);
    upsertSymbol(db, uid);
    insertLayers(db, uid, 2, { byteLen: 5000 });

    assert.deepEqual(evictIfOverSize(db, 0), { before: 10000, after: 10000, deleted: 0 });
    assert.deepEqual(evictIfOverSize(db, -1), { before: 10000, after: 10000, deleted: 0 });
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 2);
  });
});

test('evictIfOverSize：空表时 before=after=0、deleted=0', () => {
  withDb((db) => {
    assert.deepEqual(evictIfOverSize(db, 1), { before: 0, after: 0, deleted: 0 });
  });
});

/* ------------------------------------------------------------------ */
/* TTL（hoverAi.cacheTtlDays 的物理执行点）                              */
/* ------------------------------------------------------------------ */

const DAY_MS = 86_400_000;
const NOW_MS = 1_796_000_000_000;

test('deleteExpired：按 used_at 删过期行，保留窗口内的行（不看 created_at）', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0x99);
    upsertSymbol(db, uid);
    // 手工插 4 行：created_at 都很旧，但 used_at 两个是新的——必须按 used_at 判，
    // 否则「创建很久但一直命中」的内容会被误删（TTL 的语义是闲置，不是年龄）。
    const stmt = db.raw.prepare(
      'INSERT INTO layer_contents(content_key, symbol_uid, layer, content, byte_len, prompt_version, key_version, created_at, used_at) VALUES (?,?,?,?,?,?,?,?,?)',
    );
    const rows = [
      { key: 1, usedAt: NOW_MS - 40 * DAY_MS }, // 过期
      { key: 2, usedAt: NOW_MS - 31 * DAY_MS }, // 过期
      { key: 3, usedAt: NOW_MS - 30 * DAY_MS }, // 恰好 30 天：不算过期（严格小于才删）
      { key: 4, usedAt: NOW_MS - 60 * DAY_MS }, // created_at 也旧、但 used_at 是「现在」
    ];
    for (const row of rows) {
      const key = Buffer.alloc(16);
      key.writeUInt32BE(row.key, 12);
      const created = NOW_MS - 60 * DAY_MS; // 全部「创建于 60 天前」
      const used = row.key === 4 ? NOW_MS : row.usedAt;
      stmt.run(key, uid, 0, Buffer.from('x'), 1000, 2, 2, created, used);
    }

    const result = deleteExpired(db, NOW_MS, 30);
    assert.equal(result.deleted, 2, '只删 used_at 严格早于 30 天前的两行');
    assert.equal(result.before, 4000);
    assert.equal(result.after, 2000);
    const remaining = (
      db.raw.prepare('SELECT content_key FROM layer_contents ORDER BY content_key').all() as {
        content_key: Uint8Array;
      }[]
    ).map((r) => Buffer.from(r.content_key).readUInt32BE(12));
    assert.deepEqual(remaining, [3, 4]);
  });
});

test('deleteExpired：ttlDays <= 0 / 非有限值 视为不清理（与 maxMb <= 0 同一约定）', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0xaa);
    upsertSymbol(db, uid);
    insertLayers(db, uid, 2, { byteLen: 1000, firstUsedAt: 1 }); // 极旧

    for (const ttl of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = deleteExpired(db, NOW_MS, ttl);
      assert.equal(result.deleted, 0, `ttlDays=${String(ttl)} 不得删除任何行`);
      assert.equal(result.before, 2000);
      assert.equal(result.after, 2000);
    }
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 2);
  });
});

test('deleteExpired：空表时 deleted=0、before=after=0', () => {
  withDb((db) => {
    assert.deepEqual(deleteExpired(db, NOW_MS, 30), { before: 0, after: 0, deleted: 0 });
  });
});

test('evictIfOverSize / deleteExpired：maxRows 限制单轮删除量，下次调用从同端继续', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0xab);
    upsertSymbol(db, uid);
    // 10 行 × 1000 字节 = 10000；used_at 1..10（1 最旧）。上限 2500 字节。
    insertLayers(db, uid, 10, { byteLen: 1000 });

    // 第一轮最多删 3 行：删 1,2,3 后剩 7000（仍超限，因为本轮不许再删）。
    const first = evictIfOverSize(db, 2500 / (1024 * 1024), 3);
    assert.equal(first.deleted, 3);
    assert.equal(first.before, 10_000);
    assert.equal(first.after, 7000);
    // 第二轮继续删最旧的那一端（4,5,6），剩 4000，仍超限。
    const second = evictIfOverSize(db, 2500 / (1024 * 1024), 3);
    assert.equal(second.deleted, 3);
    assert.equal(second.after, 4000);
    // 第三轮只需再删 2 行（7,8）就 ≤ 2500，不会把 9/10 也删掉。
    const third = evictIfOverSize(db, 2500 / (1024 * 1024), 3);
    assert.equal(third.deleted, 2);
    assert.equal(third.after, 2000);
    const usedAt = (
      db.raw.prepare('SELECT used_at FROM layer_contents ORDER BY used_at').all() as {
        used_at: number;
      }[]
    ).map((r) => r.used_at);
    assert.deepEqual(usedAt, [9, 10], '删掉的必须是最旧的 1..8，留下的顺序不变');
  });
});

test('deleteExpired：maxRows 限制单轮删除量（按 used_at 最旧优先）', () => {
  withDb((db) => {
    insertFile(db);
    const uid = Buffer.alloc(16, 0xac);
    upsertSymbol(db, uid);
    // 10 行都用「极旧」的 used_at（1..10），30 天窗口下全部过期。
    insertLayers(db, uid, 10, { byteLen: 1000, firstUsedAt: 1 });

    const first = deleteExpired(db, NOW_MS, 30, 4);
    assert.equal(first.deleted, 4);
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 6);
    const second = deleteExpired(db, NOW_MS, 30, 4);
    assert.equal(second.deleted, 4);
    const third = deleteExpired(db, NOW_MS, 30, 4);
    assert.equal(third.deleted, 2, '只剩 2 行可删');
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 0);
  });
});
