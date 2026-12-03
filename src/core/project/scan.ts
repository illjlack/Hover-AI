/**
 * 项目地图的扫描器：走一遍目录树，只读**结构性元数据**，产出 {@link ProjectMap}。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么只读这四类文件
 * ─────────────────────────────────────────────────────────────────────────
 * 用户问「图形子框架从哪开始」时，需要的不是某个符号的源码，而是「这个目录是什么」。
 * 这个答案在仓库里已经有了，只是分散在：
 *
 * - `bundle.json`（OpenHarmony 系）：组件名、所属子系统、描述；
 * - `README.md` / `README` / `README.txt`：作者自己写的职责说明；
 * - `BUILD.gn` / `CMakeLists.txt`：构建目标名，往往比目录名更贴近用户的说法；
 * - 目录名与路径：即使没有以上任何文件，`foundation/graphic/graphic_2d` 也说明了归属。
 *
 * 所以扫描**不读 .cpp/.h**。符号级材料由既有能力（tree-sitter / clangd / tags）
 * 在有具体符号之后再取，两者分工不同：本文件负责「项目里有哪些模块」，符号链路负责
 * 「某个模块里有哪些值得读的入口」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 增量：为什么按「标记文件 mtime+size」而不是目录 mtime
 * ─────────────────────────────────────────────────────────────────────────
 * 目录的 mtime 只在**直接子项增删**时变化：改 `README.md` 的内容不会动目录 mtime，
 * 而改深层子目录里的文件更不会。所以目录 mtime 不能作为内容新鲜度依据（这是很多
 * 「增量索引」写错的第一个地方）。
 *
 * 本文件对每个目录记住它**当前有哪些标记文件、各自 mtime 与大小**；重扫时先 stat
 * 这些标记文件：
 * - 全部一致 → 直接复用上次的条目，不读文件内容；
 * - 任一变化（含新增/删除）→ 只重读这个目录的标记文件。
 *
 * stat 一次 25k 个目录的标记文件在 OpenHarmony 上约 20–60ms，遍历整棵树约 1.7s，
 * 重读内容只发生在真正变化的目录里。这就是「可增量」在本层的全部含义：不做 mtime
 * 之外的猜测，也不假装能检测到「同 mtime 同大小但内容变了」的编辑（那需要哈希，
 * 留给调用方决定是否定期全量重扫）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 可中断：扫描不写库，中断只丢本次结果
 * ─────────────────────────────────────────────────────────────────────────
 * 扫描是**纯读**：产物（地图 + 每个目录的缓存片段）由调用方决定是否落盘。因此
 * Ctrl+C / abort 只会丢掉本次结果，不会留下半截索引；重扫时按同样的规则重来，
 * 已落盘的部分目录仍被复用。调用方（`src/vscode/project-map.ts`）每完成一批就写一次
 * 缓存文件，中断后从缓存继续，这就是「可恢复」的实现方式——不需要事务，也不需要
 * 一个专门的「正在建索引」状态位。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 覆盖率的诚实表达
 * ─────────────────────────────────────────────────────────────────────────
 * `maxDirs` 是硬上限（默认 20 万，OpenHarmony 的 `source/` 有 24 万个目录）。超限时
 * `stats.truncated = true`，界面必须原样告诉用户「只覆盖了一部分」，而不是把不完整的
 * 地图当成全量。`skippedDirs` 记录被跳过的目录名集合与次数，供诊断使用。
 *
 * 本文件属于 `src/core/**`：不 import `vscode`，也不 import `node:sqlite`。
 * 允许 `node:fs`（与 `index/build.ts` / `index/ctags.ts` 同一口径）。
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { MapEntry, ProjectMap, ProjectMapStats } from './types.ts';

/** 扫描的硬上限：进入多少个目录后停止。20 万覆盖 OpenHarmony 的 `source/` 绝大部分。 */
export const DEFAULT_MAX_DIRS = 200_000;

/** 深度不超过它、且没有任何标记文件的目录也收一条 `dir` 条目（给用户顶层视野）。 */
export const DEFAULT_SHALLOW_DEPTH = 4;

/** 单个元数据文件读取上限（字节）。超过就当作读不到，不把巨型生成文件读进内存。 */
export const MAX_METADATA_BYTES = 256 * 1024;

/** 摘要的字符上限。界面一行能放下的量。 */
export const MAX_SUMMARY_CHARS = 160;

/** README 首段的最小长度：低于它的段落多半是目录（`- [Intro](#intro)`）或徽章。 */
const MIN_README_PARAGRAPH_CHARS = 20;

