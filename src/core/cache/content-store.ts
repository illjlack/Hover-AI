/**
 * 持久内容缓存的**纯 core 门面**：把「源码符号 + 层」映射到 `layer_contents` 的一行，
 * 读写都走 `cache/sqlite.ts` 的唯一实现。
 *
 * ## 为什么需要这个模块
 *
 * `cache/sqlite.ts` 已经能读写 `layer_contents`，但悬停路径上没有接持久缓存：
 * 每次重启 VS Code 之后，同一个函数的解释又得重新请求网关（约 1 秒）。用户的核心
 * 用法是「反复读同一个大项目」，这里补的是那层「重启后还在」的能力。
 *
 * ## 为什么只做门面，不做全自动级联写入
 *
 * `layer_contents.symbol_uid` 是 `NOT NULL REFERENCES symbols(uid)`，所以「写一条内容」
 * 必须先保证 `symbols` 里有一行、而 `symbols` 又依赖 `files`、`files` 依赖 `repo`。
 * 那套级联登记已经由 `index/build.ts` 的私有 `ensureRepo` + 建索引流程实现，本模块
 * **不重复实现**，而是定义 `SymbolRegistrar` 由调用方注入：调用方负责让 `symbolUid`
 * 确实存在，本模块只负责内容行。
 *
 * ## 约束
 *
 * - 本文件属于 `src/core/**`：**不得** import `vscode`。
 * - **不得** import `node:sqlite`（`test/unit/architecture.test.ts` 断言它只允许出现在
 *   `cache/sqlite.ts`），这里只调 `./sqlite.ts` 的封装函数。
 * - 缓存是优化：所有错误一律 warn + 返回 null/false，绝不向悬停路径抛错。
 */

import type { DbHandle } from './sqlite.ts';
import { getLayerContent, putLayerContent, recordHit } from './sqlite.ts';
import { bodyHash, contentKey, langFromPath } from './key.ts';
import type { Logger } from '../log.ts';

/**
 * 一条内容在库里的形态（对应 `layer_contents` 的语义分组）。
 *
 * `payload` 是**解压并 JSON 解析后**的对象：L0 用 `text`，L1/L2 用 `{what, why}`。
 * 把「层 → 字段名」的约定留在调用方：本模块不校验某层该有哪几个字段，只保证
 * 「写进去的键值对原样读得回来」——多一层的字段差异不该让缓存代码跟着改。
 *
 * 契约是 `Record<string, string>` 而不是 `Record<string, unknown>`：所有值都必须能
 * 原样编成 JSON 标量，读取侧才敢用 `narrowPayload` 把任何非字符串值判成坏行。结构化
 * 附加数据（例如术语脚注）由调用方自行序列化成**字符串**再放进一格，本模块不认它，
 * 也不为它放宽 `narrowPayload` 的规则——那会让旧库里一条写坏的行整条变成「未命中」。
 */
export interface StoredContent {
  layer: 0 | 1 | 2;
  /** 各层正文。L0 用 `text`；L1 用 what/why，序列化成 {what,why} 的 JSON；L2 同 L1 形态。 */
  payload: Record<string, string>;
  model: string | null;
  promptVersion: number;
  tokensOut: number | null;
  createdAt: number;
}

/**
 * 登记符号：把 (relPath, name, signature, body, layer) 变成 (contentKey, symbolUid)。
 *
 * **调用方负责让 `symbolUid` 真的存在于 `symbols` 表**（例如通过 `index/build.ts`
 * 的建索引流程登记过）。本门面**不写 symbols 行**：级联登记是建索引的职责，缓存层
 * 只在内容行上做增删查，越界写会绕过 uid/body_hash 的唯一口径。
 *
 * 返回 `null` 表示「这个符号还没有登记过」。这是正常状态（用户刚打开一个尚未索引的
 * 文件），不是错误，所以 `put` 遇到它**静默跳过**而不是抛错。
 *
 * `bodyHash` 是 `key.ts:bodyHash(signature, body)` 给出的 32 字符 hex；一起传进来
 * 是为了让登记方与内容键共用同一个体哈希口径，不必自己去调 `key.ts`。
 */
