/**
 * 「项目地图」的数据形状：把一个陌生大仓库变成**可以按自然语言检索的模块目录**。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么需要这一层
 * ─────────────────────────────────────────────────────────────────────────
 * 现有能力（符号讲解、调用关系、模糊跳转）都从**一个已知符号**出发。用户的第一个
 * 问题恰恰相反：「我想看图形子框架，从哪里开始？」——此时他不知道任何类名。能回答
 * 这类问题的材料不是源码，而是仓库里的**结构性元数据**：
 *
 * - `bundle.json` / `BUILD.gn` / `CMakeLists.txt` / `package.json`：组件名、所属子系统、
 *   构建目标。它们直接写着「这个目录是什么」；
 * - `README.md` 的标题与首段：作者自己写的职责说明；
 * - 目录名与路径：即使没有元数据，`foundation/graphic/graphic_2d` 也说明了归属。
 *
 * 本模块只定义这些材料的**统一形状**，扫描（`scan.ts`）、检索（`search.ts`）与
 * 问答（`qa.ts`）分别使用它。全部是纯数据，不 import vscode、不碰文件系统。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么条目路径一律相对工作区根
 * ─────────────────────────────────────────────────────────────────────────
 * 绝对路径会泄露用户目录结构到 prompt 里，也无法跨机器复用缓存。相对路径（POSIX
 * 分隔符）与 `src/core/cache/key.ts` 的口径一致，且能直接拼给 `vscode.Uri.joinPath`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 索引未完成时怎么办
 * ─────────────────────────────────────────────────────────────────────────
 * `ProjectMap` 是可选的：扫描没跑完、工作区太大被截断、缓存不可写，都只是「没有
 * 地图」，符号讲解、调用关系、悬停等既有功能完全不受影响。`stats.truncated` 与
 * `stats.dirs` / `stats.files` 让界面能如实告诉用户「当前覆盖了什么」，而不是假装
 * 全量。
 */

/**
 * 地图条目种类。
 *
 * - `dir`：目录本身。即使没有任何元数据文件，目录名也是有效线索；
 * - `readme`：README 的标题与首段（摘要来源，作者写的职责说明）；
 * - `bundle`：`bundle.json`（OpenHarmony 系的组件清单，含子系统与描述）；
 * - `target`：构建目标（`BUILD.gn` 里的 `ohos_shared_library("xxx")` 等，或
 *   `CMakeLists.txt` 的 `add_library`/`add_executable`）。目标名往往比目录名更贴近
 *   用户的说法。
 * - `symbol`：**源码符号的定义行**（类 / 结构体 / 函数）。不来自目录扫描——`scan.ts`
 *   明确不读源码（见其文件头）；它由「问项目」在用户刚确认的范围内现场扫出来
 *   （`core/project/symbols.ts`），补上「模块 → 具体类」这一步。**不落盘**，每次
 *   问答按需重扫，所以它出现在 `MapEntryKind` 里但不进入地图缓存。
 */
export type MapEntryKind = 'dir' | 'readme' | 'bundle' | 'target' | 'symbol';

/**
 * 一条地图条目。
 *
 * `path` 是**唯一标识**（同一路径只会出现一条），也是回传到前端的 id：前端点一下
 * 就能用它在工作区里打开文件或目录，无需再维护一张 id → 路径的表。
 */
export interface MapEntry {
  /** 相对工作区根的 POSIX 路径。文件条目指向文件本身，目录条目指向目录。 */
  path: string;
  kind: MapEntryKind;
  /** 展示名：组件名（bundle）/ target 名 / README 所在目录名 / 目录名。 */
  name: string;
  /**
   * 一句话摘要，**必须来自文件内容或目录名**，不是模型编的。
   *
   * 来源优先级：`bundle.json` 的 `description` → README 的首个非空段落（截断）→
   * 目录名。空串表示「没有可用的摘要」，不要为了填满而拼一句废话。
   */
  summary: string;
  /**
   * 所属模块 id（见 {@link resolveModule}）。用它把符号的反向归属与地图连起来：
   * `foundation/graphic/graphic_2d/rosen/x.cpp` 的模块是 `foundation/graphic/graphic_2d`。
   */
  moduleId: string;
  /** 该条目所在目录内直接包含的源文件数（仅 `dir` 条目填，其余省略）。 */
  fileCount?: number;
  /**
   * 条目在文件里的行号（从 1 起；仅 `target` 条目填，其余省略）。
   *
   * `target` 条目的 `path` 指向 `BUILD.gn` / `CMakeLists.txt`，一个文件里常有十几个
   * 目标——没有行号时点进去只能停在第 1 行，用户还得自己在文件里找那个名字。
   */
  line?: number;
}

/** 扫描覆盖率。界面与 prompt 都用它如实说明「查到了哪一步」。 */
export interface ProjectMapStats {
  /** 本次扫描进入的目录数。 */
  dirs: number;
  /** 本次扫描看到的文件数（含未收录的）。 */
  files: number;
  /** 因为超过 `maxDirs` 而提前停止：`true` 表示覆盖不完整。 */
  truncated: boolean;
  /** 构建完成的时间戳（毫秒）。 */
  builtAt: number;
  /** 扫描耗时（毫秒），用于判断大仓库下是否值得保留缓存。 */
  durationMs: number;
}

