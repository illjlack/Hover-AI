/**
 * 项目地图的检索：把用户的一句话（中文或中英混合）映射到地图里的若干条目。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么不用 SQLite FTS
 * ─────────────────────────────────────────────────────────────────────────
 * 实测：`unicode61` 把连续中文当一个 token（`MATCH '图形'` 对「图形子框架」0 命中）；
 * `trigram` 能匹配 3 字以上子串，但「渲染」「图形」这种 2 字查询命中不了，而它正是
 * 用户最常见的说法。所以本模块用**内存倒排索引**：
 *
 * - 路径段与条目名按分隔符（`_` `-` `.` 驼峰）切成 token，建 `token → 条目下标`；
 * - 带摘要的条目（`bundle.json` / README）单独一张表，中文查询在它上面做子串匹配
 *   （数量比全部条目少一个量级，线性扫可接受）；
 * - 查询时每个 token 走一次「精确 + 前缀」查表，候选集只会是真正命中的那些条目。
 *
 * 实测（OpenHarmony `source/`，18 万条目）：建索引约 0.9s（可缓存到下次扫描），
 * 单次查询 5–15ms，而线性扫描同样数据要 700ms 以上。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么「先检索、再让模型挑」
 * ─────────────────────────────────────────────────────────────────────────
 * 检索是字面的：用户说「图形子框架」，仓库里是 `foundation/graphic/graphic_2d`。
 * 这中间「哪个目录算你说的那部分」需要判断，交给模型（`prompt.ts`）。本模块的
 * 责任是**别把正确的候选漏掉**，宁可多返回几个由模型筛，也不要在本地一步判死。
 *
 * 本文件属于 `src/core/**`：不 import vscode，不访问文件系统、不做 IO。
 */

import { identifierTokens } from '../fuzzy.ts';
import type { GlossaryEntry } from '../prompt/glossary.ts';
import type { MapEntry, MapSearchResult, ProjectMap } from './types.ts';

/* ------------------------------------------------------------------ */
/* 一、常量                                                             */
/* ------------------------------------------------------------------ */

/** 一次检索最多返回多少条。界面是一列候选，超过这个数用户不会再往下看。 */
export const MAX_SEARCH_RESULTS = 12;

/** 前缀查表时，单个 token 最多展开多少个词（防止 `s` 这种极短前缀命中全表）。 */
const MAX_PREFIX_EXPANSIONS = 400;

/** 查询 token 的长度下限：单字符在路径里几乎人人都有，只会带来噪声。 */
const MIN_TOKEN_CHARS = 2;

/** 各路的权重。**顺序即强度**，数值留出头部空间让「术语命中」压过「摘要命中」。 */
const SCORE_TERM_MODULE = 0.94;
const SCORE_TERM_NAME = 0.98;
const SCORE_NAME_EXACT = 0.9;
const SCORE_NAME_PREFIX = 0.82;
const SCORE_NAME_SUBSET = 0.7;
const SCORE_PATH_SEGMENT = 0.62;
const SCORE_PATH_SUBSTRING = 0.5;
const SCORE_SUMMARY = 0.4;

/** 多路命中时的叠加上限：多命中说明更相关，但不能无限叠加。 */
const MAX_BONUS = 0.06;

/**
 * 查询词权重的下限。
 *
 * 再通用的词也不能归零：`渲染节点` 里「节点」覆盖的目录很多，但「渲染节点」这四个字
 * 连在一起时，「节点」仍是命中 `main_thread` 的证据之一，完全抹掉会让这类两词查询
 * 退化成单词查询。
 */
const WEIGHT_FLOOR = 0.25;

/**
 * 条目种类加成：`dir` 最高。
 *
 * 直觉上 `bundle`/`target` 更像「一个模块」，但实测下来：目录条目**已经继承**了
 * bundle 的摘要（见 `scan.ts` 的 `scanDir`），而且点它才是真正「打开这个模块」。
 * 若让 bundle 排在前面，用户会看到 `graphic_2d` 出现两次、点第二条只打开一个 JSON。
 * 所以让 `dir` 压过 `bundle`，再由下面的「目录 + 名字」去重把重复项收掉。
 */
const KIND_BONUS: Readonly<Record<MapEntry['kind'], number>> = Object.freeze({
  dir: 0.05,
  bundle: 0.03,
  target: 0.02,
  readme: 0.01,
  // 源码符号候选**不来自地图**（`symbols.ts` 现场扫出来），也就不会进 `searchMapIndex`
  // 的候选池。留 0 是为了让 `Record<MapEntryKind, …>` 保持穷尽——将来真的把符号并进
  // 检索时，这里的 0 会立刻暴露成「它从不被加分」，而不是一个默认分支。
  symbol: 0,
});

/** 浅层加成：越靠顶层，越可能是用户想找的「子框架」而不是某个实现细节。 */
const DEPTH_LIMIT = 5;
const DEPTH_BONUS_MAX = 0.03;

