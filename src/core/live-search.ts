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

import { createHash } from 'node:crypto';
import { CANDIDATE_EXTENSIONS, identifierTokens, scanDefinitions, scoreCandidate } from './fuzzy.ts';
import type { FuzzyCandidate } from './fuzzy.ts';
import { exactProposalName } from './proposal-query.ts';

/** 查询的字符上限：超长只取前若干字符，防止把正则和命令行拖垮。 */
export const LIVE_QUERY_MAX_CHARS = 120;

/** 展示的候选上限。 */
export const LIVE_MAX_RESULTS = 40;
/** Preserve the whole bounded collector for workspace queries; locked detail remains compact. */
export const LIVE_MAX_WORKSPACE_RESULTS = 400;
export const LIVE_CONTEXT_BEFORE = 2;
export const LIVE_CONTEXT_AFTER = 8;
const MAX_SIGNATURE_CHARS = 4096;

/** 整个搜索累计命中的上限，到了就提前停掉子进程。 */
export const LIVE_MAX_MATCHES = 400;

/** 单个文件最多返回几条命中（一个文件里同一个名字被调用上百次很常见）。 */
export const LIVE_PER_FILE_MATCHES = 6;

/** 单文件读取上限：超过就跳过，避免把巨型生成文件读进来。 */
export const LIVE_MAX_BYTES_PER_FILE = 1024 * 1024;

export const LIVE_WORKSPACE_BUDGET_MS = 12_000;

/**
 * 排除的目录名。全部是通用的构建/三方/产物目录，不含任何产品专名。
 * `worktrees` 是 `git worktree` 常见的落地目录名，里面的源码是别的分支的副本，
 * 命中会与本工作区重复，所以一并排除。
 */
export const LIVE_EXCLUDED_DIR_NAMES: readonly string[] = Object.freeze([
  'node_modules',
  'out', 'build', 'dist', 'release', 'target', 'worktrees',
]);

/**
 * 把用户输入变成一个「按名字前缀命中」的正则。
 *
 * - **短输入**（单个标识符）：转义正则元字符，左边加 `\b`，右边补 `[A-Za-z0-9_]*`，
 *   让 `SetContainer` 命中 `SetContainerWindow`——输入前缀时就该看到完整名字；
 * - **长输入**（含空白或中文）：整句不可能和任何符号名逐字匹配，改为抽出句中的
 *   标识符 token 做「或」匹配（`\b(foo|bar)[A-Za-z0-9_]*`），与悬停/跳转对长句
 *   的既有口径一致；一个标识符都抽不出来时按字面源码文本搜索，不把文本命中伪装成函数定义。
 *
 * 转义是必须的：用户输入 `foo(` 不能让 ripgrep 报「未闭合分组」。
 */
