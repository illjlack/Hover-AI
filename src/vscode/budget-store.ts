/**
 * 预算账本的**落盘**（设计 `05` §7.2 / §8.2：`<globalStorage>/budget.json`，< 10KB）。
 *
 * 为什么单独一个文件、且放在 `src/vscode/**`：
 * `src/core/budget.ts` 被设计成「不落盘、不联网」的纯逻辑（它的头注释写明账本路径由
 * 调用方注入），`src/core/**` 又不许 import 任何 Node 内置模块（`architecture.test.ts`
 * 逐文件扫描）。于是「读文件 → 构造 `Budget` → 写文件」这三件带 IO 的事落在这里：
 * 本文件属于 `src/vscode/**`，允许 `node:fs`，也能拿到 `context.globalStorageUri`。
 *
 * 三条对用户不可见的失败都必须**吞掉**，不能让扩展启动失败或悬停抛错：
 * 1. 文件不存在：第一次安装的正常状态，从零开始；
 * 2. 文件损坏（非法 JSON、version 不是 1、字段类型离谱）：账本是「花了多少钱」的
 *    本地凭据，但一份读不出来的账本不该让整个扩展起不来——丢掉它、从零记，
 *    网关侧的真实用量仍在对账里（`budget.ts` 的 `reconcileDay` 是诊断而非扣费依据）；
 * 3. 写文件失败（磁盘满、权限）：只记一条 warn，内存里的计数继续有效，下次再试。
 *
 * 什么样算「损坏」、由谁判：本文件只负责「读成对象」「写回对象」，**构造 `Budget`
 * 时才会校验 version 并清洗字段**（`budget.ts` 的构造函数）。所以这里先做一次
 * 宽松的版本预检，把「明显不是 v1 的账本」挡在 `new Budget(...)` 之前——`Budget`
 * 对 version ≠ 1 是**抛错**的（跨版本迁移是调用方责任），而本文件的选择是
 * 「读不懂就从头来」，与第 2 条一致。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { Budget } from '../core/budget.ts';
import type { LedgerV1 } from '../core/budget.ts';
import type { BudgetGuard } from '../core/budget-port.ts';
import type { Logger } from '../core/log.ts';

/** 账本文件名（`05` §8.2 第 1576 行）。 */
export const BUDGET_FILE_NAME = 'budget.json';

/**
 * 一份空的账本。
 *
 * `day` / `month` 用占位串而不是真实日期：`Budget` 的构造函数会把格式非法的
 * `day` / `month` 按构造时刻的本地日期补齐（见 `budget.ts` 的构造函数），所以
 * 这里不需要、也不应该在 IO 层再算一次「今天几号」——那样就多了一个与
 * `Budget` 可能漂移的日期口径。
 */
export function emptyLedger(): LedgerV1 {
  return {
    version: 1,
    day: '',
    month: '',
    dayCalls: 0,
    monthCalls: 0,
    totalCalls: 0,
    gatewayDaily: [],
  };
}

/**
 * 从一次 JSON 解析结果里取出一本可交给 `Budget` 的账本；取不出就返回 `null`。
 *
 * 只做**结构上**的宽松校验（是个对象、version 是 1）；字段类型、数值越界交给
 * `Budget` 的构造函数清洗（那里有完整规则，且能单测）。这样「什么算坏账本」只有
 * 一处定义：`budget.ts`。
 */
function ledgerFromParsed(parsed: unknown): LedgerV1 | null {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record['version'] !== 1) return null;
  // 字段可能大量缺失/类型不对，`Budget` 的构造函数会逐字段清洗并补默认值；
  // 这里只要确定「是一个 v1 形状的对象」，其余原样交给它。
  return record as unknown as LedgerV1;
}

/**
 * 读账本并构造 `Budget`。**永不抛错**，任何读不出来的情形都退回一份空账本。
 *
 * @param dir 账本所在目录（生产为 `<globalStorageUri>/budget.json` 的父目录，
 *   即 `context.globalStorageUri.fsPath`）
 * @param opts 配额上限来自当前配置快照（`hoverAi.dailyCallLimit` / `monthlyCallLimit`）
 * @param logger 读失败时只记 warn 的出口（不弹通知）
 */
