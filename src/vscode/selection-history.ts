import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface HistoricalSelection {
  path: string;
  ref: string;
  side: 'before' | 'after';
  beforeRef?: string;
  otherPath?: string;
}

function gitEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // Some Windows editor hosts pass a count but drop empty environment values.
  // Ignore an incomplete injection for these subprocesses so Git can open the repository.
  const count = Number(env.GIT_CONFIG_COUNT ?? '0');
  for (let index = 0; index < count; index++) {
    if (env[`GIT_CONFIG_KEY_${index}`] !== undefined && env[`GIT_CONFIG_VALUE_${index}`] !== undefined) continue;
    delete env.GIT_CONFIG_COUNT;
    break;
  }
  return env;
}

const PATCH_LIMIT = 2400;

function matchingHunks(patch: string, side: HistoricalSelection['side'], start: number, end: number): string {
  return patch.split(/(?=^@@ |^diff --git )/m).filter((hunk) => {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunk);
    if (header === null) return false;
    const first = Number(header[side === 'before' ? 1 : 3]);
    const count = Number(header[side === 'before' ? 2 : 4] ?? '1');
    return count > 0 && first <= end && first + count - 1 >= start;
  }).join('').trim();
}

function relatedChanges(patch: string, selected: string, side: HistoricalSelection['side']): string {
  const changedLines = selected.split('\n').filter((line) => line.startsWith(side === 'before' ? '-' : '+'));
  const identifiers = new Set(changedLines.flatMap((line) => line.match(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+){2,}\b/g) ?? []));
  if (!identifiers.size) return '';
  return patch.split(/(?=^diff --git )/m).flatMap((filePatch) => {
    const [header, ...hunks] = filePatch.split(/(?=^@@ )/m);
    const name = header?.split('\n')[0];
    if (!name?.startsWith('diff --git ')) return [];
    const matching = hunks.filter((hunk) => !selected.includes(hunk.trim()) && hunk.split('\n')
      .some((line) => /^[+-]/.test(line) && (line.match(/\b\w+\b/g) ?? []).some((word) => identifiers.has(word))));
    return matching.length ? [`${name}\n${matching.join('').slice(0, 850)}`] : [];
  }).slice(0, 3).join('\n');
}

export async function readSelectionHistory(source: HistoricalSelection, start: number, end: number, signal: AbortSignal) {
  const git = async (cwd: string, args: string[]): Promise<string> => {
    const { stdout } = await execFileAsync('git', ['--literal-pathspecs', '-c', 'core.quotePath=false', ...args], {
      cwd, signal, env: gitEnvironment(), windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024,
    });
    return stdout;
  };
  let directory = path.dirname(source.otherPath ?? source.path);
  while (!(await stat(directory).catch(() => undefined))?.isDirectory()) {
    const parent = path.dirname(directory);
    if (parent === directory) throw new Error('无法找到历史文件所属的 Git 仓库。');
    directory = parent;
  }
  const root = await git(directory, ['rev-parse', '--show-toplevel']).then((text) => text.trim()).catch(() => {
    signal.throwIfAborted();
    throw new Error('无法读取文件所属的 Git 仓库。');
  });
  const [hash, parents, message] = (await git(root, ['show', '--no-patch', '--encoding=UTF-8', '--format=%H%x00%P%x00%B', source.ref, '--'])).split('\0');
  if (!hash || parents === undefined || message === undefined) throw new Error('无法读取这次 Git 提交。');
  const parentRefs = parents ? parents.split(' ') : [];
  const comparedRef = source.beforeRef === undefined || !parentRefs.length ? undefined
    : (await git(root, ['rev-parse', '--verify', '--end-of-options', source.beforeRef]).catch(() => '')).trim();
  signal.throwIfAborted();
  const parent = comparedRef && parentRefs.includes(comparedRef) ? comparedRef : parentRefs[0];
  const relative = (file: string) => path.relative(root, file).split(path.sep).join('/');
  const flags = ['--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '-U0'];
  const comparison = parent ? ['diff', ...flags, parent, hash] : ['show', '--format=', '--root', ...flags, hash];
  const selectedPath = relative(source.path);
  const comparedPath = relative(source.otherPath ?? source.path);
  const timelineBefore = source.side === 'before' && source.beforeRef !== undefined && comparedRef !== parent;
  let afterPath = timelineBefore ? comparedPath : selectedPath;
  let beforePath = afterPath;
  if (parent !== undefined) {
    const changed = await git(root, ['diff', '--name-status', '-z', '--no-ext-diff', '--find-renames', parent, hash, '--'])
      .catch(() => '');
    signal.throwIfAborted();
    const fields = changed.split('\0');
    for (let index = 0; index + 1 < fields.length;) {
      const status = fields[index++];
      const file = fields[index++]!;
      if (!status?.startsWith('R') && !status?.startsWith('C')) continue;
      const renamed = fields[index++]!;
      if (source.side === 'before' ? selectedPath === file || (timelineBefore && comparedPath === renamed) : selectedPath === renamed) {
        beforePath = file;
        afterPath = renamed;
        break;
      }
    }
    if (source.beforeRef !== undefined && comparedRef !== parent) {
      // Timeline can compare to the previous commit that touched the file. Use the
      // actual parent patch only when both revisions show exactly the same old blob.
      const priorPath = source.side === 'before' ? selectedPath : comparedPath;
      const blob = (ref: string, file: string) => git(root, ['rev-parse', '--verify', '--end-of-options', `${ref}:${file}`])
        .then((value) => value.trim()).catch(() => '');
      const [shown, actual, ancestor] = await Promise.all([
        comparedRef ? blob(comparedRef, priorPath).then(async (value) =>
          value || (source.side === 'after' && priorPath === afterPath && beforePath !== afterPath
            ? await blob(comparedRef, beforePath) : '')) : '',
        blob(parent, beforePath),
        comparedRef ? git(root, ['merge-base', '--is-ancestor', comparedRef, parent]).then(() => true).catch(() => false) : false,
      ]);
      signal.throwIfAborted();
      const emptyTree = source.side === 'after' && !actual && comparedRef
        ? await git(root, ['ls-tree', comparedRef]).then((tree) => tree === '').catch(() => false) : false;
      signal.throwIfAborted();
      if (!emptyTree && (!ancestor || !shown || shown !== actual)) {
        throw new Error('这个对比的旧版与提交父版本不同。请从提交图直接打开该提交，再选择改动行。');
      }
    }
  }
  const files = [...new Set([beforePath, afterPath])];
  const filePatch = await git(root, [...comparison, '--', ...files]);
  const selected = matchingHunks(filePatch, source.side, start, end);
  if (!selected) throw new Error('选区没有命中这次提交的改动。请选中红色删除行或绿色新增行。');
  const commitPatch = await git(root, [...comparison, '--']).catch(() => {
    signal.throwIfAborted();
    return '';
  });
  const related = relatedChanges(commitPatch, selected, source.side);
  return { hash, message: message.trim(), patch: selected.slice(0, PATCH_LIMIT), related, parent, beforePath, afterPath };
}
