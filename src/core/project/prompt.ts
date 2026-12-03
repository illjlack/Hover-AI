/**
 * 「问项目」的 prompt 组装与结果解析：用户一句话 → 模型从候选模块里挑出入口。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么本地检索之后还要一次模型调用
 * ─────────────────────────────────────────────────────────────────────────
 * 本地检索（`search.ts`）只能做字面匹配：用户说「图形子框架」，仓库里写着
 * `foundation/graphic/graphic_2d`。这中间缺的一步是「哪个目录算你说的那个子框架」。
 * 字面匹配在真实仓库上的实测问题：
 *
 * - `渲染节点` 会命中 `third_party/node`（Node.js）和 `grpc/examples/node`；
 * - `显示模块` 会命中 `zxing-cpp`（它也有 `Moduls` 之类的目录段）；
 * - `图形子框架` 会命中 `third_party/cangjie_compiler`（路径里恰好有 `Modules`）。
 *
 * 模型的任务不是「再搜一遍」，而是**在这批真实存在的候选里做判断**：哪个是用户
 * 要找的模块、同名候选彼此有什么区别、从哪两三个文件开始读。模型只能从候选 id 里
 * 选（`parseProjectPicks` 白名单校验），所以它无法编造一个不存在的路径——这正是
 * 「不要跳到不存在的入口」的硬保证。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 事实 / 推断 / 不确定：为什么输出要分三段
 * ─────────────────────────────────────────────────────────────────────────
 * 候选条目自带 `summary`（来自 `bundle.json` 描述或 README 首段，是**仓库里写着的
 * 事实**）。模型可以复述它，但不能把它和「自己推出来的职责」混为一谈。所以输出
 * 分成：
 * - `responsibility`：这个模块负责什么（可以基于条目名与摘要推断，但要说清依据）；
 * - `picks[].why`：为什么从这个位置开始读（必须指向候选里的具体条目）；
 * - `uncertain`：模型拿不准的地方（例如两个同名目录分不清谁是用户要的那个）。
 * 界面把三段分开展示，用户在读到结论的同时能看到「哪些是仓库里写的、哪些是推断的」。
 *
 * 本文件属于 `src/core/**`：不 import vscode，不发请求，不读文件。
 */

import type { MapEntry, MapSearchResult } from './types.ts';
import { scopePromptBlock, isInScope } from './scope.ts';
import type { ProjectScope } from './scope.ts';
import { renderSymbolCandidates } from './symbols.ts';
import type { ProjectSymbolCandidate } from './symbols.ts';

/** 送进 prompt 的候选上限（用户面前最终只留 2–3 个，候选多留一些给模型挑）。 */
export const MAX_PROMPT_CANDIDATES = 24;

/** 一个候选在 prompt 里占的摘要字符上限。 */
const PROMPT_SUMMARY_CHARS = 90;

/** 模型最多可以选几个入口。 */
export const MAX_PROJECT_PICKS = 3;

/** 模型返回的一个入口。 */
export interface ProjectPick {
  /** 对应候选条目的 id（见 {@link candidateId}）。 */
  id: string;
  /** 为什么从这里开始读（一句话，面向不熟悉项目的人）。 */
  why: string;
}

/** 模型返回的整体结论。 */
export interface ProjectAnswer {
  /** 用户说的东西对应哪个模块（模型给出的名称，可以是候选里的 `name`）。 */
  module: string;
  /** 模块在仓库里的路径（必须是候选里某个条目的目录）。 */
  scope: string;
  /** 这个模块负责什么（2–3 句）。 */
  responsibility: string;
  /** 推荐从哪几个入口开始读。 */
  picks: ProjectPick[];
  /** 模型拿不准的地方；没有则为空数组。 */
  uncertain: string[];
}

