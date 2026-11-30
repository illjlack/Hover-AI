/**
 * 项目地图的运行期服务：加载/续建/落盘、检索索引缓存、模块归属查询。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么这一层放在 core，而不是直接写进 vscode 层
 * ─────────────────────────────────────────────────────────────────────────
 * 「分步扫描 + 定期落盘 + 读回续扫」这套编排本身不依赖编辑器：它只用到
 * `scan.ts`、`store.ts`、`search.ts` 与一个「让出事件循环」的回调。放在 core 里，
 * 单测可以在纯 Node 下用临时目录把它整条链路跑一遍——包括「扫到一半被取消，重启后
 * 从磁盘继续」，这在编辑器里几乎没法自动测。vscode 层（`src/vscode/project-map.ts`）
 * 只负责把 `vscode.window.withProgress` 与状态栏接到这里的回调上。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三条硬约束（都来自任务要求）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **索引未完成时其他功能仍可用**：本服务不是启动依赖。`search()` 在没有地图时
 *    返回空结果而不是抛错；调用方（问项目命令）再降级到「只按结构树问」。扫描永远
 *    是可取消的，取消不会坏掉已经落盘的内容。
 * 2. **可中断、可续建**：扫描每 `chunkDirs` 个目录让出一次事件循环；每
 *    `saveIntervalMs` 写一次盘。进程被杀之后，下次 `build()` 读回缓存，只 stat
 *    标记文件，不重读内容（实测 OpenHarmony 全量 17s → 增量 2.3s）。
 * 3. **覆盖率诚实**：`status()` 原样给出 `truncated` 与已扫目录/文件数。界面必须
 *    照实说「只覆盖了一部分」，而不是把截断的地图当全量。
 *
 * 本文件属于 `src/core/**`：不 import vscode、不 import `node:sqlite`；允许
 * `node:fs`（经 `store.ts`）。不直接读目录（那是 `scan.ts` 的职责）。
 */

import { DEFAULT_MAX_DIRS, ProjectScanner } from './scan.ts';
import type { ScanStatus } from './scan.ts';
import { buildMapIndex, dirOf, searchMapIndex } from './search.ts';
import type { MapIndex, SearchOptions } from './search.ts';
import { readMapFile, pruneLearned, serializeMap, writeMapFile } from './store.ts';
import type { LoadedSnapshot } from './store.ts';
import type { MapEntry, MapSearchResult, ProjectMap } from './types.ts';
import { EMPTY_MAP } from './types.ts';

/** 每处理多少个目录让出一次事件循环。约 10–40ms 的工作量，UI 不会感到卡顿。 */
export const CHUNK_DIRS = 400;

/** 两次落盘之间的最小间隔。中断时最多丢这么多的工作量。 */
export const SAVE_INTERVAL_MS = 5_000;

/** 服务状态：给界面讲「现在能不能用、查到哪了」。 */
export interface ProjectMapStatus {
  /** `none`：没有地图也没有在扫；`building`：正在扫；`ready`：有一份可用的地图。 */
  state: 'none' | 'building' | 'ready';
  /** 地图里有多少条目（`ready` 时有意义）。 */
  entries: number;
  /** 已扫目录数（`building` 时是当前进度）。 */
  dirs: number;
  /** 已看到文件数。 */
  files: number;
  /** 命中缓存、没有重读内容的目录数。 */
  reused: number;
  /** 覆盖不完整（触顶截断）。 */
  truncated: boolean;
  /** 地图构建完成时间（`ready` 时）。 */
  builtAt: number;
  /** 上次全量/增量扫描耗时。 */
  durationMs: number;
}

/** 构造参数。 */
export interface ProjectMapServiceOptions {
  /** 工作区根（绝对路径）。 */
  root: string;
  /** 地图缓存文件路径（`mapFilePath(cacheDir)` 的结果）。 */
  file: string;
  /** 进入目录数的硬上限，默认 `DEFAULT_MAX_DIRS`。 */
  maxDirs?: number;
  /** 每处理多少目录让出一次，默认 {@link CHUNK_DIRS}。 */
  chunkDirs?: number;
  /** 两次落盘的最小间隔，默认 {@link SAVE_INTERVAL_MS}。 */
  saveIntervalMs?: number;
  /** 进度回调。**不保证每 chunk 都调**，调用方要能接受稀疏更新。 */
  onProgress?: (status: ProjectMapStatus) => void;
  /** 让出事件循环。默认 `setImmediate`；单测可注入即时返回。 */
  yieldControl?: () => Promise<void>;
  /** 当前时间（单测可注入）。 */
  now?: () => number;
}

