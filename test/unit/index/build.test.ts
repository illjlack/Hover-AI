/**
 * `src/core/index/build.ts` 的单元测试（M4）。
 *
 * 规格依据：`docs/design/02-cache-and-data.md` §1.2 / §1.3 / §1.10 / §2.4、
 * `docs/design/04-symbol-resolution.md` §3.3、`docs/design/05-engineering.md` §M4。
 *
 * 夹具是 `test/fixtures/index/` 里的合成 C++ 文件。测试把
 * 它们复制到临时目录再建库，仓库里不落 `.db`、也不改 fixture 本身。
 *
 * 这份测试要钉住四件事：
 * 1. **`uid` 的公式**：用 `node:crypto` 在测试里**现算**一遍 `sha256(rel_path ‖ 0x1F ‖
 *    qual_seg ‖ 0x1F ‖ ordinal ‖ 0x1F ‖ lang)`，与 build.ts 写进库的值逐字节比较。
 *    （同一套公式若在 build.ts 与测试里各写一份而只改了一边，这条会红——这是防止
 *    两套公式漂移的唯一办法。）
 * 2. **`uid` 唯一**：`count(*) = count(DISTINCT uid)`（02 §1.3 实测：不带 `rel_path`
 *    或 ordinal 写 0，都会让 `ux_symbols_uid` 建不起来）。
 * 3. **`ordinal` 真算**：同一 `(file_id, qual_seg)` 内按 `start_line` 升序、0 起。
 * 4. **重建索引不级联删缓存**：`ON CONFLICT(uid) DO UPDATE` 路径下 `layer_contents`
 *    一行不少（与 `symboldb.test.ts` 的 REPLACE 对照实验互为反面）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildIndex,
  computeUid,
  openIndexDatabase,
  probeIndexEnvironment,
} from '../../../src/core/index/build.ts';
import type { SymbolDbLike } from '../../../src/core/index/symboldb.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

const REPO_ROOT = process.cwd();
const FIXTURES = join(REPO_ROOT, 'test', 'fixtures', 'index');

/** 本测试创建的临时目录，`after` 统一删掉。 */
const tempDirs: string[] = [];
/** 共享的语法句柄（`Parser.init` 进程级只做一次，见 treesitter.ts）。 */
let syntax: SyntaxHandle;

/** 新建临时目录并登记清理。 */
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 把 fixture 复制成一个「工作区」目录（只读源 → 可写副本）。 */
function makeWorkspace(): string {
  const dir = tempDir('hover-ai-build-ws-');
  const ws = join(dir, 'ws');
  cpSync(FIXTURES, ws, { recursive: true });
  return ws;
}

/** 建一个空的索引库（走 `openIndexDatabase`，即真实的 `cache/sqlite.ts` 建库路径）。 */
function freshDb(): { db: SymbolDbLike; file: string } {
  const file = join(tempDir('hover-ai-build-db-'), 'hover-ai.db');
  return { db: openIndexDatabase(file), file };
}

/** 把库句柄关掉（`SymbolDbLike` 只有 `close`，没有 `raw`）。 */
function closeDb(db: SymbolDbLike): void {
  db.close();
}

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
  assert.ok(existsSync(FIXTURES), `fixture 目录不存在：${FIXTURES}`);
});

test.after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 1. 全量建库：符号数、uid 唯一、kind 落在冻结区间                      */
/* ------------------------------------------------------------------ */

