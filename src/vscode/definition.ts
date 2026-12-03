/**
 * clangd（语言服务）能提供给悬停的两项事实：定义在哪、悬停的到底是哪个符号。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么需要这个文件
 * ─────────────────────────────────────────────────────────────────────────
 * 悬停此前完全不用语言服务：取词靠正则（`WORD_PATTERN`）、符号正文给的是
 * 「文件里这一行」而不是「定义所在的那一行」，读者从卡片上看不出这个函数定义在
 * 哪个文件。本文件只补两件事，且都坚持「失败即没有」：
 *
 * 1. `resolveDefinition`：一次定义查询，**整次调用硬超时 150ms**（查定义与读目标行
 *    共用同一个截止时间，不是各给 150ms），结果必须过三道校验
 *    （`file` scheme、在当前工作区、目标行文本真的含这个符号名）才返回。任一不满足
 *    返回 `null`——宁可没有「定义位置」，也不给读者一个指错地方的链接。超时/异常
 *    一律静默：悬停是高频道具，慢或报错都会比「少一行信息」更糟。
 * 2. `resolveHoverSymbolRange`：用文档符号树纠正悬停的符号范围与名字，让
 *    `Class::method` 这类被正则整段吞掉的词只落在方法本身；查不到就回落正则，
 *    没有语言服务时行为与改造前逐字节相同。
 *
 * 硬约束（设计上与实现上都不能破）：
 * - 只调用 `executeDefinitionProvider` / `executeDocumentSymbolProvider`，不引入
 *   LSP 客户端、不自己起 clangd 进程；
 * - 不为此多发任何网关请求——本文件只碰 vscode 的命令，与 LLM 无关；
 * - 不抛错：所有失败路径都返回 `null` / 回落，由调用方决定是否降级。
 */

import * as vscode from 'vscode';
import { anchorAt, type AnchorInDocument } from './anchor.ts';
import type { ClangdState, DefinitionLocation, DefinitionProbe } from '../core/types.ts';

export type { DefinitionLocation, DefinitionProbe };

/** clangd 扩展 id。调用层级与定义查询都只认这一家。 */
export const CLANGD_EXTENSION_ID = 'llvm-vs-code-extensions.vscode-clangd';

/**
 * clangd 是否**已激活**。
 *
 * 用 `isActive` 而不是「已安装」：扩展装上但尚未激活时，它不会响应
 * `executeDefinitionProvider` / `executeDocumentSymbolProvider`，此时发查询只会
 * 白等 150ms。这也是 `call-hierarchy.ts` 判断「调用层级为什么为空」的同一口径。
 *
 * 宿主没有 `extensions` 成员（单测桩、极简宿主）时按「没有」处理，绝不抛错。
 */
export function clangdActive(): boolean {
  try {
    const api = vscode.extensions as typeof vscode.extensions | undefined;
    return api?.getExtension(CLANGD_EXTENSION_ID)?.isActive === true;
  } catch {
    return false;
  }
}

/** 定义查询的默认超时（毫秒）。悬停高频，150ms 是上限而不是建议值。 */
export const DEFINITION_TIMEOUT_MS = 150;

/**
 * 编译数据库的候选文件名。
 *
 * `compile_commands.json` 是 clangd 的主来源；`.clangd` 是它的项目配置，可以在
 * `CompilationDatabase` 里指向别处的命令库。只看工作区根：`clangd` 自身的查找也
 * 从被打开文件的父目录向上走，但在悬停热路径上做向上遍历是拿性能开玩笑，根目录
 * 已经覆盖绝大多数真实工程。
 */
const COMPILE_DB_FILES: readonly string[] = ['compile_commands.json', '.clangd'];

/** 工作区根是否看起来能提供编译数据库。异常一律按「不能」处理。 */
export async function workspaceHasCompileDatabase(root: vscode.Uri): Promise<boolean> {
  for (const name of COMPILE_DB_FILES) {
    try {
      await vscode.workspace.fs.stat(vscode.Uri.joinPath(root, name));
      return true;
    } catch {
      // 不存在 / 无权限：继续看下一个候选。
    }
  }
  return false;
}