export function loadBudget(
  dir: string,
  opts: { dailyCallLimit: number; monthlyCallLimit: number },
  logger: Pick<Logger, 'warn'>,
): Budget {
  const file = join(dir, BUDGET_FILE_NAME);
  let ledger: LedgerV1;
  try {
    // 显式 utf8：账本是纯 ASCII 的 JSON，编码错在 `JSON.parse` 处就会暴露。
    const text = readFileSync(file, 'utf8');
    const parsed = ledgerFromParsed(JSON.parse(text));
    if (parsed === null) {
      logger.warn('budget.ledger.invalid', { file, reason: '不是 v1 账本，已从零开始' });
      ledger = emptyLedger();
    } else {
      ledger = parsed;
    }
  } catch (err) {
    // ENOENT 是首次安装的正常情况，不刷 warn；其余（权限、损坏 JSON）记一条 warn。
    // 用 `code` 判 ENOENT 而不是字符串匹配消息：Node 的 fs 错误带 `code` 字段。
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      logger.warn('budget.ledger.unreadable', {
        file,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
    ledger = emptyLedger();
  }

  // `new Budget` 对 version ≠ 1 会抛错，但 `ledgerFromParsed` 已经把非 v1 挡成空账本了；
  // 万一还有别的构造期异常（未来改动），也不该让扩展起不来——退回空账本再构造一次。
  // 第二次构造用的是恒合法的 `emptyLedger()`，因此不会无限抛。
  try {
    return new Budget(ledger, opts);
  } catch (err) {
    logger.warn('budget.ledger.rebuild', {
      reason: err instanceof Error ? err.message : String(err),
    });
    return new Budget(emptyLedger(), opts);
  }
}

/**
 * 把账本写回磁盘。**永不抛错**（写失败记 warn，内存计数继续有效）。
 *
 * 用「先写临时文件再 `rename`」而不是直接覆盖：`rename` 在同一文件系统内是原子的，
 * 进程在写一半时被杀也不会留下半截 JSON——下一次启动读到半截文件会退化成「从零开始」，
 * 那等于把当天已花的钱抹掉（护栏失效的方向），而原子替换最坏只是丢掉这一次的增量。
 *
 * 目录不存在时先 `mkdir -p`：`globalStorageUri` 目录通常已由宿主建好，但测试与
 * 干净的宿主都可能有「第一次写」的情形，建目录的成本远低于一次写失败的排查成本。
 */
export function saveBudget(
  dir: string,
  ledger: Readonly<LedgerV1>,
  logger: Pick<Logger, 'warn'>,
): void {
  const file = join(dir, BUDGET_FILE_NAME);
  const tmp = join(dir, `${BUDGET_FILE_NAME}.tmp`);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(ledger), 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    logger.warn('budget.ledger.write-failed', {
      file,
      reason: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * 预算账本的运行时句柄：一份 `Budget` + 它的落盘目录。
 *
 * `guard` 是给请求路径（`adapters.ts` / `hover-state.ts`）的窄接口；`flush()` 是
 * 给 `deactivate` 的落盘点。**只在这一处持有 `Budget` 实例**，请求路径拿到的是
 * `guard`，它们看不到 `snapshot()` / `applyReconcile()` 等方法，也就不会在这里
 * 编出第二套记账口径。
 *
 * 为什么 `flush()` 读 `snapshot()` 而不是在 `record()` 时立刻写盘：落盘是 IO，
 * 放在请求路径上会给每次悬停/每层面板请求加一次同步写。`05` §7.2 只要求「账本
 * 文件」存在并在重启后读回，主动作（`deactivate`）写一次足够；代价是进程被强杀时
 * 丢掉最后一次未落盘的增量——这个方向（少算）对护栏是**放宽**，但强杀是用户主动
 * 行为，且下一次启动读到的仍是上一次的账本而不是从零，不会无限制地抹掉历史。
 */
export interface BudgetStore {
  /** 请求路径用的判定 + 记账接口（结构上就是 `Budget` 的两个方法）。 */
  readonly guard: BudgetGuard;
  /** 当前账本快照（诊断/状态栏用；此处主要给测试核对「记了几笔」）。 */
  snapshot(): Readonly<LedgerV1>;
  /** 把当前账本写回磁盘（`deactivate` 与测试用）。永不抛错。 */
  flush(): void;
}

/**
 * 构造运行时账本：读回上次的账本（不存在/损坏则从零开始）并交给 `Budget`，
 * 返回一个带 `flush()` 的句柄。
 */
export function createBudgetStore(
  dir: string,
  limits: { dailyCallLimit: number; monthlyCallLimit: number },
  logger: Pick<Logger, 'warn'>,
): BudgetStore {
  // 每个 store 只构造一次 `Budget`：`loadBudget` 每次都会新建实例，这里拿住它，
  // `guard.check/record` 才能与 `snapshot` 看到同一本账。
  const budget = loadBudget(dir, limits, logger);
  return {
    guard: {
      check: (kind) => budget.check(kind),
      record: (kind) => {
        budget.record(kind);
      },
    },
    snapshot: () => budget.snapshot(),
    flush: () => saveBudget(dir, budget.snapshot(), logger),
  };
}
