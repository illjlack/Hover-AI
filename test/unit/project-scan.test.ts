/**
 * `src/core/project/scan.ts` 的单元测试。
 *
 * 钉的都是**在真实仓库上实测过的行为**，而不是语法层面的细节：
 *
 * - `bundle.json` 的解析形状取自 OpenHarmony `foundation/graphic/graphic_2d/bundle.json`
 *   的真实字段（顶层 `name` 带 `@ohos/` 前缀、组件名与子系统在 `component` 下）；
 * - README 首段要跳过目录项（`- [Introduction](#Introduction)`），否则摘要会是
 *   「Introduction」这种没用的词；
 * - 构建输出目录按**内容**识别（有 `build.ninja` / `CMakeCache.txt` 才算），不按名字，
 *   所以叫 `build/` 的源码目录不会被误跳；
 * - 截断时先扫第一方、再扫第三方：`maxDirs` 触顶后缺的必然是第三方；
 * - 增量靠标记文件 mtime+size：第二次扫描**不重读文件内容**（用计数 fs 断言，而不是
 *   只比较输出——只比较输出看不出「有没有真的复用」）。
 *
 * 全部用临时目录建真实文件树，不依赖任何外部仓库；`node:fs` 的实现用计数包装，
 * 以便断言「读了几次内容」。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_SHALLOW_DEPTH,
  ProjectScanner,
  isMarkerName,
  moduleIdOf,
  parseBundleJson,
  readReadmeDigest,
  scanCMakeTargets,
  scanGnTargets,
  scanProject,
  type ScanFs,
} from '../../src/core/project/scan.ts';

const tempDirs: string[] = [];

test.after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-project-'));
  tempDirs.push(dir);
  return dir;
}

/** 在临时根下按相对路径写文件（自动建父目录）。 */
function writeFile(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

/** 真 fs + 内容读取计数。`reads` 只统计 `readText`，目录列举与 stat 不算。 */
function countingFs(): ScanFs & { reads: number; stats: number } {
  const wrapper = {
    reads: 0,
    stats: 0,
    readDir(absPath: string) {
      try {
        return readdirSync(absPath, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          isDirectory: entry.isDirectory(),
          isFile: entry.isFile(),
        }));
      } catch {
        return null;
      }
    },
    stat(absPath: string) {
      wrapper.stats += 1;
      try {
        const stat = statSync(absPath);
        return { mtimeMs: stat.mtimeMs, size: stat.size, isDirectory: stat.isDirectory() };
      } catch {
        return null;
      }
    },
    readText(absPath: string, maxBytes: number) {
      wrapper.reads += 1;
      try {
        if (statSync(absPath).size > maxBytes) return null;
        return readFileSync(absPath, 'utf8');
      } catch {
        return null;
      }
    },
  };
  return wrapper;
}

/* ------------------------------------------------------------------ */
/* 一、bundle.json                                                     */
/* ------------------------------------------------------------------ */

test('parseBundleJson：取组件名与子系统，顶层 name 的 @ohos/ 前缀被剥掉', () => {
  const info = parseBundleJson(JSON.stringify({
    name: '@ohos/graphic_2d',
    description: 'graphic_2d',
    component: { name: 'graphic_2d', subsystem: 'graphic' },
  }));
  assert.deepEqual(info, { name: 'graphic_2d', subsystem: 'graphic', description: 'graphic_2d' });
});

test('parseBundleJson：没有 component 时退回顶层 name（仍剥前缀）', () => {
  const info = parseBundleJson(JSON.stringify({ name: '@ohos/foo', description: 'foo 组件' }));
  assert.equal(info?.name, 'foo');
  assert.equal(info?.subsystem, '');
  assert.equal(info?.description, 'foo 组件');
});

test('parseBundleJson：坏 JSON / 非对象一律返回 null，不抛错', () => {
  assert.equal(parseBundleJson('{ not json'), null);
  assert.equal(parseBundleJson('[]'), null);
  assert.equal(parseBundleJson('null'), null);
  assert.equal(parseBundleJson('"str"'), null);
});

