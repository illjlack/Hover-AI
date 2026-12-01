/**
 * 扩展命令的注册（`package.json` 的 `contributes.commands`）。
 *
 * M3 的现实：**18 条必须全部 `registerCommand`**（03 §3.4 的原话）。
 * 当前实装 13 条，包括连接配置、OpenAI 模型选择、悬停、诊断与面板操作。
 * 未实装的 7 条（M4 的 `cacheStats` / `warmFile` / `warmFolder` / `rebuildIndex`，
 * M6b 的 `editNote` / `searchNotes` / `exportNotes`）。**不能静默什么都不做**——用户从命令面板
 * 点下去，必须看到「这条命令存在，但还没到提供它的里程碑」。所以统一走
 * `notYetAvailable()`，而不是干脆不注册（不注册会让 VS Code 报
 * 「command not found」，用户会以为扩展装坏了）。
 *
 * 本文件属于 `src/vscode/**`，允许 import vscode；`src/core/**` 仍然不许。
 *
 * 依赖注入（03 §1.4 的同一思路）：命令体不直接读全局状态，全部经由 `deps`。
 * 这样下一个 agent 实现某条命令时，只需要填 `M3_HANDLERS` 里对应的函数体，
 * 不用改注册流程，也不用碰 `extension.ts`。
 */

import * as vscode from 'vscode';

import { bodyHash, langFromPath } from '../core/cache/key.ts';
import { describeAnchor, isBlankToken } from '../core/command-text.ts';
import type { CodeAnalysisKind } from '../core/code-analysis.ts';
import { openAiRuntime } from '../core/config.ts';
import { parseHoverLinkSymbol } from '../core/hover-state.ts';
import type { HoverLinkSymbol } from '../core/hover-state.ts';
import { listModels, verifyOpenAiConnection } from '../core/llm/client.ts';
import { GatewayError } from '../core/llm/errors.ts';
import type { Logger } from '../core/log.ts';
import { layerStateForUnsupported, panelSymbolOfRef } from '../core/panel-model.ts';
import type { PanelSymbol } from '../core/panel-model.ts';
import type { TrailFrom } from '../core/project/types.ts';
import { buildAnchor, documentRevisionOf, findOpenDocument, panelSymbolOf, relativePathOf, WORD_PATTERN } from './adapters.ts';
import type { AnchorInDocument } from './adapters.ts';
import { isCpp } from './code-analysis.ts';
import { OPENAI_SECRET_KEY, readOpenAiModel, TOKEN_SECRET_KEY } from './config.ts';
import type { ConnectionProvider, HoverAiConfigSnapshot, OpenAiModelSelection } from './config.ts';
import { readHoverSettings } from './settings.ts';
import type { StatusBar } from './statusbar.ts';

/** 命令的处理函数。VS Code 的回调对参数没有类型约束，这里统一收敛成 unknown[]。 */
export type CommandHandler = (...args: unknown[]) => void | Promise<void>;

/**
 * 命令实现能拿到的依赖。
 *
 * 前五项是**必填**（`extension.ts` 的 `registerCommands(deps)` 一直传的就是它们）：
 * 读配置、记日志、更新状态栏、存令牌、展示输出通道——命令层不该自己 new 出任何服务，
 * 那些该由 `extension.ts` 构造后注入。
 *
 * 其后的字段全部是 M3 实装时新增的**可选**钩子（见下文注释）：未注入时命令降级为
 * 状态栏提示，不抛错、不假装成功。
 */
export interface CommandDeps {
  /**
   * 当前配置快照。用 getter 而不是值：命令执行时才是最新配置，
   * 用户在设置里改了值再点命令，不会拿到激活那一刻的旧快照。
   */
  getConfig(): HoverAiConfigSnapshot;
  selectConnection(provider: ConnectionProvider): Promise<void>;
  selectOpenAiModel(selection: OpenAiModelSelection, validatedKey: string): Promise<void>;
  analyzeCode(kind: CodeAnalysisKind): Promise<void>;
  logger: Logger;
  /**
   * 状态栏。03 §3.4 要求「命令面板入口必须给反馈」（例如 `retryThis` 在没有可重试
   * 符号时提示「光标不在可重试的符号上」），那条反馈就走这里，不弹通知框。
   */
  statusBar: StatusBar;
  /** SecretStorage。`setToken` 的唯一写入目标（`hoverAi.authMode` 默认值即 secretStorage）。 */
  secrets: vscode.SecretStorage;
  /** 输出通道 `Hover AI`。`showLog` 打开它，后续诊断命令也往这里写人读的摘要。 */
  output: vscode.OutputChannel;

  /*
   * ── 以下全部是**可选**依赖（M3 实装新增） ──────────────────────────────
   *
   * 为什么一律可选：`extension.ts` 由并行的另一处改动装配 `registerCommands(deps)`
   * 的入参。把新字段写成必填会让那边**立刻编译不过**，两处改动互相打脸。
   * 可选 + 命令体内判空，两边就能各自编译、独立合并，最后由指挥官补注入。
   *
   * 语义约定：未注入 = 「这条路径还没接上」，命令**降级为状态栏一句人话提示**
   * （`statusBar.set('offline', …)`），绝不抛错、也不静默什么都不做。
   */

  /**
   * 更精确的「解释当前符号」入口。返回 `true` 表示已自行处理（例如交给
   * `core/explain.ts` 的闸门与去重路径），命令不再额外触发 `showHover`；
   * 返回 `false` 表示没处理，命令退回通用的 `editor.action.showHover`。
   *
   * 注意：命令层**不会**自己调 `explain()`——那会绕过 core 的闸门/去重/超时，
   * 产生第二套口径，还会让同一次解释请求两次（花两倍钱）。
   */
  explainSymbol?: () => Promise<boolean>;

  /** 令牌写入后重新探测网关（`extension.ts` 的探测流程）。未注入时只改状态栏文案。 */
  reprobeGateway?: () => void;

  /** 清空进程内缓存，返回清掉的条数（用于「已清空 N 条」的反馈）。 */
  clearCache?: () => number;

  /** 当前日志目录（JSONL 落盘位置），`showLog` 打开输出通道时写一行。 */
  logDir?: string;

  /**
   * 更精确的「重试上一次解释」入口。返回 `true` 表示已自行处理；
   * `false` 表示没处理，命令退回通用的 `editor.action.showHover`。
   */
  retryThis?: () => Promise<boolean>;

  /**
   * 命令触发完悬停后，把状态栏从临时态（`querying`）恢复成真实的网关/就绪状态。
   * 未注入时命令自己兜底成 `ready`。
   *
   * 为什么必须由 `extension.ts` 注入：只有它知道网关探测的结论（`gatewayState`）
   * 与 clamp 提示（`notices`）。命令层自己 `set('ready')` 会在网关离线时撒谎。
   */
  settleStatus?: () => void;

