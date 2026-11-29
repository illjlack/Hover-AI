/**
 * 光标预取的**决策逻辑**（`docs/design/03-extension-arch.md` §5.1–§5.6）。
 *
 * 这个模块只回答三个问题：「该不该预取」「现在发不发」「取消谁」。
 * 它**不做任何 VS Code 接线、不发 HTTP、不认识 `TextDocument`**：所有副作用都由
 * `PrefetchDeps` 注入。这样 §5.4 / §5.6 的每一条规则都能用假依赖在纯 Node 下单测，
 * 而 `src/vscode/**` 里的接线只剩「把事件翻译成 `PrefetchRequest` 再调进来」。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`（连 `import type` 都不行，
 * `test/unit/architecture.test.ts` 会扫）。定时器与时钟都从 `PrefetchDeps` 取，
 * 缺省才用全局 `setTimeout` / `Date.now`——测试注入假实现即可完全脱离真实时间。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三件**故意没做**的事（写在这里，避免后来者误以为漏了）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **交互抢占预取槽位**（03 §5.4「交互请求可以抢占预取的槽位」）。
 *    它需要与交互侧的全局在途计数联动：交互进来时若 4 个槽位都被预取占着，
 *    取消最旧的一个。交互侧计数归 `hover-state.ts` 的 `MAX_INFLIGHT_REQUESTS`
 *    （U2 的 2 并发），两侧合流归 **M4 的接线工作**（`src/vscode/**` +
 *    `core/explain.ts` 的 `inflight` 表）。本模块拿不到「交互侧是否真的在等槽位」
 *    这一事实，硬做只能靠「预取数 ≥ N 就自己取消」的猜测，会误杀用户正要看的那一个。
 *    因此 `PrefetchOptions.maxInteractiveInflight` 目前**只在
 *    `interactiveInflightAtLimit` 这个只读 getter 里被使用**，不触发任何取消：
 *    它存在的意义是把参数位置先留好，等 M4 接线时由 `src/vscode/**` 真正传入。
 * 2. **L1 预取**。03 §5.3 是硬规则：预取只发 L0。`PrefetchRequest` 里根本
 *    没有层字段，从类型上就发不出 L1。
 * 3. **入队预热**（03 §5.2 的「打开文件只入队、不立即发」、保存文件对该文件可见符号
 *    预取）。那些属于 02 §6.1 的 W0–W4 确定性工作集预热，归 M4 的 warmup 模块；
 *    本模块只做「光标停留处那一个符号」的即时预取（03 §5.2 第 1651 行附近）。
 *
 * 关于限速（05 §7.1）：全局发号间隔 1.1s 是**令牌桶**的职责（归 `budget` / warmup），
 * 不是本模块。预取「发不发」在这里判定，「什么时候真正放行」由注入的 `fire`
 * 背后的令牌桶决定——本模块只负责发出并持有 signal。
 */

import type { InflightMap } from './inflight.ts';

/** 预取一次要发的东西。**只有 L0**（03 §5.3）：这里没有层字段，从类型上禁止 L1。 */
export interface PrefetchRequest {
  /** 合流/缓存键，须与缓存 key 口径一致（由调用方给，本模块不解析） */
  key: string;
  /** 符号身份，用于「光标移到另一个符号就 abort 上一个」 */
  symbolId: string;
  /** 文件标识，用于「文件被编辑就 abort 该文件全部预取」 */
  fileId: string;
  /** 文档版本，**只做快筛，不进任何 key**（03 §5.4 / C-8） */
  documentVersion: number;
}

/**
 * 注入的副作用。全部是函数，没有一个字段是 VS Code 对象。
 *
 * 每一项都标注了 03 的出处，改签名前先回文档核对。
 */