/** 默认让出方式：`setImmediate` 在 Node 里把控制权还给事件循环，但不进定时器队列。 */
const defaultYield = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * 项目地图服务。
 *
 * 生命周期：`load()`（可选，读缓存）→ `build()`（扫完或取消）→ `search()` /
 * `outline()` / `moduleForPath()`。一个工作区一个实例；工作区变化时由 vscode 层
 * 新建一个并丢弃旧的（地图的根校验在 `store.ts` 里，换根必然重新扫描）。
 */
export class ProjectMapService {
  private readonly options: ProjectMapServiceOptions;
  private readonly root: string;
  private map: ProjectMap = EMPTY_MAP;
  private cache = new Map<string, import('./scan.ts').DirCacheEntry>();
  private learned = new Map<string, string[]>();
  /** 检索索引 + 它是按哪一份地图（`builtAt`）建的。两者必须一起换。 */
  private index: MapIndex | null = null;
  private indexBuiltAt = -1;
  /** 按路径排序的目录条目，供 `moduleForPath` 二分。与 `index` 同时失效。 */
  private sortedDirs: MapEntry[] = [];
  private building = false;
  /** 正在进行的那次构建；`build()` 并发调用时用来去重，`whenIdle()` 用来等它。 */
  private currentBuild: Promise<ProjectMapStatus> | null = null;
  private scanStatus: ScanStatus = { dirs: 0, files: 0, reused: 0, done: true, truncated: false };
  private lastSavedAt = 0;

  constructor(options: ProjectMapServiceOptions) {
    this.options = options;
    this.root = options.root;
  }

  /** 工作区根（与构造时一致）。 */
  get workspaceRoot(): string {
    return this.root;
  }

  /**
   * 读回上次的地图。返回是否成功。
   *
   * **不做增量校验**：文件里的地图就是上次扫描结束时的那一份。目录可能已经变了，
   * 但用它回答问题（「大概在哪个模块」）仍然有用；真正的刷新由 `build()` 触发，
   * 它复用 `cache` 做增量。
   */
  load(): boolean {
    const loaded: LoadedSnapshot | null = readMapFile(this.options.file, this.root);
    if (loaded === null) return false;
    this.applyLoaded(loaded);
    return true;
  }

  /** 当前是否已有一份可用地图（磁盘读回的或本次扫完的）。 */
  get ready(): boolean {
    return this.map.entries.length > 0;
  }

  /** 当前是否正在扫描。 */
  get scanning(): boolean {
    return this.building;
  }

  /** 状态快照。 */
  status(): ProjectMapStatus {
    return {
      state: this.building ? 'building' : (this.ready ? 'ready' : 'none'),
      entries: this.map.entries.length,
      dirs: this.scanStatus.dirs || this.map.stats.dirs,
      files: this.scanStatus.files || this.map.stats.files,
      reused: this.scanStatus.reused,
      truncated: this.building ? this.scanStatus.truncated : this.map.stats.truncated,
      builtAt: this.map.stats.builtAt,
      durationMs: this.map.stats.durationMs,
    };
  }

  /** 地图条目（只读）。没有地图时是空数组。 */
  get entries(): readonly MapEntry[] {
    return this.map.entries;
  }

  /**
   * 扫描（或增量重扫）整棵目录树。
   *
   * 每次调用都是一个完整的扫描过程：内部按 `chunkDirs` 分步，并在两次之间落盘。
   * 传 `signal` 可以取消——取消后仍然会把已扫部分落盘，下次从那里继续。
   *
   * 返回最终状态。**不会抛错**：读目录失败由 `scan.ts` 跳过，读写缓存失败由
   * `store.ts` 返回 `false`，都只影响「下次是否要重新扫」。
   */
  async build(options: { signal?: AbortSignal; forceFull?: boolean } = {}): Promise<ProjectMapStatus> {
    if (this.building) return this.currentBuild ?? this.status();
    this.building = true;
    this.currentBuild = this.runBuild(options);
    try {
      return await this.currentBuild;
    } finally {
      this.currentBuild = null;
    }
  }

