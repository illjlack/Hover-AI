/**
 * `<工作区>/.codeindex/*.tags` 的**惰性持有者**（悬停/面板共用一份实例）。
 *
 * 为什么需要这一层：`createTagIndex()` 自己只负责「打开一个已存在的 tags 文件」，
 * 文件不存在时**直接抛错**（见 `ctags.ts` 的工厂说明：索引缺失与查无此符号是两种
 * 事实，不能混）。而扩展在绝大多数用户工作区里根本没有 `.codeindex` 目录——
 * 那段代码不能每次悬停都抛一次异常再吞掉，也不该把「有没有索引」的判断散落到
 * `explain.ts` / `adapters.ts` 里。本模块把三件事收拢到一处：
 *
 * 1. **惰性**：构造时不碰磁盘。第一次真正需要索引（第一次悬停/面板请求）才
 *    `existsSync` + 打开。`createTagIndex` 的构造实测 0 ms（只读文件头 16 KB），
 *    放在请求路径上是噪声级开销（`docs/VERIFIED-FACTS.md` §5.1）。
 * 2. **可失败**：候选文件都不存在、或存在但打不开（权限/坏文件），一律
 *    返回 `null`，**绝不抛错**。调用方（`extract` 的 `opts.index`）缺省时的
 *    行为与没有索引完全一致，于是「没建索引 = 调用关系退到改造前的值」，
 *    不会因为工作区没有 `.codeindex` 就让悬停恒空。
 * 3. **逐级向上找**：真实布局里索引在**工作区的父级**——`L2/source/foundation/graphic/
 *    graphic_2d` 是工作区根，索引在 `L2/.codeindex/`（向上 4 层）。只看工作区根这一层
 *    会让「索引其实在」变成「加载不到」，而状态栏/诊断又看不出来（§74.43）。所以沿
 *    父目录向上最多查 `MAX_UP_LEVELS` 层。**但 `rootDir` 永远是工作区根本身**，
 *    不是命中索引的那一层（`relativePath` 是纯字符串前缀裁剪，见 `get()` 里的长注释）。
 * 4. **失败结论带 TTL**：成功结论永久缓存（缓存的是 fd 句柄），失败结论只缓存
 *    `FAILURE_RETRY_MS` 毫秒——「先开空工作区、后用 CLI 生成索引」是常见流程，
 *    永久判死会让索引必须重载窗口才生效。TTL 到期后重新探测的代价是几次
 *    `existsSync`（最多 `MAX_UP_LEVELS + 1` 层 × 2 个候选名），且只在悬停时触发，
 *    不是每次悬停都 stat。打不开的候选只 warn 一次（按路径去重），避免 TTL 重试刷日志。
 *
 * 只打开 `graphic.tags` 优先、`all.tags` 兜底：前者是当前 670 工作区的主力索引
 * （20 万行），后者更大（94 万行）但覆盖面更广；同一层里两个都存在时**用小的那个**，
 * 因为悬停路径要的是「够用的定义位置」，不是全量符号目录。层与文件名的优先级是
 * 「近的层优先于文件名」：工作区根目录本身的 `all.tags` 会先于上层的 `graphic.tags`
 * 被选中——离工作区越近的索引越不可能属于别的子系统。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`；只读打开 tags 文件，
 * 不写任何东西（`createTagIndex` 的 fd 是 `r` 模式）。
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { createTagIndex } from './ctags.ts';
import type { TagIndex } from './ctags.ts';
import type { Logger } from '../log.ts';

/**
 * 候选文件名，按优先级排列。
 *
 * `graphic.tags` 先于 `all.tags`：两者都是 u-ctags 产物，查询成本随体积线性增长，
 * 而同名符号的正确收敛靠的是「唯一命中」判据（`calls.ts` 的 `createTagsResolver`），
 * 不是索引越大越好。小索引先命中，行为可预期。
 */
export const TAG_INDEX_FILE_NAMES: readonly string[] = Object.freeze(['graphic.tags', 'all.tags']);