/**
 * 一次「定义位置」探测：查定义 + 给出 clangd 环节状态。
 *
 * 状态判定（顺序即优先级）：
 * 1. clangd 未激活 → `'unavailable'`，**不发起查询**（白等 150ms 没有意义）；
 * 2. 查到并校验通过 → `'ok'`（能查出定义，本身就证明语言服务在工作）；
 * 3. 查了但没拿到可用结果（空结果 / 多重定义 / 校验失败 / 超时 / 异常）：
 *    - 工作区根本没有编译数据库 → `'unavailable'`（不是「索引没就绪」，是「没有可索引的东西」）；
 *    - 有编译数据库 → `'timeout'`（索引还在建，或工程太大没能在 150ms 内答上来）。
 *
 * 编译数据库的 `stat` 与定义查询**并发**进行，不把磁盘探测加到 150ms 之上。
 * 永不抛出。
 */
export async function probeDefinition(
  document: vscode.TextDocument,
  position: vscode.Position,
  signal?: AbortSignal,
  timeoutMs: number = DEFINITION_TIMEOUT_MS,
): Promise<DefinitionProbe> {
  if (!clangdActive()) return { definition: null, clangd: 'unavailable' };
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  // 不在任何工作区内时**不发起查询**：定义查询的产物必须折算成「相对工作区根的路径」，
  // 没有工作区根就连这条材料都无法表达，查了也只能丢弃，白等一次 150ms。
  if (folder === undefined) return { definition: null, clangd: 'unavailable' };
  const [resolved, hasCompileDb] = await Promise.all([
    resolveDefinitionTarget(document, position, signal, timeoutMs),
    workspaceHasCompileDatabase(folder.uri).catch(() => false),
  ]);
  if (resolved !== null) {
    // URI 必须用**目标文件自己**的 `Uri`，不能用 `document` 所在 folder 重新拼：
    // 多根工作区里定义可能落在另一个根（`src/` 在 A 根、`include/` 在 B 根是常见布局），
    // 那时 `joinPath(A根, 'include/foo.h')` 会拼出一个不存在的地址。`path` 是相对
    // **目标所属**工作区根算的（`workspaceRelativePath`），只有目标自己的 `Uri`
    // 与它同源。失败时**不带** `uri` 键（不是 `uri: undefined`），下游因此只有一种
    // 「没有定义」形状。
    return { definition: resolved.definition, clangd: 'ok', uri: resolved.uri.toString() };
  }
  return { definition: null, clangd: hasCompileDb ? 'timeout' : 'unavailable' };
}

/** 文档符号查询的超时（毫秒）。与定义查询同档：两者都不该拖住卡片。 */
export const SYMBOL_RANGE_TIMEOUT_MS = 150;

/**
 * 给一个 Promise 套超时：到点返回 `null`，原 Promise 的后续结果**丢弃**。
 *
 * 为什么不用 `AbortController` 掐掉底层命令：`executeDefinitionProvider` 不接收
 * 信号，拿不到取消入口；这里能做的是「不再等它」。悬停调用方只关心 150ms 内有没有
 * 结果，晚到的结果没有可用场景（读者已经离开那个位置），因此直接丢弃是安全的；
 * 原 Promise 的 rejection 也被下面这层接住，不会产生 unhandled rejection。
 *
 * `timeoutMs <= 0` 时**立即**返回 `null`：调用方（`resolveDefinition` 的第二段）会用
 * 剩余预算调用它，预算耗尽时不该再起一个 0ms 定时器去抢同一微任务轮次。
 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  if (timeoutMs <= 0) {
    // 仍然挂一个处理者，避免原 Promise 之后 reject 时冒成 unhandled rejection。
    promise.catch(() => undefined);
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);
    // 定时器不拖住进程退出（测试与 CLI 环境尤其重要）。
    const maybeUnref = (timer as { unref?: () => void }).unref;
    if (typeof maybeUnref === 'function') maybeUnref.call(timer);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null); // 异常按「没有结果」处理，不向悬停抛
      },
    );
  });
}

/** 取消判定抽成函数：`signal?.aborted === true` 写两次会被 TS 的控制流当成恒假。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** `fsPath` → 相对工作区根的 POSIX 路径；不在任何工作区文件夹内返回 `null`。 */
function workspaceRelativePath(uri: vscode.Uri): string | null {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (folder === undefined) return null;
  const root = folder.uri.fsPath;
  const file = uri.fsPath;
  if (file === root) return '';
  const separator = root.includes('\\') ? '\\' : '/';
  const prefix = root.endsWith('/') || root.endsWith('\\') ? root : `${root}${separator}`;
  if (!file.startsWith(prefix)) return null;
  return file.slice(prefix.length).split('\\').join('/');
}

