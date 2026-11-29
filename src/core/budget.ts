/**
 * 成本护栏与账本（设计 `05` §7.2「调用量上限与告警」/ §7.3「批量预热的花费估算与控制」，M5）。
 *
 * 本模块只做四件事，全部是纯逻辑：
 *   1. 判定：这次调用能不能发（`check`）；
 *   2. 记账：调用**真的发出去了**才记（`record`），不是 check 通过就记；
 *   3. 滚动：按本地日期/月份归零（`check` / `record` / `snapshot` / `applyReconcile`
 *      四个入口统一先 `roll()`，保证任何一次对外读取都不会看到昨天的计数）；
 *   4. 对账的计算部分：`reconcileDay` 用网关 `total_usage` 求差并算偏差比。
 *
 * **不落盘、不联网**（任务规格第 6 条，也就是本模块被设计成可单测的前提）：
 * - 账本文件路径由调用方注入——扩展宿主用 `<globalStorage>/budget.json`（`05` §7.2 第
 *   1451 行、§8.2 第 1576 行「预算账本 `budget.json`，< 10KB」），CLI 用自选路径。
 *   `<globalStorage>` 是 vscode 概念，本文件不知道也不该知道它，因此不 import `node:fs`。
 * - `/v1/dashboard/billing/usage` 的 HTTP 请求由调用方发起（`05` §7.2 第 1461 行只说
 *   「每天第一次启动时调」，没说由谁调）；`reconcileDay` 只接收调用方取回的数字，
 *   所以本模块的任何路径都不可能打真实网关。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`（`docs/notes/m1-contracts.md` §0.1，
 * 由 `test/unit/architecture.test.ts` 扫描兜底），也不 import 任何 Node 内置模块。
 */

/** 账本持久化格式。只是 JSON 文件的形状，不带任何 IO。 */
export interface LedgerV1 {
  version: 1;
  /** 本地日期 YYYY-MM-DD（按本地时区滚动，05 §7.2「每天 0 点按本地日期滚动」） */
  day: string;
  /** 当月 YYYY-MM */
  month: string;
  dayCalls: number;
  monthCalls: number;
  /** 总计（诊断用，不受滚动影响） */
  totalCalls: number;
  /** 已告警过的日子/月份，防止同一天重复弹通知（05 §7.2「同一天只弹一次」） */
  warnedDay?: string;
  warnedMonth?: string;
  /** 网关对账：每项 { day, gatewayTotalUsage, localDayCalls, deltaRatio, at } */
  gatewayDaily: GatewayReconcile[];
  /** 最后一次对账拉取时的 total_usage 值（下次求差用） */
  lastGatewayTotalUsage?: number;
}

export interface GatewayReconcile {
  day: string;
  /** 网关返回的账号级累计用量（单位未知，只能求差） */
  gatewayTotalUsage: number;
  /** 本次对账算出的当日网关增量 */
  gatewayDailyDelta: number;
  /** 本地记的当日调用数 */
  localDayCalls: number;
  /** |delta - local| / max(local,1)，> 0.3 时记 warn（05 §7.2） */
  deltaRatio: number;
  at: string;
}

export type BudgetKind = 'interactive' | 'warmup' | 'eval';

export interface BudgetDecision {
  allowed: boolean;
  /** 拒绝原因（allowed=false 时必有） */
  reason?: 'day-limit' | 'month-limit' | 'task-limit' | 'cache-only';
  /**
   * 剩余额度（供 hover 卡片与状态栏显示，05 §7.2「提示剩余额度与重置时间」）。
   *
   * 口径：是**本次调用计入之后**的剩余量（见 `check` 的注释）。无限制时为
   * `Number.POSITIVE_INFINITY`，全禁时为 `0`——调用方渲染时按这两种值分别显示
   * 「无限制」与「已用完」。
   */
  remainingDay: number;
  remainingMonth: number;
  /** 距离日额度重置的时间（ms）。按本地次日 00:00 算。 */
  resetInMs: number;
  /** 是否已进入告警档（80%） */
  warnDay: boolean;
  warnMonth: boolean;
  /** 本次调用是否会触发「一次性告警」（同一天只弹一次，05 §7.2） */
  shouldNotify: boolean;
}