/**
 * 按名字跳过的目录。
 *
 * 只跳**确定不是项目内容**的几类：版本库、依赖、本插件自己的索引产物、Python/Java
 * 的字节码缓存、常见 IDE 目录。刻意**不跳** `build` / `out` / `target`：它们在某些
 * 项目里是真实源码目录（OpenHarmony 的 `build/` 是一套构建框架）。构建输出目录改用
 * 内容特征识别（见 `isBuildOutputDir`），比按名字猜准确。
 */
const SKIP_DIR_NAMES: ReadonlySet<string> = new Set([
  '.git', '.repo', '.svn', '.hg',
  'node_modules', '.codeindex', 'dist', '.cache',
  '__pycache__', '.gradle', '.idea', '.vscode',
  'prebuilts',
]);

/**
 * 标记文件名 → 处理方式。README 的多种后缀在同一次判断里归并。
 *
 * **必须包含中文 README**：实测 OpenHarmony `source/` 有 788 个中文 README
 *（`README_zh.md` 310 个、`README_ZH.md` 32 个，其余是 `README-cn.md` 等），而且
 * 它们才是「中文说法 → 模块」这条链路唯一可用的材料——`audio_framework` 的英文
 * bundle 描述是 "Audio standard provides..."，而 `README_zh.md` 写的是「音频组件
 * 用于实现音频相关的功能」。不收它们，用户说「音频」在字面上永远对不上。
 */
const README_NAMES: ReadonlySet<string> = new Set([
  'README.md', 'README', 'README.txt', 'readme.md',
  'README_zh.md', 'README_ZH.md', 'README_zh.txt', 'readme_zh.md',
  'README-cn.md', 'README_CN.md',
]);

/** 中文 README 的文件名（摘要优先级里高于英文 README 与 bundle 描述）。 */
const CHINESE_README_NAMES: ReadonlySet<string> = new Set([
  'README_zh.md', 'README_ZH.md', 'README_zh.txt', 'readme_zh.md',
  'README-cn.md', 'README_CN.md',
]);

/**
 * 目录条目「先读哪份文档」的候选顺序（**唯一定义在 `entry-open.ts`**）。
 *
 * 从那里转出而不是在这里再写一份：扫描摘要按中文优先（见 `CHINESE_README_NAMES`），
 * 打开入口也必须按同一顺序，否则会出现「地图摘要来自中文 README、点开却是英文
 * README」。两处各写一份的话，改了一边忘了另一边是最容易发生的事。
 */
export { MODULE_DOC_NAMES, MODULE_MANIFEST_NAME } from './entry-open.ts';

/**
 * 第三方目录名：**排在队尾**扫描，而不是跳过。
 *
 * 用户问「图形子框架」时，答案几乎总在第一方源码里；但 `third_party/ffmpeg` 这类
 * 目录在真实项目里也可能正是他想读的对象，所以不能直接跳过。改成两级队列：先把
 * 第一方目录全部走完，再进第三方。`maxDirs` 触顶时被截掉的必然是第三方部分，
 * 界面据 `stats.truncated` 说明「第三方依赖未覆盖」，这比「不知道哪部分没扫到」诚实。
 */
const LATE_DIR_NAMES: ReadonlySet<string> = new Set([
  'third_party', 'thirdparty', 'third-party', '3rdparty', '3rd_party',
  'vendor', 'vendors', 'external', 'externals', 'deps', 'dependencies',
]);

/** `BUILD.gn` 里会被识别为「构建目标」的调用名（其余 `foo("bar")` 一律不当目标）。 */
const GN_TARGET_CALLS: ReadonlySet<string> = new Set([
  'ohos_shared_library', 'ohos_static_library', 'ohos_source_set', 'ohos_executable',
  'ohos_prebuilt_shared_library', 'ohos_fuzz', 'ohos_test', 'ohos_unittest',
  'shared_library', 'static_library', 'source_set', 'executable', 'group', 'component',
]);

/** `CMakeLists.txt` 里会被识别为目标的调用名。 */
const CMAKE_TARGET_CALLS: ReadonlySet<string> = new Set(['add_library', 'add_executable']);

/**
 * 扫描的注入缝。`undefined` 时用真实 `node:fs`；单测可替换成内存实现，
 * 不需要真的建一棵树（虽然 `project-scan.test.ts` 选择用临时目录，这条缝留给
 * 需要精确控制错误（权限、符号链接）的用例）。
 */
export interface ScanFs {
  readDir(absPath: string): { name: string; isDirectory: boolean; isFile: boolean }[] | null;
  stat(absPath: string): { mtimeMs: number; size: number; isDirectory: boolean } | null;
  readText(absPath: string, maxBytes: number): string | null;
}

