/**
 * hot-100 首启预热（02 §6.1 的 **W5**）：从外部传入的 churn 统计里选集合、估算成本、
 * 生成首启确认文案，以及「是否已经问过」的落库标记。
 *
 * **本模块自己不看 git**：churn 统计（最近 2,000 commit 触及了哪些文件、每个文件多少
 * 次、含多少函数定义）由调用方在 CLI 进程里算好后传进来。理由与 02 §6.1 第 1625 行的
 * 口径一致——W5 的实测依据正是「最近 2,000 commit 触及 1,457 个文件，其中 top-100
 * 文件占 30.3% 的改动量，含 4,966 个函数定义」，那是**一次性的离线统计**，不是悬停
 * 热路径能做的事（`05` §M4 第 206 行也把「按 churn 选集合」列为唯一要新写的部分）。
 *
 * 本文件属于 `src/core/**`：**不得 import `vscode`**，也不得 `import 'node:sqlite'`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * `meta` 键是新增的（不是 02 定义）
 * ─────────────────────────────────────────────────────────────────────────
 * 02 §1.1（第 108–150 行）给了 `meta` 表结构与**必有的初始行**清单
 * （`schema_version` / `key_version` / `prompt_version.L0..L3` / `glossary_version` /
 * `project_ctx_version` / `db_created_at`），**没有** hot-100 的状态键。
 * 本模块新增 `warm.hot100_state`，值为 `'done'` 或 `'skipped'`。选 `meta` 而不是
 * 新表：02 §1.1 明写「元数据总量 < 1KB，所有值都可以用 JSON 承载」，这是一个单值
 * 状态，为它建表要连带建索引、写迁移，不划算。
 */

import type { WarmDbLike } from './queue.ts';

/* ------------------------------------------------------------------ */
/* 一、churn 文件与选取                                                 */
/* ------------------------------------------------------------------ */

/**
 * 一个 churn 文件：被多少次 commit 触及 + 含多少函数定义。
 *
 * 两个数都是**外部统计结果**，本模块不重新计算（见文件头）。`functionCount` 对应
 * 02 §6.1 第 1625 行的「4,966 个函数定义」——它是符号数的来源。
 */
export interface ChurnFile {
  relPath: string;
  commitTouchCount: number;
  functionCount: number;
}

/**
 * 从 churn 统计里选 top-N（02 §6.1 的 W5：最近 2,000 commit 触及的 **top-100** 文件）。
 *
 * 排序规则：`commitTouchCount` 降序，同值按 `relPath` **升序**。
 *
 * 为什么次级键必须是确定性的：同一份统计在两次启动、两台机器上必须选出**同一个集合**。
 * 少了它，`Array.prototype.sort` 在 Node 里虽稳定，但输入顺序（来自 `git log` 的遍历
 * 顺序）一变，同分文件就会换位，于是「这台机器预热了 A、那台预热了 B」，覆盖率对不上，
 * 首启估算也会随机器漂移。`relPath` 的 `git log` 输出是 POSIX 相对路径，字节序比较即可，
 * 不用 locale 比较（`localeCompare` 受环境 locale 影响，同样会漂）。
 *
 * `topN <= 0` 返回空数组（调用方用 0 表示"关掉"）。不修改入参。
 */
export function selectHotFiles(files: readonly ChurnFile[], topN: number): ChurnFile[] {
  if (!(topN > 0)) return [];
  // 复制后再排：不修改调用方的数组（它可能是统计结果的一部分，后面还要用于其它统计）。
  return [...files]
    .sort((a, b) => {
      if (a.commitTouchCount !== b.commitTouchCount) return b.commitTouchCount - a.commitTouchCount;
      if (a.relPath === b.relPath) return 0;
      return a.relPath < b.relPath ? -1 : 1;
    })
    .slice(0, topN);
}

/* ------------------------------------------------------------------ */
/* 二、成本估算（02 §6.5）                                              */
/* ------------------------------------------------------------------ */

/** 估算结果。字段名与派单一致。 */
export interface Hot100CostEstimate {
  /** 要被预热的符号数（= 各文件 `functionCount` 之和）。 */
  symbols: number;
  /** 请求次数 = 符号数 × 每符号层数。 */
  calls: number;
  /** 按全局发号间隔算的墙钟时间（小时，浮点）。 */
  wallClockHours: number;
}