export interface BudgetOptions {
  dailyCallLimit: number;
  monthlyCallLimit: number;
  /** 时区偏移量（分钟，默认取本地）。用于「按本地日期滚动」。 */
  tzOffsetMinutes?: number;
  now?: () => Date;
}

/**
 * 单次批量预热任务的硬上限：500 次调用（`05` §7.3 第 4 条，第 1493 行；
 * `05` §7.2 表格第 3 行）。
 *
 * 导出它是为了让「确认框文案」与「硬上限判定」共用同一个数：§7.3 第 1 条要求
 * 预开始前弹「将调用 N 次，约 T 分钟」，§7.2 表格的告警点是 400（= 500 × 80%）。
 * 确认框本身归 UI（M4/M5），不在本纯逻辑模块里。
 */
export const MAX_BATCH_TASK_CALLS = 500;

/**
 * 对账偏差告警阈值（`05` §7.2 第 1461 行「偏差 > 30%，记 warn」）。
 *
 * 比较是**严格大于**：`deltaRatio === 0.3` 不告警，`0.30001` 告警。
 * 本模块只提供这个常量与 `reconcileDay` 算出的比值，记日志是调用方的事。
 */
export const RECONCILE_WARN_RATIO = 0.3;

/** 一小时的毫秒数（只用于把 `tzOffsetMinutes` 换算成毫秒）。 */
const MS_PER_MINUTE = 60_000;
/** 一天的毫秒数（只用于算出「本地次日 00:00」）。 */
const MS_PER_DAY = 86_400_000;

/** 告警档比例：05 §7.2 表格「1200（80%）」「16000（80%）」。 */
const WARN_AT_RATIO = 0.8;

/**
 * `gatewayDaily[]` 的保留条数。
 *
 * `05` §8.2 第 1576 行给预算账本定的体积上限是 10KB。一条 `GatewayReconcile`
 * 序列化后约 120~160 字节，60 条约 9KB；再多就会顶破这个上限，而 60 天
 * （两个月）足以看出「日增量曲线」的趋势，正是 §7.2 末尾建议用来定
 * `monthlyCallLimit` 的观察窗口。超出时丢最旧的（数组前部）。
 */
const MAX_GATEWAY_DAILY = 60;

/** 本地日期 `YYYY-MM-DD`。用字符串比较做滚动判定（任务规格第 2 条）。 */
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** 本地月份 `YYYY-MM`。 */
const MONTH_RE = /^\d{4}-\d{2}$/;

/**
 * 限额的三种档位。**不用 `enum`**（`tsconfig.json` 开了 `erasableSyntaxOnly`，
 * 见 `05` §R14 与 D6），用联合类型。
 */
type LimitMode = 'limited' | 'unlimited' | 'blocked';

/**
 * 限额取值 → 档位。
 *
 * `dailyCallLimit <= 0` 在 `05` §7.2 里**没有规定**，这是一个真实缺口；**经裁定
 * （2026-11-28）：全禁**。依据有两条，都是文档自己的用法：
 * - `05` §7.2 第 1455 行的超限行为原文是「**只允许缓存命中**；未命中时悬停显示
 *   『今日额度已用完』」。0 只是「额度从第一秒就已用尽」的极端情形，走同一条路径，
 *   不需要另一个语义；
 * - `05` §9 风险表 R1（第 1590 行）把「把 `dailyCallLimit` 调到 0（只读缓存）」当作
 *   **应急刹车**。把 0 读成「无限制」会让这条应急步骤反向生效（用户照着文档拧到 0，
 *   反而变成不限量燃烧）。
 * 工程上的理由同向：护栏的失败方向必须是 fail-closed——配置被写坏（空串转 NaN、负数、
 * 误以为 `-1` 表示「关闭限制」）时，少花钱的后果可恢复，多花钱的后果不可恢复。
 * `NaN` 等非有限值同样全禁；真要表达「无限制」，用 `Number.POSITIVE_INFINITY`，语义显式。
 */
function limitMode(limit: number): LimitMode {
  if (limit === Number.POSITIVE_INFINITY) return 'unlimited';
  if (!Number.isFinite(limit) || limit <= 0) return 'blocked';
  return 'limited';
}

/** 本次调用计入后的剩余量。 */
function remainingOf(mode: LimitMode, limit: number, usedAfterThisCall: number): number {
  if (mode === 'unlimited') return Number.POSITIVE_INFINITY;
  if (mode === 'blocked') return 0;
  return Math.max(0, limit - usedAfterThisCall);
}

