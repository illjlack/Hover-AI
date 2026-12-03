/**
 * 扩展入口（03 §1.3 的六步激活顺序；05 §2.2 的 M3 交付物）。
 *
 * 顺序是这个文件唯一重要的东西，每一步都对应一个能被用户看见的失败形态：
 *
 * 1. 构造配置快照——纯同步，读一次 `hoverAi.*`，订阅 `onDidChangeConfiguration` 增量更新。
 * 2. 若 `hoverAi.enabled === false`：**完全不注册 HoverProvider**（03 §1.3 的 C-7 已拍板，
 *    不是「注册一个返回 undefined 的空 provider」），只注册命令与状态栏，然后 return。
 *    之后用户勾上开关时用 `onDidChangeConfiguration` 补一次真注册。
 * 3. `languages.registerHoverProvider(...)` **必须在任何 `await` 之前**。放进 await 之后，
 *    用户在扩展刚激活的窗口里第一次悬停会拿不到 provider，表现为「有时有解释有时没有」——
 *    这类时有时无的 bug 极难复现。
 * 4. 状态栏创建 → 「HoverAI: 启动中」。
 * 5. 异步（**不 await**，失败只降级）：探测网关 → 状态栏更新。
 *    M3 **不做** SQLite、**不做**符号索引、**不做**预热队列（03 §0.2 的 W20 裁定：
 *    预热归 M4，M3 只落空接线）。
 * 6. `deactivate()` 只做 subscriptions 清理 + abort 未完成请求，**不做异步写入**。
 *
 * 05 §1 的分层硬约束：`src/core/**` 不得 import vscode；本文件与 `src/vscode/**`
 * 是唯一允许触碰 vscode 的地方，由 `test/unit/architecture.test.ts` 兜底。
 */

import * as path from 'node:path';
import { createHash } from 'node:crypto';

import * as vscode from 'vscode';

import { defaultConfigPath, readConfigFileToken } from './core/credentials.ts';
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
import { crossFileSelectionDefinitions, findCallRelationships, findCallRelationshipsAt, revealCallLocation, selectionFunctionPosition } from './vscode/call-hierarchy.ts';
import { createAgentTools } from './vscode/agent-tools.ts';
import { createBudgetStore } from './vscode/budget-store.ts';
import type { BudgetStore } from './vscode/budget-store.ts';
import { gotoFuzzy, workspaceFolderForUri } from './vscode/fuzzy.ts';
import { askProject, projectMapServiceFor, resetProjectMapServices, workspaceRootForMap } from './vscode/project-map.ts';
import type { ProjectMapService } from './core/project/service.ts';
import { moduleRoleForPath } from './core/project/module-role.ts';
import type { Trail } from './core/project/trail.ts';
import { EMPTY_TRAIL, pushTrail, trailForPrompt } from './core/project/trail.ts';
import { CONNECTION_STATE_KEY, OPENAI_MODEL_STATE_KEY, OPENAI_SECRET_KEY, projectProfileOf, readOpenAiModel, readVscodeConfig } from './vscode/config.ts';
import type { ConnectionProvider, HoverAiConfigSnapshot, OpenAiModelSelection } from './vscode/config.ts';
import {
  createChannelLogger, createExtensionTokenReader, createHoverExplainer, createPanelExplainer, createSecretTokenReader,
  hoverCachedToLayerState, panelExplanationKey, projectProfileFor, resolveDocumentText, symbolRefOf, workspaceDocumentUri, workspaceRootOf,
} from './vscode/adapters.ts';
import {
  createHoverProfileOf, openPersistCache, wrapExplainWithPersist,
} from './vscode/persist-cache.ts';
import type { PersistLookup } from './vscode/persist-cache.ts';
import { createHoverProvider, hoverSelector } from './vscode/hover.ts';
import type { HoverProviderHandle } from './vscode/hover.ts';
import { PanelController, PANEL_VIEW_TYPE } from './vscode/panel.ts';
import type { PanelDeps } from './vscode/panel.ts';
import { EditorPanelController } from './vscode/editor-panel.ts';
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
  /** 当前悬停 provider 的 Disposable；`enabled === false` 时为 null。 */
  hoverRegistration: vscode.Disposable | null;
  /**
   * 悬停 provider 的句柄（`createHoverProvider` 的返回值）。撤销注册时置 null。
   *
   * 保留它只为一件事：`hoverAi.clearCache` 要拿到内部的 `memory` LRU 并 `clear()`。
   * 句柄的 `disposable` 已被合进 `hoverRegistration`，这里不承担释放职责。
   */
  hoverHandle: HoverProviderHandle | null;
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
  /**
   * 编辑器区面板控制器（`src/vscode/editor-panel.ts` 的 `EditorPanelController`）。
   *
   * **懒建**：用户第一次点「在编辑器区打开讲解」才构造。理由有三——
   * 1. 假宿主（`extension-host.test.ts` 的 `activate` 用例）没有
   *    `window.createWebviewPanel` / `ViewColumn`，激活路径不碰它们就不会炸；
   * 2. 编辑器面板是可选入口，绝大多数会话从不打开它，提前构造只是多一份状态与
   *    一份 explainer 依赖（explainer 本身是共享的，但控制器对象与它的在途表不是）；
   * 3. 与 `panel` 同生命周期：`enabled` 关闭 / `deactivate` 时一起 `dispose()` 并置 null。
   */
  editorPanel: EditorPanelController | null;
  /**
   * 侧栏面板控制器用的同一份依赖。编辑器的懒建需要它（`EditorPanelController` 的构造
   * 入参与侧栏逐项相同，只是 `mode: 'editor'` 由子类自己补）。
   *
   * 为什么不把 `PanelDeps` 塞给命令层：那会把「请求编排在哪个控制器上」泄漏给
   * `vscode/commands.ts` 的窄钩子接口，命令层只该看到 `(symbol) => Promise<void>`。
   * 存在扩展级状态里，`unregisterPanel` 与 `editorPanel` 一起置 null。
   */
  panelDeps: PanelDeps | null;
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
 * `registerHover` 的依赖。`extensionPath` 与 `getToken` 由 `activate` 传入（那里有 `context`）；
 * `gateway` / `hasToken` 是闭包变量的同步读取器——`hasToken()` 契约是同步的，不能每次悬停
 * 都 await secrets，所以由 `activate` 里的读令牌 IIFE 写、这里只读。
 * `hasToken()` 返回 `boolean | null`：`null` = 尚未读到（窗口只有 `secrets.get` 的耗时）。
 */