/** `buildProjectPrompt` 的输入。 */
export interface ProjectPromptInput {
  /** 用户原话。 */
  query: string;
  /** 本地检索结果。 */
  search: MapSearchResult;
  /**
   * 项目结构候选：**紧凑树形**的前两层目录（见 {@link outlineTree}）。
   *
   * 为什么必须有这一路：真实仓库上一测就知道，中文查询「图形子框架」只能字面命中
   * README 里的中文段落，而 `foundation/graphic/graphic_2d` 的元数据全是英文——
   * 它根本不会出现在检索结果里。本地检索负责「用户说的词在仓库里出现过」，
   * 这一路负责「用户说的东西在这棵树上本来是什么」。中文→英文的映射必须由模型做，
   * 但**候选必须是真实存在的目录**，所以只给它一份压缩后的结构。
   */
  outline?: readonly OutlineLine[];
  /**
   * 地图里的全部条目（给 {@link drillOutline} 用）。
   *
   * 不传 `outline` 时，本函数按检索结果自动下钻一层；传了 `outline` 就以此为准
   * （调用方已经自己下钻过，或明确只想给这一棵树）。
   */
  outlineEntries?: readonly MapEntry[];
  /** 调用方自己下钻过时，把下钻的子树根带回来，只用于 `meta.drilled`。 */
  outlineRoots?: readonly string[];
  /** 项目的顶层形态（例如「OpenHarmony 源码，43 个子系统」）；没有就省略。 */
  projectShape?: string;
  /** 上次人工确认过的入口（`learned` 映射），用于提示模型优先沿用。 */
  learned?: readonly MapEntry[];
  /**
   * 本会话的范围（上一问确认过的模块）。
   *
   * 缺省 / `null` 时输出与改造前**逐字节相同**，不影响现有快照测试与网关前缀缓存。
   */
  sessionScope?: ProjectScope | null;
  /**
   * 范围内可选的**源码符号**候选（类定义、函数实现）。
   *
   * 为什么必须有这一路：项目地图只收「有标记文件的目录」，**不扫 `.h/.cpp`**
   * （见 `scan.ts` 文件头）。所以「渲染节点这块呢」这类追问，候选白名单里根本
   * 没有任何符号可给——模型想推荐 `RSRenderNode` 也没有合法 id。这些候选由
   * `symbols.ts` 在范围内现场扫出来，补上「模块 → 具体类/函数」这一步。
   */
  symbolCandidates?: readonly ProjectSymbolCandidate[];
}

/** prompt 两段 + 元信息。 */
export interface ProjectPromptParts {
  system: string;
  user: string;
  meta: {
    /** 列进 prompt 的候选数。 */
    listed: number;
    /** 检索命中的候选总数。 */
    total: number;
    /** 是否因为超过上限而截断。 */
    truncated: boolean;
    /** 结构清单里列出的条目数。 */
    outlineListed: number;
    /** 因为检索命中最多而被多展开一层的子树根（空表示没下钻）。 */
    drilled: readonly string[];
    /** 本轮是否带了会话范围（进日志，用于观测「追问是否沿用范围」）。 */
    scoped: boolean;
    /** 列进 prompt 的源码符号候选数。 */
    symbolsListed: number;
  };
}

/**
 * 结构清单的条目上限（按「行」计，不是按目录计）。
 *
 * 实测换过一次口径：早期版本是「挑 60 个像模块的目录」，但 OpenHarmony 深度 3 有
 * 342 个带 bundle 的组件、58 个二级上级——名额 30 无论怎么分配都会漏掉用户想找的那一个
 * （试过按深度分层、按上级限流、按一级目录轮转，`foundation/graphic/graphic_2d`
 * 都进不去，因为字母序靠前的 `arkcompiler`、`applications`、`base` 永远先占满）。
 *
 * 改成**紧凑树形**：每行一个目录，列出它的子目录**名字**（不列摘要）。实测这份
 * 两层的完整清单只有 1791 字符，一条不落，反而比抽样更省。
 */
export const MAX_OUTLINE_ENTRIES = 120;

/**
 * 结构清单里每行最多列出多少个子目录名。
 *
 * 超过就写 `…等 N 个`：让模型知道「这里还有东西」，但不用为一棵 2000 子目录的树
 * 付出体积。`foundation` 有 19 个、`base` 有 25 个，都在这条线以内。
 */
const OUTLINE_CHILDREN_CHARS = 600;

/**
 * 结构清单默认列几代目录行（**含起始那一行**）。
 *
 * 2 表示「一行工作区根 + 一行每个顶层目录」。实测在 OpenHarmony 上是 21 行、
 * 1952 字符；再往下展开到第三层会变成 165 行，prompt 涨到 7000 字符以上，而
 * 「第三层有哪些组件」这个问题更适合用户指出方向后再单独下钻一次（传 `root`）。
 */
const OUTLINE_DEPTH = 2;

/**
 * 最多同时下钻几个第二层前缀（按命中数取前几名）。
 *
 * 实测「图形子框架」的正确落点是第二层前缀 `foundation/graphic` 的子目录，
 * 而命中最多的前缀常常是顶层目录，所以这里只数**第二层**。
 */
