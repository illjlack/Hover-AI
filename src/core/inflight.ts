/**
 * 同一个 key 的并发请求合流（`docs/design/03-extension-arch.md` §5.5）。
 *
 * 存在理由（03 §5.5 原话）：预取与真实悬停若各自发请求，用户在预取进行中悬停，
 * 会**再发一次**同样的请求，等于花两倍钱还没变快。合流之后，`provideHover` 直接
 * `await` 那个已经在跑的 promise，拿到的是「剩余等待时间」而不是「完整 1.03s」。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`（连 `import type` 都不行，
 * `test/unit/architecture.test.ts` 会扫）。也不使用任何 Node 专有 API——只有
 * `Map` / `Promise` / `AbortController`，CLI 与扩展宿主两处可原样复用。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三处容易写错的地方（写在这里，改代码前先读）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **落定后必须删条目**。否则 `peek` 会拿到一个已完成的旧 promise（调用方会
 *    以为「预取还在跑」而不发真实请求），`size` 也永久不降。删除放在观察者里，
 *    见 `#finish`。
 * 2. **不能把删除写进 `run` 的返回值**。`raw.finally(...)` 返回的是**另一个**
 *    promise：对合流方来说「同一个 promise 对象」不再成立（`peek` 与 `run` 拿到
 *    的不是一个东西），而且 rejection 若沿派生链无人消费就会变成
 *    unhandledRejection。本实现改为「给 raw 挂一个观察者、`run` 返回 raw 本身」：
 *    合流方、`peek`、`run` 三者拿到的都是同一个对象，`await` 到的 rejection
 *    也原样透传。
 * 3. **被取消的条目落定时仍会 reject（AbortError）**。此时调用方早已不再持有
 *    那个 promise，若不挂 handler，Node 会报 unhandledRejection 并可能终止进程。
 *    观察者的 `onRejected` 分支就是这个 handler；它只上报 `onSettle(key,'error')`，
 *    不改变任何对外可见的结果。
 *
 * 关于「同步抛错」：`factory()` 抛错时条目还没被放进表里（见 `run` 的顺序），
 * 因此不存在「留在表里」的问题；返回一个 rejected promise 以保持
 * 「`run` 永远返回 Promise」的类型契约，并给这个 promise 挂一个空 handler，
 * 避免调用方忘记 `await` 时变成 unhandledRejection。
 */

/** 合流统计回调，供 `/诊断` 命令与测试用。三个回调都不得影响合流主流程。 */
export interface InflightOptions {
  /** 命中已有在途请求（合流），每次合流调一次。 */
  onJoin?: (key: string) => void;
  /** 新建了一个在途请求（调用了 factory 且没有同步抛错）。 */
  onStart?: (key: string) => void;
  /**
   * 某个在途请求落定，`outcome` 区分成功与失败。
   * 被 `cancel` 掉的请求**也会**落定并回调一次（`'error'`）——取消不改变
   * 「factory 的那个 promise 最终会 settle」，统计必须与 `onStart` 配对。
   */
  onSettle?: (key: string, outcome: 'ok' | 'error') => void;
}

/** 表里的一条在途记录。`abort` 与条目绑定，条目被删/被替换后旧 abort 不会误伤新条目。 */
interface Entry<T> {
  /** factory 产出的原始 promise。合流方、`peek`、`run` 返回的都是这一个对象。 */
  promise: Promise<T>;
  /**
   * 取消动作（通常是 `() => controller.abort()`）。
   * `null` 表示调用方没注册（例如只关心合流、不关心可取消的场景）。
   */
  abort: (() => void) | null;
}

export class InflightMap<T> {
  readonly #entries = new Map<string, Entry<T>>();
  readonly #opts: InflightOptions;

  constructor(opts: InflightOptions = {}) {
    this.#opts = opts;
  }

  /**
   * 同 key 已有在途 promise 时返回同一个对象（并触发 `onJoin`），否则调 factory 新建。
   *
   * 顺序是有意的：先查表 → 再调 factory → 成功后才入表。若把入表放在 factory 之前，
   * factory 同步抛错时就必须在 catch 里回滚；把顺序反过来，同步失败根本不会留下条目。
   */
  run(key: string, factory: () => Promise<T>): Promise<T> {
    const existing = this.#entries.get(key);
    if (existing !== undefined) {
      this.#notifyJoin(key);
      return existing.promise;
    }

    let raw: Promise<T>;
    try {
      // 直接保存 factory 的返回值，**不**套 `Promise.resolve` / `.finally`：
      // 合流方与 `peek` 必须拿到同一个 promise 对象（03 §5.5 的「同一个 promise」）。
      raw = factory();
    } catch (err) {
      const failed = Promise.reject(err);
      // 调用方仍可 `await assert.rejects(...)`；这里预先挂一个空 handler，
      // 保证「调用方没接住」时也不会冒到 process 的 unhandledRejection。
      failed.catch(() => {});
      return failed;
    }

    const entry: Entry<T> = { promise: raw, abort: null };
    this.#entries.set(key, entry);

    // 观察者：成功/失败都走 #finish（删条目 + 回调）。它挂在 raw 上，
    // 所以 raw 的 rejection 对外仍是「未处理」以外的正常 rejection——
    // 调用方 await 时照样拿到原错误，不 await 时也不会冒泡。
    void raw.then(
      () => {
        this.#finish(key, entry, 'ok');
      },
      () => {
        this.#finish(key, entry, 'error');
      },
    );

    this.#notifyStart(key);
    return raw;
  }