/** 定义查询的候选坐标：`Location` 与 `LocationLink` 的两种形状统一收成这一种。 */
interface LocationCandidate {
  uri: vscode.Uri;
  range: vscode.Range;
}

/** 从 `executeDefinitionProvider` 的返回里取出候选；任何不是 `Location`/`LocationLink` 的项直接跳过。 */
function locationCandidatesOf(results: unknown): LocationCandidate[] {
  if (!Array.isArray(results)) return [];
  const out: LocationCandidate[] = [];
  for (const entry of results) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as {
      targetUri?: unknown; targetRange?: unknown; targetSelectionRange?: unknown;
      uri?: unknown; range?: unknown;
    };
    if (record.targetUri !== undefined && record.targetUri !== null) {
      const range = record.targetSelectionRange ?? record.targetRange;
      if (range !== undefined && range !== null) {
        out.push({ uri: record.targetUri as vscode.Uri, range: range as vscode.Range });
      }
      continue;
    }
    if (record.uri !== undefined && record.uri !== null && record.range !== undefined && record.range !== null) {
      out.push({ uri: record.uri as vscode.Uri, range: record.range as vscode.Range });
    }
  }
  return out;
}

/** 取一行的文本；越界/异常返回 `null`。 */
function lineTextAt(document: vscode.TextDocument, line: number): string | null {
  try {
    if (!Number.isInteger(line) || line < 0 || line >= document.lineCount) return null;
    return document.lineAt(line).text;
  } catch {
    return null;
  }
}

/** 去掉限定名与指针/引用修饰，只留可作为「名字」比较的那个尾段。 */
function bareNameOf(word: string): string {
  const tail = word.slice(word.lastIndexOf('::') < 0 ? 0 : word.lastIndexOf('::') + 2);
  const cleaned = tail.replace(/^[*&]+/, '').replace(/[~()\s].*$/, '');
  return cleaned === '' ? tail : cleaned;
}

/** 目标行是否真的提到这个符号名。比较裸名，容忍 `void C::f(` 这种定义行。 */
function lineMentions(line: string, word: string): boolean {
  return line.includes(word) || line.includes(bareNameOf(word));
}

/** 目标行原文：trim 后最多 120 字符（超出补省略号，避免整行模板代码挤占 prompt）。 */
function snippetOf(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= 120 ? trimmed : `${trimmed.slice(0, 119)}…`;
}

/**
 * 查一次定义，带超时与三道校验。
 *
 * 校验的意义（少一道就会产生「指错地方的链接」）：
 * - **scheme 必须是 `file`**：虚拟文档（git diff、untitled）里的定义跳转会给出无法
 *   打开的 URI，拼进 prompt 只会误导模型；
 * - **必须落在当前工作区**：clangd 的合并索引偶尔会把另一个 CMake 工程的坐标挂到
 *   当前符号上（`call-hierarchy.ts` 已为此加过同样的门禁）；判据是目标文件**自己**
 *   属于某个工作区根（多根工作区里可以是另一个根，链接同样成立）；
 * - **目标行文本必须含这个符号名**：预处理宏让 clangd 的跳转整体偏移时，行号可能
 *   指向一段无关代码。名字对不上就当没查到。
 *
 * 任一校验失败、超时、异常 → `null`。绝不抛出：调用方是悬停路径，抛错等于卡片消失。
 */
export async function resolveDefinition(
  document: vscode.TextDocument,
  position: vscode.Position,
  signal?: AbortSignal,
  timeoutMs: number = DEFINITION_TIMEOUT_MS,
  word?: string | null,
): Promise<DefinitionLocation | null> {
  const resolved = await resolveDefinitionTarget(document, position, signal, timeoutMs, word);
  return resolved?.definition ?? null;
}

/** 校验通过的定义：给 prompt 的位置 + 目标文件**自己**的 `Uri`。 */
interface ResolvedDefinition {
  definition: DefinitionLocation;
  uri: vscode.Uri;
}