const MAX_DRILL_ROOTS = 3;

/**
 * 下钻补进来的行数上限：防止某个巨型第二层目录把 prompt 撑爆。
 *
 * 实测 `foundation/graphic` 一行 8 个子目录、不到 300 字符；40 行足够覆盖
 * 三块最相关的前缀。
 */
const MAX_DRILL_LINES = 40;

/** 下钻的一行最多列多少个子目录名（比基础树窄，因为只补最相关的那几块）。 */
const DRILL_MAX_CHILDREN = 40;

/** 结构清单每条最多占多少字符（摘要）。 */
const OUTLINE_ENTRY_CHARS = 80;

/**
 * 候选的稳定 id。
 *
 * 用 `path#name` 而不是序号：序号在两次检索之间会变（用户换个说法、地图更新），
 * 而 `path#name` 在地图里唯一（同一 `BUILD.gn` 的多个目标靠 `name` 区分）。
 * 模型回传的 id 直接用它在候选里查，不需要维护 `id → 条目` 的附加映射。
 */
export function candidateId(entry: MapEntry): string {
  return `${entry.path}#${entry.name}`;
}

/**
 * system 段。
 *
 * 刻意不带任何随查询变化的内容：同一份 system 在多次调用间逐字相同，才能命中
 * 网关的前缀缓存（与 `prompt/fuzzy.ts` 的 `SYSTEM_PROMPT` 同一理由）。
 */
const SYSTEM_PROMPT = [
  '你是帮新人读陌生大仓库的导航助手。用户用自然语言说自己想看哪一块，',
  '你要从给定的候选目录里判断他指的是哪个模块，并推荐两三个最值得先读的入口。',
  '',
  '规则：',
  '- 只能从候选清单里选，只能用清单里出现的 id，不许编造路径或 id。',
  '- 候选分两组：「检索命中」是用户说法在仓库里字面出现过的地方；',
  '  「项目结构」是这棵树里真实存在的顶层目录与组件。用户说的中文概念',
  '  常常在「检索命中」里找不到对应模块（仓库里的元数据是英文），这时你要在',
  '  「项目结构」里按目录名与摘要判断哪个目录是他说的地方。',
  '- 候选的“摘要”来自仓库里的 bundle.json 或 README，是事实；你写的职责判断是推断，',
  '  推断要能被摘要或条目名支撑，不要编造不存在的功能。',
  '- 同名的候选如果不止一个，要说明它们的区别；分不清就在 uncertain 里直说。',
  '- 推荐入口时要面向“不熟悉这个项目的人”：说清从这里读能先看懂什么，',
  '  不要写“核心模块”“重要文件”这类空话。',
  '- 只输出 JSON，不要解释、不要 Markdown、不要多余文字。',
  '',
  '输出格式：',
  '{"module":"模块名","scope":"模块路径","responsibility":"2-3 句职责说明",',
  ' "picks":[{"id":"候选id","why":"为什么从这里开始读"}],"uncertain":["拿不准的点"]}',
  '',
  '找不到相关候选时输出 {"module":"","scope":"","responsibility":"","picks":[],"uncertain":["没有找到相关的目录"]}。',
].join('\n');

/** 把路径压短：超过 4 段只显示前两段 + `…/` + 后两段，保留辨识度。 */
function shortPath(path: string): string {
  const segments = path.split('/').filter((segment) => segment !== '');
  if (segments.length <= 4) return segments.join('/');
  return `${segments.slice(0, 2).join('/')}/…/${segments.slice(-2).join('/')}`;
}

/**
 * 一条候选在 prompt 里的渲染：`- <id> | <kind> | <path> | <name> | <summary>`。
 *
 * 带会话范围时，范围外的条目在末尾补一个 `范围外` 标记——`scopePromptBlock` 的
 * 第二行就是这么向模型承诺的。标记只在**有范围**时出现，没有范围时输出逐字节不变。
 */
function renderEntry(entry: MapEntry, scope?: ProjectScope | null): string {
  const summary = Array.from(entry.summary).slice(0, PROMPT_SUMMARY_CHARS).join('');
  const parts = [`- ${candidateId(entry)}`, entry.kind, shortPath(entry.path)];
  if (entry.kind !== 'dir') parts.push(entry.name);
  if (summary !== '') parts.push(summary.replace(/\s+/gu, ' '));
  if (scope !== undefined && scope !== null && !isInScope(entry.path, scope)) parts.push('范围外');
  return parts.join(' | ');
}