export function liveSearchPattern(query: string): string {
  const trimmed = Array.from(query.trim()).slice(0, LIVE_QUERY_MAX_CHARS).join('');
  if (trimmed === '') return '';
  const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const exact = exactProposalName(query);
  if (exact !== undefined && exact.length <= LIVE_QUERY_MAX_CHARS) {
    const left = exact.startsWith('~') ? '' : '\\b';
    return left + escape(exact) + '\\b';
  }
  // Pasting a call still searches the symbol, not the exact argument list.
  const call = /^((?:[A-Za-z_]\w*::)*~?[A-Za-z_]\w*)\s*\([^()]*\)\s*;?$/.exec(trimmed);
  if (call?.[1]) return liveSearchPattern(call[1]);
  const looksShort = /^[\x21-\x7e]+$/.test(trimmed);
  if (looksShort) {
    const leading = /^[A-Za-z0-9_]/.test(trimmed) ? '\\b' : '';
    const trailing = /[A-Za-z0-9_]$/.test(trimmed) ? '[A-Za-z0-9_]*' : '';
    const symbolName = /^~?[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/u.test(trimmed);
    const literal = escape(trimmed);
    return `${leading}${symbolName ? `(?i:${literal})` : literal}${trailing}`;
  }
  const tokens = identifierTokens(trimmed).slice(0, 4).map(escape);
  if (tokens.length === 0) return escape(trimmed);
  return `\\b(?:${tokens.join('|')})[A-Za-z0-9_]*`;
}

/** Supplemental search over whole identifier tokens: case-insensitive ordered
 * characters (prefix, infix and camel/underscore abbreviations). Bounded gaps
 * and length keep broad workspace queries under the normal ripgrep budgets. */
export function fuzzyLiveSearchPattern(query: string): string | undefined {
  const needle = query.trim();
  if (exactProposalName(query) !== undefined || !/^[A-Za-z_][A-Za-z0-9_]{2,23}$/u.test(needle)) return;
  return '\\b(?i:(?:[A-Za-z_]\\w{0,40}?)?' + needle.split('').join('\\w{0,24}?') + '\\w*)\\b';
}

const LIVE_MAX_COMPONENT_GAP = 96;

// Search two remembered chunks (e.g. RS + Node) ahead of a loose character subsequence.
function rememberedNeedle(query: string): string | undefined {
  const term = query.trim();
  if (exactProposalName(query) !== undefined || !/^[A-Za-z_][A-Za-z0-9_]{3,47}$/u.test(term)) return;
  const compact = term.replace(/_/gu, '').toLowerCase();
  return compact.length >= 4 ? compact : undefined;
}

export function componentLiveSearchPattern(query: string): string | undefined {
  const needle = rememberedNeedle(query);
  if (!needle) return;
  const parts: string[] = [];
  const spelling = (piece: string) => piece.split('').join('_{0,4}');
  for (let i = 2; i <= needle.length - 2; i++) {
    parts.push(spelling(needle.slice(0,i)) + '[A-Za-z0-9_]{0,' + LIVE_MAX_COMPONENT_GAP + '}' + spelling(needle.slice(i)));
  }
  return '\\b(?i:_{0,4}(?:' + parts.join('|') + ')_{0,4})\\b';
}

/** Select type declarations before a broad scan so popular names are not drowned
 * out by references. The final identifier in each match is the candidate name. */
export function focusedLiveSearchPattern(query: string): string | undefined {
  const term = query.trim();
  if (exactProposalName(query) !== undefined || term.length > LIVE_QUERY_MAX_CHARS ||
      !/^[A-Za-z_]\w*$/u.test(term)) return;
  const direct = '\\b(?i:' + term + (term.length < 4 ? '\\w*' : '') + ')\\b';
  const components = componentLiveSearchPattern(query);
  const name = components ? '(?:' + direct + '|' + components + ')' : direct;
  // Uppercase decorations such as RSC_EXPORT are lexically distinct from the
  // final type name. The normal classifier still validates syntax and body.
  return '^[\\t ]*(?:(?:export|public|private|internal)[\\t ]+)*(?:class|struct|enum(?:[\\t ]+class)?|union|interface|trait)[\\t ]+' +
    '(?:[A-Z_][A-Z0-9_]*[\\t ]+){0,4}' + name;
}

function rememberedScore(needle: string, name: string): number {
  const text = name.toLowerCase().replace(/_/gu, '');
  const gap = text.length - needle.length;
  if (gap < 0 || gap > LIVE_MAX_COMPONENT_GAP) return 0;
  for (let i = 2; i <= needle.length - 2; i++) {
    if (text.startsWith(needle.slice(0,i)) && text.endsWith(needle.slice(i))) {
      return 0.762 - gap * (0.016 / LIVE_MAX_COMPONENT_GAP);
    }
  }
  return 0;
}

// Keep one-edit search bounded and anchored to full identifier tokens. Short
// queries are often initials; allowing a wildcard there produces too much noise.
function typoNeedle(query: string): string | undefined {
  const term = query.trim();
  return exactProposalName(query) === undefined && /^[A-Za-z_][A-Za-z0-9_]{3,47}$/u.test(term)
    ? term.toLowerCase() : undefined;
}

export function typoLiveSearchPattern(query: string): string | undefined {
  const needle = typoNeedle(query);
  if (!needle) return;
  const options = new Set<string>();
  const atom = '[A-Za-z0-9_]';
  for (let i = 0; i <= needle.length; i++) {
    const left = needle.slice(0,i), right = needle.slice(i);
    options.add(left + atom + right); // source has one extra character
    if (i < needle.length) {
      options.add(left + right.slice(1)); // query has one extra character
      options.add(left + atom + right.slice(1)); // substitution
    }
  }
  return '\\b(?i:' + [...options].join('|') + ')\\b';
}

function isOneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length-b.length) > 1) return false;
  const [shorter, longer] = a.length <= b.length ? [a,b] : [b,a];
  let first = 0;
  while (first < shorter.length && shorter[first] === longer[first]) first++;
  return shorter.length === longer.length
    ? shorter.slice(first+1) === longer.slice(first+1)
    : shorter.slice(first) === longer.slice(first+1);
}

