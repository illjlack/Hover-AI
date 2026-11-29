/**
 * 持久缓存库：打开 / 迁移 / 容量淘汰（M4）。
 *
 * 规格依据（唯一权威）：
 * - `docs/design/02-cache-and-data.md` §1.0（PRAGMA 与建库前置、只读连接的三条推论）、
 *   §3.5（容量上限与 LRU）、§8.1（`user_version` 迁移流程）、§8.2（打开别的库 / 坏库的判定）
 * - `docs/design/05-engineering.md` §M4：**持久缓存与符号库是同一个库文件**
 *
 * 本文件属于 `src/core/**`：不得 import `vscode`。
 *
 * ## `node:sqlite` 只能在本文件取（架构约束）
 *
 * `test/unit/architecture.test.ts` 断言 `node:sqlite` 只允许出现在本文件。取用方式是
 * `process.getBuiltinModule('node:sqlite')`，**不是** `require('node:sqlite')` 也**不是**
 * `import ... from 'node:sqlite'`：
 *
 * - 本仓库按 CJS 产出（esbuild `format: 'cjs'`），但 `tsc` 类型检查与 `node --test` 跑 `.ts`
 *   时是 NodeNext / 原生 ESM；裸 `require` 在原生 ESM 下没有 `require`（M1 T8 的教训，见
 *   `parse/treesitter.ts` 文件头）。`createRequire(anchor)` 需要一个可用的 anchor，而本文件
 *   在测试（仓库路径）与生产（dist 路径）下 anchor 不同，多一层路径依赖。
 * - `process.getBuiltinModule` 是 Node 22 提供的同步取内置模块的 API，ESM 与 CJS 下都能用；
 *   类型上 `getBuiltinModule('node:sqlite')` 直接返回 `typeof import('node:sqlite')`
 *   （`@types/node` 的 `BuiltInModule` 映射已包含它），所以整个文件**没有一处**
 *   `import ... 'node:sqlite'` 值引用，架构守卫只需拦"文件路径不是本文件"这一种形态。
 *
 * 测试通过 `OpenOptions.openDatabase` 注入建连接的方式，不绕过本文件的 PRAGMA / 断言 / 建库流程。
 */

import type { DatabaseSync, DatabaseSyncOptions } from 'node:sqlite';
import { existsSync } from 'node:fs';

import { APPLICATION_ID, CONNECTION_PRAGMAS, META_SEEDS, SCHEMA_DDL, SCHEMA_VERSION } from './schema.ts';

/** 打开选项。 */
export interface OpenOptions {
  /** 库文件路径（`':memory:'` 也可，但只读模式下不接受） */
  file: string;
  /**
   * 是否只读。扩展宿主在建库期间只持有只读连接（02 §1.0 三条推论第 1 条）：
   * 宿主不参与写入，看到的要么是建库事务提交前的状态、要么是提交后的完整状态（WAL 保证）。
   */
  readOnly?: boolean;
  /**
   * 测试注入：默认用 `process.getBuiltinModule('node:sqlite')`。
   * 注入项只负责"怎么建连接"，PRAGMA、断言、建库、迁移仍走本文件。
   */
  openDatabase?: (file: string, opts: { readOnly: boolean }) => DatabaseSync;
}

/** 打开后的句柄。 */
export interface DbHandle {
  /** 底层连接（查询用）。**不要**用它执行 DDL——`SCHEMA_DDL` 是唯一来源。 */
  readonly raw: DatabaseSync;
  /** 打开时读到的 `PRAGMA user_version`（0 表示空库/新建） */
  readonly schemaVersion: number;
  /** 本库是不是 hover-ai 的库（读 `application_id` 判定） */
  readonly isOwnDatabase: boolean;
  close(): void;
}

/** 迁移结果。`steps` 为空表示什么都没做（版本已一致）。 */
export interface MigrateResult {
  from: number;
  to: number;
  steps: string[];
}

/** 淘汰结果。`before`/`after` 是 `layer_contents` 的**逻辑字节数**（`SUM(byte_len)`，解压后口径）。 */
export interface EvictResult {
  before: number;
  after: number;
  deleted: number;
}

/**
 * 迁移表（02 §8.1）：`from` → `to`，在同一个事务里按顺序执行。
 *
 * 目前 `SCHEMA_VERSION = 1`，没有历史版本要迁，所以是空数组。**故意保留这个结构**：
 * M5/M6 加列时在这里追加 `{ from: 1, to: 2, steps: [...] }`，而不是把 `migrate()`
 * 写死成"永远返回空"。`PRAGMA user_version` 由 `migrate()` 在事务末尾统一写，
 * 迁移项不负责它（避免同一值两处写）。
 */
interface Migration {
  from: number;
  to: number;
  steps: readonly string[];
}

const MIGRATIONS: readonly Migration[] = [
  // 暂无迁移。schema 1 是初始版本；将来 ADD COLUMN 也按 02 §8.1 递增 user_version，
  // 届时在此追加 { from: 1, to: 2, steps: [...] }。
];

/** 只读连接下跳过的 PRAGMA：它们写库头/切换日志模式，只读连接执行会报错（实测）。 */
const SKIP_IN_READ_ONLY = /^PRAGMA\s+(application_id|user_version|journal_mode)\b/i;

/** `user_version` 那条 PRAGMA 的识别（已有库要保留其版本号，不能被打开动作改小）。 */
const USER_VERSION_PRAGMA = /^PRAGMA\s+user_version\b/i;

/** 默认的 `node:sqlite` 取法。见文件头：不用 import，也不用裸 require。 */
function defaultOpenDatabase(file: string, opts: { readOnly: boolean }): DatabaseSync {
  const sqlite = process.getBuiltinModule('node:sqlite');
  if (sqlite === undefined || typeof sqlite.DatabaseSync !== 'function') {
    throw new Error(
      '[hover-ai] 当前 Node 运行时不提供 `node:sqlite`（process.getBuiltinModule 取不到）。\n' +
        '  需要带内置 SQLite 的 Node（本仓库最低要求 Node 22；实测 v22.23.2 / v24 均可用）。\n' +
        '  修复方式：升级 Node 版本后重试。',
    );
  }
  const options: DatabaseSyncOptions = { readOnly: opts.readOnly };
  return new sqlite.DatabaseSync(file, options);
}

/** 读一条 pragma / 查询结果的第一个字段。 */
function readScalar(db: DatabaseSync, sql: string): unknown {
  const row = db.prepare(sql).get();
  if (row === undefined) return undefined;
  const values = Object.values(row);
  return values[0];
}

/** 读 `PRAGMA application_id`。 */
function readApplicationId(db: DatabaseSync): number {
  const value = readScalar(db, 'PRAGMA application_id');
  return typeof value === 'number' ? value : Number(value);
}

/** 读 `PRAGMA journal_mode`（返回小写字符串，如 `'wal'`）。 */
function readJournalMode(db: DatabaseSync): string {
  const value = readScalar(db, 'PRAGMA journal_mode');
  return typeof value === 'string' ? value.toLowerCase() : String(value).toLowerCase();
}

/** 读 `PRAGMA foreign_keys`（0/1）。 */
function readForeignKeys(db: DatabaseSync): number {
  const value = readScalar(db, 'PRAGMA foreign_keys');
  return typeof value === 'number' ? value : Number(value);
}

/** 读 `PRAGMA user_version`。 */
function readUserVersion(db: DatabaseSync): number {
  const value = readScalar(db, 'PRAGMA user_version');
  return typeof value === 'number' ? value : Number(value);
}

