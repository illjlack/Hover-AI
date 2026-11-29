/**
 * `src/core/index/tags-source.ts` 的**缓存语义**：成功永久缓存、失败缓存带 TTL。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 这里钉的和「向上查找」那份的分工
 * ─────────────────────────────────────────────────────────────────────────
 * `tags-source-findup.test.ts` 钉「索引在父目录也能找到」与 TTL 过期的重探；
 * 本文件钉状态机的其余部分：成功返回同一句柄、打不开按候选推进、dispose 的终态。
 *
 * 审计记录（`docs/notes/commander-open-issues.md` §71.2）曾写明：把「只试一次」
 * 的短路去掉后原有测试**没有变红**。本文件保留那批用例，并把「失败在 TTL 内
 * 确实不重探」变成显式断言（用的是缺省时钟，不注入 `now`：默认 TTL 是 30 秒，
 * 用例跑不到那么久，所以「写完 tags 再 get 仍为 null」就是「没有重探」的证据）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么每个用例都传 `maxUpLevels: 0`
 * ─────────────────────────────────────────────────────────────────────────
 * 工作区建在 `os.tmpdir()` 下，而向上查找会看 `/tmp`、`/`。若本机（或 CI）在那些
 * 目录里恰好有 `.codeindex`，这些「本机没有索引」的用例会误加载到它。钉死 0 层
 * 让用例只表达「根层没有索引」这一件事，与机器环境无关。
 * 「索引在父目录」的情形另由 `tags-source-findup.test.ts` 用显式深度覆盖。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么用真实临时目录
 * ─────────────────────────────────────────────────────────────────────────
 * 「失败后再次 get 是否重新探测磁盘」只有在真文件系统上才可观测：mock 掉
 * `existsSync` 等于把被测逻辑本身替换掉。这里的每个用例都在 `os.tmpdir()`
 * 下 `mkdtemp` 一个独立工作区，用例结束统一 `rmSync`。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTagIndexSource } from '../../../src/core/index/tags-source.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

/** 每个用例一个独立临时工作区根；由 after 钩子统一递归删除。 */
const CLEANUP: string[] = [];

test.after(() => {
  for (const dir of CLEANUP.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const ws = mkdtempSync(join(tmpdir(), 'hover-ai-tags-cache-'));
  CLEANUP.push(ws);
  return ws;
}

/** 最小 tags：一条 `Helper` 定义。行号写 3，与 `a.cpp` 的假想定义位一致。 */
function tagsText(workspaceRoot: string): string {
  return [
    '!_TAG_FILE_FORMAT\t2\t/extended format/',
    '!_TAG_FILE_SORTED\t1\t/0=unsorted, 1=sorted, 2=foldcase/',
    `Helper\t${join(workspaceRoot, 'src', 'a.cpp')}\t3;"\tf\tline:3\tnamespace:OHOS::Rosen`,
    '',
  ].join('\n');
}

/** 写 `.codeindex/<name>`；目录不存在时一并补上。 */
function writeTags(ws: string, name = 'graphic.tags'): string {
  mkdirSync(join(ws, '.codeindex'), { recursive: true });
  const file = join(ws, '.codeindex', name);
  writeFileSync(file, tagsText(ws));
  return file;
}

/* ------------------------------------------------------------------ */
/* 1. 失败也缓存：这是设计的核心，也是最容易在重构中被悄悄删掉的一行     */
/* ------------------------------------------------------------------ */

test('tags-source：失败结论被缓存——首次 get() 为 null 后落地索引，再 get() 仍为 null', () => {
  const ws = makeWorkspace();
  // 首次 get() 时连 `.codeindex` 目录都不存在，两个候选都探测不到。
  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: 0 });
  assert.equal(source.get(), null, '没有 .codeindex 时首次 get() 必须是 null');

  // 失败之后才出现索引：按「一次 activate 只试一次」契约，运行期新建的索引不生效。
  writeTags(ws, 'graphic.tags');
  assert.equal(
    source.get(),
    null,
    '失败必须缓存：后续 get() 不得重新探测磁盘（否则每次悬停都 stat 两个不存在的路径）',
  );
  // 再试一次，排除「只多缓存一层」的写法（比如第二次才开始缓存）。
  assert.equal(source.get(), null, '第三次 get() 同样命中失败缓存');
  source.dispose();
});

test('tags-source：失败结论同样覆盖 all.tags——先败后建 all.tags 也不会被看到', () => {
  const ws = makeWorkspace();
  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: 0 });
  assert.equal(source.get(), null);
  // 只建兜底候选：若实现按「每个候选各试一次」会在第二次 get() 重新走循环并命中它。
  writeTags(ws, 'all.tags');
  assert.equal(source.get(), null, 'all.tags 后建同样不应被看到：失败是整体结论，不是逐候选结论');
  source.dispose();
});

