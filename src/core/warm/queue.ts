/**
 * `warm_queue` 的读写（M4 预热队列）。
 *
 * 表结构的唯一来源：`docs/design/02-cache-and-data.md` §1.8（第 550–612 行）。
 * 本文件**逐字照抄** §1.8 的 DDL 与 §1.9 的三条索引，不新增列、不改列序。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 与派单接口的差异（02 为准，逐条见交付报告）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. `warm_queue` 的 `content_key` 是 `BLOB NOT NULL UNIQUE`（02:567），派单的入队
 *    入参没给它。**没有它这张表建不起来**（NOT NULL + UNIQUE），也做不到 §1.8 表里
 *    写明的「同一符号同一层只能有一条」。所以 `WarmEnqueueInput` 增加 `contentKey`。
 * 2. `warm_queue` **没有** `glossary_version` 列（02:566–580 共 14 列，逐列核对过）。
 *    术语表版本只通过 `content_key` 的第 9 段（02 §2.2）参与身份。故 `WarmTask`
 *    的 `glossaryVersion` 保留为 `number | null`，出队时**恒为 null**（不可知），
 *    不伪造。
 * 3. `warm_queue` **没有** `note` 列；「中止/跳过原因」在 02 里落 `warm_batch.note`
 *    （02:1718），单任务级别则是 `last_error`（02:578）。`WarmTask.note` 从
 *    `last_error` 读出，语义一致、无信息丢失。
 * 4. `state=3`（failed-final）在 02 §1.8 的取值表里（02:588），派单的
 *    `WarmState` 联合类型漏了它。本文件按 02 补齐：`retryLater` 在
 *    `attempts` 达到 3 时转 `state=3`（02:592），否则队列会被持续失败的符号永久堵住。
 *
 * 本文件属于 `src/core/**`：**不得 import `vscode`**，也不得直接 `import 'node:sqlite'`
 * （后者只允许在 `src/core/cache/sqlite.ts`，见 `test/unit/architecture.test.ts` 断言 3）。
 * 因此这里自己声明最小 DB 接口 `WarmDbLike`，由调用方把 `cache/sqlite.ts` 的连接传进来。
 * 这同时避免了与并行开发的 `cache/sqlite.ts` 在类型上耦合。
 */

/**
 * 本模块需要的最小 DB 能力。故意不 import `cache/sqlite.ts`，避免并行开发耦合。
 *
 * 形状按 `node:sqlite` 的 `DatabaseSync` / `StatementSync` 实测签名收敛
 * （Node v22.23.2：`run()` 返回 `{ lastInsertRowid, changes }`；`get()` 返回
 * 单行或 `undefined`；`all()` 返回数组，元素是 null-prototype 对象）。
 *
 * 两个签名细节必须是**最宽**的形状，否则真实连接装不进来（`tsc` 实测报
 * TS2322：`DatabaseSync` 不可赋值给 `WarmDbLike`）：
 * - `changes` 是 `number | bigint`（`@types/node` 声明如此，运行期总是 number）；
 * - `lastInsertRowid` 同理。本模块不使用它，但形状必须一致。
 * - `params` 收 `unknown` 而不是 `SQLInputValue`：本模块只传数字、字符串与
 *   `Uint8Array`，收窄到具体类型反而会让调用方额外断言。
 */
export interface WarmDbLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

/** 任务状态（02 §1.8 的 `state` 列取值表，第 588 行）。 */
export type WarmState = 0 | 1 | 2 | 3 | 4;

/** 要预热的层。L2/L3 不预热（02 §6.1 末段，第 1629 行），故只允许 L0/L1。 */
export type WarmLayer = 'L0' | 'L1';

/**
 * 优先级 W0–W7（02 §6.1 的表，第 1614–1621 行）。**数字小者先做**（02:590 的
 * `priority` 行：「默认 100 而不是 0：新增的、未经评估的入队项应该排在已知重要的项后面」）。
 */
export type WarmPriority = 0 | 10 | 20 | 40 | 60 | 80 | 100 | 150;

