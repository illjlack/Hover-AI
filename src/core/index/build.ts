/**
 * 符号索引的建库实现（M4，`hover-ai index build` 的编排层）。
 *
 * 设计依据（唯一权威，本文不另立公式与 schema）：
 * - 建库进程与写入约束：`docs/design/02-cache-and-data.md` §1.0（CLI 进程、单事务、
 *   可中断）；`05-engineering.md` §M4 与 §2.1；
 * - `files` 表：`02` §1.2；`symbols` 表与 R3 硬约束：`02` §1.3；索引：§1.9；
 * - 抽取字段 → 列：`02` §1.10（唯一映射依据）+ `04-symbol-resolution.md` §2.2.1；
 * - `body_hash`：`02` §2.4（唯一公式，已实现于 `cache/key.ts`，本文件复用）；
 * - 索引范围与成本：`04` §3.3（**本版是简化版，见 `BuildOptions.roots` 注释**）。
 *
 * 三条硬要求（都在代码里有对应实现与注释）：
 * 1. 写入 `symbols` **只允许** `ON CONFLICT(uid) DO UPDATE`（R3，见 `symboldb.ts` 的
 *    `UPSERT_SYMBOL_SQL`）。用 `INSERT OR REPLACE` 会把 `layer_contents` 级联删光
 *    （实测 30 行 → 0 行）。
 * 2. `uid` / `gkey` / `body_hash` 的公式照 02 抄，不自创；`body_hash` **复用**
 *    `cache/key.ts` 的 `bodyHash()`，全仓只有一份公式。
 * 3. `ordinal` 真算：同一 `(file_id, qual_seg)` 内按 `start_line` 升序、0 起。
 *    M1 的 `explain.ts` 恒传 0 是已知缺陷；建库必须算对，否则 `ux_symbols_uid`
 *    建不起来（02 §1.3 实测：裸 `qual_name` 口径 2,171 个撞车）。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`；`web-tree-sitter` 只 `import type`
 * （本文件连类型都不需要，`SyntaxHandle` 已把它隔离掉）。
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';

import { bodyHash, langFromPath, qualSeg } from '../cache/key.ts';
import { migrate, openDatabase } from '../cache/sqlite.ts';
import { findSymbolAt } from '../parse/cpp.ts';
import type { SyntaxHandle } from '../parse/treesitter.ts';
import type { SymbolKind } from '../types.ts';
import { checkFileStaleness } from './staleness.ts';
import type { StalenessVerdict } from './staleness.ts';
import { setMeta, upsertSymbol } from './symboldb.ts';
import type { SymbolDbLike } from './symboldb.ts';

/** 段分隔符，与 `cache/key.ts` 同一个字符（02 §2.2：路径、限定名、hex 串里都不会出现）。 */
const UNIT_SEP = '\u001f';

/** 默认每批文件数。批大小只影响"中断时最多丢多少"，不影响正确性（见 `BuildOptions.batchSize`）。 */
export const DEFAULT_BATCH_SIZE = 200;

/** 扫描时跳过的目录名。**只跳这几类**，其余一律进索引范围。 */
const SKIP_DIR_NAMES: ReadonlySet<string> = new Set([
  '.git',
  '.repo',
  '.svn',
  '.hg',
  'node_modules',
  // 02 §1.0 的建库产物 / 旧索引目录：再把它们当源码扫会自我包含。
  '.codeindex',
  'dist',
]);

export interface BuildOptions {
  /** 工作区根的绝对路径（`rel_path` 的基准，02 §1.2 的 R1）。 */
  workspaceRoot: string;
  /**
   * 要索引的目录或文件（绝对路径或相对 `workspaceRoot`）。
   *
   * **本版的范围简化**：04 §3.3.2 的完整口径是「TU + `#include` 可达头文件」，
   * 本版只做「给定 roots 下的全部 C/C++/TS 文件」。差的是两件事：① 不解析
   * `#include` 闭包（少索引一些未被 roots 覆盖的头文件）；② 不读
   * `compile_commands.json` 的 `-I` 集合。两者都只**影响覆盖面**，不影响已索引
   * 符号的正确性。已列入待办（见交付报告第 7 条）。
   */
  roots: readonly string[];
  /** 输出库路径。本模块不打开它（由 CLI 用 `openIndexDatabase` 打开后传进来）。 */
  out: string;
  /** 每批多少个文件提交一次（默认 `DEFAULT_BATCH_SIZE` = 200）。 */
  batchSize?: number;
  /** 进度回调（CLI 用它打进度到 stderr）。 */
  onProgress?: (p: {
    filesDone: number;
    filesTotal: number;
    symbolsDone: number;
    currentFile: string;
  }) => void;
  /** 取消信号（Ctrl+C）。 */
  signal?: AbortSignal;
}