/** 一次构建的产物。`entries` 按 `path` 去重，顺序不确定（检索时重新排序）。 */
export interface ProjectMap {
  /** 工作区根的绝对路径。缓存与地图必须同根，否则相对路径没有意义。 */
  root: string;
  entries: readonly MapEntry[];
  stats: ProjectMapStats;
}

/** 空地图：没有截图、扫描失败或被禁用时的唯一合法值。 */
export const EMPTY_MAP: ProjectMap = Object.freeze({
  root: '',
  entries: Object.freeze([]),
  stats: Object.freeze({ dirs: 0, files: 0, truncated: false, builtAt: 0, durationMs: 0 }),
});

/**
 * 一次「用户说了什么 → 找到了哪些入口」的检索结果。
 *
 * `query` 保留原句，供模型理解用户的完整意图（候选列表本身只有结构信息）。
 */
export interface MapSearchResult {
  query: string;
  /** 已按分数降序排列、去重、截断到上限的条目。 */
  entries: readonly MapEntry[];
  /** 命中前的候选总数（用于告诉用户「从多少条里筛出这几条」）。 */
  considered: number;
  /** 因为超过上限而丢弃的条数。 */
  dropped: number;
}

/**
 * 阅读路径上的一步：用户看过的一个符号。
 *
 * 它是**跨符号**的上下文，与 `PanelState.turns`（同一符号内的对话）互补。追问时把
 * 最近几步写进 prompt，模型才知道「我们正在研究哪条路径」，而不是把每个新符号当
 * 孤立对象解释。
 */
export interface TrailStep {
  symbolId: string;
  /** 符号名（已去掉限定名前缀后的展示名）。 */
  name: string;
  /** 相对工作区根的路径。 */
  relPath: string;
  /** 1-based 行号。 */
  line: number;
  /** 用来解释「为什么来到这里」的来源：`hover` / `panel` / `fuzzy` / `graph` / `project`。 */
  from: TrailFrom;
}

/** 阅读路径的来源。只用于提示文案，不影响行为。 */
export type TrailFrom = 'hover' | 'panel' | 'fuzzy' | 'graph' | 'project' | 'selection';

/** 阅读路径最多保留几步。多余的最旧步骤被丢弃。 */
export const MAX_TRAIL_STEPS = 8;

/**
 * 追问 prompt 里最多引用几步（比存储上限少，避免挤占符号材料的字数预算）。
 *
 * **唯一定义在 `core/prompt/followup.ts`**（prompt 层），这里只是转出，方便项目地图
 * 一侧的调用方就近取用——两处各写一个 5 一定会漂移。
 */
export { TRAIL_PROMPT_STEPS } from '../prompt/followup.ts';

/**
 * 小图的一个节点。`id` 与 `TrailStep.symbolId` 同构，点节点即可定位。
 *
 * `role` 是这张图里这个节点的**位置**（入口 / 分发 / 执行 / 落盘），由构建者给出；
 * 没有就是 `undefined`，不要编。
 */
export interface GraphNode {
  id: string;
  name: string;
  /** 相对工作区根的路径。 */
  path: string;
  /** 1-based 行号。 */
  line: number;
  /** `function` / `method` / `class` / `file` 等（与 `core/prompt/presets.ts` 的 KIND_NOUNS 同词表）。 */
  kind: string;
  role?: string;
}

/**
 * 一条连线。`label` 是关系的中文说法（`调用` / `创建` / `持有`）。
 *
 * `evidence` 指向**支撑这条关系的那一行代码**。用户点一下就能核对「谁调用谁」不是
 * 猜的。缺省表示这条边来自结构（例如同一文件内的定义顺序），没有单行证据。
 */
export interface GraphEdge {
  from: string;
  to: string;
  label: string;
  /** Opaque host location for the other endpoint (definition or verified call site). */
  navigationId: string;
  evidence?: { id: string; path: string; line: number };
}

/** 一张小图。节点与边都不追求全，只收「值得读」的那些。 */
export interface ReadingGraph {
  title: string;
  /**
   * 当前符号的节点 id。
   *
   * 为什么要显式给：webview 只拿得到节点清单，若靠「出现在入边终点、出边起点」去
   * 猜根节点，一条边都没有的根（理论上不会出现）或将来多根图就会猜错，把「谁调用
   * 谁」的方向画反。造图时根 id 是确定的，顺手带出去比让渲染层反推可靠。
   */
  root: string;
  nodes: readonly GraphNode[];
  edges: readonly GraphEdge[];
  /**
   * 这张图的证据等级：
   * - `static`：每条边都有代码位置（来自 clangd 调用层级或 tree-sitter 同文件调用）；
   * - `partial`：部分边有证据，其余来自结构推断（已在界面上标出）；
   * - `none`：没有调用关系可用（缺 clangd / 索引），只画节点不画边。
   */
  evidence: 'static' | 'partial' | 'none';
}

/** 节点/边上限：小图是「如果一张图比文字更清楚」的补充，不是全景图。 */
export const MAX_GRAPH_NODES = 12;
export const MAX_GRAPH_EDGES = 16;