/**
 * 是否处于告警档：`used >= ceil(limit * 0.8)`（任务规格第 3 条，`05` §7.2 表格）。
 *
 * 1500 → 1200、20000 → 16000，与文档表格逐字一致。无限制档恒为 false。
 *
 * **全禁档（`limit <= 0`）恒为 false**，不是一个「不设阈值」的偶然结果，而是有意为之：
 * - 本值会被**所有调用**（含全部被拒的调用）看到，而 `shouldNotify` 的去重标记
 *   只在 `warnDay === true` 时才写入。若这里对全禁档返回 true，去重路径根本没机会跑
 *   （问题不在标记，而在于每次 `check` 都会重新算出一个 true），状态栏会从第一次调用
 *   起就一直亮告警色，而「额度已用完」在 05 §7.2 里是**另一件事**的显示（悬停卡片上的
 *   「今日额度已用完」），状态栏告警色会和它重复且更响；
 * - 全禁档没有「80% 告警」可言：额度是 0，没有从 80% 走到 100% 的过程，
 *   `remainingDay === 0` + `reason === 'day-limit'` 已经完整表达了状态，调用方据此
 *   显示「已用完」即可。
 * 换句话说：告警档的语义是「快用完了」，全禁的语义是「已经没了」，后者不用前者的旗标。
 *
 * 消费方现状（2026-11-28 grep `isWarn|warnDay|warnMonth`）：`src/core/prefetch.ts`
 * 走的是自己的 `budgetRemainingRatio()`（第 59、361 行），**不读**这两个字段；
 * 其余 `src/**` 与本测试外没有消费方，状态栏（`src/vscode/**`）尚未接入。
 * 所以这次是把口径在源头定清楚，避免接入方各自猜。
 */
function isWarn(mode: LimitMode, limit: number, usedAfterThisCall: number): boolean {
  if (mode !== 'limited') return false;
  return usedAfterThisCall >= Math.ceil(limit * WARN_AT_RATIO);
}

/** 运行时数值清洗：非有限值 → 0，负数 → 0，小数 → 向下取整。绝不抛错（任务规格第 7 条）。 */
function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/** 可选计数的清洗：只有有限且非负的数才保留，其余视为「没有」。 */
function toOptionalCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

/** 深拷贝一条对账记录，避免把内部数组元素的引用交给调用方。 */
function copyReconcile(entry: GatewayReconcile): GatewayReconcile {
  return {
    day: entry.day,
    gatewayTotalUsage: entry.gatewayTotalUsage,
    gatewayDailyDelta: entry.gatewayDailyDelta,
    localDayCalls: entry.localDayCalls,
    deltaRatio: entry.deltaRatio,
    at: entry.at,
  };
}

/**
 * 清洗从 JSON 读到的一条对账记录。返回 `null` 表示这条坏得没法用，直接丢弃。
 *
 * 为什么不抛错：账本是「花了多少钱」的唯一本地凭据，一条字段类型不对的历史记录
 * 不应该让整个扩展启动失败。坏条目丢掉，其余照常累计（与任务规格第 7 条同一取向）。
 */
function sanitizeReconcile(value: unknown): GatewayReconcile | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw['day'] !== 'string' || !DAY_RE.test(raw['day'])) return null;
  return {
    day: raw['day'],
    gatewayTotalUsage: toCount(raw['gatewayTotalUsage']),
    gatewayDailyDelta: toCount(raw['gatewayDailyDelta']),
    localDayCalls: toCount(raw['localDayCalls']),
    deltaRatio:
      typeof raw['deltaRatio'] === 'number' && Number.isFinite(raw['deltaRatio'])
        ? Math.max(0, raw['deltaRatio'])
        : 0,
    at: typeof raw['at'] === 'string' ? raw['at'] : '',
  };
}