/** 路径段里过于通用的名字：它们在任何一个仓库里都会出现，不能作为「同属一个模块」的证据。 */
const GENERIC_SEGMENTS: ReadonlySet<string> = new Set([
  'src', 'core', 'include', 'inc', 'test', 'tests', 'unittest', 'unittests', 'common', 'utils',
  'util', 'main', 'lib', 'libs', 'base', 'internal', 'impl', 'public', 'private', 'interface',
  'interfaces', 'api', 'docs', 'doc', 'examples', 'example', 'sample', 'samples', 'tools',
  'modules', 'module', 'platform', 'service', 'services', 'framework', 'adapters', 'adapter',
]);

/* ------------------------------------------------------------------ */
/* 二、查询词提取                                                       */
/* ------------------------------------------------------------------ */

const CJK_CHAR = /[㐀-䶿一-鿿]/u;

/** 抽取中文连续片段。 */
function cjkRuns(text: string): string[] {
  const runs: string[] = [];
  let current = '';
  for (const char of text) {
    if (CJK_CHAR.test(char)) {
      current += char;
    } else if (current !== '') {
      runs.push(current);
      current = '';
    }
  }
  if (current !== '') runs.push(current);
  return runs;
}

/**
 * 从查询里提取候选词。
 *
 * - 中文：每个连续片段本身 + 其中所有长度 2–4 的子串（去重）；
 * - 英文/标识符：`identifierTokens`（长度 ≥2、去冠词、按长度降序），并对每个 ASCII
 *   token **再追加它的分词结果**。
 *
 * 为什么 ASCII 也要再分词：实测用户会直接输入 `rs_main_thread` 这种「文件名/符号名」，
 * 而索引里的 `main_thread` 被切成 `main` + `thread` + `main_thread`。不分词的话
 * `rs_main_thread` 整串在倒排表里查不到，命中数为 **0**；分词后 `main`、`thread`
 * 都能命中父目录与目标名，正确目录排到第 1。
 *
 * 为什么中文连 2 字子串都要枚举：「图形子框架」与「渲染节点」里真正的命中词是
 * 「图形」「渲染」「节点」，它们都是更长片段的一部分。假阳性的代价只是分数低，
 * 漏掉真词的代价是一整个功能不工作。
 */
