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
 * 所有搜索都以打开的工作区为范围。先在同宿主各根查确切名称和首尾匹配，
 * 再进行更宽的查询；达到时间或输出预算时报告部分完成。输入变动会撤销旧搜索。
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
  LIVE_MAX_RESULTS, LIVE_MAX_WORKSPACE_RESULTS, LIVE_PER_FILE_MATCHES, LIVE_CONTEXT_BEFORE, LIVE_CONTEXT_AFTER, LIVE_WORKSPACE_BUDGET_MS, buildLiveSearchArgs, classifyHit, isCppLivePath, isLiveDefinition, liveLineDigest, liveWitnessDigest, rankLiveCandidates, fuzzyLiveSearchPattern, typoLiveSearchPattern, focusedLiveSearchPattern, liveSearchPattern,
} from '../core/live-search.ts';
import { exactProposalName, normalizeProposalQuery } from '../core/proposal-query.ts';
import type { FuzzyCandidate } from '../core/fuzzy.ts';
import type { Logger } from '../core/log.ts';
import type { ProposalCoverage, ProposalItem } from '../core/panel-model.ts';
import { findRipgrep, runLiveSearch } from './live-search.ts';
import { workspaceFolderForUri, workspaceRelativePath } from './fuzzy.ts';

/** Search roots are the configured workspace folders on one extension host. */
export interface ProposalScope {
  rootUri: vscode.Uri;
  cwd: string;
  /** Compatibility for earlier callers; all searches now use the workspace root. */
  localTarget: string;
  currentPath?: string;
  otherRoots?: readonly vscode.Uri[];
}

function rootsOf(scope: ProposalScope): vscode.Uri[] {
  const roots = new Map([[scope.rootUri.toString(), scope.rootUri]]);
  for (const root of scope.otherRoots ?? []) {
    if (root.scheme === scope.rootUri.scheme && root.authority === scope.rootUri.authority) roots.set(root.toString(), root);
  }
  return [...roots.values()];
}

export function proposalScopeOf(document: vscode.TextDocument | undefined): ProposalScope | null {
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => ['file', 'vscode-remote'].includes(f.uri.scheme));
  const active = document && workspaceFolderForUri(document.uri);
  const root = (active && folders.find(f => f.uri.toString() === active.uri.toString()))
    || folders.find(f => document?.uri.scheme === f.uri.scheme && document.uri.authority === f.uri.authority)
    || folders[0];
  if (!root) return null;
  const uri = root.uri;
  const scope: ProposalScope = {rootUri: uri, cwd: uri.fsPath, localTarget: '.',
    currentPath: document && active?.uri.toString() === uri.toString() ? workspaceRelativePath(document.uri) : undefined,
    otherRoots: folders.map(f => f.uri)};
  scope.otherRoots = rootsOf(scope).slice(1);
  return scope;
}

/** Only rows actually shown by this panel may be opened. Never resolve a webview-supplied path. */
interface ProposalTarget { uri: vscode.Uri; candidate: FuzzyCandidate }

export class ProposalTargets {
  private epoch = 0;
  private targets = new Map<string, ProposalTarget>();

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
      bind: (candidates: readonly FuzzyCandidate[], sameNameIds?: ReadonlySet<string>): ProposalItem[] => {
        if (!scope || epoch !== this.epoch) return [];
        const visible = new Map<string, ProposalTarget>();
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
          items.push({ targetId, scopeId: scopeIds.get(rootKey), name, path: label, line, column, signature, kind, usage: usage === true,
            ...(sameNameIds?.has(candidate.id) ? { sameNameMatch: true } : {}) });
        }
        this.targets = visible;
        return items;
      },
      clear: () => {
        if (epoch === this.epoch) { ++this.epoch; this.targets.clear(); }
      },
    };
  }

  captureLock(targetId: string, exactName: string): ProposalTarget | undefined {
    const entry = this.targets.get(targetId);
    return entry && entry.candidate.name === exactName && isLiveDefinition(entry.candidate) ? entry : undefined;
  }

  async open(targetId: string): Promise<void> {
    const entry = this.targets.get(targetId);
    if (!entry) throw new Error('候选已更新，请从当前列表重新选择。');
    const document = await vscode.workspace.openTextDocument(entry.uri);
    const current = this.targets.get(targetId);
    if (!current || current.candidate.id !== entry.candidate.id || current.uri.toString() !== entry.uri.toString() ||
      current.candidate.sourceDigest !== entry.candidate.sourceDigest ||
      current.candidate.declaratorSnapshot?.digest !== entry.candidate.declaratorSnapshot?.digest) throw new Error('候选已更新，请重新选择。');
    const range = locateProposal(document, entry.candidate);
    if (!range) throw new Error('源码已变化，无法确认原位置。请重新搜索。');
    const editor = await vscode.window.showTextDocument(document, { preview: false, selection: range, preserveFocus: true });
    editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
  }
}