export interface BuildResult {
  filesIndexed: number;
  filesSkipped: number;
  symbolsWritten: number;
  durationMs: number;
  /** 被中断时为 true。 */
  interrupted: boolean;
  /** 单个文件的失败记录（失败的文件 `index_state = 3`，重跑会自动重试）。 */
  errors: { file: string; message: string }[];
}

/** 04 §2.2.2 / 02 §1.10 的 kind 字符串标签 → 整数（02 §1.10 的映射表，取值冻结）。 */
const KIND_BY_TAG: Readonly<Record<SymbolKind, number>> = {
  // `function` 与 `method` 在 02 里同为 0，靠 `qual_name` 是否含类作用域区分。
  function: 0,
  method: 0,
  class: 1,
  struct: 2,
  enum: 3,
  enumerator: 4,
  typedef: 5,
  union: 6,
  namespace: 7,
  /**
   * 04 的 `variable` 与 `constant` 在 02 里同为 8（02 §1.10 的映射表两行）；
   * `RawSymbol.kindTag` 的取值域（`SymbolKind`）里只有 `constant`，`parse/cpp.ts`
   * 的 `classify()` 已经把变量/常量声明统一返回 `constant`，所以这里不列 `variable`。
   */
  constant: 8,
  macro: 9,
  field: 10,
  /**
   * `unknown` 按 02 §1.10 的**不入库**规则处理：调用方过滤掉，不写一行。
   * 这里给 0 只是为了让 Record 完整，`collectSymbols` 永远不会用到它。
   */
  unknown: 0,
};

/** `sha256(段 ‖ 0x1F ‖ 段 …)` 的前 16 字节（02 §2.3：16 字节比 32 字节省 171 B/符号）。 */
function sha256Bytes16(...segments: readonly string[]): Uint8Array {
  const hash = createHash('sha256');
  for (let i = 0; i < segments.length; i += 1) {
    if (i > 0) hash.update(UNIT_SEP, 'utf8');
    const segment = segments[i];
    hash.update(segment ?? '', 'utf8');
  }
  // `digest()` 给 Buffer（Uint8Array 子类），`new Uint8Array(...)` 复制成独立视图。
  return new Uint8Array(hash.digest().subarray(0, 16));
}

/**
 * `uid`：`sha256(rel_path ‖ 0x1F ‖ qual_seg ‖ 0x1F ‖ ordinal ‖ 0x1F ‖ lang)[0..16]`（02 §1.3）。
 *
 * **含 `rel_path` 是必需的**：去掉它会在真实代码树上撞车（02 §1.3 实测 2,172 个定义、
 * 6.72%，最严重的是 16 个不同文件里的 `main`），`ux_symbols_uid` 直接建不起来。
 */
export function computeUid(
  relPath: string,
  qualName: string | null,
  name: string,
  ordinal: number,
  lang: string,
): Uint8Array {
  return sha256Bytes16(relPath, qualSeg(qualName, name), String(ordinal), lang);
}

/**
 * `gkey`：`sha256(qual_seg ‖ 0x1F ‖ ordinal ‖ 0x1F ‖ lang)[0..16]`（02 §1.3）。
 *
 * 路径无关的全局身份，用于重命名迁移与跨文件同名查找。**故意不唯一**
 * （02 §1.3 实测 6.72% 的定义会碰撞），所以索引是普通索引不是 UNIQUE。
 */
export function computeGkey(
  qualName: string | null,
  name: string,
  ordinal: number,
  lang: string,
): Uint8Array {
  return sha256Bytes16(qualSeg(qualName, name), String(ordinal), lang);
}

/** hex（32 字符）→ 16 字节 BLOB。 */
function hexToBytes16(hex: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < 16; i += 1) bytes.push(Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16));
  return Uint8Array.from(bytes);
}

/**
 * `body_hash`：**复用** `cache/key.ts` 的 `bodyHash()`（02 §2.4 的唯一公式）。
 *
 * 这里只做「hex 字符串 → 16 字节 BLOB」的存储形态转换，**不重算、不另写归一化**。
 * 全仓若出现第二套 body_hash 公式，改一处漏一处会让"同一次生成在两个入口算出
 * 不同 key"，这是 02 §2.4 点名的最大风险。
 */
