/**
 * 追问面板的扩展侧：`WebviewViewProvider` + 消息协议 + 请求编排。
 *
 * 设计出处（逐条在下方标行号）：
 * - `docs/design/03-extension-arch.md` §4.1（第 1356–1447 行）：为什么选 `WebviewView`，
 *   以及 `contributes` 的四条硬约束；
 * - 同文档 §4.2（第 1448–1490 行）：状态传递、`ready` 握手、`show(preserveFocus)`；
 * - 同文档 §4.3（第 1491–1535 行）：面板结构（头部 sticky / 工具行 / L0–L3 / 追问区）；
 * - 同文档 §4.4（第 1536–1601 行）：多轮上下文、`archived`、`bodyHash` 只做标注；
 * - 同文档 §4.5（第 1602–1614 行）：定位用 `showTextDocument` + `revealRange(InCenter)`；
 * - `docs/design/05-engineering.md` §M5（第 261 行）：面板专用 8s 上限 U14。
 *
 * 本文件属于 `src/vscode/**`，允许 import vscode；状态机与消息解析全部在
 * `src/core/panel-model.ts`（纯逻辑、可单测、不 import vscode）。
 *
 * **本文件不碰 `contributes`**（任务硬要求 9）。给后续接线者的约束已在
 * {@link PANEL_VIEW_TYPE} 与 {@link PanelController.resolveWebviewView} 的注释里写明。
 */

import * as vscode from 'vscode';

import { presetsForSymbol } from '../core/prompt/presets.ts';
import type { SearchFilterResult } from '../core/search-filter.ts';
import type { CallUsageInput } from '../core/call-usage.ts';
import type { CodeAnalysisInput, CodeAnalysisResult } from '../core/code-analysis.ts';
import type { SelectionNoteAnchor, SelectionNoteSnapshot, SelectionNotesStore } from '../core/selection-notes.ts';
import type { CallLocation, CallQuerySource, CallRelationships } from './call-hierarchy.ts';
import { toReadingGraph } from '../core/project/graph.ts';
import type { GraphCallSite } from '../core/project/graph.ts';
import type { CallGraphState, CallSectionState } from '../core/panel-model.ts';
import { mayAutoRecommendProposal } from '../core/proposal-query.ts';
import { relativePathOf } from './adapters.ts';

import {
  appendTurn,
  clearChat as clearChatModel,
  initialState,
  layerStateForUnsupported,
  markStopped,
  PANEL_NARROW_BREAKPOINT_PX,
  parseInboundMessage,
  recentTurnsForPrompt,
  SECTION_TITLE,
  setActiveLevel,
  setLayer,
  setPresets,
  switchSymbol,
  toRenderTree,
  type ChatTurn,
  type FollowupSourceLink,
  type LayerState,
  type PanelInboundMessage,
  type PanelLayer,
  type PanelLevel,
  type PanelMode,
  type PanelOutboundMessage,
  type PanelState,
  type PanelSymbol,
  type ProposalItem,
  type ProposalCoverage,
} from '../core/panel-model.ts';

/**
 * 视图 id。必须与 `package.json` 的 `contributes.views['hoverAi-panel-container'][0].id`
 * **逐字符相等**，否则 `registerWebviewViewProvider` 静默不生效（03 §4.1 硬约束 3 的
 * 同一类问题：对不上只会 `warn`）。
 *
 * 容器 id 必须是 `hoverAi-panel-container`（连字符，**不能带点**），依据 03 §4.1
 * 硬约束 1：schema 的 `pattern` 是 `^[a-zA-Z0-9_-]+$`；用点连接会被静默拒绝，
 * 且一条坏描述会让**整个** `viewsContainers` 数组被丢弃（硬约束 2）。
 * 两处描述符都要给 `icon: media/panel.svg`（硬约束 4：schema 必需项）。
 */
export const PANEL_VIEW_TYPE = 'hoverAi-panel' as const;
type PanelViewType = typeof PANEL_VIEW_TYPE;

interface AttachedPanelView {
  view: vscode.WebviewView;
  ready: boolean;
  disposables: vscode.Disposable[];
}

/**
 * 一个**非 WebviewView** 的 webview（编辑器区的 `WebviewPanel`）。
 *
 * 为什么不复用 {@link AttachedPanelView}：那个接口的 `view` 是 `WebviewView`，要调
 * `view.show()` / `view.visible`，两者只存在于侧栏；编辑器面板只有 `webview` 本身。
 * 两者的共同点（`ready` 握手、`postMessage`、消息订阅的释放）收在这里，差异留在
 * 各自的管理方法里。
 */
interface AttachedWebview {
  webview: vscode.Webview;
  ready: boolean;
  disposables: vscode.Disposable[];
}

/**
 * 面板专用请求超时，默认 **8000ms**。
 *
 * **这个 8s 与 hover 的 `hardTimeoutMs=2500` 是两个不同的数，不许互相替代**
 * （05 §M5 第 261 行的 U14 原文：「8s 是面板专用上限……不是 hover 的
 * `hardTimeoutMs=2500`，两个不要混」）。理由是用户主动点击、正文 320/600 汉字，
 * 愿意等；hover 是鼠标悬停，必须快。改这里不影响 hover，反过来也一样。
 */
const DEFAULT_PANEL_TIMEOUT_MS = 8000;
const CODE_ANALYSIS_TIMEOUT_MS = 20_000;

interface CodeAnalysisActions {
  findDefinition?(signal: AbortSignal, rank?: PanelDeps['filterProposals']): Promise<void>;
  navigate?(line: number): Promise<void>;
  retry?(): Promise<void>;
  canShowCalls?(): boolean;
  findCalls?(signal: AbortSignal): Promise<CallRelationships>;
  getCallUsages?(calls: CallRelationships, signal: AbortSignal): Promise<readonly CallUsageInput[]>;
  explainCallUsages?(usages: readonly CallUsageInput[], signal: AbortSignal): Promise<Record<string, string>>;
  ask?(explanation: CodeAnalysisResult, question: string, history: readonly ChatTurn[], signal: AbortSignal):
    Promise<string | { answer: string; links: readonly FollowupSourceLink[] }>;
  openFollowupLink?(id: string): Promise<void>;
}

/** 请求在途时刷新已用时长的间隔（只用于 8s 进度提示，不是超时判定）。 */
const ELAPSED_TICK_MS = 500;

/** 在途请求的通道：层请求按层号去重，追问单独一个键。 */
type RequestChannel = PanelLayer | 'followup';

/**
 * 在途的调用查询。
 *
 * 旧实现只存一个 `AbortController`，于是「在途时又来一次查询」只能靠
 * `this.callRequest !== undefined` 直接丢弃——用户对 B 点的「调用关系」在 A 的请求
 * 回来之前会被静默吃掉。加上 `key` 后就能区分「同一查询的重复点击」（返回）与
 * 「另一个主体的新查询」（抢占：abort 旧的再发新的）。
 */
interface CallRequest {
  controller: AbortController;
  /** 主体 + 文档版本；相同表示同一查询。 */
  key: string;
}

/**
 * 在途请求的表键 = **符号身份 + 通道**。
 *
 * 为什么不能只用通道当键：`inFlight.has(layer)` 的语义是「这个符号的这一层已经在请求」，
 * 但键里不含符号时，它实际表达的是「**任意**符号的这一层已经在请求」——切符号后新符号
 * 的同层请求会被上一符号的残留条目挡掉，而上一符号的请求又已经被 abort、永远不会
 * `endRequest` 删掉这条键，于是这一层对新符号**永远发不出去**（派单缺陷 1 的极端情况）。
 * 加上 `symbolId` 后，键与符号同生命周期：切符号只需 abort 并删掉旧符号的键，
 * 新符号的同层请求天然是一个不同的键。
 *
 * 用 `\u0000` 作分隔：`symbolId` 由 `relPath + name` 派生（`adapters.ts` 的
 * `panelSymbolOf`），不含 NUL，拼接不会与层号或 `followup` 撞键。
 */
function channelKey(symbolId: string, channel: RequestChannel): string {
  return `${symbolId}\u0000${channel}`;
}

/** 一次在途请求的句柄。 */
interface InFlight {
  /** 发起请求时的符号身份。切符号时按它筛出要 abort 的条目，事后也用它判结果是否过期。 */
  symbolId: string;
  controller: AbortController;
  startedAt: number;
}

/**
 * 层标题（用于复制到剪贴板与日志）：**直接复用** `panel-model.ts` 导出的
 * `SECTION_TITLE`，不再在本地抄一份。分区标题与复制文本、`layerTitle()` 必须
 * 同口径，复用一份常量后改文案只需改一个文件。
 */
const LAYER_TITLE: Readonly<Record<PanelLayer, string>> = SECTION_TITLE;

export interface PanelDeps {
  notesChanged?: () => void | Promise<void>;
  onUnpin?: () => void | Promise<void>;
  configureConnection?: () => Promise<void>;
  notes?: Pick<SelectionNotesStore, 'list' | 'save' | 'remove'> & Partial<Pick<SelectionNotesStore, 'syncDocument' | 'trackedDocuments'>>;
  findDefinition?: (symbol: PanelSymbol, signal: AbortSignal, rank?: PanelDeps['filterProposals']) => Promise<void>;
  /**
   * 面板常驻输入框的「查找定义」：按**用户手输的查询**跳转，不依赖编辑器选区。
   *
   * 为什么不复用 `findDefinition`：那条走 `hoverAi.gotoFuzzy`，查询取自活动编辑器
   * 的选区/光标词——面板没选中任何代码时它只会提示「请先选中一个符号」。
   * 这里把查询原样交给扩展层（`gotoDefinitionForQuery`），由它收集候选并 QuickPick。
   *
   * 可选：不传时 webview 仍显示常驻输入框（骨架是固定的），但点击只会有
   * 「当前面板未接入按名字查找定义」的提示——不给旧调用方新增崩溃面。
   */
  findDefinitionInPanel?: (query: string, signal: AbortSignal) => Promise<void>;
  /**
   * 相关跳转输入框的「边输入边搜」：把查询交给扩展层搜一次，候选经
   * `find-proposals` 出站消息推回面板。
   *
   * 返回的句柄用于取消（用户继续输入时 abort 上一次搜索，`runLiveSearch` 据此
   * SIGTERM 子进程）。可选：不传时面板的输入框只保留「按一次查一次」的旧行为。
   */
  findProposals?: (query: string, lockedTargetId?: string) => { abort(): void };
  /** 点了候选列表里的一条：打开该文件并定位。可选，不传时提示未接入。 */
  openProposal?: (targetId: string) => Promise<void>;
  filterProposals?: (query: string, items: readonly ProposalItem[], signal: AbortSignal, searchMetadataOnly?: boolean) => Promise<SearchFilterResult>;
  autoRecommendProposals?: () => boolean;
  /** 深层解释 / 相关调用 / 追问的请求入口（由 extension.ts 注入，内部走 explain / followup） */
  requestLayer: (symbol: PanelSymbol, layer: PanelLayer, signal: AbortSignal) => Promise<LayerState>;
  requestFollowup: (
    symbol: PanelSymbol,
    question: string,
    history: readonly ChatTurn[],
    signal: AbortSignal
  ) => Promise<string>;
  /** 定位到符号（`showTextDocument` + `revealRange(InCenter)`，03 §4.5） */
  locate: (symbol: PanelSymbol) => Promise<void>;
  findCalls?: (symbol: PanelSymbol, signal: AbortSignal) => Promise<CallRelationships>;
  revealCall?: (location: CallLocation, signal: AbortSignal) => Promise<void>;
  /** 写剪贴板 */
  copy: (text: string) => Promise<void>;
  /**
   * 给用户可见的轻量反馈（缺陷 3/4）。
   *
   * 为什么是注入而不是在 `panel.ts` 里直接 `vscode.window.showWarningMessage`：本文件
   * 虽然允许 import vscode（`src/vscode/**` 无禁令），但 `PanelController` 的可测性来自
   * 「除 HTML 渲染与视图操作外不触碰宿主」——本仓库的 `node --test` 没有 VS Code 宿主，
   * 测试里把 `vscode` 解析成空模块桩（`test/unit/panel-wiring.test.ts` 的同一手法）。
   * 直接调 `vscode.window.*` 会让「定位失败要提示」这条逻辑在测试里只能靠猴补丁验证。
   * 注入一个窄接口后，测试直接收集调用即可，扩展侧仍由 `extension.ts` 实现成
   * `vscode.window.*`——架构上「谁认识宿主，谁实现副作用」也更干净。
   *
   * 可选：旧调用方（与既有单测）不传时退化为只记日志，不抛错。
   */
  notify?: (message: string, level: 'info' | 'warning') => void;
  /** 日志 */
  log: (event: string, data?: Record<string, unknown>) => void;
  /** 面板专用超时，默认 8000（05 §M5 的 U14，**不是** hardTimeoutMs） */
  panelTimeoutMs?: number;
  /**
   * 扩展根目录，用于 `localResourceRoots` 与 `webview.asWebviewUri` 拼 `media/panel.*`。
   *
   * 不在派单接口里，但 `registerWebviewViewProvider` 的 provider 拿不到
   * `ExtensionContext`，没有它无法安全限定资源根。接线时传 `context.extensionUri`；
   * 不传时退回「`__dirname/../media`」（打包后 `dist/extension.js` 的上一级即扩展根）。
   */
  extensionUri?: vscode.Uri;
  /**
   * 这个控制器承载的面板区域：侧栏（默认）或编辑器区。
   *
   * 为什么由 deps 而不是每个状态自己决定：同一份 `PanelState` 形状、同一套层请求、
   * 同一份追问历史要同时服务两种承载。差异只有两处——首屏 HTML 的 `data-mode`
   * 与 `PanelState.mode` 的初值（编辑器面板顶部要画分级条、不显示归档区）。
   * 默认 `'sidebar'`，侧栏的行为与引入编辑器面板之前逐字相同。
   */
  mode?: PanelMode;
}

