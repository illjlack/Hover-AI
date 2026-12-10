/**
 * Hover AI 扩展入口：选区讲解、相关跳转、笔记与追问共用一个侧栏面板。
 * 不注册 AI HoverProvider，编辑器悬停由 clangd 等原生语言服务提供。
 */

import * as path from 'node:path';
import { createHash } from 'node:crypto';

import * as vscode from 'vscode';

import { createSelectionNotesStore } from './core/selection-notes.ts';
import { startNoteTracking } from './vscode/note-tracking.ts';
import { defaultConfigPath, readConfigFileToken } from './core/credentials.ts';
import { ensureConnectionFile } from './core/connection-file.ts';
import { FileConnection } from './vscode/file-connection.ts';
import { explainCallUsages } from './core/call-usage.ts';
import { buildDiagnoseReport } from './core/diagnose.ts';
import type { DiagnoseInput } from './core/diagnose.ts';
import { LlmClient, listModels, verifyOpenAiConnection } from './core/llm/client.ts';
import { BudgetExhaustedError } from './core/budget-port.ts';
import { askCodeAnalysis, explainCodeAnalysis } from './core/code-analysis.ts';
import type { CodeAnalysisInput } from './core/code-analysis.ts';
import { GatewayError } from './core/llm/errors.ts';
import { createLogger, teeLogger } from './core/log.ts';
import type { Logger } from './core/log.ts';
import { createMemoryLru } from './core/cache/memory.ts';
import type { MemoryLru } from './core/cache/memory.ts';
import { createTagIndexSource } from './core/index/tags-source.ts';
import type { TagIndexSource } from './core/index/tags-source.ts';
import { initSyntax } from './core/parse/treesitter.ts';
import type { SyntaxHandle } from './core/parse/treesitter.ts';
import { loadGlossary } from './core/prompt/glossary.ts';
import type { GlossaryEntry } from './core/prompt/glossary.ts';

import { registerCommands } from './vscode/commands.ts';
import { captureSelectionAnalysis, codeSelectionKey, historySource, isCpp, isDiffEditor } from './vscode/code-analysis.ts';
import type { CapturedCodeAnalysis } from './vscode/code-analysis.ts';
import { readSelectionHistory } from './vscode/selection-history.ts';
import { findCallRelationships, findCallRelationshipsAt, revealCallLocation, selectionFunctionPosition, selectionNavigationTargets } from './vscode/call-hierarchy.ts';
import { createFollowupReadingTools, createReadingTools, hasSensitiveReadingMaterial, readCallUsageContext } from './vscode/reading-tools.ts';
import { filterSearchProposals } from './core/search-filter.ts';
import { readingContextAllowed } from './core/config.ts';
import { createBudgetStore } from './vscode/budget-store.ts';
import type { BudgetStore } from './vscode/budget-store.ts';
import { gotoDefinitionForQuery, gotoFuzzy, workspaceFolderForUri } from './vscode/fuzzy.ts';
import type { FuzzyDeps } from './vscode/fuzzy.ts';
import { askProject, projectMapServiceFor, resetProjectMapServices, workspaceRootForMap } from './vscode/project-map.ts';
import type { ProjectMapService } from './core/project/service.ts';
import { moduleRoleForPath } from './core/project/module-role.ts';
import type { Trail } from './core/project/trail.ts';
import { EMPTY_TRAIL, pushTrail, trailForPrompt } from './core/project/trail.ts';
import { CONNECTION_STATE_KEY, OPENAI_MODEL_STATE_KEY, OPENAI_SECRET_KEY, projectProfileOf, readOpenAiModel, readVscodeConfig } from './vscode/config.ts';
import type { ConnectionProvider, HoverAiConfigSnapshot, OpenAiModelSelection } from './vscode/config.ts';
import {
  createChannelLogger, createExtensionTokenReader, createPanelExplainer, createSecretTokenReader, documentRevisionOf,
  hoverCachedToLayerState, panelExplanationKey, projectProfileFor, resolveDocumentText, symbolRefOf, workspaceDocumentUri, workspaceRootOf,
} from './vscode/adapters.ts';
import { openPersistCache } from './vscode/persist-cache.ts';
import type { PersistLookup } from './vscode/persist-cache.ts';
import { ProposalTargets, proposalScopeOf, searchProposals } from './vscode/proposals.ts';
import { PanelController, PANEL_VIEW_TYPE } from './vscode/panel.ts';
import type { PanelDeps } from './vscode/panel.ts';
import { createStatusBar } from './vscode/statusbar.ts';
import type { HoverAiStatus, StatusBar } from './vscode/statusbar.ts';
import type { GatewayState, HoverCached } from './core/hover-state.ts';
import type { LayerState, PanelLayer, PanelSymbol } from './core/panel-model.ts';
import type { SymbolRef } from './core/types.ts';

/** esbuild 在构建期注入（`esbuild.mjs` 的 `define`）。tsc 检查时不存在，故声明为可选。 */
declare const __HOVER_AI_VERSION__: string | undefined;

/**
 * 扩展级的可变状态。
 *
 * 为什么不用模块级 `let`：`deactivate` 之后宿主可能在同一进程里再次 `activate`
 * （Reload Window 不保证新进程），模块级状态会跨激活残留。把状态收进这个对象，
 * 每次 `activate` 新建一份，`dispose` 时整份丢掉。
 */
interface ExtensionState {
  /**
   * **悬停与面板共享**的 L0/L1 内容缓存（进程内 LRU）。
   *
   * 为什么放在扩展级 `state` 里而不是各自内部新建：实机测到「悬停已拿到 L0/L1，再打开
   * 同一符号的面板又发 4 次网关请求」。根因是 `createHoverProvider` 与 `createPanelExplainer`
   * 各建一份 `MemoryLru`，两处读写的根本不是同一张表。这里在 `activate` 里构造一次，
   * 同一实例同时交给悬停 provider（`core.memory`）与面板 L0/L1（`ExplainerOptions.memory`），
   * 于是面板请求 L0/L1 时命中的正是悬停写进去的那条。L2/L3 不走这份镜像（它们是独立的
   * `explainDeep` 请求），共享与否不影响它们。
   *
   * 生命周期与 `hoverHandle` 一起：`clearCache` 命令清的也是这一份（见 {@link clearHoverMemory}），
   * 所以清完后面板与悬停都会一起回到冷启动——这正是用户点「清空缓存」时期望的效果。
   */
  sharedMemory: MemoryLru<HoverCached>;
  /**
   * tags 索引的**惰性持有者**（`core/index/tags-source.ts`），悬停与面板共用这一份。
   *
   * 它回答的是「调用关系里每个被调符号定义在哪个文件的第几行」——`extract` 拿到它
   * 才会产出带 `relPath` + `line` 的 `callees`（`ExtractIndexDeps.tagIndex`）。
   *
   * **持有者是惰性的**：`createTagIndexSource` 的构造不碰磁盘；第一次 `get()` 才去
   * `<workspaceRoot>/.codeindex/` 找 `graphic.tags` / `all.tags`，都找不到就返回
   * `null`（调用关系退到改造前的值，功能不残缺，只是没有定义位置）。
   * 注意 `registerHover` / `registerPanel` 会在注册时各调一次 `get()`，所以实际上
   * 索引在 `activate`（enabled 时）就被解析了——`createTagIndex` 构造是 0 ms
   * （`VERIFIED-FACTS` §5.1），这点磁盘探测是激活成本里的噪声，不会拖慢第一次悬停。
   * 失败/缺失的结论同样缓存，注册被重复执行（配置事件）时不会再探一次。
   *
   * 为什么是扩展级单例：`createTagIndex` 打开的是一份 fd + 已查名字的缓存，悬停与
   * 面板各建一份会重复做 IO 与缓存。`deactivate` 里 `dispose()` 关 fd。
   */
  tagIndexes: Map<string, TagIndexSource>;
  /**
   * 面板控制器（`src/vscode/panel.ts` 的 `PanelController`）。`enabled === false`
   * 时为 null，与 `hoverRegistration` 同一生命周期：撤销面板时先 `dispose()` 它
   * （abort 在途请求），再置 null。
   */
  panel: PanelController | null;
  /**
   * `registerWebviewViewProvider` 返回的 Disposable。独立于 `panel`：注册可能已 dispose
   * 而控制器还需要 `dispose()` 清在途请求，两者分开置 null 才不会漏释放。
   */
  panelRegistration: vscode.Disposable | null;
  /** 网关探测的取消句柄；`deactivate` 时 abort。M3 只有这一个在途请求。 */
  probeAbort: AbortController | null;
  /** 最近一次配置快照的 clamp 提示；状态栏重绘时要把它带上，不能只在变更那一次显示。 */
  notices: string[];
  /** 最近一次已知状态；配置变更后重绘状态栏要用它，避免被「启动中」覆盖回去。 */
  lastStatus: HoverAiStatus;
  /** 配置快照的当前值。`getConfig()` 读它，命令与 hover 都拿这一份。 */
  config: HoverAiConfigSnapshot;
  /**
   * 预算账本（`05` §7.2）：`activate` 时读回 `<globalStorage>/budget.json`，`deactivate`
   * 时写回。**悬停与面板共用这一份**——护栏看的是「整个扩展今天打了多少次网关」，
   * 两条路径各建一份账本会各记各的，日上限实际变成两倍。
   *
   * 每次激活新建（`activate` 里 `createBudgetStore`）：`deactivate` 后整份丢掉，
   * 与 `sharedMemory` 同理由——模块级单例会让计数跨激活残留。
   */
  budget: BudgetStore;
  /**
   * 持久内容缓存（`<globalStorage>/cache.db`）的窄接口。**懒开库**：第一次悬停时才
   * 真正打开，打开失败就永久降级为「没有持久缓存」（理由见 `persist-cache.ts`
   * 文件头）。
   *
   * 它让「重启 VS Code 后仍能命中上次的解释」成立：内存 LRU 每次激活都是空的，
   * 而这张库是跨进程的。命中它时悬停路径**不发网关请求、不记预算**——与内存命中同待遇。
   *
   * `deactivate` 里必须 `dispose()`（关库）。`null` 表示本激活实例还没构造它
   * （只在 `activate` 准备阶段，之后一直是对象）。
   */
  pages: Map<string, PersistLookup>;
  openWorkspaceCache(root: string): PersistLookup;
  /**
   * 持久缓存画像要的慢资源（tree-sitter 句柄、术语表）。见 `profileSyntaxOf` /
   * `profileGlossaryOf`：同一激活内复用，`deactivate` 后随 `ExtensionState` 丢弃。
   */
  profileInputs: ProfileInputs;
  /**
   * 「问项目」的项目地图服务（`core/project/service.ts`）。
   *
   * 一个工作区一份，按根 `fsPath` 缓存在模块级 `services` 里（见 `vscode/project-map.ts`）；
   * 这里是**本激活实例**持有的那一份，`deactivate` 时连同在途扫描一起作废。
   *
   * 为什么需要扩展级字段：后台建图（`build()`）是长任务，要在 `activate` 里发起、
   * 在命令里复用、在停用时 abort。三个时机都不在同一个闭包里，只能挂在状态上。
   *
   * `null` 表示当前没有可建图的工作区（未打开文件夹，或本激活还没轮到它）。
   */
  projectMap: {
    root: string;
    service: ProjectMapService;
    /** 后台扫描的取消句柄；`deactivate` 时 abort。建图完成后仍保留（幂等 abort）。 */
    abort: AbortController;
  } | null;
  /**
   * 阅读路径：用户这次阅读里看过哪些符号、按什么顺序（从早到晚）。
   *
   * 追问时把最近几步写进 prompt，模型才知道「我们正在研究哪条路径」，而不是把每个
   * 新符号当孤立对象解释。**跨符号**，所以不属于 `PanelState`（那个换符号就重建），
   * 也不落盘：阅读路径的生命周期是「这次阅读」，重启后从头开始是合理的。
   *
   * 纯函数在 `core/project/trail.ts`；这里只持有当前值。
   */
  trail: Trail;
}