interface HoverDeps {
  logger: Logger;
  statusBar: StatusBar;
  extensionPath: string;
  getToken: ReadConnectionToken;
  createClient(snapshot: HoverAiConfigSnapshot, token: string): LlmClient;
  gateway(): GatewayState;
  hasToken(): boolean | null;
  /** 本文件所属模块的一句话角色（项目地图就绪后才有值）。悬停与面板共用同一份。 */
  moduleRoleFor(ref: SymbolRef): string | null;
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

/**
 * 注册悬停 provider。`hoverAi.enabled` 变 true 时也会走这里（只注册一次）。
 *
 * `createHoverProvider` 只注册符号块（同步、不碰 IO），内容块由它作为 `provider`
 * 交回来、在这里用**同一个选择器、同一顺序**注册（03 §2.1：两个 provider 的 `_time`
 * 相邻，块顺序才稳定）。这一步**同步完成**，必须在 `activate` 的任何 `await` 之前调用
 * ——见文件头第 3 步的理由。解释器（`createHoverExplainer`）的 tree-sitter 初始化是
 * 懒的（第一次真要发请求才 `initSyntax`），所以这里不必 await。
 *
 * 返回本次注册对应的 `vscode.Disposable`，**调用方必须 push 进 `context.subscriptions`**：
 * 否则宿主停用时逐项 dispose `subscriptions` 不包含它，`deactivate` 又不持有句柄
 * （`state` 已置 null），每次 activate/deactivate 循环就泄漏一组 HoverProvider 注册。
 * 幂等早退时返回**既有**的 Disposable：调用方可以无脑 push，重复 push 同一个对象
 * 是安全的（`dispose()` 幂等，重复调用不会抛错）。
 */
function registerHover(stateRef: ExtensionState, deps: HoverDeps): vscode.Disposable {
  // 取局部变量再判断：既让 TS 收窄到非 null，也避免早退时返回一个可能被别处改写的字段。
  const existing = stateRef.hoverRegistration;
  if (existing !== null) return existing;

  // tags 索引：`get()` 惰性加载、失败返回 `null`。**没有索引时不带这个键**——
  // `ExtractIndexDeps` 的硬要求是"缺省时行为与改造前逐字段相同"（`callers`/`callees`
  // 为 null、`degraded.callers` 为 'deferred'），所以"没索引"必须等价于"没传"。
  const tagIndexFor = (ref: SymbolRef) => projectTags(stateRef, ref, deps.logger);

  // 适配层把 core 的五参 `explain()` 收窄成 provider 需要的三参契约（`adapters.ts`）。
  const baseExplainer = createHoverExplainer({
    getConfig: () => stateRef.config,
    getToken: deps.getToken,
    createClient: deps.createClient,
    extensionPath: deps.extensionPath,
    logger: deps.logger,
    // 配额护栏：悬停的 L0/L1 是真实网关请求，必须与面板共用同一本账（`stateRef.budget`）。
    // 不传的话 `decide()` 与 L0/L1 请求器都不判额度，护栏对最常用的入口失效。
    budget: stateRef.budget.guard,
    tagIndexFor,
    // 悬停的 L0/L1 都补「定义位置」：一次带 150ms 硬上限的定义查询，失败静默、不发额外
    // 网关请求。L0 也要探测，因为极简卡首屏只有 L0，而「定义」链接正是首屏最想要的
    // 跳转目标（见 `adapters.ts` 的 `createL0L1Explainer`）。
    definitionLookup: true,
    // 所属模块：从已经建好的项目地图里取「最近的有摘要目录」的一句话。地图未就绪时
    // 返回 null，prompt 写「所属模块未知」，与引入这一项之前逐字节相同。
    moduleRoleFor: deps.moduleRoleFor,
  });
  // ── 持久缓存层：内存 LRU（core 内）→ 持久缓存（本层）→ 网关（baseExplainer） ──
  // 内存命中在 `resolveContentHover` 的 `decide()` 里就返回了，根本走不到这里；本层
  // 只处理「内存没有」的情形：命中持久库时直接返回（不调 baseExplainer ⇒ 不发请求、
  // 不记预算），未命中才调它并把成功的那一层回写。
  //
  // 库打不开时**照旧只注入 baseExplainer**，与改造前逐字节相同。`enabled()` 会触发
  // `openPersistCache` 的唯一一次开库尝试（同步、毫秒级）：失败即永久降级，之后的
  // 每次悬停都只走 baseExplainer，不会再碰磁盘、也不会重复刷 warn。
  const profileOf = createHoverProfileOf({
    syntax: () => profileSyntaxOf(stateRef, deps.extensionPath, deps.logger),
    source: resolveDocumentText,
    glossary: (ref) => projectProfileFor(ref) === 'openharmony'
      ? profileGlossaryOf(stateRef, deps.extensionPath, deps.logger)
      : EMPTY_GLOSSARY,
    tagIndexFor,
    moduleRoleFor: deps.moduleRoleFor,
    logger: deps.logger,
  });
  // SQLite 的 files.rel_path 在库内唯一，多根工作区不能共用该库。
  const explainByRoot = new Map<string, typeof baseExplainer>();
  const explainer: typeof baseExplainer = (ref, layer, signal) => {
    if (state !== stateRef) return baseExplainer(ref, layer, signal);
    const root = workspaceRootOf(ref);
    if (root === undefined) return baseExplainer(ref, layer, signal);
    let explain = explainByRoot.get(root);
    if (explain === undefined) {
      const pages = stateRef.openWorkspaceCache(root);
      explain = wrapExplainWithPersist({ original: baseExplainer, pages, profileOf, logger: deps.logger });
      explainByRoot.set(root, explain);
    }
    return explain(ref, layer, signal);
  };
  const handle = createHoverProvider({
    getConfig: () => stateRef.config,
    logger: deps.logger,
    statusBar: deps.statusBar,
    core: {
      explain: explainer,
      // 悬停的 L0/L1 写入（core `resolveContentHover` 的 `memory.set`）落在这份**与面板
      // 共享**的镜像里，而不是 `createHoverProvider` 默认自建的那一份。这样面板的
      // `requestLayer('L0'/'L1')` 才能命中悬停刚写进去的内容。
      memory: stateRef.sharedMemory,
      // 判定点在 `core/hover-state.ts` 的 `decide()`（缓存命中之后、发请求之前）：
      // 超限时悬停只展示缓存并显示「额度用完」卡片，不会再打网关。
      budget: stateRef.budget.guard,
      gateway: deps.gateway,
      // `HoverProviderDeps.hasToken` 是必填 boolean；`hasToken() === null`（尚未读到）时
      // 放行成 `true`：真无令牌时请求会被网关拒（`createHoverExplainer` 的 `token===null`
      // 兜底返回空内容）→ 内容块退化成标题+链接，好过撒谎说「未配置令牌」。
      hasToken: () => deps.hasToken() !== false,
    },
  });
  const contentRegistration = vscode.languages.registerHoverProvider(
    hoverSelector(stateRef.config.enabledLanguages),
    handle.provider,
  );
  // 合成一个 Disposable：句柄自己的注册（符号块 + anchor 表）与内容块一起释放，
  // 保证 `hoverRegistration.dispose()` 之后悬停行为与未安装本扩展一致（C-7）。
  stateRef.hoverRegistration = vscode.Disposable.from(handle.disposable, contentRegistration);
  // 句柄另存一份：`clearCache` 命令要拿它的 `memory`。撤销注册时由调用方置 null。
  stateRef.hoverHandle = handle;
  deps.logger.info('hover.registered', { languages: stateRef.config.enabledLanguages });
  return stateRef.hoverRegistration;
}

/** `registerPanel` 的依赖：与 `HoverDeps` 共享 logger / token / 扩展路径，但不需要状态栏。 */
interface PanelDepsCtx {
  logger: Logger;
  /** `context.extensionUri`：传给 `PanelController` 拼 `media/panel.*` 的资源根。 */
  extensionUri: vscode.Uri;
  /** `context.extensionUri.fsPath`：`createHoverExplainer` 用它定位 `data/glossary.json`。 */
  extensionPath: string;
  getToken: ReadConnectionToken;
  createClient(snapshot: HoverAiConfigSnapshot, token: string): LlmClient;
  /** 所属模块的一句话角色（与 `HoverDeps.moduleRoleFor` 同一个回调）。 */
  moduleRoleFor: (ref: SymbolRef) => string | null;
}

/** 由 `relPath` 定位符号所在文档的 URI：先找已打开文档，再按工作区文件夹拼绝对路径。 */
/**
 * 注册面板 provider（`registerWebviewViewProvider`）。
 *
 * 与 `registerHover` 同一约束：注册是**同步**的，不引入 `await`。`hoverAi.enabled`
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
  // 抽成具名常量而不是内联给构造函数：编辑器面板控制器（`EditorPanelController`）
  // 是**另一份**状态与另一份在途请求表，但请求/定位/复制/提示这些副作用完全相同。
  // 同一组依赖交给两个控制器，才不会出现「侧栏的 L2 走 explainDeep、编辑器区的 L2
  // 走了别的路径」这种漂移。
  const panelDeps: PanelDeps = {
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
  stateRef.panelDeps = panelDeps;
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
  if (stateRef.panelRegistration === null && stateRef.panel === null && stateRef.editorPanel === null) return;
  stateRef.panel?.dispose();
  stateRef.panel = null;
  stateRef.panelDeps = null;
  // 编辑器面板控制器与侧栏同生命周期：`hoverAi.enabled` 关掉时它也必须停（否则
  // 关掉开关后编辑器区仍能发网关请求，与「撤销后行为等同未安装」相悖）。
  // `dispose()` 会关掉它持有的 `WebviewPanel`（父类 `editorPanelHandle`），
  // 面板的 `onDidDispose` 随后同步清理消息订阅，无残留监听。
  stateRef.editorPanel?.dispose();
  stateRef.editorPanel = null;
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
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  // ── 第 1 步：配置快照（纯同步） ─────────────────────────────────────────
  const selectedConnection = () => context.globalState.get<ConnectionProvider>(CONNECTION_STATE_KEY);
  const selectedModel = () => context.globalState.get<OpenAiModelSelection>(OPENAI_MODEL_STATE_KEY);
  const snapshot = readVscodeConfig(selectedConnection(), selectedModel());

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
    hoverRegistration: null,
    hoverHandle: null,
    // 每次激活新建一份：`deactivate` 后整份丢掉，下一次 activate 不会继承旧内容
    // （模块级单例会让缓存跨激活泄漏，与 `ExtensionState` 注释的理由一致）。
    sharedMemory: createMemoryLru<HoverCached>({ capacity: 500 }),
    panel: null,
    panelRegistration: null,
    editorPanel: null,
    panelDeps: null,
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
  const getToken: ReadConnectionToken = (config) => config.runtime.provider === 'openai'
    ? openAiTokens.getToken()
    : gatewayTokens.getToken(config.authMode);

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

  const hoverDeps: HoverDeps = {
    logger,
    statusBar,
    extensionPath: context.extensionUri.fsPath,
    getToken,
    createClient,
    gateway: () => live.gatewayState,
    hasToken: () => live.hasTokenFlag,
    moduleRoleFor: moduleRoleForRef,
  };
  // 面板和悬停共享凭据与实际请求的连接结论。
  const panelDeps: PanelDepsCtx = {
    logger,
    extensionUri: context.extensionUri,
    extensionPath: context.extensionUri.fsPath,
    getToken: hoverDeps.getToken,
    createClient,
    moduleRoleFor: hoverDeps.moduleRoleFor,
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

  /**
   * 懒建编辑器面板控制器并执行动作。
   *
   * 为什么不在 `registerPanel` 里一并构造：见 `ExtensionState.editorPanel` 的三条理由，
   * 最硬的一条是假宿主没有 `createWebviewPanel`——激活路径一旦碰它就整体炸掉，
   * 而编辑器面板本身要到用户第一次点命令/链接时才需要。
   *
   * 依赖来自 `stateRef.panel` 的同一份接线：`registerPanel` 把 `PanelDeps` 存进
   * `stateRef.panel` 之后没有别的出口能拿到它，所以这里用 `PanelController` 不暴露
   * 的替代方案——在 `registerPanel` 里把 deps 挂到一个扩展级字段上。
   */
  const withEditorPanel = async (fn: (panel: EditorPanelController) => Promise<void>): Promise<void> => {
    const deps = stateRef.panelDeps;
    if (deps === null) {
      logger.warn('command.editorPanel.unavailable', { reason: 'disabled' });
      statusBar.set('offline', '面板未启用：请确认 hoverAi.enabled');
      return;
    }
    stateRef.editorPanel ??= new EditorPanelController(deps);
    await fn(stateRef.editorPanel);
  };
  const runCodeAnalysis = async <T>(
    signal: AbortSignal,
    run: (complete: LlmClient['complete']) => Promise<T>,
  ): Promise<T> => {
    const snapshot = stateRef.config;
    const token = await getToken(snapshot);
    signal.throwIfAborted();
    if (token === null) throw new Error('请先运行「Hover AI: 配置 AI 连接」。');
    const budget = stateRef.budget.guard;
    const llm = createClient(snapshot, token);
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
  ): Promise<void> => {
    let input: CodeAnalysisInput = captured.input;
    const allowLiveContext = history === undefined && captured.uri.scheme !== 'git' && !isDiffEditor();
    let functionPosition: vscode.Position | undefined;
    let definitions: Awaited<ReturnType<typeof crossFileSelectionDefinitions>> = [];
    const sourceUris = [...captured.sourceUris];
    const syntax = () => profileSyntaxOf(stateRef, context.extensionPath, logger);
    return withPanel((panel) => panel.showCodeAnalysis(
      { kind: history === undefined ? 'selection' : 'history', subtitle: captured.input.subtitle, sourceLine: captured.start },
      sourceUris,
      async (signal) => {
        if (history === undefined) {
          if (allowLiveContext) {
            const { document } = captured;
            const supportSignal = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
            let foundPosition: vscode.Position | undefined;
            let foundDefinitions: typeof definitions = [];
            const support = Promise.allSettled([
              selectionFunctionPosition(document, captured.range).then((position) => { foundPosition = position; }),
              crossFileSelectionDefinitions(document, captured.range, syntax, supportSignal).then((evidence) => { foundDefinitions = evidence; }),
            ]);
            const aborted = new Promise<undefined>((resolve) => {
              if (supportSignal.aborted) resolve(undefined);
              else supportSignal.addEventListener('abort', () => resolve(undefined), { once: true });
            });
            await Promise.race([support, aborted]);
            signal.throwIfAborted();
            if (document.version !== captured.version) throw new Error('源码已变更，请重新选择要解释的代码。');
            functionPosition = foundPosition;
            definitions = foundDefinitions.filter(({ document: target, version }) => target.version === version);
            sourceUris.push(...definitions.map(({ document: target }) => target.uri.toString()));
            if (definitions.length) input = { ...input, definitions: definitions.map(({ evidence: definition }) => definition) };
          }
          return runCodeAnalysis(signal, (complete) => explainCodeAnalysis(input, complete, signal));
        }
        const commit = await readSelectionHistory(history, captured.start, captured.end,
          AbortSignal.any([signal, AbortSignal.timeout(9000)]));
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
      { preserveFocus, selection: captured.selectionKey, actions: {
        canShowCalls: () => functionPosition !== undefined,
        findCalls: async (signal) => {
          const document = await vscode.workspace.openTextDocument(captured.uri);
          if (functionPosition === undefined || document.version !== captured.version) throw new Error('源码已变更，请重新选择要解释的代码。');
          signal.throwIfAborted();
          // 来源显式标为 `code-analysis`：这条路径查的是**编辑器选区里的符号**，
          // 与侧栏面板的 `state.symbol` 无关。结果自带主体（`CallRelationships.subject`），
          // 调用图据此造中心，不再从面板状态反推。
          return findCallRelationshipsAt(captured.uri, functionPosition, syntax, signal, 'code-analysis');
        },
        ask: (explanation, question, turns, signal) => {
          if (definitions.some(({ document, version }) => document.version !== version)) throw new Error('关联源码已变更，请重新选择要解释的代码。');
          // 追问工具（读文件 / 查定义 / 查调用者 / 列符号）：开关来自当前配置快照。
          // **不传 `beforeCall`**：`runCodeAnalysis` 包装的 `complete` 已经对每次真实
          // 请求判一次额度、记一笔（循环每轮都调它），再传一次会重复记账——这条路径
          // 的护栏本来就是逐请求生效的。
          const agent = stateRef.config.followupTools
            ? createAgentTools({ syntax })
            : undefined;
          return runCodeAnalysis(signal, (complete) => askCodeAnalysis(
            input, explanation, question, turns, complete, signal, agent,
          ));
        },
        navigate: async (line) => {
          const document = await vscode.workspace.openTextDocument(captured.uri);
          if (document.version !== captured.version) return;
          const position = new vscode.Position(line - 1, 0);
          const selection = new vscode.Range(position, position);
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
      if (state !== stateRef || !stateRef.config.autoExplainSelection || stateRef.panel === null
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

  context.subscriptions.push(
    ...registerCommands({
      getConfig: (): HoverAiConfigSnapshot => stateRef.config,
      analyzeCode: async (kind) => {
        cancelQueuedSelection();
        const editor = kind === 'history' ? (historicEditor ?? vscode.window.activeTextEditor) : vscode.window.activeTextEditor;
        const captured = captureSelectionAnalysis(editor);
        if ('message' in captured) {
          void vscode.window.showInformationMessage(`Hover AI · ${captured.message}`);
          return;
        }
        const document = editor?.document;
        const history = kind === 'history' && document !== undefined ? historySource(document) : undefined;
        if (kind === 'history' && history === undefined) {
          void vscode.window.showInformationMessage('Hover AI · 请先打开具体的 Git 提交，再选中改动行。');
          return;
        }
        await showCodeAnalysis(captured, false, history);
      },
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
        await gotoFuzzy({
          logger,
          statusBar,
          budget: stateRef.budget.guard,
          // tags 索引：按当前文件所在工作区根加载（`tagIndexSourceFor` 会向上找最多
          // `MAX_UP_LEVELS` 层，`.codeindex` 与 `.reading-index` 都在查找范围内）。
          // 取不到返回 undefined，`collectCandidates` 只是少一个来源，不报错。
          // 返回**全部**索引（同一层里 `.reading-index/graphic` 只覆盖 graphic 子树，
          // `all` 覆盖全仓），只取第一个会漏掉 graphic 之外的模块。
          tagIndex: (documentUri) => {
            const root = workspaceFolderForUri(documentUri)?.uri.fsPath;
            return root === undefined ? undefined : tagIndexSourceFor(stateRef, root, logger).getAll();
          },
          createComplete: async () => {
            const snapshot = stateRef.config;
            const token = await getToken(snapshot);
            if (token === null) return null;
            return (options) => createClient(snapshot, token).complete(options);
          },
        });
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
      // 打开面板只看不抢焦点，并自动拉全四层。**面板的 L0/L1 会先命中共享内存 LRU**：
      // 该镜像就是 `stateRef.sharedMemory`（`:680` 创建，容量 500，与悬停同一实例），
      // 由 `createPanelExplainer({ memory: stateRef.sharedMemory })`（`:427`）交给
      // `createL0L1Explainer`，命中即不发网关。所以「刚悬停过再开面板」时 L0/L1 常常
      // 零请求，冷启动才真打网关。L2/L3 走 `explainDeep()`，没有任何内存命中。
      //
      // **面板不读 `layer_contents` 持久缓存，L2/L3 两层缓存也都不读**：持久缓存只挂在
      // 悬停侧（`wrapExplainWithPersist`，`:317`），面板侧没有它。因此真正要打网关的
      // 次数是：L0/L1 未命中内存各 1 次 + L2/L3 恒各 1 次，最坏仍是 4 次模型调用——
      // 旧注释把它写成「恒 4 次、没有任何缓存」是错的（2026-11-29 复核），
      // 见 `docs/notes/commander-open-issues.md` §44.1 / §44.6 与 README「M5」行。
      //
      // **为什么 L2/L3 也必须在这里请求**：`switchSymbol` 会把四层重置成 `skeleton`
      // （`panel-model.ts` 的 `switchSymbol`）。少请求哪一层，那一层就永久停在呼吸灰条——
      // `setLayer` 对 skeleton→skeleton 是空操作，webview 的 skeleton 分支自己不请求
      // 任何东西，用户无从自救（webview 现在有兜底「重试」按钮，但那是保险丝，不是
      // 正常的加载路径）。
      //
      // **四层并发发起，而不是逐层 await**：`requestLayer` 会等到该层请求真正完成或
      // 超时才返回（`panel.ts` 的 `withTimeout`，面板上限 8s），逐层 await 就是把各层
      // 的等待时间**相加**：L1 必须等 L0 整整跑完才发得出去，最坏 16s 才看到全部内容。
      // 而 `inFlight` 按「符号 + 层」去重（`panel.ts` 的 `channelKey`），不同层并发
      // 互不干扰，所以这里同时发起四层。
      //
      // **顺序约束：先 await `showSymbol`，再并发发起四层**。`showSymbol` 内部的
      // `switchSymbol` 要把四层重置成 skeleton、并按需 abort 旧符号的在途请求（它只做
      // 本地状态操作和 reveal，不等网络）。先发请求就会基于旧符号的状态，而且刚发出的
      // 请求会被紧随其后的 abort 连带取消。L0 仍第一个发出，日志与推送顺序不变。
      //
      // **不能写成 `showSymbol(..., autoLayer: 'L0')`**：那条路的实现是
      // `await this.requestLayer(opts.autoLayer)`（`panel.ts` 的 `showSymbol` 末尾），
      // 会把 L0 的整个等待重新串到 L1 前面，本次修复就失效了。
      openPanel: (symbol) =>
        withPanel(async (panel) => {
          await panel.showSymbol(symbol, { preserveFocus: true });
          // `retry` → `requestLayer` 用 try/catch/finally 吞掉请求本身的全部异常，但
          // `try` 之前的 `pushState()` → `post()` → 宿主的 `webview.postMessage` 是**同步**
          // 调用且没包 try/catch（`panel.ts` 的 `post`）。那里万一抛，`retry` 返回的
          // Promise 就会 reject；用 `void` 丢弃它便是 unhandled rejection（Node 默认
          // 让进程崩掉）。所以每层都补 `.catch`：只记日志，不影响其余三层。
          //
          // 四行手写而不是循环：层号以字面量出现在源码里，`panel-webview-guards.test.ts`
          // 的源码守卫能逐层核对「一层都不能漏」，守卫不必跟循环变量名一起改。
          void panel.retry('L0').catch((err: unknown) => {
            logger.warn('command.openPanel.layerFailed', { layer: 'L0', error: errorMessage(err) });
          });
          void panel.retry('L1').catch((err: unknown) => {
            logger.warn('command.openPanel.layerFailed', { layer: 'L1', error: errorMessage(err) });
          });
          void panel.retry('L2').catch((err: unknown) => {
            logger.warn('command.openPanel.layerFailed', { layer: 'L2', error: errorMessage(err) });
          });
          void panel.retry('L3').catch((err: unknown) => {
            logger.warn('command.openPanel.layerFailed', { layer: 'L3', error: errorMessage(err) });
          });
        }),
      // 编辑器区面板：同一符号只开一个面板、切符号复用并刷新；打开时只请求 L0/L1，
      // L2/L3 由顶部 L1/L2/L3 分级条按需触发（见 `EditorPanelController.showSymbol`）。
      openEditorPanel: (symbol) =>
        withEditorPanel((panel) => panel.showSymbol(symbol, { preserveFocus: true })),
      explainDeeper: (symbol) =>
        withPanel((panel) =>
          panel.showSymbol(symbol, { preserveFocus: false, autoLayer: 'L2' }),
        ),
      showRelations: (symbol) =>
        withPanel((panel) =>
          panel.showSymbol(symbol, { preserveFocus: false, showCallRelationships: true }),
        ),
      askAbout: (symbol) =>
        withPanel((panel) =>
          panel.showSymbol(symbol, {
            preserveFocus: false,
            autoLayer: 'L1',
            focusInput: true,
          }),
        ),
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
    const next = readVscodeConfig(selectedConnection(), selectedModel());
    stateRef.config = next;
    if (!next.enabled || !next.autoExplainSelection) cancelQueuedSelection();
    stateRef.notices = next.notices;
    logger.info('config.changed', { enabled: next.enabled, notices: next.notices.length });
    const connectionChanged = previous.runtime.provider !== next.runtime.provider || previous.baseUrl !== next.baseUrl
      || previous.model !== next.model || previous.authMode !== next.authMode;
    // 连接换了，旧连接的结论（含成本/模型的解释）不再可信：侧栏与编辑器区两块
    // 承载都要作废。编辑器面板没打开时 `editorPanel` 是 null，这里是空操作。
    if (connectionChanged) {
      stateRef.panel?.invalidateExplanation();
      stateRef.editorPanel?.invalidateExplanation();
    }

    // 只有「开关」或「语言列表」变了才需要动 provider 注册。`editor.fontSize` 也会
    // 触发这里（它影响 hoverMaxLines，但那条在悬停时按配置现算），不动注册。
    const languagesChanged =
      previous.enabledLanguages.slice().sort().join(',') !== next.enabledLanguages.slice().sort().join(',');

    if (!next.enabled) {
      // 关：撤销 provider。03 §1.3 的 C-7 要求「不注册」，撤销即回到未安装状态。
      if (stateRef.hoverRegistration !== null) {
        stateRef.hoverRegistration.dispose();
        stateRef.hoverRegistration = null;
        // 句柄跟着置 null：`clearCache` 不能对已撤销的 provider 的 LRU 报「清掉 N 条」。
        stateRef.hoverHandle = null;
        logger.info('hover.unregistered', { reason: 'disabled' });
      }
      // 面板独立撤销：裁定 A —— `hoverAi.enabled === false` 时面板同样不注册。
      unregisterPanel(stateRef, logger);
    } else if (!previous.enabled || languagesChanged) {
      // 开：补一次真注册（这一步由配置事件驱动，不在 activate 的同步路径上）。
      // 语言列表变了也走这里：先撤销再按新选择器重建，避免旧选择器继续命中。
      stateRef.hoverRegistration?.dispose();
      stateRef.hoverRegistration = null;
      stateRef.hoverHandle = null;
      // 这一步刚把字段置 null，`registerHover` 必然走真注册分支、返回**新**的 Disposable；
      // push 进去的是这一份新注册，不是上面那个已 dispose 的旧对象。
      context.subscriptions.push(registerHover(stateRef, hoverDeps));
      // 面板不随语言选择器变化（它按 `PanelSymbol.relPath` 请求，不按编辑器语言），
      // 只在「从 false 改回 true」时需要补注册：`registerPanel` 幂等，已注册时直接返回
      // 既有 Disposable，重复 push 到 subscriptions 不会造成二次注册。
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
  const configListener = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('hoverAi') || event.affectsConfiguration('editor.fontSize')) {
      if (event.affectsConfiguration('hoverAi.projectProfile')) {
        stateRef.panel?.invalidateExplanation();
        stateRef.editorPanel?.invalidateExplanation();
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
        // 编辑器区面板是另一份状态：不通知它，源码改了之后它仍显示旧解释，还把
        // 「重新解释」的提示留给用户自己去猜。`editorPanel` 为 null 时是空操作。
        stateRef.editorPanel?.invalidateCodeAnalysis(uri);
        stateRef.editorPanel?.invalidateExplanation(uri);
        stateRef.editorPanel?.invalidateCallLocations(uri);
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
    refreshStatus(stateRef, statusBar, 'offline', 'hoverAi.enabled 为 false，悬停解释已关闭');
    context.subscriptions.push(statusBar);
    return;
  }

  // ── 第 3 步：注册 HoverProvider（必须在任何 await 之前） ─────────────────
  // push 进 subscriptions：停用时由宿主逐项 dispose，撤销后悬停行为与未安装一致（C-7）。
  context.subscriptions.push(registerHover(stateRef, hoverDeps));
  // 面板 Provider 同步注册，与 hover 同在任何 await 之前；`registerWebviewViewProvider`
  // 是同步 API，`PanelController` 的 `resolveWebviewView` 只在用户打开面板时才被调用。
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

/**
 * 清空**悬停与面板共享**的进程内 LRU，返回清掉的条数（`hoverAi.clearCache` 的钩子实现）。
 *
 * 只清 `memory`（内容缓存），**不清** `anchors`：anchor 表存的是「哪个 range 是这次
 * 悬停的锚点」，它随 `document.version` 自然失效且每条悬停都会重写，清掉换不来任何
 * 「缓存被清空」的效果，反而可能让正在显示的两个 provider 拿到不同 `Range` 实例
 * （`03 §2.3` 要求逐字符相同）。所以条数只算 memory。
 *
 * 清的是 `stateRef.sharedMemory` 而不是 `hoverHandle.memory`：二者是同一个实例
 * （`registerHover` 把 `sharedMemory` 作为 `core.memory` 传了进去），但直接清共享实例
 * 更清楚地表达「面板的 L0/L1 镜像也一起清掉」——否则用户会在清空后又从面板里拿到旧内容。
 *
 * `hoverHandle === null`（未注册 / 已撤销）时返回 0：命令会显示「已清空 0 条」，
 * 这比谎报一个数字诚实（此时面板也未注册，共享镜像本就是空的）。
 */
function clearHoverMemory(stateRef: ExtensionState): number {
  if (stateRef.hoverHandle === null) return 0;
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
  // 编辑器区面板是另一份控制器、且**不在** `context.subscriptions` 里（它是命令路径
  // 懒建的），不在这里显式收掉，扩展停用后编辑器区会留一块仍能发消息、且在途请求
  // 没人 abort 的 `WebviewPanel`。`dispose()` 会关面板句柄，`onDidDispose` 同步清理
  // 消息订阅；对已经关掉的面板重复调用是空操作。
  state?.editorPanel?.dispose();
  // 项目地图：abort 后台扫描。`build()` 每一步都检查 signal，abort 后它会在当前
  // chunk 结束时退出并把已扫部分落盘（`service.ts` 的 try/finally），所以下次激活
  // 能续建。这里不 await——停用路径只做同步清理。
  state?.projectMap?.abort.abort();
  // 地图服务与「会话范围」是模块级的：不清理的话，同一进程里重新激活会拿到上一个
  // 会话的范围（`confirmedAt` 没过期就继续沿用），而它指向的是旧地图。
  resetProjectMapServices();
  // hover 注册：主机制是它已进了 `context.subscriptions`（宿主停用时会逐项 dispose），
  // 这里再同步释放一次是**兜底**，理由有三：
  //   1. C-7 要求「撤销后悬停行为与未安装一致」。只有 subscriptions 一条路时，这条性质
  //      依赖宿主在 `deactivate` 返回后确实来清理；显式释放让它在本函数返回时就成立，
  //      不依赖宿主顺序（例如进程被直接杀掉、或测试/其他宿主实现忘了清 subscriptions）。
  //   2. `state = null` 一执行，`hoverRegistration` 这根唯一的句柄就丢了，之后再也拿不到。
  //      要在 deactivate 路径上保证释放，就必须在置 null **之前**做，顺序不能调换。
  //   3. `dispose()` 幂等：随后宿主再清 subscriptions 时对同一个对象重复调用不会抛错
  //      （`vscode.Disposable` 的实现是幂等的，假宿主同样；`extension-host.test.ts` 有断言）。
  state?.hoverRegistration?.dispose();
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
