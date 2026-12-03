/**
 * 「这个文件属于哪个模块、那个模块是干什么的」——从项目地图的目录条目里取一句话。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么值得填
 * ─────────────────────────────────────────────────────────────────────────
 * `{{module_role}}` 是讲解里唯一回答「它属于哪一块」的位置。缺了它，模型只能看到
 * `foundation/graphic/graphic_2d/rosen/x.cpp` 这个路径，把同名函数在两个模块里的不同
 * 含义混成一个通用解释。项目地图的目录条目已经带着作者写下的摘要（`bundle.json` 的
 * description / README 首段），正是这个问题的现成答案，不需要再问一次模型。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么只取首句、且截断
 * ─────────────────────────────────────────────────────────────────────────
 * README 摘要可能是一整段（扫描层最多收 160 字），而 prompt 里这一行只需一句定位。
 * 取第一个句末标点之前的文本，既保留「这块是什么」，又不让摘要挤掉函数体——函数体
 * 才是讲解质量的来源。没有摘要时返回 `null`（prompt 写「所属模块未知」），**不拿
 * 目录名编一句话**：编出来的角色比没有更有害，因为它看起来像事实。
 *
 * 本模块是纯函数，不 import vscode、不读文件。
 */

import type { MapEntry } from './types.ts';

/**
 * 模块角色最多保留多少个汉字。
 *
 * 与 `prompt/explain.ts` 的 `{{module_role}}` 行长度是同一个考虑：它是一句定位，
 * 不是段落。60 字足够说清「渲染服务进程的服务端实现：收应用发来的改动，组织上屏
 * 流程」，再长就该由 L1 讲而不是由材料行讲。
 */
export const MAX_MODULE_ROLE_CHARS = 60;

/** 句末标点：摘要到这里就停。英文句点只在后面跟空白时算句末，避免截断 `v1.2`。 */
const SENTENCE_END = /[。！？；\n]|[.!?](?=\s|$)/;

/**
 * 剥掉摘要里的 Markdown 标记，留下可读的句子。
 *
 * 摘要直接来自 README / bundle.json，而作者常写 `**Graphic子系统** 提供了…`：
 * 星号留着会把「强调」当成正文的一部分写进 prompt。只剥**成对**的标记（`**粗体**`、
 * 链接、行内代码、HTML 标签），不碰单个 `*` 与 `_`——`rs_interface_proxy` 这类标识符
 * 里的下划线是正文，不是强调。
 */
function cleanSummary(text: string): string {
  return text
    .replace(/<[^>]*>/gu, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** 比较名字用的归一键（与 `scan.ts` 的同名口径一致：小写、去掉空白与分隔符）。 */
function nameKey(text: string): string {
  return text.toLowerCase().replace(/[\s_-]+/gu, '');
}

/**
 * 地图条目 → 一句话模块角色；没有可用摘要时 `null`。
 *
 * `entry` 是 `ProjectMapService.moduleForPath` 的结果（自底向上最近的已收录目录）。
 */
export function moduleRoleOf(entry: MapEntry | null | undefined): string | null {
  if (entry === null || entry === undefined) return null;
  const summary = cleanSummary(entry.summary);
  if (summary === '') return null;
  const match = SENTENCE_END.exec(summary);
  const first = (match === null ? summary : summary.slice(0, match.index)).trim();
  if (first === '') return null;
  // 摘要只是把目录名重复了一遍（`bundle.json` 的描述常常就是组件名，`graphic_surface`
  // 的描述就是 `"graphic surface"`）：这不是作者写下的职责，把它填进
  // `{{module_role}}` 只会让模型以为那个名字本身是某种定义。按「没有摘要」处理，
  // 交给 `moduleRoleForPath` 继续向祖先找。
  if (nameKey(first) === nameKey(entry.name)) return null;
  return Array.from(first).length > MAX_MODULE_ROLE_CHARS
    ? `${Array.from(first).slice(0, MAX_MODULE_ROLE_CHARS - 1).join('')}…`
    : first;
}

/**
 * 查一个文件属于哪个模块、那个模块是干什么的——**向祖先目录爬**直到找到一条摘要。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么不能只用「最近的那一条目录条目」
 * ─────────────────────────────────────────────────────────────────────────
 * `moduleForPath` 返回的是最近的**已收录目录**，它通常没有摘要：真实仓库里
 * `…/render_service/core/pipeline/main_thread` 是一个目录条目（构建文件让它入册），
 * 但那里的 README 不存在，摘要为空。直接返回它的角色等于每五个文件里有四个写
 * 「所属模块未知」——实测 400 个源文件直连命中 0%。而有摘要的祖先 `graphic_2d`
 * 明明就写在路径里。
 *
 * 所以从最近条目开始逐级向父目录查，取**第一个有摘要的祖先**。爬升是有限的：每一
 * 次 `moduleForPath` 都跳到下一层已收录祖先，最坏走完路径深度。全程不猜、不补：
 * 一路都没有摘要就返回 `null`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么**不**用工作区根目录兜底
 * ─────────────────────────────────────────────────────────────────────────
 * `moduleForPath('')` 返回 `null`，这里也不单独去取根条目：真实仓库的根 README
 * 写的常是「本工作区怎么组织的」「怎么构建」这类环境说明（实测一个大型阅读工作区
 * 的根摘要就是一句目录同步说明），把它当成每个文件的「所属模块」会让所有讲解共享
 * 同一句与代码无关的话。路径上一路都没有摘要时，返回 `null`（prompt 写「所属模块
 * 未知」）——这比一句错的定位好。
 */
export interface ModuleEntryLookup {
  /** 与 `ProjectMapService.moduleForPath` 同签名：自底向上最近的已收录目录。 */
  moduleForPath(relPath: string): MapEntry | null;
}

/**
 * 文件 → 一句话模块角色；路径上的条目都没有摘要时 `null`。
 *
 * 只依赖「按路径查最近条目」这一个能力，因此单测可以不建整个地图服务。
 */
export function moduleRoleForPath(lookup: ModuleEntryLookup, relPath: string): string | null {
  if (relPath === '') return null;
  let entry = lookup.moduleForPath(relPath);
  // 每次迭代都严格上移一层（取的是**条目**的父路径，而不是文件的），所以必然终止。
  for (;;) {
    if (entry === null) return null;
    const role = moduleRoleOf(entry);
    if (role !== null) return role;
    const parent = entry.path.lastIndexOf('/');
    if (parent <= 0) return null;
    entry = lookup.moduleForPath(entry.path.slice(0, parent));
  }
}
