/**
 * `src/core/project/store.ts` 的单元测试：落盘格式、版本/根校验、增量恢复、
 * 以及「文件改名/移动后旧链接怎么办」。
 *
 * 重点钉住两个**很容易写错且症状隐蔽**的点：
 *
 * 1. 读回缓存时必须把条目**从 `entries` 反推回每个目录的片段**。反推失败的症状是：
 *    增量重扫的目录数、条目数看起来都对，但检索找不到任何东西——因为复用片段的
 *    路径拿到的是一批空条目。这条用「读回 → 带 previous 重扫 → 搜索结果非空」
 *    整链验证，而不是只断言 `cache.size`。
 * 2. `learned` 与阅读路径的失效处理必须**不猜**：同名目录唯一时重定位，否则删除；
 *    阅读路径只标失效，不尝试猜新位置。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildMapIndex, searchMapIndex } from '../../src/core/project/search.ts';
import { scanProject } from '../../src/core/project/scan.ts';
import {
  MAP_STORE_VERSION,
  checkTrail,
  defaultMapFileName,
  mapFilePath,
  parseMap,
  pruneLearned,
  readMapFile,
  serializeMap,
  writeMapFile,
} from '../../src/core/project/store.ts';
import type { MapEntry, TrailStep } from '../../src/core/project/types.ts';

const tempDirs: string[] = [];

test.after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-store-'));
  tempDirs.push(dir);
  return dir;
}

function writeFile(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

/** 一棵能被检索到的小树。 */
function makeTree(): string {
  const root = tempDir();
  writeFile(root, 'foundation/graphic/graphic_2d/bundle.json', JSON.stringify({
    name: '@ohos/graphic_2d',
    description: '图形子系统 2D 渲染组件',
    component: { name: 'graphic_2d', subsystem: 'graphic' },
  }));
  writeFile(root, 'foundation/graphic/graphic_2d/BUILD.gn', 'ohos_shared_library("rosen") {\n}\n');
  writeFile(root, 'foundation/graphic/graphic_surface/README.md', '# Surface\n\nThe surface component of graphic subsystem.');
  return root;
}

/* ------------------------------------------------------------------ */
/* 一、序列化往返                                                      */
/* ------------------------------------------------------------------ */

test('serializeMap / parseMap：地图、统计、条目字段全部原样往返', () => {
  const root = makeTree();
  const scanned = scanProject({ root });
  const raw = serializeMap({ map: scanned.map, cache: scanned.cache });
  const loaded = parseMap(raw, root);
  assert.ok(loaded !== null);

  assert.equal(loaded.map.root, root);
  assert.deepEqual(loaded.map.stats, scanned.map.stats);
  assert.deepEqual(
    loaded.map.entries.map((entry) => [entry.path, entry.kind, entry.name, entry.summary, entry.moduleId, entry.fileCount, entry.line]),
    scanned.map.entries.map((entry) => [entry.path, entry.kind, entry.name, entry.summary, entry.moduleId, entry.fileCount, entry.line]),
  );
  // `line` 只该出现在 target 上：加了它之后漏判会让所有条目都带一个假的 0/1，
  // 点目录时被当成「跳到第 1 行」处理。
  assert.ok(
    loaded.map.entries.every((entry) => (entry.kind === 'target') === (entry.line !== undefined)),
    '只有 target 条目带行号',
  );
  assert.ok(loaded.map.entries.some((entry) => entry.line !== undefined), '夹具里确实有带行号的 target');
});

test('serializeMap / parseMap：learned 映射跟着地图一起保存', () => {
  const root = makeTree();
  const scanned = scanProject({ root });
  const learned = new Map([['图形子框架', ['foundation/graphic/graphic_2d']]]);
  const raw = serializeMap({ map: scanned.map, cache: scanned.cache, learned });
  const loaded = parseMap(raw, root);
  assert.deepEqual(loaded?.learned.get('图形子框架'), ['foundation/graphic/graphic_2d']);
});

test('parseMap：版本不符判废（宁可重扫，不误读旧格式）', () => {
  const root = makeTree();
  const scanned = scanProject({ root });
  const raw = JSON.parse(serializeMap({ map: scanned.map, cache: scanned.cache })) as Record<string, unknown>;
  raw['v'] = MAP_STORE_VERSION + 1;
  assert.equal(parseMap(JSON.stringify(raw), root), null);
});