/**
 * 本地日期口径的统一实现。
 *
 * 「按本地日期滚动」（`05` §7.2 第 1460 行）不能直接用 `Date` 的本地 getter，因为
 * 本模块允许注入 `tzOffsetMinutes`（测试要能固定时区）。做法是把时间戳平移到
 * 「本地墙上时间」再看 UTC 字段：`shifted = t + tzOffset * 60000`。
 *
 * 符号约定：**东正西负**，即 `UTC+8` → `480`（与 ISO 8601 的 `+08:00` 一致）。
 * 默认值由调用方在构造时用 `-now.getTimezoneOffset()` 求出（JS 的 `getTimezoneOffset`
 * 是「本地 → UTC」的分钟数，UTC+8 时返回 -480，所以取负）。
 *
 * 固定偏移意味着**不处理夏令时**：中国无夏令时，本工具的目标环境就是这里；若将来
 * 要在有 DST 的时区使用，跨切换点那一天会差一小时，需要改成真正的时区库。
 */
function localStamp(t: number, tzOffsetMinutes: number): { day: string; month: string } {
  const shifted = new Date(t + tzOffsetMinutes * MS_PER_MINUTE);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return { day: `${y}-${m}-${d}`, month: `${y}-${m}` };
}

/**
 * 成本护栏与账本。
 *
 * 生命周期：调用方从 JSON 读出一本 `LedgerV1` → `new Budget(...)` → 每次调用前
 * `check`，调用真正发出后 `record`，需要显示时 `snapshot`，对账后 `applyReconcile`，
 * 再把 `snapshot()` 的副本写回文件。**本类不持有任何 IO 句柄。**
 */
export class Budget {
  private readonly dailyCallLimit: number;
  private readonly monthlyCallLimit: number;
  private readonly tzOffsetMinutes: number;
  private readonly now: () => Date;
  /** 内部可变账本。对外一律只给副本（见 `snapshot`）。 */
  private readonly ledger: LedgerV1;

  constructor(ledger: LedgerV1, opts: BudgetOptions) {
    // version 不是 1 时**抛错**而不是「尽力解释」：字段含义跨版本可能变，猜着读会写坏账。
    // 跨版本迁移是调用方的责任（读文件时先迁移再构造）。这是 schema 错误，不是
    // 任务规格第 7 条说的「数值越界」——后者一律不抛错（见 toCount / limitMode）。
    if (ledger.version !== 1) {
      throw new Error(`账本版本不是 1（实际 ${String(ledger.version)}）；跨版本迁移由调用方负责`);
    }

    this.dailyCallLimit = opts.dailyCallLimit;
    this.monthlyCallLimit = opts.monthlyCallLimit;
    this.now = opts.now ?? (() => new Date());

    const nowMs = this.now().getTime();
    this.tzOffsetMinutes =
      typeof opts.tzOffsetMinutes === 'number' && Number.isFinite(opts.tzOffsetMinutes)
        ? opts.tzOffsetMinutes
        : // JS 的 getTimezoneOffset 是「本地 → UTC」，UTC+8 得 -480，取负才是东正西负。
          -new Date(nowMs).getTimezoneOffset();

    const stamp = localStamp(nowMs, this.tzOffsetMinutes);

    // 清洗而不是照单全收：调用方读的是磁盘上的 JSON，任何字段都可能是人手改过的。
    // day / month 缺失或格式非法 → 按当前本地日期补齐；计数器**保留**（清洗成 0 或非负
    // 整数），宁可多算不可少算——这是成本护栏，不是统计报表。
    const sanitized: LedgerV1 = {
      version: 1,
      day: typeof ledger.day === 'string' && DAY_RE.test(ledger.day) ? ledger.day : stamp.day,
      month:
        typeof ledger.month === 'string' && MONTH_RE.test(ledger.month) ? ledger.month : stamp.month,
      dayCalls: toCount(ledger.dayCalls),
      monthCalls: toCount(ledger.monthCalls),
      totalCalls: toCount(ledger.totalCalls),
      warnedDay: typeof ledger.warnedDay === 'string' ? ledger.warnedDay : undefined,
      warnedMonth: typeof ledger.warnedMonth === 'string' ? ledger.warnedMonth : undefined,
      gatewayDaily: Array.isArray(ledger.gatewayDaily)
        ? ledger.gatewayDaily
            .map(sanitizeReconcile)
            .filter((entry): entry is GatewayReconcile => entry !== null)
            .slice(-MAX_GATEWAY_DAILY)
        : [],
      lastGatewayTotalUsage: toOptionalCount(ledger.lastGatewayTotalUsage),
    };

    // 构造后立刻滚一次：昨天的账本今天打开时，`snapshot()` 一进来就应该是对的。
    this.ledger = sanitized;
    this.roll();
  }

