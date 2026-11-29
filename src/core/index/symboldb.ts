/**
 * `symbols` 表的读写封装（M4）。
 *
 * 设计依据（唯一权威，本文不另立 schema）：
 * - 表结构：`docs/design/02-cache-and-data.md` §1.3（`symbols`，18 列 STRICT）；
 * - 索引：`02` §1.9（`ux_symbols_uid`、`ix_symbols_file_line` …）；
 * - 悬停定位口径：`04` §3.3.4（`file_id + start_line`，取 `start_line` 最大者）；
 * - `meta` 表：`02` §1.1。
 *
 * **依赖注入而不是直接 import `cache/sqlite.ts`**：`cache/sqlite.ts` 与本文档同期
 * 由另一条工作线实现，本模块只需要「能执行 SQL 的最小能力」，因此自定义
 * `SymbolDbLike` 接口由调用方注入（CLI 用 `node:sqlite` 的 `DatabaseSync`，
 * 单测同样）。这样两边的编译不互相牵连，也不会出现第二套连接配置。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`。
 */

/**
 * 本模块需要的最小 DB 能力，故意不 import `cache/sqlite.ts`，避免并行开发的编译耦合。
 *
 * 与 `node:sqlite` 的 `DatabaseSync` / `StatementSync` 形状一致（实测 Node v22.23.2）：
 * `run()` 返回 `{ changes, lastInsertRowid }`，`get()` 返回 `undefined` 或一行，
 * `all()` 返回行数组；BLOB 列读出为 `Uint8Array`。
 */
export interface SymbolDbLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
  close(): void;
}

/**
 * `symbols` 的一行（`02` §1.3 的 18 列，去掉自增 `id` 之外的列名一一对应）。
 *
 * 三处命名与列名的换算（读代码时最容易对不上）：
 * - `qualName` ↔ `qual_name`，`fileId` ↔ `file_id`，`startLine` ↔ `start_line`，
 *   `endLine` ↔ `end_line`，`isDefinition` ↔ `is_definition`，`bodyHash` ↔ `body_hash`，
 *   `contentKey` ↔ `content_key`，`hoverCount` ↔ `hover_count`，
 *   `lastHoveredAt` ↔ `last_hovered_at`。
 */
export interface SymbolRow {
  id: number;
  fileId: number;
  /** `sha256(rel_path ‖ 0x1F ‖ qual_seg ‖ 0x1F ‖ ordinal ‖ 0x1F ‖ lang)[0..16]`（02 §1.3）。 */
  uid: Uint8Array;
  /** `sha256(qual_seg ‖ 0x1F ‖ ordinal ‖ 0x1F ‖ lang)[0..16]`（02 §1.3），**不唯一**。 */
  gkey: Uint8Array;
  name: string;
  qualName: string | null;
  ordinal: number;
  lang: string;
  /** 02 §1.10 冻结的整数枚举：0=function/method … 10=field。 */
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

/** 所有列。SQL 里显式列名而不是 `SELECT *`：列序变化时不会静默错位。 */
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

/**
 * 把 SQLite 读出的值收窄成 `Record<string, unknown>`。
 *
 * `node:sqlite` 的 `get()` 返回 `undefined` 或一个 null-prototype 对象；类型声明里是
 * `Record<string, SQLOutputValue>`，但本模块只依赖 `SymbolDbLike`，拿到的是 `unknown`。
 * 不写 `any`，用一次 `typeof` 判据把非对象挡掉。
 */
function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('期望数据库返回一行对象，实际不是对象');
  }
  return value as Record<string, unknown>;
}

/** BLOB 列读出应为 `Uint8Array`（`node:sqlite` 实测如此）。 */
function readBlob(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  throw new TypeError(`期望 BLOB 列读出 Uint8Array，实际是 ${typeof value}`);
}

/** 可空 BLOB。 */
function readNullableBlob(value: unknown): Uint8Array | null {
  return value === null || value === undefined ? null : readBlob(value);
}

/** INTEGER 列：`node:sqlite` 在安全整数范围内给 `number`，超出给 `bigint`。 */
function readInteger(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new TypeError(`期望 INTEGER 列读出 number/bigint，实际是 ${typeof value}`);
}

function readNullableInteger(value: unknown): number | null {
  return value === null || value === undefined ? null : readInteger(value);
}

/** TEXT NOT NULL。 */
function readText(value: unknown): string {
  if (typeof value === 'string') return value;
  throw new TypeError(`期望 TEXT 列读出 string，实际是 ${typeof value}`);
}

function readNullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : readText(value);
}

/** 一行 → `SymbolRow`（列名 → 字段名的唯一换算点）。 */
function toSymbolRow(raw: unknown): SymbolRow {
  const row = asRecord(raw);
  return {
    id: readInteger(row['id']),
    fileId: readInteger(row['file_id']),
    uid: readBlob(row['uid']),
    gkey: readBlob(row['gkey']),
    name: readText(row['name']),
    qualName: readNullableText(row['qual_name']),
    ordinal: readInteger(row['ordinal']),
    lang: readText(row['lang']),
    kind: readInteger(row['kind']),
    signature: readNullableText(row['signature']),
    startLine: readInteger(row['start_line']),
    endLine: readInteger(row['end_line']),
    isDefinition: readInteger(row['is_definition']) !== 0,
    bodyHash: readNullableBlob(row['body_hash']),
    contentKey: readNullableBlob(row['content_key']),
    documented: readInteger(row['documented']) !== 0,
    hoverCount: readInteger(row['hover_count']),
    lastHoveredAt: readNullableInteger(row['last_hovered_at']),
  };
}

