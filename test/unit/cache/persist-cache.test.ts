/**
 * `src/vscode/persist-cache.ts` 的单元测试。
 *
 * ## 这些用例钉的是什么
 *
 * 用户的核心诉求是「重启 VS Code 之后，上一次的解释还能命中、不再打网关」。所以关键
 * 用例都围绕「**关库 → 重新打开同一个库文件**」这条真实路径：
 *
 * 1. 同一进程内 put 之后，用**新实例**打开同一个 `.db` 文件能 get 回来——模拟重启。
 * 2. 持久命中时，被包装的 `original`（网关请求所在地）**一次都不被调用**，用计数器
 *    证明命中真的省掉了一次网关往返。把 `wrapExplainWithPersist` 里「先查持久缓存、
 *    命中即 return」删掉，第 4 条会立刻变红（计数从 1 变 2）。
 * 3. 库打不开 / 符号登记不上时只能降级成「本次没有缓存」，绝不抛错——把
 *    `openPersistCache` 的 `failed` 守卫、`createPersistLookup` 的 `db === null`
 *    分支、或 registrar 的 try/catch 去掉，对应用例会红。
 *
 * ## 为什么不测 `createHoverProfileOf`
 *
 * 它依赖真实 tree-sitter 句柄，属于解析集成范畴。`wrapExplainWithPersist` 通过注入
 * `profileOf` 解耦，本测试用固定画像替身，只验证「查/写/跳过网关」的接线语义。
 *
 * ## 建库方式
 *
 * 真实临时库文件 + `openDatabase` / `migrate`（不用 `:memory:`，`openDatabase` 会回读
 * 断言 `journal_mode=wal`）。符号登记需要文件真实存在于工作区磁盘（`ensureSymbolRows`
 * 会 `statSync`），所以工作区根也用临时目录，并在其中写一个真实 `.cpp` 文件。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { migrate, openDatabase } from '../../../src/core/cache/sqlite.ts';
import type { DbHandle } from '../../../src/core/cache/sqlite.ts';
import { createMemoryLru } from '../../../src/core/cache/memory.ts';
import {
  contentViewModel, layerFromMemory, memoryKeyOf,
} from '../../../src/core/hover-state.ts';
import type { HoverCached } from '../../../src/core/hover-state.ts';
import type { Logger } from '../../../src/core/log.ts';
import { PROJECT_CTX_VERSION } from '../../../src/core/prompt/version.ts';
import { renderHoverModel, termFootnotes } from '../../../src/core/render.ts';
import type { SymbolRef } from '../../../src/core/types.ts';
import {
  createPersistLookup, openPersistCache, wrapExplainWithPersist,
} from '../../../src/vscode/persist-cache.ts';
import type {
  HoverContentProfile, HoverProfileOf, PersistLookup,
} from '../../../src/vscode/persist-cache.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                 */
/* ------------------------------------------------------------------ */

/** 固定工作区里的相对路径与源码；符号登记要求文件真实存在。 */
const REL_PATH = 'src/foo.cpp';
const SOURCE = ['namespace Foo {', 'void Bar() { return; }', '} // namespace Foo'].join('\n');

/** 一条可复用的符号画像：`Foo::Bar`，函数，第 2 行定义。 */
const PROFILE: HoverContentProfile = {
  relPath: REL_PATH,
  name: 'Bar',
  qualName: 'Foo::Bar',
  signature: 'void Bar()',
  body: 'void Bar() { return; }',
  lang: 'cpp',
  kind: 'function',
  line: 2,
  glossaryVersion: 1,
  projectCtxVersion: PROJECT_CTX_VERSION,
};

/** 光标处的 SymbolRef（替身画像不用它，但 explain 契约要求齐全）。 */
const REF: SymbolRef = {
  relPath: REL_PATH,
  languageId: 'cpp',
  line: 2,
  character: 5,
  word: 'Bar',
  documentVersion: 1,
};

/** 静默 logger：只收集 warn 事件名，避免测试噪声，也便于断言「只 warn 一次」。 */
function captureLogger(): {
  logger: Logger;
  warns: string[];
  /** 每次 warn 的完整字段，供「按原因断言」（例如 terms_dropped 的 reason）。 */
  records: { event: string; fields: Record<string, unknown> }[];
} {
  const warns: string[] = [];
  const records: { event: string; fields: Record<string, unknown> }[] = [];
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (event, fields) => {
      warns.push(event);
      records.push({ event, fields: fields ?? {} });
    },
    error: () => {},
  };
  return { logger, warns, records };
}

interface WorkspaceCtx {
  root: string;
  dbFile: string;
  openDb: () => DbHandle;
}

/** 在临时目录里建好工作区（含真实 `.cpp` 文件）并回调；无论成功失败都删目录。 */
async function makeWorkspace<T>(fn: (ctx: WorkspaceCtx) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'hover-ai-persist-cache-'));
  try {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, ...REL_PATH.split('/')), SOURCE, 'utf8');
    const dbFile = join(root, 'cache.db');
    const openDb = (): DbHandle => {
      const db = openDatabase({ file: dbFile });
      migrate(db);
      return db;
    };
    return await fn({ root, dbFile, openDb });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** 一个只自增的 explain 替身，用来数「网关请求」次数。 */
function makeGateway(): {
  original: (ref: SymbolRef, layer: 'L0' | 'L1') => Promise<HoverCached>;
  calls: () => number;
} {
  let calls = 0;
  const original = async (_ref: SymbolRef, layer: 'L0' | 'L1'): Promise<HoverCached> => {
    calls += 1;
    return layer === 'L0'
      ? { l0: '首次生成', l1: null }
      : { l0: null, l1: { what: 'w', why: 'y' } };
  };
  return { original, calls: () => calls };
}