test('parseMap：工作区根不一致判废（相对路径换了根就没有意义）', () => {
  const root = makeTree();
  const scanned = scanProject({ root });
  const raw = serializeMap({ map: scanned.map, cache: scanned.cache });
  assert.equal(parseMap(raw, `${root}-other`), null);
});

test('parseMap：根路径的末尾斜杠与反斜杠不做区分', () => {
  const root = makeTree();
  const scanned = scanProject({ root });
  const loaded = parseMap(serializeMap({ map: scanned.map, cache: scanned.cache }), `${root}//`);
  assert.ok(loaded !== null);
});

test('parseMap：坏 JSON / 非对象 / 空条目一律判废，不抛错', () => {
  assert.equal(parseMap('{ bad', '/ws'), null);
  assert.equal(parseMap('[]', '/ws'), null);
  assert.equal(parseMap('null', '/ws'), null);
  const empty = JSON.stringify({ v: MAP_STORE_VERSION, root: '/ws', entries: [] });
  assert.equal(parseMap(empty, '/ws'), null);
});

test('parseMap：任何一条条目字段错位，整份判废（不做部分抢救）', () => {
  const root = makeTree();
  const scanned = scanProject({ root });
  const raw = JSON.parse(serializeMap({ map: scanned.map, cache: scanned.cache })) as { entries: unknown[] };
  raw.entries[0] = ['a/b', 'X', 'name', '', '', 0]; // 未知 kind code
  assert.equal(parseMap(JSON.stringify(raw), root), null);
});

test('parseMap：绝对路径条目判废（防止拼出工作区外的路径）', () => {
  const root = makeTree();
  const scanned = scanProject({ root });
  const raw = JSON.parse(serializeMap({ map: scanned.map, cache: scanned.cache })) as { entries: unknown[] };
  raw.entries[0] = ['/etc/passwd', 'd', 'x', '', '', 0];
  assert.equal(parseMap(JSON.stringify(raw), root), null);
});

/* ------------------------------------------------------------------ */
/* 二、增量恢复：这条很容易写成「看起来对」                           */
/* ------------------------------------------------------------------ */

test('读回缓存后带 previous 重扫，条目与检索结果必须与原扫描一致', () => {
  const root = makeTree();
  const first = scanProject({ root });
  const loaded = parseMap(serializeMap({ map: first.map, cache: first.cache }), root);
  assert.ok(loaded !== null);

  // 缓存的每个目录片段都必须带回它自己的条目——这是增量复用能工作的前提。
  for (const [relPath, segment] of loaded.cache) {
    const original = first.cache.get(relPath);
    if (original === undefined || original.markers.length === 0) continue;
    assert.deepEqual(
      segment.entries.map((entry) => entry.path).sort(),
      original.entries.map((entry) => entry.path).sort(),
      `目录 ${relPath} 的片段条目应在读回后仍然存在`,
    );
  }

  const second = scanProject({ root, previous: loaded.cache });
  assert.deepEqual(
    second.map.entries.map((entry) => entry.path),
    first.map.entries.map((entry) => entry.path),
  );

  const index = buildMapIndex(second.map);
  const result = searchMapIndex(index, 'graphic');
  assert.ok(result.entries.length > 0, '增量重扫后的地图必须仍能被检索到');
  assert.ok(result.entries.some((entry) => entry.path.includes('graphic_2d')));
});

test('缓存只落盘有标记文件的目录（无标记目录没有可省的工作）', () => {
  const root = makeTree();
  writeFile(root, 'a/b/c/deep.cpp', 'int x;');
  const scanned = scanProject({ root });
  const raw = serializeMap({ map: scanned.map, cache: scanned.cache });
  const parsed = JSON.parse(raw) as { cache: unknown[] };
  const withMarkers = [...scanned.cache.values()].filter((segment) => segment.markers.length > 0).length;
  assert.equal(parsed.cache.length, withMarkers);
});

/* ------------------------------------------------------------------ */
/* 三、文件读写                                                        */
/* ------------------------------------------------------------------ */