/** W0–W7 的具名常量：调用方不要手写裸数字（写错不会报错，只会静默换优先级）。 */
export const WARM_PRIORITY = Object.freeze({
  /** 当前文件的所有符号（L0） */
  W0: 0,
  /** 当前文件的符号（L1） */
  W1: 10,
  /** 光标所在符号（L0+L1） */
  W2: 20,
  /** 最近 20 个打开过的文件的符号（L0） */
  W3: 40,
  /** `hover_count > 0` 的符号（任意层） */
  W4: 60,
  /** 最近 2,000 commit 触及的 top-100 文件（L0） */
  W5: 80,
  /** 公开接口目录（`interfaces/` `include/` `kits/`）的符号 */
  W6: 100,
  /** 其余已索引符号（L0） */
  W7: 150,
} as const satisfies Readonly<Record<string, WarmPriority>>);

/**
 * `attempts` 达到这个值就转 `state=3` 不再重试（02 §1.8 的 `attempts` 行，第 592 行：
 * 「网关 429 或模型持续失败时不能让队列永远堵着」）。
 */
export const WARM_MAX_ATTEMPTS = 3;

/** 一条预热任务（出队后交给 `WarmScheduler` 的形状）。 */
export interface WarmTask {
  id: number;
  /** `content_key`（32 字符小写 hex）。02:567 存 BLOB(16)，对外用 hex 便于日志与比较。 */
  contentKey: string;
  /** 符号唯一标识（32 字符小写 hex）。02 §1.8 的 `symbol_uid BLOB`。 */
  symbolUid: string;
  /** 要预热的层：`'L0'` | `'L1'`（列值是 0 / 1，见 02 §1.4 的 `layer` 取值）。 */
  layer: WarmLayer;
  priority: WarmPriority;
  /** 入队当时的 `prompt_version`（出队必须校验，02 §6.4 第 1716 行）。 */
  promptVersion: number;
  /**
   * 入队当时的 `glossary_version`。
   *
   * **02 §1.8 没有这一列**（见文件头第 2 条），术语表版本只编码在 `content_key` 里，
   * 无法从行反解，所以出队时恒为 `null`。字段保留是为了让调用方看得到「这个值不可信」，
   * 而不是给一个会让人误以为准确的 0。
   */
  glossaryVersion: number | null;
  state: WarmState;
  /** 租约到期时刻（毫秒）。未租时为 `null`，这里归一成 0。 */
  leaseUntil: number;
  nextAttemptAt: number;
  attempts: number;
  /** 中止/跳过原因。02 的列名是 `last_error`（02:578），语义同 `warm_batch.note`。 */
  note: string | null;
}

/**
 * 入队入参。`contentKey` 由调用方算（02 §1.8 的 `content_key` 行：「**在入队时就算好
 * key**，不是入队时存符号再在出队时算」——这样出队不用读源码算 hash，也不会重复入队）。
 */
export interface WarmEnqueueInput {
  /** 32 字符 hex 的 `content_key`（02 §2.2 的十段公式结果）。 */
  contentKey: string;
  /** 32 字符 hex 的符号 uid（02 §1.3 的 `uid` 公式结果）。 */
  symbolUid: string;
  layer: WarmLayer;
  priority: WarmPriority;
  /** 该层**入队当时**的 prompt 版本快照（02:576 的 `prompt_version` 行）。 */
  promptVersion: number;
  /**
   * 术语表版本。**不落库**（02 §1.8 无此列），仅供调用方算 `contentKey` 时对照；
   * 传了也不会被本模块使用，保留是为了让入队点能自证「这个 key 是哪个术语表版本算的」。
   */
  glossaryVersion?: number;
}

/** 队列统计（状态栏「预热: 1,234 / 4,966 (25%)」与 `/诊断` 用）。 */
export interface WarmQueueStats {
  pending: number;
  leased: number;
  done: number;
  skipped: number;
  /**
   * 参与进度的总行数 = pending + leased + done + skipped。
   *
   * **不含 `state=3`（failed-final）**：02 §1.8 第 595–609 行要求这类行在 `warm_batch`
   * 结束后归档并 `DELETE`，它们不属于「这批还要做多少」的分母。
   */
  total: number;
}

/** 列名 → 值的通用行形状。`node:sqlite` 返回 null-prototype 对象，直接当普通对象读。 */
type Row = Record<string, unknown>;