/**
 * 直接往 `layer_contents` 塞一批行（每个 key 一个独立符号，`layer=0`）。
 *
 * 为什么绕过 `createPersistLookup.put`：容量 / TTL 用例需要**精确控制**每一行的
 * `byte_len` 与 `used_at`，而 `put` 的 `used_at` 只能是「现在」、`byte_len` 由
 * JSON 长度决定，造不出「40 天前写入的 1KB 行」这种夹具。
 */
function seedRows(
  db: DbHandle,
  rows: { contentKey: number; byteLen: number; usedAt: number }[],
): void {
  const repoRoot = '/seed';
  db.raw
    .prepare('INSERT INTO repo(root_path, last_seen_at) VALUES (?, ?)')
    .run(repoRoot, 1);
  const repoId = Number(
    (db.raw.prepare('SELECT id FROM repo WHERE root_path = ?').get(repoRoot) as { id: number }).id,
  );
  db.raw
    .prepare(
      'INSERT INTO files(repo_id, path, rel_path, lang, size, mtime_ms, content_hash) VALUES (?,?,?,?,?,?,?)',
    )
    .run(repoId, '/seed/a.cpp', 'seed/a.cpp', 'cpp', 1, 1, Buffer.alloc(32, 0xaa));

  const insSymbol = db.raw.prepare(
    'INSERT INTO symbols(file_id, uid, gkey, name, qual_name, ordinal, lang, kind, signature, start_line, end_line, is_definition, body_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  const insLayer = db.raw.prepare(
    'INSERT INTO layer_contents(content_key, symbol_uid, layer, content, byte_len, prompt_version, key_version, created_at, used_at) VALUES (?,?,?,?,?,?,?,?,?)',
  );
  const fileId = Number(
    (db.raw.prepare('SELECT id FROM files WHERE rel_path = ?').get('seed/a.cpp') as { id: number }).id,
  );
  db.raw.exec('BEGIN IMMEDIATE');
  for (const row of rows) {
    const uid = Buffer.alloc(16);
    uid.writeUInt32BE(row.contentKey, 12);
    const key = Buffer.alloc(16);
    key.writeUInt32BE(row.contentKey, 12);
    insSymbol.run(fileId, uid, Buffer.alloc(16, 0xbb), `s${row.contentKey}`, null, 0, 'cpp', 0, null, 1, 1, 1, null);
    insLayer.run(key, uid, 0, Buffer.from('x'), row.byteLen, 2, 2, row.usedAt, row.usedAt);
  }
  db.raw.exec('COMMIT');
}

/** `SUM(byte_len)`：容量口径（与 `evictIfOverSize` 的 before/after 同口径）。 */
function totalBytes(db: DbHandle): number {
  const row = db.raw
    .prepare('SELECT COALESCE(SUM(byte_len), 0) AS t FROM layer_contents')
    .get() as { t: number };
  return Number(row.t);
}

/** `layer_contents` 的行数。 */
function rowCount(db: DbHandle): number {
  const row = db.raw.prepare('SELECT count(*) AS c FROM layer_contents').get() as { c: number };
  return Number(row.c);
}

/* ------------------------------------------------------------------ */
/* 用例                                                                 */
/* ------------------------------------------------------------------ */

test('1. put → dispose → 新实例 get 读回同样 payload（真·重启往返）', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();

    // 第一次运行：写入 L0。
    const first = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    assert.equal(first.put(PROFILE, 0, { text: '把冻结表面的缓冲区领走' }), true);
    first.dispose();

    // 第二次运行（模拟重启）：新实例打开同一个库文件。
    const second = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    const hit = second.get(PROFILE, 0);
    assert.deepEqual(hit, { layer: 0, payload: { text: '把冻结表面的缓冲区领走' } });
    second.dispose();
  });
});

test('2. 无库文件（file=null）时 openPersistCache 返回安全 no-op，且只 warn 一次', () => {
  const { logger, warns } = captureLogger();
  const pages = openPersistCache({ file: null, workspaceRoot: null, logger });

  assert.equal(pages.enabled(), false, '无库文件时 enabled 必须为 false');
  assert.doesNotThrow(() => {
    assert.equal(pages.get(PROFILE, 0), null);
    assert.equal(pages.put(PROFILE, 0, { text: 'x' }), false);
    pages.dispose();
  });
  // 第一次失败后只 warn 一次；后续 enabled/get/put 不得刷屏。
  assert.equal(warns.length, 1, 'open_failed 只应记一次，不能每次悬停都 warn');
});

test('2b. 库路径不可写（父路径是普通文件）时同样降级为 no-op，不抛错', async () => {
  await makeWorkspace(async ({ root }) => {
    const { logger } = captureLogger();
    // 把「父目录」占成一个普通文件：mkdirSync 会失败 → 降级。
    const blocker = join(root, 'not-a-dir');
    writeFileSync(blocker, 'x', 'utf8');
    const pages = openPersistCache({
      file: join(blocker, 'cache.db'), workspaceRoot: root, logger,
    });
    assert.equal(pages.enabled(), false);
    assert.doesNotThrow(() => {
      assert.equal(pages.get(PROFILE, 0), null);
      assert.equal(pages.put(PROFILE, 0, { text: 'x' }), false);
    });
  });
});

test('3. 符号登记不上（工作区根为 null）时 put 返回 false，不抛错', async () => {
  await makeWorkspace(async ({ openDb }) => {
    const { logger } = captureLogger();
    // workspaceRoot=null：ensureSymbolRows 的 registrar 立即返回 null → content-store
    // 静默跳过，put 变 false。
    const pages = createPersistLookup({ db: openDb(), workspaceRoot: null, logger });
    assert.doesNotThrow(() => {
      assert.equal(pages.put(PROFILE, 0, { text: 'x' }), false);
    });
    pages.dispose();
  });
});