  /**
   * 完整收集环境事实并执行诊断（`hoverAi.diagnose`）。由 `extension.ts` 注入，
   * 因为只有扩展侧能拿到 Remote 判定、工作区根目录、clangd 扩展是否存在、
   * `.codeindex` / `compile_commands.json` 的探测结果，以及网关探测的原始结论
   * （`live.probeOutcome`）。判断与措辞全在 `core/diagnose.ts`（纯函数，可单测），
   * 这里只是把它接上。未注入时命令降级为状态栏一句人话，不抛错。
   */
  diagnose?: () => Promise<void>;

  /*
   * ── M5 面板命令的钩子（全部可选，未注入时走状态栏提示） ────────────────
   *
   * `PanelController` 的实例化在 `extension.ts`（只有它持有扩展级状态），命令层
   * 拿不到它，所以用下面这些「动作钩子」把「用户点了哪条面板命令」交给扩展侧。
   * 每个钩子都接收符号（或由扩展侧自己取当前面板符号），命令层只负责：
   * 取光标锚点 → 构造 `PanelSymbol` → 调钩子。
   *
   * 未注入（或取不到符号）时**降级为状态栏一句人话**，绝不静默、也不抛错。
   */

  /** 打开面板展示当前符号（`openPanel`，只看不抢焦点）。 */
  openPanel?: (symbol: PanelSymbol) => Promise<void> | void;
  /**
   * 在编辑器区（`ViewColumn.Beside`）打开讲解（`openEditorPanel`）。
   *
   * 与 `openPanel` 同一套「从悬停链接 / 光标取符号」的入口，差别只在承载区域：
   * 编辑器面板顶部有 L1/L2/L3 分级条，打开时只请求 L0/L1（不预请求 L2/L3）。
   */
  openEditorPanel?: (symbol: PanelSymbol) => Promise<void> | void;
  /** 深入解释 L2（`explainDeeper`）。 */
  explainDeeper?: (symbol: PanelSymbol) => Promise<void> | void;
  /** 查看调用关系 L3（`showRelations`）。 */
  showRelations?: (symbol: PanelSymbol) => Promise<void> | void;
  /** 就当前符号提问（`askAbout`，展开后聚焦输入框）。 */
  askAbout?: (symbol: PanelSymbol) => Promise<void> | void;
  /** 清空当前符号的对话（`clearChat`）。不需要符号：清的是面板「当前」会话。 */
  clearPanelChat?: () => Promise<void> | void;
  /**
   * 记一步阅读路径（`core/project/trail.ts`）。
   *
   * 由 `extension.ts` 注入——阅读路径是扩展级的、跨面板状态，命令层不持有它。
   * 未注入即「没有阅读路径」：追问 prompt 与引入这一项之前逐字节相同。
   *
   * `from` 说明用户是**怎么**来到这个符号的，决定路径里那一步的说明文字。只有命令层
   * 知道这件事：同一个 `openPanel` 钩子既服务「悬停卡片点进来」也服务「命令面板 +
   * 光标」，两者对读者是不同的入口，而钩子本身分不清。
   */
  recordTrail?: (symbol: PanelSymbol, from: TrailFrom) => void;

  /**
   * 模糊跳转（`gotoFuzzy`）的完整实现。由 `extension.ts` 装配——只有它持有令牌
   * 读取器、配额护栏与 LLM 客户端工厂；命令层只负责「有没有接上」的反馈。
   * 未注入时降级为状态栏一句人话，绝不静默。
   */
  gotoFuzzy?: () => Promise<void>;

  /**
   * 「问项目」的完整实现。与 `gotoFuzzy` 同一装配口径：令牌、配额、LLM 客户端
   * 与项目地图服务都只有 `extension.ts` 拿得到。命令层只负责「有没有接上」。
   */
  askProject?: () => Promise<void>;
}

/** 里程碑标签。M6b 是笔记功能所在的分段（06 §3.3）；M7 是模糊跳转。 */
type Milestone = 'M3' | 'M4' | 'M5' | 'M6b' | 'M7';

/** M3 已实装（本轮到骨架）的命令工厂：拿到依赖，返回真正的处理函数。 */
type CommandFactory = (deps: CommandDeps) => CommandHandler;

interface CommandBase {
  id: string;
  /** 与 `package.json` 的 `contributes.commands[].title` 逐字一致（不含 category）。 */
  title: string;
}

/**
 * 命令规格。用可辨识联合而不是 `handler?` 可选字段：
 * M3 的 5 条**必须有** `factory`（漏写在 `tsc` 阶段就红）；M4/M6b **不许有**。
 *
 * M5 的 `factory` 现在是**必填**：7 条 M5 命令全部实装（6 条面板命令 + `diagnose`）。
 * 之前它是可选的，唯一理由是 `diagnose` 还没有实现；`diagnose` 落地后继续留着可选，
 * 就等于给下一条「忘了写 factory」的 M5 命令留了一个静默退回桩的口子——
 * 那种漏写不会编译报错，只会在用户点下去时弹「将在 M5 提供」。
 * 「7 条 M5 命令确实各有一个 factory」由 `M5_HANDLERS` 的
 * `Record<M5CommandId, …>` 在编译期保证。
 */
type CommandSpec =
  | (CommandBase & { milestone: 'M3'; factory: CommandFactory })
  | (CommandBase & { milestone: 'M5'; factory: CommandFactory })
  | (CommandBase & { milestone: 'M7'; factory: CommandFactory })
  | (CommandBase & { milestone: 'M4' | 'M6b' });

/**
 * 「这条命令将在某个里程碑提供」的统一回答。
 *
 * 用 `showInformationMessage` 而不是 `showWarningMessage`：这不是错误，只是尚未提供；
 * 用信息级提示不会让用户以为当前环境出了问题。
 */
export function notYetAvailable(title: string, milestone: Milestone): CommandHandler {
  return () => {
    void vscode.window.showInformationMessage(`「${title}」将在 ${milestone} 提供`);
  };
}

/**
 * M3 已实装的 5 条命令 id。
 *
 * 写成联合类型而不是 `Record<string, …>`：`noUncheckedIndexedAccess` 下用字符串索引
 * 会得到 `| undefined`，那样「表里到底有没有这条」只能等运行期才知道。这里让
 * `tsc` 在「漏写一条 M3 命令」时直接报错。
 */
type M3CommandId =
  | 'hoverAi.explainSymbol'
  | 'hoverAi.explainSelection'
  | 'hoverAi.explainSelectionHistory'
  | 'hoverAi.selectOpenAiModel'
  | 'hoverAi.configureConnection'
  | 'hoverAi.setToken'
  | 'hoverAi.clearCache'
  | 'hoverAi.showLog'
  | 'hoverAi.retryThis';

