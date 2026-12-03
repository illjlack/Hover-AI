/**
 * `src/core/index/tags-source.ts` 的**向上查找**与**失败重试**语义。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要钉住的三件事
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **索引在父目录、工作区在子目录 → 加载成功**。这是 §74.43：`L2/.codeindex/` 与
 *    工作区 `L2/source/foundation/graphic/graphic_2d` 的关系。旧实现只查工作区根，
 *    于是「诊断说有索引、加载为 null」，跨文件调用关系全部消失。
 * 2. **`rootDir` 永远是传入的工作区根，不是命中索引的那一层。**
 *    `createTagIndex` 的 `relativePath`（`ctags.ts:580-585`）是纯字符串前缀裁剪，
 *    传 `L2` 会得到 `source/foundation/graphic/graphic_2d/rosen/...`，缓存 key 与
 *    跳转位置全部错位。下面的「relPath 是子目录相对的」用例就是这条的钉子。
 * 3. **失败结论有 TTL**。「先开空工作区、后用 CLI 生成索引」是常见流程，永久判死
 *    会让索引必须重载窗口才生效。TTL 注入成 0 即可在不 sleep 的前提下验证重探。
 *
 * 全部用 `os.tmpdir()` 下的临时目录，不依赖本机的 `/home/developer/L2`——
 * 测试要能在任何机器上跑，也不能往真实源码树里写任何东西。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createTagIndexSource,
  MAX_UP_LEVELS,
} from '../../../src/core/index/tags-source.ts';

/* ------------------------------------------------------------------ */
/* 夹具                                                                */
/* ------------------------------------------------------------------ */

/** 每个用例一个独立临时根；`after` 钩子统一递归删除。 */
const CLEANUP: string[] = [];

test.after(() => {
  for (const dir of CLEANUP.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 临时根目录（模拟 `/tmp/xxx` 层面的容器）。 */
function makeTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'hover-ai-tags-findup-'));
  CLEANUP.push(root);
  return root;
}

/**
 * 在 `dir/.codeindex/<name>` 写一份最小 tags，其中 `Helper` 定义在
 * `workspaceRoot/rosen/modules/a.cpp:3`。
 *
 * 为什么定义位置要落在**工作区内**：`relativePath` 只有在 absPath 以
 * `rootDir/` 开头时才返回非 null，这正是我们要断言的路径。
 */
function writeTagsAt(dir: string, workspaceRoot: string, name = 'graphic.tags'): string {
  const indexDir = join(dir, '.codeindex');
  mkdirSync(indexDir, { recursive: true });
  const file = join(indexDir, name);
  writeFileSync(
    file,
    [
      '!_TAG_FILE_FORMAT\t2\t/extended format/',
      '!_TAG_FILE_SORTED\t1\t/0=unsorted, 1=sorted, 2=foldcase/',
      `Helper\t${join(workspaceRoot, 'rosen', 'modules', 'a.cpp')}\t3;"\tf\tline:3\tnamespace:OHOS::Rosen`,
      '',
    ].join('\n'),
  );
  return file;
}

/**
 * 造一个「工作区在 n 层子目录、索引在临时根」的布局，返回工作区绝对路径。
 *
 * `depth` 是工作区根相对临时根的子路径层数：`depth=3` 即
 * `<tmp>/a/b/c`（索引在 `<tmp>/.codeindex`，与工作区间隔 3 层，向上跳 3 次）。
 */
function makeNested(root: string, depth: number): string {
  const segments = Array.from({ length: depth }, (_, i) => `d${i + 1}`);
  const ws = join(root, ...segments);
  mkdirSync(ws, { recursive: true });
  return ws;
}

/* ------------------------------------------------------------------ */
/* 1. 核心用例：索引在父目录、工作区在子目录                             */
/* ------------------------------------------------------------------ */