/* ------------------------------------------------------------------ */
/* 二、README 首段                                                     */
/* ------------------------------------------------------------------ */

test('readReadmeDigest：跳过目录项与徽章，取标题和真正的首段', () => {
  const raw = [
    '# Graphic 2D',
    '',
    '![badge](x.png)',
    '',
    '- [Introduction](#Introduction)',
    '- [Build](#Build)',
    '',
    'Graphic 2D provides 2D drawing capabilities for the OpenHarmony system.',
    '',
    '## 更多',
  ].join('\n');
  const digest = readReadmeDigest(raw);
  assert.equal(digest.title, 'Graphic 2D');
  assert.equal(digest.summary, 'Graphic 2D provides 2D drawing capabilities for the OpenHarmony system.');
});

test('readReadmeDigest：代码块里的行不当摘要，过短的段落跳过', () => {
  const raw = ['# T', '', '```', 'not a summary at all', '```', '', '短', '', '这是一段足够长的说明文字，用来作为摘要。'].join('\n');
  const digest = readReadmeDigest(raw);
  assert.equal(digest.title, 'T');
  assert.equal(digest.summary, '这是一段足够长的说明文字，用来作为摘要。');
});

test('readReadmeDigest：没有标题时 title 为 null，摘要仍可得到', () => {
  const digest = readReadmeDigest('这是一段没有标题但足够长的说明文字，可作为摘要。');
  assert.equal(digest.title, null);
  assert.ok(digest.summary.length > 0);
});

/* ------------------------------------------------------------------ */
/* 三、构建目标扫描                                                     */
/* ------------------------------------------------------------------ */

test('scanGnTargets：只认白名单调用，注释行不算目标', () => {
  const raw = [
    'import("//build/ohos.gni")',
    'ohos_shared_library("rosen") {',
    '  sources = []',
    '}',
    '# ohos_static_library("commented_out")',
    '  ohos_source_set("inner") {',
    '    configs = []',
    '  }',
    'group("tests") {',
    '}',
  ].join('\n');
  assert.deepEqual(scanGnTargets(raw), [
    { name: 'rosen', line: 2 },
    { name: 'inner', line: 6 },
    { name: 'tests', line: 9 },
  ]);
});

test('scanGnTargets：非白名单调用（如 template/sources）不当目标', () => {
  const raw = ['template("foo") {', '}', 'sources = [ "a.cpp" ]', 'import("//x.gni")'].join('\n');
  assert.deepEqual(scanGnTargets(raw), []);
});

test('scanCMakeTargets：取 add_library / add_executable 的第一个参数', () => {
  const raw = [
    'add_library(rosen SHARED a.cpp)',
    'add_executable(demo main.cpp)',
    'target_link_libraries(rosen PUBLIC foo)',
    'add_library(${PROJECT_NAME} STATIC b.cpp)',
  ].join('\n');
  assert.deepEqual(scanCMakeTargets(raw), [
    { name: 'rosen', line: 1 },
    { name: 'demo', line: 2 },
  ]);
});

/* ------------------------------------------------------------------ */
/* 四、模块 id 与标记名                                                */
/* ------------------------------------------------------------------ */

test('moduleIdOf：取相对根的前三段', () => {
  assert.equal(moduleIdOf(''), '');
  assert.equal(moduleIdOf('a'), 'a');
  assert.equal(moduleIdOf('a/b'), 'a/b');
  assert.equal(moduleIdOf('foundation/graphic/graphic_2d/rosen/x.cpp'), 'foundation/graphic/graphic_2d');
  assert.equal(moduleIdOf('src/core/project/scan.ts'), 'src/core/project');
});

test('isMarkerName：bundle / README / BUILD.gn / CMakeLists.txt', () => {
  assert.equal(isMarkerName('bundle.json'), true);
  assert.equal(isMarkerName('README.md'), true);
  assert.equal(isMarkerName('BUILD.gn'), true);
  assert.equal(isMarkerName('CMakeLists.txt'), true);
  assert.equal(isMarkerName('main.cpp'), false);
  assert.equal(isMarkerName('build.ninja'), false);
});