export interface SymbolRegistrar {
  register(input: {
    relPath: string;
    name: string;
    signature: string | null;
    bodyHash: string;
  }): Uint8Array | null;
}

/**
 * 一次查找 / 写入共用的「定位」字段。
 *
 * 字段与 `key.ts` 的 `ContentKeyInput` 一一对应，**少两个**：
 * - `lang` 由本模块从 `relPath` 派生（`langFromPath`），调用方传了也会被覆盖——
 *   语言映射表是 04 §2.2.1 的唯一实现，不能让调用方各传一套；
 * - `ordinal` 恒 0：M1 单文件解析只定位唯一符号，没有全文件符号表，
 *   与 `explain.ts:computeContentKey` 的口径完全一致（见该函数注释 B）。
 *
 * `signature` 允许 `null`：抽取层拿不到签名时传 null，内部按 `''` 参与 key，
 * 与 `explain.ts` 的 `ctx.signature ?? ''` 同义。
 */
export interface ContentLookupInput {
  layer: 0 | 1 | 2;
  promptVersion: number;
  /** 相对工作区根、POSIX 分隔符（R1：key 的 rel_path 段）。 */
  relPath: string;
  /** 含自身；`null` 时 `key.ts` 内部回退成 `'!'‖name`（02 §2.2）。 */
  qualName: string | null;
  name: string;
  signature: string | null;
  /** 原始（未归一化）代码体。归一化由 `key.ts` 负责。 */
  body: string;
  glossaryVersion: number;
  projectCtxVersion: number;
  explanationIdentity?: string;
}

/** 写入的入参：定位字段 + 要落库的内容。 */
export interface ContentPutInput extends ContentLookupInput {
  /** 解压后的正文对象；写入时序列化为 JSON。 */
  payload: Record<string, string>;
  /** 生成用的模型名；`null` 表示未记录（列本身允许 NULL）。 */
  model: string | null;
  tokensOut: number | null;
}

export interface ContentStore {
  /** 按 (layer, relPath, name, signature, body) 查；命中则 recordHit 并返回 payload。 */
  get(input: ContentLookupInput): Record<string, string> | null;
  /** 写入。 registrar 返回 null（符号未登记）时**静默跳过**并返回 false，不抛错。 */
  put(input: ContentPutInput): boolean;
}

/** 内容 store 的依赖。全部可注入，便于测试与宿主替换。 */
export interface ContentStoreOptions {
  db: DbHandle;
  registrar: SymbolRegistrar;
  /** 日志出口。缺省不记：门面不该强求调用方准备 logger。 */
  logger?: Logger;
  /** 时间源（Unix 毫秒）。缺省 `Date.now`；测试注入固定值可断言 `used_at`。 */
  now?: () => number;
  /**
   * 解压钩子。缺省实现只认 `enc === 0`（原始 UTF-8）。
   *
   * 为什么做成可注入：`enc` 1/2/3（gzip/brotli/zstd）本模块**不实现解压**，只返回
   * null 让调用方知道「这条读不了」。将来接上压缩时由宿主传入真正的解压器，
   * 不需要改这里——门面不背压缩依赖（尤其 zstd 要原生模块，CLI 与扩展的加载方式不同）。
   */
  decompress?: (bytes: Uint8Array, enc: number) => string | null;
}

/**
 * `layer_contents.key_version` 的取值。
 *
 * 与 `cache/key.ts` 的 `KEY_VERSION`、`schema.ts` 的 `meta.key_version` 种子同值（当前 2）。
 * `key.ts` 没有导出这个常量（本任务不允许改它），所以这里必须手写一份；改 key 公式时
 * 三处要一起改，否则 `key_version` 列记的版本会和真实 key 口径对不上。
 */
const KEY_VERSION = 2;