/**
 * 构造 ripgrep 参数。`target` 是相对 `cwd` 的搜索目标（`.` 表示整个工作区）。
 *
 * `--json`：结构化输出，避免解析带 ANSI 颜色或 `文件:行:列:` 的分隔歧义；
 * `--no-messages`：文件权限错误之类不写 stderr，避免噪音；
 * `--no-config`：不读用户/仓库里的 ripgreprc，保证行为可复现；
 * `--max-count`：单文件条数上限。
 */
export function buildLiveSearchArgs(query: string, target = '.', perFile: number | null = LIVE_PER_FILE_MATCHES, pattern = liveSearchPattern(query)): string[] {
  return [
    '--json', '--before-context', String(LIVE_CONTEXT_BEFORE), '--after-context', String(LIVE_CONTEXT_AFTER),
    '--no-messages',
    '--no-config',
    ...(perFile === null ? [] : ['--max-count', String(perFile)]),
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
  /** UTF-16 offset in text when supplied by rg. */
  start?: number;
  before?: readonly string[];
  after?: readonly string[];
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
function parseMatch(raw: string): { isMatch: boolean; first: RipgrepHit; subs: NonNullable<NonNullable<RipgrepEvent['data']>['submatches']> } | null {
  const text = raw.trim();
  if (text === '' || !text.startsWith('{')) return null;
  let event: RipgrepEvent;
  try {
    event = JSON.parse(text) as RipgrepEvent;
  } catch {
    return null;
  }
  if (event.type !== 'match' && event.type !== 'context') return null;
  const data = event.data;
  const path = data?.path?.text;
  const lineNumber = data?.line_number;
  const lineText = data?.lines?.text;
  if (typeof path !== 'string' || path === '' || typeof lineNumber !== 'number' || typeof lineText !== 'string') {
    return null;
  }
  return { isMatch: event.type === 'match', first: {
    path: path.replace(/\\/g, '/').replace(/^\.\//, ''),
    line: lineNumber,
    text: lineText.replace(/\r?\n$/, ''),
    matchText: data?.submatches?.[0]?.match?.text ?? '',
  }, subs: data?.submatches ?? [] };
}

/** First match, for callers needing only the row. */
export function parseRipgrepEvent(raw: string): RipgrepHit | null {
  const parsed = parseMatch(raw);
  return parsed?.isMatch ? parsed.first : null;
}

/** rg offsets count UTF-8 bytes; editor columns count UTF-16 code units. */
export function parseRipgrepHits(raw: string): RipgrepHit[] {
  const parsed = parseMatch(raw);
  return parsed?.isMatch ? hitsForRow(parsed) : [];
}

function hitsForRow({ first, subs }: NonNullable<ReturnType<typeof parseMatch>>): RipgrepHit[] {
  const bytes = Buffer.from(first.text);
  const hits: RipgrepHit[] = [];
  let prevByte = 0, column = 0;
  for (const sub of subs.slice(0, 32)) {
    const start = sub.start, match = sub.match?.text;
    if (!match || start === undefined || !Number.isSafeInteger(start) || start < prevByte || start > bytes.length) continue;
    column += bytes.toString('utf8', prevByte, start).length;
    if (first.text.startsWith(match, column)) hits.push({ ...first, start: column, matchText: match });
    prevByte = start;
  }
  return hits;
}

/** rg emits interleaved match/context rows, not one window per match. Keep a single
 * contiguous run; adjacent matches can supply one another's context. */
export class ContextualRipgrepRows {
  private rows: { path: string; line: number; text: string; hits: RipgrepHit[] }[] = [];
  private readonly emit: (hit: RipgrepHit) => void;
  constructor(emit: (hit: RipgrepHit) => void) { this.emit = emit; }

  accept(raw: string): void {
    const parsed = parseMatch(raw);
    if (!parsed) { this.flush(); return; }
    const row = parsed.first;
    const prev = this.rows.at(-1);
    if (prev && (prev.path !== row.path || prev.line + 1 !== row.line)) this.flush();
    this.rows.push({ path: row.path, line: row.line, text: row.text.slice(0, MAX_SIGNATURE_CHARS),
      hits: parsed.isMatch ? hitsForRow(parsed) : [] });
    const ready = this.rows.length - 1 - LIVE_CONTEXT_AFTER;
    if (ready >= 0) this.emitRow(ready);
    if (this.rows.length > LIVE_CONTEXT_BEFORE + LIVE_CONTEXT_AFTER) this.rows.shift();
  }
  private emitRow(i: number): void {
    const row = this.rows[i];
    if (!row?.hits.length) return;
    const before = this.rows.slice(Math.max(0, i - LIVE_CONTEXT_BEFORE), i).map(r => r.text);
    const after = this.rows.slice(i + 1, i + 1 + LIVE_CONTEXT_AFTER).map(r => r.text);
    const hits = row.hits; row.hits = [];
    for (const hit of hits) this.emit({ ...hit, before, after });
  }
  flush(): void {
    this.rows.forEach((_row, i) => this.emitRow(i));
    this.rows.length = 0;
  }
}

export function liveLineDigest(text: string): string {
  return createHash('sha256').update(text.trim()).digest('base64');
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
export function identifierAt(text: string, needle: string, at = text.indexOf(needle)): string | null {
  if (needle === '') return null;
  if (at < 0 || !text.startsWith(needle, at)) return null;
  let start = at;
  let end = at + needle.length;
  while (start > 0 && isIdentifierChar(text[start - 1] ?? '')) start -= 1;
  if (text[start - 1] === '~') start--;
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

export interface ClassifiedHit {
  name: string;
  kind: string;
  usage: boolean;
}

export function isCppLivePath(path: string): boolean {
  return /\.(?:c|cc|cpp|cxx|h|hh|hpp)$/i.test(path);
}

/** Equal-width masking: brackets in strings, comments or raw strings don't end a declarator.
 * Keep newlines/UTF-16 positions so names always refer to the actual rg hit. */
function maskCpp(s: string): string {
  return s.replace(/R"([^\s()\\]{0,16})\([\s\S]*?(?:\)\1"|$)|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)/gu,
    part => part.replace(/[^\n]/g, ' '));
}

function typePrefix(prefix: string): boolean {
  const s = prefix.replace(/\[\[[^\[\]]{1,200}\]\]/gu, ' ').trim().replace(/^(?:public|private|protected)\s*:\s*/u, '');
  if (!s || !/^[\w:\s*&<>,]+$/u.test(s) || !/[A-Za-z_]/u.test(s)
    || /<<|\b(?:return|throw|co_return|co_await|new|delete|if|while|for|case|goto|else)\b/u.test(s)) return false;
  let angles = 0;
  for (const ch of s) {
    if (ch === '<') angles++;
    if (ch === '>' && --angles < 0) return false;
    if (ch === ',' && !angles) return false;
  }
  return angles === 0;
}

/** Skip a balanced parenthesized group from its opening '('. */
function afterParams(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    if (text[i] === ')' && --depth === 0) return i + 1;
  }
  return -1;
}

/** C/C++ callable proof, not a general C++ parser. Unknown/incomplete windows are
 * deliberately left as references. Never accept a '{' from the next declaration. */
function cppCallable(masked: string, at: number, name: string, lineStart: number): ClassifiedHit | undefined {
  const fullPrefix = masked.slice(lineStart, at);
  const currentPrefix = fullPrefix.slice(Math.max(fullPrefix.lastIndexOf(';'), fullPrefix.lastIndexOf('}'), fullPrefix.lastIndexOf('{')) + 1).trim();
  const parts = name.split('::');
  const ctor = parts.length >= 2 && parts.at(-2) === parts.at(-1)?.replace(/^~/u, '');
  const prev = masked.slice(0, lineStart).trimEnd().split('\n').at(-1) ?? '';
  if (!typePrefix(currentPrefix) && !(!fullPrefix.trim() && (ctor || typePrefix(prev)))) return;
  // A preprocessor fork may close an entirely different parameter list.
  let suffix = masked.slice(at + name.length).split(/\n[ \t]*#/u, 1)[0]!.trimStart();
  if (suffix[0] !== '(') return;
  const end = afterParams(suffix, 0);
  if (end < 0) return;
  suffix = suffix.slice(end).trimStart();
  for (;;) {
    const q = /^(?:const\b|volatile\b|override\b|final\b|&&?|\[\[[^\]]*\]\])/u.exec(suffix);
    if (q) { suffix = suffix.slice(q[0].length).trimStart(); continue; }
    const ex = /^noexcept\b/u.exec(suffix);
    if (!ex) break;
    suffix = suffix.slice(ex[0].length).trimStart();
    if (suffix.startsWith('(')) {
      const pos = afterParams(suffix, 0); if (pos < 0) return;
      suffix = suffix.slice(pos).trimStart();
    }
  }
  if (suffix.startsWith('->')) {
    const trailing = /^->\s*([\w:\s<>,*&]+?)\s*(?=[;{=])/u.exec(suffix);
    if (!trailing?.[1] || !typePrefix(trailing[1])) return;
    suffix = suffix.slice(trailing[0].length);
  }
  const definition = suffix.startsWith('{') || /^=\s*(?:default|delete)\s*;/u.test(suffix);
  const declaration = suffix.startsWith(';') || /^=\s*0\s*;/u.test(suffix);
  return definition || declaration ? { name, kind: definition ? (ctor ? 'method' : 'function') : 'declaration', usage: false } : undefined;
}

/**
 * 判断一条命中是定义还是使用点。
 *
 * 1. 先交给 `scanDefinitions`（与跳转候选、悬停共用同一套定义正则）；
 * 2. 再补「参数换行的签名」与「函数体同行的单行定义」；
 * 3. 都不成立就是使用点。
 */
export function classifyHit(hit: RipgrepHit): ClassifiedHit | null {
  const offset = hit.start ?? hit.text.indexOf(hit.matchText);
  if (!hit.matchText || offset < 0 || !hit.text.startsWith(hit.matchText, offset)) return null;
  if (!/[A-Za-z_]/.test(hit.matchText)) return { name: hit.matchText, kind: 'text', usage: true };
  const name = identifierAt(hit.text, hit.matchText, offset);
  if (name === null) return null;
  const last = name.split('::').pop() ?? name;

  const at = hit.text.lastIndexOf(name, offset);
  const cpp = isCppLivePath(hit.path);
  const beforeRows = cpp ? (hit.before ?? []).slice(-LIVE_CONTEXT_BEFORE) : [];
  const before = beforeRows.map(s => s.slice(0, 1024)).join('\n') + (beforeRows.length ? '\n' : '');
  const tail = cpp ? (hit.after ?? []).slice(0, LIVE_CONTEXT_AFTER).map(s => s.slice(0, MAX_SIGNATURE_CHARS)).join('\n') : '';
  const text = (hit.text + '\n' + tail).slice(0, MAX_SIGNATURE_CHARS);
  const context = maskCpp(before + text);
  const masked = context.slice(before.length).split('\n', 1)[0] ?? '';
  if (offset >= MAX_SIGNATURE_CHARS || masked.slice(offset, offset + hit.matchText.length) !== hit.matchText
    || (hit.path.endsWith('.py') && /^\s*#/u.test(hit.text)))
    return { name, kind: 'text', usage: true };
  for (const def of scanDefinitions(masked, hit.path, 4)) {
    // The scanner deliberately accepts callable prototypes; only the context probe below
    // may label a C/C++ callable body or declaration.
    if (cpp && (def.kind === 'function' || def.kind === 'method')) continue;
    if (def.name.split('::').at(-1) !== last || at !== def.column - 1) continue;
    if (cpp && (def.kind === 'class' || def.kind === 'enum')) {
      const tail = context.slice(before.length + at + name.length).split(/\n[ \t]*#/u, 1)[0]!;
      const terminator = /^\s*(?:final\b\s*)?(?::(?!:)\s*[\w:,<>\s]+)?([;{])/u.exec(tail)?.[1];
      if (!terminator) continue;
      return { name: def.name, kind: terminator === ';' ? 'declaration' : def.kind, usage: false };
    }
    return { name: def.name, kind: def.kind, usage: false };
  }
  if (cpp) {
    const evidence = cppCallable(context, at + before.length, name, before.length);
    if (evidence) return evidence;
  }
  return { name, kind: 'usage', usage: true };
}

/** Only fingerprint lines required by a multi-line declarator, not the following body.
 * Choosing the shortest witness lets an edit outside the signature keep the target valid. */
function witness(hit: RipgrepHit, kind: string): FuzzyCandidate['declaratorSnapshot'] {
  if (!isCppLivePath(hit.path) || !['function','method','class','enum','declaration'].includes(kind)) return;
  const prev = (hit.before ?? []).slice(-LIVE_CONTEXT_BEFORE);
  const next = (hit.after ?? []).slice(0, LIVE_CONTEXT_AFTER);
  // Adjacent lines (notably the previous return type or an overload parameter) can
  // supply evidence that the first line by itself lacks.
  for (let a = 0; a <= next.length; a++) for (let b = 0; b <= prev.length; b++) {
    const before = b ? prev.slice(-b) : [], after = next.slice(0,a);
    if (classifyHit({...hit, before, after})?.kind !== kind) continue;
    if (!a && !b) return;
    return {before:b, after:a, digest:liveWitnessDigest(before, after)};
  }
}

export function liveWitnessDigest(before: readonly string[], after: readonly string[]): string {
  return liveLineDigest(JSON.stringify([before, after].map(rows => rows.map(s => s.slice(0,MAX_SIGNATURE_CHARS).trim()))));
}

/**
 * 累积命中、去重、排序。
 *
 * 去重键绑定根、路径、行、UTF-16 列及完整名称。同一行同名的两次调用是不同的目标。
 */
export class LiveHitCollector {
  private readonly byKey = new Map<string, FuzzyCandidate>();
  private relatedDeclarationCount = 0;
  private readonly scores = new Map<string, number>();

  private readonly retainBestFor: string | undefined;
  private exceededCapacity = false;
  private readonly workspaceResults: boolean;

  constructor(retainBestFor?: string, workspaceResults = false) {
    this.retainBestFor = retainBestFor;
    this.workspaceResults = workspaceResults;
  }

  /** 加一条命中；返回是否新增（用于调用方判断是否达到 `LIVE_MAX_MATCHES`）。 */
  add(hit: RipgrepHit, options: { rootPath?: string; currentPath?: string; definitionsOnly?: boolean; relatedOnly?: boolean } = {}): boolean {
    if (this.byKey.size >= LIVE_MAX_MATCHES && this.retainBestFor === undefined) return false;
    const classified = classifyHit(hit);
    if (classified === null || (options.definitionsOnly && !isLiveDefinition(classified)) ||
      (options.relatedOnly && (classified.kind === 'text' || isLiveDefinition(classified)))) return false;
    const column = hit.text.lastIndexOf(classified.name, hit.start ?? hit.text.indexOf(hit.matchText)) + 1;
    const key = JSON.stringify([options.rootPath ?? '', hit.path, hit.line, column, classified.name]);
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      if (liveTier(existing) <= liveTier(classified)) return false;
    }
    if (options.relatedOnly && classified.kind === 'declaration' && existing?.kind !== 'declaration') {
      if (this.relatedDeclarationCount >= 10) return false;
      this.relatedDeclarationCount++;
    }
    const absolute = options.rootPath === undefined
      ? hit.path
      : `${options.rootPath.replace(/[/\\]+$/, '')}/${hit.path}`;
    const candidate: FuzzyCandidate = {
      id: key,
      name: classified.name,
      kind: classified.kind,
      path: hit.path,
      line: hit.line,
      column,
      signature: hit.text.trim().slice(0, 200),
      sameFile: options.currentPath !== undefined && options.currentPath === hit.path,
      fsPath: absolute,
      usage: classified.usage,
    };
    if (this.retainBestFor !== undefined) {
      const score = scoreLiveCandidate(candidate, this.retainBestFor, this.workspaceResults) - 2 * liveTier(candidate);
      if (!existing && this.byKey.size >= LIVE_MAX_MATCHES) {
        this.exceededCapacity = true;
        let weakest: string | undefined;
        let weakestScore = Number.POSITIVE_INFINITY;
        for (const [id, current] of this.scores) {
          if (current <= weakestScore) { weakest = id; weakestScore = current; }
        }
        if (weakest === undefined || score <= weakestScore) return false;
        this.byKey.delete(weakest);
        this.scores.delete(weakest);
      }
      this.scores.set(key, score);
    }
    candidate.declaratorSnapshot = witness(hit, classified.kind);
    candidate.sourceDigest = liveLineDigest(hit.text);
    this.byKey.set(key, candidate);
    return !existing;
  }

  get size(): number {
    return this.byKey.size;
  }

  get limited(): boolean { return this.exceededCapacity; }

  /** 当前全部命中按「先定义后使用、分数降序」排好，截到 `limit`。 */
  rank(query: string, limit: number = this.workspaceResults ? LIVE_MAX_WORKSPACE_RESULTS : LIVE_MAX_RESULTS): FuzzyCandidate[] {
    return rankLiveCandidates([...this.byKey.values()], query, limit, this.workspaceResults);
  }
}

/**
 * 排序：定义在使用点之前，然后按 `scoreCandidate` 的分数降序。
 *
 * 与 `rankCandidates` 的区别只有「定义优先」这一条——这是用户搜一个函数名时的
 * 真实意图：先看到定义，再看到谁在调用。其余比较项（名字 / 路径 / 行号 / 输入顺序）
 * 全部确定性，保证同一批结果每次顺序一致。
 */
function liveTier(c: Pick<FuzzyCandidate, 'kind' | 'usage'>): number { return c.kind === 'text' ? 3 : c.usage ? 2 : c.kind === 'declaration' ? 1 : 0; }

export function isLiveDefinition(c: Pick<FuzzyCandidate, 'kind' | 'usage'>): boolean { return liveTier(c) === 0; }

function scoreLiveCandidate(candidate: FuzzyCandidate, query: string, workspaceResults = false): number {
  const term = query.trim();
  // A bare query must not treat every method of RSNode as a full-prefix hit.
  const bare = /^[A-Za-z_][A-Za-z0-9_]*$/u.test(term);
  const leaf = bare ? candidate.name.split('::').at(-1) ?? candidate.name : candidate.name;
  const needle = rememberedNeedle(query);
  const typo = typoNeedle(query);
  const folded = leaf.toLowerCase(), lowerTerm = term.toLowerCase();
  let base = scoreCandidate(leaf === candidate.name ? candidate : {...candidate, name:leaf}, query);
  if (workspaceResults && bare && exactProposalName(query) === undefined) {
    // Full matches and compact remembered components should survive long lists of test variants.
    if (folded === lowerTerm) return candidate.kind === 'macro' ? 0.975 : (leaf === term ? 1 : 0.99);
    if (folded.startsWith(lowerTerm)) base = 0.91 - 0.19 * Math.min(1, (leaf.length - term.length) / 24);
  }
  const score = Math.max(base, needle ? rememberedScore(needle, leaf) : 0,
    typo && isOneEditApart(typo, folded) ? 0.58 : 0);
  const testLike = /(?:^|\/)(?:tests?|unittests?|fuzztests?|benchmarks?)(?:\/|$)|(?:_|\.)(?:test|fuzztest|benchmark)\./iu.test(candidate.path);
  return workspaceResults && testLike && !/(?:test|mock|fuzz|benchmark)/iu.test(term) ? Math.max(0, score - 0.08) : score;
}

export function rankLiveCandidates(
  candidates: readonly FuzzyCandidate[],
  query: string,
  limit: number = LIVE_MAX_RESULTS,
  workspaceResults = false,
): FuzzyCandidate[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const cap = Math.min(Math.floor(limit), workspaceResults ? LIVE_MAX_WORKSPACE_RESULTS : LIVE_MAX_RESULTS);
  const exact = exactProposalName(query);
  const matches = exact === undefined ? candidates : candidates.filter(candidate => candidate.kind !== 'text' &&
    (!exact.startsWith('~') && !exact.includes('::') && !exact.includes('.')
      ? candidate.name.split('::').at(-1) === exact
      : candidate.name === exact));
  const scored = matches.map((candidate, index) => ({
    candidate,
    score: scoreLiveCandidate(candidate, query, workspaceResults),
    index,
  }));
  scored.sort((a, b) => {
    const byKind = liveTier(a.candidate) - liveTier(b.candidate);
    if (byKind) return byKind;
    if (a.score !== b.score) return b.score - a.score;
    const byName = a.candidate.name < b.candidate.name ? -1 : a.candidate.name > b.candidate.name ? 1 : 0;
    if (byName !== 0) return byName;
    const byPath = a.candidate.path < b.candidate.path ? -1 : a.candidate.path > b.candidate.path ? 1 : 0;
    if (byPath !== 0) return byPath;
    if (a.candidate.line !== b.candidate.line) return a.candidate.line - b.candidate.line;
    const byColumn = (a.candidate.column ?? 1) - (b.candidate.column ?? 1);
    if (byColumn) return byColumn;
    const ar = a.candidate.searchRoot ?? '', br = b.candidate.searchRoot ?? '';
    if (ar !== br) return ar < br ? -1 : 1;
    return a.index - b.index;
  });
  return scored.slice(0, cap).map((entry) => entry.candidate);
}
