/**
 * 配额护栏的**窄接口**：把 `budget.ts` 的 `Budget` 类接到真实请求路径上时，core 与
 * `src/vscode/**` 之间只认这一份约定。
 *
 * 为什么单拆一个文件而不是直接让调用方持有 `Budget`：
 * - `src/core/hover-state.ts` 的 `decide()` 要在「这次悬停要不要真的打网关」那一步
 *   问一次额度，它属于 core，不能 import vscode，也不该知道账本从哪来；
 * - `src/vscode/adapters.ts` 的四个请求器（L0/L1、L2/L3、追问）要各自在**发请求前**
 *   判一次、**发出去后**记一次；它们只该依赖「判定 + 记账」这两个动作，而不是
 *   `Budget` 的全部方法（滚动、对账、快照都与请求路径无关）。
 *
 * **本文件不 import vscode、不 import 任何 Node 内置模块**（`src/core/**` 的硬约束，
 * 见 `docs/notes/m1-contracts.md` §0.1 与 `test/unit/architecture.test.ts`）。
 * 落盘与构造 `Budget` 在 `src/vscode/budget-store.ts`，那边才允许 `node:fs`。
 *
 * 判定与记账的语义完全沿用 `budget.ts` 的头注释：
 * - `check()` 是**发请求之前**问「这次允许吗」；
 * - `record()` 必须在请求**真的发出去之后**调，不能在 `check()` 通过时就记。
 *   两者由请求器自己按这个顺序调用（见 `src/vscode/adapters.ts`），本文件只提供
 *   形状、文案与「额度用完」的异常形态。
 *
 * `BudgetGuard` 直接取 `Budget` 的两个方法做结构子集，**不再包一层工厂**：
 * 生产里 `budgetGuardOf()` 只是把它原样交出去，测试里可以直接塞一个真 `Budget`
 * 实例，两边是同一份判定代码，不会出现「适配器写错、测试照样绿」。
 */

import type { Budget, BudgetDecision, BudgetKind } from './budget.ts';

/**
 * 请求路径看到的配额护栏。
 *
 * 与 `Pick<Budget, 'check' | 'record'>` 完全同构；单列一个命名类型是为了让
 * `HoverProviderDeps` / 各请求器的依赖表读起来是「预算」，而不是两次 `Pick`。
 *
 * `check` 与 `record` **必须分开**，这是本接口存在的全部理由：
 * - 缓存命中时两个都不调——真实请求器查到缓存就返回，根本不碰配额；
 * - 允许发请求时先 `check`，请求真的发出后再 `record`。把两件事合成一个
 *   `consume()` 会让「检查通过但请求在发出去之前就失败」（比如读不到源码）也记一笔，
 *   而 `budget.ts` 的语义是「真的发出去才记」。
 *
 * `record` 的返回值在请求路径上没人看（它只是滚动后的账本副本），这里压成 `void`，
 * 避免调用方误以为要拿它做判断。用 `Omit` 把 `record` 的返回去掉再补一个 `void` 版本，
 * 而不是 `Pick`——`Pick` 会让 `record` 仍是「返回账本」的签名，请求器写不出「只记账」。
 */
export type BudgetGuard = Pick<Budget, 'check'> & { record(kind: BudgetKind): void };

/** 把 `Budget` 交给请求路径。`record` 的返回账本压成 void（请求路径不看它）。 */
export function budgetGuardOf(budget: Budget): BudgetGuard {
  return {
    check: (kind) => budget.check(kind),
    record: (kind) => {
      budget.record(kind);
    },
  };
}

/**
 * 额度用完时给用户看的一句话（悬停卡片 / 面板失败块共用）。
 *
 * 为什么把文案放在 core 而不是两边各写一句：悬停卡片和面板里同一件事必须用同一句话
 * 解释，否则用户会以为它们是两个不同的问题。文案里点名配置项，用户才知道该去
 * `settings.json` 改哪一项，而不是只看到「配额不足」不知所措。
 */
export function budgetBlockedMessage(verdict: Pick<BudgetDecision, 'reason' | 'resetInMs'>): string {
  switch (verdict.reason) {
    case 'day-limit':
      return (
        '今日 AI 解释额度已用完（hoverAi.dailyCallLimit），' +
        `${formatResetIn(verdict.resetInMs)}后自动重置。` +
        '仍可查看已经缓存的解释。'
      );
    case 'month-limit':
      return (
        '本月 AI 解释额度已用完（hoverAi.monthlyCallLimit），下月 1 日 0 点自动重置。' +
        '仍可查看已经缓存的解释。'
      );
    case 'task-limit':
      return '本次批量预热超过单任务上限（500 次调用），请拆成更小的批次。';
    case 'cache-only':
    default:
      // `cache-only` 目前不会被 `Budget.check` 返回（见 budget.ts 的说明），但接口
      // 里保留了这个值，这里给它一条与「额度用完」同义的兜底文案，避免漏分支时显示空串。
      return 'AI 解释额度已用完，仍可查看已经缓存的解释。';
  }
}

/** 把「距重置还有多久」写成一句人话；超过一天按天计（防御性，`resetInMs` 正常 < 1 天）。 */
function formatResetIn(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '即将';
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes >= 24 * 60) {
    return `约 ${Math.ceil(totalMinutes / (24 * 60))} 天`;
  }
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes === 0 ? `约 ${hours} 小时` : `约 ${hours} 小时 ${minutes} 分钟`;
  }
  return `约 ${totalMinutes} 分钟`;
}

/**
 * 「额度用完」在请求路径上的异常形态。
 *
 * 为什么用异常而不是返回空内容：两个调用方对「空」的解释完全不同——
 * - 悬停把 `{ l0: null, l1: null }` 当成一次普通的网关失败，降级成离线短块；
 * - 面板把 null 当成「未能生成」，用户分不清是额度用完还是网关坏了。
 * 抛一个带 `verdict` 的专门异常，调用方就能各自渲染成正确的卡片，且**不会**被
 * 「网关错误不弹通知」的吞异常路径静默吃掉。
 */
export class BudgetExhaustedError extends Error {
  /** 触发拒绝的那次判定（供调用方渲染剩余额度与重置时间）。 */
  readonly verdict: Pick<BudgetDecision, 'reason' | 'remainingDay' | 'remainingMonth' | 'resetInMs'>;

  constructor(
    verdict: Pick<BudgetDecision, 'reason' | 'remainingDay' | 'remainingMonth' | 'resetInMs'>,
  ) {
    super(budgetBlockedMessage(verdict));
    this.name = 'BudgetExhaustedError';
    this.verdict = verdict;
  }
}