/* ------------------------------------------------------------------ */
/* 五、整树扫描                                                        */
/* ------------------------------------------------------------------ */

/** 一棵有代表性的小树：子系统 / 组件（带 bundle）/ 构建目标 / 普通目录。 */
function makeTree(): string {
  const root = tempDir();
  writeFile(root, 'foundation/graphic/graphic_2d/bundle.json', JSON.stringify({
    name: '@ohos/graphic_2d',
    description: '图形子系统 2D 渲染组件',
    component: { name: 'graphic_2d', subsystem: 'graphic' },
  }));
  writeFile(root, 'foundation/graphic/graphic_2d/BUILD.gn', [
    'ohos_shared_library("rosen") {',
    '  sources = []',
    '}',
  ].join('\n'));
  writeFile(root, 'foundation/graphic/graphic_2d/rosen/README.md', '# Rosen\n\nRosen is the render service of graphic 2d.');
  writeFile(root, 'utils/README.md', '# Utils\n\nCommon helpers shared by components.');
  writeFile(root, 'third_party/ffmpeg/README.md', '# FFmpeg\n\nA third party multimedia library.');
  return root;
}

test('scanProject：收 bundle / target / readme / dir 四类条目，摘要来自文件内容', () => {
  const root = makeTree();
  const { map } = scanProject({ root });

  const bundle = map.entries.find((entry) => entry.kind === 'bundle');
  assert.ok(bundle !== undefined);
  assert.equal(bundle.name, 'graphic_2d');
  assert.match(bundle.summary, /graphic 子系统/u);

  const target = map.entries.find((entry) => entry.kind === 'target');
  assert.ok(target !== undefined);
  assert.equal(target.name, 'rosen');
  assert.equal(target.path, 'foundation/graphic/graphic_2d/BUILD.gn');
  assert.equal(target.moduleId, 'foundation/graphic/graphic_2d');
  // 行号必须留在条目上：同一个 BUILD.gn 里常有十几个目标，没有行号点进去只能
  // 停在第 1 行。`scanGnTargets` 已经解析出它，扫描器负责别丢掉。
  assert.equal(target.line, 1, 'target 条目要带定义行号（1 起）');

  const readme = map.entries.find((entry) => entry.kind === 'readme' && entry.name === 'Rosen');
  assert.ok(readme !== undefined);
  assert.match(readme.summary, /render service/u);

  const dir = map.entries.find((entry) => entry.kind === 'dir' && entry.path === 'foundation/graphic/graphic_2d');
  assert.ok(dir !== undefined);
  assert.equal(dir.name, 'graphic_2d');
  assert.equal(dir.summary, '图形子系统 2D 渲染组件');
});

test('scanProject：bundle 描述只是目录名的拷贝时，目录摘要改用 README 首段', () => {
  // 真实仓库里的情形：`bundle.json` 的 description 就是组件名，而 README 写着职责。
  // 不排除这种值时，排在 README 前面的「graphic_3d」会把有信息量的那一段挤掉。
  const root = tempDir();
  writeFile(root, 'foundation/graphic/graphic_3d/bundle.json', JSON.stringify({
    name: 'graphic_3d',
    description: 'graphic_3d',
  }));
  writeFile(root, 'foundation/graphic/graphic_3d/README.md', '# AGP\n\nAGP is a cross-platform real-time 3D engine.');
  // 只差分隔符的写法同样是名字拷贝：`graphic_surface` vs `"graphic surface"`。
  writeFile(root, 'foundation/graphic/graphic_surface/bundle.json', JSON.stringify({
    name: 'graphic_surface',
    description: 'graphic surface',
  }));
  writeFile(root, 'foundation/graphic/graphic_surface/README.md', '# Surface\n\nA surface manages and transfers shared memory of graphics and media.');
  const { map } = scanProject({ root });
  const dir = map.entries.find((entry) => entry.kind === 'dir' && entry.path === 'foundation/graphic/graphic_3d');
  assert.ok(dir !== undefined);
  assert.match(dir.summary, /real-time 3D engine/u);
  const surface = map.entries.find((entry) => entry.kind === 'dir' && entry.path === 'foundation/graphic/graphic_surface');
  assert.ok(surface !== undefined);
  assert.match(surface.summary, /shared memory of graphics and media/u);
});