test('向上查找：索引在父目录、工作区在子目录 → 加载成功，且 relPath 是子目录相对的', () => {
  const root = makeTempRoot();
  writeTagsAt(root, makeNested(root, 3));
  const ws = join(root, 'd1', 'd2', 'd3');

  const source = createTagIndexSource({ workspaceRoot: ws });
  const index = source.get();
  assert.notEqual(index, null, '索引在上层目录时也必须能加载（§74.43 的修复点）');
  assert.equal(index?.tagsPath, join(root, '.codeindex', 'graphic.tags'));

  // ── rootDir 必须仍是工作区根，不是命中索引的那一层 ──
  // 若实现把 rootDir 传成 `root`，这里会得到 `d1/d2/d3/rosen/modules/a.cpp`。
  assert.equal(
    index?.relativePath(join(ws, 'rosen', 'modules', 'a.cpp')),
    'rosen/modules/a.cpp',
    'relPath 必须相对工作区根（缓存 key 与跳转位置都靠它）',
  );
  // 工作区之外的文件不能唯一定位——这是正确语义，不是 bug。
  assert.equal(
    index?.relativePath(join(root, 'other', 'b.cpp')),
    null,
    '工作区外的路径一律返回 null（不能拼出 ../）',
  );
  source.dispose();
});

test('向上查找：命中层级被如实报告（describe 的 upLevels / searchDir）', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 2);
  writeTagsAt(root, ws);

  const source = createTagIndexSource({ workspaceRoot: ws });
  assert.equal(source.describe().attempted, false, 'describe 不触发探测');
  assert.equal(source.get()?.tagsPath, join(root, '.codeindex', 'graphic.tags'));

  const observed = source.describe();
  assert.equal(observed.attempted, true);
  assert.equal(observed.index !== null, true);
  assert.equal(observed.loaded?.upLevels, 2, '两层子目录 → 向上跳 2 层命中');
  assert.equal(observed.loaded?.searchDir, root);
  assert.equal(observed.workspaceRoot, ws, 'describe 报告的是工作区根，不是命中层');
  source.dispose();
});

test('向上查找：工作区根这一层优先于父目录（近的层更可能是当前子系统）', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 2);
  // 根层与两级父层都有索引：应选工作区根的。
  writeTagsAt(root, ws); // 父层
  const near = writeTagsAt(ws, ws); // 工作区根本层

  const source = createTagIndexSource({ workspaceRoot: ws });
  assert.equal(source.get()?.tagsPath, near, '同层优先：不能为了更小的文件名跳层');
  assert.equal(source.describe().loaded?.upLevels, 0);
  source.dispose();
});

test('向上查找：同层内仍按 graphic.tags 优先于 all.tags', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 2);
  writeTagsAt(root, ws, 'graphic.tags');
  writeTagsAt(root, ws, 'all.tags');

  const source = createTagIndexSource({ workspaceRoot: ws });
  assert.equal(source.get()?.tagsPath, join(root, '.codeindex', 'graphic.tags'));
  source.dispose();
});

/* ------------------------------------------------------------------ */
/* 2. 边界：找不到 / 超出深度                                            */
/* ------------------------------------------------------------------ */

test('向上查找：一路都没有索引 → null，且 upLevels 不超过 MAX_UP_LEVELS', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 2);

  const source = createTagIndexSource({ workspaceRoot: ws });
  assert.equal(source.get(), null);
  const observed = source.describe();
  assert.equal(observed.loaded, null);
  assert.equal(observed.attempted, true);
  assert.equal(MAX_UP_LEVELS, 4, '深度是契约的一部分：主验收布局 graphic_2d → L2 需要向上跳 4 次');
  source.dispose();
});

test(`向上查找：索引在第 ${MAX_UP_LEVELS} 层外 → 不加载（深度上限生效）`, () => {
  const root = makeTempRoot();
  const ws = makeNested(root, MAX_UP_LEVELS + 1);
  // 索引在临时根，工作区在 MAX_UP_LEVELS+1 层之下：超出上限，不应当被找到。
  writeTagsAt(root, ws);

  const source = createTagIndexSource({ workspaceRoot: ws });
  assert.equal(
    source.get(),
    null,
    `向上只能找 ${MAX_UP_LEVELS} 层：再深就可能是别的项目的索引`,
  );
  source.dispose();
});

