/**
 * 追问面板的**纯逻辑**：状态机、消息解析、视图模型投影。
 *
 * 为什么单独一个文件：`03-extension-arch.md` §4.2（第 1448–1490 行）要求面板的
 * 状态传递「先有数据、后有渲染」，而 `03` §1.4 的同一思路要求可测逻辑不能埋在
 * `WebviewViewProvider` 里。本文件不 import vscode（`src/core/**` 的硬约束，
 * 架构守卫 `test/unit/architecture.test.ts` 逐文件扫描），因此「切符号不丢历史、
 * 层状态不许闪空、非法消息不抛错」全部能在纯 Node 下单测。
 *
 * 计时的边界（重要）：本模块**不做计时**。`PanelState.busyElapsedMs` 由调用方
 * （`src/vscode/panel.ts` 的控制器）按 `Date.now()` 差值填进来；本模块只负责
 * 把它翻译成 `elapsedLabel`。这样单测不需要 fake timer。
 *
 * 消息协议与 `src/vscode/panel.ts` 共用这里的类型；webview 侧（`media/panel.js`）
 * 只认 `type` 字符串与字段名，不 import 本文件。
 */

// 副标题的中文名词表**只复用** `presets.ts` 那一份（见 `panelSubtitleOf` 的说明）。
import { KIND_NOUNS } from './prompt/presets.ts';
import { normalizeQuery } from './fuzzy.ts';
import { normalizeProposalQuery } from './proposal-query.ts';
import type { CodeAnalysisKind, CodeAnalysisResult } from './code-analysis.ts';
import type { ReadingGraph } from './project/types.ts';
import type { SelectionNote, SelectionNoteAnchor } from './selection-notes.ts';

/* ------------------------------------------------------------------ */
/* 一、数据结构（03 §4.2 / §4.3 / §4.4）                                */
/* ------------------------------------------------------------------ */

/** 面板里当前展示的符号身份。 */
export interface PanelSymbol {
  /** 符号唯一标识（与 hover 的 anchorKey 同源，但不等于它：anchorKey 含 documentVersion） */
  symbolId: string;
  name: string;
  /** 例如「函数 · rs_main_thread.cpp:268」 */
  subtitle: string;
  relPath: string;
  line: number;
  documentUri?: string;
  documentRevision?: string;
  documentVersion?: number;
  character?: number;
  /** `bodyHash`：代码变更标注的判定输入，**不进会话主键**（03 §4.4） */
  bodyHash: string | null;
  /**
   * 符号种类（`function` / `method` / `class` / `macro` …，取值域见 `core/types.ts` 的
   * `SymbolKind`）。**可选**：悬停链接带了就透传（`panelSymbolOfRef` 的 `ref.kind`），
   * 命令面板触发读光标时仍为 `undefined`（那条路径上没解析过符号）。提供它是为了让
   * 预置问题的兜底措辞（「这个函数」还是「这个宏」）与副标题在拿到种类后自动变准。
   */
  kind?: string;
  /**
   * 定义点的签名文本（`SymbolContext.signature` 原文）。**可选**：只有「从悬停链接
   * 打开」的路径带得到，`presetInputOf` 用它解析参数名与返回类型（`core/signature.ts`）。
   */
  signature?: string;
  /**
   * 符号所在文档的语言 id（VS Code 的 `document.languageId`，如 `'cpp'` / `'arkts'`）。
   * **可选**：命令层从光标或已打开文档拿得到就带上，拿不到（老链接、文档未打开）就不写。
   *
   * 用于 `layerStateForUnsupported` 判定「L3 + ArkTS 类语言」是否置灰（`01` §6.5）。
   */
  languageId?: string;
}

/**
 * 由符号身份构造一个 `PanelSymbol`（纯函数）。
 *
 * 新链接按文档 URI、光标位置和名字区分同名符号。缺少 URI 的旧链接保留原来的会话身份。
 * 悬停链接和命令面板用同一条公式。
 *
 * 放在 core 而不是 adapters：它对 vscode 零依赖，且命令层从 `command:` 参数还原符号
 * 时也要用它，core 侧可离线单测。
 *
 * `bodyHash`：调用方算得出就传，算不出就省略/传 `null`——**绝不编造一个哈希**。它
 * 只用于「代码已变更」标注，按 03 §4.4 明确**不进**上面的 `symbolId` 公式；否则改
 * 一个 token 就会开一个新会话。`languageId` 同理只服务 L3 置灰判定，不进身份。
 */
export function panelSymbolOfRef(ref: {
  relPath: string;
  line: number;
  word: string | null;
  documentUri?: string;
  documentRevision?: string;
  documentVersion?: number;
  character?: number;
  /** 符号种类（悬停侧本来就知道）；缺省 / `unknown` / 不在词表里 → 副标题退回「符号」。 */
  kind?: string;
  /** 签名原文；缺省不强求，面板预置问题会因此少解析两个字段。 */
  signature?: string | null;
  /**
   * 符号定义体的哈希（32 字符 hex，`core/cache/key.ts` 的 `bodyHash` 口径）。
   * 缺省 / `null` / 空串 → `PanelSymbol.bodyHash` 为 `null`（表示「没有可靠哈希」，
   * 面板不会据此误标「代码已变更」）。
   */
  bodyHash?: string | null;
  /** 文档语言 id，用于 L3 是否置灰；缺省则不写（见 `layerStateForUnsupported`）。 */
  languageId?: string | null;
}): PanelSymbol {
  const name = ref.word ?? '';
  const symbol: PanelSymbol = {
    symbolId: ref.documentUri === undefined
      ? `${ref.relPath}||${name}`
      : JSON.stringify([ref.documentUri, ref.line, ref.character ?? 0, name]),
    name,
    subtitle: panelSubtitleOf(ref.relPath, ref.line, ref.kind),
    relPath: ref.relPath,
    line: ref.line,
    bodyHash:
      typeof ref.bodyHash === 'string' && ref.bodyHash.trim() !== '' ? ref.bodyHash.trim() : null,
  };
  if (ref.documentUri !== undefined) symbol.documentUri = ref.documentUri;
  if (ref.documentRevision !== undefined) symbol.documentRevision = ref.documentRevision;
  if (ref.documentVersion !== undefined) symbol.documentVersion = ref.documentVersion;
  if (ref.character !== undefined) symbol.character = ref.character;
  if (typeof ref.kind === 'string' && ref.kind.trim() !== '') symbol.kind = ref.kind.trim();
  if (typeof ref.signature === 'string' && ref.signature.trim() !== '') {
    symbol.signature = ref.signature;
  }
  if (typeof ref.languageId === 'string' && ref.languageId.trim() !== '') {
    symbol.languageId = ref.languageId.trim();
  }
  return symbol;
}