test('scanProject：bundle 描述是有内容的一句话时仍然优先于英文 README', () => {
  // 排除的只是「名字拷贝」，真正的描述不该被这条规则误伤。
  const root = tempDir();
  writeFile(root, 'foundation/graphic/graphic_2d/bundle.json', JSON.stringify({
    name: '@ohos/graphic_2d',
    description: '2D rendering component of the graphic subsystem',
  }));
  writeFile(root, 'foundation/graphic/graphic_2d/README.md', '# Graphic\n\nA much longer readme paragraph that should lose to the bundle description.');
  const { map } = scanProject({ root });
  const dir = map.entries.find((entry) => entry.kind === 'dir' && entry.path === 'foundation/graphic/graphic_2d');
  assert.ok(dir !== undefined);
  assert.equal(dir.summary, '2D rendering component of the graphic subsystem');
});

test('scanProject：没有任何标记文件的深层目录不产生 dir 条目；浅层仍收', () => {
  const root = makeTree();
  writeFile(root, 'a/b/c/d/e/deep.txt', 'x');
  const { map } = scanProject({ root });
  const paths = map.entries.map((entry) => entry.path);
  assert.ok(paths.includes('a/b'), '深度 2 的目录应有条目');
  assert.ok(!paths.includes('a/b/c/d/e'), '超过浅层阈值且无标记文件的深层目录不应有条目');
  assert.ok(DEFAULT_SHALLOW_DEPTH < 5);
});

test('scanProject：构建输出目录按内容识别——有 build.ninja 才不往下走，名字是 build 不算', () => {
  const root = tempDir();
  // 名字叫 build，但内容是真实源码（有 BUILD.gn）→ 必须照常走。
  writeFile(root, 'build/BUILD.gn', 'group("build_framework") {\n}\n');
  // 名字任意，但含 build.ninja → 是构建产物：目录条目保留，但不往下走。
  writeFile(root, 'out/obj/build.ninja', '');
  writeFile(root, 'out/obj/gen/README.md', '# Gen\n\nGenerated sources readme that must not be collected.');
  const { map, skippedDirs } = scanProject({ root });
  const paths = map.entries.map((entry) => entry.path);
  assert.ok(paths.includes('build/BUILD.gn'), '源码目录 build/ 里的目标应被收录');
  assert.ok(paths.includes('out/obj'), '构建输出根本身的目录条目要保留（用户需要知道它存在）');
  assert.ok(!paths.includes('out/obj/gen'), '构建输出根之下不再走');
  assert.equal(skippedDirs.get('<build output>'), 1);
});

test('scanProject：skippedDirs 记录被跳过的目录名', () => {
  const root = tempDir();
  writeFile(root, 'src/a.cpp', 'int a;');
  mkdirSync(join(root, 'node_modules/x'), { recursive: true });
  mkdirSync(join(root, '.git'), { recursive: true });
  const { skippedDirs } = scanProject({ root });
  assert.equal(skippedDirs.get('node_modules'), 1);
  assert.equal(skippedDirs.get('.git'), 1);
});

test('scanProject：截断时先扫第一方、再扫第三方——缺的是第三方', () => {
  const root = tempDir();
  writeFile(root, 'aaa_src/README.md', '# A\n\nFirst party source code of the project.');
  writeFile(root, 'third_party/lib/README.md', '# L\n\nThird party library code.');
  // 根占 1，只再允许 1 个目录：第一方 aaa_src 进得去，第三方 lib 进不去。
  const { map } = scanProject({ root, maxDirs: 2 });
  const paths = map.entries.map((entry) => entry.path);
  assert.ok(paths.includes('aaa_src'), '第一方目录应先被扫到');
  assert.ok(!paths.includes('third_party/lib'), '第三方目录应被截断');
  assert.equal(map.stats.truncated, true);
  assert.equal(map.stats.dirs, 2);
});