test('buildIndex：3 个 fixture 全部建库，符号数 > 0 且 uid 唯一', async () => {
  const ws = makeWorkspace();
  const { db } = freshDb();
  try {
    const result = await buildIndex({ workspaceRoot: ws, roots: ['.'], out: 'unused' }, db, syntax);

    assert.equal(result.errors.length, 0, `不该有单文件错误：${JSON.stringify(result.errors)}`);
    assert.equal(result.interrupted, false);
    assert.equal(result.filesIndexed, 3);
    assert.ok(result.symbolsWritten > 0, `符号数必须 > 0，实际 ${result.symbolsWritten}`);

    // 库里的行数要和返回值一致（返回值不是"估算"）。
    const total = db.prepare('SELECT count(*) AS c FROM symbols').get() as { c: number };
    assert.equal(Number(total.c), result.symbolsWritten);

    // uid 唯一：unique 索引建得起来 + 计数相等。
    const unique = db
      .prepare('SELECT count(*) AS total, count(DISTINCT uid) AS distinct_uids FROM symbols')
      .get() as { total: number; distinct_uids: number };
    assert.equal(Number(unique.distinct_uids), Number(unique.total), 'uid 必须唯一（02 §1.3）');

    // kind 只允许 02 §1.10 的 0..10（unknown 不入库）。
    const badKind = db
      .prepare('SELECT count(*) AS c FROM symbols WHERE kind < 0 OR kind > 10')
      .get() as { c: number };
    assert.equal(Number(badKind.c), 0, 'kind 必须落在 02 §1.10 的冻结区间 0..10');

    // 每个文件都写成了 index_state = 2（已索引）。
    const indexed = db
      .prepare('SELECT count(*) AS c FROM files WHERE index_state = 2')
      .get() as { c: number };
    assert.equal(Number(indexed.c), 3);
  } finally {
    closeDb(db);
  }
});

/* ------------------------------------------------------------------ */
/* 2. uid 公式的向量测试（node:crypto 现算，不硬编码）                   */
/* ------------------------------------------------------------------ */

/** 测试侧独立实现的 `uid`：与 02 §1.3 同一公式，**故意不复用 build.ts 的代码**。 */
function expectedUid(
  relPath: string,
  qualName: string | null,
  name: string,
  ordinal: number,
  lang: string,
): Uint8Array {
  const qualSeg = qualName ?? '!' + name;
  const hash = createHash('sha256');
  const segments = [relPath, qualSeg, String(ordinal), lang];
  for (let i = 0; i < segments.length; i += 1) {
    if (i > 0) hash.update('\u001f', 'utf8');
    hash.update(segments[i] ?? '', 'utf8');
  }
  return new Uint8Array(hash.digest().subarray(0, 16));
}

test('uid 公式：库里每一行的 uid 都等于测试侧现算的值（逐字节）', async () => {
  // 两个同名重载同时覆盖 ordinal 为 0 和非 0 的情况。
  const ws = makeWorkspace();
  const { db } = freshDb();
  try {
    await buildIndex(
      { workspaceRoot: ws, roots: ['overloads.h'], out: 'unused' },
      db,
      syntax,
    );

    const rows = db
      .prepare(
        `SELECT f.rel_path, s.qual_name, s.name, s.ordinal, s.lang, s.uid
           FROM symbols s JOIN files f ON f.id = s.file_id`,
      )
      .all() as {
      rel_path: string;
      qual_name: string | null;
      name: string;
      ordinal: number;
      lang: string;
      uid: Uint8Array;
    }[];
    assert.ok(rows.length > 0, '前置：该文件至少要有符号');

    for (const row of rows) {
      const expected = expectedUid(
        row.rel_path,
        row.qual_name,
        row.name,
        Number(row.ordinal),
        row.lang,
      );
      assert.deepEqual(
        Array.from(row.uid),
        Array.from(expected),
        `uid 不符：${row.rel_path} ${row.qual_name ?? row.name}#${row.ordinal}（lang=${row.lang}）`,
      );
    }

    // 顺带钉住 `computeUid` 的导出行为与库里值一致（两处入口不能各算各的）。
    const first = rows[0];
    assert.ok(first !== undefined);
    assert.deepEqual(
      Array.from(computeUid(first.rel_path, first.qual_name, first.name, Number(first.ordinal), first.lang)),
      Array.from(first.uid),
    );
  } finally {
    closeDb(db);
  }
});

/* ------------------------------------------------------------------ */
/* 3. ordinal：同名重载按 start_line 升序、0 起                          */
/* ------------------------------------------------------------------ */