/**
 * 面板副标题：有种类时写「函数 · rs_main_thread.cpp:268」，否则写「符号 · …」。
 *
 * 与悬停侧 `hover-state.ts` 的 `symbolSubtitle` 是**同一形状**（`03` §2.5 的承诺），
 * 只是面板拿不到 `kindLabel`、只有原始 `kind`，所以这里查 `KIND_NOUNS` 转中文。
 * 复用 `presets.ts` 那**一张**词表（已 export），不在这里另造一份——否则副标题说
 * 「函数」而预置问题说「宏」的事故迟早发生。
 *
 * 缺省 / `unknown` / 不在词表里 → 退回中性的「符号」，不猜。
 */
function panelSubtitleOf(relPath: string, line: number, kind: string | undefined): string {
  const noun = kind === undefined ? undefined : KIND_NOUNS[kind.trim()];
  return noun === undefined ? `符号 · ${relPath}:${line}` : `${noun} · ${relPath}:${line}`;
}

/**
 * 面板承载的四层内容。L0/L1 来自缓存，L2/L3 是惰性请求（01 §1.2 的五层定义里 L4 是对话）。
 *
 * 层号（L0–L3）只是**内部协议 key**，用户看不到；对用户这四层依次是
 * 「一句话概括 → 详细解释 → 深入解释 → 相关调用」（见 {@link SECTION_TITLE}）。
 */
export type PanelLayer = 'L0' | 'L1' | 'L2' | 'L3';

/**
 * 面板所在的区域。
 *
 * - `'sidebar'`：侧栏 `WebviewView`（默认；行为与引入编辑器面板之前完全一致）；
 * - `'editor'`：编辑器区的 `WebviewPanel`（`ViewColumn.Beside`），顶部多一条
 *   「详细解释 / 深入解释 / 相关调用」分级切换条，且不显示「其他符号的对话」归档区。
 *
 * **为什么是状态字段而不是两份 webview 脚本**：两种面板的讲解正文、追问区与
 * 层状态完全同构，差异只有「顶部分级条」与「归档区」两处。把模式写进
 * `PanelState`，`media/panel.js` 只按一个字段分支，就不会出现两份逐渐漂移的
 * 渲染代码（复制 webview 代码是本任务明确要避免的）。
 */
export type PanelMode = 'sidebar' | 'editor';

/**
 * 编辑器面板顶部的分级：**只允许 L1/L2/L3**（协议 key；用户看到的是
 * 「详细解释 / 深入解释 / 相关调用」）。
 *
 * 为什么不含 L0：L0 是「一句话概括」，任何分级下都该显示（它是讲解的入口），因此不
 * 参与切换。点哪个分级就**只请求该层**，不预请求其余层——预请求会把「点哪个看哪个」
 * 变成「点一个、付三次钱」。
 */
export type PanelLevel = 'L1' | 'L2' | 'L3';

/** 一层内容的状态：骨架 / 有内容 / 失败 / 不支持（ArkTS 的 L3 置灰，01 §6.5 第 3 条）。 */
export type LayerState =
  | { kind: 'skeleton' }
  | { kind: 'content'; text: string; truncated: boolean }
  | { kind: 'failed'; message: string }
  | { kind: 'unsupported'; message: string };

/**
 * 「L3 + ArkTS 类语言」的置灰文案。**会原样显示给用户**（状态栏 tooltip、面板复制文本），
 * 所以不带设计文档编号——`（01 §6.5）` 对用户是噪声。设计出处见 `01` §6.5 与本文件注释。
 *
 * 与 `core/parse/arkts.ts` 的私有常量 `NOTE_CALLERS_DISABLED` **措辞相同、但那里多一个
 * 编号后缀**：那条只进 prompt 的「数据完整性」段（给模型看，便于追溯规则来源），
 * 不会显示给用户。两处措辞必须同步改（用户侧差异只能是编号后缀，见
 * `test/unit/panel-symbol-facts.test.ts` 与 `test/unit/parse/arkts.test.ts`）。
 *
 * 为什么把文案复制到 core：`panel-model.ts` 不能 import `parse/arkts.ts`——后者
 * 依赖 `web-tree-sitter` 的**类型**与 tree-sitter 抽取链路，面板模型不该被拖进那条
 * 初始化路径。复制一小段中文比引入一条无关依赖更便宜。
 */
export const L3_UNSUPPORTED_MESSAGE = '当前语言暂不支持调用关系';

/**
 * 语言 id 是否属于「L3 调用关系不支持」的语言（`01` §6.5：「悬停在 ArkTS/TS 上 …
 * L3 直接置灰并提示『当前语言暂不支持调用关系』」）。
 *
 * 取值口径（**只认这两组，其余一律支持**）：
 * - VS Code 的 `document.languageId`：`'arkts'` / `'typescript'` / `'typescriptreact'`；
 * - 以及扩展名派生的 lang 名 `'ets'` / `'ts'`（命令层偶尔拿不到 document 的
 *   `languageId`，只能按扩展名推，见 `commands.ts` 的 `languageIdForPanel`）。
 *
 * **绝不收 `'cpp'` / `'c'`**：C/C++ 的 L3 是支持的，把它们算进「不支持」会让 L3
 * 全站置灰（正是本函数最危险的写错方式）。判定不出（空串 / `undefined` / 其它）时
 * 也返回 `false`——宁可让不支持的语言去请求一次并失败，也不要把支持的语言误置灰。
 */
export function languageLacksCallGraph(languageId: string | null | undefined): boolean {
  if (typeof languageId !== 'string') return false;
  const id = languageId.trim().toLowerCase();
  return id === 'arkts' || id === 'typescript' || id === 'typescriptreact' || id === 'ets' || id === 'ts';
}

/**
 * 把「某一层 + 语言」映射成 `LayerState`：只有 **L3 + ArkTS 类语言** 返回
 * `{ kind: 'unsupported', … }`，其余一律返回 `null`（表示「按正常路径请求」）。
 *
 * 为什么是**纯函数**且放在面板模型里：`01` §6.5 的置灰是「支持面」事实，不是某一
 * 次请求的失败，应该在任何网络/解析发生之前就定下来；把它做成纯函数，命令层按
 * `document.languageId` 调用、core 侧离线单测，两边不会各写一份判定。
 *
 * 返回 `null` 而不是 `unsupported` 的默认值：调用方拿到 `null` 才知道「该走正常
 * 请求」，若这里默认返回一个对象，所有语言都会被要求写置灰分支，C/C++ 的 L3 会被
 * 顺手改坏。**拿不到 languageId（`null` / 空串）时返回 `null`**，保持现状，不猜。
 */
export function layerStateForUnsupported(
  layer: PanelLayer,
  languageId: string | null | undefined,
): Extract<LayerState, { kind: 'unsupported' }> | null {
  if (layer !== 'L3') return null;
  if (!languageLacksCallGraph(languageId)) return null;
  return { kind: 'unsupported', message: L3_UNSUPPORTED_MESSAGE };
}