/** Revalidate the same source witness for navigation and for a semantic lock. */
function locateProposal(document: vscode.TextDocument, candidate: FuzzyCandidate): vscode.Range | undefined {
  const { line, column, name, sourceDigest, usage } = candidate;
  const originalRow = line - 1;
  const locate = (row: number): vscode.Range | undefined => {
    if (!sourceDigest || row < 0 || row >= document.lineCount) return;
    const text = document.lineAt(row).text;
    if (liveLineDigest(text) !== sourceDigest) return;
    const start = (column ?? 1) - 1;
    // If only indentation changed, a unique occurrence is still safe.
    const at = text.startsWith(name, start) ? start : (text.indexOf(name) === text.lastIndexOf(name) ? text.indexOf(name) : -1);
    if (at < 0) return;
    const { path, kind } = candidate;
    if (isCppLivePath(path) && ['function', 'method', 'class', 'enum', 'declaration'].includes(kind)) {
      const before = [], after = [];
      for (let i = Math.max(0, row - LIVE_CONTEXT_BEFORE); i < row; i++) before.push(document.lineAt(i).text);
      for (let i = row + 1; i < Math.min(document.lineCount, row + 1 + LIVE_CONTEXT_AFTER); i++) after.push(document.lineAt(i).text);
      const witness = candidate.declaratorSnapshot;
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
  return range;
}

const LOCK_LOOKUP_TIMEOUT_MS = 3000;
const LOCK_LOCAL_BUDGET_MS = 1500;
interface SemanticLockResult {
  candidates: FuzzyCandidate[];
  sourceRoot: vscode.Uri;
  isCurrent(): boolean;
}

async function semanticLockCandidates(entry: ProposalTarget, scope: ProposalScope, signal: AbortSignal): Promise<SemanticLockResult | undefined> {
  const document = await vscode.workspace.openTextDocument(entry.uri);
  const range = locateProposal(document, entry.candidate);
  if (!range || signal.aborted) return;
  const version = document.version;
  const roots = [scope.rootUri, ...(scope.otherRoots ?? [])];
  const ensureRoot = (uri: vscode.Uri) => roots.flatMap(root => {
    if (root.scheme !== uri.scheme || root.authority !== uri.authority) return [];
    const relative = path.relative(root.fsPath, uri.fsPath);
    return relative && !path.isAbsolute(relative) && !relative.split(path.sep).includes('..') ? [{ root, relative }] : [];
  }).sort((a,b) => b.root.fsPath.length - a.root.fsPath.length)[0];
  const selectedScope = ensureRoot(entry.uri);
  if (!selectedScope) return;
  const selected = { ...entry.candidate, path: selectedScope.relative.split(path.sep).join('/'),
    searchRoot: selectedScope.root.toString(), line: range.start.line + 1, column: range.start.character + 1 };
  const isCurrent = () => !signal.aborted && !document.isClosed && document.version === version;
  const resolved: FuzzyCandidate[] = [selected];
  const seen = new Set([JSON.stringify([entry.uri.toString(), range.start.line, range.start.character])]);
  const shortName = entry.candidate.name.split(/::|[.]/u).at(-1)!;
  // Put the cursor on the symbol itself, not on the namespace/class qualifier.
  const cursor = new vscode.Position(range.start.line, range.end.character - shortName.length + (shortName.startsWith('~') ? 1 : 0));
  type ProviderLocation = vscode.Location | vscode.LocationLink;
  const lookup = async (command: string): Promise<readonly ProviderLocation[]> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return (await Promise.race([
        Promise.resolve(vscode.commands.executeCommand<ProviderLocation[]>(command, entry.uri, cursor)),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), LOCK_LOOKUP_TIMEOUT_MS); }),
      ])) ?? [];
    } catch { return []; }
    finally { if (timer !== undefined) clearTimeout(timer); }
  };
  const [declarations, references] = await Promise.all([
    lookup('vscode.executeDeclarationProvider'), lookup('vscode.executeReferenceProvider'),
  ]);
  if (!isCurrent()) return;
  const documents = new Map([[entry.uri.toString(), document]]);
  for (const [kind, locations] of [['declaration', declarations], ['usage', references]] as const) {
    for (const location of locations.slice(0, LIVE_MAX_RESULTS * 2)) {
      if (signal.aborted) return;
      if (resolved.length >= LIVE_MAX_RESULTS) break;
      const target = 'targetUri' in location ? location.targetUri : location.uri;
      const at = ('targetUri' in location ? location.targetSelectionRange : location.range)?.start;
      if (!target || !at) continue;
      const scoped = ensureRoot(target);
      if (!scoped) continue;
      const key = JSON.stringify([target.toString(), at.line, at.character]);
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        let targetDoc = documents.get(target.toString());
        if (!targetDoc) {
          targetDoc = await vscode.workspace.openTextDocument(target);
          documents.set(target.toString(), targetDoc);
        }
        if (at.line >= targetDoc.lineCount) continue;
        const text = targetDoc.lineAt(at.line).text;
        if (!text.startsWith(shortName, at.character) || /[A-Za-z0-9_]/u.test(text[at.character + shortName.length] ?? '')) continue;
        const rel = scoped.relative.split(path.sep).join('/');
        const before: string[] = [], after: string[] = [];
        for (let i = Math.max(0, at.line - LIVE_CONTEXT_BEFORE); i < at.line; i++) before.push(targetDoc.lineAt(i).text);
        for (let i = at.line + 1; i < Math.min(at.line + 1 + LIVE_CONTEXT_AFTER, targetDoc.lineCount); i++) after.push(targetDoc.lineAt(i).text);
        const evidence = classifyHit({path:rel, line:at.line+1, text, matchText:shortName, start:at.character, before, after});
        if (!evidence || evidence.kind === 'text' || (kind === 'declaration' && evidence.kind !== 'declaration')) continue;
        // References providers can return declarations too. Keep one ordered category per location.
        const resolvedKind = evidence.kind === 'declaration' ? 'declaration' : kind;
        if (resolvedKind === 'usage' && !evidence.usage) continue;
        resolved.push({ id:key, name:shortName, kind:resolvedKind, usage:resolvedKind==='usage', path:rel, searchRoot:scoped.root.toString(),
          line:at.line+1, column:at.character+1, signature:text.trim().slice(0,200), sourceDigest:liveLineDigest(text),
          ...(resolvedKind === 'declaration' ? { declaratorSnapshot:{ before:before.length, after:after.length, digest:liveWitnessDigest(before,after) } } : {}),
        });
      } catch { /* Editor/provider results can become stale while reading a document. */ }
    }
  }
  if (!isCurrent()) return;
  return { sourceRoot: selectedScope.root, isCurrent, candidates: [selected, ...resolved.slice(1)
    .sort((a,b) => Number(b.kind === 'declaration') - Number(a.kind === 'declaration'))] };
}