/**
 * `ohos-wsl-reading` 生成的索引布局（实测于本机 `L2/.reading-index/`）：
 *
 * ```text
 * <root>/.reading-index/<scope>/current.json          ← {"generation": "gen-…", "root": "…", …}
 * <root>/.reading-index/<scope>/generations/<gen>/tags
 * ```
 *
 * 与 `.codeindex/*.tags` 的两点差别决定了它要单独处理：
 * 1. **路径是分代存放的**，文件名不固定，要先读 `current.json` 才知道打开哪一个；
 * 2. **`file` 字段是相对路径**（相对头部 `_TAG_PROC_CWD`），而 `.codeindex` 是绝对路径
 *    ——所以打开时要把 `baseDir` 传下去，见 `createTagIndex` 的同名选项。
 *
 * 顺序与 `TAG_INDEX_FILE_NAMES` 同向：`graphic` 小（本机 96 MB）先查，`all` 大
 * （6.4 GB、3690 万条）兜底。两者都是排序过的，查询走二分，体积只影响打开时的头部读取。
 */
export const READING_INDEX_SCOPES: readonly string[] = Object.freeze(['graphic', 'all']);

/**
 * 从工作区根向上最多再查几层父目录。
 *
 * 为什么是 4：本机真实布局是 `L2/source/foundation/graphic/graphic_2d`（工作区根），
 * 索引在 `L2/.codeindex/`。从 `graphic_2d` 走到 `L2`，中间要经过 `graphic`、
 * `foundation`、`source` 三个中间目录，落点是第 4 个祖先。**易混点在这里：
 * 「跳转次数」和「探查的目录数」差一**——工作区根本身也要查一次，往上每跳一级
 * 再多查一个目录，所以 `MAX_UP_LEVELS = 4` 表示「工作区根 + 4 个祖先，共 5 个目录」。
 * 旧注释把布局写成「4 层目录、3 次跳转」，实际 `graphic_2d → graphic → foundation
 * → source → L2` 是 4 次跳转、连起点共 5 个目录；按 3 去写等于少算一层，恰好把
 * 主验收场景（按 `docs/install.md` 推荐把工作区开在 `graphic_2d`）的索引挡在门外。
 *
 * 关于「越界命中别人项目」的顾虑：向上爬得越远，命中的 `.codeindex` 越可能不是
 * 当前源码树的。但在本机 L2 布局下，`/home/developer/L2/.codeindex/` 正属于
 * 这套源码，这条顾虑在这里不成立。真正防止误命中的不是深度上限本身，而是
 * 「近的层优先」：查找从工作区根逐级向外，任何一层先命中就停，因此工作区自带的
 * 索引永远压过更远的祖先目录。这个常量只是给搜索加一个尽头，不是唯一的正确性保障。
 */
export const MAX_UP_LEVELS = 4;

/**
 * 失败结论的有效期（毫秒）。
 *
 * 只作用于失败：成功缓存的是打开的 fd，重探会漏 fd、也会丢掉已查名字的缓存。
 * 失败 30 秒后允许重试，是为了覆盖「先开空工作区、再跑 CLI 生成索引」这条常见流程，
 * 又不至于让「真的没有索引」的工作区每次悬停都扫一遍父目录。
 */
const FAILURE_RETRY_MS = 30_000;

/**
 * 相对 `file` 字段的基准目录。
 *
 * 索引里记的 `root` 与「发现索引的那个目录」在软链工作区里是同一个物理目录的两种
 * 写法。两边 realpath 相同就用 `dir`（工作区根的写法），这样下游 `relativePath`
 * 用 `rootDir` 做前缀裁剪时不会因为路径词汇不同而全部落空。
 */
function resolveBaseDir(dir: string, recordedRoot: string): string {
  if (recordedRoot === '') return dir;
  try {
    if (realpathSync.native(dir) === realpathSync.native(recordedRoot)) return dir;
  } catch {
    // realpath 失败（目录不存在等）：保留索引里记的值，它至少是生成时的真相。
  }
  return recordedRoot;
}

