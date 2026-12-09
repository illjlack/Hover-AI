/**
 * 模糊跳转的 vscode 层：收集候选、本地排序、模型挑选、QuickPick 跳转。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么候选只能这么来
 * ─────────────────────────────────────────────────────────────────────────
 * `@types/vscode@1.96` 没有 `findTextInFiles` / `TextSearch*`（2026-11-30 实测 0
 * 匹配），所以「全文搜」这条路走不通。候选由四个来源合并：
 *
 * 0. **光标处的定义**（`vscode.executeDefinitionProvider`）：语义最准、最快
 *    （实测 2–3ms），且**不依赖 clangd 的后台索引**——只要求 TU 能解析
 *    （`compile_commands.json` 在即可）。见 `pushDefinitionResults` 的注释。
 * 1. **工作区符号 provider**（`vscode.executeWorkspaceSymbolProvider`）：有 clangd
 *    时这是最广的来源，能拿到语言服务解析出的定义位置；没有 clangd 时返回空数组，
 *    只是少一个来源，不会报错。**注意它依赖后台索引**：索引重建期间会返回空数组
 *    （实测用户日志里 `Enqueueing 2289 commands for indexing` 之后连续 0ms 空结果），
 *    所以它不能是唯一来源。
 * 2. **`workspace.findFiles`** 列出候选源文件（C/C++ 与常见脚本语言），排除
 *    `node_modules`、`build`、`out`、`.git` 等目录；文件数硬上限
 *    `MAX_SCANNED_FILES`（400）。**按字母序取前 400 个**，大仓里常常整片目录都
 *    轮不到，所以它也只是一个兜底。
 * 3. **文件内正则扫描**（`core/fuzzy.ts` 的 `scanDefinitions`），对每个文件用纯文本
 *    正则找定义行，支持折行的函数签名；单个文件最多 `MAX_DEFINITIONS_PER_FILE` 条。
 *
 * 所有来源的候选合到一处，再用 `rankCandidates` 打分、去重、截断到
 * `MAX_CANDIDATES`（60）。**候选总数与扫描文件数都是硬上限**，大仓库里按一下命令
 * 不会卡十秒。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么短查询不调模型
 * ─────────────────────────────────────────────────────────────────────────
 * 用户选中一个符号名（或光标在一个词上）时，本地打分足以排序：完全相等 / 前缀 /
 * 驼峰缩写这些规则都是确定性的，直接弹 QuickPick 零延迟、零成本。只有长句（超过
 * 64 字符或含空白）才需要模型按语义挑 5 个——这也是唯一一次网关调用。
 */

import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

import {
  MAX_CANDIDATES, MAX_FILE_BYTES, MAX_INDEX_CANDIDATES_PER_NAME, MAX_QUERY_CHARS,
  MAX_SCANNED_FILES, PROMPT_CANDIDATE_LIMIT, SHORT_QUERY_MAX_CHARS, ctagsKindName,
  identifierTokens, isCandidatePath, normalizeQuery, qualifiedNameSuffixes, rankCandidates,
  scanDefinitions, scoreCandidate, scopedNameScore,
} from '../core/fuzzy.ts';
import type { FuzzyCandidate, ScannedDefinition } from '../core/fuzzy.ts';
import { parsePicks } from '../core/fuzzy.ts';
import { budgetBlockedMessage } from '../core/budget-port.ts';
import type { BudgetGuard } from '../core/budget-port.ts';
import type { LlmClient } from '../core/llm/client.ts';
import { findSymbolAt } from '../core/parse/cpp.ts';
import type { SyntaxHandle } from '../core/parse/treesitter.ts';
import type { TagIndex } from '../core/index/ctags.ts';
import type { Logger } from '../core/log.ts';
import { buildFuzzyPrompt } from '../core/prompt/fuzzy.ts';
import { WORD_PATTERN } from './adapters.ts';
import type { StatusBar } from './statusbar.ts';

/** 语言服务可能返回软链解析前或解析后的路径。 */
const canonicalFolders = new WeakMap<object, string>();

function workspaceLocation(uri: vscode.Uri): { folder: vscode.WorkspaceFolder; relative: string } | undefined {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (folder !== undefined) {
    return { folder, relative: path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/') };
  }
  const canonical = canonicalPathOf(uri.fsPath);
  if (canonical === undefined) return undefined;
  let best: { folder: vscode.WorkspaceFolder; relative: string } | undefined;
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    let root = canonicalFolders.get(folder.uri);
    if (root === undefined) {
      root = canonicalPathOf(folder.uri.fsPath) ?? folder.uri.fsPath;
      canonicalFolders.set(folder.uri, root);
    }
    const relative = path.relative(root, canonical);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
    if (best === undefined || relative.length < best.relative.length) {
      best = { folder, relative: relative.split(path.sep).join('/') };
    }
  }
  return best;
}

export function workspaceFolderForUri(uri: vscode.Uri): vscode.WorkspaceFolder | undefined {
  return workspaceLocation(uri)?.folder;
}

export function workspaceRelativePath(uri: vscode.Uri): string {
  return workspaceLocation(uri)?.relative ?? path.basename(uri.fsPath);
}

/** `fsPath` → 规范化真实路径；解析失败（文件不存在等）返回 `undefined`，绝不抛错。 */
function canonicalPathOf(fsPath: string): string | undefined {
  try {
    return realpathSync.native(fsPath);
  } catch {
    return undefined;
  }
}

/** 候选文件 glob（与 `core/fuzzy.ts` 的 `CANDIDATE_EXTENSIONS` 保持一致）。 */
const INCLUDE_GLOB = '**/*.{cpp,h,hpp,c,hh,cc,cxx,ts,tsx,js,jsx,py,go,ets}';
/** 扫描排除的目录。与 `core/fuzzy.ts` 的二次兜底同向。 */
const EXCLUDE_GLOB = '**/{node_modules,build,out,.git,dist,release,target,.cache}/**';

/** 送给模型的输出上限。只要求 5 个 id，200 token 足够并留出 JSON 包装余量。 */
const FUZZY_MAX_OUTPUT_TOKENS = 200;

/** 模型挑选的时限（含客户端自身重试）。超时降级到本地排序。 */
const FUZZY_MODEL_TIMEOUT_MS = 12_000;

/** Collection is bounded even when a VS Code provider ignores cancellation. */
export const FUZZY_COLLECT_TIMEOUT_MS = 2500;
const DEFINITION_SIGNATURE_TIMEOUT_MS = 150;
const collectionResults = new WeakMap<FuzzyCandidate[], { timedOut: boolean; stage: string }>();

/** 扫描文件时的并发度：太高会同时打开很多文件句柄，太低又慢。 */
const FILE_SCAN_CONCURRENCY = 8;

/** 长句查询没有标识符时，避免把整个仓库的定义都当候选的上限倍率。 */
const LONG_QUERY_POOL_FACTOR = 4;

