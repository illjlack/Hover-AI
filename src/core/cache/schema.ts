/**
 * SQLite schema 的唯一来源：连接级 PRAGMA、全部 DDL、`meta` 初始行与数据版本号。
 *
 * 规格依据（唯一权威，本文件逐字落成常量，**不要在任何别处重写一份 DDL**）：
 * `docs/design/02-cache-and-data.md`
 *   - §1.0 连接级 PRAGMA 与建库前置（顺序有意义）
 *   - §1.1 `meta`、§1.2 `repo`/`files`、§1.3 `symbols`、§1.4 `layer_contents`
 *   - §1.5 ~ §1.8（`symbol_edges` / `chat_*` / `glossary` / `warm_*`，同属 §1 的表结构）
 *   - §1.9 索引
 *   - §8.1 版本号（`user_version` / `meta.schema_version` / `meta.key_version` 三层）
 *
 * 本文件属于 `src/core/**`：不得 import `vscode`，也不得 import `node:sqlite`
 * （运行时只允许出现在 `cache/sqlite.ts`，见 `test/unit/architecture.test.ts`）。
 */

/**
 * 本插件库的 `application_id`（02 §1.0）。
 *
 * **字节分解（写清楚是为了防止 02-P2-4 那类注释错误重演）**：
 * `1213415745 = 0x48534141`，四个字节依次是
 * `0x48 = 'H'`、`0x53 = 'S'`、`0x41 = 'A'`、`0x41 = 'A'` → **`'HSAA'`**。
 * 初稿注释写的 `0x48564941 = 'HVIA'` 是错的；**常量不改**（改了会让已经建好的库
 * 被判定成"不是本插件的库"），只把注释钉死。读写必须一致，否则 §8.2 的
 * "检 `application_id` 识别本插件库"就失去可核对性。
 * 若将来确实要改成 `'HVIA'`（`0x48564941 = 1213614913`），必须同时走 02 §8 的迁移
 * 流程，并按旧值识别老库。
 */
export const APPLICATION_ID = 1213415745;

/**
 * DDL 版本（02 §8.1）。数的是**表结构**，不是 key 公式。
 * `meta.schema_version` 是它的冗余副本，迁移时两处一起改。
 */
export const SCHEMA_VERSION = 1;

/**
 * 连接级 PRAGMA（02 §1.0）。**顺序有意义，照抄，不要重排**。
 *
 * 为什么是这几条（逐条理由，来自 02 §1.0 的实测表）：
 * - `application_id`：`globalStorage` 里有别的扩展的 `.db`（实测存在 `agent-host.db`）。
 *   没有它，插件误开别人的库只会得到 "file is not a database" 或更糟——静默操作别人的数据。
 * - `user_version`：零成本的 schema 版本位，不需要先建表就能读，供 §8.1 迁移判定。
 * - `journal_mode=WAL`：读不阻塞写、写不阻塞读。预热在后台写、悬停在前台读，二者必须并发。
 * - `synchronous=NORMAL`：WAL 下保证**不损坏**（不保证断电不丢最后几个事务）。缓存可重建，
 *   不值得为它付每次 fsync。实测 500 行 0.76–1.43ms，60,000 行 139ms（后者只能在 CLI 建库进程里做）。
 * - `foreign_keys=ON`：`symbols → files`、`layer_contents → symbols` 的 `ON DELETE CASCADE`
 *   是整个失效策略的基础。**这一行是"断言"不是"开关"**：实测 `node:sqlite` 的 `DatabaseSync`
 *   默认就是 ON（Node v22.23.2 / v24.22.1 新建库回读都是 1；传 `{enableForeignKeyConstraints:false}`
 *   才变 0 且 CASCADE 立即失效）。写它是为了回读校验 + 防止未来 Node 改默认值。
 * - `busy_timeout=3000`：两个 VS Code 窗口共用一个 `globalStorage` 时会争写；实测第二个 writer
 *   在 timeout 0 下**立即**报 `SQLITE_BUSY(5)`，3s 足够吸收短事务。
 * - `temp_store=MEMORY`：排序/临时 B 树走内存。
 * - `cache_size=-32768`：32 MiB 页缓存。库本体在 100–500MB 量级，页缓存命中率决定悬停延迟。
 * - `mmap_size=268435456`：只读页走 mmap，避开 `read()` 系统调用；悬停是随机读。
 *
 * 注：`application_id` / `user_version` 是**写库头的语句**，只读连接不能执行（实测报
 * "attempt to write a readonly database"）。`cache/sqlite.ts` 在只读模式下跳过这两条，
 * 改为回读断言；`journal_mode` 同理只断言不切换。写入路径按本数组逐条执行。
 */
