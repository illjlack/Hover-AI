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
  LIVE_ENOUGH_TOTAL, LIVE_MAX_RESULTS, LIVE_PER_FILE_MATCHES, LIVE_CONTEXT_BEFORE, LIVE_CONTEXT_AFTER, LIVE_MIN_WORKSPACE_CHARS, LIVE_PHASE1_BUDGET_MS,
  LIVE_PHASE2_BUDGET_MS, buildLiveSearchArgs, classifyHit, isCppLivePath, liveLineDigest, liveWitnessDigest, rankLiveCandidates, fuzzyLiveSearchPattern,
} from '../core/live-search.ts';
import { normalizeProposalQuery } from '../core/proposal-query.ts';
import type { FuzzyCandidate } from '../core/fuzzy.ts';
import type { Logger } from '../core/log.ts';
import type { ProposalItem } from '../core/panel-model.ts';
import { findRipgrep, runLiveSearch } from './live-search.ts';
import type { LiveSearchResult } from './live-search.ts';
import { workspaceFolderForUri, workspaceRelativePath } from './fuzzy.ts';

/** 一次搜索的范围：cwd 是 ripgrep 的工作目录，`localTarget` 是第一阶段的子目录。 */
export interface ProposalScope {
  /** Keep scheme, authority and root identity for exact navigation. */
  rootUri: vscode.Uri;
  /** 绝对路径，作为 ripgrep 的 cwd。 */
  cwd: string;
  /** 第一阶段目标（当前文件所在目录，相对 cwd）；没有子目录时为 `.`。 */
  localTarget: string;
  /** 当前文件相对 cwd 的 POSIX 路径。 */
  currentPath?: string;
  otherRoots?: readonly vscode.Uri[];
}

/**
 * 算一次搜索的范围。
 *
 * 1. 有活动文档且落在某个工作区根下 → 用那个根，第一阶段限定在文件所在目录；
 * 2. 有活动文档但在工作区外 → 用文件所在目录，只做邻近搜索（`localTarget = '.'`）；
 * 3. 没有活动文档 → 用第一个工作区根作为第一阶段起点。
 * 完整名称的第二阶段也搜索同一宿主的其它根，不跨 URI scheme / authority。
 *
 * 一个都算不出来（没开工作区、也没开文件）返回 `null`，调用方提示用户先打开工作区。
 */
export function proposalScopeOf(document: vscode.TextDocument | undefined): ProposalScope | null {
  const siblings = (root: vscode.Uri) => (vscode.workspace.workspaceFolders ?? []).map(f => f.uri)
    .filter(u => u.scheme === root.scheme && u.authority === root.authority && u.toString() !== root.toString());
  if (document && ['file', 'vscode-remote'].includes(document.uri.scheme)) {
    const folder = workspaceFolderForUri(document.uri);
    if (folder !== undefined) {
      const cwd = folder.uri.fsPath;
      const relative = workspaceRelativePath(document.uri);
      const directory = path.posix.dirname(relative);
      return {
        cwd, rootUri: folder.uri, otherRoots: siblings(folder.uri),
        localTarget: directory === '.' || directory === '' ? '.' : directory,
        currentPath: relative,
      };
    }
    const directory = path.dirname(document.uri.fsPath);
    if (directory !== '' && directory !== document.uri.fsPath) {
      return { cwd: directory, rootUri: vscode.Uri.joinPath(document.uri, '..'), localTarget: '.', currentPath: path.basename(document.uri.fsPath) };
    }
  }
  const folder = vscode.workspace.workspaceFolders?.find(f => ['file', 'vscode-remote'].includes(f.uri.scheme));
  if (folder === undefined) return null;
  return { rootUri: folder.uri, otherRoots: siblings(folder.uri), cwd: folder.uri.fsPath, localTarget: '.', currentPath: undefined };
}

/** Only rows actually shown by this panel may be opened. Never resolve a webview-supplied path. */
export class ProposalTargets {
  private epoch = 0;
  private targets = new Map<string, { uri: vscode.Uri; candidate: FuzzyCandidate }>();

