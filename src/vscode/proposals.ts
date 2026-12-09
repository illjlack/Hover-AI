/**
 * 面板「相关跳转」输入框的扩展侧：把用户输入送到 ripgrep，把候选推回面板。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么不在面板里直接搜索
 * ─────────────────────────────────────────────────────────────────────────
 * webview 没有文件系统访问，也不能起子进程。搜索必须发生在扩展宿主里，面板只负责
 * 渲染回来的候选列表（协议见 `core/panel-model.ts` 的 `find-proposals`）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 两段式 + 防抖
 * ─────────────────────────────────────────────────────────────────────────
 * 第一阶段只在当前文件所在目录里搜（`LIVE_PHASE1_BUDGET_MS`），结果立刻推回面板；
 * 凑够 `LIVE_ENOUGH_TOTAL` 条就不再扫全仓，否则第二阶段扫整个工作区再刷一次。
 * 每次新搜索会 abort 上一次（`runLiveSearch` 据此 SIGTERM 子进程），所以连续输入
 * 不会积累一堆 ripgrep。击键防抖放在 webview 侧（`media/panel.js` 的
 * `PROPOSE_DEBOUNCE_MS`）：那里正好是「用户停下来了吗」的判断点，扩展侧只负责
 * 取消上一次搜索、合并结果。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 没有 ripgrep 时
 * ─────────────────────────────────────────────────────────────────────────
 * `findRipgrep` 永远返回一个候选路径（自带的那份或 PATH 里的 `rg`），所以「找不到」
 * 只会在真正 spawn 时暴露。那时 `runLiveSearch` 返回 `failed: true`，这里推一条
 * `status: 'failed'`，面板显示「没有可用的搜索工具」——**不假装搜过**
 * （`failed` ≠ 「查过没有结果」）。
 */

import path from 'node:path';
import * as vscode from 'vscode';

import {
  LIVE_ENOUGH_TOTAL, LIVE_MAX_RESULTS, LIVE_MIN_WORKSPACE_CHARS, LIVE_PHASE1_BUDGET_MS,
  LIVE_PHASE2_BUDGET_MS, buildLiveSearchArgs,
} from '../core/live-search.ts';
import { normalizeQuery } from '../core/fuzzy.ts';
import type { FuzzyCandidate } from '../core/fuzzy.ts';
import type { Logger } from '../core/log.ts';
import type { ProposalItem } from '../core/panel-model.ts';
import { findRipgrep, runLiveSearch } from './live-search.ts';
import type { LiveSearchResult } from './live-search.ts';
import { workspaceFolderForUri, workspaceRelativePath } from './fuzzy.ts';

/** 一次搜索的范围：cwd 是 ripgrep 的工作目录，`localTarget` 是第一阶段的子目录。 */
export interface ProposalScope {
  /** 绝对路径，作为 ripgrep 的 cwd。 */
  cwd: string;
  /** 第一阶段目标（当前文件所在目录，相对 cwd）；没有子目录时为 `.`。 */
  localTarget: string;
  /** 当前文件相对 cwd 的 POSIX 路径。 */
  currentPath?: string;
}

/**
 * 算一次搜索的范围。
 *
 * 1. 有活动文档且落在某个工作区根下 → 用那个根，第一阶段限定在文件所在目录；
 * 2. 有活动文档但在工作区外 → 用文件所在目录，只做邻近搜索（`localTarget = '.'`）；
 * 3. 没有活动文档 → 用第一个工作区根，全仓搜索。
 *
 * 一个都算不出来（没开工作区、也没开文件）返回 `null`，调用方提示用户先打开工作区。
 */
export function proposalScopeOf(document: vscode.TextDocument | undefined): ProposalScope | null {
  if (document !== undefined) {
    const folder = workspaceFolderForUri(document.uri);
    if (folder !== undefined) {
      const cwd = folder.uri.fsPath;
      const relative = workspaceRelativePath(document.uri);
      const directory = path.posix.dirname(relative);
      return {
        cwd,
        localTarget: directory === '.' || directory === '' ? '.' : directory,
        currentPath: relative,
      };
    }
    const directory = path.dirname(document.uri.fsPath);
    if (directory !== '' && directory !== document.uri.fsPath) {
      return { cwd: directory, localTarget: '.', currentPath: path.basename(document.uri.fsPath) };
    }
  }
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder === undefined) return null;
  return { cwd: folder.uri.fsPath, localTarget: '.', currentPath: undefined };
}

/** 候选 → 协议项。丢掉 `fsPath`（webview 不需要，也少一个信任面）。 */
export function toProposalItems(candidates: readonly FuzzyCandidate[]): ProposalItem[] {
  return candidates.map((candidate) => ({
    name: candidate.name,
    path: candidate.path,
    line: candidate.line,
    ...(candidate.column === undefined ? {} : { column: candidate.column }),
    signature: candidate.signature,
    kind: candidate.kind,
    usage: candidate.usage === true,
  }));
}

/** 一条搜索的生命周期句柄：给调用方 abort，并判断结果是否已过期。 */
export interface ProposalSearch {
  /** 取消这次搜索（会 SIGTERM 子进程）。幂等。 */
  abort(): void;
  /** 这次搜索结束时 resolve。用于测试与日志。 */
  done: Promise<void>;
}