/** 光标处的锚点（`explainSymbol` 与 `retryThis` 共用同一次取词，口径必须一致）。 */
interface CursorAnchor {
  relPath: string;
  /** 1-based，与 `core` 的 `SymbolRef.line` 同口径 */
  line: number;
  /** 取不到文本时为 `null` */
  word: string | null;
}

/**
 * 光标锚点的解析结果。
 *
 * 用可辨识联合而不是 `null`：两条命令对「没有编辑器」与「编辑器里没符号」的提示
 * 措辞不同，命令层需要一个能分开这两种原因的结果，而不是再读一次
 * `window.activeTextEditor` 猜原因（两次读取之间理论上可被用户切走）。
 */
type AnchorResult =
  | { kind: 'ok'; anchor: CursorAnchor }
  | { kind: 'no-editor' }
  | { kind: 'no-symbol' };

/**
 * 取光标处的符号锚点。取词用 `adapters.ts` 的 `WORD_PATTERN`，
 * 与 hover provider 同一个正则，保证命令与悬停对「什么是符号」的判定一致。
 */
function cursorAnchor(): AnchorResult {
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined) return { kind: 'no-editor' };

  const document = editor.document;
  const position = editor.selection.active;
  const wordRange = document.getWordRangeAtPosition(position, WORD_PATTERN);
  if (wordRange === undefined || wordRange === null) return { kind: 'no-symbol' };

  const text = document.getText(wordRange);
  return {
    kind: 'ok',
    anchor: {
      relPath: relativePathOf(document.uri),
      line: position.line + 1, // vscode 0-based → core 1-based
      word: text === '' ? null : text,
    },
  };
}

/**
 * 光标锚点的**完整**解析结果：除了 `CursorAnchor` 的纯数据，还带上构造
 * `PanelSymbol` 所需的 `document` / `position` / `anchor`。
 *
 * 为什么新增而不是改 `cursorAnchor()`：`explainSymbol` / `retryThis` 依赖那个函数
 * 的现有返回形状（只读 `relPath`/`line`/`word`），改签名会牵动它们；面板命令需要的
 * 是 vscode 对象本身，两者职责不同，分开更清楚。两者用**同一个** `WORD_PATTERN`，
 * 保证「命令与悬停对什么是符号」的判定一致。
 */
type DetailedAnchorResult =
  | {
      kind: 'ok';
      document: vscode.TextDocument;
      position: vscode.Position;
      anchor: AnchorInDocument;
      symbol: PanelSymbol;
    }
  | { kind: 'no-editor' }
  | { kind: 'no-symbol' };

/* ------------------------------------------------------------------ */
/* 面板符号的 bodyHash / languageId（命令层能拿到 TextDocument 时才算）  */
/* ------------------------------------------------------------------ */

/**
 * 取 `document` 第 `line0`（0-based）行起、到**下一个空行之前**的文本（不含该空行）。
 *
 * 这是 bodyHash 的**近似口径**，不是精确的函数体：
 * - 精确函数体要靠 tree-sitter 定位（`core/cache/key.ts` 的 `locateBody` + C++ 解析），
 *   那条路径的初始化（`adapters.ts` 的 lazy syntax 句柄）属于悬停/解释器的职责，
 *   命令层不该为了一个「变更标注」再付一次解析开销，也不该在 `commands.ts` 里另起
 *   一套文本书写口径。
 * - 近似口径是「符号名所在行 + 其后连续的非空行」。对大多数单函数定义足够：改函数体
 *   里任何一个 token 都会改变这段文本 → hash 变；行号平移（上面多插几行空行）不会变。
 *
 * **边界（必须诚实）**：
 * - 同一函数体里改一个 token → hash 变（符合预期）；
 * - 把函数体**整体挪到别处**（同一段文本原样搬走，例如挪进 `#if 0` 外的另一个位置）
 *   → 这段文本没变，hash **不变**，不会打「代码已变更」；因为身份（`symbolId`）也只看
 *   路径与名字，挪弯的是阅读位置而非代码语义，这个取舍与「行号不进主键」一致；
 * - 同一个空行分隔的多段声明（例如 `{}` 后紧跟空行的短函数）只取到空行之前，
 *   函数体里的改动若跨越空行则可能漏掉——这是「保守、可解释」的代价，宁可偶尔漏标，
 *   也不要把整个文件算进去导致每次编辑都全标「已变更」。
 *
 * 读不到（假文档没有 `lineAt` / 越界 / 抛错）→ `null`，调用方据此把 bodyHash 置
 * `null`，**绝不编造**。
 */
function definitionBodyAtLine(document: vscode.TextDocument, line0: number): string | null {
  try {
    // 测试里的假 `TextDocument` 可能只实现取词；缺失时不猜，直接返回 null。
    if (typeof document.lineAt !== 'function' || typeof document.lineCount !== 'number') return null;
    if (!Number.isInteger(line0) || line0 < 0 || line0 >= document.lineCount) return null;

    const collected: string[] = [];
    for (let line = line0; line < document.lineCount; line += 1) {
      const text = document.lineAt(line).text;
      // 首个非空行之后遇到空行即视为「定义体到此结束」。
      if (line > line0 && text.trim() === '') break;
      collected.push(text);
    }
    return collected.length === 0 ? null : collected.join('\n');
  } catch {
    return null;
  }
}

/**
 * 用命令层的近似定义体算 bodyHash。`signature` 缺省传空串（光标路径拿不到签名；
 * 传空串是**稳定**的，同一段文本每次算出的 hash 相同，因此「没改」时不会误标）。
 *
 * 复用 `core/cache/key.ts` 的 `bodyHash(signature, body)`，不另造哈希口径。
 */
function bodyHashAtLine(
  document: vscode.TextDocument,
  line0: number,
  signature: string | null | undefined = null,
): string | null {
  const body = definitionBodyAtLine(document, line0);
  if (body === null) return null;
  return bodyHash(typeof signature === 'string' ? signature : '', body);
}

/**
 * 面板符号的语言 id：优先取文档的 `document.languageId`（VS Code 权威口径），
 * 拿不到（无文档 / 空串）时按扩展名推（`core/cache/key.ts` 的 `langFromPath`，
 * 与缓存键同一口径）。
 *
 * 为什么按扩展名兜底还要做：悬停链接路径只有 `relPath`，没有 `TextDocument`。
 * 而 L3 置灰（`layerStateForUnsupported`）必须知道是不是 ArkTS/TS——按扩展名判定
 * 足以覆盖 `.ets` / `.ts`，且与 `04 §2.2.1` 的 `lang` 口径一致。
 * 推不出来时返回空串：`layerStateForUnsupported` 对空串一律当作「支持」，不误置灰。
 */