test('4. 首次解释写库 → 重启 → 第二次命中，网关计数停在 1（核心验收）', async () => {
  // 「网关」抽象成 original 被调用次数：第一次未命中要调 original 一次并写库；
  // 重启后第二次必须完全命中、original 计数不再增加。
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const profileOf: HoverProfileOf = async () => ({ profile: PROFILE, pre: null });
    const gateway = makeGateway();

    // 第一次运行：包装 + 调用 L0 → 未命中，调 original 一次并写库。
    const firstPages = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    const firstExplain = wrapExplainWithPersist({
      original: gateway.original, pages: firstPages, profileOf, logger,
    });
    const firstResult = await firstExplain(REF, 'L0', new AbortController().signal);
    assert.equal(gateway.calls(), 1, '首次未命中必须发一次网关请求');
    assert.deepEqual(firstResult, { l0: '首次生成', l1: null });
    firstPages.dispose();

    // 重启：新实例打开同一个库文件。
    const secondPages = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    const secondExplain = wrapExplainWithPersist({
      original: gateway.original, pages: secondPages, profileOf, logger,
    });
    const secondResult = await secondExplain(REF, 'L0', new AbortController().signal);

    assert.equal(gateway.calls(), 1, '持久命中后不得再发网关请求（计数必须停在 1）');
    assert.equal(secondResult.l0, '首次生成', '命中必须返回同样的正文');
    secondPages.dispose();
  });
});

test('5. 持久缓存不可用时 wrapExplainWithPersist 完全直通 original', async () => {
  const { logger } = captureLogger();
  let gatewayCalls = 0;
  const disabled: PersistLookup = {
    enabled: () => false,
    // 不可用时不得触碰 get/put/画像：抛错即测试变红。
    get: () => { throw new Error('不可用时不应被调用 get'); },
    put: () => { throw new Error('不可用时不应被调用 put'); },
    dispose: () => {},
  };
  const profileOf: HoverProfileOf = async () => {
    throw new Error('不可用时不应构建画像');
  };
  const explain = wrapExplainWithPersist({
    original: async () => {
      gatewayCalls += 1;
      return { l0: '直通', l1: null };
    },
    pages: disabled,
    profileOf,
    logger,
  });

  const result = await explain(REF, 'L0', new AbortController().signal);
  assert.deepEqual(result, { l0: '直通', l1: null });
  assert.equal(gatewayCalls, 1);
});

/* ------------------------------------------------------------------ */
/* 容量上限与 TTL（hoverAi.cacheMaxMb / hoverAi.cacheTldDays）           */
/* ------------------------------------------------------------------ */

/**
 * 这几个用例钉的是「设置项真的接上了」：
 *
 * 1. 开库（第一次 `createPersistLookup`）就维护一轮 —— 覆盖「上次运行留下的超量」；
 * 2. 维护是「先 TTL、再 LRU」—— 只过期的不删没过期的，不被 LRU 数据污染；
 * 3. `cacheMaxMb <= 0` 不淘汰（与 `evictIfOverSize` 既有语义一致）；
 * 4. 维护抛错不影响 `put` 返回值、不让后续 `get` 失败（失败语义「一次失败不降级」）。
 *
 * 把 `createPersistLookup` 里的 `maintain('open')` / `put` 尾部的那段维护删掉，
 * 第 1、2 条会变红（库里的旧行没人清理）。
 */

/** 固定时间源：2026-11-29T00:00:00Z 附近的整毫秒。 */
const NOW_MS = 1_796_000_000_000;
const DAY_MS = 86_400_000;

test('M1. 开库时库里已超限：第一次 put 后总量降回上限内（LRU 淘汰最旧的）', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const db = openDb();
    // 20 行 × 1MB = 20MB，均已「近期使用过」（不触发 TTL），上限 5MB。
    // used_at 递增：contentKey 1 最旧。留 0.5MB 余量：紧接着的 put 还要写一条，
    // 而维护是「每 64 次写」一次，那条新写入不会被立刻清掉 —— 上限要容得下它。
    const rows = Array.from({ length: 20 }, (_, i) => ({
      contentKey: i + 1,
      byteLen: 1024 * 1024,
      usedAt: NOW_MS - (20 - i) * 60_000,
    }));
    seedRows(db, rows);
    assert.equal(totalBytes(db), 20 * 1024 * 1024);

    const pages = createPersistLookup({
      db,
      workspaceRoot: root,
      logger,
      now: () => NOW_MS,
      capacity: { maxMb: () => 4.5, ttlDays: () => 30 },
    });
    // 构造时就应已维护（不等任何 put）：这是「覆盖上次运行遗留」的关键路径。
    assert.ok(totalBytes(db) <= 4.5 * 1024 * 1024, '构造后总量必须已回到 4.5MB 以内');

    // 第一次 put 仍然成功，且总量不因这次写入而突破上限。
    assert.equal(pages.put(PROFILE, 0, { text: '新写入' }), true);
    assert.ok(totalBytes(db) <= 4.5 * 1024 * 1024, 'put 之后总量必须仍在上限内');
    pages.dispose();
  });
});

test('M2. TTL：超过保留天数的行被删，没超的保留（先过期再淘汰，互不干扰）', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const db = openDb();
    // 5 行：前 2 行是 40 / 39 天前（过期），后 3 行是 1 / 2 天前与「现在」（新鲜）。
    // 期望残留按 used_at 升序即 [4, 3, 5]（2 天前、1 天前、现在）。
    seedRows(db, [
      { contentKey: 1, byteLen: 1000, usedAt: NOW_MS - 40 * DAY_MS },
      { contentKey: 2, byteLen: 1000, usedAt: NOW_MS - 39 * DAY_MS },
      { contentKey: 3, byteLen: 1000, usedAt: NOW_MS - 1 * DAY_MS },
      { contentKey: 4, byteLen: 1000, usedAt: NOW_MS - 2 * DAY_MS },
      { contentKey: 5, byteLen: 1000, usedAt: NOW_MS },
    ]);
    assert.equal(rowCount(db), 5);

    const pages = createPersistLookup({
      db,
      workspaceRoot: root,
      logger,
      now: () => NOW_MS,
      // 上限足够大：本用例只验证 TTL，不让 LRU 参与。
      capacity: { maxMb: () => 1024, ttlDays: () => 30 },
    });

    assert.equal(rowCount(db), 3, '只应删掉 40/39 天前的两行');
    // 残留的正是 3 个最新 key；用主键确认，而不是只数行数。
    const remaining = (
      db.raw.prepare('SELECT content_key FROM layer_contents ORDER BY used_at').all() as {
        content_key: Uint8Array;
      }[]
    ).map((r) => Buffer.from(r.content_key).readUInt32BE(12));
    assert.deepEqual(remaining, [4, 3, 5]);
    pages.dispose();
  });
});

