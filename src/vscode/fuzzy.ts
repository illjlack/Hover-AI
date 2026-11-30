/**
 * 模糊跳转的 vscode 层：收集候选、本地排序、模型挑选、QuickPick 跳转。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么候选只能这么来
 * ─────────────────────────────────────────────────────────────────────────
 * `@types/vscode@1.96` 没有 `findTextInFiles` / `TextSearch*`（2026-11-30 实测 0
 * 匹配），所以「全文搜」这条路走不通。候选由三个来源合并：
 *
 * 1. **工作区符号 provider**（`vscode.executeWorkspaceSymbolProvider`）：有 clangd
 *    时这是最好的来源，能拿到语言服务解析出的定义位置；没有 clangd 时返回空数组，
 *    只是少一个来源，不会报错。
 * 2. **`workspace.findFiles`** 列出候选源文件（C/C++ 与常见脚本语言），排除
 *    `node_modules`、`build`、`out`、`.git` 等目录；文件数硬上限
 *    `MAX_SCANNED_FILES`（400）。
 * 3. **文件内正则扫描**（`core/fuzzy.ts` 的 `scanDefinitions`），对每个文件用纯文本
 *    正则找定义行；单个文件最多 `MAX_DEFINITIONS_PER_FILE` 条。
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

import * as vscode from 'vscode';

import {
  MAX_CANDIDATES, MAX_FILE_BYTES, MAX_QUERY_CHARS, MAX_SCANNED_FILES, PROMPT_CANDIDATE_LIMIT,
  SHORT_QUERY_MAX_CHARS, identifierTokens, isCandidatePath, rankCandidates, scanDefinitions,
  scoreCandidate,
} from '../core/fuzzy.ts';
import type { FuzzyCandidate, ScannedDefinition } from '../core/fuzzy.ts';
import { parsePicks } from '../core/fuzzy.ts';
import { budgetBlockedMessage } from '../core/budget-port.ts';
import type { BudgetGuard } from '../core/budget-port.ts';
import type { LlmClient } from '../core/llm/client.ts';
import type { Logger } from '../core/log.ts';
import { buildFuzzyPrompt } from '../core/prompt/fuzzy.ts';
import { relativePathOf, WORD_PATTERN } from './adapters.ts';
import type { StatusBar } from './statusbar.ts';

/** 候选文件 glob（与 `core/fuzzy.ts` 的 `CANDIDATE_EXTENSIONS` 保持一致）。 */
const INCLUDE_GLOB = '**/*.{cpp,h,hpp,c,hh,cc,cxx,ts,tsx,js,jsx,py,go}';
/** 扫描排除的目录。与 `core/fuzzy.ts` 的二次兜底同向。 */
const EXCLUDE_GLOB = '**/{node_modules,build,out,.git,dist,release,target,.cache}/**';

/** 送给模型的输出上限。只要求 5 个 id，200 token 足够并留出 JSON 包装余量。 */
const FUZZY_MAX_OUTPUT_TOKENS = 200;

/** 模型挑选的时限（含客户端自身重试）。超时降级到本地排序。 */
const FUZZY_MODEL_TIMEOUT_MS = 12_000;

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
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  statusBar: Pick<StatusBar, 'set'>;
  /** 配额护栏；缺省不做额度判定（只在注入时检查并记账）。 */
  budget?: BudgetGuard;
  /**
   * 取一个可用的 `complete`。返回 `null` 表示没有 AI 连接，主流程降级为本地排序，
   * 不报错、不假装成功。
   */
  createComplete?: () => Promise<LlmClient['complete'] | null>;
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
  relativePath: string,
  fsPath: string,
  sameFile: boolean,
  query: string,
  minScore: number,
): void {
  for (const def of defs) {
    const candidate: FuzzyCandidate = {
      id: `${relativePath}:${def.line}:${def.column}`,
      name: def.name,
      kind: def.kind,
      path: relativePath,
      line: def.line,
      column: def.column,
      signature: def.signature,
      sameFile,
      fsPath,
    };
    if (minScore > 0 && scoreCandidate(candidate, query) < minScore) continue;
    const key = `${candidate.path}:${candidate.line}`;
    const existing = pool.get(key);
    if (existing !== undefined) {
      // 同 path:line 已有条目时保留先来的（符号 provider 的种类更可信），
      // 但补上同文件标记。
      if (sameFile) existing.sameFile = true;
      continue;
    }
    pool.set(key, { candidate, sameFile });
  }
}

/** 池超过上限时压回「当前最优的 limit 条」，避免大仓库把内存撑爆。 */
function compactPool(pool: Map<string, PoolCandidate>, query: string, limit: number): void {
  if (pool.size <= limit * 4) return;
  const ranked = rankCandidates([...pool.values()].map((entry) => entry.candidate), query, limit);
  const keep = new Set(ranked.map((candidate) => `${candidate.path}:${candidate.line}`));
  for (const key of [...pool.keys()]) {
    if (!keep.has(key)) pool.delete(key);
  }
}

