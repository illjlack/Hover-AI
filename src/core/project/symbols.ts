/**
 * 范围内的源码符号候选：把「模块」再往下落到「具体类 / 函数」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么项目地图给不出这个
 * ─────────────────────────────────────────────────────────────────────────
 * `scan.ts` 只收**结构性元数据**（bundle.json / README / 构建文件 / 目录），
 * 明确**不读 `.h` / `.cpp`**——因为 34 万个源文件的 stat + 阅读成本不可接受。
 * 于是「渲染节点这块呢」的候选白名单里只有目录，模型无法推荐 `RSRenderNode`：
 * 它想给也没有合法 id。
 *
 * 本模块在**用户已确认的范围内**按需扫一次源码，把定义行抽成候选。范围通常是一个
 * 组件目录（实测 `graphic_2d` 子树 5067 个 C/C++ 文件、约 280ms），代价可接受；
 * 没有范围时不扫描——这是它与「全仓索引」的根本区别。
 *
 * 纯函数 + 注入 IO：`listFiles` / `readFile` 都由调用方给，vscode 层用
 * `workspace.fs`，测试用内存树。不 import vscode、不碰文件系统。定义抽取直接复用
 * `core/fuzzy.ts` 的 `scanDefinitions`（同一套正则、同一套语言分派），不在本模块
 * 再维护一份。
 */

import { scanDefinitions } from '../fuzzy.ts';
import type { ScannedDefinition } from '../fuzzy.ts';
import { conceptWords, intentWords, splitWords, wordMatchScore } from './intent.ts';

/** 一个源码符号候选。 */
export interface ProjectSymbolCandidate {
  /** 相对工作区根的 POSIX 路径。 */
  path: string;
  /** 1-based 定义行号。 */
  line: number;
  /** 符号名（类名 / 函数名）。 */
  name: string;
  /** 符号种类（与 `core/fuzzy.ts` 的 `DefinitionPattern.kind` 同值域）。 */
  kind: string;
  /** 相关性分数（越大越相关）；只用于排序，不展示。 */
  score: number;
}

/** 扫描范围与预算。 */
export interface ScopedSymbolInput {
  /** 范围内的目录前缀（相对工作区根）。 */
  scopePath: string;
  /** 用户这一问的原话。 */
  query: string;
  /** 列出目录下所有文件（相对工作区根）；调用方负责缓存。 */
  listFiles: (scopePath: string) => Promise<readonly string[]>;
  /** 读一个文件的文本。 */
  readFile: (relPath: string) => Promise<string | null>;
  /** 最多读多少个文件（防止超大目录拖慢一次问答）。 */
  maxFiles?: number;
  /** 最多返回多少个候选。 */
  maxResults?: number;
  /** 单文件内最多抽多少个定义（防止巨型头文件挤占预算）。 */
  maxPerFile?: number;
  /**
   * 中止判定（可选）：每读一个文件前调用一次，返回 `true` 就带着**已有的候选**收尾。
   *
   * 为什么需要它：一次问答的耐心是有限的，而 `graphic_2d` 之外的真实模块可能有上万个
   * 源文件；在远端工作区里逐个读会拖到用户以为卡死。调用方（vscode 层）用截止时间
   * 实现它，核心层只认这个布尔回调——不在纯函数里读时钟。
   */
  shouldStop?: () => boolean;
}

/** 默认预算：实测 `graphic_2d` 子树约 5000 个文件 / 280ms，留两倍余量。 */
export const DEFAULT_MAX_SYMBOL_FILES = 6000;
export const DEFAULT_MAX_SYMBOL_RESULTS = 12;
export const DEFAULT_MAX_PER_FILE = 40;

/**
 * 参与扫描的扩展名。
 *
 * 与 `core/fuzzy.ts` 的 `CANDIDATE_EXTENSIONS` / `patternsFor` 同口径；这里只挑
 * 「用户会当成模块入口」的语言，Markdown / JSON 不参与（它们不是符号）。
 */
const SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  'h', 'hpp', 'hh', 'hxx', 'cc', 'cpp', 'cxx', 'c',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'py', 'go',
]);

/** 目录前缀判断（空前缀表示全仓）。 */
function underScope(path: string, scopePath: string): boolean {
  if (scopePath === '') return true;
  return path === scopePath || path.startsWith(`${scopePath}/`);
}

/** 路径深度（根为 0）。 */
function depthOf(path: string): number {
  if (path === '') return 0;
  let depth = 1;
  for (const char of path) if (char === '/') depth += 1;
  return depth;
}

/** 归一化的名字：去分隔符、转小写（`rs_render_node` 与 `RSRenderNode` 同形）。 */
function normalizedName(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]/gu, '');
}

/** 文件名的 stem（去目录、去扩展名）。 */
function stemOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? base : base.slice(0, dot);
}

/** 扩展名（小写，不含点）。 */
function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase();
}

/**
 * 查询词的「概念单元」。
 *
 * 实现在 `intent.ts`：中文要经过一张**术语表**映射成英文词干（`渲染节点` →
 * render / node），否则在真实仓库上永远命中不了 `RSRenderNode`——那里全是中文
 * 查询、英文标识符，字面 2-gram 一个都对不上。本函数只是转出，保留这个名字是为了
 * 既有测试与调用点的稳定。
 */
export function queryUnits(query: string): string[] {
  return intentWords(query);
}

/**
 * 给一个候选打分。
 *
 * 权重是在**真实 L2**（`graphic_2d` 子树，6591 个源文件，查询「渲染节点这块呢」）
 * 上反复调出来的，不是凭空设的。两版都被真实树推翻过：
 *
 * - v1 只按中文 2-gram 命中数排：中文与标识符没有字面重叠，前 12 名全是
 *   `OpListHandle` / `DrawingConfig` / samples 小类，`RSRenderNode` 一条都没有。
 * - v2 加上「中文→英文词干」术语表后，命中数变成各**后缀变体**（`RSRootRenderNode`、
 *   `RSSurfaceRenderNodeDrawable` …）的比拼：都含 render / node，谁词多谁赢，真正的
 *   基类 `RSRenderNode` 被同分的 `...Drawable` 挤到第 6 位，而且打到的是
 *   `rs_render_node_drawable.h` 里另一个同名局部类。
 *
 * 结论：**「文件就是这个符号」的对齐必须压倒「命中了几个词」**。用户问「渲染节点」，
 * 要的是 `rs_render_node.h` 里的 `class RSRenderNode`，不是它的十几个派生 / 包装类。
 * 因此评分顺序改为：
 *
 * 1. 文件名 stem == 符号名（+24，`rs_render_node.h` ↔ `RSRenderNode`）——压倒性；
 * 2. 词命中（整词 +6、前缀 +3，来自 `wordMatchScore`）；
 * 3. `Drawable` / `Impl` / `Adapter` 这类「包装层」后缀（−4）：它们是实现细节，
 *    不该排在被包装的类前面；
 * 4. `samples/` 里的示例类（−3）；
 * 5. 头文件 +2、类/结构体 +4、深度 −0.5/层。
 *
 * 任何调整都必须在真实树上重跑 `collectScopedSymbolCandidates` 验证，而不是只改
 * 单测夹具——这个函数已经被「夹具全绿、真实树全错」坑过一次。
 */