export function computeBodyHash(signature: string, body: string): Uint8Array {
  return hexToBytes16(bodyHash(signature, body));
}

/** 一条待落库的符号（`RawSymbol` 的子集 + 算好的 key）。 */
interface ExtractedSymbol {
  name: string;
  qualName: string | null;
  kindTag: SymbolKind;
  isDefinition: boolean;
  startLine: number;
  endLine: number;
  signature: string;
  body: string | null;
}

/**
 * 从一个已解析的文件里枚举符号。
 *
 * 枚举方式：**逐行调用 `findSymbolAt`**（M1 已有的定位函数），按
 * `(startLine, endLine, name, scope, kind)` 去重。
 *
 * 为什么不用"直接走 AST 收集节点"：分类逻辑（`classify()` / `toRawSymbol()`）在
 * `parse/cpp.ts` 里是私有的，本milestone 不扩它的导出面；用 `findSymbolAt` 能保证
 * "建库看到的符号"与"悬停时看到的符号"是同一套判定，不会出现建库说它是 field、
 * 悬停说它是 method 的分裂。
 *
 * **已知性能代价**（列入待办）：每个文件是 O(行数) 次定位，实测约 44µs/行
 * （5,297 行的 `rs_main_thread.cpp` 约 234ms）。全工作区按 44,012 个 TU 外推是
 * 十分钟级，与 04 §3.3.3 的「200–230 秒」有差距；差距全部来自这里，解析本身不慢。
 * 优化方向是让 cpp.ts 导出一个 `collectSymbols(root, source)`，一次 AST 走查产出
 * 全部符号——那要改别人的文件，不在本轮范围。
 *
 * **`template_declaration` 与条件编译**：同一份源码里 `#ifdef` 的两份同名定义各占
 * 一行，`findSymbolAt` 会分别返回，`ordinal` 因此能区分它们（04 §2.2.3 的典型场景）。
 */
function collectSymbols(syntax: SyntaxHandle, source: string, relPath: string): ExtractedSymbol[] {
  const tree = syntax.parse(source, relPath);
  if (tree === null) return [];
  try {
    const root = tree.rootNode;
    const lineCount = root.endPosition.row + 1;
    const seen = new Set<string>();
    const out: ExtractedSymbol[] = [];
    for (let line = 1; line <= lineCount; line += 1) {
      const raw = findSymbolAt(root, source, line);
      if (raw === null) continue;
      if (raw.kindTag === 'unknown') continue; // 02 §1.10：unknown 不入库
      const key = [
        String(raw.startLine),
        String(raw.endLine),
        raw.name,
        raw.scope ?? '',
        raw.kindTag,
        raw.isDefinition ? '1' : '0',
      ].join('\u0000');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        name: raw.name,
        // 04 §2.2.1 坑 ①：`scope` 是外层作用域（不含自身），`qual_name` 必须含自身；
        // scope 为空时存 NULL 而不是空字符串。
        qualName: raw.scope === null || raw.scope === '' ? null : `${raw.scope}::${raw.name}`,
        kindTag: raw.kindTag,
        isDefinition: raw.isDefinition,
        startLine: raw.startLine,
        endLine: raw.endLine,
        signature: raw.signature.trim(),
        body: raw.body,
      });
    }
    return out;
  } finally {
    tree.delete();
  }
}

/**
 * 给一组符号分配 `ordinal`（02 §1.3：同一 `(file_id, qual_seg)` 内按 `start_line`
 * 升序、从 0 起）。
 *
 * 分组键必须是 `qual_seg` 而不是裸 `qual_name`：`qual_name IS NULL` 的全局函数若按
 * 裸 `qual_name` 分组会全部落进同一组（都变 NULL），实测 2,171 个定义撞成同一 uid。
 * 反过来按 `qual_seg` 分组时每个裸名自成一组、ordinal 恒为 0，不会互相干扰。
 *
 * 稳定排序：`Array.prototype.sort` 在 V8 里是稳定的，`startLine` 相同的两条按
 * 枚举顺序保持原序（这种情形是同一行里的两份声明，极罕见）。
 */