/**
 * 首启预估：将调用多少次、按全局发号间隔约多少小时。
 *
 * 算式（02 §6.5 第 1732–1738 行，本文不重抄数值）：
 *
 *     calls         = symbols × layersPerSymbol
 *     wallClockHours = calls × intervalMs / 3600000
 *
 * **为什么不能用 `calls × interval / concurrency`**：这与 02 §6.5 的口径一致——
 * 并发只影响在途数，不改变发号节奏。02 §6.3（第 1656–1662 行）的硬约束是"任何两个
 * 出站请求的发起时刻至少间隔 1.1s"，`warmupConcurrency=4` 只让 4 个请求同时在途，
 * 不会把 4 个请求压进同一个 1.1s 槽位。05 §7.3（第 1469 行）点名「旧口径『并发 2 所以
 * 约 34 分钟』已否决」正是这个错误；02 §6.5 第 1742 行也写明初稿"÷4"的算法与
 * S5 的实测（突发并发导致前缀缓存全不命中）矛盾。所以**除数里只有 interval，没有并发**。
 *
 * `layersPerSymbol` 只允许 1（只预 L0）或 2（L0+L1）——02 §6.1 第 1629 行规定 L2/L3
 * 不预热，所以这个值不可能是 3 或 4。
 */
export function estimateHot100Cost(
  hotFiles: readonly ChurnFile[],
  opts: { layersPerSymbol: 1 | 2; intervalMs: number },
): Hot100CostEstimate {
  let symbols = 0;
  for (const file of hotFiles) {
    // `functionCount` 是外部统计，防御负数（负值会让 calls 与 hours 变成负数）。
    symbols += Math.max(0, file.functionCount);
  }
  const calls = symbols * opts.layersPerSymbol;
  const intervalMs = Math.max(0, opts.intervalMs);
  return {
    symbols,
    calls,
    wallClockHours: (calls * intervalMs) / 3_600_000,
  };
}

/* ------------------------------------------------------------------ */
/* 三、首启确认文案                                                     */
/* ------------------------------------------------------------------ */

/** 首启确认的三个文案（05 §M4 DoD，第 235 行）。 */
export interface FirstRunPrompt {
  message: string;
  startLabel: string;
  skipLabel: string;
}

/**
 * 首启确认文案（05 §M4 DoD 第 235 行：「首次运行前给出『将调用 N 次、约 3.0 小时』的
 * 估算并允许跳过」）。
 *
 * **时长必须由 `est` 算出来，不能在本函数或文案里写死「3.0 小时」**（派单硬要求）：
 * 写死会让换一个 `intervalMs`、换一个 churn 集合后文案与实际严重不符，而那种错误
 * 用户无法察觉——他看到的只是一个"说 3 小时结果跑了 8 小时"的估算。所以统一用
 * `${hours.toFixed(1)}`。
 *
 * 每调用多少秒也**不写死 1.1s**：02 §6.3 的自适应会把发号间隔翻倍到 4.4s，写死会让
 * "1.1 秒"与实际间隔不符。这里用 `wallClockHours × 3600 / calls` 反推（对
 * `estimateHot100Cost` 的算式来说恰好等于 `intervalMs / 1000`），估算公式改口径时
 * 文案自动跟随。
 *
 * `layersPerSymbol` 不单独传：由 `est.calls / est.symbols` 反推（`symbols === 0` 时
 * 按单层描述，避免 0/0）。这样调用方不可能造出"文案说 L0+L1、估算按 L0 算"的不一致。
 */
