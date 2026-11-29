/**
 * `index/staleness.ts` 的真实接线测试：`index/build.ts` 的"要不要重抽这个文件"
 * 必须由 `checkFileStaleness` 的三态决定，而不是内联的 mtime/size 比较。
 *
 * 为什么这份测试独立于 `staleness.test.ts`：那份钉的是**纯函数**的三态语义；
 * 这份钉的是**接线本身**——三态是否真的到达了行为改变处（跳过还是重抽）。
 * 项目里反复出现的失效模式是"模块有单测 ≠ 已接线"（`commander-open-issues.md`
 * §54 / §64），所以接线必须有单独一条测试，且要能随"接线被改坏"一起变红。
 *
 * 反向验证（提交说明里贴过 TAP）：把 `build.ts` 的 verdict 恒置 `'fresh'` 后，
 * 下面「mtime 变了必须重抽」「tomstone 必须重抽」「未索引必须重抽」三条会变红。
 *
 * 测试把 `test/fixtures/index/` 的合成夹具复制到临时目录再建库，
 * 不在仓库里落 `.db`，也不改 fixture 本身。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdtempSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildIndex, openIndexDatabase } from '../../src/core/index/build.ts';
import { INDEX_STATES } from '../../src/core/index/staleness.ts';
import type { SymbolDbLike } from '../../src/core/index/symboldb.ts';
import { initSyntax } from '../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../src/core/parse/treesitter.ts';

const REPO_ROOT = process.cwd();
const FIXTURES = join(REPO_ROOT, 'test', 'fixtures', 'index');
/** 用一个符号确实非空的 fixture，避免"零符号"被误读成"跳过"。 */
const FIXTURE_FILE = 'commands.h';

const tempDirs: string[] = [];
let syntax: SyntaxHandle;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 复制一份 fixture 当工作区，返回 `{ ws, relPath }`。 */
function makeWorkspace(): { ws: string; relPath: string } {
  const ws = join(tempDir('hover-ai-stale-wire-ws-'), 'ws');
  cpSync(FIXTURES, ws, { recursive: true });
  return { ws, relPath: FIXTURE_FILE };
}

function freshDb(): { db: SymbolDbLike; file: string } {
  const file = join(tempDir('hover-ai-stale-wire-db-'), 'hover-ai.db');
  return { db: openIndexDatabase(file), file };
}

/** 直接改库里的列，用来构造"库里状态与磁盘不一致"的三种情形。 */
function patchFileRow(db: SymbolDbLike, relPath: string, sets: string, ...params: unknown[]): number {
  const raw = db.prepare('SELECT id FROM files WHERE rel_path = ?').get(relPath) as
    | { id: number }
    | undefined;
  assert.ok(raw !== undefined, `前置：库里应有 ${relPath} 这一行`);
  db.prepare(`UPDATE files SET ${sets} WHERE id = ?`).run(...params, raw.id);
  return Number(raw.id);
}

function symbolCount(db: SymbolDbLike): number {
  const row = db.prepare('SELECT count(*) AS c FROM symbols').get() as { c: number };
  return Number(row.c);
}

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
  assert.ok(existsSync(FIXTURES), `fixture 目录不存在：${FIXTURES}`);
});

test.after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('接线基线：源码没改时第二次建库经 checkFileStaleness 判 fresh，全部 filesSkipped', async () => {
  const { ws, relPath } = makeWorkspace();
  const { db } = freshDb();
  try {
    const opts = { workspaceRoot: ws, roots: [relPath], out: 'unused' };
    const first = await buildIndex(opts, db, syntax);
    assert.equal(first.filesIndexed, 1, '首次必须真的抽取一次');
    assert.ok(first.symbolsWritten > 0, '前置：该 fixture 必须有符号，否则"跳过"无意义');

    const second = await buildIndex(opts, db, syntax);
    assert.equal(second.filesIndexed, 0, 'fresh 的文件不该重抽');
    assert.equal(second.filesSkipped, 1, 'fresh 的文件必须计为跳过（接线真的走了 fresh 分支）');
    assert.equal(second.symbolsWritten, 0);
  } finally {
    db.close();
  }
});

test('接线：磁盘 mtime 变了（内容不变）→ checkFileStaleness 判 stale，必须重抽而不是跳过', async () => {
  const { ws, relPath } = makeWorkspace();
  const { db } = freshDb();
  try {
    const opts = { workspaceRoot: ws, roots: [relPath], out: 'unused' };
    await buildIndex(opts, db, syntax);
    const symbolsBefore = symbolCount(db);

    // 把 mtime 推后 5 秒。若接线被改坏成恒 fresh，这里会 filesSkipped=1，
    // 本测试随后在 filesIndexed 上变红——这就是接线级反向验证。
    const path = join(ws, relPath);
    const stat = statSync(path);
    const future = new Date(stat.mtimeMs + 5000);
    utimesSync(path, future, future);

    const second = await buildIndex(opts, db, syntax);
    assert.equal(second.filesSkipped, 0, 'mtime 变了就不能再判 fresh');
    assert.equal(second.filesIndexed, 1, 'stale 的文件必须重抽');
    assert.equal(second.symbolsWritten, symbolsBefore, '内容没变，重抽应写回同样多的符号');
  } finally {
    db.close();
  }
});

test('接线：库里 index_state 不是"已索引"（如 tombstone）→ 判 stale，即使 mtime/size 一致', async () => {
  const { ws, relPath } = makeWorkspace();
  const { db } = freshDb();
  try {
    const opts = { workspaceRoot: ws, roots: [relPath], out: 'unused' };
    await buildIndex(opts, db, syntax);
    // 只改状态列，mtime/size 与磁盘保持一致——若接线仍用"mtime+size 相等就跳过"，
    // 这条会 filesSkipped=1 变红。这正是 checkFileStaleness 与内联判断的语义差。
    patchFileRow(db, relPath, 'index_state = ?', INDEX_STATES.gone);

    const second = await buildIndex(opts, db, syntax);
    assert.equal(second.filesSkipped, 0, 'tombstone 的行是 stale，不能被跳过');
    assert.equal(second.filesIndexed, 1, 'stale 的文件必须重抽');
    const state = db.prepare('SELECT index_state FROM files WHERE rel_path = ?').get(relPath) as {
      index_state: number;
    };
    assert.equal(Number(state.index_state), INDEX_STATES.indexed, '重抽后应回到已索引');
  } finally {
    db.close();
  }
});

test('接线：库里 index_state=0（未索引）→ 判 stale，已存在的行也要补抽', async () => {
  const { ws, relPath } = makeWorkspace();
  const { db } = freshDb();
  try {
    const opts = { workspaceRoot: ws, roots: [relPath], out: 'unused' };
    await buildIndex(opts, db, syntax);
    patchFileRow(db, relPath, 'index_state = ?', INDEX_STATES.pending);

    const second = await buildIndex(opts, db, syntax);
    assert.equal(second.filesSkipped, 0, '未索引的行不能被跳过');
    assert.equal(second.filesIndexed, 1, '未索引的已存在文件也要抽');
  } finally {
    db.close();
  }
});