test('M3. cacheMaxMb <= 0：不淘汰（与 evictIfOverSize 的既有语义一致）', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const db = openDb();
    // 超出任何正上限的体量，且都新鲜（TTL 不删）。
    seedRows(db, [
      { contentKey: 1, byteLen: 1024 * 1024, usedAt: NOW_MS - 1000 },
      { contentKey: 2, byteLen: 1024 * 1024, usedAt: NOW_MS - 2000 },
    ]);
    const pages = createPersistLookup({
      db,
      workspaceRoot: root,
      logger,
      now: () => NOW_MS,
      // 上限 0 = 关闭淘汰；TTL 也关（0 = 不清理），两个「关闭」互相印证。
      capacity: { maxMb: () => 0, ttlDays: () => 0 },
    });

    assert.equal(rowCount(db), 2, 'maxMb<=0 时不得删任何行');
    assert.equal(pages.put(PROFILE, 0, { text: '仍然可写' }), true);
    assert.equal(rowCount(db), 3, '写入照常，淘汰不发生');
    pages.dispose();
  });
});

test('M3b. 单轮维护有行数上限：超量很多时分批收敛，不会一次删掉全部', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const db = openDb();
    // 12000 行 × 1KB = 约 11.7MB。上限 1MB 且全部新鲜（TTL 不参与）。
    // 单轮最多删 4096 行（MAINTENANCE_MAX_ROWS），所以一轮删不干净 —— 这正是设计：
    // 删除成本必须封顶，否则一次同步维护会卡住界面（实测 50k 行 90ms、300k 行 711ms）。
    const rows = Array.from({ length: 12000 }, (_, i) => ({
      contentKey: i + 1,
      byteLen: 1024,
      usedAt: NOW_MS - (12000 - i) * 1000,
    }));
    seedRows(db, rows);

    const pages = createPersistLookup({
      db,
      workspaceRoot: root,
      logger,
      now: () => NOW_MS,
      capacity: { maxMb: () => 1, ttlDays: () => 30 },
    });

    const afterFirst = rowCount(db);
    assert.equal(afterFirst, 12000 - 4096, '第一轮只删 4096 行（最大的那批最旧行）');
    assert.ok(totalBytes(db) > 1024 * 1024, '一轮删不到上限内是预期行为');

    // 继续 put 足够多次触发后续轮次，最终应回到上限内。
    for (let i = 0; i < 64 * 4; i += 1) {
      pages.put(PROFILE, (i % 2) as 0 | 1, i % 2 === 0 ? { text: `t${i}` } : { what: 'w', why: 'y' });
    }
    assert.ok(totalBytes(db) <= 1024 * 1024, '多轮维护后必须收敛到上限内');
    pages.dispose();
  });
});

test('M4. 维护抛错：put 返回值不受影响，后续 get 正常（失败不被静默放大）', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger, warns } = captureLogger();
    const db = openDb();
    const pages = createPersistLookup({
      db,
      workspaceRoot: root,
      logger,
      now: () => NOW_MS,
      // 读配置的 getter 本身抛错：这是调用方（宿主）一侧最现实的失败形态，
      // 也是 `runMaintenance` 之外最后一个未被 SQLite 吞掉的点。
      capacity: {
        maxMb: () => {
          throw new Error('设置读取失败（测试注入）');
        },
        ttlDays: () => 30,
      },
    });

    // 构造阶段的维护失败已经发生，只 warn 一次，库仍然可用。
    assert.ok(warns.includes('persist.cache.maintenance_failed'), '维护失败必须留下 warn');
    assert.equal(pages.enabled(), true, '维护失败不得把整库降级为不可用');

    assert.doesNotThrow(() => {
      assert.equal(pages.put(PROFILE, 0, { text: '写入仍成功' }), true);
      assert.equal(pages.put(PROFILE, 1, { what: 'w', why: 'y' }), true);
    });
    assert.deepEqual(pages.get(PROFILE, 0), { layer: 0, payload: { text: '写入仍成功' } });
    assert.deepEqual(pages.get(PROFILE, 1), { layer: 1, payload: { what: 'w', why: 'y' } });

    // 维护失败后计数必须重新排满一个周期（而不是停在 0）：否则之后每次 put 都会
    // 重试并再 warn 一次，把日志刷爆。写 2×64+1 次后只应多出一条周期维护的失败。
    const before = warns.filter((w) => w === 'persist.cache.maintenance_failed').length;
    for (let i = 0; i < 129; i += 1) {
      pages.put(PROFILE, 0, { text: `批 ${i}` });
    }
    const after = warns.filter((w) => w === 'persist.cache.maintenance_failed').length;
    assert.ok(after - before <= 3, `129 次 put 最多触发 3 轮维护，实际 warn ${after - before} 次`);
    pages.dispose();
  });
});


/* ------------------------------------------------------------------ */
/* 术语脚注（terms）随持久缓存往返                                       */
/* ------------------------------------------------------------------ */