export interface PrefetchDeps {
  /** 该 key 是否已在缓存里（命中就不发，03 §5.4 第 7 行） */
  isCached: (key: string) => boolean;
  /** 预算剩余比例 0–1；< 0.2 时不预取（03 §5.4 第 5 行） */
  budgetRemainingRatio: () => number;
  /** 网关当前是否处于离线/退避状态（03 §5.4 第 6 行） */
  isGatewayUsable: () => boolean;
  /**
   * 实际发请求；返回 promise。
   * 由调用方用 `InflightMap` 合流（03 §5.5），所以同一个 key 不会在网关侧发两次。
   */
  fire: (req: PrefetchRequest, signal: AbortSignal) => Promise<void>;
  /** 是否允许功能（`hoverAi.enabled === false` 时彻底安静，03 §5.6） */
  isEnabled: () => boolean;
  /** 上次编辑时间戳（ms），用于「打字后 2s 内不预取」（03 §5.6 最后一条） */
  lastEditTs: () => number;
  /** 当前时间（可注入，测试用），默认 `Date.now` */
  now?: () => number;
  /** 定时器（可注入，测试用），默认 `setTimeout` */
  setTimer?: (fn: () => void, ms: number) => unknown;
  /** 清定时器（可注入，测试用），默认 `clearTimeout` */
  clearTimer?: (h: unknown) => void;
  /**
   * 预取失败的**唯一**上报通道（03 §5.4「静默失败」）。
   *
   * 为什么必须留这个口子：`fire` 的 reject 必须被吞掉（用户不该知道预取失败过），
   * 但「吞掉且不报告」等于把故障埋进黑洞，写 debug 日志时无从下手。
   * 默认不传 = 什么都不报；接线时传一个 `logger.debug` 即可。
   */
  onError?: (reason: SkipReason | 'fire-failed', err: unknown) => void;
  /**
   * 合流表（03 §5.5）。用途有二：
   * - 同 key 已在途时不再发新请求（预取与预取之间也不重复）；
   * - 取消时把条目从表里一并摘掉，让「落定 → 删除」不依赖 fire 是否响应 signal。
   *
   * 不传时退化为「只靠自建记录判断」，只供单测用，生产接线必须传。
   */
  inflight?: InflightMap<void>;
}

/** 预取被跳过的原因。每个值对应 03 §5.2–§5.6 的一条规则。 */
export type SkipReason =
  | 'disabled' // 03 §5.6 第 5 条：hoverAi.enabled === false
  | 'prefetch-off' // 03 §5.3 末段：prefetchDelayMs === 0 即关闭预取
  | 'already-cached' // 03 §5.4 第 7 行：LRU 已有 L0
  | 'budget-low' // 03 §5.4 第 5 行：预算剩余 < 20%
  | 'gateway-unusable' // 03 §5.4 第 6 行：网关离线/退避
  | 'typing' // 03 §5.6 第 6 条：编辑后 2s 内
  | 'same-position' // 03 §5.4 第 3 行：sig === lastPrefetchedSig（同一位移）
  | 'multi-line-selection'; // 03 §5.4 第 1 行：鼠标跨行选区

export interface PrefetchOptions {
  /**
   * `hoverAi.prefetchDelayMs`；**0 表示关闭预取**（03 §5.1 / §5.3）。
   * 这是唯一的开关，不另加配置项（03 §5.3 第 1663 行）。
   */
  delayMs: number;
  /**
   * 交互并发上限（03 §5.4 的 U2：全局并发 2，≥2 时交互侧不发）。
   *
   * **当前不参与任何取消判定**：交互抢占预取槽位归 M4 接线，见文件头第 1 条。
   * 保留它是为了让接线方有地方传值，而不是在本模块里假装实现了。
   */
  maxInteractiveInflight?: number;
}

/** 默认的「打字后 2s 内不预取」窗口（03 §5.6 最后一条）。 */
const TYPING_QUIET_MS = 2000;

/** 默认的预算下限（03 §5.4：剩余 < 20% 不发）。 */
const BUDGET_FLOOR_RATIO = 0.2;

/** 交互并发默认上限（03 §5.4 的 U2：全局 2 并发）。 */
const DEFAULT_MAX_INTERACTIVE_INFLIGHT = 2;

/** 空跳过统计的初值。用函数返回新对象，避免调用方拿到共享引用后互相污染。 */
function emptySkipStats(): Record<SkipReason, number> {
  return {
    disabled: 0,
    'prefetch-off': 0,
    'already-cached': 0,
    'budget-low': 0,
    'gateway-unusable': 0,
    typing: 0,
    'same-position': 0,
    'multi-line-selection': 0,
  };
}

