/**
 * 阅读路径：用户从哪来、看过谁、现在在哪。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么它不属于 `PanelState`
 * ─────────────────────────────────────────────────────────────────────────
 * `PanelState` 是**一个符号的会话**（层内容 + 对话），`switchSymbol` 换符号时整份
 * 重建，旧符号的会话进 `archived`。阅读路径恰好相反：它是**跨符号**的，换符号正是
 * 它要记录的那件事。放进 `PanelState` 会让 `switchSymbol` 既要清它又要保留它，
 * 自相矛盾。
 *
 * 本模块是纯数据 + 纯函数：不 import vscode、不碰文件系统，也不落盘（阅读路径的
 * 生命周期是「这次阅读」，重启编辑器后从头开始是合理的，落盘反而会把上一个任务的
 * 路径混进这一次）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么必须去重
 * ─────────────────────────────────────────────────────────────────────────
 * 同一次阅读里，一个符号会被反复打开：从悬停点开、从调用关系跳回来、在源码里再悬停
 * 一次。每出现一次就记一步，路径会在两三步内被同一个函数占满，追问时喂给模型的
 * 「我们研究过哪些位置」就变成了「这个函数出现了五次」。
 *
 * 去重口径是**移动**而不是**忽略**：再次访问已在路径里的符号时，把它移到末尾。
 * 于是路径的顺序始终是「从早到晚的访问顺序」，末尾永远是当前符号——这正是追问时
 * 「这里」指代的位置。
 */

import type { TrailFrom, TrailStep } from './types.ts';
import { MAX_TRAIL_STEPS } from './types.ts';
import { TRAIL_PROMPT_STEPS } from '../prompt/followup.ts';

/** 一条阅读路径（从早到晚）。不可变：所有变换返回新数组。 */
export type Trail = readonly TrailStep[];

/** 空路径。 */
export const EMPTY_TRAIL: Trail = Object.freeze([]);

/**
 * 一个可作为路径步骤的符号的最小形状。
 *
 * 用结构化类型而不是 `PanelSymbol`：`core/project/` 不该依赖 `core/panel-model.ts`
 * （那是面板协议），而 vscode 层的 `PanelSymbol` 结构上满足它。
 */
export interface TrailSymbol {
  symbolId: string;
  name: string;
  relPath: string;
  line: number;
}

/**
 * 把一次「打开符号」记成路径的一步。
 *
 * - `from` 说明这次是怎么来的（悬停 / 面板 / 模糊跳转 / 图 / 问项目 / 选区）；
 * - 已在路径里的同一 `symbolId` 被**移到末尾**而不是追加（见文件头）；
 * - 路径超过 {@link MAX_TRAIL_STEPS} 时从**最旧的那头**截断：保留最近的是因为
 *   追问只引用最近 {@link TRAIL_PROMPT_STEPS} 步，更早的既不会被读到也不该挤掉新的。
 */
export function pushTrail(
  trail: Trail,
  symbol: TrailSymbol,
  from: TrailFrom,
): Trail {
  const step: TrailStep = {
    symbolId: symbol.symbolId,
    name: symbol.name,
    relPath: symbol.relPath,
    line: symbol.line,
    from,
  };
  const without = trail.filter((item) => item.symbolId !== symbol.symbolId);
  const next = [...without, step];
  return next.length > MAX_TRAIL_STEPS ? next.slice(next.length - MAX_TRAIL_STEPS) : next;
}

/**
 * 当前符号在路径里的前一步（「从哪跳过来的」）。
 *
 * 返回 `null` 表示：
 * - 路径为空，或只有一个符号（当前符号是起点）；
 * - 路径的末尾**不是**当前符号（调用方还没把当前符号记进来，或记错了）。
 */
export function previousStepOf(trail: Trail, symbolId: string): TrailStep | null {
  const last = trail[trail.length - 1];
  if (last === undefined || last.symbolId !== symbolId) return null;
  const previous = trail[trail.length - 2];
  return previous ?? null;
}

/** 路径里除当前符号之外的最近 N 步（从早到晚）。追问 prompt 只读它。 */
export function trailForPrompt(trail: Trail, symbolId: string): TrailStep[] {
  const others = trail.filter((step) => step.symbolId !== symbolId);
  return others.slice(Math.max(0, others.length - TRAIL_PROMPT_STEPS));
}

/**
 * 判断两个符号是不是同一个「阅读位置」。
 *
 * 按 `symbolId` 比较，而不是按 `relPath` + `line`：同名函数的两次重载可能落在同一行
 * （宏展开、`template` 特化），按位置比较会把它们当成一次移动，路径里就少了一步。
 */
export function isSameSymbol(a: TrailSymbol | null, b: TrailSymbol | null): boolean {
  if (a === null || b === null) return false;
  return a.symbolId === b.symbolId;
}