/** 路径的父目录（`''` → `''`）。 */
function parentDir(path: string): string {
  const at = path.lastIndexOf('/');
  return at === -1 ? '' : path.slice(0, at);
}

/** 路径深度（根为 0，`a` 为 1）。 */
function depthOf(path: string): number {
  if (path === '') return 0;
  let depth = 0;
  for (const char of path) if (char === '/') depth += 1;
  return depth + 1;
}

/**
 * 结构清单的一行：一个目录 + 它的子目录名。
 *
 * `children` 是**名字**（不是路径）：调用方把它们拼回完整路径时用 `parent + '/' + name`。
 */
export interface OutlineLine {
  /** 目录的相对路径（`''` 表示工作区根）。 */
  path: string;
  /** 该目录自己的条目（可能没有：根目录与纯容器目录不一定有条目）。 */
  entry: MapEntry | null;
  /** 子目录名，按字典序。 */
  children: readonly string[];
  /** 因为超过 `maxChildren` 而没有列出的子目录数。 */
  omitted: number;
}

/**
 * 把地图投影成**紧凑树形结构**，作为 prompt 里的「项目结构」候选。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么是树形而不是「挑若干个模块」
 * ─────────────────────────────────────────────────────────────────────────
 * 实测（OpenHarmony `source/`）：深度 3 有 342 个带 `bundle.json` 的组件、58 个二级
 * 上级目录。试过三种抽样规则——按深度分层、按每个上级目录限流、按一级目录轮转——
 * **没有任何一种**能让 `foundation/graphic/graphic_2d` 进入 30–60 个名额：
 * 字母序靠前的 `arkcompiler`、`applications`、`base` 永远先占满。
 *
 * 而把前两层**完整**列成树形只要 1791 字符（20 个顶层目录 + 145 个子目录名）。
 * 「完整」在这一点上反而比「抽样」更省，也**不会漏**——模型能看到
 * `foundation: graphic, ability, arkui, ...`，再由它判断用户说的中文是哪一块。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么只到第二层
 * ─────────────────────────────────────────────────────────────────────────
 * 第三层的规模取决于项目：OpenHarmony 是 665 个，普通 CMake 项目可能只有 5 个。
 * 全部列出在大仓库上会超 prompt 闸。所以本函数只给「两层全景」，第三层由
 * 调用方在模型指出方向后**再调用一次**（传 `root` 收紧到某个子树）拿到——
 * 这就是「先问方向、再看细节」，也正是人和模型读陌生仓库的真实顺序。
 */
export function outlineTree(
  entries: readonly MapEntry[],
  options: { root?: string; depth?: number; maxChildren?: number; limit?: number } = {},
): OutlineLine[] {
  const rootPath = (options.root ?? '').replace(/^\/+|\/+$/gu, '');
  const depth = options.depth ?? OUTLINE_DEPTH;
  const maxChildren = options.maxChildren ?? 60;
  const limit = options.limit ?? MAX_OUTLINE_ENTRIES;

  const entryByPath = new Map<string, MapEntry>();
  const childrenOf = new Map<string, Set<string>>();
  /**
   * 把一个相对路径登记进它父目录的子项集合，并**补齐所有祖先**。
   *
   * 为什么必须补祖先：地图只收录「有标记文件」与「浅层」的目录。如果某个深层目录
   * 被收录、它的父目录却没有（例如浅层阈值之外的纯容器目录），只登记直接父级会让
   * 这棵树断在中间——从根走到一半就没有下一行了，用户问「这块在哪」时看不到它。
   */
  const link = (path: string): void => {
    let current = path;
    for (;;) {
      const parent = parentDir(current);
      const name = current.slice(parent === '' ? 0 : parent.length + 1);
      const set = childrenOf.get(parent);
      if (set === undefined) childrenOf.set(parent, new Set([name]));
      else set.add(name);
      if (parent === '') break;
      current = parent;
    }
  };
  for (const entry of entries) {
    if (entry.kind === 'dir') {
      if (!entryByPath.has(entry.path)) entryByPath.set(entry.path, entry);
      link(entry.path);
    } else if (entry.kind === 'bundle') {
      const dir = parentDir(entry.path);
      // 目录条目优先：摘要已继承，且点它才是「进模块」。只在没有目录条目时用 bundle。
      if (!entryByPath.has(dir)) entryByPath.set(dir, { ...entry, path: dir, kind: 'dir' });
      // 只有 bundle、没有 dir 条目的目录也必须进树：它可能正是用户要找的组件，
      // 而 `scan.ts` 对「深度超过浅层阈值、没有 README」的目录不一定产出 dir 条目。
      link(dir);
    }
  }

  const lines: OutlineLine[] = [];
  // `level` 是**这一行自己要展开到第几层**（起始行 0）。`depth` 是总代数，
  // 默认 2 表示「起始行 + 一层子目录行」，所以判断用 `item.level + 1 >= depth`。
  const queue: { path: string; level: number }[] = [{ path: rootPath, level: 0 }];
  let head = 0;
  while (head < queue.length && lines.length < limit) {
    const item = queue[head++];
    if (item === undefined) break;
    const names = [...(childrenOf.get(item.path) ?? new Set<string>())].sort();
    const kept = names.slice(0, maxChildren);
    lines.push({
      path: item.path,
      entry: entryByPath.get(item.path) ?? null,
      children: kept,
      omitted: names.length - kept.length,
    });
    if (item.level + 1 >= depth) continue;
    for (const name of kept) {
      const childPath = item.path === '' ? name : `${item.path}/${name}`;
      queue.push({ path: childPath, level: item.level + 1 });
    }
  }

  // 行里只有**子目录名**，所以「某个目录名」与「它的完整路径」之间的对应关系由
  // 行的 `path` 提供：`line.path + '/' + name`。`outlineCandidates` 依赖这一点，
  // 把名字拼回 `MapEntry`；没有对应条目的纯容器目录在那里补一个空摘要条目。
  return lines;
}