/** 一条在途预取的记录。`req` 与 `controller` 都保存，取消时按 symbol/file 反查。 */
interface InflightPrefetch {
  req: PrefetchRequest;
  controller: AbortController;
}

export class Prefetcher {
  readonly #deps: PrefetchDeps;
  readonly #opts: PrefetchOptions;

  /**
   * 防抖定时器句柄；同一时刻最多一个
   * （03 §5.4 第 4 行：`clearTimeout(timer); timer = setTimeout(doPrefetch, delayMs)`）。
   */
  #timer: unknown = null;

  /**
   * 与 `#timer` 配对：定时器到点要发的那一条请求。
   * 没有它 `onCursorLeft` / `onFileEdited` 就不知道「待发的那个属于谁」，
   * 也就没法按符号/文件清定时器（硬要求 10：不得泄漏定时器）。
   */
  #pendingReq: PrefetchRequest | null = null;

  /**
   * 上一次**已发出**预取的位移签名（03 §5.4 第 3 行）。
   * 只在 `#fire` 真正发生时更新——若在「调度」时就更新，用户在 delay 内离开再回来
   * 会被误判成「同一位移」而永远不发（定时器已被清掉，签名却还拦着）。
   */
  #lastPrefetchedSig: string | null = null;

  /** 当前在途的预取，key → 记录。数量即 `inflightCount`。 */
  readonly #inflight = new Map<string, InflightPrefetch>();

  /**
   * 最近一次被真实悬停消费的符号（03 §5.4 表格第 2 行「用户真的悬停 → 不 abort」）。
   *
   * 为什么只记**一个**而不是集合：能保护的对象只有「用户此刻正在看的那一个」；
   * 集合会无限增长且需要在多处清理。当光标离开的是这个符号时，`onCursorLeft`
   * 不动它——它正被 `provideHover` 的 `await` 消费，abort 会让悬停报错。
   */
  #lastRealHoverSymbol: string | null = null;

  /** 暂停中（窗口失焦后）。`onResume()` 之前不再发出（03 §5.2 最后一行）。 */
  #suspended = false;

  #firedCount = 0;
  readonly #skipStats: Record<SkipReason, number> = emptySkipStats();

  constructor(deps: PrefetchDeps, opts: PrefetchOptions) {
    this.#deps = deps;
    this.#opts = opts;
  }

  // ---------------------------------------------------------------- 事件入口

  /**
   * 光标移动到某处（03 §5.4 的 `onDidChangeTextEditorSelection` 分支）。
   *
   * 判定顺序**严格按 03 §5.4 的伪代码**，逐条标注在下方。顺序有语义：
   * 「跨行选区」必须在「同一位移」之前——拖选时 `documentVersion` 不变，
   * 若不先拦，跨行选区可能顶掉上一格的真预取。
   */
  onCursorMoved(req: PrefetchRequest, kind: { isMouse: boolean; isMultiLineSelection: boolean }): void {
    // 03 §5.4 第 1 行：鼠标跨行选区直接返回（用户在拖选，不是要看某个符号）。
    if (kind.isMouse && kind.isMultiLineSelection) {
      this.#skip('multi-line-selection');
      return;
    }

    // 03 §5.4 第 3 行：同一位移不重复（sig 与上次**已发出**的相同）。
    if (this.#signature(req) === this.#lastPrefetchedSig) {
      this.#skip('same-position');
      return;
    }

    // 03 §5.6 第 5 条：关掉功能就彻底安静。放在调度前，停机态下不建任何定时器。
    if (!this.#deps.isEnabled()) {
      this.#skip('disabled');
      return;
    }

    // 03 §5.3 末段：prefetchDelayMs === 0 即关闭预取，唯一的开关。
    if (this.#opts.delayMs <= 0) {
      this.#skip('prefetch-off');
      return;
    }

    // 03 §5.2 最后一行（窗口失焦：停止一切预取）。暂停期间**不建定时器**，
    // 否则 suspend 之后还会冒出一个待触发的 timer。
    if (this.#suspended) return;

    // 03 §5.4 第 4 行：clearTimeout(timer); timer = setTimeout(doPrefetch, delayMs)。
    // 防抖语义：光标每次移动都重置窗口，只有停下来满 delayMs 才真正发。
    this.#clearDebounce();
    this.#pendingReq = req;
    const setTimer = this.#deps.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
    this.#timer = setTimer(() => {
      // 先清掉与本次触发配对的字段，再执行判定；这样 `#doPrefetch` 里看到的
      // 「无待发请求」是自洽的，也不会在同步 fire 期间被清定时器逻辑误伤。
      this.#timer = null;
      this.#pendingReq = null;
      this.#doPrefetch(req);
    }, this.#opts.delayMs);
  }

