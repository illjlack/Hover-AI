import * as vscode from 'vscode';
import { buildDiffAnalysis, MAX_CODE_ANALYSIS_CHARS } from '../core/code-analysis.ts';
import type { CodeAnalysisInput, CodeAnalysisKind, DiffSelection } from '../core/code-analysis.ts';
import { langFromPath } from '../core/cache/key.ts';
import { relativePathOf } from './adapters.ts';

export interface CapturedCodeAnalysis {
  input: CodeAnalysisInput;
  sourceUris: string[];
}

function isCpp(document: vscode.TextDocument): boolean {
  if (document.languageId === 'cpp' || document.languageId === 'c') return true;
  const lang = langFromPath(document.uri.path);
  return lang === 'cpp' || lang === 'c';
}

function selectionLines(selection: vscode.Selection): { start: number; end: number } {
  const endAtLineStart = selection.end.character === 0 && selection.end.line > selection.start.line;
  return { start: selection.start.line + 1, end: selection.end.line + (endAtLineStart ? 0 : 1) };
}

export async function captureCodeAnalysis(kind: CodeAnalysisKind): Promise<CapturedCodeAnalysis> {
  const editor = vscode.window.activeTextEditor;
  if (kind === 'selection') {
    if (editor === undefined || editor.selection.isEmpty) {
      throw new Error('请先选中要解释的 C/C++ 代码。');
    }
    const { document, selection } = editor;
    if (!isCpp(document)) throw new Error('目前支持 C/C++ 文件的代码片段。');
    const material = document.getText(selection);
    if (!material.trim()) throw new Error('选区里没有代码。');
    if (material.length > MAX_CODE_ANALYSIS_CHARS) throw new Error('选区过大，请少选一些代码。');
    const { start, end } = selectionLines(selection);
    const uri = document.uri;
    return {
      input: {
        kind, material,
        subtitle: `${relativePathOf(uri)}:${start}${end === start ? '' : `–${end}`}`,
      },
      sourceUris: [uri.toString()],
    };
  }

  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (!(tab?.input instanceof vscode.TabInputTextDiff)) {
    throw new Error('请先打开要解释的文本差异页。');
  }
  const { original, modified } = tab.input;
  const sourceUris = [original.toString(), modified.toString()];
  let selection: DiffSelection | undefined;
  let selectedVersion: number | undefined;
  if (editor !== undefined && !editor.selection.isEmpty) {
    const side = sourceUris.indexOf(editor.document.uri.toString());
    if (side !== -1) {
      selection = { side: side === 0 ? 'original' : 'modified', ...selectionLines(editor.selection) };
      selectedVersion = editor.document.version;
    }
  }

  const [before, after] = await Promise.all([
    vscode.workspace.openTextDocument(original),
    vscode.workspace.openTextDocument(modified),
  ]);
  if (selection !== undefined && (selection.side === 'original' ? before.version : after.version) !== selectedVersion) {
    throw new Error('选区所在的文件刚有改动，请重新选择后再解释。');
  }
  const language = diffLanguageOf(before, after);
  return {
    input: buildDiffAnalysis(relativePathOf(after.uri), before.getText(), after.getText(), selection, language),
    sourceUris,
  };
}

export function diffLanguageOf(before: vscode.TextDocument, after: vscode.TextDocument): string | undefined {
  return [after.languageId, before.languageId].find((language) => Boolean(language) && language !== 'plaintext');
}