export const CONNECTION_PRAGMAS: readonly string[] = [
  'PRAGMA application_id = 1213415745', // 0x48534141 = 'HSAA'（不是 'HVIA'）
  'PRAGMA user_version   = 1', // DDL 版本，见 02 §8.1
  'PRAGMA journal_mode   = WAL',
  'PRAGMA synchronous    = NORMAL',
  'PRAGMA foreign_keys   = ON', // 断言：node:sqlite 默认已是 ON，CASCADE 依赖它
  'PRAGMA busy_timeout   = 3000',
  'PRAGMA temp_store     = MEMORY',
  'PRAGMA cache_size     = -32768', // 32 MiB
  'PRAGMA mmap_size      = 268435456', // 256 MiB
];

/**
 * 全部 `CREATE TABLE` / `CREATE INDEX` 语句，按依赖顺序：**被引用的表在前**，
 * 索引在全部表之后（`symbols(uid)` 的 UNIQUE 索引是 `layer_contents` 外键的目标，
 * 所以 `ux_symbols_uid` 必须与表一起建好；`layer_contents` 的外键校验在插入时进行，
 * 建表顺序本身不影响，但按依赖顺序排便于阅读与将来拆迁移）。
 *
 * `STRICT` 用在**所有表**上（02 §1.1）：`node:sqlite` 绑定参数时如果类型不符，
 * 非 STRICT 表会**静默转换**（例如把字符串 `"12"` 塞进 INTEGER 列）。缓存库最怕静默错位，
 * STRICT 让类型错误当场抛出。
 */