test('tags-source：workspaceRoot 为 null 的结论也被缓存（不是每次都判断）', () => {
  const source = createTagIndexSource({ workspaceRoot: null });
  assert.equal(source.get(), null);
  // 这里无法改变 workspaceRoot（构造时定死），断言点在于「返回 null 且不抛」，
  // 并顺带确认第二次调用仍然安全（不会因为 attempted 短路顺序变化而抛）。
  assert.equal(source.get(), null);
  source.dispose();
});

/* ------------------------------------------------------------------ */
/* 2. 成功也缓存：文件消失后返回的仍是同一个句柄                         */
/* ------------------------------------------------------------------ */

test('tags-source：成功结论被缓存——删除 tags 文件后 get() 返回同一实例', () => {
  const ws = makeWorkspace();
  const tagsPath = writeTags(ws);
  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: 0 });
  const first = source.get();
  assert.notEqual(first, null, '索引存在时应加载成功');
  assert.equal(first?.tagsPath, tagsPath);
  const before = first?.findDefinition('Helper');
  assert.notEqual(before, null, '夹具本身要能在索引里查到 Helper');

  unlinkSync(tagsPath);
  const second = source.get();
  // 引用相等是「没有重新打开文件」的最强证据：重开会先 existsSync 失败并返回 null。
  assert.equal(second, first, '成功之后 get() 必须返回缓存实例，不得重新打开文件');
  // fd 指向已 unlink 的 inode，Linux 上仍可读——这证明缓存的是「句柄」而不是「路径」。
  assert.deepEqual(second?.findDefinition('Helper'), before, '已缓存的句柄应仍能查询');
  source.dispose();
});

/* ------------------------------------------------------------------ */
/* 3. 打不开的候选不是终点：回退下一候选                                */
/* ------------------------------------------------------------------ */

test('tags-source：graphic.tags 打不开时回退 all.tags（失败按候选推进）', () => {
  const ws = makeWorkspace();
  // 用目录冒充 `graphic.tags`：openSync(dir, 'r') 在 Linux 上抛 EISDIR。
  mkdirSync(join(ws, '.codeindex', 'graphic.tags'), { recursive: true });
  const fallback = writeTags(ws, 'all.tags');
  const warnings: { event: string; fields?: Record<string, unknown> }[] = [];
  const source = createTagIndexSource({
    workspaceRoot: ws,
    maxUpLevels: 0,
    logger: { warn: (event, fields) => warnings.push({ event, fields }) },
  });
  assert.equal(source.get()?.tagsPath, fallback, '首候选打不开时应继续试 all.tags，而不是直接放弃');
  assert.equal(warnings.length, 1, '打不开要记一条 warn（排障可见）');
  assert.equal(warnings[0]?.event, 'index.tags-open-failed');
  assert.equal(warnings[0]?.fields?.['file'], 'graphic.tags');
  source.dispose();
});

test('tags-source：两个候选都打不开时返回 null 且记两条 warn（每候选一条）', () => {
  const ws = makeWorkspace();
  mkdirSync(join(ws, '.codeindex', 'graphic.tags'), { recursive: true });
  mkdirSync(join(ws, '.codeindex', 'all.tags'), { recursive: true });
  const warnings: string[] = [];
  const source = createTagIndexSource({
    workspaceRoot: ws,
    maxUpLevels: 0,
    logger: { warn: (event, fields) => warnings.push(`${event}:${String(fields?.['file'])}`) },
  });
  assert.equal(source.get(), null);
  assert.deepEqual(warnings, ['index.tags-open-failed:graphic.tags', 'index.tags-open-failed:all.tags']);
  source.dispose();
});

/* ------------------------------------------------------------------ */
/* 4. dispose 的语义：终止一次尝试，之后恒为 null                        */
/* ------------------------------------------------------------------ */

test('tags-source：dispose 之后 get() 恒为 null，即使文件仍在也不会重新加载', () => {
  const ws = makeWorkspace();
  writeTags(ws);
  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: 0 });
  assert.notEqual(source.get(), null);
  source.dispose();
  assert.equal(source.get(), null, 'fd 已关：不得再返回已关闭的索引');
  source.dispose(); // 幂等：重复调用安全
  assert.equal(source.get(), null);
});

test('tags-source：尚未 get() 就 dispose → 后续 get() 为 null（不会在关闭后加载）', () => {
  const ws = makeWorkspace();
  writeTags(ws);
  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: 0 });
  // 从未 get() 过：dispose 也要能封住后续加载，否则会返回一个无人负责关闭的 fd。
  source.dispose();
  assert.equal(source.get(), null, 'dispose 后的 get() 必须是 null，不得打开新 fd');
});
