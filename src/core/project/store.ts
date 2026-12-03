/**
 * 项目地图的落盘格式：序列化、版本校验、恢复，以及「文件被改名/移动后旧链接怎么办」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么值得落盘
 * ─────────────────────────────────────────────────────────────────────────
 * 实测（OpenHarmony `source/`，24 万目录、20 万目录上限）：全量扫描 17 秒，产出
 * 5 万条目、10MB JSON——gzip 后 0.88MB、解析 13ms；带缓存重扫 2.3 秒。用户的核心
 * 用法是「反复打开同一个大项目」，17 秒的代价不能每次都付。所以：
 *
 * - **地图本身**（条目 + 统计）落盘，下次启动直接读（几十毫秒）；
 * - **目录指纹缓存**（`DirCacheEntry`）一并落盘，重扫时 2.3 秒内完成增量更新。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么不用 SQLite
 * ─────────────────────────────────────────────────────────────────────────
 * 地图是**整体替换**的产物：一次扫描得到一个完整快照，没有按行查询/局部更新的需求。
 * 放进 `symbols` 那套关系表反而要新增三张表、写迁移，而它和符号索引的生命周期也
 * 不一致（符号按文件增量，地图按整棵树重建）。gzip + JSON 在这里更简单也更快。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 文件被改名/移动后：旧链接怎么处理
 * ─────────────────────────────────────────────────────────────────────────
 * **地图本身不需要「重定位」**：条目全部从当前目录树重新扫描得到，被删的文件自然
 * 消失、被改名的文件以新路径重新出现。真正会留下旧链接的是两类**外部引用**：
 *
 * 1. `learned`（用户确认过的「说法 → 路径」）：指向一个已经不存在的路径；
 * 2. `TrailStep`（阅读路径）：指向一个已经移动的符号。
 *
 * 本模块提供 {@link pruneLearned} 与 {@link relocateTrail}：
 * - `learned` 指向的路径若已不存在，**按名字重新对齐**一次（同名目录确实唯一时
 *   改指过去），对不上就删除并报告——不静默保留一条点开是空目录的链接；
 * - 阅读路径里某个文件已不存在时，明确标记为 `stale`（由调用方决定是隐藏还是灰显），
 *   **不**尝试猜测它搬到哪里去了：静态信息不足以支持这种猜测，猜错比丢一条更糟。
 *
 * 本文件属于 `src/core/**`：不 import `vscode`、不 import `node:sqlite`；允许 `node:fs`
 * （与 `index/build.ts` 同一口径）。读写文件失败一律返回 `null` / 不抛错——地图是
 * 优化，不是主路径的依赖。
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { DirCacheEntry, MarkerFingerprint } from './scan.ts';
import { baseNameOfPath } from './scan.ts';
import type { MapEntry, MapEntryKind, ProjectMap, TrailStep } from './types.ts';

/**
 * 落盘格式版本。**改动条目字段或压缩结构时必须加一**，旧文件会被判为无效并重扫。
 *
 * 为什么必须有这一位：地图是缓存，但错误地解读一份旧格式缓存比没有缓存危险得多
 * （会把不存在的入口展示给用户）。宁可再生一次。
 */
export const MAP_STORE_VERSION = 2;

/** 条目种类在落盘时压成单字符（5 万条目 × 每条约 10 字节的分类开销，值得压）。 */
const KIND_CODE: Readonly<Record<MapEntryKind, string>> = Object.freeze({
  dir: 'd', readme: 'r', bundle: 'b', target: 't', symbol: 's',
});
const CODE_KIND: Readonly<Record<string, MapEntryKind>> = Object.freeze({
  d: 'dir', r: 'readme', b: 'bundle', t: 'target', s: 'symbol',
});

/**
 * 条目的行式表示：`[path, kindCode, name, summary, moduleId, fileCount, line]`。
 *
 * 用定长数组而不是对象：5 万条目省掉 5 万个重复的键名，实测 JSON 从 14.6MB 降到
 * 10.1MB。校验时逐位检查类型，任何一位不合格就整份判废——**不做部分抢救**：
 * 一份字段错位的地图会让检索给出错误路径，比没有地图糟。
 */
type WireEntry = [string, string, string, string, string, number, number];
/** 指纹行式：`[name, mtimeMs, size]`。 */
type WireMarker = [string, number, number];
/** 一个目录的缓存：`[relPath, markers]`。只落盘**有标记文件**的目录（无标记的目录重扫时
 *  反正要建条目，没有任何可省的工作；实测这部分占 20 万目录里的 17.5 万，落盘它们
 *  只会让文件大三倍而不加快任何事）。 */