/** 把一层结构行渲染成 prompt 的一行：`- <path> (<n>): a, b, c`（附摘要，若有）。 */
function renderOutlineLine(line: OutlineLine): string {
  const label = line.path === '' ? '（工作区根）' : line.path;
  const summary = line.entry === null ? '' : Array.from(line.entry.summary).slice(0, OUTLINE_ENTRY_CHARS).join('');
  const children = line.children.join(', ');
  const shown = summary === '' ? children : `${children}${children === '' ? '' : ' · '}${summary.replace(/\s+/gu, ' ')}`;
  const tail = line.omitted > 0 ? `${shown}${shown === '' ? '' : ' '}…等 ${line.omitted} 个` : shown;
  const truncated = Array.from(tail).slice(0, OUTLINE_CHILDREN_CHARS).join('');
  return `- ${label}${tail === '' ? '' : ` (${line.children.length + line.omitted}): ${truncated}`}`;
}

/**
 * 把结构树展开成**可被模型选中**的候选条目。
 *
 * 结构树的行里只有子目录**名字**，模型从 `- foundation (19): graphic, ...` 这一行
 * 无法知道 `foundation/graphic` 是否是一个可跳转目标。所以调用方在组装白名单时
 * 把树上出现过的每个目录都展开成 `MapEntry`：行的 `path` 本身，以及
 * `line.path + '/' + name` 拼出的每个子目录。模型选中哪一个，白名单里都有它。
 *
 * **不额外按深度过滤**：树已经被 `outlineTree` 的 `depth` 截断过，这里再截一次会
 * 把「下钻时传了 `root`、树的起始行深度已经 > 2」的情况整批过滤掉——实测症状是
 * 下钻后的候选列表为空，用户点什么都跳不了。
 */
export function outlineCandidates(lines: readonly OutlineLine[]): MapEntry[] {
  const out: MapEntry[] = [];
  const seen = new Set<string>();
  const push = (path: string, entry: MapEntry | null, name?: string): void => {
    if (path === '' || seen.has(path)) return;
    seen.add(path);
    out.push(entry ?? {
      path,
      kind: 'dir',
      name: name ?? path.slice(path.lastIndexOf('/') + 1),
      summary: '',
      moduleId: '',
    });
  };
  for (const line of lines) push(line.path, line.entry);
  for (const line of lines) {
    for (const name of line.children) {
      push(line.path === '' ? name : `${line.path}/${name}`, null, name);
    }
  }
  return out;
}

