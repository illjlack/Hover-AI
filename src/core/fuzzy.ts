/**
 * 模糊跳转的纯逻辑：候选打分、排序去重、模型挑选结果的解析。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么候选不来自 `workspace.findTextInFiles`
 * ─────────────────────────────────────────────────────────────────────────
 * 本项目锁定的 `@types/vscode@1.96` **没有** `findTextInFiles` / `TextSearch*`
 * （2026-11-30 实测：在 `node_modules/@types/vscode/index.d.ts` 里 0 匹配）。
 * 所以候选只能由扩展侧组合三个来源：`workspace.findFiles` 列文件、工作区符号
 * provider（有 clangd 时最好）、以及逐文件的正则扫描。本文件只负责拿到候选之后
 * 的纯判断——打分、去重、截断、解析模型输出——因此不 import vscode，可以被
 * `node --test` 直接覆盖。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三条可解释的口径
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **打分确定性**：同一个 `(candidate, query)` 永远得到同一个分数，规则按档位
 *    从强到弱（见 `scoreCandidate` 的常量），不引入时间、随机数或外部状态。
 * 2. **候选总数硬上限**：`MAX_CANDIDATES = 60`。大仓库里正则扫描能命中成千上万
 *    个定义，不设上限会让 QuickPick 和 prompt 一起失控。文件数上限
 *    `MAX_SCANNED_FILES = 400` 同理，避免「按一下命令卡十秒」。
 * 3. **模型只能从给定 id 里选**：`parsePicks` 对任何不在候选清单里的 id 一律
 *    丢弃；模型返回垃圾时返回 `[]` 而不是抛错，让上层降级到本地 QuickPick。
 */

/** 候选的硬上限。QuickPick 与 prompt 共用这个数，避免两处口径漂移。 */
export const MAX_CANDIDATES = 60;

/** 一次最多扫描多少个源文件。 */
export const MAX_SCANNED_FILES = 400;

/**
 * 单个文件最多提取多少个定义（防止一个巨型头文件吃满候选位）。
 *
 * **不要按「前 N 个定义就够了」理解这个数。** 它只防「巨型生成文件吃满候选位」，
 * 但一个 5000 行的正常源文件里，前 40 个定义往往全是文件头部的常量和 extern
 * 声明，真正要找的那个函数在第 1300 行。实测 `rs_main_thread.cpp`（5335 行，
 * 260 个定义）：上限 40 时 `ProcessCommandForUniRender` 与
 * `CheckAndUpdateTransactionIndex` **都扫不到**，于是用户在这个文件里按
 * 「跳到相关定义」得到「没有找到匹配的定义」。
 *
 * 取值按「一个正常 TU 的定义数」而不是「候选位」来定：候选池最终只留
 * `MAX_CANDIDATES` 条，多扫出来的定义只是多花几十毫秒正则时间，不会撑爆 QuickPick；
 * 而漏扫一个定义，用户就完全搜不到它——这是两种完全不对称的代价。
 */
export const MAX_DEFINITIONS_PER_FILE = 400;

/** 读取单个源文件的大小上限（字节）。超过就当读不到，不把巨型生成文件读进内存。 */
export const MAX_FILE_BYTES = 512 * 1024;

/** 送进 prompt 的候选上限（按打分取前 N）。 */
export const PROMPT_CANDIDATE_LIMIT = 30;

/** 模型一次最多可以选几个候选。 */
export const MAX_PICKS = 5;

/** 短查询的字符上限：不超过它且不含空白的查询走纯本地 QuickPick，不调模型。 */
export const SHORT_QUERY_MAX_CHARS = 64;

/** 查询文本的硬上限。超长选区只取前若干字符，避免 prompt / 扫描被拖垮。 */
export const MAX_QUERY_CHARS = 400;

/**
 * 规整一条用户查询：去掉首尾空白，并按 `MAX_QUERY_CHARS` 截断。
 *
 * 两个来源共用这一条口径——编辑器选区（`queryTextFrom`）与面板常驻输入框
 * （`panel-model.ts` 的 `find-definition` 协议校验）。`Array.from` 按码点切分，
 * 超长时不会把代理对截成半个字符。空输入（含纯空白）返回空串，由调用方提示。
 */
export function normalizeQuery(raw: string): string {
  return Array.from(raw.trim()).slice(0, MAX_QUERY_CHARS).join('');
}