type WireDir = [string, WireMarker[]];

/** 落盘的整体形状。 */
interface WireMap {
  v: number;
  /** 工作区根（绝对路径）。读回来时由调用方比对，不一致就整份作废。 */
  root: string;
  builtAt: number;
  dirs: number;
  files: number;
  truncated: boolean;
  durationMs: number;
  entries: WireEntry[];
  cache: WireDir[];
  /** 「用户说法 → 路径」映射。随地图一起保存，因为它只在同一棵树上有意义。 */
  learned: [string, string[]][];
}

/** 序列化的输入。 */
export interface MapSnapshot {
  map: ProjectMap;
  cache: ReadonlyMap<string, DirCacheEntry>;
  learned?: ReadonlyMap<string, readonly string[]>;
}

/** 把一份快照编成可落盘的字符串（UTF-8 JSON，调用方负责 gzip/write）。 */
export function serializeMap(snapshot: MapSnapshot): string {
  const entries: WireEntry[] = snapshot.map.entries.map((entry) => [
    entry.path,
    KIND_CODE[entry.kind],
    entry.name,
    entry.summary,
    entry.moduleId,
    entry.fileCount ?? 0,
    entry.line ?? 0,
  ]);
  const cache: WireDir[] = [];
  for (const [relPath, segment] of snapshot.cache) {
    if (segment.markers.length === 0) continue;
    cache.push([
      relPath,
      segment.markers.map((marker) => [marker.name, marker.mtimeMs, marker.size]),
    ]);
  }
  const learned: [string, string[]][] = [];
  for (const [phrase, paths] of snapshot.learned ?? []) {
    if (paths.length > 0) learned.push([phrase, [...paths]]);
  }
  const wire: WireMap = {
    v: MAP_STORE_VERSION,
    root: snapshot.map.root,
    builtAt: snapshot.map.stats.builtAt,
    dirs: snapshot.map.stats.dirs,
    files: snapshot.map.stats.files,
    truncated: snapshot.map.stats.truncated,
    durationMs: snapshot.map.stats.durationMs,
    entries,
    cache,
    learned,
  };
  return JSON.stringify(wire);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 解一行条目；任何一位不合格返回 `null`（整份随之判废）。 */
function parseEntry(row: unknown): MapEntry | null {
  if (!Array.isArray(row) || row.length < 7) return null;
  const [path, code, name, summary, moduleId, fileCount, line] = row as unknown[];
  if (!isString(path) || !isString(code) || !isString(name) || !isString(summary) || !isString(moduleId)) return null;
  if (!isFiniteNumber(fileCount) || !isFiniteNumber(line)) return null;
  const kind = CODE_KIND[code];
  if (kind === undefined) return null;
  // 路径必须是相对根、无前导斜杠：绝对路径会被拼到工作区外。
  if (path.startsWith('/') || path.includes('\\')) return null;
  const entry: MapEntry = { path, kind, name, summary, moduleId };
  // `dir` 条目的 `fileCount` 一律保留（含 0）：扫描时根目录这类「一个文件都没有」的
  // 目录确实是 0，丢掉这一位会让同一份地图「落盘再读回」与直读内存的结果不等。
  if (kind === 'dir') entry.fileCount = fileCount;
  // 0 表示「没有行号」，与省略字段等价；只有真正解析到行号时才带上。
  if (line > 0) entry.line = line;
  return entry;
}

function parseMarker(row: unknown): MarkerFingerprint | null {
  if (!Array.isArray(row) || row.length < 3) return null;
  const [name, mtimeMs, size] = row as unknown[];
  if (!isString(name) || !isFiniteNumber(mtimeMs) || !isFiniteNumber(size)) return null;
  return { name, mtimeMs, size };
}

/** 反序列化的结果：`null` 表示这份数据不可用（版本不符 / 结构损坏 / 根不匹配）。 */
export interface LoadedSnapshot {
  map: ProjectMap;
  cache: Map<string, DirCacheEntry>;
  learned: Map<string, string[]>;
}

/**
 * 解析落盘内容。
 *
 * `expectedRoot` 必须提供：缓存里存的是**相对路径**，换个工作区根之后这些相对路径
 * 指向的是另一批文件。根不一致时返回 `null`（调用方重新扫描），而不是把 A 项目的
 * 地图拿去回答 B 项目的问题。
 */
export function parseMap(raw: string, expectedRoot: string): LoadedSnapshot | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (value['v'] !== MAP_STORE_VERSION) return null;
  if (!isString(value['root'])) return null;
  if (normalizeRoot(value['root']) !== normalizeRoot(expectedRoot)) return null;

  const rawEntries = value['entries'];
  if (!Array.isArray(rawEntries) || rawEntries.length === 0) return null;
  const entries: MapEntry[] = [];
  for (const row of rawEntries) {
    const entry = parseEntry(row);
    if (entry === null) return null;
    entries.push(entry);
  }

  const cache = new Map<string, DirCacheEntry>();
  const rawCache = value['cache'];
  if (Array.isArray(rawCache)) {
    // 缓存片段只存指纹，条目从 `entries` 反推。**必须真的反推出来**：`scanProject`
    // 复用片段时会直接拿 `segment.entries` 当地条目用，给空数组等于「增量重扫之后
    // 所有目录条目一起消失」——扫描结果看起来正常（Dirs 计数对），但检索什么都找不到。
    const entriesByDir = new Map<string, MapEntry[]>();
    for (const entry of entries) {
      const dir = entry.kind === 'dir' ? entry.path : parentDir(entry.path);
      const list = entriesByDir.get(dir);
      if (list === undefined) entriesByDir.set(dir, [entry]);
      else list.push(entry);
    }
    for (const row of rawCache) {
      if (!Array.isArray(row) || row.length < 2) return null;
      const [relPath, rawMarkers] = row as unknown[];
      if (!isString(relPath) || !Array.isArray(rawMarkers)) return null;
      const markers: MarkerFingerprint[] = [];
      for (const rawMarker of rawMarkers) {
        const marker = parseMarker(rawMarker);
        if (marker === null) return null;
        markers.push(marker);
      }
      cache.set(relPath, { markers, entries: entriesByDir.get(relPath) ?? [] });
    }
  }

  const learned = new Map<string, string[]>();
  const rawLearned = value['learned'];
  if (Array.isArray(rawLearned)) {
    for (const row of rawLearned) {
      if (!Array.isArray(row) || row.length < 2) continue;
      const [phrase, paths] = row as unknown[];
      if (!isString(phrase) || !Array.isArray(paths)) continue;
      learned.set(phrase, paths.filter(isString));
    }
  }

  const builtAt = isFiniteNumber(value['builtAt']) ? value['builtAt'] : 0;
  const dirs = isFiniteNumber(value['dirs']) ? value['dirs'] : entries.length;
  const files = isFiniteNumber(value['files']) ? value['files'] : 0;
  const truncated = value['truncated'] === true;
  const durationMs = isFiniteNumber(value['durationMs']) ? value['durationMs'] : 0;

  return {
    map: { root: expectedRoot, entries, stats: { dirs, files, truncated, builtAt, durationMs } },
    cache,
    learned,
  };
}

