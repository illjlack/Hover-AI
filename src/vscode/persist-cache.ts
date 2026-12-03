/**
 * 持久内容缓存的**宿主侧装配**：懒开库 + 符号级联登记 + 窄查询接口。
 *
 * ## 为什么需要这个模块
 *
 * `src/core/cache/content-store.ts` 已经提供了「(层, 相对路径, 符号, 签名, 体) → 内容行」
 * 的门面，但它要求调用方注入一个 `SymbolRegistrar`：`layer_contents.symbol_uid` 是
 * `REFERENCES symbols(uid)`，没有符号行就写不进去。`index/build.ts` 里那套 repo→files→
 * symbols 的级联登记是私有的（`ensureRepo` 不导出、`buildIndex` 只服务 CLI 进程），
 * 所以这里用 `cache/sqlite.ts` 的公开写接口把同一套登记补上，供扩展宿主使用。
 *
 * ## 为什么放在 `src/vscode/**` 而不是 core
 *
 * 开库要 `node:fs`（建目录、stat、读文件算 content_hash）与 `node:path`，而
 * `src/core/**` 的架构约定禁止依赖宿主侧 Node API 之外的写法（尤其 `node:sqlite`
 * 只允许出现在 `cache/sqlite.ts`）。本文件**不** import `node:sqlite`，只用
 * `cache/sqlite.ts` 的 `openDatabase` / `migrate` / `upsertFile` / `upsertSymbol`。
 *
 * ## 失败语义：一次失败，永久降级
 *
 * 悬停是前台热路径，缓存库坏了（文件不是 SQLite、路径不可写、迁移失败）只能降级成
 * 「这次没有持久缓存」。**不能在每次悬停时重试开库**：那会把 warn 日志刷爆，也让
 * 每次悬停多付一次失败的 IO。`openPersistCache` 第一次真正需要库时才打开，失败后
 * 记住这个结论，之后所有 `get` 返回 null、`put` 返回 false，且不再碰磁盘。
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { createContentStore } from '../core/cache/content-store.ts';
import type {
  ContentLookupInput,
  ContentPutInput,
  SymbolRegistrar,
} from '../core/cache/content-store.ts';
import { langFromPath } from '../core/cache/key.ts';
import { memoryKeyOf } from '../core/hover-state.ts';
import {
  deleteExpired, evictIfOverSize, getFileByRelPath, migrate, openDatabase, upsertFile, upsertSymbol,
} from '../core/cache/sqlite.ts';
import type { DbHandle } from '../core/cache/sqlite.ts';
import type { PreExtractedContext } from '../core/explain.ts';
import { DEFAULT_HOVER_SETTINGS } from '../core/config.ts';
import type { HoverCached, HoverProviderDeps } from '../core/hover-state.ts';
import { computeGkey, computeUid } from '../core/index/build.ts';
import type { TagIndex } from '../core/index/ctags.ts';
import type { Logger } from '../core/log.ts';
import { extractSymbol } from '../core/parse/extract.ts';
import type { SyntaxHandle } from '../core/parse/treesitter.ts';
import type { GlossaryEntry } from '../core/prompt/glossary.ts';
import { KIND_NOUNS } from '../core/prompt/presets.ts';
import { glossaryVersion, PROJECT_CTX_VERSION, projectCtxVersionWith, PROMPT_VERSIONS } from '../core/prompt/version.ts';
import type { SymbolKind, SymbolRef } from '../core/types.ts';

/**
 * 一次查找 / 写入需要的**符号画像**（由抽取结果派生，纯数据）。
 *
 * 为什么把这些字段单独拎出来而不是直接收 `SymbolContext`：`SymbolContext` 是
 * prompt 层的完整契约（19 个字段），而缓存只要「算 key + 登记符号行」需要的最小集合。
 * 收窄后，本模块的单测不必构造整份 `SymbolContext`。
 *
 * `body` 是**已按 detail 截断后**的 `codeBody`（与 `explain.ts:computeContentKey`
 * 同口径）；调用方负责在 `codeBody === null` 时不构造画像（那时 key 本身不成立）。
 */
export interface HoverContentProfile {
  explanationIdentity?: string;
  relPath: string;
  name: string;
  /** 含自身的限定名；全局符号为 null（与 `explain.ts` 的 `qualName` 同口径）。 */
  qualName: string | null;
  signature: string | null;
  body: string;
  lang: 'cpp' | 'c' | 'ets' | 'ts';
  kind: SymbolKind;
  /** 符号定义所在行（1-based）。只用于让 `symbols` 行有合法的 start/end_line。 */
  line: number;
  glossaryVersion: number;
  projectCtxVersion: number;
}

/** 一次持久命中：层号 + 解压解析后的键值对（L0 用 `text`，L1 用 `what`/`why`）。 */
export interface PersistHit {
  layer: 0 | 1;
  payload: Record<string, string>;
}

/** 注入给悬停路径的窄接口。任何失败都只能降级成 null / false，绝不抛错。 */
export interface PersistLookup {
  /** 是否可用。**可能触发一次懒开库**（第一次调用才会碰磁盘）。 */
  enabled(): boolean;
  get(profile: HoverContentProfile, layer: 0 | 1): PersistHit | null;
  put(profile: HoverContentProfile, layer: 0 | 1, payload: Record<string, string>): boolean;
  dispose(): void;
}

/**
 * 容量维护（`hoverAi.cacheMaxMb` / `hoverAi.cacheTtlDays`）的运行时配置。
 *
 * ## 为什么是 getter，不是构造时的数值快照
 *
 * 两个设置项都声明在用户设置里，`activate` 之后随时可能被改。`extension.ts` 的
 * `stateRef.config` 由 `onDidChangeConfiguration` 整体替换，所以这里传闭包
 * `() => stateRef.config`，每一轮维护**现读**——用户改了设置，下一次维护就按新值执行，
 * 不必重启 VS Code。
 *
 * 维护是**周期性**的（见 `MAINTENANCE_EVERY_PUTS`），不是每次 `put` 都读。代价是
 * 「改小上限」不会立刻腾出磁盘，而是等到下一轮维护（本进程内最多再写 N 次）。
 * 这是一次**有意的延迟**，不是没生效：延迟规模是「几十次持久写入」，对用户可见的
 * 效果仍远小于重启。
 *
 * ## `cacheMaxMb <= 0` / `cacheTtlDays <= 0` 的语义
 *
 * 与 `evictIfOverSize` 既有约定一致：「不淘汰 / 不清理」，**不是**「全部删光」。
 * 注意 `SETTINGS_RANGES` 的 `cacheMaxMb.min = 64` 意味着正常配置下不会读到 0；
 * 只有注入替身或将来放宽校验时才可能出现，语义必须钉死。
 */
export interface PersistCapacityOptions {
  /** 当前生效的上限（MiB）。缺省取 `DEFAULT_HOVER_SETTINGS.cacheMaxMb`（1024）。 */
  maxMb?: () => number;
  /** 当前生效的保留天数。缺省取 `DEFAULT_HOVER_SETTINGS.cacheTtlDays`（30）。 */
  ttlDays?: () => number;
}