  /** 是否已有在途。 */
  has(key: string): boolean {
    return this.#entries.has(key);
  }

  /** 当前在途数量。落定的条目会被观察者删掉，所以这个数只含真正在跑的。 */
  get size(): number {
    return this.#entries.size;
  }

  /**
   * 取在途 promise（没有则 `undefined`）。
   *
   * 「预取中 → 用户悬停」的接线就靠它（03 §5.5）：调用方拿到同一个对象后直接
   * `await`，得到的是剩余等待时间。已完成/已取消的条目在落定时就被删了，
   * 所以不会返回旧 promise。
   */
  peek(key: string): Promise<T> | undefined {
    return this.#entries.get(key)?.promise;
  }

  /**
   * 取消某个在途：调注册的 abort，并**立刻**从表里移除（不等待 promise 落定）。
   *
   * 立即删除有两个后果，都是有意的：
   * - `peek` / `size` 马上反映「已经不在跑」，新请求可以立刻重新发起；
   * - 旧 promise 稍后 reject（AbortError）时，`#finish` 里的身份比较会发现
   *   「表里已不是它」，因此**不会误删**同一 key 的新条目。
   *
   * 返回是否确实取消了一条（没有条目时 false）。abort 回调自身抛错会被吞掉：
   * 取消是清理路径，不能因为一个 controller 的异常让上层（窗口失焦处理）崩掉。
   */
  cancel(key: string): boolean {
    const entry = this.#entries.get(key);
    if (entry === undefined) return false;

    this.#entries.delete(key);
    const abort = entry.abort;
    entry.abort = null;
    if (abort !== null) {
      try {
        abort();
      } catch {
        // 有意吞掉：见方法注释最后一段。
      }
    }
    return true;
  }

  /** 取消全部（窗口失焦、deactivate 用）。返回取消个数。 */
  cancelAll(): number {
    // 先快照键：cancel 会改表，边遍历边删的行为依赖 Map 的迭代语义，不如显式快照。
    const keys = [...this.#entries.keys()];
    let cancelled = 0;
    for (const key of keys) {
      if (this.cancel(key)) cancelled += 1;
    }
    return cancelled;
  }

  /**
   * 注册某个 key 的 abort 动作（与 `run` 配对）。
   *
   * 约定（三条，调用方必须遵守）：
   * - 在**同一个同步块**里先 `run` 再 `registerAbort`（中间不能有 `await`），
   *   否则中间可能插进 cancel，注册就落空了；
   * - 只对「当前在途条目」生效：条目不存在时忽略，不会暂存给未来的同名 key
   *   （暂存会让一个旧的 controller 去 abort 一个新请求，后果比丢失取消更难查）；
   * - **首次注册生效，不覆盖**：合流方也会调用本方法，但它的 controller 不属于
   *   那条请求，覆盖会让取消打到错误的对象上。
   */
  registerAbort(key: string, abort: () => void): void {
    const entry = this.#entries.get(key);
    if (entry !== undefined && entry.abort === null) {
      entry.abort = abort;
    }
  }

  /**
   * 条目落定的统一出口：只有「表里还是这一条」时才删，避免迟到的旧条目把同一 key
   * 的新条目删掉（取消后立刻重发的场景）。
   */
  #finish(key: string, entry: Entry<T>, outcome: 'ok' | 'error'): void {
    if (this.#entries.get(key) === entry) {
      this.#entries.delete(key);
    }
    // 无论是否还是当前条目，这条请求自己的 abort 都不该再被调用。
    entry.abort = null;
    this.#notifySettle(key, outcome);
  }

  /** 诊断回调不得影响合流主流程：抛错一律吞掉（它们只喂日志/计数器）。 */
  #notifyJoin(key: string): void {
    try {
      this.#opts.onJoin?.(key);
    } catch {
      /* 见方法注释 */
    }
  }

  #notifyStart(key: string): void {
    try {
      this.#opts.onStart?.(key);
    } catch {
      /* 见 #notifyJoin */
    }
  }

  #notifySettle(key: string, outcome: 'ok' | 'error'): void {
    try {
      this.#opts.onSettle?.(key, outcome);
    } catch {
      /* 见 #notifyJoin */
    }
  }
}