/** 当前激活实例的状态。`deactivate` 置空。 */
let state: ExtensionState | null = null;

/**
 * 网关探测的结论。`null` 表示「没有令牌，没发请求」——它与「发了但连不上」在
 * 用户侧的处置不同（前者要去设置令牌，后者要查网络/网关），所以不能合并成布尔。
 */
type ProbeOutcome = 'reachable' | 'no-token' | 'auth-error' | 'unreachable';
type ReadConnectionToken = (snapshot: HoverAiConfigSnapshot) => Promise<string | null>;

/**
 * 探测网关：调 `core/llm/client.ts` 的 `listModels`（`/v1/models`，不产生计费）。
 *
 * 走 core 的客户端而不是裸 `fetch`：错误分类（网络 / 鉴权 / 5xx）在
 * `core/llm/errors.ts` 里已经定好，状态栏要区分「离线」与「令牌无效」，
 * 自己再写一遍 `response.ok` 判断只会多出第二套口径。
 *
 * 超时取 2s（03 §1.3 第 5 步），与悬停的 `hardTimeoutMs` 无关：探测是后台动作，
 * 用户此时已经在正常编辑，等太久只会让状态栏长期停在「启动中」。
 */
async function probeGateway(
  snapshot: HoverAiConfigSnapshot,
  token: string | null,
): Promise<ProbeOutcome> {
  if (token === null) {
    // 没有令牌不可能探通，也不必发请求（避免一次无意义的 401 计入日志）。
    return 'no-token';
  }
  try {
    await listModels({ ...snapshot.runtime, timeoutMs: 2000 }, token);
    return 'reachable';
  } catch (err) {
    // 限制型 Key 可能允许生成但禁止列模型。用相同的固定提示验证生成权限。
    if (snapshot.runtime.provider === 'openai' && err instanceof GatewayError && err.status === 403) {
      await verifyOpenAiConnection(snapshot.runtime, token);
      return 'reachable';
    }
    if (snapshot.runtime.provider === 'openai') throw err;
    // `GatewayError.kind` 见 core/llm/errors.ts；鉴权失败单独归类，其余一律离线。
    if (err instanceof GatewayError && err.kind === 'auth') return 'auth-error';
    return 'unreachable';
  }
}

/**
 * 持久缓存**画像**要的两份慢资源：tree-sitter 句柄与术语表。
 *
 * 为什么单独一份、不复用 `createHoverExplainer` 的内部件：那份 runtime 收在
 * `adapters.ts` 的闭包里，宿主的公开接口拿不到，而 `adapters.ts` 不在本轮改动范围内。
 *
 * 为什么收在 `ExtensionState` 而不是模块级变量：
 * - 跨激活不能残留（`deactivate` 后句柄属于上一个实例的库/解析器）；
 * - 同一激活内 `registerHover` 可能被调用多次（配置事件），必须复用同一份，
 *   否则每次配置变更都会重新加载 grammar（每次悬停前的配置变更都可能触发）。
 *
 * 失败缓存：句柄初始化失败后不再重试（与 `adapters.ts:ensureSyntax` 同一策略），
 * 否则同一进程内反复撞同一个 wasm 缺失只会刷日志。术语表读失败降级成空表。
 */
interface ProfileInputs {
  /** 懒初始化的句柄；`null` 表示还没开始。失败时 resolve 成 null 并保持。 */
  syntax: Promise<SyntaxHandle | null> | null;
  /** 读一次后缓存；`null` 表示还没读。 */
  glossary: GlossaryEntry[] | null;
}

/** 取（必要时初始化）画像用的 tree-sitter 句柄。失败只降级、不抛。 */
function profileSyntaxOf(
  stateRef: ExtensionState,
  extensionPath: string,
  logger: Logger,
): Promise<SyntaxHandle | null> {
  stateRef.profileInputs.syntax ??= initSyntax(extensionPath).catch((err: unknown) => {
    logger.warn('persist.profile.syntax-init-failed', { error: errorMessage(err) });
    return null;
  });
  return stateRef.profileInputs.syntax;
}

/**
 * 画像要的术语表：与 explain 路径读同一个 `data/glossary.json`。
 *
 * `glossaryVersion()` 由内容哈希派生，所以两边即使各读一次也得到同一个版本号——
 * `content_key` 的第 9 段不会分裂。读失败降级成空表（与 `adapters.ts` 一致）。
 */
function profileGlossaryOf(
  stateRef: ExtensionState,
  extensionPath: string,
  logger: Logger,
): GlossaryEntry[] {
  if (stateRef.profileInputs.glossary !== null) return stateRef.profileInputs.glossary;
  try {
    stateRef.profileInputs.glossary = loadGlossary(path.join(extensionPath, 'data', 'glossary.json'));
  } catch (err) {
    logger.warn('hover.glossary-load-failed', { error: errorMessage(err) });
    stateRef.profileInputs.glossary = [];
  }
  return stateRef.profileInputs.glossary;
}

const EMPTY_GLOSSARY: GlossaryEntry[] = [];

function tagIndexSourceFor(stateRef: ExtensionState, root: string, logger: Logger): TagIndexSource {
  let source = stateRef.tagIndexes.get(root);
  if (source === undefined) {
    source = createTagIndexSource({ workspaceRoot: root, logger });
    stateRef.tagIndexes.set(root, source);
  }
  return source;
}

function projectTags(stateRef: ExtensionState, ref: SymbolRef, logger: Logger) {
  if (projectProfileFor(ref) !== 'openharmony') return undefined;
  const root = workspaceRootOf(ref);
  return root === undefined ? undefined : (tagIndexSourceFor(stateRef, root, logger).get() ?? undefined);
}

/** `registerPanel` 的依赖：与 `HoverDeps` 共享 logger / token / 扩展路径，但不需要状态栏。 */
interface PanelDepsCtx {
  logger: Logger;
  /** `context.extensionUri`：传给 `PanelController` 拼 `media/panel.*` 的资源根。 */
  extensionUri: vscode.Uri;
  notes?: ReturnType<typeof createSelectionNotesStore>;
  notesChanged?: () => void | Promise<void>;
  onUnpin?: () => void;
  /** `context.extensionUri.fsPath`：`createHoverExplainer` 用它定位 `data/glossary.json`。 */
  extensionPath: string;
  getToken: ReadConnectionToken;
  createClient(snapshot: HoverAiConfigSnapshot, token: string): LlmClient;
  /** 所属模块的一句话角色（与 `HoverDeps.moduleRoleFor` 同一个回调）。 */
  moduleRoleFor: (ref: SymbolRef) => string | null;
  /**
   * 按「提示出口」取一份模糊跳转依赖：命令入口用状态栏 + toast，面板入口把提示
   * 收进面板自己的错误条。装配本身在 `activate` 里只写一份，两处行为不漂移。
   */
  fuzzyDepsForNotify: (notify: (message: string) => void) => FuzzyDeps;
}