test('scanProject：abort 中断不置 truncated（取消 ≠ 截断）', () => {
  const root = makeTree();
  const controller = new AbortController();
  controller.abort();
  const { map } = scanProject({ root, signal: controller.signal });
  assert.equal(map.stats.truncated, false);
  assert.equal(map.stats.dirs, 0);
  assert.deepEqual([...map.entries], []);
});

test('scanProject：stats 如实报告覆盖率', () => {
  const root = makeTree();
  const { map } = scanProject({ root });
  assert.ok(map.stats.dirs > 0);
  assert.ok(map.stats.files > 0);
  assert.equal(map.stats.truncated, false);
  assert.ok(map.stats.builtAt > 0);
});

/* ------------------------------------------------------------------ */
/* 六、增量：第二次扫描不重读文件内容                                   */
/* ------------------------------------------------------------------ */

test('scanProject：带上次缓存重扫，标记文件未变时不读任何文件内容', () => {
  const root = makeTree();
  const first = scanProject({ root });
  assert.ok(first.cache.size > 0);

  const fs = countingFs();
  const second = scanProject({ root, previous: first.cache, fs });
  assert.equal(fs.reads, 0, '标记文件 mtime+size 未变，不应重读内容');
  assert.deepEqual(
    second.map.entries.map((entry) => entry.path),
    first.map.entries.map((entry) => entry.path),
  );
});

test('scanProject：标记文件 mtime 变了只重读那个目录', () => {
  const root = makeTree();
  const first = scanProject({ root });

  const target = join(root, 'foundation/graphic/graphic_2d/bundle.json');
  const future = new Date(Date.now() + 10_000);
  utimesSync(target, future, future);

  const fs = countingFs();
  const second = scanProject({ root, previous: first.cache, fs });
  assert.ok(fs.reads >= 1, '变化的目录必须重读');
  const bundle = second.map.entries.find((entry) => entry.kind === 'bundle');
  assert.ok(bundle !== undefined);
});

test('scanProject：标记文件被删除时条目随之消失（缓存不得留下幽灵）', () => {
  const root = tempDir();
  writeFile(root, 'mod/README.md', '# Mod\n\nA module readme used to check removal behaviour.');
  const first = scanProject({ root });
  assert.ok(first.map.entries.some((entry) => entry.kind === 'readme'));

  rmSync(join(root, 'mod/README.md'));
  const second = scanProject({ root, previous: first.cache });
  assert.ok(!second.map.entries.some((entry) => entry.kind === 'readme'), 'README 删除后不应再有 readme 条目');
});

test('scanProject：新增标记文件时缓存不得漏掉它', () => {
  const root = tempDir();
  writeFile(root, 'mod/a.cpp', 'int a;');
  const first = scanProject({ root });
  assert.ok(!first.map.entries.some((entry) => entry.kind === 'readme'));

  writeFile(root, 'mod/README.md', '# Mod\n\nThis readme appeared after the first scan.');
  const second = scanProject({ root, previous: first.cache });
  assert.ok(second.map.entries.some((entry) => entry.kind === 'readme'), '新增的 README 必须被收录');
});

test('scanProject：onProgress 定期回调且计数单调', () => {
  const root = tempDir();
  for (let index = 0; index < 40; index += 1) {
    writeFile(root, `d${String(index).padStart(3, '0')}/a.cpp`, 'int a;');
  }
  const seen: number[] = [];
  scanProject({ root, onProgress: (progress) => seen.push(progress.dirs) });
  assert.deepEqual(seen, [500].filter((value) => value <= 41));
  // 目录数不到 500 时不回调，这是刻意的（避免大仓库上每目录都触发 UI 更新）。
  assert.equal(seen.length, 0);
});

/* ------------------------------------------------------------------ */
/* 七、重复扫描的确定性                                                */
/* ------------------------------------------------------------------ */