  /**
   * 用户真的悬停了（`provideHover` 被调用）。03 §5.4 表格第 2 行：
   * **不 abort**，改用同一个 promise（§5.5）。
   *
   * 本方法只做两件事：
   * 1. 清掉防抖定时器——用户已经在看这个符号，没必要等 delay 再预取；
   * 2. 把它记为「已被真实消费」，让随后的 `onCursorLeft` 不 abort 它。
   *
   * 合流由调用方负责：它在 `InflightMap.peek(key)` 里 await 已有的 promise（§5.5）。
   * 本模块**不**在这里 `fire`：没在途时凭空多发一次请求，正是 §5.5 要避免的双花。
   */
  onRealHover(req: PrefetchRequest): void {
    // 只清「这个符号」的待发定时器。若待发的是另一个符号（用户刚移过来、
    // 上一个符号的防抖窗口还没到），那条预取仍然合法，不能因为一次无关的悬停
    // 把它清掉——那等于把一次已经付了调度成本的预取白白丢掉。
    if (this.#pendingReq?.symbolId === req.symbolId) {
      this.#clearDebounce();
    }
    this.#lastRealHoverSymbol = req.symbolId;
  }

  /**
   * 光标移到另一个符号：abort 上一个预取（03 §5.4 表格第 1 行）。
   *
   * 两种「上一个」都要处理：
   * - 已发出的：按 `symbolId` 取消（被真实悬停消费的那个除外，表格第 2 行）；
   * - 还在防抖窗口里的：把定时器清掉，否则它会在光标已经走了以后才发。
   */
  onCursorLeft(symbolId: string): void {
    if (this.#pendingReq?.symbolId === symbolId && this.#lastRealHoverSymbol !== symbolId) {
      this.#clearDebounce();
    }
    // 「被真实悬停消费」的豁免有效期 = 那条预取还在途的期间：它正被
    // `provideHover` 的 await 消费，abort 会让悬停报错。条目一旦落定/被删，
    // 由 `#settle` / `#cancelWhere` 把这个标记清掉（见 `#pruneConsumed`），
    // 因此它不会让某个符号永久免疫 abort。
    if (this.#lastRealHoverSymbol === symbolId) return;
    this.#cancelWhere((p) => p.req.symbolId === symbolId);
  }

  /**
   * 文件被编辑：abort 该文件全部预取（03 §5.4 表格第 3 行，代码变了内容会变）。
   *
   * 与 `onCursorLeft` 不同，这里**不豁免**被真实悬停消费的那一个：内容已经变了，
   * 正在返回的那份结果也不再对应用户眼前的代码。
   * 待发定时器同理：属于该文件的直接清掉。
   */
  onFileEdited(fileId: string): void {
    if (this.#pendingReq?.fileId === fileId) {
      this.#clearDebounce();
    }
    this.#cancelWhere((p) => p.req.fileId === fileId);
  }

  /**
   * 窗口失焦 / deactivate：abort 全部（03 §5.4 表格后两行）。
   *
   * 置 `#suspended` 之后，新的 `onCursorMoved` 不再建立定时器（硬要求 9），
   * 直到 `onResume()`。因此本方法之后「fire 从未被调用」是可断言的事实。
   */
  onSuspend(): void {
    this.#suspended = true;
    this.#clearDebounce();
    // 取消一切时，真实悬停的豁免也一并作废：窗口都不在前台了，
    // 没有哪个 await 还应当被保护。否则 `#pruneConsumed` 会因条目被 cancel 前的
    // 身份比对面留下一个陈旧的符号标记。
    this.#lastRealHoverSymbol = null;
    this.#cancelWhere(() => true);
  }

  /** 恢复预取（窗口重新获得焦点、或 deactivate 后重新 activate）。 */
  onResume(): void {
    this.#suspended = false;
  }

  // ---------------------------------------------------------------- 诊断

  /** 当前在途预取数。 */
  get inflightCount(): number {
    return this.#inflight.size;
  }

  /** 已发出的预取总次数。 */
  get firedCount(): number {
    return this.#firedCount;
  }

  /**
   * 当前预取数是否已达交互侧并发上限（03 §5.4 的 U2：全局 2 并发）。
   *
   * **只读判断，不触发取消**：交互抢占预取槽位归 M4 接线，见文件头第 1 条。
   * 这里读到的是**预取侧**在途数，作为「槽位是否被占满」的近似；精确的交互在途
   * 计数在 `hover-state.ts` 的调用方手里。名字里不出现「抢占」二字就是为了
   * 不让读者以为这里已经实现了抢占。
   */
  get interactiveInflightAtLimit(): boolean {
    const max = this.#opts.maxInteractiveInflight ?? DEFAULT_MAX_INTERACTIVE_INFLIGHT;
    return this.#inflight.size >= max;
  }

  /** 因各种原因被跳过的次数，按原因分桶。返回副本，调用方改不动内部状态。 */
  get skipStats(): Readonly<Record<SkipReason, number>> {
    return { ...this.#skipStats };
  }

  // ---------------------------------------------------------------- 内部

  /**
   * 防抖到点后的真正判定（03 §5.4 的 `doPrefetch()` 分支）。
   *
   * 顺序与伪代码一致：预算 → 网关 → 缓存 → 发。**每一条跳过都写统计**，
   * 否则 `/诊断` 只能看到「怎么没发」，看不到「为什么没发」。
   */
  #doPrefetch(req: PrefetchRequest): void {
    // 定时器在 delay 期间可能碰上 suspend：这里再确认一次（暂停要立刻生效）。
    if (this.#suspended) return;

    // 03 §5.6 第 5 条：enabled === false。从调度到触发的这段时间里可能被关掉。
    if (!this.#deps.isEnabled()) {
      this.#skip('disabled');
      return;
    }

    // 03 §5.4 第 5 行：预算剩余 < 20% → 返回（把额度留给交互请求）。
    // `Number.isFinite` 兜住注入的 NaN：宁可当作「预算不足」不发，也不当作 1 发。
    const ratio = this.#deps.budgetRemainingRatio();
    if (!Number.isFinite(ratio) || ratio < BUDGET_FLOOR_RATIO) {
      this.#skip('budget-low');
      return;
    }

    // 03 §5.4 第 6 行：网关离线/退避 → 返回。
    if (!this.#deps.isGatewayUsable()) {
      this.#skip('gateway-unusable');
      return;
    }

    // 03 §5.4 第 7 行：LRU 已有 L0 → 返回。
    if (this.#deps.isCached(req.key)) {
      this.#skip('already-cached');
      return;
    }

    // 03 §5.6 第 6 条（第 1776 行）：编辑后 2s 内不预取（打字时的代码都是半成品）。
    // 用 `<` 而不是 `<=`：恰好 2000ms 视为已经过了窗口，与「2s 内」的字面一致。
    const now = this.#now();
    if (now - this.#deps.lastEditTs() < TYPING_QUIET_MS) {
      this.#skip('typing');
      return;
    }

    // 03 §5.5：同 key 已在途 → 不重复发。key 相同意味着同一符号同一内容版本，
    // 在语义上就是「同一位移」，因此归到 `same-position` 桶（不另开文档没有的原因）。
    if (this.#inflight.has(req.key) || this.#deps.inflight?.has(req.key) === true) {
      this.#skip('same-position');
      return;
    }

    this.#fire(req);
  }

  /** 真正发出：建 controller、登记在途、调用注入的 `fire`，失败静默。 */
  #fire(req: PrefetchRequest): void {
    const controller = new AbortController();
    const record: InflightPrefetch = { req, controller };
    this.#inflight.set(req.key, record);
    this.#lastPrefetchedSig = this.#signature(req);
    this.#firedCount += 1;

    let pending: Promise<void>;
    try {
      pending = this.#deps.fire(req, controller.signal);
    } catch (err) {
      // `fire` 同步抛错：当作一次失败，不留在途记录（否则 inflightCount 永久虚高）。
      this.#settle(req.key, record);
      this.#reportError('fire-failed', err);
      return;
    }

    // 03 §5.4 第 1700 行「静默失败」：reject 必须被吞掉，只经 `onError` 上报。
    // 成功分支不动缓存——写缓存是 `fire` 实现方的职责（03 §5.3：预取只填 L0）。
    void pending.then(
      () => {
        this.#settle(req.key, record);
      },
      (err: unknown) => {
        this.#settle(req.key, record);
        this.#reportError('fire-failed', err);
      },
    );
  }

  /** 落定/取消后移除在途记录。身份比较防止「取消后重发」时误删同一 key 的新记录。 */
  #settle(key: string, record: InflightPrefetch): void {
    if (this.#inflight.get(key) === record) {
      this.#inflight.delete(key);
    }
    this.#pruneConsumed(record.req.symbolId);
  }

