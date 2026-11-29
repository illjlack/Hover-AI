/**
 * `CrossFileCallLookup` 的一个**收敛实现**：tags 唯一性门禁 + 仓库内全文扫描 +
 * tree-sitter 复核。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么不能直接用 tags 查「谁引用了它」
 * ─────────────────────────────────────────────────────────────────────────
 * 本仓库的 tags 是 **定义索引，不是引用索引**。实测（2026-11-29，L2 的
 * `.codeindex/graphic.tags` / `all.tags`）：
 *
 * ```text
 * grep -c "roles:" graphic.tags   → 0
 * grep -c "roles:" all.tags       → 0
 * ```
 *
 * u-ctags 生成时没有开 `--extras=+r`，所以每一行都是一个定义（或声明），没有
 * 「这个符号在哪儿被引用」的记录。`ctags.ts` 文件头也写明「tags 只含定义、不含引用」。
 * 因此「按 tags 反查调用点」这条路**本身走不通**，不是实现偷懒。
 *
 * 同样不能用裸名 grep 交差：`Instance` 在 `graphic.tags` 里有 67 条定义，
 * `SystemTime` 5 条、`Animate` 8 条（本机实测），裸名命中会把互不相干的函数混成一锅。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 本实现怎么收敛（全部是源码里能直接看到的事实，不做类型推断）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **唯一性门禁**：先用 tags 查 `name` 的**非匿名**函数 / 方法定义。
 *    - 不是恰好 1 条 → 返回 `null`（「没查成」）。`Instance` / `Animate` 这类
 *      同名多份的符号因此**永远不会**被本实现给出结果，也就不会混桶。
 *    - 恰好 1 条，但它的文件不是**当前正在解释的符号**所在文件 → 返回 `null`
 *      （当前符号不是那唯一一份定义，比如它是某个重载）。
 * 2. **扫描范围 = 当前文件所在的 git 仓库**（从文件目录逐级向上找 `.git`）。
 *    这就是「全项目」在本实现里的口径：用户打开的是 L2 巨型树，但「项目」是
 *    他在读的那个仓库（`graphic_2d` 等），不是 256 GB 的整棵树。
 *    仓库太大（文件数 / 字节数 / 耗时超预算）→ 返回 `null`，**不返回半截结果**。
 * 3. **tree-sitter 复核**：逐候选文件解析，只认真正的 `call_expression`
 *    （不是注释、不是字符串、不是声明），调用点必须在某个函数体内；调用方的名字
 *    取「覆盖该调用点的最内层函数」，取不到时识别 `HWTEST_F` / `TEST_F` 一类测试宏
 *    的套件名（实测 `rs_main_thread_test.cpp` 的测试体就属于这种形态）。
 * 4. **二次唯一性**：扫描过程中如果发现**另一个**同名函数定义，说明 tags 之外
 *    还有同名符号（例如未被索引的测试文件），立即返回 `null`——宁可没有，不要混桶。
 *    候选文件解析失败时同样返回 `null`：那意味着「有没有同名定义」无法确认。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * `[]` 与 `null`（与 `cross-file-lookup.ts` 的文件头同一纪律）
 * ─────────────────────────────────────────────────────────────────────────
 * - `[]`：整个仓库扫完，确实没有别处的调用点。
 * - `null`：没查成（未注入 / 没有 tags / 名字不唯一 / 超预算 / 被取消）。
 *
 * 本文件属于 `src/core/**`：禁止 import `vscode`；`web-tree-sitter` 只 `import type`。
 * 允许 `node:fs`（与 `ctags.ts` 同一口径；架构守卫只禁 vscode 与 sqlite）。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

import type { Node } from 'web-tree-sitter';

import type { CallEdge, SymbolContext } from '../types.ts';
import type { CrossFileCallLookup } from './cross-file-lookup.ts';
import type { TagEntry, TagIndex } from './ctags.ts';
import type { SyntaxHandle } from '../parse/treesitter.ts';
import type { Logger } from '../log.ts';
import { baseNameOf } from './calls.ts';

/** 一次调用方扫描的上限。超过任意一项即返回 `null`（「没查成」），不给半截结果。 */
export interface CrossFileCallerLimits {
  /** 最多扫描多少个源文件（默认 20000；`graphic_2d` 实测 5067）。 */
  maxFiles: number;
  /** 最多读多少字节（默认 400 MB；`graphic_2d` 实测 51.7 MB）。 */
  maxBytes: number;
  /** 最多花多少毫秒（默认 3000）。 */
  maxMs: number;
}