/** 一次成功加载的可解释结果：命中的是哪一层、向上跳了几层。 */
export interface TagIndexLoadResult {
  /** 实际打开的 tags 文件绝对路径。 */
  tagsPath: string;
  /** 命中索引的 `.codeindex` 的父目录。等于 `workspaceRoot` 表示就在工作区根。 */
  searchDir: string;
  /** 从工作区根向上跳了几层才找到；0 = 工作区根本层。 */
  upLevels: number;
}

/**
 * 加载状态快照（供诊断报告用）。**只读**：不触发探测，也不重置失败缓存。
 *
 * 为什么诊断需要它：只检查 `.codeindex` 是否存在会把「文件在、但打不开」和
 * 「在父级、加载器找到了」说错。诊断要回答的是「此刻悬停到底有没有用上索引」，
 * 那就必须取加载器的**实际结论**，而不是另起一套文件存在性判断。
 */
export interface TagIndexObservation {
  /** 构造时传入的工作区根；`null` 表示宿主没开文件夹。 */
  workspaceRoot: string | null;
  /** 是否已经探测过（成功或失败）。false = 还没加载过。 */
  attempted: boolean;
  /** 已加载的索引；与 `get()` 返回的是同一实例（`getAll()[0]`）。 */
  index: TagIndex | null;
  /**
   * 实际**同时打开**的索引个数（0–4）。
   *
   * 为什么单独报：同一层里最多会打开 `.codeindex/{graphic,all}.tags` 与
   * `.reading-index/{graphic,all}` 四个索引，`loaded` 只记住第一个。排障时
   * 「graphic 开了、all 没开」与「两个都开了但查不到」是两件事，只看 `loaded`
   * 分辨不出来。
   */
  indexCount: number;
  /** 命中的**第一个**索引；`null` 表示没找到、打不开或还没探测。 */
  loaded: TagIndexLoadResult | null;
  /** 探测中「文件在但打不开」的候选路径（去重）。为空且没加载成功 = 没找到索引。 */
  openFailures: readonly string[];
  /** 失败结论的有效期；诊断用它说明「多久后会重试」。 */
  failureRetryMs: number;
}

/** tags 索引的持有者。生命周期与扩展的一次 `activate` 一致。 */
export interface TagIndexSource {
  /**
   * 取索引；没有可用索引返回 `null`。
   *
   * 第一次调用（或失败结论过期后）才探测磁盘；成功后永远返回同一实例。
   * 打不开的候选会记一条 warn（每个路径只记一次）。
   */
  get(): TagIndex | null;
  /**
   * 取**同一层里全部可用索引**，按优先级排列；没有可用索引返回空数组。
   *
   * 为什么需要多个：`.reading-index` 的 `graphic` 只覆盖 `source/foundation/graphic/**`
   * （本机 48 万条），`all` 覆盖全仓（3690 万条、6.1 GB）。光标停在 graphic 之外的
   * 模块时，只看第一个索引就是 0 命中。两者按 `READING_INDEX_SCOPES` 的顺序打开，
   * 调用方按序查、用 `path:line` 去重，行为与小索引优先的旧约定一致。
   *
   * 与 `get()` 共用一次探测：`get()` 返回 `getAll()[0] ?? null`。打开第二个索引的
   * 实测成本是 10 ms（只读头部前 16 KB），fd 常驻但不映射文件内容。
   */
  getAll(): readonly TagIndex[];
  /**
   * 取当前加载状态，**不探测、不改变任何缓存**。诊断报告用它说明「找到哪一层、
   * 是否真的打开了」，而不是靠另一次文件存在性检查猜结论。
   */
  describe(): TagIndexObservation;
  /** 关闭底层 fd；重复调用安全。dispose 之后再 `get()` 恒为 `null`。 */
  dispose(): void;
}