/**
 * 把检索命中最集中的子树**补一层**到结构树里。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么需要这一步
 * ─────────────────────────────────────────────────────────────────────────
 * 两层树给的是「顶层目录 → 它的子目录**名字**」。`foundation: graphic, ability, ...`
 * 这一行确实包含 `graphic`，但没有任何一行说 `foundation/graphic` 下面有什么。
 * 实测「图形子框架」的检索前六条全在 `foundation/graphic/` 与 `foundation/arkui/` 下，
 * 而 `graphic_2d` 一个字面查询词都没命中——模型拿不到它，只能凭目录名猜「graphic_2d
 * 应该就是图形子框架」，而这恰好是它该做的事，只是**候选白名单里没有它**。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么只补第二层、不整棵展开
 * ─────────────────────────────────────────────────────────────────────────
 * 第一版按「命中最多的子树」整棵展开一层，实测 prompt 从 1952 涨到 9000–10000 字符：
 * 命中最多的前缀往往是顶层目录（`foundation`、`applications`），它下面有上百个子
 * 目录，而且这些名字**本来就在基础树里出现过**。真正缺的只是第二层前缀
 * （`foundation/graphic`）**自己那一行**——补它 8 行、300 字符就够。
 *
 * 规则不含任何项目相关的硬编码：**检索命中最多、且确实有子目录的第二层前缀**。
 * 命中数相同时按字典序取前者，保证同一输入的两次结果一致。
 */
export function drillOutline(
  entries: readonly MapEntry[],
  search: MapSearchResult,
  options: { roots?: number; maxChildren?: number } = {},
): { lines: OutlineLine[]; roots: string[] } {
  const base = outlineTree(entries);
  const basePaths = new Set(base.map((line) => line.path));

  // 只考虑**还不在树里**的第二层前缀：落在顶层目录下的那些。顶层目录自己已经有
  // 行了，再展开一次只是把同一批名字重复一遍。
  const chosen = [...countByAncestor(search.entries)]
    .filter(([path, count]) => count >= 2 && path.includes('/') && !basePaths.has(path))
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, options.roots ?? MAX_DRILL_ROOTS)
    .map(([path]) => path);

  if (chosen.length === 0) return { lines: base, roots: [] };
  // 每个被选中的前缀都要在基础树里能找到父行；找不到说明它不是真实目录，跳过。
  const kept = chosen.filter((path) => basePaths.has(parentDir(path)));
  if (kept.length === 0) return { lines: base, roots: [] };

  const extra: OutlineLine[] = [];
  for (const root of kept) {
    const drill = outlineTree(entries, {
      root,
      depth: 1,
      maxChildren: options.maxChildren ?? DRILL_MAX_CHILDREN,
    });
    for (const line of drill) {
      if (extra.length >= MAX_DRILL_LINES) break;
      if (!basePaths.has(line.path)) extra.push(line);
    }
    if (extra.length >= MAX_DRILL_LINES) break;
  }
  return { lines: [...base, ...extra], roots: kept };
}

/**
 * 统计检索结果的**祖先前缀**被命中了多少次。
 *
 * 只统计到第二层（`a` 与 `a/b`）：更深的祖先前缀虽然更精确，但会让同一块内容的
 * 计数被拆散到多条路径上，谁都不足 2 次。第二层足够表达「用户说的是这块」。
 */
function countByAncestor(entries: readonly MapEntry[]): Map<string, number> {
  const counts = new Map<string, number>();
  const bump = (path: string): void => {
    counts.set(path, (counts.get(path) ?? 0) + 1);
  };
  for (const entry of entries) {
    const segments = entry.path.split('/').filter((segment) => segment !== '');
    if (segments.length === 0) continue;
    // 目录条目算它自己所在的位置；文件条目算它所在的目录。
    const dir = entry.kind === 'dir' ? segments : segments.slice(0, -1);
    for (let at = 1; at <= Math.min(2, dir.length); at += 1) {
      bump(dir.slice(0, at).join('/'));
    }
  }
  return counts;
}

/**
 * 把结构行渲染进 prompt。
 *
 * 每条一行：`- <path> (<子目录数>): a, b, c`，有摘要时附在末尾。不列摘要以外的
 * 细节——这一路的用途是「认出是哪一块」，不是「说服用户从这里开始读」。
 */
function renderOutlineBlock(lines: readonly OutlineLine[], drillRoots: readonly string[] = []): string[] {
  if (lines.length === 0) return [];
  const out: string[] = ['', '项目结构（真实存在的目录，按层级列出）：'];
  for (const line of lines) out.push(renderOutlineLine(line));
  if (drillRoots.length > 0) {
    out.push('', `（上面 ${drillRoots.join('、')} 已多展开一层，检索命中最多的那块在树里找。）`);
  }
  out.push(
    '',
    '先从「检索命中」里找；找不到对得上的，再从「项目结构」里按目录名判断。',
    'picks 里的 id 必须来自上面任意一组；如果只看到目录名还判断不出，就在 uncertain 里说出来。',
  );
  return out;
}