/** 把候选池转成最终列表（带同文件标记、排序、截断）。 */
function finalizePool(pool: Map<string, PoolCandidate>, query: string, limit: number): FuzzyCandidate[] {
  const candidates = [...pool.values()].map((entry) => (
    entry.sameFile ? { ...entry.candidate, sameFile: true } : entry.candidate
  ));
  return rankCandidates(candidates, query, limit);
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
 * 收集候选。
 *
 * 顺序：当前文档 → 工作区符号 provider → `findFiles` 列出的源文件并扫描。
 * 当前文档先扫描，保证用户正在看的文件里的定义一定在候选池里（即使它不在
 * 工作区文件夹内）。`signal` 在文件之间与符号查询之间被检查，取消时立即返回
 * 已收集到的部分。
 *
 * 返回已经按 `query` 排序、去重并截断到 `min(limit, MAX_CANDIDATES)` 的候选；
 * 短查询只保留本地打分为正的条目（避免 QuickPick 里出现一堆 0 分噪声）；长句
 * 保留低分条目供模型参考，但池大小仍有上限。
 */
export async function collectCandidates(
  document: vscode.TextDocument,
  selection: vscode.Selection,
  limit: number = MAX_CANDIDATES,
  signal: AbortSignal = new AbortController().signal,
): Promise<FuzzyCandidate[]> {
  const cap = Math.max(0, Math.min(Math.floor(limit), MAX_CANDIDATES));
  if (cap === 0 || signal.aborted) return [];

  const query = queryTextFrom(document, selection);
  if (query === '') return [];
  const short = isShortQuery(query);
  const minScore = short ? Number.EPSILON : 0;
  const currentPath = relativePathOf(document.uri);

  const pool = new Map<string, PoolCandidate>();
  // 当前文档：直接使用已打开的内容，避免再读一次磁盘。
  if (isCandidatePath(currentPath)) {
    pushScanResults(
      pool,
      scanDefinitions(document.getText(), currentPath),
      currentPath,
      document.uri.fsPath,
      true,
      query,
      minScore,
    );
  }

  // 工作区符号 provider。长句用句中的标识符分别查询；没有标识符就跳过
  // （整句喂给 provider 只会拿到空结果，白跑一次命令）。
  const providerQueries = short ? [query] : identifierTokens(query).slice(0, 3);
  const documents = new Map<string, Promise<vscode.TextDocument | null>>();
  for (const providerQuery of providerQueries) {
    if (signal.aborted) break;
    let symbols: vscode.SymbolInformation[] | undefined;
    try {
      symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
        'vscode.executeWorkspaceSymbolProvider',
        providerQuery,
      );
    } catch {
      // 没有语言服务 / provider 抛错：少一个来源，不影响其余路径。
      symbols = undefined;
    }
    if (symbols === undefined) continue;
    // 符号 provider 在大仓库里可能一次返回上百条（clangd 索引全量命中）。每条候选都要
    // `symbolSignature` 打开文档读一行，串行 await 会把 QuickPick 拖到几秒之后。这里与
    // 文件扫描同口径地用「池已满就停」加上限：短查询只看分数过关的，长句也只需前 cap 条。
    for (const symbol of symbols) {
      if (signal.aborted) break;
      if (pool.size >= cap * LONG_QUERY_POOL_FACTOR) break;
      const uri = symbol.location.uri;
      const relPath = relativePathOf(uri);
      if (!isCandidatePath(relPath)) continue;
      const line = symbol.location.range.start.line + 1;
      const column = symbol.location.range.start.character + 1;
      const candidate: FuzzyCandidate = {
        id: `${relPath}:${line}:${column}`,
        name: symbol.name,
        kind: symbolKindName(symbol.kind) ?? 'symbol',
        path: relPath,
        line,
        column,
        signature: await symbolSignature(
          uri, line - 1, symbol.name, symbol.containerName ?? '', documents,
        ),
        sameFile: relPath === currentPath,
        fsPath: uri.fsPath,
      };
      if (minScore > 0 && scoreCandidate(candidate, query) < minScore) continue;
      const key = `${candidate.path}:${candidate.line}`;
      if (!pool.has(key)) pool.set(key, { candidate, sameFile: candidate.sameFile === true });
    }
    compactPool(pool, query, cap);
  }

  // 文件扫描。只扫工作区文件夹里的文件；没有工作区时当前文档已经在池里。
  const folder = vscode.workspace.getWorkspaceFolder(document.uri);
  if (folder !== undefined && !signal.aborted) {
    let uris: vscode.Uri[] = [];
    try {
      uris = await vscode.workspace.findFiles(INCLUDE_GLOB, EXCLUDE_GLOB, MAX_SCANNED_FILES);
    } catch {
      uris = [];
    }
    const scanPoolLimit = short ? cap : cap * LONG_QUERY_POOL_FACTOR;
    const files = uris.slice(0, MAX_SCANNED_FILES);

    for (let start = 0; start < files.length; start += FILE_SCAN_CONCURRENCY) {
      if (signal.aborted) break;
      const batch = files.slice(start, start + FILE_SCAN_CONCURRENCY);
      const results = await Promise.all(batch.map(async (uri) => {
        const relPath = relativePathOf(uri);
        if (!isCandidatePath(relPath)) return null;
        try {
          const bytes = await vscode.workspace.fs.readFile(uri);
          if (bytes.byteLength > MAX_FILE_BYTES) return null;
          return {
            relPath,
            fsPath: uri.fsPath,
            text: new TextDecoder().decode(bytes),
          };
        } catch {
          // 读不到（二进制、权限、目录）就跳过这个文件，不中断整轮扫描。
          return null;
        }
      }));
      for (const result of results) {
        if (result === null) continue;
        pushScanResults(
          pool,
          scanDefinitions(result.text, result.relPath),
          result.relPath,
          result.fsPath,
          result.relPath === currentPath,
          query,
          minScore,
        );
      }
      compactPool(pool, query, Math.min(cap, scanPoolLimit));
      // 短查询已经凑够候选时不必扫完所有文件：再扫也不会更好，只会更慢。
      if (short && pool.size >= cap) break;
    }
  }
  if (signal.aborted) return [];
  return finalizePool(pool, query, cap);
}