  begin(scope: ProposalScope | null) {
    const epoch = ++this.epoch;
    this.targets.clear();
    const ids = new Map<string, string>();
    const roots = scope ? [scope.rootUri, ...(scope.otherRoots ?? [])] : [];
    const scopeIds = new Map(roots.map((u,i) => [u.toString(), `s${epoch}-${i+1}`]));
    const rootLabels = new Map(roots.map((u,i) => {
      const basename = path.basename(u.fsPath);
      const collision = roots.some((v,j) => i !== j && path.basename(v.fsPath) === basename);
      return [u.toString(), collision ? `${basename} [${i+1}]` : basename];
    }));
    return {
      bind: (candidates: readonly FuzzyCandidate[]): ProposalItem[] => {
        if (!scope || epoch !== this.epoch) return [];
        const visible = new Map<string, { uri: vscode.Uri; candidate: FuzzyCandidate }>();
        const items: ProposalItem[] = [];
        for (const candidate of candidates) {
          const parts = candidate.path.split('/');
          if (path.win32.isAbsolute(candidate.path) || parts.some(part => !part || part === '..' || part === '.')) continue;
          const root = candidate.searchRoot ? roots.find(u => u.toString() === candidate.searchRoot) : scope.rootUri;
          if (!root) continue;
          const uri = vscode.Uri.joinPath(root, ...parts);
          const identity = JSON.stringify([candidate.id, uri.toString(), candidate.line, candidate.column,
            candidate.name, candidate.kind, candidate.sourceDigest, candidate.declaratorSnapshot]);
          let targetId = ids.get(identity);
          if (!targetId) { targetId = `p${epoch}-${ids.size + 1}`; ids.set(identity, targetId); }
          visible.set(targetId, { uri, candidate });
          const { name, path: displayPath, line, column, signature, kind, usage } = candidate;
          const label = candidate.searchRoot && (scope.otherRoots?.length ?? 0) > 0 ? `${rootLabels.get(root.toString())}/${displayPath}` : displayPath;
          const rootKey = root.toString();
          items.push({ targetId, scopeId: scopeIds.get(rootKey), name, path: label, line, column, signature, kind, usage: usage === true });
        }
        this.targets = visible;
        return items;
      },
      clear: () => {
        if (epoch === this.epoch) { ++this.epoch; this.targets.clear(); }
      },
    };
  }