export function queryTokens(query: string): string[] {
  const trimmed = query.trim();
  if (trimmed === '') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (token: string): void => {
    const value = token.trim();
    if (Array.from(value).length < MIN_TOKEN_CHARS || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };

  for (const run of cjkRuns(trimmed)) {
    push(run);
    for (let start = 0; start < run.length; start += 1) {
      for (let length = MIN_TOKEN_CHARS; length <= 4; length += 1) {
        push(run.slice(start, start + length));
      }
    }
  }
  for (const token of identifierTokens(trimmed)) {
    push(token);
    // `rs_main_thread` → `rs` `main` `thread` `main_thread`；`RSMainThread` → `rs`
    // `main` `thread`。整串与各段都进查询词。
    for (const word of segmentWords(token)) push(word);
  }
  return out;
}

/**
 * 把一个标识符/路径段切成索引词。
 *
 * `graphic_2d` → `graphic` `2d`；`RSMainThread` → `rs` `main` `thread`（另含整串小写）。
 * 整串也进索引，因为用户可能直接搜 `rssurfacehandl` 这类前缀。
 *
 * 驼峰切分要处理**连续大写**：OpenHarmony 里满是 `RSMainThread` / `OHOSFoo` 这种
 * 「首字母缩写 + 单词」的命名，只用 `([a-z])([A-Z])` 切会得到 `rSMainThread`，
 * 切不出 `rs` 这个用户最可能输入的词。所以分两步切：
 * 1. `大写序列` + `大写序列后的首字母大写词`：`RSMain` → `RS` `Main`；
 * 2. 普通驼峰：`MainThread` → `Main` `Thread`。
 */
export function segmentWords(segment: string): string[] {
  const lower = segment.toLowerCase();
  const words = new Set<string>();
  if (lower !== '') words.add(lower);
  for (const part of lower.split(/[^a-z0-9]+/u)) {
    if (part !== '') words.add(part);
  }
  const camel = segment
    // `RSMain` → `RS Main`；`OHOSFoo` → `OHOS Foo`
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    // `mainThread` / `2dFoo` → `main Thread` / `2d Foo`
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2');
  for (const part of camel.split(/[^A-Za-z0-9]+/u)) {
    const word = part.toLowerCase();
    if (word !== '') words.add(word);
  }
  return [...words];
}

/* ------------------------------------------------------------------ */
/* 三、倒排索引                                                         */
/* ------------------------------------------------------------------ */

/**
 * 地图检索索引。**建一次、多次查询**——`searchProjectMap` 每次调用都重新建索引
 * 在 18 万条目上要 0.9s，调用方应当持有它（`src/vscode/project-map.ts` 按地图
 * 的 `builtAt` 缓存）。
 */
export interface MapIndex {
  entries: readonly MapEntry[];
  /** `token → 条目下标`。token 全部小写。 */
  postings: Map<string, number[]>;
  /** 排序后的 token 列表，供前缀查表二分。 */
  sortedTokens: readonly string[];
  /** 带摘要的条目下标（中文子串匹配在这批上做）。 */
  withSummary: readonly number[];
  /** 条目所属目录（与 `entries` 同下标）。 */
  dirs: readonly string[];
  /** 条目相对根的深度（与 `entries` 同下标）。 */
  depths: readonly number[];
  /** 目录条目的路径 → 下标。术语桥接用它把 `source_refs` 直接对到模块根。 */
  dirByPath: Map<string, number>;
  /**
   * 目录路径的**最后两段**（都非通用名）→ 目录下标。
   *
   * 术语的 `source_refs` 常常是相对路径（`rosen/modules/render_service/...`），
   * 少了 `foundation/graphic/graphic_2d/` 前缀，与目录路径没有共同前缀。这张表让
   * 「ref 里出现某目录的最后两段」也能对上——实测这是把术语桥到正确模块的关键。
   */
  dirsByPair: Map<string, number[]>;
}

/** 条目所属的目录（文件条目取所在目录，目录条目取自身）。 */
export function dirOf(entry: MapEntry): string {
  if (entry.kind === 'dir') return entry.path;
  const at = entry.path.lastIndexOf('/');
  return at === -1 ? '' : entry.path.slice(0, at);
}

/** 路径的深度（根为 0，`a/b` 为 2）。 */
function depthOf(path: string): number {
  if (path === '') return 0;
  let depth = 1;
  for (const char of path) if (char === '/') depth += 1;
  return depth;
}

/** 构造索引。纯函数，输入相同输出相同（token 数组顺序按首次出现）。 */
export function buildMapIndex(map: ProjectMap): MapIndex {
  const entries = map.entries;
  const postings = new Map<string, number[]>();
  const withSummary: number[] = [];
  const dirs: string[] = new Array(entries.length);
  const depths: number[] = new Array(entries.length);
  const dirByPath = new Map<string, number>();
  const dirsByPair = new Map<string, number[]>();

  const add = (token: string, index: number): void => {
    const list = postings.get(token);
    if (list === undefined) postings.set(token, [index]);
    else if (list[list.length - 1] !== index) list.push(index);
  };

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry === undefined) continue;
    const dir = dirOf(entry);
    dirs[index] = dir;
    depths[index] = depthOf(dir);
    if (entry.summary !== '') withSummary.push(index);
    if (entry.kind === 'dir' && !dirByPath.has(entry.path)) dirByPath.set(entry.path, index);
    for (const word of segmentWords(entry.name)) add(word, index);
    for (const segment of entry.path.split('/')) {
      if (segment === '') continue;
      for (const word of segmentWords(segment)) add(word, index);
    }
    if (entry.moduleId !== '') {
      for (const segment of entry.moduleId.split('/')) {
        if (segment === '') continue;
        for (const word of segmentWords(segment)) add(word, index);
      }
    }
  }

  // 「最后两段」表：只收两段都非通用名的目录（`a/core` 这种不可能是模块身份的
  // 证据）。同一对可能对应多个目录（`x/util` 与 `y/util`），所以值是数组。
  for (const [path, at] of dirByPath) {
    const pair = lastTwoSegments(path);
    if (pair === null) continue;
    const key = `${pair[0]}\u0000${pair[1]}`;
    const list = dirsByPair.get(key);
    if (list === undefined) dirsByPair.set(key, [at]);
    else list.push(at);
  }

  return {
    entries, postings, sortedTokens: [...postings.keys()].sort(), withSummary, dirs, depths, dirByPath, dirsByPair,
  };
}

/** 目录路径的最后两段；任一段是通用名或路径不足两段时返回 `null`。 */
function lastTwoSegments(path: string): [string, string] | null {
  const segments = path.toLowerCase().split('/').filter((segment) => segment !== '');
  if (segments.length < 2) return null;
  const a = segments[segments.length - 2];
  const b = segments[segments.length - 1];
  if (a === undefined || b === undefined) return null;
  if (GENERIC_SEGMENTS.has(a) || GENERIC_SEGMENTS.has(b)) return null;
  return [a, b];
}

/** 二分找出以 `prefix` 开头的 token 的起止区间。 */
function prefixRange(sortedTokens: readonly string[], prefix: string): [number, number] {
  let low = 0;
  let high = sortedTokens.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    const value = sortedTokens[mid] ?? '';
    if (value < prefix) low = mid + 1;
    else high = mid;
  }
  const start = low;
  high = sortedTokens.length;
  // 上界用「前缀的最后一个码点 +1」做字符串比较，避免构造大串。
  const upper = `${prefix}￿`;
  while (low < high) {
    const mid = (low + high) >> 1;
    const value = sortedTokens[mid] ?? '';
    if (value < upper) low = mid + 1;
    else high = mid;
  }
  return [start, low];
}