/**
 * 这一组钉的缺陷：`payloadOf` 只写正文（L0 的 `text`、L1 的 `what`/`why`），
 * `hitToHoverCached` 也只从画像补 `kindLabel`/`kind`/`signature`——于是同一份内容，
 * 首次会话（内存路径）有「── 术语 ──」，重启后持久命中就只剩正文，且**完全静默**。
 *
 * 覆盖四种写入/读取形态与三种容错，最后一条是本次验收核心：
 * **同一份术语，内存命中与持久命中渲染出的脚注逐字相同**。
 */

/** 两条短术语：拼出来都低于 26 字的单条上限（`render.ts` 的 `CHARS_PER_LINE`）。 */
const TERM_CLOSURE = { term: '闭包', oneLine: '函数记住定义时的变量', analogy: '' };
const TERM_CALLBACK = { term: '回调', oneLine: '稍后执行的函数', analogy: '' };

/**
 * 带术语的网关替身：成功的那一层带上 `terms`，并补齐符号级事实（`kind` /
 * `kindLabel` / `signature`）——与生产里 `adapters.ts` 的 `toHoverCached` 同形，
 * 这样「首次会话」的返回才与「持久命中的返回」按同一把尺子比较。
 */
function makeTermGateway(terms: HoverCached['terms'], layerTerms?: HoverCached['terms']): {
  original: (ref: SymbolRef, layer: 'L0' | 'L1') => Promise<HoverCached>;
  calls: () => number;
} {
  let calls = 0;
  const facts = {
    kindLabel: '函数',
    kind: 'function' as const,
    signature: PROFILE.signature,
  };
  const original = async (_ref: SymbolRef, layer: 'L0' | 'L1'): Promise<HoverCached> => {
    calls += 1;
    const layerSpecific = layer === 'L0' ? terms : (layerTerms ?? terms);
    const termFacts = layerSpecific === undefined || layerSpecific.length === 0
      ? {}
      : { terms: layerSpecific };
    return layer === 'L0'
      ? { l0: '正文', l1: null, ...facts, ...termFacts }
      : { l0: null, l1: { what: '做什么', why: '为什么' }, ...facts, ...termFacts };
  };
  return { original, calls: () => calls };
}

/** 一次「真实持久命中」的完整会话：只拿持久层，不碰内存镜像。 */
async function persistOnly(
  root: string,
  openDb: () => DbHandle,
  logger: Logger,
  gateway: ReturnType<typeof makeTermGateway>,
  layer: 'L0' | 'L1',
): Promise<HoverCached> {
  const profileOf: HoverProfileOf = async () => ({ profile: PROFILE, pre: null });
  const pages = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
  try {
    const explain = wrapExplainWithPersist({ original: gateway.original, pages, profileOf, logger });
    return await explain(REF, layer, new AbortController().signal);
  } finally {
    pages.dispose();
  }
}

/** 取渲染结果里的术语脚注行（`$(info) 术语：…`），供两端逐字比较。 */
function renderedFootnotes(cached: HoverCached): string[] {
  const vm = contentViewModel(REF, cached, cached.kindLabel ?? null);
  return renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 })
    .filter((block) => block.startsWith('$(info) '));
}

test('T1. L0 的 terms 写入 → 重启 → 持久命中读回同一份（逐字段）', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const gateway = makeTermGateway([TERM_CLOSURE]);

    // 第一次会话：未命中 → 调网关 → 写库（terms 与正文一起落盘）。
    const first = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.deepEqual(first.terms, [TERM_CLOSURE], '首次生成必须带术语');
    assert.equal(gateway.calls(), 1);

    // 重启：同一库文件、新实例。
    const second = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.equal(gateway.calls(), 1, '持久命中不得再打网关');
    assert.equal(second.l0, '正文');
    assert.deepEqual(second.terms, [TERM_CLOSURE], 'terms 必须随持久缓存往返，逐字段相同');
    // 符号级事实仍从画像补回（回归守卫：不要把这条路径改坏）。
    assert.equal(second.kindLabel, '函数');
    assert.equal(second.kind, 'function');
    assert.equal(second.signature, PROFILE.signature);
  });
});

test('T2. L1 的 terms 同样往返（what/why 两键之上追加 terms 键）', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const gateway = makeTermGateway([], [TERM_CLOSURE, TERM_CALLBACK]);

    const first = await persistOnly(root, openDb, logger, gateway, 'L1');
    assert.deepEqual(first.terms, [TERM_CLOSURE, TERM_CALLBACK]);

    const second = await persistOnly(root, openDb, logger, gateway, 'L1');
    assert.equal(gateway.calls(), 1, '持久命中不得再打网关');
    assert.deepEqual(second.l1, { what: '做什么', why: '为什么' });
    assert.deepEqual(second.terms, [TERM_CLOSURE, TERM_CALLBACK]);
  });
});

test('T3. 旧版本写的数据（payload 无 terms 键）：正文照常命中，视为无术语、不 warn', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger, warns } = captureLogger();
    // 模拟改版前的行：只有正文。
    const seed = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    assert.equal(seed.put(PROFILE, 0, { text: '旧正文' }), true);
    seed.dispose();

    const gateway = makeTermGateway([TERM_CLOSURE]);
    const hit = await persistOnly(root, openDb, logger, gateway, 'L0');

    assert.equal(gateway.calls(), 0, '缺 terms 键不得让整条缓存变成未命中');
    assert.equal(hit.l0, '旧正文', '正文仍是旧的、完好的那份');
    assert.equal('terms' in hit, false, '无术语时不得凭空造一个 terms 键');
    assert.ok(!warns.includes('persist.cache.terms_dropped'), '旧数据不是坏数据，不该 warn');
  });
});