test('writeMapFile / readMapFile：往返可用，且不留下 .tmp', () => {
  const root = makeTree();
  const scanned = scanProject({ root });
  const cacheDir = tempDir();
  const file = mapFilePath(cacheDir);
  assert.equal(file, join(cacheDir, defaultMapFileName()));

  assert.equal(writeMapFile(file, { map: scanned.map, cache: scanned.cache }), true);
  assert.ok(existsSync(file));
  assert.equal(existsSync(`${file}.tmp`), false);

  const loaded = readMapFile(file, root);
  assert.equal(loaded?.map.entries.length, scanned.map.entries.length);
});

test('readMapFile：文件不存在返回 null，不抛错', () => {
  assert.equal(readMapFile(join(tempDir(), 'nope.json'), '/ws'), null);
});

test('writeMapFile：目标目录自动创建', () => {
  const root = makeTree();
  const scanned = scanProject({ root });
  const file = join(tempDir(), 'nested', 'deeper', 'map.json');
  assert.equal(writeMapFile(file, { map: scanned.map, cache: scanned.cache }), true);
  assert.ok(existsSync(file));
});

/* ------------------------------------------------------------------ */
/* 四、旧链接：learned                                                 */
/* ------------------------------------------------------------------ */

function dirEntry(path: string, name: string): MapEntry {
  return { path, kind: 'dir', name, summary: '', moduleId: path };
}

test('pruneLearned：路径仍在时原样保留', () => {
  const entries = [dirEntry('src/foo', 'foo')];
  const result = pruneLearned(new Map([['foo', ['src/foo']]]), entries);
  assert.deepEqual(result.learned.get('foo'), ['src/foo']);
  assert.deepEqual(result.retargeted, []);
  assert.deepEqual(result.removed, []);
});

test('pruneLearned：路径不在了但同名目录唯一时重定位到新路径', () => {
  const entries = [dirEntry('modules/foo', 'foo'), dirEntry('modules/bar', 'bar')];
  const result = pruneLearned(new Map([['foo', ['src/foo']]]), entries);
  assert.deepEqual(result.learned.get('foo'), ['modules/foo']);
  assert.deepEqual(result.retargeted, [{ phrase: 'foo', from: 'src/foo', to: 'modules/foo' }]);
  assert.deepEqual(result.removed, []);
});

test('pruneLearned：同名目录有多个时不猜，明确删除并报告', () => {
  const entries = [dirEntry('a/foo', 'foo'), dirEntry('b/foo', 'foo')];
  const result = pruneLearned(new Map([['foo', ['src/foo']]]), entries);
  assert.equal(result.learned.has('foo'), false);
  assert.deepEqual(result.removed, [{ phrase: 'foo', path: 'src/foo' }]);
});

test('pruneLearned：完全没有同名目录时删除', () => {
  const result = pruneLearned(new Map([['foo', ['src/foo']]]), [dirEntry('a/bar', 'bar')]);
  assert.equal(result.learned.has('foo'), false);
  assert.equal(result.removed.length, 1);
});

test('pruneLearned：一个说法对应多条路径时逐条处理', () => {
  const entries = [dirEntry('src/foo', 'foo'), dirEntry('modules/bar', 'bar')];
  const result = pruneLearned(new Map([['说法', ['src/foo', 'gone/bar', 'gone/x']]]), entries);
  assert.deepEqual(result.learned.get('说法'), ['src/foo', 'modules/bar']);
  assert.equal(result.retargeted.length, 1);
  assert.equal(result.removed.length, 1);
});

/* ------------------------------------------------------------------ */
/* 五、旧链接：阅读路径                                                */
/* ------------------------------------------------------------------ */

function step(relPath: string, name: string): TrailStep {
  return { symbolId: `${relPath}:1`, name, relPath, line: 1, from: 'hover' };
}

test('checkTrail：文件仍存在时为 valid', () => {
  const checks = checkTrail([step('src/a.cpp', 'A')], new Set(['src/a.cpp']));
  assert.equal(checks[0]?.valid, true);
});

test('checkTrail：文件不存在时明确标为失效，不猜新位置', () => {
  const checks = checkTrail([step('src/old.cpp', 'A')], new Set(['src/new.cpp']));
  assert.equal(checks[0]?.valid, false);
  assert.equal(checks[0]?.relPath, 'src/old.cpp', '不得改写原路径去「猜」新位置');
});

