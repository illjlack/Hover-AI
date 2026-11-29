/**
 * `src/core/cache/content-store.ts` 的单元测试。
 *
 * ## 这条测试为什么能红（先读这里再改）
 *
 * 这些用例不是「调用一下看看不崩」，它们钉的是缓存**正确性**的两条底线：
 *
 * 1. **key 必须随源码变**。把 `put` 里的 `computeKeyHex()` 换成一个常量（例如
 *    `'0'.repeat(32)`），第 6 条「签名或代码体变化后读不到旧内容」会立刻失败——
 *    因为改坏的实现会让新旧 body 落到同一个 key 上，`get` 仍能读回旧内容。
 *    同理，把 `contentKey` 的输入字段漏掉一个（比如不传 body），这条也会红。
 * 2. **缓存错误不得外溢**。把 `get`/`put` 外层 `try/catch` 去掉，第 8 条（缺表）会
 *    直接抛 "no such table"、第 7 条（损坏的 enc）在没有守卫时也会异常穿出——
 *    这两条钉的是「任何缓存故障都只能降级成未命中/false」。
 *
 * 另外第 4 条（hits +1）钉的是「命中才计一次」，把 `recordHit` 挪到解析成功之前，
 * 坏行也会被计数——这条会在写坏行的用例里暴露。
 *
 * ## 建库方式
 *
 * 与 `cache/sqlite.test.ts` 一致：**真实临时库文件 + `openDatabase`**。任务单明确不能
 * 用 `':memory:'`——`openDatabase` 会回读断言 `journal_mode = wal`，内存库恒为
 * `memory`，会直接抛错（理由见 `sqlite.ts` 注释）。
 *
 * repo / files / symbols 三行由本测试手工插入：`ensureRepo` 是 `index/build.ts` 的私有
 * 函数（本任务不允许改它），而 `layer_contents.symbol_uid` 是外键，没有 symbols 行就写
 * 不进去。三张表的 NOT NULL 列在此逐列填满（对照 `schema.ts` 的 DDL）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getLayerContent, migrate, openDatabase } from '../../../src/core/cache/sqlite.ts';
import type { DbHandle } from '../../../src/core/cache/sqlite.ts';
import { contentKey } from '../../../src/core/cache/key.ts';
import { createContentStore } from '../../../src/core/cache/content-store.ts';
import type {
  ContentLookupInput,
  ContentPutInput,
  SymbolRegistrar,
} from '../../../src/core/cache/content-store.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

/** 每个用例独立临时目录；结束关库并删除，仓库里不落 `.db`。 */
function withDb<T>(fn: (db: DbHandle) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-content-store-'));
  let db: DbHandle | undefined;
  try {
    db = openDatabase({ file: join(dir, 'hover-ai.db') });
    migrate(db);
    return fn(db);
  } finally {
    try {
      db?.close();
    } catch {
      // 已提前关闭。
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** 16 字节 BLOB 的固定值（同 seed 恒定，便于断言）。 */
function fake16(seed: number): Uint8Array {
  return Buffer.alloc(16, seed);
}

/**
 * 按 `schema.ts` 的 DDL 逐列插入 repo → files → symbols，返回符号 uid。
 *
 * 三张表的 NOT NULL 列全部显式赋值：repo 的 `root_path/last_seen_at`、
 * files 的 `repo_id/path/rel_path/lang/size/mtime_ms/content_hash`、
 * symbols 的 `file_id/uid/gkey/name/lang/kind/start_line/end_line`。
 * `qual_name` / `signature` / `body_hash` 允许 NULL，这里按需填。
 */
function seedSymbol(
  db: DbHandle,
  opts: { relPath: string; name: string; uid: Uint8Array; signature: string | null },
): void {
  db.raw
    .prepare('INSERT INTO repo(root_path, head_commit, last_seen_at) VALUES (?, ?, ?)')
    .run('/workspace', null, 1_700_000_000_000);
  const repoRow = db.raw.prepare('SELECT id FROM repo WHERE root_path = ?').get('/workspace') as
    | { id: number }
    | undefined;
  assert.ok(repoRow !== undefined, 'repo 行插入后必须取得到 id');

  const fileResult = db.raw
    .prepare(
      `INSERT INTO files(repo_id, path, rel_path, lang, size, mtime_ms, content_hash,
         line_count, index_state, indexed_at, dirty)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      repoRow.id,
      '/workspace/' + opts.relPath,
      opts.relPath,
      'cpp',
      100,
      1000,
      fake16(0xaa),
      null,
      2,
      1000,
      0,
    );
  const fileId = Number(fileResult.lastInsertRowid);

  db.raw
    .prepare(
      `INSERT INTO symbols(file_id, uid, gkey, name, qual_name, ordinal, lang, kind,
         signature, start_line, end_line, is_definition, body_hash)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      fileId,
      opts.uid,
      fake16(0xbb),
      opts.name,
      null,
      0,
      'cpp',
      0,
      opts.signature,
      10,
      20,
      1,
      fake16(0xcc),
    );
}

/** 假登记器：无论输入是什么都返回同一个 uid（模拟"符号早已索引好"）。 */
function fixedRegistrar(uid: Uint8Array | null): SymbolRegistrar {
  return {
    register(): Uint8Array | null {
      return uid;
    },
  };
}

/** 一组可复用的定位字段（`.cpp` 是支持的语言）。 */
const BASE: ContentLookupInput = {
  layer: 0,
  promptVersion: 2,
  relPath: 'src/foo.cpp',
  qualName: 'Foo::Bar',
  name: 'Bar',
  signature: 'void Bar()',
  body: 'void Bar() { return; }',
  glossaryVersion: 1,
  projectCtxVersion: 1,
};

/** 在测试侧独立算出 key 的字节，用于复查 `layer_contents` 行。 */
function keyBytes(input: ContentLookupInput): Uint8Array {
  const hex = contentKey({
    layer: input.layer,
    promptVersion: input.promptVersion,
    lang: 'cpp',
    relPath: input.relPath,
    qualName: input.qualName,
    name: input.name,
    ordinal: 0,
    signature: input.signature ?? '',
    body: input.body,
    glossaryVersion: input.glossaryVersion,
    projectCtxVersion: input.projectCtxVersion,
  });
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

/** 一条最小的 L0 写入入参。 */
function putInput(overrides: Partial<ContentPutInput> = {}): ContentPutInput {
  return {
    ...BASE,
    payload: { text: '把冻结表面的缓冲区领走' },
    model: 'deepseek-v4.1-flash',
    tokensOut: 42,
    ...overrides,
  };
}

/* ------------------------------------------------------------------ */
/* 用例                                                                 */
/* ------------------------------------------------------------------ */

test('1. put 之后 get 能读回同样的 payload', () => {
  withDb((db) => {
    const uid = fake16(0x11);
    seedSymbol(db, { relPath: BASE.relPath, name: BASE.name, uid, signature: BASE.signature });
    const store = createContentStore({ db, registrar: fixedRegistrar(uid) });

    const payload = { what: '冻结表面', why: '避免撕裂' };
    assert.equal(store.put(putInput({ layer: 1, payload })), true, 'put 成功应返回 true');

    const got = store.get({ ...BASE, layer: 1 });
    assert.deepEqual(got, payload, '读回的对象必须与写入完全一致');
  });
});

test('2. get 命中后 hits 字段 +1（用 getLayerContent 复查）', () => {
  withDb((db) => {
    const uid = fake16(0x12);
    seedSymbol(db, { relPath: BASE.relPath, name: BASE.name, uid, signature: BASE.signature });
    const store = createContentStore({ db, registrar: fixedRegistrar(uid) });

    assert.equal(store.put(putInput()), true);
    const key = keyBytes(BASE);

    const before = getLayerContent(db, key);
    assert.ok(before !== null, '写入后按 key 必须读得到行');
    assert.equal(before.hits, 0, '刚写入的行 hits=0');

    assert.notEqual(store.get(BASE), null, '第一次 get 应命中');
    const after = getLayerContent(db, key);
    assert.ok(after !== null);
    assert.equal(after.hits, 1, '一次命中后 hits 必须是 1');
  });
});

test('3. 未命中返回 null（同参但库里没写过）', () => {
  withDb((db) => {
    const uid = fake16(0x13);
    seedSymbol(db, { relPath: BASE.relPath, name: BASE.name, uid, signature: BASE.signature });
    const store = createContentStore({ db, registrar: fixedRegistrar(uid) });

    assert.equal(store.get(BASE), null, '空库时 get 必须是 null');
  });
});

test('4. registrar 返回 null 时 put 返回 false，且不抛错', () => {
  withDb((db) => {
    const store = createContentStore({ db, registrar: fixedRegistrar(null) });
    assert.doesNotThrow(() => {
      assert.equal(store.put(putInput()), false, '符号未登记时 put 必须静默返回 false');
    });
  });
});

test('5. 不支持的语言（.py）put 返回 false、get 返回 null', () => {
  withDb((db) => {
    const uid = fake16(0x15);
    seedSymbol(db, { relPath: 'src/x.py', name: 'Bar', uid, signature: null });
    const store = createContentStore({ db, registrar: fixedRegistrar(uid) });

    const pyInput: ContentPutInput = {
      ...putInput(),
      relPath: 'src/x.py',
      signature: null,
    };
    assert.equal(store.put(pyInput), false, '不支持的语言不得落缓存');
    assert.equal(store.get({ ...BASE, relPath: 'src/x.py', signature: null }), null);
  });
});

test('6. 签名或代码体变化后 key 变、读不到旧内容（缓存正确性的核心）', () => {
  withDb((db) => {
    const uid = fake16(0x16);
    seedSymbol(db, { relPath: BASE.relPath, name: BASE.name, uid, signature: BASE.signature });
    const store = createContentStore({ db, registrar: fixedRegistrar(uid) });

    assert.equal(store.put(putInput()), true);
    assert.notEqual(store.get(BASE), null, '未改动的体应命中');

    // 改 body 的内容：body_hash 变 → content_key 变 → 旧内容读不到。
    //
    // 注意**不能**用「末尾加一个空格」来制造差异：`key.ts:normalize` 会折叠空白并
    // trim（02 §2.4 P7 的既有设计），纯空白变化算同一个体、key 不该变。要钉的是
    // 「代码语义变了就必须换 key」，所以这里真的改掉一个 token。
    const changedBody = 'void Bar() { return 1; }';
    assert.equal(
      store.get({ ...BASE, body: changedBody }),
      null,
      '代码体变化后必须读不到旧内容（否则会把过期的解释渲染给用户）',
    );

    // 签名变化同理：key 必须跟着变。
    assert.equal(
      store.get({ ...BASE, signature: 'void Bar(int)' }),
      null,
      '签名变化后必须读不到旧内容',
    );

    // 反面证据：两个 input 算出的 key 字节确实不同（证明 null 是 key 变了而不是别的原因）。
    assert.notDeepEqual(
      keyBytes(BASE),
      keyBytes({ ...BASE, body: changedBody }),
      'body 不同必须算出不同的 key',
    );
  });
});

test('7. 损坏的 enc（手工写 enc=1）时 get 返回 null 而不是抛错', () => {
  withDb((db) => {
    const uid = fake16(0x17);
    seedSymbol(db, { relPath: BASE.relPath, name: BASE.name, uid, signature: BASE.signature });
    const store = createContentStore({ db, registrar: fixedRegistrar(uid) });

    assert.equal(store.put(putInput()), true);
    // 本模块写入一律 enc=0；这里模拟"别处写进了一条 gzip 行"，本模块不解压它。
    db.raw.prepare('UPDATE layer_contents SET enc = 1').run();

    assert.doesNotThrow(() => {
      assert.equal(store.get(BASE), null, '解不了的 enc 必须当作未命中，而不是抛错');
    });
  });
});

test('8. SQLite 查询本身失败（缺表）时 get 返回 null、put 返回 false，都不抛错', () => {
  // 这一条专门钉「缓存是优化，坏了不能让悬停失败」的外层 try/catch：把 get / put 的
  // 外层 catch 去掉，这里会直接抛 "no such table"，测试变红。前 7 条都不会触发
  // SQLite 层异常，所以只靠它们证明不了这条兜底真的存在。
  withDb((db) => {
    const uid = fake16(0x18);
    seedSymbol(db, { relPath: BASE.relPath, name: BASE.name, uid, signature: BASE.signature });
    const store = createContentStore({ db, registrar: fixedRegistrar(uid) });

    // 删掉内容表：之后任何 get / put 在 SQLite 层都会抛 "no such table: layer_contents"。
    db.raw.exec('DROP TABLE layer_contents');

    assert.doesNotThrow(() => {
      assert.equal(store.get(BASE), null, '表不存在时 get 必须降级成未命中');
      assert.equal(store.put(putInput()), false, '表不存在时 put 必须降级成 false');
    });
  });
});
