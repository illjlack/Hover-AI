/**
 * `src/core/cache/sqlite.ts` 读写 API 的单元测试（M4）。
 *
 * 规格依据：`docs/design/02-cache-and-data.md`
 * - §1.2 / §1.3 / §1.4 / §1.6：五张表的列与语义；
 * - §3.1（按符号失效）、§3.3（mtime/size/hash 三列）、§3.5（只淘汰 layer_contents）；
 * - §9 RISK-02-10：R3 必须有回归测试（`ON CONFLICT DO UPDATE` 不触发 CASCADE）。
 *
 * **建库方式与 `sqlite.test.ts` 一致：真实临时文件 + `openDatabase`**，不注入假连接。
 * 任务单建议的 `':memory:'` **不可用**：`openDatabase` 会回读断言 `journal_mode = wal`，
 * 而内存库的 journal_mode 恒为 `memory`（已实测抛
 * "打开缓存库后 PRAGMA journal_mode 回读为 'memory'，必须是 'wal'"）。
 * 改成放宽断言会削弱 02 §1.0 的守卫，所以这里照抄既有夹具。
 *
 * 每个用例独立临时目录，结束删除，仓库里不落 `.db` 文件。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  appendChatMessage,
  createChatSession,
  evictIfOverSize,
  findActiveSessionBySymbol,
  getFileByRelPath,
  getLayerContent,
  getSymbolByUid,
  listChatMessages,
  listContentKeysBySymbol,
  listDirtyFiles,
  listSessionsBySymbol,
  listSymbolsByFile,
  markFileIndexed,
  openDatabase,
  putLayerContent,
  recordHit,
  recordHover,
  setSessionArchived,
  upsertFile,
  upsertSymbol,
} from '../../../src/core/cache/sqlite.ts';
import type { DbHandle, LayerContentInput, SymbolInput } from '../../../src/core/cache/sqlite.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

function withDb<T>(fn: (db: DbHandle) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-sqlite-api-'));
  let db: DbHandle | undefined;
  try {
    db = openDatabase({ file: join(dir, 'hover-ai.db') });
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

/** `SELECT count(*)` 之类的一次标量读。 */
function scalar(db: DbHandle, sql: string, ...params: (string | number | Uint8Array)[]): unknown {
  const row = db.raw.prepare(sql).get(...params);
  return row === undefined ? undefined : Object.values(row)[0];
}

/** 插入 1 个 repo 行（`files.repo_id` 的外键目标），返回 repo_id。 */
function insertRepo(db: DbHandle, rootPath = '/workspace'): number {
  const result = db.raw
    .prepare('INSERT INTO repo(root_path, last_seen_at) VALUES (?, ?)')
    .run(rootPath, 1);
  return Number(result.lastInsertRowid);
}

/** 造一个 16 字节的假 key / uid（同一个 seed 恒定，便于断言）。 */
function fake16(seed: number): Uint8Array {
  return Buffer.alloc(16, seed);
}

/** 登记一个文件行，返回 `files.id`。 */
function makeFile(db: DbHandle, repoId: number, relPath = 'a/b.cpp'): number {
  return upsertFile(db, {
    repoId,
    path: '/workspace/' + relPath,
    relPath,
    lang: 'cpp',
    size: 100,
    mtimeMs: 1000,
    contentHash: fake16(0xaa),
  });
}

/** 写一个符号行（最小必需字段）。 */
function makeSymbol(db: DbHandle, fileId: number, uid: Uint8Array, name = 'SetVisible'): void {
  upsertSymbol(db, {
    fileId,
    uid,
    gkey: fake16(0xbb),
    name,
    qualName: 'RSNode::SetVisible',
    ordinal: 0,
    lang: 'cpp',
    kind: 0,
    signature: 'void SetVisible(bool)',
    startLine: 10,
    endLine: 20,
    isDefinition: true,
    bodyHash: fake16(0xcc),
  });
}