function languageIdOf(document: vscode.TextDocument | null, relPath: string): string {
  const fromDocument = document === null ? '' : String(document.languageId ?? '').trim();
  if (fromDocument !== '') return fromDocument;
  switch (langFromPath(relPath)) {
    case 'ets':
      return 'arkts';
    case 'ts':
      return 'typescript';
    case 'cpp':
      return 'cpp';
    case 'c':
      return 'c';
    default:
      return '';
  }
}

/**
 * 在已打开的文档里按 `relPath` 找一个 `TextDocument`（用于悬停链接路径算 bodyHash）。
 * 找不到 / `workspace.textDocuments` 不可用时返回 `null`。
 */
function cursorAnchorDetailed(): DetailedAnchorResult {
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined) return { kind: 'no-editor' };

  const document = editor.document;
  const position = editor.selection.active;
  // `buildAnchor` = `anchorAt` + `toSymbolRef`，与 hover provider 同一条路径，
  // 因此 `symbolId` 的口径（relPath|qual|name）与悬停一致。
  const built = buildAnchor(document, position);
  if (built === null) return { kind: 'no-symbol' };

  const base = panelSymbolOf(document, position, built.anchor, built.ref);
  // bodyHash / languageId 是「可选增强」：算得出就带，算不出就保持 `null` / 缺省，
  // 不改变 `symbolId`（身份只看路径与名字，03 §4.4）。
  const symbol: PanelSymbol = {
    ...base,
    bodyHash: built.ref.documentRevision ?? bodyHashAtLine(document, position.line),
    languageId: languageIdOf(document, built.ref.relPath),
  };

  return {
    kind: 'ok',
    document,
    position,
    anchor: built.anchor,
    symbol,
  };
}

/**
 * M3 的 5 条命令体（`03` §3.4 的命令总表；`setToken` 另见 §6.1）。
 *
 * 每条命令都遵守两条硬约束：
 * - **不弹通知框**：命令面板入口的反馈走 `deps.statusBar.set(...)`，否则每次点命令
 *   都刷一条 toast（`03` §3.4 / 05 §3.4 的「给反馈但不刷屏」）。
 * - **不自己调 `explain()`**：解释请求的唯一入口是 hover provider（core 的闸门/去重/
 *   超时都在那条路径上）。命令只负责「定位锚点 + 触发一次 hover」，不造第二套口径，
 *   也就不会为同一次解释付两遍钱。
 */
function promptGatewayToken(): Thenable<string | undefined> {
  return vscode.window.showInputBox({
    password: true,
    title: 'Hover AI 网关令牌',
    prompt: '令牌保存在编辑器的加密存储（SecretStorage）里。',
    ignoreFocusOut: true,
    placeHolder: '粘贴令牌后回车',
  });
}

