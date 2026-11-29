/**
 * 进程内 LRU（M3，容量默认 500 条）。
 *
 * 定位（**先读这段再改代码**）：`docs/design/02-cache-and-data.md` §4.2 与
 * `docs/design/03-extension-arch.md` §2.5 的 S1 快路径都写明，本模块是 02 的
 * 「② SQLite 内容缓存」之上的**进程内镜像**，**不是缓存层级**。所以：
 * - 一次 `get` 命中的语义 = ② 命中，统计里的一次 `hit` 就是一次内容缓存命中；
 * - 不要把它叫「第一跳 / 一级缓存」，否则 02 的「三级」（符号表 / 内容缓存 / 网关）
 *   会变成四级（REVIEW K15 的教训）。
 *
 * 键的口径归调用方：`contentKey`（`core/cache/key.ts` 的唯一实现）之上再叠 `model`，
 * 换 model 时同一份代码的内容键不变、内存层键变（`05` §1 的 M3 交付物）。
 * 本模块只认字符串，不解析、不拼接键，也不关心键里有什么。
 *
 * 约束：`src/core/**` 禁止 import vscode；本模块是纯内存结构，也不使用任何 Node
 * 专有 API（无定时器、无 fs），因此可在 CLI 与扩展宿主两处原样复用。
 *
 * 关于时间戳：本模块的接口没有 TTL，命中顺序完全由 `get` / `set` 的访问顺序决定，
 * 所以**不引入** `now()` 注入口——加了也没有消费方，只会成为无用参数。
 */

/** 默认容量（05 §1 的 M3 交付物：内存 LRU 缓存 500 条）。 */
export const DEFAULT_MEMORY_LRU_CAPACITY = 500;

export interface MemoryLruOptions {
  /** 容量；默认 500。必须是大于等于 0 的整数。 */
  capacity?: number;
}

export interface MemoryLruStats {
  /** 累计命中次数（`get` 命中才计入，`has` 不计）。 */
  hits: number;
  /** 累计未命中次数（仅 `get` 未命中时计入）。 */
  misses: number;
  /** 累计因超容量被淘汰的条数（`clear` 与 `delete` 不计）。 */
  evictions: number;
  /** 当前条数。 */
  size: number;
  /** 容量上限。 */
  capacity: number;
}

export interface MemoryLru<V> {
  /** 读一条；命中把它移到最新，未命中计入 misses 并返回 undefined。 */
  get(key: string): V | undefined;
  /** 写一条；已存在则更新并移到最新，超容量时淘汰最旧的（写入的键算最新）。 */
  set(key: string, value: V): void;
  /**
   * 只问在不在：**不提升顺序、不计入 hits/misses**（与 `Map.has` 同语义）。
   * 规格未写 `has` 的副作用，本实现取「只读探测」，需要提升时请用 `get`。
   */
  has(key: string): boolean;
  /** 删一条；返回是否确实删掉了。 */
  delete(key: string): boolean;
  /**
   * 清空；返回清掉的条数。`reason` 只供调用方记日志（如「用户执行清空缓存命令」），
   * 本模块不保存、不影响统计。hits/misses/evictions 是**累计值**，`clear` 不重置
   * （缓存统计命令要看的是进程生命周期内的总量）。
   */
  clear(reason?: string): number;
  readonly size: number;
  /** 统计快照（返回新对象，改它不影响内部计数）。 */
  stats(): MemoryLruStats;
}

/**
 * 包一层 Entry 而不是直接存 `V`：这样 `V` 本身允许是 `undefined` 时仍能区分
 * 「键存在但值为 undefined」与「键不存在」，且不需要 `as V` 这类类型断言。
 */
interface Entry<V> {
  value: V;
}

/** 校验容量：容量是编程错误（不是用户配置），非法时直接抛 RangeError。 */
function assertCapacity(capacity: number): void {
  if (!Number.isInteger(capacity) || capacity < 0) {
    throw new RangeError(`MemoryLru 容量必须是大于等于 0 的整数，收到 ${String(capacity)}`);
  }
}

/**
 * 创建一个进程内 LRU。
 *
 * `capacity === 0` 时 `set` 是空操作（存不下任何东西），也不会产生 evictions——
 * 淘汰计数只统计「曾经存进去、随后被挤出去」的条目。
 *
 * 非法容量（负数、小数、NaN、Infinity）抛 `RangeError`：这是调用方写错代码，
 * 与「用户配置越界」不是一类问题；后者由 `core/config.ts` 的 normalize 负责
 * clamp 且**绝不抛错**（03 §7.3）。
 */
export function createMemoryLru<V>(opts: MemoryLruOptions = {}): MemoryLru<V> {
  const capacity = opts.capacity ?? DEFAULT_MEMORY_LRU_CAPACITY;
  assertCapacity(capacity);

  /** 迭代顺序 = 从最旧到最新：Map 的插入顺序加上「命中/更新先删后插」即可维护。 */
  const entries = new Map<string, Entry<V>>();
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  return {
    get(key: string): V | undefined {
      const entry = entries.get(key);
      if (entry === undefined) {
        misses++;
        return undefined;
      }
      hits++;
      // 命中即提升到最新：先删后插，Map 才会把它挪到迭代末尾。
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },

    set(key: string, value: V): void {
      if (capacity === 0) return;
      if (entries.has(key)) {
        // 更新已有键：值可能是 undefined，不能靠 get 判存在。
        entries.delete(key);
      }
      entries.set(key, { value });
      // 超容量时从迭代头部（最旧）开始淘汰。
      while (entries.size > capacity) {
        const oldest = entries.keys().next();
        if (oldest.done === true) break; // 理论上不可达，防御性退出。
        entries.delete(oldest.value);
        evictions++;
      }
    },

    has(key: string): boolean {
      return entries.has(key);
    },

    delete(key: string): boolean {
      return entries.delete(key);
    },

    clear(reason?: string): number {
      void reason; // 只给调用方记日志，本模块不消费。
      const removed = entries.size;
      entries.clear();
      return removed;
    },

    get size(): number {
      return entries.size;
    },

    stats(): MemoryLruStats {
      return { hits, misses, evictions, size: entries.size, capacity };
    },
  };
}