/** 库里已有的用户表数量（判定"这个文件到底是不是空库"）。 */
function countUserTables(db: DatabaseSync): number {
  const value = readScalar(
    db,
    "SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  );
  return typeof value === 'number' ? value : Number(value);
}

/**
 * 断言回读值；任一条不符抛中文错误并说明怎么修。
 *
 * 02 §1.0：`foreign_keys` 的默认值在 `node:sqlite` 上是 ON（与 SQLite 文档的"默认 OFF"相反），
 * 这里写的 `PRAGMA foreign_keys = ON` 是**断言不是开关**；`application_id` 与 `journal_mode`
 * 同理是回读校验。
 */
function assertConnectionPragmas(db: DatabaseSync, readOnly: boolean): void {
  const foreignKeys = readForeignKeys(db);
  if (foreignKeys !== 1) {
    throw new Error(
      `[hover-ai] 打开缓存库后 PRAGMA foreign_keys 回读为 ${foreignKeys}，必须是 1。\n` +
        '  外键关闭会让 symbols → files、layer_contents → symbols 的 ON DELETE CASCADE 失效，' +
        '删除文件后缓存内容会堆积成孤儿行（02 §1.0 / RISK-02-9）。\n' +
        '  修复方式：检查是否有代码用 `new DatabaseSync(file, { enableForeignKeyConstraints: false })`' +
        ' 打开库；本实现不允许这样传。',
    );
  }

  const applicationId = readApplicationId(db);
  if (applicationId !== APPLICATION_ID) {
    throw new Error(
      `[hover-ai] 打开缓存库后 PRAGMA application_id 回读为 ${applicationId}，` +
        `必须是 ${APPLICATION_ID}（0x48534141 = 'HSAA'）。\n` +
        '  application_id 写不进去通常意味着连接是只读的、或文件不是本插件建的库。\n' +
        '  修复方式：确认写入路径没有用只读连接建库；确认打开的是本插件的 hover-ai.db，' +
        '不要把别的扩展的 .db 当成本库使用（02 §8.2）。',
    );
  }

  const journalMode = readJournalMode(db);
  if (journalMode !== 'wal') {
    throw new Error(
      `[hover-ai] 打开缓存库后 PRAGMA journal_mode 回读为 '${journalMode}'，必须是 'wal'。\n` +
        '  WAL 是"预热后台写、悬停前台读"能并发的唯一前提（02 §1.0）；不是 WAL 会让读阻塞写。\n' +
        '  修复方式：' +
        (readOnly
          ? '只读连接无法切换 journal_mode，请先用写入路径（openDatabase({ readOnly: false })）打开一次库。'
          : '写入路径会执行 CONNECTION_PRAGMAS；若仍不是 WAL，检查文件是否被外部工具重建过。'),
    );
  }
}

/**
 * 按 `CONNECTION_PRAGMAS` 的顺序执行连接级设置。
 *
 * 只读连接**不能**执行 `application_id` / `user_version` / `journal_mode`（写库头或切日志模式），
 * 实测都报 "attempt to write a readonly database"。只读路径跳过这三条，改由
 * `assertConnectionPragmas` 回读校验；其余连接级参数只读连接也能设。
 *
 * @param keepUserVersion 已有库的版本号必须保留（否则打开动作会把降级后的新版本库改回旧版本，
 *   使 02 §8.2 的"`user_version > CURRENT` 拒绝降级"永远检测不到）。新建库传 false。
 */
function applyConnectionPragmas(
  db: DatabaseSync,
  readOnly: boolean,
  keepUserVersion: boolean,
): void {
  for (const pragma of CONNECTION_PRAGMAS) {
    if (readOnly && SKIP_IN_READ_ONLY.test(pragma)) continue;
    if (keepUserVersion && USER_VERSION_PRAGMA.test(pragma)) continue;
    db.exec(pragma);
  }
}

/**
 * `meta` 的 9 条种子行，单条 INSERT。
 *
 * `db_created_at` 的值是 **SQL 表达式**（两层 CAST，见 `schema.ts` 的 `META_SEEDS` 注释），
 * 其余值是文本字面量、按参数绑定。两种形态都取自 `META_SEEDS`，此处不复制任何字面值。
 */
function seedMeta(db: DatabaseSync): void {
  const parts: string[] = [];
  const params: string[] = [];
  for (const seed of META_SEEDS) {
    if (seed.key === 'db_created_at') {
      // 表达式形态：值原样拼进 SQL（它内部没有用户输入，是 schema.ts 里的常量）。
      parts.push(`(?, ${seed.value}, 0)`);
      params.push(seed.key);
    } else {
      parts.push('(?, ?, 0)');
      params.push(seed.key, seed.value);
    }
  }
  db.prepare(`INSERT INTO meta(key, value, updated_at) VALUES\n  ${parts.join(',\n  ')}`).run(
    ...params,
  );
}

/**
 * 执行 `SCHEMA_DDL` + `META_SEEDS`，**单事务**。
 *
 * 为什么是单事务：02 §1.0 规定建库路径（CLI 进程）单事务提交，宿主只读连接不会看到半成品
 * DDL；失败整体回滚，不会留下"有表但没种子"的库。
 */
function createSchema(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const statement of SCHEMA_DDL) db.exec(statement);
    seedMeta(db);
    // 实测 `PRAGMA user_version` 在事务内写生效、ROLLBACK 能回退；
    // 与 DDL 同事务提交，保证"表结构与版本号要么一起有，要么一起没有"。
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (cause) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 回滚失败时保留原始错误：它比"回滚也失败"更说明问题。
    }
    throw cause;
  }
}

/**
 * 打开并（必要时）建库。
 *
 * 流程（02 §1.0 + §8.1 + §8.2）：
 * 1. 打开连接（`readOnly` 透传；只读模式下库不存在直接抛中文错误，**不建库**）。
 * 2. 判定这个文件是不是本插件的库：`application_id === APPLICATION_ID` 才是；
 *    `application_id === 0` 但有用户表 → 别的工具建的库，拒绝（不静默操作别人的数据）；
 *    `application_id` 是别的值 → 拒绝。
 * 3. 按 `CONNECTION_PRAGMAS` 顺序执行连接级设置（只读跳过三条写库头的；已有库保留其
 *    `user_version`），然后回读断言 `foreign_keys` / `application_id` / `journal_mode`。
 * 4. 空库且非只读 → `SCHEMA_DDL` + `META_SEEDS`（单事务）。
 *
 * 只读打开一个不存在 / 不是本插件的库都**抛错**，不返回半可用句柄。
 *
 * **本函数不做迁移**：打开成功后调用方必须立即调用 `migrate(handle)`（02 §8.1 的
 * `open(db) → v = 用户版本 → 按需升级` 流程）。分开是为了让"打开"与"改结构"各自可测，
 * 且扩展宿主的只读连接不需要（也不能）迁移。
 */
