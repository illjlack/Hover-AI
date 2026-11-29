/**
 * 索引过期判断（M4，`docs/design/02-cache-and-data.md` §3.3）。
 *
 * **只用 `mtime_ms` + `size`**，这是 02 §3.3 在四个候选（单文件 stat / git / 内容
 * hash / inotify）里选定的组合，理由必须记在这里，否则下一个人会想"顺手接一下 git"：
 *
 * - **否定 git**：`00` 的源码树是多仓树（实测 457 个 `.git`），但用户在编辑器里改的
 *   文件**不一定在 git 里**——构建产物、SDK 覆盖层不在任何仓库；`git status` 报的是
 *   "相对 HEAD 的变化"，不是"自上次索引以来的变化"，`git stash` / 切分支 / `checkout`
 *   之后 git 状态会变干净，文件内容相对索引却已经变了。成本上 git 完全可接受
 *   （10–30ms），所以否定它的理由**纯粹是正确性，与性能无关**。
 * - **收窄 inotify**：`fs.watch` 受内核 `max_user_instances=128` / `max_user_watches`
 *   限制，多窗口共享，递归 watch 在 Linux 上受限。它只能当**加速信号**（把"改完到
 *   失效"的延迟从 60s 降到 <1s），不能当正确性来源，所以判据仍是 mtime + size。
 *
 * 与 `files` 表的分工（02 §1.2）：`mtime_ms` 与 `size` 是"快筛"两列，`content_hash`
 * 是精判兜底。本模块只做快筛——它是**唯一**被允许在高频路径上调用的过期判断，
 * 精判（读文件算 sha256）属于调用方的决策，不在本模块里隐含 IO。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`，也不做任何 fs 访问
 * （`actualMtimeMs` / `actualSize` 由调用方 stat 后传入，便于单测）。
 */

import type { SymbolDbLike } from './symboldb.ts';

/**
 * 三态判定结果。
 *
 * `unknown` **不能**当成 `stale`：库里没有该文件的记录（首次运行、新文件）时若判
 * stale，每次启动都会触发全量重建。两者的后续动作不同：
 * - `fresh`   → 直接用索引；
 * - `stale`   → 重抽该文件的符号；
 * - `unknown` → 走"不在索引里"的降级路径（04 §7.3.3 第 4 行：就地解析，不重建索引）。
 */
export type StalenessVerdict = 'fresh' | 'stale' | 'unknown';

/** `files.index_state` 的取值（02 §1.2）。tombstone 也按 stale 处理。 */
const INDEX_STATE_INDEXED = 2;
const INDEX_STATE_GONE = 5;

/** `files` 表里的快照（本模块需要的列）。 */
interface FileSnapshotRow {
  size: number;
  mtimeMs: number;
  indexState: number;
}

function readSnapshot(raw: unknown): FileSnapshotRow | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') {
    throw new TypeError('期望 files 查询返回一行对象，实际不是对象');
  }
  const row = raw as Record<string, unknown>;
  const size = row['size'];
  const mtime = row['mtime_ms'];
  const state = row['index_state'];
  if (typeof size !== 'number' || typeof mtime !== 'number' || typeof state !== 'number') {
    throw new TypeError('files 行的 size / mtime_ms / index_state 不是 INTEGER');
  }
  return { size, mtimeMs: mtime, indexState: state };
}

/**
 * 用 `files` 表记录的 `mtime_ms` + `size` 快照判断某个文件是否变了。
 *
 * 判定顺序（与 02 §3.3 的"实际采用的组合"一致，但**不含**读文件算 hash 那一步）：
 * 1. 库里没有该 `file_id` → `unknown`；
 * 2. `index_state` 是 tombstone（5）或"未索引"（0）→ `stale`（它本来就没有可用索引）；
 * 3. `mtime_ms` 或 `size` 任一不同 → `stale`；
 * 4. 都相同 → `fresh`。
 *
 * **`size` 变化但 `mtime` 不变**必须判 stale：同一毫秒内两次写、或某些同步工具保留
 * mtime 时，`size` 是唯一的免费旁证（02 §1.2 的 `size` 行）。
 */
