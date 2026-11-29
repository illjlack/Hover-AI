import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  identifyDiffBlocks, MAX_NOTES_BYTES, normaliseDiffPath, NOTES_DIRECTORY, NOTES_FILE,
  NOTES_SCHEMA_VERSION, parseDiffNote, parseDiffNotesFile,
} from './core/diff-notes.ts';
import type { DiffNotesFile, DiffTarget, FileDiffBlocks } from './core/diff-notes.ts';

const HELP = `Usage:
  node .hover-ai/diff-notes.js list  --file <relative-path> [--repo <dir>] [--compare working|staged|head]
  node .hover-ai/diff-notes.js write --file <relative-path> --input <json-file> [--repo <dir>] [--compare working|staged|head]

working = index to worktree (default); staged = HEAD to index; head = HEAD to worktree.
The input JSON is an array of { id, what, why, behavior, impact } notes from the current list.
`;

function git(repo: string, args: string[]): string {
  const result = spawnSync('git', ['-C', repo, '--literal-pathspecs', ...args], {
    encoding: 'utf8', timeout: 8_000, maxBuffer: 1_000_000, windowsHide: true,
  });
  if (result.error !== undefined) throw new Error(`Git 读取失败：${result.error.message}`);
  if (result.status !== 0) throw new Error(result.stderr.trim() || 'Git 读取失败。');
  return result.stdout;
}

function readWorktree(repo: string, file: string): string {
  const filename = path.join(repo, ...file.split('/'));
  try {
    const stat = statSync(filename);
    if (!stat.isFile() || stat.size > 800_000) throw new Error('工作区文件过大或不是普通文本文件。');
    return readFileSync(filename, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
}

function readIndex(repo: string, file: string): string {
  const entries = git(repo, ['ls-files', '--stage', '--', file]).trim();
  if (entries === '') return '';
  if (entries.split('\n').length !== 1) throw new Error('文件有合并冲突，请先处理冲突再写改动说明。');
  return git(repo, ['show', `:${file}`]);
}

function readHead(repo: string, file: string): string {
  return git(repo, ['ls-tree', '--name-only', 'HEAD', '--', file]).trim() === ''
    ? '' : git(repo, ['show', `HEAD:${file}`]);
}

function currentDiff(repo: string, file: string, compare: string): FileDiffBlocks {
  const before = compare === 'working' ? readIndex(repo, file) : readHead(repo, file);
  const after = compare === 'staged' ? readIndex(repo, file) : readWorktree(repo, file);
  return identifyDiffBlocks(file, before, after);
}

function saveNotes(repo: string, diff: FileDiffBlocks, target: DiffTarget, text: string): void {
  if (Buffer.byteLength(text) > MAX_NOTES_BYTES) throw new Error('输入说明文件过大。');
  const raw: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('输入必须是非空的说明数组。');
  const notes = raw.map(parseDiffNote);
  const blockIds = new Set(diff.blocks.map(({ id }) => id));
  const noteIds = new Set(notes.map(({ id }) => id));
  if (noteIds.size !== notes.length || notes.some(({ id }) => !blockIds.has(id))) {
    throw new Error('存在重复或已不在当前差异中的 id，请重新运行 list 核对。');
  }

  const directory = path.join(repo, NOTES_DIRECTORY);
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, NOTES_FILE);
  const lock = `${file}.lock`;
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(lock, 'wx');
  try {
    let payload: DiffNotesFile;
    try {
      payload = parseDiffNotesFile(readFileSync(file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      payload = { version: NOTES_SCHEMA_VERSION, files: [] };
    }
    const existing = payload.files.find((entry) => entry.file === diff.file && entry.baseHash === diff.baseHash && entry.target === target);
    if (existing !== undefined) existing.notes = [...existing.notes.filter((note) => !noteIds.has(note.id)), ...notes];
    else payload.files.push({ file: diff.file, baseHash: diff.baseHash, target, notes });
    const json = JSON.stringify(payload, null, 2) + '\n';
    if (Buffer.byteLength(json) > MAX_NOTES_BYTES) throw new Error('本地说明已满，请先清理历史记录。');
    writeFileSync(temporary, json, { flag: 'wx' });
    renameSync(temporary, file);
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
    rmSync(temporary, { force: true });
  }
}

function main(argv: string[]): void {
  const subcommand = argv[0];
  if (subcommand === undefined || subcommand === '--help') {
    console.log(HELP);
    return;
  }
  if (subcommand !== 'list' && subcommand !== 'write') throw new Error(HELP);
  const options = new Map<string, string>();
  for (let i = 1; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (key === undefined || !['--file', '--repo', '--compare', '--input'].includes(key) || value === undefined
      || value.startsWith('--') || options.has(key)) throw new Error(HELP);
    options.set(key, value);
  }
  const fileArg = options.get('--file');
  const inputArg = options.get('--input');
  const compare = options.get('--compare') ?? 'working';
  if (fileArg === undefined || (subcommand === 'write' ? inputArg === undefined : inputArg !== undefined)
    || !['working', 'staged', 'head'].includes(compare)) throw new Error(HELP);
  const repo = git(path.resolve(options.get('--repo') ?? '.'), ['rev-parse', '--show-toplevel']).trim();
  const diff = currentDiff(repo, normaliseDiffPath(fileArg), compare);
  if (inputArg === undefined) console.log(JSON.stringify(diff, null, 2));
  else {
    saveNotes(repo, diff, compare === 'staged' ? 'index' : 'worktree', readFileSync(inputArg, 'utf8'));
    console.log(`已写入 ${NOTES_DIRECTORY}/${NOTES_FILE}`);
  }
}

try {
  main(process.argv.slice(2));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
}