/** 真实文件系统实现。读目录/stat 失败一律返回 `null`（跳过该目录，不中断整次扫描）。 */
const REAL_FS: ScanFs = {
  readDir(absPath) {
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
  stat(absPath) {
    try {
      const stat = statSync(absPath);
      return { mtimeMs: stat.mtimeMs, size: stat.size, isDirectory: stat.isDirectory() };
    } catch {
      return null;
    }
  },
  readText(absPath, maxBytes) {
    try {
      // `stat` 先看大小：巨型文件直接放弃，不把它读进内存再截断。
      if (statSync(absPath).size > maxBytes) return null;
      return readFileSync(absPath, 'utf8');
    } catch {
      return null;
    }
  },
};

/** 一个目录的标记文件指纹：重扫时唯一判断「这个目录要不要重读」的依据。 */
export interface MarkerFingerprint {
  name: string;
  mtimeMs: number;
  size: number;
}

/**
 * 一个目录的缓存片段。`entries` 只含**这个目录自身**产生的条目（目录条目 + 标记文件条目），
 * 不含子目录——子目录各有自己的片段，按 `relPath` 独立新鲜度判断。
 */
export interface DirCacheEntry {
  /** 本次读到的标记文件指纹，按名字升序。 */
  markers: readonly MarkerFingerprint[];
  /** 该目录产生的条目（`path` 均为相对工作区根）。 */
  entries: readonly MapEntry[];
}

/** `scanProject` 的输入。 */
export interface ScanOptions {
  /** 工作区根的绝对路径。 */
  root: string;
  /** 进入目录数的硬上限，默认 {@link DEFAULT_MAX_DIRS}。 */
  maxDirs?: number;
  /** 浅层目录也收条目，默认 {@link DEFAULT_SHALLOW_DEPTH}。 */
  shallowDepth?: number;
  /** 取消信号：每进一个目录前检查一次，命中即带着已扫部分返回。 */
  signal?: AbortSignal;
  /** 上次的目录缓存（`relPath` → 片段）。没有就是全量扫描。 */
  previous?: ReadonlyMap<string, DirCacheEntry>;
  /** 每处理 `progressEvery` 个目录回调一次（默认 500）。 */
  onProgress?: (p: { dirs: number; files: number; reused: number }) => void;
  /** 注入的 fs（测试用）。 */
  fs?: ScanFs;
}

/** 扫描结果：地图 + 新的目录缓存。 */
export interface ScanResult {
  map: ProjectMap;
  /** 下一次扫描应原样保存的缓存片段（只含本次真正走到的目录）。 */
  cache: Map<string, DirCacheEntry>;
  /** 被跳过的目录名 → 次数（诊断用）。 */
  skippedDirs: Map<string, number>;
}

/* ------------------------------------------------------------------ */
/* 一、文本工具                                                         */
/* ------------------------------------------------------------------ */

/** 把路径统一成 POSIX 分隔符（缓存与排版的唯一口径）。 */
function toPosix(path: string): string {
  return path.split('\\').join('/');
}

/** 拼接相对路径；根目录下的条目直接返回名字。 */
function joinRel(parent: string, name: string): string {
  return parent === '' ? name : `${parent}/${name}`;
}

/** 取路径最后一段（`''` → `''`）。 */
function lastSegment(relPath: string): string {
  const at = relPath.lastIndexOf('/');
  return at === -1 ? relPath : relPath.slice(at + 1);
}

/**
 * 比较名字用的归一键：小写，去掉空白、下划线与连字符。
 *
 * `graphic_surface` 与 `"graphic surface"` 是同一个名字的两种写法；判「描述是不是
 * 只是把名字重复一遍」时必须把它们看作相等，否则这种描述会挡掉真正的 README 首段。
 */
function nameKey(text: string): string {
  return text.toLowerCase().replace(/[\s_-]+/gu, '');
}

/** 相对根的深度：根是 0，`a/b` 是 2。 */
function depthOf(relPath: string): number {
  if (relPath === '') return 0;
  let depth = 1;
  for (const char of relPath) if (char === '/') depth += 1;
  return depth;
}

/** 压成一行并截断（摘要的唯一形状）。 */
function oneLine(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  return flat.length > MAX_SUMMARY_CHARS ? `${flat.slice(0, MAX_SUMMARY_CHARS - 1)}…` : flat;
}

/* ------------------------------------------------------------------ */
/* 二、标记文件解析                                                     */
/* ------------------------------------------------------------------ */

/** `bundle.json` 里用得上的字段（其余字段与本插件无关）。 */
interface BundleInfo {
  name: string;
  subsystem: string;
  description: string;
}

/**
 * 解析 `bundle.json`。
 *
 * 只取 `component.name` / `component.subsystem` / `description` / 顶层 `name`。
 * 解析失败返回 `null`——**不抛错**：仓库里存在非 JSON 的同名文件（例如模板），
 * 一个坏文件不该让整次扫描失败。
 */
export function parseBundleJson(raw: string): BundleInfo | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const component = record['component'];
  const componentRecord = component !== null && typeof component === 'object' && !Array.isArray(component)
    ? component as Record<string, unknown>
    : {};
  const pick = (source: Record<string, unknown>, key: string): string =>
    typeof source[key] === 'string' ? (source[key] as string).trim() : '';
  // 顶层 name 常带 `@ohos/` 前缀（npm 风格），展示时去掉。
  const topName = pick(record, 'name').replace(/^@[^/]+\//, '');
  return {
    name: pick(componentRecord, 'name') || topName,
    subsystem: pick(componentRecord, 'subsystem'),
    description: pick(record, 'description'),
  };
}

/**
 * 从 README 里取标题与首段。
 *
 * 规则刻意简单，因为 README 的格式五花八门：
 * - 标题：第一个 `# ` 行（**先剥掉 `<a name="..."></a>` 锚点**——OpenHarmony 的
 *   中文 README 常写成 `<a name="ZH-CN_TOPIC_0000001054718087"></a># 音频`,
 *   不剥的话这段 HTML 会一路进 `name`、`candidateId` 与 prompt）；
 * - 首段：第一个**非空、非标题、非目录项、非表格、非代码块**的行，且长度 ≥
 *   {@link MIN_README_PARAGRAPH_CHARS}。
 *
 * 目录项（TOC）的识别必须容忍**前后缩进**：真实 README 里常见
 * `-   [Introduction]`（3 个空格）与 `    -   [基本概念]`（4 空格缩进）。原先只认
 * 行首的 `- [`，实测有 128/1203 条 README 的首段因此被解析成
 * `- [Introduction](#section...)` 本身，摘要完全无用。
 */
export function readReadmeDigest(raw: string): { title: string | null; summary: string } {
  const lines = raw.split(/\r?\n/u);
  let title: string | null = null;
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    // 先剥 HTML 锚点，再判断标题：锚点可能单独成行，也可能与标题同一行。
    const stripped = trimmed.replace(/<a\s+name="[^"]*"\s*>\s*<\/a>/giu, '').trim();
    if (title === null) {
      const heading = /^#\s+(?<text>\S.*)$/u.exec(stripped);
      if (heading !== null) {
        title = (heading.groups?.['text'] ?? '').replace(/<[^>]*>/gu, '').trim() || null;
        continue;
      }
    }
    if (stripped === '') continue;
    if (stripped.startsWith('#') || stripped.startsWith('|') || stripped.startsWith('![')
      || stripped.startsWith('---') || stripped.startsWith('<')) continue;
    // 目录项：`- [X](#x)` / `* [X](#x)`，允许 `-   [` 这样的多空格写法。
    if (/^[-*]\s+\[/u.test(stripped)) continue;
    if (Array.from(stripped).length < MIN_README_PARAGRAPH_CHARS) continue;
    return { title, summary: oneLine(stripped) };
  }
  return { title, summary: '' };
}

/** 一条从构建文件里扫出的目标。 */
export interface ScannedTarget {
  name: string;
  line: number;
}

/**
 * 从 `BUILD.gn` 里抽目标名。
 *
 * GN 的完整语法需要解析器；本函数只认「一行里 `call("name")` 且 call 在白名单内」
 * 这一种形态。OpenHarmony 的 BUILD.gn 绝大多数目标都长这样；漏掉的会由目录条目
 * 兜底，误报则不存在（白名单 + 引号内名字）。
 */
export function scanGnTargets(raw: string): ScannedTarget[] {
  const out: ScannedTarget[] = [];
  const lines = raw.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    // 跳过整行注释：`# source_set("foo")` 不是目标。
    if (/^\s*#/u.test(line)) continue;
    const match = /^\s*([A-Za-z_]\w*)\s*\(\s*"([^"]*)"\s*\)/u.exec(line);
    const call = match?.[1];
    const name = match?.[2];
    if (call === undefined || name === undefined || name === '') continue;
    if (!GN_TARGET_CALLS.has(call)) continue;
    out.push({ name, line: index + 1 });
  }
  return out;
}