async function openReadingDefinition(
  document: vscode.TextDocument,
  range: vscode.Range,
  syntax: () => Promise<SyntaxHandle | null>,
  signal: AbortSignal,
  unchanged: () => boolean,
  logger: Logger,
  rank?: PanelDeps['filterProposals'],
): Promise<void> {
  if (!unchanged()) throw new Error('源码已变更，请重新选择要跳转的代码。');
  const deadline = AbortSignal.timeout(3500);
  let matches: Awaited<ReturnType<typeof selectionNavigationTargets>>;
  try {
    matches = await selectionNavigationTargets(document, range, syntax, AbortSignal.any([signal, deadline]));
  } catch (err) {
    if (signal.aborted) return;
    if (deadline.aborted) throw new Error('查找相关定义超时；可刷新索引后重试，或在输入框按名搜索。');
    throw err;
  }
  if (signal.aborted) return;
  if (!unchanged()) throw new Error('源码已变更，请重新选择代码。');
  const available = matches.filter(({ document: target, version }) => target.version === version && !target.isClosed);
  if (available.length === 0) throw new Error('没找到可确认的定义。可选中函数名或标识符重试，或在下方按名字搜索。');
  const only = !rank && available.length === 1 && available[0]?.source === 'provider' ? available[0] : undefined;
  let choices = (only ? [] : available).map((target, index) => ({
    label: target.name,
    description: `${vscode.workspace.asRelativePath(target.document.uri, true)}:${target.range.start.line + 1}:${target.range.start.character + 1}`,
    detail: target.source === 'local' ? '当前文件候选，未由语言服务确认' : '语言服务定义',
    id: 'd' + index, target,
  }));
  let hint = '确认要打开的定义';
  if (rank) {
    const rows = choices.map(({ id, target }) => ({ targetId: id, name: target.name, kind: target.source === 'local' ? 'candidate' : 'definition',
      path: target.document.uri.path.split('/').at(-1) || '', line: target.range.start.line + 1,
      column: target.range.start.character + 1, signature: '', usage: false }));
    try {
      const ranked = await rank('选区中的相关定义', rows, signal);
      if (ranked.status === 'filtered' && ranked.items.length) {
        const byId = new Map(choices.map(choice => [choice.id, choice]));
        const ordered = [...new Set(ranked.items.map(row => byId.get(row.targetId)).filter(choice => choice !== undefined))];
        const picked = new Set(ordered);
        choices = [...ordered, ...choices.filter(choice => !picked.has(choice))].map(choice => ({
          ...choice, detail: choice.detail + ' · ' + (picked.has(choice)
            ? ranked.reasons?.[choice.id] ?? 'AI 推荐（未附理由）' : '本地候选 · 未获 AI 推荐'),
        }));
      } else hint = ranked.status === 'filtered' ? 'AI 未推荐候选；按本地顺序显示' : 'AI 排序不可用；按本地顺序显示';
    } catch { hint = 'AI 排序不可用；按本地顺序显示'; }
    if (signal.aborted || !unchanged() || available.some(t => t.document.isClosed || t.document.version !== t.version)) return;
  }
  const choice = only ?? (await vscode.window.showQuickPick(choices, {
    title: 'Hover AI · 选区中的相关定义', placeHolder: hint,
  }))?.target;
  if (choice === undefined || signal.aborted) return;
  if (!unchanged() || choice.document.isClosed || choice.document.version !== choice.version) {
    throw new Error('相关源码已变更，请重新选择代码。');
  }
  const editor = await vscode.window.showTextDocument(choice.document, { preview: false, selection: choice.range });
  if (!signal.aborted) editor.revealRange(choice.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  logger.info('panel.relatedDefinitions.goto', { line: choice.range.start.line + 1, source: choice.source });
}

/** 由 `relPath` 定位符号所在文档的 URI：先找已打开文档，再按工作区文件夹拼绝对路径。 */
/**
 * 注册面板 provider（`registerWebviewViewProvider`）。
 *
 * 面板注册是**同步**的，不引入 `await`。`hoverAi.enabled`
 * 为 false 时整个函数不会被调用（`activate` 早退、配置事件走 `unregisterPanel`）。
 *
 * L0/L1 走 `createPanelExplainer({ ..., memory: stateRef.sharedMemory }).explain`：
 * 与悬停**共享同一份** `MemoryLru`，命中悬浮已写好的那一层时**不发网关请求**，
 * 未命中才打网关并合并回这份镜像。这修掉了「悬停拿到 L0/L1 后，打开同一符号的面板
 * 又发 4 次请求」的重复计费（根因记录见 `docs/notes/commander-open-issues.md` §44.1 / §44.6）。
 * L2/L3 走同一个 explainer 的 `explainDeep`（`core/explain-deep.ts`），它们是独立请求，
 * 不进这份镜像。L2/L3 失败一律翻成 `failed`，**绝不返回 `skeleton`**（灰条不会自己结束，§34.3）。
 *
 * 返回 `registration` 供 `context.subscriptions` 收纳；调用方同时把它存进
 * `stateRef.panelRegistration`，以便 `hoverAi.enabled` 关闭时主动撤销。
 */
function registerPanel(stateRef: ExtensionState, deps: PanelDepsCtx): vscode.Disposable {
  // 幂等：已注册（含 languagesChanged 之类的非开关变更）时直接返回既有注册，
  // 让调用方可以无脑 push 而不必判断。
  if (stateRef.panelRegistration !== null) return stateRef.panelRegistration;

  // 面板自己的解释器：L0/L1 与 L2/L3 **共用同一份** syntax / 术语表 / 配置缓存
  // （`createPanelExplainer`），避免为 L2/L3 再初始化一份 tree-sitter。runtime 与 hover
  // 那份各自独立（本对象收在闭包里，`deactivate` 后无人持有，不跨激活泄漏）；但 **L0/L1
  // 的内容镜像通过 `memory` 与 hover 共享**——共享的是「结果」，不是「解析器状态」。
  //
  // tags 索引与悬停共用**同一个持有者实例**：两边读的是同一份 fd 与名字缓存。
  // 没有索引时不带这个键（理由同 `registerHover`）。
  const explainer = createPanelExplainer({
    getConfig: () => stateRef.config,
    getToken: deps.getToken,
    createClient: deps.createClient,
    extensionPath: deps.extensionPath,
    logger: deps.logger,
    // 与悬停共享同一份 L0/L1 内容缓存：面板请求 L0/L1 时先查它，命中即不发网关。
    memory: stateRef.sharedMemory,
    // 与悬停共用同一本预算账：面板的 L0–L3 与追问都是真实网关请求，必须计入同一配额。
    budget: stateRef.budget.guard,
    tagIndexFor: (ref) => projectTags(stateRef, ref, deps.logger),
    // 面板的 L1 也补「定义位置」（与悬停同一份探测）：面板里看到的 L1 与悬停里的
    // 应由同一套材料生成，否则同一符号两处内容会不一致。
    definitionLookup: true,
    // 所属模块：与悬停同一个回调，同一符号在两处拿到同一角色（见 `moduleRoleForRef`）。
    moduleRoleFor: deps.moduleRoleFor,
    // 阅读路径：追问时把「这次阅读此前看过、且不是当前符号」的最近几步拼进 prompt，
    // 模型才知道「我们正在研究哪条路径」（`core/project/trail.ts`）。
    // 每次追问现取快照：请求发出后再切符号会改掉那个数组，而这次问题的上下文应当
    // 定格在发问那一刻。
    trailFor: (symbol) => trailForPrompt(stateRef.trail, symbol.symbolId),
  });

  const syntax = () => profileSyntaxOf(stateRef, deps.extensionPath, deps.logger);
  const proposalTargets = new ProposalTargets();
  // 所有讲解、定位与笔记操作共用同一控制器。
  const panelDeps: PanelDeps = {
    notes: deps.notes,
    notesChanged: deps.notesChanged,
    onUnpin: deps.onUnpin,
    configureConnection: async () => { await vscode.commands.executeCommand('hoverAi.configureConnection'); },
    findDefinition: async (symbol, signal, rank) => {
      const uri = workspaceDocumentUri(symbol);
      if (uri === undefined) throw new Error('无法确认原文件，请重新选择代码。');
      const document = await vscode.workspace.openTextDocument(uri);
      if (signal.aborted) return;
      const version = document.version;
      const row = symbol.line - 1;
      if (row < 0 || row >= document.lineCount
        || (symbol.documentRevision !== undefined && documentRevisionOf(document) !== symbol.documentRevision)
        || (symbol.documentRevision === undefined && symbol.documentVersion !== undefined && version !== symbol.documentVersion)) {
        throw new Error('源码已变更，请重新选择代码。');
      }
      const line = document.lineAt(row).text;
      const hits = [...line.matchAll(/(?:[\p{ID_Start}_$][\p{ID_Continue}$]*::)*~?[\p{ID_Start}_$][\p{ID_Continue}$]*/gu)]
        .filter(hit => hit[0] === symbol.name || hit[0]?.split('::').at(-1) === symbol.name);
      const match = hits.find(hit => hit.index === symbol.character) ?? (hits.length === 1 ? hits[0] : undefined);
      if (!match) throw new Error('无法确认原符号的位置，请重新选择代码。');
      const range = new vscode.Range(row, match.index, row, match.index + match[0].length);
      await openReadingDefinition(document, range, syntax, signal, () => !document.isClosed && document.version === version, deps.logger, rank);
    },
    // 面板常驻输入框：查询由用户手输，不读光标/选区。提示收进面板自己的错误条
    // （`notify` → webview 的 `error` 消息），不额外弹系统 toast——阅读时被打断的
    // 代价比命令面板里点一次还大。活动文档仍参与候选扫描（用户正看的文件优先）。
    findDefinitionInPanel: async (query: string, signal: AbortSignal): Promise<void> => {
      await gotoDefinitionForQuery(
        query,
        deps.fuzzyDepsForNotify((message) => panel.notifyError(message)),
        { document: vscode.window.activeTextEditor?.document, started: Date.now(), signal },
      );
    },
    // 相关跳转输入框：边输入边搜。每次新查询先 abort 上一次（子进程不能堆），
    // 结果用 `find-proposals` 出站消息推回面板，由 webview 渲染候选列表。
    // 搜索根按「活动文档所在工作区 → 文件所在目录 → 第一个工作区根」的顺序算，
    // 见 `proposals.ts` 的 `proposalScopeOf`。
    findProposals: (query: string, lockedTargetId?: string) => {
      const logger = deps.fuzzyDepsForNotify((message) => panel.notifyError(message)).logger;
      const search = searchProposals(query, {
        scope: proposalScopeOf(vscode.window.activeTextEditor?.document),
        targets: proposalTargets,
        lockedTargetId,
        logger,
        emit: (payload) => panel.postProposals(payload),
      });
      return { abort: search.abort };
    },
    openProposal: (id: string) => proposalTargets.open(id),
    autoRecommendProposals: () => vscode.workspace.isTrusted && vscode.workspace.getConfiguration('hoverAi').get<boolean>('searchAutoRecommend', true),
    filterProposals: async (query, items, signal, searchMetadataOnly) => {
      if (!vscode.workspace.isTrusted) throw new Error('工作区未受信任，已保留本地结果。');
      const snapshot = stateRef.config;
      if (!snapshot.enabled) return { status: 'fallback', items: [...items] };
      const token = await deps.getToken(snapshot);
      if (signal.aborted) return { status: 'cancelled', items: [...items] };
      if (!token) throw new Error('未配置 AI 连接，已保留本地结果。');
      const budget = stateRef.budget.guard;
      const verdict = budget.check('interactive');
      if (!verdict.allowed) throw new Error('AI 调用额度已用完，已保留本地结果。');
      const client = deps.createClient(snapshot, token);
      const result = await filterSearchProposals(query, items, async (options) => {
        signal.throwIfAborted();
        if (stateRef.config !== snapshot || !vscode.workspace.isTrusted) throw new Error('搜索设置已变化。');
        budget.record('interactive');
        return client.complete(options);
      }, { signal, timeoutMs: 7500, describeAll: searchMetadataOnly });
      if (stateRef.config !== snapshot || !vscode.workspace.isTrusted) return { status: 'fallback', items: [...items] };
      return result;
    },
    findCalls: (symbol, signal) => findCallRelationships(symbol, syntax, signal),
    revealCall: (location, signal) => revealCallLocation(location, syntax, signal),
    requestLayer: async (symbol: PanelSymbol, layer: PanelLayer, signal: AbortSignal): Promise<LayerState> => {
      // `SymbolRef` 的构造收在 `adapters.symbolRefOf` 里，L0/L1 与 L2/L3 用同一份
      // （`languageId: ''`、`documentVersion: -1` 的约定与理由见该函数注释）。
      const ref: SymbolRef = symbolRefOf(symbol);

      if (layer === 'L2' || layer === 'L3') {
        // 结果一定是 `content` 或 `failed`，**绝不返回 `skeleton`**：骨架在 webview 上是
        // 永不结束的呼吸灰条（`docs/notes/commander-open-issues.md` §34.3 记了这个坑）。
        // 读不到源码 / 没令牌 / 网关错误 / 找不到符号的翻译都在适配层完成
        // （`createDeepLayerRequester` + `deepFailureToLayerState`），成功/失败的日志也在
        // 那一层记（事件名 `panel.layer.deep` / `panel.layer.deepFailed`）。
        return await explainer.explainDeep(symbol, layer, signal);
      }

      const prevKey = panelExplanationKey(symbol, stateRef.config);
      const cached = await explainer.explain(ref, layer, signal);
      // 成功的 L0/L1 顺手记进「读者已看过」缓存，供后续 L2/L3 的 prompt 删掉对应行。
      // 只记成功的一侧：失败时 `cached` 两端都是 null，`recordL0` / `recordL1` 对 null
      // 是无操作，旧值保留（宁可多带几行，也不要把一次网络失败当成「读者没看过」）。
      //
      // 并发取舍：`openPanel` 会把四层同时发出，L2 可能早于 L0/L1 返回。此时 `prev`
      // 尚空，prompt 里只是多带几行读者状态——不影响正确性。真正的强约束要等面板能
      // 把 `state.layers` 传进来，那需要改 `PanelDeps.requestLayer` 的签名（另一个
      // 文件的所有权），不在本轮范围。
      if (!signal.aborted) {
        explainer.prev.recordL0(prevKey, cached.l0);
        explainer.prev.recordL1(prevKey, cached.l1);
      }
      return hoverCachedToLayerState(layer, cached);
    },
    // 追问（L4）：走面板解释器的 `followup` 入口——它与 L0–L3 共用同一份 runtime
    // 与「读者已看过」的 prev 缓存，不新建第二套解释器/令牌读取。`runFollowup` 的
    // `failed` 已翻成中文并在这里抛成异常，由 `PanelController.ask` 的 `onRequestFailure`
    // 推给 webview 错误条；`ok` / `off-topic` 都返回一段可 `appendTurn` 的回答。
    requestFollowup: (symbol, question, history, signal) =>
      explainer.followup(symbol, question, history, signal),
    locate: async (symbol: PanelSymbol): Promise<void> => {
      const uri = workspaceDocumentUri(symbol);
      if (uri === undefined) {
        deps.logger.warn('panel.locate.notFound', { relPath: symbol.relPath });
        // 缺陷 3：原先这里只 warn 后 return，从 `PanelController.locate` 看是一次「成功」，
        // 于是用户点「定位」后什么都不发生。这里**抛错**而不是自己弹提示：控制器已经
        // 有统一的失败文案路径（`panel.ts` 的 `notifyUser`），两处各弹一次会重复提示，
        // 而「找不到文件」与「打开文档抛错」对用户是同一件事——定位没成。
        // 文案带文件名而不带绝对路径：用户认得自己刚悬停的符号，不需要看一长串路径。
        throw new Error(`该文件不在当前工作区中（${symbol.relPath}）`);
      }
      const document = await vscode.workspace.openTextDocument(uri);
      const line = Math.max(0, symbol.line - 1); // 1-based → 0-based
      const position = new vscode.Position(line, 0);
      const editor = await vscode.window.showTextDocument(document, { preview: false });
      // 03 §4.5：定位用 revealRange(InCenter)，不移动打字光标以外的选择范围。
      editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
      editor.selection = new vscode.Selection(position, position);
    },
    copy: async (text: string): Promise<void> => {
      await vscode.env.clipboard.writeText(text);
    },
    // 缺陷 3/4 的可见反馈实现：控制器只认 `(message, level)` 这个窄接口，不认识
    // `vscode.window`（理由见 `PanelDeps.notify`）。用非模态的 `show*Message` 而不是
    // 模态框：定位/复制都是高频小动作，弹模态会打断阅读。
    // `void` 丢弃返回的 Thenable：提示本身没有后续，也不需要 await 阻塞调用方。
    notify: (message: string, level: 'info' | 'warning'): void => {
      if (level === 'warning') {
        void vscode.window.showWarningMessage(message);
      } else {
        void vscode.window.showInformationMessage(message);
      }
    },
    log: (event: string, data?: Record<string, unknown>): void => {
      deps.logger.info(event, data);
    },
    // **不传 panelTimeoutMs**：用 `PanelController` 的默认 8000ms（05 §M5 的 U14），
    // 不是 hover 的 hardTimeoutMs=2500。
    extensionUri: deps.extensionUri,
  };

  const panel = new PanelController(panelDeps);
  stateRef.panel = panel;
  // 只注册一个视图。早期版本另有一个镜像容器（活动栏第二个 Hover AI 图标）用来
  // 「并排看两份」，但它和主视图共享同一个 `PanelController`，多出来的是一个
  // 重复入口而不是第二个会话；VS Code 原生支持把视图拖到辅助侧栏，够用。
  const registration = vscode.window.registerWebviewViewProvider(
    PANEL_VIEW_TYPE,
    panel,
    panel.registrationOptions,
  );
  stateRef.panelRegistration = registration;
  deps.logger.info('panel.registered', { viewType: PANEL_VIEW_TYPE });
  return registration;
}

/** 撤销面板：先 `dispose()` 控制器（abort 在途请求），再释放注册，最后置 null。 */
function unregisterPanel(stateRef: ExtensionState, logger: Logger): void {
  if (stateRef.panelRegistration === null && stateRef.panel === null) return;
  stateRef.panel?.dispose();
  stateRef.panel = null;
  stateRef.panelRegistration?.dispose();
  stateRef.panelRegistration = null;
  logger.info('panel.unregistered', { reason: 'disabled' });
}

/** 探测失败时状态栏 tooltip 的一句话（03 §6.1 / §6.2：每种失败要给下一步动作）。 */
const PROBE_DETAIL: Readonly<Record<Exclude<ProbeOutcome, 'reachable'>, string>> = {
  'no-token': '未配置 AI 连接：运行「Hover AI: 配置 AI 连接」后重试。',
  'auth-error': '网关鉴权失败：令牌可能已过期，运行「Hover AI: 设置网关令牌」重新填写。',
  unreachable: '网关不可达：检查网络与 hoverAi.baseUrl；此时只使用本地缓存与离线提示。',
};

/**
 * hover 的同步读取器所依赖的两个可变事实：网关结论、令牌存在性。
 *
 * 由探测函数写、由 hover 的 `gateway()` / `hasToken()` 读。收成一个对象是为了让
 * 「重新探测」（`setToken` 之后）与首次探测共用同一份状态，而不是各写各的闭包变量。
 */
interface ProbeLive {
  /** 网关状态。初值 `'online'`：未知时不阻断请求，让真实网关决定成败。 */
  gatewayState: GatewayState;
  /**
   * 是否有令牌。初值 `null` = **未知**（尚未读到），不是 false：`decide()` 第 5 条是
   * 硬闸，若未知时按 false 处理，慢网下首屏会稳定显示「未配置令牌」引导卡（令牌其实配好了）。
   */
  hasTokenFlag: boolean | null;
  /**
   * 最近一次连接结论。诊断用它区分未配置、鉴权错误和后台检查未通过。
   * 成功的实际讲解请求也可以确认连接可用。
   */
  probeOutcome: ProbeOutcome | null;
  detail?: string | undefined;
}

/**
 * 探测网关并把结论落到状态栏与 `live`（03 §1.3 第 5 步；`setToken` 之后可重复调用）。
 *
 * **不返回 Promise**：调用方（`activate` 与 `reprobeGateway` 钩子）都不 await 它。
 * 每次调用新建一个 `AbortController` 赋给 `stateRef.probeAbort`，于是同一个激活实例内
 * 重复探测会**覆盖**旧的代数标记，旧探测醒来时因 `stateRef.probeAbort !== probeAbort`
 * 丢弃结论——不会出现「旧结论盖掉新结论」。
 *
 * 语义（抽取时逐条保持，勿改）：
 * - 令牌在 `tokens.getToken()` 之后**不隔任何 await** 落成 `hasTokenFlag`，把「未知」
 *   窗口压到最短；
 * - 读令牌抛错时保持 `null`（未知），不落成 false——读失败不等于没有令牌；
 * - 探测用发起时刻的最新快照（`stateRef.config` 在 await 前读一次）。
 *
 * `tokens` 与 hover / 面板用的是**同一个读取器实例**（`activate` 里构造的那一份），
 * 因此 `hoverAi.authMode` 对两条路径同时生效，不会出现「探测说有令牌、hover 说没有」。
 */
function runGatewayProbe(
  stateRef: ExtensionState,
  statusBar: StatusBar,
  logger: Logger,
  readToken: ReadConnectionToken,
  live: ProbeLive,
  verified?: { model: string; key: string },
): void {
  // 为什么仍留一个 `AbortController`：`listModels` 的签名没有 `signal` 参数（它用
  // 自己的 2s 超时），所以这里的 abort **不会中断**这次请求。它的作用是「代数标记」：
  // 每次探测带一个新的 controller，`deactivate` 或下一次探测后 `stateRef.probeAbort`
  // 不再是它，旧探测的结论就被丢弃。真正防住「往已停用的扩展写状态栏」的是
  // `state !== stateRef` 这一句。
  const probeAbort = new AbortController();
  stateRef.probeAbort = probeAbort;
  const snapshot = stateRef.config;
  const isCurrent = () =>
    state === stateRef && stateRef.probeAbort === probeAbort && !probeAbort.signal.aborted;
  live.gatewayState = 'online';
  live.hasTokenFlag = null;
  live.probeOutcome = null;
  live.detail = undefined;

  void (async () => {
    let token: string | null = null;
    try {
      token = await readToken(snapshot);
      // 读到即刻落值：`getToken()` 之后**不隔任何 await**再赋值，把「未知」窗口压到最短，
      // 否则整段 `probeGateway`（最长 2s）期间令牌存在性都是未知。
      if (isCurrent()) live.hasTokenFlag = token !== null;
    } catch (err) {
      // 抛错时保持未知（null），**不落成 false**——读失败不等于没有令牌。
      logger.warn('token.read_failed', { error: errorMessage(err) });
    }

    if (!isCurrent()) return;
    let outcome: ProbeOutcome;
    let detail: string | undefined;
    try {
      const justValidated = verified !== undefined && snapshot.runtime.provider === 'openai'
        && snapshot.model === verified.model && token === verified.key;
      outcome = justValidated ? 'reachable' : await probeGateway(snapshot, token);
    } catch (err) {
      outcome = err instanceof GatewayError && err.kind === 'auth' ? 'auth-error' : 'unreachable';
      detail = err instanceof GatewayError && err.userMessage !== undefined
        ? err.userMessage
        : '启动时未能确认 OpenAI 连接。';
    }

    // 探测期间扩展可能已经被 deactivate（`state` 置空）、重新激活（`stateRef` 换了），
    // 或又发起了一次探测（`probeAbort` 换了）：都不能拿旧结论覆盖新状态。
    if (!isCurrent()) return;

    // 模型列表的后台探测失败时，仍允许带有效配置的请求尝试生成讲解。
    live.gatewayState =
      outcome === 'reachable' ? 'online' : outcome === 'auth-error' ? 'authError' : outcome === 'unreachable' ? 'degraded' : 'offline';
    live.probeOutcome = outcome;
    live.detail = detail;

    logger.info('gateway.probe', { outcome });
    if (outcome === 'reachable') {
      refreshStatus(stateRef, statusBar, 'ready', snapshot.runtime.provider === 'openai' ? 'OpenAI 已连接' : undefined);
    } else {
      refreshStatus(stateRef, statusBar, outcome === 'unreachable' ? 'unverified' : 'offline', detail ?? PROBE_DETAIL[outcome]);
    }
  })();
}

/** 按当前状态重绘状态栏，把 clamp 提示带上（03 §7.3 的 tooltip 要求）。 */
function refreshStatus(
  statusRef: ExtensionState,
  statusBar: StatusBar,
  status: HoverAiStatus,
  extraDetail?: string,
): void {
  statusRef.lastStatus = status;
  // 额外说明（探测结论）在上，clamp 提示在下：前者是「现在能不能用」，后者是
  // 「你的哪个设置被改了」，用户先看前者。
  const lines = [...(extraDetail === undefined ? [] : [extraDetail]), ...statusRef.notices];
  statusBar.set(status, lines.length > 0 ? lines.join('\n') : undefined);
}

/**
 * 扩展激活。签名按 03 §1.3 为 `activate(context): Promise<void>`；
 * 同步部分（第 1–4 步）全部在第一个 `await` 之前完成，第 5 步的探测不 await。
 */
export async function activate(context: vscode.ExtensionContext, connectionPath = defaultConfigPath()): Promise<void> {
  // ── 第 1 步：配置快照（纯同步） ─────────────────────────────────────────
  const selectedConnection = () => context.globalState.get<ConnectionProvider>(CONNECTION_STATE_KEY);
  const selectedModel = () => context.globalState.get<OpenAiModelSelection>(OPENAI_MODEL_STATE_KEY);
  const fileAuthorityKey = 'hoverAi.connectionFile.' + createHash('sha256').update(connectionPath).digest('hex').slice(0, 16);
  const fileConnection = new FileConnection(connectionPath, context.globalState.get<boolean>(fileAuthorityKey) === true);
  context.subscriptions.push(fileConnection);
  const readSnapshot = () => {
    const config = fileConnection.apply(readVscodeConfig(selectedConnection(), selectedModel()));
    if (fileConnection.tokenFor(config).managed) void context.globalState.update(fileAuthorityKey, true).then(undefined, () => {});
    return config;
  };
  const snapshot = readSnapshot();

  // ── 第 4 步的前提：状态栏对象先建出来（第 4 步本体在下面） ──────────────
  // 先建对象不给文案，是为了让第 2/3 步里的日志与错误也能用同一个出口；
  // 「启动中」的显示仍在第 4 步，顺序不受影响。
  const statusBar = createStatusBar();

  const output = vscode.window.createOutputChannel('Hover AI');
  context.subscriptions.push(output);

  // ── 日志双出口：JSONL 落盘（结构化、脱敏）+ 输出通道（人读） ───────────────
  // 两者必须同时存在：`05 §6.1` 要 JSONL 供 jq 聚合，用户点「显示日志」要看到人读文本。
  // `teeLogger` 让日志调用点只写一次（core 不 import vscode，故组合函数编在 core/log.ts）。
  // 通道的级别也取 `logLevelOf(snapshot)`：`'off'` 被它折成 `'error'`，与 JSONL 口径一致。
  // 安全：`createLogger` 按键名脱敏，`createChannelLogger` 只打印 string/number/boolean；
  // 全部调用点只传路径/行号/符号名/事件名，没有一处把 token 放进 fields（见交付说明的核对）。
  const level = logLevelOf(snapshot);
  const jsonlLogger = createLogger({ dir: logDirOf(context), level });
  const channelLogger = createChannelLogger(output, { level });
  const logger = teeLogger(jsonlLogger, channelLogger);
  logger.info('extension.activate', {
    version: typeof __HOVER_AI_VERSION__ === 'string' ? __HOVER_AI_VERSION__ : 'unknown',
    enabled: snapshot.enabled,
    notices: snapshot.notices.length,
  });

  const stateRef: ExtensionState = {
    // 每次激活新建一份：`deactivate` 后整份丢掉，下一次 activate 不会继承旧内容
    // （模块级单例会让缓存跨激活泄漏，与 `ExtensionState` 注释的理由一致）。
    sharedMemory: createMemoryLru<HoverCached>({ capacity: 500 }),
    panel: null,
    panelRegistration: null,
    probeAbort: null,
    notices: snapshot.notices,
    lastStatus: 'starting',
    config: snapshot,
    // 预算账本：读回上次的 `budget.json`（不存在/损坏则从零开始），**同步构造**。
    // `createBudgetStore` 内部的 `readFileSync` 是同步的，`activate` 在注册 provider 之前
    // 已经有 `createLogger` 等同步 IO，这里不额外引入「注册被推迟到 await 之后」的风险。
    // 上限取本次配置快照的 `dailyCallLimit` / `monthlyCallLimit`，用户改了设置下次激活生效
    // （改设置期间不重建账本，避免把「今天已用」清掉——那是另一种形式的护栏失效）。
    budget: createBudgetStore(
      context.globalStorageUri.fsPath,
      { dailyCallLimit: snapshot.dailyCallLimit, monthlyCallLimit: snapshot.monthlyCallLimit },
      logger,
    ),
    // tags 索引持有者：只建对象、不碰磁盘（真正的加载在第一次 `get()`，即紧接着的
    // `registerHover` / `registerPanel`；实测构造 0 ms，见 `VERIFIED-FACTS` §5.1）。
    // 工作区根取**第一个**文件夹：`relativePathOf` / `resolveDocumentText` 也只认
    // 「文件属于哪个 workspaceFolder」，多根工作区里 `relPath` 的实际基准可能是别的
    // 文件夹——那条限制已存在，索引这里跟随同一口径，不另立一套。
    // `get()` 返回 `null` 时（没有 `.codeindex` 或读失败）调用方把它当「没有索引」。
    tagIndexes: new Map(),
    pages: new Map(),
    openWorkspaceCache(root) {
      let pages = stateRef.pages.get(root);
      if (pages === undefined) {
        const digest = createHash('sha256').update(root).digest('hex').slice(0, 32);
        pages = openPersistCache({
          file: globalStorageFilePath(context, `cache-${digest}.db`),
          workspaceRoot: root,
          logger,
          capacity: {
            maxMb: () => stateRef.config.cacheMaxMb,
            ttlDays: () => stateRef.config.cacheTtlDays,
          },
        });
        stateRef.pages.set(root, pages);
      }
      return pages;
    },
    profileInputs: { syntax: null, glossary: null },
    projectMap: null,
    trail: EMPTY_TRAIL,
  };
  state = stateRef;

  // ── 唯一的令牌读取器（三通道，`hoverAi.authMode` 分派） ─────────────────────
  // 「探测」与「hover / 面板」共用这一个实例，避免两段代码各自读令牌后口径分裂
  // （「探测说有令牌、hover 说没有」）。
  //
  // authMode 传的是 **getter** 而不是当前值：读取器每次 `getToken` 现读
  // `stateRef.config.authMode`，而 `stateRef.config` 由 `onDidChangeConfiguration`
  // 整体替换，所以用户改设置后下一次读取立刻生效，不需要重建读取器。
  // 详见 `core/token-source.ts` 的 `createAuthTokenReader` 注释。
  const gatewayTokens = createExtensionTokenReader({
    secrets: context.secrets,
    getAuthMode: () => stateRef.config.authMode,
    logger,
  });
  const openAiTokens = createSecretTokenReader(context.secrets, OPENAI_SECRET_KEY);
  const getToken: ReadConnectionToken = (config) => {
    const fileToken = fileConnection.tokenFor(config);
    return fileToken.managed ? Promise.resolve(fileToken.token)
      : config.runtime.provider === 'openai' ? openAiTokens.getToken() : gatewayTokens.getToken(config.authMode);
  };

  // ── hover 依赖：网关状态与令牌存在性是**同步**读取的闭包变量 ──────────────
  // 两个初值的理由见 `ProbeLive` 的字段注释；由 `runGatewayProbe` 写、这里只读。
  const live: ProbeLive = { gatewayState: 'online', hasTokenFlag: null, probeOutcome: null };
  const createClient = (snapshot: HoverAiConfigSnapshot, token: string): LlmClient => {
    const probe = stateRef.probeAbort;
    return new LlmClient(snapshot.runtime, token, undefined, () => {
      if (state !== stateRef || stateRef.config !== snapshot || !snapshot.enabled || stateRef.probeAbort !== probe
        || live.probeOutcome === 'reachable') return;
      probe?.abort();
      live.gatewayState = 'online';
      live.hasTokenFlag = true;
      live.probeOutcome = 'reachable';
      live.detail = undefined;
      logger.info('gateway.confirmed', { source: 'completion' });
      refreshStatus(stateRef, statusBar, 'ready', snapshot.runtime.provider === 'openai' ? 'OpenAI 已连接' : undefined);
    });
  };
  // ── 所属模块的一句话角色（`{{module_role}}`）────────────────────────────────
  // 材料来自项目地图：自底向上找最近的、带摘要的目录条目，取摘要首句。
  // 地图尚未建立（用户还没跑过「问项目」、或扫描未完成）时返回 null，讲解照常生成，
  // 只是这一行写「所属模块未知」。**不为了填这一行去触发一次全仓扫描**：悬停是热路径，
  // 它在后台扫 20 万目录的代价远大于一句模块定位；扫描由「问项目」按需发起。
  //
  // 悬停与面板共用这一个回调（`HoverDeps.moduleRoleFor` / `ExplainerOptions.moduleRoleFor`）：
  // 两处若取到不同角色，同一个符号在悬停与面板里会算出不同的 `content_key`。
  const moduleRoleForRef = (ref: SymbolRef): string | null => {
    const service = stateRef.projectMap?.service;
    if (service === undefined || !service.ready) return null;
    return moduleRoleForPath(service, ref.relPath);
  };

  const notesFile = globalStorageFilePath(context, 'selection-notes.json');
  const notesStore = notesFile === null ? undefined : createSelectionNotesStore(notesFile);
  const noteTracker = notesStore === undefined ? undefined : startNoteTracking({
    store: notesStore,
    log: (event, data) => logger.warn(event, data),
    onUpdated: (uri) => stateRef.panel?.refreshNotesForDocument(uri),
  });
  if (noteTracker !== undefined) context.subscriptions.push(noteTracker);

  /**
   * 模糊跳转的扩展级依赖。命令面板的 `hoverAi.gotoFuzzy` 与讲解面板里的常驻输入框
   * 共用这一份装配：tags 索引、配额护栏、AI 客户端都只在这里接一次，两处行为不会漂移。
   *
   * `extra` 只覆盖调用点确有差异的字段（面板把提示收进面板，命令面板仍用状态栏 + toast）。
   */
  const fuzzyDeps = (extra: Partial<FuzzyDeps> = {}): FuzzyDeps => ({
    logger,
    statusBar,
    budget: stateRef.budget.guard,
    syntax: () => profileSyntaxOf(stateRef, context.extensionPath, logger),
    // 没有活动文档时（面板里手输查询而编辑器空着），`workspaceFolderForUri` 拿不到
    // 根。这里退到第一个工作区文件夹：tags 索引按根缓存，用错根只是少一个来源，
    // 比「一个索引都不查」更贴近用户预期（大仓里 tags 往往是最全的名字来源）。
    tagIndex: (documentUri) => {
      const root = (workspaceFolderForUri(documentUri) ?? vscode.workspace.workspaceFolders?.[0])
        ?.uri.fsPath;
      return root === undefined ? undefined : tagIndexSourceFor(stateRef, root, logger).getAll();
    },
    createComplete: async () => {
      const snapshot = stateRef.config;
      const token = await getToken(snapshot);
      if (token === null) return null;
      return (options) => createClient(snapshot, token).complete(options);
    },
    ...extra,
  });

  const panelDeps: PanelDepsCtx = {
    logger,
    extensionUri: context.extensionUri,
    extensionPath: context.extensionUri.fsPath,
    getToken,
    createClient,
    moduleRoleFor: moduleRoleForRef,
    fuzzyDepsForNotify: (notify) => fuzzyDeps({ notify }),
    notes: notesStore,
    notesChanged: () => noteTracker?.refresh(),
    onUnpin: () => {
      void resumeCurrentSelection().catch((err: unknown) => {
        logger.warn('selectionAnalysis.resumeFailed', { error: errorMessage(err) });
      });
    },
  };

  // ── 「问项目」的地图服务：先读盘，再后台增量重扫 ────────────────────────────
  // 两段分开的理由：读盘是**同步、几十毫秒**（18 万条目 0.9s 建索引的那份 JSON 约
  // 9.5MB，实测读回 + 解析 ~40ms），可以让「问项目」在激活后立刻可用；重扫是
  // **秒级**（实测 2.7s / 20000 目录），必须分步让出事件循环，否则扩展宿主会卡住——
  // 卡住的症状不是报错，而是编辑器整体变慢，用户根本联想不到是这个扩展。
  //
  // 地图是纯缓存：读不到就等重扫，重扫失败也不会让任何既有功能失效。
  const ensureProjectMap = (): ProjectMapService | null => {
    const root = workspaceRootForMap();
    if (root === null) return null;
    const digest = createHash('sha256').update(root).digest('hex').slice(0, 32);
    const cacheFile = globalStorageFilePath(context, `project-map-${digest}.json`);
    if (cacheFile === null) return null;
    if (stateRef.projectMap !== null && stateRef.projectMap.root === root) {
      return stateRef.projectMap.service;
    }
    let loggedReady = false;
    const service = projectMapServiceFor(root, cacheFile, {
      onProgress: (status) => {
        // 只在「刚结束」记一行：每 400 个目录一行日志会把 JSONL 冲爆。
        if (status.state === 'ready' && !loggedReady) {
          loggedReady = true;
          logger.info('projectMap.ready', {
            entries: status.entries,
            dirs: status.dirs,
            reused: status.reused,
            truncated: status.truncated,
            durationMs: status.durationMs,
          });
        }
      },
    });
    // 先读盘：命中就立即可用，后台重扫只用于增量刷新。
    const loaded = service.load();
    logger.info('projectMap.attached', { root, loaded, entries: service.status().entries });
    const abort = new AbortController();
    stateRef.projectMap = { root, service, abort };
    // 后台重扫：不 await、不弹进度条（`withProgress` 的 notification 位在后台任务上
    // 反复出现只会烦人；「问项目」在扫描未完成时会如实告诉用户「还在建」）。
    void service.build({ signal: abort.signal }).catch((err: unknown) => {
      logger.warn('projectMap.build-failed', { error: errorMessage(err) });
    });
    return service;
  };

  // ── 命令与状态栏：两条路径都要注册（03 §1.3 第 2 步「只注册命令与状态栏」） ──
  // 钩子注入（全部闭包捕获 `stateRef`/`live`，命令层因此不必知道扩展级状态）：
  // - `logDir`：`showLog` 打开通道时写的那行日志目录；
  // - `clearCache`：清 `hoverHandle.memory`（**不**清 anchors，理由见该函数）；
  // - `reprobeGateway`：`setToken` 存完令牌后立即重探，否则状态栏会一直停在旧结论；
  // - `settleStatus`：命令结束后把状态栏从 `querying` 恢复成真实状态。
  // `explainSymbol` / `retryThis` **M3 不注入**：VS Code 无公开 API 主动弹出悬停卡片；
  // `editor.action.showHover` 需要编辑器焦点，从命令面板触发时可能静默不弹——已知限制，
  // 命令会退回该路径（可接受），不在这里硬造第二套解释入口（会绕过去重/闸门，花两倍钱）。
  //
  // M5 面板命令（`openPanel` 等）注入到面板控制器：它们全部走 `PanelController.showSymbol`，
  // 由它负责展开视图、切换符号、按层请求。`panel` 只在 `enabled` 时存在（裁定 A），
  // 关闭时是 null —— 各钩子都判空后写一句状态栏提示，不抛错。
  // ── 诊断：采集环境事实 → core 出报告 → 剪贴板 + 输出通道 ─────────────────────
  // 判断与措辞全在 `core/diagnose.ts`（纯函数，可单测）；这里只做「采集」这一件事。
  // 令牌只取「有没有」：`tokens.getToken()` 的返回值立刻折成布尔，不留在任何变量里，
  // 报告对象里也就没有任何能装下密钥的字段（`DiagnoseInput.token.has` 是 boolean）。
  const runDiagnose = async (): Promise<void> => {
    const cfg = stateRef.config;
    const editor = vscode.window.activeTextEditor;
    const folder = editor === undefined
      ? vscode.workspace.workspaceFolders?.[0]
      : workspaceFolderForUri(editor.document.uri);
    const root = folder?.uri.fsPath;

    // 存在性探测：`vscode.workspace.fs.stat` 走宿主侧，Remote 环境下也判的是远端的
    // 文件系统（`node:fs` 在远程扩展宿主里同样可用，但 `workspace.fs` 对非 file scheme
    // 也成立，且不需要引入 node:fs）。
    const existsAt = async (dir: string, rel: string): Promise<boolean> => {
      try {
        await vscode.workspace.fs.stat(vscode.Uri.joinPath(vscode.Uri.file(dir), rel));
        return true;
      } catch {
        // 不存在（FileNotFound）与权限不足都按「没找到」处理：诊断只需知道能不能用。
        return false;
      }
    };
    // `.codeindex` 的结论取**加载器本身**的结果，不是「文件是否存在」。
    //
    // 为什么：文件存在与「悬停真的用上了索引」是两件事——文件在父级、加载器只看
    // 工作区根（§74.43），或文件在但打不开，都会让存在性检查与实际加载结论相反。
    // 旧写法在诊断里另起一套 `findUp('.codeindex', 3)`，于是「诊断说有、加载为
    // null」——正是 §74.43 难被发现的原因。现在向上查找收在 `tags-source.ts` 里，
    // 这里只读它的结论（`describe()` 不探测、不改缓存）。
    //
    // `get()` 在诊断时调一次：用户点「诊断」就是要知道「现在到底能不能用」，
    // 而插件被禁用时悬停从未触发过加载，只 `describe()` 会得到「尚未探测」——
    // 那不是用户问的问题。探测成本是多次 `existsSync` + 读文件头（实测 0.2ms）。
    const projectProfile = projectProfileOf(editor?.document.uri ?? folder?.uri);
    // 不论剖面都用**与「跳到相关定义…」同一个**持有者：`gotoFuzzy` 的装配不看
    // `hoverAi.projectProfile`，索引在通用剖面下照样参与跳转。诊断若在 general
    // 剖面换成 `workspaceRoot: null` 的空来源，就会报「未找到 tags 索引」——
    // 一个与实际行为相反的结论（真机上复现过：报告说没索引，跳转却用着它）。
    // 悬停与面板是否读索引由 `projectTags` 单独按剖面判断，与这里无关。
    const tagsSource = root === undefined
      ? createTagIndexSource({ workspaceRoot: null, logger })
      : tagIndexSourceFor(stateRef, root, logger);
    const tagsIndex = tagsSource.get();
    const tagsObserved = tagsSource.describe();

    const hasCompileCommands =
      root === undefined ? false : await existsAt(root, 'compile_commands.json');

    // 令牌：读一次，**立刻折成布尔**。读失败保持 false（诊断要给出「去配令牌」的
    // 引导，这比让整条诊断抛错有用）。
    let hasToken = false;
    try {
      hasToken = (await getToken(cfg)) !== null;
    } catch (err) {
      logger.warn('command.diagnose.token_read_failed', { error: errorMessage(err) });
    }

    // 网关结论取 `live.probeOutcome`（原始四态）。为 null 说明探测还没跑完：
    // 此时按「不可达」报，因为用户在诊断里看到的必须是「现在能不能用」，
    // 而「还不知道」对用户没有可执行的含义。
    const gateway = live.probeOutcome ?? 'unreachable';

    // 其它通道里有没有令牌。**只在当前 authMode 读不到令牌时才有意义**，所以先判
    // `hasToken`：读得到就跳过——这时用户已经能用了，再列一堆「别处也有令牌」只会
    // 让人以为配置重复。
    //
    // 为什么值得为它多读一次配置文件：`secretStorage` 为空、令牌却在 configFile 里是
    // 本机当前的实际情况，而它的症状（「未配置令牌」引导卡）与「真的没配」完全一样。
    // `readConfigFileToken` 只读 `~/.config/hover-ai/config.json`，0600 权限规则与
    // CLI 共用同一份实现，这里不做第二份。
    let otherTokenSources: { source: 'secretStorage' | 'configFile' | 'env'; present: boolean }[] = [];
    if (!hasToken && cfg.runtime.provider !== 'openai') {
      let configFileHasToken = false;
      try {
        configFileHasToken = readConfigFileToken(defaultConfigPath()).token !== null;
      } catch (err) {
        // 读失败按「没有」处理：诊断只做指引，不该因为一个次要来源读不了就整体失败。
        logger.warn('command.diagnose.config_file_read_failed', { error: errorMessage(err) });
      }
      otherTokenSources = [
        { source: 'secretStorage', present: cfg.authMode === 'secretStorage' },
        {
          source: 'configFile',
          present: configFileHasToken,
        },
        {
          source: 'env',
          present:
            typeof process.env['ANTHROPIC_AUTH_TOKEN'] === 'string' &&
            process.env['ANTHROPIC_AUTH_TOKEN'] !== '',
        },
      ];
    }

    const input: DiagnoseInput = {
      token: { has: hasToken, source: hasToken ? cfg.authMode : 'none' },
      gateway,
      projectProfile,
      ...(cfg.runtime.provider === 'openai' ? { provider: 'openai' as const } : {}),
      ...(live.detail === undefined ? {} : { connectionDetail: live.detail }),
      config: {
        baseUrl: cfg.baseUrl,
        model: cfg.model,
        authMode: cfg.authMode,
        enabled: cfg.enabled,
        enabledLanguages: cfg.enabledLanguages,
      },
      env: {
        nodeVersion: process.version,
        isRemote: vscode.env.remoteName !== undefined,
        clangdConfigured:
          vscode.extensions.getExtension('llvm-vs-code-extensions.vscode-clangd') !== undefined,
        compileCommandsFound: hasCompileCommands,
        codeindexTagsFound: tagsIndex !== null,
        codeindexDetail: {
          workspaceRoot: tagsObserved.workspaceRoot,
          attempted: tagsObserved.attempted,
          opened: tagsObserved.index !== null,
          ...(tagsObserved.loaded === null
            ? {}
            : {
                tagsPath: tagsObserved.loaded.tagsPath,
                upLevels: tagsObserved.loaded.upLevels,
              }),
          indexCount: tagsObserved.indexCount,
          openFailures: tagsObserved.openFailures,
          failureRetryMs: tagsObserved.failureRetryMs,
        },
      },
      // 用未格式化的原始记录：诊断要按键名归行，不能把整句人读文案当一行。
      notices: cfg.noticeDetails.map((n) => ({ key: n.key, reason: n.reason })),
      ...(otherTokenSources.length > 0 ? { otherTokenSources } : {}),
      ...(editor === undefined ? {} : { currentLanguage: editor.document.languageId }),
    };

    const report = buildDiagnoseReport(input);
    // 两个出口都要：剪贴板给「贴进问题单」，输出通道给「当场看得见」。
    await vscode.env.clipboard.writeText(report.clipboardText);
    output.appendLine(report.clipboardText);
    logger.info('command.diagnose', { headline: report.headline, lines: report.lines.length });
    // 状态栏恢复成真实状态（诊断本身不改任何东西，但命令执行期间状态栏可能停在
    // 别的临时态上）。`showInformationMessage` 带结论，用户不打开输出通道也知道结果。
    refreshStatus(stateRef, statusBar, stateRef.lastStatus);
    void vscode.window.showInformationMessage(`诊断完成：${report.headline}（报告已复制到剪贴板）`);
  };

  const withPanel = async (fn: (panel: PanelController) => Promise<void>): Promise<void> => {
    const panel = stateRef.panel;
    if (panel === null) {
      logger.warn('command.panel.unavailable', { reason: 'disabled' });
      statusBar.set('offline', '面板未启用：请确认 hoverAi.enabled');
      return;
    }
    await fn(panel);
  };

  const runCodeAnalysis = async <T>(
    signal: AbortSignal,
    run: (complete: LlmClient['complete']) => Promise<T>,
    timeoutMs?: number,
  ): Promise<T> => {
    const snapshot = stateRef.config;
    const token = await getToken(snapshot);
    signal.throwIfAborted();
    if (token === null) throw new Error('请先运行「Hover AI: 配置 AI 连接」。');
    const budget = stateRef.budget.guard;
    const llm = timeoutMs === undefined ? createClient(snapshot, token)
      : new LlmClient({ ...snapshot.runtime, timeoutMs, maxRetries: 0 }, token);
    try {
      return await run((options) => {
        signal.throwIfAborted();
        const verdict = budget.check('interactive');
        if (!verdict.allowed) throw new BudgetExhaustedError(verdict);
        budget.record('interactive');
        return llm.complete(options);
      });
    } catch (err) {
      if (err instanceof GatewayError) throw new Error(err.toUserMessage());
      throw err;
    }
  };
  const showCodeAnalysis = (
    captured: CapturedCodeAnalysis,
    preserveFocus = false,
    history?: NonNullable<ReturnType<typeof historySource>>,
    explicitRelations = false,
  ): Promise<void> => {
    let input: CodeAnalysisInput = captured.input;
    const sourceLabel = input.subtitle.replace(/:\d+(?:–\d+)?$/, '');
    const rejectSensitive = (text: string) => {
      if (hasSensitiveReadingMaterial(sourceLabel, text)) throw new Error('为保护隐私，含敏感文件名或疑似凭据的代码不会发送给 AI。');
    };
    const allowLiveContext = history === undefined && captured.uri.scheme !== 'git' && !isDiffEditor();
    const contextScope = () => ({
      trusted: vscode.workspace.isTrusted,
      live: allowLiveContext && !isDiffEditor(),
      current: !captured.document.isClosed && captured.document.version === captured.version,
    });
    const extraContextEnabled = () => readingContextAllowed(stateRef.config, 'followup', contextScope());
    let usageSubject = '当前选区所属函数';
    const usageDocuments = new Map<string, { document: vscode.TextDocument; version: number }>();
    const sourceUris = [...captured.sourceUris];
    const syntax = () => profileSyntaxOf(stateRef, context.extensionPath, logger);
    const readingAnchor = { document: captured.document, range: captured.range, version: captured.version };
    const selectionContextEnabled = () => readingContextAllowed(stateRef.config, 'selection', contextScope());
    const followupLinkTargets = new Map<string, () => Promise<void>>();
    return withPanel((panel) => panel.showCodeAnalysis(
      { kind: history === undefined ? 'selection' : 'history', subtitle: captured.input.subtitle, sourceLine: captured.start },
      sourceUris,
      async (signal, progress) => {
        if (explicitRelations && allowLiveContext) progress({ canShowCalls: true });
        rejectSensitive(input.material);
        if (history === undefined) {
          // No speculative filesystem or language-server work. Tools run only on a model request.
          // Call-graph discovery remains available as a separate, explicit navigation action.
          return runCodeAnalysis(signal, (complete) => explainCodeAnalysis(input, complete, signal, selectionContextEnabled()
             ? createReadingTools({ ...readingAnchor, enabled: selectionContextEnabled }) : undefined));
        }
        const commit = await readSelectionHistory(history, captured.start, captured.end,
          AbortSignal.any([signal, AbortSignal.timeout(9000)]));
        rejectSensitive(JSON.stringify(commit));
        const commits = [{ hash: commit.hash, message: commit.message }];
        input = { ...captured.input, kind: 'history', context: undefined,
          commits: [{ ...commit, message: commit.message.slice(0, 900) }], historySide: history.side };
        try {
          const modelSignal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
          const result = await runCodeAnalysis(modelSignal, (complete) => explainCodeAnalysis(input, complete, modelSignal));
          return { ...result, commits };
        } catch (err) {
          signal.throwIfAborted();
          return { commits, notice: `AI 讲解暂不可用。${errorMessage(err)}` };
        }
      },
      { preserveFocus, selection: captured.selectionKey,
        noteAnchor: { uri: captured.uri.toString(), startLine: captured.range.start.line + 1, endLine: captured.range.end.line + 1,
          startCharacter: captured.range.start.character, endCharacter: captured.range.end.character,
          code: captured.input.material.trim() },
        // Local note tracking requires this snapshot only when the reader actually saves a note.
        noteSnapshot: () => captured.document.isClosed || captured.document.version !== captured.version ? undefined
          : { uri: captured.uri.toString(), text: captured.document.getText() },
        actions: {
        findDefinition: async (signal, rank) => {
          if (!allowLiveContext) throw new Error('历史版本不能用当前工作区的定义推断目标；可在输入框单独搜索当前源码。');
          await openReadingDefinition(captured.document, captured.range, syntax, signal,
            () => !captured.document.isClosed && captured.document.version === captured.version, logger, rank);
        },
        getCallUsages: async (calls, signal) => {
          if (!selectionContextEnabled() || calls.incoming.kind !== 'ready') return [];
          usageSubject = calls.subject?.name || '当前选区所属函数';
          usageDocuments.clear();
          return readCallUsageContext({document: captured.document, version: captured.version, range: captured.range,
            enabled: selectionContextEnabled}, calls, usageDocuments, signal);
        },
        explainCallUsages: async (usages, signal) => {
          if (!selectionContextEnabled()) return {};
          const unchanged = () => selectionContextEnabled() && [...usageDocuments.values()].every(({ document, version }) => document.version === version);
          if (!unchanged()) throw new Error('相关调用源码已变更，请刷新调用关系。');
          const result = await runCodeAnalysis(signal, (complete) => {
            if (!unchanged()) return Promise.resolve({});
            return explainCallUsages(
            { name: usageSubject, source: captured.input.material }, usages, complete, signal,
          ); }, 40_000);
          if (!unchanged()) throw new Error('相关调用源码已变更，请刷新调用关系。');
          return result;
        },
        canShowCalls: () => allowLiveContext,
        findCalls: async (signal) => {
          const document = captured.document;
          if (!allowLiveContext || document.isClosed || document.version !== captured.version) throw new Error('源码已变更，请重新选择要解释的代码。');
          const functionPosition = await selectionFunctionPosition(document, captured.range);
          if (functionPosition === undefined || document.version !== captured.version) throw new Error('源码已变更，请重新选择要解释的代码。');
          signal.throwIfAborted();
          // 来源显式标为 `code-analysis`：这条路径查的是**编辑器选区里的符号**，
          // 与侧栏面板的 `state.symbol` 无关。结果自带主体（`CallRelationships.subject`），
          // 调用图据此造中心，不再从面板状态反推。
          return findCallRelationshipsAt(captured.uri, functionPosition, syntax, signal, 'code-analysis');
        },
        ask: async (explanation, question, turns, signal) => {
          // 追问工具（读文件 / 查定义 / 查调用者 / 列符号）：开关来自当前配置快照。
          // **不传 `beforeCall`**：`runCodeAnalysis` 包装的 `complete` 已经对每次真实
          // 请求判一次额度、记一笔（循环每轮都调它），再传一次会重复记账——这条路径
          // 的护栏本来就是逐请求生效的。
          rejectSensitive(input.material);
          const toolkit = extraContextEnabled()
            ? createFollowupReadingTools({ ...readingAnchor, enabled: extraContextEnabled }) : undefined;
          const answer = await runCodeAnalysis(signal, (complete) => askCodeAnalysis(
            input, explanation, question, turns, complete, signal, toolkit?.agent, toolkit !== undefined,
          ));
          signal.throwIfAborted();
          if (toolkit === undefined) return answer;
          const links = toolkit.linksFor(answer);
          for (const { id } of links) followupLinkTargets.set(id, () => toolkit.openLink(id));
          while (followupLinkTargets.size > 64) {
            const first = followupLinkTargets.keys().next();
            if (first.done) break;
            followupLinkTargets.delete(first.value);
          }
          return { answer, links };
        },
        openFollowupLink: async (id) => {
          const open = followupLinkTargets.get(id);
          if (!extraContextEnabled() || !open) throw new Error('该源码位置已失效，请重新追问。');
          await open();
        },
        navigate: async (line) => {
          const document = await vscode.workspace.openTextDocument(captured.uri);
          if (document.isClosed || document.version !== captured.version) return;
          const lineStart = new vscode.Position(line - 1, 0);
          // Returning to the selection must restore its original columns. Other
          // explanation-step links intentionally point to the start of that line.
          const selection = line === captured.start ? captured.range : new vscode.Range(lineStart, lineStart);
          if (!document.validateRange(selection).isEqual(selection)) return;
          const editor = await vscode.window.showTextDocument(document, { preview: false, selection });
          editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        },
        retry: () => showCodeAnalysis(captured, false, history),
      } },
    ));
  };

  let selectionTimer: ReturnType<typeof setTimeout> | undefined;
  let historicEditor: vscode.TextEditor | undefined;
  function updateHistoricalEditor(editor: vscode.TextEditor | undefined): void {
    const next = editor !== undefined && isCpp(editor.document) && historySource(editor.document) !== undefined ? editor : undefined;
    if (next === historicEditor) return;
    historicEditor = next;
    void Promise.resolve(vscode.commands.executeCommand('setContext', 'hoverAi.historicalEditor', next !== undefined)).catch(() => undefined);
  }
  function cancelQueuedSelection(): void {
    if (selectionTimer !== undefined) clearTimeout(selectionTimer);
    selectionTimer = undefined;
  }

  function queueSelectionAnalysis({ textEditor, selections, kind }: vscode.TextEditorSelectionChangeEvent): void {
    if (stateRef.panel?.isPinned()) return;
    const history = historySource(textEditor.document);
    if (textEditor !== vscode.window.activeTextEditor && history === undefined) return;
    updateHistoricalEditor(textEditor);
    cancelQueuedSelection();
    const selection = selections[0];
    const userSelection = kind === vscode.TextEditorSelectionChangeKind.Mouse || kind === vscode.TextEditorSelectionChangeKind.Keyboard;
    if (userSelection && selection?.isEmpty === false) stateRef.panel?.selectionChanged(codeSelectionKey(textEditor.document, selection));
    if (!stateRef.config.autoExplainSelection || stateRef.panel === null || (history === undefined && isDiffEditor())
      || selections.length !== 1 || selection?.isEmpty !== false
      || !userSelection) return;

    const version = textEditor.document.version;
    const tab = vscode.window.tabGroups?.activeTabGroup.activeTab;
    selectionTimer = setTimeout(() => {
      selectionTimer = undefined;
      if (state !== stateRef || !stateRef.config.autoExplainSelection || stateRef.panel === null || stateRef.panel.isPinned()
        || tab !== vscode.window.tabGroups?.activeTabGroup.activeTab
        || (history === undefined ? textEditor !== vscode.window.activeTextEditor : textEditor !== historicEditor)
        || textEditor.document.version !== version || !textEditor.selection.isEqual(selection)) return;
      const captured = captureSelectionAnalysis(textEditor);
      if ('message' in captured) return;
      void showCodeAnalysis(captured, true, history).catch((err: unknown) => {
        logger.warn('selectionAnalysis.failed', { error: errorMessage(err) });
      });
    }, 500);
  }

  async function analyzeSelection(preserveFocus = false, explicitRelations = false): Promise<void> {
    cancelQueuedSelection();
    if (stateRef.panel?.isPinned()) {
      void vscode.window.showInformationMessage('Hover AI · 当前讲解已固定，请先取消固定，再选择要解释的代码。');
      return;
    }
    const captured = captureSelectionAnalysis(vscode.window.activeTextEditor);
    if ('message' in captured) {
      void vscode.window.showInformationMessage(`Hover AI · ${captured.message}`);
      return;
    }
    await showCodeAnalysis(captured, preserveFocus, historySource(captured.document), explicitRelations);
  }

  async function resumeCurrentSelection(): Promise<void> {
    if (state !== stateRef || !stateRef.config.enabled || stateRef.panel === null || stateRef.panel.isPinned()) return;
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined || editor.selection.isEmpty || !isCpp(editor.document)) return;
    const captured = captureSelectionAnalysis(editor);
    if ('message' in captured) return;
    cancelQueuedSelection();
    await showCodeAnalysis(captured, true, historySource(editor.document));
  }

  context.subscriptions.push(
    ...registerCommands({
      openConnectionConfig: async () => {
        const current = fileConnection.read();
        if (current.kind === 'missing' || current.kind === 'legacy') {
          const config = stateRef.config;
          await ensureConnectionFile({ provider: config.runtime.provider === 'openai' ? 'openai' : 'gateway',
            baseUrl: config.baseUrl, model: config.model, token: await getToken(config) ?? '' }, connectionPath);
        }
        fileConnection.observe(() => { if (state === stateRef) applyConfiguration(true); });
        applyConfiguration(true);
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(connectionPath));
        await vscode.window.showTextDocument(document, { preview: false });
      },
      getConfig: (): HoverAiConfigSnapshot => stateRef.config,
      explainSymbol: async () => { await analyzeSelection(); return true; },
      retryThis: async () => { await analyzeSelection(); return true; },
      analyzeCode: async (_kind, explicitRelations) => analyzeSelection(false, explicitRelations),
      selectConnection: async (provider) => {
        await context.globalState.update(CONNECTION_STATE_KEY, provider);
        if (state === stateRef) applyConfiguration(true);
      },
      selectOpenAiModel: async (selection, key) => {
        await context.globalState.update(OPENAI_MODEL_STATE_KEY, selection);
        if (state === stateRef) applyConfiguration(false, { model: selection.model, key });
      },
      logger,
      statusBar,
      secrets: context.secrets,
      output,
      logDir: logDirOf(context),
      clearCache: () => clearHoverMemory(stateRef),
      reprobeGateway: () => {
        runGatewayProbe(stateRef, statusBar, logger, getToken, live);
      },
      settleStatus: () => refreshStatus(stateRef, statusBar, stateRef.lastStatus),
      diagnose: runDiagnose,
      // 模糊跳转：候选收集 / QuickPick 全在 `vscode/fuzzy.ts`，这里只装配三样扩展级
      // 依赖——令牌读取器、配额护栏、LLM 客户端工厂。短查询根本不调用
      // `createComplete`，所以没配 AI 连接时命令仍能本地跳转；长句查询才需要模型，
      // 拿不到令牌时 `createComplete` 返回 null，主流程自行降级并给中文提示。
      gotoFuzzy: async () => {
        await gotoFuzzy(fuzzyDeps());
      },
      // 问项目：自然语言 → 模块 → 两三个入口。候选全部来自本地地图（检索命中 ∪
      // 结构树下钻），模型只在白名单里挑，编造的路径会被 `parseProjectPicks` 丢弃。
      // 没配 AI 连接时仍可用——退化成「只显示本地检索结果」，不是错误路径。
      askProject: async () => {
        const service = ensureProjectMap();
        await askProject({
          logger,
          statusBar,
          service,
          glossary: projectProfileOf() === 'openharmony'
            ? profileGlossaryOf(stateRef, context.extensionUri.fsPath, logger)
            : EMPTY_GLOSSARY,
          budget: stateRef.budget.guard,
          createComplete: async () => {
            const snapshot = stateRef.config;
            const token = await getToken(snapshot);
            if (token === null) return null;
            return (options) => createClient(snapshot, token).complete(options);
          },
        });
      },
      // 兼容已保存的旧命令链接，所有讲解入口都只读取当前选区。
      openPanel: () => analyzeSelection(),
      openEditorPanel: () => analyzeSelection(),
      explainDeeper: () => analyzeSelection(),
      showRelations: () => analyzeSelection(),
      askAbout: () => analyzeSelection(),
      clearPanelChat: () => withPanel(async (panel) => panel.clearChat()),
      // 记一步阅读路径。命令层在**打开讲解**时调用它（`explainDeeper` / `showRelations`
      // 等「从当前符号继续」的命令不记，见 `commands.ts` 的 `trailFrom`）。
      // 只改扩展级状态，不做任何 IO、不推 webview：路径是追问的输入，不是界面元素。
      recordTrail: (symbol, from) => {
        stateRef.trail = pushTrail(stateRef.trail, symbol, from);
        logger.info('trail.push', { symbolId: symbol.symbolId, from, steps: stateRef.trail.length });
      },
    }),
  );

  // ── 配置变更：增量更新快照、按需补注册 / 撤销 provider、重绘状态栏 ──────────
  // 这个订阅本身就是第 2 步「之后用户勾上开关时补一次真注册」的实现。
  function applyConfiguration(reprobe = false, verified?: { model: string; key: string }): void {
    const previous = stateRef.config;
    const next = readSnapshot();
    stateRef.config = next;
    if (!next.enabled || !next.autoExplainSelection) cancelQueuedSelection();
    stateRef.notices = next.notices;
    logger.info('config.changed', { enabled: next.enabled, notices: next.notices.length });
    const connectionChanged = previous.runtime.provider !== next.runtime.provider || previous.baseUrl !== next.baseUrl
      || previous.model !== next.model || previous.authMode !== next.authMode;
    // 更换连接后作废当前面板的解释。
    if (connectionChanged) {
      stateRef.panel?.invalidateExplanation();
    }

    if (!next.enabled) {
      unregisterPanel(stateRef, logger);
    } else if (!previous.enabled) {
      context.subscriptions.push(registerPanel(stateRef, panelDeps));
    }

    // clamp 提示随配置变化，必须重绘状态栏才能让用户看到「已按 X 使用」。
    const verifiedActiveModel = verified !== undefined && next.runtime.provider === 'openai' && next.model === verified.model;
    if (next.enabled && (reprobe || connectionChanged || !previous.enabled || verifiedActiveModel)) {
      refreshStatus(stateRef, statusBar, 'starting');
      runGatewayProbe(stateRef, statusBar, logger, getToken, live, verified);
      return;
    }
    refreshStatus(stateRef, statusBar, stateRef.lastStatus);
  }
  fileConnection.observe(() => { if (state === stateRef) applyConfiguration(true); },
    () => logger.warn('config.file.watch_unavailable', {}));
  const configListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('hoverAi') || event.affectsConfiguration('editor.fontSize')) {
      if (event.affectsConfiguration('hoverAi.projectProfile')) {
        stateRef.panel?.invalidateExplanation();
        }
      if (event.affectsConfiguration('hoverAi.openAiModel')) {
        const selection = selectedModel();
        if (selection !== undefined && readOpenAiModel(vscode.workspace.getConfiguration('hoverAi')) !== selection.userSetting) {
          void context.globalState.update(OPENAI_MODEL_STATE_KEY, undefined).then(undefined, () => {
            logger.warn('config.discardModelSelection.failed', {});
          });
        }
      }
      applyConfiguration();
    }
  });
  context.subscriptions.push(configListener);
  if (typeof vscode.workspace.onDidChangeTextDocument === 'function') {
    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
      if (contentChanges.length > 0) {
        const uri = document.uri.toString();
        stateRef.panel?.invalidateCodeAnalysis(uri);
        stateRef.panel?.invalidateExplanation(uri);
        stateRef.panel?.invalidateCallLocations(uri);
      }
    }));
  }
  context.subscriptions.push({ dispose: cancelQueuedSelection });
  if (typeof vscode.window.onDidChangeActiveTextEditor === 'function') {
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor((editor) => {
      cancelQueuedSelection();
      updateHistoricalEditor(editor);
    }));
  }
  if (typeof vscode.window.onDidChangeTextEditorSelection === 'function') {
    context.subscriptions.push(vscode.window.onDidChangeTextEditorSelection(queueSelectionAnalysis));
  }
  updateHistoricalEditor(vscode.window.activeTextEditor);
  // ── 第 2 步：enabled === false 时到此为止（只注册命令与状态栏，不注册 provider） ──
  if (!snapshot.enabled) {
    logger.info('extension.activate.disabled', {});
    // 状态栏仍要出现并说明原因；不能什么都不显示，否则用户以为扩展没生效。
    // 走 `refreshStatus` 而不是 `statusBar.set`：`lastStatus` 要跟着落成 offline，
    // 否则之后任何配置变更都会把状态栏重绘回「启动中」。
    refreshStatus(stateRef, statusBar, 'offline', 'hoverAi.enabled 为 false，讲解面板已关闭');
    context.subscriptions.push(statusBar);
    return;
  }

  // 唯一界面是讲解侧栏。保留语言服务自己的悬停，不创建 AI 浮卡。
  context.subscriptions.push(registerPanel(stateRef, panelDeps));

  // ── 第 4 步：状态栏 → 「启动中」 ────────────────────────────────────────
  refreshStatus(stateRef, statusBar, 'starting');
  context.subscriptions.push(statusBar);

  // ── 第 5 步：异步探测网关（不 await，失败只降级） ──────────────────────────
  // M3 不做 SQLite / 符号索引 / 预热队列，所以这里只有网关一项。探测体在
  // `runGatewayProbe`（`setToken` 之后要能再调一次），这里只调它一次。
  // 传的是与 hover / 面板共用的那一个读取器实例（authMode 三通道在它内部生效）。
  runGatewayProbe(stateRef, statusBar, logger, getToken, live);
}