export interface FollowupSourceLink {
  readonly id: string;
  readonly label: string;
}

export interface ChatTurn {
  question: string;
  answer: string;
  sourceLinks?: readonly FollowupSourceLink[];
  at: number;
  /** 这条回答是基于哪个 bodyHash 生成的（代码变更后标注「代码已变更」） */
  bodyHash: string | null;
}

export interface CallSite {
  id: string;
  label: string;
  column: number;
  preview?: string;
  explanation?: string;
}

export interface CallGroup {
  name: string;
  sites: CallSite[];
  definitionId?: string;
}

export type CallSectionState =
  | { kind: 'loading' }
  | { kind: 'message'; message: string }
  | { kind: 'ready'; groups: CallGroup[]; explanationStatus?: 'loading' | 'ready' | 'failed'; explanationMessage?: string };

/**
 * 小图在面板上的三种形态。
 *
 * `graph` 里的节点 id 与 `CallSite.id` 无关（那是调用点，这是符号位置），所以点节点
 * 与调用列表一样用宿主签发的调用位置 ID；显示路径不用于重建 URI。
 */
export type CallGraphState =
  | { kind: 'loading' }
  | { kind: 'message'; message: string }
  | { kind: 'ready'; graph: ReadingGraph };

export type PanelCodeAnalysis = { id: number; kind: CodeAnalysisKind; subtitle: string; sourceLine?: number; canShowCalls?: boolean } & (
  | { status: 'loading' }
  | ({ status: 'ready'; chat?: {
    turns: ChatTurn[]; busy: boolean; pendingQuestion?: string; error?: string;
  } } & CodeAnalysisResult)
  | { status: 'failed'; message: string; canRetry?: boolean }
);

export interface PanelState {
  /** Keep the current selection until the user explicitly resumes following the editor. */
  pinned: boolean;
  /** Notes are local and tied to the selected source, independently of AI availability. */
  notes?: {
    anchor: SelectionNoteAnchor;
    items: SelectionNote[];
    status: 'loading' | 'ready' | 'saving' | 'error';
    error?: string;
  };
  symbol: PanelSymbol | null;
  needsRefresh?: boolean;
  codeAnalysis?: PanelCodeAnalysis;
  incomingCalls?: CallSectionState;
  outgoingCalls?: CallSectionState;
  relatedRanking?: {
    status: 'running' | 'ready' | 'fallback';
    links?: readonly { id: string; label: string; reason: string }[];
    note?: string;
  };
  /**
   * 调用关系的小图（`core/project/graph.ts`）。只在**有证据的边**存在时出现——
   * `null` / 缺省即「这张图不值得画」，webview 不显示图区。
   *
   * 与 `incomingCalls`/`outgoingCalls` 同源（同一份调用关系），但用途不同：那两个是
   * 清单（每一处调用都列出来），这张图是**一条路径的骨架**（只看「谁调谁」）。
   */
  callGraph?: CallGraphState;
  layers: Record<PanelLayer, LayerState>;
  /** 追问历史（按时间正序） */
  turns: ChatTurn[];
  /** 归档的旧符号会话（切换符号时保留，03 §4.4） */
  archived: { symbol: PanelSymbol; turns: ChatTurn[] }[];
  /** 预置问题（≤3 条，来自 core/prompt/presets.ts 的 generatePresets） */
  presets: string[];
  /** 面板当前是否在请求中（控制输入框禁用与「停止」按钮） */
  busy: boolean;
  /** 本次请求已用时长（ms），用于 8s 上限的进度提示 */
  busyElapsedMs: number;
  /**
   * 面板所在区域：侧栏（默认）或编辑器区。
   *
   * 侧栏的 `initialState()` 永远是 `'sidebar'`，于是 `media/panel.js` 的编辑器分支
   * （顶部分级条、隐藏归档区）对侧栏是死代码——侧栏行为逐像素不变。编辑器面板
   * 在发起状态时显式覆盖成 `'editor'`（见 `src/vscode/editor-panel.ts`）。
   */
  mode: PanelMode;
  /**
   * 编辑器面板当前展示到哪一级（协议 key `L1` / `L2` / `L3`，用户看到的是
   * 「详细解释 / 深入解释 / 相关调用」）。侧栏恒为 `'L1'`（不读它）。
   *
   * 它只是**展示选择**，不是请求状态：`set-level` 消息改这个字段，控制器据此只
   * 请求对应层。已请求过的层不会被「降级」成骨架，切回去时直接复用已到的内容
   * （`LayerState.content` 是幂等的，`setLayer` 拒绝 content→skeleton）。
   */
  activeLevel: PanelLevel;
}

/* ------------------------------------------------------------------ */
/* 二、常量                                                             */
/* ------------------------------------------------------------------ */

/** 四个层号，供校验与遍历。顺序与面板从上到下的展示顺序一致（03 §4.3）。 */
const PANEL_LAYERS: readonly PanelLayer[] = ['L0', 'L1', 'L2', 'L3'];

/**
 * 追问上下文只带最近 2 轮。
 *
 * 出处：`03-extension-arch.md` §4.4 第 1556–1558 行「为什么只带最近 2 轮」。
 * 这个数是**设计结论**，不是配置项——所以这里写成模块内常量，不暴露设置。
 */
const PROMPT_TURN_LIMIT = 2;

/**
 * 面板专用超时提示阈值：8 秒。
 *
 * 出处：`05-engineering.md` §M5 第 261 行的 **U14**：「追问 5 轮，每轮 < 8s」，
 * 并明确「8s 是面板专用上限……不是 hover 的 `hardTimeoutMs=2500`，两个不要混」。
 * 本模块只做**提示文案**的判定；真正的请求超时在 `src/vscode/panel.ts` 里用
 * 同一语义的 `panelTimeoutMs` 落实。
 */
const ELAPSED_HINT_MS = 8000;

/**
 * 「慢速提示」阈值：3000ms。**与 `ELAPSED_HINT_MS` 是两回事，不要合并。**
 *
 * 为什么不能沿用 8000：`ELAPSED_HINT_MS` 恰好等于 `src/vscode/panel.ts` 的
 * `DEFAULT_PANEL_TIMEOUT_MS`（8000），而超时到点会立刻 abort 并走 `endRequest`
 * 把 `busyElapsedMs` 归零；计时器 500ms 一跳，能推给 webview 的最大值约 7500
 * （实测序列 500…7500 后直接 `busy=false, busyElapsedMs=0`）。也就是说
 * `busyElapsedMs > 8000` **永远不可达**，`ELAPSED_HINT_TEXT` 曾是死文案。
 *
 * 3000 必须**小于**面板超时（8000），否则这条提示重新变成死代码。用户在 3–8 秒
 * 这段真实存在的时间里能看到「还在生成…」，并知道自己可以按「停止」。
 *
 * 为什么不直接把 `ELAPSED_HINT_MS` 改成 3000：`ELAPSED_HINT_MS` 的 8000 边界被
 * `test/unit/panel-model.test.ts` 的 `elapsedLabel` 断言与
 * `test/unit/panel-constants-drift.test.ts` 同时锁定（本轮任务不允许改既有测试）。
 * 所以这里新增一条独立通道：`slowHint` 负责用户实际能看见的进度提示，
 * `elapsedLabel` 保留原语义（> 8000 的最终警告），两者在 webview 里分级叠加。
 */
