/**
 * 悬停状态机与填充门控的纯逻辑（`03` §2.5 的 S0/S1/S2/S4）。
 *
 * 为什么单拆一个文件：`03` §1.4 要求 `HoverProvider` 里「没有一行判断逻辑是不可测的」。
 * 本文件不 import vscode（`src/core/**` 的硬约束，见 `m1-contracts.md` §0.1），
 * 因此「先查缓存、未命中发请求、超时给短块、取消保留 L1」全部能在纯 Node 下单测。
 * `src/vscode/hover.ts` 只做翻译与装配。
 *
 * 与派单接口的差异（交付报告里列为待裁定）：
 * - `DecideInput` 多一个必填字段 `enabledLanguages`：第 2 条判定（语言白名单）没有
 *   别的数据来源，派单给出的字段表漏了它。
 * - `HoverViewModel` / `RenderOptions` **直接 import** `core/render.ts`，不另立一份
 *   结构镜像（两份定义会漂移；派单也允许 `import type` 引用）。`renderHoverModel`
 *   自身则在 `hover.ts` 里被**延迟 import**：`render.ts` 的 value 导入只有 vscode 侧需要，
 *   core 只吃类型。
 * - `HoverProviderDeps` 也定义在这里：它全是纯函数与纯数据，`hover.ts` 的 120 行
 *   硬上限不允许再摊一份类型定义。`hover.ts` 只保留带 `vscode.Disposable` 的句柄。
 */

import type { HoverSettings } from './config.ts';
import type { BudgetDecision } from './budget.ts';
import { budgetBlockedMessage } from './budget-port.ts';
import type { BudgetGuard } from './budget-port.ts';
import type { Logger } from './log.ts';
import { ALLOWED_COMMANDS, LOW_CONFIDENCE_NOTE, definitionMarkdown, isLowConfidence, sanitizeModelText } from './render.ts';
import type { HoverViewModel, RenderOptions } from './render.ts';
import type { SymbolKind, SymbolRef } from './types.ts';

/* ------------------------------------------------------------------ */
/* 一、S0/S1/S2 状态机（03 §2.5）                                       */
/* ------------------------------------------------------------------ */

/** 网关的四种状态（`03` §6.2 / §6.4 的状态矩阵）。 */
export type GatewayState = 'online' | 'degraded' | 'offline' | 'authError';

/** 本次悬停停在状态机的哪一步（`03` §2.5 的 S0–S2，外加额度护栏的 `budget`）。 */
export type HoverStage =
  | 'skeleton'
  | 'cache'
  | 'network'
  | 'timeout'
  | 'offline'
  | 'no-symbol'
  /**
   * 日/月额度已用完：**不请求**，只允许展示缓存（`05` §7.2 表格「超限只允许缓存命中」）。
   * 单独一个 stage 而不是复用 `offline`：两者对用户是不同的事（一个是「额度没了，
   * 明天再来」，一个是「网络/网关坏了」），卡片文案与可采取的动作都不同。
   */
  | 'budget';

/** 进程内镜像里一条缓存内容（`03` §2.5 S1 的 ② 命中结果）。 */
export interface HoverCached {
  l0: string | null;
  l1: { what: string; why: string } | null;
  /** 符号种类的中文标签（`03` §2.5 的 `函数 · 文件:行`）；取不到为 null/缺省 */
  kindLabel?: string | null;
  /**
   * 原始符号种类（`SymbolKind`）。与 `kindLabel` 是同一件事的两种形态：`kindLabel`
   * 给副标题直接显示，`kind` 给需要**语义**而非措辞的消费者（预置问题规则、面板副标题）。
   * 只由 `adapters.ts` 的 `toHoverCached` 从 `ExplainResult.ctx.kind` 填入；缺省即未知。
   */
  kind?: SymbolKind;
  /**
   * 定义点的签名文本（`SymbolContext.signature`）。悬停卡片生成时顺手拿到，随链接带给
   * 面板：`presetInputOf` 用它解析 `paramNames` / `returnType`（见 `core/signature.ts`）。
   * 缺省即拿不到，不解析。
   */
  signature?: string | null;
  /**
   * clangd 校验过的真定义位置（`path` + `line` + 完整 `file:` `uri`，不含 `#L`）。
   *
   * 与 `kind` / `signature` 同属**符号级**事实、与「哪一层内容」无关：由 `adapters.ts`
   * 的 `toHoverCached` 在成功时从定义探测结果填入，随镜像与层合并一起传递。缺省即
   * 「不知道定义在哪」，渲染层据此不画定义行（比画一个指错地方的链接安全）。
   */
  definition?: { path: string; line: number; uri: string } | null;
  /**
   * 符号定位置信度（`SymbolContext.confidence`）。与 `kind` / `signature` 同属**符号级**
   * 事实、与「哪一层内容」无关：由 `adapters.ts` 的 `toHoverCached` 从 `ExplainResult.ctx`
   * 填入，悬停/面板共用同一份镜像时随命中一起带出。
   *
   * 为什么必须随内容一起存：这是 `low` 唯一能真正到达读者的来源——符号块是抽取前同步
   * 返回的，拿不到它；内容块是抽取之后才有的，`ctx.confidence` 此刻就在手上。缺省即未知，
   * 按 `high` 处理（不渲染提示）。
   */
  confidence?: 'high' | 'low';
  /**
   * 本层正文用到的术语（`ExplainResult.layer.terms` 的 id 对照术语表后的形态）。
   *
   * 存「渲染层准备好的形态」（`oneLine`）而不是 id 列表：术语表在进程内只读一份，
   * 但 `HoverCached` 会跨悬停复用，再拿 id 去查意味着镜像的消费者也要持有术语表；
   * 转一次存下来，渲染层直接喂给 `termFootnotes` 即可。
   * 只由 `adapters.ts` 的 `toHoverCached` 填入；缺省即「这一层没有可标注的术语」。
   */
  terms?: readonly { term: string; oneLine: string; analogy: string }[];
}

/** 状态机判定结果。`reason` 供日志用：英文 key + 中文句子。 */
export interface HoverDecision {
  stage: HoverStage;
  /** 是否应该发起网关请求 */
  shouldRequest: boolean;
  /** 命中缓存时要展示的内容；没有则 null */
  cached: HoverCached | null;
  /**
   * 额度判定结果：stage 为 `'budget'` 时是触发拒绝的那个 `BudgetDecision`，
   * 其余情形可能有一个**允许**的判定（用于给后台 L1 复用，见调用方）。
   *
   * 为什么把整个判定带出来而不是只带一个布尔：卡片要显示「还剩多少 / 多久后重置」，
   * 而 `decide` 已经在内部问过额度——再让调用方问第二次会得到两次可能不同的判定。
   */
  budget?: Pick<BudgetDecision, 'reason' | 'remainingDay' | 'remainingMonth' | 'resetInMs'>;
  /** 给调用方的说明，用于日志（英文 key，中文句子） */
  reason: string;
}

/** `decide` 的输入。全部是纯数据，不含 vscode 类型。 */
export interface DecideInput {
  enabled: boolean;
  /** 语言白名单（`hoverAi.enabledLanguages`，`03` §7.2） */
  enabledLanguages: readonly string[];
  languageId: string;
  word: string | null;
  cancelled: boolean;
  /** 同一符号 1.5s 内是否已发过请求（`03` §2.5 的全局交互闸，U2） */
  recentlyRequested: boolean;
  /** 全局在途交互请求数（上限 2，`03` §5.4） */
  inflightCount: number;
  /** 进程内镜像的命中结果 */
  memoryHit: HoverCached | null;
  /** 网关状态 */
  gateway: GatewayState;
  /** 是否有令牌 */
  hasToken: boolean;
  /**
   * 配额护栏（可选）。缺省为 `null` 表示**不做额度判定**——只有「没有接线的旧调用方」
   * 才会是 null；生产路径由 `extension.ts` 注入真实的 `BudgetGuard`。
   *
   * 放在 `decide` 的输入里而不是让调用方在 `resolveContentHover` 外面判：额度判定
   * 必须排在「缓存命中之后、真正发请求之前」这一精确位置（`05` §7.2「超限只允许
   * 缓存命中」）。放在外面判就分不清这次是缓存命中（应当放行）还是真打网关。
   */
  budget: BudgetGuard | null;
}