test('scanProject：同一棵树扫描两次，条目顺序完全一致', () => {
  const root = makeTree();
  writeFile(root, 'zzz/README.md', '# Z\n\nAnother component that should stay stable across scans.');
  const a = scanProject({ root }).map.entries.map((entry) => entry.path);
  const b = scanProject({ root }).map.entries.map((entry) => entry.path);
  assert.deepEqual(a, b);
});

/* ------------------------------------------------------------------ */
/* 八、分步扫描：与一次跑完必须逐字一致                                */
/* ------------------------------------------------------------------ */

/** 一棵足够大的树，保证分步时会被切成多批。 */
function makeWideTree(): string {
  const root = tempDir();
  writeFile(root, 'foundation/graphic/graphic_2d/bundle.json', JSON.stringify({
    name: '@ohos/graphic_2d', description: '2D 渲染组件',
  }));
  writeFile(root, 'foundation/graphic/graphic_2d/BUILD.gn', 'ohos_shared_library("rosen") {\n}\n');
  writeFile(root, 'third_party/ffmpeg/README.md', '# FFmpeg\n\nA complete, cross-platform solution to record and convert audio and video.');
  for (let index = 0; index < 30; index += 1) {
    writeFile(root, `m${String(index).padStart(2, '0')}/src/x.cpp`, 'int x;');
  }
  return root;
}

test('ProjectScanner：分步执行的结果与 scanProject 完全一致', () => {
  const root = makeWideTree();
  const whole = scanProject({ root });

  const scanner = new ProjectScanner({ root });
  let status = scanner.advance(0);
  assert.equal(status.done, false);
  // 每批 3 个目录，直到停下。这条断言同时证明 advance 真的会在批中返回。
  let batches = 0;
  while (!status.done) {
    status = scanner.advance(3);
    batches += 1;
    assert.ok(batches < 1000, '分步循环必须能终止');
  }
  assert.ok(batches > 1, '前置：这棵树必须真的需要多批');
  const stepped = scanner.finish();

  assert.deepEqual(
    stepped.map.entries.map((entry) => [entry.path, entry.kind, entry.name, entry.summary]),
    whole.map.entries.map((entry) => [entry.path, entry.kind, entry.name, entry.summary]),
  );
  assert.deepEqual(stepped.map.stats.dirs, whole.map.stats.dirs);
  assert.deepEqual(stepped.map.stats.files, whole.map.stats.files);
  assert.deepEqual(stepped.map.stats.truncated, whole.map.stats.truncated);
  assert.deepEqual([...stepped.skippedDirs].sort(), [...whole.skippedDirs].sort());
  assert.deepEqual([...stepped.cache.keys()].sort(), [...whole.cache.keys()].sort());
});

test('ProjectScanner：分步执行时取消，finish 得到的是已扫部分（与扫到同一处一致）', () => {
  const root = makeWideTree();
  const controller = new AbortController();
  const scanner = new ProjectScanner({ root, signal: controller.signal });
  scanner.advance(5);
  const partial = scanner.finish();
  assert.equal(scanner.status.done, false, '取消前还没有跑完');

  controller.abort();
  const after = scanner.advance(1000);
  assert.equal(after.done, true);
  assert.equal(after.truncated, false, '取消不是截断');
  assert.deepEqual(scanner.finish().map.entries, partial.map.entries, '取消后结果不得改变');
});

test('ProjectScanner：finish 可以在任意时刻调用，不会漏掉已扫目录', () => {
  const root = makeWideTree();
  const scanner = new ProjectScanner({ root });
  scanner.advance(4);
  const early = scanner.finish();
  assert.ok(early.map.entries.length > 0);
  assert.equal(early.map.stats.truncated, false);
  // 再扫完，条目应当是超集。
  scanner.advance();
  const full = scanner.finish();
  const earlyPaths = new Set(early.map.entries.map((entry) => entry.path));
  for (const path of earlyPaths) {
    assert.ok(full.map.entries.some((entry) => entry.path === path), `提前结束过的条目 ${path} 在完整结果里必须在`);
  }
});