  /**
   * 记账前问：这次调用允许吗？kind 影响 task-limit 与 cache-only 判定。
   *
   * **语义**：`check` 评估的是「这次调用**计入之后**」的状态。
   * - `dailyCallLimit = 1500`：已记 1499 次时 `check` 通过（第 1500 次），已记 1500 次时
   *   拒绝（第 1501 次）；
   * - `warnDay` 在「计入后达到 1200」时拉响，也就是第 1200 次调用**发出之前**的
   *   `check` 就会看到 `warnDay === true`。
   * 这样 `remainingDay` 表达的是「这次发完还剩多少」，与告警档同一口径，调用方不必自己 ±1。
   *
   * **副作用**：`shouldNotify === true` 时会把 `warnedDay` / `warnedMonth` 写成本轮日期/月份
   * （「同一天只弹一次」的消费动作，`05` §7.2 第 1459 行）。之所以在 `check` 里消费而不是
   * 单独开 `markNotified()`：接口里没有这个方法，而返回 true 的调用方必然会去弹通知。
   * 万一调用方没弹，最坏结果是当天少一次通知，不会重复骚扰——取舍偏向文档的「防止骚扰」。
   */
  check(kind: BudgetKind, opts?: { taskRequestedCalls?: number }): BudgetDecision {
    this.roll();

    const now = this.now();
    const nowMs = now.getTime();
    const { day, month } = localStamp(nowMs, this.tzOffsetMinutes);

    // 本次调用计入后的计数（见方法注释的语义说明）。
    const usedDay = this.ledger.dayCalls + 1;
    const usedMonth = this.ledger.monthCalls + 1;

    const dayMode = limitMode(this.dailyCallLimit);
    const monthMode = limitMode(this.monthlyCallLimit);

    const remainingDay = remainingOf(dayMode, this.dailyCallLimit, usedDay);
    const remainingMonth = remainingOf(monthMode, this.monthlyCallLimit, usedMonth);
    const warnDay = isWarn(dayMode, this.dailyCallLimit, usedDay);
    const warnMonth = isWarn(monthMode, this.monthlyCallLimit, usedMonth);

    // 拒绝原因的优先级：日 → 月 → 单任务。
    // 日超限的信息量最大（悬停要显示「今日额度已用完」，05 §7.2 表格第 1 行），所以排最前。
    const dayExceeded = dayMode === 'blocked' || (dayMode === 'limited' && usedDay > this.dailyCallLimit);
    // 月超限「同上，且禁止预热」（05 §7.2 表格第 2 行）：「同上」已经覆盖预热，
    // 所以这里对所有 kind 一律拒绝，预热自然也在其中。
    const monthExceeded =
      monthMode === 'blocked' || (monthMode === 'limited' && usedMonth > this.monthlyCallLimit);

    // 超限时的行为（05 §7.2 表格第 1、2 行）：**只允许缓存命中**。本模块给不出缓存内容，
    // 只能回答「不许发请求」；未命中时悬停显示「今日额度已用完」，那是 UI 的事。
    // `cache-only` 这个 reason 值**不使用**：它和 `day-limit` / `month-limit` 表达的是同一件事，
    // 调用方按 reason 分支时多一个同义值只会让人写错。预取「剩余 < 20% 就返回、把额度留给
    // 交互请求」（03 §5.4 第 1676 行）也不是新的拒绝原因——预取看到 `warnDay` 自己让路即可，
    // 那不是「额度用完」，不该拒绝交互请求。接口里保留这个值只为与规格签名一致。
    const requested = opts?.taskRequestedCalls;
    let reason: BudgetDecision['reason'];
    if (dayExceeded) {
      reason = 'day-limit';
    } else if (monthExceeded) {
      reason = 'month-limit';
    } else if (kind === 'warmup' && typeof requested === 'number' && requested > MAX_BATCH_TASK_CALLS) {
      // 单次**批量**预热任务的硬上限（05 §7.3 第 4 条 第 1493 行、§7.2 表格第 3 行）：
      // 超过 500 次直接拒绝，让调用方提示拆分。
      //
      // **这条只约束批量预热，不约束 hot-100 首启预热**：hot-100 按定义是 9,932 次请求
      // （4,966 符号 × L0+L1，02 §6.5「top-100 churn 文件」行），拆成 20 个 500 次的任务
      // 只会让用户点 20 次确认框。hot-100 的等价保护是「首启一次确认 + 显示 3.0 小时 +
      // 可跳过」（05 §7.3 第 4 条与第 1483–1487 行的三类预热表格），而不是拆批。
      // 落到 API 上：**调用方对 hot-100 不得传 `taskRequestedCalls`**（不传就不做这道判定），
      // 它的确认与跳过由 M4 的 UI 负责。传了 `taskRequestedCalls` 就是批量任务。
      //
      // 400 次的「预开始前提示」告警点（§7.2 表格第 3 行）同属确认框，归 UI；
      // 本模块只判 500 这条硬上限，阈值通过 MAX_BATCH_TASK_CALLS 导出给确认框共用。
      reason = 'task-limit';
    }

    // 一次性告警：日和月各有一个「已告警」标记，但对外只有一个 shouldNotify
    // （接口如此定），因为 05 §7.2 第 1459 行的要求是整体的「同一天只弹一次」。
    let shouldNotify = false;
    if (warnDay && this.ledger.warnedDay !== day) {
      this.ledger.warnedDay = day;
      shouldNotify = true;
    }
    if (warnMonth && this.ledger.warnedMonth !== month) {
      this.ledger.warnedMonth = month;
      shouldNotify = true;
    }

    return {
      allowed: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
      remainingDay,
      remainingMonth,
      resetInMs: this.resetInMs(nowMs),
      warnDay,
      warnMonth,
      shouldNotify,
    };
  }