/** 清空面板使用的进程内解释缓存。 */
function clearHoverMemory(stateRef: ExtensionState): number {
  return stateRef.sharedMemory.clear('command.clearCache');
}

/**
 * 扩展停用。**只做同步清理**：03 §1.3 明确「不得在 deactivate 里做异步写入」
 * （宿主不保证等待）。`context.subscriptions` 的逐项 dispose 由宿主完成，
 * 这里只负责宿主不知道的两件事：abort 在途探测、丢掉模块级状态。
 */
export function deactivate(): void {
  // abort 不会中断进行中的 `listModels`（它没有 signal 参数），只把这次探测标记为作废：
  // 回调醒来后第一件事检查 `state !== stateRef || probeAbort.signal.aborted`，直接返回。
  state?.probeAbort?.abort();
  // 面板：同步 `dispose()`（abort 全部在途请求、关忙闲计时器）。注册本身的释放由
  // `context.subscriptions` 负责，这里只清控制器持有的在途请求，不做任何异步写入。
  state?.panel?.dispose();
  // 项目地图：abort 后台扫描。`build()` 每一步都检查 signal，abort 后它会在当前
  // chunk 结束时退出并把已扫部分落盘（`service.ts` 的 try/finally），所以下次激活
  // 能续建。这里不 await——停用路径只做同步清理。
  state?.projectMap?.abort.abort();
  // 地图服务与「会话范围」是模块级的：不清理的话，同一进程里重新激活会拿到上一个
  // 会话的范围（`confirmedAt` 没过期就继续沿用），而它指向的是旧地图。
  resetProjectMapServices();
  // 预算账本落盘（`05` §7.2）：`flush()` 里是同步 `writeFileSync`+`renameSync`，
  // 放在 `state = null` **之前**——置空后再也拿不到这份账本。失败只记日志、不抛，
  // 因为停用时抛异常会让宿主把它当成扩展错误；丢一次写盘最多是下次激活从上次落盘的状态
  // 继续（过计不致命，欠计才危险）。不必等 VS Code 的异步 flush 时机，这里同步写完最稳。
  state?.budget.flush();
  // 持久缓存：同步关库（`node:sqlite` 的 `DatabaseSync.close`）。必须在 `state = null`
  // **之前**——置空后再也拿不到这个句柄，每次激活/停用循环会泄漏一个 fd。
  // `dispose()` 幂等（库没开过 / 已关过都是空操作），不会因重复调用抛错。
  for (const pages of state?.pages.values() ?? []) pages.dispose();
  // tags 索引：同步 `dispose()` 关掉底层的 fd（`createTagIndex` 只读打开的 `r` fd）。
  // 必须在 `state = null` **之前**——置空后再也拿不到这个持有者。`dispose()` 幂等
  // （重复调用安全），所以宿主随后清 subscriptions 时不会再出问题。
  for (const source of state?.tagIndexes.values() ?? []) source.dispose();
  // 丢掉模块级状态：下一次 activate 会新建一份，不会继承上一次的 provider 句柄或状态。
  state = null;
}