/** 候选签名在 prompt 里的字符上限（一行）。 */
export const PROMPT_SIGNATURE_CHARS = 120;

/** 候选源文件扩展名（与 `collectCandidates` 的 glob 保持一致）。 */
export const CANDIDATE_EXTENSIONS: readonly string[] = Object.freeze([
  'cpp', 'h', 'hpp', 'c', 'hh', 'cc', 'cxx',
  'ts', 'tsx', 'js', 'jsx', 'py', 'go',
  // ArkTS：应用侧实现常在 `.ets`。`UIAbility` 这类 API 的权威声明在 `.d.ts`，
  // 它按扩展名算 `ts`，早已在列表里。
  'ets',
]);

/**
 * 扫描时排除的目录段。与 `package.json` 无关，只在 `isCandidatePath` 里做二次兜底：
 * `workspace.findFiles` 的 exclude 已经排除了它们，但符号 provider 可能返回任意
 * 路径（包括工作区外的、或索引里的旧路径），这里再挡一次。
 */
const EXCLUDED_SEGMENTS: readonly string[] = Object.freeze([
  'node_modules', 'build', 'out', '.git', 'dist', 'release', 'target', '.cache',
]);

/**
 * 一条候选定义。
 *
 * `id` 用 `path:line:column` 这种稳定值：同一份源码上重复执行命令得到同一个 id，
 * 模型回传的 id 也能直接对应回候选。`path` 是相对工作区根的 POSIX 路径
 * （与 `vscode/adapters.ts` 的 `relativePathOf` 同口径），`line` / `column` 从 1 起。
 * `fsPath` 是给 vscode 层跳转用的绝对路径；core 只当它是不透明字符串，不解析。
 */
export interface FuzzyCandidate {
  /** Live search snapshot of the complete trimmed line, never sent to the webview. */
  sourceDigest?: string;
  /** Extra lines needed to prove the complete declaration, including split return types. */
  declaratorSnapshot?: { before: number; after: number; digest: string };
  /** Host-only root URI identity. Never accept a root supplied by the webview. */
  searchRoot?: string;
  id: string;
  name: string;
  /** 符号种类（function / method / class / struct / enum / macro / …）。 */
  kind: string;
  path: string;
  /** 1-based 行号。 */
  line: number;
  /** 1-based 列号；缺省时按 1 处理。 */
  column?: number;
  /** 语言服务提供的单行选区结束列（1-based，不包含）。 */
  endColumn?: number;
  /** 一行签名（扫描得到的是定义行原文，符号 provider 得到的是名字/容器名）。 */
  signature: string;
  /** 是否与当前编辑的文件同一个文件（打分时给一点加成）。 */
  sameFile?: boolean;
  /** 同一工作区根内共享的父目录段数，活动根以外为 -1，无活动根时不区分。 */
  sharedDirectoryDepth?: number;
  /** 多根工作区中的展示路径，用于区分相同的相对路径。 */
  workspacePath?: string;
  /** 绝对文件路径（仅 vscode 层跳转用，core 不依赖它）。 */
  fsPath?: string;
  /** Original VS Code URI (including a remote workspace authority). */
  targetUri?: string;
  /** Exact identifier reported by a language provider, which may resolve an alias. */
  selectedText?: string;
  /** tags 的行号可能滞后于源码，且没有符号列号。 */
  fromTagIndex?: boolean;
  /**
   * tags 索引里的外层作用域（`class:` / `namespace:` 的值，不含自身）。
   *
   * 只用于限定名查询的打分：索引里方法登记裸名 + 作用域，用户输入的却是
   * `UIAbility::OnBackground` 这种限定名。见 `scopedNameScore`。
   */
  scope?: string | null;
  /**
   * 权威候选：来自语言服务对**当前光标位置**的定义解析，不是名字匹配猜出来的。
   *
   * 为什么必须有这个字段：`rankCandidates` 按名字相似度打分，而「光标停在 `foo()`
   * 上按跳到定义」这个最常用场景里，用户真正要的是**语义上的**那一份定义——哪怕
   * 查询是「这个函数在哪定义」这种不含任何标识符的中文句子（与任何名字都打 0 分）。
   * 只靠打分会出现「0 分的权威定义排在末尾、甚至被短查询的 minScore 过滤掉」。
   * 排序时 `pinned` 永远在非 `pinned` 之前，见 `rankCandidates`。
   */
  pinned?: boolean;
  /**
   * 是否是使用点（调用/引用）而非定义。只有按名字全仓搜（`core/live-search.ts`）
   * 会产生这类候选：它的结果来自逐行命中，天然混着定义和调用。缺省/`false` 表示定义。
   */
  usage?: boolean;
}