export function checkFileStaleness(
  db: SymbolDbLike,
  fileId: number,
  actualMtimeMs: number,
  actualSize: number,
): StalenessVerdict {
  const raw = db.prepare('SELECT size, mtime_ms, index_state FROM files WHERE id = ?').get(fileId);
  const snapshot = readSnapshot(raw);
  if (snapshot === null) return 'unknown';
  if (snapshot.indexState === INDEX_STATE_GONE) return 'stale';
  if (snapshot.indexState !== INDEX_STATE_INDEXED) return 'stale';
  if (snapshot.mtimeMs !== actualMtimeMs) return 'stale';
  if (snapshot.size !== actualSize) return 'stale';
  return 'fresh';
}

/** 一条过期记录。`reason` 只区分"为什么"，调用方据此决定是否要读文件。 */
export interface StaleFile {
  fileId: number;
  relPath: string;
  /**
   * - `mtime`：`mtime_ms` 与磁盘不一致；
   * - `size`：`size` 不一致（mtime 可能因同毫秒写入/同步工具而没变）；
   * - `missing`：记录还在库里但源文件已不在磁盘上（调用方 stat 失败时给出）。
   */
  reason: 'mtime' | 'size' | 'missing';
}

/** `findStaleFiles` 的入参：每个已登记文件当前的磁盘状态。 */
export interface ActualFileState {
  fileId: number;
  /** `fs.stat` 拿到的毫秒时间戳；文件不存在时给 `null`。 */
  mtimeMs: number | null;
  /** 字节数；文件不存在时给 `null`。 */
  size: number | null;
}

/**
 * 批量：返回所有已变更的 `file_id`。
 *
 * **走 `files` 表全扫**，只在 stale 检查时调，不在 hover 路径上（02 §3.3 的后台扫描
 * 口径：76,071 文件串行 stat 140ms，每 2,000 个让出一次事件循环）。
 *
 * 两个入参形态都支持：
 * - 给 `actualStates`：调用方已经 stat 过一轮，直接比对；
 * - 不给：只按库内状态判（`index_state` 不是"已索引"的都算 stale，reason 记 `mtime`），
 *   用于"不知道磁盘状态、只想找出未完成/已消失的行"的场景。
 *
 * 库内没有对应记录的文件**不会**出现在结果里——它属于 `unknown`，由
 * `checkFileStaleness` 那条路径处理，不是"变了"。
 */
export function findStaleFiles(
  db: SymbolDbLike,
  actualStates?: readonly ActualFileState[],
): StaleFile[] {
  const rows = db
    .prepare('SELECT id, rel_path, size, mtime_ms, index_state FROM files ORDER BY id')
    .all();

  /** 调用方给的磁盘状态，按 fileId 索引。 */
  const actualById = new Map<number, ActualFileState>();
  for (const state of actualStates ?? []) actualById.set(state.fileId, state);

  const stale: StaleFile[] = [];
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') {
      throw new TypeError('期望 files 查询返回一行对象，实际不是对象');
    }
    const row = raw as Record<string, unknown>;
    const id = row['id'];
    const relPath = row['rel_path'];
    const size = row['size'];
    const mtime = row['mtime_ms'];
    const state = row['index_state'];
    if (
      typeof id !== 'number' ||
      typeof relPath !== 'string' ||
      typeof size !== 'number' ||
      typeof mtime !== 'number' ||
      typeof state !== 'number'
    ) {
      throw new TypeError('files 行的列类型不符合 schema');
    }

    if (state !== INDEX_STATE_INDEXED) {
      // 未索引 / 索引中 / 解析失败 / 超大跳过 / tombstone：都不是可用的索引状态。
      stale.push({ fileId: id, relPath, reason: 'mtime' });
      continue;
    }

    const actual = actualById.get(id);
    if (actual === undefined) continue;
    if (actual.mtimeMs === null || actual.size === null) {
      stale.push({ fileId: id, relPath, reason: 'missing' });
      continue;
    }
    if (actual.mtimeMs !== mtime) {
      stale.push({ fileId: id, relPath, reason: 'mtime' });
      continue;
    }
    if (actual.size !== size) {
      stale.push({ fileId: id, relPath, reason: 'size' });
    }
  }

  return stale;
}

/** `index_state` 的整数取值（导出供 build.ts / 测试使用，避免各处写魔数）。 */
export const INDEX_STATES = Object.freeze({
  /** 0：未索引 */
  pending: 0,
  /** 1：索引中 */
  indexing: 1,
  /** 2：已索引 */
  indexed: INDEX_STATE_INDEXED,
  /** 3：解析失败 */
  failed: 3,
  /** 4：超大文件跳过 */
  tooLarge: 4,
  /** 5：已消失（tombstone，等待迁移匹配） */
  gone: INDEX_STATE_GONE,
});
