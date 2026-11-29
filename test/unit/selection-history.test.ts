import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readSelectionHistory } from '../../src/vscode/selection-history.ts';

test('Git 证据按真实父版本处理时间线、重命名和合并的第二父版本', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'hover-ai-git-evidence-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const oldPath = join(repo, 'before.c');
  const newPath = join(repo, 'after.c');
  const text = (value: number) => [
    'int compute_retry_limit(void) {',
    '  /* Keep the base retry policy stable between builds. */',
    `  int retries = ${value};`,
    '  if (retries < 0) return 0;',
    '  return retries;',
    '}',
    '',
  ].join('\n');
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test Author');
  git('config', 'user.email', 'test@example.test');
  writeFileSync(oldPath, text(1));
  git('add', 'before.c');
  git('commit', '-qm', 'Initial retry limit');
  const original = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'notes.txt'), 'Only documentation changed.\n');
  git('add', 'notes.txt');
  git('commit', '-qm', 'Document the policy');
  const actualParent = git('rev-parse', 'HEAD');
  git('mv', 'before.c', 'after.c');
  writeFileSync(newPath, text(2));
  git('commit', '-qam', 'Rename and adjust retry limit');
  const renamed = git('rev-parse', 'HEAD');
  const signal = new AbortController().signal;

  for (const side of ['before', 'after'] as const) {
    const evidence = await readSelectionHistory({
      path: side === 'before' ? oldPath : newPath, otherPath: side === 'before' ? newPath : oldPath,
      ref: renamed, beforeRef: original, side,
    }, 3, 3, signal);
    assert.equal(evidence.hash, renamed);
    assert.equal(evidence.parent, actualParent);
    assert.equal(evidence.beforePath, 'before.c');
    assert.equal(evidence.afterPath, 'after.c');
    assert.match(evidence.patch, /-  int retries = 1;\r?\n\+  int retries = 2;/);
  }
  await assert.rejects(readSelectionHistory({ path: newPath, ref: renamed, side: 'after' }, 5, 5, signal),
    /选区没有命中/, '重命名本身不能把未修改的行算成新增');

  git('switch', '-qc', 'side');
  writeFileSync(newPath, text(4));
  git('commit', '-qam', 'Change the side branch retry limit');
  const sideParent = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  writeFileSync(join(repo, 'notes.txt'), 'Main branch changed documentation.\n');
  git('commit', '-qam', 'Update main branch notes');
  git('merge', '--no-ff', '--no-commit', 'side');
  writeFileSync(newPath, text(5));
  git('add', 'after.c');
  git('commit', '-qm', 'Use the final retry limit when merging');
  const merge = git('rev-parse', 'HEAD');
  const evidence = await readSelectionHistory({
    path: newPath, ref: merge, beforeRef: `${merge}^2`, side: 'before',
  }, 3, 3, signal);
  assert.equal(evidence.parent, sideParent);
  assert.match(evidence.patch, /-  int retries = 4;\r?\n\+  int retries = 5;/);
  await assert.rejects(readSelectionHistory({ path: oldPath, otherPath: newPath, ref: merge, beforeRef: original, side: 'before' }, 3, 3, signal),
    /旧版与提交父版本不同/);
});