  /**
   * 按谓词批量取消。
   *
   * 被取消的请求**仍会落定**（AbortError），`#fire` 里 `then` 的失败分支会吞掉它
   * 并上报 `fire-failed`——这正是「被取消的条目不得变成 unhandled rejection」的落点。
   * 先删本地记录再 abort：`settle` 的身份比较会因其不存在而跳过，不影响其他条目。
   */
  #cancelWhere(predicate: (p: InflightPrefetch) => boolean): void {
    const victims = [...this.#inflight.values()].filter(predicate);
    for (const victim of victims) {
      this.#inflight.delete(victim.req.key);
      // `abort()` 对已 abort 的 signal 幂等；仍包 try：一个坏 controller
      // 不该让后面本来该取消的条目漏掉。
      try {
        victim.controller.abort();
      } catch {
        /* 见上 */
      }
      // 合流表里可能还有同 key 的条目（预取在 `run` 里注册的），一并摘掉，
      // 不依赖 fire 实现是否真的响应了 signal。
      this.#deps.inflight?.cancel(victim.req.key);
      this.#pruneConsumed(victim.req.symbolId);
    }
  }

  /**
   * 「已被真实悬停消费」的标记只在对应预取**仍在途**时有效。条目不再在途时清掉，
   * 避免某个符号因为曾经被悬停过就永久免疫 `onCursorLeft` 的取消。
   *
   * 不看 `key` 而看 `symbolId`：调用方可能用不同 key 表达同一符号的不同层/版本，
   * 但只要这个符号还有任意一条在途，豁免就仍应成立。
   */
  #pruneConsumed(symbolId: string): void {
    if (this.#lastRealHoverSymbol !== symbolId) return;
    for (const p of this.#inflight.values()) {
      if (p.req.symbolId === symbolId) return;
    }
    this.#lastRealHoverSymbol = null;
  }

