/**
 * 按名字全仓搜的纯逻辑：ripgrep 命令行、JSON 事件解析、命中行 → 候选。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么需要它
 * ─────────────────────────────────────────────────────────────────────────
 * 「按名字找定义」原来的三个来源都有硬缺口，在真实大仓库（47 万文件）上会把
 * 用户送到错误的位置：
 * 1. **tags 索引不全**：实测 `ConsumeFrozenSurfaceBuffers` 在 6.1G 的 tags 里
 *    0 条命中，而源码里定义得好好的（`rs_main_thread.cpp:270`）。索引没登记的
 *    符号，按名字查永远找不到；
 * 2. **符号 provider 依赖语言服务就绪**：clangd 索引期间返回空；
 * 3. **文件扫描只扫前 400 个文件**（`MAX_SCANNED_FILES`）：47 万里挑 400，
 *    命中目标纯靠运气。
 *
 * 三个来源都空时只剩模糊名字匹配，于是给出「像但不对」的位置。ripgrep 直接扫
 * 源码文本，索引缺符号也不影响，全工作区约 1 秒。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么自己起 ripgrep
 * ─────────────────────────────────────────────────────────────────────────
 * `@types/vscode@1.96` 没有 `findTextInFiles` 的声明；即便升级类型，运行时它也被
 * 提案门槛挡着（`extensionHostProcess.js` 里它的实现第一行就是 `M(P,"findTextInFiles")`）。
 * 所以只能自己起子进程。VS Code 自带 ripgrep，不需要用户另外安装。
 *
 * 本文件属于 `src/core/**`：不 import vscode、不起子进程，只做纯判断，因此可以被
 * `node --test` 直接覆盖。真正的 spawn、取消、超时在 `src/vscode/live-search.ts`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三条口径
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **先定义、后调用**：同一批命中里，识别为定义的行排在使用点（调用/引用）之前；
 *    两类都用 `scoreCandidate` 的确定性打分，不引入随机或时间因素。
 * 2. **数量硬上限**：单文件最多 `LIVE_PER_FILE_MATCHES` 条、整个搜索最多
 *    `LIVE_MAX_MATCHES` 条、展示最多 `LIVE_MAX_RESULTS` 条。大仓库里搜一个
 *    常见的短名字会命中几万行，没有上限会把结果集和内存一起拖垮。
 * 3. **排除只写通用目录名**：`third_party`、`prebuilts`、`build` 这类是所有仓库都有的
 *    构建/三方产物目录，不是某个产品的专名。隐藏目录（`.git`、各类私有索引目录）
 *    交给 ripgrep 默认行为跳过，不在这里点名。
 */

import { CANDIDATE_EXTENSIONS, identifierTokens, scanDefinitions, scoreCandidate } from './fuzzy.ts';
import type { FuzzyCandidate } from './fuzzy.ts';

/** 查询的字符上限：超长只取前若干字符，防止把正则和命令行拖垮。 */
export const LIVE_QUERY_MAX_CHARS = 120;

/** 展示的候选上限。 */
export const LIVE_MAX_RESULTS = 40;

/** 整个搜索累计命中的上限，到了就提前停掉子进程。 */
export const LIVE_MAX_MATCHES = 400;

/** 单个文件最多返回几条命中（一个文件里同一个名字被调用上百次很常见）。 */
export const LIVE_PER_FILE_MATCHES = 6;

/** 单文件读取上限：超过就跳过，避免把巨型生成文件读进来。 */
export const LIVE_MAX_BYTES_PER_FILE = 1024 * 1024;

/** 第一阶段（当前文件所在目录）的时间预算。 */
export const LIVE_PHASE1_BUDGET_MS = 800;

/** 第二阶段（整个工作区）的时间预算。 */
export const LIVE_PHASE2_BUDGET_MS = 12_000;

/**
 * 第一阶段（邻近目录）已经凑够这么多条时，不再扫整个工作区。
 *
 * 这个数刻意比 `LIVE_MAX_RESULTS` 小得多：用户输入一个完整函数名时，同模块里
 * 十来条命中通常就是他想看的全部；继续扫 121G 的仓库只会让列表晚一秒出现。
 */
export const LIVE_ENOUGH_TOTAL = 12;

/** 短于这个长度只搜当前文件所在目录，不做全工作区搜索（单字母全仓搜索没有意义且很慢）。 */
export const LIVE_MIN_WORKSPACE_CHARS = 3;

/**
 * 排除的目录名。全部是通用的构建/三方/产物目录，不含任何产品专名。
 * `worktrees` 是 `git worktree` 常见的落地目录名，里面的源码是别的分支的副本，
 * 命中会与本工作区重复，所以一并排除。
 */