export const DEFAULT_CROSS_FILE_LIMITS: Readonly<CrossFileCallerLimits> = Object.freeze({
  maxFiles: 20_000,
  maxBytes: 400 * 1024 * 1024,
  maxMs: 3_000,
});

export interface CrossFileCallerOptions {
  /** 工作区根（`CallEdge.relPath` 的基准，`02` §2.1）。 */
  workspaceRoot: string;
  /** 用来解析候选文件（同步 `parse`）。 */
  syntax: SyntaxHandle;
  /** tags 索引：唯一性门禁的唯一依据。 */
  tagIndex: TagIndex;
  /** 可选日志出口；只记「扫描被预算截断 / 发现同名定义」这类拒绝原因。 */
  logger?: Pick<Logger, 'warn'>;
  /** 上限；缺省用 {@link DEFAULT_CROSS_FILE_LIMITS}。 */
  limits?: Partial<CrossFileCallerLimits>;
}

/** 扫描时要跳过的目录名（只跳明确的产物/工具目录，其余一律进范围）。 */
const SKIP_DIRS: ReadonlySet<string> = new Set([
  '.git', '.repo', '.svn', '.hg', 'node_modules', '.codeindex', 'out', 'build',
]);

/** 参与扫描的扩展名（C / C++ 家族）。 */
const SOURCE_EXT_RE = /\.(?:cpp|cc|cxx|c\+\+|c|h|hh|hpp|hxx|inl)$/i;

/** 测试宏：`HWTEST_F(Suite, Name, ...)` / `TEST_F(Suite, Name)` 等。 */
const TEST_MACRO_RE = /^\s*(?:HWTEST_F|HWTEST_P|TEST_F|TEST_P|TEST|TEST_FOR_FUZZ)\s*\(/;

/** ASCII 标识符字符（词边界判定用）。 */
function isWordCode(code: number): boolean {
  return (code >= 48 && code <= 57) // 0-9
    || (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || code === 95; // _
}

/**
 * 在字节串里数 `needle` 作为**完整标识符**出现的次数。
 *
 * 用 `Buffer` 而不是 `string`：候选文件可能很大，`utf8` 解码只为找一个 ASCII
 * 标识符是浪费。词边界必须查：否则 `CalcOcclusionImplementation` 会被算成
 * `CalcOcclusion` 的一次命中，候选文件数量白白放大。
 */
function countWordOccurrences(buf: Buffer, needle: Buffer): number {
  let count = 0;
  let index = -1;
  for (;;) {
    index = buf.indexOf(needle, index + 1);
    if (index < 0) return count;
    const before = index > 0 ? buf[index - 1] : 0x20;
    const afterIndex = index + needle.length;
    const after = afterIndex < buf.length ? buf[afterIndex] : 0x20;
    if (before !== undefined && after !== undefined && !isWordCode(before) && !isWordCode(after)) {
      count++;
    }
  }
}

/** 从 `start` 逐级向上找含 `.git` 的目录；找不到返回 `fallback`。 */
function repoSearchedRoot(start: string, fallback: string): string {
  let dir = start;
  for (let depth = 0; depth < 64; depth++) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fallback;
}

/** 递归列出 `root` 下的 C/C++ 源文件（绝对路径），跳过 {@link SKIP_DIRS}。 */
function listSourceFiles(root: string, maxFiles: number): string[] | null {
  const out: string[] = [];
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (dir === undefined) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(absolute);
        continue;
      }
      if (!entry.isFile() || !SOURCE_EXT_RE.test(entry.name)) continue;
      out.push(absolute);
      if (out.length > maxFiles) return null;
    }
  }
  return out;
}