/**
 * `resolveDefinition` 的完整形态：除了位置，还带回目标文件的 `Uri`。
 *
 * 为什么分开：`probeDefinition` 要拼一个能点的链接，而链接必须用目标文件自己的
 * `Uri`。多根工作区里定义可能落在另一个根，用当前文档的 folder 重新拼会得到不存在
 * 的路径（`path` 是相对目标所属根算的，只有源头那个 `Uri` 与它同源）。
 * 对外只暴露位置的那一层保持原签名，所有既有调用点与单测不受影响。
 */
async function resolveDefinitionTarget(
  document: vscode.TextDocument,
  position: vscode.Position,
  signal?: AbortSignal,
  timeoutMs: number = DEFINITION_TIMEOUT_MS,
  word?: string | null,
): Promise<ResolvedDefinition | null> {
  if (isAborted(signal)) return null;
  // 整个函数共用**一个**截止时间，而不是每一步各给 150ms。
  //
  // 为什么：查定义与读目标文件是两次可能挂住的宿主调用，若各自套 150ms，最坏情况
  // 就是 300ms——超出「悬停不拖慢」的硬上限。这里把剩余预算传给第二段：第一步
  // 用掉 140ms 时，第二步只剩 10ms，总时长仍 ≤ `timeoutMs`。
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => Math.max(0, deadline - Date.now());
  try {
    const symbolWord = word ?? anchorAt(document, position)?.word ?? null;
    if (symbolWord === null || symbolWord === '') return null;
    const name = bareNameOf(symbolWord);

    const results = await withTimeout(
      Promise.resolve(vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
        'vscode.executeDefinitionProvider', document.uri, position,
      )) as Promise<(vscode.Location | vscode.LocationLink)[] | undefined>,
      remaining(),
    );
    if (results === null || isAborted(signal)) return null;

    // 同一次查询可能给出多份定义（重载、条件编译）。只有「恰好一处」时才有资格写进
    // prompt：多份说明这词本身有歧义，随便挑一处就是猜。
    const unique = new Map<string, LocationCandidate>();
    for (const candidate of locationCandidatesOf(results)) {
      if (candidate.uri.scheme !== 'file') continue;
      const start = candidate.range.start;
      unique.set(`${candidate.uri.toString()}|${start.line}|${start.character}`, candidate);
    }
    if (unique.size !== 1) return null;
    const only = unique.values().next().value;
    if (only === undefined) return null;

    const relative = workspaceRelativePath(only.uri);
    if (relative === null) return null;

    // 目标行校验要读目标文件。目标就是当前文档时直接用同一个 document，
    // 省一次 openTextDocument（高频路径上这一步是真实开销）。
    let targetDocument: vscode.TextDocument | null;
    if (only.uri.toString() === document.uri.toString()) {
      targetDocument = document;
    } else {
      const left = remaining();
      if (left <= 0) return null; // 预算已在定义查询里用完，不再追加等待
      targetDocument = await withTimeout(
        Promise.resolve(vscode.workspace.openTextDocument(only.uri)) as Promise<vscode.TextDocument>,
        left,
      );
    }
    if (targetDocument === null || isAborted(signal)) return null;

    const targetLine = only.range.start.line;
    const text = lineTextAt(targetDocument, targetLine);
    if (text === null || !lineMentions(text, name)) return null;

    const path = relative === '' ? only.uri.fsPath.split(/[\\/]/).pop() ?? '' : relative;
    return { definition: { path, line: targetLine + 1, snippet: snippetOf(text) }, uri: only.uri };
  } catch {
    // 任何宿主侧异常都按「没有定义信息」处理：悬停不能因此变成无响应。
    return null;
  }
}

/** 文档符号树的候选：只认 `DocumentSymbol`（带 `selectionRange` / `children`）。 */
interface SymbolNode {
  name: string;
  range: vscode.Range;
  selectionRange: vscode.Range;
  children: SymbolNode[];
}

/** 递归找「包含光标的最内层符号」：子节点优先，深度优先。 */
function innermostContaining(nodes: readonly SymbolNode[], position: vscode.Position): SymbolNode | null {
  for (const node of nodes) {
    if (!node.range.contains(position)) continue;
    const nested = innermostContaining(node.children, position);
    if (nested !== null) return nested;
    return node;
  }
  return null;
}