/** 32 字符小写 hex 的形状。`Buffer.from(hex, 'hex')` 对非法输入会**静默丢弃**。 */
const HEX_32 = /^[0-9a-f]{32}$/;

/**
 * hex → `Uint8Array`。
 *
 * 必须显式校验：`Buffer.from('zz', 'hex')` 返回空 buffer 而不报错，空 buffer 会让
 * 所有非法 key 撞成同一行（`content_key` 是主键）。`warm/queue.ts` 的 `hexToBlob`
 * 出于同一原因也做校验。
 *
 * `key.ts` 的 `sha256Hex16` 用 `digest().toString('hex')` 输出，Node 保证是**小写**
 * 32 字符，所以这里只接受小写。
 */
function hexToBytes(hex: string): Uint8Array | null {
  if (!HEX_32.test(hex)) return null;
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

/** 时间源缺省值。抽成函数是为了让 `now?` 的默认值在类型上仍是 `() => number`。 */
function defaultNow(): number {
  return Date.now();
}

/** 缺省解压：只处理未压缩内容。其它 enc 返回 null（本模块不解 gzip/brotli/zstd）。 */
function defaultDecompress(bytes: Uint8Array, enc: number): string | null {
  if (enc !== 0) return null;
  return Buffer.from(bytes).toString('utf8');
}

/**
 * 把解析出来的 JSON 收窄成 `Record<string, string>`。
 *
 * 为什么要在读取侧校验：库里可能有历史上写坏的 / 别的版本 prompt 写出的形状
 * （数组、嵌套对象、数字值）。缓存是优化，遇到不合预期的形状只能当作「未命中」，
 * 不能把半个对象交给渲染层、也不能抛错。
 */
function narrowPayload(value: unknown): Record<string, string> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const out: Record<string, string> = {};
  for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
    if (typeof field !== 'string') return null;
    out[key] = field;
  }
  return out;
}

/** 从入参算出 32 字符 hex key；`lang` 不支持时返回 null。 */
function computeKeyHex(input: ContentLookupInput): string | null {
  const lang = langFromPath(input.relPath);
  if (lang === null) return null;
  return contentKey({
    layer: input.layer,
    promptVersion: input.promptVersion,
    lang,
    relPath: input.relPath,
    // 02 §2.2：qual_name 含自身；缺失时交给 key.ts 回退成 '!'‖name。
    qualName: input.qualName,
    name: input.name,
    // M1 单文件解析恒 0，与 explain.ts:computeContentKey 完全一致（该函数注释 B）。
    ordinal: 0,
    // 与 explain.ts 相同地处理“没有签名”：用空串参与归一化。
    signature: input.signature ?? '',
    body: input.body,
    glossaryVersion: input.glossaryVersion,
    projectCtxVersion: input.projectCtxVersion,
    explanationIdentity: input.explanationIdentity,
  });
}

/**
 * 创建内容缓存门面。
 *
 * 两个方法都遵守同一条底线：**任何异常都在这里吞掉**（warn + 返回未命中/失败）。
 * 悬停是前台热路径，缓存库缺表、外键失败、SQLite 忙等情况只能降级成「这次没缓存」，
 * 绝不能因为缓存坏了让解释本身失败。
 */