/** 把绝对路径换算成相对工作区根的 POSIX 路径；不在根下返回 `null`。 */
function relPathOf(workspaceRoot: string, absolute: string): string | null {
  const root = workspaceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const file = absolute.replace(/\\/g, '/');
  if (!file.startsWith(`${root}/`)) return null;
  return file.slice(root.length + 1);
}

/** 当前符号是不是 tags 里**唯一**的那份定义；不是就返回 `null`（不许猜）。 */
function uniqueDefinitionFor(tagIndex: TagIndex, self: SymbolContext): TagEntry | null {
  const defs = tagIndex.findDefinitions(self.name).filter((entry) => {
    if (entry.scope !== null && (entry.scope.includes('__anon') || entry.scope.includes('anonymous'))) {
      return false;
    }
    // 只要函数 / 方法定义：`p`（原型）、`v`（变量）等不参与调用方判定。
    return entry.kind === 'f' || entry.kind === 'm';
  });
  if (defs.length !== 1) return null;
  const only = defs[0];
  if (only === undefined) return null;
  const rel = tagIndex.relativePath(only.file);
  if (rel === null || rel !== self.relPath) return null;
  return only;
}

/** 取一个 `function_definition` 的名字（最后一段，不含限定前缀）。 */
function functionNameOf(node: Node): string | null {
  let declarator = node.childForFieldName('declarator');
  for (let depth = 0; declarator !== null && depth < 16; depth++) {
    if (declarator.type === 'function_declarator' || declarator.type === 'abstract_function_declarator') {
      declarator = declarator.childForFieldName('declarator') ?? declarator.namedChildren[0] ?? null;
      continue;
    }
    if (declarator.type === 'qualified_identifier') {
      const nameNode = declarator.childForFieldName('name');
      return nameNode === null ? null : nameNode.text;
    }
    if (declarator.type === 'identifier' || declarator.type === 'field_identifier') {
      return declarator.text;
    }
    if (declarator.type === 'pointer_declarator' || declarator.type === 'reference_declarator') {
      declarator = declarator.childForFieldName('declarator') ?? declarator.namedChildren[0] ?? null;
      continue;
    }
    break;
  }
  return null;
}

/** `HWTEST_F(Suite, Name, …)` → `{ name: 'Suite::Name', line: 宏所在行 }`。 */
function testMacroOwnerOf(node: Node): { name: string; line: number } | null {
  const text = node.text;
  if (!TEST_MACRO_RE.test(text)) return null;
  const open = text.indexOf('(');
  const args = text.slice(open + 1).split(',');
  const suite = args[0]?.trim();
  const testName = args[1]?.trim();
  if (suite === undefined || testName === undefined) return null;
  if (!/^[A-Za-z_]\w*$/.test(suite) || !/^[A-Za-z_]\w*$/.test(testName)) return null;
  return { name: `${suite}::${testName}`, line: node.startPosition.row + 1 };
}

/**
 * 找覆盖调用点的调用方。
 *
 * 两种形态（都是实测存在的真实形态，不是假设）：
 * - **普通函数**：最内层 `function_definition`，名字取 declarator 末段。
 * - **测试宏体**：`HWTEST_F(Suite, Name, TestSize.Level1) { … }` 里第三个实参
 *   （`TestSize.Level1`）会让 tree-sitter 把宏解析成 `expression_statement`，紧跟的
 *   `{ … }` 是**裸的 `compound_statement`**，不在任何 `function_definition` 里。
 *   两种分支都要处理：
 *   1. 短参数时（`HWTEST_F(S, T, X)`）tree-sitter 会把它解析成 `function_definition`，
 *      名字变成 `HWTEST_F` —— 这时同样要用宏实参代替；
 *   2. 解析失败时是 `expression_statement` + `compound_statement` 兄弟节点。
 * 都没有时返回 `null` —— 不编造一个「某个文件」的调用方。
 */