test('ordinal：同名重载在 (file_id, qual_seg) 内按 start_line 升序从 0 递增', async () => {
  const ws = makeWorkspace();
  const { db } = freshDb();
  try {
    await buildIndex(
      { workspaceRoot: ws, roots: ['overloads.h'], out: 'unused' },
      db,
      syntax,
    );

    // 取文件内的同名重载组。
    const groups = db
      .prepare(
        `SELECT file_id, COALESCE(qual_name, '!' || name) AS seg, count(*) AS n
           FROM symbols GROUP BY file_id, seg HAVING n > 1 ORDER BY n DESC LIMIT 1`,
      )
      .all() as { file_id: number; seg: string; n: number }[];
    const group = groups[0];
    assert.ok(group !== undefined, 'overloads.h 里应有同名重载组');

    const members = db
      .prepare(
        `SELECT ordinal, start_line FROM symbols
          WHERE file_id = ? AND COALESCE(qual_name, '!' || name) = ?
          ORDER BY start_line`,
      )
      .all(group.file_id, group.seg) as { ordinal: number; start_line: number }[];

    assert.equal(members.length, Number(group.n));
    // 严格 0..n-1，且与 start_line 升序一一对应。
    for (let i = 0; i < members.length; i += 1) {
      const member = members[i];
      assert.ok(member !== undefined);
      assert.equal(Number(member.ordinal), i, `第 ${i} 个重载的 ordinal 应为 ${i}`);
      if (i > 0) {
        const prev = members[i - 1];
        assert.ok(prev !== undefined);
        assert.ok(
          Number(member.start_line) >= Number(prev.start_line),
          'ordinal 必须按 start_line 升序分配',
        );
      }
    }
  } finally {
    closeDb(db);
  }
});

/* ------------------------------------------------------------------ */
/* 4. 重建索引不级联删 layer_contents                                    */
/* ------------------------------------------------------------------ */

test('重建索引：修改 mtime 触发重抽，layer_contents 一行不少（ON CONFLICT DO UPDATE）', async () => {
  const ws = makeWorkspace();
  const { db } = freshDb();
  try {
    const opts = {
      workspaceRoot: ws,
      roots: ['commands.h'],
      out: 'unused',
    };
    await buildIndex(opts, db, syntax);

    // 给该文件的每个符号插一条 layer_contents（模拟用户已经看过这些符号的解释）。
    const uids = db.prepare('SELECT uid FROM symbols').all() as { uid: Uint8Array }[];
    assert.ok(uids.length > 0, '前置：至少有一个符号');
    const insertLc = db.prepare(
      `INSERT INTO layer_contents(content_key, symbol_uid, layer, content, byte_len,
                                  prompt_version, key_version, created_at, used_at)
       VALUES (?, ?, 0, ?, 10, 2, 2, 0, 0)`,
    );
    for (let i = 0; i < uids.length; i += 1) {
      const uid = uids[i];
      assert.ok(uid !== undefined);
      const contentKey = new Uint8Array(16);
      contentKey.fill(i + 1);
      insertLc.run(contentKey, uid.uid, new Uint8Array([i]));
    }
    const lcBefore = Number(
      (db.prepare('SELECT count(*) AS c FROM layer_contents').get() as { c: number }).c,
    );
    const symBefore = Number((db.prepare('SELECT count(*) AS c FROM symbols').get() as { c: number }).c);

    // 把 mtime 推后 5 秒（内容不变），使预处理阶段不再跳过该文件 → 走真实的重建路径。
    const filePath = join(ws, 'commands.h');
    const stat = statSync(filePath);
    const future = new Date(stat.mtimeMs + 5000);
    utimesSync(filePath, future, future);

    const second = await buildIndex(opts, db, syntax);
    assert.equal(second.filesIndexed, 1, 'mtime 变了，必须重抽这个文件');

    const lcAfter = Number(
      (db.prepare('SELECT count(*) AS c FROM layer_contents').get() as { c: number }).c,
    );
    const symAfter = Number((db.prepare('SELECT count(*) AS c FROM symbols').get() as { c: number }).c);
    assert.equal(symAfter, symBefore, '符号行数不变（同样的源码抽同样的符号）');
    assert.equal(lcAfter, lcBefore, '重建索引不能级联删掉 layer_contents（R3）');
  } finally {
    closeDb(db);
  }
});