/** 推回面板的回调。`items` 是已经排好序、截断到 `LIVE_MAX_RESULTS` 的候选。 */
export type ProposalStatus = 'loading' | 'ready' | 'failed' | 'no-scope';

export type ProposalEmit = (payload: {
  query: string;
  status: ProposalStatus;
  items: readonly ProposalItem[];
}) => void;

/**
 * 跑一次两段式搜索，边跑边 `emit`。
 *
 * `query === ''` 立刻 emit 一个空列表并返回——用户清空了输入，没必要起进程。
 * 返回的句柄一旦 `abort()`，后续所有 `emit` 都会被丢掉（`signal.aborted` 检查），
 * 所以调用方不需要自己判断「这条结果是不是旧的」。
 */
export function searchProposals(
  rawQuery: string,
  options: {
    scope: ProposalScope | null;
    emit: ProposalEmit;
    logger: Pick<Logger, 'warn'>;
    /** 预算覆盖，仅测试用。 */
    budgets?: { phase1?: number; phase2?: number };
  },
): ProposalSearch {
  const query = normalizeQuery(rawQuery);
  const controller = new AbortController();

  if (query === '') {
    options.emit({ query: '', status: 'ready', items: [] });
    return { abort: () => controller.abort(), done: Promise.resolve() };
  }
  const scope = options.scope;
  if (scope === null) {
    // 算不出搜索根 = 没打开工作区、也没打开文件。这与「ripgrep 起不来」是两件事，
    // 面板上的文案也不同（见 `renderProposals` 的 `no-scope` 分支），所以单独报。
    options.emit({ query, status: 'no-scope', items: [] });
    return { abort: () => controller.abort(), done: Promise.resolve() };
  }

  const binary = findRipgrep();
  const phase1Budget = options.budgets?.phase1 ?? LIVE_PHASE1_BUDGET_MS;
  const phase2Budget = options.budgets?.phase2 ?? LIVE_PHASE2_BUDGET_MS;
  const signal = controller.signal;

  const run = (target: string, budgetMs: number): Promise<LiveSearchResult> => runLiveSearch(
    binary,
    buildLiveSearchArgs(query, target),
    { query, cwd: scope.cwd, target, budgetMs, currentPath: scope.currentPath, signal },
    options.logger,
  );

  const emitIfLive = (status: ProposalStatus, candidates: readonly FuzzyCandidate[]): void => {
    if (signal.aborted) return;
    options.emit({ query, status, items: toProposalItems(candidates.slice(0, LIVE_MAX_RESULTS)) });
  };

  const done = (async (): Promise<void> => {
    // 先推一条 loading：面板据此把状态行改成「搜索中…」，列表保留上一次的结果。
    options.emit({ query, status: 'loading', items: [] });

    const phase1 = await run(scope.localTarget, phase1Budget);
    if (signal.aborted) return;
    if (phase1.failed) {
      options.logger.warn('panel.proposals.unavailable', { binary: binary.path, source: binary.source });
      emitIfLive('failed', []);
      return;
    }

    const localOnly = query.length < LIVE_MIN_WORKSPACE_CHARS;
    // 第一阶段的结果先给出去：邻近目录常常几十毫秒就够。
    emitIfLive('ready', phase1.candidates);
    if (localOnly || phase1.candidates.length >= LIVE_ENOUGH_TOTAL) return;

    const phase2 = await run('.', phase2Budget);
    if (signal.aborted) return;
    if (phase2.failed) {
      // 第二阶段失败但第一阶段有结果：保留已显示的列表，只是不再扩展。
      options.logger.warn('panel.proposals.phase2-failed', { queryChars: query.length });
      return;
    }
    // 第二阶段是超集，但仍合并第一阶段：预算截断时第一阶段可能有它没有的条目。
    const merged = new Map<string, FuzzyCandidate>();
    for (const candidate of phase1.candidates) merged.set(candidate.id, candidate);
    for (const candidate of phase2.candidates) merged.set(candidate.id, candidate);
    emitIfLive('ready', [...merged.values()]);
  })().catch((err: unknown) => {
    options.logger.warn('panel.proposals.failed', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    emitIfLive('failed', []);
  });

  return { abort: () => controller.abort(), done };
}

/**
 * 打开候选位置。与面板里「跳图节点」同一口径：相对路径拼到工作区根下。
 *
 * 多根工作区里用**第一个命中该路径的根**：候选的 `path` 是相对它自己那个根的，
 * 而 webview 只回传了路径。逐个根探测比「只支持单根」宽容，也不会跳到错的根上
 * （文件不存在时 `openTextDocument` 会抛，我们据此试下一个根）。
 */
export async function openProposal(path: string, line: number): Promise<void> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) throw new Error('没有打开的工作区');
  let lastError: unknown;
  for (const folder of folders) {
    try {
      const uri = vscode.Uri.joinPath(folder.uri, ...path.split('/'));
      const document = await vscode.workspace.openTextDocument(uri);
      const lineIndex = Math.max(0, Math.min(line - 1, document.lineCount - 1));
      const range = document.lineAt(lineIndex).range;
      const editor = await vscode.window.showTextDocument(document, { preview: false, selection: range });
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
      return;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('打开候选位置失败');
}
