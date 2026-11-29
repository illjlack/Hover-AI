import * as vscode from 'vscode';
import { MAX_CODE_ANALYSIS_CHARS } from '../core/code-analysis.ts';
import type { CodeAnalysisInput } from '../core/code-analysis.ts';
import { langFromPath } from '../core/cache/key.ts';
import { relativePathOf } from './adapters.ts';
import type { HistoricalSelection } from './selection-history.ts';

export interface CapturedCodeAnalysis {
  input: CodeAnalysisInput;
  sourceUris: string[];
  document: vscode.TextDocument;
  uri: vscode.Uri;
  version: number;
  range: vscode.Range;
  selectionKey: string;
  start: number;
  end: number;
}

export function codeSelectionKey(document: vscode.TextDocument, range: vscode.Range): string {
  const { start, end } = range;
  return JSON.stringify([document.uri.toString(), document.version, start.line, start.character, end.line, end.character]);
}

export function isCpp(document: vscode.TextDocument): boolean {
  if (document.languageId === 'cpp' || document.languageId === 'c') return true;
  const lang = langFromPath(gitRevision(document.uri)?.path ?? document.uri.path);
  return lang === 'cpp' || lang === 'c';
}

function selectionLines(selection: vscode.Selection): { start: number; end: number } {
  const endAtLineStart = selection.end.character === 0 && selection.end.line > selection.start.line;
  return { start: selection.start.line + 1, end: selection.end.line + (endAtLineStart ? 0 : 1) };
}

export function captureSelectionAnalysis(editor: vscode.TextEditor | undefined): CapturedCodeAnalysis | { message: string } {
  if (editor === undefined || editor.selection.isEmpty) {
    return { message: '请先选中要解释的 C/C++ 代码。' };
  }
  const { document, selection } = editor;
  if (!isCpp(document)) return { message: '目前支持 C/C++ 文件的代码片段。' };
  const material = document.getText(selection);
  if (!material.trim()) return { message: '选区里没有代码。' };
  if (material.length > MAX_CODE_ANALYSIS_CHARS) return { message: '选区过大，请少选一些代码。' };
  const { start, end } = selectionLines(selection);
  const uri = document.uri;
  const range = new vscode.Range(document.positionAt(document.offsetAt(selection.start) + material.length - material.trimStart().length),
    document.positionAt(document.offsetAt(selection.end) - (material.length - material.trimEnd().length)));
  const contextLines = (first: number, last: number): string[] => {
    const lines: string[] = [];
    for (let line = first; line < last; line++) lines.push(document.lineAt(line).text.slice(0, 160));
    return lines;
  };
  return {
    input: {
      kind: 'selection', material,
      subtitle: `${relativePathOf(uri)}:${start}${end === start ? '' : `–${end}`}`,
      range: { start, end },
      context: { before: contextLines(Math.max(0, start - 13), start - 1), after: contextLines(end, Math.min(document.lineCount, end + 12)) },
    },
    sourceUris: [uri.toString()],
    document,
    uri,
    version: document.version,
    range,
    selectionKey: codeSelectionKey(document, selection),
    start,
    end,
  };
}

export function isDiffEditor(): boolean {
  const tab = vscode.window.tabGroups?.activeTabGroup.activeTab;
  return activeDiffs(tab?.input).length > 0 || historicalTabRef(tab?.label) !== undefined;
}

const COMMIT_REF = /^[0-9a-f]{7,64}$/i;

function gitRevision(uri: vscode.Uri): { path: string; ref: string } | undefined {
  if (uri.scheme !== 'git') return undefined;
  try {
    const source = JSON.parse(uri.query) as { path?: unknown; ref?: unknown } | null;
    if (typeof source?.path === 'string' && typeof source.ref === 'string' && /^[0-9a-f]{7,64}(?:\^[1-9]\d*|\^)?$/i.test(source.ref)) {
      return { path: source.path, ref: source.ref };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function activeDiffs(input: unknown): readonly vscode.TabInputTextDiff[] {
  if (typeof vscode.TabInputTextDiff === 'function' && input instanceof vscode.TabInputTextDiff) return [input];
  if (typeof input === 'object' && input !== null && 'textDiffs' in input && Array.isArray(input.textDiffs)) {
    return input.textDiffs as vscode.TabInputTextDiff[];
  }
  return [];
}

function historicalTabRef(label: string | undefined): string | undefined {
  return /^([0-9a-f]{7,64})\s+[-–—]/i.exec(label ?? '')?.[1];
}

export function historySource(document: vscode.TextDocument): HistoricalSelection | undefined {
  const revision = gitRevision(document.uri);
  if (revision === undefined) return undefined;
  const tab = vscode.window.tabGroups?.activeTabGroup.activeTab;
  const uri = document.uri.toString();
  const diff = activeDiffs(tab?.input).find((pair) => pair.original?.toString() === uri || pair.modified?.toString() === uri);
  if (diff !== undefined) {
    const original = diff.original && gitRevision(diff.original);
    const modified = diff.modified && gitRevision(diff.modified);
    if (modified === undefined || !COMMIT_REF.test(modified.ref)) return undefined;
    return { path: revision.path, ref: modified.ref, beforeRef: original?.ref,
      side: diff.original?.toString() === uri ? 'before' : 'after',
      otherPath: diff.original?.toString() === uri ? modified.path : original?.path };
  }
  // Some editors expose the active text editor in a multi-file comparison without publishing its tab input.
  const ref = historicalTabRef(tab?.label);
  if (ref !== undefined) {
    const after = revision.ref.startsWith(ref) && COMMIT_REF.test(revision.ref);
    return { path: revision.path, ref, side: after ? 'after' : 'before', beforeRef: after ? undefined : revision.ref };
  }
  return COMMIT_REF.test(revision.ref) ? { path: revision.path, ref: revision.ref, side: 'after' } : undefined;
}