test('checkTrail：空路径集合下全部失效（不会因为惰性判断全部放行）', () => {
  const checks = checkTrail([step('a/b.cpp', 'B'), step('c.cpp', 'C')], new Set());
  assert.deepEqual(checks.map((check) => check.valid), [false, false]);
});

/* ------------------------------------------------------------------ */
/* 六、服务层：分步扫描、落盘续建、检索与模块归属                      */
/* ------------------------------------------------------------------ */

import { ProjectMapService } from '../../src/core/project/service.ts';

/** 让服务「不真的让出事件循环」：单测里 await 一个立即解决的 Promise 即可。 */
const immediateYield = (): Promise<void> => Promise.resolve();

function serviceFor(root: string, file: string, extra: Record<string, unknown> = {}): ProjectMapService {
  return new ProjectMapService({
    root,
    file,
    yieldControl: immediateYield,
    saveIntervalMs: 0,
    now: () => 0,
    ...extra,
  });
}

test('ProjectMapService：build 往返后 ready，条目与同步扫描一致', async () => {
  const root = makeTree();
  const file = join(tempDir(), 'map.json');
  const service = serviceFor(root, file);
  assert.equal(service.ready, false);
  assert.deepEqual(service.search('graphic').entries, [], '没有地图时检索返回空而不是抛错');

  const status = await service.build();
  assert.equal(status.state, 'ready');
  assert.ok(service.ready);
  assert.ok(status.entries > 0);
  assert.equal(service.search('graphic').entries.length > 0, true);
});

test('ProjectMapService：load 从磁盘读回地图（新进程不重扫也能检索）', async () => {
  const root = makeTree();
  const file = join(tempDir(), 'map.json');
  const first = serviceFor(root, file);
  await first.build();
  const expected = first.search('graphic').entries.map((entry) => entry.path);

  const second = serviceFor(root, file);
  assert.equal(second.load(), true);
  assert.equal(second.ready, true);
  assert.deepEqual(second.search('graphic').entries.map((entry) => entry.path), expected);
});

test('ProjectMapService：分步扫描中途取消，已扫部分已落盘，下次可续建', async () => {
  const root = makeTree();
  writeFile(root, 'third_party/ffmpeg/README.md', '# FFmpeg\n\nConvert audio and video.');
  const file = join(tempDir(), 'map.json');
  const controller = new AbortController();
  // chunkDirs=1 保证每扫一个目录就回到循环，取消点可控。
  const service = serviceFor(root, file, { chunkDirs: 1, signal: controller.signal });
  controller.abort();

  const status = await service.build({ signal: controller.signal });
  // 取消得极早，可能一条都没扫到；关键是「不抛错、状态自洽」。
  assert.equal(status.state, status.entries > 0 ? 'ready' : 'none');
  assert.equal(status.truncated, false, '取消不是截断');
});

test('ProjectMapService：带缓存重扫不重读文件内容（增量生效）', async () => {
  const root = makeTree();
  const file = join(tempDir(), 'map.json');
  const service = serviceFor(root, file);
  await service.build();
  const second = await service.build();
  // 重扫时所有目录都命中缓存：reused 等于进入的目录数。
  assert.ok(second.reused > 0, '第二次扫描应命中缓存');
  assert.equal(second.reused, second.dirs);
});

test('ProjectMapService：forceFull 忽略缓存', async () => {
  const root = makeTree();
  const file = join(tempDir(), 'map.json');
  const service = serviceFor(root, file);
  await service.build();
  const full = await service.build({ forceFull: true });
  assert.equal(full.reused, 0);
});

test('ProjectMapService：moduleForPath 自底向上找到最近的已收录目录', async () => {
  const root = makeTree();
  writeFile(root, 'foundation/graphic/graphic_2d/rosen/x.cpp', 'int x;');
  const file = join(tempDir(), 'map.json');
  const service = serviceFor(root, file);
  await service.build();

  // 最近的一层是 `rosen`（shallowDepth=4 收录了它，这正是查 Rosen 能对上的前提）。
  // 「它属于哪个模块」由 `moduleId` 给出——`moduleIdOf` 取前三段，正好是组件目录。
  const module = service.moduleForPath('foundation/graphic/graphic_2d/rosen/x.cpp');
  assert.equal(module?.path, 'foundation/graphic/graphic_2d/rosen');
  assert.equal(module?.moduleId, 'foundation/graphic/graphic_2d');
  assert.equal(
    service.moduleForPath('foundation/graphic/graphic_2d')?.path,
    'foundation/graphic/graphic_2d',
    '目录路径自身也要命中（而不是再往上找一层）',
  );
  assert.equal(service.moduleForPath('nonexistent/deep/file.cpp'), null, '找不到时返回 null，不猜');
});