export const SLOW_HINT_MS = 3000;

/** 慢速提示文案（与 `media/panel.js` 的同名常量逐字一致，有漂移守卫）。 */
export const SLOW_HINT_TEXT = '还在生成…（可点「停止」）';

/** L3「相关调用」默认折叠（03 §4.3 的示意图：「关联与数据流 [调用关系] ← L3，默认折叠」）。 */
const DEFAULT_COLLAPSED: Readonly<Record<PanelLayer, boolean>> = {
  L0: false,
  L1: false,
  L2: false,
  L3: true,
};

/**
 * 四个分区标题（用户可见文案）。
 *
 * 分区标题来自固定 schema，不等模型（03 §4.3 要点 2；01 §5.1）。内部 key 仍是
 * L0–L3，用户看不到层号；四层对用户是「一句话概括 → 详细解释 → 深入解释 → 相关调用」。
 *
 * **导出**给 `src/vscode/panel.ts` 复用（`layerTitle` 与复制到剪贴板的标题），
 * 避免两处各抄一份后漂移；`media/panel.js` 是手写 webview 脚本不能 import，
 * 仍抄一份，由 `test/unit/panel-constants-drift.test.ts` 守卫逐字一致。
 */
export const SECTION_TITLE: Readonly<Record<PanelLayer, string>> = {
  L0: '一句话概括',
  L1: '详细解释',
  L2: '深入解释',
  L3: '相关调用',
};

/** 头部工具处理当前代码，清空对话放在追问区。 */
const PANEL_TOOLS: readonly { id: string; label: string }[] = [
  { id: 'locate', label: '定位' },
  { id: 'copy', label: '复制' },
];

/** 未选择符号时的头部标题。不用空串，否则 sticky 头部看起来像渲染失败。 */
const EMPTY_TITLE = '讲解';

/* ------------------------------------------------------------------ */
/* 三、状态变换（03 §4.4）                                              */
/* ------------------------------------------------------------------ */

/** 四层全部是骨架的初始层状态。每次新建对象，避免调用方修改共享引用。 */
function skeletonLayers(): Record<PanelLayer, LayerState> {
  return {
    L0: { kind: 'skeleton' },
    L1: { kind: 'skeleton' },
    L2: { kind: 'skeleton' },
    L3: { kind: 'skeleton' },
  };
}

export function initialState(): PanelState {
  return {
    pinned: false,
    symbol: null,
    layers: skeletonLayers(),
    turns: [],
    archived: [],
    presets: [],
    busy: false,
    busyElapsedMs: 0,
    // 默认侧栏：侧栏 `initialState()` 的调用方一个字段都不用改，行为逐字不变。
    mode: 'sidebar',
    // 默认 L1：编辑器面板首屏显示「一句话概括 + 详细解释」；切到更深的分级才发对应请求。
    activeLevel: 'L1',
  };
}

/**
 * 切换到新符号：旧会话进 archived（不删除），新符号清空 turns。
 *
 * 出处：`03-extension-arch.md` §4.4 第 1592–1593 行：「切换符号时，旧对话**不删除**，
 * 置 `archived=1`；面板里显示为『关于 XXX 的对话（5 轮）』可展开。」
 *
 * 两条实现细节（都写进注释，避免后来者「优化」掉）：
 * 1. **只有真有对话才归档**。`turns` 为空说明这个符号还没聊过，归档一条空会话
 *    只会在「可展开」列表里制造噪音；`03` 说的是「旧对话」，空数组不是对话。
 * 2. **切回已归档的符号会恢复会话**。`03` 说旧会话「可展开」，而展开后用户切回
 *    该符号时若又给一份空 turns，用户会以为历史丢了。按 `symbolId` 取回并把它
 *    从 `archived` 移除，既保住资产又不会重复出现。
 * 3. 切到**同一个** `symbolId` 不算切换：只更新符号元数据（比如行号变了），
 *    turns 原样保留。
 */
export function switchSymbol(state: PanelState, next: PanelSymbol): PanelState {
  if (state.symbol !== null && state.symbol.symbolId === next.symbolId) {
    return { ...state, symbol: next };
  }

  // 先找有没有这个符号的归档会话（第 2 条细节）。
  const archivedIndex = state.archived.findIndex((entry) => entry.symbol.symbolId === next.symbolId);
  const restored = archivedIndex === -1 ? undefined : state.archived[archivedIndex];

  let archived = state.archived;
  if (archivedIndex !== -1) {
    // 移出归档后切回当前；`.filter` 产生新数组，保持不可变。
    archived = state.archived.filter((_, index) => index !== archivedIndex);
  }
  if (state.symbol !== null && state.turns.length > 0) {
    // 第 1 条细节：旧对话原件进归档，turns 引用不复制内容（纯数据，无可变风险）。
    archived = [...archived, { symbol: state.symbol, turns: state.turns }];
  }

  return {
    symbol: next,
    pinned: state.pinned,
    // 新符号的层内容一律重来：旧符号的 L2 文本挂到新符号上是错误内容。
    layers: skeletonLayers(),
    turns: restored !== undefined && restored.symbol.symbolId === next.symbolId ? restored.turns : [],
    archived,
    presets: [],
    busy: false,
    busyElapsedMs: 0,
    // `mode` / `activeLevel` 必须显式保留：这里返回的是**新对象字面量**，漏写就丢字段。
    // `switchSymbol` 的语义是「换符号」，不是「换面板区域」或「重置分级」：这个纯函数
    // 自身不判断「该不该拨回 L1」。是否拨回由调用方决定——编辑器面板在**符号身份
    // 变了**时显式 `setActiveLevel(…, 'L1')`（旧符号选中的 L2/L3 已是骨架），
    // 同一符号重开则保留用户的选择。
    mode: state.mode,
    activeLevel: state.activeLevel,
  };
}

/**
 * 设置某层内容。已有 content 时不允许退回 skeleton（避免刷新时闪空）。
 *
 * 出处：`03-extension-arch.md` §4.3 要点 3（骨架是「有形状的骨架」，刷新不该把
 * 已显示的内容清掉）。允许的转换：
 * - 任意 → `skeleton`：**仅当**当前不是 `content`；
 * - `skeleton` / `failed` / `unsupported` → `content`；
 * - `content` → `content`：更新（比如重试后内容变了）；
 * - `content` → `failed` / `unsupported`：允许，但由调用方决定是否值得覆盖
 *   （`panel.ts` 对已有内容的重试失败选择保留旧内容，见该文件注释）。
 *
 * 不可变：返回新对象，不修改入参。
 */