  /**
   * 等当前这次扫描结束再返回状态；没有在扫时立刻返回。
   *
   * 为什么需要它：`build()` 在已经有人扫时**直接返回**（重复触发不该起第二遍扫描），
   * 于是「后台已经在建图、用户此刻按了问项目」拿到的是 `state: 'building'` 的快照，
   * 命令只能回复「还在建，稍等」。用户看到的是「我点了，它说稍等，但没有任何东西
   * 在等我」。这个入口让命令**等**那次扫描跑完——扫描本身是分步的，等待期间
   * 事件循环照常转。
   *
   * `signal` 只影响等待，不取消别人发起的扫描。
   */
  async whenIdle(signal?: AbortSignal): Promise<ProjectMapStatus> {
    const pending = this.currentBuild;
    if (pending === null) return this.status();
    if (signal === undefined) return pending;
    // 等「构建结束」或「调用方放弃」，谁先到用谁。
    const aborted = new Promise<null>((resolve) => {
      if (signal.aborted) resolve(null);
      else signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    const result = await Promise.race([pending, aborted]);
    return result ?? this.status();
  }

  /** `build()` 的实际执行体。拆出来是为了让 `build()` 只负责并发去重。 */
  private async runBuild(options: { signal?: AbortSignal; forceFull?: boolean }): Promise<ProjectMapStatus> {
    const now = this.options.now ?? Date.now;
    const yieldControl = this.options.yieldControl ?? defaultYield;
    const chunkDirs = Math.max(1, this.options.chunkDirs ?? CHUNK_DIRS);
    const saveIntervalMs = Math.max(0, this.options.saveIntervalMs ?? SAVE_INTERVAL_MS);
    this.lastSavedAt = now();

    const scanner = new ProjectScanner({
      root: this.root,
      maxDirs: this.options.maxDirs ?? DEFAULT_MAX_DIRS,
      // 取消后仍然要拿到已扫部分：`scanProject` 的语义就是「带着已扫部分返回」。
      signal: options.signal,
      previous: options.forceFull === true ? undefined : this.cache,
    });

    try {
      let status = scanner.advance(0);
      while (!status.done) {
        status = scanner.advance(chunkDirs);
        this.scanStatus = status;
        this.options.onProgress?.(this.status());
        // 定期落盘：中断（关窗口、进程被杀）之后 `build()` 能读回这里的内容继续。
        if (now() - this.lastSavedAt >= saveIntervalMs) {
          this.persist(scanner);
          this.lastSavedAt = now();
        }
        // 让出事件循环：不 await 的话整个扫描会阻塞扩展宿主，进度条一次都不刷新。
        await yieldControl();
      }
      const result = scanner.finish();
      this.map = result.map;
      this.cache = result.cache;
      this.scanStatus = scanner.status;
      this.resetDerived();
      this.persistWith(result.map, result.cache);
      this.lastSavedAt = now();
    } finally {
      // `building` 必须在**读出返回值之前**复位：进度回调与返回值都用 `status()`
      // 判断状态，残留的 `building = true` 会让「刚扫完」被报成「仍在扫」。
      this.building = false;
    }
    this.options.onProgress?.(this.status());
    return this.status();
  }

  /**
   * 在索引上检索。没有地图或没有命中时返回空结果（`entries: []`），调用方据此降级。
   *
   * 索引按地图的 `builtAt` 缓存：同一份地图连续查询不会重复建索引（18 万条目
   * 建一次约 0.9s，每个问题都建一次是不可接受的）。
   */
  search(query: string, options: SearchOptions = {}): MapSearchResult {
    if (!this.ready) return { query: query.trim(), entries: [], considered: 0, dropped: 0 };
    const index = this.ensureIndex();
    return searchMapIndex(index, query, { learned: this.learned, ...options });
  }

  /** 当前索引（供调用方做多次不同检索，避免反复取）。没有地图时返回 `null`。 */
  indexOrNull(): MapIndex | null {
    return this.ready ? this.ensureIndex() : null;
  }

  /**
   * 一个文件路径属于哪个模块目录（自底向上找最近的**已收录目录**）。
   *
   * 这是「自底向上」方向的基础：用户悬停一个陌生函数时，界面要能说「它在
   * `foundation/graphic/graphic_2d` 这个模块里」。地图只收录有标记文件或浅层的目录，
   * 所以结果可能比真实模块粗——那就返回找到的那一层，**不猜**。
   */
  moduleForPath(relPath: string): MapEntry | null {
    if (!this.ready || relPath === '') return null;
    const dirs = this.ensureSortedDirs();
    let current = relPath;
    // 从文件所在目录一路向上，第一个命中的就是最近模块。
    for (;;) {
      const hit = findByPath(dirs, current);
      if (hit !== null) return hit;
      const parent = current.lastIndexOf('/');
      if (parent <= 0) return null;
      current = current.slice(0, parent);
    }
  }

  /** 用户确认过的「说法 → 路径」映射（只读副本）。 */
  get learnedMap(): ReadonlyMap<string, readonly string[]> {
    return this.learned;
  }

  /**
   * 记下「用户说的这句话 = 这个模块」，并落盘。
   *
   * 只在用户**明确选中**某个入口后调用（不是模型说什么就记什么）。`paths` 是用户
   * 实际选中的模块目录；同一个说法再次确认时覆盖，避免越记越长。
   */
  learn(phrase: string, path: string): void {
    const key = phrase.trim();
    if (key === '' || path === '') return;
    const next = new Set(this.learned.get(key) ?? []);
    next.add(path);
    this.learned.set(key, [...next]);
    this.persistCurrent();
  }

  /**
   * 让 `learned` 与当前地图对齐（文件被改名/移动后）。
   *
   * 返回报告，供界面提示「N 条旧链接已失效」。地图为空时不做任何事——没有地图的
   * 情况下没法判断路径是否还有效，宁可不删。
   */
  pruneLearned(): ReturnType<typeof pruneLearned> | null {
    if (!this.ready) return null;
    const result = pruneLearned(this.learned, this.map.entries);
    this.learned = result.learned;
    if (result.retargeted.length > 0 || result.removed.length > 0) this.persistCurrent();
    return result;
  }

  /** 把当前地图与缓存写盘。没有地图时什么都不做。 */
  persistCurrent(): boolean {
    if (!this.ready) return false;
    return this.persistWith(this.map, this.cache);
  }

  /* ---------------------------------------------------------------- */

  private applyLoaded(loaded: LoadedSnapshot): void {
    this.map = loaded.map;
    this.cache = loaded.cache;
    this.learned = loaded.learned;
    this.scanStatus = {
      dirs: loaded.map.stats.dirs,
      files: loaded.map.stats.files,
      reused: 0,
      done: true,
      truncated: loaded.map.stats.truncated,
    };
    this.resetDerived();
  }

  /** 地图换了：索引、目录表全部作废，下次查询时重建。 */
  private resetDerived(): void {
    this.index = null;
    this.indexBuiltAt = -1;
    this.sortedDirs = [];
  }

  private ensureIndex(): MapIndex {
    if (this.index !== null && this.indexBuiltAt === this.map.stats.builtAt) return this.index;
    this.index = buildMapIndex(this.map);
    this.indexBuiltAt = this.map.stats.builtAt;
    return this.index;
  }

  /** 目录条目按路径排序（`moduleForPath` 的二分基础）。 */
  private ensureSortedDirs(): MapEntry[] {
    if (this.sortedDirs.length === 0) {
      this.sortedDirs = this.map.entries
        .filter((entry) => entry.kind === 'dir')
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }
    return this.sortedDirs;
  }

  /** 扫描中途落盘：用当前扫描器已产出的部分。 */
  private persist(scanner: ProjectScanner): void {
    const partial = scanner.finish();
    this.persistWith(partial.map, partial.cache);
  }

  private persistWith(map: ProjectMap, cache: ReadonlyMap<string, import('./scan.ts').DirCacheEntry>): boolean {
    return writeMapFile(this.options.file, { map, cache, learned: this.learned });
  }
}

/** 在按路径排序的目录表里精确查找。 */
function findByPath(sorted: readonly MapEntry[], path: string): MapEntry | null {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const entry = sorted[mid];
    if (entry === undefined) return null;
    if (entry.path < path) low = mid + 1;
    else high = mid;
  }
  const hit = sorted[low];
  return hit !== undefined && hit.path === path ? hit : null;
}

/** 序列化辅助：导出给诊断命令/测试用（与 `store.ts` 的口径一致）。 */
export { serializeMap, dirOf };