/** 写一行分层内容（默认 L0、未压缩）。 */
function makeLayer(
  db: DbHandle,
  override: Partial<LayerContentInput> & { symbolUid: Uint8Array },
): void {
  putLayerContent(db, {
    contentKey: fake16(0x01),
    layer: 0,
    content: Buffer.from('一句话解释'),
    enc: 0,
    model: 'deepseek-v4.1-flash',
    promptVersion: 2,
    keyVersion: 2,
    now: 2000,
    ...override,
  });
}

/* ------------------------------------------------------------------ */
/* layer_contents                                                       */
/* ------------------------------------------------------------------ */

test('1. putLayerContent → getLayerContent：内容、enc、truncated、prompt_version/key_version 一致', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);
    const uid = fake16(0x11);
    makeSymbol(db, fileId, uid);

    const key = fake16(0x21);
    const payload = Buffer.from('把冻结表面的缓冲区领走', 'utf8');
    makeLayer(db, {
      contentKey: key,
      symbolUid: uid,
      layer: 1,
      content: payload,
      enc: 3, // zstd（内容字节由调用方压好；这里只验存取不改字节）
      byteLen: 480,
      promptVersion: 2,
      keyVersion: 2,
      truncated: true,
      formatError: false,
      now: 1234,
    });

    const row = getLayerContent(db, key);
    assert.ok(row, '按 key 必须读得到');
    assert.deepEqual(Buffer.from(row.content), payload, 'content 必须逐字节一致');
    assert.equal(row.enc, 3);
    assert.equal(row.byteLen, 480);
    assert.equal(row.layer, 1);
    assert.equal(row.truncated, true);
    assert.equal(row.formatError, false);
    assert.equal(row.promptVersion, 2);
    assert.equal(row.keyVersion, 2);
    assert.equal(row.model, 'deepseek-v4.1-flash');
    assert.equal(row.createdAt, 1234, 'created_at 取 now');
    assert.equal(row.usedAt, 1234, 'used_at 取 now');
    assert.equal(row.hits, 0, '新行 hits=0');

    assert.equal(getLayerContent(db, fake16(0x99)), null, '不存在的 key 返回 null');
  });
});

test('2. 同 key 二次 putLayerContent 是更新不是插入（COUNT 仍为 1，created_at 保留、used_at 前进）', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);
    const uid = fake16(0x12);
    makeSymbol(db, fileId, uid);

    const key = fake16(0x22);
    makeLayer(db, { contentKey: key, symbolUid: uid, content: Buffer.from('v1'), now: 100 });
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 1);

    makeLayer(db, {
      contentKey: key,
      symbolUid: uid,
      content: Buffer.from('v2 完整版'),
      truncated: true,
      now: 200,
    });
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 1, 'ON CONFLICT 不得插第二行');

    const row = getLayerContent(db, key);
    assert.ok(row);
    assert.equal(Buffer.from(row.content).toString('utf8'), 'v2 完整版');
    assert.equal(row.createdAt, 100, 'created_at 是首次写入时间，不随更新漂移');
    assert.equal(row.usedAt, 200, 'used_at 跟着更新前进');
  });
});

test('recordHit：hits 累加、used_at 前进；未知 key 静默不抛', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);
    const uid = fake16(0x13);
    makeSymbol(db, fileId, uid);

    const key = fake16(0x23);
    makeLayer(db, { contentKey: key, symbolUid: uid, now: 100 });

    recordHit(db, key, 500);
    recordHit(db, key, 900);

    const row = getLayerContent(db, key);
    assert.ok(row);
    assert.equal(row.hits, 2);
    assert.equal(row.usedAt, 900);

    assert.doesNotThrow(() => recordHit(db, fake16(0xee), 1000), '未知 key 不该抛错');
  });
});