/** 打开候选所在文件并把光标放到定义处（借鉴 `call-hierarchy.ts` 的 `revealCallLocation`）。 */
async function revealCandidate(candidate: FuzzyCandidate): Promise<void> {
  const uri = candidate.fsPath !== undefined
    ? vscode.Uri.file(candidate.fsPath)
    : vscode.Uri.file(candidate.path);
  const document = await vscode.workspace.openTextDocument(uri);
  const line0 = Math.max(0, Math.min(candidate.line - 1, document.lineCount - 1));
  const line = document.lineAt(line0).text;
  const start = Math.max(0, Math.min((candidate.column ?? 1) - 1, line.length));
  const end = Math.min(line.length, start + Math.max(candidate.name.length, 1));
  const selection = new vscode.Range(line0, start, line0, end);
  const editor = await vscode.window.showTextDocument(document, { preview: false, selection });
  editor.revealRange(selection, vscode.TextEditorRevealType.InCenter);
}

/** QuickPick 的一项。 */
interface FuzzyPickItem extends vscode.QuickPickItem {
  candidate: FuzzyCandidate;
}

/** 把候选映射成 QuickPick 条目：名字 + `path:line` + 一行签名。 */
function toPickItems(candidates: readonly FuzzyCandidate[]): FuzzyPickItem[] {
  return candidates.map((candidate) => ({
    label: candidate.name,
    description: `${candidate.path}:${candidate.line}`,
    detail: candidate.signature,
    candidate,
  }));
}

/** 失败路径的统一提示（状态栏 + 一条信息框；命令显式触发，不怕一次 toast）。 */
function notify(deps: FuzzyDeps, message: string): void {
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
    deps.logger.warn('command.gotoFuzzy.model-failed', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    notify(deps, 'AI 挑选失败，已改用本地排序结果。');
    return local;
  }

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
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined) {
    notify(deps, '当前没有打开的编辑器，无法模糊跳转。');
    return;
  }
  const query = queryTextFrom(editor.document, editor.selection);
  if (query === '') {
    notify(deps, '请先选中一个符号或一句话。');
    return;
  }

  const controller = new AbortController();
  const candidates = await collectCandidates(
    editor.document,
    editor.selection,
    MAX_CANDIDATES,
    controller.signal,
  );
  if (candidates.length === 0) {
    notify(deps, '没有找到匹配的定义。请确认已打开包含源码的工作区，或等待语言服务索引。');
    return;
  }
  deps.logger.info('command.gotoFuzzy.candidates', {
    queryChars: query.length,
    short: isShortQuery(query),
    candidates: candidates.length,
  });

  const ordered = isShortQuery(query)
    ? rankCandidates(candidates, query, MAX_CANDIDATES)
    : await pickWithModel(deps, query, candidates, controller.signal);
  if (ordered.length === 0) {
    notify(deps, '没有找到匹配的定义。请换一个更具体的符号名或换一种说法。');
    return;
  }

  const picked = await vscode.window.showQuickPick(toPickItems(ordered), {
    title: 'Hover AI · 跳转到定义',
    placeHolder: query.length > 80 ? `${query.slice(0, 79)}…` : query,
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true,
  });
  if (picked === undefined) return;

  try {
    await revealCandidate(picked.candidate);
    deps.logger.info('command.gotoFuzzy.goto', {
      path: picked.candidate.path,
      line: picked.candidate.line,
      kind: picked.candidate.kind,
    });
  } catch (err) {
    deps.logger.warn('command.gotoFuzzy.reveal-failed', {
      path: picked.candidate.path,
      line: picked.candidate.line,
      error: err instanceof Error ? err.message : 'unknown',
    });
    notify(deps, '打开定义位置失败，文件可能已被移动或删除。');
  }
}