test('T4. terms 不是合法 JSON：正文照常命中，术语丢弃并 warn 一次（reason=invalid_json）', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger, records } = captureLogger();
    const seed = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    assert.equal(seed.put(PROFILE, 0, { text: '正文', terms: 'not-json{' }), true);
    seed.dispose();

    const gateway = makeTermGateway([TERM_CLOSURE]);
    const hit = await persistOnly(root, openDb, logger, gateway, 'L0');

    assert.equal(gateway.calls(), 0, '坏术语不能让正文重算');
    assert.equal(hit.l0, '正文');
    assert.equal(hit.terms, undefined, '解析失败时视为无术语');
    const drops = records.filter((r) => r.event === 'persist.cache.terms_dropped');
    assert.equal(drops.length, 1, '每次命中只 warn 一次');
    assert.equal(drops[0]?.fields['reason'], 'invalid_json');
    assert.equal(drops[0]?.fields['layer'], 'L0');
  });
});

test('T5. terms 是合法 JSON 但不是数组：正文照常命中，warn reason=not_array', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger, records } = captureLogger();
    const seed = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    assert.equal(seed.put(PROFILE, 1, { what: 'w', why: 'y', terms: '{"term":"闭包"}' }), true);
    seed.dispose();

    const gateway = makeTermGateway([]);
    const hit = await persistOnly(root, openDb, logger, gateway, 'L1');

    assert.equal(gateway.calls(), 0);
    assert.deepEqual(hit.l1, { what: 'w', why: 'y' });
    assert.equal(hit.terms, undefined);
    const drops = records.filter((r) => r.event === 'persist.cache.terms_dropped');
    assert.equal(drops.length, 1);
    assert.equal(drops[0]?.fields['reason'], 'not_array');
    assert.equal(drops[0]?.fields['layer'], 'L1');
  });
});

test('T6. 元素形状不对（缺字段 / 非对象）：整组丢弃，正文照常命中，warn reason=bad_element', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger, records } = captureLogger();
    const seed = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    // 第一条合法、第二条缺 `analogy`：整组丢弃（不做「半组」）。
    const terms = JSON.stringify([TERM_CLOSURE, { term: '回调', oneLine: '稍后执行的函数' }]);
    assert.equal(seed.put(PROFILE, 0, { text: '正文', terms }), true);
    seed.dispose();

    const gateway = makeTermGateway([TERM_CLOSURE]);
    const hit = await persistOnly(root, openDb, logger, gateway, 'L0');

    assert.equal(gateway.calls(), 0, '坏元素不能让正文重算');
    assert.equal(hit.l0, '正文');
    assert.equal(hit.terms, undefined, '半组合法一条、半组非法 → 整组丢弃，不给不稳定的脚注');
    const drops = records.filter((r) => r.event === 'persist.cache.terms_dropped');
    assert.equal(drops.length, 1);
    assert.equal(drops[0]?.fields['reason'], 'bad_element');
  });
});

test('T7. 空数组与「没有 terms」等价：写入侧不落 "[]"，读取侧读回也不当有值', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger, warns } = captureLogger();
    // 写入侧：terms: [] 不得落成 "[]"。
    const gateway = makeTermGateway([]);
    const first = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.equal('terms' in first, false);

    const pages = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    const stored = pages.get(PROFILE, 0);
    assert.deepEqual(stored, { layer: 0, payload: { text: '正文' } }, '空术语不得写成 "[]"');
    pages.dispose();

    // 读取侧：即使库里真有 "[]"（别的版本写的），也等价于无术语、不 warn。
    const seed = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    assert.equal(seed.put(PROFILE, 1, { what: 'w', why: 'y', terms: '[]' }), true);
    seed.dispose();

    const hit = await persistOnly(root, openDb, logger, makeTermGateway([]), 'L1');
    assert.equal(hit.terms, undefined);
    assert.ok(!warns.includes('persist.cache.terms_dropped'), '空数组不是坏数据');
  });
});

test('T8. 带 terms 落库时，正文三键逐字节不变（首尾空白 / 换行都不许被整理）', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    // 刻意带首尾空格、连续换行与制表符：任何 trim / 格式化都会让这条用例红。
    const rawL0 = '  首行  \n\n\t第二行  ';
    const rawWhat = ' 做什么 \n';
    const rawWhy = '\n 为什么  ';
    let calls = 0;
    const original = async (_ref: SymbolRef, layer: 'L0' | 'L1'): Promise<HoverCached> => {
      calls += 1;
      const facts = { kindLabel: '函数', kind: 'function' as const, signature: PROFILE.signature, terms: [TERM_CLOSURE] };
      return layer === 'L0'
        ? { l0: rawL0, l1: null, ...facts }
        : { l0: null, l1: { what: rawWhat, why: rawWhy }, ...facts };
    };
    const profileOf: HoverProfileOf = async () => ({ profile: PROFILE, pre: null });

    const first = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    const explain = wrapExplainWithPersist({ original, pages: first, profileOf, logger });
    await explain(REF, 'L0', new AbortController().signal);
    await explain(REF, 'L1', new AbortController().signal);

    const l0Row = first.get(PROFILE, 0);
    const l1Row = first.get(PROFILE, 1);
    assert.equal(l0Row?.payload['text'], rawL0, 'L0 正文必须逐字节不变（含空白）');
    assert.equal(l1Row?.payload['what'], rawWhat, 'L1 what 必须逐字节不变');
    assert.equal(l1Row?.payload['why'], rawWhy, 'L1 why 必须逐字节不变');
    assert.equal(typeof l0Row?.payload['terms'], 'string', 'terms 作为独立的字符串键追加');
    first.dispose();
    assert.equal(calls, 2);
  });
});