/*
 * 以下两条按**真实布局**写，是 MAX_UP_LEVELS 从 3 提到 4 的钉子。
 *
 * 真实布局：工作区根 `.../foundation/graphic/graphic_2d`，索引在 `L2/.codeindex/`。
 * 用 `a/b/c/d/e` 模拟这条链：`e` 是工作区根，`a` 是放 `.codeindex` 的最上层，
 * 从 `e` 走到 `a` 要跳 4 次（e→d→c→b→a）。旧的 MAX_UP_LEVELS=3 会在这条链上
 * 返回 null——正是「按 docs/install.md 推荐把工作区开在 graphic_2d」时跨文件
 * 调用方功能整个失效的原因。
 */
test('向上查找：真实五段布局（a/b/c/d/e，索引在 a）→ upLevels 恰为 4，能加载', () => {
  const top = makeTempRoot();
  const ws = join(top, 'a', 'b', 'c', 'd', 'e');
  mkdirSync(ws, { recursive: true });
  const indexDir = join(top, 'a');
  const tagsPath = writeTagsAt(indexDir, ws);

  const source = createTagIndexSource({ workspaceRoot: ws });
  assert.notEqual(
    source.get(),
    null,
    'a/b/c/d/e 到 a 是 4 次跳转：MAX_UP_LEVELS=3 会漏掉它（主验收场景）',
  );
  assert.equal(source.get()?.tagsPath, tagsPath);
  const observed = source.describe();
  assert.equal(observed.loaded?.upLevels, 4, '向上跳了 4 层才命中');
  assert.equal(observed.loaded?.searchDir, indexDir);
  source.dispose();
});

test('向上查找：索引正好超出第 5 层 → 返回 null（有上限，不会无限向上爬）', () => {
  const top = makeTempRoot();
  const ws = join(top, 'a', 'b', 'c', 'd', 'e');
  mkdirSync(ws, { recursive: true });
  // 索引放在 `a` 的上一层（即工作区根之上的第 5 个目录）：连工作区根共需探查 6 个
  // 目录、向上 5 次，超出 MAX_UP_LEVELS=4，必须放弃。
  writeTagsAt(top, ws);

  const source = createTagIndexSource({ workspaceRoot: ws });
  assert.equal(source.get(), null, '上限之外不得继续向上：这是搜索的尽头');
  assert.equal(source.describe().loaded, null);
  source.dispose();
});

test('向上查找：workspaceRoot 为 null → null，不碰磁盘也不抛错', () => {
  const source = createTagIndexSource({ workspaceRoot: null });
  assert.equal(source.get(), null);
  assert.equal(source.describe().workspaceRoot, null);
  source.dispose();
});

/* ------------------------------------------------------------------ */
/* 3. 打不开的候选：warn 一次、继续向上 / 换候选                         */
/* ------------------------------------------------------------------ */

test('向上查找：工作区根的 tags 打不开时回退到父目录的可用索引', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 2);
  // 工作区根本层放一个**目录**冒充 graphic.tags：open 会抛 EISDIR。
  mkdirSync(join(ws, '.codeindex', 'graphic.tags'), { recursive: true });
  const parentTags = writeTagsAt(root, ws);

  const warnings: { event: string; fields?: Record<string, unknown> }[] = [];
  const source = createTagIndexSource({
    workspaceRoot: ws,
    logger: { warn: (event, fields) => warnings.push({ event, fields }) },
  });
  assert.equal(source.get()?.tagsPath, parentTags, '坏候选不应终止向上查找');
  assert.equal(warnings.length, 1, '打不开要记 warn（排障可见）');
  assert.equal(warnings[0]?.fields?.['file'], 'graphic.tags');
  assert.deepEqual(
    source.describe().openFailures,
    [join(ws, '.codeindex', 'graphic.tags')],
    'describe 要能说出「文件在但打不开」，诊断据此区分两种失败',
  );
  source.dispose();
});