/** `vscode.SymbolKind` → 项目内 `kind` 字符串（`core/prompt/presets.ts` 的 KIND_NOUNS 认这套值）。 */
function buildSymbolKindNames(): Readonly<Record<number, string>> {
  return Object.freeze({
    [vscode.SymbolKind.Function]: 'function',
    [vscode.SymbolKind.Method]: 'method',
    [vscode.SymbolKind.Constructor]: 'method',
    [vscode.SymbolKind.Class]: 'class',
    [vscode.SymbolKind.Struct]: 'struct',
    [vscode.SymbolKind.Enum]: 'enum',
    [vscode.SymbolKind.EnumMember]: 'enumerator',
    [vscode.SymbolKind.Interface]: 'class',
    [vscode.SymbolKind.Namespace]: 'namespace',
    [vscode.SymbolKind.Module]: 'namespace',
    [vscode.SymbolKind.Variable]: 'constant',
    [vscode.SymbolKind.Constant]: 'constant',
    [vscode.SymbolKind.Field]: 'field',
    [vscode.SymbolKind.Property]: 'field',
    [vscode.SymbolKind.TypeParameter]: 'typedef',
  });
}

let symbolKindNames: Readonly<Record<number, string>> | null = null;

/**
 * 种类映射**懒建**而不是模块求值时就建。
 *
 * 原因：本模块在 `activate` 时被 import，任何宿主（包括单测里的假宿主）只要没提供
 * `vscode.SymbolKind` 就会在加载阶段崩溃，整个扩展起不来。懒建之后，只有真的要
 * 走符号 provider 分支时才读取它，代价是每个进程一次 `Object.freeze`。
 */
function symbolKindName(kind: number): string | undefined {
  // 极端宿主（如只实现了被测成员的假宿主）可能没有 `SymbolKind`：此时不必崩溃，
  // 按「未知符号」处理即可，跳转本身不依赖种类标签。
  if (vscode.SymbolKind === undefined) return undefined;
  symbolKindNames ??= buildSymbolKindNames();
  return symbolKindNames[kind];
}

/** 主流程需要的外部依赖（全部可注入，便于不启动 VS Code 时测命令层）。 */
export interface FuzzyDeps {
  /** Open the local parser only when validating an ambiguous scoped tag on selection. */
  syntax?: () => Promise<SyntaxHandle | null>;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  statusBar: Pick<StatusBar, 'set'>;
  /**
   * 可选的通知出口。不传时退回 `statusBar` + 信息框（命令行入口的老口径）；
   * 面板常驻输入框传入 `notify` 会让提示只出现在面板里，不再额外弹一条 toast。
   */
  notify?: (message: string) => void;
  /** 配额护栏；缺省不做额度判定（只在注入时检查并记账）。 */
  budget?: BudgetGuard;
  /**
   * 取一个可用的 `complete`。返回 `null` 表示没有 AI 连接，主流程降级为本地排序，
   * 不报错、不假装成功。
   */
  createComplete?: () => Promise<LlmClient['complete'] | null>;
  /**
   * 取按名字查定义的 tags 索引（`.codeindex/*.tags` 或 `.reading-index`）。
   *
   * 为什么需要这一路：另外四条来源在大仓里都可能整片落空——符号 provider 依赖
   * clangd 后台索引、`findFiles` 只抽前 400 个文件、当前文档扫描只看一个文件，
   * 而光标定义依赖语言服务本身可用。tags 是一条**纯本地的名字目录**：排序过的
   * 二进制搜（实测 `.reading-index/graphic` 2–6ms/次），即使 clangd 完全不可用
   * 也能把「这个函数定义在哪」答出来。
   *
   * 返回**一个或多个**索引：同一层里 `.reading-index/graphic`（只覆盖
   * `source/foundation/graphic/**`）与 `all`（全仓）是互补的，只查第一个会漏掉
   * graphic 之外的模块。调用方按序查，`path:line` 去重。
   *
   * 缺省（不传）时行为与改造前一致，只是少一个来源。
   */
  tagIndex?: (documentUri: vscode.Uri) => readonly TagIndex[] | null | undefined;
}

/**
 * 从编辑器选区/光标处取出查询文本。
 *
 * - 有选区：取选区全文（多行压成单行由调用方按需处理，这里只 trim）；
 * - 空选区：取光标处的词，正则与悬停共用 `adapters.ts` 的 `WORD_PATTERN`，
 *   保证「什么算一个符号」的口径一致；
 * - 两者都空：返回空串，由主流程提示用户先选中。
 *
 * 超过 `MAX_QUERY_CHARS` 时只取前若干字符（保留完整字符，不截断代理对）。
 */
export function queryTextFrom(document: vscode.TextDocument, selection: vscode.Selection): string {
  const raw = selection.isEmpty ? '' : document.getText(selection);
  const fallback = raw.trim() === ''
    ? document.getText(document.getWordRangeAtPosition(selection.active, WORD_PATTERN) ?? new vscode.Range(selection.active, selection.active))
    : raw;
  const trimmed = fallback.trim();
  return Array.from(trimmed).slice(0, MAX_QUERY_CHARS).join('');
}

/** 短查询：不超过 64 字符且不含空白（任务给定的本地优先阈值）。 */
export function isShortQuery(query: string): boolean {
  return query.length <= SHORT_QUERY_MAX_CHARS && !/\s/u.test(query);
}

type WorkspaceLocation = ReturnType<typeof workspaceLocation>;
type CandidateFile = Pick<FuzzyCandidate, 'path' | 'workspacePath' | 'targetUri'> & {
  fsPath: string;
  sameFile: boolean;
  sharedDirectoryDepth: number;
};
type DescribeFile = (uri: vscode.Uri, location: WorkspaceLocation) => CandidateFile;

function describeFilesFrom(activeUri: vscode.Uri | undefined, active: WorkspaceLocation): DescribeFile {
  const directories = active?.relative.split('/').slice(0, -1) ?? [];
  const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
  return (uri, location) => {
    const relative = location?.relative ?? path.basename(uri.fsPath);
    const sameRoot = active !== undefined && active.folder.uri.fsPath === location?.folder.uri.fsPath;
    let depth = active !== undefined && !sameRoot ? -1 : 0;
    if (sameRoot) {
      const parts = relative.split('/');
      while (depth < directories.length && depth < parts.length - 1 && directories[depth] === parts[depth]) depth++;
    }
    // 文件夹可以同名。序号沿用 VS Code 的工作区顺序，路径仍可独立打开。
    const workspacePath = multiRoot && location !== undefined
      ? `[${location.folder.index + 1}] ${location.folder.name}/${relative}`
      : undefined;
    return {
      path: relative,
      fsPath: uri.fsPath,
      targetUri: uri.toString(),
      workspacePath,
      // 没有活动文档时（面板里手输查询）所有候选一视同仁，不虚标「同文件」。
      sameFile: activeUri !== undefined
        && (uri.fsPath === activeUri.fsPath || (sameRoot && relative === active?.relative)),
      sharedDirectoryDepth: depth,
    };
  };
}

function lineKey(file: Pick<FuzzyCandidate, 'targetUri' | 'workspacePath' | 'path'>, line: number): string {
  return `${file.targetUri ?? file.workspacePath ?? file.path}:${line}`;
}

interface PoolCandidate {
  candidate: FuzzyCandidate;
  sameFile: boolean;
}

/**
 * 把扫描结果转成候选并放进候选池。返回池是否已满（由调用方决定是否提前停）。
 */
