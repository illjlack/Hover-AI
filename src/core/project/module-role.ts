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
 * 地图条目 → 一句话模块角色；没有可用摘要时 `null`。
 *
 * `entry` 是 `ProjectMapService.moduleForPath` 的结果（自底向上最近的已收录目录）。
 */
export function moduleRoleOf(entry: MapEntry | null | undefined): string | null {
  if (entry === null || entry === undefined) return null;
  const summary = entry.summary.trim();
  if (summary === '') return null;
  const match = SENTENCE_END.exec(summary);
  const first = (match === null ? summary : summary.slice(0, match.index)).trim();
  if (first === '') return null;
  return first.length > MAX_MODULE_ROLE_CHARS
    ? `${first.slice(0, MAX_MODULE_ROLE_CHARS - 1)}…`
    : first;
}