  /**
   * 记账：调用真的发出去了才记（不是 check 通过就记）。返回滚动后的账本（副本）。
   *
   * 为什么不在 `record` 里再判一次限额：走到这里的调用已经发出去了，拒记只会让本地账
   * 与网关真实用量脱节，对账时反而更不准。`record` 只负责「记账」这一件事。
   *
   * 三类调用都计入三层计数：05 §7.2 的账本是**调用次数**账本，月参考量级（第 1498 行）
   * 本身就把评估（约 2,900 次/月）算进去了。`kind` 目前不改变记账口径，留着它是为了
   * 日志里的 `source` 字段与未来按来源拆分（`05` §9 R1「排查哪个 source 在刷」），
   * 也避免将来加口径时改签名。
   */
  record(kind: BudgetKind): LedgerV1 {
    this.roll();
    // `kind` 暂不参与计数（见方法注释）。
    this.ledger.dayCalls += 1;
    this.ledger.monthCalls += 1;
    this.ledger.totalCalls += 1;
    return this.copy();
  }

  /**
   * 读当前账本快照（不可变副本）。
   *
   * 会先滚动，因此「23:59 记完最后一次、00:01 打开状态栏」看到的是新一天的 0，
   * 而不是昨天的残留。返回的对象与其中的数组、数组元素都 `Object.freeze`，
   * 调用方改它不会影响内部状态，也改不动（严格模式下赋值抛 TypeError）。
   */
  snapshot(): Readonly<LedgerV1> {
    this.roll();
    const copy = this.copy();
    for (const entry of copy.gatewayDaily) Object.freeze(entry);
    Object.freeze(copy.gatewayDaily);
    return Object.freeze(copy);
  }

  /**
   * 应用新一轮对账结果（由 `reconcileDay` 产出），写回 `gatewayDaily` / `lastGatewayTotalUsage`。
   *
   * 规则：
   * - 同一天重复对账 → **替换**该天条目，不追加（避免同一 `day` 出现两条互相矛盾的记录）；
   * - 超长时丢最旧的（`MAX_GATEWAY_DAILY`，理由见常量注释）；
   * - 入参也做清洗：它通常来自一次网络响应，不能假设字段一定合法。
   *
   * 「偏差 > 30% 记 warn」不在这里做：本模块不 import 日志（`log.ts`），
   * 由调用方拿返回的账本或自己的 `GatewayReconcile` 判断 `deltaRatio > RECONCILE_WARN_RATIO`。
   */
  applyReconcile(r: GatewayReconcile): LedgerV1 {
    this.roll();
    const entry: GatewayReconcile = {
      day: typeof r.day === 'string' && DAY_RE.test(r.day) ? r.day : this.localStampNow().day,
      gatewayTotalUsage: toCount(r.gatewayTotalUsage),
      gatewayDailyDelta: toCount(r.gatewayDailyDelta),
      localDayCalls: toCount(r.localDayCalls),
      deltaRatio:
        typeof r.deltaRatio === 'number' && Number.isFinite(r.deltaRatio)
          ? Math.max(0, r.deltaRatio)
          : 0,
      at: typeof r.at === 'string' ? r.at : this.now().toISOString(),
    };

    const existing = this.ledger.gatewayDaily.findIndex((item) => item.day === entry.day);
    if (existing >= 0) {
      this.ledger.gatewayDaily[existing] = entry;
    } else {
      this.ledger.gatewayDaily.push(entry);
    }
    while (this.ledger.gatewayDaily.length > MAX_GATEWAY_DAILY) {
      this.ledger.gatewayDaily.shift();
    }

    this.ledger.lastGatewayTotalUsage = entry.gatewayTotalUsage;
    return this.copy();
  }