function enclosingOwnerOf(call: Node): { name: string; line: number } | null {
  let cur: Node | null = call.parent;
  for (let depth = 0; cur !== null && depth < 64; depth++) {
    if (cur.type === 'function_definition') {
      // 形态 1：宏被解析成了函数定义，名字不是真名，改用宏实参。
      const macroOwner = testMacroOwnerOf(cur);
      if (macroOwner !== null) return macroOwner;
      const name = functionNameOf(cur);
      return name === null ? null : { name, line: cur.startPosition.row + 1 };
    }
    if (cur.type === 'compound_statement' && cur.parent !== null) {
      // 形态 2：宏体是裸 compound_statement，往左找最近的非注释兄弟（宏语句）。
      const siblings = cur.parent.namedChildren;
      // 不按 Node 对象身份找下标：`namedChildren` 每次访问可能返回新的包装对象。
      // 用 `startIndex` 二分/线性找自己的位置，行为与对象身份无关。
      // 提升成局部常量：闭包里 TypeScript 收窄不到 `cur`（它是循环变量）。
      const selfIndex = cur.startIndex;
      const index = siblings.findIndex((s) => s !== null && s.startIndex === selfIndex);
      for (let i = index - 1; i >= 0; i--) {
        const prev = siblings[i];
        if (prev === null || prev === undefined || prev.type === 'comment') continue;
        const owner = testMacroOwnerOf(prev);
        if (owner !== null) return owner;
        break;
      }
    }
    cur = cur.parent;
  }
  return null;
}

/** 遍历语法树（只进具名子节点）。 */
function walkTree(root: Node, visit: (node: Node) => void): void {
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    visit(node);
    for (const child of node.namedChildren) {
      if (child !== null) stack.push(child);
    }
  }
}

/** 一个候选文件的扫描结果。 */
interface CandidateFileScan {
  /** 该文件里是否另有一份同名函数定义（不是当前符号）。 */
  hasOtherDefinition: boolean;
  /** 该文件里指向 `name` 的调用边（已按调用方去重）。 */
  edges: CallEdge[];
}

/** 解析一个候选文件，挑出指向 `name` 的调用点。解析失败返回 `null`（无法确认）。 */
function scanCandidateFile(
  source: string,
  relPath: string,
  selfRelPath: string,
  syntax: SyntaxHandle,
  name: string,
): CandidateFileScan | null {
  const tree = syntax.parse(source, relPath);
  if (tree === null) return null;
  const edges: CallEdge[] = [];
  const seen = new Set<string>();
  let hasOtherDefinition = false;
  try {
    walkTree(tree.rootNode, (node) => {
      if (node.type === 'function_definition') {
        // 当前符号自己的定义不算「另一个同名定义」。
        if (relPath === selfRelPath) return;
        if (functionNameOf(node) === name) hasOtherDefinition = true;
        return;
      }
      if (node.type !== 'call_expression') return;
      const callee = node.childForFieldName('function');
      if (callee === null) return;
      if (baseNameOf(callee.text) !== name) return;
      const owner = enclosingOwnerOf(node);
      // 调用方取不到名字时不编造：这条边没有可导航的「谁」，宁可不出。
      if (owner === null) return;
      const key = `${relPath}:${owner.line}:${owner.name}`;
      if (seen.has(key)) return;
      seen.add(key);
      edges.push({ name: owner.name, relPath, line: owner.line });
    });
  } finally {
    tree.delete();
  }
  return { hasOtherDefinition, edges };
}

/**
 * 创建一个跨文件调用方查找器的工厂。
 *
 * 返回的是 `(self: SymbolContext) => CrossFileCallLookup`：接口 `findCallers` 只拿
 * `name`，而本实现需要「当前符号是哪一份定义、在哪个文件」才能做唯一性门禁与
 * 「不把自身定义行当调用方」的排除，所以由 `explain-deep` 在抽取完成后把 `ctx`
 * 绑进来。
 */