/** 从 `CMakeLists.txt` 里抽目标名（`add_library` / `add_executable` 的第一个参数）。 */
export function scanCMakeTargets(raw: string): ScannedTarget[] {
  const out: ScannedTarget[] = [];
  const lines = raw.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (/^\s*#/u.test(line)) continue;
    const match = /^\s*([A-Za-z_]\w*)\s*\(\s*([A-Za-z0-9_.:${}-]+)/u.exec(line);
    const call = match?.[1];
    const name = match?.[2];
    if (call === undefined || name === undefined || name === '') continue;
    if (!CMAKE_TARGET_CALLS.has(call)) continue;
    if (name === '${' || name.startsWith('${')) continue; // 变量名（例如 ${PROJECT_NAME}）不是目标名
    out.push({ name, line: index + 1 });
  }
  return out;
}

/**
 * 判断一个目录是不是构建输出目录（按内容特征，不按名字）。
 *
 * GN/Ninja 的输出根有明显特征：直接包含 `build.ninja` 或 `args.gn`。CMake 的输出
 * 根直接包含 `CMakeCache.txt`。这样 `build/` 这种可能既是源码目录又是构建目录的名字，
 * 只有在**确实是构建产物**时才被跳过——比按名字一刀切少漏掉真实内容。
 */
function isBuildOutputDir(names: ReadonlySet<string>): boolean {
  return names.has('build.ninja') || names.has('args.gn') || names.has('CMakeCache.txt');
}

/* ------------------------------------------------------------------ */
/* 三、单个目录的条目                                                   */
/* ------------------------------------------------------------------ */

/** 读一个目录并产出它自己的条目 + 标记指纹。不递归。 */
function scanDir(
  root: string,
  relPath: string,
  fileNames: readonly string[],
  fs: ScanFs,
): { entries: MapEntry[]; markers: MarkerFingerprint[] } {
  const entries: MapEntry[] = [];
  const markers: MarkerFingerprint[] = [];
  const dirAbs = relPath === '' ? root : join(root, relPath);
  const moduleId = moduleIdOf(relPath);

  let bundle: BundleInfo | null = null;
  let readme: { title: string | null; summary: string } | null = null;
  /** 中文 README 的摘要（优先于英文 README 与 bundle 描述，见目录条目处）。 */
  let chineseReadme: { title: string | null; summary: string } | null = null;

  // 先读两份「说明性」文件：目录条目的摘要要用它们的结果，所以顺序不能反。
  for (const name of fileNames) {
    // 只有标记文件进指纹。目录里的 `.cpp` 不进：否则增量时要 stat 每个源文件，
    // 20 万目录下就是几百万次 stat；而且源文件变化不需要重读目录元数据。
    if (!isMarkerName(name)) continue;
    const abs = join(dirAbs, name);
    const stat = fs.stat(abs);
    if (stat === null || stat.isDirectory) continue;
    markers.push({ name, mtimeMs: Math.round(stat.mtimeMs), size: stat.size });
    if (name === 'bundle.json') {
      const raw = fs.readText(abs, MAX_METADATA_BYTES);
      if (raw === null) continue;
      bundle = parseBundleJson(raw);
      if (bundle !== null && bundle.name !== '') {
        const summary = bundle.description !== '' && bundle.description !== bundle.name
          ? oneLine(bundle.subsystem === '' ? bundle.description : `${bundle.subsystem} 子系统 · ${bundle.description}`)
          : (bundle.subsystem === '' ? '' : `${bundle.subsystem} 子系统`);
        entries.push({
          path: joinRel(relPath, name),
          kind: 'bundle',
          name: bundle.name,
          summary,
          moduleId,
        });
      }
      continue;
    }
    if (README_NAMES.has(name)) {
      const raw = fs.readText(abs, MAX_METADATA_BYTES);
      if (raw === null) continue;
      const digest = readReadmeDigest(raw);
      // 保留「最后读到的」英文摘要，同时单独留一份中文摘要：目录条目的摘要要用
      // 中文那份（作者用中文写的职责说明，最贴近中文提问），文件条目则各用各的。
      if (CHINESE_README_NAMES.has(name)) chineseReadme = digest;
      else readme = digest;
      const displayName = digest.title ?? lastSegment(relPath);
      if (displayName !== '') {
        entries.push({
          path: joinRel(relPath, name),
          kind: 'readme',
          name: displayName,
          summary: digest.summary,
          moduleId,
        });
      }
      continue;
    }
    if (name === 'BUILD.gn' || name === 'CMakeLists.txt') {
      const raw = fs.readText(abs, MAX_METADATA_BYTES);
      if (raw === null) continue;
      const targets = name === 'BUILD.gn' ? scanGnTargets(raw) : scanCMakeTargets(raw);
      for (const target of targets) {
        entries.push({
          path: joinRel(relPath, name),
          kind: 'target',
          // 目标名单独作为 `name`；同一文件里的多个目标共用 `path`，检索结果按
          // `path` + `name` 区分（见 `search.ts` 的去重口径）。
          name: target.name,
          summary: '',
          moduleId,
          line: target.line,
        });
      }
    }
  }

  // 目录条目：摘要优先级 = 中文 README 散文 → bundle 描述 → 英文 README 散文 → 空。
  //
  // 为什么中文 README 排第一：实测 `graphic_2d` 的 `bundle.json` 里 `description`
  // 就是 `"graphic_2d"`（等于名字，没有任何信息量），而它的 `README_zh.md` 写的是
  // 「**Graphic子系统** 提供了图形接口能力」。用户用中文问「图形子框架」，能对上的
  // 只有后者。英文 README 排在 bundle 之后，因为 bundle 描述通常是作者专门为组件
  // 写的、比 README 首段更聚焦。
  // 目录名本身已是最好的线索之一，所以全都缺失时不编一句废话（空串）。
  //
  // **和名字一样的描述不算描述**：不少 `bundle.json` 的 `description` 就是组件名的
  // 拷贝（`graphic_3d` 的描述是 `"graphic_3d"`，`graphic_surface` 的是
  // `"graphic surface"`——只差把下划线换成空格）。这种值排在中英文 README 前面时
  // 会把真正写着职责的那段挤掉，而它自己不含任何信息。判定口径与上面 bundle 条目
  // 一致（`description !== name`），另外排除「去掉分隔符后等于目录名」这一种。
  const dirName = relPath === '' ? lastSegment(root) : lastSegment(relPath);
  const bundleSummary = bundle?.description !== undefined
    && bundle.description !== ''
    && bundle.description !== bundle.name
    && nameKey(bundle.description) !== nameKey(dirName)
    ? oneLine(bundle.description)
    : '';
  const summary = chineseReadme?.summary !== undefined && chineseReadme.summary !== ''
    ? oneLine(chineseReadme.summary)
    : bundleSummary !== ''
      ? bundleSummary
      : (readme?.summary ?? '');
  entries.push({
    path: relPath,
    kind: 'dir',
    name: dirName,
    summary,
    moduleId,
    fileCount: fileNames.length,
  });

  markers.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { entries, markers };
}

/**
 * 模块 id：`foundation/graphic/graphic_2d/rosen/x` 的模块是
 * `foundation/graphic/graphic_2d`——即「相对根的前三段」。
 *
 * 为什么是固定三段而不是「最近的 bundle.json 目录」：模块判定要能在扫描时 O(1)
 * 得到（否则每个目录都要向上查缓存）；三段在 OpenHarmony（`foundation/<子系统>/<组件>`）、
 * CMake（`src/<模块>/...`）和大多数 monorepo（`packages/<包名>/...`）里都是合理粒度。
 * 这只是**展示用的粗粒度归属**，精确归属由 `search.ts` 用真实存在的目录条目算出。
 */
export function moduleIdOf(relPath: string): string {
  if (relPath === '') return '';
  const segments = relPath.split('/');
  if (segments.length <= 3) return relPath;
  return segments.slice(0, 3).join('/');
}

/* ------------------------------------------------------------------ */
/* 四、扫描主循环                                                       */
/* ------------------------------------------------------------------ */

/** 分步扫描的当前状态（`ProjectScanner.advance` 的返回值）。 */
export interface ScanStatus {
  /** 已进入的目录数。 */
  dirs: number;
  /** 已看到的文件数。 */
  files: number;
  /** 命中缓存、没有重读内容的目录数。 */
  reused: number;
  /** 已经停下（队列走空 / 触顶 / 取消）：再调 `advance` 不会继续工作。 */
  done: boolean;
  /** 因为 `maxDirs` 触顶而停下（取消不算截断）。 */
  truncated: boolean;
}

/** 每处理多少个目录触发一次 `onProgress`。与重构前一致。 */
const PROGRESS_EVERY = 500;

/**
 * 可分步执行的目录扫描器。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么要有它（而不是只留 `scanProject`）
 * ─────────────────────────────────────────────────────────────────────────
 * 同步跑完整棵树在真实仓库上是 17 秒（OpenHarmony `source/`，20 万目录）。放进扩展
 * 宿主的主线程就是窗口卡死 17 秒——用户会以为扩展挂了。`advance(n)` 每次只处理 n 个
 * 目录就返回，调用方（`src/vscode/project-map.ts`）在两次调用之间让出事件循环、
 * 更新进度、检查取消，UI 全程可响应。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 与 `scanProject` 的关系
 * ─────────────────────────────────────────────────────────────────────────
 * `scanProject` 就是「一次 `advance(Infinity)` + `finish()`」。两条路径共用同一份
 * 循环体，不存在「同步版与分步版行为不一致」的可能。
 *
 * 扫描仍然是**纯读**：中途 `finish()`（含取消）得到的是「已扫部分」，与从头扫到
 * 同一处的结果逐字相同（排序与队列顺序都是确定的）。
 */
export class ProjectScanner {
  /** 归一化后的根（POSIX 分隔符），内部拼接用。 */
  private readonly root: string;
  private readonly options: ScanOptions;
  private readonly fs: ScanFs;
  private readonly maxDirs: number;
  private readonly shallowDepth: number;
  private readonly cache = new Map<string, DirCacheEntry>();
  private readonly skippedDirs = new Map<string, number>();
  private readonly entries: MapEntry[] = [];
  // 两级队列，各带读写游标。第一方为空后才切到第三方，切换后不再回退。
  private readonly queues: string[][] = [[''], []];
  private readonly heads: number[] = [0, 0];
  private readonly startedAt: number;
  private phase = 0;
  private dirs = 0;
  private files = 0;
  private reused = 0;
  private stopped = false;
  private truncated = false;

  constructor(options: ScanOptions) {
    this.options = options;
    this.fs = options.fs ?? REAL_FS;
    this.root = toPosix(options.root);
    this.maxDirs = options.maxDirs ?? DEFAULT_MAX_DIRS;
    this.shallowDepth = options.shallowDepth ?? DEFAULT_SHALLOW_DEPTH;
    this.startedAt = Date.now();
  }

  /** 取下一个待处理目录；第一方空了就切到第三方。都没有返回 `null`。 */
  private nextPath(): string | null {
    while (this.phase < this.queues.length) {
      const queue = this.queues[this.phase];
      const head = this.heads[this.phase];
      if (queue !== undefined && head !== undefined && head < queue.length) {
        this.heads[this.phase] = head + 1;
        return queue[head] ?? null;
      }
      this.phase += 1;
    }
    return null;
  }

  /** 入队：第三方（或第三方之下）进第二级，其余进第一级。 */
  private enqueue(relPath: string, late: boolean): void {
    if (late) this.queues[1]?.push(relPath);
    else this.queues[0]?.push(relPath);
  }

  /** 处理一个目录：建条目、登记子目录。`listing` 读不到时跳过，不中断整次扫描。 */
  private processDir(relPath: string, late: boolean): void {
    const abs = relPath === '' ? this.root : join(this.root, relPath);
    const listing = this.fs.readDir(abs);
    if (listing === null) return;
    this.dirs += 1;

    const children = listing
      .filter((entry) => entry.isDirectory && !SKIP_DIR_NAMES.has(entry.name))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of listing) {
      if (!entry.isDirectory) this.files += 1;
      if (entry.isDirectory && SKIP_DIR_NAMES.has(entry.name)) {
        this.skippedDirs.set(entry.name, (this.skippedDirs.get(entry.name) ?? 0) + 1);
      }
    }
    if (isBuildOutputDir(new Set(listing.map((entry) => entry.name)))) {
      this.skippedDirs.set('<build output>', (this.skippedDirs.get('<build output>') ?? 0) + 1);
      // 构建输出根：目录条目保留（用户需要知道它存在），但不往下走。
      this.entries.push({
        path: relPath,
        kind: 'dir',
        name: relPath === '' ? lastSegment(this.root) : lastSegment(relPath),
        summary: '',
        moduleId: moduleIdOf(relPath),
        fileCount: listing.filter((entry) => entry.isFile).length,
      });
      this.cache.set(relPath, { markers: [], entries: [] });
      return;
    }

    const fileNames = listing.filter((entry) => entry.isFile).map((entry) => entry.name);
    const previous = this.options.previous?.get(relPath);
    let segment: DirCacheEntry | undefined;
    if (previous !== undefined && markersMatch(relPath, this.root, fileNames, previous.markers, this.fs)) {
      segment = previous;
      this.reused += 1;
    } else {
      segment = scanDir(this.root, relPath, fileNames, this.fs);
    }
    this.cache.set(relPath, segment);
    for (const entry of segment.entries) {
      // 浅层目录即使没有任何标记文件也要收：给用户一个「顶层有哪些目录」的入口。
      if (entry.kind === 'dir' && depthOf(relPath) > this.shallowDepth && segment.markers.length === 0) continue;
      this.entries.push(entry);
    }

    for (const child of children) {
      this.enqueue(joinRel(relPath, child.name), late || LATE_DIR_NAMES.has(child.name));
    }
  }

  /**
   * 处理最多 `budget` 个目录后返回。
   *
   * `budget` 是**尝试次数**（含读目录失败的），而不是成功进入的目录数：读失败的目录
   * 也消耗一次预算，否则一个满是权限错误的子树会让一批瞬间跑完而下一批又卡住。
   * 传 `Infinity`（或不传）就是一直跑到停。
   */
  advance(budget: number = Number.POSITIVE_INFINITY): ScanStatus {
    const limit = Number.isFinite(budget) ? Math.max(0, Math.floor(budget)) : Number.POSITIVE_INFINITY;
    let attempted = 0;
    while (attempted < limit) {
      if (this.stopped) break;
      if (this.options.signal?.aborted === true) {
        // 中止时**不写** truncated：截断只表示「因为上限停下」，取消是另一件事。
        this.stopped = true;
        break;
      }
      if (this.dirs >= this.maxDirs) {
        this.truncated = true;
        this.stopped = true;
        break;
      }
      const relPath = this.nextPath();
      if (relPath === null) {
        this.stopped = true;
        break;
      }
      this.processDir(relPath, this.phase > 0);
      attempted += 1;
      if (this.dirs % PROGRESS_EVERY === 0) {
        this.options.onProgress?.({ dirs: this.dirs, files: this.files, reused: this.reused });
      }
    }
    return this.status;
  }

  /** 当前状态快照。`done` 为 `true` 之后可以放心 `finish()`。 */
  get status(): ScanStatus {
    return {
      dirs: this.dirs,
      files: this.files,
      reused: this.reused,
      done: this.stopped,
      truncated: this.truncated,
    };
  }

  /**
   * 产出结果并结束。**可以在任意时刻调用**（取消/超时）：得到的是已扫部分，
   * 与扫到同一位置再结束的结果一致。
   */
  finish(): ScanResult {
    const entries = [...this.entries].sort((a, b) => (
      a.path < b.path ? -1 : a.path > b.path ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    ));
    const stats: ProjectMapStats = {
      dirs: this.dirs,
      files: this.files,
      truncated: this.truncated,
      builtAt: Date.now(),
      durationMs: Date.now() - this.startedAt,
    };
    // `map.root` 用调用方传进来的原始串（不是归一化后的）：缓存文件的根校验与用户
    // 所见的工作区路径必须一致，归一化只用于内部拼接。
    return { map: { root: this.options.root, entries, stats }, cache: this.cache, skippedDirs: this.skippedDirs };
  }
}