const M3_HANDLERS: Readonly<Record<M3CommandId, (deps: CommandDeps) => CommandHandler>> = {
  'hoverAi.explainSelection': (deps) => () => deps.analyzeCode('selection'),
  'hoverAi.explainSelectionHistory': (deps) => () => deps.analyzeCode('history'),
  'hoverAi.configureConnection': (deps) => {
    let configuring = false;
    return async () => {
      if (configuring) return;
      configuring = true;
      let stage = 'read';
      let failureMessage = '无法读取已保存的 AI 连接，请重试。';
      try {
        const previous = deps.getConfig().runtime;
        const choice = await vscode.window.showQuickPick([
          { label: 'OpenAI 官方（GPT）', description: '只需 OpenAI API Key', provider: 'openai' },
          { label: '内网网关', description: '使用现有的网关、模型和令牌来源', provider: 'gateway' },
          previous.provider === 'openai'
            ? { label: '选择 OpenAI 模型', command: 'hoverAi.selectOpenAiModel' }
            : { label: '更新网关令牌', command: 'hoverAi.setToken' },
          { label: '诊断 AI 连接', command: 'hoverAi.diagnose' },
        ] as const, { title: 'Hover AI · 配置 AI 连接' });
        if (choice === undefined) return;
        if (choice.command !== undefined) {
          await vscode.commands.executeCommand(choice.command);
          return;
        }

        const settings = vscode.workspace.getConfiguration('hoverAi');
        if (choice.provider === 'openai') {
          const savedKey = await deps.secrets.get(OPENAI_SECRET_KEY);
          const input = await vscode.window.showInputBox({
            title: 'OpenAI API Key',
            prompt: '按回车测试连接。启用后，讲解使用的代码片段将发送到 OpenAI。',
            placeHolder: savedKey ? '按回车使用已保存的 Key，也可以粘贴新 Key' : '粘贴 OpenAI API Key',
            password: true,
            ignoreFocusOut: true,
          });
          if (input === undefined) return;
          const key = input.trim() || savedKey;
          if (!key) return;

          try {
            const runtime = openAiRuntime(previous, deps.getConfig().openAiModel);
            await vscode.window.withProgress(
              { location: vscode.ProgressLocation.Notification, title: 'Hover AI · 正在验证 OpenAI 连接' },
              () => verifyOpenAiConnection(runtime, key),
            );
          } catch (error) {
            const message = error instanceof GatewayError
              ? error.toUserMessage()
              : '无法验证 OpenAI 连接，请检查网络后重试。';
            void vscode.window.showErrorMessage(`Hover AI · ${message}`);
            return;
          }
          stage = 'write-key';
          failureMessage = '无法保存 OpenAI API Key，请重试。';
          if (key !== savedKey) await deps.secrets.store(OPENAI_SECRET_KEY, key);
          stage = 'select-provider';
          failureMessage = 'OpenAI API Key 已保存，但未能启用 OpenAI。重新配置时按回车可使用已保存的 Key。';
          await deps.selectConnection('openai');
          void vscode.window.showInformationMessage('Hover AI · OpenAI 已连接，可以悬停讲解。');
          return;
        }

        if (readHoverSettings(settings).settings.authMode === 'secretStorage') {
          const savedToken = await deps.secrets.get(TOKEN_SECRET_KEY);
          const openAiKey = await deps.secrets.get(OPENAI_SECRET_KEY);
          // 旧版只有一个输入框，用户可能把 OpenAI Key 粘贴到了内网令牌槽位。
          if (!savedToken || savedToken === openAiKey) {
            const token = await promptGatewayToken();
            if (token === undefined || isBlankToken(token)) return;
            if (token.trim() === openAiKey) {
              void vscode.window.showErrorMessage('Hover AI · 内网网关需要它自己的令牌。');
              return;
            }
            stage = 'write-key';
            failureMessage = '无法保存内网令牌，请重试。';
            await deps.secrets.store(TOKEN_SECRET_KEY, token.trim());
          }
        }
        stage = 'select-provider';
        failureMessage = '无法切换到内网网关，请重试。';
        await deps.selectConnection('gateway');
        void vscode.window.showInformationMessage('Hover AI · 已选择内网网关。');
      } catch {
        deps.logger.warn('command.configureConnection.failed', { stage });
        void vscode.window.showErrorMessage(`Hover AI · ${failureMessage}`);
      } finally {
        configuring = false;
      }
    };
  },
  'hoverAi.selectOpenAiModel': (deps) => {
    let choosing = false;
    return async () => {
      if (choosing) return;
      choosing = true;
      let action = '读取模型列表';
      try {
        const key = await deps.secrets.get(OPENAI_SECRET_KEY);
        if (!key) {
          void vscode.window.showInformationMessage('Hover AI · 请先运行「配置 AI 连接」保存 OpenAI API Key。');
          return;
        }
        const current = deps.getConfig();
        const runtime = openAiRuntime(current.runtime, current.openAiModel);
        const models = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'Hover AI · 正在获取 OpenAI 模型' },
          () => listModels({ ...runtime, timeoutMs: 10_000 }, key),
        );
        // The model endpoint supplies IDs, not Chat Completions/JSON-mode capability metadata.
        const ids = [...new Set(models)].filter((id) =>
          /^(?:ft:)?gpt-/i.test(id)
          && !/[-.:](?:audio|realtime|transcribe|tts|image|search)(?:[-.:]|$)/i.test(id),
        );
        const isCurrent = (id: string) => id === current.openAiModel;
        ids.sort((a, b) => Number(isCurrent(b)) - Number(isCurrent(a)) || b.localeCompare(a, undefined, { numeric: true }));
        if (ids.length === 0) {
          void vscode.window.showInformationMessage('Hover AI · 这个 Key 的模型列表里没有候选 GPT 文本模型。');
          return;
        }

        const choice = await vscode.window.showQuickPick(ids.map((id) => ({
          label: id, description: isCurrent(id) ? '当前 OpenAI 模型' : undefined,
        })), {
          title: 'Hover AI · 选择 OpenAI 模型',
          placeHolder: '输入型号筛选。选中后会发一条短请求验证。',
          ignoreFocusOut: true,
        });
        if (choice === undefined) return;

        action = '验证所选模型';
        const userSetting = readOpenAiModel(vscode.workspace.getConfiguration('hoverAi'));
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Hover AI · 正在验证 ${choice.label}` },
          () => verifyOpenAiConnection(openAiRuntime(runtime, choice.label), key),
        );
        action = '保存模型选择';
        await deps.selectOpenAiModel({ model: choice.label, userSetting }, key);
        const effective = deps.getConfig();
        if (effective.openAiModel !== choice.label) {
          void vscode.window.showInformationMessage('Hover AI · 用户模型设置刚刚更新，请重新选择。');
          return;
        }
        const message = effective.runtime.provider === 'openai'
          ? `已切换到 ${choice.label}。`
          : `已保存 ${choice.label}，启用 OpenAI 连接时生效。`;
        void vscode.window.showInformationMessage(`Hover AI · ${message}`);
      } catch (error) {
        let message = '请检查网络或用户设置后重试。';
        if (error instanceof GatewayError) {
          message = action === '读取模型列表' && error.status === 403
            ? '当前 Key 没有列出模型的权限。仍可在高级设置中填写模型 ID。'
            : error.toUserMessage();
        }
        void vscode.window.showErrorMessage(`Hover AI · ${action}失败。${message}`);
      } finally {
        choosing = false;
      }
    };
  },
  /**
   * 命令面板 / Ctrl+Alt+H：解释光标处符号。
   *
   * 流程：定位 `(document, position)` → 用 `WORD_PATTERN` 取词 → 记一条路径/行号/单词
   * → 状态栏「查询中」→ 触发一次 `editor.action.showHover`。
   * 注入 `deps.explainSymbol` 时先问它：`true` = 已处理（不再重复触发），`false` = 退回
   * 通用路径。钩子抛错时同样退回通用路径，并对错误记 warn（不让命令整体失败）。
   */
  'hoverAi.explainSymbol': (deps) => async () => {
    const editor = vscode.window.activeTextEditor;
    if (editor?.selection.isEmpty === false && isCpp(editor.document)) {
      await deps.analyzeCode('selection');
      return;
    }
    /**
     * 把状态栏从 `querying` 临时态恢复成真实状态。
     * 注入时交给 `extension.ts`（它知道网关结论与 clamp 提示）；未注入时兜底成 `ready`。
     * **每一个出口都要走它**：否则「查询中」会永久挂在状态栏上（M3 的真实缺陷）。
     */
    const settle = (): void => {
      if (deps.settleStatus !== undefined) deps.settleStatus();
      else deps.statusBar.set('ready');
    };

    const resolved = cursorAnchor();
    if (resolved.kind !== 'ok') {
      // 先 settle 再写这条明确提示：settle 会把状态栏重绘成「上一次的真实状态」，
      // 它代表的是「命令结束后回到什么」，而这里的提示是本次命令的结论，必须后写才不被覆盖。
      settle();
      deps.statusBar.set(
        'offline',
        resolved.kind === 'no-editor'
          ? '当前没有打开的编辑器，无法解释符号'
          : '光标处没有可解释的符号',
      );
      return;
    }

    const { relPath, line, word } = resolved.anchor;
    deps.logger.info('command.explainSymbol', { relPath, line, word });

    // 只做「我已收到指令」的即时反馈；最终状态归 `extension.ts` 的探测流程。
    deps.statusBar.set('querying', describeAnchor(relPath, line, word));

    if (deps.explainSymbol !== undefined) {
      let handled = false;
      try {
        handled = await deps.explainSymbol();
      } catch (err) {
        deps.logger.warn('command.explainSymbol.hook-failed', {
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
      if (handled) {
        settle();
        return;
      }
    }

    try {
      await vscode.commands.executeCommand('editor.action.showHover');
    } finally {
      // `showHover` 在没有编辑器焦点时可能 reject（见 `extension.ts` 的已知限制说明）；
      // 用 finally 保证抛错也不会把状态栏留在「查询中」。
      settle();
    }
  },

  /**
   * 设置网关令牌（`03` §6.1 的引导流程）。
   *
   * 取消（Esc）或只输入空白 → 什么都不做：空串一旦落进 SecretStorage，网关探测会把
   * 它当成「有令牌」发一次必然 401 的请求，状态栏于是显示「鉴权失败」而不是「未配置」。
   * 令牌本体不出现在日志、输出通道或任何错误消息里（`code` 只记事件名与空字段）。
   */
  'hoverAi.setToken': (deps) => async () => {
    const input = await promptGatewayToken();

    // 两段判定缺一不可：第一段让 TS 把类型收窄成 string，第二段挡住纯空白输入。
    if (input === undefined || isBlankToken(input)) return;
    const token = input.trim();

    try {
      await deps.secrets.store(TOKEN_SECRET_KEY, token);
    } catch (err) {
      // 只记错误本身，绝不把 token 或含 token 的字符串带进任何输出。
      deps.logger.error('command.setToken.failed', {
        error: err instanceof Error ? err.message : 'unknown',
      });
      deps.statusBar.set('offline', '令牌保存失败，请重试');
      return;
    }

    // 事件名固定、字段为空：日志里只有「设置过一次」，没有令牌内容。
    deps.logger.info('command.setToken', {});
    deps.statusBar.set('starting', '令牌已保存，正在重新探测网关');
    deps.reprobeGateway?.();
  },

  /**
   * 清空缓存（M3 只清进程内 LRU；持久缓存与命中统计归 M4）。
   *
   * `deps.clearCache` 未注入时**不假装清理成功**：记一条 warn，状态栏说「钩子未就绪」，
   * 输出通道留一行可核对的时间戳，避免用户以为缓存已清而实际上还在。
   */
  'hoverAi.clearCache': (deps) => () => {
    const now = new Date().toISOString();

    if (deps.clearCache === undefined) {
      deps.logger.warn('command.clearCache.no-hook', {});
      deps.statusBar.set('offline', '缓存清理钩子未就绪');
      deps.output.appendLine(`[${now}] 清空缓存未执行：缓存清理钩子未就绪`);
      return;
    }

    let count: number;
    try {
      count = deps.clearCache();
    } catch (err) {
      deps.logger.error('command.clearCache.failed', {
        error: err instanceof Error ? err.message : 'unknown',
      });
      deps.statusBar.set('offline', '缓存清理失败，详见「Hover AI」输出通道');
      deps.output.appendLine(`[${now}] 清空缓存失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    deps.logger.info('command.clearCache', { count });
    deps.statusBar.set('ready', `已清空 ${count} 条进程内缓存`);
    deps.output.appendLine(`[${now}] 已清空 ${count} 条进程内缓存`);
  },

  /**
   * 显示日志：打开 `Hover AI` 输出通道，并先写一行当前日志目录。
   * `deps.logDir` 未注入时写「（日志目录未知）」而不是省略这一行——用户点「显示日志」
   * 就是为了找文件，空白通道等于什么都没告诉他。
   */
  'hoverAi.showLog': (deps) => () => {
    deps.output.show(true);
    const dir = deps.logDir ?? '（日志目录未知）';
    deps.output.appendLine(`[${new Date().toISOString()}] 日志目录：${dir}`);
  },

  /**
   * 重试上一次解释（`03` §3.4 的「双重身份」：悬停超时短块里的链接 + 命令面板入口）。
   *
   * 命令面板触发时 hover 早已消失，所以只能按「当前光标处的锚点」重新触发一次
   * `showHover`，由 provider 重新走一遍 core 的路径。找不到锚点时**不动作**并在状态栏
   * 说明原因（悬停内的链接仍静默，因为卡片本身就是上下文）。
   */
  'hoverAi.retryThis': (deps) => async () => {
    // 与 `explainSymbol` 同一套「出口必须收尾」的约定：任何 return 之前都要把
    // `querying` 恢复掉，否则状态栏会永久转圈。
    const settle = (): void => {
      if (deps.settleStatus !== undefined) deps.settleStatus();
      else deps.statusBar.set('ready');
    };

    // 两种「没有」在这里合并成同一句提示：命令面板入口只需要告诉用户
    // 「现在没得重试」，区分原因对用户没有额外行动价值（03 §3.4）。
    const resolved = cursorAnchor();
    if (resolved.kind !== 'ok') {
      // 顺序与 `explainSymbol` 一致：先 settle 回到「命令结束后该是什么状态」，
      // 再写本次命令的结论，避免收尾把提示覆盖掉。
      settle();
      deps.statusBar.set('offline', '光标不在可重试的符号上');
      return;
    }

    const { relPath, line, word } = resolved.anchor;
    deps.logger.info('command.retryThis', { relPath, line, word });

    deps.statusBar.set('querying', describeAnchor(relPath, line, word));

    if (deps.retryThis !== undefined) {
      let handled = false;
      try {
        handled = await deps.retryThis();
      } catch (err) {
        deps.logger.warn('command.retryThis.hook-failed', {
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
      if (handled) {
        settle();
        return;
      }
    }

    try {
      await vscode.commands.executeCommand('editor.action.showHover');
    } finally {
      settle();
    }
  },
};

/**
 * M5 的命令 id（7 条：6 条面板命令 + `diagnose`）。与 M3 一样写成联合类型：
 * 漏写一条 `tsc` 直接报错。
 */
type M5CommandId =
  | 'hoverAi.openPanel'
  | 'hoverAi.openEditorPanel'
  | 'hoverAi.explainDeeper'
  | 'hoverAi.showRelations'
  | 'hoverAi.askAbout'
  | 'hoverAi.clearChat'
  | 'hoverAi.diagnose';

/**
 * 把悬停链接携带的符号身份还原成 `PanelSymbol`。
 *
 * 走 core 的 `panelSymbolOfRef`（与光标路径的 `panelSymbolOf` 同一条公式），
 * 保证「从卡片点开」与「从光标打开」得到同一个 `symbolId`。`HoverLinkSymbol` 的
 * `name` 一定非空（`parseHoverLinkSymbol` 已校验），所以这里不需要再判空。
 *
 * `kind` / `signature` 一并透传：`symbolId` 只由路径与名字构成，多带这两项不改变身份，
 * 但面板副标题能写成「函数 · 文件:行」，预置问题也能多命中两条规则（§67）。
 *
 * `bodyHash`：链接本身不带哈希，只有**该文件此刻已打开**时才能按链接给出的定义行
 * 现算一个（近似口径见 `definitionBodyAtLine`）。文件没打开就算不出——此时置
 * `null`，面板不会据此误标「代码已变更」，也绝不拿别的文件/别的行去凑。
 * `languageId` 用于 L3 置灰判定：优先取已打开文档的 `languageId`，否则按扩展名推。
 */
function panelSymbolFromLink(link: HoverLinkSymbol): PanelSymbol | null {
  const document = findOpenDocument(link) ?? null;
  if (document !== null && link.documentRevision !== undefined
    && documentRevisionOf(document) !== link.documentRevision) return null;
  const bodyHashValue = link.documentRevision
    ?? (document === null ? null : bodyHashAtLine(document, link.line - 1, link.signature));
  return panelSymbolOfRef({
    ...link,
    word: link.name,
    kind: link.kind,
    signature: link.signature,
    bodyHash: bodyHashValue,
    languageId: languageIdOf(document, link.relPath),
  });
}

/**
 * M5 的 6 条面板命令体。
 *
 * 共同流程：优先取悬停链接携带的符号（`args` 非空且合法）；没有则
 * `cursorAnchorDetailed()` 读当前光标——命令面板触发走的就是这条退路。取到符号后调
 * 对应的可选钩子；钩子未注入或取不到符号时**只写状态栏一句提示**（不弹通知、不假装
 * 成功）。`openPanel` / `explainDeeper` / `showRelations` / `askAbout` 都需要一个具体
 * 符号；`clearChat` 清的是面板「当前」会话，不需要符号。
 *
 * 反馈走 `deps.statusBar.set('offline', …)`：与 M3 命令同一约定（03 §3.4
 * 「命令面板入口必须给反馈」，但不刷 toast）。
 */
function m5Handler(
  deps: CommandDeps,
  hook: keyof Pick<CommandDeps, 'openPanel' | 'openEditorPanel' | 'explainDeeper' | 'showRelations' | 'askAbout'>,
  noSymbolMessage: string,
): CommandHandler {
  /**
   * 「L3 + ArkTS 类语言」的置灰判定（`01` §6.5）。只有 `showRelations`（L3 入口）在
   * 这里拦一下：C/C++ 的 L3 是支持的，判定只对 `layerStateForUnsupported` 返回非空的
   * 情形成立；其余命令与其余语言原样放行，绝不因为「怕出错」把所有语言都置灰。
   *
   * 命中时**不发请求**，只给一句与面板置灰文案一致的提示：让面板去请求一次注定的
   * 「无私钥的调用关系」既浪费网关额度，也会让用户看到一次莫名其妙的失败。
   */
  const rejectUnsupported = (symbol: PanelSymbol): boolean => {
    if (hook !== 'showRelations') return false;
    const unsupported = layerStateForUnsupported('L3', symbol.languageId);
    if (unsupported === null) return false;
    deps.logger.info(`command.${hook}.unsupported`, {
      relPath: symbol.relPath,
      line: symbol.line,
      languageId: symbol.languageId ?? '',
    });
    deps.statusBar.set('offline', unsupported.message);
    return true;
  };

  /**
   * 这一条命令对应「怎么来到这个符号」。只影响阅读路径里那一步的说明文字。
   *
   * - `explainDeeper` / `showRelations` / `askAbout` 都是**从当前符号继续**，不是
   *   跳到新位置，所以不记路径——记了会让路径里出现同一个符号的重复步（`pushTrail`
   *   虽会去重，但「再点一次深入解释」不该被算作一次移动）。
   * - 悬停链接与光标两种来源对 `openPanel` 来说是同一个动作（打开讲解），都记 `panel`。
   */
  const trailFrom: TrailFrom | null = hook === 'openPanel' || hook === 'openEditorPanel' ? 'panel' : null;

  return async (...args: unknown[]) => {
    if (deps[hook] === undefined) {
      deps.logger.warn(`command.${hook}.no-hook`, {});
      deps.statusBar.set('offline', '面板命令尚未接入');
      return;
    }
    // 悬停卡片上的链接把「生成卡片时的符号」装进 `args`。有它就以它为准——
    // 用户点链接时编辑器光标可能早已移开，读光标会打开别的符号（或直接报无符号）。
    // 命令面板触发时 `args` 为空，`parseHoverLinkSymbol` 返回 null，退回读光标。
    const fromLink = parseHoverLinkSymbol(args);
    if (fromLink !== null) {
      const symbol = panelSymbolFromLink(fromLink);
      if (symbol === null) {
        deps.statusBar.set('offline', '代码已变更，请重新悬停并打开讲解。');
        return;
      }
      if (rejectUnsupported(symbol)) return;
      deps.logger.info(`command.${hook}`, {
        relPath: symbol.relPath,
        line: symbol.line,
        name: symbol.name,
        source: 'hover-link',
      });
      if (trailFrom !== null) deps.recordTrail?.(symbol, trailFrom);
      await deps[hook]?.(symbol);
      return;
    }
    const resolved = cursorAnchorDetailed();
    if (resolved.kind !== 'ok') {
      deps.statusBar.set(
        'offline',
        resolved.kind === 'no-editor' ? '当前没有打开的编辑器' : noSymbolMessage,
      );
      return;
    }
    if (rejectUnsupported(resolved.symbol)) return;
    deps.logger.info(`command.${hook}`, {
      relPath: resolved.symbol.relPath,
      line: resolved.symbol.line,
      name: resolved.symbol.name,
      source: 'cursor',
    });
    if (trailFrom !== null) deps.recordTrail?.(resolved.symbol, trailFrom);
    await deps[hook]?.(resolved.symbol);
  };
}

const M5_HANDLERS: Readonly<Record<M5CommandId, (deps: CommandDeps) => CommandHandler>> = {
  'hoverAi.openPanel': (deps) => m5Handler(deps, 'openPanel', '光标处没有可展示的符号'),
  'hoverAi.openEditorPanel': (deps) => m5Handler(deps, 'openEditorPanel', '光标处没有可展示的符号'),
  'hoverAi.explainDeeper': (deps) => m5Handler(deps, 'explainDeeper', '光标处没有可深入解释的符号'),
  'hoverAi.showRelations': (deps) => m5Handler(deps, 'showRelations', '光标处没有可查看关系的符号'),
  'hoverAi.askAbout': (deps) => m5Handler(deps, 'askAbout', '光标处没有可提问的符号'),

  /**
   * 清空当前符号的对话。**不需要光标符号**：`PanelController.clearChat()` 删的是
   * 面板当前展示符号的会话，从命令面板触发时光标可能不在那个符号上，用光标符号
   * 去清反而会清错。所以这里直接调 `clearPanelChat`（扩展侧对当前面板符号操作）。
   */
  'hoverAi.clearChat': (deps) => async () => {
    if (deps.clearPanelChat === undefined) {
      deps.logger.warn('command.clearChat.no-hook', {});
      deps.statusBar.set('offline', '面板命令尚未接入');
      return;
    }
    deps.logger.info('command.clearChat', {});
    await deps.clearPanelChat();
  },

  /**
   * 诊断环境与网关。**不影响面板、不需要符号**：它是「插件为什么不工作」的
   * 自助出口，任何光标位置都能跑。报告由 `core/diagnose.ts` 生成，命令层只负责
   * 把「有没有钩子」这一点反馈到状态栏。
   */
  'hoverAi.diagnose': (deps) => async () => {
    if (deps.diagnose === undefined) {
      deps.logger.warn('command.diagnose.no-hook', {});
      deps.statusBar.set('offline', '诊断尚未接入');
      return;
    }
    deps.logger.info('command.diagnose', {});
    await deps.diagnose();
  },
};

/**
 * M7 的命令 id。目前只有模糊跳转一条；写成联合类型是为了与 M3/M5 同一口径：
 * 漏写一条时由 `Record` 在编译期报错。
 */
type M7CommandId = 'hoverAi.gotoFuzzy' | 'hoverAi.askProject';

/**
 * M7 的命令体。模糊跳转的全部逻辑在 `vscode/fuzzy.ts`，问项目的在
 * `vscode/project-map.ts`；`extension.ts` 负责装配依赖（令牌、配额、LLM 客户端、
 * 项目地图服务）；命令层只做「钩子有没有接上」的反馈。
 */
const M7_HANDLERS: Readonly<Record<M7CommandId, (deps: CommandDeps) => CommandHandler>> = {
  'hoverAi.gotoFuzzy': (deps) => async () => {
    if (deps.gotoFuzzy === undefined) {
      deps.logger.warn('command.gotoFuzzy.no-hook', {});
      deps.statusBar.set('offline', '模糊跳转尚未接入');
      return;
    }
    deps.logger.info('command.gotoFuzzy', {});
    await deps.gotoFuzzy();
  },
  'hoverAi.askProject': (deps) => async () => {
    if (deps.askProject === undefined) {
      deps.logger.warn('command.askProject.no-hook', {});
      deps.statusBar.set('offline', '问项目尚未接入');
      return;
    }
    deps.logger.info('command.askProject', {});
    await deps.askProject();
  },
};

/**
 * 命令清单，包括 03 §3.4 的原有命令和连接配置入口。
 * id 与 title 必须与 `package.json` 的 `contributes.commands` 逐字相同
 * （`test/unit/extension-manifest.test.ts` 锁的是 `package.json` 那一侧）。
 */
const COMMAND_SPECS: readonly CommandSpec[] = [
  { id: 'hoverAi.explainSymbol', title: '解释当前代码', milestone: 'M3', factory: M3_HANDLERS['hoverAi.explainSymbol'] },
  { id: 'hoverAi.explainSelection', title: '解释选中代码', milestone: 'M3', factory: M3_HANDLERS['hoverAi.explainSelection'] },
  { id: 'hoverAi.explainSelectionHistory', title: '解释这次提交的改动', milestone: 'M3', factory: M3_HANDLERS['hoverAi.explainSelectionHistory'] },
  { id: 'hoverAi.openPanel', title: '打开讲解面板', milestone: 'M5', factory: M5_HANDLERS['hoverAi.openPanel'] },
  { id: 'hoverAi.openEditorPanel', title: '在编辑器区打开讲解', milestone: 'M5', factory: M5_HANDLERS['hoverAi.openEditorPanel'] },
  { id: 'hoverAi.setToken', title: '设置网关令牌', milestone: 'M3', factory: M3_HANDLERS['hoverAi.setToken'] },
  { id: 'hoverAi.configureConnection', title: '配置 AI 连接', milestone: 'M3', factory: M3_HANDLERS['hoverAi.configureConnection'] },
  { id: 'hoverAi.selectOpenAiModel', title: '选择 OpenAI 模型', milestone: 'M3', factory: M3_HANDLERS['hoverAi.selectOpenAiModel'] },
  { id: 'hoverAi.clearCache', title: '清空缓存', milestone: 'M3', factory: M3_HANDLERS['hoverAi.clearCache'] },
  { id: 'hoverAi.cacheStats', title: '缓存统计', milestone: 'M4' },
  { id: 'hoverAi.showLog', title: '显示日志', milestone: 'M3', factory: M3_HANDLERS['hoverAi.showLog'] },
  { id: 'hoverAi.diagnose', title: '诊断环境与网关', milestone: 'M5', factory: M5_HANDLERS['hoverAi.diagnose'] },
  { id: 'hoverAi.warmFile', title: '预热当前文件', milestone: 'M4' },
  { id: 'hoverAi.warmFolder', title: '预热目录…', milestone: 'M4' },
  { id: 'hoverAi.rebuildIndex', title: '重建符号索引', milestone: 'M4' },
  { id: 'hoverAi.explainDeeper', title: '深入解释', milestone: 'M5', factory: M5_HANDLERS['hoverAi.explainDeeper'] },
  { id: 'hoverAi.showRelations', title: '查看调用关系', milestone: 'M5', factory: M5_HANDLERS['hoverAi.showRelations'] },
  { id: 'hoverAi.askAbout', title: '问一个问题', milestone: 'M5', factory: M5_HANDLERS['hoverAi.askAbout'] },
  { id: 'hoverAi.clearChat', title: '清空本次对话', milestone: 'M5', factory: M5_HANDLERS['hoverAi.clearChat'] },
  { id: 'hoverAi.retryThis', title: '重试上一次解释', milestone: 'M3', factory: M3_HANDLERS['hoverAi.retryThis'] },
  { id: 'hoverAi.editNote', title: '编辑笔记', milestone: 'M6b' },
  { id: 'hoverAi.searchNotes', title: '搜索笔记', milestone: 'M6b' },
  { id: 'hoverAi.exportNotes', title: '导出笔记', milestone: 'M6b' },
  { id: 'hoverAi.gotoFuzzy', title: '跳到相关定义…', milestone: 'M7', factory: M7_HANDLERS['hoverAi.gotoFuzzy'] },
  { id: 'hoverAi.askProject', title: '问项目：从哪开始读', milestone: 'M7', factory: M7_HANDLERS['hoverAi.askProject'] },
];

/**
 * 注册全部命令，返回可被 `context.subscriptions.push(...)` 消费的 Disposable 数组。
 *
 * 漏写一条 M3 命令会在 `M3_HANDLERS` 的 `Record<M3CommandId, …>` 上直接报类型错误，
 * 不会退化成运行期的「未实现提示」——注册流程本身没有分支需要断言。
 */
export function registerCommands(deps: CommandDeps): vscode.Disposable[] {
  const disposables: vscode.Disposable[] = [];

  for (const spec of COMMAND_SPECS) {
    // M3/M5 必有 factory；M4/M6b 一定没有——这个分叉由 `CommandSpec` 联合类型在
    // 编译期保证，所以这里不需要再判 `factory !== undefined`。
    const handler =
      spec.milestone === 'M3' || spec.milestone === 'M5' || spec.milestone === 'M7'
        ? spec.factory(deps)
        : notYetAvailable(spec.title, spec.milestone);
    disposables.push(vscode.commands.registerCommand(spec.id, handler));
  }

  deps.logger.info('commands.registered', { count: disposables.length });
  return disposables;
}