/** 一次按名字查询 tags 索引最多取几条候选（同名定义通常 1–5 条，67 条是极端）。 */
export const MAX_INDEX_CANDIDATES_PER_NAME = 24;

/**
 * ctags 的单字母 `kind` → 项目内的 kind 字符串（`core/prompt/presets.ts` 的 KIND_NOUNS 认这套值）。
 *
 * 为什么在 core 而不是 vscode 层：`.reading-index` / `.codeindex` 的查询都发生在
 * core 能覆盖的位置，而映射本身是纯粹的字符串表，放这里两条路径共用。
 * 认不出的字母返回 `'symbol'`——宁可少一个标签，不要猜错种类。
 */
const CTAGS_KIND_NAMES: Readonly<Record<string, string>> = Object.freeze({
  f: 'function',
  m: 'method',
  c: 'class',
  s: 'struct',
  u: 'union',
  n: 'namespace',
  e: 'enumerator',
  g: 'enum',
  v: 'constant',
  d: 'macro',
  t: 'typedef',
  p: 'field',
});

/** ctags 单字母 kind → 项目内 kind 字符串。 */
export function ctagsKindName(kind: string, file = ''): string {
  if (EXTENSION_FAMILY[extensionOf(file)] === 'cpp') {
    if (kind === 'm') return 'field';
    if (kind === 'p') return 'function';
  }
  return CTAGS_KIND_NAMES[kind] ?? 'symbol';
}

/**
 * 打分档位。数值刻意留出头部空间：完全相等 0.96 加上同文件/路径加成后可以到 1，
 * 而不会因为 clamp 让「同文件的完全相等」和「别处的完全相等」并列。
 *
 * 顺序即需求里定的强弱：完全相等 > 前缀 > 大小写不敏感相等 > 驼峰/下划线子序列
 * > 子串 > 模糊子序列。
 */
const SCORE_EXACT = 0.96;
const SCORE_PREFIX = 0.88;
const SCORE_CASE_INSENSITIVE_EQUAL = 0.84;
const SCORE_CASE_INSENSITIVE_PREFIX = 0.8;
const SCORE_WORD_INITIALS = 0.74;
const SCORE_WORD_INITIALS_SUBSEQUENCE = 0.7;
const SCORE_SUBSTRING = 0.66;
const SCORE_CASE_INSENSITIVE_SUBSTRING = 0.62;
/** 模糊子序列的下界与随覆盖率增长的幅度（上限 0.56，仍低于子串档）。 */
const SCORE_FUZZY_BASE = 0.38;
const SCORE_FUZZY_SPAN = 0.18;

/** 同文件加成 / 路径命中加成（只在本名已命中时叠加）。 */
const BONUS_SAME_FILE = 0.03;
const BONUS_PATH_MATCH = 0.02;

/**
 * 限定名（`UIAbility::OnBackground`）的 scope 匹配档位。
 *
 * 只用于 tags 索引的候选：索引里方法登记的是**裸名**（`OnBackground`）+ `scope:`
 * （`OHOS::AbilityRuntime::UIAbility`），用户输入的却是限定名。仅靠「方法名相等」
 * 会让 `OnBackground` 全仓几十条同名定义挤在同一个分数上；按末段类名相等
 * （`UIAbility`）再分档，用户要找的那一条会稳定排在前面。
 */
const SCORE_SCOPED_EXACT = 0.9;
const SCORE_SCOPED_OWNER = 0.86;
const SCORE_SCOPED_BARE = 0.64;

/** 长句里的标识符 token 匹配折扣：句子里的词只是线索，不能和整名匹配同权。 */
const TOKEN_MATCH_DISCOUNT = 0.85;

/** 取路径的最后一段并去掉扩展名（用于路径加成）。 */
function baseNameOf(path: string): string {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const base = path.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  return (dot > 0 ? base.slice(0, dot) : base).toLowerCase();
}

/** 确定性字符串比较：不用 `localeCompare`，避免不同 ICU/区域设置下顺序漂移。 */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `query` 的字符是否按顺序出现在 `text` 里（大小写不敏感）。 */
function isSubsequence(query: string, text: string): boolean {
  let at = 0;
  for (const char of text) {
    if (at < query.length && char === query[at]) at += 1;
    if (at === query.length) return true;
  }
  return at === query.length;
}