/* ------------------------------------------------------------------ */
/* 一、建表（02 §1.8 + §1.9）                                           */
/* ------------------------------------------------------------------ */

/**
 * §1.8 的两张表 DDL，**逐字照抄**（第 553–580 行）。
 *
 * `warm_batch` 必须一起建：`warm_queue.batch_id` 有
 * `REFERENCES warm_batch(id)`（02:575），而 SQLite 在 **prepare 期**就要求被引用表
 * 存在——实测只建 `warm_queue` 时第一条 INSERT 直接报 `no such table: main.warm_batch`。
 */
const WARM_TABLE_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS warm_batch (
  id          INTEGER PRIMARY KEY,
  scope       TEXT    NOT NULL,
  scope_arg   TEXT,
  state       INTEGER NOT NULL DEFAULT 0,
  total       INTEGER NOT NULL DEFAULT 0,
  done        INTEGER NOT NULL DEFAULT 0,
  failed      INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  finished_at INTEGER,
  note        TEXT
) STRICT`,

  `CREATE TABLE IF NOT EXISTS warm_queue (
  id              INTEGER PRIMARY KEY,
  content_key     BLOB    NOT NULL UNIQUE,
  symbol_uid      BLOB    NOT NULL,
  layer           INTEGER NOT NULL,
  prompt_version  INTEGER NOT NULL,
  priority        INTEGER NOT NULL DEFAULT 100,
  state           INTEGER NOT NULL DEFAULT 0,
  attempts        INTEGER NOT NULL DEFAULT 0,
  batch_id        INTEGER REFERENCES warm_batch(id) ON DELETE SET NULL,
  lease_until     INTEGER,
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
) STRICT`,

  // §1.9 的三条 warm_queue 索引（第 259–261 行）。列序是实测选出来的，不要"优化"。
  'CREATE INDEX IF NOT EXISTS ix_wq_pick  ON warm_queue(state, priority, id)',
  'CREATE INDEX IF NOT EXISTS ix_wq_lease ON warm_queue(lease_until) WHERE state = 1',
  'CREATE INDEX IF NOT EXISTS ix_wq_batch ON warm_queue(batch_id) WHERE batch_id IS NOT NULL',
];

/**
 * 建表（幂等）。真实库里 `cache/schema.ts` 已经建过同样的表，这里全是
 * `IF NOT EXISTS`，no-op；单测里可以直接拿一个空库调用它。
 *
 * 建索引与建表分开执行（不在同一条 `exec` 里），便于将来按名字 drop / recreate。
 */
export function ensureWarmQueueTable(db: WarmDbLike): void {
  for (const sql of WARM_TABLE_DDL) db.exec(sql);
}

/* ------------------------------------------------------------------ */
/* 二、BLOB ↔ hex                                                      */
/* ------------------------------------------------------------------ */

/** 16 字节 BLOB 的 hex 形态：32 个十六进制字符。 */
const HEX_32 = /^[0-9a-fA-F]{32}$/;

/**
 * hex → BLOB。
 *
 * 必须显式校验：`Buffer.from('zz', 'hex')` 对非法输入**静默丢弃**（返回空 buffer），
 * 而 `content_key` 是 UNIQUE 主键——空 buffer 会让所有非法 key 撞成同一条，
 * 表现为"只入队了一个任务"。这类静默错误在缓存库里代价极高（02 §1.1 的 `STRICT`
 * 理由同源：宁可在入口抛错）。
 */
function hexToBlob(hex: string, field: string): Uint8Array {
  if (!HEX_32.test(hex)) {
    throw new RangeError(`${field} 必须是 32 个十六进制字符（16 字节 BLOB），实际是 ${JSON.stringify(hex)}`);
  }
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

/** BLOB → 小写 hex。`node:sqlite` 返回 `Uint8Array`；兼容 Buffer 与意外拿到字符串的情况。 */
function blobToHex(value: unknown, field: string): string {
  if (typeof value === 'string') return value.toLowerCase();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  throw new TypeError(`warm_queue.${field} 应的 BLOB 实际是 ${describe(value)}`);
}

/** 只用于报错消息，不参与逻辑。 */
function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/** 一层薄校验：把 `unknown` 收窄成行对象，读列时再逐列校验类型。 */
function asRow(value: unknown, context: string): Row {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError(`${context}：期望一行对象，实际是 ${describe(value)}`);
  }
  return value as Row;
}

function readInt(row: Row, column: string): number {
  const value = row[column];
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  throw new TypeError(`warm_queue.${column} 应为 INTEGER，实际是 ${describe(value)}`);
}

function readIntOrNull(row: Row, column: string): number | null {
  return row[column] === null || row[column] === undefined ? null : readInt(row, column);
}

function readTextOrNull(row: Row, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  throw new TypeError(`warm_queue.${column} 应为 TEXT，实际是 ${describe(value)}`);
}

/**
 * 列值 → `layer`。只接受 0 / 1。
 *
 * 2 / 3 直接抛：02 §6.1 末段（第 1629 行）明写 L2/L3 **不预热**，出现这种行说明
 * 入队点写错了。宁可让它当场炸，也不要静默产出"预热了 L2"的账单。
 */
function readLayer(row: Row): WarmLayer {
  const layer = readInt(row, 'layer');
  if (layer === 0) return 'L0';
  if (layer === 1) return 'L1';
  throw new RangeError(`warm_queue.layer 只允许 0(L0) / 1(L1)（02 §6.1 不预热 L2/L3），实际是 ${layer}`);
}

/** `layer` → 列值。 */
function layerToInt(layer: WarmLayer): number {
  return layer === 'L0' ? 0 : 1;
}

/** 库行 → `WarmTask`（列名 snake_case，字段 camelCase，1:1 映射，不做任何加工）。 */
function mapRow(raw: unknown): WarmTask {
  const row = asRow(raw, 'warm_queue 行');
  return {
    id: readInt(row, 'id'),
    contentKey: blobToHex(row['content_key'], 'content_key'),
    symbolUid: blobToHex(row['symbol_uid'], 'symbol_uid'),
    layer: readLayer(row),
    priority: readInt(row, 'priority') as WarmPriority,
    promptVersion: readInt(row, 'prompt_version'),
    // 02 §1.8 无 glossary_version 列，见文件头第 2 条。
    glossaryVersion: null,
    state: readInt(row, 'state') as WarmState,
    leaseUntil: readIntOrNull(row, 'lease_until') ?? 0,
    nextAttemptAt: readInt(row, 'next_attempt_at'),
    attempts: readInt(row, 'attempts'),
    note: readTextOrNull(row, 'last_error'),
  };
}

/* ------------------------------------------------------------------ */
/* 三、入队                                                            */
/* ------------------------------------------------------------------ */

/**
 * 入队。返回**实际新插入**的行数。
 *
 * 去重的两个判据（缺一不可）：
 * 1. `content_key` UNIQUE（02 §1.8 的 UNIQUE 约束本身）——同 key 重复入队直接
 *    `DO NOTHING`，这条是 02 明写的。
 * 2. 同 `(symbol_uid, layer)` 且**同 `prompt_version`** 的 pending 行已存在时不再入队。
 *    派单要求「同 (symbolUid, layer) 且 state 为 0 的不重复入队」，但**不能**把
 *    `prompt_version` 去掉：02 §1.4 明写「同一个符号的同一层，在不同 prompt_version 下
 *    可以有**多份**内容共存」。若旧版本 pending 行把新版本任务顶掉，出队时旧行会按
 *    02 §6.4（第 1716 行）被判 `prompt-version-mismatch` 跳过，真正需要的任务反而丢了。
 *
 * `next_attempt_at` 置为 `nowMs`：刚入队的任务立即可取（02:577 的语义）。
 */
export function enqueue(db: WarmDbLike, tasks: readonly WarmEnqueueInput[], nowMs: number): number {
  if (tasks.length === 0) return 0;

  // `INSERT ... SELECT ... WHERE NOT EXISTS`：把"同符号同层同版本的 pending 行"判断
  // 与插入合成一条语句，避免「先 SELECT 再 INSERT」在两个窗口并发时同时通过检查。
  const statement = db.prepare(
    `INSERT INTO warm_queue (
       content_key, symbol_uid, layer, prompt_version, priority,
       state, attempts, lease_until, next_attempt_at, last_error, created_at, updated_at
     )
     SELECT ?, ?, ?, ?, ?, 0, 0, NULL, ?, NULL, ?, ?
     WHERE NOT EXISTS (
       SELECT 1 FROM warm_queue
       WHERE symbol_uid = ? AND layer = ? AND prompt_version = ? AND state = 0
     )
     ON CONFLICT(content_key) DO NOTHING`,
  );

  let inserted = 0;
  for (const task of tasks) {
    const layer = layerToInt(task.layer);
    const result = statement.run(
      hexToBlob(task.contentKey, 'contentKey'),
      hexToBlob(task.symbolUid, 'symbolUid'),
      layer,
      task.promptVersion,
      task.priority,
      nowMs, // next_attempt_at
      nowMs, // created_at
      nowMs, // updated_at
      hexToBlob(task.symbolUid, 'symbolUid'),
      layer,
      task.promptVersion,
    );
    // `run().changes` 是 number（node:sqlite 实测）；bigint 分支只是接口上的保守声明。
    inserted += typeof result.changes === 'number' ? result.changes : Number(result.changes);
  }
  return inserted;
}

/* ------------------------------------------------------------------ */
/* 四、租约（02 §6.4，第 1690–1706 行）                                 */
/* ------------------------------------------------------------------ */

/**
 * 租一批任务。**必须是"一条带 RETURNING 的 UPDATE"**。
 *
 * 02 §6.4 第 1 步的 SQL 形状（第 1690–1696 行）逐字照抄。为什么不能先 `SELECT` 再
 * `UPDATE`：两个 VS Code 窗口同时出队时，两侧的 SELECT 会看到同一批 `state=0` 的行，
 * 于是同一个符号被两个窗口各请求一次——02 §6.4（第 1689 行）把这种重复称为"重复计费"，
 * 也是它用租约而不是"启动时全量重置"的原因。`AND state = 0` 这一句是并发安全的
 * 关键：SQLite 的 UPDATE 持写锁，第二个 writer 的同一批 UPDATE 会因 `state != 0`
 * 匹配 0 行。
 *
 * `ORDER BY priority, id` 走 `ix_wq_pick`（02 §1.9 第 655 行）。
 */
export function leaseBatch(db: WarmDbLike, limit: number, leaseMs: number, nowMs: number): WarmTask[] {
  if (limit <= 0) return [];
  const rows = db
    .prepare(
      `UPDATE warm_queue
          SET state = 1, lease_until = ?, updated_at = ?
        WHERE id IN (
          SELECT id FROM warm_queue
           WHERE state = 0 AND next_attempt_at <= ?
           ORDER BY priority, id
           LIMIT ?
        )
          AND state = 0
        RETURNING *`,
    )
    .all(nowMs + leaseMs, nowMs, nowMs, limit);

  // RETURNING 的行序不保证与子查询的 ORDER BY 一致（SQLite 未承诺），
  // 调度器依赖「先做高优先级」，所以这里再排一次，结果确定、可复现。
  return rows
    .map(mapRow)
    .sort((a, b) => (a.priority === b.priority ? a.id - b.id : a.priority - b.priority));
}

/** 续租（心跳，每 30s 一次，02 §6.4 第 2 步 / 第 1698 行）。返回实际续到的行数。 */
export function renewLease(db: WarmDbLike, ids: readonly number[], leaseMs: number, nowMs: number): number {
  if (ids.length === 0) return 0;
  const placeholders = ids.map(() => '?').join(', ');
  const result = db
    .prepare(`UPDATE warm_queue SET lease_until = ?, updated_at = ? WHERE state = 1 AND id IN (${placeholders})`)
    .run(nowMs + leaseMs, nowMs, ...ids);
  return typeof result.changes === 'number' ? result.changes : Number(result.changes);
}

/**
 * 完成（`state=2`）。
 *
 * 02 §6.4 第 3 步（第 1700 行）：「完成：UPDATE state=2, 写入 layer_contents（**同一事务**）」。
 * 内容写入不归本模块——调用方在自己的事务里先写 `layer_contents` 再调本函数，
 * 或者把两者包在同一个 `BEGIN`/`COMMIT` 里。这里只碰 `warm_queue` 一行。
 */
export function complete(db: WarmDbLike, ids: readonly number[], nowMs: number): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(', ');
  db.prepare(
    `UPDATE warm_queue SET state = 2, lease_until = NULL, updated_at = ? WHERE id IN (${placeholders})`,
  ).run(nowMs, ...ids);
}

/**
 * 跳过（`state=4`）。`note` 写进 `last_error`（02 的列名，见文件头第 3 条）。
 *
 * `state=4` 的语义是"不需要再请求"，两个来源共用这个值（02:1716）：
 * `'already-cached'`（内容已在）与 `'prompt-version-mismatch'`（版本不符）。
 */
export function skip(db: WarmDbLike, ids: readonly number[], note: string, nowMs: number): void {
  if (ids.length === 0) return;
  const placeholders = ids.map(() => '?').join(', ');
  db.prepare(
    `UPDATE warm_queue SET state = 4, lease_until = NULL, last_error = ?, updated_at = ? WHERE id IN (${placeholders})`,
  ).run(note, nowMs, ...ids);
}

/**
 * 失败重试：`attempts + 1`，`next_attempt_at` 按调用方给的退避往后推。
 *
 * 转 `state=3`（failed-final）的条件按 02 §1.8 第 592 行：「`attempts` 达到 3 就转
 * `state=3`，不再重试」。退避时长由调用方算（指数退避是调度器的策略，不是存储层的），
 * 存储层只负责"把这次失败记下来"。
 *
 * `last_error` 不动：失败原因由调用方在事件里带上，这里若覆盖成空串会抹掉上一次
 * `skip` 写入的原因。需要记录具体错误时调用方另行写入。
 */
export function retryLater(db: WarmDbLike, id: number, backoffMs: number, nowMs: number): void {
  db.prepare(
    `UPDATE warm_queue
        SET attempts = attempts + 1,
            state = CASE WHEN attempts + 1 >= ? THEN 3 ELSE 0 END,
            lease_until = NULL,
            next_attempt_at = ?,
            updated_at = ?
      WHERE id = ?`,
  ).run(WARM_MAX_ATTEMPTS, nowMs + Math.max(0, backoffMs), nowMs, id);
}

/**
 * 回收孤儿：`state=1` 且 `lease_until < now` → `state=0`（02 §6.4 第 5 步，第 1704 行）。
 *
 * 返回回收数。注意「<」不是「<=」：租约期内（含恰好到期这一毫秒）仍归原所有者，
 * 这是 02 用租约代替"启动时全量重置"的全部意义（第 1708–1712 行：重置会把另一个
 * 窗口正在执行的任务也重置，导致重复请求）。
 */
export function reclaimOrphans(db: WarmDbLike, nowMs: number): number {
  const result = db
    .prepare(
      `UPDATE warm_queue
          SET state = 0, lease_until = NULL, updated_at = ?
        WHERE state = 1 AND lease_until < ?`,
    )
    .run(nowMs, nowMs);
  return typeof result.changes === 'number' ? result.changes : Number(result.changes);
}

/* ------------------------------------------------------------------ */
/* 五、统计                                                            */
/* ------------------------------------------------------------------ */

/** 按状态计数。一次 `GROUP BY`，走 `ix_wq_pick` 的前缀（`state` 是第一列）。 */
export function queueStats(db: WarmDbLike): WarmQueueStats {
  const rows = db.prepare('SELECT state AS state, count(*) AS n FROM warm_queue GROUP BY state').all();
  let pending = 0;
  let leased = 0;
  let done = 0;
  let skipped = 0;

  for (const raw of rows) {
    const row = asRow(raw, 'queueStats 行');
    const state = readInt(row, 'state');
    const count = readInt(row, 'n');
    switch (state) {
      case 0:
        pending = count;
        break;
      case 1:
        leased = count;
        break;
      case 2:
        done = count;
        break;
      case 4:
        skipped = count;
        break;
      default:
        // state=3（failed-final）不进分母，见 `WarmQueueStats.total` 的说明。
        break;
    }
  }

  return { pending, leased, done, skipped, total: pending + leased + done + skipped };
}
