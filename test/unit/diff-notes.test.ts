import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { identifyDiffBlocks, matchDiffNotes, parseDiffNotesFile } from '../../src/core/diff-notes.ts';
import type { DiffNote, DiffNotesFile, FileDiffBlocks } from '../../src/core/diff-notes.ts';

function note(id: string): DiffNote {
  return { id, what: '调整重试', why: '覆盖瞬时错误', behavior: '从一次改成三次', impact: '确认超时时间' };
}

const base = '// start\n\nint limit() {\n  return 1;\n}\n';
const changed = base.replace('return 1', 'return 3');

test('工作区前面插入几行时，原有改动的说明随新行号移动', () => {
  const original = identifyDiffBlocks('src/retry.cpp', base, changed);
  const block = original.blocks[0];
  assert.ok(block);
  const manifest: DiffNotesFile = { version: 1, files: [{ file: original.file, baseHash: original.baseHash, target: 'worktree', notes: [note(block.id)] }] };
  const shifted = identifyDiffBlocks('src/retry.cpp', base, '// extra\n// another\n' + changed);
  const matched = shifted.blocks.find((candidate) => candidate.id === block.id);
  assert.ok(matched);
  assert.equal(matched.newStart, block.newStart + 2);
  assert.equal(matchDiffNotes(shifted, manifest, 'worktree').get(block.id)?.why, '覆盖瞬时错误');
  assert.equal(matchDiffNotes(shifted, manifest, 'index').size, 0);
  const differentBase = identifyDiffBlocks('src/retry.cpp', base.replace('// start', '// other baseline'), '// extra\n// another\n' + changed);
  assert.equal(matchDiffNotes(differentBase, manifest, 'worktree').size, 0);
  assert.equal(matchDiffNotes(identifyDiffBlocks('src/retry.cpp', base, changed.replace('return 3', 'return 7')), manifest, 'worktree').size, 0);
});

test('同一位置存在重复说明时不猜，文件名也必须匹配', () => {
  const diff = identifyDiffBlocks('one.cpp', base, changed);
  const block = diff.blocks[0];
  assert.ok(block);
  const file = { file: diff.file, baseHash: diff.baseHash, target: 'worktree' as const, notes: [note(block.id)] };
  const manifest: DiffNotesFile = { version: 1, files: [file, file] };
  assert.equal(matchDiffNotes(diff, manifest, 'worktree').size, 0);
  assert.equal(matchDiffNotes(identifyDiffBlocks('two.cpp', base, changed), { ...manifest, files: [file] }, 'worktree').size, 0);
});

test('Codex helper 在真实 Git 仓库中列出稳定 id、保留既有说明并隔离暂存区', (t) => {
  const repo = mkdtempSync(path.join(tmpdir(), 'hover-ai-notes-cli-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const helper = path.resolve('src/diff-notes-cli.ts');
  function run(command: string, args: string[]): string {
    const result = spawnSync(command, args, { cwd: repo, encoding: 'utf8', timeout: 12_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  const git = (...args: string[]) => run('git', ['-c', 'core.autocrlf=false', ...args]);
  const cli = (...args: string[]) => run(process.execPath, [helper, ...args]);
  git('init', '-q');
  const filename = path.join(repo, 'retry.cpp');
  writeFileSync(filename, base);
  git('add', 'retry.cpp');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  writeFileSync(filename, changed);
  const initial = JSON.parse(cli('list', '--file', 'retry.cpp')) as FileDiffBlocks;
  const initialBlock = initial.blocks[0];
  assert.ok(initialBlock);
  const notesInput = path.join(repo, 'input.json');
  writeFileSync(notesInput, JSON.stringify([note(initialBlock.id)]));
  cli('write', '--file', 'retry.cpp', '--input', notesInput);
  writeFileSync(filename, '// independent edit\n' + changed);
  const shifted = JSON.parse(cli('list', '--file', 'retry.cpp')) as FileDiffBlocks;
  const noteFile = path.join(repo, '.hover-ai', 'diff-notes.json');
  const stored = parseDiffNotesFile(readFileSync(noteFile, 'utf8'));
  assert.equal(matchDiffNotes(shifted, stored, 'worktree').size, 1);
  assert.equal(matchDiffNotes(shifted, stored, 'index').size, 0);
  git('add', 'retry.cpp');
  const staged = JSON.parse(cli('list', '--file', 'retry.cpp', '--compare', 'staged')) as FileDiffBlocks;
  assert.equal(staged.baseHash, initial.baseHash);
  assert.equal(matchDiffNotes(staged, stored, 'index').size, 0);
  cli('write', '--file', 'retry.cpp', '--compare', 'staged', '--input', notesInput);
  const both = parseDiffNotesFile(readFileSync(noteFile, 'utf8'));
  assert.equal(matchDiffNotes(staged, both, 'index').size, 1);
  assert.equal(matchDiffNotes(shifted, both, 'worktree').size, 1);
});