/**
 * 把名字切成「词」：`ReadConfig` → `read` `config`，`read_config` → `read` `config`，
 * `HTTPResponse` → `http` `response`。用于驼峰/下划线缩写命中（例如 `rc` 命中
 * `ReadConfig`）。`::` 也按分隔符处理，`UIAbility` 仍是整词（没有大写转折点）。
 */
function nameParts(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0);
}

/** 名字的驼峰/下划线首字母串（小写），例如 `ReadConfig` → `rc`。 */
function initialsOf(name: string): string {
  return nameParts(name).map((part) => part[0]?.toLowerCase() ?? '').join('');
}

/**
 * 单个名字与查询的打分（0 表示不命中）。分档顺序见文件头的常量说明。
 */
function scoreName(name: string, query: string): number {
  if (name === '') return 0;
  const lowerName = name.toLowerCase();
  const lowerQuery = query.toLowerCase();

  if (name === query) return SCORE_EXACT;
  if (name.startsWith(query)) return SCORE_PREFIX;
  if (lowerName === lowerQuery) return SCORE_CASE_INSENSITIVE_EQUAL;
  if (lowerName.startsWith(lowerQuery)) return SCORE_CASE_INSENSITIVE_PREFIX;

  const initials = initialsOf(name);
  if (initials !== '' && initials === lowerQuery) return SCORE_WORD_INITIALS;
  if (initials !== '' && lowerQuery.length >= 2 && isSubsequence(lowerQuery, initials)) {
    return SCORE_WORD_INITIALS_SUBSEQUENCE;
  }

  if (name.includes(query)) return SCORE_SUBSTRING;
  if (lowerName.includes(lowerQuery)) return SCORE_CASE_INSENSITIVE_SUBSTRING;

  if (lowerQuery.length >= 2 && isSubsequence(lowerQuery, lowerName)) {
    const coverage = lowerQuery.length / Math.max(lowerName.length, 1);
    return SCORE_FUZZY_BASE + SCORE_FUZZY_SPAN * Math.min(1, coverage);
  }
  return 0;
}

/** 按从长到短返回限定名后缀，保留析构函数名中的 ~。 */
export function qualifiedNameSuffixes(name: string): string[] {
  const parts = name.split('::').map((part) => part.trim()).filter(Boolean);
  return parts.slice(1).map((_, i) => parts.slice(i + 1).join('::'));
}

/**
 * ctags 条目在 `scope::name` 这层名字上的匹配强度（0 表示不命中）。
 *
 * 为什么不能只比 `name`：索引里方法登记的是**裸名**（`OnBackground`）加 `scope:`
 * （`OHOS::AbilityRuntime::UIAbility`），而用户输入的是限定名
 * `UIAbility::OnBackground`。裸名与整串当然不逐字相等，但方法名相等、且末段类名
 * 相等——这正是用户在找一个特定类的方法的定义。
 *
 * 三档（从强到弱，见 `SCORE_SCOPED_*`）：
 * - 作用域以查询给出的完整类路径结尾（`NS::UIAbility` 对 `UIAbility::On`
 *   `NS::UIAbility` 也成立，因为单段路径就是末段）；
 * - 只有末段类名相等（查询带了命名空间、而索引里的作用域不在同一命名空间下）；
 * - 只有方法名相等（同名定义遍布全仓时排在更精确的条目之后）。
 *
 * `scope === ''` 时返回 0：没有作用域的条目（函数、宏）交给 `scoreName` 的常规
 * 分档，不要因为恰好同名就把它们抬到限定名匹配的分数上。
 */
export function scopedNameScore(scope: string, name: string, query: string): number {
  const parts = query.split('::').map((part) => part.trim()).filter(Boolean);
  if (parts.length < 2 || scope === '') return 0;
  const method = parts[parts.length - 1] ?? '';
  const owner = parts[parts.length - 2] ?? '';
  if (name !== method) return 0;
  const ownerPath = parts.slice(0, -1).join('::');
  if (scope === ownerPath || scope.endsWith('::' + ownerPath)) return SCORE_SCOPED_EXACT;
  const scopeParts = scope.split('::');
  if (scopeParts.at(-1) === owner) return SCORE_SCOPED_OWNER;
  return SCORE_SCOPED_BARE;
}

