/**
 * `src/core/cache/schema.ts` 的单元测试（M4）。
 *
 * 规格依据：`docs/design/02-cache-and-data.md` §1.0–1.4、§1.9、§8。
 * 本文件只验证「DDL 常量本身」——全部语句用真实的 `node:sqlite` 在临时目录的空库上跑一遍，
 * 再逐条核对结构。**不用 mock**：`node:sqlite` 是 Node 22 自带的，跑在 `node --test` 下会打
 * 一条 `ExperimentalWarning`，属预期。
 *
 * 每个用例一个独立临时目录（`fs.mkdtempSync` + `os.tmpdir()`），结束时删除；
 * 仓库里不落任何 `.db` 文件。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  APPLICATION_ID,
  CONNECTION_PRAGMAS,
  META_SEEDS,
  SCHEMA_DDL,
  SCHEMA_VERSION,
} from '../../../src/core/cache/schema.ts';
import { PROMPT_VERSIONS } from '../../../src/core/prompt/version.ts';

/** 建一个临时库，跑完回调后删目录。 */
function withTempDb<T>(fn: (db: import('node:sqlite').DatabaseSync) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-schema-'));
  const file = join(dir, 'schema.db');
  let db: import('node:sqlite').DatabaseSync | undefined;
  try {
    db = openRaw(file);
    return fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      // 已关闭 / 建库失败时忽略。
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 取真实 `node:sqlite`（与 `src/core/cache/sqlite.ts` 同一种取法：不做值 import）。 */
function openRaw(file: string): import('node:sqlite').DatabaseSync {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (sqlite === undefined) throw new Error('本测试需要带内置 SQLite 的 Node（>= 22.5）');
  return new sqlite.DatabaseSync(file);
}

/** 在空库上按顺序执行 PRAGMA + DDL + 种子（模拟建库路径）。 */
function buildSchema(db: import('node:sqlite').DatabaseSync): void {
  for (const pragma of CONNECTION_PRAGMAS) db.exec(pragma);
  for (const statement of SCHEMA_DDL) db.exec(statement);
  // 种子：db_created_at 是 SQL 表达式，其余是参数（与 sqlite.ts 的 seedMeta 同一形态）。
  const parts: string[] = [];
  const params: string[] = [];
  for (const seed of META_SEEDS) {
    if (seed.key === 'db_created_at') {
      parts.push(`(?, ${seed.value}, 0)`);
      params.push(seed.key);
    } else {
      parts.push('(?, ?, 0)');
      params.push(seed.key, seed.value);
    }
  }
  db.prepare(`INSERT INTO meta(key, value, updated_at) VALUES ${parts.join(', ')}`).run(...params);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

/** 读一列：`PRAGMA table_info(<table>)` 的列名。 */
function columnNames(db: import('node:sqlite').DatabaseSync, table: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => String((row as Record<string, unknown>).name));
}

/** 全部用户表名（按 sqlite_master 顺序）。 */
function userTables(db: import('node:sqlite').DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => String((row as Record<string, unknown>).name));
}

/** 全部索引名（含自动索引）。 */
function indexNames(db: import('node:sqlite').DatabaseSync): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((row) => String((row as Record<string, unknown>).name));
}

/** 独有取值：`SELECT value FROM meta WHERE key = ?`。 */
function metaValue(db: import('node:sqlite').DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as
    | Record<string, unknown>
    | undefined;
  return row === undefined ? undefined : String(row.value);
}

/* ------------------------------------------------------------------ */
/* 常量形态                                                             */
/* ------------------------------------------------------------------ */

test('常量：APPLICATION_ID 是 0x48534141 = 1213415745（字节分解为 HSAA，不是 HVIA）', () => {
  assert.equal(APPLICATION_ID, 1213415745);
  assert.equal(APPLICATION_ID, 0x48534141);
  // 逐字节：48 53 41 41 → 'HSAA'
  const bytes = Buffer.from(APPLICATION_ID.toString(16).padStart(8, '0'), 'hex');
  assert.equal(bytes.toString('latin1'), 'HSAA');
  assert.notEqual(APPLICATION_ID, 0x48564941, "'HVIA' 是初稿写错的注释值，常量必须是 'HSAA'");
});