export interface TagIndexSourceOptions {
  /**
   * 工作区根的绝对路径；`null` 表示宿主没有打开任何文件夹。
   *
   * 它同时是 `createTagIndex` 的 `rootDir`：`CallEdge.relPath` 必须相对工作区根
   * （`02` §2.1），而 tags 里记的是 ctags 运行时的**绝对路径**
   * （实测 `/home/developer/L2/source/...`）。不传 `rootDir` 时 `relativePath`
   * 恒 `null`，那些边就没有可导航的位置——那等于白接线。
   */
  workspaceRoot: string | null;
  /** 可选日志出口；只在"文件存在但打不开"时记 warn，不记路径以外的任何内容。 */
  logger?: Pick<Logger, 'warn'>;
  /**
   * 失败结论的有效期（毫秒），缺省 `FAILURE_RETRY_MS`。
   *
   * 只给测试与将来的配置留口子：注入 0 就能在不 sleep 的前提下验证「过期后重探」。
   */
  failureRetryMs?: number;
  /** 时钟，缺省 `Date.now`。与 `failureRetryMs` 一样是测试注入缝。 */
  now?: () => number;
  /**
   * 覆盖向上查找的深度，缺省 `MAX_UP_LEVELS`。
   *
   * 生产代码不要传。存在这个口子是因为测试的工作区在 `/tmp` 下，而临时目录的
   * 父目录（`/tmp`、`/`）可能有别的 `.codeindex`——`0` 能让「找不到索引」的用例
   * 与机器环境无关。反向验证（把深度改成 0 看用例变红）也要靠它。
   */
  maxUpLevels?: number;
}

/**
 * 建一个 tags 持有者。不碰磁盘；`get()` 才加载。
 *
 * 为什么是工厂而不是模块级单例：模块级缓存会跨 `activate` / `deactivate` 泄漏
 * （与 `ExtensionState` 的理由一致），而且测试需要每个用例一份独立实例。
 * 扩展侧在 `activate` 里建**一份**放进 `ExtensionState`，悬停与面板共用，
 * 这就是"单例"在运行期的落点。
 */