  async open(targetId: string): Promise<void> {
    const entry = this.targets.get(targetId);
    if (!entry) throw new Error('候选已更新，请从当前列表重新选择。');
    const document = await vscode.workspace.openTextDocument(entry.uri);
    const current = this.targets.get(targetId);
    if (!current || current.candidate.id !== entry.candidate.id || current.uri.toString() !== entry.uri.toString() ||
      current.candidate.sourceDigest !== entry.candidate.sourceDigest ||
      current.candidate.declaratorSnapshot?.digest !== entry.candidate.declaratorSnapshot?.digest) throw new Error('候选已更新，请重新选择。');
    const { line, column, name, sourceDigest, usage } = entry.candidate;
    const originalRow = line - 1;
    const locate = (row: number): vscode.Range | undefined => {
      if (!sourceDigest || row < 0 || row >= document.lineCount) return;
      const text = document.lineAt(row).text;
      if (liveLineDigest(text) !== sourceDigest) return;
      const start = (column ?? 1) - 1;
      // If only indentation changed, a unique occurrence is still safe.
      const at = text.startsWith(name, start) ? start : (text.indexOf(name) === text.lastIndexOf(name) ? text.indexOf(name) : -1);
      if (at < 0) return;
      const { path, kind } = entry.candidate;
      if (isCppLivePath(path) && ['function', 'method', 'class', 'enum', 'declaration'].includes(kind)) {
        const before = [], after = [];
        for (let i = Math.max(0, row - LIVE_CONTEXT_BEFORE); i < row; i++) before.push(document.lineAt(i).text);
        for (let i = row + 1; i < Math.min(document.lineCount, row + 1 + LIVE_CONTEXT_AFTER); i++) after.push(document.lineAt(i).text);
        const witness = entry.candidate.declaratorSnapshot;
        if (witness && (before.length < witness.before || after.length < witness.after ||
          liveWitnessDigest(witness.before ? before.slice(-witness.before) : [], after.slice(0,witness.after)) !== witness.digest)) return;
        if (classifyHit({ path, line: row + 1, text, matchText: name, start: at, before, after })?.kind !== kind) return;
      }
      return new vscode.Range(row, at, row, at + name.length);
    };
    let range = locate(originalRow);
    // Never substitute a nearby call-site for a removed definition. Only follow a unique
    // identical definition signature; repeated usages are never relocated by proximity.
    if (!range && !usage) {
      const nearby: vscode.Range[] = [];
      for (let row = Math.max(0, originalRow - 80); row < Math.min(document.lineCount, originalRow + 81); row++) {
        const hit = locate(row);
        if (hit) nearby.push(hit);
      }
      if (nearby.length === 1) range = nearby[0];
    }
    if (!range) throw new Error('源码已变化，无法确认原位置。请重新搜索。');
    const editor = await vscode.window.showTextDocument(document, { preview: false, selection: range });
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
  }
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
  final?: true;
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
    targets: ProposalTargets;
    emit: ProposalEmit;
    logger: Pick<Logger, 'warn'>;
    /** 预算覆盖，仅测试用。 */
    budgets?: { phase1?: number; phase2?: number };
  },
): ProposalSearch {
  const query = normalizeProposalQuery(rawQuery);
  const controller = new AbortController();
  const bound = options.targets.begin(options.scope);
  const abort = () => { controller.abort(); bound.clear(); };

  if (query === '') {
    options.emit({ query: '', status: 'ready', items: [] });
    return { abort, done: Promise.resolve() };
  }
  const scope = options.scope;
  if (scope === null) {
    // 算不出搜索根 = 没打开工作区、也没打开文件。这与「ripgrep 起不来」是两件事，
    // 面板上的文案也不同（见 `renderProposals` 的 `no-scope` 分支），所以单独报。
    options.emit({ query, status: 'no-scope', items: [] });
    return { abort, done: Promise.resolve() };
  }

  const binary = findRipgrep();
  const phase1Budget = options.budgets?.phase1 ?? LIVE_PHASE1_BUDGET_MS;
  const phase2Budget = options.budgets?.phase2 ?? LIVE_PHASE2_BUDGET_MS;
  const signal = controller.signal;

  const run = async (target: string, budgetMs: number, perFile = LIVE_PER_FILE_MATCHES, root = scope.rootUri, pattern?: string): Promise<LiveSearchResult> => {
    const result = await runLiveSearch(
    binary,
    buildLiveSearchArgs(query, target, perFile, pattern),
    { query, cwd: root.fsPath, target, budgetMs, currentPath: root === scope.rootUri ? scope.currentPath : undefined, signal },
    options.logger,
    );
    return {...result, candidates: result.candidates.map(c => ({...c, searchRoot: root.toString(), id: JSON.stringify([root.toString(),c.id])}))};
  };

  const emitIfLive = (status: ProposalStatus, candidates: readonly FuzzyCandidate[], final = false): void => {
    if (signal.aborted) return;
    options.emit({ query, status, items: bound.bind(candidates.slice(0, LIVE_MAX_RESULTS)), ...(final ? { final: true } : {}) });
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

    const localOnly = query.trim().length < LIVE_MIN_WORKSPACE_CHARS;
    const fuzzyPattern = fuzzyLiveSearchPattern(query);
    const definitions = phase1.candidates.filter(c => !c.usage && c.kind !== 'declaration').length;
    // rg's per-file max can hide a definition after six calls, even at the workspace root.
    const counts = new Map<string, number>();
    for (const c of phase1.candidates) counts.set(c.path, (counts.get(c.path) ?? 0) + 1);
    const saturated = [...counts.values()].some(count => count >= LIVE_PER_FILE_MATCHES);
    const expand = definitions < LIVE_ENOUGH_TOTAL && (scope.localTarget !== '.' || phase1.truncated || saturated);
    const roots = localOnly ? [] : [...(expand || fuzzyPattern ? [scope.rootUri] : []), ...(scope.otherRoots ?? [])];
    // Literal matches are shown before the broader, bounded fuzzy pass.
    emitIfLive('ready', phase1.candidates, roots.length === 0);
    if (!roots.length) return;
    const deadline = Date.now() + phase2Budget;
    const merged = new Map(phase1.candidates.map(c => [c.id,c]));
    // One shared time budget and at most two rg processes, even with many workspace roots.
    let cursor = 0;
    const scan = async () => {
      while (!signal.aborted && cursor < roots.length) {
        const root = roots[cursor++]!, remaining = deadline - Date.now();
        if (remaining <= 0) return;
        const budget = Math.max(1, Math.min(remaining, Math.ceil(phase2Budget * 2 / roots.length)));
        const extra = fuzzyPattern ? Math.min(1200, Math.floor(budget / 3)) : 0;
        if (expand || root !== scope.rootUri) {
          const batch = await run('.', Math.max(1, budget - extra), LIVE_PER_FILE_MATCHES * 8, root);
          if (batch.failed) options.logger.warn('panel.proposals.phase2-failed', {queryChars:query.length});
          else for (const candidate of batch.candidates) merged.set(candidate.id,candidate);
        }
        if (fuzzyPattern && extra > 0 && !signal.aborted && Date.now() < deadline) {
          const batch = await run('.', Math.max(1, Math.min(extra, deadline - Date.now())), LIVE_PER_FILE_MATCHES, root, fuzzyPattern);
          if (!batch.failed) for (const candidate of batch.candidates) if (!merged.has(candidate.id)) merged.set(candidate.id,candidate);
        }
      }
    };
    await Promise.all([scan(),scan()]);
    if (signal.aborted) return;
    emitIfLive('ready', rankLiveCandidates([...merged.values()], query), true);
  })().catch((err: unknown) => {
    options.logger.warn('panel.proposals.failed', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    emitIfLive('failed', []);
  });

  return { abort, done };
}
