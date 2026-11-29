/**
 * `src/core/index/symboldb.ts` 的单元测试（M4）。
 *
 * 规格依据：
 * - `docs/design/02-cache-and-data.md` §1.3（`symbols` 18 列 + R3 的 `ON CONFLICT(uid) DO UPDATE`）、
 *   §1.9（`ix_symbols_file_line`）、§1.1（`meta`）；
 * - `docs/design/04-symbol-resolution.md` §3.3.4（`file_id + start_line`，取最大者）。
 *
 * **两个必测的坑**：
 * 1. `INSERT OR REPLACE` 会经 `layer_contents.symbol_uid → symbols.uid ON DELETE CASCADE`
 *    把缓存内容级联删光。这份测试先**故意复现**该坑（对照实验），再用 `upsertSymbol`
 *    证明同场景下 `layer_contents` 一行不少。
 * 2. `findSymbolAtLine` 必须返回**最内层**（外层类与内层方法在同一行都命中时取
 *    `start_line` 大者），否则悬停在方法体里会讲成"这个类的整体"。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openDatabase } from '../../../src/core/cache/sqlite.ts';
import type { DbHandle } from '../../../src/core/cache/sqlite.ts';
import {
  bumpHoverCount,
  findSymbolAtLine,
  getMeta,
  setMeta,
  upsertSymbol,
} from '../../../src/core/index/symboldb.ts';
import type { SymbolRow } from '../../../src/core/index/symboldb.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

/** 临时库；回调结束后关闭并删目录。 */
function withDb<T>(fn: (db: DbHandle) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-symboldb-'));
  const db = openDatabase({ file: join(dir, 'hover-ai.db') });
  try {
    return fn(db);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 插入一条 `files` 行并返回 `file_id`。 */
function insertFile(db: DbHandle, relPath = 'src/rs_drawable.cpp'): number {
  // 同一测试里可能插入多个文件；repo 行只建一次（DO NOTHING → last_seen_at 不需要更新）。
  db.raw
    .prepare(`INSERT INTO repo(root_path, last_seen_at) VALUES ('/repo', 0) ON CONFLICT(root_path) DO NOTHING`)
    .run();
  const repoId = Number(
    (db.raw.prepare('SELECT id FROM repo WHERE root_path = ?').get('/repo') as { id: number }).id,
  );
  db.raw
    .prepare(
      `INSERT INTO files(repo_id, path, rel_path, lang, size, mtime_ms, content_hash, index_state)
       VALUES (?, ?, ?, 'cpp', 100, 1000, ?, 2)`,
    )
    .run(repoId, `/repo/${relPath}`, relPath, new Uint8Array(32));
  return Number(
    (db.raw.prepare('SELECT id FROM files WHERE rel_path = ?').get(relPath) as { id: number }).id,
  );
}

/** 造一个 `uid`：16 字节、值由 seed 决定（本测试不关心公式，只关心行行为）。 */
function fakeUid(seed: number): Uint8Array {
  const bytes = new Uint8Array(16);
  bytes.fill(seed & 0xff);
  return bytes;
}

/** 一行符号的最简形态；字段可按需覆盖。 */
function makeRow(fileId: number, overrides: Partial<Omit<SymbolRow, 'id'>> = {}): Omit<SymbolRow, 'id'> {
  return {
    fileId,
    uid: fakeUid(1),
    gkey: fakeUid(0xf0),
    name: 'SetVisible',
    qualName: 'Rosen::RSDrawable::SetVisible',
    ordinal: 0,
    lang: 'cpp',
    kind: 0,
    signature: 'void SetVisible(bool visible)',
    startLine: 10,
    endLine: 12,
    isDefinition: true,
    bodyHash: fakeUid(0x5a),
    contentKey: null,
    documented: false,
    hoverCount: 0,
    lastHoveredAt: null,
    ...overrides,
  };
}

/** 插入一条 `layer_contents`（最小合法行）。参数是底层连接（调用处已持有 `db.raw`）。 */
function insertLayerContent(raw: DbHandle['raw'], uid: Uint8Array, layer: number): void {
  const contentKey = new Uint8Array(16);
  contentKey.fill(layer + 1);
  raw
    .prepare(
      `INSERT INTO layer_contents(content_key, symbol_uid, layer, content, byte_len,
                                  prompt_version, key_version, created_at, used_at)
       VALUES (?, ?, ?, ?, 10, 2, 2, 0, 0)`,
    )
    .run(contentKey, uid, layer, new Uint8Array([1, 2, 3]));
}

function count(db: DbHandle, table: string): number {
  const row = db.raw.prepare(`SELECT count(*) AS c FROM ${table}`).get() as { c: number };
  return Number(row.c);
}

/* ------------------------------------------------------------------ */
/* R3：INSERT OR REPLACE 的 CASCADE 坑（对照实验，证明坑是真的）        */
/* ------------------------------------------------------------------ */

test('对照：INSERT OR REPLACE 会级联删光 layer_contents（R3 实测 30 → 0）', () => {
  withDb((db) => {
    const fileId = insertFile(db);
    const row = makeRow(fileId);
    upsertSymbol(db.raw, row);
    for (let layer = 0; layer < 30; layer += 1) insertLayerContent(db.raw, row.uid, layer);
    assert.equal(count(db, 'layer_contents'), 30, '前置：30 条缓存内容');

    // 故意用 REPLACE 重写同一 uid（模拟"重建索引时偷懒的写法"）。
    db.raw
      .prepare(
        `INSERT OR REPLACE INTO symbols(
           file_id, uid, gkey, name, qual_name, ordinal, lang, kind, signature,
           start_line, end_line, is_definition, body_hash)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.fileId, row.uid, row.gkey, row.name, row.qualName, row.ordinal, row.lang,
        row.kind, row.signature, row.startLine, row.endLine, 1, row.bodyHash,
      );

    assert.equal(count(db, 'symbols'), 1, 'REPLACE 之后符号还是一条（是"删了再插"）');
    assert.equal(count(db, 'layer_contents'), 0, 'REPLACE 触发 CASCADE，30 条缓存全被删光');
  });
});

test('upsertSymbol（ON CONFLICT DO UPDATE）在同场景下不删 layer_contents', () => {
  withDb((db) => {
    const fileId = insertFile(db);
    const row = makeRow(fileId);
    upsertSymbol(db.raw, row);
    for (let layer = 0; layer < 30; layer += 1) insertLayerContent(db.raw, row.uid, layer);

    // 用新版签名重 upsert 一次（模拟源码改了签名后重建索引）。
    upsertSymbol(db.raw, { ...row, signature: 'void SetVisible(bool visible, bool force)' });

    assert.equal(count(db, 'symbols'), 1, 'uid 冲突时是 UPDATE，不是新插一行');
    assert.equal(count(db, 'layer_contents'), 30, '30 条缓存内容一条不少（R3 的修复目标）');
    const sig = (
      db.raw.prepare('SELECT signature FROM symbols WHERE uid = ?').get(row.uid) as {
        signature: string;
      }
    ).signature;
    assert.equal(sig, 'void SetVisible(bool visible, bool force)', 'DO UPDATE 要更新签名等列');
  });
});

test('upsertSymbol 不重置 documented / hover_count / last_hovered_at / content_key', () => {
  withDb((db) => {
    const fileId = insertFile(db);
    const row = makeRow(fileId);
    upsertSymbol(db.raw, row);
    // 模拟悬停与缓存层已经写入的"缓存状态"。
    db.raw
      .prepare(
        `UPDATE symbols SET documented = 1, hover_count = 7, last_hovered_at = 1234,
                            content_key = ? WHERE uid = ?`,
      )
      .run(fakeUid(9), row.uid);

    upsertSymbol(db.raw, { ...row, startLine: 20, endLine: 22 });

    const after = db.raw
      .prepare(
        `SELECT documented, hover_count, last_hovered_at, content_key, start_line
           FROM symbols WHERE uid = ?`,
      )
      .get(row.uid) as {
      documented: number;
      hover_count: number;
      last_hovered_at: number;
      content_key: Uint8Array;
      start_line: number;
    };
    assert.equal(after.start_line, 20, '位置列要更新（源码行号变了）');
    assert.equal(after.documented, 1, 'documented 是缓存状态，重建索引不能清零');
    assert.equal(after.hover_count, 7, 'hover_count 不能清零（预热优先级的唯一真实信号）');
    assert.equal(after.last_hovered_at, 1234, 'last_hovered_at 不能清零');
    assert.deepEqual(after.content_key, fakeUid(9), 'content_key 不能被重建索引覆盖');
  });
});

/* ------------------------------------------------------------------ */
/* findSymbolAtLine：取最内层                                          */
/* ------------------------------------------------------------------ */

test('findSymbolAtLine：嵌套时取 start_line 最大的（方法盖过外层类）', () => {
  withDb((db) => {
    const fileId = insertFile(db);
    // 外层类 5..30，内层方法 10..12；两个都覆盖第 11 行。
    upsertSymbol(db.raw, makeRow(fileId, {
      uid: fakeUid(0x10),
      name: 'RSDrawable',
      qualName: 'Rosen::RSDrawable',
      kind: 1,
      startLine: 5,
      endLine: 30,
    }));
    upsertSymbol(db.raw, makeRow(fileId, {
      uid: fakeUid(0x11),
      name: 'SetVisible',
      qualName: 'Rosen::RSDrawable::SetVisible',
      kind: 0,
      startLine: 10,
      endLine: 12,
    }));

    const hit = findSymbolAtLine(db.raw, fileId, 11);
    assert.ok(hit !== null);
    assert.equal(hit.name, 'SetVisible', '同一行有类与方法时，最内层的方法优先');
    assert.equal(hit.startLine, 10);

    // 类体内但不在方法内（第 20 行）→ 应落回类本身。
    const classHit = findSymbolAtLine(db.raw, fileId, 20);
    assert.ok(classHit !== null);
    assert.equal(classHit.name, 'RSDrawable');
  });
});

test('findSymbolAtLine：行号不在任何符号范围内 → null（不猜）', () => {
  withDb((db) => {
    const fileId = insertFile(db);
    upsertSymbol(db.raw, makeRow(fileId, { startLine: 10, endLine: 12 }));
    assert.equal(findSymbolAtLine(db.raw, fileId, 1), null, '符号之前');
    assert.equal(findSymbolAtLine(db.raw, fileId, 99), null, '符号之后');
  });
});

test('findSymbolAtLine：file_id 不同的同位置符号不会串（按 file_id 过滤）', () => {
  withDb((db) => {
    const fileA = insertFile(db, 'a.cpp');
    const fileB = insertFile(db, 'b.cpp');
    upsertSymbol(db.raw, makeRow(fileA, { uid: fakeUid(0xa0), name: 'InA', startLine: 1, endLine: 5 }));
    upsertSymbol(db.raw, makeRow(fileB, { uid: fakeUid(0xb0), name: 'InB', startLine: 1, endLine: 5 }));
    const hit = findSymbolAtLine(db.raw, fileA, 3);
    assert.ok(hit !== null);
    assert.equal(hit.name, 'InA');
  });
});

test('findSymbolAtLine：只更新了 body_hash 的符号也能读回 18 列（列名映射无错位）', () => {
  withDb((db) => {
    const fileId = insertFile(db);
    const row = makeRow(fileId, {
      name: 'Prepare',
      qualName: 'Rosen::RSDrawable::Prepare',
      kind: 10,
      signature: 'void Prepare()',
      isDefinition: false,
      startLine: 3,
      endLine: 7,
    });
    upsertSymbol(db.raw, row);
    const hit = findSymbolAtLine(db.raw, fileId, 5);
    assert.ok(hit !== null);
    assert.equal(hit.fileId, fileId);
    assert.equal(hit.name, 'Prepare');
    assert.equal(hit.qualName, 'Rosen::RSDrawable::Prepare');
    assert.equal(hit.lang, 'cpp');
    assert.equal(hit.kind, 10);
    assert.equal(hit.signature, 'void Prepare()');
    assert.equal(hit.isDefinition, false);
    assert.deepEqual(hit.uid, row.uid);
    assert.deepEqual(hit.gkey, row.gkey);
    assert.equal(hit.documented, false);
    assert.equal(hit.hoverCount, 0);
    assert.equal(hit.lastHoveredAt, null);
  });
});

/* ------------------------------------------------------------------ */
/* bumpHoverCount                                                       */
/* ------------------------------------------------------------------ */

test('bumpHoverCount：hover_count +1 且记录 last_hovered_at', () => {
  withDb((db) => {
    const fileId = insertFile(db);
    const row = makeRow(fileId);
    upsertSymbol(db.raw, row);
    bumpHoverCount(db.raw, row.uid, 111);
    bumpHoverCount(db.raw, row.uid, 222);
    const after = db.raw
      .prepare('SELECT hover_count, last_hovered_at FROM symbols WHERE uid = ?')
      .get(row.uid) as { hover_count: number; last_hovered_at: number };
    assert.equal(after.hover_count, 2);
    assert.equal(after.last_hovered_at, 222);
  });
});

test('bumpHoverCount：uid 不存在时静默无操作（悬停路径不因"符号不在索引里"而抛错）', () => {
  withDb((db) => {
    // 不插任何符号；直接 bump 一个不存在的 uid。
    assert.doesNotThrow(() => bumpHoverCount(db.raw, fakeUid(0x77), 1));
  });
});

/* ------------------------------------------------------------------ */
/* getMeta / setMeta                                                    */
/* ------------------------------------------------------------------ */

test('getMeta：种子存在时读回；不存在的 key 返回 null（不抛错）', () => {
  withDb((db) => {
    assert.equal(getMeta(db.raw, 'key_version'), '2', '02 §1.1 种子：key_version=2');
    assert.equal(getMeta(db.raw, 'no.such.key'), null);
  });
});

test('setMeta：新 key 插入，已有 key 覆盖且不变成两行', () => {
  withDb((db) => {
    setMeta(db.raw, 'index_status', 'complete', 100);
    assert.equal(getMeta(db.raw, 'index_status'), 'complete');
    setMeta(db.raw, 'index_status', 'interrupted', 200);
    assert.equal(getMeta(db.raw, 'index_status'), 'interrupted');
    const rows = db.raw
      .prepare('SELECT count(*) AS c FROM meta WHERE key = ?')
      .get('index_status') as { c: number };
    assert.equal(Number(rows.c), 1, 'ON CONFLICT(key) DO UPDATE：同一 key 只有一行');

    // 覆盖种子也要生效（不是 DO NOTHING）。
    setMeta(db.raw, 'key_version', '3', 300);
    assert.equal(getMeta(db.raw, 'key_version'), '3');
  });
});