/**
 * 查询里的标识符 token（供长句使用）。
 *
 * 用户选中一句中文时，整句不可能和任何符号名逐字匹配；但句子里若夹着
 * `ReadConfig` 这类标识符，它仍是强线索。这里只抽拉丁标识符，长度 ≥ 2 且不是
 * 纯冠词/介词，结果按长度从长到短（长 token 更具体）。
 */
export function identifierTokens(query: string): string[] {
  const tokens = query.match(/[A-Za-z_][A-Za-z0-9_:~]*/g) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokens) {
    const trimmed = token.replace(/[:_~]+$/u, '');
    if (trimmed.length < 2 || seen.has(trimmed)) continue;
    if (/^(?:a|an|the|of|to|and|or|is|on|in|for|with)$/i.test(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.sort((a, b) => b.length - a.length || compareText(a, b));
}

/**
 * 路径/同文件加成。只在名字已命中时调用（`scoreCandidate` 控制），避免
 * 「名字完全不匹配、只因为路径里带 query」的候选凭空出现在结果里。
 */
function bonusOf(candidate: FuzzyCandidate, query: string): number {
  let bonus = 0;
  if (candidate.sameFile === true) bonus += BONUS_SAME_FILE;
  const base = baseNameOf(candidate.path);
  const needles = [query.toLowerCase(), ...identifierTokens(query).map((token) => token.toLowerCase())];
  if (needles.some((needle) => needle.length >= 3 && base.includes(needle))) bonus += BONUS_PATH_MATCH;
  return bonus;
}

/**
 * 给一条候选打分，返回 0–1。0 表示不命中。
 *
 * 规则（从强到弱）：
 * 1. 名字与查询完全相等；
 * 2. 名字以查询为前缀（区分大小写）；
 * 3. 名字与查询大小写不敏感相等 / 前缀；
 * 4. 驼峰或下划线首字母串命中（`rc` → `ReadConfig`）；
 * 5. 子串命中（区分大小写优先）；
 * 6. 模糊子序列命中（字符按顺序出现，覆盖率越高分越高）。
 *
 * 长句（含空白/中文）先按整句试一遍，失败后对句子里的标识符 token 再试一遍，
 * 并打 `TOKEN_MATCH_DISCOUNT` 折扣。名字命中后再加同文件/路径微加成，最后
 * clamp 到 [0, 1]。
 */
export function scoreCandidate(candidate: FuzzyCandidate, query: string): number {
  const trimmed = query.trim();
  if (trimmed === '') return 0;

  // 限定名查询（`UIAbility::OnBackground`）先看 tags 的作用域：
  // 索引里的裸名 + `class:OHOS::AbilityRuntime::UIAbility` 只有在这一档才能被
  // 「末段类名相等」精确命中，否则会与全仓几十条同名方法并列。
  let best = candidate.scope == null
    ? 0
    : scopedNameScore(candidate.scope, candidate.name, trimmed);
  if (best === 0) best = scoreName(candidate.name, trimmed);
  if (best === 0) {
    for (const token of identifierTokens(trimmed)) {
      const scored = scoreName(candidate.name, token) * TOKEN_MATCH_DISCOUNT;
      if (scored > best) best = scored;
    }
  }
  if (best === 0) {
    for (const suffix of qualifiedNameSuffixes(trimmed)) {
      const scored = scoreName(candidate.name, suffix) * TOKEN_MATCH_DISCOUNT;
      if (scored > best) best = scored;
    }
  }
  if (best === 0) return 0;
  return Math.min(1, best + bonusOf(candidate, trimmed));
}

interface ScoredCandidate {
  candidate: FuzzyCandidate;
  score: number;
  /** 输入顺序：所有分数并列时用它兜底，保证排序稳定。 */
  index: number;
}

/**
 * 排序 + 去重 + 截断。
 *
 * - **排序**：`pinned`（语言服务确认的光标处定义）永远在最前，其余按分数降序；
 *   分数并列时按名字、共享目录深度、路径、行号、输入顺序，全部确定性；
 * - **去重**：同一 `path:line` 只保留分数最高的那一条（同一行上的多个声明对跳转
 *   没有区别）；
 * - **截断**：最多 `limit` 条；`limit <= 0` 返回空数组。
 *
 * **不丢弃 0 分候选**：长句查询（例如「读配置的那个函数」）在本地可能一个名字都
 * 匹配不上，但模型仍需要一份候选池来挑。0 分候选排在最后，由上层决定是否使用
 * （短查询的 QuickPick 会先用 `scoreCandidate` 过滤掉它们）。
 *
 * **`pinned` 不参与分数比较**：光标下那个符号的定义是语言服务按语义解析出来的
 * 事实，不是「像不像」的猜测。中文查询（「这个函数在哪定义」）与任何符号名都打
 * 0 分，但它恰恰是这个场景里唯一的正确答案——让 0 分的权威定义排在末位、再被
 * `minScore` 过滤掉，就是「点了跳到定义却提示没有找到匹配的定义」的成因之一。
 */
export function rankCandidates(
  candidates: readonly FuzzyCandidate[],
  query: string,
  limit: number,
): FuzzyCandidate[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const cap = Math.min(Math.floor(limit), MAX_CANDIDATES);
  const scored: ScoredCandidate[] = candidates.map((candidate, index) => ({
    candidate,
    score: scoreCandidate(candidate, query),
    index,
  }));
  scored.sort((a, b) => {
    const aPinned = a.candidate.pinned === true ? 1 : 0;
    const bPinned = b.candidate.pinned === true ? 1 : 0;
    if (aPinned !== bPinned) return bPinned - aPinned;
    if (a.score !== b.score) return b.score - a.score;
    const byName = compareText(a.candidate.name, b.candidate.name);
    if (byName !== 0) return byName;
    const byDirectory = (b.candidate.sharedDirectoryDepth ?? 0) - (a.candidate.sharedDirectoryDepth ?? 0);
    if (byDirectory !== 0) return byDirectory;
    const byPath = compareText(a.candidate.path, b.candidate.path);
    if (byPath !== 0) return byPath;
    if (a.candidate.line !== b.candidate.line) return a.candidate.line - b.candidate.line;
    return a.index - b.index;
  });

  const seen = new Set<string>();
  const out: FuzzyCandidate[] = [];
  for (const { candidate } of scored) {
    const key = `${candidate.targetUri ?? candidate.workspacePath ?? candidate.path}:${candidate.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
    if (out.length >= cap) break;
  }
  return out;
}

/** 剥掉模型偶尔加的 ```json 围栏（只剥第一层）。 */
function stripFence(raw: string): string {
  return raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 解析模型返回的挑选结果。
 *
 * 接受两种形态（都来自同一条 prompt 契约）：
 * - `{"picks":["id1","id2"]}`；
 * - 顶层直接是数组 `["id1"]`（模型偶尔省掉外层对象）。
 *
 * **只接受 `allowed` 里真实存在的 id**：编造、越界、大小写不符、重复的 id 一律
 * 丢弃；非字符串元素忽略；最多保留 `MAX_PICKS` 条。任何解析失败（不是 JSON、
 * 顶层既不是对象也没有 picks、picks 不是数组）都返回 `[]`，**不抛错**——调用方
 * 据此降级到本地 QuickPick，而不是让整条命令失败。
 */
export function parsePicks(raw: string, allowed: readonly string[]): string[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripFence(raw).trim());
  } catch {
    return [];
  }

  let list: unknown[] | undefined;
  if (Array.isArray(parsed)) {
    list = parsed;
  } else if (isRecord(parsed) && Array.isArray(parsed['picks'])) {
    list = parsed['picks'];
  }
  if (list === undefined) return [];

  const allowedSet = new Set(allowed);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!allowedSet.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_PICKS) break;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 文件内定义扫描（纯文本，给 vscode 层读文件后调用）                  */
/* ------------------------------------------------------------------ */

/** 扫描到的一条定义（还不含 id / path，由调用方补）。 */
export interface ScannedDefinition {
  name: string;
  kind: string;
  /** 1-based 行号。 */
  line: number;
  /** 1-based 列号。 */
  column: number;
  /** 该行去空白后的原文（截到 200 字符）。 */
  signature: string;
}

/** 签名在候选里保存的字符上限；prompt 层还会再截一次（120）。 */
const SCAN_SIGNATURE_CHARS = 200;

/** 扩展名 → 语言族。`.h` 归 C/C++（项目的主要场景）。 */
type ScanFamily = 'cpp' | 'ts' | 'py' | 'go';

const EXTENSION_FAMILY: Readonly<Record<string, ScanFamily>> = Object.freeze({
  cpp: 'cpp', h: 'cpp', hpp: 'cpp', c: 'cpp', hh: 'cpp', cc: 'cpp', cxx: 'cpp',
  ts: 'ts', tsx: 'ts', js: 'ts', jsx: 'ts',
  py: 'py',
  go: 'go',
});

/** 取路径的扩展名（小写，不含点）；没有返回空串。 */
function extensionOf(path: string): string {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const base = path.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * 路径是否是候选源文件：扩展名在 `CANDIDATE_EXTENSIONS` 里，且路径中不含
 * `EXCLUDED_SEGMENTS` 任一段。
 *
 * 这是一道**二次兜底**：文件来源本身由 `workspace.findFiles` 的 include/exclude
 * 控制，但工作区符号 provider 可能返回工作区外、旧索引或 `node_modules` 里的
 * 路径，这里统一挡掉，保证两条来源口径一致。
 */
export function isCandidatePath(relativePath: string): boolean {
  const normalized = relativePath.split('\\').join('/');
  const segments = normalized.split('/').filter((segment) => segment !== '');
  if (segments.some((segment) => EXCLUDED_SEGMENTS.includes(segment))) return false;
  return CANDIDATE_EXTENSIONS.includes(extensionOf(normalized));
}

interface DefinitionPattern {
  kind: string;
  regex: RegExp;
}

/**
 * C/C++ 定义行。刻意**不追求完整语法**：这是一个粗筛，漏掉的定义还有工作区符号
 * provider 兜底，误报则会污染候选池，所以宁可漏、不可滥。
 *
 * - 排除 `return / if / for / while / switch / catch / delete / new / sizeof / throw`
 *   这类语句关键字开头，避免把函数调用误认成定义；
 * - 行尾允许 `{`、`;` 或没有（例如 K&R 风格），但不允许其他语句结尾。
 */
const CPP_FUNCTION_PATTERNS: readonly DefinitionPattern[] = Object.freeze([
  {
    kind: 'macro',
    regex: /^\s*#\s*define\s+([A-Za-z_]\w*)/d,
  },
  {
    kind: 'class',
    // 导出宏可以叠加，final 只能出现在类名后。
    regex: /^\s*(?:template\s*<[^>\n]*>\s*)?(?:class|struct)\s+(?:\[\[[^\]]*\]\]\s*)?(?:[A-Z_][A-Z0-9_]*\s+)*(?!final\b)([A-Za-z_]\w*)/d,
  },
  {
    kind: 'enum',
    regex: /^\s*(?:template\s*<[^>\n]*>\s*)?enum(?:\s+class)?\s+([A-Za-z_]\w*)/d,
  },
  {
    kind: 'namespace',
    regex: /^\s*(?:inline\s+)?namespace\s+([A-Za-z_]\w*)/d,
  },
  {
    kind: 'function',
    regex: /^\s*(?!return\b|if\b|for\b|while\b|switch\b|catch\b|delete\b|new\b|sizeof\b|throw\b|case\b|else\b)(?:template\s*<[^>\n]*>\s*)?(?:(?:static|inline|virtual|explicit|constexpr|consteval|extern|friend|const|volatile|unsigned|signed)\s+)*[A-Za-z_][\w:<>,\s*&~]*?[\s*&]([A-Za-z_~]\w*(?:::\w+)*)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept(?:\s*\([^)]*\))?\s*)?(?:override\s*)?(?:final\s*)?(?:;|\{)?\s*$/d,
  },
  {
    // 限定名构造函数 / 析构函数（`Foo::Foo(...)` / `Foo::~Foo()`）。
    kind: 'method',
    regex: /^\s*(?:template\s*<[^>\n]*>\s*)?([A-Za-z_]\w*::~?[A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?::\s*[^{]+)?\{?\s*$/d,
  },
]);

const TS_PATTERNS: readonly DefinitionPattern[] = Object.freeze([
  { kind: 'function', regex: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/d },
  { kind: 'function', regex: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>)/d },
  { kind: 'class', regex: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/d },
  { kind: 'interface', regex: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/d },
  { kind: 'enum', regex: /^\s*(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/d },
]);

const PY_PATTERNS: readonly DefinitionPattern[] = Object.freeze([
  { kind: 'function', regex: /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/d },
  { kind: 'class', regex: /^\s*class\s+([A-Za-z_]\w*)/d },
]);

const GO_PATTERNS: readonly DefinitionPattern[] = Object.freeze([
  { kind: 'function', regex: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/d },
  { kind: 'method', regex: /^\s*func\s+\([^)]*\)\s*([A-Za-z_]\w*)/d },
  { kind: 'struct', regex: /^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)/d },
]);

function patternsFor(extension: string): readonly DefinitionPattern[] {
  switch (EXTENSION_FAMILY[extension]) {
    case 'ts':
      return TS_PATTERNS;
    case 'py':
      return PY_PATTERNS;
    case 'go':
      return GO_PATTERNS;
    case 'cpp':
      return CPP_FUNCTION_PATTERNS;
    default:
      return [];
  }
}

/**
 * 跨行签名最多向后读几行。
 *
 * C/C++ 的声明常把参数表折行，而正则是**逐行**跑的：
 *
 * ```cpp
 * void RSMainThread::CheckAndUpdateTransactionIndex(std::shared_ptr<TransactionDataMap>& transactionDataEffective,
 *     std::string& transactionFlags)
 * ```
 *
 * 第一行末尾是逗号而不是 `)`，函数正则要求 `\([^;{}]*\)`，单行永远匹配不上；第二行
 * 又以 `,`/`)` 开头，也不是定义。实测 `rs_main_thread.cpp` / `rs_render_node.cpp`
 * 里大量定义都是这种「一行装不下」的签名，全都被漏掉。4 行足以覆盖 clang-format
 * 默认换行后的绝大多数形态，再多就属于病态代码，扫它的收益不如误报代价。
 */
const MAX_SIGNATURE_LOOKAHEAD = 4;

/**
 * 在第一行匹配失败时，把后续行拼成一行再试一次函数/方法正则。
 *
 * 约束：**名字必须落在第一行**。否则说明这条定义真正的首行是后面某一行，那一轮
 * 会用它自己的单行规则接住；这里再报一次只会得到重复候选和一个错位的行号。
 */
function scanFunctionAcrossLines(
  lines: readonly string[],
  index: number,
  regex: RegExp,
): RegExpExecArray | null {
  const first = lines[index] ?? '';
  const pieces: string[] = [first];
  for (let step = 1; step <= MAX_SIGNATURE_LOOKAHEAD; step += 1) {
    const raw = lines[index + step];
    if (raw === undefined) return null;
    const next = raw.trim();
    // 空行、注释、预处理指令都是「这条声明已经结束了」的信号，不再往下拼。
    if (next === '' || next.startsWith('//') || next.startsWith('/*') || next.startsWith('*') || next.startsWith('#')) return null;
    pieces.push(next);
    const match = regex.exec(pieces.join(' '));
    const name = match?.[1];
    if (name !== undefined && name !== '') {
      const end = match?.indices?.[1]?.[1];
      return end !== undefined && end <= first.length ? match : null;
    }
    // 已经出现语句/块结束符，说明这行不是折行的参数表。
    if (/[;{}]\s*$/.test(next)) return null;
  }
  return null;
}

/**
 * 从一份源码里扫描定义行。
 *
 * 输入是纯文本，不读文件、不碰 vscode；vscode 层负责读文件并补 `path` / `fsPath`。
 * 每个文件最多返回 `maxResults` 条，按行号顺序。语言按扩展名选择（C/C++、TS/JS、
 * Python、Go），不认识的扩展名返回空数组。
 */
export function scanDefinitions(
  source: string,
  relativePath: string,
  maxResults: number = MAX_DEFINITIONS_PER_FILE,
): ScannedDefinition[] {
  if (!Number.isFinite(maxResults) || maxResults <= 0) return [];
  const patterns = patternsFor(extensionOf(relativePath));
  if (patterns.length === 0) return [];

  const out: ScannedDefinition[] = [];
  const lines = source.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    for (const { kind, regex } of patterns) {
      const match = regex.exec(line) ?? (
        (kind === 'function' || kind === 'method') ? scanFunctionAcrossLines(lines, index, regex) : null
      );
      const name = match?.[1];
      const start = match?.indices?.[1]?.[0];
      if (name === undefined || start === undefined) continue;
      const column = start + 1;
      out.push({
        name,
        kind,
        line: index + 1,
        column,
        signature: trimmed.slice(0, SCAN_SIGNATURE_CHARS),
      });
      if (out.length >= maxResults) return out;
      // 一行只认第一条命中：`#define`、`class`、函数定义不会同时成立，
      // 而限定名构造函数同时命中 function/method 时取前面的 function 就够。
      break;
    }
  }
  return out;
}