export function createTagIndexSource(opts: TagIndexSourceOptions): TagIndexSource {
  const retryMs = opts.failureRetryMs ?? FAILURE_RETRY_MS;
  const clock = opts.now ?? Date.now;
  const maxUp = opts.maxUpLevels ?? MAX_UP_LEVELS;

  let indexes: TagIndex[] = [];
  let loaded: TagIndexLoadResult | null = null;
  /** dispose 之后封死：不再探测，也不再返回任何实例。 */
  let sealed = false;
  /** 是否至少探测过一次（成功或失败）。 */
  let probed = false;
  /** 最近一次**整体失败**的时刻；成功后置 null。 */
  let failedAt: number | null = null;
  /** 已 warn 过的坏路径：TTL 重试会再撞同一个坏文件，日志只留一次。 */
  const warnedPaths = new Set<string>();

  /**
   * 解析 `.reading-index` 的一代索引；不可用返回 `null`。
   *
   * `baseDir` 取 `current.json` 的 `root`，但**优先折回工作区根自己的路径词汇**：
   * 工作区用软链打开时（`/workspace/L2` → `/srv/projects/L2`），索引记录的是
   * 真实路径，而 `rootDir` 传的是软链路径，两者前缀对不上会让 `relativePath` 全返回
   * `null`（跨文件调用关系因此失效）。两边 realpath 相同就说明是同一份目录，用工作区
   * 根这条路径能让下游的相对路径计算保持一致。
   */
  const readingIndexOf = (dir: string, scope: string): { tagsPath: string; baseDir: string } | null => {
    const scopeDir = join(dir, '.reading-index', scope);
    const pointer = join(scopeDir, 'current.json');
    if (!existsSync(pointer)) return null;
    let generation = '';
    let recordedRoot = '';
    try {
      const parsed = JSON.parse(readFileSync(pointer, 'utf8')) as { generation?: unknown; root?: unknown };
      generation = typeof parsed.generation === 'string' ? parsed.generation : '';
      recordedRoot = typeof parsed.root === 'string' ? parsed.root : '';
    } catch {
      // 指针文件坏了：当作这一代不可用，交给下一个候选。
      return null;
    }
    if (generation === '') return null;
    const tagsPath = join(scopeDir, 'generations', generation, 'tags');
    if (!existsSync(tagsPath)) return null;
    return { tagsPath, baseDir: resolveBaseDir(dir, recordedRoot) };
  };

  /**
   * 在某一个目录里按优先级打开**全部**可用索引；一个都打不开返回空数组。
   *
   * 顺序（近的候选先）：`.codeindex/graphic.tags` → `.codeindex/all.tags` →
   * `.reading-index/graphic` → `.reading-index/all`。同一层里 `.codeindex` 优先是
   * 因为它为当前工作区专门生成；`.reading-index` 里 graphic 先于 all 是因为小索引
   * 查询更快、结果更聚焦，`path:line` 去重后大索引只补它没有的条目。
   */
  const openAllInLayer = (dir: string, root: string, upLevels: number): TagIndex[] => {
    const opened: TagIndex[] = [];
    const openIndex = (tagsPath: string, label: string, baseDir?: string): void => {
      try {
        // 所有结果都相对于打开的工作区。baseDir 只用于解析索引中的相对文件名。
        opened.push(createTagIndex(tagsPath, { rootDir: root, baseDir }));
        loaded ??= { tagsPath, searchDir: dir, upLevels };
      } catch (err) {
        if (warnedPaths.has(tagsPath)) return;
        warnedPaths.add(tagsPath);
        opts.logger?.warn('index.tags-open-failed', {
          file: label,
          dir,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    };

    for (const name of TAG_INDEX_FILE_NAMES) {
      const tagsPath = join(dir, '.codeindex', name);
      if (existsSync(tagsPath)) openIndex(tagsPath, name);
    }
    for (const scope of READING_INDEX_SCOPES) {
      const found = readingIndexOf(dir, scope);
      if (found) openIndex(found.tagsPath, `reading-index/${scope}`, found.baseDir);
    }
    return opened;
  };

  /**
   * 从工作区根向上找第一层有可用索引的目录，把那一层的索引全部打开。
   *
   * **层优先于文件名**：工作区根自带的索引永远压过更远的祖先目录（见 `MAX_UP_LEVELS`
   * 的说明）。找到一层就停，不再向上——多打开一份别的源码树的索引只会带来错位定义。
   */
  const openFirstAvailable = (): TagIndex[] => {
    const root = opts.workspaceRoot;
    if (root === null) return [];

    // 层优先、文件名其次：先看工作区根，再逐级向上。近的层更可能属于当前工作区，
    // 所以不为了小文件名跳层。
    let dir = root;
    let upLevels = 0;
    for (;;) {
      const opened = openAllInLayer(dir, root, upLevels);
      if (opened.length > 0) return opened;
      // 工作区根 + 最多 `maxUp` 层父目录，共 maxUp + 1 个目录。
      if (upLevels >= maxUp) return [];
      const parent = dirname(dir);
      // 已到文件系统根（`dirname('/') === '/'`）：提前收手，别在全局根目录上找索引。
      if (parent === dir) return [];
      dir = parent;
      upLevels += 1;
    }
  };

  return {
    get(): TagIndex | null {
      return this.getAll()[0] ?? null;
    },

    getAll(): readonly TagIndex[] {
      if (sealed) return [];
      // 成功结论永不过期：重探会漏掉已打开的 fd，也会丢掉已查名字的缓存。
      if (indexes.length > 0) return indexes;
      // 失败结论有 TTL：先开空工作区、后用 CLI 建索引是常见流程，永久判死会让
      // 「索引已经在了」必须重载窗口才生效（旧行为）。
      if (probed && failedAt !== null && clock() - failedAt < retryMs) return [];

      probed = true;
      failedAt = null;
      indexes = openFirstAvailable();
      if (indexes.length === 0) failedAt = clock();
      return indexes;
    },

    describe(): TagIndexObservation {
      return {
        workspaceRoot: opts.workspaceRoot,
        attempted: probed,
        index: indexes[0] ?? null,
        indexCount: indexes.length,
        loaded,
        openFailures: [...warnedPaths],
        failureRetryMs: retryMs,
      };
    },

    dispose(): void {
      if (sealed) return;
      sealed = true;
      for (const each of indexes) each.close();
      indexes = [];
      loaded = null;
    },
  };
}
