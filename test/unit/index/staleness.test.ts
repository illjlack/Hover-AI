/**
 * `src/core/index/staleness.ts` 的单元测试（M4）。
 *
 * 规格依据：`docs/design/02-cache-and-data.md` §3.3（过期判断的实际组合：单文件
 * `mtime_ms` + `size`）、§1.2（`files.index_state` 的取值）。
 *
 * 本模块是**纯函数 + 注入数据库**：不碰 fs，磁盘状态由调用方 `stat` 后传入，
 * 所以单测可以直接构造"权限内任意"的 mtime / size 组合，不需要真的改文件。
 *
 * 三态语义是这份测试的重点（`unknown` ≠ `stale`）：
 * - `unknown`：库里没有该文件 → 走"不在索引里"的降级路径，**不**触发重建；
 * - `stale`：库里有记录但与磁盘不符 / 索引状态不可用 → 重抽该文件；
 * - `fresh`：`mtime_ms` + `size` 都一致 → 直接用索引。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openDatabase } from '../../../src/core/cache/sqlite.ts';
import type { DbHandle } from '../../../src/core/cache/sqlite.ts';
import { checkFileStaleness, findStaleFiles, INDEX_STATES } from '../../../src/core/index/staleness.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

/** 一个临时库 + 一条 `files` 行；回调结束后关闭库、删目录。 */
function withFileDb<T>(
  fn: (db: DbHandle, fileId: number, ctx: { dir: string }) => T,
  row: { size: number; mtimeMs: number; indexState: number; relPath?: string },
): T {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-stale-'));
  const db = openDatabase({ file: join(dir, 'hover-ai.db') });
  try {
    db.raw
      .prepare(
        `INSERT INTO repo(root_path, last_seen_at) VALUES ('/repo', 0)`,
      )
      .run();
    const repoId = Number(
      (db.raw.prepare('SELECT id FROM repo WHERE root_path = ?').get('/repo') as { id: number }).id,
    );
    const relPath = row.relPath ?? 'src/main.cpp';
    db.raw
      .prepare(
        `INSERT INTO files(repo_id, path, rel_path, lang, size, mtime_ms, content_hash,
                           index_state)
         VALUES (?, ?, ?, 'cpp', ?, ?, ?, ?)`,
      )
      .run(repoId, `/repo/${relPath}`, relPath, row.size, row.mtimeMs, new Uint8Array(32), row.indexState);
    const fileId = Number(
      (db.raw.prepare('SELECT id FROM files WHERE rel_path = ?').get(relPath) as { id: number }).id,
    );
    return fn(db, fileId, { dir });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------ */
/* checkFileStaleness：单文件三态                                       */
/* ------------------------------------------------------------------ */

test('checkFileStaleness：库里没有该 file_id → unknown（不是 stale）', () => {
  withFileDb(
    (db) => {
      // 用一个从未插入过的 id（现有行是 1）。
      assert.equal(checkFileStaleness(db.raw, 999, 1000, 10), 'unknown');
    },
    { size: 10, mtimeMs: 1000, indexState: INDEX_STATES.indexed },
  );
});

test('checkFileStaleness：mtime 与 size 都一致 → fresh', () => {
  withFileDb(
    (db, fileId) => {
      assert.equal(checkFileStaleness(db.raw, fileId, 1000, 10), 'fresh');
    },
    { size: 10, mtimeMs: 1000, indexState: INDEX_STATES.indexed },
  );
});

test('checkFileStaleness：mtime 变了但 size 没变 → stale（同毫秒写入的旁证是 size）', () => {
  withFileDb(
    (db, fileId) => {
      assert.equal(checkFileStaleness(db.raw, fileId, 2000, 10), 'stale');
    },
    { size: 10, mtimeMs: 1000, indexState: INDEX_STATES.indexed },
  );
});

test('checkFileStaleness：size 变了但 mtime 没变 → stale（同步工具保留 mtime 的典型情形）', () => {
  withFileDb(
    (db, fileId) => {
      assert.equal(checkFileStaleness(db.raw, fileId, 1000, 11), 'stale');
    },
    { size: 10, mtimeMs: 1000, indexState: INDEX_STATES.indexed },
  );
});

test('checkFileStaleness：tombstone（index_state=5）→ stale，即使 mtime/size 一致', () => {
  withFileDb(
    (db, fileId) => {
      assert.equal(checkFileStaleness(db.raw, fileId, 1000, 10), 'stale');
    },
    { size: 10, mtimeMs: 1000, indexState: INDEX_STATES.gone },
  );
});

test('checkFileStaleness：index_state=0（未索引）→ stale，即使 mtime/size 一致', () => {
  withFileDb(
    (db, fileId) => {
      assert.equal(checkFileStaleness(db.raw, fileId, 1000, 10), 'stale');
    },
    { size: 10, mtimeMs: 1000, indexState: INDEX_STATES.pending },
  );
});

/* ------------------------------------------------------------------ */
/* findStaleFiles：批量                                                 */
/* ------------------------------------------------------------------ */

/** 三条 files 行：一条 fresh、一条 mtime 变、一条已消失。 */
function withThreeFiles<T>(
  fn: (db: DbHandle, ids: { fresh: number; changed: number; missing: number }) => T,
): T {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-stale3-'));
  const db = openDatabase({ file: join(dir, 'hover-ai.db') });
  try {
    db.raw.prepare(`INSERT INTO repo(root_path, last_seen_at) VALUES ('/repo', 0)`).run();
    const repoId = Number(
      (db.raw.prepare('SELECT id FROM repo WHERE root_path = ?').get('/repo') as { id: number }).id,
    );
    const insert = db.raw.prepare(
      `INSERT INTO files(repo_id, path, rel_path, lang, size, mtime_ms, content_hash,
                         index_state)
       VALUES (?, ?, ?, 'cpp', 10, 1000, ?, 2)`,
    );
    insert.run(repoId, '/repo/a.cpp', 'a.cpp', new Uint8Array(32));
    insert.run(repoId, '/repo/b.cpp', 'b.cpp', new Uint8Array(32));
    insert.run(repoId, '/repo/c.cpp', 'c.cpp', new Uint8Array(32));
    const idOf = (rel: string): number =>
      Number((db.raw.prepare('SELECT id FROM files WHERE rel_path = ?').get(rel) as { id: number }).id);
    return fn(db, { fresh: idOf('a.cpp'), changed: idOf('b.cpp'), missing: idOf('c.cpp') });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('findStaleFiles：按 mtime / missing 分类，fresh 的不进结果', () => {
  withThreeFiles((db, ids) => {
    const stale = findStaleFiles(db.raw, [
      { fileId: ids.fresh, mtimeMs: 1000, size: 10 },
      { fileId: ids.changed, mtimeMs: 2000, size: 10 },
      { fileId: ids.missing, mtimeMs: null, size: null },
    ]);
    const byFile = new Map(stale.map((s) => [s.fileId, s.reason]));
    assert.equal(byFile.get(ids.fresh), undefined, 'fresh 文件不该出现在结果里');
    assert.equal(byFile.get(ids.changed), 'mtime');
    assert.equal(byFile.get(ids.missing), 'missing');
    assert.equal(stale.length, 2);
  });
});

test('findStaleFiles：size 变化但 mtime 相同 → reason 是 size', () => {
  withThreeFiles((db, ids) => {
    const stale = findStaleFiles(db.raw, [
      { fileId: ids.fresh, mtimeMs: 1000, size: 10 },
      { fileId: ids.changed, mtimeMs: 1000, size: 99 },
      { fileId: ids.missing, mtimeMs: 1000, size: 10 },
    ]);
    const changed = stale.find((s) => s.fileId === ids.changed);
    assert.equal(changed?.reason, 'size');
  });
});

test('findStaleFiles：不给 actualStates 时只按库内状态判（已索引的都算 fresh）', () => {
  withThreeFiles((db) => {
    // 三条都是 index_state=2，且调用方没给磁盘状态 → 结果为空（"没变化"）。
    assert.deepEqual(findStaleFiles(db.raw), []);
  });
});

test('findStaleFiles：不给 actualStates 时，非 indexed 状态的行都算 stale', () => {
  withThreeFiles((db, ids) => {
    db.raw.prepare('UPDATE files SET index_state = 3 WHERE id = ?').run(ids.changed);
    db.raw.prepare('UPDATE files SET index_state = 5 WHERE id = ?').run(ids.missing);
    const stale = findStaleFiles(db.raw);
    assert.deepEqual(
      stale.map((s) => s.fileId).sort((a, b) => a - b),
      [ids.changed, ids.missing].sort((a, b) => a - b),
    );
    for (const entry of stale) assert.equal(entry.reason, 'mtime');
  });
});