/**
 * 遍历整棵目录树，产出地图与缓存片段。
 *
 * 队列是**两级**的（见 {@link LATE_DIR_NAMES}）：第一方目录全部走完才进第三方。
 * `maxDirs` 触顶时先被截断的一定是第三方，与用户「先看我自己的代码」的直觉一致。
 * 两级内部都按目录名排序，中止时截断到哪里是确定的，两次扫描在同一处截断，结果可复现。
 *
 * 同步入口；需要在扩展宿主里不卡 UI 时用 {@link ProjectScanner} 分步执行。
 */
export function scanProject(options: ScanOptions): ScanResult {
  const scanner = new ProjectScanner(options);
  scanner.advance();
  return scanner.finish();
}

/**
 * 校验上次的标记指纹是否仍然成立：当前这一批**文件名**里，每个标记文件都存在且
 * mtime+size 一致，且上次记录的标记没有缺失。
 *
 * 只比较上次记录过的那些文件 + 当前出现的标记文件名集合。当前目录多出一个未知文件
 * 不影响结论（它可能不是标记文件）；但如果上次记录的是 `README.md`、这次目录里没有
 * 它了，就必须重读（条目要删除）。
 */
function markersMatch(
  relPath: string,
  root: string,
  fileNames: readonly string[],
  markers: readonly MarkerFingerprint[],
  fs: ScanFs,
): boolean {
  const present = new Set(fileNames);
  const dirAbs = relPath === '' ? root : join(root, relPath);
  for (const marker of markers) {
    if (!present.has(marker.name)) return false;
    const stat = fs.stat(join(dirAbs, marker.name));
    if (stat === null || stat.isDirectory) return false;
    if (Math.round(stat.mtimeMs) !== marker.mtimeMs || stat.size !== marker.size) return false;
  }
  // 上次没有记录任何标记，但这次目录里出现了标记文件 → 必须重读。
  if (markers.length === 0) {
    return !fileNames.some((name) => isMarkerName(name));
  }
  return true;
}

/** 文件名是否是本扫描关心的标记文件。 */
export function isMarkerName(name: string): boolean {
  return name === 'bundle.json' || name === 'BUILD.gn' || name === 'CMakeLists.txt' || README_NAMES.has(name);
}

/**
 * 把 `ProjectMap` 投影成「重构前可用」的空地图——索引未就绪时的唯一合法值。
 *
 * 不直接返回 `EMPTY_MAP`：调用方需要知道「根是什么」，以便界面区分「这个工作区
 * 还没扫描」和「工作区根未知」。
 */
export function emptyMapFor(root: string): ProjectMap {
  return {
    root,
    entries: [],
    stats: { dirs: 0, files: 0, truncated: false, builtAt: 0, durationMs: 0 },
  };
}

/** 取 `<dirname>` 的展示名（导出给检索层复用，避免两处各写一遍）。 */
export function baseNameOfPath(path: string): string {
  const normalized = toPosix(path);
  return lastSegment(normalized);
}
