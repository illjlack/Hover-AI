import { appendFile, copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { identifyDiffBlocks, matchDiffNotes, NOTES_DIRECTORY, NOTES_FILE, parseDiffNotesFile } from '../core/diff-notes.ts';
import type { DiffBlock, DiffNote, DiffTarget, FileDiffBlocks } from '../core/diff-notes.ts';
import { diffLanguageOf } from './code-analysis.ts';

export interface ActiveDiff {
  original: vscode.Uri;
  modified: vscode.Uri;
  label: string;
  key: string;
}

export interface CapturedDiffReview extends FileDiffBlocks {
  tab: ActiveDiff;
  notes: ReadonlyMap<string, DiffNote>;
  notice?: string;
  language?: string;
}

function gitSource(uri: vscode.Uri): { path?: string; ref?: string } {
  if (uri.scheme === 'git') {
    try {
      const value = JSON.parse(uri.query) as { path?: unknown; ref?: unknown };
      return {
        path: typeof value.path === 'string' ? value.path : undefined,
        ref: typeof value.ref === 'string' ? value.ref : undefined,
      };
    } catch {
      return {};
    }
  }
  return {};
}

function sourcePath(uri: vscode.Uri): string {
  return gitSource(uri).path ?? uri.fsPath;
}

function comparisonTarget(tab: ActiveDiff): DiffTarget | undefined {
  const originalRef = gitSource(tab.original).ref;
  if (tab.original.scheme === 'git' && originalRef !== 'HEAD' && originalRef !== '~' && originalRef !== '') return undefined;
  if (tab.modified.scheme === 'file' || tab.modified.scheme === 'vscode-remote') return 'worktree';
  const modifiedRef = gitSource(tab.modified).ref;
  return modifiedRef === '~' || modifiedRef === '' ? 'index' : undefined;
}

export function activeDiffTab(): ActiveDiff | undefined {
  const tab = vscode.window.tabGroups?.activeTabGroup.activeTab;
  if (typeof vscode.TabInputTextDiff !== 'function' || !(tab?.input instanceof vscode.TabInputTextDiff)) return undefined;
  const { original, modified } = tab.input;
  return {
    original, modified, label: tab.label,
    key: JSON.stringify([original.toString(), modified.toString()]),
  };
}

async function gitRootOf(directory: string): Promise<string | undefined> {
  let candidate = directory;
  while (true) {
    try {
      const marker = await stat(path.join(candidate, '.git'));
      if (marker.isFile() || marker.isDirectory()) return candidate;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return undefined;
    candidate = parent;
  }
}

export async function captureDiffReview(tab: ActiveDiff): Promise<CapturedDiffReview> {
  const [before, after] = await Promise.all([
    vscode.workspace.openTextDocument(tab.original),
    vscode.workspace.openTextDocument(tab.modified),
  ]);
  const beforePath = sourcePath(before.uri);
  const afterPath = sourcePath(after.uri);
  let mainPath = path.isAbsolute(afterPath) ? afterPath : beforePath;
  let root = path.isAbsolute(mainPath) ? await gitRootOf(path.dirname(mainPath)) : undefined;
  if (root === undefined && beforePath !== mainPath && path.isAbsolute(beforePath)) {
    const originalRoot = await gitRootOf(path.dirname(beforePath));
    if (originalRoot !== undefined) {
      mainPath = beforePath;
      root = originalRoot;
    }
  }
  const file = root === undefined ? path.basename(mainPath) || 'diff.txt' : path.relative(root, mainPath);
  const diff = identifyDiffBlocks(file, before.getText(), after.getText());
  const language = diffLanguageOf(before, after);
  const target = comparisonTarget(tab);
  if (root === undefined || target === undefined) return { ...diff, tab, language, notes: new Map() };
  try {
    const raw = await readFile(path.join(root, NOTES_DIRECTORY, NOTES_FILE), 'utf8');
    return { ...diff, tab, language, notes: matchDiffNotes(diff, parseDiffNotesFile(raw), target) };
  } catch (err) {
    const notice = (err as NodeJS.ErrnoException).code === 'ENOENT'
      ? undefined : '本地说明文件无法读取，请重新保存改动说明。';
    return { ...diff, tab, language, notes: new Map(), notice };
  }
}

export function diffBlockAt(review: CapturedDiffReview, editor: vscode.TextEditor | undefined): string | undefined {
  if (editor === undefined) return undefined;
  const uri = editor.document.uri.toString();
  const original = uri === review.tab.original.toString();
  if (!original && uri !== review.tab.modified.toString()) return undefined;
  const line = editor.selection.active.line + 1;
  return review.blocks.find((block) => {
    const start = original ? block.oldStart : block.newStart;
    const count = original ? block.oldLines : block.newLines;
    return Math.max(1, start) <= line && line <= Math.max(1, start + Math.max(0, count - 1));
  })?.id;
}

export async function revealDiffBlock(tab: ActiveDiff, block: DiffBlock): Promise<void> {
  if (activeDiffTab()?.key !== tab.key) return;
  const preferred = block.newLines === 0 ? tab.original : tab.modified;
  const visible = vscode.window.visibleTextEditors.find((editor) => editor.document.uri.toString() === preferred.toString());
  if (visible !== undefined) {
    const start = block.newLines === 0 ? block.oldStart : block.newStart;
    const point = new vscode.Position(Math.min(visible.document.lineCount - 1, Math.max(0, start - 1)), 0);
    visible.selection = new vscode.Selection(point, point);
    visible.revealRange(visible.selection, vscode.TextEditorRevealType.InCenter);
    return;
  }
  const after = await vscode.workspace.openTextDocument(tab.modified);
  const line = Math.min(after.lineCount - 1, Math.max(0, block.newStart - 1));
  if (activeDiffTab()?.key !== tab.key) return;
  await vscode.commands.executeCommand('vscode.diff', tab.original, tab.modified, tab.label, {
    preserveFocus: true,
    selection: new vscode.Range(line, 0, line, 0),
  });
}

const RULES_MARKER = '<!-- hover-ai:diff-notes-v1 -->';
const RULES_END_MARKER = '<!-- /hover-ai:diff-notes-v1 -->';
const LEGACY_RULE_SCOPE = '完成 C/C++ 代码改动和验证后';
const RULE_SCOPE = '完成文本源码改动和验证后';
const IGNORE_MARKER = '# Hover AI local diff notes';
const IGNORE_RULES = `${IGNORE_MARKER}\n/.gitignore\n/diff-notes.js\n/diff-notes-LICENSE\n/diff-notes.json\n/diff-notes.json.*\n/note-input-*.json\n`;
const RULES = `
${RULES_MARKER}
## Hover AI 改动说明

${RULE_SCOPE}，如果项目根目录下存在 \`.hover-ai/diff-notes.js\`，为本次实际修改的 Diff 块写本地说明。

1. 对每个修改的项目相对路径，在仓库根运行 \`node .hover-ai/diff-notes.js list --file "<路径>"\`。默认比较暂存区到工作区；如果本次改动已暂存，改用 \`--compare staged\`。
2. 只为本次改到的块写一条说明，使用 list 返回的原样 id。将说明数组保存为 \`.hover-ai/note-input-<用途>.json\`，每条包含 \`id\`、\`what\`（改了什么）、\`why\`（为什么改）、\`behavior\`（改动前后）和 \`impact\`（影响与验证）。使用中文，材料不足时如实说明。
3. 用同一比较基准运行 \`node .hover-ai/diff-notes.js write --file "<路径>" --input ".hover-ai/note-input-<用途>.json"\`。如果返回 id 不匹配，重新运行 list。保留其他人的改动与说明。

生成的 helper、说明和临时输入是本地文件。
${RULES_END_MARKER}
`;

async function readLocalText(filename: string): Promise<string> {
  try {
    return await readFile(filename, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return '';
  }
}

async function appendSection(filename: string, marker: string, content: string): Promise<void> {
  const previous = await readLocalText(filename);
  if (!previous.includes(marker)) {
    await appendFile(filename, `${previous && !previous.endsWith('\n') ? '\n' : ''}${content}`, 'utf8');
  }
}

async function installAgentRules(filename: string): Promise<void> {
  const previous = await readLocalText(filename);
  const start = previous.indexOf(RULES_MARKER);
  if (start < 0) {
    await appendFile(filename, `${previous && !previous.endsWith('\n') ? '\n' : ''}${RULES}`, 'utf8');
    return;
  }
  const end = previous.indexOf(RULES_END_MARKER, start);
  if (end < 0) return;
  const managed = previous.slice(start, end);
  const updated = managed.replace(LEGACY_RULE_SCOPE, RULE_SCOPE);
  if (managed !== updated) {
    await writeFile(filename, previous.slice(0, start) + updated + previous.slice(end), 'utf8');
  }
}

export async function enableDiffNotes(extensionPath: string): Promise<string> {
  const file = activeDiffTab()?.modified ?? vscode.window.activeTextEditor?.document.uri;
  const folders = vscode.workspace.workspaceFolders ?? [];
  const directory = file === undefined
    ? (folders.length === 1 ? folders[0]?.uri.fsPath : undefined)
    : path.dirname(sourcePath(file));
  if (directory === undefined) throw new Error('请先在要启用说明的 Git 项目中打开一个文件。');
  const repo = await gitRootOf(directory);
  if (repo === undefined) throw new Error('当前文件所在目录没有找到 Git 仓库。');
  const notes = path.join(repo, NOTES_DIRECTORY);
  const agents = path.join(repo, 'AGENTS.md');
  if (vscode.workspace.textDocuments.some((doc) => doc.uri.fsPath === agents && doc.isDirty)) {
    throw new Error('请先保存 AGENTS.md，再启用改动说明。');
  }
  await mkdir(notes, { recursive: true });
  await appendSection(path.join(notes, '.gitignore'), IGNORE_MARKER, IGNORE_RULES);
  for (const [source, target] of [['diff-notes.js', 'diff-notes.js'], ['vendor/diff-LICENSE', 'diff-notes-LICENSE']] as const) {
    try {
      await copyFile(path.join(extensionPath, 'dist', source), path.join(notes, target), constants.COPYFILE_EXCL);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  await installAgentRules(agents);
  return repo;
}
