/**
 * 「选了一个地图条目之后，到底该打开哪个文件的哪一行」——纯决策，不碰 vscode。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么要把它从 `openEntry` 里拆出来
 * ─────────────────────────────────────────────────────────────────────────
 * 原来的 `openEntry` 有一个致命顺序：**先**无条件在条目所在目录里找 README /
 * bundle.json，命中就 `return`，只有全都找不到才去看「条目自己是不是一个文件」。
 * 于是选中 `BUILD.gn` 里的某个构建目标时，只要同目录有 README，打开的就是 README，
 * 用户点的那一行 `entry.line` 永远走不到。`kind === 'bundle'` 是同一个缺陷的第二
 * 个受害者（点 bundle.json 开 README）。
 *
 * 修复的原则只有一条：**条目已经指向具体文件时，就打开那个文件**；「优先展示模块
 * 文档」只对**目录**成立——目录本身没有内容，打开它里面的 README 才是「进入模块」
 * 的唯一有意义动作。
 *
 * 把决策抽成纯函数还有一个直接收益：它能被单测完整覆盖（行号越界、文件缺失、
 * 各种 kind），而原来的实现藏在 `vscode` 调用里，一行都测不到——这正是这个缺陷
 * 能活到 0.3.41 的原因。
 */

import type { MapEntry } from './types.ts';

/**
 * 目录条目「先读哪份文档」的候选顺序。
 *
 * 与扫描器 `scan.ts` 的**摘要优先级同序**：那里是
 * `chineseReadme → bundle.json 的 description → 英文 README`（见 `scanDir` 末段），
 * 所以这里先中文 README 再英文 README。`graphic_2d` 同时有 `README.md` 与
 * `README_zh.md`，若打开时反过来优先英文，就会出现「地图摘要来自中文 README、
 * 点开却是英文 README」。
 *
 * 这里当前与 `scan.ts` 的 `CHINESE_README_NAMES` ∪ `README_NAMES` **逐项相同**
 * （大小写变体逐字对齐）：扫描器收录了某个名字作为摘要来源，打开时却认不出它，
 * 结果就是「目录摘要来自 README_ZH.md，点开却什么都没有」。两边曾各写一份并悄悄
 * 分叉（实测 `source/` 下 63 个目录受影响）。单测 `project-open-entry` 会双向比对：
 * 少一个（扫描器认得出、打开时找不到）与多一个（打开时去试一个扫描器从不收录的
 * 名字）都算分叉，所以将来扩名单时两边必须一起改。
 */
export const MODULE_DOC_NAMES: readonly string[] = Object.freeze([
  'README_zh.md',
  'README_ZH.md',
  'README_zh.txt',
  'readme_zh.md',
  'README-cn.md',
  'README_CN.md',
  'README.md',
  'readme.md',
  'README',
  'README.txt',
]);

/** 目录没有任何文档时，最后一个结构性入口。 */
export const MODULE_MANIFEST_NAME = 'bundle.json';

/** 判断某个相对路径是否存在（由调用方注入：vscode 层用 `workspace.fs.stat`）。 */
export type EntryExists = (relPath: string) => boolean | Promise<boolean>;

/** 打开计划。 */
export type EntryOpenPlan =
  | {
    kind: 'file';
    /** 要打开的相对路径。 */
    relPath: string;
    /** 1-based 行号；省略表示停在文件开头。 */
    line?: number;
    /**
     * 原始行号越界、已被夹到文件范围内（调用方据此记日志）。
     *
     * 只有在调用方给了 `lineCount` 时才可能为真：拿不到行数时原样返回行号、由执行层
     * 打开文档后再夹，那里夹过也不会回头改这份计划。不传 `lineCount` 却标 `clamped`
     * 会变成一句没有发生过的声明。
     */
    clamped?: boolean;
  }
  | {
    kind: 'reveal';
    /** 在资源管理器里聚焦这个目录。 */
    dir: string;
    /** `no-doc`：目录里没有任何可打开的文档；`missing-file`：条目指向的文件不见了。 */
    reason: 'no-doc' | 'missing-file';
  }
  | { kind: 'none'; reason: 'no-workspace' };