export function setLayer(state: PanelState, layer: PanelLayer, next: LayerState): PanelState {
  const current = state.layers[layer];
  if (current.kind === 'content' && next.kind === 'skeleton') {
    // 拒绝 content→skeleton：这是「刷新时闪空」的唯一入口。
    return state;
  }
  if (current.kind === next.kind) {
    // 同种状态再赋一次（含 skeleton→skeleton）：值可能不同（content 文本更新、
    // failed 消息变化），仍要走下面的新对象路径；只有完全相同时才复用引用。
    if (sameLayerState(current, next)) return state;
  }
  return { ...state, layers: { ...state.layers, [layer]: next } };
}

/** 两个层状态是否逐字段相等（用于避免无意义的新对象，减少 webview 重渲染）。 */
function sameLayerState(a: LayerState, b: LayerState): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'skeleton':
      return true;
    case 'content':
      return b.kind === 'content' && a.text === b.text && a.truncated === b.truncated;
    case 'failed':
    case 'unsupported':
      return b.kind === a.kind && a.message === b.message;
  }
}

/**
 * 追加一轮问答（历史不限长，但**发给模型时只带最近 2 轮**）。
 *
 * 为什么不在这里裁剪：历史是**用户资产**（`03` §4.4 第 1587 行「对话是用户资产，
 * 不是缓存」；第 1597 行「只有 `hoverAi.clearChat` 命令才真删」）。裁剪只发生在
 * 组装 prompt 的那一步（`recentTurnsForPrompt`），这样面板上能显示全部历史，
 * 而模型只吃最近 2 轮。若在此处裁掉，用户往上翻就真的没了，且无法恢复。
 *
 * 去重：同一 `question` + 同一 `at`（毫秒时间戳）视为重复点击（03 §4.4 的
 * `question_hash` 同一思路：连点两次「重试」不产生两条一样的问题）。只比较
 * 最后一条——连续点击一定落在队尾。
 */
export function appendTurn(state: PanelState, turn: ChatTurn): PanelState {
  const last = state.turns.at(-1);
  if (last !== undefined && last.question === turn.question && last.at === turn.at) {
    return state;
  }
  return { ...state, turns: [...state.turns, turn] };
}

/**
 * 取要发给模型的最近 N 轮（N 默认 2，出处见 `PROMPT_TURN_LIMIT`）。
 *
 * 顺序保持不变（按时间正序），因为 prompt 里 user/assistant 成对出现
 * （`03` §4.4 第 1545 行「最近 2 轮问答（user/assistant 成对）」）。
 * `limit <= 0` 返回空数组；`limit` 超过历史长度时返回全部。
 */
export function recentTurnsForPrompt(turns: readonly ChatTurn[], limit?: number): ChatTurn[] {
  const n = limit ?? PROMPT_TURN_LIMIT;
  if (!Number.isFinite(n) || n <= 0) return [];
  const count = Math.floor(n);
  if (count >= turns.length) return [...turns];
  return turns.slice(turns.length - count);
}

/**
 * 清空当前符号的对话（`hoverAi.clearChat` 才真删；面板关闭不算）。
 *
 * 出处：`03-extension-arch.md` §4.4 第 1597 行：「面板关闭（view dispose）不等于
 * 清空；只有 `hoverAi.clearChat` 命令才真删。」
 *
 * 只清 `turns`：预置问题来自符号本身（`core/prompt/presets.ts`），与对话无关；
 * `archived` 也不动——那是**别的符号**的会话，清当前对话不该波及。
 */
export function clearChat(state: PanelState): PanelState {
  if (state.turns.length === 0) return state;
  return { ...state, turns: [] };
}

/**
 * 设置预置问题（≤3 条由 `core/prompt/presets.ts` 的 `generatePresets` 保证；本函数
 * 只做截断兜底，防止调用方绕过规则塞进更多条）。空数组表示清除。
 */
export function setPresets(state: PanelState, presets: readonly string[]): PanelState {
  const next = presets.filter((preset) => preset.trim() !== '').slice(0, PRESET_LIMIT);
  if (sameStringArray(state.presets, next)) return state;
  return { ...state, presets: next };
}

/** 预置问题上限（`03` §4.4：「取前 3 条」）。 */
const PRESET_LIMIT = 3;

/**
 * 切到某个分级（编辑器面板顶部的「详细解释 / 深入解释 / 相关调用」；协议 key 为 L1/L2/L3）。
 *
 * 纯状态变换：只改 `activeLevel`，**不请求**、不碰 `layers`。请求由控制器发
 * （`PanelController.setLevel`），这样「是否已有内容、要不要重发」的判定与其它
 * 层请求走同一套 `requestLayer`（包括它自带的去重、符号校验与超时）。
 *
 * 已经是该级别时返回**同一个引用**（`Object.is` 相等），避免每点一次都触发一次
 * 无意义的 webview 重画——`media/panel.js` 的 `signatureOf` 会因对象不同而整页重绘。
 */
export function setActiveLevel(state: PanelState, level: PanelLevel): PanelState {
  if (state.activeLevel === level) return state;
  return { ...state, activeLevel: level };
}

/** 两个字符串数组是否逐项相等。 */
function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((item, index) => item === b[index]);
}

/** 「停止」后 skeleton 层的文案（`test/unit/panel-stop-button.test.ts` 逐字断言）。 */
export const STOPPED_MESSAGE = '已停止';

/**
 * 被 abort 的请求在面板上留下的失败文案。
 *
 * **必须与 `src/vscode/panel.ts` 的 `failureMessage()` 对 `AbortError` 的返回值一致**
 * （那里写的是 `'aborted'`；`panel.ts` 的该方法是本轮任务的禁改范围，所以这里不能
 * 引用它，只能靠常量对齐 + 单测 `panel-stop-button.test.ts` 的行为断言兜底）。
 *
 * 用途：用户点「停止」后，被 abort 的请求会在**之后**的微任务里走到
 * `onRequestFailure`，把该层写成 `failed('aborted')`。若不清洗，用户会在点了
 * 「停止」之后看到一行英文 `aborted`。`markStopped` 把这种**由本次停止造成**的
 * 失败态归一成 `STOPPED_MESSAGE`（只认这一个精确值，真实网关错误不受影响）。
 */
export const STOP_ABORTED_MESSAGE = 'aborted';