test('listContentKeysBySymbol：只列该符号的行，含 layer', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);
    const uidA = fake16(0x14);
    const uidB = fake16(0x15);
    makeSymbol(db, fileId, uidA, 'A');
    makeSymbol(db, fileId, uidB, 'B');

    makeLayer(db, { contentKey: fake16(0x31), symbolUid: uidA, layer: 0 });
    makeLayer(db, { contentKey: fake16(0x32), symbolUid: uidA, layer: 1 });
    makeLayer(db, { contentKey: fake16(0x33), symbolUid: uidB, layer: 0 });

    const list = listContentKeysBySymbol(db, uidA);
    assert.equal(list.length, 2);
    assert.deepEqual(
      list.map((r) => [Buffer.from(r.contentKey)[0], r.layer]),
      [[0x31, 0], [0x32, 1]],
    );

    assert.deepEqual(listContentKeysBySymbol(db, fake16(0xfe)), []);
  });
});

test('6. putLayerContent(layer=3) 被拒（抛 RangeError，且不落行）', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);
    const uid = fake16(0x16);
    makeSymbol(db, fileId, uid);

    // 选择"抛错"而不是"返回失败"：layer 越界是调用方的编程错误，静默返回 false 会让
    // 上层以为"写成功了但没内容"，和磁盘满/外键失败混在一起无法区分。抛错能让
    // 错误信息直接指出 02 §1.4 的口径。
    assert.throws(
      () => makeLayer(db, { contentKey: fake16(0x41), symbolUid: uid, layer: 3 }),
      (err: unknown) =>
        err instanceof RangeError && /layer 只允许 0–2/.test(err.message) && /收到 3/.test(err.message),
    );
    assert.throws(() => makeLayer(db, { contentKey: fake16(0x42), symbolUid: uid, layer: -1 }), RangeError);
    assert.throws(() => makeLayer(db, { contentKey: fake16(0x43), symbolUid: uid, layer: 1.5 }), RangeError);

    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 0, '被拒的行不得落库');
  });
});