  /**
   * 滚动：日期字符串不等就清日计数，月份字符串不等就清月计数。
   *
   * - 日期边界用 `YYYY-MM-DD` **字符串比较**（任务规格第 2 条）：本地日期的字符串顺序就是
   *   时间顺序，不需要算毫秒差，也就不会在跨月、跨年、时钟回拨时算错。
   * - 跨天**不清零月计数**（`05` §7.2 第 1460 行「跨天不清零月计数」）。
   * - `totalCalls` 永远不清（诊断用）。
   * - `warnedDay` / `warnedMonth` 跟着各自的周期清零：新一轮允许再弹一次。
   * - 时钟**倒拨**时字符串同样不等，会按「进入新的一天」处理。文档只写了「按本地日期滚动」，
   *   没写回拨；这里选择清零（少算一次日计数）而不是保留（把计数器卡在旧日期上再也滚不动）。
   *   跨天清零只会少拦几次调用，而卡死会让护栏永久失效，后者更糟。
   */
  private roll(): void {
    const stamp = this.localStampNow();
    if (stamp.day !== this.ledger.day) {
      this.ledger.day = stamp.day;
      this.ledger.dayCalls = 0;
      this.ledger.warnedDay = undefined;
    }
    if (stamp.month !== this.ledger.month) {
      this.ledger.month = stamp.month;
      this.ledger.monthCalls = 0;
      this.ledger.warnedMonth = undefined;
    }
  }

  /** 当前本地日期/月份（按注入的时钟与偏移）。 */
  private localStampNow(): { day: string; month: string } {
    return localStamp(this.now().getTime(), this.tzOffsetMinutes);
  }

  /**
   * 距本地次日 00:00 的毫秒数，**恒 >= 0**（任务规格第 5 条）。
   *
   * 算法：把时间戳平移到本地墙上时间，取整到当天 00:00 再加一天，减回当前值。
   * 因为 `Math.floor` 之后的结果不会超过 `t`，差值在数学上就不为负；`Math.max(0, …)`
   * 只是防御性写法（浮点与极端时间戳）。
   *
   * **只管日额度**：接口里只有一个 `resetInMs`，月额度的重置由 `month` 字段的滚动体现
   * （跨月时 `month` 变、`monthCalls` 归零），不另给一个月的重置倒计时——任务规格明确
   * 不允许自己加接口里没有的字段。跨月那天返回的仍是「到次日 0 点」，这正好也是
   * 月计数开始新一笔的时刻，值相同。
   */
  private resetInMs(nowMs: number): number {
    const shifted = nowMs + this.tzOffsetMinutes * MS_PER_MINUTE;
    const nextLocalMidnight = Math.floor(shifted / MS_PER_DAY) * MS_PER_DAY + MS_PER_DAY;
    return Math.max(0, nextLocalMidnight - shifted);
  }

  /** 内部账本的深拷贝（可写），供 `record` / `applyReconcile` 返回给调用方。 */
  private copy(): LedgerV1 {
    return {
      version: 1,
      day: this.ledger.day,
      month: this.ledger.month,
      dayCalls: this.ledger.dayCalls,
      monthCalls: this.ledger.monthCalls,
      totalCalls: this.ledger.totalCalls,
      warnedDay: this.ledger.warnedDay,
      warnedMonth: this.ledger.warnedMonth,
      gatewayDaily: this.ledger.gatewayDaily.map(copyReconcile),
      lastGatewayTotalUsage: this.ledger.lastGatewayTotalUsage,
    };
  }
}