test('常量：SCHEMA_VERSION = 1，且与 CONNECTION_PRAGMAS 里的 user_version 一致', () => {
  assert.equal(SCHEMA_VERSION, 1);
  const userVersionPragma = CONNECTION_PRAGMAS.find((p) => /user_version/.test(p));
  assert.ok(userVersionPragma !== undefined, 'CONNECTION_PRAGMAS 必须包含 user_version');
  assert.match(userVersionPragma, new RegExp(`=\\s*${SCHEMA_VERSION}\\b`));
});

test('常量：CONNECTION_PRAGMAS 顺序与 02 §1.0 逐条一致（9 条，顺序有意义）', () => {
  const kinds = CONNECTION_PRAGMAS.map((p) => /PRAGMA\s+(\w+)/.exec(p)?.[1]);
  assert.deepEqual(kinds, [
    'application_id',
    'user_version',
    'journal_mode',
    'synchronous',
    'foreign_keys',
    'busy_timeout',
    'temp_store',
    'cache_size',
    'mmap_size',
  ]);
});

/* ------------------------------------------------------------------ */
/* DDL 可执行性                                                         */
/* ------------------------------------------------------------------ */

test('DDL：全部语句在空库上依次执行不报错，且建出 11 张表、20 条索引', () => {
  withTempDb((db) => {
    buildSchema(db);

    const tables = userTables(db);
    assert.deepEqual(tables, [
      'chat_messages',
      'chat_sessions',
      'files',
      'glossary',
      'layer_contents',
      'meta',
      'repo',
      'symbol_edges',
      'symbols',
      'warm_batch',
      'warm_queue',
    ]);

    // 20 条具名索引（唯一 2 + 普通 18）；sqlite 自动索引（UNIQUE 列 / 主键）不计入。
    assert.equal(indexNames(db).length, 20);
  });
});

test('DDL：11 张表全部是 STRICT（sqlite_master 的 sql 里都有 STRICT）', () => {
  withTempDb((db) => {
    buildSchema(db);
    const rows = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string; sql: string }[];
    assert.equal(rows.length, 11);
    for (const row of rows) {
      assert.match(row.sql, /\)\s*STRICT(?:\s*,\s*WITHOUT ROWID)?\s*$/i, `${row.name} 不是 STRICT 表`);
    }
  });
});

test('DDL：meta / layer_contents / symbol_edges / glossary 是 WITHOUT ROWID，files / symbols 不是', () => {
  withTempDb((db) => {
    buildSchema(db);
    const sqlOf = (name: string): string => {
      const row = db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(name) as { sql: string };
      return row.sql.toUpperCase();
    };
    for (const name of ['meta', 'layer_contents', 'symbol_edges', 'glossary']) {
      assert.ok(sqlOf(name).includes('WITHOUT ROWID'), `${name} 应为 WITHOUT ROWID`);
    }
    for (const name of ['files', 'symbols', 'repo', 'chat_sessions', 'chat_messages']) {
      assert.ok(!sqlOf(name).includes('WITHOUT ROWID'), `${name} 不应是 WITHOUT ROWID`);
    }
  });
});

/* ------------------------------------------------------------------ */
/* meta 种子                                                            */
/* ------------------------------------------------------------------ */

test('meta：9 条种子行全部写入，key 集合与 META_SEEDS 一致', () => {
  withTempDb((db) => {
    buildSchema(db);
    const keys = (
      db.prepare('SELECT key FROM meta ORDER BY key').all() as { key: string }[]
    ).map((r) => r.key);
    assert.equal(keys.length, 9);
    assert.deepEqual(keys, [...META_SEEDS.map((s) => s.key)].sort());
  });
});

test('meta：key_version 是 2（不是初稿的 1，R2），schema_version 是 1', () => {
  withTempDb((db) => {
    buildSchema(db);
    assert.equal(metaValue(db, 'key_version'), '2');
    assert.equal(metaValue(db, 'schema_version'), String(SCHEMA_VERSION));
  });
});

test('meta：prompt_version 按层分开，L0=2 / L1=3 / L2=L3=1（四条都在）', () => {
  withTempDb((db) => {
    buildSchema(db);
    assert.equal(metaValue(db, 'prompt_version.L0'), '2');
    // L1 = 3：可选的「定义位置」两行使同一符号的 user 段可能变化（prompt/version.ts）。
    assert.equal(metaValue(db, 'prompt_version.L1'), '3');
    assert.equal(metaValue(db, 'prompt_version.L2'), '1');
    assert.equal(metaValue(db, 'prompt_version.L3'), '1');
  });
});