/** 根路径归一：去掉末尾分隔符，统一分隔符。Windows 下大小写不敏感由调用方决定，
 *  这里只做形态归一（不做 `toLowerCase`，避免把区分大小写的文件系统也吞掉）。 */
function normalizeRoot(root: string): string {
  return root.split('\\').join('/').replace(/\/+$/u, '');
}

/** 文件路径的父目录（`''` → `''`）。 */
function parentDir(path: string): string {
  const at = path.lastIndexOf('/');
  return at === -1 ? '' : path.slice(0, at);
}

/* ------------------------------------------------------------------ */
/* 文件读写                                                            */
/* ------------------------------------------------------------------ */

/**
 * 原子写入：先写 `.tmp` 再 `rename`。
 *
 * 为什么必须原子：地图文件有 0.9MB，写到一半被中断（用户关了 VS Code、磁盘满）会
 * 留下半截 JSON，下次解析失败本来也会重扫；但**半截文件与有效文件无法区分**，
 * 排查时会被误当成「缓存写坏了」。`rename` 在同一文件系统内是原子的，写失败时
 * 原文件保持不变。
 */
export function writeMapFile(file: string, snapshot: MapSnapshot): boolean {
  const temp = `${file}.tmp`;
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(temp, serializeMap(snapshot), 'utf8');
    renameSync(temp, file);
    return true;
  } catch {
    try {
      rmSync(temp, { force: true });
    } catch {
      // 清理失败不影响结论：这次写入本来就失败了。
    }
    return false;
  }
}

/** 读取地图文件。文件不存在、损坏、根不匹配都返回 `null`。 */
export function readMapFile(file: string, expectedRoot: string): LoadedSnapshot | null {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  return parseMap(raw, expectedRoot);
}