/** 交互路径的全局在途上限（`03` §5.4：≥2 时本次不发，返回命中内容或 undefined）。 */
export const MAX_INFLIGHT_REQUESTS = 2;

/** 同一符号的去重窗口（`03` §5.4 的 U2，1.5s；不是预热的 1.1s）。 */
export const SAME_SYMBOL_DEDUPE_MS = 1500;

/**
 * S0/S1/S2 的判定（`03` §2.5）。优先级严格按派单的 11 条，逐条标注。
 *
 * 一个必须写在代码里的结论：第 8 条「在途 ≥2」**既不请求也不排队**。
 * 排队的代价是用户早已不看这个符号了请求才发出（`03` §2.5 原话：
 * 「宁可不响应，不可排队」）。
 */
export function decide(input: DecideInput): HoverDecision {
  const no = (
    stage: HoverStage,
    reason: string,
    cached: HoverCached | null = null,
  ): HoverDecision => ({ stage, shouldRequest: false, cached, reason });

  // 1. 扩展关闭。provider 正常不会被注册（C-7），但状态机必须能表达这一幕。
  if (!input.enabled) {
    return no('no-symbol', 's0.disabled: 悬停解释已关闭（hoverAi.enabled=false），不响应');
  }

  // 2. 语言不在白名单。
  if (!input.enabledLanguages.includes(input.languageId)) {
    return no('no-symbol', `s0.language: 语言 ${input.languageId} 不在 enabledLanguages 内，不响应`);
  }

  // 3. 光标处取不到单词（空白/注释/字符串内）。
  if (input.word === null || input.word === '') {
    return no('no-symbol', 's0.no-word: 光标处没有可识别的单词，不响应');
  }

  // 4. 本次悬停已被取消。
  if (input.cancelled) return no('no-symbol', 's0.cancelled: 本次悬停已被取消，不响应');

  // 5. 没有令牌。03 §6.4 第一行要求显示「未配置令牌」引导卡，因此不发请求。
  //    若内存镜像里恰好有旧内容，仍把它带出去：那是本地既得的事实，展示它不撒谎；
  //    由调用方决定先显示缓存还是引导卡（交付报告的待裁定项）。
  if (!input.hasToken) {
    return no('offline', 's0.no-token: 未配置网关令牌，不发起请求', input.memoryHit);
  }

  // 6. 鉴权失败。同 §6.4：显示鉴权失败与设置链接，不发请求。
  if (input.gateway === 'authError') {
    return no('offline', 's0.auth-error: 网关鉴权失败，不发起请求', input.memoryHit);
  }

  // 7. 进程内镜像命中。`03` §2.5 S1 的 ② 命中等价于内容缓存命中，直接返回。
  if (input.memoryHit !== null) {
    return no('cache', 's1.cache: 进程内镜像命中，直接返回缓存内容', input.memoryHit);
  }

  // 8. 全局在途已达上限：不请求、不排队。下面的 memoryHit 分支实际到不了
  //    （第 7 条已返回），保留它是为了让本条与派单原文逐字对应。
  if (input.inflightCount >= MAX_INFLIGHT_REQUESTS) {
    return no(
      input.memoryHit !== null ? 'cache' : 'skeleton',
      's0.inflight-limit: 全局在途交互请求已达上限 2，本次不发起也不排队',
      input.memoryHit,
    );
  }

  // 9. 同一符号 1.5s 内已发过：复用已在途的 promise，不新发。
  if (input.recentlyRequested) {
    return no('network', 's0.dedupe: 同一符号 1.5s 内已发过请求，复用已在途的 promise');
  }

  // 10. 网关离线：只走缓存（`03` §6.2「退避期间只走缓存」）。
  if (input.gateway === 'offline') {
    return no('offline', 's0.offline: 网关离线，只走缓存，不发起请求');
  }

  // 10.5 配额护栏（`05` §7.2 表格「超出后只允许缓存命中」）：排在离线之后、发请求之前。
  //      放在这里而不是更早，是因为上面每一条「不请求」的路径都已经不需要花钱；
  //      放在 `degraded/online` 分支之前，是因为这两条才是真正要打网关的分支。
  //      缓存命中的情形在第 7 条就返回了，根本走不到这里——这正是「超限只允许缓存
  //      命中」的落点：命中缓存的悬停不受额度影响，未命中的才会在这里被拦下。
  if (input.budget !== null) {
    const verdict = input.budget.check('interactive');
    if (!verdict.allowed) {
      return {
        ...no(
          'budget',
          `budget.${verdict.reason ?? 'blocked'}: 额度已用完，不发起请求（只允许缓存命中）`,
        ),
        budget: verdict,
      };
    }
  }

  // 11. 其余：骨架块 + 发请求（`degraded` 与 `online` 走同一条超时路径，§6.2）。
  return {
    stage: 'skeleton',
    shouldRequest: true,
    cached: null,
    reason: 's2.request: 未命中缓存，发起 L0 请求',
  };
}

/**
 * `03` §2.5 S4 的取消语义：L0 可 abort，L1 必须保留。
 *
 * L1 保留的理由（`01` §6.2 / `03` §2.5 S4）：L1 是**第二次悬停**要用的内容，
 * 用户移开光标不代表不想要 L1。L1 不等 L0，L0 被 abort 时 L1 的 controller 不受影响。
 */
export function shouldAbortOnCancel(layer: 'L0' | 'L1'): boolean {
  return layer === 'L0';
}

/**
 * 超时短块（`03` §2.5 S2，2.5s 到点）的文案。
 *
 * 必须**自包含**：带符号名与 `relPath:line`。因为 E2 若实测为「累加」语义，
 * 它会和骨架块并存；若为「替换」语义，它会覆盖骨架块——两种都要能单独读懂。
 * 措辞用「正在生成」（`01` §6.5 的产品口径），不用「正在解释」「加载中」。
 */
export function timeoutMessage(symbolName: string, relPath: string, line: number): string {
  return `${symbolName} · ${relPath}:${line}：AI 解释正在生成，可点击下方「重试」再取一次。`;
}

/* ------------------------------------------------------------------ */
/* 二、交互闸：1.5s 去重 + 全局并发 2（03 §5.4 / U2）                   */
/* ------------------------------------------------------------------ */

/** 闸门的只读快照，交给 `decide` 的两个字段来源。 */
export interface GateSnapshot {
  recentlyRequested: boolean;
  inflightCount: number;
}

/** 进程内交互闸。并发上限 2，超限**不排队**；同符号 1.5s 内复用已有 promise。 */
export interface InteractionGate {
  readonly inflightCount: number;
  /** 上一次真正开始计算的符号（`03` §8.2 扫描模式的判据来源） */
  readonly last: { at: number; key: string } | null;
  snapshot(key: string, at: number): GateSnapshot;
  /** 1.5s 窗口内的 promise（在途或已完成）；没有则 `undefined` */
  recent(key: string, at: number): Promise<HoverCached> | undefined;
  /** 登记一次请求；超并发上限返回 `null`（调用方不排队、直接放弃） */
  run(key: string, at: number, task: () => Promise<HoverCached>): Promise<HoverCached> | null;
  clear(): void;
}

/**
 * 全局交互闸（`03` §5.4 的 U2）。
 *
 * 三个数不要混：1.5s 是**同一符号**的去重窗口；2 是**全局在途**上限；
 * 1.1s 是预热发号间隔（S5），与交互路径无关。
 */