test('meta：prompt_version 种子与 PROMPT_VERSIONS 常量逐层一致（防两处手填漂移）', () => {
  withTempDb((db) => {
    buildSchema(db);
    assert.equal(metaValue(db, 'prompt_version.L0'), String(PROMPT_VERSIONS.L0));
    assert.equal(metaValue(db, 'prompt_version.L1'), String(PROMPT_VERSIONS.L1));
    assert.equal(metaValue(db, 'prompt_version.L2'), String(PROMPT_VERSIONS.L2));
    assert.equal(metaValue(db, 'prompt_version.L3'), String(PROMPT_VERSIONS.L3));
  });
});

test('meta：db_created_at 落库为纯数字文本（两层 CAST 生效，不是 "…0.0"）', () => {
  withTempDb((db) => {
    buildSchema(db);
    const value = metaValue(db, 'db_created_at');
    assert.ok(value !== undefined);
    // 整数毫秒的文本形态：18 位以内的纯数字（2001 年 ~ 2286 年区间都是 13 位）。
    assert.match(value, /^\d{12,17}$/, `db_created_at 必须是整数毫秒文本，实际是 ${value}`);
    const asNumber = Number(value);
    assert.ok(Number.isSafeInteger(asNumber), 'db_created_at 必须落在安全整数内');
  });
});

test('meta：updated_at 一律是整数 0（不是文本）', () => {
  withTempDb((db) => {
    buildSchema(db);
    const rows = db.prepare('SELECT DISTINCT typeof(updated_at) AS t FROM meta').all() as { t: string }[];
    assert.deepEqual(rows.map((r) => r.t), ['integer']);
  });
});

/* ------------------------------------------------------------------ */
/* symbols 18 列                                                        */
/* ------------------------------------------------------------------ */

test('symbols：恰好 18 列，列名与顺序逐字一致（含 lang，且 lang 在 kind 之前）', () => {
  withTempDb((db) => {
    buildSchema(db);
    const columns = columnNames(db, 'symbols');
    assert.equal(columns.length, 18, `symbols 应为 18 列，实际 ${columns.length}：${columns.join(',')}`);
    assert.deepEqual(columns, [
      'id',
      'file_id',
      'uid',
      'gkey',
      'name',
      'qual_name',
      'ordinal',
      'lang',
      'kind',
      'signature',
      'start_line',
      'end_line',
      'is_definition',
      'body_hash',
      'content_key',
      'documented',
      'hover_count',
      'last_hovered_at',
    ]);

    // lang 存在且在 kind 之前（W21：漏了 lang 则 uid 与 content_key 都算不出来）。
    const langIndex = columns.indexOf('lang');
    assert.ok(langIndex > 0, 'symbols.lang 必须存在');
    assert.ok(langIndex < columns.indexOf('kind'), 'symbols.lang 必须排在 kind 之前');
  });
});

/* ------------------------------------------------------------------ */
/* 索引                                                                 */
/* ------------------------------------------------------------------ */

test('索引：§1.9 的 20 条索引全部存在（唯一 2 + 普通 18）', () => {
  withTempDb((db) => {
    buildSchema(db);
    const names = indexNames(db);
    const expected = [
      'ux_symbols_uid',
      'ux_files_rel_path',
      'ix_symbols_gkey',
      'ix_symbols_file_name',
      'ix_symbols_file_line',
      'ix_symbols_name',
      'ix_symbols_hot',
      'ix_symbols_documented',
      'ix_symbols_body_hash',
      'ix_files_hash',
      'ix_files_dirty',
      'ix_lc_uid_layer',
      'ix_lc_lru',
      'ix_wq_pick',
      'ix_wq_lease',
      'ix_wq_batch',
      'ix_msgs_session',
      'ix_sessions_uid',
      'ix_glossary_term',
      'ix_edges_dst',
    ];
    for (const name of expected) {
      assert.ok(names.includes(name), `缺少索引 ${name}`);
    }
  });
});