export const LIVE_EXCLUDED_DIR_NAMES: readonly string[] = Object.freeze([
  'third_party', 'thirdparty', 'prebuilts', 'node_modules', 'vendor',
  'out', 'build', 'dist', 'release', 'target', 'worktrees',
]);

/**
 * 把用户输入变成一个「按名字前缀命中」的正则。
 *
 * - **短输入**（单个标识符）：转义正则元字符，左边加 `\b`，右边补 `[A-Za-z0-9_]*`，
 *   让 `SetContainer` 命中 `SetContainerWindow`——输入前缀时就该看到完整名字；
 * - **长输入**（含空白或中文）：整句不可能和任何符号名逐字匹配，改为抽出句中的
 *   标识符 token 做「或」匹配（`\b(foo|bar)[A-Za-z0-9_]*`），与悬停/跳转对长句
 *   的既有口径一致；一个标识符都抽不出来时返回空串（纯中文句子），调用方跳过搜索。
 *
 * 转义是必须的：用户输入 `foo(` 不能让 ripgrep 报「未闭合分组」。
 */
export function liveSearchPattern(query: string): string {
  const trimmed = Array.from(query.trim()).slice(0, LIVE_QUERY_MAX_CHARS).join('');
  if (trimmed === '') return '';
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const looksShort = /^[\x21-\x7e]+$/.test(trimmed);
  if (looksShort) {
    const leading = /^[A-Za-z0-9_]/.test(trimmed) ? '\\b' : '';
    const trailing = /[A-Za-z0-9_]$/.test(trimmed) ? '[A-Za-z0-9_]*' : '';
    return `${leading}${escape(trimmed)}${trailing}`;
  }
  const tokens = identifierTokens(trimmed).slice(0, 4).map(escape);
  if (tokens.length === 0) return '';
  return `\\b(?:${tokens.join('|')})[A-Za-z0-9_]*`;
}

/**
 * 构造 ripgrep 参数。`target` 是相对 `cwd` 的搜索目标（`.` 表示整个工作区）。
 *
 * `--json`：结构化输出，避免解析带 ANSI 颜色或 `文件:行:列:` 的分隔歧义；
 * `--no-messages`：文件权限错误之类不写 stderr，避免噪音；
 * `--no-config`：不读用户/仓库里的 ripgreprc，保证行为可复现；
 * `--max-count`：单文件条数上限。
 */
export function buildLiveSearchArgs(query: string, target: string = '.'): string[] {
  const pattern = liveSearchPattern(query);
  return [
    '--json',
    '--no-messages',
    '--no-config',
    '--max-count', String(LIVE_PER_FILE_MATCHES),
    '--max-filesize', String(LIVE_MAX_BYTES_PER_FILE),
    ...LIVE_EXCLUDED_DIR_NAMES.flatMap((name) => ['--glob', `!**/${name}/**`]),
    '--glob', `*.{${CANDIDATE_EXTENSIONS.join(',')}}`,
    '--regexp', pattern,
    '--', target,
  ];
}

/** ripgrep `--json` 里的一条命中。 */
export interface RipgrepHit {
  /** 相对搜索根（cwd）的 POSIX 路径。 */
  path: string;
  /** 1-based 行号。 */
  line: number;
  /** 命中行原文（去掉行尾换行）。 */
  text: string;
  /** 实际命中的文本（可能是完整标识符，比用户输入更长）。 */
  matchText: string;
}

interface RipgrepEvent {
  type?: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
    submatches?: { match?: { text?: string }; start?: number }[];
  };
}

/**
 * 解析一行 ripgrep JSON 输出。只认 `type === "match"` 的事件；`begin` / `end` /
 * `summary` / 空行 / 非 JSON 一律返回 null——调用方按行喂进来即可，不必预先分流。
 *
 * 路径统一成 POSIX 分隔符，去掉前导 `./`：Windows 上 ripgrep 输出反斜杠，
 * 与 `isCandidatePath` / `relativePathOf` 的口径必须一致。
 */