export function createCrossFileCallerLookup(
  opts: CrossFileCallerOptions,
): (self: SymbolContext) => CrossFileCallLookup {
  const limits: CrossFileCallerLimits = { ...DEFAULT_CROSS_FILE_LIMITS, ...opts.limits };
  const workspaceRoot = opts.workspaceRoot;
  /** 同一符号的重复悬停不必重扫：键是「定义文件 + 名字」。 */
  const cache = new Map<string, Promise<CallEdge[] | null>>();

  async function scan(self: SymbolContext): Promise<CallEdge[] | null> {
    const unique = uniqueDefinitionFor(opts.tagIndex, self);
    if (unique === null) return null;
    const definitionLine = unique.line > 0 ? unique.line : null;

    const absoluteSelf = path.join(workspaceRoot, ...self.relPath.split('/'));
    const repoRoot = repoSearchedRoot(path.dirname(absoluteSelf), workspaceRoot);
    const started = Date.now();
    const overBudget = (): boolean => Date.now() - started > limits.maxMs;

    const files = listSourceFiles(repoRoot, limits.maxFiles);
    if (files === null) {
      opts.logger?.warn('index.crossFile.filesOverBudget', { repo: repoRoot });
      return null;
    }

    const needle = Buffer.from(self.name, 'latin1');
    /** 含该名字（完整标识符）的候选文件。 */
    const candidates: string[] = [];
    let bytes = 0;
    for (const file of files) {
      if (overBudget()) {
        opts.logger?.warn('index.crossFile.scanOverBudget', { repo: repoRoot });
        return null;
      }
      try {
        bytes += statSync(file).size;
      } catch {
        continue;
      }
      if (bytes > limits.maxBytes) {
        opts.logger?.warn('index.crossFile.bytesOverBudget', { repo: repoRoot });
        return null;
      }
      let buf: Buffer;
      try {
        buf = readFileSync(file);
      } catch {
        continue;
      }
      if (countWordOccurrences(buf, needle) > 0) candidates.push(file);
    }

    // 候选文件按路径排序：同一输入的输出稳定，缓存与测试都不受 readdir 顺序影响。
    candidates.sort();
    const edges: CallEdge[] = [];
    const seen = new Set<string>();
    for (const file of candidates) {
      if (overBudget()) return null;
      const relPath = relPathOf(workspaceRoot, file);
      if (relPath === null) continue;
      let source: string;
      try {
        source = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const scanned = scanCandidateFile(source, relPath, self.relPath, opts.syntax, self.name);
      if (scanned === null) return null;
      if (scanned.hasOtherDefinition) {
        // tags 之外还有同名函数：唯一性不成立，不能把它的调用认成当前符号的调用方。
        opts.logger?.warn('index.crossFile.duplicateDefinition', { repo: repoRoot, name: self.name });
        return null;
      }
      for (const edge of scanned.edges) {
        // 当前符号自己的定义行不是「调用方」（递归调用会落在这一行）。
        if (edge.relPath === self.relPath && definitionLine !== null && edge.line === definitionLine) {
          continue;
        }
        const key = `${edge.relPath ?? ''}:${edge.line ?? 0}:${edge.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push(edge);
      }
    }
    return edges;
  }

  return (self: SymbolContext): CrossFileCallLookup => ({
    findCallers(name, callOpts): Promise<CallEdge[] | null> {
      if (name !== self.name) return Promise.resolve(null);
      if (callOpts.signal?.aborted === true) return Promise.resolve(null);
      const cacheKey = `${self.relPath}\u0000${self.name}`;
      const cached = cache.get(cacheKey);
      if (cached !== undefined) return cached;
      const pending = scan(self);
      cache.set(cacheKey, pending);
      return pending;
    },
  });
}