export function buildFirstRunPrompt(est: Hot100CostEstimate): FirstRunPrompt {
  const hours = est.wallClockHours.toFixed(1);
  const layers = est.symbols > 0 && est.calls >= est.symbols * 2 ? 'L0+L1 两层' : 'L0 一层';
  // 每次调用的秒数由估算反推：calls>0 时 wallClockHours×3600/calls ≡ intervalMs/1000。
  const perCallSeconds =
    est.calls > 0 ? (est.wallClockHours * 3600) / est.calls : 0;
  const pacing =
    est.calls > 0
      ? `按全局发号间隔 ${perCallSeconds.toFixed(1)} 秒计算`
      : '按全局发号间隔计算';
  const message =
    `首次运行将预热最近 2,000 次提交触及的 top-100 文件，覆盖 ${est.symbols} 个符号` +
    `（${layers}，共 ${est.calls} 次调用）。` +
    `${pacing}约需 ${hours} 小时，可随时暂停或中断，中断后下次启动会自动续跑；` +
    `跳过不影响悬停功能，只是这些符号第一次悬停时可能多等一次加载。`;
  return {
    message,
    startLabel: '开始预热',
    skipLabel: '跳过',
  };
}

/* ------------------------------------------------------------------ */
/* 四、首启标记（`meta` 表）                                            */
/* ------------------------------------------------------------------ */

/**
 * hot-100 状态在 `meta` 里的键名。**新增，02 §1.1 未定义**（见文件头）。
 *
 * 带 `warm.` 前缀：`meta` 里已有的键都是不带点的扁平名（`schema_version`、
 * `glossary_version`），而本键属于"预热子系统"这一组，加前缀既能和 schema 自身
 * 的版本键区分开，也便于将来同组再加（`warm.last_started_at` 之类）。
 */
export const HOT100_META_KEY = 'warm.hot100_state';

/** 首启状态的两个取值。 */
export type Hot100State = 'done' | 'skipped';

/**
 * §1.1 的 `meta` 表 DDL，逐字照抄（第 110–115 行）。
 *
 * 用 `IF NOT EXISTS`：真实库里 `cache/schema.ts` 已建过同样的表（no-op）；单测与
 * 独立 CLI 进程里可以直接调本模块而不必先走完整建库流程。
 */
const META_DDL = `CREATE TABLE IF NOT EXISTS meta (
  key        TEXT    PRIMARY KEY,
  value      TEXT    NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID`;

/** 读取当前状态；没有记录返回 null。 */
export function readFirstRunState(db: WarmDbLike): Hot100State | null {
  db.exec(META_DDL);
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(HOT100_META_KEY);
  if (row === null || row === undefined) return null;
  if (typeof row !== 'object') {
    throw new TypeError(`meta 行应为对象，实际是 ${typeof row}`);
  }
  const value = (row as Record<string, unknown>)['value'];
  if (value === 'done' || value === 'skipped') return value;
  // 未知取值当作"没问过"：宁可多问一次，也不要因为一条坏数据永远不问、静默花掉几个小时。
  return null;
}

/**
 * 判定是否需要走首启确认：库里已有记录（`done` 或 `skipped`）就不再问。
 *
 * 两个状态都算"问过了"：用户跳过之后不该每次启动都被再问一遍（05 §7.3 第 1485 行
 * 的「**走一次**」）。若将来要让用户重新选择，由命令面板的显式入口调
 * `markFirstRunSkipped` 的反向操作（删除该键），而不是让本函数去猜。
 */
export function needsFirstRunPrompt(db: WarmDbLike): boolean {
  return readFirstRunState(db) === null;
}

/** 写状态。`meta.value` 是 `STRICT` 的 TEXT 列，必须传字符串。 */
function writeFirstRunState(db: WarmDbLike, state: Hot100State, nowMs: number): void {
  db.exec(META_DDL);
  // `ON CONFLICT DO UPDATE` 而不是 `INSERT OR REPLACE`：后者会先 DELETE 再 INSERT
  // （02 §1.3 第 262 行记录的 CASCADE 事故同型）。`meta` 目前没有外键指向它，但仍按
  // 同一条纪律写，避免将来加引用时踩坑。
  db.prepare(
    `INSERT INTO meta(key, value, updated_at) VALUES(?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(HOT100_META_KEY, state, nowMs);
}

/** 标记首启预热已完成（用户点了「开始预热」并且队列已入队）。 */
export function markFirstRunDone(db: WarmDbLike, nowMs: number): void {
  writeFirstRunState(db, 'done', nowMs);
}

/** 标记用户跳过了首启预热。跳过不阻塞悬停功能（05 §7.3 第 1487 行）。 */
export function markFirstRunSkipped(db: WarmDbLike, nowMs: number): void {
  writeFirstRunState(db, 'skipped', nowMs);
}