export function createContentStore(opts: ContentStoreOptions): ContentStore {
  const now = opts.now ?? defaultNow;
  const decompress = opts.decompress ?? defaultDecompress;

  const warn = (event: string, fields: Record<string, unknown>): void => {
    try {
      opts.logger?.warn(event, fields);
    } catch {
      // 日志出口自己坏了也要继续：它不该成为新的失败点。
    }
  };

  return {
    get(input: ContentLookupInput): Record<string, string> | null {
      const hex = computeKeyHex(input);
      // 不支持的语言不进缓存（02 §2.2 的 lang 段无值可填）。
      if (hex === null) return null;
      const bytes = hexToBytes(hex);
      if (bytes === null) {
        // 只可能发生在 key 实现改坏时；按未命中处理，不抛。
        warn('cache.content.get_bad_key', { relPath: input.relPath, key: hex });
        return null;
      }

      try {
        const row = getLayerContent(opts.db, bytes);
        if (row === null) return null;

        // `truncated` / `format_error` 的行不该被当作完整可用内容（02 §1.4）。
        // 它们仍留在库里（后台可以补全覆盖同一个 key），但读取侧不消费。
        if (row.truncated || row.formatError) return null;

        const text = decompress(row.content, row.enc);
        if (text === null) {
          // 本模块不支持该 enc（或注入的解压器也解不了）。静默当未命中：
          // 缓存里有一条读不了的行不是错误，只是这条没用上。
          return null;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          // 内容被截断 / 被外部写坏：当未命中，下次 put 会覆盖同一 key。
          return null;
        }
        const payload = narrowPayload(parsed);
        if (payload === null) return null;

        // 只有确实命中并解出可用内容后才记一次命中：`hits` 回答的是「预热的内容
        // 有没有人真正看到」，读到一条坏行不该算。
        try {
          recordHit(opts.db, bytes, now());
        } catch (cause) {
          // 命中计数失败不影响返回内容（例如行在并发淘汰中被删）。
          warn('cache.content.record_hit_failed', { message: errorText(cause) });
        }
        return payload;
      } catch (cause) {
        warn('cache.content.get_failed', { relPath: input.relPath, message: errorText(cause) });
        return null;
      }
    },

    put(input: ContentPutInput): boolean {
      const hex = computeKeyHex(input);
      // 不支持的语言：不写缓存，也不报错（与 explain.ts 返回 key=null 的语义一致）。
      if (hex === null) return false;
      const bytes = hexToBytes(hex);
      if (bytes === null) {
        warn('cache.content.put_bad_key', { relPath: input.relPath, key: hex });
        return false;
      }

      let symbolUid: Uint8Array | null;
      try {
        symbolUid = opts.registrar.register({
          relPath: input.relPath,
          name: input.name,
          signature: input.signature,
          // 登记方与内容键共用 key.ts 的体哈希口径；这里给 hex 形态。
          bodyHash: bodyHash(input.signature ?? '', input.body),
        });
      } catch (cause) {
        // 登记器自己抛错同样不能影响悬停：当作「这个符号没登记上」。
        warn('cache.content.register_failed', { relPath: input.relPath, message: errorText(cause) });
        return false;
      }
      if (symbolUid === null) {
        // 符号尚未登记：这是正常状态（文件还没索引），静默跳过。
        return false;
      }

      let content: Uint8Array;
      try {
        // 不压缩：enc=0、byte_len 取字节长度。压缩（gzip/brotli/zstd）留待后续，
        // 当前用未压缩换取实现简单——内容多是几十到几百字节的中文 JSON，
        // 库体积的收益远小于引入 zstd 原生依赖的代价。
        content = Uint8Array.from(Buffer.from(JSON.stringify(input.payload), 'utf8'));
      } catch (cause) {
        // 循环引用 / 含非 JSON 可序列化值：调用方给的数据有问题，但不该抛给悬停。
        warn('cache.content.serialize_failed', { relPath: input.relPath, message: errorText(cause) });
        return false;
      }

      try {
        putLayerContent(opts.db, {
          contentKey: bytes,
          symbolUid,
          layer: input.layer,
          content,
          enc: 0,
          byteLen: content.byteLength,
          model: input.model,
          promptVersion: input.promptVersion,
          keyVersion: KEY_VERSION,
          tokensOut: input.tokensOut,
          // 内容在写入前已被调用方验证过 JSON 合法性，所以这两列都传 false。
          truncated: false,
          formatError: false,
          now: now(),
        });
        return true;
      } catch (cause) {
        // 表不存在 / 外键失败（uid 不在 symbols）/ SQLite 异常：一律降级。
        warn('cache.content.put_failed', { relPath: input.relPath, message: errorText(cause) });
        return false;
      }
    },
  };
}

/** 错误对象 → 可记日志的文本。只用于日志字段，不参与逻辑。 */
function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