function assignOrdinals(symbols: readonly ExtractedSymbol[]): number[] {
  const byGroup = new Map<string, number[]>();
  for (let i = 0; i < symbols.length; i += 1) {
    const symbol = symbols[i];
    if (symbol === undefined) continue;
    const seg = qualSeg(symbol.qualName, symbol.name);
    const group = byGroup.get(seg);
    if (group === undefined) byGroup.set(seg, [i]);
    else group.push(i);
  }
  const ordinals = new Array<number>(symbols.length).fill(0);
  for (const group of byGroup.values()) {
    group.sort((a, b) => {
      const left = symbols[a];
      const right = symbols[b];
      if (left === undefined || right === undefined) return 0;
      return left.startLine - right.startLine;
    });
    for (let rank = 0; rank < group.length; rank += 1) {
      const index = group[rank];
      if (index !== undefined) ordinals[index] = rank;
    }
  }
  return ordinals;
}

/** 展开成待处理的绝对文件路径列表（roots 可以是文件，也可以是目录）。 */
function collectFiles(workspaceRoot: string, roots: readonly string[]): string[] {
  const files: string[] = [];
  const visit = (absolute: string): void => {
    let stat;
    try {
      stat = statSync(absolute);
    } catch {
      return; // 不存在的 root：由 `probeIndexEnvironment` 在 CLI 侧给出提示。
    }
    if (stat.isFile()) {
      files.push(absolute);
      return;
    }
    if (!stat.isDirectory()) return;
    let entries;
    try {
      entries = readdirSync(absolute, { withFileTypes: true });
    } catch {
      return; // 权限不足等：跳过该目录，不让整次建库失败。
    }
    for (const entry of entries) {
      if (entry.isDirectory() && SKIP_DIR_NAMES.has(entry.name)) continue;
      visit(path.join(absolute, entry.name));
    }
  };
  for (const root of roots) visit(path.resolve(workspaceRoot, root));
  // 稳定顺序：同一份源码两次建库的批边界一致，中断续跑的行为可复现。
  files.sort();
  return files;
}

/** 目录遍历用 `Dirent` 判断类型，避免对每个条目再 `stat` 一次。 */

/** `files` 表里同一 `rel_path` 的既有行（用于"续做"与 `file_id`）。 */
interface ExistingFileRow {
  id: number;
}

function readExistingFile(raw: unknown): ExistingFileRow | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object') throw new TypeError('files 查询返回的不是对象');
  const row = raw as Record<string, unknown>;
  const id = row['id'];
  if (typeof id !== 'number') {
    throw new TypeError('files 行的列类型不符合 schema');
  }
  return { id };
}

/** 一条文件级工作项。 */
interface FileJob {
  absPath: string;
  relPath: string;
  mtimeMs: number;
  size: number;
  /** 库内已有的 `file_id`；没有时为 null（新文件）。 */
  fileId: number | null;
}

/** POSIX 相对路径（02 §1.2：`rel_path` 一律 `/` 分隔，Windows 也不例外）。 */
function toRelPath(workspaceRoot: string, absPath: string): string {
  return path.relative(workspaceRoot, absPath).split(path.sep).join('/');
}

/** 确保 `files` 行存在并返回 `file_id`；同时把索引状态置为"索引中"。 */
function upsertFileRow(
  db: SymbolDbLike,
  repoId: number,
  job: FileJob,
  lang: string,
  contentHash: Uint8Array,
  lineCount: number,
  nowMs: number,
): number {
  if (job.fileId === null) {
    db.prepare(
      `INSERT INTO files(repo_id, path, rel_path, lang, size, mtime_ms, content_hash,
                         line_count, index_state, indexed_at, dirty)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, 0)`,
    ).run(repoId, job.absPath, job.relPath, lang, job.size, job.mtimeMs, contentHash, lineCount);
    const raw = db.prepare('SELECT id FROM files WHERE rel_path = ?').get(job.relPath);
    if (raw === null || typeof raw !== 'object') throw new Error('插入 files 行后取不到 id');
    const id = (raw as Record<string, unknown>)['id'];
    if (typeof id !== 'number') throw new Error('files.id 不是整数');
    return id;
  }

  db.prepare(
    `UPDATE files SET repo_id = ?, path = ?, lang = ?, size = ?, mtime_ms = ?,
                      content_hash = ?, line_count = ?, index_state = 1, dirty = 0
     WHERE id = ?`,
  ).run(repoId, job.absPath, lang, job.size, job.mtimeMs, contentHash, lineCount, job.fileId);
  return job.fileId;
}

/** 某文件在库里的全部 `uid`（用来删掉本次不再出现的旧符号）。 */
function existingUids(db: SymbolDbLike, fileId: number): Uint8Array[] {
  const rows = db.prepare('SELECT uid FROM symbols WHERE file_id = ?').all(fileId);
  const out: Uint8Array[] = [];
  for (const raw of rows) {
    if (raw !== null && typeof raw === 'object') {
      const uid = (raw as Record<string, unknown>)['uid'];
      if (uid instanceof Uint8Array) out.push(uid);
    }
  }
  return out;
}