test('7. STRICT：layer_contents.model（TEXT）收 BLOB → 当场抛错；数字则按 STRICT 规则无损转文本', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);
    const uid = fake16(0x17);
    makeSymbol(db, fileId, uid);

    // **口径修正（实测，任务单第 7 项的"传数字必抛"不成立）**：
    // SQLite 的 STRICT 表不是"类型必须完全相同"，而是"转换必须无损且可逆"才放行。
    // 实测 Node v22.23.2 / SQLite 3.51.3：
    //   - INTEGER 绑定进 TEXT 列 → **成功**，落库为 '123'（无损、可逆，故合法）；
    //   - BLOB 绑定进 TEXT 列 → `cannot store BLOB value in TEXT column`；
    //   - TEXT 绑定进 INTEGER 列 → `cannot store TEXT value in INTEGER column`。
    // 所以这条用例改成断言"真正会被 STRICT 拦下的形态"，同时把"数字被接受"这件事
    // 钉死——否则下一个读代码的人会以为 STRICT 能挡住数字，从而少做一层 API 校验。
    const insert = db.raw.prepare(
      `INSERT INTO layer_contents(content_key, symbol_uid, layer, content, byte_len,
         model, prompt_version, key_version, created_at, used_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    );

    assert.throws(
      () => insert.run(fake16(0x51), uid, 0, Buffer.from('x'), 1, Buffer.from('not-text'), 2, 2, 1, 1),
      /cannot store BLOB value in TEXT column/i,
    );

    // 数字进 TEXT 列：STRICT 放行并转为文本（这是 SQLite 的既定语义，不是本实现的漏洞）。
    // 注意落库值是 `'12345.0'` 而不是 `'12345'`：`node:sqlite` 把 JS number 一律按
    // double 绑定，转 TEXT 时保留小数位。这也是 02 §1.1 反复强调"用两层 CAST 把时间
    // 转成整数串"的原因——同一件事在别处踩过。
    insert.run(fake16(0x52), uid, 0, Buffer.from('x'), 1, 12345, 2, 2, 1, 1);
    const row = getLayerContent(db, fake16(0x52));
    assert.ok(row);
    assert.equal(row.model, '12345.0', 'number → TEXT 在 STRICT 下被无损转换（double 形态）');
  });
});

/* ------------------------------------------------------------------ */
/* symbols：R3 回归                                                     */
/* ------------------------------------------------------------------ */

test('3. R3 回归：upsertSymbol 同一 uid 两次 → symbols 仍 1 行，且关联的 layer_contents 仍在', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);
    const uid = fake16(0x18);

    makeSymbol(db, fileId, uid, 'SetVisible');
    makeLayer(db, { contentKey: fake16(0x61), symbolUid: uid, layer: 0 });
    makeLayer(db, { contentKey: fake16(0x62), symbolUid: uid, layer: 1 });
    makeLayer(db, { contentKey: fake16(0x63), symbolUid: uid, layer: 2 });
    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents WHERE symbol_uid = ?', uid), 3);

    // 第二次 upsert：走 ON CONFLICT(uid) DO UPDATE，原地更新。
    makeSymbol(db, fileId, uid, 'SetVisibleV2');

    assert.equal(scalar(db, 'SELECT count(*) FROM symbols'), 1, 'uid 冲突不得插第二行');
    assert.equal(scalar(db, 'SELECT name FROM symbols WHERE uid = ?', uid), 'SetVisibleV2', 'DO UPDATE 必须生效');
    assert.equal(
      scalar(db, 'SELECT count(*) FROM layer_contents WHERE symbol_uid = ?', uid),
      3,
      'R3：DO UPDATE 不得触发 CASCADE 删内容（若为 0，说明实现里混进了 INSERT OR REPLACE）',
    );
    assert.deepEqual(db.raw.prepare('PRAGMA foreign_key_check').all(), []);
  });
});

test('4. upsertSymbol 的 DO UPDATE 列清单不含 hover_count / last_hovered_at（两次不同 hover 输入都不覆盖）', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);
    const uid = fake16(0x19);

    makeSymbol(db, fileId, uid);
    recordHover(db, uid, 1111);
    recordHover(db, uid, 2222);
    assert.equal(scalar(db, "SELECT hover_count FROM symbols WHERE uid = ?", uid), 2);

    // upsert 两次（改签名 / 改行号，模拟重建索引）。
    makeSymbol(db, fileId, uid);
    upsertSymbol(db, {
      fileId,
      uid,
      gkey: fake16(0xbc),
      name: 'SetVisible',
      qualName: 'RSNode::SetVisible',
      ordinal: 0,
      lang: 'cpp',
      kind: 1,
      signature: 'void SetVisible(bool, bool)',
      startLine: 30,
      endLine: 40,
      isDefinition: true,
      bodyHash: fake16(0xcd),
    });

    assert.equal(
      scalar(db, "SELECT hover_count FROM symbols WHERE uid = ?", uid),
      2,
      'hover_count 由 recordHover 维护，重建索引不得覆盖',
    );
    assert.equal(
      scalar(db, "SELECT last_hovered_at FROM symbols WHERE uid = ?", uid),
      2222,
      'last_hovered_at 同上',
    );
    assert.equal(scalar(db, "SELECT signature FROM symbols WHERE uid = ?", uid), 'void SetVisible(bool, bool)');
    assert.equal(scalar(db, "SELECT kind FROM symbols WHERE uid = ?", uid), 1);
    assert.equal(scalar(db, "SELECT start_line FROM symbols WHERE uid = ?", uid), 30);
  });
});

test('5. recordHover：hover_count 累加、last_hovered_at 更新；未知 uid 静默', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);
    const uid = fake16(0x1a);
    makeSymbol(db, fileId, uid);

    const row0 = getSymbolByUid(db, uid);
    assert.ok(row0);
    assert.equal(row0.hoverCount, 0);
    assert.equal(row0.lastHoveredAt, null);

    recordHover(db, uid, 500);
    recordHover(db, uid, 700);

    const row = getSymbolByUid(db, uid);
    assert.ok(row);
    assert.equal(row.hoverCount, 2);
    assert.equal(row.lastHoveredAt, 700);

    assert.doesNotThrow(() => recordHover(db, fake16(0xff), 1));
  });
});

test('getSymbolByUid / listSymbolsByFile：字段映射与按 start_line 排序', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);

    const uidB = fake16(0x1b);
    const uidA = fake16(0x1c);
    upsertSymbol(db, {
      fileId,
      uid: uidB,
      gkey: fake16(0xb1),
      name: 'Later',
      qualName: null,
      ordinal: 0,
      lang: 'cpp',
      kind: 0,
      signature: null,
      startLine: 50,
      endLine: 60,
      isDefinition: false,
      bodyHash: null,
    });
    upsertSymbol(db, {
      fileId,
      uid: uidA,
      gkey: fake16(0xb2),
      name: 'Earlier',
      qualName: 'NS::Earlier',
      ordinal: 1,
      lang: 'cpp',
      kind: 3,
      signature: 'enum Earlier',
      startLine: 5,
      endLine: 9,
      isDefinition: true,
      bodyHash: fake16(0xb3),
    });

    const list = listSymbolsByFile(db, fileId);
    assert.deepEqual(list.map((s) => s.name), ['Earlier', 'Later'], '必须按 start_line 升序');
    const [earlier, later] = list;
    assert.ok(earlier && later);
    assert.equal(earlier.qualName, 'NS::Earlier');
    assert.equal(earlier.isDefinition, true);
    assert.equal(later.qualName, null, 'NULL 的 qual_name 读出为 null，不是空串');
    assert.equal(later.bodyHash, null);
    assert.equal(later.ordinal, 0);
    assert.equal(earlier.ordinal, 1);

    const one = getSymbolByUid(db, uidB);
    assert.ok(one);
    assert.equal(one.fileId, fileId);
    assert.deepEqual(Buffer.from(one.gkey), Buffer.from(fake16(0xb1)));
    assert.equal(one.documented, false);
    assert.equal(one.contentKey, null);

    assert.equal(getSymbolByUid(db, fake16(0xfd)), null);
  });
});

/* ------------------------------------------------------------------ */
/* files                                                                */
/* ------------------------------------------------------------------ */

test('upsertFile / getFileByRelPath / markFileIndexed / listDirtyFiles', () => {
  withDb((db) => {
    const repoId = insertRepo(db);

    const id1 = upsertFile(db, {
      repoId,
      path: '/workspace/x/a.cpp',
      relPath: 'x/a.cpp',
      lang: 'cpp',
      size: 10,
      mtimeMs: 100,
      contentHash: fake16(0xa1),
      lineCount: 3,
      dirty: true,
    });
    // 同 path 再登记（模拟下一次扫描看到同一文件）：更新测量值，不插第二行。
    const id2 = upsertFile(db, {
      repoId,
      path: '/workspace/x/a.cpp',
      relPath: 'x/a.cpp',
      lang: 'cpp',
      size: 20,
      mtimeMs: 200,
      contentHash: fake16(0xa2),
      lineCount: 5,
    });
    assert.equal(id1, id2, 'ON CONFLICT(path) 必须返回同一 files.id');
    assert.equal(scalar(db, 'SELECT count(*) FROM files'), 1);

    const row = getFileByRelPath(db, 'x/a.cpp');
    assert.ok(row);
    assert.equal(row.size, 20);
    assert.equal(row.mtimeMs, 200);
    assert.deepEqual(Buffer.from(row.contentHash), Buffer.from(fake16(0xa2)));
    assert.equal(row.lineCount, 5);
    assert.equal(row.dirty, false, '第二次登记 dirty 默认 0，覆盖了第一次的 1');

    markFileIndexed(db, id1, 999);
    const indexed = getFileByRelPath(db, 'x/a.cpp');
    assert.ok(indexed);
    assert.equal(indexed.indexState, 2);
    assert.equal(indexed.indexedAt, 999);
    assert.equal(indexed.dirty, false);

    // upsert 不得把已索引的行退回未索引（touch 场景）。
    upsertFile(db, {
      repoId,
      path: '/workspace/x/a.cpp',
      relPath: 'x/a.cpp',
      lang: 'cpp',
      size: 20,
      mtimeMs: 300,
      contentHash: fake16(0xa2),
    });
    const touched = getFileByRelPath(db, 'x/a.cpp');
    assert.ok(touched);
    assert.equal(touched.mtimeMs, 300);
    assert.equal(touched.indexState, 2, 'index_state 归 markFileIndexed 管，upsert 不得更新它');
    assert.equal(touched.indexedAt, 999);

    // dirty 列表：另造一个脏文件。
    upsertFile(db, {
      repoId,
      path: '/workspace/x/b.cpp',
      relPath: 'x/b.cpp',
      lang: 'cpp',
      size: 1,
      mtimeMs: 1,
      contentHash: fake16(0xa3),
      dirty: true,
    });
    const otherRepo = insertRepo(db, '/other');
    upsertFile(db, {
      repoId: otherRepo,
      path: '/other/x/c.cpp',
      relPath: 'other/x/c.cpp',
      lang: 'cpp',
      size: 1,
      mtimeMs: 1,
      contentHash: fake16(0xa4),
      dirty: true,
    });

    const dirty = listDirtyFiles(db, repoId);
    assert.deepEqual(dirty.map((f) => f.relPath), ['x/b.cpp'], '只列该 repo 的 dirty 行');
    assert.equal(listDirtyFiles(db, otherRepo).length, 1);

    assert.equal(getFileByRelPath(db, 'nope.cpp'), null);
  });
});

/* ------------------------------------------------------------------ */
/* chat_sessions / chat_messages                                        */
/* ------------------------------------------------------------------ */

test('8. createChatSession + 3 条 appendChatMessage → listChatMessages 按 created_at, id 正序', () => {
  withDb((db) => {
    const uid = fake16(0x71);
    const sessionId = createChatSession(db, {
      symbolUid: uid,
      title: '为什么冻结表面要排队',
      model: 'deepseek-v4.1-flash',
      anchorLayer: 2,
      now: 1000,
    });

    const s = db.raw.prepare('SELECT * FROM chat_sessions WHERE id = ?').get(sessionId) as Record<string, unknown>;
    assert.equal(s['anchor_layer'], 2);
    assert.equal(s['created_at'], 1000);
    assert.equal(s['last_active_at'], 1000);
    assert.equal(s['archived'], 0);

    const m1 = appendChatMessage(db, {
      sessionId,
      role: 0,
      content: Buffer.from('为什么？'),
      questionHash: fake16(0x72),
      now: 1100,
    });
    // 同一毫秒的两条：顺序必须由 id 决定，不能依赖物理行序。
    const m2 = appendChatMessage(db, { sessionId, role: 1, content: Buffer.from('因为…'), tokensOut: 42, latencyMs: 800, now: 1200 });
    const m3 = appendChatMessage(db, { sessionId, role: 0, content: Buffer.from('那再问一个'), now: 1200 });

    const messages = listChatMessages(db, sessionId);
    assert.deepEqual(
      messages.map((m) => m.id),
      [m1, m2, m3],
      '按 created_at ASC, id ASC',
    );
    assert.deepEqual(messages.map((m) => m.role), [0, 1, 0]);
    const [mFirst, mSecond, mThird] = messages;
    assert.ok(mFirst && mSecond && mThird);
    assert.equal(Buffer.from(mFirst.content).toString('utf8'), '为什么？');
    assert.deepEqual(Buffer.from(mFirst.questionHash ?? new Uint8Array()), Buffer.from(fake16(0x72)));
    assert.equal(mSecond.questionHash, null, 'assistant 消息没有 question_hash');
    assert.equal(mSecond.tokensOut, 42);
    assert.equal(mSecond.latencyMs, 800);
    assert.equal(mThird.createdAt, 1200);

    // append 必须把 last_active_at 推到最后一条消息的时刻。
    assert.equal(scalar(db, 'SELECT last_active_at FROM chat_sessions WHERE id = ?', sessionId), 1200);

    assert.deepEqual(listChatMessages(db, 9999), [], '未知会话返回空数组');
  });
});

test('9. setSessionArchived 后 findActiveSessionBySymbol 返回 null，listSessionsBySymbol 仍含它', () => {
  withDb((db) => {
    const uid = fake16(0x81);

    const s1 = createChatSession(db, { symbolUid: uid, title: '旧', model: null, now: 100 });
    const s2 = createChatSession(db, { symbolUid: uid, title: '新', model: null, now: 200 });

    // 让 s1 变成最近活跃：findActive 应按 last_active_at 选最新的。
    appendChatMessage(db, { sessionId: s1, role: 0, content: Buffer.from('x'), now: 300 });
    const active = findActiveSessionBySymbol(db, uid);
    assert.ok(active);
    assert.equal(active.id, s1);

    setSessionArchived(db, s1, true, 400);
    const afterArchive = findActiveSessionBySymbol(db, uid);
    assert.ok(afterArchive);
    assert.equal(afterArchive.id, s2, '归档 s1 后活跃的是 s2');

    setSessionArchived(db, s2, true, 450);
    assert.equal(findActiveSessionBySymbol(db, uid), null, '两个会话都归档后应返回 null');

    setSessionArchived(db, s1, false, 500);
    const back = findActiveSessionBySymbol(db, uid);
    assert.ok(back);
    assert.equal(back.id, s1, '取消归档后回到活跃集');

    const sessions = listSessionsBySymbol(db, uid);
    assert.deepEqual(sessions.map((x) => x.id), [s1, s2], '含已归档，按 last_active_at 倒序（500 > 450）');
    assert.equal(sessions[0]?.archived, false);
    assert.equal(sessions[1]?.archived, true);

    assert.equal(findActiveSessionBySymbol(db, fake16(0x82)), null, '未知符号返回 null');
    assert.deepEqual(listSessionsBySymbol(db, fake16(0x82)), []);
  });
});

test('appendChatMessage：会话不存在时外键拒绝（不留无主消息）', () => {
  withDb((db) => {
    assert.throws(
      () => appendChatMessage(db, { sessionId: 424242, role: 0, content: Buffer.from('x'), now: 1 }),
      /FOREIGN KEY constraint failed/i,
    );
    assert.equal(scalar(db, 'SELECT count(*) FROM chat_messages'), 0);
    assert.deepEqual(db.raw.prepare('PRAGMA foreign_key_check').all(), []);
  });
});

/* ------------------------------------------------------------------ */
/* 容量淘汰的边界（第 10 项）                                            */
/* ------------------------------------------------------------------ */

test('10. evictIfOverSize 只削 layer_contents，symbols / files 保留（同一符号的 API 路径）', () => {
  withDb((db) => {
    const repoId = insertRepo(db);
    const fileId = makeFile(db, repoId);
    const uid = fake16(0x91);
    makeSymbol(db, fileId, uid);

    // 4 行 × 1000 字节 = 4000；上限 1000 字节 → 削到剩 1 行。
    for (let i = 0; i < 4; i += 1) {
      makeLayer(db, {
        contentKey: fake16(0xa0 + i),
        symbolUid: uid,
        layer: i % 3,
        byteLen: 1000,
        now: 100 + i,
      });
    }

    const result = evictIfOverSize(db, 1000 / (1024 * 1024));
    assert.equal(result.before, 4000);
    assert.equal(result.after, 1000);
    assert.equal(result.deleted, 3);

    assert.equal(scalar(db, 'SELECT count(*) FROM layer_contents'), 1);
    assert.equal(scalar(db, 'SELECT count(*) FROM symbols'), 1, 'symbols 是查询前提，淘汰不得删');
    assert.equal(scalar(db, 'SELECT count(*) FROM files'), 1);
    assert.ok(getSymbolByUid(db, uid), '符号行必须还能查回来');

    const left = listContentKeysBySymbol(db, uid);
    assert.equal(left.length, 1);
    assert.deepEqual(Buffer.from(left[0]?.contentKey ?? new Uint8Array()), Buffer.from(fake16(0xa3)), '按 used_at 最旧优先淘汰');
  });
});