/** 一个查询词命中的条目下标集合（精确 + 前缀，去重）。 */
function lookupToken(index: MapIndex, token: string): number[] {
  const lower = token.toLowerCase();
  const found = new Set<number>();
  for (const at of index.postings.get(lower) ?? []) found.add(at);
  const [start, end] = prefixRange(index.sortedTokens, lower);
  let expanded = 0;
  for (let at = start; at < end && expanded < MAX_PREFIX_EXPANSIONS; at += 1) {
    const key = index.sortedTokens[at];
    if (key === undefined || key === lower) continue;
    for (const value of index.postings.get(key) ?? []) found.add(value);
    expanded += 1;
  }
  return [...found];
}

/**
 * 一个查询词覆盖多少个条目（文档频率）。
 *
 * 必须把**两路候选都算上**：倒排表（名字/路径/模块 id）与摘要子串匹配。只算倒排
 * 会把中文词的覆盖数严重低估——中文候选几乎全部来自摘要（`withSummary`），路径里
 * 基本不出现中文；低估后「框架」看起来和「图形」一样稀有，权重就失去了区分力。
 */
function documentFrequency(index: MapIndex, token: string): number {
  const hits = new Set<number>(lookupToken(index, token));
  const lower = token.toLowerCase();
  for (const at of index.withSummary) {
    if (hits.has(at)) continue;
    const entry = index.entries[at];
    if (entry !== undefined && entry.summary.toLowerCase().includes(lower)) hits.add(at);
  }
  return hits.size;
}

/**
 * 给每个查询词算一个权重：**越稀有越接近 1，越通用越接近 {@link WEIGHT_FLOOR}**。
 *
 * 为什么需要这一维：`queryTokens` 会把中文片段拆成所有 2–4 字子串，于是「图形子框架」
 * 里同时有「图形」（命中 19 个目录）和「框架」（命中 108 个）。两者都按路径段命中
 * 计同样的 0.62 分，排序只能退到路径字典序——真正的模块被压在几十条同名目录后面。
 * 词本身携带的信息量不同，分数就不该相同。
 *
 * 用 idf 而不是「命中最多的词直接砍掉」：后者会让「渲染节点」里的「节点」归零，
 * 而两词查询里任一单词仍是证据（见 {@link WEIGHT_FLOOR} 的说明）。
 *
 * 归一化在**本次查询的词之间**做 min-max：最稀有的词取 1，最通用的词取
 * {@link WEIGHT_FLOOR}，所以权重只反映这一句话内部的相对稀有度，与仓库规模、索引
 * 大小无关；同一个词在不同查询里权重不同是预期的——它是在和别的词比稀有。
 */
export function tokenWeightsFor(index: MapIndex, tokens: readonly string[]): ReadonlyMap<string, number> {
  const total = Math.max(1, index.entries.length);
  const idf = new Map<string, number>();
  let low = Infinity;
  let high = -Infinity;
  for (const token of tokens) {
    const value = Math.log(1 + total / (1 + documentFrequency(index, token)));
    idf.set(token, value);
    if (value < low) low = value;
    if (value > high) high = value;
  }
  const weights = new Map<string, number>();
  // 全部词一样稀有时没有相对稀有度可言，一律 1——此时若硬套 min-max 会除以 0。
  const spread = high - low;
  for (const [token, value] of idf) {
    if (spread < 1e-9) {
      weights.set(token, 1);
      continue;
    }
    const ratio = (value - low) / spread;
    weights.set(token, WEIGHT_FLOOR + (1 - WEIGHT_FLOOR) * ratio);
  }
  return weights;
}

/* ------------------------------------------------------------------ */
/* 四、术语表桥接                                                       */
/* ------------------------------------------------------------------ */

/** 一条术语与查询的匹配。 */
export interface TermHit {
  entry: GlossaryEntry;
  /** 命中的说法（正名或某个别名）。 */
  matched: string;
}

/**
 * 找出查询里命中的术语。
 *
 * 匹配方式是**双向包含**：查询里出现术语的正名/别名，或术语的正名包含某个查询词
 * （后者让「图形」命中术语「图形表面」）。只接受长度 ≥2 的词。
 * 返回按命中说法长度降序：长词更具体（「渲染节点」应压过「节点」）。
 */
export function matchTerms(query: string, glossary: readonly GlossaryEntry[]): TermHit[] {
  const lowerQuery = query.toLowerCase();
  const tokens = queryTokens(query).map((token) => token.toLowerCase());
  const hits: TermHit[] = [];
  for (const entry of glossary) {
    const phrases = [entry.term, ...entry.aliases].filter((phrase) => Array.from(phrase).length >= 2);
    let best: string | null = null;
    for (const phrase of phrases) {
      const lower = phrase.toLowerCase();
      if (lowerQuery.includes(lower) || tokens.some((token) => lower.includes(token) || token.includes(lower))) {
        if (best === null || Array.from(phrase).length > Array.from(best).length) best = phrase;
      }
    }
    if (best !== null) hits.push({ entry, matched: best });
  }
  hits.sort((a, b) => Array.from(b.matched).length - Array.from(a.matched).length);
  return hits;
}