function uidHex(uid: Uint8Array): string {
  let hex = '';
  for (const byte of uid) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/**
 * 建一个索引库。调用方负责打开数据库（`openIndexDatabase`）并在结束后关闭。
 *
 * **"单事务"与"可中断"在 02 里怎么共存**（`02` §1.0 的三条推论与表格）：
 * - 02 说 CLI 路径"单事务、不受 500 行批次限制"——那指的是**写入不被宿主主线程的
 *   500 行上限约束**，不是"整个建库必须一个 BEGIN/COMMIT"。真正的硬要求是
 *   "中断后不留半张表" + "已完成的文件不丢"。
 * - 可中断性由 `files.index_state` 承担：续做时 `index_state = 2` 且 `mtime_ms`/`size`
 *   一致的文件直接跳过（等价于 04 §3.3.1 的"已完成的文件靠 files.mtime 判重"）。
 * - 所以实现是**分批事务**：每批 `batchSize` 个文件一个 BEGIN/COMMIT，批尾检查
 *   `signal.aborted`。中断时提交当前已处理的部分——每个文件的 `index_state` 要么
 *   是 2（写完）、要么不是（下次重做），不存在"表里一半行是垃圾"的状态。
 *
 * **为什么过期判断接在这里而不是悬停路径**（`index/staleness.ts` 的接线点）：
 * 悬停路径（`hover-state.ts` → `adapters.createHoverExplainer`）**不持有索引库**，
 * 也刻意不持有：`02` §4.3 把"校验新鲜度"画在 [3]，但那条链路的输入是 `symbols`
 * 表查询，而当前扩展不打开 `.db`（见 `commander-open-issues.md` §58/§64）。为一个
 * 纯函数过期检查在悬停里新建一个 `node:sqlite` 连接，会让阅读主路径依赖一个
 * 尚未接线的持久层，并让 `architecture.test.ts` 允许 `node:sqlite` 的范围被撑大。
 * 反过来，**建索引这条路径本来就持有库、本来就要对每个文件做 stat**——它是
 * `mtime + size` 快筛（`02` §3.3）天然的唯一调用点：不接这里，"同事改了文件、
 * 重跑索引仍跳过它"就是真实缺陷（正是本函数原先内联判断的 bug 面）。
 * 悬停路径需要的是"本符号的定义过没过期"，那要 `symbols` 表 + 就地纠偏
 * （`04` §7.3.2），属于索引查询的另一条接线，和本模块的三态无重叠。
 */
export async function buildIndex(
  opts: BuildOptions,
  db: SymbolDbLike,
  syntax: SyntaxHandle,
): Promise<BuildResult> {
  const started = performance.now();
  const batchSize = Math.max(1, Math.trunc(opts.batchSize ?? DEFAULT_BATCH_SIZE));
  const allFiles = collectFiles(opts.workspaceRoot, opts.roots).filter(
    (abs) => langFromPath(toRelPath(opts.workspaceRoot, abs)) !== null,
  );

  const errors: BuildResult['errors'] = [];
  let filesIndexed = 0;
  let filesSkipped = 0;
  let symbolsWritten = 0;
  let interrupted = false;

  const repoId = ensureRepo(db, opts.workspaceRoot);

  // 预处理：先 stat 一遍并挑出"确实要重建"的文件。这一遍不写库，所以可以在
  // 批事务之外做，也顺便让进度条的 `filesTotal` 立即有意义。
  const jobs: FileJob[] = [];
  let filesDone = 0;
  let pendingYield = 0;
  for (const abs of allFiles) {
    if (isAborted(opts)) {
      interrupted = true;
      break;
    }
    // 预处理对 76,071 个文件也是一整块同步代码；每 2,000 个让出一次（02 §3.3 的
    // 后台扫描口径），否则 Ctrl+C 在预处理期间同样投递不进来。
    pendingYield += 1;
    if (pendingYield >= 2000) {
      pendingYield = 0;
      await yieldToEventLoop();
    }
    const relPath = toRelPath(opts.workspaceRoot, abs);
    let stat;
    try {
      stat = statSync(abs);
    } catch (err) {
      errors.push({ file: relPath, message: errorText(err) });
      filesDone += 1;
      continue;
    }
    const mtimeMs = Math.trunc(stat.mtimeMs);
    const size = stat.size;
    const existing = readExistingFile(
      db.prepare('SELECT id FROM files WHERE rel_path = ?').get(relPath),
    );
    let verdict: StalenessVerdict = 'unknown';
    if (existing !== null) {
      // 过期判断的唯一实现是 `index/staleness.ts`。这里曾内联写过一份
      // `index_state === 2 && mtime === … && size === …`，两处规则一旦漂移，
      // "哪条路径会漏掉已过期文件"只能靠人比对——而这是正确性问题（给读者旧定义）。
      // 现在跳过与否只看 `checkFileStaleness` 的三态：fresh 跳过；stale / unknown
      // 都要重抽（unknown = 库里没有该 file_id，与"新文件"同一条路）。
      verdict = checkFileStaleness(db, existing.id, mtimeMs, size);
    }
    if (verdict === 'fresh') {
      // 02 §3.3 的快筛：mtime + size 都没变就跳过（精判 content_hash 留给调用方）。
      filesSkipped += 1;
      filesDone += 1;
      continue;
    }
    jobs.push({
      absPath: abs,
      relPath,
      mtimeMs,
      size,
      fileId: existing === null ? null : existing.id,
    });
    filesDone += 1;
  }

  const filesTotal = allFiles.length;
  // 预处理里已经"定案"的文件（跳过的 + stat 失败的）在批处理期间不再变化，
  // 进度条从这里接着往下走，而不是从 0 重新计数。
  const finalizedBefore = filesDone - jobs.length;
  // 只报"已定案"的数量，**不报预处理走完的 filesTotal**：预处理只是 stat，没有产出
  // 任何符号，把 filesDone 报到 100% 会让 CLI 打出「[100%] 50/50 文件，0 符号」这种
  // 容易误读成"建库失败、一个符号都没抽到"的进度行（实测踩过）。
  opts.onProgress?.({
    filesDone: finalizedBefore,
    filesTotal,
    symbolsDone: symbolsWritten,
    currentFile: '',
  });

  // 分批事务：每批 BEGIN … COMMIT，批尾看 signal。
  for (let start = 0; start < jobs.length; start += batchSize) {
    if (isAborted(opts)) {
      interrupted = true;
      break;
    }
    const batch = jobs.slice(start, start + batchSize);
    db.exec('BEGIN');
    try {
      for (let offset = 0; offset < batch.length; offset += 1) {
        const job = batch[offset];
        if (job === undefined) continue;
        if (isAborted(opts)) {
          interrupted = true;
          break;
        }
        const lang = langFromPath(job.relPath);
        if (lang === null) continue; // collectFiles 已过滤，这里是类型收窄
        try {
          symbolsWritten += indexOneFile(db, repoId, job, lang, syntax);
          filesIndexed += 1;
        } catch (err) {
          errors.push({ file: job.relPath, message: errorText(err) });
          markFileFailed(db, repoId, job, lang);
        }
        opts.onProgress?.({
          filesDone: finalizedBefore + start + offset + 1,
          filesTotal,
          symbolsDone: symbolsWritten,
          currentFile: job.relPath,
        });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    if (interrupted) break;
    // 批已提交；让出事件循环，`SIGINT` 才能在此刻被投递、`abort()` 才能被下一批看到。
    await yieldToEventLoop();
  }

  // 完成标记（04 §3.3.1：`meta.index_status` / `meta.index_built_at`）。
  const finishedAt = Date.now();
  setMeta(db, 'index_status', interrupted ? 'interrupted' : 'complete', finishedAt);
  setMeta(db, 'index_built_at', String(finishedAt), finishedAt);
  setMeta(db, 'index_roots', JSON.stringify(opts.roots), finishedAt);
  setMeta(db, 'index_files_indexed', String(filesIndexed), finishedAt);
  setMeta(db, 'index_symbol_count', String(symbolsWritten), finishedAt);

  return {
    filesIndexed,
    filesSkipped,
    symbolsWritten,
    durationMs: Math.round(performance.now() - started),
    interrupted,
    errors,
  };
}

/** 索引一个文件：读内容 → 抽符号 → 写 files + symbols → 删旧符号。返回写入的符号数。 */
function indexOneFile(
  db: SymbolDbLike,
  repoId: number,
  job: FileJob,
  lang: string,
  syntax: SyntaxHandle,
): number {
  const source = readFileSync(job.absPath, 'utf8');
  const contentHash = createHash('sha256').update(source, 'utf8').digest();
  const contentHashBytes = new Uint8Array(contentHash);
  const lineCount = countLines(source);
  const nowMs = Date.now();

  const fileId = upsertFileRow(db, repoId, job, lang, contentHashBytes, lineCount, nowMs);
  const extracted = collectSymbols(syntax, source, job.relPath);
  const ordinals = assignOrdinals(extracted);

  const survivingUids = new Set<string>();
  for (let i = 0; i < extracted.length; i += 1) {
    const symbol = extracted[i];
    if (symbol === undefined) continue;
    const ordinal = ordinals[i] ?? 0;
    const uid = computeUid(job.relPath, symbol.qualName, symbol.name, ordinal, lang);
    const gkey = computeGkey(symbol.qualName, symbol.name, ordinal, lang);
    // body_hash 只在有函数体时给值；非函数符号（类/枚举/声明/宏）按 02 §1.3 留 NULL。
    // 04 §4.8.2：非函数符号不参与 body_hash 失效，它们本来也不进缓存集合（R6）。
    const bodyHashBytes =
      symbol.body === null ? null : computeBodyHash(symbol.signature, symbol.body);

    upsertSymbol(db, {
      fileId,
      uid,
      gkey,
      name: symbol.name,
      qualName: symbol.qualName,
      ordinal,
      lang,
      kind: KIND_BY_TAG[symbol.kindTag],
      signature: symbol.signature === '' ? null : symbol.signature,
      startLine: symbol.startLine,
      endLine: symbol.endLine,
      isDefinition: symbol.isDefinition,
      bodyHash: bodyHashBytes,
      contentKey: null,
      documented: false,
      hoverCount: 0,
      lastHoveredAt: null,
    });
    survivingUids.add(uidHex(uid));
  }

  // 本次不再出现的旧符号：只删它们（它们的内容确实该失效），保留仍在的符号的
  // `layer_contents`。不能用"先删该文件全部 symbols 再重插"——那会级联删掉所有
  // 未变符号的缓存内容，等于 R3 的坑换了个入口。
  for (const oldUid of existingUids(db, fileId)) {
    if (!survivingUids.has(uidHex(oldUid))) {
      db.prepare('DELETE FROM symbols WHERE file_id = ? AND uid = ?').run(fileId, oldUid);
    }
  }

  db.prepare('UPDATE files SET index_state = 2, indexed_at = ? WHERE id = ?').run(nowMs, fileId);
  return extracted.length;
}

/**
 * 解析失败的文件标 `index_state = 3`（02 §1.2），重跑时会重试。
 *
 * 按 `rel_path` upsert 而不是按 `job.fileId`：`indexOneFile` 有可能在**插入 files
 * 行之前**就抛错（读文件失败、stat 之后文件被删），此时 `job.fileId` 仍是 null，
 * 只按 id 更新会把"这次没索引成"这件事丢掉，下次重跑还得靠 mtime 兜。按
 * `rel_path` 写就能保证"失败这件事本身被记录下来"。
 */
function markFileFailed(db: SymbolDbLike, repoId: number, job: FileJob, lang: string): void {
  const nowMs = Date.now();
  const emptyHash = new Uint8Array(32);
  db.prepare(
    `INSERT INTO files(repo_id, path, rel_path, lang, size, mtime_ms, content_hash,
                       line_count, index_state, indexed_at, dirty)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 3, ?, 0)
     ON CONFLICT(rel_path) DO UPDATE SET
       index_state = 3, indexed_at = excluded.indexed_at, lang = excluded.lang`,
  ).run(repoId, job.absPath, job.relPath, lang, job.size, job.mtimeMs, emptyHash, nowMs);
}

/** 行数：`\n` 的个数 + 1（空文件按 1 行算，与 `line_count` 的用途一致）。 */
function countLines(source: string): number {
  let count = 1;
  for (let i = 0; i < source.length; i += 1) {
    if (source.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/** 确保 `repo` 行存在，返回其 id（02 §1.2：`root_path` 的语义是工作区根）。 */
function ensureRepo(db: SymbolDbLike, workspaceRoot: string): number {
  const nowMs = Date.now();
  db.prepare(
    `INSERT INTO repo(root_path, head_commit, last_seen_at) VALUES (?, NULL, ?)
     ON CONFLICT(root_path) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
  ).run(workspaceRoot, nowMs);
  const raw = db.prepare('SELECT id FROM repo WHERE root_path = ?').get(workspaceRoot);
  if (raw === null || typeof raw !== 'object') throw new Error('repo 行写入后取不到 id');
  const id = (raw as Record<string, unknown>)['id'];
  if (typeof id !== 'number') throw new Error('repo.id 不是整数');
  return id;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * `AbortSignal.aborted` 的取值。
 *
 * `exactOptionalPropertyTypes` 关闭时 `signal?.aborted` 的类型是 `boolean | undefined`，
 * 与字面量 `true` 比较不会收窄。抽成一个显式返回 `boolean` 的函数后，判断处不再
 * 出现"`false | undefined` 与 `true` 无重叠"的误报，也让"什么算中断"只有一个定义。
 */
function isAborted(opts: { signal?: AbortSignal }): boolean {
  return opts.signal !== undefined && opts.signal.aborted;
}

/**
 * 把事件循环让出去一个回合（`setImmediate`）。
 *
 * **为什么必须有这一步**：`buildIndex` 里其余工作全是同步的（读文件、tree-sitter、
 * 执行 SQL）。`async` 函数一行 `await` 都没有时，整个函数就是一整块同步代码，Node
 * 连信号都投递不进来——实测 `Ctrl+C` 要等整库建完才被处理，退化成"杀不掉"。
 * 每批提交后让出一回合，`SIGINT` 才能在本批结束时被投递，`controller.abort()`
 * 也才能被下一批开头的 `isAborted` 看到。
 */
function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * `.codeindex` 的存在性探测。
 *
 * `05` §M4 的 DoD 要求「`.codeindex` 不存在时给出明确提示而不是崩溃」，同时
 * `05 §M4` 第 1 条把 `.codeindex` 定位成「测量基准与过期检查对象」——**它不是生产
 * 输入**（生产抽取是 tree-sitter，不依赖 ctags）。所以这里只产提示，不改变建库行为。
 */
export interface IndexEnvironment {
  /** `<workspaceRoot>/.codeindex` 是否存在。 */
  codeindexPresent: boolean;
  /** 给用户看的提示行（中文）；为空表示没有需要提示的。 */
  notes: string[];
}

export function probeIndexEnvironment(workspaceRoot: string): IndexEnvironment {
  const codeindexPath = path.join(workspaceRoot, '.codeindex');
  const codeindexPresent = fs.existsSync(codeindexPath);
  const notes: string[] = [];
  if (!codeindexPresent) {
    notes.push(
      `未找到 ${codeindexPath}：建库不需要它（生产抽取走 tree-sitter，不依赖 ctags），` +
        '它只作测量基准与过期检查对照；本次按 --roots 的范围继续。',
    );
  }
  return { codeindexPresent, notes };
}

/** 打开 / 新建索引库：**委托** `cache/sqlite.ts`，本文件不再持有任何连接配置。 */
export interface OpenIndexOptions {
  /** true 时只读打开（宿主路径用）；建库路径传 false（默认）。 */
  readonly?: boolean;
}

/**
 * 打开索引库（不存在则新建）并确保 schema 就绪。
 *
 * **连接与 schema 的唯一实现在 `cache/sqlite.ts` + `cache/schema.ts`**，本函数只做
 * 「按 `index build` 的需要调用它」：
 * - `openDatabase({ file, readOnly })` 负责 02 §1.0 的 PRAGMA、`application_id` 判定
 *   （拒绝别人的 .db）、单事务建库与回读断言；
 * - `migrate(handle)` 负责 02 §8.1 的 `user_version` 升级（可写连接才做）。
 *
 * 这里的 `DatabaseSync → SymbolDbLike` 是**结构兼容**的（两者都是
 * `exec/prepare/run/get/all/close`，`run` 返回 `{changes, lastInsertRowid}`），
 * 不需要适配层，也不会让 `node:sqlite` 出现在 `cache/sqlite.ts` 之外——
 * `test/unit/architecture.test.ts` 断言 3 就是拦这个的。
 *
 * 只读模式打开一个不存在 / 不是本插件的库会抛中文错误（02 §8.2），不返回半可用句柄。
 *
 * **不接受 `:memory:`**：内存库的 `journal_mode` 只能是 `memory`，而 02 §1.0 要求回读断言
 * `wal`（缓存库靠 WAL 让预热写与悬停读并发），因此 `openDatabase` 两种模式下都会抛错。
 * 这不是本函数加的判定，是连接配置的必然结果；需要临时库的测试请用临时目录里的真实文件。
 */
export function openIndexDatabase(outPath: string, options: OpenIndexOptions = {}): SymbolDbLike {
  const readOnly = options.readonly === true;
  const handle = openDatabase({ file: outPath, readOnly });
  if (!readOnly) migrate(handle);
  return handle.raw;
}