test('向上查找：坏候选的 warn 在 TTL 重试中不重复刷（按路径去重）', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 1);
  mkdirSync(join(ws, '.codeindex', 'graphic.tags'), { recursive: true });

  let clock = 0;
  const warnings: string[] = [];
  const source = createTagIndexSource({
    workspaceRoot: ws,
    failureRetryMs: 10,
    now: () => clock,
    logger: { warn: (event) => warnings.push(event) },
  });
  assert.equal(source.get(), null);
  assert.equal(warnings.length, 1);

  // 过期后重探，仍撞同一个坏文件：不应再记一条。
  clock = 100;
  assert.equal(source.get(), null);
  assert.equal(warnings.length, 1, '同一坏路径只 warn 一次，TTL 重试不能刷日志');
  source.dispose();
});

/* ------------------------------------------------------------------ */
/* 4. 失败结论的 TTL：失败可重试、成功永不重探                            */
/* ------------------------------------------------------------------ */

test('失败 TTL：过期后重探，后来出现的索引能被加载（先开空工作区、后建索引）', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 2);
  let clock = 0;

  const source = createTagIndexSource({
    workspaceRoot: ws,
    failureRetryMs: 1_000,
    now: () => clock,
  });
  assert.equal(source.get(), null, '首次没有索引');

  // TTL 内：结论仍缓存，不重新探测。
  const tagsPath = writeTagsAt(root, ws);
  clock = 500;
  assert.equal(source.get(), null, 'TTL 内必须复用失败结论');

  // TTL 外：重新探测并加载成功。
  clock = 1_001;
  assert.equal(
    source.get()?.tagsPath,
    tagsPath,
    'TTL 到期后必须重探——否则索引要重载窗口才生效（旧行为）',
  );
  assert.equal(source.describe().loaded?.upLevels, 2);
  source.dispose();
});

test('失败 TTL：成功后即使再过期也不重探（缓存的是 fd，不是路径）', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 1);
  const tagsPath = writeTagsAt(root, ws);
  let clock = 0;

  const source = createTagIndexSource({ workspaceRoot: ws, failureRetryMs: 10, now: () => clock });
  const first = source.get();
  assert.notEqual(first, null);

  clock = 10_000;
  const second = source.get();
  assert.equal(second, first, '成功结论永不过期：重探会漏 fd，也会丢已查名字的缓存');
  assert.equal(second?.tagsPath, tagsPath);
  source.dispose();
});

test('失败 TTL：dispose 之后即使 TTL 过期也不再加载', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 1);
  let clock = 0;
  const source = createTagIndexSource({ workspaceRoot: ws, failureRetryMs: 0, now: () => clock });
  assert.equal(source.get(), null);
  source.dispose();
  writeTagsAt(root, ws);
  clock = 100;
  assert.equal(source.get(), null, 'dispose 是终态：不能再打开新的 fd');
});

/* ------------------------------------------------------------------ */
/* 2. `.reading-index` 布局（ohos-wsl-reading 生成，`file` 是相对路径）  */
/* ------------------------------------------------------------------ */

/**
 * 在 `dir/.reading-index/<scope>/` 造一代索引，返回 tags 文件路径。
 *
 * 与 `.codeindex` 的两处差别都要落到夹具里，否则测试测不到真正的风险点：
 * - 文件名是分代的 `<scope>/generations/<gen>/tags`，要靠 `current.json` 找；
 * - `file` 字段是**相对路径**，基准是 `current.json` 的 `root`。
 */