export const SCHEMA_DDL: readonly string[] = [
  // §1.1 meta —— WITHOUT ROWID：键是短字符串，主键即存储，无额外 rowid 索引。
  `CREATE TABLE meta (
  key        TEXT    PRIMARY KEY,
  value      TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,

  // §1.2 repo：语义是**工作区根**（rel_path 的基准，R1），不是最近的 .git。
  `CREATE TABLE repo (
  id           INTEGER PRIMARY KEY,
  root_path    TEXT    NOT NULL UNIQUE,
  head_commit  TEXT,
  last_seen_at INTEGER NOT NULL
) STRICT`,

  // §1.2 files：rel_path 相对工作区根、POSIX 分隔符；唯一性由 §1.9 的
  // ux_files_rel_path 全局保证（不写在列上，便于迁移时按名字 drop/recreate）。
  `CREATE TABLE files (
  id           INTEGER PRIMARY KEY,
  repo_id      INTEGER NOT NULL REFERENCES repo(id) ON DELETE CASCADE,
  path         TEXT    NOT NULL UNIQUE,
  rel_path     TEXT    NOT NULL,
  lang         TEXT    NOT NULL,
  size         INTEGER NOT NULL,
  mtime_ms     INTEGER NOT NULL,
  content_hash BLOB    NOT NULL,
  line_count   INTEGER,
  index_state  INTEGER NOT NULL DEFAULT 0,
  indexed_at   INTEGER,
  dirty        INTEGER NOT NULL DEFAULT 0
) STRICT`,

  // §1.3 symbols：**18 列**。lang 是 2026-11-27 补入的（W21），初稿 17 列是漏列——
  // lang 同时是 uid 与 content_key 的输入段，缺它两个 key 都算不出来。放在 kind 之前。
  `CREATE TABLE symbols (
  id             INTEGER PRIMARY KEY,
  file_id        INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  uid            BLOB    NOT NULL,
  gkey           BLOB    NOT NULL,
  name           TEXT    NOT NULL,
  qual_name      TEXT,
  ordinal        INTEGER NOT NULL DEFAULT 0,
  lang           TEXT    NOT NULL,   -- 2026-11-27 补入（W21）：uid 与 content_key 的输入段
  kind           INTEGER NOT NULL,
  signature      TEXT,
  start_line     INTEGER NOT NULL,
  end_line       INTEGER NOT NULL,
  is_definition  INTEGER NOT NULL DEFAULT 0,
  body_hash      BLOB,
  content_key    BLOB,
  documented     INTEGER NOT NULL DEFAULT 0,
  hover_count    INTEGER NOT NULL DEFAULT 0,
  last_hovered_at INTEGER
) STRICT`,

  // §1.4 layer_contents：PK 是 content_key（同一符号同一层允许灰度期多份内容共存）；
  // symbol_uid 是外键，指向 symbols(uid)（有 ux_symbols_uid，故合法）。
  `CREATE TABLE layer_contents (
  content_key    BLOB    PRIMARY KEY,
  symbol_uid     BLOB    NOT NULL REFERENCES symbols(uid) ON DELETE CASCADE,
  layer          INTEGER NOT NULL,
  content        BLOB    NOT NULL,
  enc            INTEGER NOT NULL DEFAULT 0,
  byte_len       INTEGER NOT NULL,
  model          TEXT,
  prompt_version INTEGER NOT NULL,
  key_version    INTEGER NOT NULL,
  tokens_out     INTEGER,
  actual_chars   INTEGER,
  truncated      INTEGER NOT NULL DEFAULT 0,
  format_error   INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  used_at        INTEGER NOT NULL,
  hits           INTEGER NOT NULL DEFAULT 0
) STRICT, WITHOUT ROWID`,

  // §1.5 symbol_edges：L3 的辅助关系，不是权威。
  `CREATE TABLE symbol_edges (
  src_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  dst_id INTEGER NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
  kind   INTEGER NOT NULL,
  PRIMARY KEY (src_id, dst_id, kind)
) STRICT, WITHOUT ROWID`,

  // §1.6 追问会话：symbol_uid 刻意不建外键（对话是用户资产，不随符号失效）。
  `CREATE TABLE chat_sessions (
  id             INTEGER PRIMARY KEY,
  symbol_uid     BLOB,
  anchor_layer   INTEGER NOT NULL DEFAULT 4,
  title          TEXT,
  model          TEXT,
  created_at     INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  archived       INTEGER NOT NULL DEFAULT 0
) STRICT`,

  `CREATE TABLE chat_messages (
  id            INTEGER PRIMARY KEY,
  session_id    INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role          INTEGER NOT NULL,
  content       BLOB    NOT NULL,
  enc           INTEGER NOT NULL DEFAULT 0,
  question_hash BLOB,
  parent_id     INTEGER REFERENCES chat_messages(id) ON DELETE SET NULL,
  tokens_in     INTEGER,
  tokens_out    INTEGER,
  latency_ms    INTEGER,
  created_at    INTEGER NOT NULL
) STRICT`,

  // §1.7 glossary：人工维护的慢变资产，JSON 数组拆成 TEXT 列。
  `CREATE TABLE glossary (
  id               TEXT    PRIMARY KEY,
  term             TEXT    NOT NULL,
  aliases_json     TEXT    NOT NULL DEFAULT '[]',
  kind             TEXT    NOT NULL,
  first_layer      INTEGER NOT NULL DEFAULT 0,
  one_line         TEXT    NOT NULL,
  analogy          TEXT,
  detail           TEXT,
  forbidden_json   TEXT    NOT NULL DEFAULT '[]',
  related_json     TEXT    NOT NULL DEFAULT '[]',
  source_refs_json TEXT    NOT NULL DEFAULT '[]',
  verified         TEXT    NOT NULL DEFAULT 'model_draft',
  version          INTEGER NOT NULL DEFAULT 1,
  updated_at       INTEGER NOT NULL
) STRICT, WITHOUT ROWID`,

  // §1.8 预热队列。content_key UNIQUE 让入队去重成为一次约束冲突；
  // prompt_version 是入队时的快照，出队时与当前值比对。
  `CREATE TABLE warm_batch (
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

  `CREATE TABLE warm_queue (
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

  // §1.9 索引：11 张表、20 条索引（18 普通 + 2 唯一）。列序都是实测选出来的：
  // 例如 ix_wq_pick 用 (state, priority, id) 而不是把 next_attempt_at 放第二列，
  // 实测 0.0067ms vs 1.75ms（差 261 倍）。不要"优化"列序。
  'CREATE UNIQUE INDEX ux_symbols_uid        ON symbols(uid)',
  'CREATE UNIQUE INDEX ux_files_rel_path     ON files(rel_path)',
  'CREATE INDEX ix_symbols_gkey              ON symbols(gkey)',
  'CREATE INDEX ix_symbols_file_name         ON symbols(file_id, name)',
  'CREATE INDEX ix_symbols_file_line         ON symbols(file_id, start_line)',
  'CREATE INDEX ix_symbols_name              ON symbols(name)',
  'CREATE INDEX ix_symbols_hot               ON symbols(hover_count DESC) WHERE is_definition = 1',
  'CREATE INDEX ix_symbols_documented        ON symbols(documented) WHERE documented = 1',
  'CREATE INDEX ix_symbols_body_hash         ON symbols(body_hash) WHERE body_hash IS NOT NULL',
  'CREATE INDEX ix_files_hash                ON files(content_hash)',
  'CREATE INDEX ix_files_dirty               ON files(dirty) WHERE dirty = 1',
  'CREATE INDEX ix_lc_uid_layer              ON layer_contents(symbol_uid, layer)',
  'CREATE INDEX ix_lc_lru                    ON layer_contents(used_at)',
  'CREATE INDEX ix_wq_pick                   ON warm_queue(state, priority, id)',
  'CREATE INDEX ix_wq_lease                  ON warm_queue(lease_until) WHERE state = 1',
  'CREATE INDEX ix_wq_batch                  ON warm_queue(batch_id) WHERE batch_id IS NOT NULL',
  'CREATE INDEX ix_msgs_session              ON chat_messages(session_id, id)',
  'CREATE INDEX ix_sessions_uid              ON chat_sessions(symbol_uid, last_active_at DESC) WHERE symbol_uid IS NOT NULL',
  'CREATE INDEX ix_glossary_term             ON glossary(term)',
  'CREATE INDEX ix_edges_dst                 ON symbol_edges(dst_id, kind)',
];

/**
 * `meta` 表的必有初始行（02 §1.1 的 INSERT），共 **9 行**。
 *
 * 两个必须照抄、不能"优化"的点：
 *
 * 1. **`key_version` 的种子值是 `2`，不是 1**（R2）：`body_hash` 已从"只归一化函数体"
 *    改成"归一化签名 ‖ 归一化体"，`content_key` 第 8 段含义因此变了——同一份源码算出的
 *    key 与旧版本不同。按 02 §2.7"key 公式变了就 +1"，种子必须直接写 2。
 *    `schema_version` 仍是 1：它数的是表结构，本轮只加列（向后兼容）。
 * 2. **`db_created_at` 的值是 SQL 表达式，不是字面量**：
 *    `CAST(CAST(unixepoch('subsec')*1000 AS INTEGER) AS TEXT)`。两层 CAST 都不能省：
 *    - 内层 `CAST(... AS INTEGER)`：`unixepoch('subsec')` 返回**浮点**，直接转 TEXT 会得到
 *      `"1795706688610.0"` 这样的带小数串，破坏"全库时间统一为整数毫秒"的约定；
 *    - 外层 `CAST(... AS TEXT)`：`meta.value` 是 STRICT 表的 TEXT 列，插入 INTEGER 直接报
 *      `cannot store INTEGER value in TEXT column`。
 *    实测落库值形如 `"1795706688610"`。
 *    注意 SQLite **没有** `::TEXT` 语法：写了不报错，但会被当标识符忽略并返回原类型，
 *    在 STRICT 表上表现为运行期类型错误，极难排查。
 *
 * 除 `db_created_at` 外，其余 `value` 都是可直接绑定的文本字面量（`updated_at` 一律 0）。
 * 建库代码（`cache/sqlite.ts`）按 key 判断：`db_created_at` 的值作为 SQL 表达式拼接，
 * 其余作为参数绑定——本数组仍是这些内容的唯一来源。
 *
 * `prompt_version` 必须**分层**（`.L0`–`.L3`）：改动 L0 的 prompt 不应让已预热的 L1 全部作废
 * （02 §2.7）。
 */
export const META_SEEDS: readonly { key: string; value: string }[] = [
  { key: 'schema_version', value: '1' },
  { key: 'key_version', value: '2' }, // R2：body_hash 改成"签名‖体"，key 公式变更 → +1
  { key: 'prompt_version.L0', value: '2' }, // 2026-11-27：模板删除编辑批注泄漏（改文本即 +1）
  // 2026-12-01：L1 的【材料】可多出「定义位置」两行（prompt/version.ts 的同一理由）。
  { key: 'prompt_version.L1', value: '3' },
  { key: 'prompt_version.L2', value: '1' },
  { key: 'prompt_version.L3', value: '1' },
  { key: 'glossary_version', value: '1' },
  { key: 'project_ctx_version', value: '1' },
  // 不是字面量：两层 CAST 的 SQL 表达式（见上方说明）。
  { key: 'db_created_at', value: `CAST(CAST(unixepoch('subsec')*1000 AS INTEGER) AS TEXT)` },
];