export function createInteractionGate(
  opts: { maxInflight?: number; windowMs?: number } = {},
): InteractionGate {
  const maxInflight = opts.maxInflight ?? MAX_INFLIGHT_REQUESTS;
  const windowMs = opts.windowMs ?? SAME_SYMBOL_DEDUPE_MS;
  const recent = new Map<string, { p: Promise<HoverCached>; at: number }>();
  let inflight = 0;
  let last: { at: number; key: string } | null = null;

  const entry = (key: string, at: number): { p: Promise<HoverCached> } | undefined => {
    const hit = recent.get(key);
    if (hit === undefined) return undefined;
    // 只保留窗口内的条目；过期条目顺手清掉，不让 Map 无限增长。
    if (at - hit.at >= windowMs) {
      recent.delete(key);
      return undefined;
    }
    return hit;
  };

  return {
    get inflightCount() {
      return inflight;
    },
    get last() {
      return last;
    },
    snapshot: (key, at) => ({ recentlyRequested: entry(key, at) !== undefined, inflightCount: inflight }),
    recent: (key, at) => entry(key, at)?.p,
    run: (key, at, task) => {
      if (inflight >= maxInflight) return null;
      inflight += 1;
      last = { at, key };
      const p = task().finally(() => {
        inflight -= 1;
      });
      recent.set(key, { p, at });
      return p;
    },
    clear: () => {
      recent.clear();
      inflight = 0;
      last = null;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 三、anchorKey 小 LRU（03 §3.3 / REVIEW §5.2）                        */
/* ------------------------------------------------------------------ */

/**
 * 锚点身份（不是符号身份）：同一个符号在不同行、不同编辑版本下是不同的 anchor。
 * 口径逐字照 `03` §3.3，`documentVersion` 进 anchorKey，但**不进** content_key（C-8）。
 */
export function anchorKeyOf(
  uri: string,
  line: number,
  startCharacter: number,
  endCharacter: number,
  documentVersion: number,
): string {
  return `${uri}|${line}|${startCharacter}-${endCharacter}|${documentVersion}`;
}

/** 小 LRU 的最小接口，容量 8–16（`03` §3.3）。 */
export interface AnchorLru {
  get(key: string): SymbolRef | undefined;
  set(key: string, ref: SymbolRef): void;
  clear(): void;
  readonly size: number;
}

/**
 * 按容量淘汰最旧条目。**不做基于时间的过期**：时间阈值正是原方案出错的地方
 * （`03` §3.3 的 K19）。写入点由调用方保证是 `provideHover` 返回前。
 */
export function createAnchorLru(capacity = 16): AnchorLru {
  const map = new Map<string, SymbolRef>();
  return {
    get: (key) => map.get(key),
    set: (key, ref) => {
      // 先删后插：重写同一 key 时让它排到最新，避免被误当成最旧淘汰。
      map.delete(key);
      map.set(key, ref);
      while (map.size > capacity) {
        const oldest = map.keys().next();
        if (oldest.done === true) break;
        map.delete(oldest.value);
      }
    },
    clear: () => map.clear(),
    get size() {
      return map.size;
    },
  };
}

/** 同一个文档、源码快照、符号位置及解释配置才能复用。 */
export function memoryKeyOf(ref: SymbolRef): string {
  return JSON.stringify([
    ref.documentUri ?? ref.relPath,
    ref.documentRevision ?? ref.documentVersion,
    ref.line, ref.character, ref.word, ref.cacheScope ?? '',
  ]);
}

/**
 * 从共享内存里取某一层（`hover` 与面板共用同一份镜像时，面板的 L0/L1 入口用）。
 *
 * 为什么单独抽出来而不是让面板复用 {@link resolveContentHover}：那条路还带交互闸、
 * 硬超时、离线块、后台 L1 等悬停专属语义，面板要的是「给我这一层，失败我自己翻成
 * `failed`」。这里只做「按层取」，判断留给调用方。
 *
 * 缺该层时的两种情形都返回 `null`（视为未命中）：
 * - 键根本不在镜像里；
 * - 键在，但正好是「另一层的半条记录」——`hover` 先写 `{ l0, l1: null }`，后台 L1
 *   成功后再合并成完整的一条，所以「命中但该层为 null」必须继续去打网关，不能拿
 *   半条记录冒充命中（否则面板 L1 永远显示失败）。
 *
 * 返回值刻意只带一层（另一层置 null）：面板按层请求、按层渲染，把另一层也带出去会
 * 让「L0 请求却拿到了 L1」这类串层错误无迹可寻。
 *
 * **但 `kind` / `kindLabel` / `signature` / `terms` 必须一起带出去**：它们描述的是
 * **符号**而不是某一层，与「按层渲染」不冲突。早先这里只返回 `{ l0, l1 }`，导致
 * 「先悬停、再开面板」时面板拿到正文却没有术语脚注、副标题也退回「符号」——悬停侧存
 * 进镜像时写得好好的字段被出口处吞掉了。2026-11-29 实测：镜像里
 * `{l0, kind, signature, terms}` 齐全，`layerFromMemory` 返回 `{l0, l1:null}`。
 */
export function layerFromMemory(
  memory: MemoryLike,
  key: string,
  layer: 'L0' | 'L1',
): HoverCached | null {
  const hit = memory.get(key);
  if (hit === undefined) return null;
  // 符号级字段（与层无关）随命中一起带出；用条件展开而不是赋 undefined，
  // 保证「镜像里本来就没有」与「有但为 null」两种形态不被出口处改写。
  const carried = {
    ...(hit.kindLabel !== undefined ? { kindLabel: hit.kindLabel } : {}),
    ...(hit.kind !== undefined ? { kind: hit.kind } : {}),
    ...(hit.signature !== undefined ? { signature: hit.signature } : {}),
    // 定义位置同样是符号级事实：面板与二次悬停要能画「定义」链接，出口处不能吞掉它。
    ...(hit.definition !== undefined ? { definition: hit.definition } : {}),
    // `confidence` 与 `kind` 同一口径：符号级事实，随「按层取回」一起带出，否则面板/
    // 二次悬停会把「这个符号定位不可信」这条已经在镜像里的事实丢掉。
    ...(hit.confidence !== undefined ? { confidence: hit.confidence } : {}),
    ...(hit.terms !== undefined ? { terms: hit.terms } : {}),
  };
  if (layer === 'L0') return hit.l0 === null ? null : { ...carried, l0: hit.l0, l1: null };
  return hit.l1 === null ? null : { ...carried, l0: null, l1: hit.l1 };
}

/**
 * 把一次**成功**的单层结果合并进共享内存（保留另一层与 `kindLabel`）。
 *
 * 合并而不是覆盖，是 `hover` 的 L0/L1 异步到达顺序决定的：L0 先落、后台 L1 后落，
 * 两次写入必须各自只动自己那一层。面板侧同理——它一次只请求一层。
 *
 * 该层为空（`null`）时**不写**：一次网络失败不该把镜像里早已存在的另一层或旧值冲掉，
 * 也避免「请求失败 → 写入空记录 → 下一次命中被判成已缓存」的假命中。
 */
export function mergeLayerIntoMemory(
  memory: MemoryLike,
  key: string,
  layer: 'L0' | 'L1',
  result: HoverCached,
): void {
  const prev = memory.get(key);
  const base: HoverCached = prev ?? { l0: null, l1: null };
  // `kind` / `signature` 与**符号**同源，两层的取值必然一致；后到的那层没带时沿用
  // 先到的那层已写入的值（后台 L1 常常不带 kind，不能把它冲成 undefined）。
  const carried: Pick<HoverCached, 'kind' | 'signature' | 'definition' | 'terms' | 'confidence'> = {};
  const kind = result.kind ?? base.kind;
  const signature = result.signature ?? base.signature;
  if (kind !== undefined) carried.kind = kind;
  if (signature !== undefined) carried.signature = signature;
  // `definition` 与 `signature` 同口径：后到的那层没带（常见于后台 L1 的探测超时）
  // 时沿用先到层已经写过的值，不能把它冲成 undefined——那会让定义行在第二次悬停时消失。
  const definition = result.definition ?? base.definition;
  if (definition !== undefined) carried.definition = definition;
  // `confidence` 与 `kind` 同源、与「哪一层」无关：两层取值必然一致，后到的那层没带时
  // 沿用先到的那层已写入的值（理由同 `signature`——不能把已渲染过的 `low` 冲成 undefined）。
  const confidence = result.confidence ?? base.confidence;
  if (confidence !== undefined) carried.confidence = confidence;
  // 术语优先保留先到的那层：它可能已渲染给用户看过，第二次写入换掉会让同一符号的
  // 脚注在两次悬停之间跳变。只有先到的那层没带术语时才用这次的。
  const terms = base.terms ?? result.terms;
  if (terms !== undefined) carried.terms = terms;
  if (layer === 'L0') {
    if (result.l0 === null) return;
    memory.set(key, { ...base, ...carried, l0: result.l0 });
    return;
  }
  if (result.l1 === null) return;
  memory.set(key, { ...base, ...carried, l1: result.l1 });
}

/**
 * 是否该为本次悬停登记后台 L1（`03` §8.2 第 6 条的「扫描模式」）。
 * 扫描模式 = 两次悬停间隔 < 1.5s 且不是同一符号；此时只发 L0，不发 L1。
 */
export function shouldStartL1(
  previous: { at: number; key: string } | null,
  currentKey: string,
  now: number,
  windowMs: number = SAME_SYMBOL_DEDUPE_MS,
): boolean {
  if (previous === null) return true;
  if (previous.key === currentKey) return true;
  return now - previous.at >= windowMs;
}

/* ------------------------------------------------------------------ */
/* 四、渲染模型与内容编排（core/render.ts 的结构镜像）                  */
/* ------------------------------------------------------------------ */

/** 渲染链接类型取自 `core/render.ts` 的模型字段（唯一来源，不重复定义）。 */
export type RenderLink = HoverViewModel['links'][number];

/**
 * 悬停卡片链接携带的符号身份（`command:` URI 的参数，纯数据）。
 *
 * 为什么必须带：卡片是「为某个符号生成的」，而用户点链接时编辑器光标可能早就移走、
 * 甚至不在任何符号上。命令若只读光标，就会打开别的符号，或直接弹「光标处没有可展示
 * 的符号」——用户明明正看着这个符号的卡片。所以身份随链接走，点击瞬间的光标不参与。
 *
 * 字段取最小集合：`relPath` + `line` + `name` 足以还原面板标识（`symbolId` 只由
 * 前两者中的路径与名字组成，见 `PanelSymbol` 的裁定）与定位。
 *
 * `kind` / `signature` 是**可选**的附加事实（2026-11-29 补，见 §67.3）：卡片生成时
 * 悬停侧本来就从 `ExplainResult.ctx` 拿到了它们，若不带，面板预置问题的六条规则里
 * 只有一条能命中。两者都**不进 `symbolId` 公式**——身份仍只看路径与名字，否则从
 * 「有 kind 的链接」与「没 kind 的光标」打开同一符号会得到两个 id。
 */
export interface HoverLinkSymbol {
  relPath: string;
  line: number;
  name: string;
  documentUri?: string;
  documentRevision?: string;
  documentVersion?: number;
  character?: number;
  /** 符号种类（`core/types.ts` 的 `SymbolKind`）；老格式链接没有这个字段。 */
  kind?: SymbolKind;
  /** 定义点签名（已剥块注释的原文）；老格式链接没有这个字段。 */
  signature?: string;
}

/**
 * `SymbolKind` 的运行时全集。写成 `Record<SymbolKind, true>` 而不是字符串数组：
 * 联合类型新增一个成员时这里**编译期**就会报缺项，不会悄悄漏掉。
 */
const SYMBOL_KINDS: Readonly<Record<SymbolKind, true>> = Object.freeze({
  function: true,
  method: true,
  class: true,
  struct: true,
  union: true,
  enum: true,
  enumerator: true,
  macro: true,
  constant: true,
  typedef: true,
  field: true,
  namespace: true,
  unknown: true,
});

/** 外部输入里的 kind 是否属于 `SymbolKind`；不是就当没带（链接可能来自旧版本或手改）。 */
function isSymbolKind(value: unknown): value is SymbolKind {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(SYMBOL_KINDS, value);
}

/** `typeof value === 'object' && value !== null` 且不是数组的收窄谓词（与面板协议同口径）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 从 `SymbolRef` 取链接携带的身份；取不到符号名（`word` 为 null 或空）时返回 null。
 *
 * 返回 null 的调用方会渲染成**不带参数**的旧链接：命令退回读光标，与修复前一致。
 * 这是有意的降级——宁可偶尔退回旧行为，也不塞一个空名字让命令去打开一个假符号。
 *
 * `extra` 是卡片生成时手上已有的附加事实（`kind` / `signature`）。只放**确定存在**的
 * 值：缺省就不写字段，链接里不会出现 `kind: undefined` 这类占位。
 */
export function hoverLinkSymbolOf(
  ref: Pick<SymbolRef, 'relPath' | 'line' | 'word' | 'documentUri' | 'documentRevision'> &
    Partial<Pick<SymbolRef, 'character' | 'documentVersion'>>,
  extra: { kind?: SymbolKind; signature?: string | null } = {},
): HoverLinkSymbol | null {
  const name = ref.word ?? '';
  if (name === '') return null;
  const identity: HoverLinkSymbol = { relPath: ref.relPath, line: ref.line, name };
  if (ref.documentUri !== undefined) {
    identity.documentUri = ref.documentUri;
    if (ref.documentRevision !== undefined) identity.documentRevision = ref.documentRevision;
    if (ref.documentVersion !== undefined) identity.documentVersion = ref.documentVersion;
    if (ref.character !== undefined) identity.character = ref.character;
  }
  if (extra.kind !== undefined) identity.kind = extra.kind;
  if (typeof extra.signature === 'string' && extra.signature.trim() !== '') {
    identity.signature = extra.signature;
  }
  return identity;
}

/**
 * 解析 `command:` URI 传回来的参数，还原出符号身份；不合法返回 null。
 *
 * VS Code 把 `?<JSON 数组>` 的每个元素作为一个实参传给命令回调，所以这里看
 * `args[0]`。命令面板触发时 `args` 为空，自然得到 null（退回读光标）。
 * 校验逐字段做、不做类型断言：这是从 URI 来的外部输入，格式不对就当没带。
 *
 * 向后兼容：`kind` / `signature` 是后加的**可选**字段——老格式链接（或用户手改的
 * URI）没有它们时照常解析出 `{relPath, line, name}`，**不抛错**。它们的值不合法时
 * （kind 不在 `SymbolKind` 里、signature 不是字符串）也只是**丢弃该字段**，不连累
 * 整条身份——身份是 relPath + line + name，那三个一直都在。
 */
export function parseHoverLinkSymbol(args: readonly unknown[]): HoverLinkSymbol | null {
  const first = args[0];
  if (!isRecord(first)) return null;
  const relPath = first['relPath'];
  const line = first['line'];
  const name = first['name'];
  if (typeof relPath !== 'string' || relPath === '') return null;
  if (typeof name !== 'string' || name === '') return null;
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) return null;

  const parsed: HoverLinkSymbol = { relPath, line, name };
  const uri = first['documentUri'];
  if (uri !== undefined) {
    if (typeof uri !== 'string' || uri.length === 0) return null;
    parsed.documentUri = uri;
    const revision = first['documentRevision'];
    if (typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision)) parsed.documentRevision = revision;
    const character = first['character'];
    if (typeof character === 'number' && Number.isSafeInteger(character) && character >= 0) parsed.character = character;
    const version = first['documentVersion'];
    if (typeof version === 'number' && Number.isSafeInteger(version) && version >= 0) parsed.documentVersion = version;
  }
  const kind = first['kind'];
  if (isSymbolKind(kind)) parsed.kind = kind;
  const signature = first['signature'];
  if (typeof signature === 'string' && signature.trim() !== '') parsed.signature = signature;
  return parsed;
}

/**
 * 内容块的命令链接（参数由 {@link contentLinks} 按符号现拼）。
 *
 * 顺序与文案对齐 `01` §5.2 的「深入解释 · 调用关系 · 问一个问题」，前面多一条
 * 「打开讲解面板」。**为什么四条的，而设计写三条**：
 *
 * - 设计 `01:772`/`:908` 要求的三条里，`openPanel` 本来**不在**其中——它的位置是
 *   超预算时底部那行灰字（`render.ts` 的 `TRUNCATED_NOTE`）。但那只在「砍过东西」时
 *   才出现；预算充足时用户就没有任何「只是打开面板、不再花钱」的入口。
 * - `openPanel` 恰恰是四条里**最省额度**的一条（不传 `autoLayer`，只显示已有缓存），
 *   而 `explainDeeper` / `showRelations` / `askAbout` 分别会触发 L2 / L3 / L1 请求。
 *   在有配额约束（`hoverAi.dailyCallLimit`）的前提下，保留一个「不花钱」的入口是有
 *   实际价值的，删掉它是净损失。
 * - `askAbout` 是本轮补齐的缺口（§68.1）：它此前从未被渲染，`render.ts` 的
 *   `ALLOWED_COMMANDS` 与 `SHORT_LABELS['hoverAi.askAbout']` 因此是**死条目**。
 * - `editorPanel` 是「把讲解搬到编辑器区」这条需求在悬停卡片上的入口。它不新增
 *   费用：编辑器面板打开时只请求 L0/L1（且已有内容不重发），L2/L3 等用户点分级条。
 *   标签写「编辑器区」而不是「编辑器面板」：与左边的「讲解面板」（= 侧栏）形成
 *   位置对照，读者不用猜哪个是哪个。
 *
 * 渲染层本来就按链接条数自适应（`linkLineCount` / `wrapsLinkLine`：≥3 条且窄窗口
 * 时折 2 行，压缩态回到 1 行），五条不需要改渲染预算。
 */
const CALL_RELATIONS_LINK = { label: '查看调用关系', command: 'hoverAi.showRelations' } as const;

const CONTENT_LINK_SPECS = [
  // 标签用「讲解面板」而不是「打开讲解面板」：几条并排在 500px 悬停框里（`hover.ts`
  // 的 `HOVER_MAX_WIDTH_PX`），省掉「打开」两个字能让链接行更不挤，而含义不变。
  { label: '讲解面板', command: 'hoverAi.openPanel' },
  { label: '编辑器区', command: 'hoverAi.openEditorPanel' },
  { label: '深入解释', command: 'hoverAi.explainDeeper' },
  CALL_RELATIONS_LINK,
  { label: '问一个问题', command: 'hoverAi.askAbout' },
] as const;

/**
 * 内容块的命令链接（`03` §2.5 provider 分工表）。
 *
 * 每条链接的 `args` 都带上**生成这张卡片时的**符号身份，而不是让命令在点击时再读
 * 光标：悬停后用户可能移动光标，卡片也可能仍停在别处（见 `HoverLinkSymbol` 的说明）。
 * 身份取不到时退化为空 `args`，渲染层会拼出不带 `?` 的 URI，命令回到读光标的老路。
 *
 * `extra` 透传卡片生成时已有的 `kind` / `signature`：面板打开后预置问题要用它们
 * （`presetInputOf`），不传的话面板只能退到「基于名字」的一条规则。
 */
export function contentLinks(
  ref: Parameters<typeof hoverLinkSymbolOf>[0],
  extra: { kind?: SymbolKind; signature?: string | null } = {},
): readonly RenderLink[] {
  const identity = hoverLinkSymbolOf(ref, extra);
  return CONTENT_LINK_SPECS.map((spec) => ({
    label: spec.label,
    command: spec.command,
    // 每条链接各自一份数组：`RenderLink.args` 是可变类型，共享同一份会留下被就地修改的隐患。
    args: identity === null ? [] : [identity],
  }));
}

function localCallLinks(ref: SymbolRef): readonly RenderLink[] {
  if (ref.languageId !== 'cpp' && ref.languageId !== 'c') return [];
  const symbol = hoverLinkSymbolOf(ref);
  return symbol === null ? [] : [{ ...CALL_RELATIONS_LINK, args: [symbol] }];
}

/** 未配置令牌 / 鉴权失败时的设置链接（`03` §6.1）。 */
export const SET_TOKEN_LINKS: readonly RenderLink[] = [
  { label: '配置 AI 连接', command: 'hoverAi.configureConnection', args: [] },
];

/** 超时短块的重试链接（U8）。 */
export const RETRY_LINKS: readonly RenderLink[] = [
  { label: '重试', command: 'hoverAi.retryThis', args: [] },
];

/**
 * 额度用完时的「打开面板看缓存」链接。
 *
 * 为什么不复用 `SET_TOKEN_LINKS`：额度用完不是令牌问题，让用户去「设置令牌」只会
 * 把用户引到错误的处置上。这里给的条件是「看已经有缓存的内容」——面板的 L0/L1 会先
 * 命中共享镜像（`adapters.ts` 的 `createL0L1Explainer`），命中时**不发请求**，
 * 于是「额度用完」时点开面板仍可能看到之前生成过的解释，而不是一片空白。
 */
export const BUDGET_LINKS: readonly RenderLink[] = [
  { label: '打开面板看缓存', command: 'hoverAi.openPanel', args: [] },
];

/** 副标题：有种类标签时写成 `函数 · rs_main_thread.cpp:268`，没有时只写位置（`03` §2.5）。 */
export function symbolSubtitle(relPath: string, line: number, kindLabel: string | null): string {
  return kindLabel === null ? `${relPath}:${line}` : `${kindLabel} · ${relPath}:${line}`;
}

/**
 * 符号块的 markdown（`03` §2.5 的 symbolProvider 内容）。
 *
 * 第一块只陈述**恒定事实**：标题、种类/位置、行内定位。绝不能含「正在解释」
 * 「加载中」这类时效性文字——累加语义下删不掉，替换语义下又白闪一次（`03` §2.3）。
 *
 * 第三行有两种形态，互斥：
 * - 手上有**已校验的真定义**（`definition` 非空）→ `[定义：path:line](uri#Lline)`，
 *   这是 clangd 给过的位置，可以照实叫「定义」；
 * - 否则 → `[定位到本行](definitionUri)`，`definitionUri` 由 `definitionUriOf` 拼出，
 *   就是「当前文档 + 当前行」，点了不会离开这一行，所以**不能**叫它「定义在此」
 *   （§74.40）。没有 clangd 时既不知道真定义在哪，就不给一个可能指错的链接。
 *
 * 两种形态都是**一行**：悬停框高度不因是否有定义而变。
 */
export function symbolFactsMarkdown(
  name: string,
  relPath: string,
  line: number,
  definitionUri: string,
  kindLabel: string | null,
  /**
   * 符号定位置信度（`SymbolContext.confidence`），可选。
   *
   * 为什么是可选而不是必填：符号块是 `symbolProvider` **同步**返回的，那一刻还没有
   * 抽取符号（抽取在随后的内容请求里做），拿不到置信度。缺省即「未知」，按不提示处理
   * ——对没有任何依据的符号擅自加一句警告，会把正常的卡片也变成警告。
   *
   * 当前接线状态：真实取值来自**已有抽取结果的复用**——`src/vscode/hover.ts` 用
   * `confidenceFromMemory` 从共享镜像取同一符号的 `HoverCached.confidence`，取不到才
   * 是缺省。内容块那条路径（`contentViewModel` → `renderHoverModel`）一直是完整接通的。
   */
  confidence: 'high' | 'low' | null = null,
  /**
   * clangd 校验过的真定义位置，可选（`HoverCached.definition`）。
   *
   * 与 `confidence` 同源：符号块同步返回时还没有这次悬停的探测结果，能拿到它只有
   * 「同一符号已有抽取结果」这一条路（`hover.ts` 从共享镜像取）。缺省 / `null` 时
   * 第三行退回「定位到本行」，行为与改造前逐字节相同。
   */
  definition: { path: string; line: number; uri: string } | null = null,
): string[] {
  const lines = [
    `**AI 解释** · \`${name}\``,
    symbolSubtitle(relPath, line, kindLabel),
    definition === null
      ? `[定位到本行](${definitionUri})`
      : definitionMarkdown(definition),
  ];
  // 提示行放在三行之后再追加，不改动前三行的内容：既有用例逐字断言了这三行，`high`
  // 或未知时必须一字不多。文案复用渲染层的常量，符号块与内容块的说法不会漂移。
  if (isLowConfidence(confidence)) lines.push(LOW_CONFIDENCE_NOTE);
  return lines;
}

/**
 * 清洗一个待进 hover 的模型文本字段（`03` §3.3）：清洗后为空白则返回 `null`。
 *
 * `renderHoverModel` 拿到的是 `(vm, opt)`、没有命令白名单，所以清洗**只能**在组装层做
 * （见 `render.ts` 的 `sanitizeModelText` 注释）。这里统一走 `ALLOWED_COMMANDS`。
 */
function sanitizeField(text: string): string | null {
  const cleaned = sanitizeModelText(text, ALLOWED_COMMANDS).trim();
  return cleaned === '' ? null : cleaned;
}

/**
 * 把 `HoverViewModel` 里的**模型输出字段**清洗后返回（`03` §3.3 的注入面）。
 *
 * 只动这四个来源：`l0` / `l1.what` / `l1.why` / `footnotes[]`。
 * **不动** `links`（代码构造，不是模型输出）、`title` / `subtitle`（来自 `ref`）。
 * 清洗后为空串的项：`l0` 置 null；`l1` 的 what/why 任一为空则整体置 null；`footnotes`
 * 过滤掉空条目。三个 view model 共用这一处，避免三份清洗逻辑各漂各的。
 */
function sanitizeCachedFields(vm: HoverViewModel): HoverViewModel {
  const l0 = vm.l0 === null ? null : sanitizeField(vm.l0);
  let l1: { what: string; why: string } | null = null;
  if (vm.l1 !== null) {
    const what = sanitizeField(vm.l1.what);
    const why = sanitizeField(vm.l1.why);
    l1 = what === null || why === null ? null : { what, why };
  }
  const footnotes = vm.footnotes
    .map((f) => sanitizeField(f))
    .filter((f): f is string => f !== null);
  return { ...vm, l0, l1, footnotes };
}

/** 内容块模型（`03` §2.5 S2 完成分支）。 */
export function contentViewModel(
  ref: SymbolRef,
  content: HoverCached,
  kindLabel: string | null,
): HoverViewModel {
  return sanitizeCachedFields({
    title: ref.word ?? '',
    subtitle: symbolSubtitle(ref.relPath, ref.line, kindLabel),
    l0: content.l0,
    l1: content.l1,
    footnotes: [],
    // 种别与签名随链接带到面板：预置问题的「返回值 / 参数名」两条规则依赖它们，
    // 而此刻（卡片生成时）是唯一能确定拿到它们的时刻（见 `HoverLinkSymbol`）。
    links: [...contentLinks(ref, { kind: content.kind, signature: content.signature })],
    truncated: false,
    kind: 'content',
    // 置信度随镜像一起带进渲染模型：这是 `low` 真正能到读者眼前的唯一入口（符号块在
    // 抽取前返回、拿不到它）。缺省即未知，`renderContentBlock` 会按 `high` 处理、不提示。
    ...(content.confidence !== undefined ? { confidence: content.confidence } : {}),
    // 签名与定义位置随镜像一起进渲染模型：内容块的顺序是「L0 → 签名 → 真定义」。
    // 用条件展开而不是写 `undefined`，让「镜像里没有」不在 vm 上留下键（深比较不会凭空多字段）。
    ...(content.signature !== undefined ? { signature: content.signature } : {}),
    ...(content.definition !== undefined ? { definition: content.definition } : {}),
    // 只在镜像里真的有术语时才带出去：缺省即「没有可标注的术语」，不塞空数组——
    // 空数组会让渲染层多走一遍 `termFootnotes`，也让「没有」与「有但被裁光」分不清。
    ...(content.terms !== undefined ? { terms: content.terms } : {}),
  });
}

/** 超时短块模型：`kind:'offline'`，自包含文案 + 重试链接（`03` §2.5 S2）。 */
export function timeoutViewModel(ref: SymbolRef): HoverViewModel {
  return sanitizeCachedFields({
    title: ref.word ?? '',
    subtitle: symbolSubtitle(ref.relPath, ref.line, null),
    l0: timeoutMessage(ref.word ?? '', ref.relPath, ref.line),
    l1: null,
    footnotes: [],
    links: [...RETRY_LINKS, ...localCallLinks(ref)],
    truncated: false,
    kind: 'offline',
  });
}

/**
 * 离线 / 未配置令牌 / 鉴权失败的提示块（`03` §6.1 / §6.2 / §6.4）。
 *
 * 命中缓存时优先展示缓存内容（§6.2「命中缓存就显示」）；没有缓存时给出状态说明。
 * 这块必须能单独读懂，因为内容块可能根本不出现。
 */
export function offlineViewModel(
  ref: SymbolRef,
  reason: 'no-token' | 'auth-error' | 'offline',
  cached: HoverCached | null,
): HoverViewModel {
  const hasCached = cached !== null && cached.l0 !== null;
  const notice =
    reason === 'no-token'
      ? 'Hover AI 尚未配置 AI 连接。配置后即可悬停看讲解。'
      : reason === 'auth-error'
        ? 'AI 连接鉴权失败，请检查 Key 或令牌。'
        : hasCached ? 'AI 服务暂时不可用，正在显示上次生成的讲解。' : '本次未能生成讲解。可以重试。';
  // 有缓存时连同它的 kind / signature / confidence 一起带给面板：这些与内容同源，一起带才自洽。
  // `confidence` 尤其不能漏：离线卡展示的是缓存内容，缓存里标了 `low` 就必须照样提示
  // 「符号位置可能识别有误」——换一种卡片形态不该让警告消失。
  const extra = hasCached ? { kind: cached.kind, signature: cached.signature } : {};
  return sanitizeCachedFields({
    title: ref.word ?? '',
    subtitle: symbolSubtitle(ref.relPath, ref.line, null),
    // 有缓存时缓存内容优先（`03` §6.2「命中缓存就显示」），状态说明退成脚注，
    // 两者并存，既不让本地价值丢失，也不让用户误以为网关正常。
    l0: hasCached ? cached.l0 : notice,
    l1: hasCached ? cached.l1 : null,
    footnotes: hasCached ? [notice] : [],
    links:
      reason === 'offline'
        ? [...RETRY_LINKS, ...contentLinks(ref, extra)]
        : [...SET_TOKEN_LINKS, ...(hasCached ? contentLinks(ref, extra) : localCallLinks(ref))],
    truncated: false,
    kind: 'offline',
    // 与 kind / signature 同一口径：有缓存内容就带上它的术语与置信度，没有缓存就不带。
    ...(hasCached && cached.terms !== undefined ? { terms: cached.terms } : {}),
    ...(hasCached && cached.confidence !== undefined ? { confidence: cached.confidence } : {}),
    // 真定义与网关无关：离线时「至少能跳到实现看一眼」比平时更需要，缓存里有就带上。
    ...(hasCached && cached.definition !== undefined ? { definition: cached.definition } : {}),
  });
}

/**
 * 额度用完时的提示块（`05` §7.2 表格「超出后只允许缓存命中」）。
 *
 * 与 {@link offlineViewModel} 同构：有缓存时缓存内容优先、额度说明退成脚注；没有缓存
 * 时整块只有额度说明。`kind:'offline'` 是刻意的——渲染层只有 `symbol` / `content` /
 * `offline` 三种块身份（`core/render.ts`），给额度单开第四种身份要动渲染层与它的
 * 全部测试；而「额度用完」在显示形态上确实是「一块能单独读懂的短提示」，与离线块
 * 完全同构，复用它不损失任何信息。
 *
 * 文案来自 `core/budget-port.ts` 的 `budgetBlockedMessage`：悬停与面板共用同一句，
 * 不会出现「悬停说今日额度、面板说请求失败」这种对同一件事的两种说法。
 */
export function budgetViewModel(
  ref: SymbolRef,
  verdict: Pick<BudgetDecision, 'reason' | 'remainingDay' | 'remainingMonth' | 'resetInMs'>,
  cached: HoverCached | null,
): HoverViewModel {
  const notice = budgetBlockedMessage(verdict);
  const hasCached = cached !== null && cached.l0 !== null;
  // 与 `offlineViewModel` 同一口径：内容与它的符号级事实（kind / signature / confidence）一起带。
  const extra = hasCached ? { kind: cached.kind, signature: cached.signature } : {};
  return sanitizeCachedFields({
    title: ref.word ?? '',
    subtitle: symbolSubtitle(ref.relPath, ref.line, null),
    l0: hasCached ? cached.l0 : notice,
    l1: hasCached ? cached.l1 : null,
    footnotes: hasCached ? [notice] : [],
    links: [...BUDGET_LINKS, ...(hasCached ? contentLinks(ref, extra) : [])],
    truncated: false,
    kind: 'offline',
    // 同 `offlineViewModel`：只有真的展示缓存内容时才带上它的术语与置信度。
    ...(hasCached && cached.terms !== undefined ? { terms: cached.terms } : {}),
    ...(hasCached && cached.confidence !== undefined ? { confidence: cached.confidence } : {}),
    // 同 `offlineViewModel`：真定义不受额度影响，缓存里有就带出去。
    ...(hasCached && cached.definition !== undefined ? { definition: cached.definition } : {}),
  });
}

/* ------------------------------------------------------------------ */
/* 五、内容编排：把 decide 接到 explain 上（03 §2.5 S2）                */
/* ------------------------------------------------------------------ */

/**
 * 进程内镜像的最小接口（`core/cache/memory.ts` 的 `MemoryLru<HoverCached>` 结构兼容）。
 * 只声明用到的方法，`has/delete/clear/stats` 由持有者直接用，不在这里再抄一遍。
 */
export interface MemoryLike {
  get(key: string): HoverCached | undefined;
  set(key: string, value: HoverCached): void;
}

/** 可由调用方注入的 core 可选依赖（缺省时由 vscode 侧构造安全的默认值）。 */
export interface HoverCoreOverrides {
  memory?: MemoryLike;
  gate?: InteractionGate;
  anchors?: AnchorLru;
  explain?: HoverProviderDeps['explain'];
  /**
   * 配额护栏：`decide()` 与 L0/L1 重查都要它。缺省（undefined）表示「调用方没接线」，
   * core 走 `deps.budget ?? null` 的 null 分支，不做额度判定——这是为了不让旧测试
   * 每条构造一个假 Budget；生产路径 `src/extension.ts` 必传。
   */
  budget?: BudgetGuard;
  hasToken?: () => boolean;
  gateway?: () => GatewayState;
}

/**
 * 内容块需要的设置子集。写成 `HoverSettings` 的超集约束而不是复制一份：
 * 调用方可以直接传 `core/config.ts` 的 `HoverSettings`，字段改名时这里会编译失败。
 */
export type HoverSettingsLike = Pick<HoverSettings, 'enabled' | 'enabledLanguages' | 'hardTimeoutMs' | 'hoverMaxLines'>;

/** 编排结果：要渲染的模型 + 这次落到哪一步（日志与测试用）。 */
export interface ContentHoverResult {
  vm: HoverViewModel;
  decision: HoverDecision;
}

/**
 * `explain` 的返回：M3 的 L0 / L1 分开取，L1 可缺省。
 * 结构与 `HoverCached` 相同（外加可选的 `kindLabel`），因此可直接进进程内镜像。
 */
export type ExplainContent = HoverCached;

/**
 * 内容编排的全部依赖。`hover.ts` 只构造它并转交，不做任何判断（`03` §1.4 的硬规则）。
 */
export interface HoverProviderDeps {
  settings: HoverSettingsLike;
  memory: MemoryLike;
  gate: InteractionGate;
  /** 网关状态由状态栏/健康探测写入，这里只读 */
  gateway(): GatewayState;
  /** 是否有令牌；每次悬停现取（用户可能刚设置） */
  hasToken(): boolean;
  /**
   * 发起一次解释。`layer='L0'` 时返回 `{ l0, l1: null }`；
   * `layer='L1'` 时返回 `{ l0: null, l1 }`。实现方包 `core/explain.ts`。
   */
  explain(ref: SymbolRef, layer: 'L0' | 'L1', signal: AbortSignal): Promise<ExplainContent>;
  /**
   * 配额护栏（`05` §7.2）。可选：缺省为 `undefined`，表示这个调用方不做额度判定
   * （只应出现在没有接线的旧调用方/单测里）。生产路径由 `extension.ts` 注入。
   *
   * L0 与 L1 是**两次独立的网关请求**，两次都要在发出去前判额度——只判 L0 会让后台 L1
   * 在额度刚用完的那一刻多发一次，正是护栏要防的口子。
   */
  budget?: BudgetGuard;
  logger: Pick<Logger, 'debug' | 'info' | 'warn'>;
  /** 状态栏提示（可选，离线/鉴权失败时与 `03` §6.2 表格一致） */
  statusBar?: { setState(state: 'offline' | 'auth-error'): void };
  now(): number;
  /** 测试注入缝：默认 `setTimeout`（`03` §2.5 S2 的 `sleep(hardTimeoutMs)`） */
  sleep?(ms: number): Promise<void>;
}

/** 超时哨兵：`Promise.race` 里用来区分「超时」与「正常返回」。 */
const TIMEOUT: unique symbol = Symbol('hover-timeout');

/** 默认睡眠（Node 的 `setTimeout`；core 不依赖 vscode）。 */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // `unref` 避免超时定时器拖住 CLI 退出；扩展宿主里也无需它保活。
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === 'function') t.unref();
  });
}