/** 超时哨兵：`Promise.race` 用它区分「真超时」与「请求本身失败」。 */
class PanelTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`面板请求超时（${timeoutMs}ms）`);
    this.name = 'PanelTimeoutError';
  }
}

/** 把任意异常转成一句人话（不弹通知，只写日志与层状态）。 */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 生成随机 nonce。CSP 的 `script-src 'nonce-…'` 只放行带这个 nonce 的脚本，
 * 因此 nonce 必须**每次 resolve 都重新生成**，不能用固定串。
 *
 * 用 `crypto.randomUUID()`（Node 22 / webview 宿主均可用）去掉连字符；
 * 不引第三方库。
 */
function makeNonce(): string {
  return globalThis.crypto.randomUUID().replace(/-/g, '');
}

/**
 * 面板控制器。
 *
 * 两个视图共用一份状态和请求。每个 webview 独立握手，准备好后收到当前状态。
 */
function displayRanking(rows: readonly ProposalItem[], result: SearchFilterResult) {
  const known = new Map(rows.map(row => [row.targetId, row]));
  const chosen = new Set<ProposalItem>();
  for (const { targetId } of result.items) {
    const row = known.get(targetId);
    if (row) chosen.add(row);
  }
  const annotations: Record<string, string> = Object.create(null);
  for (const row of rows) annotations[row.targetId] = chosen.has(row)
    ? (result.reasons?.[row.targetId] ?? 'AI 推荐（未附理由）') : '本地候选 · 未获 AI 推荐';
  return { items: [...chosen, ...rows.filter(row => !chosen.has(row))], annotations };
}

/** Reorder within roles; AI cannot move an occurrence ahead of a definition. */
function displayProposalRanking(rows: readonly ProposalItem[], result: SearchFilterResult, query: string) {
  const { items, annotations } = displayRanking(rows, result);
  const tier = (row: ProposalItem) => row.kind === 'text' ? 3 : row.kind === 'declaration' ? 1 : row.usage ? 2 : 0;
  const name = query.trim();
  const exactLock = / $/u.test(query);
  const foldedName = name.toLowerCase();
  const namePriority = (row: ProposalItem): number => {
    const leaf = row.name.split('::').at(-1) ?? row.name;
    if (row.name === name) return 4;
    if (!exactLock && row.name.toLowerCase() === foldedName) return 3;
    if (leaf === name) return 2;
    return !exactLock && leaf.toLowerCase() === foldedName ? 1 : 0;
  };
  items.sort((a, b) => tier(a) - tier(b) || namePriority(b) - namePriority(a));
  for (const row of rows) if (!result.reasons?.[row.targetId]) delete annotations[row.targetId];
  return {items, annotations};
}

export class PanelController {
  private noteSnapshot: SelectionNoteSnapshot | (() => SelectionNoteSnapshot | undefined) | undefined;
  private notesGeneration = 0;
  /** 供 `contributes.views` 的 `hoverAi-panel` 用；`registerWebviewViewProvider` 需要它。 */
  readonly viewType: typeof PANEL_VIEW_TYPE = PANEL_VIEW_TYPE;

  /**
   * 注册选项。接线方必须这样注册，否则 `retainContextWhenHidden`（03 §4.2 第 2 点）
   * 不生效——它在 `WebviewOptions` 里没有，只能放在注册参数里：
   *
   * ```ts
   * context.subscriptions.push(
   *   vscode.window.registerWebviewViewProvider(panel.viewType, panel, panel.registrationOptions)
   * );
   * ```
   */
  readonly registrationOptions = {
    webviewOptions: { retainContextWhenHidden: true },
  } as const;

  private readonly deps: PanelDeps;
  private readonly timeoutMs: number;
  /**
   * 承载区域。`'editor'` 时 `PanelState.mode` 的初值也是它（`state` 初始化在
   * 构造函数里，所以必须是实例字段而不是局部变量）。
   */
  private readonly mode: PanelMode;

  /** 当前状态。面板关闭不清空（03 §4.4 第 1597 行）。 */
  private state: PanelState;
  private nextCodeAnalysisId = 0;
  private relatedNavigation?: AbortController;
  private relatedFilter?: AbortController;
  private codeAnalysisRequest?: AbortController;
  private codeAnalysisFollowup?: AbortController;
  private codeAnalysisSelection?: string;
  private codeAnalysisSourceUris: readonly string[] = [];
  private codeAnalysisActions: CodeAnalysisActions = {};
  private callRequest?: CallRequest;
  private callUsageRequest?: AbortController;
  private callNavigation?: AbortController;
  /** 在跑的「边输入边搜」。新搜索开始前必须 abort，否则会同时挂多个 ripgrep。 */
  private proposalSearch?: { abort(): void };
  private proposalFilter?: AbortController;
  private definitionSearch?: AbortController;
  private proposalSnapshot?: {
    query: string; items: readonly ProposalItem[]; final?: true; coverage?: ProposalCoverage;
  };
  private suppressProposalAuto = false;
  private callLocations: ReadonlyMap<string, CallLocation> = new Map();

  private readonly views = new Map<PanelViewType, AttachedPanelView>();

  /**
   * 编辑器区的 `WebviewPanel`（最多一个）。侧栏控制器的它恒为 null，
   * 只有 `EditorPanelController` 通过 {@link registerEditorWebview} 挂上来。
   *
   * 为什么和 `views` 分开放：`AttachedPanelView` 需要 `view.show()` / `view.visible`，
   * 编辑器面板没有这两个成员，塞进同一个 Map 会让每条既有路径都要加类型判断。
   * 状态投递仍然只有一份（`pushState` → `post`），两条通道在 `post` 里汇合。
   */
  private editor: AttachedWebview | null = null;
  /** 编辑器面板的宿主句柄。只用于在控制器 `dispose` 时把它一起关掉，避免留下死面板。 */
  private editorPanelHandle: vscode.WebviewPanel | null = null;

  /**
   * 在途请求：`dispose()` 必须全部 abort（任务硬要求 8）。
   *
   * 键是 {@link channelKey} 的「符号身份 + 通道」复合串，不是裸通道号：切符号时按
   * `symbolId` 筛出旧符号的条目 abort 并从表里删掉（见 {@link abortSymbolRequests}），
   * 让新符号的同层请求能重新发出（缺陷 1 的修法要求第 3 条）。
   */
  private readonly inFlight = new Map<string, InFlight>();
  /** 忙闲计时器（仅用于进度提示）。 */
  private elapsedTimer: ReturnType<typeof setInterval> | undefined;
  /**
   * 用户点过「停止」，且还有被 abort 的请求没走完 `finally`。
   *
   * 为什么需要它：`stopAll()` 里 `markStopped()` 把骨架层改成「已停止」是同步的，
   * 但被 abort 的请求会在**之后的微任务**里以 `AbortError` 走 `onRequestFailure`，
   * 把那层再写成 `failed('aborted')`。`endRequest` 在最后一条请求收尾时据此再跑一次
   * `markStopped()`，把迟到的 `aborted` 归一成「已停止」。
   */
  private stopRequested = false;
  /** 最早一条在途请求的开始时间，用作 `busyElapsedMs` 的基准。 */
  private busyStartedAt: number | undefined;
  /** ready 前要补发的「聚焦输入框」请求（`askAbout` 走 `show(false)` 且要用户输入）。 */
  private pendingFocusInput = false;

  private disposed = false;

  constructor(deps: PanelDeps) {
    this.deps = deps;
    this.timeoutMs =
      deps.panelTimeoutMs !== undefined && Number.isFinite(deps.panelTimeoutMs) && deps.panelTimeoutMs > 0
        ? deps.panelTimeoutMs
        : DEFAULT_PANEL_TIMEOUT_MS;
    this.mode = deps.mode ?? 'sidebar';
    // 初始状态用承载区域覆盖 `initialState()` 的默认 `'sidebar'`：编辑器面板的首屏
    // （第一次 `state` 推送之前）就要按编辑器模式渲染，不能先闪一下侧栏布局。
    this.state = this.mode === 'sidebar' ? initialState() : { ...initialState(), mode: this.mode };
  }

  /* ---------------------------------------------------------------- */
  /* 一、WebviewViewProvider（03 §4.2 第 1/2 点）                       */
  /* ---------------------------------------------------------------- */

  resolveWebviewView(
    view: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken,
    viewType: PanelViewType = PANEL_VIEW_TYPE,
  ): void {
    if (this.disposed || this.views.has(viewType)) return;

    const attachment: AttachedPanelView = { view, ready: false, disposables: [] };
    this.views.set(viewType, attachment);
    attachment.disposables.push(
      view.webview.onDidReceiveMessage((raw: unknown) => {
        if (this.views.get(viewType) === attachment) this.onMessage(raw, viewType, attachment);
      }),
      view.onDidDispose(() => this.onViewDisposed(viewType, attachment)),
    );
    if (typeof view.onDidChangeVisibility === 'function') {
      attachment.disposables.push(view.onDidChangeVisibility(() => {
        if (view.visible) {
          if (attachment.ready) this.postToView(view, { type: 'state', payload: this.state });
        } else {
          this.onAnalysisViewsHidden();
        }
      }));
    }
    const mediaUri = this.mediaUri();
    view.webview.options = { enableScripts: true, localResourceRoots: [mediaUri] };
    view.webview.html = this.renderHtml(view.webview, mediaUri, this.mode);
    this.deps.log('panel.resolve', { viewType });
  }

  private onViewDisposed(viewType: PanelViewType, attachment: AttachedPanelView): void {
    if (this.views.get(viewType) !== attachment) return;
    this.views.delete(viewType);
    for (const disposable of attachment.disposables) disposable.dispose();
    if (viewType === PANEL_VIEW_TYPE) this.pendingFocusInput = false;
    this.onAnalysisViewsHidden();
    if (this.views.size === 0 && this.editor === null) this.abortAll();
    this.deps.log('panel.viewDisposed', { viewType });
  }

  /* ---------------------------------------------------------------- */
  /* 二、编辑器面板（WebviewPanel）的挂载点                              */
  /* ---------------------------------------------------------------- */