/**
 * 术语的 `source_refs` 是否落在条目的目录下。
 *
 * 判定用「目录的相对路径出现在 ref 路径里」而不是「目录名出现在 ref 里」：后者会让
 * 任何一个叫 `core` 的目录被任意一条 ref 命中（实测在 OpenHarmony 上，
 * `third_party/zxing-cpp/core` 会因此被当成图形模块）。所以：
 *
 * 1. 目录相对路径是 ref 的前缀（或反过来）——最强的证据；
 * 2. 目录**最后两段**（都非通用名）连续出现在 ref 里——允许 `graphic_2d/rosen` 对上
 *    `foundation/graphic/graphic_2d/rosen/...` 这种前缀不一致但同属一个组件的情形。
 */
export function termTouchesDir(term: GlossaryEntry, dir: string): boolean {
  const lowerDir = dir.toLowerCase();
  if (lowerDir === '') return false;
  const segments = lowerDir.split('/').filter((segment) => segment !== '');
  const tail = segments.slice(-2);
  for (const ref of term.source_refs) {
    const refLower = ref.toLowerCase().replace(/^\.\//u, '');
    const refSegments = refLower.split('/').filter((segment) => segment !== '');
    if (refSegments.length === 0) continue;
    if (refLower.length >= 4 && (refLower.startsWith(`${lowerDir}/`) || lowerDir.startsWith(`${refLower}/`))) {
      return true;
    }
    if (tail.length === 2 && tail.every((segment) => !GENERIC_SEGMENTS.has(segment))) {
      for (let at = 0; at + 1 < refSegments.length; at += 1) {
        if (refSegments[at] === tail[0] && refSegments[at + 1] === tail[1]) return true;
      }
    }
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* 五、打分                                                             */
/* ------------------------------------------------------------------ */

/** 一条条目的打分结果。`reason` 供界面与日志解释「为什么排出这条」。 */
export interface ScoredEntry {
  entry: MapEntry;
  score: number;
  reason: 'term' | 'name' | 'path' | 'summary' | 'learned';
}

/** 单条打分的输入（只算一个条目，便于单测逐档断言）。 */
export interface ScoreInput {
  entry: MapEntry;
  dir: string;
  depth: number;
  tokens: readonly string[];
  terms: readonly TermHit[];
  learned: boolean;
  /**
   * 每个查询词的权重（稀有权重高、通用词权重低），由 {@link tokenWeightsFor} 算。
   *
   * 缺省时全部按 1 处理，与加入这一维之前逐位相同——单测直接调 `scoreEntry` 时不必
   * 构造它。`searchMapIndex` 只在查询词多于一个时才算：单词查询没有「相对稀有度」，
   * 权重恒为 1，算了也只是白跑一遍文档频率。
   *
   * 没有这一维时，「图形子框架」里「框架」覆盖 108 个目录、「图形」只覆盖 19 个，
   * 两者同分，只能靠路径字典序分先后，真正的 `graphic_2d` 被挤到第 63 位。
   */
  weights?: ReadonlyMap<string, number>;
}

/**
 * 示例 / 演示目录的路径段。命中这些段的条目**降权而不是排除**。
 *
 * 为什么必须降权：实测在 OpenHarmony 上，中文查询的候选 100% 来自摘要，而 841 条
 * 中文摘要里有 56% 位于 `applications/standard/app_samples`。「图形子框架」「渲染
 * 节点」「显示模块」的 top12 里 12 条全是示例，真正的模块一条都进不去。按**路径段**
 * （不是项目名）降权后，示例占比降到 0。
 *
 * 为什么不能排除：`applications/` 下也有真实应用；而且这个列表里只有明确是「示例」
 * 的段名，不含 `test`——实测 `test|unittest|fuzztest` 覆盖 75% 的目录，排除它们会
 * 把真实模块一起删掉。
 */
const EXAMPLE_SEGMENTS: ReadonlySet<string> = new Set([
  'app_samples', 'appsamples', 'samples', 'sample', 'examples', 'example',
  'docsample', 'docsamples', 'demos', 'demo', 'playground', 'tutorials', 'tutorial',
]);

/** 一个术语最多注入多少个模块目录（防止一个泛化术语把大半个仓库拉进候选）。 */
const MAX_TERM_DIRS = 6;

/** 示例目录的分数倍率。压到名字命中（0.9）之下、路径命中（0.62）附近。 */
const EXAMPLE_PENALTY = 0.2;

/** 条目路径是否落在示例目录里。 */
function isExamplePath(path: string): boolean {
  for (const segment of path.toLowerCase().split('/')) {
    if (EXAMPLE_SEGMENTS.has(segment)) return true;
  }
  return false;
}

/**
 * 给一条条目打分。
 *
 * 规则（从强到弱，见文件头常量）：
 * 1. 人工确认过的说法 → 1.0（用户点过它）；
 * 2. 术语桥接：条目名等于术语正名/别名 → `SCORE_TERM_NAME`；
 *    术语的 `source_refs` 指向这个模块 → `SCORE_TERM_MODULE`；
 * 3. 名字命中（相等 / 前缀 / 包含）；
 * 4. 路径段命中；
 * 5. 摘要命中。
 *
 * 多词命中时取**最高分**而不是求和，再叠加有限加成（`MAX_BONUS`）：求和会让
 * 「路径里恰好有多个常见词」的巨型目录（`third_party/*`）压过真正对口的模块。
 * 种类与深度加成在最后，示例目录再乘 {@link EXAMPLE_PENALTY}。
 */
export function scoreEntry(input: ScoreInput): ScoredEntry {
  const { entry, dir, depth, tokens, terms } = input;
  if (input.learned) return { entry, score: 1, reason: 'learned' };
  let best = 0;
  let reason: ScoredEntry['reason'] = 'summary';
  let hits = 0;
  const name = entry.name.toLowerCase();

  for (const hit of terms) {
    for (const phrase of [hit.entry.term, ...hit.entry.aliases]) {
      if (phrase.toLowerCase() === name) {
        if (SCORE_TERM_NAME > best) {
          best = SCORE_TERM_NAME;
          reason = 'term';
        }
        hits += 1;
      }
    }
    if (termTouchesDir(hit.entry, dir)) {
      if (SCORE_TERM_MODULE > best) {
        best = SCORE_TERM_MODULE;
        reason = 'term';
      }
      hits += 1;
    }
  }

  const segments = entry.path.toLowerCase().split('/').filter((segment) => segment !== '');
  for (const token of tokens) {
    const lowerToken = token.toLowerCase();
    let scored = 0;
    if (name === lowerToken) scored = SCORE_NAME_EXACT;
    else if (name.startsWith(lowerToken)) scored = SCORE_NAME_PREFIX;
    else if (name.includes(lowerToken)) scored = SCORE_NAME_SUBSET;
    if (scored === 0) {
      for (const segment of segments) {
        if (segment === lowerToken) {
          scored = SCORE_PATH_SEGMENT + 0.05;
          break;
        }
        if (segment.includes(lowerToken) || (segment.length >= 3 && lowerToken.includes(segment))) {
          scored = Math.max(scored, SCORE_PATH_SEGMENT);
        }
      }
    }
    if (scored === 0 && entry.summary !== '' && entry.summary.toLowerCase().includes(lowerToken)) {
      scored = SCORE_SUMMARY;
    }
    if (scored === 0) continue;
    hits += 1;
    // 按词的稀有度缩放：命中一个 108 个目录都有的通用词，证据强度本来就低于命中一个
    // 只有 19 个目录含有的词。`reason` 仍按**未缩放**的分档判定——它描述的是「怎么命
    // 中的」，不该被权重改写成另一档。
    const weighted = input.weights === undefined ? scored : scored * (input.weights.get(token) ?? 1);
    if (weighted > best) {
      best = weighted;
      reason = scored >= SCORE_NAME_SUBSET ? 'name' : scored >= SCORE_PATH_SUBSTRING ? 'path' : 'summary';
    }
  }

  if (best === 0) return { entry, score: 0, reason };
  const bonus = Math.min(MAX_BONUS, Math.max(0, hits - 1) * 0.01);
  const depthBonus = depth <= DEPTH_LIMIT ? ((DEPTH_LIMIT - depth) / DEPTH_LIMIT) * DEPTH_BONUS_MAX : 0;
  const raw = Math.min(1, best + KIND_BONUS[entry.kind] + bonus + depthBonus);
  const score = isExamplePath(entry.path) ? raw * EXAMPLE_PENALTY : raw;
  return { entry, score, reason };
}

/* ------------------------------------------------------------------ */
/* 六、检索入口                                                         */
/* ------------------------------------------------------------------ */

/** 检索的输入。 */
export interface SearchOptions {
  /** 上次记录的「用户确认过的说法 → 路径」映射。 */
  learned?: ReadonlyMap<string, readonly string[]>;
  /** 术语表（可选；没有时退化为纯名字/路径检索）。 */
  glossary?: readonly GlossaryEntry[];
  /** 返回上限，默认 {@link MAX_SEARCH_RESULTS}。 */
  limit?: number;
}

/** 排序：分数降序 → 路径 → 名字（全部确定性）。 */
function compareScored(a: ScoredEntry, b: ScoredEntry): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.entry.path !== b.entry.path) return a.entry.path < b.entry.path ? -1 : 1;
  if (a.entry.name !== b.entry.name) return a.entry.name < b.entry.name ? -1 : 1;
  return 0;
}

/**
 * 术语桥接命中的**模块目录**（注入候选用）。
 *
 * 为什么必须注入而不是只在打分时加分：实测 23 条术语在 25011 个真实目录上只能
 * 找出 2 个桥接目录，而这 2 个都是深度 7/9 的实现目录，本来就不在候选集里——
 * `scoreEntry` 只给「已经是候选的条目」加分，从不**增加**候选。于是用户说「渲染
 * 节点」时，术语明明指向 `render_service` 那一块，候选里却一条都没有，模型也就
 * 无从选起。
 *
 * 匹配优先级：
 * 1. ref 的路径前缀与某目录路径互为前缀（最精确）；
 * 2. 某目录的最后两段（都非通用名）连续出现在 ref 里——容忍 ref 是相对路径；
 * 3. 术语的 `module` 字段直接等于某目录的最后一段。
 *
 * 每个术语最多返回 `MAX_TERM_DIRS` 个目录，按路径长度降序（更具体的最先）。
 */
function termModuleDirs(term: GlossaryEntry, index: MapIndex): number[] {
  const dirs: { at: number; path: string }[] = [];
  const seen = new Set<number>();
  const push = (at: number): void => {
    if (seen.has(at)) return;
    const entry = index.entries[at];
    if (entry === undefined) return;
    seen.add(at);
    dirs.push({ at, path: entry.path });
  };

  const refs = term.source_refs.map((ref) => ref.toLowerCase().replace(/^\.\//u, ''));
  for (const [path, at] of index.dirByPath) {
    const lower = path.toLowerCase();
    if (lower === '') continue;
    for (const ref of refs) {
      if (ref.length >= 4 && (ref.startsWith(`${lower}/`) || lower.startsWith(`${ref}/`))) {
        push(at);
        break;
      }
    }
  }

  for (const [key, list] of index.dirsByPair) {
    const [a, b] = key.split('\u0000');
    if (a === undefined || b === undefined) continue;
    const hit = refs.some((ref) => {
      const segments = ref.split('/').filter((segment) => segment !== '');
      for (let at = 0; at + 1 < segments.length; at += 1) {
        if (segments[at] === a && segments[at + 1] === b) return true;
      }
      return false;
    });
    if (!hit) continue;
    for (const at of list) push(at);
  }

  dirs.sort((x, y) => y.path.length - x.path.length || (x.path < y.path ? -1 : 1));
  return dirs.slice(0, MAX_TERM_DIRS).map((item) => item.at);
}

/**
 * 把检索单位折叠到**目录**。
 *
 * 用户问「图形子框架」时想打开的是模块目录，而不是某个 `README.md` 或 `BUILD.gn`
 * 里的目标名。实测未折叠时：`图形子框架` 的 top12 里 6 条是 README、`Surface` 的
 * top12 里 8 条是 fuzztest 目录、`Rosen` 的 top12 里 5 条是 target。
 *
 * 规则：非目录条目把分数**折叠**到它所属的目录（取最大值），再由目录自己参与排序。
 * 目录条目自身candidates 里没有时（例如它没有摘要、路径也没命中任何查询词），
 * 用折叠来的分数补一个——但**只在折叠分数 > 0 时**才对，不会凭空造候选。
 */
function foldToDirs(scored: readonly ScoredEntry[], index: MapIndex): ScoredEntry[] {
  const byDir = new Map<number, ScoredEntry>();
  const passthrough: ScoredEntry[] = [];
  for (const item of scored) {
    if (item.entry.kind === 'dir') {
      passthrough.push(item);
      continue;
    }
    const at = index.dirByPath.get(dirOf(item.entry));
    if (at === undefined) {
      // 目录条目不在索引里（扫描时被浅层规则丢掉）：保留原条目，否则用户的命中会消失。
      passthrough.push(item);
      continue;
    }
    const existing = byDir.get(at);
    if (existing === undefined || item.score > existing.score) byDir.set(at, item);
  }
  const out = [...passthrough];
  for (const [at, item] of byDir) {
    const dirEntry = index.entries[at];
    if (dirEntry === undefined) continue;
    // 目录自己的分数更高时保留自己的（它有自己的摘要与路径命中），否则用折叠来的。
    const own = out.find((candidate) => candidate.entry === dirEntry);
    if (own === undefined) {
      out.push({ entry: dirEntry, score: item.score, reason: item.reason });
    } else if (item.score > own.score) {
      own.score = item.score;
      own.reason = item.reason;
    }
  }
  return out;
}

/**
 * 在索引上检索。
 *
 * 候选来源（四路并集，再统一打分）：
 * 1. 倒排索引：每个查询词的精确 + 前缀命中；
 * 2. 摘要表：中文查询词在带摘要的条目上做子串匹配；
 * 3. 术语桥接：术语 `source_refs` 指向的模块目录（**注入候选**，不只是加分）；
 * 4. 人工确认过的路径。
 *
 * 去重口径（两条，互为补充）：
 * 1. 同一 `path` + `name` 只保留一条（同一 `BUILD.gn` 里同名目标不重复）；
 * 2. 「同一目录 + 同名」的 `dir` 与 `bundle`/`readme` 只保留 `dir`：扫描时目录条目
 *    已经继承了 bundle/README 的摘要，再列一条只会让用户看到两个 `graphic_2d`，
 *    而点第二条只会打开一个 JSON 文件。用户要的是「去读这个模块」，不是「看清单」。
 *
 * 不同路径下重名的条目（两个组件都叫 `render`）都会保留——它们是不同的东西，
 * 界面靠路径区分。
 *
 * 0 分条目不返回：候选列表里塞一堆不相关的目录只会让人更迷路。
 */
export function searchMapIndex(
  index: MapIndex,
  query: string,
  options: SearchOptions = {},
): MapSearchResult {
  const trimmed = query.trim();
  const tokens = queryTokens(trimmed);
  const terms = options.glossary === undefined ? [] : matchTerms(trimmed, options.glossary);
  const limit = options.limit ?? MAX_SEARCH_RESULTS;
  const learnedPaths = new Set((options.learned?.get(trimmed) ?? []).map((path) => path.toLowerCase()));

  const candidates = new Set<number>();
  for (const token of tokens) {
    for (const at of lookupToken(index, token)) candidates.add(at);
  }
  if (tokens.length > 0) {
    const lowered = tokens.map((token) => token.toLowerCase());
    for (const at of index.withSummary) {
      const entry = index.entries[at];
      if (entry === undefined) continue;
      const summary = entry.summary.toLowerCase();
      if (lowered.some((token) => summary.includes(token))) candidates.add(at);
    }
  }
  // 术语桥接**注入候选**：`source_refs` 指向的模块目录即使字面没有命中任何查询词，
  // 也必须进入候选，否则「渲染节点」这类说法永远选不到 `render_service`。
  for (const hit of terms) {
    for (const at of termModuleDirs(hit.entry, index)) candidates.add(at);
  }
  if (learnedPaths.size > 0) {
    for (let at = 0; at < index.entries.length; at += 1) {
      const entry = index.entries[at];
      if (entry !== undefined && learnedPaths.has(entry.path.toLowerCase())) candidates.add(at);
    }
  }

  const scored: ScoredEntry[] = [];
  const weights = tokens.length > 1 ? tokenWeightsFor(index, tokens) : undefined;
  for (const at of candidates) {
    const entry = index.entries[at];
    if (entry === undefined) continue;
    const result = scoreEntry({
      entry,
      dir: index.dirs[at] ?? '',
      depth: index.depths[at] ?? 0,
      tokens,
      terms,
      learned: learnedPaths.has(entry.path.toLowerCase()),
      ...(weights === undefined ? {} : { weights }),
    });
    if (result.score > 0) scored.push(result);
  }

  // 折叠到目录：用户要打开的是模块，不是 README 或 BUILD.gn。
  // 必须**先折叠再排序**：折叠改变了分数，先排序再折叠会让原有的顺序失去意义。
  const folded = foldToDirs(scored, index);
  folded.sort(compareScored);

  // 先收集结果里**目录条目**的「目录 + 名字」集合，再统一过滤。必须预扫一遍：
  // 打分后 bundle 可能排在 dir 前面（bundle 有摘要加成），只在遍历中按遇到顺序
  // 处理会让「谁先出现谁留下」，同一句话两次检索可能给出不同清单。
  const dirKeys = new Set<string>();
  for (const item of folded) {
    if (item.entry.kind === 'dir') dirKeys.add(`${item.entry.path}\u0000${item.entry.name}`);
  }

  const seen = new Set<string>();
  const entries: MapEntry[] = [];
  let dropped = 0;
  for (const item of folded) {
    const key = `${item.entry.path}\u0000${item.entry.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // 第二条去重：同一目录同名时，非 dir 条目给 dir 让位（见函数注释）。
    if (item.entry.kind !== 'dir' && dirKeys.has(`${dirOf(item.entry)}\u0000${item.entry.name}`)) {
      continue;
    }
    if (entries.length >= limit) {
      dropped += 1;
      continue;
    }
    entries.push(item.entry);
  }
  return { query: trimmed, entries, considered: folded.length, dropped };
}

/**
 * 一次性检索（内部建索引）。
 *
 * 单次查询用它可以，但**连续查询不要用它**：每次重建索引在 18 万条目上要 0.9s。
 * 面板与命令走 `src/vscode/project-map.ts` 里的索引缓存。
 */
export function searchProjectMap(
  map: ProjectMap,
  query: string,
  options: SearchOptions = {},
): MapSearchResult {
  return searchMapIndex(buildMapIndex(map), query, options);
}

/** 检索结果里出现的模块 id（去重、按出现顺序）。供「问一句」时带上模块范围。 */
export function modulesOf(entries: readonly MapEntry[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of entries) {
    const moduleId = entry.moduleId === '' ? dirOf(entry) : entry.moduleId;
    if (moduleId === '' || seen.has(moduleId)) continue;
    seen.add(moduleId);
    out.push(moduleId);
  }
  return out;
}