/** 打开缓存的选项（`activate` 时构造一次）。 */
export interface OpenPersistOptions {
  /**
   * 库文件路径（`context.globalStorageUri` 下的 `cache.db`）。`null` 表示宿主没给
   * 可用路径（例如非文件 scheme），直接永久降级。
   */
  file: string | null;
  /**
   * 工作区根：`repo.root_path` 与 `files.path` 的基准。多根工作区只取第一个
   * （与 `relativePathOf` / `resolveDocumentText` 同一口径，见 `extension.ts` 的说明）。
   */
  workspaceRoot: string | null;
  logger?: Logger;
  /** 时间源（Unix 毫秒），缺省 `Date.now`。测试注入固定值。 */
  now?: () => number;
  /**
   * 容量维护配置（`hoverAi.cacheMaxMb` / `hoverAi.cacheTtlDays`）。
   *
   * 必须是**读当前配置的 getter**，不能是 `activate` 时的数值快照：用户改设置后
   * `onDidChangeConfiguration` 会替换 `stateRef.config`，getter 让下一轮维护就按
   * 新值执行。传快照会让「改了设置要重启才生效」，而那条限制必须写进文档/设置说明，
   * 不能静默（本实现选择「即时生效」，见 `PersistCapacityOptions`）。
   */
  capacity?: PersistCapacityOptions;
}

/** `createPersistLookup` 的选项：调用方已经拿到（或明确没有）库句柄。 */
export interface CreateLookupOptions {
  db: DbHandle | null;
  workspaceRoot: string | null;
  /** 完整日志出口：`content-store` 的 `ContentStoreOptions.logger` 要的是 `Logger`。 */
  logger?: Logger;
  now?: () => number;
  /**
   * 容量维护的运行时配置（`cacheMaxMb` / `cacheTtlDays`）。
   * 缺省时按 `DEFAULT_HOVER_SETTINGS`（1024 MB / 30 天）维护，并仍然执行——
   * 「用户没配置」不等于「不设上限」，`package.json` 的默认值就是 1024 / 30。
   */
  capacity?: PersistCapacityOptions;
}

/** 层号 → `layer_contents.layer` 的整数值（`persist-cache` 只服务 L0/L1）。 */
const PROMPT_VERSION_BY_LAYER: Readonly<Record<0 | 1, number>> = Object.freeze({
  0: PROMPT_VERSIONS.L0,
  1: PROMPT_VERSIONS.L1,
});

/**
 * 容量维护的触发周期：**每 N 次成功 `put` 一次**。
 *
 * ## N 的依据（实测，`/tmp/hover-probe`，本机 Node v22.23.2）
 *
 * - 维护的空转成本（未超限，只做一次 `SUM(byte_len)` 全表聚合）：2k 行 0.045ms、
 *   10k 行 0.197ms、50k 行 0.99ms、200k 行（≈1GB，接近默认上限）**5.3ms**。
 *   这是一条**随库线性增长**的查询，与 02 §3.5「扫描成本随库规模线性增长」的实测结论一致。
 * - 真正的淘汰更贵：2k 行 3.0ms、10k 行 16.6ms、300k 行 711ms，且与删除行数成正比。
 * - 单次 `put` 只要 0.033ms。10k 行库上「每次 put 都维护」把单次成本抬到 0.237ms
 *   （约 7 倍），「每 64 次」是 0.0315ms（与不维护基本同量级，噪声级别）。
 *
 * 取 **64**：按「用户连续悬停」估算，悬停延迟 300ms、每次悬停最多写 2 层，
 * 64 次写 ≈ 32 次悬停 ≈ 10 秒。默认库（接近 1GB）上每 10 秒多付一次 5ms 的同步
 * 聚合，对单次悬停的感知不可见；同时 1GB 上限下按每条 ~400B 计，64 次写只增长
 * ~25KB，超限偏差可以忽略（真正的超限纠偏由「开库时的第一次维护」负责）。
 *
 * 为什么不是更小（例如 8、16）：会把 SUM 成本按比例放大到每次悬停上，而 5ms 的
 * 同步 IO 已经在「悬停延迟 300ms」的同一量级里，收益（更早发现超限）却几乎为零。
 * 为什么不是更大（例如 512）：库一旦超限，多留几百次写的磁盘峰值没有业务意义，
 * 而 64 已经足够稀疏。
 */
const MAINTENANCE_EVERY_PUTS = 64;

/**
 * 单轮维护最多删掉的行数。**这是「不卡界面」的硬上限，不是过时数据的宽容度**：
 *
 * 维护挂在 `put` 之后同步执行（扩展宿主没有可用的独立定时器，`deactivate` 也是同步的），
 * 而删除成本与行数成正比：实测 2k 行 3.0ms、10k 行 16.6ms、50k 行 89.7ms、300k 行 711ms。
 * 取 4096 行：实测约 3.5–3.9ms（10k / 200k 行库都是这个量级），与维护本身的 SUM 成本
 * 同量级，挂在一次悬停之后用户感知不到。
 *
 * 分批意味着**可能一轮删不到上限内**（例如用户把上限从 2GB 调到 64MB）。此时
 * `evictIfOverSize` 返回的 `after` 如实超限，下一轮维护（最多再写 64 次持久缓存）
 * 继续删 —— 收敛速度 = 4096 行 / 轮，对任何真实库都在百轮以内，每轮都是感知不到的小块。
 * 超限期间缓存仍然正确可用（多占磁盘、不少功能），所以「慢一点收敛」是安全的方向。
 */
const MAINTENANCE_MAX_ROWS = 4096;

/** 一次容量维护的结果（只用于日志；不给调用方使用）。 */
interface MaintenanceResult {
  /** 被 TTL 删掉的行数。 */
  expired: number;
  /** 被 LRU 淘汰的行数。 */
  evicted: number;
}

/**
 * 执行一轮容量维护：**先 TTL 清过期，再按上限做 LRU 淘汰**。
 *
 * 顺序的理由写在 `cache/sqlite.ts:deleteExpired` 的注释里（两个判据不能混成一条）。
 * 每个动作都各自 `try/catch`：淘汰失败不能影响 TTL 已经删掉的结果，也不能让
 * 「维护」这件事本身变成写入路径的失败点（调用方只记日志）。
 *
 * 只由本模块的 `put` 与开库路径调用，不导出 —— 维护节奏是内部实现细节。
 */
function runMaintenance(
  db: DbHandle,
  capacity: { maxMb: number; ttlDays: number },
  now: number,
): MaintenanceResult {
  let expired = 0;
  let evicted = 0;
  try {
    expired = deleteExpired(db, now, capacity.ttlDays, MAINTENANCE_MAX_ROWS).deleted;
  } catch {
    // TTL 清理失败（例如库被并发写锁住）：继续尝试 LRU，两个动作互不依赖。
  }
  try {
    evicted = evictIfOverSize(db, capacity.maxMb, MAINTENANCE_MAX_ROWS).deleted;
  } catch {
    // 淘汰失败：保持「读取仍然可用」。总量可能仍超限，下一轮会再试。
  }
  return { expired, evicted };
}