/** 条目所在目录（非目录条目取其父目录）。 */
export function dirOfEntry(entry: Pick<MapEntry, 'kind' | 'path'>): string {
  if (entry.kind === 'dir') return entry.path;
  const at = entry.path.lastIndexOf('/');
  return at === -1 ? '' : entry.path.slice(0, at);
}

/** 拼相对路径；目录为空时返回名字本身。 */
function joinRel(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

/**
 * 决定打开哪个文件。
 *
 * 决策表（与**条目类型**严格对应，不再「先找 README 再说」）：
 *
 * | 条目               | 打开什么                                            |
 * |--------------------|-----------------------------------------------------|
 * | `dir`              | 目录里的中文 README → 英文 README → `bundle.json`；都没有则聚焦目录 |
 * | `readme`           | 条目**自己**（不再绕父目录找 README）               |
 * | `bundle`           | 条目**自己**（修复「点 bundle.json 却开 README」）  |
 * | `target`           | 条目**自己**的 `BUILD.gn` / `CMakeLists.txt`，定位到 `entry.line` |
 * | 其它 / 未来 kind   | 按「具体文件」处理：打开自身，有 `line` 就定位      |
 *
 * 文件不存在时**绝不**回退到同目录 README——那正是本 bug 的形态。改为聚焦父目录，
 * 让用户自己看一眼文件去哪了。
 *
 * `lineCount` 用于夹取行号：缓存可能陈旧（`BUILD.gn` 被改过），越界时宁可停在末行，
 * 也不能退回 README 或抛异常。传 `undefined` 表示调用方拿不到行数（例如 `stat` 阶段
 * 尚未打开文档），此时原样返回行号，由执行层夹取。
 */
export async function planEntryOpen(
  entry: MapEntry,
  exists: EntryExists,
  lineCount?: number,
): Promise<EntryOpenPlan> {
  const dir = dirOfEntry(entry);

  if (entry.kind === 'dir') {
    for (const name of MODULE_DOC_NAMES) {
      const relPath = joinRel(dir, name);
      if (await exists(relPath)) return { kind: 'file', relPath };
    }
    const manifest = joinRel(dir, MODULE_MANIFEST_NAME);
    if (await exists(manifest)) return { kind: 'file', relPath: manifest };
    return { kind: 'reveal', dir, reason: 'no-doc' };
  }

  // 非目录条目：打开它自己。这是本函数与旧实现的分水岭——不再先找 README。
  if (entry.path === '') return { kind: 'reveal', dir, reason: 'missing-file' };
  if (!(await exists(entry.path))) return { kind: 'reveal', dir, reason: 'missing-file' };

  const plan: EntryOpenPlan = { kind: 'file', relPath: entry.path };
  const line = clampEntryLine(entry.line, lineCount);
  if (line === undefined) return plan;
  const clamped = entry.line !== undefined && entry.line !== line ? true : undefined;
  return clamped === true ? { kind: 'file', relPath: entry.path, line, clamped } : { kind: 'file', relPath: entry.path, line };
}

/**
 * 1-based 行号 → 夹到 `[1, lineCount]` 的 1-based 行号。
 *
 * - 缺失 / 非正数 → `undefined`（不跳行，停在文件开头）；
 * - 超过 `lineCount` → 夹到最后一行；
 * - `lineCount` 未知（`undefined` 或 `<= 0`）→ 原样返回（交给执行层夹）。
 */
export function clampEntryLine(line: number | undefined, lineCount: number | undefined): number | undefined {
  if (line === undefined || !Number.isFinite(line) || line <= 0) return undefined;
  if (lineCount === undefined || !Number.isFinite(lineCount) || lineCount <= 0) return Math.floor(line);
  const last = Math.floor(lineCount);
  return Math.min(Math.floor(line), last);
}