/** 把 `executeDocumentSymbolProvider` 的返回收成 `SymbolNode`；`SymbolInformation` 落空。 */
function symbolNodesOf(results: unknown): SymbolNode[] {
  if (!Array.isArray(results)) return [];
  const out: SymbolNode[] = [];
  for (const entry of results) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as {
      name?: unknown; range?: unknown; selectionRange?: unknown; children?: unknown;
    };
    if (typeof record.name !== 'string') continue;
    if (record.range === undefined || record.range === null) continue;
    if (record.selectionRange === undefined || record.selectionRange === null) continue;
    out.push({
      name: record.name,
      range: record.range as vscode.Range,
      selectionRange: record.selectionRange as vscode.Range,
      children: symbolNodesOf(record.children),
    });
  }
  return out;
}

/** 在光标处用精确名字取一次范围（仅当符号名是限定名的尾段时）。取不到返回 `null`。 */
function wordRangeOfName(
  document: vscode.TextDocument,
  position: vscode.Position,
  name: string,
): vscode.Range | null {
  try {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return document.getWordRangeAtPosition(position, new RegExp(escaped)) ?? null;
  } catch {
    return null;
  }
}

/**
 * 用文档符号纠正悬停的符号范围与名字。
 *
 * 解决的具体问题：`Application::init` 在正则口径下是一个整词，`Hover.range` 因此横跨
 * `Application::`；但读者把鼠标停在 `init` 上时，真正该被解释的符号是 `init`。
 * 取最内层符号的 `selectionRange` 与 `name` 之后，两个 provider 仍然共用同一个
 * `wordRange`（范围只在这里被换掉一次，仍然只有一个 `Range` 实例）。
 *
 * 查不到（没有符号提供者、超时、光标不在任何符号内）时返回 `null`，调用方保留
 * 正则结果——**没有 clangd 时行为与改造前逐字节相同**。异常同样返回 `null`。
 */
export async function resolveHoverSymbolRange(
  document: vscode.TextDocument,
  position: vscode.Position,
  timeoutMs: number = SYMBOL_RANGE_TIMEOUT_MS,
): Promise<AnchorInDocument | null> {
  try {
    const results = await withTimeout(
      Promise.resolve(vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>(
        'vscode.executeDocumentSymbolProvider', document.uri,
      )) as Promise<(vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined>,
      timeoutMs,
    );
    const nodes = symbolNodesOf(results);
    if (nodes.length === 0) return null;
    const hit = innermostContaining(nodes, position);
    if (hit === null) return null;

    // 符号名可能带 `Class::` 前缀；悬停的范围只取尾段（与正则整段吞词的观感一致）。
    const qualifier = hit.name.lastIndexOf('::');
    const tail = qualifier < 0 ? hit.name : hit.name.slice(qualifier + 2);
    if (tail === '') return null;
    // **光标必须落在符号的选中范围内**，否则不能采用这个符号。
    //
    // 反例（真实高频）：在函数体里悬停一次调用 `Application::init()` 时，文档符号树里
    // 「包含光标的最内层符号」是**外层函数**——它的 `range` 覆盖整个函数体，但
    // `selectionRange` 只覆盖声明处的函数名（在另一行）。只判 `range` 会把外层函数的
    // 声明范围交给 `Hover`：读者悬停 `init`，高亮却整个跳到另一行、指向另一个符号，
    // 连解释对象都错了。这种形状下文档符号帮不上忙（它描述声明，不描述使用点），
    // 回落正则才是对的。
    if (!hit.selectionRange.contains(position)) return null;
    const selectionText = document.getText(hit.selectionRange);
    // 提供者的选中范围与名字对不上：宁可不用（否则后续「目标行含该名」的校验会跟着错）。
    if (!selectionText.includes(tail)) return null;

    let wordRange = hit.selectionRange;
    if (selectionText !== tail) {
      // 选中范围把限定名也包进来了：在光标处按尾段再取一次窄范围。
      // 取不到（光标其实停在 `Class` 上）就整体放弃，回落正则的整词行为。
      const narrowed = wordRangeOfName(document, position, tail);
      if (narrowed === null) return null;
      wordRange = narrowed;
    }
    const word = document.getText(wordRange);
    if (word === '' || (word !== tail && !word.includes(tail) && !tail.includes(word))) return null;
    return { wordRange, word: tail };
  } catch {
    return null;
  }
}