export function parseRipgrepEvent(raw: string): RipgrepHit | null {
  const text = raw.trim();
  if (text === '' || !text.startsWith('{')) return null;
  let event: RipgrepEvent;
  try {
    event = JSON.parse(text) as RipgrepEvent;
  } catch {
    return null;
  }
  if (event.type !== 'match') return null;
  const data = event.data;
  const path = data?.path?.text;
  const lineNumber = data?.line_number;
  const lineText = data?.lines?.text;
  if (typeof path !== 'string' || path === '' || typeof lineNumber !== 'number' || typeof lineText !== 'string') {
    return null;
  }
  const matchText = data?.submatches?.[0]?.match?.text ?? '';
  return {
    path: path.replace(/\\/g, '/').replace(/^\.\//, ''),
    line: lineNumber,
    text: lineText.replace(/\r?\n$/, ''),
    matchText,
  };
}

/** 标识符字符（C/C++ 的 `::` 限定名也当同一个名字处理）。 */
function isIdentifierChar(char: string): boolean {
  return /[A-Za-z0-9_]/.test(char);
}

/**
 * 取命中位置所在的**完整标识符**：左边吃掉 `::` 限定的类名，右边吃掉后缀。
 *
 * `SetContainer` 命中 `RSSurfaceNode::SetContainerWindow(`，返回
 * `RSSurfaceNode::SetContainerWindow`；排序和展示都用这个更完整的名字。
 */
export function identifierAt(text: string, needle: string): string | null {
  if (needle === '') return null;
  const at = text.indexOf(needle);
  if (at < 0) return null;
  let start = at;
  let end = at + needle.length;
  while (start > 0 && isIdentifierChar(text[start - 1] ?? '')) start -= 1;
  while (end < text.length && isIdentifierChar(text[end] ?? '')) end += 1;
  // 左边继续吃 `::`（可能多段：`A::B::C`）。
  for (;;) {
    if (start >= 2 && text[start - 1] === ':' && text[start - 2] === ':') {
      const before = start - 2;
      if (before > 0 && isIdentifierChar(text[before - 1] ?? '')) {
        start = before - 1;
        while (start > 0 && isIdentifierChar(text[start - 1] ?? '')) start -= 1;
        continue;
      }
    }
    break;
  }
  const name = text.slice(start, end).replace(/^:+|:+$/g, '');
  return name === '' ? null : name;
}

/** 语句关键字开头、却以 `(` 结尾的行几乎一定是跨行调用，不是定义。 */
const STATEMENT_KEYWORD = /^\s*(?:return|if|for|while|switch|catch|delete|new|sizeof|throw|case|else|co_await|co_return)\b/;

/**
 * 跨行签名的定义行：一行以 `(` 结尾，且名字前面还有返回类型之类的词。
 * 单行定义由 `scanDefinitions` 识别；这里只补「参数换行」这一类它漏掉的。
 *
 * `void SurfaceNodeCommandHelper::SetContainerWindow(` → 定义；
 * `node->SetContainerWindow(` / `SetContainerWindowTransparent();` → 不是。
 */
function looksLikeMultilineSignature(text: string, name: string): boolean {
  if (!text.trimEnd().endsWith('(')) return false;
  if (STATEMENT_KEYWORD.test(text)) return false;
  const at = text.lastIndexOf(name);
  if (at <= 0) return false;
  const before = text.slice(0, at);
  if (before.includes('->') || before.includes('.')) return false;
  // 名字前面必须有至少一个词（返回类型或限定符）并紧跟空白，否则只是一行裸调用。
  // 允许单字返回类型（`void SurfaceNodeCommandHelper::Foo(`）。
  return /[A-Za-z_~][\w:<>,*&]*\s+$/.test(before);
}

/** 命中行是定义还是使用点。`kind` 为 `'usage'` 表示调用/引用。 */
export interface ClassifiedHit {
  name: string;
  kind: string;
  usage: boolean;
}

/**
 * 函数体开在同一行的定义：`void ReadConfig() {}`、`int Foo::Bar() const { ... }`。
 *
 * `scanDefinitions` 的函数正则结尾只接受 `;` 或 `{`，遇到 `{}`、`{ ... }` 这类
 * 体与签名同行的写法就漏掉；`looksLikeMultilineSignature` 又只认以 `(` 结尾的行。
 * 两处都不接，于是单行定义会被判成调用点，排到调用之后——用户搜一个函数名时，
 * 这正好把最想看的那条压下去了。
 *
 * 判据：名字前面是返回类型/限定符（不是 `->`、`.` 这类成员访问），形参表闭合后
 * 只剩 `const` / `noexcept` / `override` / `final` 之类的限定词，紧接着就是 `{`。
 */
function looksLikeInlineDefinition(text: string, name: string): boolean {
  if (STATEMENT_KEYWORD.test(text)) return false;
  const at = text.lastIndexOf(name);
  if (at <= 0) return false;
  const before = text.slice(0, at);
  if (before.includes('->') || before.includes('.')) return false;
  if (!/[A-Za-z_~][\w:<>,*&~]*\s+$/.test(before)) return false;

  const after = text.slice(at + name.length);
  if (!after.startsWith('(')) return false;
  // 按括号深度找到形参表的收尾。默认参数里的 `)`（`f(std::function<void()> cb)`）
  // 不影响配对结果，因为没有未配对的 `(`。
  let depth = 0;
  let end = -1;
  for (let index = 0; index < after.length; index += 1) {
    const char = after[index];
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  if (end < 0) return false;
  return /^\s*(?:const\b|noexcept(?:\s*\([^)]*\))?|override\b|final\b|\s)*\{/.test(after.slice(end + 1));
}

/**
 * 判断一条命中是定义还是使用点。
 *
 * 1. 先交给 `scanDefinitions`（与跳转候选、悬停共用同一套定义正则）；
 * 2. 再补「参数换行的签名」与「函数体同行的单行定义」；
 * 3. 都不成立就是使用点。
 */
export function classifyHit(hit: RipgrepHit): ClassifiedHit | null {
  const name = identifierAt(hit.text, hit.matchText);
  if (name === null) return null;
  const last = name.split('::').pop() ?? name;

  for (const definition of scanDefinitions(hit.text, hit.path, 4)) {
    const defined = definition.name.split('::').pop() ?? definition.name;
    if (defined === last) return { name: definition.name, kind: definition.kind, usage: false };
  }
  if (looksLikeMultilineSignature(hit.text, name) || looksLikeInlineDefinition(hit.text, name)) {
    return { name, kind: 'function', usage: false };
  }
  return { name, kind: 'usage', usage: true };
}

/**
 * 累积命中、去重、排序。
 *
 * 去重键是 `path:line:name`：同一行可能既有定义又有使用（`void Foo::Bar() { Bar(1); }`），
 * 它们是两个不同的跳转目标。同一个 (path, line, name) 重复出现时**保留定义那条**。
 */
export class LiveHitCollector {
  private readonly byKey = new Map<string, FuzzyCandidate>();

  /** 加一条命中；返回是否新增（用于调用方判断是否达到 `LIVE_MAX_MATCHES`）。 */
  add(hit: RipgrepHit, options: { rootPath?: string; currentPath?: string } = {}): boolean {
    if (this.byKey.size >= LIVE_MAX_MATCHES) return false;
    const classified = classifyHit(hit);
    if (classified === null) return false;
    const key = `${hit.path}:${hit.line}:${classified.name}`;
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      if (existing.usage === true && !classified.usage) {
        existing.usage = false;
        existing.kind = classified.kind;
      }
      return false;
    }
    const absolute = options.rootPath === undefined
      ? hit.path
      : `${options.rootPath.replace(/[/\\]+$/, '')}/${hit.path}`;
    this.byKey.set(key, {
      id: key,
      name: classified.name,
      kind: classified.kind,
      path: hit.path,
      line: hit.line,
      column: Math.max(1, hit.text.indexOf(hit.matchText) + 1),
      signature: hit.text.trim().slice(0, 200),
      sameFile: options.currentPath !== undefined && options.currentPath === hit.path,
      fsPath: absolute,
      usage: classified.usage,
    });
    return true;
  }

  get size(): number {
    return this.byKey.size;
  }

  /** 当前全部命中按「先定义后使用、分数降序」排好，截到 `limit`。 */
  rank(query: string, limit: number = LIVE_MAX_RESULTS): FuzzyCandidate[] {
    return rankLiveCandidates([...this.byKey.values()], query, limit);
  }
}

/**
 * 排序：定义在使用点之前，然后按 `scoreCandidate` 的分数降序。
 *
 * 与 `rankCandidates` 的区别只有「定义优先」这一条——这是用户搜一个函数名时的
 * 真实意图：先看到定义，再看到谁在调用。其余比较项（名字 / 路径 / 行号 / 输入顺序）
 * 全部确定性，保证同一批结果每次顺序一致。
 */
export function rankLiveCandidates(
  candidates: readonly FuzzyCandidate[],
  query: string,
  limit: number = LIVE_MAX_RESULTS,
): FuzzyCandidate[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const cap = Math.min(Math.floor(limit), LIVE_MAX_RESULTS);
  const scored = candidates.map((candidate, index) => ({
    candidate,
    score: scoreCandidate(candidate, query) - (candidate.usage === true ? 0.5 : 0),
    index,
  }));
  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    const byName = a.candidate.name < b.candidate.name ? -1 : a.candidate.name > b.candidate.name ? 1 : 0;
    if (byName !== 0) return byName;
    const byPath = a.candidate.path < b.candidate.path ? -1 : a.candidate.path > b.candidate.path ? 1 : 0;
    if (byPath !== 0) return byPath;
    if (a.candidate.line !== b.candidate.line) return a.candidate.line - b.candidate.line;
    return a.index - b.index;
  });
  return scored.slice(0, cap).map((entry) => entry.candidate);
}