/**
 * 能在本机文件系统上落盘的 scheme。
 *
 * `vscode-userdata` 是**本地桌面窗口**的 `globalStorageUri` scheme（实测 VS Code
 * 1.148.0 + Electron 内 Node v24：`scheme === 'vscode-userdata'`，`fsPath` 指向
 * 真实的 `<user-data-dir>/User/globalStorage/...`）。只认 `file` 会把整个本地桌面
 * 场景误判成「宿主没给本地目录」——症状是问项目永远回「当前没有打开的项目文件夹」，
 * 持久缓存也永久降级。Remote-SSH / WSL 下 scheme 是 `file`，所以该缺陷只在本地窗口出现。
 *
 * `vscode-web`（浏览器版，没有本地文件系统）仍然排除。
 */
const LOCAL_STORAGE_SCHEMES: ReadonlySet<string> = new Set(['file', 'vscode-userdata']);

/**
 * `<globalStorage>/<name>` 的绝对路径；宿主没给本地文件系统时返回 null（不猜路径）。
 *
 * 为什么判 scheme 而不直接用 `fsPath`：浏览器版宿主的 `fsPath` 是一段无意义的字符串，
 * 拿它去 `openDatabase` 只会得到一个看不懂的 SQLITE_CANTOPEN。返回 null 让
 * `openPersistCache` 直接走「永久降级」，日志里的原因也更准确。
 */