export function openDatabase(opts: OpenOptions): DbHandle {
  const readOnly = opts.readOnly === true;
  const open = opts.openDatabase ?? defaultOpenDatabase;

  if (readOnly && opts.file === ':memory:') {
    throw new Error(
      '[hover-ai] 只读连接不能打开 :memory: 库：内存库没有可读的既有内容，建库也用不上只读连接。\n' +
        '  修复方式：只读模式只用于打开已存在的 <globalStorage>/hover-ai.db；测试请用临时目录里的真实文件。',
    );
  }

  if (readOnly && !existsSync(opts.file)) {
    throw new Error(
      `[hover-ai] 只读打开缓存库失败：文件不存在（${opts.file}）。\n` +
        '  只读连接**不会**建库——扩展宿主在建库期间只持有只读连接（02 §1.0 推论 1），' +
        '建库必须由 `hover-ai index build` CLI 进程用可写连接完成。\n' +
        '  修复方式：先运行 `hover-ai index build`，或检查 globalStorage 路径是否正确。',
    );
  }

  let raw: DatabaseSync;
  try {
    raw = open(opts.file, { readOnly });
  } catch (cause) {
    throw new Error(
      `[hover-ai] 打开缓存库失败：${opts.file}\n` +
        `  模式：${readOnly ? '只读' : '读写'}\n` +
        '  可能原因：文件被其他进程独占、路径不可写、或文件不是 SQLite 库（02 §8.2）。\n' +
        `  原始错误：${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const fail = (cause: unknown): never => {
    try {
      raw.close();
    } catch {
      // 关闭失败不覆盖原始错误。
    }
    throw cause;
  };

  try {
    let existingId: number;
    let existingTables: number;
    let existingVersion: number;
    try {
      existingId = readApplicationId(raw);
      existingTables = countUserTables(raw);
      existingVersion = readUserVersion(raw);
    } catch (cause) {
      // 文件不是数据库（垃圾字节 / 被截断）时，第一次读就会抛 SQLITE_NOTADB(26)。
      throw new Error(
        `[hover-ai] ${opts.file} 不是有效的 SQLite 库（可能是损坏文件或别的格式）。\n` +
          '  02 §8.2：打开他人扩展的库、截断文件、垃圾字节都会得到 SQLITE_NOTADB(26)。\n' +
          '  修复方式：把坏文件重命名为 hover-ai.db.corrupt-<时间戳> 留作诊断，然后用 ' +
          '`hover-ai index build` 重建；本函数不自动删除用户数据。\n' +
          `  原始错误：${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }

    const isOwnDatabase = existingId === APPLICATION_ID;

    if (!isOwnDatabase && existingId !== 0) {
      throw new Error(
        `[hover-ai] ${opts.file} 不是本插件的库（application_id=${existingId}，` +
          `期望 ${APPLICATION_ID} = 'HSAA'）。\n` +
          '  为不覆盖别的扩展或用户的数据，本实现**拒绝**使用这个文件（02 §8.2：换个文件名，不碰它）。\n' +
          '  修复方式：换一个文件名（例如 hover-ai.db），不要复用 globalStorage 里已有的 .db。',
      );
    }

    if (!isOwnDatabase && existingTables > 0) {
      throw new Error(
        `[hover-ai] ${opts.file} 是 SQLite 库，但 application_id 未设置且已有 ${existingTables} 张表。\n` +
          '  这通常是别的工具建的库；在它上面建本插件的 schema 会冲突或破坏数据。\n' +
          '  修复方式：换一个文件名（例如 hover-ai.db），不要复用已有内容的 .db（02 §8.2）。',
      );
    }

    if (readOnly && !isOwnDatabase) {
      throw new Error(
        `[hover-ai] 只读打开的不是本插件的库：${opts.file}（application_id=${existingId}，` +
          `期望 ${APPLICATION_ID} = 'HSAA'）。\n` +
          '  02 §8.2：application_id 不匹配就"换个文件名，不碰它"，不读取、不修改。\n' +
          '  修复方式：确认打开的是本插件的 hover-ai.db；或先运行 `hover-ai index build` 建库。',
      );
    }

    // 已有库的 user_version 必须原样保留（迁移判定依赖它；见 applyConnectionPragmas 的参数说明）。
    applyConnectionPragmas(raw, readOnly, isOwnDatabase && existingVersion !== 0);

    if (!isOwnDatabase) {
      // 新建库：application_id 与 user_version 已由 CONNECTION_PRAGMAS 写入。
      createSchema(raw);
    } else if (!readOnly && existingTables === 0) {
      // application_id 已是本插件的值、但一张表都没有：建库事务之外已经写过库头
      // （application_id 是连接级 PRAGMA，不进 DDL 事务），而表被回滚掉了。
      // 这是"上次建库中途失败"的残留；直接在上面补建 schema，不要留一个空壳库。
      createSchema(raw);
    }

    assertConnectionPragmas(raw, readOnly);

    // 建库分支会把 application_id 写进来，所以 finalId 必须**建库之后**再读：
    // 对新建库，`isOwnDatabase` 的语义是"此刻这个库已经是本插件的库"。
    const finalId = readApplicationId(raw);

    return {
      raw,
      schemaVersion: readUserVersion(raw),
      isOwnDatabase: finalId === APPLICATION_ID,
      close(): void {
        raw.close();
      },
    };
  } catch (cause) {
    return fail(cause);
  }
}

/**
 * 02 §8.1 的迁移：读 `user_version`，按需升级。
 *
 * - `v === SCHEMA_VERSION`：什么都不做（最常见），`steps` 为空数组。
 * - `v < SCHEMA_VERSION`：在一个事务里按顺序执行 `MIGRATIONS`；任何一步失败 → 回滚 + 抛出，
 *   调用方按 02 §8.2 走"备份后重建"。缺少某一段迁移时**抛错**，绝不静默把版本号改大。
 * - `v > SCHEMA_VERSION`：降级（用户回退了插件版本）。02 §8.2 明确**不尝试降级**，
 *   本函数抛中文错误，由调用方备份 + 重建。
 * - `v === 0`：没有表的空库（正常路径下 `openDatabase` 已建好库，不会走到这里），
 *   同样抛错提示先建库。
 */
export function migrate(db: DbHandle): MigrateResult {
  const from = readUserVersion(db.raw);

  if (from === SCHEMA_VERSION) {
    return { from, to: from, steps: [] };
  }

  if (from === 0) {
    throw new Error(
      '[hover-ai] 缓存库的 user_version=0（还没有表结构），无法迁移。\n' +
        '  正常路径下 openDatabase 已经建好库；出现 0 说明句柄不是通过 openDatabase 得到的，' +
        '或库被清空过。\n' +
        '  修复方式：用 openDatabase({ readOnly: false }) 打开一次，或删除后运行 `hover-ai index build`。',
    );
  }

  if (from > SCHEMA_VERSION) {
    throw new Error(
      `[hover-ai] 缓存库的 user_version=${from} 高于本版本支持的 ${SCHEMA_VERSION}：` +
        '这是插件降级后的旧库。\n' +
        '  02 §8.2：不做自动降级（为每个历史版本维护迁移代码不值得，缓存可重建）。\n' +
        '  修复方式：先备份库文件，再删除并用 `hover-ai index build` 重建。',
    );
  }

  const steps: string[] = [];
  let current = from;

  db.raw.exec('BEGIN IMMEDIATE');
  try {
    while (current < SCHEMA_VERSION) {
      const migration = MIGRATIONS.find((m) => m.from === current);
      if (migration === undefined) {
        throw new Error(
          `[hover-ai] 缺少 user_version ${current} → ${current + 1} 的迁移步骤。\n` +
            '  MIGRATIONS（src/core/cache/sqlite.ts）里没有登记这一段；`SCHEMA_VERSION` 增大时' +
            '必须同时在 MIGRATIONS 里补对应项。\n' +
            '  修复方式：补迁移项后重试；若无法补，按 02 §8.2 备份并重建库。',
        );
      }
      for (const statement of migration.steps) db.raw.exec(statement);
      steps.push(`${migration.from}->${migration.to}`);
      current = migration.to;
    }
    db.raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.raw.exec('COMMIT');
  } catch (cause) {
    try {
      db.raw.exec('ROLLBACK');
    } catch {
      // 回滚失败时保留原始错误。
    }
    throw cause;
  }

  return { from, to: SCHEMA_VERSION, steps };
}

/** `evictIfOverSize` 读出的候选行。BLOB 在 `node:sqlite` 里是 Uint8Array。 */
interface LruRow {
  content_key: Uint8Array;
  byte_len: number;
}

/**
 * 容量上限与 LRU 淘汰（02 §3.5）。
 *
 * 口径（全部来自 02 §3.5，不在此另立）：
 * - 上限按 `cacheMaxMb`（默认 1024 MB）的**逻辑字节数**计：`SUM(byte_len)`（解压后）。
 *   不用文件大小：`DELETE` 只把页放进 freelist，`page_count` 不降（实测 7.2MB 的库删掉
 *   一半行后 `page_count` 不变、`freelist` 涨），按文件大小判断会永远"超限"。
 * - 触发点由调用方决定（02 §3.5：当前上限的 90% 触发、削到 80%）。本函数是
 *   "给定上限就削到位"的执行器：从 `used_at` 最旧的开始删，直到 `SUM(byte_len) <= maxBytes`。
 * - **只淘汰 `layer_contents`**：`symbols`/`files` 是查询前提，删了符号就查不到，而且符号侧
 *   约占 35%、本来就回收不到（02 §3.5 末尾）。
 * - 完整的淘汰顺序是"先按 R4 的保留窗口删更早的 `prompt_version`，窗口内再按 `used_at ASC`"。
 *   本函数只做**窗口内**的 LRU 部分（`used_at ASC`）；R4 的窗口淘汰要按
 *   `(symbol_uid, layer)` 分组取前 2 个版本，属预热/统计模块职责，本函数不含它。
 *   注：任务单写的是 `layer_contents.accessed_at`，但 02 §1.4 / §1.9 / §3.5 的列名是
 *   **`used_at`**（LRU 三件套 `created_at` / `used_at` / `hits`），此处以 02 为准。
 *
 * ## `maxRows`：单次淘汰的行数上限（可选）
 *
 * 02 §3.5 要求淘汰放在空闲时段，而扩展宿主没有独立定时器（`deactivate` 是同步的），
 * 只能把淘汰挂在 `put` 之后的维护点里。那时**同步**执行的成本必须封顶：实测删除
 * 180k 行要 711ms，挂在一次悬停写入后面会让界面卡住。给出 `maxRows` 后，本函数
 * 在一轮里最多删这么多**最旧**的行，**可能删不到上限内**（返回的 `after` 如实反映），
 * 由下一轮继续 —— 调用方按周期反复调用即逐步收敛。缺省 `Infinity` 保持
 * "一次削到位"的既有语义（既有单测依赖它）。
 *
 * @param maxMb 上限（MiB）。`<= 0` 视为"不淘汰"。
 * @param maxRows 单轮最多删除的行数；缺省不限。
 */
export function evictIfOverSize(db: DbHandle, maxMb: number, maxRows?: number): EvictResult {
  const before = readLayerContentsBytes(db.raw);
  if (!(maxMb > 0)) {
    return { before, after: before, deleted: 0 };
  }

  const maxBytes = Math.floor(maxMb * 1024 * 1024);
  if (before <= maxBytes) {
    return { before, after: before, deleted: 0 };
  }

  // 候选按 used_at 升序（最旧优先），走 ix_lc_lru（02 §3.5 的实测查询形态）。
  // 先一次读出候选、再一次事务删除，避免"每条一次写事务"。
  // SQL 的 LIMIT 只能接字面量/绑定参数，不能接"不限制"，所以有上限时用带 LIMIT 的
  // 语句、无上限时用不带 LIMIT 的语句（两条语句共用同一列清单与排序）。
  const limit = maxRows === undefined ? Infinity : maxRows;
  const rows = (
    limit === Infinity
      ? db.raw
          .prepare('SELECT content_key, byte_len FROM layer_contents ORDER BY used_at ASC')
          .all()
      : db.raw
          .prepare(
            'SELECT content_key, byte_len FROM layer_contents ORDER BY used_at ASC LIMIT ?',
          )
          .all(Math.max(0, Math.floor(limit)))
  ) as unknown as LruRow[];

  const keys: Uint8Array[] = [];
  let remaining = before;
  for (const row of rows) {
    if (remaining <= maxBytes) break;
    keys.push(row.content_key);
    remaining -= row.byte_len;
  }

  if (keys.length === 0) {
    return { before, after: before, deleted: 0 };
  }

  db.raw.exec('BEGIN IMMEDIATE');
  try {
    const del = db.raw.prepare('DELETE FROM layer_contents WHERE content_key = ?');
    for (const key of keys) del.run(key);
    db.raw.exec('COMMIT');
  } catch (cause) {
    try {
      db.raw.exec('ROLLBACK');
    } catch {
      // 回滚失败时保留原始错误。
    }
    throw cause;
  }

  const after = readLayerContentsBytes(db.raw);
  return { before, after, deleted: keys.length };
}

/** TTL 清理结果。`before` / `after` 与 `EvictResult` 同口径（`layer_contents` 的逻辑字节数）。 */
export interface ExpireResult {
  before: number;
  after: number;
  deleted: number;
}

/**
 * 按 `cacheTtlDays` 删除过期行（`hoverAi.cacheTtlDays` 的唯一物理执行点）。
 *
 * ## 为什么判 `used_at` 而不是 `created_at`
 *
 * TTL 的语义是「闲置太久的内容不该再被读」，被读过一次就应续期 —— 这正是 `used_at`
 * 的含义（`content-store.get` 命中后会 `recordHit` 把它推到当前时刻）。若按
 * `created_at` 判，一条天天被命中的热内容也会在到期日被删掉、下次重新请求网关，
 * 与「缓存越用越有价值」相反。工程上还有一条硬理由：`used_at` 上有 `ix_lc_lru`，
 * `used_at < ?` 是索引范围扫描（实测 300k 行 0.001ms），而 `created_at` 没有索引，
 * 只能全表扫描。
 *
 * ## 与 `evictIfOverSize` 的分工（调用顺序不能反）
 *
 * 本函数删「太旧」的行，**不论总量**；`evictIfOverSize` 删「最旧」的行**直到总量回到
 * 上限内**。调用方必须**先** TTL、**再**淘汰：反过来的话，LRU 会把一批 `used_at`
 * 最旧的行先删掉（其中可能有过期行，但也可能有刚过期边缘的行），而真正过期、但
 * `used_at` 不是最旧的那批仍然占着空间 —— 两个判据被混成一条，谁也说不清删得对不对。
 *
 * `ttlDays <= 0`（或非有限值）视为「不启用 TTL」，与 `evictIfOverSize` 的
 * `maxMb <= 0` 是同一条约定：设置值无效就是关闭，而不是「删光」。
 *
 * ## `maxRows`：单轮删除上限（与 `evictIfOverSize` 同一条理由）
 *
 * 用户把保留天数从 3650 改成 1 时，库里可能有几十万行同时过期；一次性同步删完
 * 会卡住界面（实测 200k 行 43ms 起、随行数线性增长）。给出 `maxRows` 时只删最旧的
 * 这么多行，剩下的下一轮继续。缺省不限，保持「一次删干净」的语义。
 * 注意有上限时**必须按 `used_at ASC` 取**：删掉最旧的那批，下一轮继续的还是同一端，
 * 不会出现「删了新行、旧行还在」的反复。
 *
 * @param maxRows 单轮最多删除的行数；缺省不限。
 */
export function deleteExpired(
  db: DbHandle,
  now: number,
  ttlDays: number,
  maxRows?: number,
): ExpireResult {
  const before = readLayerContentsBytes(db.raw);
  if (!(ttlDays > 0) || !Number.isFinite(ttlDays)) {
    return { before, after: before, deleted: 0 };
  }
  const cutoff = now - Math.floor(ttlDays * 86_400_000);
  // 单条 DELETE 自成一个事务（WAL 下并发读不受影响），不必显式 BEGIN；
  // 显式事务只会多一次 BEGIN/COMMIT 往返，且与调用方的维护节奏无关。
  const result = maxRows === undefined
    ? db.raw.prepare('DELETE FROM layer_contents WHERE used_at < ?').run(cutoff)
    : db.raw
        .prepare(
          `DELETE FROM layer_contents WHERE content_key IN (
             SELECT content_key FROM layer_contents WHERE used_at < ? ORDER BY used_at ASC LIMIT ?
           )`,
        )
        .run(cutoff, Math.max(0, Math.floor(maxRows)));
  const deleted = Number(result.changes);
  if (deleted === 0) return { before, after: before, deleted: 0 };
  return { before, after: readLayerContentsBytes(db.raw), deleted };
}

/** `layer_contents` 的逻辑字节数：`SUM(byte_len)`（解压后口径，02 §1.4）。 */
function readLayerContentsBytes(db: DatabaseSync): number {
  const value = readScalar(db, 'SELECT COALESCE(SUM(byte_len), 0) AS total FROM layer_contents');
  return typeof value === 'number' ? value : Number(value);
}

/* ================================================================== */
/* 读写 API（M4 补齐：持久化的总闸门）                                   */
/* ================================================================== */
/*
 * 本段是 `layer_contents` / `files` / `symbols` / `chat_sessions` / `chat_messages`
 * 五张表的**唯一**读写入口。全部遵守 02 §3 的四条口径，逐条对应到实现：
 *
 * 1. **逐条失效（02 §3.1）按符号进行**：`ix_lc_uid_layer ON layer_contents(symbol_uid, layer)`
 *    就是为 `DELETE ... WHERE symbol_uid = ?` 建的。所以 `listContentKeysBySymbol` 必须存在——
 *    失效时先按符号拿到它名下的 `content_key`，再按键删/改，**不重算 key**。
 * 2. **源码变更检测（02 §3.3）用 `mtime_ms` + `size` 快筛、`content_hash` 精判**：
 *    `files` 的读写 API 必须能把这三列一次写全、一次读全；`dirty` 只表示"疑似过期待验证"，
 *    真正的判据永远是对比后的 mtime/size/hash。
 * 3. **容量淘汰（02 §3.5）只动 `layer_contents`**：`symbols` / `files` 是查询前提，
 *    删了就查不到。这里的写 API 也遵守同一条边界——没有任何"顺手清理"。
 * 4. **`layer` 只允许 0–2**（02 §1.4）：3 预留给"只进内存 LRU、不落盘"的 L3；L4（追问）
 *    进 `chat_messages`，不进 `layer_contents`。API 层直接拒绝越界值，不留给 STRICT 表兜底
 *    （`layer=3` 在 STRICT 下是合法 INTEGER，写进去不会报错，只会静默污染统计）。
 *
 * ## 为什么 `upsertSymbol` 强制 `ON CONFLICT(uid) DO UPDATE`（R3，硬约束）
 *
 * **禁止 `INSERT OR REPLACE`。** SQLite 的 REPLACE 在唯一约束冲突时**先 DELETE 旧行、再
 * INSERT 新行**，而 `layer_contents.symbol_uid REFERENCES symbols(uid) ON DELETE CASCADE`。
 * 于是"更新一个符号的元数据"会级联删掉它的全部缓存内容（02 §1.3 实测 30 行 → 0 行），
 * 同时 `documented` / `content_key` 被重置，界面上表现为解释突然消失。
 * `DO UPDATE` 是原地更新，不触发 DELETE，CASCADE 不会跑。这条有回归测试（架构门禁
 * 见 02 §9 RISK-02-10）。
 *
 * `DO UPDATE SET` 的列清单与 02 §1.3 的样例一致，**刻意不含** `hover_count` /
 * `last_hovered_at` / `documented` / `content_key`：前两列由 `recordHover` 单独维护
 * （它们是预热优先级的唯一真实信号，重建索引不能清零），后两列由缓存层维护。
 *
 * ## 类型约定
 *
 * 全部查询参数化（`stmt.run/get/all`），SQL 里只有写死的表名/列名，没有拼接。
 * 所有表都是 `STRICT`：绑定类型不符会在 `run()` 当场抛错，这正是我们要的行为。
 */

/** `layer_contents` 允许落盘的 `layer` 上限（02 §1.4：0–2 在用，3 只预留）。 */
const MAX_STORED_LAYER = 2;

/** `files.index_state = 2`（已索引，02 §1.2）。与 `index/staleness.ts` 的常量同值。 */
const INDEX_STATE_INDEXED = 2;

/** `layer_contents` 的一行（02 §1.4，16 列，字段名 ↔ 列名一一对应）。 */
export interface LayerRow {
  contentKey: Uint8Array;
  symbolUid: Uint8Array;
  /** 0–2（02 §1.4）。 */
  layer: number;
  /** **压缩后**的原始字节（不是 TEXT）；解压算法由 `enc` 决定。 */
  content: Uint8Array;
  /** 0=UTF-8, 1=gzip, 2=brotli, 3=zstd（02 §1.4）。 */
  enc: number;
  /** 解压后的字节数。 */
  byteLen: number;
  /** 生成用的模型名；`null` 表示未记录。 */
  model: string | null;
  promptVersion: number;
  keyVersion: number;
  tokensOut: number | null;
  /** 解压后的汉字数（02 §1.4 的 `actual_chars`；不是 `byte_len`）。 */
  actualChars: number | null;
  /** 生成时被截断（02 §1.4：`truncated=1` 不应被当作完整命中）。 */
  truncated: boolean;
  /** 输出不是合法 JSON / 字段校验失败（02 §1.4：已写入但不该渲染）。 */
  formatError: boolean;
  createdAt: number;
  usedAt: number;
  hits: number;
}

/** `putLayerContent` 的入参。默认值见各字段说明。 */
export interface LayerContentInput {
  /** 02 §2.2 的十段 key 前 16 字节（`key.ts` 的 `contentKey()` 给出 hex，需转回字节）。 */
  contentKey: Uint8Array;
  /** 外键目标 `symbols.uid`；符号不存在时插入会因外键失败（这是有意的）。 */
  symbolUid: Uint8Array;
  /** 0–2；越界直接抛 `RangeError`（02 §1.4）。 */
  layer: number;
  /** **压缩后**的字节。压缩由调用方完成（本文件只管存取，不管 zstd）。 */
  content: Uint8Array;
  /** 压缩算法编号，默认 `0`（原始 UTF-8）。 */
  enc?: number;
  /** 解压后字节数；默认取 `content.byteLength`（未压缩时的正确值）。 */
  byteLen?: number;
  model?: string | null;
  promptVersion: number;
  keyVersion: number;
  tokensOut?: number | null;
  actualChars?: number | null;
  /** 默认 `false`。 */
  truncated?: boolean;
  /** 默认 `false`。 */
  formatError?: boolean;
  /** 写入时刻（Unix 毫秒），同时写 `created_at` / `used_at`（02 §1.4 的 LRU 三件套）。 */
  now: number;
}

/** `putLayerContent` / `getLayerContent` 的列清单（显式列名，避免 `SELECT *` 的列序漂移）。 */
const LAYER_COLUMNS = [
  'content_key',
  'symbol_uid',
  'layer',
  'content',
  'enc',
  'byte_len',
  'model',
  'prompt_version',
  'key_version',
  'tokens_out',
  'actual_chars',
  'truncated',
  'format_error',
  'created_at',
  'used_at',
  'hits',
].join(', ');

/** SQLite 读出的 `layer_contents` 行（snake_case，列序同 `LAYER_COLUMNS`）。 */
interface LayerRawRow {
  content_key: Uint8Array;
  symbol_uid: Uint8Array;
  layer: number;
  content: Uint8Array;
  enc: number;
  byte_len: number;
  model: string | null;
  prompt_version: number;
  key_version: number;
  tokens_out: number | null;
  actual_chars: number | null;
  truncated: number;
  format_error: number;
  created_at: number;
  used_at: number;
  hits: number;
}

/** 列名 → 字段名的唯一换算点（`truncated` / `formatError` 在这里收窄成 boolean）。 */
function toLayerRow(row: LayerRawRow): LayerRow {
  return {
    contentKey: row.content_key,
    symbolUid: row.symbol_uid,
    layer: row.layer,
    content: row.content,
    enc: row.enc,
    byteLen: row.byte_len,
    model: row.model,
    promptVersion: row.prompt_version,
    keyVersion: row.key_version,
    tokensOut: row.tokens_out,
    actualChars: row.actual_chars,
    truncated: row.truncated !== 0,
    formatError: row.format_error !== 0,
    createdAt: row.created_at,
    usedAt: row.used_at,
    hits: row.hits,
  };
}

/**
 * 拒绝不能落盘的 `layer`（02 §1.4）。
 *
 * 为什么在 API 层拦而不是靠表约束：`layer` 列是 `INTEGER NOT NULL`，`3` 完全合法，
 * STRICT 不会拦。放进去的后果不是报错，而是统计口径失真（§1.4 的字数合规率查询按
 * `layer` 分级）。所以这是**语义校验**，必须在唯一入口做。
 */
function assertStorableLayer(layer: number): void {
  if (!Number.isInteger(layer) || layer < 0 || layer > MAX_STORED_LAYER) {
    throw new RangeError(
      `[hover-ai] layer_contents.layer 只允许 0–2，收到 ${String(layer)}。\n` +
        '  02 §1.4：0–2 是 L0–L2 的在用取值；3 只预留给"只进内存、不落盘"的 L3，' +
        'L4（追问）进 chat_messages，都不进 layer_contents。\n' +
        '  修复方式：L3 内容留在进程内缓存，L4 用 appendChatMessage 落到 chat_messages。',
    );
  }
}

/**
 * 写一行分层内容（02 §1.4 / §3.1）。
 *
 * `ON CONFLICT(content_key) DO UPDATE`：同一 key 重复写是**更新**不是插入，行数不变。
 * 为什么需要重复写：截断（`truncated=1`）的内容允许后台补全后覆盖同一 key；灰度期同一
 * 符号同一层也会有多份不同 `prompt_version` 的内容，它们本来就是不同的 key（02 §1.4
 * "为什么 PK 是 content_key"）。
 *
 * 冲突时**保留 `hits`**：它记的是"被读了几次"，重写内容不等于被读；清零会让预热经济性
 * 统计失真。`used_at` 则更新为 `now`——刚写的内容自然是 LRU 里最新的。
 */
export function putLayerContent(db: DbHandle, row: LayerContentInput): void {
  assertStorableLayer(row.layer);
  db.raw
    .prepare(
      `INSERT INTO layer_contents(
         ${LAYER_COLUMNS}
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)
       ON CONFLICT(content_key) DO UPDATE SET
         symbol_uid=excluded.symbol_uid, layer=excluded.layer,
         content=excluded.content, enc=excluded.enc, byte_len=excluded.byte_len,
         model=excluded.model, prompt_version=excluded.prompt_version,
         key_version=excluded.key_version, tokens_out=excluded.tokens_out,
         actual_chars=excluded.actual_chars, truncated=excluded.truncated,
         format_error=excluded.format_error, used_at=excluded.used_at`,
    )
    .run(
      row.contentKey,
      row.symbolUid,
      row.layer,
      row.content,
      row.enc ?? 0,
      row.byteLen ?? row.content.byteLength,
      row.model ?? null,
      row.promptVersion,
      row.keyVersion,
      row.tokensOut ?? null,
      row.actualChars ?? null,
      row.truncated === true ? 1 : 0,
      row.formatError === true ? 1 : 0,
      row.now,
      row.now,
    );
}

/**
 * 按 `content_key` 读一行（02 §4.3 的 `[4]`：命中路径，主键点查）。
 *
 * 返回**原始压缩字节**，解压与 JSON 解析由调用方负责：本文件不引入 zstd 依赖，
 * 也不假设内容一定是 JSON（`format_error` 的行同样是合法存储）。
 */
export function getLayerContent(db: DbHandle, contentKey: Uint8Array): LayerRow | null {
  const raw = db.raw
    .prepare(`SELECT ${LAYER_COLUMNS} FROM layer_contents WHERE content_key = ?`)
    .get(contentKey) as unknown as LayerRawRow | undefined;
  return raw === undefined ? null : toLayerRow(raw);
}

/**
 * 记一次命中（02 §1.4 的 LRU 三件套 / §3.5）。
 *
 * `hits + 1` 与 `used_at = now` 一起写：`hits` 回答"预热的内容有没有人看"，
 * `used_at` 是 LRU 淘汰排序键，两者必须在同一条 UPDATE 里推进。
 * key 不存在时 `changes=0`，静默返回——命中路径不该因为一行被并发淘汰而抛错。
 */
export function recordHit(db: DbHandle, contentKey: Uint8Array, now: number): void {
  db.raw
    .prepare('UPDATE layer_contents SET hits = hits + 1, used_at = ? WHERE content_key = ?')
    .run(now, contentKey);
}

/**
 * 列出一个符号名下的全部 `(content_key, layer)`（02 §3.1 的符号级失效）。
 *
 * 走 `ix_lc_uid_layer`（02 §1.9）。失效的调用方拿它去删/迁移 key，**不重算 key**。
 * 按 `layer` 排序只是让结果稳定，无业务含义。
 */
export function listContentKeysBySymbol(
  db: DbHandle,
  symbolUid: Uint8Array,
): { contentKey: Uint8Array; layer: number }[] {
  const rows = db.raw
    .prepare(
      'SELECT content_key, layer FROM layer_contents WHERE symbol_uid = ? ORDER BY layer ASC, content_key ASC',
    )
    .all(symbolUid) as unknown as { content_key: Uint8Array; layer: number }[];
  return rows.map((row) => ({ contentKey: row.content_key, layer: row.layer }));
}

/* ------------------------------- files ------------------------------- */

/** `files` 的一行（02 §1.2，12 列）。 */
export interface FileRow {
  id: number;
  repoId: number;
  /** 绝对路径（`UNIQUE`）。 */
  path: string;
  /** **相对工作区根**的路径，POSIX 分隔符；`uid` / `content_key` 的输入段（R1）。 */
  relPath: string;
  lang: string;
  size: number;
  /** 毫秒（不是纳秒，02 §1.2 的 G-3）。 */
  mtimeMs: number;
  /** 文件全文 sha256，32 字节。 */
  contentHash: Uint8Array;
  lineCount: number | null;
  /** 0=未索引 1=索引中 2=已索引 3=解析失败 4=超大跳过 5=已消失（02 §1.2）。 */
  indexState: number;
  indexedAt: number | null;
  /** 1 表示疑似过期，待验证。 */
  dirty: boolean;
}

/** `upsertFile` 的入参。 */
export interface FileInput {
  repoId: number;
  path: string;
  relPath: string;
  lang: string;
  size: number;
  mtimeMs: number;
  contentHash: Uint8Array;
  lineCount?: number | null;
  /** 仅**新行**使用；已存在的行保留库里的状态（见 `upsertFile` 说明）。 */
  indexState?: number;
  /** 仅**新行**使用。 */
  indexedAt?: number | null;
  /** 默认 `false`：调用方有新鲜测量结果时置 1，验证通过后由 `markFileIndexed` 清 0。 */
  dirty?: boolean;
}

const FILE_COLUMNS = [
  'id',
  'repo_id',
  'path',
  'rel_path',
  'lang',
  'size',
  'mtime_ms',
  'content_hash',
  'line_count',
  'index_state',
  'indexed_at',
  'dirty',
].join(', ');

interface FileRawRow {
  id: number;
  repo_id: number;
  path: string;
  rel_path: string;
  lang: string;
  size: number;
  mtime_ms: number;
  content_hash: Uint8Array;
  line_count: number | null;
  index_state: number;
  indexed_at: number | null;
  dirty: number;
}

function toFileRow(row: FileRawRow): FileRow {
  return {
    id: row.id,
    repoId: row.repo_id,
    path: row.path,
    relPath: row.rel_path,
    lang: row.lang,
    size: row.size,
    mtimeMs: row.mtime_ms,
    contentHash: row.content_hash,
    lineCount: row.line_count,
    indexState: row.index_state,
    indexedAt: row.indexed_at,
    dirty: row.dirty !== 0,
  };
}

/**
 * 登记 / 刷新一个文件行，返回 `files.id`（02 §1.2 / §3.3）。
 *
 * `ON CONFLICT(path) DO UPDATE`：`path` 是 `UNIQUE`，同一绝对路径重复发现是常态
 * （每次扫描都会看到同一批文件），不能插入第二行。
 *
 * **`index_state` / `indexed_at` 冲突时不更新**，只有新行取入参（默认 0 / NULL）：
 * 它们是状态机列，归 `markFileIndexed` 管。原因在于"文件内容没变、只 mtime 变了"的
 * touch 场景（02 §3.3 第 4 步）——那是刷新测量值，不能让一个已索引的文件退回"未索引"，
 * 否则下一次扫描会把它当成待重建，白烧一轮。
 *
 * `dirty` 冲突时按入参更新（默认 0）：调用方既然拿着新的 mtime/size/hash 来登记，
 * "疑似过期"这个标记就应由这次测量结果覆盖。
 */
export function upsertFile(db: DbHandle, input: FileInput): number {
  const row = db.raw
    .prepare(
      `INSERT INTO files(
         repo_id, path, rel_path, lang, size, mtime_ms, content_hash, line_count,
         index_state, indexed_at, dirty
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(path) DO UPDATE SET
         repo_id=excluded.repo_id, rel_path=excluded.rel_path, lang=excluded.lang,
         size=excluded.size, mtime_ms=excluded.mtime_ms,
         content_hash=excluded.content_hash, line_count=excluded.line_count,
         dirty=excluded.dirty
       RETURNING id`,
    )
    .get(
      input.repoId,
      input.path,
      input.relPath,
      input.lang,
      input.size,
      input.mtimeMs,
      input.contentHash,
      input.lineCount ?? null,
      input.indexState ?? 0,
      input.indexedAt ?? null,
      input.dirty === true ? 1 : 0,
    ) as unknown as { id: number } | undefined;

  if (row === undefined) {
    // RETURNING 在 upsert 上必定返回一行；走到这里说明语句被改坏了。
    throw new Error('[hover-ai] upsertFile 没有返回 files.id（INSERT ... RETURNING 未返回行）。');
  }
  return row.id;
}

/** 按 `rel_path` 读文件行（走 `ux_files_rel_path` 全局唯一索引，02 §1.9）。 */
export function getFileByRelPath(db: DbHandle, relPath: string): FileRow | null {
  const raw = db.raw
    .prepare(`SELECT ${FILE_COLUMNS} FROM files WHERE rel_path = ?`)
    .get(relPath) as unknown as FileRawRow | undefined;
  return raw === undefined ? null : toFileRow(raw);
}

/**
 * 标记一个文件的符号已重建完成（02 §1.2 的 `index_state=2`）。
 *
 * 同时清 `dirty`：本次重建读的就是磁盘当前内容，之后 mtime/size 就是新的比对基准，
 * "疑似过期"已经没有意义。
 */
export function markFileIndexed(db: DbHandle, fileId: number, at: number): void {
  db.raw
    .prepare('UPDATE files SET index_state = ?, indexed_at = ?, dirty = 0 WHERE id = ?')
    .run(INDEX_STATE_INDEXED, at, fileId);
}

/**
 * 列出某仓库里所有"疑似过期"的文件（走 `ix_files_dirty` 部分索引，02 §1.9）。
 *
 * 给 `index/staleness.ts` 用：先按 `dirty=1` 缩小范围，再逐个 `stat` 比对，
 * 而不是对全部文件做 stat。
 */
export function listDirtyFiles(db: DbHandle, repoId: number): FileRow[] {
  const rows = db.raw
    .prepare(`SELECT ${FILE_COLUMNS} FROM files WHERE repo_id = ? AND dirty = 1 ORDER BY id ASC`)
    .all(repoId) as unknown as FileRawRow[];
  return rows.map(toFileRow);
}

/* ------------------------------ symbols ------------------------------ */

/** `symbols` 的一行（02 §1.3，18 列；字段命名与 `index/symboldb.ts` 的 `SymbolRow` 一致）。 */
export interface SymbolRow {
  id: number;
  fileId: number;
  uid: Uint8Array;
  gkey: Uint8Array;
  name: string;
  qualName: string | null;
  ordinal: number;
  lang: string;
  kind: number;
  signature: string | null;
  startLine: number;
  endLine: number;
  isDefinition: boolean;
  bodyHash: Uint8Array | null;
  contentKey: Uint8Array | null;
  documented: boolean;
  hoverCount: number;
  lastHoveredAt: number | null;
}

/**
 * `upsertSymbol` 的入参。
 *
 * **不含** `hoverCount` / `lastHoveredAt` / `documented` / `contentKey`：前两列归
 * `recordHover`，后两列归缓存层。重建索引的调用方拿不到、也不该改它们。
 */
export interface SymbolInput {
  fileId: number;
  uid: Uint8Array;
  gkey: Uint8Array;
  name: string;
  qualName?: string | null;
  ordinal: number;
  lang: string;
  kind: number;
  signature?: string | null;
  startLine: number;
  endLine: number;
  isDefinition?: boolean;
  bodyHash?: Uint8Array | null;
}

const SYMBOL_COLUMNS = [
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
].join(', ');

interface SymbolRawRow {
  id: number;
  file_id: number;
  uid: Uint8Array;
  gkey: Uint8Array;
  name: string;
  qual_name: string | null;
  ordinal: number;
  lang: string;
  kind: number;
  signature: string | null;
  start_line: number;
  end_line: number;
  is_definition: number;
  body_hash: Uint8Array | null;
  content_key: Uint8Array | null;
  documented: number;
  hover_count: number;
  last_hovered_at: number | null;
}

function toSymbolRow(row: SymbolRawRow): SymbolRow {
  return {
    id: row.id,
    fileId: row.file_id,
    uid: row.uid,
    gkey: row.gkey,
    name: row.name,
    qualName: row.qual_name,
    ordinal: row.ordinal,
    lang: row.lang,
    kind: row.kind,
    signature: row.signature,
    startLine: row.start_line,
    endLine: row.end_line,
    isDefinition: row.is_definition !== 0,
    bodyHash: row.body_hash,
    contentKey: row.content_key,
    documented: row.documented !== 0,
    hoverCount: row.hover_count,
    lastHoveredAt: row.last_hovered_at,
  };
}

/**
 * 写 / 更新一行符号（02 §1.3，**R3 硬约束**）。
 *
 * 唯一允许的写法是 `ON CONFLICT(uid) DO UPDATE`，**绝不使用 `INSERT OR REPLACE`**：
 * REPLACE 是 DELETE + INSERT，会触发 `layer_contents.symbol_uid` 的 `ON DELETE CASCADE`，
 * 把一个符号的全部缓存内容静默删光（02 §1.3 实测 30 行 → 0 行）。这不是性能选择，是
 * 数据安全约束；`test/unit/cache/sqlite-api.test.ts` 有回归断言。
 *
 * `DO UPDATE SET` 的列清单**刻意不含** `hover_count` / `last_hovered_at` /
 * `documented` / `content_key`：重建索引只负责符号的静态属性，悬停热度与缓存状态
 * 不能因一次重建归零（否则预热优先级退化为全 0，界面显示"未生成"）。
 *
 * 与 `index/symboldb.ts` 的 `upsertSymbol` 同一条 SQL：两处不能漂移，所以列清单
 * 在两边逐字一致（该模块为并行开发解耦自定义了 `SymbolDbLike`，尚未来得及改为
 * 调用本封装；行为必须相同）。
 */
export function upsertSymbol(db: DbHandle, input: SymbolInput): void {
  db.raw
    .prepare(
      `INSERT INTO symbols(
         file_id, uid, gkey, name, qual_name, ordinal, lang, kind, signature,
         start_line, end_line, is_definition, body_hash
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(uid) DO UPDATE SET
         file_id=excluded.file_id, gkey=excluded.gkey, name=excluded.name,
         qual_name=excluded.qual_name, ordinal=excluded.ordinal, lang=excluded.lang,
         kind=excluded.kind, signature=excluded.signature,
         start_line=excluded.start_line, end_line=excluded.end_line,
         is_definition=excluded.is_definition, body_hash=excluded.body_hash`,
    )
    .run(
      input.fileId,
      input.uid,
      input.gkey,
      input.name,
      input.qualName ?? null,
      input.ordinal,
      input.lang,
      input.kind,
      input.signature ?? null,
      input.startLine,
      input.endLine,
      input.isDefinition === true ? 1 : 0,
      input.bodyHash ?? null,
    );
}

/**
 * 悬停计数 +1 并记录时刻（02 §1.3：`hover_count` 是预热优先级的唯一真实信号）。
 *
 * 与 `upsertSymbol` 分开：这条语句只改两列，可以在悬停热路径上跑；
 * `upsertSymbol` 带 13 个参数、只该在重建索引时跑。`uid` 不存在时静默返回。
 */
export function recordHover(db: DbHandle, uid: Uint8Array, now: number): void {
  db.raw
    .prepare('UPDATE symbols SET hover_count = hover_count + 1, last_hovered_at = ? WHERE uid = ?')
    .run(now, uid);
}

/** 按 `uid` 读符号（走 `ux_symbols_uid`）。不存在返回 `null`，不抛错。 */
export function getSymbolByUid(db: DbHandle, uid: Uint8Array): SymbolRow | null {
  const raw = db.raw
    .prepare(`SELECT ${SYMBOL_COLUMNS} FROM symbols WHERE uid = ?`)
    .get(uid) as unknown as SymbolRawRow | undefined;
  return raw === undefined ? null : toSymbolRow(raw);
}

/**
 * 列出一个文件的全部符号，按 `start_line` 升序（走 `ix_symbols_file_line`，02 §1.9）。
 *
 * 打开文件时预热 L0（02 §6.2 的 W0/W1）就是从这里取符号清单。
 */
export function listSymbolsByFile(db: DbHandle, fileId: number): SymbolRow[] {
  const rows = db.raw
    .prepare(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols WHERE file_id = ? ORDER BY start_line ASC, id ASC`,
    )
    .all(fileId) as unknown as SymbolRawRow[];
  return rows.map(toSymbolRow);
}

/* --------------------------- chat_sessions --------------------------- */

/** `chat_sessions` 的一行（02 §1.6）。 */
export interface ChatSessionRow {
  id: number;
  /** 会话挂在哪个符号上；`null` 表示不挂符号（刻意不建外键：对话是用户资产）。 */
  symbolUid: Uint8Array | null;
  /** 从哪一层发起（通常 4=L4，从 L2/L3 点进来时是 2/3）。 */
  anchorLayer: number;
  title: string | null;
  model: string | null;
  createdAt: number;
  lastActiveAt: number;
  archived: boolean;
}

/** `chat_messages` 的一行（02 §1.6）。 */
export interface ChatMessageRow {
  id: number;
  sessionId: number;
  /** 0=user, 1=assistant, 2=system（注入了什么上下文，用于会话重放）。 */
  role: number;
  /** **压缩后**的内容字节。 */
  content: Uint8Array;
  enc: number;
  /** 仅 user 消息有；用于去重（连点两次"重试"不该产生两条一样的问题）。 */
  questionHash: Uint8Array | null;
  /** 分支对话的父消息；`ON DELETE SET NULL`。 */
  parentId: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
  latencyMs: number | null;
  createdAt: number;
}

/** `createChatSession` 的入参。 */
export interface ChatSessionInput {
  symbolUid: Uint8Array | null;
  title: string | null;
  model: string | null;
  /** 默认 `4`（与 DDL 的 `DEFAULT 4` 一致，02 §1.6）。 */
  anchorLayer?: number;
  now: number;
}

/** `appendChatMessage` 的入参。 */
export interface ChatMessageInput {
  sessionId: number;
  role: number;
  content: Uint8Array;
  enc?: number;
  questionHash?: Uint8Array | null;
  parentId?: number | null;
  tokensIn?: number | null;
  tokensOut?: number | null;
  latencyMs?: number | null;
  now: number;
}

const SESSION_COLUMNS = [
  'id',
  'symbol_uid',
  'anchor_layer',
  'title',
  'model',
  'created_at',
  'last_active_at',
  'archived',
].join(', ');

const MESSAGE_COLUMNS = [
  'id',
  'session_id',
  'role',
  'content',
  'enc',
  'question_hash',
  'parent_id',
  'tokens_in',
  'tokens_out',
  'latency_ms',
  'created_at',
].join(', ');

interface SessionRawRow {
  id: number;
  symbol_uid: Uint8Array | null;
  anchor_layer: number;
  title: string | null;
  model: string | null;
  created_at: number;
  last_active_at: number;
  archived: number;
}

interface MessageRawRow {
  id: number;
  session_id: number;
  role: number;
  content: Uint8Array;
  enc: number;
  question_hash: Uint8Array | null;
  parent_id: number | null;
  tokens_in: number | null;
  tokens_out: number | null;
  latency_ms: number | null;
  created_at: number;
}

function toSessionRow(row: SessionRawRow): ChatSessionRow {
  return {
    id: row.id,
    symbolUid: row.symbol_uid,
    anchorLayer: row.anchor_layer,
    title: row.title,
    model: row.model,
    createdAt: row.created_at,
    lastActiveAt: row.last_active_at,
    archived: row.archived !== 0,
  };
}

function toMessageRow(row: MessageRawRow): ChatMessageRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    enc: row.enc,
    questionHash: row.question_hash,
    parentId: row.parent_id,
    tokensIn: row.tokens_in,
    tokensOut: row.tokens_out,
    latencyMs: row.latency_ms,
    createdAt: row.created_at,
  };
}

/**
 * 新建一个追问会话，返回 `chat_sessions.id`（02 §1.6）。
 *
 * 为什么落在 SQLite 而不是内存：doc 03 §4.4 要求关窗后对话还在；`layer_contents`
 * 只存 L0–L2，L4 追问不走内容缓存，`chat_messages` 是它唯一的落点。
 * `created_at` 与 `last_active_at` 同取 `now`：新会话此刻既是创建时间也是最后活跃时间。
 */
export function createChatSession(db: DbHandle, input: ChatSessionInput): number {
  const result = db.raw
    .prepare(
      `INSERT INTO chat_sessions(symbol_uid, anchor_layer, title, model, created_at, last_active_at)
       VALUES (?,?,?,?,?,?)`,
    )
    .run(
      input.symbolUid,
      input.anchorLayer ?? 4,
      input.title,
      input.model,
      input.now,
      input.now,
    );
  return Number(result.lastInsertRowid);
}

/**
 * 追加一条消息，返回 `chat_messages.id`（02 §1.6）。
 *
 * 同一个事务里把会话的 `last_active_at` 推到 `now`：`findActiveSessionBySymbol` 与
 * `listSessionsBySymbol` 都按这一列排序（02 §1.9 的 `ix_sessions_uid`），不更新的话
 * "最近聊过的会话"会一直是创建时间最早的那个。
 *
 * `session_id` 是外键（`ON DELETE CASCADE`），会话不存在时插入直接抛错——静默接受一条
 * 无主消息只会制造更难排查的孤儿数据。
 */
export function appendChatMessage(db: DbHandle, input: ChatMessageInput): number {
  db.raw.exec('BEGIN IMMEDIATE');
  try {
    const result = db.raw
      .prepare(
        `INSERT INTO chat_messages(session_id, role, content, enc, question_hash,
           parent_id, tokens_in, tokens_out, latency_ms, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        input.sessionId,
        input.role,
        input.content,
        input.enc ?? 0,
        input.questionHash ?? null,
        input.parentId ?? null,
        input.tokensIn ?? null,
        input.tokensOut ?? null,
        input.latencyMs ?? null,
        input.now,
      );
    db.raw
      .prepare('UPDATE chat_sessions SET last_active_at = ? WHERE id = ?')
      .run(input.now, input.sessionId);
    db.raw.exec('COMMIT');
    return Number(result.lastInsertRowid);
  } catch (cause) {
    try {
      db.raw.exec('ROLLBACK');
    } catch {
      // 回滚失败时保留原始错误。
    }
    throw cause;
  }
}

/**
 * 按 `created_at, id` 正序列出会话的全部消息（02 §1.9 的 `ix_msgs_session`）。
 *
 * `id` 作第二排序键：同一毫秒写入的两条消息（批量回放/测试）也必须有稳定顺序，
 * 只按 `created_at` 排会让顺序依赖物理行序。
 */
export function listChatMessages(db: DbHandle, sessionId: number): ChatMessageRow[] {
  const rows = db.raw
    .prepare(
      `SELECT ${MESSAGE_COLUMNS} FROM chat_messages WHERE session_id = ?
        ORDER BY created_at ASC, id ASC`,
    )
    .all(sessionId) as unknown as MessageRawRow[];
  return rows.map(toMessageRow);
}

/**
 * 归档 / 取消归档一个会话（02 §1.6：孤儿会话按 `last_active_at` 归档，不随库失效）。
 *
 * 归档只是标记，不删消息：对话是用户资产，不是缓存。
 * 同时把 `last_active_at` 推到 `now`——归档本身就是一次用户动作，应参与"最近活跃"排序
 * （取消归档后它自然会回到列表前面）。
 */
export function setSessionArchived(
  db: DbHandle,
  sessionId: number,
  archived: boolean,
  now: number,
): void {
  db.raw
    .prepare('UPDATE chat_sessions SET archived = ?, last_active_at = ? WHERE id = ?')
    .run(archived ? 1 : 0, now, sessionId);
}

/**
 * 找一个符号下**未归档**的最新会话（02 §1.6 / §1.9 的 `ix_sessions_uid`）。
 *
 * 排序键 `last_active_at DESC, id DESC`：同一毫秒创建的两个会话也要有确定答案。
 * 没有未归档会话时返回 `null`（调用方据此新建）。
 */
export function findActiveSessionBySymbol(
  db: DbHandle,
  symbolUid: Uint8Array,
): ChatSessionRow | null {
  const raw = db.raw
    .prepare(
      `SELECT ${SESSION_COLUMNS} FROM chat_sessions
        WHERE symbol_uid = ? AND archived = 0
        ORDER BY last_active_at DESC, id DESC
        LIMIT 1`,
    )
    .get(symbolUid) as unknown as SessionRawRow | undefined;
  return raw === undefined ? null : toSessionRow(raw);
}

/**
 * 列出一个符号的全部会话（**含已归档**），按 `last_active_at` 倒序（02 §1.6）。
 *
 * 含归档是有意的：面板要能展示历史对话；归档只影响 `findActiveSessionBySymbol` 的选取。
 */
export function listSessionsBySymbol(db: DbHandle, symbolUid: Uint8Array): ChatSessionRow[] {
  const rows = db.raw
    .prepare(
      `SELECT ${SESSION_COLUMNS} FROM chat_sessions
        WHERE symbol_uid = ?
        ORDER BY last_active_at DESC, id DESC`,
    )
    .all(symbolUid) as unknown as SessionRawRow[];
  return rows.map(toSessionRow);
}