  /**
   * 清防抖定时器，并连同待发请求一起清掉。
   * `#timer === null` 时不调 `clearTimer`，避免对未建的句柄做无谓调用。
   */
  #clearDebounce(): void {
    this.#pendingReq = null;
    if (this.#timer === null) return;
    const clearTimer = this.#deps.clearTimer ?? ((h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>));
    clearTimer(this.#timer);
    this.#timer = null;
  }

  /** 位移签名（03 §5.4 的 `(uri, line, char, documentVersion)`，这里用 key + 版本表达）。 */
  #signature(req: PrefetchRequest): string {
    // `documentVersion` **只进签名做快筛，不进任何缓存 key**（03 §5.4 / C-8）。
    // 用长度前缀分隔而不是裸拼接：key 里若出现 `:` 也不会与版本段粘连。
    return `${req.key.length}:${req.key}:${req.documentVersion}`;
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  #skip(reason: SkipReason): void {
    this.#skipStats[reason] += 1;
  }

  /** 失败上报的唯一出口：默认什么都不做，接线方传 `onError` 写 debug 日志。 */
  #reportError(reason: SkipReason | 'fire-failed', err: unknown): void {
    try {
      this.#deps.onError?.(reason, err);
    } catch {
      // 上报通道自己抛错不能再冒出去：静默失败是 03 §5.4 第 1700 行的硬要求。
    }
  }
}
