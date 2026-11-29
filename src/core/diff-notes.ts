import { createHash } from 'node:crypto';
import { structuredPatch } from 'diff';
import type { CodeAnalysisInput, CodeAnalysisSections } from './code-analysis.ts';

export const NOTES_DIRECTORY = '.hover-ai';
export const NOTES_FILE = 'diff-notes.json';
export const MAX_NOTES_BYTES = 2_000_000;
export const NOTES_SCHEMA_VERSION = 1;

export interface DiffBlock {
  id: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  material: string;
}

export interface FileDiffBlocks {
  file: string;
  baseHash: string;
  blocks: DiffBlock[];
}

export interface DiffNote extends CodeAnalysisSections {
  id: string;
  why: string;
}

export interface DiffNotesFile {
  version: 1;
  files: { file: string; baseHash: string; target: DiffTarget; notes: DiffNote[] }[];
}

export type DiffTarget = 'worktree' | 'index';

export function normaliseDiffText(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function normaliseDiffPath(file: string): string {
  const relative = file.replace(/\\/g, '/').replace(/^\.\//, '');
  if (relative.split('/').some((part) => part === '..' || part === '.' || part === '')
    || relative.includes('\0') || /^[A-Za-z]:/.test(relative)) {
    throw new Error('改动说明需要一个有效的项目相对路径。');
  }
  return relative;
}

/** A block describes a contiguous edit without line-number-dependent context on the right. */
export function identifyDiffBlocks(file: string, original: string, modified: string): FileDiffBlocks {
  const relative = normaliseDiffPath(file);
  if (original.includes('\0') || modified.includes('\0')) throw new Error('当前比较含有非文本数据。');
  if (original.length + modified.length > 800_000) throw new Error('文件过大，无法逐块提取差异。');
  const before = normaliseDiffText(original);
  const after = normaliseDiffText(modified);
  const baseHash = hash(before);
  const patch = structuredPatch(relative, relative, before, after, undefined, undefined, {
    context: 0, timeout: 300, maxEditLength: 12_000,
  });
  if (patch === undefined) throw new Error('差异过大，无法逐块匹配说明。');
  return {
    file: relative, baseHash,
    blocks: patch.hunks.map(({ oldStart, oldLines, newStart, newLines, lines }) => ({
      id: hash(JSON.stringify([relative, baseHash, oldStart, oldLines, lines])),
      oldStart, oldLines, newStart, newLines,
      material: [
        `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`,
        ...lines,
      ].join('\n'),
    })),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function noteText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 2_000;
}

export function parseDiffNote(value: unknown): DiffNote {
  if (!isRecord(value) || !isHash(value.id) || !noteText(value.what) || !noteText(value.why)
    || !noteText(value.behavior) || !noteText(value.impact)) {
    throw new Error('改动说明需提供有效的 id、what、why、behavior 和 impact。');
  }
  return { id: value.id, what: value.what, why: value.why, behavior: value.behavior, impact: value.impact };
}

export function parseDiffNotesFile(text: string): DiffNotesFile {
  if (Buffer.byteLength(text) > MAX_NOTES_BYTES) throw new Error('改动说明文件过大。');
  const raw: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!isRecord(raw) || raw.version !== NOTES_SCHEMA_VERSION || !Array.isArray(raw.files)) {
    throw new Error('改动说明文件的格式不受支持。');
  }
  return {
    version: NOTES_SCHEMA_VERSION,
    files: raw.files.map((file: unknown) => {
      if (!isRecord(file) || typeof file.file !== 'string' || !isHash(file.baseHash) || !Array.isArray(file.notes)) {
        throw new Error('改动说明文件缺少项目路径、比较基准或改动块。');
      }
      if (file.target !== 'worktree' && file.target !== 'index') throw new Error('改动说明缺少比较目标。');
      return { file: normaliseDiffPath(file.file), baseHash: file.baseHash, target: file.target, notes: file.notes.map(parseDiffNote) };
    }),
  };
}

export function matchDiffNotes(diff: FileDiffBlocks, manifest: DiffNotesFile, target: DiffTarget): Map<string, DiffNote> {
  const matching = new Map<string, DiffNote>();
  const ambiguous = new Set<string>();
  const blockIds = new Set(diff.blocks.map(({ id }) => id));
  for (const file of manifest.files) {
    if (file.file !== diff.file || file.baseHash !== diff.baseHash || file.target !== target) continue;
    for (const note of file.notes) {
      if (!blockIds.has(note.id) || ambiguous.has(note.id)) continue;
      if (matching.has(note.id)) {
        matching.delete(note.id);
        ambiguous.add(note.id);
      } else {
        matching.set(note.id, note);
      }
    }
  }
  return matching;
}

export function codeAnalysisForBlock(file: string, block: DiffBlock, language?: string): CodeAnalysisInput {
  return {
    kind: 'diff', subtitle: `${file}:${Math.max(1, block.newStart)}`, material: block.material,
    ...(language === undefined ? {} : { language }),
  };
}