/* ------------------------------------------------------------------ */
/* 5. 续做：第二次跑跳过已索引文件                                       */
/* ------------------------------------------------------------------ */

test('续做：源码没变时第二次 buildIndex 全部 filesSkipped、不重写符号', async () => {
  const ws = makeWorkspace();
  const { db } = freshDb();
  try {
    const opts = {
      workspaceRoot: ws,
      roots: ['commands.h', 'types.h'],
      out: 'unused',
    };
    const first = await buildIndex(opts, db, syntax);
    assert.equal(first.filesIndexed, 2);
    assert.equal(first.filesSkipped, 0);

    const second = await buildIndex(opts, db, syntax);
    assert.equal(second.filesIndexed, 0, '没有任何文件变化 → 不该重抽');
    assert.equal(second.filesSkipped, 2, '两个文件都按 mtime + size 命中快筛');
    assert.equal(second.symbolsWritten, 0);
  } finally {
    closeDb(db);
  }
});

/* ------------------------------------------------------------------ */
/* 6. 中断：返回 interrupted，不抛错                                    */
/* ------------------------------------------------------------------ */

test('buildIndex：signal 已 abort 时立即返回 interrupted，一个文件都不写', async () => {
  const ws = makeWorkspace();
  const { db } = freshDb();
  try {
    const controller = new AbortController();
    controller.abort();
    const result = await buildIndex(
      { workspaceRoot: ws, roots: ['.'], out: 'unused', signal: controller.signal },
      db,
      syntax,
    );
    assert.equal(result.interrupted, true);
    assert.equal(result.filesIndexed, 0);
    const files = Number((db.prepare('SELECT count(*) AS c FROM files').get() as { c: number }).c);
    assert.equal(files, 0, '中断发生在预处理阶段，不该留下 files 行');

    // 中断状态也要落到 meta（重跑据此判断）。
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'index_status'").get() as {
      value: string;
    };
    assert.equal(meta.value, 'interrupted');
  } finally {
    closeDb(db);
  }
});

/* ------------------------------------------------------------------ */
/* 7. `.codeindex` 缺失时给提示而不是崩溃                                */
/* ------------------------------------------------------------------ */

test('probeIndexEnvironment：.codeindex 缺失时给出提示，存在时不提示', () => {
  const ws = makeWorkspace();
  const missing = probeIndexEnvironment(ws);
  assert.equal(missing.codeindexPresent, false);
  assert.equal(missing.notes.length, 1);
  assert.match(missing.notes[0] ?? '', /\.codeindex/);

  mkdirSync(join(ws, '.codeindex'));
  const present = probeIndexEnvironment(ws);
  assert.equal(present.codeindexPresent, true);
  assert.deepEqual(present.notes, []);
});

/* ------------------------------------------------------------------ */
/* 8. 写库落点：默认 openIndexDatabase 与 cache/sqlite.ts 是同一个库     */
/* ------------------------------------------------------------------ */

test('openIndexDatabase：建出来的库就是 cache/sqlite.ts 的库（application_id / user_version）', () => {
  const file = join(tempDir('hover-ai-build-open-'), 'hover-ai.db');
  const db = openIndexDatabase(file);
  try {
    const appId = db.prepare('PRAGMA application_id').get() as Record<string, unknown>;
    assert.equal(Object.values(appId)[0], 1213415745, "application_id 必须是 'HSAA'");
    const userVersion = db.prepare('PRAGMA user_version').get() as Record<string, unknown>;
    assert.equal(Object.values(userVersion)[0], 1, 'schema 版本交给 cache/sqlite.ts 管');
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as {
      value: string;
    };
    assert.equal(meta.value, '1');
  } finally {
    closeDb(db);
  }
});