/**
 * 用户点「停止」后的层状态收尾（纯函数，调用于 `panel.ts` 的 `stopAll`）。
 *
 * 规则只有一条，但很关键：**只把仍是 `skeleton` 的层改成 `failed('已停止')`**。
 * 已经拿到 `content` 的层原样保留——用户刚读到的半截内容不能因为按了「停止」就被
 * 抹成失败提示（那等于用一个更差的缺陷替换原来的缺陷）。`failed` / `unsupported`
 * 也不动：它们已经有明确的终态文案，再覆盖只会丢掉「为什么失败」的信息。
 *
 * 唯一的例外是被本次停止 abort 出来的 `failed('aborted')`（`STOP_ABORTED_MESSAGE`）：
 * 它和 skeleton 是同一件事（用户自己停的，只是失败态晚一步才到），文案归一成
 * `STOPPED_MESSAGE`。真实错误（网关 500、超时）的 message 不是这个精确值，不受影响。
 *
 * 同时把忙闲归零：abort 之后不会再有 `endRequest` 走到（表已被调用方清空），
 * 这里若不归零，面板会一直转圈。
 *
 * 不可变：返回新对象，不修改入参。
 */
export function markStopped(state: PanelState): PanelState {
  const layers = { ...state.layers };
  for (const layer of PANEL_LAYERS) {
    const current = layers[layer];
    // 骨架：这次停止时还没拿到任何内容 → 「已停止」。
    // `failed('aborted')`：请求被 abort 后迟到的失败态，同属「用户自己停的」，
    //   文案归一成中文；真实错误（网关 500、超时）的 message 不是这个精确值，不受影响。
    // `content` / `unsupported` / 其它 `failed`：原样保留。
    if (current.kind === 'skeleton') {
      layers[layer] = { kind: 'failed', message: STOPPED_MESSAGE };
    } else if (current.kind === 'failed' && current.message === STOP_ABORTED_MESSAGE) {
      layers[layer] = { kind: 'failed', message: STOPPED_MESSAGE };
    }
  }
  return { ...state, layers, busy: false, busyElapsedMs: 0 };
}

/**
 * 判定某轮回答是否要打「代码已变更」标注（03 §4.4：bodyHash 不进主键，只做标注）。
 *
 * 出处：`03-extension-arch.md` §4.4 第 1594–1596 行：`bodyHash` 变了 → 历史对话
 * 保留但标注「代码已变更」，因为旧回答可能仍有参考价值；用 `bodyHash` 当主键会让
 * 每次改代码都开一个新会话。
 *
 * 比较用严格不等：两边都是 `null`（都没算出哈希）视为没变；一边有一边没有时
 * 视为「无法证明没变」，打标注——宁可多标一次，也不要给用户一个已经过期的
 * 结论却看起来像新的。
 */
export function needsStaleBadge(turn: ChatTurn, currentBodyHash: string | null): boolean {
  return turn.bodyHash !== currentBodyHash;
}

/* ------------------------------------------------------------------ */
/* 四、webview 消息协议与防御性解析（03 §4.2）                          */
/* ------------------------------------------------------------------ */

/** webview 消息的类型（扩展 ↔ webview 双向）。 */
export type PanelInboundMessage =
  | { type: 'toggle-pin' }
  | { type: 'configure-connection' }
  | { type: 'save-note'; anchorKey: string; text: string; id?: string }
  | { type: 'delete-note'; anchorKey: string; id: string }
  | { type: 'find-related-definition' | 'rank-related-definition' }
  /**
   * 面板常驻输入框：按用户**手输的查询**查找定义并跳转。
   *
   * 与 `find-related-definition` 的区别是查询来源：那条依赖编辑器里已有的选区/光标
   * （扩展侧 `hoverAi.gotoFuzzy` 读 `activeTextEditor`），而这条不要求任何选区——
   * 面板里输入 `UIAbility::OnBackground` 就能直接查。
   */
  | { type: 'find-definition'; query: string }
  /**
   * 相关跳转里的输入框：边输入边搜，返回**候选列表**而不是直接跳转。
   *
   * 与 `find-definition` 的区别是交互形态：那条是「按一次 → 扩展侧弹 QuickPick」，
   * 这条是「每敲一个字 → 扩展侧把命中推回面板」，候选留在面板里由用户点选。
   * 面板是阅读时的主要窗口，跳转候选留在面板里比弹一个系统 QuickPick 更不打断。
   *
   * `query === ''` 是合法的：用户在清空输入，扩展侧据此取消在跑的搜索并把列表清空。
   * 其余口径与 `find-definition` 一致（去首尾空白、按 `MAX_QUERY_CHARS` 截断）。
   */
  | { type: 'find-proposals'; query: string; lockedTargetId?: string }
  | { type: 'filter-proposals' | 'restore-proposals'; query: string }
  | { type: 'filter-related' | 'restore-related' }
  /** 只接受宿主签发的候选 ID；显示用的路径与行号不参与跳转。 */
  | { type: 'open-proposal'; targetId: string; activationId?: number }
  | { type: 'ready' }
  | { type: 'ask'; question: string }
  | { type: 'openFollowupLink'; id: string }
  | { type: 'retry'; layer: PanelLayer }
  | { type: 'locate' }
  | { type: 'refresh-calls' }
  | { type: 'jump-to-call'; id: string }
  | { type: 'copy' }
  | { type: 'clear-chat' }
  | { type: 'close-code-analysis' }
  | { type: 'jump-to-selection-line'; line: number }
  | { type: 'retry-code-analysis' }
  /** 用户点了「停止」：abort 全部在途请求。无字段，幂等。 */
  | { type: 'stop' }
  | { type: 'expand-archived'; symbolId: string }
  /**
   * 编辑器面板顶部的分级切换：只允许 `L1` / `L2` / `L3`。
   *
   * `L0` 不在协议里：「一句话概括」是所有分级的公共头部，不参与切换；把它放进协议会让
   * webview 能请求一个「没有任何差异」的状态。非法值一律在 `parseInboundMessage`
   * 返回 null（不抛错），由调用方记日志后丢弃。
   */
  | { type: 'set-level'; level: PanelLevel };

export type PanelOutboundMessage =
  | { type: 'state'; payload: PanelState }
  | { type: 'append'; layer: PanelLayer; payload: LayerState }
  | { type: 'focus-input'; presets: string[] }
  /**
   * 按名字搜的候选列表（对应入站 `find-proposals`）。
   *
   * - `query` 回传产生这批候选的查询：webview 用它丢弃迟到的旧结果（用户已经改了
   *   输入，旧列表不该盖掉新的）。空串表示「已清空搜索」。
   * - `items` 是排好序的候选（先定义、后调用），webview 原样按序渲染。
   * - `status` 区分「搜完了」与「还在搜」：`loading` 时列表可以保留上一次的结果，
   *   只把状态行改成「搜索中…」，避免列表在相邻两次搜索之间闪空白。
   * - `no-scope` 是「算不出搜索根」（没打开工作区也没打开文件），与 `failed`
   *   （ripgrep 起不来）**不能混用**：一个该提示「先打开工作区」，另一个该提示
   *   「没有可用的搜索工具」。
   */
  | {
    type: 'find-proposals';
    query: string;
    status: 'loading' | 'ready' | 'failed' | 'no-scope';
    items: readonly ProposalItem[];
    final?: true;
    coverage?: ProposalCoverage;
    filter?: 'running' | 'applied';
    filterNote?: string;
    filterReasons?: Readonly<Record<string, string>>;
  }
  | { type: 'proposal-opened'; targetId: string; activationId: number; ok: boolean }
  | { type: 'error'; message: string };