/**
 * `SymbolKind`（字符串标签）→ `symbols.kind`（02 §1.10 的冻结整数）。
 *
 * 与 `index/build.ts` 的私有 `KIND_BY_TAG` 是同一张表。它没有导出，本任务又不允许
 * 改那个文件，所以这里必须有一份；**改一处必须两处同改**，否则同一个符号经索引
 * 建库与经悬停写入会得到不同的 `kind`（统计口径分裂）。
 */
const KIND_NUMBER: Readonly<Record<SymbolKind, number>> = Object.freeze({
  function: 0,
  method: 0,
  class: 1,
  struct: 2,
  enum: 3,
  enumerator: 4,
  typedef: 5,
  union: 6,
  namespace: 7,
  constant: 8,
  macro: 9,
  field: 10,
  unknown: 0,
});

/** 32 字符小写 hex（`key.ts:bodyHash` 的输出形状）。 */
const HEX_32 = /^[0-9a-f]{32}$/;

/** 把 hex 转成 16 字节 BLOB；形状不对返回 null（`symbols.body_hash` 允许 NULL）。 */
function hexToBytes16(hex: string): Uint8Array | null {
  if (!HEX_32.test(hex)) return null;
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

/** 行数：`\n` 的个数 + 1（与 `index/build.ts:countLines` 同口径）。 */
function countLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/** 错误对象 → 可记日志的文本。 */
function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * 确保 `repo` 行存在并返回 id。
 *
 *
 * 与 `index/build.ts` 的私有 `ensureRepo` 是同一条 SQL（`root_path` 是工作区根，
 * 02 §1.2）。`cache/sqlite.ts` 没有 repo 的封装函数，所以这里是唯一一处手写；
 * `ON CONFLICT(root_path) DO UPDATE` 保证重复调用不插第二行。
 */
function ensureRepo(db: DbHandle, workspaceRoot: string, now: number): number {
  db.raw
    .prepare(
      `INSERT INTO repo(root_path, head_commit, last_seen_at) VALUES (?, NULL, ?)
       ON CONFLICT(root_path) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
    )
    .run(workspaceRoot, now);
  const raw = db.raw.prepare('SELECT id FROM repo WHERE root_path = ?').get(workspaceRoot) as
    | { id: number }
    | undefined;
  if (raw === undefined) {
    throw new Error('[hover-ai] repo 行写入后取不到 id');
  }
  return raw.id;
}

/**
 * 级联登记 repo → files → symbols，返回 `symbols.uid`。
 *
 * 返回 null 表示「这个符号登记不上」——文件不在工作区、已被删除、扩展名不支持，
 * 或写库抛错。**这是正常状态**（打开了一个尚未建索引 / 不在磁盘上的文件），
 * 调用方（`content-store`）据此静默跳过本次写入，不抛错。
 *
 * `ordinal` 恒 0：与 `explain.ts` 算 `content_key` 的口径一致（M1 单文件解析定位到
 * 唯一符号，拿不到「同名第几个」）。`start_line` / `end_line` 都用光标所在行填：
 * `symbols` 的两列 NOT NULL，而缓存写入只需要一个合法行，不需要精确区间。
 */
function ensureSymbolRows(
  db: DbHandle,
  workspaceRoot: string,
  profile: HoverContentProfile,
  input: { relPath: string; name: string; signature: string | null; bodyHash: string },
  now: number,
): Uint8Array | null {
  const lang = langFromPath(input.relPath);
  if (lang === null) return null;

  const absPath = join(workspaceRoot, ...input.relPath.split('/'));
  let stat;
  try {
    stat = statSync(absPath);
  } catch {
    // 文件不在磁盘上（还没保存 / 不在工作区）：登记不了，按「未登记」处理。
    return null;
  }
  if (!stat.isFile()) return null;

  const repoId = ensureRepo(db, workspaceRoot, now);
  const existing = getFileByRelPath(db, input.relPath);
  let fileId: number;
  if (existing !== null) {
    // 已有行：**不覆盖**。索引流程写的 mtime / content_hash 是快筛依据，
    // 用悬停路径的测量值改写它只会制造假的 fresh/stale 结论。
    fileId = existing.id;
  } else {
    const text = readFileSync(absPath, 'utf8');
    fileId = upsertFile(db, {
      repoId,
      path: absPath,
      relPath: input.relPath,
      lang,
      size: stat.size,
      mtimeMs: Math.trunc(stat.mtimeMs),
      contentHash: new Uint8Array(createHash('sha256').update(text, 'utf8').digest()),
      lineCount: countLines(text),
    });
  }

  const uid = computeUid(input.relPath, profile.qualName, input.name, 0, lang);
  const gkey = computeGkey(profile.qualName, input.name, 0, lang);
  upsertSymbol(db, {
    fileId,
    uid,
    gkey,
    name: input.name,
    qualName: profile.qualName,
    ordinal: 0,
    lang,
    kind: KIND_NUMBER[profile.kind],
    signature: input.signature,
    startLine: profile.line,
    endLine: profile.line,
    isDefinition: true,
    bodyHash: hexToBytes16(input.bodyHash),
  });
  return uid;
}

/** 画像 + 层 → `content-store.get` 的入参（key 口径由 `content-store` 内部统一算）。 */
function toLookupInput(profile: HoverContentProfile, layer: 0 | 1): ContentLookupInput {
  return {
    layer,
    promptVersion: PROMPT_VERSION_BY_LAYER[layer],
    relPath: profile.relPath,
    qualName: profile.qualName,
    name: profile.name,
    signature: profile.signature,
    body: profile.body,
    glossaryVersion: profile.glossaryVersion,
    projectCtxVersion: profile.projectCtxVersion,
    explanationIdentity: profile.explanationIdentity,
  };
}

/** 画像 + 层 + 内容 → `content-store.put` 的入参。 */
function toPutInput(
  profile: HoverContentProfile,
  layer: 0 | 1,
  payload: Record<string, string>,
): ContentPutInput {
  return {
    ...toLookupInput(profile, layer),
    payload,
    // 模型名与 tokens 在 `HoverCached` 里没有携带（适配层只留正文）；两列都允许 NULL，
    // 写 null 比把未知值编造成某个模型名诚实。
    model: null,
    tokensOut: null,
  };
}

/**
 * 由一份已打开的库构造窄接口。
 *
 * `db === null` 时返回一个安全空转的对象：`enabled()` 为 false、`get` 为 null、
 * `put` 为 false。调用方（含 `openPersistCache` 的降级分支）因此不必到处判空。
 */
export function createPersistLookup(opts: CreateLookupOptions): PersistLookup {
  const db = opts.db;
  let disposed = false;

  /** 所有 get 共用一个 store：`get` 不会调用 registrar（`content-store.get` 只读）。 */
  const readStore = db === null
    ? null
    : createContentStore({
        db,
        // 永不被调用的登记器；给出显式实现而不是 `as` 断言，读代码时不易误解。
        registrar: { register: () => null },
        ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
        ...(opts.now !== undefined ? { now: opts.now } : {}),
      });

  /** 维护配置：每次用到都现读 getter（见 `PersistCapacityOptions` 的注释）。 */
  const readCapacity = (): { maxMb: number; ttlDays: number } => ({
    maxMb: opts.capacity?.maxMb?.() ?? DEFAULT_HOVER_SETTINGS.cacheMaxMb,
    ttlDays: opts.capacity?.ttlDays?.() ?? DEFAULT_HOVER_SETTINGS.cacheTtlDays,
  });

  /** 距下一次维护还要多少次 `put`；0 表示下一次 put 立刻维护。 */
  let putsUntilMaintenance = 0;

  /** 维护 + 日志。**永不抛错**：维护是后台动作，不能影响 `put` 的返回。 */
  const maintain = (reason: 'open' | 'periodic'): void => {
    if (db === null) return;
    // 无论成败都重新排满一个周期：维护失败（配置 getter 抛错、库被写锁）如果让计数
    // 停在 0，之后**每一次 put** 都会重试并再 warn 一次，把日志刷爆——这与
    // `openPersistCache` 的「一次失败只 warn 一次」是同一类要求。失败只是延后到
    // 下一轮，读取路径始终可用。
    putsUntilMaintenance = MAINTENANCE_EVERY_PUTS;
    let result: MaintenanceResult;
    try {
      result = runMaintenance(db, readCapacity(), (opts.now ?? Date.now)());
    } catch (err) {
      // `runMaintenance` 内部已逐项吞掉 SQLite 错误；这里兜的是「读配置 getter 抛错」
      // 这类调用方替身的问题——同样不能让它冒到 `put`。
      opts.logger?.warn('persist.cache.maintenance_failed', {
        reason,
        error: errorText(err),
      });
      return;
    }
    if (result.expired > 0 || result.evicted > 0) {
      opts.logger?.debug('persist.cache.maintenance', {
        reason,
        expired: result.expired,
        evicted: result.evicted,
      });
    }
  };

  // 开库时立即维护一轮：覆盖「上次运行留下的超量 / 过期行」。`createPersistLookup`
  // 只在第一次真正用到缓存时被调用（`openPersistCache` 的懒开库），所以这就是
  // 「首次使用 → 先清一次」的那一步。维护失败只记日志，不把库标成不可用：
  // 读取路径仍然是好的，写入也不会因此被拒绝。
  maintain('open');

  return {
    enabled: () => db !== null && !disposed,

    get(profile: HoverContentProfile, layer: 0 | 1): PersistHit | null {
      if (readStore === null || disposed) return null;
      const payload = readStore.get(toLookupInput(profile, layer));
      return payload === null ? null : { layer, payload };
    },

    put(profile: HoverContentProfile, layer: 0 | 1, payload: Record<string, string>): boolean {
      if (db === null || disposed) return false;
      // 登记器需要画像里的 qualName / kind / line，而 `SymbolRegistrar.register` 的
      // 入参只有四个字段（`content-store` 的固定契约）。用一个**绑定到本次画像**的
      // 登记器即可，既不必改 content-store 的接口，也不引入跨调用的可变状态。
      const registrar: SymbolRegistrar = {
        register: (input) => {
          if (opts.workspaceRoot === null) return null;
          try {
            return ensureSymbolRows(db, opts.workspaceRoot, profile, input, (opts.now ?? Date.now)());
          } catch (err) {
            opts.logger?.warn('persist.cache.register_failed', {
              relPath: input.relPath,
              symbol: input.name,
              error: errorText(err),
            });
            return null;
          }
        },
      };
      const store = createContentStore({
        db,
        registrar,
        ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
        ...(opts.now !== undefined ? { now: opts.now } : {}),
      });
      let written: boolean;
      try {
        written = store.put(toPutInput(profile, layer, payload));
      } catch (err) {
        // `content-store.put` 已吞掉库错误；这里兜的是注入替身 / 序列化之外的问题。
        opts.logger?.warn('persist.cache.put_failed', { error: errorText(err) });
        return false;
      }
      // 只有**真正写成功**才计数、才可能触发维护：符号登记不上（文件不在磁盘 /
      // 未索引）时本次没有新增字节，没理由为它付一次 SUM。
      if (written) {
        putsUntilMaintenance -= 1;
        if (putsUntilMaintenance <= 0) maintain('periodic');
      }
      return written;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (db === null) return;
      try {
        db.close();
      } catch (err) {
        // 关闭失败只会发生在库已被外部关掉；没有可恢复动作，记一条即可。
        opts.logger?.warn('persist.cache.close_failed', { error: errorText(err) });
      }
    },
  };
}

/**
 * 打开缓存库并迁移。
 *
 * `openDatabase` 对新建库会建好 schema；`migrate` 负责已存在库的 `user_version`
 * 升级（02 §8.1）。两者都是同步的，且 `openDatabase` 内部已断言 `application_id` /
 * `journal_mode`，这里不再重复校验。
 */
function openAndMigrate(file: string): DbHandle {
  const db = openDatabase({ file });
  try {
    migrate(db);
    return db;
  } catch (err) {
    try {
      db.close();
    } catch {
      // 关闭失败不覆盖迁移错误。
    }
    throw err;
  }
}

/**
 * `activate` 时构造的持久缓存入口：**懒开库 + 一次失败即永久降级**。
 *
 * 为什么懒：`activate` 的同步段有「HoverProvider 必须在任何 await 之前注册」的硬约束
 * （`extension.ts` 文件头第 3 步）。开库虽然同步，但把它的失败/耗时挪到第一次真正
 * 需要缓存时，激活路径就完全不受磁盘影响。第一次悬停多付一次开库成本（毫秒级），
 * 与它省下的网关往返（约 1 秒）相比不构成问题。
 *
 * 为什么失败后不再重试：见文件头「失败语义」。
 */
export function openPersistCache(opts: OpenPersistOptions): PersistLookup {
  let resolved: PersistLookup | null = null;
  let failed = false;
  let disposed = false;
  const now = opts.now ?? Date.now;

  const disabled = (): PersistLookup => ({
    enabled: () => false,
    get: () => null,
    put: () => false,
    dispose: () => {},
  });

  const ensure = (): PersistLookup => {
    if (disposed) return disabled();
    if (resolved !== null) return resolved;
    if (failed) return disabled();
    try {
      if (opts.file === null) {
        throw new Error('宿主没有提供可用的 globalStorage 路径');
      }
      // sqlite 不会替我们建父目录；VS Code 的 globalStorage 首次使用时可能还不存在。
      mkdirSync(dirname(opts.file), { recursive: true });
      const db = openAndMigrate(opts.file);
      resolved = createPersistLookup({
        db,
        workspaceRoot: opts.workspaceRoot,
        ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
        now,
        ...(opts.capacity !== undefined ? { capacity: opts.capacity } : {}),
      });
      return resolved;
    } catch (err) {
      // 只记这一次：之后的 get/put 直接走 no-op，不重复碰磁盘也不重复刷日志。
      failed = true;
      opts.logger?.warn('persist.cache.open_failed', {
        file: opts.file ?? '',
        error: errorText(err),
        fallback: '本次运行不再使用持久缓存',
      });
      return disabled();
    }
  };

  return {
    enabled: () => ensure().enabled(),
    get: (profile, layer) => ensure().get(profile, layer),
    put: (profile, layer, payload) => ensure().put(profile, layer, payload),
    dispose: () => {
      disposed = true;
      resolved?.dispose();
      resolved = null;
    },
  };
}

/* ================================================================== */
/* 悬停路径接线：画像构建 + explain 包装                                  */
/* ================================================================== */

/**
 * 画像构建结果：查缓存用的画像 + 可回传给 `explain()` 的预抽取结果。
 *
 * 为什么把预抽取结果一起带出来：构建画像那次已经为同一个 `(ref, detail)` 抽过符号，
 * 而持久缓存未命中时 `explain()` 还要再抽一次。大文件上单次 `extractSymbol` 可达数百
 * 毫秒，这次重复是纯粹白付。带出来的 `pre` 是**同一份**抽取产物，`explain()` 直接复用、
 * 不再 parse（是否真的采用由 `core/explain.ts` 的 `isReusableContext()` 校验）。
 *
 * 画像为空（解析不到 / 没有体 / 扩展名不支持）时 `profile` 为 null，此时也没有可复用
 * 的抽取结果，`pre` 一律为 null。
 */
export interface HoverProfileResult {
  profile: HoverContentProfile | null;
  /**
   * 预抽取结果（与 `detail` 同档）。`tagIndexPath` 记下抽取时所用索引的身份，供
   * `explain()` 比对——画像层不带索引，因此这里恒为 `null`；若将来画像层开始带索引，
   * 必须同步填这里，否则复用会被保守放弃（功能正确，只是省不到 parse）。
   */
  pre: PreExtractedContext | null;
}

/**
 * `(ref, detail) → 画像结果`。`profile` 为 null 表示这个符号算不出缓存键（解析不到、
 * 没有函数体、扩展名不支持），调用方必须原样走网关、不读写持久缓存。
 */
export type HoverProfileOf = (
  ref: SymbolRef,
  detail: 'brief' | 'full',
) => Promise<HoverProfileResult>;

export interface ProfileBuilderOptions {
  /** 懒初始化的 tree-sitter 句柄（与 explain 路径共用同一份，失败返回 null）。 */
  syntax(): Promise<SyntaxHandle | null>;
  /** 取源码（生产为 `adapters.ts` 的 `resolveDocumentText`）。 */
  source(ref: SymbolRef): Promise<string | null>;
  glossary: readonly GlossaryEntry[] | ((ref: SymbolRef) => readonly GlossaryEntry[]);
  tagIndexFor?: (ref: SymbolRef) => TagIndex | undefined;
  /**
   * tags 索引，**可选**。必须与 `explain()` 路径拿到的 `tagIndex` 是同一个句柄：
   * 它决定 `callers`/`callees` 两段 prompt，画像抽取与 `explain()` 抽取必须一致，
   * 否则预抽取结果无法被安全复用（`core/explain.ts` 的 `isReusableContext` 会拒绝）。
   * 缺省时与 `explain()` 不传索引时的行为、且同样不参与复用校验。
   */
  tagIndex?: TagIndex;
  /**
   * 本文件所属模块的一句话角色（与 `ExplainDeps.moduleRoleFor` 同一个回调）。
   *
   * 必须传同一个：画像算出的 `project_ctx_version` 要能被 `explain()` 的 `content_key`
   * 命中。两边只要一边带角色、一边不带，查缓存时与写缓存时就是两个 key——命中率掉到 0，
   * 而且两张表里会出现同一个符号的两份内容。
   */
  moduleRoleFor?: (ref: SymbolRef) => string | null;
  logger?: Logger;
}

/**
 * 构造悬停路径的画像生成器。
 *
 * 这里**重复做一次** `extractSymbol`（原来的 `explain()` 内部也会做）。为什么接受：
 * 持久缓存命中时原函数根本不会被调用，所以只有「未命中」才付两份抽取成本
 * （亚毫秒级），换来的是「命中时一次网关请求都不发」。要省掉这重复，只能改
 * `explain.ts` / `adapters.ts` 的所有权，不在本任务的允许范围内。
 *
 * `detail` 必须与 `explain()` 的选择完全一致（L0 → brief，L1 → full）：`body` 参与
 * `content_key` 的 `body_hash` 段，用错档位算出的 key 永远命不中、还会写进一条
 * 无用的侧路缓存。
 */
export function createHoverProfileOf(opts: ProfileBuilderOptions): HoverProfileOf {
  const glossaryVersions = new WeakMap<readonly GlossaryEntry[], number>();

  return async (ref: SymbolRef, detail: 'brief' | 'full'): Promise<HoverProfileResult> => {
    const lang = langFromPath(ref.relPath);
    if (lang === null) return { profile: null, pre: null };

    const source = await opts.source(ref);
    if (source === null) return { profile: null, pre: null };
    const syntax = await opts.syntax();
    if (syntax === null) return { profile: null, pre: null };
    const tagIndex = opts.tagIndexFor?.(ref) ?? opts.tagIndex;

    let ctx;
    try {
      // 与 `explain()` 的抽取参数**完全一致**（detail / syntax / word，索引取同一个
      // `tagIndex`）：只有一致，这份 ctx 才能在 `explain()` 里原样复用
      // （`isReusableContext` 会比对 relPath 与索引的 `tagsPath`）。多/少传任何一个
      // 参数都会让复用失效——功能仍正确，只是省不到那次 parse。
      ctx = extractSymbol(source, ref.relPath, ref.line, {
        detail,
        syntax,
        word: ref.word,
        ...(ref.documentUri !== undefined ? { character: ref.character } : {}),
        ...(tagIndex !== undefined ? { index: { tagIndex } } : {}),
      });
    } catch (err) {
      // 抽取异常在 `extract()` 里就是网关路径的失败点；这里只记录，按「无画像」处理，
      // 让原函数自己再试一次（它的失败日志才是用户看到的权威原因）。
      opts.logger?.warn('persist.profile.extract_failed', {
        file: ref.relPath,
        symbol: ref.word ?? '',
        error: errorText(err),
      });
      return { profile: null, pre: null };
    }
    if (ctx === null || ctx.codeBody === null) return { profile: null, pre: null };

    const glossary = typeof opts.glossary === 'function' ? opts.glossary(ref) : opts.glossary;
    const glossaryV = glossaryVersions.get(glossary) ?? glossaryVersion([...glossary]);
    glossaryVersions.set(glossary, glossaryV);
    // 角色进画像的 projectCtxVersion：与 `core/explain.ts` 的 `computeContentKey` 同一个
    // 派生函数，否则「查」与「写」算出的 key 不同（见 `ProfileBuilderOptions.moduleRoleFor`）。
    const role = opts.moduleRoleFor?.(ref) ?? null;
    const profile: HoverContentProfile = {
      relPath: ctx.relPath,
      name: ctx.name,
      // 02 §2.2：qual_name 含自身；缺失时给 null 让 `content-store` 走 '!'‖name 回退。
      qualName: ctx.enclosingContext === GLOBAL_CONTEXT ? null : `${ctx.enclosingContext}::${ctx.name}`,
      signature: ctx.signature,
      body: ctx.codeBody,
      lang,
      kind: ctx.kind,
      line: ref.line,
      glossaryVersion: glossaryV,
      projectCtxVersion: projectCtxVersionWith(PROJECT_CTX_VERSION, role),
      ...(ref.documentUri === undefined ? {} : {
        explanationIdentity: memoryKeyOf(ref),
      }),
    };
    // 画像与预抽取是同一次 `extractSymbol` 的两个用途；这里把同一份 ctx 一起带出，
    // 供缓存未命中时 `explain()` 复用。`tagIndexPath` 记录本次抽取所用索引的身份
    // （`opts.tagIndex` 缺省时为 null），供 `isReusableContext` 与 `explain()` 侧比对。
    return { profile, pre: { ctx, tagIndexPath: tagIndex?.tagsPath ?? null } };
  };
}

/** `extract.ts` 的全局上下文占位值（与 `explain.ts` 的 `GLOBAL_CONTEXT` 同值同义）。 */
const GLOBAL_CONTEXT = '全局';

/** L0 的正文键：`core/llm/schema.ts` 的 L0 字段名。 */
const L0_FIELD = 'text';

/** 术语脚注在 payload 里的键名。 */
const TERMS_FIELD = 'terms';

/**
 * 符号定位置信度在 payload 里的键名。
 *
 * 为什么单独落一格而不是从画像补：`confidence` 是**抽取**的产物（ERROR 子树是否落在
 * 符号行范围内），它不进 `HoverContentProfile`（画像只用于算缓存键，加字段会改键口径）。
 * 若不落库，命中持久缓存的那一层就只剩正文，卡片上那句「⚠️ 符号位置可能识别有误」会在
 * 重启后消失——于是同一个符号「第一次悬停有警告、关掉重开就没了」，比从不显示更糟。
 *
 * 只存 `low`、不存 `high`：缺省即等价于 `high`（不渲染提示），多写一格 `"high"` 只是
 * 让每行多几个字节，且让读侧把「有值」再判一遍。`encodeConfidence` 因此只在 `low` 时
 * 返回字符串，其余一律 null（= 不写这一格）。
 */
const CONFIDENCE_FIELD = 'confidence';

/**
 * clangd 校验过的真定义位置在 payload 里的键名。
 *
 * 为什么也要落库：`definition` 与 `confidence` 一样**不是画像的一部分**（画像只算缓存键），
 * 而悬停命中持久缓存时根本不会走到 `createL0L1Explainer` 那次定义探测——不落库的话，
 * 同一个符号「本次会话有『定义』这一行、重启编辑器后就只剩一句话」，用户会以为跳转
 * 功能时有时无。缓存键已经含 `body_hash`，文件改过就是另一个键，因此这里存的位置
 * 与刚探测到的那份等价，不存在「指向已经挪走的代码」。
 *
 * 编成 JSON 字符串的理由与 `TERMS_FIELD` 相同：payload 契约是 `Record<string, string>`，
 * 为一个可选格改契约会让所有读写方一起承担迁移风险。
 */
const DEFINITION_FIELD = 'definition';


/** 单条术语的渲染形态（与 `HoverCached.terms` 的元素同型，起短名避免到处写长类型）。 */
type HoverTerm = { term: string; oneLine: string; analogy: string };

/**
 * 术语 → payload 里的一格 **JSON 字符串**。
 *
 * 为什么是字符串而不是原生数组：`content-store` 的 payload 契约是
 * `Record<string, string>`，而 `narrowPayload` 遇到任何非字符串字段值会把**整条记录**
 * 判成坏行（等价于未命中）。为一个可选的脚注字段改掉这个契约，会让所有层、所有读写方
 * 一起承担迁移风险（旧库读不了、`narrowPayload` 的语义也要重写）；编码成字符串则
 * 旧库照读、新库只是多一格，正文键的读写路径一个字节都没动。
 *
 * 缺省与空数组都返回 null（= 不写这一格）：「有术语但为空」与「没有术语」对渲染层
 * 完全等价（`termFootnotes([])` 与不调用它输出相同），写成 `"[]"` 只会让库里的行
 * 多几个字节，并让读侧把「空」当成「有值」再解析一遍。
 */
function encodeTerms(terms: HoverCached['terms']): string | null {
  if (terms === undefined || terms.length === 0) return null;
  // 显式挑三个字段再序列化：元素类型上只有这三个，但多写一层映射能让「将来有人给
  // 元素挂别的属性」时仍只落库渲染层认识的形状。字符串本身不做任何 trim / 格式化——
  // 脚注文本必须与首次会话内存里的那份逐字节相同。
  return JSON.stringify(terms.map((t) => ({ term: t.term, oneLine: t.oneLine, analogy: t.analogy })));
}

/**
 * payload 里的一格 → 术语数组；任何不合预期都返回 undefined（= 无术语）。
 *
 * **绝不因为术语坏了让整条缓存失效**：正文是完好的，用户不该为一条坏脚注重算一次
 * 网关请求。所以这里只 warn（每种坏形态一条，带原因）并丢弃术语，正文照常命中。
 *
 * 元素形状不对时**整组丢弃**而不是逐条过滤：同一份正文的脚注要么齐全、要么没有；
 * 只留半组会让「首次看到 2 条、重启后看到 1 条」这种不稳定状态静默出现，比没有脚注
 * 更难排查。
 *
 * 缺键（改版前写的旧行）与空数组都直接返回 undefined，**不 warn**：前者是正常历史
 * 数据，后者是我们自己不会写出的等价形态，两者都不是「坏数据」。
 */
function decodeTerms(
  raw: string | undefined,
  layer: 'L0' | 'L1',
  logger: Logger | undefined,
): HoverCached['terms'] {
  if (raw === undefined) return undefined;
  const drop = (reason: string): undefined => {
    logger?.warn('persist.cache.terms_dropped', { layer, reason });
    return undefined;
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return drop('invalid_json');
  }
  if (!Array.isArray(parsed)) return drop('not_array');
  if (parsed.length === 0) return undefined;
  const out: HoverTerm[] = [];
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return drop('bad_element');
    const { term, oneLine, analogy } = item as Record<string, unknown>;
    if (typeof term !== 'string' || typeof oneLine !== 'string' || typeof analogy !== 'string') {
      return drop('bad_element');
    }
    out.push({ term, oneLine, analogy });
  }
  return out;
}

/** 读侧的术语格 → 可直接展开进 `HoverCached` 的片段（无术语时是空对象）。 */
function termsField(
  payload: Record<string, string>,
  layer: 'L0' | 'L1',
  logger: Logger | undefined,
): { terms?: HoverCached['terms'] } {
  const terms = decodeTerms(payload[TERMS_FIELD], layer, logger);
  return terms === undefined ? {} : { terms };
}

/**
 * 置信度 → payload 里的一格字符串；只有 `'low'` 落格，其余返回 null（不写）。
 *
 * 为什么只存 `low`：`high` 与「没有该字段」在语义上完全等价（渲染层 `isLowConfidence`
 * 对缺省/`'high'`/`null` 一律返回 false，不提示），存 `"high"` 只是让每行多几个字节。
 * 与 `encodeTerms` 的「空不落格」同一取舍：不写出「等价于缺省」的值，库里的行更干净，
 * 读侧也只需认 `'low'` 一种有效值。
 */
function encodeConfidence(confidence: HoverCached['confidence']): string | null {
  return confidence === 'low' ? 'low' : null;
}

/**
 * payload 的一格 → 置信度；任何不是恰好 `'low'` 的值都返回 undefined（= 无置信度）。
 *
 * 容错口径与 `decodeTerms` 一致：坏值**绝不**让整条缓存失效（正文完好，用户不该为了一格
 * 置信度重算一次网关请求），正文照常命中。区别在于这里**不 warn**：`confidence` 只有
 * `'low'` 一个有效值，读到 `"maybe"` 这种值最可能的来源是别的版本/手改，丢弃它等价于
 * 「这个符号不可信这条信息缺失」，不损失正确性（不会因为缺了提示就说谎），也不该在每次
 * 命中都刷一条日志。缺键（改版前写的旧行）同样直接返回 undefined，不 warn。
 */
function decodeConfidence(raw: string | undefined): HoverCached['confidence'] {
  return raw === 'low' ? 'low' : undefined;
}

/** 读侧的置信度格 → 可直接展开进 `HoverCached` 的片段（无置信度时是空对象）。 */
function confidenceField(payload: Record<string, string>): { confidence?: HoverCached['confidence'] } {
  const confidence = decodeConfidence(payload[CONFIDENCE_FIELD]);
  return confidence === undefined ? {} : { confidence };
}

/** 真定义位置的渲染形态（与 `HoverCached.definition` 同型）。 */
type HoverDefinition = NonNullable<HoverCached['definition']>;

/** 真定义位置 → payload 里的一格 JSON；缺省 / `null` 返回 null（不写这一格）。 */
function encodeDefinition(definition: HoverCached['definition']): string | null {
  if (definition === undefined || definition === null) return null;
  // 只落渲染层认识的三个键（`uri` 是宿主拼好的 `file:` 地址，不含 `#L`）。
  return JSON.stringify({ path: definition.path, line: definition.line, uri: definition.uri });
}

/**
 * payload 的一格 → 真定义位置；任何不合预期都返回 undefined（= 无定义），**绝不**让整条
 * 缓存失效——理由与 `decodeTerms` 相同：正文是完好的，不该为一格位置重算一次网关请求。
 *
 * 与 `decodeConfidence` 的区别是这里会 warn：坏掉的 `definition` 意味着跳转链接丢失，
 * 比「置信度提示没出来」更值得排查；但同样只在真的读到坏值时才记，缺键（旧行）不记。
 */
function decodeDefinition(
  raw: string | undefined,
  layer: 'L0' | 'L1',
  logger: Logger | undefined,
): HoverCached['definition'] {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger?.warn('persist.cache.definition_dropped', { layer, reason: 'invalid_json' });
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    logger?.warn('persist.cache.definition_dropped', { layer, reason: 'not_object' });
    return undefined;
  }
  const { path, line, uri } = parsed as Record<string, unknown>;
  if (typeof path !== 'string' || typeof uri !== 'string' || typeof line !== 'number' || !Number.isInteger(line)) {
    logger?.warn('persist.cache.definition_dropped', { layer, reason: 'bad_fields' });
    return undefined;
  }
  // 渲染层会直接把这个 `uri` 拼进 markdown 链接目标，历史行也可能来自旧版本。空串会渲染成
  // 一个不可点的链接，非 `file:` 目标（`http:`、`command:`）则会被 VS Code 当成外部链接
  // 打开——都不是「定义在哪」该表达的东西。行号同理：0 或负数指向不了任何行。
  // 校验放在这里而不是渲染层：坏值只该丢这一格，卡片与正文照常显示。
  if (uri === '' || !uri.startsWith('file:') || path === '' || line < 1) {
    logger?.warn('persist.cache.definition_dropped', { layer, reason: 'bad_range' });
    return undefined;
  }
  const definition: HoverDefinition = { path, line, uri };
  return definition;
}

/** 读侧的定义格 → 可直接展开进 `HoverCached` 的片段（无定义时是空对象）。 */
function definitionField(
  payload: Record<string, string>,
  layer: 'L0' | 'L1',
  logger: Logger | undefined,
): { definition?: HoverCached['definition'] } {
  const definition = decodeDefinition(payload[DEFINITION_FIELD], layer, logger);
  return definition === undefined ? {} : { definition };
}

/**
 * 把一次成功的 `HoverCached` 转成落库的 payload；该层为空时返回 null。
 *
 * 正文键（L0 的 `text`、L1 的 `what`/`why`）**原样**拷贝：它们是「写进去再读出来必须
 * 逐字节相同」的约束所在（`payload` 的契约），任何 trim / 格式化都会让命中缓存的内容
 * 与首次生成的不一致。术语与置信度只**追加**各自一格，不动已有键。
 */
function payloadOf(result: HoverCached, layer: 'L0' | 'L1'): Record<string, string> | null {
  let body: Record<string, string> | null;
  if (layer === 'L0') {
    const text = result.l0;
    body = typeof text === 'string' && text !== '' ? { [L0_FIELD]: text } : null;
  } else {
    const l1 = result.l1;
    body = l1 === null || l1.what === '' || l1.why === ''
      ? null
      : { what: l1.what, why: l1.why };
  }
  if (body === null) return null;
  const terms = encodeTerms(result.terms);
  const confidence = encodeConfidence(result.confidence);
  const definition = encodeDefinition(result.definition);
  // 可选格各自「有值才追加」，正文键永远不动：`terms` / `confidence` / `definition` 都走
  // 「返回 null 即不写」的同一条规则，避免库里出现空值格。
  let payload = body;
  if (terms !== null) payload = { ...payload, [TERMS_FIELD]: terms };
  if (confidence !== null) payload = { ...payload, [CONFIDENCE_FIELD]: confidence };
  if (definition !== null) payload = { ...payload, [DEFINITION_FIELD]: definition };
  return payload;
}

/**
 * 持久命中 → `HoverCached`。
 *
 * `kindLabel` / `kind` / `signature` 是**符号**的事实而不是这一层内容的一部分，所以
 * 从画像补回来；否则命中持久缓存的卡片会比命中内存 LRU 的少一个副标题词。
 * `terms` 则是这一层内容的一部分，随 payload 落库、在这里读回（`decodeTerms`）。
 * `confidence` 同理落库读回（`decodeConfidence`）：它是抽取的产物、不在画像里，若不随
 * payload 往返，「⚠️ 符号位置可能识别有误」这条警告会在重启后消失。
 * `definition`（真定义位置）同样落库读回（`decodeDefinition`）：持久命中根本不会走定义
 * 探测，不随 payload 往返的话，重启后卡片上就没有可点的「定义」了。
 * 内容为空（库里存了空串 / 缺字段）时返回 null，让调用方当作未命中继续走网关——
 * 半条记录冒充命中会让用户看到一张没有正文的卡片。
 */
function hitToHoverCached(
  hit: PersistHit,
  layer: 'L0' | 'L1',
  profile: HoverContentProfile,
  logger: Logger | undefined,
): HoverCached | null {
  const facts = {
    kindLabel: KIND_NOUNS[profile.kind] ?? null,
    kind: profile.kind,
    signature: profile.signature,
  };
  if (layer === 'L0') {
    const text = hit.payload[L0_FIELD];
    if (typeof text !== 'string' || text === '') return null;
    return {
      l0: text, l1: null, ...facts,
      ...termsField(hit.payload, layer, logger),
      ...confidenceField(hit.payload),
      ...definitionField(hit.payload, layer, logger),
    };
  }
  const what = hit.payload['what'];
  const why = hit.payload['why'];
  if (typeof what !== 'string' || typeof why !== 'string' || what === '' || why === '') return null;
  return {
    l0: null, l1: { what, why }, ...facts,
    ...termsField(hit.payload, layer, logger),
    ...confidenceField(hit.payload),
    ...definitionField(hit.payload, layer, logger),
  };
}

export interface WrapExplainOptions {
  /** `createHoverExplainer` 返回的原函数（含预算 / 去重 / 超时 / 网关全部逻辑）。 */
  original: HoverProviderDeps['explain'];
  /** `openPersistCache` 的返回值。 */
  pages: PersistLookup;
  /** `createHoverProfileOf` 的返回值。 */
  profileOf: HoverProfileOf;
  logger?: Logger;
}

/**
 * `original` 的扩展形状：多认一个「预抽取结果」实参。
 *
 * `createHoverExplainer`（经 `adapters.ts` 的 `createL0L1Explainer`）返回的函数接受第 4
 * 个参数；而 `HoverProviderDeps['explain']` 的公开契约只有三参。本层只在自己多传一个
 * 实参时按这个更宽的形状调用它——即使某个实现忽略该实参，也只是省不到那次 parse，
 * 不影响正确性（JS 忽略多余实参是安全的）。
 */
type ReusableExplain = (
  ref: SymbolRef,
  layer: 'L0' | 'L1',
  signal: AbortSignal,
  pre: PreExtractedContext,
) => Promise<HoverCached>;

/**
 * 在悬停 `explain` 外面包一层持久缓存。
 *
 * 顺序（与任务要求逐条对应）：
 * 1. 内存 LRU 已经由 **core 内部**（`resolveContentHover` 的 `decide()`）先查过，
 *    命中时不会调用到这里，所以本层天然排在它后面；
 * 2. 查持久缓存，命中直接返回——**不调 `original`**，因此不产生网关请求、不记预算
 *    （预算判定与记账都在 `original` 内部，跳过它等于同时跳过两者）；
 * 3. 未命中才调 `original`，成功后把这一层回写持久缓存。回写只写成功的那一层：
 *    失败的层写空记录会让下一次被判成假命中；
 *    内存 LRU 的回写由 core 在 `resolveContentHover` 里完成，本层不重复写。
 *
 * 预算 / 去重 / 超时：本层**不改** `original` 的任何行为，只决定「是否调用它」。
 * 命中持久缓存时开销为零，与内存命中同等待遇——这正是「不花钱的命中」。
 */
export function wrapExplainWithPersist(opts: WrapExplainOptions): HoverProviderDeps['explain'] {
  return async (ref, layer, signal) => {
    // 持久缓存不可用（库打开失败 / 已 dispose）时**完全直通**：连画像都不构建，
    // 保证「降级后」的悬停与没有这层包装时逐字节相同，也不让失败的库拖慢热路径。
    if (!opts.pages.enabled()) return opts.original(ref, layer, signal);

    const page: 0 | 1 = layer === 'L0' ? 0 : 1;
    const detail = layer === 'L0' ? 'brief' : 'full';

    let profile: HoverContentProfile | null = null;
    // 画像那次抽取的产物：缓存未命中时交给 `original` 复用，省掉它内部再 parse 一次。
    let pre: PreExtractedContext | null = null;
    try {
      const built = await opts.profileOf(ref, detail);
      profile = built.profile;
      pre = built.pre;
    } catch (err) {
      // 画像构建失败只意味着「这次没有持久缓存」，不能影响悬停本身。
      opts.logger?.warn('persist.profile.failed', { file: ref.relPath, error: errorText(err) });
    }

    if (profile !== null) {
      const hit = opts.pages.get(profile, page);
      const cached = hit === null ? null : hitToHoverCached(hit, layer, profile, opts.logger);
      if (cached !== null) {
        opts.logger?.debug('hover.persist-hit', { file: ref.relPath, symbol: profile.name, layer });
        return cached;
      }
    }

    // 把预抽取结果作为 `original` 的第 4 个参数传下去（`adapters.ts` 的
    // `createL0L1Explainer` 认这个槽位；其它实现忽略多余实参，行为不变）。
    // **只在未命中时传**：命中缓存根本不会调到 `original`，也就没有这次复用的意义。
    // `pre.ctx` 与本次 `(ref, detail)` 同源，`explain()` 内部还会再校验一次身份。
    const result = pre === null
      ? await opts.original(ref, layer, signal)
      : await (opts.original as ReusableExplain)(ref, layer, signal, pre);
    const payload = payloadOf(result, layer);
    if (profile !== null && payload !== null) {
      try {
        opts.pages.put(profile, page, payload);
      } catch (err) {
        // `put` 自己已经吞掉库错误；这里兜的是注入实现的意外抛错（例如测试替身）。
        opts.logger?.warn('persist.put_failed', { file: ref.relPath, error: errorText(err) });
      }
    }
    return result;
  };
}