test('T9. 验收核心：内存命中 vs 持久命中，渲染出的术语脚注逐字相同', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    // 两条术语 → 渲染成两行 `$(info) 术语：解释`，正好覆盖「最多 2 条」的完整形态。
    const TERMS = [TERM_CLOSURE, TERM_CALLBACK];
    const gateway = makeTermGateway(TERMS);
    const profileOf: HoverProfileOf = async () => ({ profile: PROFILE, pre: null });

    // ── 会话 1：未命中 → 网关返回带术语的结果 → 原样进内存镜像（模拟
    //    `resolveContentHover` 的 `memory.set(key, content)`）──
    const memory = createMemoryLru<HoverCached>({ capacity: 10 });
    const firstPages = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    const firstExplain = wrapExplainWithPersist({
      original: gateway.original, pages: firstPages, profileOf, logger,
    });
    const firstResult = await firstExplain(REF, 'L0', new AbortController().signal);
    memory.set(memoryKeyOf(REF), firstResult);
    firstPages.dispose();

    // 「内存命中」= 从镜像经生产出口取这一层（`layerFromMemory`）。
    const memoryHit = layerFromMemory(memory, memoryKeyOf(REF), 'L0');
    assert.ok(memoryHit !== null);

    // ── 会话 2：重启，空内存、只读持久库（走真持久命中路径）──
    const secondPages = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    const secondExplain = wrapExplainWithPersist({
      original: gateway.original, pages: secondPages, profileOf, logger,
    });
    const persistHit = await secondExplain(REF, 'L0', new AbortController().signal);
    secondPages.dispose();
    assert.equal(gateway.calls(), 1, '会话 2 必须完全命中，不打网关');

    // ① 术语数组本身逐字段相同。
    assert.deepEqual(persistHit.terms, memoryHit.terms);
    // ② 渲染出的脚注行逐字相同（与渲染层 `termFootnotes` 的口径一致）。
    const memoryFootnotes = renderedFootnotes(memoryHit);
    const persistFootnotes = renderedFootnotes(persistHit);
    assert.deepEqual(memoryFootnotes, [`$(info) 闭包：函数记住定义时的变量`, `$(info) 回调：稍后执行的函数`]);
    assert.deepEqual(persistFootnotes, memoryFootnotes, '持久命中的脚注必须与内存命中逐字相同');
    // ③ 整张卡片也逐字相同（正文 + 脚注 + 链接）。
    const memoryVm = contentViewModel(REF, memoryHit, memoryHit.kindLabel ?? null);
    const persistVm = contentViewModel(REF, persistHit, persistHit.kindLabel ?? null);
    assert.deepEqual(
      renderHoverModel(persistVm, { maxLines: 0, maxWidthPx: 500 }),
      renderHoverModel(memoryVm, { maxLines: 0, maxWidthPx: 500 }),
    );
    // ④ 与渲染层口径交叉核对：脚注去前缀后应逐字等于 `termFootnotes(terms)`。
    assert.deepEqual(
      persistFootnotes.map((line) => line.slice('$(info) '.length)),
      termFootnotes(TERMS),
    );
  });
});

/* ------------------------------------------------------------------ */
/* 置信度（confidence）随持久缓存往返                                    */
/* ------------------------------------------------------------------ */

/**
 * 这一组钉的缺陷：`confidence` 是**抽取**的产物（ERROR 子树是否落在符号行范围内），
 * 它不在 `HoverContentProfile`（画像只算缓存键）。若 `payloadOf` / `hitToHoverCached`
 * 不带它，命中持久缓存的那一层就没有「⚠️ 符号位置可能识别有误」——同一符号「第一次悬停
 * 有警告、关掉重开就没了」。这里照搬 terms 的往返口径，但 confidence 只有 `low` 一档。
 */

/** 带 `confidence` 的网关替身：成功层带上符号级事实 + 指定的置信度。 */
function makeConfidenceGateway(confidence: HoverCached['confidence']): {
  original: (ref: SymbolRef, layer: 'L0' | 'L1') => Promise<HoverCached>;
  calls: () => number;
} {
  let calls = 0;
  const facts = {
    kindLabel: '函数',
    kind: 'function' as const,
    signature: PROFILE.signature,
    ...(confidence !== undefined ? { confidence } : {}),
  };
  const original = async (_ref: SymbolRef, layer: 'L0' | 'L1'): Promise<HoverCached> => {
    calls += 1;
    return layer === 'L0'
      ? { l0: '正文', l1: null, ...facts }
      : { l0: null, l1: { what: '做什么', why: '为什么' }, ...facts };
  };
  return { original, calls: () => calls };
}

test('T10. confidence="low" 写入 → 重启 → 持久命中读回仍是 low', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const gateway = makeConfidenceGateway('low');

    const first = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.equal(first.confidence, 'low', '首次生成应带 low');
    assert.equal(gateway.calls(), 1);

    const second = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.equal(gateway.calls(), 1, '持久命中不得再打网关');
    assert.equal(second.l0, '正文');
    assert.equal(second.confidence, 'low', 'confidence 必须随持久缓存往返');
  });
});

test('T11. confidence 缺省 → 落库的那格里没有该键，读回是 undefined', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const gateway = makeConfidenceGateway(undefined);

    const first = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.equal('confidence' in first, false, '缺省时不得凭空造 confidence 键');

    // 直接看库里那一行：既没有 confidence 格，也没写成等价的 "high"。
    const pages = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    const stored = pages.get(PROFILE, 0);
    assert.equal(stored?.payload['confidence'], undefined, '缺省不得落 confidence 格');
    assert.deepEqual(Object.keys(stored?.payload ?? {}).sort(), ['text'], '仅正文一格');
    pages.dispose();

    const second = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.equal(second.confidence, undefined, '无 confidence 格时读回 undefined');
    assert.equal(second.l0, '正文', '正文照常命中');
  });
});

test('T12. confidence 格是垃圾值（"maybe")：当作无置信度、正文照常命中、不抛错不 warn', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger, warns } = captureLogger();
    // 模拟别的版本 / 手改写出的坏值。
    const seed = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    assert.equal(seed.put(PROFILE, 0, { text: '正文', confidence: 'maybe' }), true);
    seed.dispose();

    const gateway = makeConfidenceGateway('low');
    const hit = await persistOnly(root, openDb, logger, gateway, 'L0');

    assert.equal(gateway.calls(), 0, '坏置信度不能让正文重算');
    assert.equal(hit.l0, '正文');
    assert.equal(hit.confidence, undefined, '非 "low" 的垃圾值一律视为无置信度');
    assert.ok(!warns.includes('persist.cache.terms_dropped'), '不应误报术语丢弃');
    // 不刷日志：confidence 只有一档有效值，坏值丢弃不损失正确性。
    assert.equal(warns.length, 0, '坏 confidence 不该产生任何 warn');
  });
});