function pushScanResults(
  pool: Map<string, PoolCandidate>,
  defs: readonly ScannedDefinition[],
  file: CandidateFile,
  query: string,
  minScore: number,
): void {
  for (const def of defs) {
    const key = lineKey(file, def.line);
    const candidate: FuzzyCandidate = {
      ...file,
      id: `${key}:${def.column}`,
      name: def.name,
      kind: def.kind,
      line: def.line,
      column: def.column,
      signature: def.signature,
    };
    if (minScore > 0 && scoreCandidate(candidate, query) < minScore) continue;
    const existing = pool.get(key);
    if (existing !== undefined) {
      // 同 path:line 已有条目时保留先来的（符号 provider 的种类更可信），
      // 但补上同文件标记。
      if (file.sameFile) existing.sameFile = true;
      continue;
    }
    pool.set(key, { candidate, sameFile: file.sameFile });
  }
}

/** 池超过上限时压回「当前最优的 limit 条」，避免大仓库把内存撑爆。 */
function compactPool(pool: Map<string, PoolCandidate>, query: string, limit: number): void {
  if (pool.size <= limit * 4) return;
  const ranked = rankCandidates([...pool.values()].map((entry) => entry.candidate), query, limit);
  const keep = new Set(ranked.map((candidate) => lineKey(candidate, candidate.line)));
  for (const key of [...pool.keys()]) {
    if (!keep.has(key)) pool.delete(key);
  }
}

/** 把候选池转成最终列表（带同文件标记、排序、截断）。 */
function finalizePool(pool: Map<string, PoolCandidate>, query: string, limit: number): FuzzyCandidate[] {
  const candidates = [...pool.values()].map((entry) => (
    entry.sameFile ? { ...entry.candidate, sameFile: true } : entry.candidate
  ));
  // Local identity may contain a host name or absolute path. Model-facing IDs are per-query only.
  return rankCandidates(candidates, query, limit).map((candidate, i) => ({ ...candidate, id: String(i + 1) }));
}

/**
 * 读取符号 provider 的一条定义所在行的文本，作为「一行签名」。
 *
 * 只对符号 provider 的候选做（数量 ≤ `MAX_CANDIDATES`）；文件使用一个小缓存，
 * 读不到就退回 `容器名::名字`，绝不因为签名取不到而丢掉这条候选。
 */
async function symbolSignature(
  uri: vscode.Uri,
  line0: number,
  name: string,
  containerName: string,
  documents: Map<string, Promise<vscode.TextDocument | null>>,
): Promise<string> {
  const key = uri.toString();
  let pending = documents.get(key);
  if (pending === undefined) {
    pending = Promise.resolve(vscode.workspace.openTextDocument(uri)).catch(() => null);
    documents.set(key, pending);
  }
  const document = await pending;
  if (document !== null && line0 >= 0 && line0 < document.lineCount) {
    const text = document.lineAt(line0).text.trim();
    if (text !== '') return text.slice(0, 200);
  }
  return containerName !== '' ? `${containerName}::${name}` : name;
}

/**
 * 「跳到相关定义」的语义前置：先问语言服务「光标下这个符号的定义在哪」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么这一条必须是第一步
 * ─────────────────────────────────────────────────────────────────────────
 * 另外三个来源都是**按名字找**：工作区符号 provider 要 clangd 的后台索引建好、
 * `findFiles` 只取前 400 个文件（按字母序，`foundation/graphic` 常常一个都轮不到）、
 * 正则扫描只能看当前文件与那 400 个文件。而「跳到定义」这个命令最常见的用法是
 * **光标停在一个调用上**——此时 `textDocument/definition` 直接按 TU 解析（有
 * `compile_commands.json` 即可，不依赖后台索引），实测 2–3ms 就能给出精确位置，
 * 且跨文件、跨目录都成立。把它漏掉，就等于把最可靠的那条路关掉了。
 *
 * 对照实测（2026-12-02，L2 `rs_main_thread.cpp`）：
 * - 定义查询：`SetTransactionFlags`→2ms、`CheckAndUpdateTransactionIndex`→3ms、
 *   `RSUniRenderThread`→3ms，全部命中；
 * - 同一个时刻 `workspace/symbol` 在 clangd 重建索引期间返回 0ms 空数组——用户
 *   日志里三次 `command.gotoFuzzy` 全部因此「没有找到匹配的定义」。
 *
 * 只取**当前光标处**这一个词的解析结果，且只接受落在工作区内的 `file` scheme：
 * 这里要的是「用户明确指着的那个符号」，不是「所有可能相关的定义」。范围放宽到
 * 整个选区会引入一堆命中率不明的候选，反而稀释排序。
 */
async function pushDefinitionResults(
  pool: Map<string, PoolCandidate>,
  document: vscode.TextDocument,
  selection: vscode.Selection,
  describeFile: DescribeFile,
  signal: AbortSignal,
): Promise<boolean> {
  // 限定名的各段是不同的语义目标。选中完整名字时取末段，空选区时取光标所在段。
  let at = selection.active;
  if (!selection.isEmpty && selection.isSingleLine) {
    const selected = document.getText(selection);
    if (/^(?:\w+::)*~?\w+$/u.test(selected.trim())) {
      const trailing = selected.length - selected.trimEnd().length;
      at = selection.end.translate(0, -1 - trailing);
    }
  }
  const range = document.getWordRangeAtPosition(at, /~?\w+/);
  if (range === undefined || range === null) return false;
  const word = document.getText(range);
  if (word === '') return false;

  let results: unknown;
  try {
    results = await vscode.commands.executeCommand<unknown>(
      'vscode.executeDefinitionProvider',
      document.uri,
      range.start,
    );
  } catch {
    // 没有语言服务 / provider 抛错：这条路不可用，交给其余三个来源。
    return false;
  }
  if (signal.aborted || !Array.isArray(results)) return false;

  let added = false;
  for (const raw of results) {
    if (signal.aborted) break;
    const location = raw as { uri?: vscode.Uri; range?: vscode.Range } & {
      targetUri?: vscode.Uri;
      targetSelectionRange?: vscode.Range;
      targetRange?: vscode.Range;
    };
    const uri = location.uri ?? location.targetUri;
    const target = location.range ?? location.targetSelectionRange ?? location.targetRange;
    if (uri === undefined || target === undefined) continue;
    if (uri.scheme !== 'file' && uri.scheme !== 'vscode-remote') continue;
    const locationInfo = workspaceLocation(uri);
    if (locationInfo === undefined || !isCandidatePath(locationInfo.relative)) continue;
    const file = describeFile(uri, locationInfo);

    const line = target.start.line + 1;
    const column = target.start.character + 1;
    const key = lineKey(file, line);
    if (pool.has(key)) {
      // 正则扫描/符号 provider 已经收录了同一个位置：把那条标成权威，保留它的签名。
      const existing = pool.get(key);
      if (existing !== undefined) existing.candidate.pinned = true;
      added = true;
      continue;
    }
    // Keep the authoritative location before any optional document read can stall.
    const candidate: FuzzyCandidate = {
      ...file, id: `${key}:${column}`, name: word, kind: 'symbol', line, column,
      endColumn: target.end?.line === target.start.line ? target.end.character + 1 : undefined,
      signature: word, pinned: true,
    };
    pool.set(key, { candidate, sameFile: file.sameFile });
    let signatureTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const snapshot = await Promise.race([
        Promise.resolve(vscode.workspace.openTextDocument(uri)).then((targetDocument) => {
          const text = line - 1 < targetDocument.lineCount ? targetDocument.lineAt(line - 1).text : '';
          return { signature: text.trim().slice(0, 200),
            selectedText: candidate.endColumn === undefined ? '' : text.slice(column - 1, candidate.endColumn - 1) };
        }),
        new Promise<undefined>((resolve) => {
          signatureTimer = setTimeout(() => resolve(undefined), DEFINITION_SIGNATURE_TIMEOUT_MS);
        }),
      ]);
      if (!signal.aborted && snapshot?.signature) {
        candidate.signature = snapshot.signature;
        if (snapshot.selectedText) candidate.selectedText = snapshot.selectedText;
      }
    } catch {
      // Opening the chosen definition is deferred until the user selects it.
    } finally {
      if (signatureTimer !== undefined) clearTimeout(signatureTimer);
    }
    if (signal.aborted) return added;
    added = true;
  }
  return added;
}