/** Coverage from the host's multi-root workspace scan, not inferred from rows. */
export interface ProposalCoverage {
  totalRoots: number;
  scannedRoots: number;
  partial: boolean;
  limited: boolean;
}

/**
 * 候选项在协议里的形状。
 *
 * 与 `core/fuzzy.ts` 的 `FuzzyCandidate` 的区别：这里**不带** `fsPath`，只给相对
 * 工作区根的 `path`。webview 点击时只回传候选 ID，少传
 * 一份宿主路径信息也少一个信任面。`column` 带上是因为标签页定位比只给行号准。
 */
export interface ProposalItem {
  /** Session-local opaque root identity; never an absolute path. */
  scopeId?: string;
  /** 只在签发此结果的面板与查询中有效。 */
  targetId: string;
  /** 符号的完整名字（含 `::` 限定）。 */
  name: string;
  /** 相对工作区根的 POSIX 路径。 */
  path: string;
  /** 1-based 行号。 */
  line: number;
  /** 1-based 列号；缺省按 1 处理。 */
  column?: number;
  /** 一行签名，给用户判断用。 */
  signature: string;
  /** 符号种类（function / method / class / …）。 */
  kind: string;
  /** 是否是使用点（调用/引用）而非定义。 */
  usage: boolean;
  /** Local same-name evidence does not identify a concrete overload. */
  sameNameMatch?: true;
}

/** `typeof value === 'object' && value !== null` 且不是数组的收窄谓词。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 是否是四个合法层号之一。 */
function isPanelLayer(value: unknown): value is PanelLayer {
  return value === 'L0' || value === 'L1' || value === 'L2' || value === 'L3';
}

/**
 * 是否是编辑器分级切换允许的级别（**不含 L0**，理由见 {@link PanelLevel}）。
 *
 * 单独一个谓词而不是复用 `isPanelLayer`：后者认 L0，直接复用它会让 `{type:'set-level',
 * level:'L0'}` 通过校验，而 webview 端并不画 L0 的分级按钮——那是一条永远对不上 UI
 * 的协议入口。
 */
function isPanelLevel(value: unknown): value is PanelLevel {
  return value === 'L1' || value === 'L2' || value === 'L3';
}

/**
 * 取非空字符串：必须是 string 且去掉首尾空白后非空。返回**去掉首尾空白**的值，
 * 因为 webview 的 textarea 允许用户多敲回车，纯空白不算一个问题。
 */
function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * 解析来自 webview 的消息。非法消息返回 null（**不抛错**，webview 是不可信输入）。
 *
 * 来源与依据：
 * - `03-extension-arch.md` §4.2 第 1475–1476 行：webview 脚本加载完立刻发
 *   `{type:'ready'}`，扩展侧以此作为「可以发数据」的开关；
 * - `03` §4.3 的工具行与追问区定义了 `ask` / `retry` / `locate` / `copy` /
 *   `clear-chat` 五种用户动作；
 * - `03` §4.4 第 1592–1593 行的「关于 XXX 的对话可展开」对应 `expand-archived`。
 *
 * 逐字段校验，**不做类型断言**：`raw` 是 `unknown`，先收窄成
 * `Record<string, unknown>`，再检查每个字段的类型与取值。任何不合规（未知
 * `type`、`ask` 的 question 为空、`retry` 的 layer 不在 L0–L3、缺 `symbolId`）
 * 一律返回 null，由调用方记一条日志后丢弃。
 */
export function parseInboundMessage(raw: unknown): PanelInboundMessage | null {
  if (!isRecord(raw)) return null;
  const type = raw['type'];
  if (typeof type !== 'string') return null;

  switch (type) {
    case 'save-note': {
      const anchorKey = nonEmptyString(raw['anchorKey']);
      const text = raw['text'];
      const id = raw['id'];
      if (anchorKey === null || typeof text !== 'string' || text.trim() === '' || text.length > 20_000
        || (id !== undefined && (typeof id !== 'string' || id.trim() === ''))) return null;
      return { type, anchorKey, text, ...(typeof id === 'string' ? { id } : {}) };
    }
    case 'delete-note': {
      const anchorKey = nonEmptyString(raw['anchorKey']);
      const id = nonEmptyString(raw['id']);
      return anchorKey === null || id === null ? null : { type, anchorKey, id };
    }
    case 'ready':
    case 'toggle-pin':
    case 'configure-connection':
    case 'find-related-definition':
    case 'rank-related-definition':
    case 'locate':
    case 'refresh-calls':
    case 'filter-related':
    case 'restore-related':
    case 'copy':
    case 'clear-chat':
    case 'close-code-analysis':
    case 'retry-code-analysis':
    case 'stop':
      return { type };

    case 'ask': {
      const question = nonEmptyString(raw['question']);
      return question === null ? null : { type: 'ask', question };
    }

    case 'openFollowupLink': {
      const id = raw['id'];
      return typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? { type, id } : null;
    }

    case 'find-definition': {
      // 与 `ask` 同一口径：去首尾空白、纯空白视为空。查询有硬上限（`normalizeQuery`
      // 的 `MAX_QUERY_CHARS`），超长输入在这里先截断，不把整个粘贴内容送进索引/扫描。
      const query = nonEmptyString(raw['query']);
      return query === null ? null : { type: 'find-definition', query: normalizeQuery(query) };
    }

    case 'find-proposals': {
      // 与 `find-definition` 唯一的差别：**空串合法**（用户在清空输入、要撤掉列表）。
      // 其余走同一套截断口径；非字符串仍然拒绝——那是 webview 的 bug，不该静默当成空。
      const value = raw['query'];
      if (typeof value !== 'string') return null;
      const query = normalizeProposalQuery(value);
      const lockedTargetId = raw['lockedTargetId'];
      if (lockedTargetId === undefined) return { type, query };
      return query.endsWith(' ') && typeof lockedTargetId === 'string'
        && /^[\w-]{1,128}$/.test(lockedTargetId) ? { type, query, lockedTargetId } : null;
    }

    case 'filter-proposals':
    case 'restore-proposals': {
      const query = raw['query'];
      return typeof query !== 'string' || !query.trim() ? null : { type, query: normalizeProposalQuery(query) };
    }

    case 'open-proposal': {
      const targetId = nonEmptyString(raw['targetId']);
      const activationId = raw['activationId'];
      if (targetId === null || targetId.length > 128) return null;
      if (activationId === undefined) return { type, targetId };
      return typeof activationId === 'number' && Number.isSafeInteger(activationId) && activationId > 0
        ? { type, targetId, activationId } : null;
    }

    case 'retry': {
      const layer = raw['layer'];
      return isPanelLayer(layer) ? { type: 'retry', layer } : null;
    }

    case 'expand-archived': {
      const symbolId = nonEmptyString(raw['symbolId']);
      return symbolId === null ? null : { type: 'expand-archived', symbolId };
    }

    case 'jump-to-call': {
      const id = nonEmptyString(raw['id']);
      return id === null ? null : { type, id };
    }
    case 'jump-to-selection-line': {
      const line = raw['line'];
      return typeof line === 'number' && Number.isInteger(line) && line > 0 ? { type, line } : null;
    }

    case 'set-level': {
      // 严格校验：level 必须是 L1/L2/L3 三个字面量之一。L0、数字、缺字段、多余类型
      // 一律 null；不在这里「帮用户改成 L1」——静默纠正会让前端 bug 永远看不见。
      const level = raw['level'];
      return isPanelLevel(level) ? { type: 'set-level', level } : null;
    }

    default:
      return null;
  }
}