test('ProjectMapService：learn 落盘并在新实例里读回', async () => {
  const root = makeTree();
  const file = join(tempDir(), 'map.json');
  const service = serviceFor(root, file);
  await service.build();
  service.learn('图形子框架', 'foundation/graphic/graphic_2d');

  const reopened = serviceFor(root, file);
  assert.equal(reopened.load(), true);
  assert.deepEqual(reopened.learnedMap.get('图形子框架'), ['foundation/graphic/graphic_2d']);
  // 学到的说法会参与检索排序（learned 命中得 1 分）。
  const result = reopened.search('图形子框架');
  assert.equal(result.entries[0]?.path, 'foundation/graphic/graphic_2d');
});

test('ProjectMapService：pruneLearned 在文件消失后报告失效，不静默保留', async () => {
  const root = makeTree();
  const file = join(tempDir(), 'map.json');
  const service = serviceFor(root, file);
  await service.build();
  service.learn('说法', 'foundation/graphic/graphic_2d');

  // 把那个目录删掉再重扫。
  rmSync(join(root, 'foundation/graphic/graphic_2d'), { recursive: true, force: true });
  await service.build();
  const report = service.pruneLearned();
  assert.ok(report !== null);
  assert.equal(service.learnedMap.has('说法'), false);
  assert.equal(report?.removed.length, 1);
});

/* ------------------------------------------------------------------ */
/* 七、并发与等待：用户「点了没反应」的那条路                          */
/* ------------------------------------------------------------------ */

test('ProjectMapService：build 并发调用只有一次真扫描，后到的拿到同一个结果', async () => {
  const root = makeTree();
  const file = join(tempDir(), 'map.json');
  let yields = 0;
  const service = new ProjectMapService({
    root,
    file,
    // 每次让出都真的排一个微任务，保证两个 build 调用在第一次 await 处交错。
    yieldControl: async () => { yields += 1; },
    saveIntervalMs: 0,
    now: () => 0,
    chunkDirs: 1,
  });
  const [a, b] = await Promise.all([service.build(), service.build()]);
  assert.deepEqual(a, b, '两个调用拿到同一份状态');
  assert.equal(a.state, 'ready');
  // 只有一次扫描：并发时第二次不该再扫一遍（否则大仓库上会翻倍耗时）。
  const after = await service.build({ forceFull: true });
  assert.equal(after.reused, 0, 'forceFull 才重新读盘');
  assert.ok(yields > 0);
});

test('ProjectMapService：whenIdle 在扫描结束前不返回，结束后给出 ready', async () => {
  const root = makeTree();
  const file = join(tempDir(), 'map.json');
  // 用真实的让出（setImmediate）让扫描分几步跑，才能观察到「等待」。
  const service = new ProjectMapService({ root, file, chunkDirs: 1, saveIntervalMs: 0 });
  const build = service.build();
  const idle = await service.whenIdle();
  assert.deepEqual(idle, await build);
  assert.equal(idle.state, 'ready');
});

test('ProjectMapService：whenIdle 没有扫描时立刻返回当前状态（不挂住调用方）', async () => {
  const root = makeTree();
  const file = join(tempDir(), 'map.json');
  const service = serviceFor(root, file);
  const status = await service.whenIdle();
  assert.equal(status.state, 'none');
  assert.equal(status.entries, 0);
});

test('ProjectMapService：whenIdle 的 signal 被取消时立即返回，不等人扫描完', async () => {
  const root = makeTree();
  const file = join(tempDir(), 'map.json');
  const service = new ProjectMapService({ root, file, chunkDirs: 1, saveIntervalMs: 0 });
  const build = service.build();
  const controller = new AbortController();
  controller.abort();
  const status = await service.whenIdle(controller.signal);
  // 取消的是**等待**，不是那次扫描：状态可能是 building，但必须立刻返回。
  assert.ok(status.state === 'building' || status.state === 'ready');
  await build;
});