/**
 * 给定 `file_id` + 行号，找**包含该行**的符号。
 *
 * 走 `ix_symbols_file_line`（`02` §1.9：(file_id, start_line)），多命中时取
 * `start_line` 最大的——即最内层的那个（类里的方法盖过类本身）。
 *
 * 为什么要额外判 `end_line >= line`：`start_line` 排序能保证"最内层"，但一个
 * `start_line` 更靠后、却已经不覆盖该行的符号（例如方法体结束之后的空行）不该被
 * 当成命中。两条件同时成立才返回，找不到返回 `null`（04 §7.7：宁可 null 不要猜）。
 */
export function findSymbolAtLine(
  db: SymbolDbLike,
  fileId: number,
  line: number,
): SymbolRow | null {
  const raw = db
    .prepare(
      `SELECT ${SYMBOL_COLUMNS} FROM symbols
        WHERE file_id = ? AND start_line <= ? AND end_line >= ?
        ORDER BY start_line DESC
        LIMIT 1`,
    )
    .get(fileId, line, line);
  return raw === undefined || raw === null ? null : toSymbolRow(raw);
}

/**
 * upsert 一行的 SQL（`02` §1.3 的 R3 硬约束：**只允许** `ON CONFLICT(uid) DO UPDATE`）。
 *
 * 两条不可动的边界：
 * 1. **禁止 `INSERT OR REPLACE`**。SQLite 的 REPLACE 在唯一约束冲突时先 DELETE 旧行
 *    再 INSERT，而 `layer_contents.symbol_uid REFERENCES symbols(uid) ON DELETE CASCADE`
 *    → 更新一个符号的元数据会把它的全部缓存内容级联删掉。实测（02 §1.3 R3）：
 *    `layer_contents` 30 行 → 0 行；换成 `ON CONFLICT(uid) DO UPDATE` 后 30 → 30。
 * 2. **DO UPDATE SET 不碰 `documented` / `hover_count` / `last_hovered_at` /
 *    `content_key`**：这四列是"缓存状态"，由悬停与缓存层维护，重建索引不能把它们
 *    重置——否则用户会看到解释"突然变成未生成"。这也是 §1.3 给出的 SET 列表。
 */
export const UPSERT_SYMBOL_SQL = `INSERT INTO symbols(
    file_id, uid, gkey, name, qual_name, ordinal, lang, kind, signature,
    start_line, end_line, is_definition, body_hash
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT(uid) DO UPDATE SET
    file_id=excluded.file_id, gkey=excluded.gkey, name=excluded.name,
    qual_name=excluded.qual_name, ordinal=excluded.ordinal, lang=excluded.lang,
    kind=excluded.kind, signature=excluded.signature,
    start_line=excluded.start_line, end_line=excluded.end_line,
    is_definition=excluded.is_definition, body_hash=excluded.body_hash`;

/**
 * 写一行符号。`uid` 冲突时按 `UPSERT_SYMBOL_SQL` 更新，**不级联删内容**。
 *
 * `contentKey` / `documented` / `hoverCount` / `lastHoveredAt` 不在 INSERT 的列里：
 * 新行取表默认值（NULL / 0 / 0 / NULL），冲突时保持库里的现值（见上一条说明）。
 */
export function upsertSymbol(db: SymbolDbLike, row: Omit<SymbolRow, 'id'>): void {
  db.prepare(UPSERT_SYMBOL_SQL).run(
    row.fileId,
    row.uid,
    row.gkey,
    row.name,
    row.qualName,
    row.ordinal,
    row.lang,
    row.kind,
    row.signature,
    row.startLine,
    row.endLine,
    row.isDefinition ? 1 : 0,
    row.bodyHash,
  );
}

/**
 * 悬停计数 +1，并记录最近悬停时间（`02` §1.3：`hover_count` 是预热优先级的唯一真实信号）。
 *
 * `uid` 不存在时 `changes === 0`，静默返回——悬停路径不该因为"索引里没有这个符号"
 * 而抛错（那属于 04 §7.3.3 的"符号不在索引里"正常分支）。
 */
export function bumpHoverCount(db: SymbolDbLike, uid: Uint8Array, nowMs: number): void {
  db.prepare('UPDATE symbols SET hover_count = hover_count + 1, last_hovered_at = ? WHERE uid = ?').run(
    nowMs,
    uid,
  );
}

/** 读 `meta` 的一行（`02` §1.1）；不存在返回 `null`（不抛错）。 */
export function getMeta(db: SymbolDbLike, key: string): string | null {
  const raw = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  if (raw === undefined || raw === null) return null;
  return readText(asRecord(raw)['value']);
}

/**
 * 写 `meta` 的一行。
 *
 * 用 `ON CONFLICT(key) DO UPDATE`：`meta` 是 `WITHOUT ROWID` + 主键表，`INSERT OR
 * REPLACE` 在这里没有 CASCADE 风险（没有子表引用 meta），但保持与 `symbols` 同一种
 * 写法，让"本模块不出现 REPLACE"成为一条可以用 grep 验证的规则。
 */
export function setMeta(db: SymbolDbLike, key: string, value: string, nowMs: number): void {
  db.prepare(
    `INSERT INTO meta(key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, nowMs);
}