  /**
   * 把一个新创建的 `WebviewPanel` 挂到控制器上：设资源根、写 HTML、订阅消息与销毁。
   *
   * 由 `src/vscode/editor-panel.ts` 的 `EditorPanelController` 在「当前没有面板」时调用；
   * 面板已挂载时应由调用方复用，不重复调用（这里再防御一次：已挂载就只把面板露出来）。
   *
   * 与侧栏视图的差异只有「谁提供容器」：消息解析（`parseInboundMessage`）、消息分发
   * （`dispatch`）、状态投递（`pushState` → `post`）全部共用，所以编辑器面板里的分级条、
   * 追问、重试、定位行为与侧栏逐字一致。
   *
   * 监听泄漏的防线：消息订阅与销毁订阅都收进 `attachment.disposables`，面板销毁时
   * 由 {@link onEditorDisposed} 逐个 dispose，并从 `editor` 槽位摘掉——回调里再用
   * `this.editor === attachment` 核对一次身份，迟到的消息不会作用到新面板上。
   */
  protected attachEditorWebview(panel: vscode.WebviewPanel, preserveFocus: boolean): void {
    if (this.disposed) {
      // 控制器已释放：调用方刚建出来的面板不能再挂上来（不关掉就会留一块
      // 无人管理、仍能发消息的 webview）。
      panel.dispose();
      return;
    }
    if (this.editor !== null) {
      panel.dispose();
      this.editorPanelHandle?.reveal(undefined, preserveFocus);
      return;
    }
    const attachment: AttachedWebview = { webview: panel.webview, ready: false, disposables: [] };
    this.editor = attachment;
    this.editorPanelHandle = panel;
    attachment.disposables.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => {
        if (this.editor === attachment) this.onMessage(raw, PANEL_VIEW_TYPE, attachment);
      }),
      panel.onDidDispose(() => this.onEditorDisposed(attachment)),
    );
    const mediaUri = this.mediaUri();
    panel.webview.options = { enableScripts: true, localResourceRoots: [mediaUri] };
    panel.webview.html = this.renderHtml(panel.webview, mediaUri, 'editor');
    this.deps.log('panel.editor.resolve', {});
  }

  private onEditorDisposed(attachment: AttachedWebview): void {
    if (this.editor !== attachment) return;
    this.editor = null;
    this.editorPanelHandle = null;
    for (const disposable of attachment.disposables) disposable.dispose();
    attachment.disposables.length = 0;
    this.pendingFocusInput = false;
    // 编辑器面板关闭时侧栏通常根本没解析过，`views.size === 0` 会走到这里：
    // 与侧栏视图销毁同一口径，abort 全部在途请求（`abortAll` 自带幂等）。
    if (this.views.size === 0) this.abortAll();
    this.deps.log('panel.editor.disposed', {});
  }

  /** 编辑器面板是否已挂载（子类用它决定「复用」还是「新建」）。 */
  protected hasEditorWebview(): boolean {
    return this.editor !== null;
  }

  /** 让已有面板可见并（可选）抢焦点。没有面板时是空操作。 */
  protected revealEditor(preserveFocus: boolean): void {
    this.editorPanelHandle?.reveal(undefined, preserveFocus);
  }

  /**
   * 改编辑器面板的标题。面板是「同一块区域」复用的，标题不跟着符号变会让用户
   * 以为切符号没生效（内容已换、头衔仍是上一个符号）。
   */
  protected setEditorTitle(title: string): void {
    if (this.editorPanelHandle !== null) this.editorPanelHandle.title = title;
  }

  /** 控制器是否已 dispose。子类的公开方法用它做早退（`disposed` 本身是私有字段）。 */
  protected isDisposed(): boolean {
    return this.disposed;
  }

  /** 某一层当前是否还是骨架（编辑器面板打开时只请求骨架层，不重发已有内容）。 */
  protected layerIsSkeleton(layer: PanelLayer): boolean {
    return this.state.layers[layer].kind === 'skeleton';
  }

  /**
   * 把顶部分级条拨回第一级「详细解释」（协议 key `L1`；不改层内容、不发请求）。
   *
   * 编辑器面板切符号时用：`switchSymbol` 会把其余分级重置成骨架（旧符号的内容不能
   * 挂到新符号上），如果此时 `activeLevel` 还停在上一个符号选的「相关调用」（`L3`），
   * 正文就只剩 L0（一句话概括）+ 一层没人请求过的骨架——用户看到灰条却不知道要再点一次。
   * 拨回 `L1` 与 `showSymbol` 请求的 L0/L1 对齐，读到的是「有内容的当前级」。
   */
  protected resetActiveLevel(): void {
    this.state = setActiveLevel(this.state, 'L1');
  }

  /** 子类记一条日志。`deps` 是父类私有字段，子类不复制一份注入，统一从这个出口走。 */
  protected log(event: string, data?: Record<string, unknown>): void {
    this.deps.log(event, data);
  }

  private onAnalysisViewsHidden(): void {
    // 编辑器面板也是一块可见承载（侧栏收起时用户可能正看着它）。它没有 `visible`
    // 字段可查，但已经挂载就说明用户主动打开了；宁可让一次背景标签页里的讲解
    // 继续跑完，也不要因为侧栏被收起而把编辑器区的内容截断成「已停止解释」。
    if (this.editor !== null) return;
    if ([...this.views.values()].some(({ view }) => view.visible !== false)) return;
    if (this.codeAnalysisRequest !== undefined) this.endCodeAnalysis('已停止解释。', true);
    this.stopCodeAnalysisFollowup();
    this.cancelCallUsages(true);
    // 候选搜索是子进程：面板全部收起后没人会看结果，留着它只会跑到预算上限。
    this.proposalFilter?.abort();
    this.definitionSearch?.abort();
    this.proposalSnapshot = undefined;
    this.proposalSearch?.abort();
    this.proposalSearch = undefined;
  }

  /* ---------------------------------------------------------------- */
  /* 三、对外方法                                                       */
  /* ---------------------------------------------------------------- */

  /**
   * 打开面板并展示某符号。
   *
   * `preserveFocus=true` 用于 `openPanel`（只「看」，保留编辑器焦点）；
   * `false` 用于 `explainDeeper` / `showRelations` / `askAbout`（后面要读新内容或输入）。
   * 依据 03 §4.2 第 3 点（第 1483–1487 行）。
   *
   * 折叠态处理（03 §4.2 流程图第 1461 行）：`view.visible === false`（被折叠）时
   * 先 `show(true)` 展开，再 `show(preserveFocus)`。
   */
  async showSymbol(
    symbol: PanelSymbol,
    opts: {
      preserveFocus: boolean;
      autoLayer?: PanelLayer;
      showCallRelationships?: boolean;
      /** 预置问题（`core/prompt/presets.ts` 的 `generatePresets` 结果，≤3 条）。 */
      presets?: readonly string[];
      /** 展开后把焦点放进输入框（`askAbout` 用；其它入口不抢焦点）。 */
      focusInput?: boolean;
    }
  ): Promise<void> {
    if (this.disposed || this.isPinned()) return;
    this.resetCodeAnalysis();
    this.enterSymbol(symbol, opts.presets);
    this.deps.log('panel.showSymbol', {
      symbolId: symbol.symbolId,
      preserveFocus: opts.preserveFocus,
      autoLayer: opts.autoLayer ?? null,
    });

    // 打开主视图，左侧同步视图由用户自行打开。
    if (!this.views.has(PANEL_VIEW_TYPE)) {
      await this.focusView();
    }

    this.reveal(opts.preserveFocus);
    if (opts.focusInput === true) {
      if (this.views.get(PANEL_VIEW_TYPE)?.ready) {
        this.post({ type: 'focus-input', presets: [...this.state.presets] });
      } else {
        this.pendingFocusInput = true;
      }
    }
    this.pushState();

    if (opts.autoLayer !== undefined) {
      await this.requestLayer(opts.autoLayer);
    }
    if (opts.showCallRelationships === true && this.state.symbol === symbol) await this.loadCalls();
  }

  /**
   * 「切到这个符号」的全部**本地状态**变更：清选区讲解、`switchSymbol`、按需 abort
   * 旧符号在途请求、重算预置问题。**不发任何 webview 消息、不请求任何层**。
   *
   * 为什么不把它留在 {@link showSymbol} 里：编辑器面板（`src/vscode/editor-panel.ts`
   * 的 `EditorPanelController`）是 `PanelController` 的子类，它的 `showSymbol` 不展开
   * 侧栏视图、而是把状态推给 `WebviewPanel`。两条路径除了「谁来展示」之外这一段完全
   * 相同，抽出来两边共用，改归档/abort/预置口径时只改一处。
   *
   * 返回值：**四层内容被重置**（符号身份变了，或同一符号的源码版本变了）时返回切换
   * 前的符号；否则返回 `null`。编辑器面板用它决定「要不要把分级条拨回第一级
   * （详细解释）」——层内容被清空后，旧符号选中的「深入解释 / 相关调用」会变成没人
   * 请求过的骨架，留着只会让用户看到灰条却不知道要再点一次。
   *
   * 判据必须是 `symbolId` + `revisionChanged`，不能比较符号对象引用：`switchSymbol`
   * 对同一 `symbolId` 也会返回新对象（`{ ...state, symbol: next }`），而调用方
   * 每次悬停都会构造新对象——按引用判会把「同一符号重开」也当成切换，用户刚选的
   * 分级会被无谓拨回。
   */
  protected enterSymbol(symbol: PanelSymbol, presets?: readonly string[]): PanelSymbol | null {
    const previousSymbol = this.state.symbol;
    const previousSymbolId = previousSymbol?.symbolId ?? null;
    const revisionChanged = previousSymbolId === symbol.symbolId && (
      this.state.needsRefresh || previousSymbol?.documentRevision !== symbol.documentRevision
    );
    this.state = switchSymbol(this.state, symbol);
    const switched = previousSymbol !== null
      && (previousSymbol.symbolId !== symbol.symbolId || revisionChanged);
    if (revisionChanged) {
      this.state = { ...this.state, needsRefresh: false, layers: initialState().layers };
    }
    // 缺陷 1：切符号必须 abort 旧符号的全部在途请求。
    //
    // 仅在 `symbolId` 真的变化时才做：`switchSymbol` 对同一 `symbolId` 只更新元数据
    // （`panel-model.ts:161`），此时旧请求的结论对新状态仍然有效，abort 掉会让
    // 「悬停同一符号不同行」这种常见操作平白多一次重请求。唯一判据是
    // `PanelSymbol.symbolId`——任务要求里唯一可靠的符号身份，不做别的推断。
    if (previousSymbolId !== symbol.symbolId || revisionChanged) {
      this.resetCalls();
      const aborted = this.abortSymbolRequests(previousSymbolId);
      if (aborted > 0) {
        this.deps.log('panel.symbolSwitched.abort', { from: previousSymbolId, aborted });
      }
    }
    if (presets !== undefined) {
      this.state = setPresets(this.state, presets);
    } else {
      // 预置问题必须**每次切符号都重算**：`switchSymbol` 把 `presets` 重置成 `[]`
      // （`panel-model.ts` 的实现），不在这里补就永远是空的——`generatePresets`
      // 此前生产零调用方，面板上的「推荐：」一行因此从不出现。
      //
      // 输入只有 `name` 与（可能有的）`kind`：`trap`（来自详细解释层 L1）、`callerCount`
      // （跨文件索引，恒 null）、`returnType` / `paramNames`（要解析签名）此刻都拿
      // 不到。`presetInputOf` 对缺字段一律填 `null`/空数组、不伪造，于是结果退化成
      // 「基于名字和种类的通用问题」，而兜底那条永远存在——不会空一行。
      //
      // 调用方显式传 `opts.presets` 时以它为准（拿到详细解释的 trap 之后再算更贴切的一版）。
      this.state = setPresets(this.state, presetsForSymbol(symbol));
    }
    return switched ? previousSymbol : null;
  }

  async showCodeAnalysis(
    input: Pick<CodeAnalysisInput, 'kind' | 'subtitle'> & { sourceLine?: number },
    sourceUris: readonly string[],
    explain: (signal: AbortSignal, progress: (update: { canShowCalls?: boolean }) => void) => Promise<CodeAnalysisResult>,
    options: { preserveFocus?: boolean; actions?: CodeAnalysisActions; selection?: string; noteAnchor?: SelectionNoteAnchor; noteSnapshot?: SelectionNoteSnapshot | (() => SelectionNoteSnapshot | undefined) } = {},
  ): Promise<void> {
    if (this.disposed || this.isPinned()) return;
    this.resetCodeAnalysis();
    this.resetCalls();
    this.abortSymbolRequests(this.state.symbol?.symbolId ?? null);
    this.pendingFocusInput = false;
    const controller = new AbortController();
    this.codeAnalysisRequest = controller;
    this.codeAnalysisSourceUris = sourceUris;
    this.codeAnalysisSelection = options.selection;
    this.codeAnalysisActions = options.actions ?? {};
    const header = { ...input, id: ++this.nextCodeAnalysisId };
    this.state = { ...this.state, codeAnalysis: { ...header, status: 'loading' } };
    this.noteSnapshot = options.noteSnapshot;
    if (options.noteAnchor !== undefined && this.deps.notes !== undefined) {
      void this.loadSelectionNotes(options.noteAnchor, typeof options.noteSnapshot === 'function' ? undefined : options.noteSnapshot);
    }
    const preserveFocus = options.preserveFocus ?? false;
    if (!this.views.has(PANEL_VIEW_TYPE)) await this.focusView(preserveFocus);
    if (this.codeAnalysisRequest !== controller) return;
    this.reveal(preserveFocus);
    this.pushState();
    try {
      const result = await this.withTimeout(explain(controller.signal, (update) => {
        const review = this.state.codeAnalysis;
        if (this.codeAnalysisRequest !== controller || controller.signal.aborted || review?.id !== header.id) return;
        if (typeof update.canShowCalls !== 'boolean') return;
        this.state = { ...this.state, codeAnalysis: { ...review, canShowCalls: update.canShowCalls } };
        this.pushState();
        if (update.canShowCalls && this.state.incomingCalls === undefined) {
          void this.loadCalls();
        }
      }), controller, CODE_ANALYSIS_TIMEOUT_MS);
      if (this.codeAnalysisRequest === controller) {
        const canAsk = options.actions?.ask !== undefined && (result.reading || result.sections || result.commits?.length);
        this.state = { ...this.state, codeAnalysis: {
          ...header, status: 'ready', ...result, canShowCalls: options.actions?.canShowCalls?.() === true,
          ...(canAsk ? { chat: { turns: [], busy: false } } : {}),
        } };
      }
    } catch (err) {
      if (this.codeAnalysisRequest === controller) {
        this.state = { ...this.state, codeAnalysis: { ...header, status: 'failed', message: this.failureMessage(err),
          canRetry: options.actions?.retry !== undefined, canShowCalls: options.actions?.canShowCalls?.() === true } };
      }
    } finally {
      if (this.codeAnalysisRequest === controller) {
        this.codeAnalysisRequest = undefined;
        this.pushState();
      }
    }
  }

  isPinned(): boolean {
    return this.state.pinned;
  }

  async refreshNotesForDocument(uri: string): Promise<void> {
    const notes = this.state.notes;
    if (notes?.anchor.uri === uri) await this.loadSelectionNotes(notes.anchor);
  }

  private async loadSelectionNotes(anchor: SelectionNoteAnchor, snapshot?: SelectionNoteSnapshot): Promise<void> {
    const store = this.deps.notes;
    if (store === undefined) return;
    const generation = this.notesGeneration;
    this.state = { ...this.state, notes: { anchor, items: [], status: 'loading' } };
    this.pushState();
    try {
      if (snapshot !== undefined) await store.syncDocument?.(snapshot);
      const items = await store.list(anchor);
      if (this.disposed || generation !== this.notesGeneration) return;
      this.state = { ...this.state, notes: { anchor, items, status: 'ready' } };
    } catch (error) {
      if (this.disposed || generation !== this.notesGeneration) return;
      this.state = { ...this.state, notes: { anchor, items: [], status: 'error', error: '读取笔记失败：' + errorText(error) } };
    }
    this.pushState();
  }

  private async changeSelectionNote(message: Extract<PanelInboundMessage, { type: 'save-note' | 'delete-note' }>): Promise<void> {
    const notes = this.state.notes;
    const store = this.deps.notes;
    if (notes === undefined || store === undefined || notes.status === 'loading' || notes.status === 'saving'
      || message.anchorKey !== JSON.stringify([notes.anchor.uri, notes.anchor.startLine, notes.anchor.endLine, notes.anchor.code])) return;
    const existing = message.id === undefined ? undefined : notes.items.find((item) => item.id === message.id);
    // An opaque ID received from an old selection must not edit or delete another selection's note.
    if (message.id !== undefined && existing === undefined) return;
    const generation = this.notesGeneration;
    this.state = { ...this.state, notes: { ...notes, status: 'saving', error: undefined } };
    this.pushState();
    try {
      if (message.type === 'save-note') await store.save(existing?.anchor ?? notes.anchor, message.text, message.id,
        typeof this.noteSnapshot === 'function' ? this.noteSnapshot() : this.noteSnapshot);
      else await store.remove(message.id);
      void Promise.resolve().then(() => this.deps.notesChanged?.())
        .catch((error: unknown) => this.deps.log('notes.refreshTracking.failed', { error: errorText(error) }));
      const items = await store.list(notes.anchor);
      if (this.disposed || generation !== this.notesGeneration) return;
      this.state = { ...this.state, notes: { anchor: notes.anchor, items, status: 'ready' } };
    } catch (error) {
      if (this.disposed || generation !== this.notesGeneration) return;
      this.state = { ...this.state, notes: { ...notes, status: 'error', error: '保存笔记失败：' + errorText(error) } };
    }
    this.pushState();
  }

  private async focusView(preserveFocus = false): Promise<void> {
    try {
      await vscode.commands.executeCommand(`${this.viewType}.focus`, { preserveFocus });
    } catch (err) {
      this.deps.log('panel.focusCommandFailed', { error: errorText(err) });
    }
  }

  protected resetCodeAnalysis(preserveNotes = false): void {
    this.relatedNavigation?.abort();
    this.relatedNavigation = undefined;
    if (!preserveNotes) {
      this.noteSnapshot = undefined;
      this.notesGeneration += 1;
      this.state = { ...this.state, notes: undefined };
    }
    this.codeAnalysisRequest?.abort();
    this.codeAnalysisRequest = undefined;
    this.codeAnalysisFollowup?.abort();
    this.codeAnalysisFollowup = undefined;
    if (!preserveNotes) {
      this.codeAnalysisSelection = undefined;
      this.codeAnalysisSourceUris = [];
      this.codeAnalysisActions = {};
    }
    if (this.state.codeAnalysis !== undefined) {
      this.resetCalls();
      this.state = { ...this.state, codeAnalysis: undefined };
    }
  }

  selectionChanged(selection: string): void {
    if (this.isPinned()) return;
    if (this.codeAnalysisSelection !== undefined && this.codeAnalysisSelection !== selection) this.relatedNavigation?.abort();
    if (this.codeAnalysisSelection !== undefined && this.codeAnalysisSelection !== selection
      && (this.codeAnalysisRequest !== undefined || this.codeAnalysisFollowup !== undefined || this.callUsageRequest !== undefined)) {
      this.endCodeAnalysis('选区已更改，请重新解释。');
    }
  }

  invalidateCodeAnalysis(documentUri: string): void {
    if (!this.codeAnalysisSourceUris.includes(documentUri)) return;
    this.endCodeAnalysis('源码已变更，请重新选择要解释的代码。');
  }

  private endCodeAnalysis(message: string, preserveNotes = false): void {
    const review = this.state.codeAnalysis;
    if (review === undefined) return;
    this.resetCodeAnalysis(preserveNotes);
    this.state = { ...this.state, codeAnalysis: { id: review.id, kind: review.kind, subtitle: review.subtitle,
      sourceLine: review.sourceLine, status: 'failed', message } };
    this.pushState();
  }

  private stopCodeAnalysisFollowup(): void {
    if (this.codeAnalysisFollowup === undefined) return;
    this.codeAnalysisFollowup.abort();
    this.codeAnalysisFollowup = undefined;
    const review = this.state.codeAnalysis;
    if (review?.status !== 'ready' || review.chat === undefined) return;
    this.state = { ...this.state, codeAnalysis: { ...review, chat: {
      ...review.chat, busy: false, error: '已停止回答。',
    } } };
    this.pushState();
  }

  private async askAboutCodeAnalysis(question: string): Promise<void> {
    const review = this.state.codeAnalysis;
    const ask = this.codeAnalysisActions.ask;
    if (review?.status !== 'ready' || review.chat === undefined || ask === undefined || this.codeAnalysisFollowup !== undefined) return;
    const controller = new AbortController();
    this.codeAnalysisFollowup = controller;
    const { turns } = review.chat;
    const { reading, sections } = review;
    this.state = { ...this.state, codeAnalysis: { ...review, chat: { turns, busy: true, pendingQuestion: question } } };
    this.pushState();
    let chat: NonNullable<typeof review.chat>;
    try {
      const result = await this.withTimeout(ask({ reading, sections }, question, recentTurnsForPrompt(turns),
        controller.signal), controller, CODE_ANALYSIS_TIMEOUT_MS);
      const answer = typeof result === 'string' ? result : result.answer;
      const sourceLinks = typeof result === 'string' || review.kind === 'history' ? undefined
        : result.links.filter(({ id }) => /^[A-Za-z0-9_-]{1,128}$/.test(id) && answer.includes(`[[src:${id}]]`));
      chat = { turns: [...turns, { question, answer, at: Date.now(), bodyHash: null,
        ...(sourceLinks?.length ? { sourceLinks } : {}) }], busy: false };
    } catch (err) {
      chat = { turns, busy: false, pendingQuestion: question, error: err instanceof PanelTimeoutError
        ? '追问超时，请重新发送。' : this.failureMessage(err) };
    }
    if (this.codeAnalysisFollowup !== controller) return;
    this.codeAnalysisFollowup = undefined;
    this.state = { ...this.state, codeAnalysis: { ...review, chat } };
    this.pushState();
  }

  private resetRelatedRanking(): void {
    this.relatedFilter?.abort();
    this.relatedFilter = undefined;
    if (this.state.relatedRanking) this.state = { ...this.state, relatedRanking: undefined };
  }

  private resetCalls(): void {
    this.resetRelatedRanking();
    this.cancelCallUsages();
    this.callRequest?.controller.abort();
    this.callRequest = undefined;
    this.callNavigation?.abort();
    this.callNavigation = undefined;
    this.callLocations = new Map();
    if (this.state.incomingCalls !== undefined || this.state.outgoingCalls !== undefined
      || this.state.callGraph !== undefined) {
      this.state = { ...this.state, incomingCalls: undefined, outgoingCalls: undefined, callGraph: undefined };
    }
  }

  /** The webview holds only opaque IDs. Paths and ranges stay in the extension host. */
  private async loadCalls(): Promise<void> {
    if (this.disposed) return;
    const { symbol, needsRefresh, codeAnalysis } = this.state;
    // 「支持面」判定与 `requestLayer` 同源：L3 在 ArkTS/TS 上永远不可能有结果，
    // 发出去只会白扣一次查询、再显示一个本可避免的失败。这里直接落到一句与层置灰
    // 同文案的提示（调用清单只有 `message` 一种「不加载」形态），webview 的
    // `refresh-calls`（「刷新」按钮）也经过这里。
    const unsupported = symbol === null || codeAnalysis !== undefined
      ? null
      : layerStateForUnsupported('L3', symbol.languageId);
    if (unsupported !== null) {
      this.deps.log('panel.calls.unsupported', { languageId: symbol?.languageId ?? '' });
      const note: CallSectionState = { kind: 'message', message: unsupported.message };
      this.state = { ...this.state, incomingCalls: note, outgoingCalls: note, callGraph: undefined };
      this.pushState();
      return;
    }
    // 查询的身份键：同一符号的同一版本重复点「刷新」直接返回，不同主体**抢占**
    // （abort 旧的再发新的）而不是丢弃。旧实现在在途时 `return`，于是「A 的调用
    // 请求还没回来，用户又对 B 点了调用关系」会把 B 的查询静默吃掉，最后落地的是 A。
    const source: CallQuerySource = codeAnalysis === undefined ? 'panel' : 'code-analysis';
    const key = source === 'panel'
      ? (symbol === null ? '' : `${source}\u0000${symbol.symbolId}\u0000${symbol.documentVersion ?? -1}`)
      : `${source}\u0000${this.state.codeAnalysis?.id ?? -1}\u0000${this.codeAnalysisSelection ?? ''}`;
    if (this.callRequest?.key === key) return;

    const find = codeAnalysis === undefined
      ? (symbol !== null && !needsRefresh && this.deps.findCalls !== undefined
        ? (signal: AbortSignal) => this.deps.findCalls!(symbol, signal) : undefined)
      : (codeAnalysis.canShowCalls ? this.codeAnalysisActions.findCalls : undefined);
    if (find === undefined) return;

    // 抢占在途请求：它的结果已无意义，而且留着它会让新请求排队等一个过期的答案。
    // **必须真的 abort 旧的**：结果虽会按 controller 身份被丢弃，但 clangd 查询与
    // `withTimeout` 的定时器会继续跑满（最长 8s）。同 symbolId 仅版本变化时尤其容易
    // 踩到——那条路径不经过 `enterSymbol`/`resetCalls`，没有别的地方替你 abort。
    this.callRequest?.controller.abort();
    this.cancelCallUsages();
    const controller = new AbortController();
    this.resetRelatedRanking();
    this.callRequest = { controller, key };
    this.callLocations = new Map();
    this.state = { ...this.state, incomingCalls: { kind: 'loading' }, outgoingCalls: { kind: 'loading' }, callGraph: undefined };
    this.pushState();
    try {
      const result = await this.withTimeout(find(controller.signal), controller);
      if (this.callRequest?.controller !== controller) return;
      this.callLocations = result.locations;
      // 主体随结果回来（`CallRelationships.subject`），不再从 `this.state.symbol` 反推：
      // 代码分析路径查询的是编辑器选区里的 B，而 `state.symbol` 可能还是面板里的 A。
      this.state = {
        ...this.state,
        incomingCalls: result.incoming,
        outgoingCalls: result.outgoing,
        callGraph: this.buildCallGraph(result),
      };
      // Deliver real locations first; source previews and AI usage are independent updates.
      this.pushState();
      if (source === 'code-analysis') void this.loadCallUsages(result, this.codeAnalysisActions);
      this.deps.log('panel.calls.loaded', {
        count: this.callLocations.size,
        subjectId: result.subject?.symbolId ?? '',
        source,
        graphEdges: this.state.callGraph?.kind === 'ready' ? this.state.callGraph.graph.edges.length : 0,
      });
    } catch (err) {
      if (this.callRequest?.controller !== controller) return;
      this.deps.log('panel.calls.failed', { error: errorText(err) });
      // 文案不写「C++ 索引」：调用关系对 C/C++ 走 clangd，对其他支持的语言走各自的
      // 语言服务；写死一种语言的索引，其他语言的读者会以为自己等错了东西。
      const message: CallSectionState = {
        kind: 'message',
        message: '调用关系查询失败或超时，索引就绪后可点「刷新」重试。',
      };
      this.state = { ...this.state, incomingCalls: message, outgoingCalls: message, callGraph: undefined };
    } finally {
      if (this.callRequest?.controller === controller) {
        this.callRequest = undefined;
        this.pushState();
      }
    }
  }

  private cancelCallUsages(markStopped = false): void {
    if (this.callUsageRequest === undefined) return;
    this.callUsageRequest.abort();
    this.callUsageRequest = undefined;
    const incoming = this.state.incomingCalls;
    if (markStopped && incoming?.kind === 'ready') {
      this.state = { ...this.state, incomingCalls: { ...incoming,
        explanationStatus: 'failed', explanationMessage: '已停止用途解释，仍可点击位置查看源码。',
      } };
      this.pushState();
    }
  }

  private async loadCallUsages(calls: CallRelationships, actions: CodeAnalysisActions): Promise<void> {
    if (calls.incoming.kind !== 'ready' || actions.getCallUsages === undefined) return;
    const controller = new AbortController();
    this.callUsageRequest = controller;
    const analysisId = this.state.codeAnalysis?.id;
    const current = () => !this.disposed
      && this.callUsageRequest === controller && this.state.codeAnalysis?.id === analysisId;
    try {
      const supplied = await this.withTimeout(actions.getCallUsages(calls, controller.signal), controller, CODE_ANALYSIS_TIMEOUT_MS);
      if (!current()) return;
      const issuedIds = new Set(calls.incoming.groups.flatMap((group) => group.sites.map((site) => site.id)));
      const selected = new Map<string, CallUsageInput>();
      for (const usage of supplied) {
        if (selected.size === 5) break;
        if (issuedIds.has(usage.id) && !selected.has(usage.id) && usage.source.trim()) selected.set(usage.id, usage);
      }
      if (!selected.size) return;
      const incoming = this.state.incomingCalls;
      if (incoming?.kind !== 'ready') return;
      this.state = { ...this.state, incomingCalls: { ...incoming,
        groups: incoming.groups.map((group) => ({ ...group, sites: group.sites.map((site) => {
          const usage = selected.get(site.id);
          return usage === undefined ? site : { ...site, preview: usage.source };
        }) })),
        explanationStatus: actions.explainCallUsages === undefined ? 'ready' : 'loading', explanationMessage: undefined,
      } };
      this.pushState();
      if (actions.explainCallUsages === undefined) return;
      const explanations = await this.withTimeout(actions.explainCallUsages([...selected.values()], controller.signal),
        controller, 45_000);
      if (!current()) return;
      const ready = this.state.incomingCalls;
      if (ready?.kind !== 'ready') return;
      this.state = { ...this.state, incomingCalls: { ...ready,
        groups: ready.groups.map((group) => ({ ...group, sites: group.sites.map((site) => {
          const explanation = selected.has(site.id) && Object.prototype.hasOwnProperty.call(explanations, site.id)
            ? explanations[site.id] : undefined;
          return typeof explanation === 'string' && explanation.trim() ? { ...site, explanation } : site;
        }) })), explanationStatus: 'ready', explanationMessage: undefined,
      } };
      this.pushState();
    } catch (error) {
      if (!current()) return;
      const incoming = this.state.incomingCalls;
      if (incoming?.kind === 'ready') {
        this.state = { ...this.state, incomingCalls: { ...incoming,
          explanationStatus: 'failed', explanationMessage: '调用用途解释暂不可用，仍可点击位置查看源码。',
        } };
        this.pushState();
      }
      this.deps.log('panel.calls.usage-failed', { errorName: error instanceof Error ? error.name : 'unknown' });
    } finally {
      if (this.callUsageRequest === controller) this.callUsageRequest = undefined;
    }
  }

  /**
   * 由刚拿到的调用关系造一张小图（`core/project/graph.ts`）。
   *
   * **主体必须由参数传入**，不能读 `this.state.symbol`——旧实现正是从这里取主体，
   * 而查询来自另一个符号，于是图中心是 A、边来自 B。没有主体（`unavailable` 的
   * 结果）时不造图。
   *
   * 证据翻译在这层做：`toReadingGraph` 拿不到 `vscode.Uri`，而 `callLocations`
   * 里存的是绝对路径。相对路径按工作区根算（`relativePathOf`），与地图、阅读路径
   * 同一个口径——三处若各算各的，同一个文件在图里与在地图里会是两个不同的字符串。
   *
   * 没有图的合法情形（缺 clangd、只有调用组但没有位置）返回 `undefined`，webview
   * 据此不显示图区，而不是显示一个空框。
   */
  private buildCallGraph(result: CallRelationships): CallGraphState | undefined {
    const subject = result.subject;
    if (subject === undefined) return undefined;
    const site = (id: string): GraphCallSite | null => {
      const location = result.locations.get(id);
      if (location === undefined) return null;
      const target = location.definition?.target;
      return target === undefined
        ? { relPath: relativePathOf(location.uri), line: location.range.start.line + 1 }
        : { relPath: relativePathOf(target.uri), line: target.selectionRange.start.line + 1 };
    };
    const graph = toReadingGraph({
      subject: {
        symbolId: subject.symbolId,
        name: subject.name,
        relPath: subject.relPath,
        line: subject.line,
        ...(subject.kind !== undefined ? { kind: subject.kind } : {}),
      },
      incoming: result.incoming,
      outgoing: result.outgoing,
      site,
    });
    return graph === null ? undefined : { kind: 'ready', graph };
  }

  private async jumpToCall(id: string): Promise<void> {
    const location = this.callLocations.get(id);
    if (location === undefined) {
      this.notifyUser('调用位置已失效，请刷新调用关系。', 'warning');
      return;
    }
    if (this.deps.revealCall === undefined) return;
    this.callNavigation?.abort();
    const controller = new AbortController();
    this.callNavigation = controller;
    try {
      await this.withTimeout(this.deps.revealCall(location, controller.signal), controller);
      if (this.callNavigation === controller) this.deps.log('panel.calls.jump', { kind: location.definition ? 'definition' : 'site' });
    } catch (err) {
      if (this.callNavigation === controller) this.notifyUser(`定位失败：${errorText(err)}`, 'warning');
    } finally {
      if (this.callNavigation === controller) this.callNavigation = undefined;
    }
  }

  invalidateCallLocations(documentUri: string): void {
    if (![...this.callLocations.values()].some(({ uri, definition }) =>
      uri.toString() === documentUri || definition?.target.uri.toString() === documentUri)) return;
    this.resetCalls();
    const message = { kind: 'message', message: '调用文件已变更，请刷新调用关系。' } as const;
    this.state = { ...this.state, incomingCalls: message, outgoingCalls: message };
    this.pushState();
  }

  /** 答案绑定到请求时的源码，编辑后要求用户重新选中符号。 */
  invalidateExplanation(documentUri?: string): void {
    const symbol = this.state.symbol;
    if (symbol === null || (documentUri !== undefined && symbol.documentUri !== documentUri)) return;
    if (this.state.needsRefresh && (documentUri === undefined || symbol.bodyHash === null)) return;
    this.abortSymbolRequests(symbol.symbolId);
    if (documentUri !== undefined) this.resetCalls();
    this.state = {
      ...this.state,
      symbol: documentUri === undefined ? symbol : { ...symbol, bodyHash: null },
      layers: initialState().layers,
      needsRefresh: true,
    };
    this.pushState();
  }

  /** `hoverAi.retryThis` / 面板「重试」：重新请求某层。 */
  async retry(layer: PanelLayer): Promise<void> {
    if (this.disposed) return;
    await this.requestLayer(layer);
  }

  /**
   * 编辑器面板顶部的分级切换（`set-level`；协议 key 为 L1/L2/L3，用户看到的是
   * 「详细解释 / 深入解释 / 相关调用」）。**只请求被点的那一层**。
   *
   * 三条约束（与任务要求逐条对应）：
   * 1. **不预请求**：点「深入解释」（L2）只发 L2，「相关调用」（L3）仍是骨架等用户
   *    自己点——预请求会让一次点击变成多次计费，也和「点哪个看哪个」的交互承诺不符。
   * 2. **已有内容不重发**：该层已是 `content` 时只切 `activeLevel` 并重推状态，
   *    不发请求。判定放在这里而不是 `requestLayer` 里，是因为 `retry` 需要能强制
   *    重发（失败后的重试）；两者共用 `requestLayer` 会让「重试」也被吞掉。
   * 3. 只对**当前符号**生效：`set-level` 不带符号身份，切到别的符号后旧消息到达时
   *    由 `requestLayer` 自己的符号校验/去重兜住（它按「符号 + 层」建键）。
   *
   * L0 不在协议里（见 `PanelLevel`）；webview 只发 L1/L2/L3（短标签见 `media/panel.js`
   * 的 `LEVEL_LABELS`）。
   */
  async setLevel(level: PanelLevel): Promise<void> {
    if (this.disposed) return;
    // 入参类型就是 `PanelLevel`（L1–L3），L0 在编译期进不来；运行期的严格校验在
    // `parseInboundMessage`（非法值返回 null，控制器不触碰状态）。这里不再重复判。
    this.state = setActiveLevel(this.state, level);
    this.pushState();
    if (this.state.symbol === null) return;
    // 已有内容（或该层正失败/不支持）时不重发：只有 skeleton 才值得为它打一次网关。
    // failed 也不自动重发——用户想重试有一个明确的「重试」按钮，自动重发会让
    // 「切一下分级」意外触发一次可能再次失败的请求。
    const current = this.state.layers[level];
    if (current.kind !== 'skeleton') {
      this.deps.log('panel.setLevel.cached', { level });
      return;
    }
    await this.requestLayer(level);
  }

  /** `hoverAi.clearChat`：真删当前符号对话（面板关闭不算，03 §4.4 第 1597 行）。 */
  clearChat(): void {
    if (this.disposed) return;
    const review = this.state.codeAnalysis;
    if (review !== undefined) {
      if (review.status === 'ready' && review.chat !== undefined) {
        this.stopCodeAnalysisFollowup();
        this.state = { ...this.state, codeAnalysis: { ...review, chat: { turns: [], busy: false } } };
        this.pushState();
      }
      return;
    }
    this.state = clearChatModel(this.state);
    this.pushState();
    this.deps.log('panel.clearChat', {});
  }

  /** 扩展侧主动推一次 state（配置变更等）。 */
  refresh(): void {
    if (this.disposed) return;
    this.pushState();
  }

  /**
   * 释放：abort 全部在途请求、清掉状态与句柄，但**不清空 `archived`**——
   * 归档会话是用户资产（03 §4.4 第 1587 / 1592–1593 行），扩展 reload 后若同一
   * 事件循环再次 activate，不应由「dispose 清理」把它抹掉；真正的删除入口只有
   * `hoverAi.clearChat`，且只删当前符号。
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.resetCodeAnalysis();
    this.resetCalls();
    // 先关编辑器面板再 abort：`panel.dispose()` 会同步触发 `onDidDispose` →
    // `onEditorDisposed`，那里在 `views.size === 0` 时会再跑一次 `abortAll`（幂等）。
    // 反过来的顺序会让 `abortAll` 的 `pushState` 打到一块即将被销毁的 webview 上。
    const editorPanel = this.editorPanelHandle;
    this.editorPanelHandle = null;
    if (editorPanel !== null) editorPanel.dispose();
    this.abortAll();
    this.stopElapsedTimer();
    for (const attachment of this.views.values()) {
      for (const disposable of attachment.disposables) disposable.dispose();
    }
    this.views.clear();

    const archived = this.state.archived;
    this.state = initialState();
    // 显式保留归档并注释理由（否则后来者会以为是漏了清）。
    this.state = { ...this.state, archived };

    this.pendingFocusInput = false;
    this.deps.log('panel.dispose', { archivedCount: archived.length });
  }

  /* ---------------------------------------------------------------- */
  /* 四、消息处理（webview 是不可信输入，任务硬要求 6）                  */
  /* ---------------------------------------------------------------- */

  /**
   * 任何消息处理异常都只记日志，**不弹通知**：webview 侧脚本可能被用户修改、
   * 可能是旧版本缓存，异常不该打断编辑器。
   */
  private onMessage(
    raw: unknown,
    viewType: PanelViewType,
    attachment: AttachedPanelView | AttachedWebview,
  ): void {
    try {
      const message = parseInboundMessage(raw);
      if (message === null) {
        this.deps.log('panel.message.invalid', { rawType: typeof raw });
        return;
      }
      this.deps.log('panel.message', { type: message.type });
      if (message.type === 'ready') this.onReady(viewType, attachment);
      else if (message.type === 'open-proposal') {
        void this.openProposalAt(message.targetId, message.activationId, 'view' in attachment ? attachment.view.webview : attachment.webview);
      } else if (message.type === 'find-proposals' || message.type === 'filter-proposals' || message.type === 'restore-proposals') {
        this.dispatch(message);
      } else {
        const analysisId = (raw as { analysisId?: unknown }).analysisId;
        if (analysisId === this.state.codeAnalysis?.id) this.dispatch(message);
      }
    } catch (err) {
      this.deps.log('panel.message.error', { error: errorText(err) });
    }
  }

  /** 消息分发。异步动作一律 `void` 调用，避免未处理的 rejection。 */
  private dispatch(message: Exclude<PanelInboundMessage, { type: 'ready' }>): void {
    if (message.type === 'configure-connection') {
      void this.deps.configureConnection?.().catch((error: unknown) => this.deps.notify?.('配置连接失败：' + errorText(error), 'warning'));
      return;
    }
    if (message.type === 'toggle-pin') {
      if (this.state.codeAnalysis === undefined) return;
      this.state = { ...this.state, pinned: !this.state.pinned };
      this.pushState();
      if (!this.state.pinned) {
        void Promise.resolve().then(() => this.deps.onUnpin?.())
          .catch((error: unknown) => this.deps.log('panel.unpin.failed', { error: errorText(error) }));
      }
      return;
    }
    if (message.type === 'filter-related') { void this.filterRelatedLinks(); return; }
    if (message.type === 'restore-related') { this.resetRelatedRanking(); this.pushState(); return; }
    if (message.type === 'find-related-definition' || message.type === 'rank-related-definition') {
      const { symbol, codeAnalysis, needsRefresh } = this.state;
      const findSymbol = this.deps.findDefinition;
      const action = codeAnalysis !== undefined ? this.codeAnalysisActions.findDefinition
        : !needsRefresh && symbol !== null && findSymbol !== undefined
          ? (signal: AbortSignal, rank?: PanelDeps['filterProposals']) => findSymbol(symbol, signal, rank) : undefined;
      if (action === undefined) {
        this.notifyUser('当前选区已失效，请重新选择代码。', 'warning');
        return;
      }
      this.relatedNavigation?.abort();
      const controller = new AbortController();
      this.relatedNavigation = controller;
      void action(controller.signal, message.type === 'rank-related-definition' ? this.deps.filterProposals : undefined).catch((error: unknown) => {
        if (!controller.signal.aborted) this.notifyUser('查找定义失败：' + errorText(error), 'warning');
      }).finally(() => {
        if (this.relatedNavigation === controller) this.relatedNavigation = undefined;
      });
      return;
    }
    if (message.type === 'find-definition') {
      // 常驻输入框：查询来自 webview，已由 `parseInboundMessage` 校验并截断。
      // 它独立于当前选区的状态，所以在「代码解读」与普通模式两条分支之前处理。
      void this.findDefinitionByQuery(message.query);
      return;
    }
    if (message.type === 'find-proposals') {
      // 相关跳转里的输入框：边输入边搜，候选推回面板而不是弹 QuickPick。
      // 同样独立于当前选区，放在两条主分支之前。
      this.findProposals(message.query, message.lockedTargetId);
      return;
    }
    if (message.type === 'filter-proposals' || message.type === 'restore-proposals') {
      if (message.type === 'filter-proposals') void this.filterProposalSnapshot(message.query);
      else this.restoreProposalSnapshot(message.query);
      return;
    }
    if (message.type === 'save-note' || message.type === 'delete-note') {
      void this.changeSelectionNote(message);
      return;
    }
    if (this.state.codeAnalysis !== undefined) {
      if (message.type === 'close-code-analysis') {
        this.state = { ...this.state, pinned: false, symbol: null };
        this.resetCodeAnalysis();
        this.pushState();
      }
      if (message.type === 'stop') {
        this.relatedNavigation?.abort();
        this.resetRelatedRanking();
        this.proposalFilter?.abort();
        this.pushState();
        this.cancelCallUsages(true);
        if (this.codeAnalysisRequest !== undefined) this.endCodeAnalysis('已停止解释。', true);
        else this.stopCodeAnalysisFollowup();
      }
      if (message.type === 'ask') void this.askAboutCodeAnalysis(message.question);
      if (message.type === 'clear-chat') this.clearChat();
      if (message.type === 'refresh-calls') void this.loadCalls();
      if (message.type === 'jump-to-call') void this.jumpToCall(message.id);
      const actions = this.codeAnalysisActions;
      const review = this.state.codeAnalysis;
      if (message.type === 'openFollowupLink') {
        if (review?.status === 'ready' && review.kind !== 'history'
          && review.chat?.turns.some(turn => turn.sourceLinks?.some(link => link.id === message.id))) {
          void actions.openFollowupLink?.(message.id).catch((error: unknown) => {
            this.deps.log('panel.followup.sourceOpenFailed', { error: errorText(error) });
            this.notifyUser('无法打开此源码位置，请重新追问后再试。', 'warning');
          });
        }
        return;
      }
      let task: Promise<void> | undefined;
      if (message.type === 'jump-to-selection-line'
        && (message.line === review?.sourceLine || (review?.status === 'ready' && review.reading?.steps.some((step) => step.start === message.line)))) {
        task = actions.navigate?.(message.line);
      }
      if (message.type === 'retry-code-analysis' && review?.status === 'failed') task = actions.retry?.();
      void task?.catch((error: unknown) => this.deps.log('panel.analysisActionFailed', { error: errorText(error) }));
      return;
    }
    switch (message.type) {
      case 'ask':
        void this.ask(message.question);
        return;
      case 'retry':
        void this.retry(message.layer);
        return;
      case 'locate':
        void this.locate();
        return;
      case 'refresh-calls':
        void this.loadCalls();
        return;
      case 'jump-to-call':
        void this.jumpToCall(message.id);
        return;
      case 'copy':
        void this.copyAll();
        return;
      case 'clear-chat':
        this.clearChat();
        return;
      case 'stop':
        this.stopAll();
        return;
      case 'close-code-analysis':
      case 'jump-to-selection-line':
      case 'retry-code-analysis':
        return;
      case 'expand-archived':
        this.expandArchived(message.symbolId);
        return;
      case 'set-level':
        // 编辑器面板顶部分级切换。侧栏也会收到（`parseInboundMessage` 不按 mode 区分），
        // 但侧栏没有分级条、发不出这条消息；即便收到，`setLevel` 只改一个侧栏不读的
        // 字段，侧栏渲染器不会据此改变任何东西——安全。
        void this.setLevel(message.level);
        return;
    }
  }

  /**
   * 展开某个归档会话（webview 点击「关于 XXX 的对话（N 轮）」，03 §4.4 第 1592–1593 行）。
   *
   * 做法：**直接复用 `switchSymbol`**，不自己复制/拼接 turns、不新增 `PanelState` 字段。
   * `switchSymbol` 本来就有「切回已归档的符号时把它的 turns 取回、并从 `archived`
   * 移除」这一条（`panel-model.ts` 的实现细节 2，单测 `panel-model.test.ts` 覆盖），
   * 所以展开 = 切回该符号；当前符号原有的非空会话会同时进归档，两边都不丢。
   * 已完成握手的视图会收到 `pushState()`，其他视图握手时读取当前状态。
   * 不会出现「未 ready 就 postMessage 导致静默失败」。
   *
   * 不调 `showSymbol`：那条路径还会 `reveal()` 并可能 `await executeCommand`，
   * 对「面板里点一个归档项」是多余副作用（用户没要求切换焦点）。
   *
   * 局限（受现有 `PanelState` 形状所限，`panel-model.ts` 不在本次授权内）：
   * 1. 没有「只读地看归档、同时保留当前符号」的表达，所以这是一次真正的**切回**：
   *    面板当前符号变成被展开的那个符号，头部标题随之变化。
   * 2. `switchSymbol` 会把 `layers` 重置为骨架（旧符号的深层解释与相关调用不能挂到
   *    新符号上）。这里补请求 L0/L1（一句话概括 + 详细解释）把面板从四个骨架里救出来。
   *    **这两层没有任何缓存，就是两次真实的
   *    网关请求**（`03 §4.2` 第 1466 行的「渲染标题 + L0/L1 + L2 骨架」描述的是**渲染顺序**，
   *    不是「L0/L1 已就绪」；原注释把它读成「0ms 出内容」是误读，见
   *    `docs/notes/commander-open-issues.md` §44.1）。
   *    其余两层保持骨架，等用户自己深入或重试，与首次打开符号的行为一致。
   *
   * 找不到 `symbolId` 时不抛错、不改状态，只记日志（webview 可能持有过期列表）。
   */
  private expandArchived(symbolId: string): void {
    const entry = this.state.archived.find((item) => item.symbol.symbolId === symbolId);
    if (entry === undefined) {
      this.deps.log('panel.expandArchived.missing', { symbolId });
      return;
    }
    const previousSymbolId = this.state.symbol === null ? null : this.state.symbol.symbolId;
    this.resetCalls();
    this.state = switchSymbol(this.state, entry.symbol);
    // 与 `showSymbol` 同一口径：展开归档也是一次切符号，旧符号的在途请求必须 abort，
    // 否则旧结果会在 `applyLayer` 处被符号校验拦下（内容不会错），但连接会白跑到底，
    // 且旧符号的键会一直占着表（缺陷 1 的第三种暴露面）。
    this.abortSymbolRequests(previousSymbolId);
    this.deps.log('panel.expandArchived', {
      symbolId,
      turnCount: this.state.turns.length,
      remainingArchived: this.state.archived.length,
    });
    this.pushState();
    void this.requestLayer('L0');
    void this.requestLayer('L1');
  }

  private onReady(viewType: PanelViewType, attachment: AttachedPanelView | AttachedWebview): void {
    attachment.ready = true;
    const webview = 'view' in attachment ? attachment.view.webview : attachment.webview;
    this.postToWebview(webview, { type: 'state', payload: this.state });
    if (viewType === PANEL_VIEW_TYPE && this.pendingFocusInput) {
      this.pendingFocusInput = false;
      this.postToWebview(webview, { type: 'focus-input', presets: [...this.state.presets] });
    }
    this.deps.log('panel.ready', { viewType });
  }

  /* ---------------------------------------------------------------- */
  /* 五、动作实现                                                       */
  /* ---------------------------------------------------------------- */

  /** 追问。带最近 2 轮上下文（03 §4.4 第 1556–1558 行）。 */
  private async ask(question: string): Promise<void> {
    if (this.state.needsRefresh) return;
    const symbol = this.state.symbol;
    if (symbol === null) {
      this.deps.log('panel.ask.noSymbol', {});
      return;
    }
    if (this.inFlight.has(channelKey(symbol.symbolId, 'followup'))) {
      this.deps.log('panel.ask.busy', {});
      return;
    }

    const controller = new AbortController();
    this.beginRequest(symbol.symbolId, 'followup', controller);
    const history = recentTurnsForPrompt(symbol.documentRevision === undefined
      ? this.state.turns
      : this.state.turns.filter((turn) => turn.bodyHash === symbol.bodyHash));

    try {
      const answer = await this.withTimeout(
        this.deps.requestFollowup(symbol, question, history, controller.signal),
        controller
      );
      // 缺陷 1 的同一类校验：追问的答案也要绑定发问时的符号。切符号后到达的旧回答
      // 若直接 `appendTurn`，就会挂在**新符号**的对话里，比层内容串台更糟——
      // 用户会读到「关于 B 的一段 AI 回答」并且它来自对 A 的提问。追加前先比
      // `symbolId`，不匹配只记日志、丢弃（此时已 `abort`，这条路径只是兜底）。
      if (this.state.symbol?.symbolId !== symbol.symbolId
        || this.inFlight.get(channelKey(symbol.symbolId, 'followup'))?.controller !== controller) {
        this.deps.log('panel.followup.stale', { symbolId: symbol.symbolId });
        return;
      }
      this.state = appendTurn(this.state, {
        question,
        answer,
        at: Date.now(),
        // 答案基于「发起请求时」的 bodyHash；打卡片时与当前值比较（03 §4.4）。
        bodyHash: symbol.bodyHash,
      });
    } catch (err) {
      if (this.inFlight.get(channelKey(symbol.symbolId, 'followup'))?.controller === controller) {
        this.onRequestFailure(symbol.symbolId, 'followup', err);
      }
    } finally {
      // 成功与否都走同一次 pushState，避免双推。
      this.endRequest(symbol.symbolId, 'followup', controller);
      this.pushState();
    }
  }

  /** 重新请求某一层。 */
  private async requestLayer(layer: PanelLayer): Promise<void> {
    if (this.state.needsRefresh || this.state.codeAnalysis !== undefined) return;
    const symbol = this.state.symbol;
    if (symbol === null) {
      this.deps.log('panel.layer.noSymbol', { layer });
      return;
    }
    // 去重按「符号 + 层」判：切符号后新符号的同层请求是另一个键，不会被旧符号的
    // 残留条目挡掉（缺陷 1 的极端情况：B 自己的 L0 永远发不出去）。
    const key = channelKey(symbol.symbolId, layer);
    if (this.inFlight.has(key)) {
      this.deps.log('panel.layer.busy', { layer });
      return;
    }

    // 「支持面」判定在**发请求之前**：L3 在 ArkTS/TS 上永远不可能有结果，发出去只会
    // 白扣一次额度、再显示一个本可避免的失败。判定是纯函数（`layerStateForUnsupported`），
    // 与命令层 `showRelations` 的拦截同源；这里补上是因为悬停卡片的「相关调用」、
    // `openPanel` 的四层并发、编辑器面板的分级切换都直接走 `requestLayer`，不经过命令层。
    // 置 `unsupported` 后立即返回，状态与「置灰且提示原因」一致（webview 的
    // `panel-unsupported` 分支此时才真正可达）。
    const unsupported = layerStateForUnsupported(layer, symbol.languageId);
    if (unsupported !== null) {
      // 已经有内容的层不被「不支持」覆盖：`symbol.languageId` 可能是后来才补上的
      // （先经 `layerStateForUnsupported` 的「拿不到语言就按支持处理」拿到过一次内容），
      // 把已显示的讲解换成一句置灰提示，等于用状态变化抹掉用户正在读的东西。没有内容时
      // 才置 `unsupported`，让 webview 的 `panel-unsupported` 分支显示置灰与原因。
      if (this.state.layers[layer].kind === 'content') {
        this.deps.log('panel.layer.unsupported.kept', { layer, languageId: symbol.languageId ?? '' });
        return;
      }
      this.state = setLayer(this.state, layer, unsupported);
      this.deps.log('panel.layer.unsupported', { layer, languageId: symbol.languageId ?? '' });
      this.pushState();
      return;
    }

    const controller = new AbortController();
    // 只有失败/不支持态才回到骨架；已有内容时保持显示，避免闪空（setLayer 和对 webview
    // 的 `state` 推送都受这条约束）。`setLayer` 会拒绝 content→skeleton，所以下面这行
    // 对已有内容的层是空操作，对 skeleton/failed 是幂等重置。
    this.state = setLayer(this.state, layer, { kind: 'skeleton' });
    this.beginRequest(symbol.symbolId, layer, controller);
    this.pushState();

    try {
      const result = await this.withTimeout(
        this.deps.requestLayer(symbol, layer, controller.signal),
        controller
      );
      // 缺陷 1 的核心修法：结果交给 `applyLayer` 落库，由它做符号校验。
      //
      // 校验只比 `symbolId`：它是 `PanelSymbol` 里唯一稳定的身份（行号会随编辑移动，
      // `name` 可能与别的符号同名）。`abort` 之外再加这道校验，是因为 abort 是
      // **尽力而为**的——请求可能在 abort 到达前就已完成并入队 resolve，或者底层
      // 适配器并不检查 signal。没有这道校验，A 的 L0 文本会直接写进 B 的 `layers`，
      // 屏幕上就是「B 的标题 + A 的原文」，而且 `pushState` 之后无人能自愈。
      if (this.inFlight.get(key)?.controller === controller) this.applyLayer(symbol.symbolId, layer, result);
      else this.deps.log('panel.layer.stale', { layer, symbolId: symbol.symbolId });
    } catch (err) {
      if (this.inFlight.get(key)?.controller === controller) this.onRequestFailure(symbol.symbolId, layer, err);
      else this.deps.log('panel.request.stale', { key: layer, symbolId: symbol.symbolId });
    } finally {
      this.endRequest(symbol.symbolId, layer, controller);
      this.pushState();
    }
  }

  /**
   * 层请求失败：已有内容时**保留旧内容**（旧解释仍可能有参考价值），只记日志；
   * 否则置 failed，交给面板显示重试按钮。
   *
   * `symbolId` 必传：失败分支同样会写状态（置 `failed`）或向 webview 发 `error`，
   * 与 {@link applyLayer} 是同一类陈旧写入。A 的请求在被切走后超时，若不校验，
   * B 的面板上会冒出一条「请求失败：已超 8 秒」——用户从没为 B 发过这个请求。
   * 契约放这里而不是让调用方各自守卫：漏掉一个调用点就重现原缺陷。
   */
  private onRequestFailure(symbolId: string, key: RequestChannel, err: unknown): void {
    const message = this.failureMessage(err);
    this.deps.log('panel.request.failed', { key, error: message });

    if (this.state.symbol?.symbolId !== symbolId) {
      this.deps.log('panel.request.stale', { key, symbolId });
      return;
    }

    if (key === 'followup') {
      // 追问没有可保留的旧内容：只把错误推给 webview，不追加一条空回答。
      if (message !== 'aborted') this.post({ type: 'error', message });
      return;
    }

    const current = this.state.layers[key];
    if (current.kind === 'content') {
      this.deps.log('panel.layer.keepContent', { layer: key });
      return;
    }
    this.applyLayer(symbolId, key, { kind: 'failed', message });
  }

  /** 超时/取消/普通错误 → 面板文案。取消不显示为错误。 */
  private failureMessage(err: unknown): string {
    if (err instanceof PanelTimeoutError) {
      // 8s 是面板专用上限（05 §M5 U14），与 hover 的 2500ms 无关。
      return `已超 ${Math.round(this.timeoutMs / 1000)} 秒未返回，点「重试」再试一次`;
    }
    if (err instanceof Error && err.name === 'AbortError') return 'aborted';
    return `请求失败：${errorText(err)}`;
  }

  /**
   * 写入层结果。
   *
   * 只靠随后的 `pushState()` 把整份 `PanelState` 推给 webview，**不额外发 `append`**：
   * 发 `append` 再发 `state` 会让 webview 连画两次（`append` 一次、`state` 又一次），
   * 且两份数据的来源不同容易漂移。`PanelOutboundMessage` 里的 `append` 类型因此
   * 保留为协议的一部分（webview 认识它），但当前实现走单一 `state` 通道。
   *
   * 符号校验放在**本函数**里（写库的最后一关），而不是只在 `requestLayer` 的调用点：
   * 任务是「`applyLayer` 必须校验 `symbolId`」——把守卫写在唯一写入点上，之后新增
   * 任何调用者都不可能绕过。
   *
   * 不匹配时直接返回 `false`、不改 state；调用方的 `finally` 仍会 `pushState()`，
   * 推出去的就是原样旧状态，比「推送前静默跳过」更容易在日志/回放里核对。
   */
  private applyLayer(symbolId: string, layer: PanelLayer, result: LayerState): boolean {
    if (this.state.symbol?.symbolId !== symbolId) {
      this.deps.log('panel.layer.stale', { layer, symbolId });
      return false;
    }
    this.state = setLayer(this.state, layer, result);
    return true;
  }

  /**
   * 定位：`deps.locate` 内部走 `showTextDocument` + `revealRange(InCenter)`（03 §4.5）。
   *
   * 缺陷 3：失败必须让用户看见。原先异常只 `log`，用户点「定位」后屏幕毫无变化，
   * 分不清是「按钮没生效」还是「文件不在工作区」。文案区分两种原因：
   * - 异常：把原因带出来（多半是文件被删/权限/未打开）；
   * - `deps.locate` 正常返回但没能定位（`extension.ts` 的 `resolveSymbolUri` 找不到文件）：
   *   那条路径原先是「warn 后 return」，从控制器视角看是成功——所以这里无法区分，
   *   改由 `extension.ts` 自己抛错（见该文件注释），控制器统一按异常分支提示。
   *   **这正是把提示收敛到一处的理由**：如果控制器还要猜「完成得算不算成功」，
   *   两处就得维护同一套成败判定。
   */
  private async locate(): Promise<void> {
    const symbol = this.state.symbol;
    if (symbol === null) {
      // 空面板点「定位」：按钮不该是死的，但也没有可定位的对象，给一句原因。
      this.notifyUser('定位失败：面板里还没有符号', 'warning');
      return;
    }
    try {
      await this.deps.locate(symbol);
    } catch (err) {
      this.deps.log('panel.locate.failed', { error: errorText(err) });
      this.notifyUser(`定位失败：${errorText(err)}`, 'warning');
    }
  }

  /**
   * 常驻输入框发起的「查找定义」。
   *
   * 与 `locate` / `copyAll` 一样，成败都落到 `notifyUser`：
   * - 没注入 `findDefinitionInPanel`（旧调用方 / 单测）时给一句说明，不静默；
   * - 注入后把查询原样交给扩展层，异常只记日志并提示。
   *
   * 这里**不判断面板有没有符号**：常驻输入框的意义正是「面板空着也能查」。
   */
  private async findDefinitionByQuery(query: string): Promise<void> {
    const action = this.deps.findDefinitionInPanel;
    if (action === undefined) {
      this.notifyUser('当前面板未接入按名字查找定义。', 'warning');
      return;
    }
    this.definitionSearch?.abort();
    const controller = new AbortController();
    this.definitionSearch = controller;
    try {
      await action(query, controller.signal);
    } catch (err) {
      if (!controller.signal.aborted) {
        this.deps.log('panel.findDefinition.failed', { error: errorText(err) });
        this.notifyUser(`查找定义失败：${errorText(err)}`, 'warning');
      }
    } finally {
      if (this.definitionSearch === controller) this.definitionSearch = undefined;
    }
  }

  /**
   * 相关跳转输入框的「边输入边搜」。
   *
   * 每次调用先 abort 上一次（不留孤儿 ripgrep），再交给 `deps.findProposals`。
   * 面板侧只管推消息，不在这里 await——搜索是流式的，候选会分两批推回来。
   *
   * `query === ''` 也要执行：用户清空输入时要把列表撤掉，而撤销同样走这一条
   * （`searchProposals` 会立刻 emit 一个空列表）。
   */
  private findProposals(query: string, lockedTargetId?: string): void {
    this.definitionSearch?.abort();
    this.suppressProposalAuto = false;
    this.proposalFilter?.abort();
    this.proposalSnapshot = undefined;
    const previousSearch = this.proposalSearch;
    this.proposalSearch = undefined;
    const action = this.deps.findProposals;
    try {
      if (action === undefined) {
        this.notifyUser('当前面板未接入边输入边搜。', 'warning');
        return;
      }
      // On exact lock the host first resolves the selected ID from the preceding snapshot.
      this.proposalSearch = action(query, lockedTargetId);
    } catch (err) {
      this.deps.log('panel.proposals.failed', { error: errorText(err) });
      this.notifyUser(`搜索失败：${errorText(err)}`, 'warning');
    } finally {
      previousSearch?.abort();
    }
  }

  /** Only explicitly requested, already-resolved call destinations enter this view.
   * The webview can rank or restore the current snapshot, never supply targets to the API. */
  private async filterRelatedLinks(): Promise<void> {
    const action = this.deps.filterProposals;
    const locations = this.callLocations;
    if (!action || !locations.size || this.relatedFilter || this.disposed) return;
    const labels = new Map<string, string>();
    const rows: ProposalItem[] = [];
    for (const [section, role] of [[this.state.incomingCalls, 'caller'], [this.state.outgoingCalls, 'callee']] as const) {
      if (section?.kind !== 'ready') continue;
      for (const group of section.groups) {
        const add = (id: string, kind: string, label: string) => {
          const location = locations.get(id);
          if (!location || labels.has(id)) return;
          const file = location.uri.path.split('/').at(-1) || group.name;
          labels.set(id, label);
          rows.push({ targetId: id, name: group.name, path: file, line: location.range.start.line + 1,
            column: location.range.start.character + 1, kind, signature: '', usage: kind !== 'definition' });
        };
        if (group.definitionId) add(group.definitionId, 'definition', group.name + ' · 定义');
        for (const site of group.sites) add(site.id, role, group.name + ' · ' + site.label + ':' + site.column);
      }
    }
    if (!rows.length) return;
    const controller = new AbortController();
    this.relatedFilter = controller;
    const current = () => !controller.signal.aborted && this.callLocations === locations && !this.disposed;
    this.state = { ...this.state, relatedRanking: { status: 'running' } };
    this.pushState();
    try {
      const subject = this.state.codeAnalysis?.status === 'ready' ? this.state.codeAnalysis.reading?.title : this.state.symbol?.name;
      const result = await action(subject || '当前选区的定义和调用关系', rows, controller.signal);
      if (!current() || result.status === 'cancelled') return;
      if (result.status !== 'filtered' || !result.items.length) {
        this.state = { ...this.state, relatedRanking: { status: 'fallback',
          note: result.status === 'filtered' ? 'AI 未推荐链接，仍可使用下方本地关系。' : 'AI 排序不可用，仍可使用下方本地关系。' } };
      } else {
        const { items, annotations } = displayRanking(rows, result);
        this.state = { ...this.state, relatedRanking: { status: 'ready', links: items.map(row => ({
          id: row.targetId, label: labels.get(row.targetId)!, reason: annotations[row.targetId]!,
        })) } };
      }
    } catch {
      if (current()) this.state = { ...this.state, relatedRanking: { status: 'fallback', note: 'AI 排序不可用，仍可使用下方本地关系。' } };
    } finally {
      if (this.relatedFilter === controller) this.relatedFilter = undefined;
      if (current()) this.pushState();
    }
  }

  private async filterProposalSnapshot(query: string): Promise<void> {
    const snapshot = this.proposalSnapshot;
    if (!snapshot || snapshot.query !== query || snapshot.items.length === 0 || (snapshot.coverage && !snapshot.final)) return;
    if (this.proposalFilter && !this.proposalFilter.signal.aborted) return;
    const action = this.deps.filterProposals;
    if (!action) return;
    const controller = new AbortController();
    this.proposalFilter = controller;
    this.post({ type: 'find-proposals', ...snapshot, status: 'ready', filter: 'running' });
    const stillCurrent = () => !controller.signal.aborted && this.proposalSnapshot === snapshot;
    try {
      const result = await action(query, snapshot.items, controller.signal, true);
      if (!stillCurrent() || result.status === 'cancelled') return;
      if (result.status === 'fallback' || !result.items.length) {
        this.post({ type: 'find-proposals', ...snapshot, status: 'ready',
          filterNote: result.status === 'fallback' ? 'AI 排序不可用，已保留本地结果。' : 'AI 未推荐候选，已保留本地结果。' });
      } else {
        const { items, annotations } = displayProposalRanking(snapshot.items, result, query);
        this.post({ type: 'find-proposals', ...snapshot, status: 'ready', filter: 'applied', items, filterReasons: annotations });
      }
    } catch (err) {
      if (stillCurrent()) this.post({ type: 'find-proposals', ...snapshot, status: 'ready', filterNote: errorText(err) });
    } finally {
      if (this.proposalFilter === controller) this.proposalFilter = undefined;
    }
  }

  private restoreProposalSnapshot(query: string): void {
    const snapshot = this.proposalSnapshot;
    if (!snapshot || snapshot.query !== query) return;
    this.suppressProposalAuto = true;
    this.proposalFilter?.abort();
    this.post({ type: 'find-proposals', ...snapshot, status: 'ready' });
  }

  /** 点了候选：打开文件并定位；失败落 `notifyUser`，不静默。 */
  private async openProposalAt(targetId: string, activationId: number | undefined, webview: vscode.Webview): Promise<void> {
    const finish = (ok: boolean): void => {
      if (activationId !== undefined) this.postToWebview(webview, { type: 'proposal-opened', targetId, activationId, ok });
    };
    const action = this.deps.openProposal;
    if (action === undefined) {
      finish(false);
      this.notifyUser('当前面板未接入候选跳转。', 'warning');
      return;
    }
    try {
      await action(targetId);
      finish(true);
      this.deps.log('panel.proposal.open', {});
    } catch (err) {
      finish(false);
      this.deps.log('panel.proposal.open-failed', { error: errorText(err) });
      this.notifyUser(`定位失败：${errorText(err)}`, 'warning');
    }
  }

  /**
   * 复制整份讲解（头部 + 各层 + 对话）到剪贴板。
   *
   * 缺陷 4：成功也要有反馈。剪贴板写入没有可见效果，用户只能靠「再粘贴一次」自证；
   * 而这份文本可能有好几百字，粘贴失败时很难判断是不是没复制上。用 `info` 级别的
   * 非模态提示（`extension.ts` 注入成 `showInformationMessage`），不弹模态框。
   * 失败同理给 `warning`，而不是只写日志。
   */
  private async copyAll(): Promise<void> {
    try {
      await this.deps.copy(this.buildCopyText());
      this.notifyUser('已复制讲解到剪贴板', 'info');
    } catch (err) {
      this.deps.log('panel.copy.failed', { error: errorText(err) });
      this.notifyUser(`复制失败：${errorText(err)}`, 'warning');
    }
  }

  /**
   * 把一条提示显示到面板底部的错误条。
   *
   * 供扩展层在「面板发起的动作」里复用（例如常驻输入框查不到定义），让提示与追问
   * 失败走同一个出口：阅读面板里的提示应留在面板里，而不是再弹一条系统 toast。
   * 消息是纯文本，webview 用 `textContent` 写入。
   */
  notifyError(message: string): void {
    if (message.trim() === '') return;
    this.post({ type: 'error', message });
  }

  /**
   * 把一批候选推回面板（`find-proposals` 出站消息）。
   *
   * 供扩展层在边输入边搜时调用，与 `notifyError` 同一类「面板发起的动作 → 面板
   * 内反馈」的通道。这里是**唯一**允许扩展层主动推候选的入口：`post` 保持私有，
   * 免得别处绕过协议形状直接发消息。
   */
  postProposals(payload: {
    query: string;
    status: 'loading' | 'ready' | 'failed' | 'no-scope';
    items: readonly ProposalItem[];
    final?: true;
    coverage?: ProposalCoverage;
  }): void {
    this.proposalFilter?.abort();
    const snapshot = { query: payload.query, items: payload.items,
      ...(payload.final ? { final: true as const } : {}),
      ...(payload.coverage ? { coverage: payload.coverage } : {}) };
    this.proposalSnapshot = payload.status === 'ready' ? snapshot : undefined;
    this.post({ type: 'find-proposals', ...snapshot, status: payload.status });
    if (payload.final && !this.suppressProposalAuto && mayAutoRecommendProposal(payload.query)
      && this.deps.autoRecommendProposals?.()) void this.filterProposalSnapshot(payload.query);
  }

  /**
   * 给用户发一条轻量提示。
   *
   * `deps.notify` 是可选注入（见 `PanelDeps.notify` 的理由）：没接的调用方只少了
   * 可见反馈，功能本身不受影响，所以这里不强制。提示失败绝不影响主流程——
   * 连 `notify` 自己抛错都吞掉（它只是宿主侧的一次 `show*Message`）。
   */
  private notifyUser(message: string, level: 'info' | 'warning'): void {
    try {
      this.deps.notify?.(message, level);
    } catch (err) {
      this.deps.log('panel.notify.failed', { error: errorText(err) });
    }
  }

  /** 纯文本副本。不产出 HTML/Markdown 富文本，避免把模型输出当标记解析。 */
  private buildCopyText(): string {
    const tree = toRenderTree(this.state);
    const lines: string[] = [];
    if (tree.header.subtitle !== '') {
      lines.push(`${tree.header.title}（${tree.header.subtitle}）`, '');
    } else {
      lines.push(tree.header.title, '');
    }
    for (const section of tree.sections) {
      const text = layerPlainText(section.state);
      if (text === null) continue;
      lines.push(`【${section.title}】`, text, '');
    }
    if (tree.chat.turns.length > 0) {
      lines.push('【追问】');
      for (const turn of tree.chat.turns) {
        lines.push(`你：${turn.question}`);
        lines.push(`AI：${turn.answer}`);
        if (turn.stale) lines.push('（代码已变更）');
        lines.push('');
      }
    }
    return lines.join('\n').trimEnd();
  }

  /* ---------------------------------------------------------------- */
  /* 六、请求编排（任务硬要求 7：panelTimeoutMs + Promise.race）          */
  /* ---------------------------------------------------------------- */

  /**
   * 给请求套超时。
   *
   * 用 `Promise.race` 与一个定时器：超时后 **abort** 底层控制器，保证链路真的停，
   * 而不是只让 UI 不再等（底层仍然占着网关连接与配额）。
   *
   * 注意这里是 `panelTimeoutMs`（默认 8000），**不是** hover 的
   * `hardTimeoutMs=2500`；05 §M5 U14 明确两个数不能混。
   */
  private async withTimeout<T>(promise: Promise<T>, controller: AbortController, timeoutMs = this.timeoutMs): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    /**
     * 超时这一跳是否已经触发。**不能靠 `instanceof PanelTimeoutError` 判**：
     * `controller.abort()` 会同步让底层请求以 `AbortError` 落定，`Promise.race`
     * 拿到哪一个取决于被 abort 的 promise 的执行上下文（Node 22 实测）：
     * - `() => new Promise(...)`（同步返回裸 promise）：race 拿到 AbortError，
     *   于是一次 8s 超时被 `failureMessage` 翻译成英文 `aborted` 写进层里；
     * - `async (...) => { await …; return new Promise(...) }`（`extension.ts` 当前的
     *   形状）：abort 的 reject 要多经一个微任务，race 拿到 PanelTimeoutError，正常。
     *
     * 既然只有一种形状能出正确文案，就用 `timedOut` 把两种形状统一到超时文案上，
     * 而不是依赖调用方恰好写成 async。这是缺陷 (b)「超时后文案空白/英文」的真正根因。
     */
    let timedOut = false;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new PanelTimeoutError(timeoutMs));
      }, timeoutMs);
    });
    try {
      return await Promise.race([promise, timeout]);
    } catch (err) {
      // 以「本次是否超时」为准改写异常，保证用户看到的永远是超时文案。
      if (timedOut) throw new PanelTimeoutError(timeoutMs);
      throw err;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 记录一条在途请求并开忙闲计时（同一「符号 + 通道」已在途时先 abort 旧的）。 */
  private beginRequest(symbolId: string, channel: RequestChannel, controller: AbortController): void {
    const key = channelKey(symbolId, channel);
    const previous = this.inFlight.get(key);
    if (previous !== undefined) previous.controller.abort();
    this.inFlight.set(key, { symbolId, controller, startedAt: Date.now() });

    if (this.busyStartedAt === undefined) {
      this.busyStartedAt = Date.now();
      // 新一次忙碌开始，「上一次停止」的收尾标记对它不适用。
      this.stopRequested = false;
      this.state = { ...this.state, busy: true, busyElapsedMs: 0 };
      this.startElapsedTimer();
    }
  }

  /** 结束一条在途请求；全部结束后关忙闲计时并归零。 */
  private endRequest(symbolId: string, channel: RequestChannel, controller: AbortController): void {
    const key = channelKey(symbolId, channel);
    const current = this.inFlight.get(key);
    if (current !== undefined && current.controller !== controller) return;
    this.inFlight.delete(key);
    if (this.inFlight.size > 0) return;
    this.stopElapsedTimer();
    this.busyStartedAt = undefined;
    this.state = { ...this.state, busy: false, busyElapsedMs: 0 };
    if (this.stopRequested) {
      // 最后一条被「停止」abort 的请求刚走完 finally：迟到的 `failed('aborted')` 在
      // 这里归一成「已停止」，并且只改仍是骨架的层（`markStopped` 的规则）。
      this.stopRequested = false;
      this.state = markStopped(this.state);
    }
  }

  /**
   * abort 某个符号的全部在途请求并把它们从表里删掉，返回 aborted 条数。
   *
   * `symbolId === null` 表示调用时还没有任何符号（首次 `showSymbol`），此时一定没有
   * 可 abort 的条目——直接返回 0，不必遍历。
   *
   * 为什么要**删键**而不只是 abort：`endRequest` 只在请求的 `finally` 里执行，而一个
   * 被 abort 的请求会不会走到 `finally` 取决于底层是否真的响应 abort（`extension.ts`
   * 的 `explain()` 路径不检查 signal）。键不删就会永久滞留，`inFlight.has()` 便会对
   * 后续请求返回 true。键里带 `symbolId` 后这种滞留只影响旧符号自己，但旧符号的那一层
   * 从此再也发不出请求——今天碰不到，等「切回旧符号」就很真实了，所以一并清掉。
   *
   * 忙闲状态的处理：只有**旧符号的条目是最后几条**（清完表空）时才归零 `busy` 并停
   * 计时器——旧请求不会再 `endRequest` 走到（键已被删），不归零面板会一直转圈到下一次
   * 请求。若表里还有别的符号的请求，`busy` 保持 `true`，交给它们的 `endRequest` 收尾，
   * 不要在这里无条件清掉，否则正在等新符号结果的面板会提前失去「请求中」标记。
   */
  private abortSymbolRequests(symbolId: string | null): number {
    if (symbolId === null) return 0;
    let aborted = 0;
    for (const [key, entry] of this.inFlight) {
      if (entry.symbolId !== symbolId) continue;
      this.inFlight.delete(key);
      try {
        entry.controller.abort();
      } catch {
        // 与 abortAll 同口径：abort 本身不该抛，抛了也不能中断清理。
      }
      aborted += 1;
    }
    // 旧符号的键全删后若表空，忙闲状态必须归零，否则面板会一直转圈到下一次请求。
    if (this.inFlight.size === 0 && aborted > 0) {
      this.stopElapsedTimer();
      this.busyStartedAt = undefined;
      this.state = { ...this.state, busy: false, busyElapsedMs: 0 };
    }
    return aborted;
  }

  /** 每 `ELAPSED_TICK_MS` 刷新一次已用时长，供 8s 进度提示。 */
  private startElapsedTimer(): void {
    this.stopElapsedTimer();
    this.elapsedTimer = setInterval(() => {
      if (this.busyStartedAt === undefined) return;
      const elapsed = Date.now() - this.busyStartedAt;
      this.state = { ...this.state, busyElapsedMs: elapsed };
      this.pushState();
    }, ELAPSED_TICK_MS);
  }

  private stopElapsedTimer(): void {
    if (this.elapsedTimer !== undefined) {
      clearInterval(this.elapsedTimer);
      this.elapsedTimer = undefined;
    }
  }

  /**
   * abort 全部在途请求并清空表（`dispose` / view 销毁 / 扩展停用时）。
   */
  private abortAll(): void {
    this.resetRelatedRanking();
    this.relatedNavigation?.abort();
    this.cancelCallUsages();
    // 候选搜索也要停：它是子进程，留着不在面板里显示的结果只会白烧 CPU。
    this.proposalFilter?.abort();
    this.definitionSearch?.abort();
    this.proposalSnapshot = undefined;
    this.proposalSearch?.abort();
    this.proposalSearch = undefined;
    for (const { controller } of this.inFlight.values()) {
      try {
        controller.abort();
      } catch {
        // abort 本身不该抛；真抛了也不能让清理流程中断。
      }
    }
    this.inFlight.clear();
    this.stopElapsedTimer();
    this.busyStartedAt = undefined;
    this.state = { ...this.state, busy: false, busyElapsedMs: 0 };
    this.pushState();
  }

  /**
   * 用户点「停止」：abort 全部在途请求、清表、停计时，并把**仍是骨架**的层收尾成
   * 「已停止」（`panel-model.ts` 的 `markStopped`，那里写了「已有内容必须保留」的理由）。
   *
   * 为什么不能复用 `abortAll`：`abortAll` 只负责连接层面的清理（dispose / view 销毁
   * 用），不碰层状态；而「停止」是**用户动作**，必须留下可见的结果——否则用户点了
   * 「停止」只看到灰条消失、内容照样是空骨架（`setLayer` 对 skeleton→skeleton 是
   * 空操作），会以为按钮坏了。两者的共同部分（abort + 清表 + 停计时）在这里写一遍，
   * 不合并是因为它们的语义与后续状态变换不同，混在一起以后改一处会误伤另一处。
   *
   * 幂等：没有在途请求时也只是把骨架收尾一次，重复点「停止」不会报错。
   */
  private stopAll(): void {
    this.relatedNavigation?.abort();
    this.resetRelatedRanking();
    this.cancelCallUsages(true);
    // 用户点「停止」就是要一切安静下来：候选搜索的子进程也停。
    this.proposalFilter?.abort();
    this.definitionSearch?.abort();
    this.proposalSnapshot = undefined;
    this.proposalSearch?.abort();
    this.proposalSearch = undefined;
    const aborted = this.inFlight.size;
    for (const { controller } of this.inFlight.values()) {
      try {
        controller.abort();
      } catch {
        // 与 abortAll 同口径：abort 不该抛，抛了也不能中断清理。
      }
    }
    // 清表：让用户点完「停止」立刻重试时不被残留键挡住（`requestLayer` 用
    // `inFlight.has(key)` 去重）。被 abort 的请求随后仍会走 `finally` → `endRequest`，
    // 那时表已空，会进到「最后一条收尾」分支，由 `stopRequested` 触发归一（见下）。
    this.inFlight.clear();
    this.stopElapsedTimer();
    this.busyStartedAt = undefined;
    this.stopRequested = aborted > 0;
    // `markStopped` 负责「只改 skeleton 层」与忙闲归零，规则集中在纯函数里可单测。
    this.state = markStopped(this.state);
    this.deps.log('panel.stop', { aborted });
    this.pushState();
  }

  private pushState(): void {
    this.post({ type: 'state', payload: this.state });
  }

  /**
   * 投递一份出站消息给**所有已握手**的承载（侧栏视图 + 编辑器面板）。
   *
   * `focus-input` 只发给侧栏主视图：编辑器面板不在 `views` 里（它是独立的
   * `WebviewPanel`，见 `editor-panel.ts`），而侧栏将来若再加并列视图，抢焦点的也应当
   * 只有用户当前盯着的那一个。
   */
  private post(message: PanelOutboundMessage): void {
    for (const [viewType, attachment] of this.views) {
      if (!attachment.ready || (message.type === 'focus-input' && viewType !== PANEL_VIEW_TYPE)) continue;
      this.postToView(attachment.view, message);
    }
    if (this.editor !== null && this.editor.ready) this.postToWebview(this.editor.webview, message);
  }

  private postToView(view: vscode.WebviewView, message: PanelOutboundMessage): void {
    this.postToWebview(view.webview, message);
  }

  /** `WebviewView` 与 `WebviewPanel` 的共同部分：`webview.postMessage` + 失败只记日志。 */
  private postToWebview(webview: vscode.Webview, message: PanelOutboundMessage): void {
    void webview.postMessage(message).then(
      (delivered) => {
        if (!delivered) this.deps.log('panel.post.undelivered', { type: message.type });
      },
      (err: unknown) => {
        this.deps.log('panel.post.failed', { type: message.type, error: errorText(err) });
      }
    );
  }

  /* ---------------------------------------------------------------- */
  /* 七、面板显隐与 HTML                                                */
  /* ---------------------------------------------------------------- */

  /**
   * `show(preserveFocus)`（03 §4.2 第 3 点）：
   * - `preserveFocus=true`：不抢焦点，编辑器里继续敲键盘；
   * - `preserveFocus=false`：抢焦点，用户准备输入或读新内容。
   * 被折叠（`visible === false`）时先 `show(true)` 展开，再按请求的焦点策略
   * `show(preserveFocus)`（03 §4.2 流程图第 1461 行）。
   */
  private reveal(preserveFocus: boolean): void {
    const view = this.views.get(PANEL_VIEW_TYPE)?.view;
    if (view === undefined) return;
    if (!view.visible) view.show(true);
    view.show(preserveFocus);
  }

  /** `media/` 的 URI：优先用注入的 `extensionUri`，否则从 `__dirname` 上溯一级。 */
  private mediaUri(): vscode.Uri {
    const root =
      this.deps.extensionUri ??
      vscode.Uri.joinPath(vscode.Uri.file(__dirname), '..');
    return vscode.Uri.joinPath(root, 'media');
  }

  /**
   * 生成 webview HTML。
   *
   * CSP（任务硬要求 5）：
   * `default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';`
   * 全部脚本必须带同一个 nonce；**不含 `unsafe-inline` / `unsafe-eval`**。
   * `style-src` 只放行 `cspSource`（扩展资源），所以 `media/panel.css` 能加载，
   * 而 `<style>` 内联样式与 `style="…"` 属性都会被拦——因此 `panel.css` 与
   * `panel.js` 都不写内联样式。
   *
   * 用户/模型文本一律不进 HTML：页面只有固定的 shell，内容由 `panel.js` 用
   * `textContent` 渲染（防 XSS）。这里唯一动态的字符串是 nonce 与 URI。
   */
  private renderHtml(webview: vscode.Webview, mediaUri: vscode.Uri, mode: PanelMode = 'sidebar'): string {
    const nonce = makeNonce();
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, 'panel.css'));
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, 'panel.js'));

    // 窄面板断点由 panel-model 的常量给出（03 §4.3 要点 5），通过 meta 传给 panel.js，
    // 避免两边各写一个 320 后漂移。
    //
    // `data-mode` 标出这块 shell 属于哪种承载：它不驱动渲染（首屏之后一律由
    // `PanelState.mode` 驱动 `panel.js`），但它是「编辑器面板没有先按侧栏渲染」
    // 的锚点——单测与端到端用例都按这个属性核对开的是编辑器区，将来若需要
    // 仅对编辑器面板生效的 CSS 也可以挂在这里。侧栏默认 `'sidebar'`，于是侧栏的
    // HTML 与引入编辑器面板之前逐字相同。
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="hover-ai-narrow" content="${String(PANEL_NARROW_BREAKPOINT_PX)}" />
<link rel="stylesheet" href="${styleUri.toString()}" />
<title>Hover AI 讲解</title>
</head>
<body>
<div id="root" class="panel-root" data-mode="${mode}" data-state="empty"></div>
<script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
  }
}

/**
 * 层状态的纯文本形式（复制用）。骨架/不支持返回 null：不把占位文案复制给用户。
 * 逻辑与 `media/panel.js` 的渲染一致，但这里是扩展侧，不共享 JS 文件。
 */
function layerPlainText(state: LayerState): string | null {
  switch (state.kind) {
    case 'content':
      return state.text;
    case 'failed':
      return `（加载失败：${state.message}）`;
    case 'unsupported':
      return `（${state.message}）`;
    case 'skeleton':
      return null;
  }
}

/** 给接线者：层的用户可见标题（`retryThis` 之类命令若要提示「正在重试详细解释」可直接用）。 */
export function layerTitle(layer: PanelLayer): string {
  return LAYER_TITLE[layer];
}
