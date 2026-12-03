/**
 * 阅读路径 / 追问锚点的**来源标签**。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么单独一个核心层文件
 * ─────────────────────────────────────────────────────────────────────────
 * 「这个符号是怎么被打开的」有多个生产者（悬停卡片、讲解面板、模糊跳转、关系图、
 * 问项目、选中代码），但只有一个消费者关心它的**中文说法**：追问 prompt 的阅读历史
 * （`core/prompt/followup.ts` 的 `renderTrailBlock`）。它原来在 `vscode/adapters.ts`
 * 自己维护一份，`core/project/types.ts` 的 `TrailFrom` 又是另一份值域；两处文案已经
 * 漂移过（`panel` 一处写「从命令或链接打开」、一处写「从讲解面板打开」），模型会把
 * 同一个来源当成两回事。
 *
 * 合并到 core 层后：值域由 `TrailFrom` 约束（`as const` 的表必须覆盖它），
 * 文案只有这一份，`adapters.ts` 原样转出。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 与 `src/vscode/anchor.ts` 的区别（同名但不是一件事）
 * ─────────────────────────────────────────────────────────────────────────
 * `src/vscode/anchor.ts` 是**光标取词**（`WORD_PATTERN` + `anchorAt`），碰 vscode 类型，
 * 给 `definition.ts` 做「目标行是否含这个符号名」的校验。本文件不 import vscode、
 * 不含任何取词逻辑——它只是来源的中文名。命名相近是历史原因，不要合并。
 */

import type { TrailFrom } from './types.ts';

/** 来源的中文说法。键必须覆盖 `TrailFrom` 全部取值（`Record` 会强制这一点）。 */
export const ANCHOR_SOURCE_LABELS: Readonly<Record<TrailFrom, string>> = Object.freeze({
  hover: '从悬停卡片打开',
  panel: '从命令或链接打开',
  fuzzy: '模糊跳转',
  graph: '从关系图点进来',
  project: '从「问项目」挑的入口',
  selection: '从选中代码打开',
});

/** 把来源翻成中文；未知值原样返回（不猜、不编）。 */
export function anchorSourceLabel(source: string): string {
  return (ANCHOR_SOURCE_LABELS as Readonly<Record<string, string>>)[source] ?? source;
}