/* ------------------------------------------------------------------ */
/* 五、渲染投影（纯数据，不是 HTML）                                    */
/* ------------------------------------------------------------------ */

/** 8 秒进度提示文案（出处见 `ELAPSED_HINT_MS`）。 */
const ELAPSED_HINT_TEXT = '已超 8 秒，可继续等待或重试';

/** 面板宽度 <320px 的断点，与 `media/panel.css` 的 `@media` 保持一致（03 §4.3 要点 5）。 */
const NARROW_BREAKPOINT_PX = 320;

/**
 * 把 `PanelState` 序列化成分区结构，供 webview 渲染（纯数据，不含 HTML）。
 *
 * 为什么强调「纯数据」：webview 里的模型输出是不可信文本。`toRenderTree` 若产出
 * HTML 字符串，webview 就必须用 `innerHTML` 才能显示，XSS 面直接打开。这里只给
 * 结构化字段，`media/panel.js` 一律用 `textContent` / `createTextNode` 拼 DOM。
 *
 * - `header`：sticky 头部（03 §4.3 要点 1）的标题、副标题与工具行；
 * - `sections`：四个分区（「一句话概括 / 详细解释 / 深入解释 / 相关调用」），标题来自固定 schema，不等模型（要点 2）；
 * - `chat`：追问历史（带 stale 标注）、预置问题、忙闲与超时提示。
 *
 * `collapsed` 只给默认值；窄面板下的 `<details>` 折叠由 webview 按
 * `NARROW_BREAKPOINT_PX` 自行决定（CSS 媒体查询 + `matchMedia`）。
 */
export function toRenderTree(state: PanelState): {
  header: { title: string; subtitle: string; tools: { id: string; label: string }[] };
  sections: { key: string; title: string; state: LayerState; collapsed: boolean }[];
  chat: {
    turns: { question: string; answer: string; stale: boolean }[];
    presets: string[];
    busy: boolean;
    elapsedLabel: string | null;
    /**
     * 慢速提示（`busyElapsedMs > SLOW_HINT_MS`）。与 `elapsedLabel` 并存：
     * 前者是用户**实际能看到**的进度提示，后者是 > 8000 的最终警告（正常情况下
     * 永远到不了，见 `SLOW_HINT_MS` 的注释）。
     */
    slowHint: string | null;
  };
} {
  const symbol = state.symbol;
  const currentBodyHash = symbol === null ? null : symbol.bodyHash;

  return {
    header: {
      title: symbol === null ? EMPTY_TITLE : symbol.name,
      subtitle: symbol === null ? '' : symbol.subtitle,
      // 复制一份数组，避免调用方（webview 侧序列化后）误改模块常量。
      tools: PANEL_TOOLS.map((tool) => ({ id: tool.id, label: tool.label })),
    },
    sections: PANEL_LAYERS.map((layer) => ({
      key: layer,
      title: SECTION_TITLE[layer],
      state: state.layers[layer],
      collapsed: DEFAULT_COLLAPSED[layer],
    })),
    chat: {
      turns: state.turns.map((turn) => ({
        question: turn.question,
        answer: turn.answer,
        stale: needsStaleBadge(turn, currentBodyHash),
      })),
      presets: [...state.presets],
      busy: state.busy,
      elapsedLabel: elapsedLabelOf(state.busyElapsedMs),
      slowHint: slowHintOf(state.busy, state.busyElapsedMs),
    },
  };
}

/**
 * `busyElapsedMs` → 慢速提示。只在**仍在忙碌**且超过 `SLOW_HINT_MS` 时给文案。
 *
 * 为什么要额外判 `busy`：`endRequest` 把两者一起归零，所以正常情况下不需要；
 * 但 webview 可能在两次 state 之间用上一次的 `busyElapsedMs` 重画，若此时 `busy`
 * 已为 false 却还挂着「还在生成…」，看起来像请求没停。带上 `busy` 让这个组合
 * 不可能出现，也把语义写进纯函数而不是散在 webview 里。
 */
function slowHintOf(busy: boolean, ms: number): string | null {
  if (!busy) return null;
  return ms > SLOW_HINT_MS ? SLOW_HINT_TEXT : null;
}

/**
 * `busyElapsedMs` → 进度提示。**超过** 8000 才提示：8000 本身仍是「刚好 8 秒」，
 * 用户还没到该被告知可以重试的程度；8001 起才是「已超 8 秒」。
 *
 * 出处：`05-engineering.md` §M5 第 261 行的 U14（8s 是面板专用上限，不是 hover
 * 的 2500ms）。时间由调用方给，本模块不做计时（见文件头）。
 */
function elapsedLabelOf(ms: number): string | null {
  return ms > ELAPSED_HINT_MS ? ELAPSED_HINT_TEXT : null;
}

/**
 * 供 `media/panel.css` 与 webview 脚本对齐的窄面板断点（03 §4.3 要点 5：
 * 面板被拖窄 <320px 时，四个分区变成可折叠的 `<details>`）。
 *
 * 导出成值而不是让 webview 侧再写一个 320：两边写死同一个数，改一处就能被发现
 * （虽然 webview 不 import 本模块，`panel.ts` 会把它作为常量传给 HTML 里的
 * `<meta name="hover-ai-narrow" content="320">`，见该文件注释）。
 */
export const PANEL_NARROW_BREAKPOINT_PX = NARROW_BREAKPOINT_PX;