/** 没有打开任何文档时，把 tags 来源按工作区根逐个问一遍并去重。 */
function workspaceTagIndexes(
  tagIndex: ((documentUri: vscode.Uri) => readonly TagIndex[] | null | undefined) | undefined,
): readonly TagIndex[] {
  if (tagIndex === undefined) return [];
  const seen = new Set<TagIndex>();
  const out: TagIndex[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    for (const index of tagIndex(folder.uri) ?? []) {
      if (seen.has(index)) continue;
      seen.add(index);
      out.push(index);
    }
  }
  return out;
}

/**
 * 按名字从 tags 索引里取定义（第五个来源，纯本地、不依赖语言服务）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么需要它
 * ─────────────────────────────────────────────────────────────────────────
 * 其余四个来源在大仓里都可能整片落空：符号 provider 依赖 clangd 后台索引重建完成、
 * `findFiles` 按字母序只抽前 400 个文件（`foundation/graphic` 常常一个都轮不到）、
 * 当前文档扫描只看一个文件、光标定义依赖语言服务本身可用。tags 索引是**按名字排好序
 * 的平面目录**，二分查找实测 2–6ms，即使 clangd 完全不可用也能把定义位置答出来。
 *
 * 查询词只取标识符 token（短查询就是它本身）：中文句子喂给索引只会拿到空结果，
 * 与符号 provider 的处理口径一致。每个名字最多取 `MAX_INDEX_CANDIDATES_PER_NAME`
 * 条，避免 `Instance` 这种 67 条定义的名字把池撑爆。
 *
 * 索引里的行号可能漂移（上游同步会让定义整体移动）。这里**不做纠偏**：纠偏要读源
 * 文件、在 ±200 行内找符号名，一次查询几十条候选会把 QuickPick 拖到秒级。行号漂移
 * 时用户看到的那一行已经包含符号名（索引行附近），跳过去仍然落在函数附近。
 *
 * 限定名查询（`UIAbility::OnBackground`）还有一道**作用域核验**：先按裸名查到
 * `OnBackground` 的全部条目，再只用 `scopedNameScore` 打分——作用域末段类名等于
 * `UIAbility` 的条目分数最高，其它类的同名方法只拿到最低一档。只在存在这样的
 * `scope::name` 结构时启用；普通短名（`ReadConfig`）没有 `::`，走原来的路径不变。
 */