function scoreCandidate(input: {
  name: string;
  path: string;
  kind: string;
  units: readonly string[];
  concepts: readonly string[];
  scopeDepth: number;
}): number {
  let score = wordMatchScore(input.name, input.units, input.concepts);
  // 文件名 ≈ 符号名：几乎总是「这个文件就是这个类」的强信号，给足权重。
  // 必须归一化比较——文件名是 `rs_render_node`，符号名是 `RSRenderNode`，直接
  // `===` 永远不成立（第一版就是栽在这里，于是真正的基类被同名包装类顶掉）。
  if (normalizedName(stemOf(input.path)) === normalizedName(input.name)) score += 24;
  // 符号名以概念核心结尾（`节点` → node）：`RSRenderNode` 是「节点」，
  // `RSSurfaceRenderNode` 是「表面渲染节点」——前者更接近用户问的抽象。
  // 修饰词越少越接近中心概念：`RS` 前缀算一个修饰，`Surface` / `Canvas` 各再加一个。
  const nameWords = splitWords(input.name);
  const lastName = nameWords[nameWords.length - 1];
  if (lastName !== undefined && input.concepts.includes(lastName)) {
    const qualifiers = Math.max(0, nameWords.length - 2);
    score += Math.max(0, 6 - 2 * qualifiers);
  }
  // 包装层后缀：`XxxDrawable` 通常是 `Xxx` 的渲染包装，不是入口本身。
  if (/(?:Drawable|Impl|Adapter|Wrapper|Helper)$/u.test(input.name)) score -= 4;
  // 头文件优先：定义通常写在头文件里。
  if (/\.(?:h|hpp|hh|hxx)$/u.test(input.path)) score += 2;
  // 类 / 结构体比单个函数更像「模块入口」。
  if (input.kind === 'class' || input.kind === 'struct') score += 4;
  // 示例代码（`samples/`）里的类是「怎么用」，不是「模块入口」。
  if (/(?:^|\/)samples?\//u.test(input.path)) score -= 3;
  // 深度惩罚：深处的工具函数不该排在模块顶层的类前面。
  score -= Math.max(0, depthOf(input.path) - input.scopeDepth - 2) * 0.5;
  return score;
}

/**
 * 在范围内扫源码，产出符号候选。
 *
 * 顺序保证确定性：同分按「头文件优先 → 路径 → 行号」排，两次相同输入得到相同清单
 * （验收与快照都依赖这一点）。
 */
export async function collectScopedSymbolCandidates(input: ScopedSymbolInput): Promise<ProjectSymbolCandidate[]> {
  const maxFiles = input.maxFiles ?? DEFAULT_MAX_SYMBOL_FILES;
  const maxResults = input.maxResults ?? DEFAULT_MAX_SYMBOL_RESULTS;
  const maxPerFile = input.maxPerFile ?? DEFAULT_MAX_PER_FILE;
  if (maxResults <= 0) return [];

  const units = queryUnits(input.query);
  const concepts = conceptWords(input.query);
  const all = await input.listFiles(input.scopePath);
  const inScope = all
    .filter((path) => underScope(path, input.scopePath))
    .filter((path) => SOURCE_EXTENSIONS.has(extensionOf(path)));
  if (inScope.length === 0) return [];

  // **先挑文件，再读**。实测 `graphic_2d` 子树有 6591 个源文件，而预算默认 6000——
  // 按字母序截断会把 `render_service_base/include/pipeline/rs_render_node.h` 切掉
  // （`render_service_` 排在 `render_service_base` 之后之前都不一定），于是真正的
  // 基类根本读不到，而 `rs_render_node_drawable.h` 里那个同名局部类顶了上来。
  // 预排序的判据与符号打分同源：文件名 stem 的**词命中**优先，其次头文件，最后路径。
  const files = inScope
    .sort((a, b) => fileRank(b, units) - fileRank(a, units)
      || headerRank(b) - headerRank(a)
      || (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, maxFiles);

  const scopeDepth = depthOf(input.scopePath);
  const scored: ProjectSymbolCandidate[] = [];

  for (const path of files) {
    if (input.shouldStop?.() === true) break;
    const source = await input.readFile(path);
    if (source === null || source === '') continue;
    for (const definition of scanDefinitions(source, path, maxPerFile) as readonly ScannedDefinition[]) {
      scored.push({
        path,
        line: definition.line,
        name: definition.name,
        kind: definition.kind,
        score: scoreCandidate({
          name: definition.name, path, kind: definition.kind, units, concepts, scopeDepth,
        }),
      });
    }
  }

  // 去重：同一名字可能在 .h 与 .cpp 各出现一次（声明 + 定义）。**保留更该先读的那条**，
  // 而不是第一条——`better` 的判据见下。
  const best = new Map<string, ProjectSymbolCandidate>();
  for (const candidate of scored) {
    const existing = best.get(candidate.name);
    if (existing === undefined || better(candidate, existing)) best.set(candidate.name, candidate);
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score
      || headerRank(b.path) - headerRank(a.path)
      || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
      || a.line - b.line)
    .slice(0, maxResults);
}

/** `a` 是否应替换 `b`：分数更高；同分时头文件优先；再同则路径字典序小者。 */
function better(a: ProjectSymbolCandidate, b: ProjectSymbolCandidate): boolean {
  if (a.score !== b.score) return a.score > b.score;
  const byHeader = headerRank(a.path) - headerRank(b.path);
  if (byHeader !== 0) return byHeader > 0;
  return a.path < b.path;
}

/** 文件名对查询的匹配分（预算截断用，与符号打分同源）。 */
function fileRank(path: string, units: readonly string[]): number {
  let rank = wordMatchScore(stemOf(path), units);
  // 与符号打分里的包装层惩罚同源：`rs_render_node_drawable.h` 不该排在
  // `rs_render_node.h` 前面，否则预算截断会先读包装类。
  if (/(?:Drawable|Impl|Adapter|Wrapper|Helper)$/u.test(stemOf(path))) rank -= 4;
  if (/(?:^|\/)samples?\//u.test(path)) rank -= 3;
  return rank;
}

/** 头文件 1、实现文件 0。 */
function headerRank(path: string): number {
  return /\.(?:h|hpp|hh|hxx)$/u.test(path) ? 1 : 0;
}

/**
 * 把符号候选渲染成 prompt 的一段。
 *
 * 每条一行，字段用 `|` 分隔，与 `prompt.ts` 的 `renderEntry`（目录候选）**同形**：
 * `- <id> | <kind> | <path> | <name> | 定义行 <path>:<line>`。`id` 仍是 `path#name`，
 * 白名单（`candidateIndex`）能直接接受，不需要第二套解析。
 *
 * 为什么必须带分隔符（2026-12-02 真实 L2 实测）：早先写成
 * `- path#name class path:line`，模型**整行**当成 id 回传
 * （`"…/rs_render_node.h#RSRenderNode class …/rs_render_node.h:85"`），白名单一条都
 * 对不上，三个正确的 picks 被全部丢弃。目录候选一直用 `|` 分隔，模型从没错过——
 * 同一段 prompt 里两种格式，模型只会默认「空格也是字段分隔符」。
 */
export function renderSymbolCandidates(candidates: readonly ProjectSymbolCandidate[]): string[] {
  if (candidates.length === 0) return [];
  const out: string[] = ['', '范围内可选的源码符号（定义行；从这些开始读最直接）：'];
  for (const candidate of candidates) {
    out.push(`- ${candidate.path}#${candidate.name} | ${candidate.kind} | ${candidate.path} | ${candidate.name} | 定义行 ${candidate.path}:${candidate.line}`);
  }
  return out;
}

/**
 * 符号候选 → `MapEntry`，以便复用同一套 `candidateId` / QuickPick 映射。
 *
 * `kind` 用 `symbol`：它是「**文件里的某一行**」这一语义，打开逻辑（`entry-open.ts`）
 * 对非目录条目一律「打开自身 + 定位到 line」，正是符号候选要的。选 `target` 也能
 * 走通同一条分支，但 QuickPick 上会把一个类显示成「构建目标」——界面说的是假话，
 * 所以单独给一个种类。
 */
export function symbolCandidateEntry(candidate: ProjectSymbolCandidate): {
  path: string;
  kind: 'symbol';
  name: string;
  summary: string;
  moduleId: string;
  line: number;
} {
  return {
    path: candidate.path,
    kind: 'symbol',
    name: candidate.name,
    summary: '',
    moduleId: '',
    line: candidate.line,
  };
}