function globalStorageFilePath(context: vscode.ExtensionContext, name: string): string | null {
  if (!LOCAL_STORAGE_SCHEMES.has(context.globalStorageUri.scheme)) return null;
  // 用 `Uri.joinPath` 而不是 `path.join`：本地 Windows 窗口的 `fsPath` 形如
  // `/c:/Users/...`，`path.join`（在本机是 POSIX 版）会拼出同样的 `/c:/...`，
  // 交给 Windows 的 fs 就是一个非法盘符路径；`Uri.joinPath` 走宿主自己的 URI
  // 实现，拼出来的 `fsPath` 与它给 `logDirOf` 的形态一致。
  return vscode.Uri.joinPath(context.globalStorageUri, name).fsPath;
}

/** `05 §6.1`：JSONL 日志落在 `globalStorage/logs/`。 */
function logDirOf(context: vscode.ExtensionContext): string {
  return vscode.Uri.joinPath(context.globalStorageUri, 'logs').fsPath;
}

/** `hoverAi.logLevel` → `createLogger` 的级别。 */
function logLevelOf(snapshot: HoverAiConfigSnapshot): 'debug' | 'info' | 'warn' | 'error' {
  switch (snapshot.logLevel) {
    case 'debug':
    case 'warn':
    case 'error':
      return snapshot.logLevel;
    case 'off':
      // `createLogger` 没有 `off`：它是「写什么级别」，不是「写不写」。这里退到 `error`，
      // 让「off」仍然留下真正会阻断功能的错误，而不是把出问题的线索一起关掉。
      return 'error';
    default:
      return 'info';
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