/**
 * 组装 prompt。
 *
 * 候选超过 {@link MAX_PROMPT_CANDIDATES} 时只取前 N 条：调用方必须先把检索结果
 * 按分数排好再传进来，所以「前 N 条」就是「最相关的 N 条」。本模块不重复打分，
 * 避免和 QuickPick 的排序口径分叉。
 *
 * **白名单同时包含两组候选的 id**：模型从结构清单里挑的入口，如果不在检索结果里，
 * 也必须是真实存在的目录——所以 `parseProjectPicks` 的 `allowed` 由调用方用
 * 两组 id 的并集构造（见 `candidateIndex` 的用法）。
 */
export function buildProjectPrompt(input: ProjectPromptInput): ProjectPromptParts {
  const total = input.search.entries.length;
  const listed = input.search.entries.slice(0, MAX_PROMPT_CANDIDATES);
  const truncated = total > listed.length;

  // 结构树：调用方给了就按它的下钻结果，没给就按检索结果自己下钻一层。
  // 下钻放在这里而不是只交给 `vscode` 层：谁组装 prompt 谁负责保证「候选里
  // 真的够得着用户说的那块」，否则调用方漏接一次就退回「只能猜目录名」。
  const outline = input.outline !== undefined
    ? {
      lines: input.outline.slice(0, MAX_OUTLINE_ENTRIES),
      roots: [...(input.outlineRoots ?? [])],
    }
    : drillOutline(input.outlineEntries ?? [], input.search);

  const lines: string[] = [`用户问题：${input.query.trim()}`, ''];
  if (input.projectShape !== undefined && input.projectShape !== '') {
    lines.push(`项目概况：${input.projectShape}`, '');
  }
  // 会话范围**紧跟问题**：它是「这一问在哪说」的限定词，必须在候选列表之前出现，
  // 模型读候选时才知道哪些在范围内。没有范围时这段为空，输出与改造前逐字节相同。
  const scopeBlock = input.sessionScope == null ? '' : scopePromptBlock(input.sessionScope);
  if (scopeBlock !== '') lines.push(scopeBlock, '');
  if (input.learned !== undefined && input.learned.length > 0) {
    lines.push('用户之前确认过的入口（优先沿用）：');
    for (const entry of input.learned.slice(0, 5)) lines.push(renderEntry(entry));
    lines.push('');
  }
  lines.push('候选目录（检索命中）：');
  if (listed.length === 0) {
    lines.push('（无候选：本地检索没有命中任何目录）');
  } else {
    for (const entry of listed) lines.push(renderEntry(entry, input.sessionScope));
  }
  if (truncated) {
    lines.push('', `注：本地检索命中 ${total} 条，这里按相关度只列出前 ${listed.length} 条。`);
  }

  lines.push(...renderOutlineBlock(outline.lines, outline.roots));
  // 源码符号候选排在结构树之后：先「这块在哪」，再「这块里有哪些类」。
  lines.push(...renderSymbolCandidates(input.symbolCandidates ?? []));

  return {
    system: SYSTEM_PROMPT,
    user: lines.join('\n'),
    meta: {
      listed: listed.length,
      total,
      truncated,
      outlineListed: outline.lines.length,
      drilled: outline.roots,
      scoped: input.sessionScope != null,
      symbolsListed: input.symbolCandidates?.length ?? 0,
    },
  };
}