test('索引：ux_symbols_uid 与 ux_files_rel_path 是唯一索引，ix_symbols_gkey 不是', () => {
  withTempDb((db) => {
    buildSchema(db);
    /** 读某个索引的 `unique` 标志。 */
    const isUnique = (table: string, index: string): boolean => {
      const rows = db.prepare(`PRAGMA index_list(${table})`).all() as { name: string; unique: number }[];
      const found = rows.find((r) => r.name === index);
      assert.ok(found !== undefined, `索引 ${index} 不在 ${table} 的 index_list 里`);
      return found.unique === 1;
    };
    assert.equal(isUnique('symbols', 'ux_symbols_uid'), true);
    assert.equal(isUnique('files', 'ux_files_rel_path'), true);
    assert.equal(isUnique('symbols', 'ix_symbols_gkey'), false, 'gkey 会撞车，绝不能唯一');
  });
});

test('索引：ix_lc_lru 建在 layer_contents(used_at) 上（LRU 淘汰的扫描入口）', () => {
  withTempDb((db) => {
    buildSchema(db);
    const cols = (db.prepare('PRAGMA index_info(ix_lc_lru)').all() as { name: string }[]).map(
      (r) => r.name,
    );
    assert.deepEqual(cols, ['used_at']);
  });
});

/* ------------------------------------------------------------------ */
/* 连接级事实                                                           */
/* ------------------------------------------------------------------ */

test('连接：执行 CONNECTION_PRAGMAS 后 foreign_keys 回读 1、application_id 回读正确、journal_mode 是 wal', () => {
  withTempDb((db) => {
    buildSchema(db);
    const read = (sql: string): unknown => {
      const row = db.prepare(sql).get();
      return row === undefined ? undefined : Object.values(row)[0];
    };
    assert.equal(read('PRAGMA foreign_keys'), 1);
    assert.equal(read('PRAGMA application_id'), APPLICATION_ID);
    assert.equal(String(read('PRAGMA journal_mode')).toLowerCase(), 'wal');
    assert.equal(read('PRAGMA user_version'), SCHEMA_VERSION);
  });
});

test('连接：symbols 的 INTEGER 列拒绝字符串（STRICT 生效，不静默转换）', () => {
  withTempDb((db) => {
    buildSchema(db);
    db.prepare(
      'INSERT INTO repo(root_path, last_seen_at) VALUES (?, ?)',
    ).run('/w', 1);
    db.prepare(
      'INSERT INTO files(repo_id, path, rel_path, lang, size, mtime_ms, content_hash) VALUES (?,?,?,?,?,?,?)',
    ).run(1, '/w/a.cpp', 'a.cpp', 'cpp', 1, 1, Buffer.alloc(32, 0));
    assert.throws(
      () =>
        db
          .prepare(
            'INSERT INTO symbols(file_id, uid, gkey, name, ordinal, lang, kind, start_line, end_line) VALUES (?,?,?,?,?,?,?,?,?)',
          )
          // ordinal 是 INTEGER 列，塞字符串必须当场报错。
          .run(1, Buffer.alloc(16, 1), Buffer.alloc(16, 2), 'f', 'not-a-number', 'cpp', 0, 1, 2),
      /cannot store TEXT value in INTEGER column/i,
    );
  });
});

test('连接：layer_contents 的 symbol_uid 外键指向 symbols(uid)，删符号即级联删内容', () => {
  withTempDb((db) => {
    buildSchema(db);
    const fkList = db.prepare('PRAGMA foreign_key_list(layer_contents)').all() as {
      table: string;
      from: string;
      to: string;
      on_delete: string;
    }[];
    const fk = fkList.find((r) => r.from === 'symbol_uid');
    assert.ok(fk !== undefined, 'layer_contents.symbol_uid 必须是外键');
    assert.equal(fk.table, 'symbols');
    assert.equal(fk.to, 'uid');
    assert.equal(fk.on_delete.toUpperCase(), 'CASCADE');
  });
});

test('DDL：symbols 的 uid 上必须有 UNIQUE 索引（layer_contents 的外键目标）', () => {
  withTempDb((db) => {
    buildSchema(db);
    // SQLite 要求外键目标列有唯一索引才能 REFERENCES；没有它建 layer_contents 会直接失败。
    const uniqueOnUid = (db.prepare('PRAGMA index_list(symbols)').all() as {
      name: string;
      unique: number;
    }[]).filter((idx) => {
      if (idx.unique !== 1) return false;
      const cols = (db.prepare(`PRAGMA index_info(${idx.name})`).all() as { name: string }[]).map(
        (r) => r.name,
      );
      return cols.length === 1 && cols[0] === 'uid';
    });
    assert.equal(uniqueOnUid.length, 1);
  });
});