/* ------------------------------------------------------------------ */
/* 真定义位置（definition）随持久缓存往返                                */
/* ------------------------------------------------------------------ */

/**
 * 这一组钉的缺陷：`definition` 由定义探测得出，而**持久命中根本不会走那次探测**
 * （`wrapExplainWithPersist` 命中即返回、不调 `original`）。不落库的话，同一符号
 * 「本次会话卡片上有可点的『定义』，重启编辑器后这一行消失」——用户会以为跳转时有时无。
 */

const DEFINITION = { path: 'src/rs_main_thread.cpp', line: 268, uri: 'file:///w/src/rs_main_thread.cpp' };

/** 带 `definition` 的网关替身：成功层带上符号级事实 + 指定的定义位置。 */
function makeDefinitionGateway(definition: HoverCached['definition']): {
  original: (ref: SymbolRef, layer: 'L0' | 'L1') => Promise<HoverCached>;
  calls: () => number;
} {
  let calls = 0;
  const facts = {
    kindLabel: '函数',
    kind: 'function' as const,
    signature: PROFILE.signature,
    ...(definition !== undefined && definition !== null ? { definition } : {}),
  };
  const original = async (_ref: SymbolRef, layer: 'L0' | 'L1'): Promise<HoverCached> => {
    calls += 1;
    return layer === 'L0'
      ? { l0: '正文', l1: null, ...facts }
      : { l0: null, l1: { what: '做什么', why: '为什么' }, ...facts };
  };
  return { original, calls: () => calls };
}

test('T13. definition 写入 → 重启 → 持久命中读回同一个位置', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const gateway = makeDefinitionGateway(DEFINITION);

    const first = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.deepEqual(first.definition, DEFINITION, '首次生成应带定义位置');
    assert.equal(gateway.calls(), 1);

    const second = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.equal(gateway.calls(), 1, '持久命中不得再打网关');
    assert.equal(second.l0, '正文');
    assert.deepEqual(second.definition, DEFINITION, 'definition 必须随持久缓存往返');
  });
});

test('T14. definition 缺省 → 不落 definition 格，读回是 undefined', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger } = captureLogger();
    const gateway = makeDefinitionGateway(null);

    const first = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.equal('definition' in first, false, '缺省时不得凭空造 definition 键');

    const pages = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    const stored = pages.get(PROFILE, 0);
    assert.equal(stored?.payload['definition'], undefined, '缺省不得落 definition 格');
    pages.dispose();

    const second = await persistOnly(root, openDb, logger, gateway, 'L0');
    assert.equal(second.definition, undefined, '无 definition 格时读回 undefined');
    assert.equal(second.l0, '正文', '正文照常命中');
  });
});

test('T15b. definition 格字段类型都对但值不可用（空 uri / 非 file: / 行号 < 1）→ 丢弃该格', async () => {
  const bad = [
    { path: 'a.cpp', line: 3, uri: '' }, // 空链接：点不动
    { path: 'a.cpp', line: 3, uri: 'https://example.com/evil' }, // 非 file:：会被当作外部链接打开
    { path: 'a.cpp', line: 0, uri: 'file:///w/a.cpp' }, // 行号 0：1-based，指向不了任何行
    { path: '', line: 3, uri: 'file:///w/a.cpp' }, // 空路径：标签只剩「:3」
  ];
  for (const value of bad) {
    // 每格各用一个干净工作区：同一个 key 会被后写的覆盖，逐格独立才能断言「每一格都被丢」。
    await makeWorkspace(async ({ root, openDb }) => {
      const { logger, warns } = captureLogger();
      const seed = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
      assert.equal(seed.put(PROFILE, 0, { text: '正文', definition: JSON.stringify(value) }), true);
      seed.dispose();

      const gateway = makeDefinitionGateway(DEFINITION);
      const hit = await persistOnly(root, openDb, logger, gateway, 'L0');
      assert.equal(hit.l0, '正文', '坏定义不能让正文失效');
      assert.equal(hit.definition, undefined, `不可用的 definition 必须丢弃：${JSON.stringify(value)}`);
      assert.equal(gateway.calls(), 0, '定义坏值不能让正文重算');
      assert.ok(
        warns.includes('persist.cache.definition_dropped'),
        `不可用的 definition 应记一条 warn，实际 ${JSON.stringify(warns)}`,
      );
    });
  }
});

test('T15. definition 格是坏值：当作无定义、正文照常命中、记一条 warn', async () => {
  await makeWorkspace(async ({ root, openDb }) => {
    const { logger, warns } = captureLogger();
    // 缺 `uri`：画不成链接，按「不知道定义在哪」处理，而不是渲染一条指错地方的链接。
    const seed = createPersistLookup({ db: openDb(), workspaceRoot: root, logger });
    assert.equal(seed.put(PROFILE, 0, { text: '正文', definition: '{"path":"a.cpp","line":3}' }), true);
    seed.dispose();

    const gateway = makeDefinitionGateway(DEFINITION);
    const hit = await persistOnly(root, openDb, logger, gateway, 'L0');

    assert.equal(gateway.calls(), 0, '坏定义不能让正文重算');
    assert.equal(hit.l0, '正文');
    assert.equal(hit.definition, undefined, '缺 uri 的定义一律视为无定义');
    assert.ok(
      warns.includes('persist.cache.definition_dropped'),
      '坏 definition 应记一条 warn（跳转链接丢失比置信度提示丢失更值得排查）',
    );
  });
});