/* ------------------------------------------------------------------ */
/* 解析                                                               */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 剥掉模型偶尔加的 ```json 围栏（只剥第一层）。 */
function stripFence(raw: string): string {
  return raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/u, '');
}

/** 取非空字符串并裁到上限；不合格返回 `''`。 */
function text(value: unknown, limit: number): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed === '') return '';
  return Array.from(trimmed).slice(0, limit).join('');
}

/**
 * 解析模型输出。
 *
 * 白名单：`picks[].id` 必须出现在 `allowed`（候选 id 集合）里，编造/大小写不符/
 * 重复的一律丢弃；`scope` 必须是候选里某个条目路径或其前缀，模型编的路径不采信，
 * 退回第一个 pick 的目录。任何无法解析的输入返回 `null`——调用方据此降级到
 * 「只显示本地检索结果」。
 *
 * 为什么 `scope` 要做前缀校验而不是直接信模型：界面会拿它显示「模块路径」，
 * 也可能用它做后续检索范围。一个不存在的路径会让用户点进空目录。
 */
export function parseProjectPicks(
  raw: string,
  allowed: ReadonlyMap<string, MapEntry>,
): ProjectAnswer | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFence(raw).trim());
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  const module = text(parsed['module'], 80);
  const responsibility = text(parsed['responsibility'], 600);

  const picks: ProjectPick[] = [];
  const seen = new Set<string>();
  const rawPicks = parsed['picks'];
  if (Array.isArray(rawPicks)) {
    for (const item of rawPicks) {
      if (!isRecord(item)) continue;
      const id = text(item['id'], 400);
      if (id === '' || !allowed.has(id) || seen.has(id)) continue;
      seen.add(id);
      picks.push({ id, why: text(item['why'], 200) });
      if (picks.length >= MAX_PROJECT_PICKS) break;
    }
  }

  const uncertain: string[] = [];
  const rawUncertain = parsed['uncertain'];
  if (Array.isArray(rawUncertain)) {
    for (const item of rawUncertain) {
      const value = text(item, 160);
      if (value !== '') uncertain.push(value);
      if (uncertain.length >= 3) break;
    }
  }

  // `scope` 必须能对上候选里某个条目的目录（或它的前缀）。
  const rawScope = text(parsed['scope'], 400).replace(/^\/+/u, '').replace(/\/+$/u, '');
  const scope = resolveScope(rawScope, picks, allowed);

  if (picks.length === 0 && responsibility === '') return null;
  return { module, scope, responsibility, picks, uncertain };
}

/**
 * 把模型给的 `scope` 对齐到候选里真实存在的目录。
 *
 * 接受三种形态：与某个条目的目录相等、是某个条目目录的前缀、某个条目目录是它的
 * 前缀。都对不上时退回第一个 pick 所在目录（模型选中了条目却写错 scope 时，
 * 界面至少能显示一个真实路径）。
 */
function resolveScope(
  rawScope: string,
  picks: readonly ProjectPick[],
  allowed: ReadonlyMap<string, MapEntry>,
): string {
  const dirOfEntry = (entry: MapEntry): string => {
    if (entry.kind === 'dir') return entry.path;
    const at = entry.path.lastIndexOf('/');
    return at === -1 ? '' : entry.path.slice(0, at);
  };
  if (rawScope !== '') {
    // 三档，**逐档而不是「命中即返回」**：候选里既有 `foundation` 也有
    // `foundation/graphic` 时，先遇到谁取决于 Map 的插入顺序；「命中即返回」会让
    // 同一个回答在两次调用里对齐到不同粒度的目录。所以：
    // 1. 与本目录完全一致（最精确）；
    // 2. 本目录是 rawScope 的前缀（模型写得更深，收窄到已知目录）；
    // 3. rawScope 是本目录的前缀（模型写得更浅，放出到已知目录）。
    // 同一档内取**路径最长**的那个（最具体）。
    let exact: string | null = null;
    let narrowed: string | null = null;
    let widened: string | null = null;
    for (const entry of allowed.values()) {
      const dir = dirOfEntry(entry);
      if (dir === '') continue;
      if (dir === rawScope) {
        if (exact === null || dir.length > exact.length) exact = dir;
      } else if (rawScope.startsWith(`${dir}/`)) {
        if (narrowed === null || dir.length > narrowed.length) narrowed = dir;
      } else if (dir.startsWith(`${rawScope}/`)) {
        if (widened === null || dir.length > widened.length) widened = dir;
      }
    }
    if (exact !== null) return exact;
    if (narrowed !== null) return narrowed;
    // 模型写的范围比任何已知目录都浅：原样返回它（它是真实路径的祖先），
    // 由界面显示「模块路径」。不要收窄到某个更深的已知目录——那会把用户带偏。
    if (widened !== null) return rawScope;
  }
  for (const pick of picks) {
    const entry = allowed.get(pick.id);
    if (entry !== undefined) {
      const dir = dirOfEntry(entry);
      if (dir !== '') return dir;
    }
  }
  return '';
}

/** 把候选列表做成 `parseProjectPicks` 需要的查找表。 */
export function candidateIndex(entries: readonly MapEntry[]): Map<string, MapEntry> {
  const map = new Map<string, MapEntry>();
  for (const entry of entries) {
    const id = candidateId(entry);
    if (!map.has(id)) map.set(id, entry);
  }
  return map;
}