/** 等待 L0，`hardTimeoutMs` 到点返回超时哨兵（`03` §2.5 S2）。 */
async function withHardTimeout(
  p: Promise<HoverCached>,
  ms: number,
  sleep: (ms: number) => Promise<void>,
): Promise<HoverCached | typeof TIMEOUT> {
  const done: Promise<HoverCached | typeof TIMEOUT> = p.then((v) => v);
  const expired: Promise<typeof TIMEOUT> = sleep(ms).then((): typeof TIMEOUT => TIMEOUT);
  return Promise.race([done, expired]);
}

/**
 * 一次悬停的内容编排（`03` §2.5 S0–S2）。
 *
 * 返回 `null` 表示「本次不给内容块」（provider 返回 `undefined`）：关闭、语言不符、
 * 无单词、已取消、在途超限且无缓存、去重窗口内拿不到 promise。
 * 其余三种形态：缓存块、内容块、超时/离线短块。
 */
export async function resolveContentHover(
  ref: SymbolRef,
  deps: HoverProviderDeps,
  signal: AbortSignal,
): Promise<ContentHoverResult | null> {
  const at = deps.now();
  const key = memoryKeyOf(ref);
  const memoryHit = deps.memory.get(key) ?? null;
  const snap = deps.gate.snapshot(key, at);

  const decision = decide({
    enabled: deps.settings.enabled,
    enabledLanguages: deps.settings.enabledLanguages,
    languageId: ref.languageId,
    word: ref.word,
    cancelled: signal.aborted,
    recentlyRequested: snap.recentlyRequested,
    inflightCount: snap.inflightCount,
    memoryHit,
    gateway: deps.gateway(),
    hasToken: deps.hasToken(),
    budget: deps.budget ?? null,
  });
  deps.logger.debug('hover.decide', { symbol: ref.word, file: ref.relPath, stage: decision.stage, reason: decision.reason });

  switch (decision.stage) {
    case 'no-symbol':
      return null;

    case 'cache': {
      const cached = decision.cached ?? memoryHit;
      if (cached === null) return null;
      return { vm: contentViewModel(ref, cached, cached.kindLabel ?? null), decision };
    }

    case 'offline': {
      // 03 §6.2 的表格：没有令牌 → 未配置令牌；网关鉴权失败 → 鉴权失败。
      if (!deps.hasToken()) deps.statusBar?.setState('offline');
      else if (deps.gateway() === 'authError') deps.statusBar?.setState('auth-error');
      const reason = !deps.hasToken() ? 'no-token' : deps.gateway() === 'authError' ? 'auth-error' : 'offline';
      return { vm: offlineViewModel(ref, reason, decision.cached), decision };
    }

    case 'budget': {
      // 额度用完（05 §7.2）：不请求，只把已知缓存带出去。`decision.budget` 由 `decide`
      // 填入；理论上不会缺（stage 为 'budget' 必然来自那条分支），缺了就给一条通用判定，
      // 保证卡片永远有可读文案而不是空白。
      const verdict = decision.budget ?? { remainingDay: 0, remainingMonth: 0, resetInMs: 0 };
      return { vm: budgetViewModel(ref, verdict, decision.cached ?? memoryHit), decision };
    }

    case 'network': {
      // 去重复用：距离上次请求 1.5s 内，`gate.recent` 必有同一 promise。
      const existing = deps.gate.recent(key, at);
      if (existing === undefined) return null;
      const sleep = deps.sleep ?? defaultSleep;
      const raced = await withHardTimeout(existing, deps.settings.hardTimeoutMs, sleep);
      if (raced === TIMEOUT) {
        return { vm: timeoutViewModel(ref), decision: { ...decision, stage: 'timeout' } };
      }
      return { vm: contentViewModel(ref, raced, raced.kindLabel ?? null), decision };
    }

    case 'skeleton': {
      if (!decision.shouldRequest) return null;
      const sleep = deps.sleep ?? defaultSleep;
      // L0 用调用方的 signal（token 取消即 abort）；L1 在下面用独立 controller（S4）。
      const p = deps.gate.run(key, at, () => deps.explain(ref, 'L0', signal));
      if (p === null) return null; // 在途超限：不排队，直接放弃（03 §2.5 第 8 条）
      let content: HoverCached;
      try {
        const raced = await withHardTimeout(p, deps.settings.hardTimeoutMs, sleep);
        if (raced === TIMEOUT) {
          deps.logger.warn('hover.timeout', { symbol: ref.word, file: ref.relPath, timeoutMs: deps.settings.hardTimeoutMs });
          return { vm: timeoutViewModel(ref), decision: { ...decision, stage: 'timeout' } };
        }
        content = raced;
      } catch (err) {
        // 网关错误不弹通知（03 §6.2）：降级成离线提示块，符号行仍在。
        deps.logger.warn('hover.explain-failed', {
          symbol: ref.word,
          file: ref.relPath,
          error: err instanceof Error ? err.message : String(err),
        });
        return { vm: offlineViewModel(ref, 'offline', null), decision };
      }
      deps.memory.set(key, content);
      // 后台 L1：不触发重渲染（S3），等用户第二次悬停；扫描模式下不发（§8.2 第 6 条）。
      //
      // 额度再判一次：L1 是**第二次真实网关请求**，L0 刚刚记了一笔，此时额度可能正好
      // 用完（例如当日上限 1 次）。不判的话，护栏会在「最后一次允许的 L0」之后仍多发
      // 一次 L1。这里只判不记账——真正的记账在请求器里（它才是「确实发出去」的那一方）。
      const l1Blocked = deps.budget !== undefined && !deps.budget.check('interactive').allowed;
      if (l1Blocked) {
        deps.logger.debug('hover.l1-budget-skip', { symbol: ref.word, file: ref.relPath });
      } else if (shouldStartL1(deps.gate.last, key, deps.now())) {
        const l1 = new AbortController();
        void deps.explain(ref, 'L1', l1.signal).then(
          (l1Content) => {
            if (l1Content.l1 === null) return;
            const prev = deps.memory.get(key);
            // `kindLabel` 两处都有来源：L0 那次和 L1 这次各自从 `ctx.kind` 得出。
            // 优先用**已有的**（prev），因为它已被渲染过一次、用户已经看见；退化到
            // L1 这次的（`l1Content.kindLabel`），因为 L0 超时的那条路根本没拿到 L0
            // 的 kind——早先的写法只保留 prev，等于把 L1 唯一的 kind 也丢了，
            // 用户第二次悬停看到的副标题又从「函数」退回「符号」。
            const kindLabel = prev?.kindLabel ?? l1Content.kindLabel;
            // `kind` / `signature` 同 `kindLabel` 的口径：两处都有来源，优先已渲染过的
            // prev（用户看到的就是它），退化到 L1 这次的。
            const kind = prev?.kind ?? l1Content.kind;
            const signature = prev?.signature ?? l1Content.signature;
            // 定义位置同 `kind` / `signature`：L0 已探测到的那份优先（符号块可能已经
            // 用它画过「定义」链接），L1 没探测到时沿用 prev，不能在这里被冲掉。
            const definition = prev?.definition ?? l1Content.definition;
            // `terms` 与 `kindLabel` 同一理由：prev 的那份已经被渲染、用户已经看过，
            // 换成 L1 这次的会让同一符号的术语脚注在两次悬停之间跳变。只有 prev 完全
            // 没带术语（L0 超时、或该层本来就没有术语）时才用 L1 这次的。
            const terms = prev?.terms ?? l1Content.terms;
            // `confidence` 与 `kind` 同一口径：prev 的那份已经被渲染过（用户看到的就是
            // 它），退化到 L1 这次的。早先只靠 `...prev` 展开保留——prev 没有时 L1 本次
            // 算出的 low 会被直接丢掉，第二次悬停的警告反而消失。
            const confidence = prev?.confidence ?? l1Content.confidence;
            // 基线整段取 `prev`，再按上面的优先级覆盖：新增的符号级字段不必在这里逐项
            // 再列一遍（早先从零构造对象字面量，漏抄的 `confidence` 让「第一次悬停有低
            // 置信度警告、第二次命中缓存就没了」）。
            deps.memory.set(key, {
              ...(prev ?? {}),
              l0: prev?.l0 ?? content.l0,
              l1: l1Content.l1,
              ...(kindLabel !== undefined ? { kindLabel } : {}),
              ...(kind !== undefined ? { kind } : {}),
              ...(signature !== undefined ? { signature } : {}),
              ...(definition !== undefined ? { definition } : {}),
              ...(terms !== undefined ? { terms } : {}),
              ...(confidence !== undefined ? { confidence } : {}),
            });
          },
          (err: unknown) => {
            // 失败静默（S3）；只留 debug 级日志，用户不该知道。
            deps.logger.debug('hover.l1-failed', {
              symbol: ref.word,
              error: err instanceof Error ? err.message : String(err),
            });
          },
        );
      }
      return { vm: contentViewModel(ref, content, content.kindLabel ?? null), decision };
    }

    case 'timeout':
      return { vm: timeoutViewModel(ref), decision };
  }
}