/** When a related category has no verified result, look for explicitly marked same-name source
 * occurrences in the selected definition's own root. The chosen definition stays first. */
async function appendLocalLockMatches(
  result: SemanticLockResult, signal: AbortSignal, logger: Pick<Logger, 'warn'>,
): Promise<{ candidates: FuzzyCandidate[]; sameNameIds?: ReadonlySet<string> }> {
  const { candidates, sourceRoot } = result;
  const hasVerifiedReference = candidates.some(row => row.usage === true);
  const hasVerifiedDeclaration = candidates.some(row => row.kind === 'declaration');
  if ((hasVerifiedReference && hasVerifiedDeclaration) || candidates.length >= LIVE_MAX_RESULTS
    || !result.isCurrent()) return { candidates };
  const selected = candidates[0]!;
  const shortName = selected.name.split(/::|[.]/u).at(-1)!;
  const bareLock = shortName + ' ';
  const search = await runLiveSearch(findRipgrep(),
    buildLiveSearchArgs(bareLock, '.', LIVE_PER_FILE_MATCHES * 8),
    { query: bareLock, cwd: sourceRoot.fsPath, target: '.', budgetMs: LOCK_LOCAL_BUDGET_MS,
      currentPath: selected.path, signal, relatedOnly: true }, logger);
  if (search.failed || !result.isCurrent()) return { candidates };
  const occurrence = (row: FuzzyCandidate) => JSON.stringify([row.searchRoot, row.path, row.line,
    (row.column ?? 1) + row.name.length - shortName.length]);
  const seen = new Set(candidates.map(occurrence));
  const local: FuzzyCandidate[] = [];
  for (const row of search.candidates) {
    if (row.kind === 'text' || (row.kind === 'declaration' ? hasVerifiedDeclaration : !row.usage || hasVerifiedReference)) continue;
    // A differing explicit qualifier is evidence against a same-name hit. Bare uses (including
    // obj.method) are still possible references, but cannot identify the selected overload.
    if (selected.name !== shortName && row.name !== shortName && row.name !== selected.name &&
      !selected.name.endsWith('::' + row.name) && !row.name.endsWith('::' + selected.name)) continue;
    const source = { ...row, searchRoot: sourceRoot.toString(), id: JSON.stringify(['lock-local', sourceRoot.toString(), row.id]) };
    const key = occurrence(source);
    if (seen.has(key)) continue;
    seen.add(key);
    local.push(source);
    if (local.length + candidates.length >= LIVE_MAX_RESULTS) break;
  }
  const ordered = [...candidates.slice(1), ...local]
    .sort((a,b) => Number(b.kind === 'declaration') - Number(a.kind === 'declaration'));
  return { candidates: [selected, ...ordered], sameNameIds: new Set(local.map(row => row.id)) };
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
  coverage?: ProposalCoverage;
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
    lockedTargetId?: string;
  },
): ProposalSearch {
  const query = normalizeProposalQuery(rawQuery);
  // Capture only a previously bound definition before resetting the active epoch.
  const exactName = exactProposalName(query);
  const lockedTargetId = options.lockedTargetId;
  const locked = exactName && lockedTargetId ? options.targets.captureLock(lockedTargetId, exactName) : undefined;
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

  if (lockedTargetId !== undefined) {
    options.emit({ query, status: 'loading', items: [] });
    const done = (async () => {
      let matches: FuzzyCandidate[] = [];
      let sameNameIds: ReadonlySet<string> | undefined;
      try {
        const verified = locked && await semanticLockCandidates(locked, scope, controller.signal);
        if (verified?.isCurrent()) {
          // Keep the verified definition available if the local search itself fails.
          const local = await appendLocalLockMatches(verified, controller.signal, options.logger)
            .catch(() => ({ candidates: verified.candidates, sameNameIds: undefined }));
          if (verified.isCurrent()) ({ candidates: matches, sameNameIds } = local);
        }
      } catch (error) {
        options.logger.warn('panel.proposals.lock-failed', { error: error instanceof Error ? error.message : 'unknown' });
      }
      if (!controller.signal.aborted) options.emit({ query, status: 'ready', items: bound.bind(matches, sameNameIds), final: true });
    })();
    return {abort, done};
  }
  const definitionsOnly = exactName === undefined;
  const binary = findRipgrep();
  const timeBudget = Math.max(1, options.budgets?.phase2 ?? LIVE_WORKSPACE_BUDGET_MS);
  const signal = controller.signal;
  const roots = rootsOf(scope);
  const focused = focusedLiveSearchPattern(query);
  const broadPatterns = [liveSearchPattern(query), typoLiveSearchPattern(query), fuzzyLiveSearchPattern(query)]
    .filter((p): p is string => !!p);
  const broad = broadPatterns.length > 1 ? '(?:' + broadPatterns.join('|') + ')' : broadPatterns[0]!;
  const patterns = focused && focused !== broad ? [focused, broad] : [broad];
  const deadline = Date.now() + timeBudget;
  const merged = new Map<string, FuzzyCandidate>();
  const scanned = new Set<string>();
  let partial = false;
  let limited = false;
  let anySuccessful = false;

  const coverage = (): ProposalCoverage => ({totalRoots: roots.length, scannedRoots: scanned.size, partial, limited});
  const emitIfLive = (status: ProposalStatus, final = false) => {
    if (signal.aborted) return;
    const candidates = rankLiveCandidates([...merged.values()], query, LIVE_MAX_WORKSPACE_RESULTS, true);
    limited ||= merged.size > candidates.length;
    options.emit({query, status, items: bound.bind(candidates), coverage: coverage(), ...(final ? {final: true} : {})});
  };

  const scanPass = async (pattern: string, stageBudget: number): Promise<void> => {
    const parallel = Math.min(2, roots.length);
    const phaseDeadline = Math.min(deadline, Date.now() + stageBudget);
    const perRoot = Math.max(1, Math.floor((stageBudget - 10) / Math.ceil(roots.length / parallel)));
    let cursor = 0;
    const worker = async () => {
      while (!signal.aborted && cursor < roots.length) {
        const remaining = phaseDeadline - Date.now();
        if (remaining <= 0) {partial = true; return;}
        const root = roots[cursor++]!;
        scanned.add(root.toString());
        const batch = await runLiveSearch(binary, buildLiveSearchArgs(query, '.', null, pattern),
          {query, cwd: root.fsPath, target: '.', budgetMs: Math.max(1, Math.min(remaining, perRoot)),
            currentPath: root.toString() === scope.rootUri.toString() ? scope.currentPath : undefined,
            signal, definitionsOnly, retainBest: true, workspaceResults: true, focusedDeclarations: pattern === focused}, options.logger);
        partial ||= batch.truncated || batch.failed;
        limited ||= batch.limited === true;
        anySuccessful ||= !batch.failed || batch.candidates.length > 0;
        for (const c of batch.candidates) {
          const id = JSON.stringify([root.toString(), c.id]);
          if (!merged.has(id)) merged.set(id, {...c, id, searchRoot: root.toString()});
        }
      }
    };
    await Promise.all(Array.from({length: parallel}, worker));
  };

  const done = (async (): Promise<void> => {
    emitIfLive('loading');
    for (let i = 0; i < patterns.length && !signal.aborted; i++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {partial = true; break;}
      const last = i === patterns.length - 1;
      const budget = last ? remaining : Math.max(1, Math.min(remaining, options.budgets?.phase1 ?? Math.floor(remaining * 0.44)));
      await scanPass(patterns[i]!, budget);
      if (!last && merged.size) emitIfLive('ready');
    }
    if (signal.aborted) return;
    partial ||= scanned.size < roots.length;
    emitIfLive(anySuccessful || scanned.size === 0 ? 'ready' : 'failed', true);
  })().catch((err: unknown) => {
    options.logger.warn('panel.proposals.failed', {error: err instanceof Error ? err.message : 'unknown'});
    partial = true;
    emitIfLive(merged.size ? 'ready' : 'failed', true);
  });

  return { abort, done };
}