/**
 * 用网关返回的账号级 `total_usage` 求当日增量，并算偏差比。**不发起请求。**
 *
 * 调用方（扩展宿主）每天第一次启动时取 `/v1/dashboard/billing/usage` 的 `total_usage`
 * （`05` §7.2 第 1461 行），把「上次记下的值」与本轮值一起交进来；本函数只做算术。
 *
 * 三种情形：
 * 1. `prevTotalUsage === undefined`（首次）→ `gatewayDailyDelta = 0`、`deltaRatio = 0`。
 *    **首次没有基准，本轮对账没有意义，不能当作「今日用量为 0」**：`0` 只是「算不出增量」
 *    的占位值，调用方拿到这一轮只应该把 `lastGatewayTotalUsage` 存下来，**不要**据此判断
 *    「本地计数偏大」或「今天没花钱」。
 * 2. 正常：`delta = new - prev`。
 * 3. `newTotalUsage < prevTotalUsage` → 判为异常：`delta = newTotalUsage`
 *    （当作「本周期从 0 起重新累计」）。最可能的成因是**换了 token**——`total_usage` 是
 *    账号级累计值，换用另一把 key/另一个账号后计数从头开始，差值会变成负数；也可能是
 *    网关侧重置了统计周期。调用方应当把这一轮标出来（本函数只给数，不给判断）。
 *
 * 偏差比 `deltaRatio = |delta - local| / max(local, 1)`。`> 0.3` 时由调用方记 warn：
 * `05` §7.2 第 1461 行原文「如果本地计数与网关 delta 偏差 > 30%，记 `warn`（说明有别的
 * 调用方在用同一个 token，或者计数有 bug）」。本函数**只算，不记日志**。
 *
 * 同样见 `05` §7.2 第 1462 行原文：「这个接口返回的是**整个账号**的用量，如果 token 被
 * 别的工具共用，对账会失真。设计上当作『参考』而不是『真相』」。所以 `gatewayDaily`
 * 是诊断线索，不是扣费依据；不要据此改 `dayCalls`（那样会把「别的工具花的钱」算到本扩展头上，
 * 反过来掩盖本地计数 bug）。
 *
 * @param prevTotalUsage 上一次对账记下的 `total_usage`；首次为 `undefined`
 * @param newTotalUsage 本轮拉到的 `total_usage`
 * @param localDayCalls 本地账本里**那一天**的调用数（取 `snapshot().dayCalls`）
 * @param day 对账归属的本地日期 `YYYY-MM-DD`（调用方按本地日期给）
 * @param now 本次对账的时间，写进 `at`（ISO 8601）
 */
export function reconcileDay(
  prevTotalUsage: number | undefined,
  newTotalUsage: number,
  localDayCalls: number,
  day: string,
  now: Date,
): GatewayReconcile {
  // 入参来自网络或人手改过的账本，一律按「非负整数」清洗；不抛错（同任务规格第 7 条）。
  const previous = toOptionalCount(prevTotalUsage);
  const current = toCount(newTotalUsage);
  const local = toCount(localDayCalls);

  let delta: number;
  let deltaRatio: number;
  if (previous === undefined) {
    // 首次：没有基准就没有增量，也就没有偏差可言。这里**必须把比值也定成 0**——
    // 若照公式算，`|0 - local| / max(local, 1)` 会得到一个 ≈ 1.0 的假偏差，
    // 调用方会立刻记一条「本地多记了 100%」的 warn，而实际上什么都没比。
    delta = 0;
    deltaRatio = 0;
  } else {
    if (current < previous) {
      // 回退：当作本周期从 0 起重新累计（见函数注释第 3 条，可能是换了 token）。
      delta = current;
    } else {
      delta = current - previous;
    }
    // max(local, 1)：本地为 0 而网关有增量时，分母取 1 而不是 0（既不除零，又能让
    // 「本地 0 / 网关 5」得到 5.0 这种一看就离谱的比值，正好触发告警）。
    deltaRatio = Math.abs(delta - local) / Math.max(local, 1);
  }

  return {
    day,
    gatewayTotalUsage: current,
    gatewayDailyDelta: delta,
    localDayCalls: local,
    deltaRatio,
    at: now.toISOString(),
  };
}