function pushIndexResults(
  pool: Map<string, PoolCandidate>,
  indexes: readonly TagIndex[],
  query: string,
  short: boolean,
  describeFile: DescribeFile,
  minScore: number,
): void {
  // 短查询也要补限定名的后缀：光标停在 `RSMainThread::CheckAndUpdateTransactionIndex`
  // 上时，`WORD_PATTERN` 给出的是限定名，而索引里方法登记的是裸名 + `scope:` 字段。
  // 只查整串会 0 命中（真机 0.3.46 实测），补上后缀才能把这条定义捞出来。
  const names = short
    ? [query, ...qualifiedNameSuffixes(query)]
    : identifierTokens(query).flatMap((token) => [token, ...qualifiedNameSuffixes(token)]).slice(0, 6);
  // 限定名查询里「类名::方法名」这一段可以用来核对作用域；普通名字没有，保持原样。
  const scoped = short && query.includes('::');
  const seenNames = new Set<string>();
  for (const name of names) {
    if (name === '' || seenNames.has(name)) continue;
    seenNames.add(name);
    let taken = 0;
    const seen = new Set<string>();
    for (const index of indexes) {
      if (taken >= MAX_INDEX_CANDIDATES_PER_NAME) break;
      let entries;
      try {
        entries = index.findDefinitions(name);
      } catch {
        // 索引读失败（文件被删/权限）：少一个来源，不影响其余路径。
        continue;
      }
      for (const entry of entries) {
        if (taken >= MAX_INDEX_CANDIDATES_PER_NAME) break;
        // 多个索引之间会有重叠（all 覆盖 graphic 的全部内容），按 file:line 去重。
        const dedupKey = `${entry.file}:${String(entry.line)}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        // 相对路径的索引（`.reading-index`）在 `createTagIndex` 里已经折成绝对路径。
        if (!path.isAbsolute(entry.file)) continue;
        const uri = vscode.Uri.file(entry.file);
        const location = workspaceLocation(uri);
        if (location === undefined || !isCandidatePath(location.relative)) continue;
        const file = describeFile(uri, location);
        if (entry.line <= 0) continue;
        // 限定名查询只保留作用域能对上的同名条目：`UIAbility::OnBackground` 不该把
        // 「其它类里的 OnBackground」也塞进候选池（全仓 68 条同名定义会把列表淹掉）。
        // 作用域为空（函数、宏）的条目在限定名查询下同样不是目标，一并跳过。
        if (scoped && scopedNameScore(entry.scope ?? '', entry.name, query) === 0) continue;
        const key = lineKey(file, entry.line);
        const candidate: FuzzyCandidate = {
          ...file,
          id: `${key}:1`,
          name: entry.name,
          kind: ctagsKindName(entry.kind, file.path),
          line: entry.line,
          column: 1,
          signature: entry.scope === null || entry.name.includes('::') ? entry.name : `${entry.scope}::${entry.name}`,
          fromTagIndex: true,
          scope: entry.scope,
        };
        if (minScore > 0 && scoreCandidate(candidate, query) < minScore) continue;
        if (!pool.has(key)) pool.set(key, { candidate, sameFile: candidate.sameFile === true });
        taken += 1;
      }
    }
  }
}

/**
 * 收集候选。
 *
 * 顺序：**光标处的定义**（语言服务，语义最准）→ 当前文档 → 工作区符号 provider →
 * `findFiles` 列出的源文件并扫描。当前文档先于文件扫描，保证用户正在看的文件里的
 * 定义一定在候选池里（即使它不在工作区文件夹内）。`signal` 在文件之间与符号查询
 * 之间被检查，取消时立即返回已收集到的部分。
 *
 * 返回已经按 `query` 排序、去重并截断到 `min(limit, MAX_CANDIDATES)` 的候选；
 * 短查询只保留本地打分为正的条目（避免 QuickPick 里出现一堆 0 分噪声）；长句
 * 保留低分条目供模型参考，但池大小仍有上限。
 */
export async function collectCandidates(
  document: vscode.TextDocument,
  selection: vscode.Selection,
  limit: number = MAX_CANDIDATES,
  parentSignal: AbortSignal = new AbortController().signal,
  /** 可选的 tags 索引来源（第五个候选来源）；缺省时行为与改造前一致。 */
  options: { tagIndex?: (documentUri: vscode.Uri) => readonly TagIndex[] | null | undefined } = {},
): Promise<FuzzyCandidate[]> {
  return await collectCandidatesForQuery(
    queryTextFrom(document, selection),
    document,
    { ...options, selection },
    limit,
    parentSignal,
  );
}

/**
 * 按**给定查询**收集候选（不依赖光标词，供面板常驻输入框使用）。
 *
 * 与 `collectCandidates` 共用全部来源，只把「查询从哪来」拆开：
 * - `document` 存在时，当前文档的扫描仍然生效（用户正看着的文件优先）；
 * - `selection` 缺省表示**不把光标词标记为 pinned**——查询是用户手输的，不是语言
 *   服务对光标处符号的语义解析，把它排到最前会让结果看起来「肯定对」。
 *
 * 空查询返回空数组，由调用方提示「请输入要查找的符号或一句话」。
 */
export async function collectCandidatesForQuery(
  rawQuery: string,
  document: vscode.TextDocument | undefined,
  options: {
    selection?: vscode.Selection;
    tagIndex?: (documentUri: vscode.Uri) => readonly TagIndex[] | null | undefined;
  } = {},
  limit: number = MAX_CANDIDATES,
  parentSignal: AbortSignal = new AbortController().signal,
): Promise<FuzzyCandidate[]> {
  const cap = Math.max(0, Math.min(Math.floor(limit), MAX_CANDIDATES));
  if (cap === 0 || parentSignal.aborted) return [];

  const query = normalizeQuery(rawQuery);
  if (query === '') return [];
  const short = isShortQuery(query);
  const minScore = short ? Number.EPSILON : 0;
  // 没有当前文档时（面板里手输查询，而编辑器一个文件都没开），仍要能按名字查
  // tags / 符号 provider，因此不能因为 `document === undefined` 就整条放弃。
  const active = document === undefined ? undefined : workspaceLocation(document.uri);
  const describeFile = describeFilesFrom(document?.uri, active);

  const pool = new Map<string, PoolCandidate>();
  // 当前文档：直接使用已打开的内容，避免再读一次磁盘。
  if (document !== undefined) {
    const current = describeFile(document.uri, active);
    if (isCandidatePath(current.path)) {
      pushScanResults(
        pool,
        scanDefinitions(document.getText(), current.path),
        current,
        query,
        minScore,
      );
    }
  }

  const controller = new AbortController();
  const signal = AbortSignal.any([parentSignal, controller.signal]);
  let stage = 'local';
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<void>((resolve) => {
    onAbort = () => { controller.abort(); resolve(); };
    parentSignal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      resolve();
    }, FUZZY_COLLECT_TIMEOUT_MS);
  });
  const collect = async () => {
    // 光标处的定义按语义匹配，标记 pinned 后尽快返回，不等待全仓扫描。
    //
    // `minScore` 只作用于扫描/符号 provider 收进来的
    // 候选，而这一条是在过滤之前入库的，所以哪怕中文查询给所有符号都打 0 分，它也不会
    // 被短查询的过滤规则误删。`rankCandidates` 再把 `pinned` 提到最前。
    //
    // 面板常驻输入框没有选区：查询是手输的，光标词与它无关，调用方就不传
    // `selection`，这一路整体跳过（否则「光标恰好停在别的符号上」会把无关定义标成权威）。
    if (document !== undefined && options.selection !== undefined) {
      stage = 'definition';
      await pushDefinitionResults(pool, document, options.selection, describeFile, signal);
      if (signal.aborted) return;
    }

    // tags 索引：纯本地的名字目录，排在符号 provider 之前。它不依赖 clangd 后台
    // 索引（重建期间符号 provider 会 0ms 返回空），在 `L2` 这种大仓里是唯一稳定
    // 可用的按名字来源。
    //
    // 文档缺省时（没开任何编辑器）没有 `Uri` 可交给来源解析，直接问所有工作区根；
    // 有文档时按它所在根取（多根工作区里这才是用户正在看的那份索引）。
    const tagIndexes = document !== undefined
      ? (options.tagIndex?.(document.uri) ?? [])
      : workspaceTagIndexes(options.tagIndex);
    if (tagIndexes.length > 0 && !signal.aborted) {
      pushIndexResults(pool, tagIndexes, query, short, describeFile, minScore);
      compactPool(pool, query, cap);
    }

    // An exact semantic location is immediately useful; never wait for a whole-tree scan.
    if ([...pool.values()].some((entry) => entry.candidate.pinned === true)) return;

    // 工作区符号 provider。长句用句中的标识符分别查询；没有标识符就跳过
    // （整句喂给 provider 只会拿到空结果，白跑一次命令）。
    const providerQueries = short ? [query] : identifierTokens(query).slice(0, 3);
    const documents = new Map<string, Promise<vscode.TextDocument | null>>();
    for (const providerQuery of providerQueries) {
      if (signal.aborted) break;
      let symbols: vscode.SymbolInformation[] | undefined;
      try {
        stage = 'workspace-symbols';
        symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
          'vscode.executeWorkspaceSymbolProvider',
          providerQuery,
        );
      } catch {
        // 没有语言服务 / provider 抛错：少一个来源，不影响其余路径。
        symbols = undefined;
      }
      if (signal.aborted) return;
      if (symbols === undefined) continue;
      // 符号 provider 在大仓库里可能一次返回上百条（clangd 索引全量命中）。每条候选都要
      // `symbolSignature` 打开文档读一行，串行 await 会把 QuickPick 拖到几秒之后。这里与
      // 文件扫描同口径地用「池已满就停」加上限：短查询只看分数过关的，长句也只需前 cap 条。
      for (const symbol of symbols) {
        if (signal.aborted) break;
        if (pool.size >= cap * LONG_QUERY_POOL_FACTOR) break;
        const uri = symbol.location.uri;
        const file = describeFile(uri, workspaceLocation(uri));
        if (!isCandidatePath(file.path)) continue;
        const line = symbol.location.range.start.line + 1;
        const column = symbol.location.range.start.character + 1;
        const key = lineKey(file, line);
        stage = 'symbol-signature';
        const candidate: FuzzyCandidate = {
          ...file,
          id: `${key}:${column}`,
          name: symbol.name,
          kind: symbolKindName(symbol.kind) ?? 'symbol',
          line,
          column,
          signature: await symbolSignature(
            uri, line - 1, symbol.name, symbol.containerName ?? '', documents,
          ),
          // 符号 provider 的容器名就是限定名查询要匹配的作用域（`UIAbility` /
          // `OHOS::AbilityRuntime::UIAbility`），与 tags 的 `scope` 同一口径。
          ...(symbol.containerName === undefined || symbol.containerName === ''
            ? {}
            : { scope: symbol.containerName }),
        };
        if (signal.aborted) return;
        if (minScore > 0 && scoreCandidate(candidate, query) < minScore) continue;
        if (!pool.has(key)) pool.set(key, { candidate, sameFile: candidate.sameFile === true });
      }
      compactPool(pool, query, cap);
    }

    // 文件扫描。只扫工作区文件夹里的文件；没有工作区时当前文档已经在池里。
    //
    // 面板里手输查询时可能一个编辑器都没打开（`active === undefined`、`document`
    // 也缺省），这时文件扫描恰恰是最主要的兜底来源，不能因为「没有活动文档」就跳过；
    // 真正需要跳过的是「有活动文档但它落在所有工作区之外」——那样候选没有相对路径
    // 基准，扫出来的条目也会被 `workspaceLocation` 判为空。额外要求「表现出用户确实
    // 在看着某个工作区」：有活动文档、或根本没有活动文档但有工作区文件夹。
    const canScan = active !== undefined
      || (vscode.window.activeTextEditor === undefined
        && (vscode.workspace.workspaceFolders?.length ?? 0) > 0);
    if (canScan && !signal.aborted) {
      let uris: vscode.Uri[] = [];
      try {
        stage = 'find-files';
        uris = await vscode.workspace.findFiles(INCLUDE_GLOB, EXCLUDE_GLOB, MAX_SCANNED_FILES);
      } catch {
        uris = [];
      }
      if (signal.aborted) return;
      const scanPoolLimit = short ? cap : cap * LONG_QUERY_POOL_FACTOR;
      const files = uris.slice(0, MAX_SCANNED_FILES);

      for (let start = 0; start < files.length; start += FILE_SCAN_CONCURRENCY) {
        if (signal.aborted) break;
        const batch = files.slice(start, start + FILE_SCAN_CONCURRENCY);
        stage = 'read-files';
        const results = await Promise.all(batch.map(async (uri) => {
          const file = describeFile(uri, workspaceLocation(uri));
          if (!isCandidatePath(file.path)) return null;
          try {
            const bytes = await vscode.workspace.fs.readFile(uri);
            if (bytes.byteLength > MAX_FILE_BYTES) return null;
            return {
              file,
              text: new TextDecoder().decode(bytes),
            };
          } catch {
            // 读不到（二进制、权限、目录）就跳过这个文件，不中断整轮扫描。
            return null;
          }
        }));
        if (signal.aborted) return;
        for (const result of results) {
          if (result === null) continue;
          pushScanResults(
            pool,
            scanDefinitions(result.text, result.file.path),
            result.file,
            query,
            minScore,
          );
        }
        compactPool(pool, query, Math.min(cap, scanPoolLimit));
        // 短查询已经凑够候选时不必扫完所有文件：再扫也不会更好，只会更慢。
        if (short && pool.size >= cap) break;
      }
    }
  };
  try {
    // The race also releases callers when a provider never settles or ignores the signal.
    await Promise.race([collect(), interrupted]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) parentSignal.removeEventListener('abort', onAbort);
  }
  const result = parentSignal.aborted ? [] : finalizePool(pool, query, cap);
  collectionResults.set(result, { timedOut, stage });
  return result;
}

/** tags 的行号可能随源码编辑而漂移。只在用户选中候选时扫描附近的源码。 */
const REVEAL_DRIFT_WINDOW = 80;

export function candidateSelection(
  candidate: FuzzyCandidate, document: vscode.TextDocument,
  confirmOwner?: (qualified: string, row: number, column: number) => boolean,
): vscode.Range | undefined {
  if (document.lineCount <= 0) return undefined;
  const indexed = candidate.line - 1;
  const validRow = Number.isInteger(indexed) && indexed >= 0 && indexed < document.lineCount;
  if (!Number.isSafeInteger(indexed)) return undefined;
  const name = candidate.name.split('::').at(-1) || candidate.name;
  const column = (candidate.column ?? 1) - 1;
  const wordHits = (line: string) => [...stripStringsAndComments(line).matchAll(/~?[A-Za-z_$][\w$]*/gu)]
    .filter((m) => m[0] === name);

  if (validRow && !candidate.fromTagIndex) {
    const line = document.lineAt(indexed).text;
    // 语义 provider 可能解析别名 X 到 LongName；比较解析当时的目标而非调用处 X。
    if (candidate.pinned && line.trim().slice(0, 200) === candidate.signature
      && candidate.selectedText && candidate.endColumn !== undefined
      && line.slice(column, candidate.endColumn - 1) === candidate.selectedText
      && /^[~\w$]+$/u.test(candidate.selectedText)) {
      return new vscode.Range(indexed, column, indexed, candidate.endColumn - 1);
    }
    if (line.trim().slice(0, 200) === candidate.signature) {
      const hits = wordHits(line);
      const at = hits.find((hit) => hit.index === column) ?? (hits.length === 1 ? hits[0] : undefined);
      if (at) return new vscode.Range(indexed, at.index, indexed, at.index + name.length);
    }
  }

  const first = Math.max(0, indexed - REVEAL_DRIFT_WINDOW);
  const last = Math.min(document.lineCount - 1, indexed + REVEAL_DRIFT_WINDOW);
  if (last < first) return undefined;
  const lines = Array.from({ length: last - first + 1 }, (_, i) => document.lineAt(first + i).text);
  const qualified = candidate.name.includes('::') ? candidate.name : candidate.scope ? `${candidate.scope}::${candidate.name}` : undefined;
  const defs = scanDefinitions(lines.map(stripStringsAndComments).join('\n'), candidate.path)
    .filter((def) => {
      if (def.name.split('::').at(-1) !== name) return false;
      if (qualified && def.name.includes('::') && qualified !== def.name && !qualified.endsWith('::' + def.name)) return false;
      if (qualified && candidate.fromTagIndex && qualified !== def.name
        && !confirmOwner?.(qualified, first + def.line - 1, def.column - 1 + def.name.length - name.length)) return false;
      return candidate.kind === 'symbol' || def.kind === candidate.kind
        || (['method', 'function'].includes(candidate.kind) && ['method', 'function'].includes(def.kind))
        || (candidate.kind === 'struct' && def.kind === 'class');
    });
  // 有原始源码签名时，只接受原签名。原来的行若被另一个同名重载占用，不能用行号猜。
  // tags 和缺少源码的语义候选只知道名字，才使用索引行或唯一候选纠偏。
  const exactSignature = defs.filter(d => lines[d.line - 1]?.trim().slice(0, 200) === candidate.signature);
  const hasSourceSignature = !candidate.fromTagIndex && candidate.signature !== candidate.name
    && candidate.signature !== name && candidate.signature !== qualified;
  const best = exactSignature.length === 1 ? exactSignature[0]
    : hasSourceSignature ? undefined
      : defs.find(d => first + d.line - 1 === indexed) ?? (defs.length === 1 ? defs[0] : undefined);
  if (best) {
    const row = first + best.line - 1;
    const start = best.column - 1 + best.name.length - name.length;
    return new vscode.Range(row, start, row, start + name.length);
  }

  // 字段 / 枚举等缺 scanner。仅在原行或窗口中唯一且像声明的行定位，不选最近的使用处。
  if (!['field', 'constant', 'enumerator', 'typedef', 'union', 'symbol'].includes(candidate.kind)) return undefined;
  const declarations: vscode.Range[] = [];
  for (let row = first; row <= last; row++) {
    const text = lines[row - first] ?? '';
    if (hasSourceSignature && text.trim().slice(0, 200) !== candidate.signature) continue;
    const code = stripStringsAndComments(text);
    for (const hit of wordHits(code)) {
      const prefix = code.slice(0, hit.index);
      if (/\b(?:return|if|while|for|switch|case|throw)\b/u.test(prefix) || /(?:->|\.)\s*$/u.test(prefix)) continue;
      // Cheap, conservative fallback for names the definition scanner does not cover.
      const before = prefix.split(/[;{}]/u).at(-1) ?? '';
      if (!(/^\s*(?:[\w:<>]+[\s*&]+)+$/u.test(before)
        || (candidate.kind === 'enumerator' && !before.trim() && /^\s*(?:[,}=]|$)/u.test(code.slice(hit.index + name.length)))))
        continue;
      if (qualified && candidate.fromTagIndex && !confirmOwner?.(qualified, row, hit.index)) continue;
      const range = new vscode.Range(row, hit.index, row, hit.index + name.length);
      if (row === indexed) return range;
      declarations.push(range);
    }
  }
  return declarations.length === 1 ? declarations[0] : undefined;
}

/** 用等长空格遮盖字符串与行注释，保留原始 UTF-16 列号。 */
export function stripStringsAndComments(text: string): string {
  return text.replace(/"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|\/\/.*$/gu, (match) => ' '.repeat(match.length));
}

/** 打开候选所在文件并把光标放到定义处（借鉴 `call-hierarchy.ts` 的 `revealCallLocation`）。 */
async function revealCandidate(candidate: FuzzyCandidate, signal: AbortSignal, getSyntax: FuzzyDeps['syntax']): Promise<boolean> {
  const uri = candidate.targetUri ? vscode.Uri.parse(candidate.targetUri)
    : candidate.fsPath && path.isAbsolute(candidate.fsPath) ? vscode.Uri.file(candidate.fsPath) : undefined;
  if (!uri) return false;
  const document = await vscode.workspace.openTextDocument(uri);
  if (signal.aborted) return false;
  // Inline C++ methods often have a bare name. A nearby match is not evidence of its owner.
  let needsOwner = false;
  let selection = candidateSelection(candidate, document, () => { needsOwner = true; return false; });
  if (!selection && needsOwner && getSyntax) {
    const syntax = await getSyntax();
    if (signal.aborted || !syntax) return false;
    const source = document.getText();
    if (source.length > MAX_FILE_BYTES) return false;
    const tree = syntax.parse(source, candidate.path);
    if (tree) {
      try {
        selection = candidateSelection(candidate, document, (qualified, row, column) => {
          const symbol = findSymbolAt(tree.rootNode, source, row + 1, column);
          return !!symbol?.scope && `${symbol.scope}::${symbol.name}` === qualified;
        });
      } finally { tree.delete(); }
    }
  }
  if (!selection || signal.aborted) return false;
  const editor = await vscode.window.showTextDocument(document, { preview: false, selection });
  if (signal.aborted) return false;
  editor.revealRange(selection, vscode.TextEditorRevealType.InCenter);
  return true;
}

/** QuickPick 的一项。 */
interface FuzzyPickItem extends vscode.QuickPickItem {
  candidate: FuzzyCandidate;
}

/**
 * 把候选映射成 QuickPick 条目：名字 + `path:line` + 一行签名。
 *
 * 权威定义（`pinned`，光标下那个符号解析出来的位置）在描述前缀一个标记：它是
 * 用户按这个命令时**最可能想要的那一条**，而列表里其他条目可能同名、同前缀、
 * 甚至行号更靠前。不标出来的话，用户得逐条比对 `path:line` 才知道第一条是
 * 语言服务给的。
 */
function toPickItems(candidates: readonly FuzzyCandidate[]): FuzzyPickItem[] {
  const labelOf = (candidate: FuzzyCandidate) => `${candidate.workspacePath ?? candidate.path}:${candidate.line}`;
  const counts = new Map<string, number>();
  for (const candidate of candidates) counts.set(labelOf(candidate), (counts.get(labelOf(candidate)) ?? 0) + 1);
  return candidates.map((candidate) => {
    const short = labelOf(candidate);
    // Use each target URI only in the local UI when the usual display paths collide.
    const where = (counts.get(short) ?? 0) > 1 && candidate.targetUri ? `${candidate.targetUri}:${candidate.line}` : short;
    return {
      label: candidate.name,
      description: `${candidate.pinned === true ? '$(symbol-method) 当前光标处 · ' : ''}${where}`,
      detail: candidate.signature, candidate,
    };
  });
}

/** 失败路径的统一提示（状态栏 + 一条信息框；命令显式触发，不怕一次 toast）。 */
function notify(deps: FuzzyDeps, message: string): void {
  if (deps.notify !== undefined) {
    deps.notify(message);
    return;
  }
  deps.statusBar.set('offline', message);
  void vscode.window.showInformationMessage(`Hover AI · ${message}`);
}

/**
 * 长句查询走模型挑选：本地取前 `PROMPT_CANDIDATE_LIMIT` 条，让模型回传 id。
 *
 * 任何失败（没有 AI 连接、额度用完、网关错误、模型输出无有效 id）都**返回本地
 * 排序结果**并给一句中文提示，绝不抛异常——用户按了命令总能看到 QuickPick 或
 * 明确的提示。
 */
async function pickWithModel(
  deps: FuzzyDeps,
  query: string,
  candidates: readonly FuzzyCandidate[],
  signal: AbortSignal,
): Promise<FuzzyCandidate[]> {
  const local = rankCandidates(candidates, query, PROMPT_CANDIDATE_LIMIT);
  if (deps.createComplete === undefined) {
    notify(deps, '未配置 AI 连接，已按本地匹配结果排序。');
    return local;
  }

  let complete: LlmClient['complete'] | null;
  try {
    complete = await deps.createComplete();
  } catch (err) {
    deps.logger.warn('command.gotoFuzzy.token-failed', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    complete = null;
  }
  if (signal.aborted) return local;
  if (complete === null) {
    notify(deps, '未配置 AI 连接，已按本地匹配结果排序。');
    return local;
  }

  if (deps.budget !== undefined) {
    const verdict = deps.budget.check('interactive');
    if (!verdict.allowed) {
      notify(deps, budgetBlockedMessage(verdict));
      return local;
    }
  }

  const prompt = buildFuzzyPrompt(query, local);
  const allowed = local.map((candidate) => candidate.id);
  const byId = new Map(local.map((candidate) => [candidate.id, candidate]));

  let raw: string;
  try {
    // 记账点与既有口径一致：判定通过、马上要发请求时才记。
    deps.budget?.record('interactive');
    const result = await complete({
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      layerId: 'L4',
      maxTokens: FUZZY_MAX_OUTPUT_TOKENS,
      temperature: 0,
      jsonMode: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(FUZZY_MODEL_TIMEOUT_MS)]),
    });
    raw = result.text;
  } catch (err) {
    if (signal.aborted) return local;
    deps.logger.warn('command.gotoFuzzy.model-failed', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    notify(deps, 'AI 挑选失败，已改用本地排序结果。');
    return local;
  }

  if (signal.aborted) return local;
  const picks = parsePicks(raw, allowed);
  if (picks.length === 0) {
    notify(deps, 'AI 没有返回有效候选，已改用本地排序结果。');
    return local;
  }
  const chosen = picks.flatMap((id) => {
    const candidate = byId.get(id);
    return candidate === undefined ? [] : [candidate];
  });
  if (chosen.length === 0) return local;
  deps.logger.info('command.gotoFuzzy.modelPicks', { picks: chosen.length, candidates: local.length });
  // 模型选的在前，本地其余候选在后：用户仍能滚动到模型没选但本地相关的条目。
  const chosenIds = new Set(chosen.map((candidate) => candidate.id));
  return [...chosen, ...local.filter((candidate) => !chosenIds.has(candidate.id))];
}

/**
 * 模糊跳转主流程。
 *
 * 1. 取选区/光标词；空 → 提示「请先选中一个符号或一句话」。
 * 2. 收集候选（数量与扫描文件数均有硬上限）。
 * 3. 短查询：本地排序后直接 QuickPick，**不调模型**。
 * 4. 长句：本地取前 30 条，调一次模型挑 5 个，再 QuickPick。
 * 5. 选中后打开文件并定位到定义。
 *
 * 所有失败路径只写中文提示，不抛异常；额度判定与记账走 `BudgetGuard` 的
 * 既有口径（`check` 在发请求前、`record` 在真正发出时）。
 */
export async function gotoFuzzy(deps: FuzzyDeps): Promise<void> {
  const started = Date.now();
  const elapsedMs = () => Date.now() - started;
  deps.logger.info('command.gotoFuzzy.start', {});
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined) {
    deps.logger.info('command.gotoFuzzy.cancel', { stage: 'editor', reason: 'no-editor', elapsedMs: elapsedMs() });
    notify(deps, '当前没有打开的编辑器，无法模糊跳转。');
    return;
  }
  const query = queryTextFrom(editor.document, editor.selection);
  if (query === '') {
    deps.logger.info('command.gotoFuzzy.cancel', { stage: 'query', reason: 'empty-query', elapsedMs: elapsedMs() });
    notify(deps, '请先选中一个符号或一句话。');
    return;
  }
  await gotoDefinitionForQuery(query, deps, {
    document: editor.document,
    selection: editor.selection,
    started,
  });
}

/**
 * 面板常驻输入框的跳转入口：按**用户手输的查询**查定义并跳转。
 *
 * 与 `gotoFuzzy` 的区别只有查询来源——它不读光标词、不要求当前编辑器有选区，
 * 因此面板在「什么都没选中」时也能用。收集候选时 `selection` 传 `undefined`：
 * 查询不是语言服务对光标处符号的解析，不该被标成 `pinned`（那条标记会让结果
 * 看起来「肯定对」）。当前活动文档仍然参与扫描（用户正看着的文件优先）。
 *
 * 返回值只用于测试与日志区分「用户取消 / 没有候选 / 已跳转」；不抛异常。
 */
export async function gotoDefinitionForQuery(
  rawQuery: string,
  deps: FuzzyDeps,
  options: { document?: vscode.TextDocument; selection?: vscode.Selection; started?: number; signal?: AbortSignal } = {},
): Promise<'picked' | 'cancelled' | 'empty' | 'failed'> {
  const signal = options.signal ?? new AbortController().signal;
  if (signal.aborted) return 'cancelled';
  const started = options.started ?? Date.now();
  const elapsedMs = () => Date.now() - started;
  const query = normalizeQuery(rawQuery);
  if (query === '') {
    deps.logger.info('command.gotoFuzzy.cancel', { stage: 'query', reason: 'empty-query', elapsedMs: elapsedMs() });
    notify(deps, '请输入要查找的符号或一句话。');
    return 'cancelled';
  }

  let candidates: FuzzyCandidate[];
  try {
    candidates = await collectCandidatesForQuery(
      query,
      options.document,
      { ...(options.selection === undefined ? {} : { selection: options.selection }), tagIndex: deps.tagIndex },
      MAX_CANDIDATES,
      signal,
    );
  } catch (error) {
    if (signal.aborted) return 'cancelled';
    deps.logger.warn('command.gotoFuzzy.collect-failed', {
      elapsedMs: elapsedMs(), errorName: error instanceof Error ? error.name : 'unknown',
    });
    notify(deps, '查找定义失败，请换一个符号名后重试。');
    return 'failed';
  }
  if (signal.aborted) return 'cancelled';
  const collection = collectionResults.get(candidates);
  if (collection?.timedOut) {
    deps.logger.warn('command.gotoFuzzy.timeout', { stage: collection.stage, elapsedMs: elapsedMs(), candidates: candidates.length });
  }
  deps.logger.info('command.gotoFuzzy.collect-ready', { elapsedMs: elapsedMs(), candidates: candidates.length, timedOut: collection?.timedOut === true });
  if (candidates.length === 0) {
    notify(deps, collection?.timedOut
      ? '查找定义已超时，语言服务或文件搜索尚未返回。请等待索引就绪后重试，或输入更具体的符号名。'
      : '没有找到匹配的定义。请换一个更具体的符号名，或确认工作区里有源码与符号索引。');
    deps.logger.warn('command.gotoFuzzy.no-candidates', {
      queryChars: query.length, short: isShortQuery(query), elapsedMs: elapsedMs(),
      definitionProvider: 'empty-or-unavailable',
    });
    return 'empty';
  }
  const pinned = candidates.filter((candidate) => candidate.pinned === true).length;
  deps.logger.info('command.gotoFuzzy.candidates', {
    queryChars: query.length, short: isShortQuery(query), candidates: candidates.length,
    pinned, fromSelection: options.selection !== undefined, elapsedMs: elapsedMs(),
  });

  // Semantic answers and partial results should be usable without an additional AI round.
  const ordered = isShortQuery(query) || pinned > 0 || collection?.timedOut === true
    ? rankCandidates(candidates, query, MAX_CANDIDATES)
    : await pickWithModel(deps, query, candidates, signal);
  if (signal.aborted) return 'cancelled';
  if (ordered.length === 0) {
    notify(deps, '没有找到匹配的定义。请换一个更具体的符号名或换一种说法。');
    deps.logger.info('command.gotoFuzzy.cancel', { stage: 'ranking', reason: 'no-candidates', elapsedMs: elapsedMs() });
    return 'empty';
  }

  const cancel = options.signal ? new vscode.CancellationTokenSource() : undefined;
  const onAbortPick = () => cancel?.cancel();
  signal.addEventListener('abort', onAbortPick, { once: true });
  let picked: FuzzyPickItem | undefined;
  try {
    picked = await vscode.window.showQuickPick(toPickItems(ordered), {
      title: collection?.timedOut ? 'Hover AI · 跳转到定义（已取得的结果）' : 'Hover AI · 跳转到定义',
      placeHolder: query.length > 80 ? `${query.slice(0, 79)}…` : query,
      matchOnDescription: true, matchOnDetail: true, ignoreFocusOut: true,
    }, cancel?.token);
  } finally {
    signal.removeEventListener('abort', onAbortPick);
    cancel?.dispose();
  }
  if (signal.aborted || picked === undefined) {
    deps.logger.info('command.gotoFuzzy.cancel', { stage: 'quick-pick', reason: 'user', elapsedMs: elapsedMs() });
    return 'cancelled';
  }
  deps.logger.info('command.gotoFuzzy.selected', { path: picked.candidate.path, line: picked.candidate.line, elapsedMs: elapsedMs() });
  try {
    if (!(await revealCandidate(picked.candidate, signal, deps.syntax))) {
      if (signal.aborted) return 'cancelled';
      notify(deps, '无法确认该定义的位置，没有跳转。请刷新索引或重新搜索。');
      return 'failed';
    }
    deps.logger.info('command.gotoFuzzy.goto', {
      path: picked.candidate.path, line: picked.candidate.line, kind: picked.candidate.kind, elapsedMs: elapsedMs(),
    });
    return 'picked';
  } catch (error) {
    if (signal.aborted) return 'cancelled';
    deps.logger.warn('command.gotoFuzzy.reveal-failed', {
      path: picked.candidate.path, line: picked.candidate.line,
      errorName: error instanceof Error ? error.name : 'unknown', elapsedMs: elapsedMs(),
    });
    notify(deps, '打开定义位置失败，文件可能已被移动或删除。');
    return 'failed';
  }
}