function writeReadingTagsAt(
  dir: string,
  scope: string,
  opts: { root?: string; generation?: string; relFile?: string; line?: number } = {},
): string {
  const generation = opts.generation ?? 'gen-20261202';
  const scopeDir = join(dir, '.reading-index', scope);
  const genDir = join(scopeDir, 'generations', generation);
  mkdirSync(genDir, { recursive: true });
  const tagsPath = join(genDir, 'tags');
  writeFileSync(
    tagsPath,
    [
      '!_TAG_FILE_FORMAT\t2\t/extended format/',
      '!_TAG_FILE_SORTED\t1\t/0=unsorted, 1=sorted, 2=foldcase/',
      `!_TAG_PROC_CWD\t${opts.root ?? dir}\t//`,
      `SetTransactionFlags\t${opts.relFile ?? 'rosen/modules/a.cpp'}\t${String(opts.line ?? 12)};"\tf\tline:${String(opts.line ?? 12)}\tclass:RSFrameRateVote`,
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(scopeDir, 'current.json'),
    JSON.stringify({ generation, root: opts.root ?? dir }),
  );
  return tagsPath;
}

test('.reading-index：按 current.json 的代号打开，且相对 file 折成绝对路径', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 2);
  const tagsPath = writeReadingTagsAt(root, 'graphic', { root, relFile: 'd1/d2/rosen/modules/a.cpp', line: 12 });

  const source = createTagIndexSource({ workspaceRoot: ws, maxUpLevels: MAX_UP_LEVELS });
  const index = source.get();
  assert.notEqual(index, null, '.codeindex 不存在时应继续认 .reading-index，否则 L2 的 18G 索引等于没接');
  assert.equal(index?.tagsPath, tagsPath);
  const entry = index?.findDefinitions('SetTransactionFlags')[0];
  assert.equal(entry?.file, join(root, 'd1', 'd2', 'rosen', 'modules', 'a.cpp'), '相对 file 必须折成绝对路径');
  assert.equal(index?.relativePath(entry?.file ?? ''), 'rosen/modules/a.cpp', 'rootDir 仍是工作区根');
  source.dispose();
});

test('.reading-index：graphic 与 all 并存时先取 graphic', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 1);
  const graphic = writeReadingTagsAt(root, 'graphic');
  writeReadingTagsAt(root, 'all');

  const source = createTagIndexSource({ workspaceRoot: ws });
  assert.equal(source.get()?.tagsPath, graphic, '小索引先查：graphic 96MB vs all 6.1GB');
  source.dispose();
});

test('.reading-index：current.json 坏 / 指代的 tags 缺失 → 退回下一层，不抛错', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 1);
  const scopeDir = join(root, '.reading-index', 'graphic');
  mkdirSync(scopeDir, { recursive: true });
  writeFileSync(join(scopeDir, 'current.json'), '{ not json');
  writeTagsAt(root, ws);

  const source = createTagIndexSource({ workspaceRoot: ws });
  assert.equal(source.get()?.tagsPath, join(root, '.codeindex', 'graphic.tags'), '坏指针必须降级到 .codeindex');
  source.dispose();
});

test('.reading-index：同一层里 .codeindex 优先于 .reading-index', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 1);
  const codeindex = writeTagsAt(root, ws);
  writeReadingTagsAt(root, 'graphic');

  const source = createTagIndexSource({ workspaceRoot: ws });
  assert.equal(source.get()?.tagsPath, codeindex, '.codeindex 是为当前工作区专门生成的，同层优先');
  source.dispose();
});

test('.reading-index：同一层里 graphic 与 all 同时打开（getAll），get() 仍是第一个', () => {
  const root = makeTempRoot();
  const ws = makeNested(root, 1);
  const graphic = writeReadingTagsAt(root, 'graphic');
  const all = writeReadingTagsAt(root, 'all');

  const source = createTagIndexSource({ workspaceRoot: ws });
  const allIndexes = source.getAll();
  assert.deepEqual(allIndexes.map((index) => index.tagsPath), [graphic, all], '两个 scope 都要打开：graphic 覆盖子树、all 覆盖全仓');
  assert.equal(source.get()?.tagsPath, graphic, 'get() 保持旧语义 = getAll()[0]');
  assert.equal(source.describe().indexCount, 2, '诊断要能看出两个索引都开了');
  source.dispose();
  assert.deepEqual(source.getAll(), [], 'dispose 之后 getAll 也恒为空');
  assert.equal(source.describe().indexCount, 0, 'dispose 之后个数归零');
});