/* ------------------------------------------------------------------ */
/* 旧链接：learned 与阅读路径                                          */
/* ------------------------------------------------------------------ */

/** `pruneLearned` 的结果。`retargeted` / `removed` 都要能说给用户听。 */
export interface PruneResult {
  /** 仍然有效的映射。 */
  learned: Map<string, string[]>;
  /** 按名字重新对齐到新路径的（旧路径 → 新路径）。 */
  retargeted: { phrase: string; from: string; to: string }[];
  /** 对不上、被删除的（说法 + 旧路径）。 */
  removed: { phrase: string; path: string }[];
}

/**
 * 让 `learned` 与当前地图对齐。
 *
 * 规则（对应「改名/移动后重定位旧链接，或明确作废」这条要求）：
 * 1. 路径仍在 → 保留；
 * 2. 路径不在了，但地图里**恰好有一个**目录的末段与它原来的末段相同 → 改指过去
 *    （这是「组件目录整体挪了位置」的常见情形，例如 `src/foo` → `modules/foo`）；
 * 3. 同名目录有多个或一个都没有 → 删除，并报告出来。**不猜**：在有多个同名目录时
 *    猜错会把用户带到完全不相干的模块，比丢一条坏链接严重。
 */
export function pruneLearned(
  learned: ReadonlyMap<string, readonly string[]>,
  entries: readonly MapEntry[],
): PruneResult {
  const existing = new Set<string>();
  const dirsByBase = new Map<string, string[]>();
  for (const entry of entries) {
    existing.add(entry.path);
    if (entry.kind !== 'dir') continue;
    const base = entry.name !== '' ? entry.name : baseNameOfPath(entry.path);
    const list = dirsByBase.get(base);
    if (list === undefined) dirsByBase.set(base, [entry.path]);
    else list.push(entry.path);
  }

  const result: PruneResult = { learned: new Map(), retargeted: [], removed: [] };
  for (const [phrase, paths] of learned) {
    const kept: string[] = [];
    for (const path of paths) {
      if (existing.has(path)) {
        kept.push(path);
        continue;
      }
      const candidates = dirsByBase.get(baseNameOfPath(path)) ?? [];
      if (candidates.length === 1 && candidates[0] !== undefined) {
        kept.push(candidates[0]);
        result.retargeted.push({ phrase, from: path, to: candidates[0] });
      } else {
        result.removed.push({ phrase, path });
      }
    }
    if (kept.length > 0) result.learned.set(phrase, [...new Set(kept)]);
  }
  return result;
}

/**
 * 阅读路径里的一步，附带它是否仍然有效。
 *
 * 为什么用「有效/失效」两态而不是索引：调用方可能只想灰显失效的那一步（用户还
 * 记得自己看过它），也可能希望整条路径从头开始——这个决定不属于本模块。
 */
export interface TrailCheck extends TrailStep {
  /** `false` 表示这一步指向的文件已不存在（被删或被移走）。 */
  valid: boolean;
}

/**
 * 标记阅读路径里已经失效的步骤。
 *
 * **不做重定位**：阅读路径记录的是「我在这个文件、这一行看过这个符号」，文件一旦
 * 被移走，这一行的内容也不保证还在。重定位需要按符号名重新在整棵树里找定义，
 * 那是另一条链路（`fuzzy.ts`）的职责，而且同名符号在 C++ 里极其常见。所以这里只
 * 回答「还是不是同一个文件」，把决定权交给界面。
 *
 * 判定依据：调用方传入**工作区里当前存在的文件路径集合**（由 vscode 层用
 * `vscode.workspace.findFiles` 或已有的符号索引给出），而不是拿地图的目录条目猜。
 * 为什么不用地图猜：地图**不收录 .cpp/.h**，拿「是否位于某个已知目录之下」判断会
 * 让几乎所有源码路径都判为有效（任何路径都位于某个已知目录下），等于没检查。
 */
export function checkTrail(
  trail: readonly TrailStep[],
  existingFiles: ReadonlySet<string>,
): TrailCheck[] {
  return trail.map((step) => ({ ...step, valid: existingFiles.has(step.relPath) }));
}

/** 地图文件在某工作区缓存目录下的默认文件名。调用方决定目录。 */
export function defaultMapFileName(): string {
  return 'project-map.json';
}

/** 拼出地图文件路径（`cacheDir` 由 vscode 层给出，core 不碰 `vscode.globalStorageUri`）。 */
export function mapFilePath(cacheDir: string): string {
  return join(cacheDir, defaultMapFileName());
}
