/**
 * vscode 类型 → core 接口的翻译层（`03` §1.4）。
 *
 * 本文件**不含任何业务判断**：只把 `TextDocument` / `Position` / `Range` /
 * `SecretStorage` / `OutputChannel` 翻成 core 认识的纯数据与窄接口。
 * 判断一律在 `src/core/**`（可 `node --test` 覆盖），这里只做翻译，
 * 这样「翻译错了」能用类型和一条手工核对兜住，「判断错了」能用单测兜住。
 */

import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import { explain } from '../core/explain.ts';
import type { ExplainDeps, ExplainResult, PreExtractedContext } from '../core/explain.ts';
import { BudgetExhaustedError } from '../core/budget-port.ts';
import type { BudgetGuard } from '../core/budget-port.ts';
import { explainDeep } from '../core/explain-deep.ts';
import type { ExplainDeepResult } from '../core/explain-deep.ts';
import { deepFailureToLayerState, formatDeepFields } from '../core/deep-format.ts';
import type { PrevLayersStore } from '../core/deep-format.ts';
import { createPrevLayersStore } from '../core/deep-format.ts';
import { runFollowup } from '../core/followup.ts';
import type { FollowupSymbolInput } from '../core/followup.ts';
import type { AgentTooling } from '../core/agent/types.ts';
import { isDiffEditor } from './code-analysis.ts';
import { createReadingTools, hasSensitiveReadingMaterial } from './reading-tools.ts';
// `FollowupTurn` 的定义在 prompt 层（`core/followup.ts` 只是 import 未转出），
// 这里直接认它的唯一来源，不从执行器绕一层。
import type { FollowupTrailStep, FollowupTurn } from '../core/prompt/followup.ts';
import type { TrailStep as TrailStepForPrompt } from '../core/project/types.ts';
import type { TrailFrom } from '../core/project/types.ts';
import { ANCHOR_SOURCE_LABELS } from '../core/project/anchor.ts';
import { langFromPath } from '../core/cache/key.ts';
import { extractSymbol } from '../core/parse/extract.ts';
import type { TagIndex } from '../core/index/ctags.ts';
import { createCrossFileCallerLookup } from '../core/index/cross-file-callers.ts';
import type { CrossFileCallLookup } from '../core/index/cross-file-lookup.ts';
import {
  anchorKeyOf, layerFromMemory, memoryKeyOf, mergeLayerIntoMemory,
  type AnchorLru, type GatewayState, type HoverCached, type HoverProviderDeps,
  type HoverSettingsLike, type InteractionGate, type MemoryLike,
} from '../core/hover-state.ts';
import { LlmClient } from '../core/llm/client.ts';
import { redact } from '../core/log.ts';
import type { Logger } from '../core/log.ts';
import { initSyntax } from '../core/parse/treesitter.ts';
import type { SyntaxHandle } from '../core/parse/treesitter.ts';
import type { ChatTurn, LayerState, PanelSymbol } from '../core/panel-model.ts';
import { panelSymbolOfRef, SECTION_TITLE } from '../core/panel-model.ts';
import { termFootnotes } from '../core/render.ts';
import { loadGlossary } from '../core/prompt/glossary.ts';
import { buildExplainSystem } from '../core/prompt/project-profile.ts';
import type { GlossaryEntry } from '../core/prompt/glossary.ts';
import { KIND_NOUNS } from '../core/prompt/presets.ts';
import { glossaryVersion, PROJECT_CTX_VERSION } from '../core/prompt/version.ts';
import { createAuthTokenReader } from '../core/token-source.ts';
import type { TokenReader } from '../core/token-source.ts';
import type { SymbolKind, SymbolContext, SymbolRef } from '../core/types.ts';
import type { DefinitionProbe } from '../core/types.ts';
import { explanationScope, projectProfileOf } from './config.ts';
import type { HoverAiConfigSnapshot } from './config.ts';
import { probeDefinition } from './definition.ts';
import type { StatusBar } from './statusbar.ts';

/**
 * 光标取词已搬到 `anchor.ts`：`definition.ts` 要复用同一套取词规则做校验，
 * 而它不能反过来 import 本文件（会成环）。这里原样转出，既有调用方与测试的
 * import 路径不变。
 *
 * 本地仍需要一份绑定（`buildAnchor` 要调 `anchorAt`）：`export ... from` 只转出、
 * 不引入名字，因此下面另有一行 import。
 */
import { anchorAt } from './anchor.ts';
import type { AnchorInDocument } from './anchor.ts';

export { WORD_PATTERN, anchorAt } from './anchor.ts';
export type { AnchorInDocument } from './anchor.ts';

/**
 * `fsPath` → 相对工作区根的 POSIX 路径（`02` §2.1 的口径）。
 *
 * 没有工作区（或文件不在任何文件夹内）时退回文件名：core 只需要一个稳定标识，
 * 不要在这里抛错——抛错会让离线时连符号行都没有（`03` §6.2 要求离线仍有符号信息）。
 */
export function relativePathOf(uri: vscode.Uri): string {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (folder === undefined) return path.basename(uri.fsPath).split(path.sep).join('/');
  return path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
}

const documentRevisions = new WeakMap<vscode.TextDocument, { version: number; revision: string }>();

export function documentRevisionOf(document: vscode.TextDocument): string | undefined {
  const cached = documentRevisions.get(document);
  if (cached !== undefined && cached.version === document.version) return cached.revision;
  const source = document.getText();
  if (typeof source !== 'string') return undefined;
  const revision = createHash('sha256').update(source).digest('hex');
  documentRevisions.set(document, { version: document.version, revision });
  return revision;
}

/** `TextDocument` + `Position` + 锚点 → `SymbolRef`（`04` §8.1，纯数据）。 */
export function toSymbolRef(
  document: vscode.TextDocument,
  position: vscode.Position,
  anchor: AnchorInDocument,
): SymbolRef {
  return {
    relPath: relativePathOf(document.uri),
    documentUri: document.uri.toString(),
    documentRevision: documentRevisionOf(document),
    languageId: document.languageId,
    line: position.line + 1, // vscode 0-based → core 1-based
    character: anchor.wordRange.start.character,
    word: anchor.word,
    documentVersion: document.version,
  };
}

/**
 * 行内定位的 `file:///...#L268` 链接（`03` §2.5 的 symbolProvider 内容）。
 *
 * **只做行内定位，不做定义解析**：用当前文档 URI 拼 fragment，跳到「本行」是恒成立的
 * 事实，不会指错；但「本行」不等于「定义处」——真定义要靠 clangd / 索引配对（见
 * `definition.ts` 的 `probeDefinition`）。因此**调用方展示的文案必须与此一致，不能叫
 * 「定义在此」**（§74.40）——没有真定义时标签写「定位到本行」；有真定义时由
 * `symbolFactsMarkdown` 改用 `DefinitionProbe.uri` 拼另一条链接。
 */
export function definitionUriOf(document: vscode.TextDocument, line1Based: number): string {
  return `${document.uri.toString()}#L${line1Based}`;
}

/**
 * 用 SecretStorage 的固定键构造令牌读取器；键名不在本文件之外出现。
 *
 * 只作为 {@link createAuthTokenReader} 的 `readSecret` 原料：三通道分派在
 * `src/core/token-source.ts`（可在纯 Node 下单测），这里只做 `secrets.get` 的翻译。
 */
export function createSecretTokenReader(
  secrets: vscode.SecretStorage,
  key = 'hoverAi.token',
): TokenReader {
  return {
    getToken: async () => {
      const value = await secrets.get(key);
      return value === undefined || value === '' ? null : value;
    },
  };
}

/**
 * 扩展侧的三通道令牌读取器（`03` §6.1 的 authMode 表格）。
 *
 * **探测路径与 hover 路径必须共用同一个实例**：`runGatewayProbe` 与各解释器的
 * `getToken` 都从这里取令牌，否则会出现「探测说有令牌、hover 说没有」的分裂
 * （改一处忘另一处是最难查的一类问题）。
 *
 * authMode 的取值方式是**每次 `getToken` 现读** `getAuthMode()`（实现与理由见
 * `core/token-source.ts` 的 `createAuthTokenReader` 注释）：`stateRef.config` 由
 * `onDidChangeConfiguration` 整体替换，闭包里只持有 stateRef，因此用户改设置后
 * 下一次读取立刻生效。
 */
export function createExtensionTokenReader(opts: {
  secrets: vscode.SecretStorage;
  getAuthMode: () => 'secretStorage' | 'configFile' | 'env';
  logger: Pick<Logger, 'warn'>;
}): TokenReader {
  const secretReader = createSecretTokenReader(opts.secrets);
  return createAuthTokenReader({
    getAuthMode: opts.getAuthMode,
    readSecret: () => secretReader.getToken(),
    logger: opts.logger,
  });
}

/**
 * `Logger` 适配到 OutputChannel（`05` §6）。
 *
 * 字段压成 `key=value` 的一行：OutputChannel 是给人看的，不是给 jq 聚合的；
 * 结构化 JSONL 由 `core/log.ts` 直接落盘（`createLogger`），两者入口不同、互不替代。
 * **不打印任何 token**：调用方只传路径/行号/阶段；即便将来有人传了，`redact()` 也会把
 * 键名命中 `token|authorization|secret|password` 的值压成「前 6 位 + `…`」——
 * 这条保证来自代码，不是来自调用纪律（见 `commander-open-issues.md` §20）。
 */
export function createChannelLogger(
  channel: vscode.OutputChannel,
  opts: { level?: 'off' | 'error' | 'warn' | 'info' | 'debug' } = {},
): Logger {
  const order = { off: 0, error: 1, warn: 2, info: 3, debug: 4 } as const;
  const threshold = order[opts.level ?? 'info'];
  const write = (level: 'error' | 'warn' | 'info' | 'debug', event: string, fields?: Record<string, unknown>): void => {
    if (order[level] > threshold) return;
    // 先脱敏再格式化：`redact()` 只动键名命中敏感正则的字符串值，其余原样返回新对象。
    // 放在 `.filter()` 之前，避免「先 filter 掉非标量、再脱敏」导致嵌套对象里的 token 完全不过检查。
    const safe = fields === undefined ? undefined : redact(fields);
    const suffix =
      safe === undefined
        ? ''
        : ' ' +
          Object.entries(safe)
            .filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
            .map(([k, v]) => `${k}=${String(v)}`)
            .join(' ');
    channel.appendLine(`[${level}] ${event}${suffix}`);
  };
  return {
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}

/** 编辑器字号（`03` §7.2 的 `hoverMaxLines` 公式唯一输入）。读不到时用 vscode 默认 14。 */
export function editorFontSize(): number {
  return vscode.workspace.getConfiguration('editor').get<number>('fontSize') ?? 14;
}

/** 锚点 + `SymbolRef`：两个 provider 共用同一次取词，保证 `Hover.range` 逐字符相同（`03` §2.3）。 */
export function buildAnchor(
  document: vscode.TextDocument,
  position: vscode.Position,
): { anchor: AnchorInDocument; ref: SymbolRef } | null {
  const anchor = anchorAt(document, position);
  return anchor === null ? null : { anchor, ref: toSymbolRef(document, position, anchor) };
}

/** 写入 anchorKey（`03` §3.3 的口径；写入点：`provideHover` 返回前，带 key）。 */
export function rememberAnchor(
  anchors: AnchorLru,
  document: vscode.TextDocument,
  position: vscode.Position,
  anchor: AnchorInDocument,
  ref: SymbolRef,
): void {
  const key = anchorKeyOf(
    document.uri.toString(),
    position.line,
    anchor.wordRange.start.character,
    anchor.wordRange.end.character,
    document.version,
  );
  anchors.set(key, ref);
}

/**
 * 包成 `Hover`（`03` §2.5 末）：拼成**一个** `MarkdownString`（§2.6 第 2 条），
 * `isTrusted` 用白名单而不是 `true`（§3.3），`range` 来自同一个 `wordRange`。
 */
export function hoverFromLines(
  lines: string[],
  range: vscode.Range,
  allowedCommands: readonly string[],
): vscode.Hover {
  const md = new vscode.MarkdownString(lines.join('\n\n'));
  md.isTrusted = { enabledCommands: allowedCommands };
  md.supportThemeIcons = true;
  return new vscode.Hover(md, range);
}

/**
 * 锚点记忆（`03` §2.3 的硬要求：两个 provider 必须从**同一个** `wordRange` 变量构造）。
 *
 * 两个 provider 各被调用一次，若各自重算，理论上也可能拿到不同实例；这里按
 * `(uri, version, 行, 列)` 记忆最近一次结果，后到的 provider 拿到的是同一个 `Range`
 * 实例，`Hover.range` 因而不可能不同。键里带 `document.version`，编辑后自然失效，
 * 所以不需要任何时间过期（与 `03` §3.3 的 anchorKey「不做时间过期」同思路）。
 */
export interface AnchorCache {
  at(document: vscode.TextDocument, position: vscode.Position): { anchor: AnchorInDocument; ref: SymbolRef } | null;
  /**
   * 用文档符号提供者纠正过的锚点覆盖缓存项（可选接线）。
   *
   * 只在**同一个** `(uri, version, 行, 列)` 已经有锚点时覆盖。名字被纠正时
   * （`Application::init` → `init`），`ref` 里的 `word` / `character` 必须**一起换**：
   * 它们参与共享镜像的键（`memoryKeyOf` 用 `character`），内容块写镜像用的是纠正后的
   * 身份；只换 `wordRange` 的话，第二次悬停的符号块会拿旧键去查定义与置信度，永远
   * 查不到——读者看到的是「第一次有定义链接、第二次消失」。名字没变时不动
   * `character`：`ref.character` 是抽取用的光标列，与悬停高亮范围不必相等。
   *
   * 两个 provider 都走 `anchorCache.at`，覆盖之后**后到的那个**也会拿到新范围，
   * 因此 `Hover.range` 仍然逐字符相同（`03` §2.3 的硬要求）。
   */
  refine(document: vscode.TextDocument, position: vscode.Position, anchor: AnchorInDocument): void;
  clear(): void;
}

export function createAnchorCache(capacity = 8): AnchorCache {
  const map = new Map<string, { anchor: AnchorInDocument; ref: SymbolRef }>();
  const keyOf = (document: vscode.TextDocument, position: vscode.Position): string =>
    `${document.uri.toString()}|${documentRevisionOf(document) ?? document.version}|${document.version}|${position.line}:${position.character}`;
  return {
    at(document, position) {
      const key = keyOf(document, position);
      const hit = map.get(key);
      if (hit !== undefined) return hit;
      const built = buildAnchor(document, position);
      if (built === null) return null;
      map.delete(key);
      map.set(key, built);
      while (map.size > capacity) {
        const oldest = map.keys().next();
        if (oldest.done === true) break;
        map.delete(oldest.value);
      }
      return built;
    },
    refine(document, position, anchor) {
      const key = keyOf(document, position);
      const hit = map.get(key);
      // 没有首次锚点时不造一个：`ref` 的其余字段只有 `buildAnchor` 知道怎么填。
      if (hit === undefined) return;
      // 名字被纠正时同步换 `ref.word` / `ref.character`（见接口注释）：
      // `character` 取纠正后范围在**光标所在行**上的起点。
      const renamed = anchor.word !== null && anchor.word !== hit.ref.word;
      const ref: SymbolRef = renamed
        ? { ...hit.ref, word: anchor.word, character: anchor.wordRange.start.character }
        : hit.ref;
      map.set(key, { anchor, ref });
    },
    clear: () => map.clear(),
  };
}

/**
 * 把 vscode 侧依赖装配成 `core` 的 `HoverProviderDeps`（`03` §1.4 依赖注入的落点）。
 *
 * 放在这里而不是 `hover.ts`：它是**翻译/装配**，不含判断；`hover.ts` 有 120 行硬上限。
 * `settings` 必须由调用方传入**同一次 `provideHover` 开头读好的那一份快照**——
 * 同一次渲染里的 core 设置与 maxLines 必须同源，否则用户中途改配置会让两处不一致
 * （`vscode/config.ts` 文件头已说明这一点）。
 */
export function createCoreDeps(opts: {
  settings: HoverSettingsLike;
  memory: MemoryLike;
  gate: InteractionGate;
  explain: HoverProviderDeps['explain'];
  /** 配额护栏；缺省不做额度判定（只有「没有接线的旧调用方」才会不传）。 */
  budget?: BudgetGuard;
  logger: Pick<Logger, 'debug' | 'info' | 'warn'>;
  gateway: () => GatewayState;
  hasToken: () => boolean;
  statusBar: StatusBar;
}): HoverProviderDeps {
  return {
    settings: opts.settings,
    memory: opts.memory,
    gate: opts.gate,
    explain: opts.explain,
    // 缺省时不带 `budget` 字段（`exactOptionalPropertyTypes` 关闭，但 omission 更诚实：
    // 让 core 的 `deps.budget ?? null` 走 null 分支，而不是注入一个永远允许的假护栏）。
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
    now: () => Date.now(),
    logger: opts.logger,
    gateway: opts.gateway,
    hasToken: opts.hasToken,
    // `03` §6.2 的状态栏只有「离线 / 鉴权失败」两类反馈；`StatusBar` 没有 auth-error 档，
    // 归到 offline（`03` §6.4 的「令牌无效」提示在 hover 卡片里，不靠状态栏区分）。
    statusBar: { setState: (s) => opts.statusBar.set(s === 'auth-error' ? 'offline' : s) },
  };
}

/**
 * 按 `SymbolRef` 取源码文本（`explain()` 需要完整 source，而 `HoverProviderDeps['explain']`
 * 只拿到 `ref`，没有 `TextDocument`）。
 *
 * 顺序：先找**已打开**的文档（`relativePathOf === ref.relPath`，优先 `documentVersion`
 * 一致的，避免行号落在旧版本上）；再按工作区文件夹拼绝对路径去磁盘打开；都失败返回 `null`。
 * 不抛错：调用方据此返回空内容，比悬停抛异常（UI 表现为「无响应」）更好排查。
 *
 * 为什么放这里而不是 core：它要 `vscode.workspace`，`src/core/**` 禁止 import vscode。
 */
type DocumentReference = Pick<SymbolRef, 'relPath' | 'documentUri'>;

export function findOpenDocument(ref: DocumentReference): vscode.TextDocument | undefined {
  const documents = vscode.workspace.textDocuments ?? [];
  if (ref.documentUri !== undefined) {
    return documents.find((doc) => doc.uri.toString() === ref.documentUri && relativePathOf(doc.uri) === ref.relPath);
  }
  if ((vscode.workspace.workspaceFolders?.length ?? 0) > 1) return undefined;
  const matches = documents.filter((doc) => relativePathOf(doc.uri) === ref.relPath);
  return matches.length === 1 ? matches[0] : undefined;
}

export function workspaceDocumentUri(ref: DocumentReference): vscode.Uri | undefined {
  const opened = findOpenDocument(ref);
  if (opened !== undefined) return opened.uri;
  if (ref.documentUri === undefined) {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length !== 1 || !folders[0] || ref.relPath.startsWith('/')
      || /[\\:]/.test(ref.relPath) || ref.relPath.split('/').includes('..')) return undefined;
    return vscode.Uri.joinPath(folders[0].uri, ...ref.relPath.split('/'));
  }
  try {
    const uri = vscode.Uri.parse(ref.documentUri, true);
    if (vscode.workspace.getWorkspaceFolder(uri) && relativePathOf(uri) === ref.relPath) return uri;
  } catch {
    // 无效的命令链接不进入文件读取。
  }
  return undefined;
}

export function workspaceRootOf(ref: DocumentReference): string | undefined {
  const uri = workspaceDocumentUri(ref);
  return uri === undefined ? undefined : vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
}

export function projectProfileFor(ref: DocumentReference) {
  if (ref.documentUri === undefined) return 'general';
  const uri = workspaceDocumentUri(ref);
  return uri === undefined ? 'general' : projectProfileOf(uri);
}

export function explanationRef(ref: SymbolRef, config: HoverAiConfigSnapshot): SymbolRef {
  return ref.documentUri === undefined ? ref : {
    ...ref,
    cacheScope: explanationScope(config.runtime, projectProfileFor(ref)),
  };
}

/**
 * 从共享镜像里取该符号已探测到的真定义位置（符号块同步路径用）。
 *
 * 为什么单拆出来：`hover.ts` 是薄壳，本应只多一行；取定义的键计算（`explanationRef`
 * 补 `cacheScope` + `memoryKeyOf`）放在那里会掺进判断与两处 import。放在本文件只是
 * 复用已有的键口径，口径不另立一份。
 *
 * 缺省即「这个符号还没有抽取结果」——符号块照旧只写「定位到本行」，行为与改造前相同。
 */
export function definitionFromMemory(
  memory: MemoryLike,
  ref: SymbolRef,
  config: HoverAiConfigSnapshot,
): { path: string; line: number; uri: string } | null {
  return memory.get(memoryKeyOf(explanationRef(ref, config)))?.definition ?? null;
}

/**
 * 从共享镜像里取同一符号已算出的符号定位置信度（`HoverCached.confidence`）。
 *
 * 与 {@link definitionFromMemory} 同一口径、同一把键：符号块是**同步**返回的，那一刻
 * 还没有这次悬停的抽取结果；能拿到的只有「同一符号已有抽取结果」（第二次悬停、或面板
 * 先生成过）。`low` 一旦存在就必须让读者看见——它是「符号范围可能判错、由它派生的
 * 调用关系也可能错」的唯一提示，`core/render.ts` 的 `LOW_CONFIDENCE_NOTE` 是它的落点。
 *
 * 缺省即「没有抽取结果」或「抽取判定为 high」，两者都不提示（返回 `null`）。
 */
export function confidenceFromMemory(
  memory: MemoryLike,
  ref: SymbolRef,
  config: HoverAiConfigSnapshot,
): 'low' | null {
  return memory.get(memoryKeyOf(explanationRef(ref, config)))?.confidence === 'low' ? 'low' : null;
}

export function panelExplanationKey(symbol: PanelSymbol, config: HoverAiConfigSnapshot): string {
  return symbol.documentUri === undefined ? symbol.symbolId : memoryKeyOf(explanationRef(symbolRefOf(symbol), config));
}

export async function resolveDocumentText(ref: SymbolRef): Promise<string | null> {
  try {
    const opened = findOpenDocument(ref);
    const uri = opened?.uri ?? workspaceDocumentUri(ref);
    if (uri === undefined) return null;
    const document = opened ?? await vscode.workspace.openTextDocument(uri);
    if (ref.documentRevision !== undefined && documentRevisionOf(document) !== ref.documentRevision) return null;
    if (ref.documentRevision === undefined && ref.documentUri !== undefined
      && ref.documentVersion >= 0 && document.version !== ref.documentVersion) return null;
    return document.getText();
  } catch {
    return null;
  }
}

/**
 * 把一层 `ExplainResult.layer` 转成 `HoverCached`。字段名严格按 `core/llm/schema.ts`。
 *
 * ## 为什么在这里补 `kindLabel`
 *
 * `HoverCached.kindLabel` 的注释写着「符号种类的中文标签（`03` §2.5 的
 * `函数 · 文件:行`）；取不到为 null/缺省」——而全仓**从来没有任何地方给它赋过值**
 * （2026-11-29 审计：`grep -rn "kindLabel" src/` 只有读、没有写）。结果是设计文档里
 * 反复出现的「函数 · rs_main_thread.cpp:268」在生产里全是「符号 · …」，
 * 且面板预置问题拿不到 `kind`，6 条生成规则里有 4 条永远打不中
 * （见 `docs/notes/commander-open-issues.md` §67）。
 *
 * 数据本来就在手上：`ExplainResult.ctx.kind` 是 `SymbolKind`（`function`/`method`/…），
 * `core/prompt/presets.ts` 的 `KIND_NOUNS` 已有完整的中文映射。这里直接复用，
 * **不新建第二份词表**——否则两处措辞一旦漂移，悬停副标题与预置问题会互相矛盾。
 *
 * 只在**这一层成功**时挂上去：`parsed === null`（解析失败）时没有可信内容，
 * 不为它附一个看起来完整的副标题。
 *
 * ## `glossaryEntries` 为什么是参数而不是模块级依赖
 *
 * 术语解释来自术语表（`core/prompt/glossary.ts` 的 `GlossaryEntry`），而术语表由
 * `createExplainerRuntime` 按扩展激活周期缓存、只在该闭包里可见。把整张表塞进模块级
 * 变量会让「谁在什么时候填的」变成隐式状态，也会让单测之间互相污染；做成可选参数后，
 * 唯一的生产调用方（`createL0L1Explainer`）从注入的 `deps.glossary()` 直接取，
 * 不传时行为与改造前逐字节相同（**不产生 `terms` 键**，而不是 `terms: []`）。
 *
 * 导出仅为单测直接钉住「id → 渲染形态」的映射（不启动 VS Code，见
 * `test/unit/terms-wiring.test.ts`）；生产代码只经 `createL0L1Explainer` 调用。
 */
export function toHoverCached(
  result: ExplainResult,
  layer: 'L0' | 'L1',
  glossaryEntries?: readonly GlossaryEntry[],
  /**
   * 本次探测到的真定义位置（`{path,line,uri}`），**可选**。
   *
   * 缺省时不产生 `definition` 键：`toHoverCached` 是纯函数、被单测直接调用，输出必须
   * 与引入这一项之前逐字节相同。生产调用方（`createL0L1Explainer`）只在探测真的
   * 命中时传入它。
   */
  definition?: { path: string; line: number; uri: string } | null,
): HoverCached {
  const parsed = result.layer;
  if (parsed === null) return { l0: null, l1: null };
  // `unknown` 不产生标签：`KIND_NOUNS` 里没有这一项，`?? null` 回落到「符号」，
  // 与修复前的行为一致——不猜种类。
  const kindLabel = KIND_NOUNS[result.ctx.kind] ?? null;
  // 原始种类与签名一并正带出去：悬停链接会把它们带给面板的预置问题（§67）。
  // 这两项与「这一层内容是否成功」无关——它们是**符号**的事实，所以成功分支都带。
  //
  // `confidence` 同理，但只带 `'low'`：它是符号定位不可信的标记，缺省（`high`）时连字段
  // 都不写，好让下游 `HoverCached` / `HoverViewModel` 的「有无该字段」与「是否要提示」一一
  // 对应，不用在每一处判 `=== 'high'`。这条字段是 `low` 唯一能到达读者的通路。
  const facts = {
    kind: result.ctx.kind,
    signature: result.ctx.signature,
    ...(result.ctx.confidence === 'low' ? { confidence: 'low' as const } : {}),
  };
  // 模型点名的是术语 **id**（`01` §3.3 的注入块就是 `id: one_line`），渲染层要的是
  // `{term, oneLine, analogy}`。查不到的 id 静默跳过：模型偶尔会编一个表里没有的名字，
  // 那只是少一条脚注，不该让整层内容失败。
  const terms = glossaryEntries === undefined
    ? undefined
    : resolveTerms(parsed.terms, glossaryEntries);
  const termFacts = terms !== undefined && terms.length > 0 ? { terms } : {};
  // 真定义是**符号级**事实（与 `kind` / `signature` 同源），两层成功时都带上：
  // 极简卡只有 L0 时也要能画「定义」链接。`null` / 缺省都不产生键——「不知道定义在
  // 哪」只有一种形状，下游不必区分「没带」与「带了空值」。
  const definitionFacts = definition === undefined || definition === null ? {} : { definition };
  if (layer === 'L0') {
    const text = parsed.fields['text'];
    return typeof text === 'string' && text !== ''
      ? { l0: text, l1: null, kindLabel, ...facts, ...definitionFacts, ...termFacts }
      : { l0: null, l1: null };
  }
  const what = parsed.fields['what'] ?? '';
  const why = parsed.fields['why'] ?? '';
  if (what === '' || why === '') return { l0: null, l1: null };
  return { l0: null, l1: { what, why }, kindLabel, ...facts, ...definitionFacts, ...termFacts };
}

/**
 * 把模型给的术语 id 列表对照术语表，转成渲染层形态。
 *
 * 保持传入顺序（模型最先提到的最相关）而不按表顺序重排：`termFootnotes` 只截前 2 条，
 * 重排会让真正被讲解的那两个概念反而落选。同一 id 重复出现只保留第一次，避免同一条
 * 脚注占两个名额。
 */
function resolveTerms(
  ids: readonly string[],
  glossaryEntries: readonly GlossaryEntry[],
): { term: string; oneLine: string; analogy: string }[] {
  if (ids.length === 0) return [];
  const byId = new Map(glossaryEntries.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const out: { term: string; oneLine: string; analogy: string }[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    const entry = byId.get(id);
    if (entry === undefined) continue; // 表里没有：静默跳过，不抛错
    seen.add(id);
    out.push({ term: entry.term, oneLine: entry.one_line, analogy: entry.analogy });
  }
  return out;
}

/**
 * 解释器的**共享内部件**：syntax 懒初始化缓存、术语表缓存、配置快照、令牌读取。
 *
 * 抽成工厂只为一件事：面板的 L0/L1（`explain`）与 L2/L3（`explainDeep`）必须共用
 * 同一份 `SyntaxHandle`——tree-sitter 初始化要读 wasm 与运行库，各建一份既慢又费内存，
 * 而且两者对「初始化失败是否重试」的策略必须一致。`createHoverExplainer` 保持原签名，
 * 内部改成构造一份这个 runtime，行为逐条不变（`extension.ts:157` 的调用点无需改动）。
 *
 * **不放在模块级**：本函数返回的对象全部收在闭包里，随 `registerPanel` /
 * `registerHover` 的本次激活新建。`deactivate` 之后没人再持有它，下一次 `activate`
 * 拿不到旧缓存——不会跨激活泄漏（模块级缓存会）。
 */
type CreateLlmClient = (snapshot: HoverAiConfigSnapshot, token: string) => LlmClient;

interface ExplainerRuntime {
  createClient?: CreateLlmClient;
  ensureSyntax(): Promise<SyntaxHandle | null>;
  /**
   * 已经初始化成功的解析器；**没热身过就是 `null`**（不在这里等 Promise）。
   *
   * 只给跨文件调用方查找器用：它需要同步的 `SyntaxHandle` 去解析候选文件，而
   * `ensureSyntax` 是异步的、失败会被缓存。拿不到就不查（返回「没查成」），
   * 不改任何既有路径的行为。
   */
  currentSyntax(): SyntaxHandle | null;
  glossaryDeps(ref: SymbolRef): { glossary: GlossaryEntry[]; versions: ExplainDeps['versions'] };
  snapshot(): HoverAiConfigSnapshot;
  /** 读令牌；失败记 warn 后返回 null（与「没有令牌」同一出口，调用方都当不可用）。 */
  token(snapshot: HoverAiConfigSnapshot): Promise<string | null>;
}

export interface ExplainerOptions {
  getConfig(): HoverAiConfigSnapshot;
  getToken(snapshot: HoverAiConfigSnapshot): Promise<string | null>;
  createClient?: CreateLlmClient;
  extensionPath: string;
  logger: Logger;
  /**
   * 可选的共享 L0/L1 内容缓存（`hover` 与面板共用同一份 `MemoryLru<HoverCached>`）。
   *
   * 缺省时保持历史行为：每次 `explain` 都是真实网关请求，不读也不写任何镜像。
   * 传入时（面板路径）先按 `memoryKeyOf` 查这一层，命中直接返回、不发请求；未命中才打
   * 网关并把成功的那一层合并回镜像——于是「悬停已经拿到的 L0/L1，打开面板不再重发」。
   *
   * **为什么只有面板侧传它**：`hover` 的镜像读写已经在 `core/hover-state.ts` 的
   * `resolveContentHover` 里完成（它在调 `explain` 之前就查过、之后才 `set`）。
   * 若 `createHoverExplainer` 也包一层 memory，只是把同一次查询做两遍，没有收益，
   * 反而多一处可能与 core 口径漂移的写入点。所以 `hover` 侧**不**传，保持单一职责。
   */
  memory?: MemoryLike;
  /**
   * 配额护栏（`05` §7.2）。面板的四个请求入口（L0/L1、L2/L3、追问）都从本对象取它，
   * 于是「判定在发请求前、记账在请求真的发出后」只有一份接线。缺省不做额度判定。
   */
  budget?: BudgetGuard;
  /**
   * 阅读路径（`core/project/trail.ts`）：这次阅读里**当前符号之前**看过的位置。
   *
   * 只给追问（L4）用：`createFollowupRequester` 在拼 prompt 前按当前符号取一次快照。
   * 做成函数而不是快照，是因为路径在面板生命周期里一直在变、而本函数只建一次。
   * 缺省即「没有路径」，追问 prompt 与引入这一项之前逐字节相同。
   */
  trailFor?: (symbol: PanelSymbol) => readonly TrailStepForPrompt[];
  /**
   * tags 索引（`core/index/ctags.ts`），**可选**。悬停与面板的 L0–L3 共用这一份。
   *
   * 传入时 `extract` 会拿到它：`callees` 每条边带真实定义位置、跨文件限定名按
   * 「唯一命中」解析（`ExtractIndexDeps` 的说明）。缺省时与改造前逐字段相同
   * （`callers`/`callees` = null、`degraded.callers` = 'deferred'）。
   *
   * 为什么是**可选**且由调用方注入：这是「工作区有没有 `.codeindex`」这个事实，
   * 不是扩展的前提——多数工作区没有索引。加载、失败兜底、缓存由
   * `core/index/tags-source.ts` 的持有者负责（`src/core/**` 不碰 vscode，所以
   * 由 `extension.ts` 在 `activate` 里建一份共享实例传进来）。
   */
  tagIndex?: TagIndex;
  tagIndexFor?: (ref: SymbolRef) => TagIndex | undefined;
  /**
   * 跨文件调用方查找器的工厂，**可选**。
   *
   * 缺省时行为与本单落地前逐字段相同：不查跨文件，L2/L3 的「调用方」仍只来自同文件
   * 扫描（`degraded.callers = 'deferred'`，note 是「跨文件调用方未查」）。
   *
   * 为什么做成可注入的工厂而不是在 `createPanelExplainer` 里直接 import 实现：
   * `createDeepLayerRequester` 是测试里唯一能完全替换依赖的接缝
   * （`test/unit/deep-panel-wiring.test.ts` 不启动 VS Code）。生产装配给默认值
   * （`core/index/cross-file-callers.ts` 的 `createCrossFileCallerLookup`），单测用假
   * 工厂把它整个换掉，就不必为了测一处合并去搭真 tags 与真仓库。
   *
   * 形状是 `(self: SymbolContext) => CrossFileCallLookup`：查找器需要知道「当前符号
   * 是哪一份定义、在哪个文件」才能做唯一性门禁，而 `findCallers(name)` 只拿得到名字。
   */
  crossFileCallers?: (self: SymbolContext) => CrossFileCallLookup;
  /**
   * 「定义位置」探测开关，**可选**。缺省 `false`：不调 `probeDefinition`，L0/L1 prompt
   * 与 `degraded` 保持改造前逐字节不变。
   *
   * 打开后**每一层**都探测（L0 也要：极简卡首屏只有 L0，「定义」链接必须在首屏出现）。
   * 探测结果同时折进 `HoverCached.definition`，供卡片与符号块渲染可点的跳转。
   *
   * 为什么用布尔开关而不是直接在这里 import `probeDefinition`：`createL0L1Explainer`
   * 的单测在纯 Node 下跑，顶层的 `vscode` 是空桩；每层解释都调一个依赖
   * `executeDefinitionProvider` 的函数会多一次（桩里恒失败的）查询。由
   * `extension.ts` 在注册悬停/面板时打开它，生产路径才有这条能力，测试与 CLI 不受影响。
   */
  definitionLookup?: boolean;
  /**
   * 本文件所属模块的一句话角色（`{{module_role}}` 的值），**可选**。
   *
   * 缺省时 `ctx.moduleRole` 保持 `extract` 的 `null`，prompt 与 `content_key` 都与
   * 引入这一项之前逐字节相同。传入时角色既写进 L0/L1 的 user 段，也参与
   * `project_ctx_version` 派生（见 `core/prompt/version.ts`）。
   *
   * 为什么是回调而不是一次查表：地图在后台建，同一激活内会从「未就绪」变成「就绪」，
   * 每次解释时现查才能拿到最新值；做成快照会让先后的解释用不同的版本口径。
   */
  moduleRoleFor?: (ref: SymbolRef) => string | null;
}

function createExplainerRuntime(opts: ExplainerOptions): ExplainerRuntime {
  let syntaxPromise: Promise<SyntaxHandle> | null = null;
  let readySyntax: SyntaxHandle | null = null;
  let syntaxFallbackWarned = false;
  let glossaryCache: GlossaryEntry[] | null = null;
  let versionsCache: ExplainDeps['versions'] | null = null;

  const ensureSyntax = async (): Promise<SyntaxHandle | null> => {
    if (syntaxPromise === null) {
      syntaxPromise = initSyntax(opts.extensionPath);
    }
    try {
      const syntax = await syntaxPromise;
      if (syntax.usedFallback === true && !syntaxFallbackWarned) {
        // treesitter.ts 文件头：资源来自 node_modules 回退路径时调用方应打 warn。
        syntaxFallbackWarned = true;
        opts.logger.warn('hover.syntax-fallback', { baseDir: opts.extensionPath });
      }
      readySyntax = syntax;
      return syntax;
    } catch (err) {
      // 失败缓存：不重置 `syntaxPromise`，同一进程内不再重试（避免每次悬停都撞同一个错）。
      opts.logger.warn('hover.syntax-init-failed', { error: messageOf(err) });
      return null;
    }
  };

  const generalGlossary: GlossaryEntry[] = [];
  const generalVersions = { glossary: glossaryVersion(generalGlossary), projectCtx: PROJECT_CTX_VERSION };
  const glossaryDeps = (ref: SymbolRef): { glossary: GlossaryEntry[]; versions: ExplainDeps['versions'] } => {
    if (projectProfileFor(ref) === 'general') return { glossary: generalGlossary, versions: generalVersions };
    if (glossaryCache === null) {
      try {
        glossaryCache = loadGlossary(path.join(opts.extensionPath, 'data', 'glossary.json'));
      } catch (err) {
        // 术语表损坏不该让悬停恒空：降级成空表（`[]` 等价于「本次无术语」）。
        opts.logger.warn('hover.glossary-load-failed', { error: messageOf(err) });
        glossaryCache = [];
      }
    }
    versionsCache ??= { glossary: glossaryVersion(glossaryCache), projectCtx: PROJECT_CTX_VERSION };
    return { glossary: glossaryCache, versions: versionsCache };
  };

  return {
    ensureSyntax,
    createClient: opts.createClient,
    currentSyntax: () => readySyntax,
    glossaryDeps,
    snapshot: () => opts.getConfig(),
    token: async (snapshot) => {
      try {
        return await opts.getToken(snapshot);
      } catch (err) {
        opts.logger.warn('hover.token-read-failed', { error: messageOf(err) });
        return null;
      }
    },
  };
}

/**
 * 适配层：把 `core/explain.ts` 的五参 `explain()` 适配成 `HoverProviderDeps['explain']`
 * 的三参契约（`(ref, layer, signal) => Promise<HoverCached>`）。
 *
 * 三件事只在这里做：
 * 1. **取源码**：`resolveDocumentText(ref)`；取不到返回空内容（不抛错，见其注释）。
 * 2. **懒初始化 SyntaxHandle**：`initSyntax` 是 async 的，而 `registerHover` 必须在
 *    `activate` 的任何 `await` 之前完成，所以不能在注册时 await。这里缓存
 *    `syntaxPromise`，第一次真要发请求才初始化；失败也缓存成 rejected promise，
 *    同一进程内不反复重试（`await` 被 try/catch 包住，不会产生 unhandled rejection）。
 * 3. **装配 deps**：`LlmClient` 构造只存字段、不发请求（`client.ts:125`）；术语表与
 *    版本号读一次后缓存（`glossaryVersion` 由内容哈希派生，进程内不会变）。
 *
 * 失败一律 `logger.warn` 后返回 `{ l0: null, l1: null }`：**不打印 token 或 prompt**，
 * 让内容块降级成「标题 + 链接」，而不是让 provider 抛错（抛错在 UI 上是「无响应」）。
 *
 * 签名保持不变是刻意的：`extension.ts` 的 `registerHover`（不在本次改动的所有权内）
 * 依赖它。面板侧共用同一份内部件由 {@link createPanelExplainer} 负责。
 */
export interface L0L1ExplainerDeps {
  createClient?: CreateLlmClient;
  /** 取源码；返回 null 表示读不到（不在工作区 / 文件被删）。 */
  source(ref: SymbolRef): Promise<string | null>;
  /** 懒初始化的 tree-sitter 句柄；null 表示初始化失败。 */
  syntax(): Promise<SyntaxHandle | null>;
  glossary(ref: SymbolRef): { glossary: GlossaryEntry[]; versions: ExplainDeps['versions'] };
  getConfig(): HoverAiConfigSnapshot;
  getToken(snapshot: HoverAiConfigSnapshot): Promise<string | null>;
  logger: Logger;
  /**
   * 与悬停共享的 L0/L1 内容缓存。**可选**：缺省时这个入口逐条保持历史的
   * 「每次都是真实网关请求」行为；传入时先查、命中即返回、成功后合并回写。
   */
  memory?: MemoryLike;
  /** 测试注入缝；缺省即真实的 `core/explain.ts` 的 `explain`。 */
  explain?: typeof explain;
  /**
   * 配额护栏（`05` §7.2）。**判定点在缓存命中之后、发请求之前**：
   * - 缓存命中时直接返回，既不 `check` 也不 `record`——额度用完仍能看缓存；
   * - 未命中时 `check`，不允许就抛 `BudgetExhaustedError`（不记账）；
   * - 真正发起 `explain` 之后才 `record`（「真的发出去才记」）。
   * 缺省时不做额度判定（单测/旧调用方）。
   */
  budget?: BudgetGuard;
  /**
   * tags 索引，**可选**（与 `ExplainerOptions.tagIndex` 同一含义）。传入时
   * `ExplainDeps.tagIndex` 才会被填上，`extract` 才能给出带定义位置的调用边。
   */
  tagIndex?: TagIndex;
  tagIndexFor?: (ref: SymbolRef) => TagIndex | undefined;
  /**
   * 「定义位置」探测，**可选**（`definition.ts` 的 `probeDefinition`）。
   *
   * L0 与 L1 在确定要发请求时各调用一次（并发进行，不叠加到用户等待上），150ms 硬上限、
   * 失败静默。L0 也探测是因为极简卡首屏只有 L0；结果同时折进 `HoverCached.definition`
   * 供卡片渲染「定义」链接，进 prompt 的那部分是另一回事（`buildExplainPrompt` 只在
   * L1 渲染「定义位置」材料）。缺省时 `ExplainDeps.definitionProbe` 不出现，prompt 与
   * `degraded` 与改造前逐字节相同。
   * 做成依赖而不是在函数体里直接 import，是为了让 `createL0L1Explainer` 的单测
   * 不启动 VS Code 也能覆盖「探测结果如何进入 prompt」。
   */
  definitionProbeFor?: (ref: SymbolRef, signal: AbortSignal) => Promise<DefinitionProbe>;
  /** 所属模块的一句话角色；与 `ExplainerOptions.moduleRoleFor` 同一含义。 */
  moduleRoleFor?: (ref: SymbolRef) => string | null;
}

/**
 * L0/L1 请求器：`(ref, layer, signal) => Promise<HoverCached>`。
 *
 * 与 {@link createDeepLayerRequester} 同款——把 vscode 侧很难单测的东西（取源码、
 * 初始化 tree-sitter、读令牌）统统抽成窄依赖，测试用假 `source` / 假 `explain` 就能
 * 在纯 Node 下驱动「悬停先写镜像、面板命中不发请求」这条路径，**无需启动 VS Code**。
 * 真实的装配仍由 {@link createHoverExplainer} / {@link createPanelExplainer} 完成。
 *
 * `memory` 是「悬停与面板共享内容缓存」的落点：它按 `memoryKeyOf`（`relPath#word`）
 * 查到悬停写进去的那一层时直接返回，不打网关；未命中才发请求、成功后合并回同一份镜像。
 *
 * ## 第 4 个参数 `reuse`：持久缓存层复用画像抽取结果
 *
 * 持久缓存开启时（`persist-cache.ts` 的 `wrapExplainWithPersist`），`L0` 与 `L1` 是
 * 先后两次调用本函数，而包装层为每一层早已抽取过一次（构建画像查缓存）。包装层把
 * 「这次调用可以复用的预抽取结果」放进 `reuse.detail`，本函数原样转交给 `core/explain.ts`
 * 的 `deps.preExtracted`——`explain()` 会做身份与索引校验，满足才采用、否则自行抽取。
 *
 * `reuse` 是**单次调用的输入**，不是返回的信箱：解释器不负责在 L0 与 L1 之间携带它。
 * 跨调用携带由包装层自己维护（它知道这两次调用属于同一次悬停）。
 * 缺省（不传）时行为与改造前逐字节相同。
 */
export function createL0L1Explainer(
  deps: L0L1ExplainerDeps,
): (ref: SymbolRef, layer: 'L0' | 'L1', signal: AbortSignal, reuse?: PreExtractedContext) => Promise<HoverCached> {
  const run = deps.explain ?? explain;
  return async (ref, layer, signal, reuse): Promise<HoverCached> => {
    const empty: HoverCached = { l0: null, l1: null };
    const snapshot = deps.getConfig();
    const projectProfile = projectProfileFor(ref);
    const scopedRef = explanationRef(ref, snapshot);
    if (ref.cacheScope !== undefined && ref.cacheScope !== scopedRef.cacheScope) return empty;
    const key = memoryKeyOf(scopedRef);
    // 侧栏链接可能早于文件当前版本，命中内存前也要核对源码。
    const checkedSource = ref.documentUri !== undefined && deps.memory !== undefined
      ? await deps.source(ref)
      : undefined;
    if (checkedSource === null) return empty;
    // 共享镜像命中：悬停早已拿到的这一层，直接返回，**不打网关**。这是「打开同一符号
    // 的面板仍发 4 次请求」的修复点——面板的 L0/L1 与悬停读的是同一份 `memory`。
    // 额度用完也照样走这条：`05` §7.2 的「超限只允许缓存命中」就落在这里，命中缓存
    // 不判额度、不记账。
    if (deps.memory !== undefined) {
      const hit = layerFromMemory(deps.memory, key, layer);
      if (hit !== null) return hit;
    }

    // 额度判定：在查完缓存、真正要打网关之前。不允许就抛，**不记账**——请求没发出去。
    // 抛专门的 `BudgetExhaustedError` 而不是返回 `empty`：面板需要把它渲染成「额度用完」
    // 的可读原因，返回空内容会被面板当成普通失败。
    if (deps.budget !== undefined) {
      const verdict = deps.budget.check('interactive');
      if (!verdict.allowed) throw new BudgetExhaustedError(verdict);
    }

    const source = checkedSource ?? await deps.source(ref);
    if (source === null) return empty;
    const syntax = await deps.syntax();
    if (syntax === null) return empty;

    // **L0 与 L1 都探测**：极简卡首屏只有 L0，如果只在 L1 探测，「定义」这一行就要等
    // 用户第二次悬停才出现，而它恰恰是首屏最想看到的跳转目标。代价是每次真正发请求的
    // L0 会多一次 ≤150ms 的定义查询。它**与令牌/客户端准备并发**（两者先后启动、同时
    // 等待），但`await` 发生在 `run()` 之前，所以若命令真的挂满 150ms，这一层的首屏
    // 最多多等一个探测超时——这是「首屏就有定义」换来的确定代价，不是零成本。
    // 命中共享镜像时不会走到这里，重复悬停不为它多付。
    //
    // 用 `Promise.resolve().then(...)` 包一层：`probeDefinitionForRef` 虽然是 async，
    // 但同步抛错（例如桩里的 `Position` 冻结）会在这一行就炸掉整次解释；包一层后它
    // 变成一次普通的 rejected promise，与超时/空结果走同一个出口。
    //
    // `.catch` 必须挂在**创建处**，不能只在下面 `await` 的地方挂：中间还有两处提前
    // `return empty`（无令牌 / 已取消），那时这个 Promise 已经启动却没人再 await，
    // 一旦 reject 就是 unhandled rejection，会把扩展宿主日志刷脏。挂在这里保证它
    // 永远有处理者。
    const probeFor = deps.definitionProbeFor;
    const probePromise: Promise<DefinitionProbe> | null = probeFor !== undefined
      ? Promise.resolve()
        .then(() => probeFor(ref, signal))
        .catch((): DefinitionProbe => ({ definition: null, clangd: 'timeout' }))
      : null;

    const token = await deps.getToken(snapshot);
    if (token === null) return empty; // 正常路径由 decide() 的 hasToken 闸住，这里只是兜底
    if (signal.aborted || explanationRef(ref, deps.getConfig()).cacheScope !== scopedRef.cacheScope) return empty;

    const llm = deps.createClient?.(snapshot, token) ?? new LlmClient(snapshot.runtime, token);
    const { glossary, versions } = deps.glossary(ref);
    const tagIndex = deps.tagIndexFor?.(ref) ?? deps.tagIndex;
    // 探测失败/超时不抛：`probeDefinition` 自己保证返回一个合法的 `DefinitionProbe`；
    // 这里再兜一层，任何意外都按「没查到 + 超时」处理，绝不阻断本次解释。
    const definitionProbe = probePromise === null
      ? undefined
      : await probePromise.catch((): DefinitionProbe => ({ definition: null, clangd: 'timeout' }));
    const explainDeps: ExplainDeps = {
      syntax,
      client: llm,
      config: snapshot.runtime,
      logger: deps.logger,
      glossary,
      versions,
      projectProfile,
      ...(ref.documentUri !== undefined ? { explanationIdentity: key } : {}),
      // 只有注入时才带 `tagIndex` 键（与 `explain.ts` 的缺省语义一致：没有索引时
      // 对 `extract` 是"没传 index"，不是"传了一个 undefined"）。
      ...(tagIndex !== undefined ? { tagIndex } : {}),
      // 预抽取结果：按本次层级对应的档位（L0→brief，L1→full，与下面 `detail` 同一
      // 口径）放进该槽位。档位由 `layer` 决定而不是由调用方再传，避免「复用结果档位
      // 与本次 `opts.detail` 不一致」这种静默错误。`core/explain.ts` 还会再按 relPath +
      // 索引身份校验，不满足则不采用（它自行抽取，行为与改造前一致）。
      ...(reuse !== undefined ? { preExtracted: { [layer === 'L0' ? 'brief' : 'full']: reuse } } : {}),
      // 定义探测已在 L0/L1 都做过；缺省时不带这个键（`explain.ts` 据此保持改造前的
      // prompt 与 `degraded` 逐字节不变）。L0 的探测同样交给 prompt 层：`buildExplainPrompt`
      // 只在 L1 渲染「定义位置」材料，所以 L0 多带这一项不改变它的 prompt。
      ...(definitionProbe !== undefined ? { definitionProbe } : {}),
      // 所属模块角色：缺省时不带这个键，`ctx.moduleRole` 保持 `extract` 的 null，
      // prompt 与 key 都与改造前逐字节相同。
      ...(deps.moduleRoleFor !== undefined ? { moduleRoleFor: deps.moduleRoleFor } : {}),
    };

    // 到这里所有「发不出去」的前置条件都过了，这次 `run` 一定会走到网关（或在其内部
    // 因网关错误失败）。按 `budget.ts` 的语义「调用真的发出去了才记」，记账点放在这里，
    // 而不是 `check` 通过的那一刻——中间这几步（取源码/初始化解析器/读令牌）任一步失败
    // 都不会真的发请求，不该记。
    deps.budget?.record('interactive');

    let result: ExplainResult;
    try {
      result = await run(ref, source, explainDeps, {
        layer,
        // 与 cli.ts 的 `detail` 映射同一口径：L0 走 brief，L1 走 full。
        detail: layer === 'L0' ? 'brief' : 'full',
        dryRun: false,
        noCache: false,
        signal,
      });
    } catch (err) {
      // 契约要求：仅记符号名与错误消息，**绝不**记录 token 或 prompt。
      deps.logger.warn('hover.explain-failed', { symbol: ref.word ?? '', error: messageOf(err) });
      return empty;
    }
    // 探测结果只在三项都成立时才折成 `definition`：查到了位置、且宿主给了 `uri`。
    // 少了 `uri` 就画不成可点的链接，与其带一个 `path`/`line` 让下游猜 URI，不如按
    // 「不知道」处理（`probeDefinition` 的失败分支本来就不带 `uri` 键）。
    const probeDefinition = definitionProbe?.definition ?? null;
    const definition = probeDefinition === null || definitionProbe?.uri === undefined
      ? null
      : { path: probeDefinition.path, line: probeDefinition.line, uri: definitionProbe.uri };
    const converted = toHoverCached(result, layer, glossary, definition);
    // 成功的那一层合并回共享镜像（保留另一层；失败的层不写，避免冲掉旧值）。
    if (deps.memory !== undefined) mergeLayerIntoMemory(deps.memory, key, layer, converted);
    return converted;
  };
}

/**
 * 由一份 runtime 造出 L0/L1 的 `explain` 入口。`createHoverExplainer` 与
 * `createPanelExplainer` 都走它，逻辑只有一份（避免两处各改一半后口径漂移）。
 *
 * `memory` 可选：传入时（面板路径）先查、命中即返回、成功后合并回写，从而与悬停
 * 共享同一份 L0/L1 内容缓存；缺省时（悬停路径，其缓存由 core 自己管）逐条保持原行为。
 */
function makeL0L1Explainer(
  runtime: ExplainerRuntime,
  logger: Logger,
  memory?: MemoryLike,
  budget?: BudgetGuard,
  tagIndex?: TagIndex,
  tagIndexFor?: (ref: SymbolRef) => TagIndex | undefined,
  definitionLookup = false,
  moduleRoleFor?: (ref: SymbolRef) => string | null,
): ReturnType<typeof createL0L1Explainer> {
  return createL0L1Explainer({
    source: resolveDocumentText,
    syntax: runtime.ensureSyntax,
    glossary: runtime.glossaryDeps,
    getConfig: runtime.snapshot,
    getToken: runtime.token,
    createClient: runtime.createClient,
    logger,
    ...(memory !== undefined ? { memory } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(tagIndex !== undefined ? { tagIndex } : {}),
    ...(tagIndexFor !== undefined ? { tagIndexFor } : {}),
    ...(definitionLookup ? { definitionProbeFor: probeDefinitionForRef } : {}),
    ...(moduleRoleFor !== undefined ? { moduleRoleFor } : {}),
  });
}

/**
 * 生产路径的「定义位置」探测：`SymbolRef` → 打开中的文档 + 光标 → `probeDefinition`。
 *
 * 只认**已打开**的文档（`findOpenDocument`）：悬停/面板面对的就是编辑器里的这份
 * 内容，磁盘上那份可能落后。拿不到文档、拿不到工作区文件夹、或 clangd 不在场时
 * 返回 `unavailable` / 空结果——**不打开新文档**，也不抛错。
 *
 * `probeDefinition` 已把目标 `file:` URI 拼好（`DefinitionProbe.uri`），这里原样
 * 透传，不改写也不校验：拼 URI 需要工作区信息，是宿主的职责，core 只消费。
 */
async function probeDefinitionForRef(ref: SymbolRef, signal: AbortSignal): Promise<DefinitionProbe> {
  const document = findOpenDocument(ref);
  if (document === undefined) return { definition: null, clangd: 'unavailable' };
  // `SymbolRef.line` 是 1-based、`character` 是 0-based，与 vscode 的 `Position` 只差行号。
  const position = new vscode.Position(Math.max(0, ref.line - 1), Math.max(0, ref.character));
  if (vscode.workspace.getWorkspaceFolder(document.uri) === undefined) {
    return { definition: null, clangd: 'unavailable' };
  }
  return probeDefinition(document, position, signal);
}

export function createHoverExplainer(opts: ExplainerOptions): ReturnType<typeof createL0L1Explainer> {
  // 悬停的 L0/L1 请求器**不**包 memory（理由见 `ExplainerOptions.memory`），但 quota
  // 护栏必须有：否则悬停路径会绕开额度（面板有、悬停没有），等于护栏对最常用的入口失效。
  return makeL0L1Explainer(
    createExplainerRuntime(opts),
    opts.logger,
    undefined,
    opts.budget,
    opts.tagIndex,
    opts.tagIndexFor,
    opts.definitionLookup === true,
    opts.moduleRoleFor,
  );
}

/**
 * 面板的 L2/L3 请求器所需的依赖。每一项都是窄接口，测试可以完全替换掉：
 * 不发网络（假 `explainDeep`）、不碰 vscode（假 `source`）。真实的装配由
 * {@link createPanelExplainer} 完成。
 */
export interface DeepLayerDeps {
  createClient?: CreateLlmClient;
  /** 取源码；返回 null 表示读不到（不在工作区 / 文件被删）。 */
  source(ref: SymbolRef): Promise<string | null>;
  /** 懒初始化的 tree-sitter 句柄；null 表示初始化失败。 */
  syntax(): Promise<SyntaxHandle | null>;
  glossary(ref: SymbolRef): { glossary: GlossaryEntry[]; versions: ExplainDeps['versions'] };
  getConfig(): HoverAiConfigSnapshot;
  getToken(snapshot: HoverAiConfigSnapshot): Promise<string | null>;
  logger: Logger;
  /** 读者已看过的 L0/L1（`symbolId` 为键）。 */
  prev: PrevLayersStore;
  /** 测试注入缝；缺省即真实的 `core/explain-deep.ts`。 */
  explainDeep?: typeof explainDeep;
  /**
   * 配额护栏（`05` §7.2）。判定点在**取完源码/解析器/令牌之后、`explainDeep` 之前**；
   * 不允许时返回 `failed`（面板显示原因与重试），不发请求、不记账；允许后真正
   * 调用 `explainDeep` 时记账。缺省不做额度判定。
   */
  budget?: BudgetGuard;
  /** tags 索引，**可选**（与 `ExplainerOptions.tagIndex` 同一含义）。 */
  tagIndex?: TagIndex;
  tagIndexFor?: (ref: SymbolRef) => TagIndex | undefined;
  crossFileCallersFor?: (ref: SymbolRef) => DeepLayerDeps['crossFileCallers'];
  /**
   * 跨文件调用方查找器的工厂，**可选**（与 `ExplainerOptions.crossFileCallers` 同一形状）。
   *
   * 缺省即「不查跨文件」：`explainDeep` 里整段跳过，L2/L3 的调用方仍只来自同文件扫描，
   * `degraded.callers = 'deferred'`。存在的意义是把这层能力做成可替换的接缝——
   * 单测（`deep-panel-wiring.test.ts`）不启动 VS Code，也不搭真 tags 仓库。
   */
  crossFileCallers?: (self: SymbolContext) => CrossFileCallLookup;
}

/**
 * 面板 L2/L3 的请求器：`(symbol, layer, signal) => Promise<LayerState>`。
 *
 * 与 `createHoverExplainer` 的关键差异：**它把失败翻译成 `failed`，不返回空内容**。
 * `HoverCached` 的空值在悬停里是「降级成标题 + 链接」，但面板拿到 `null` 只能当失败，
 * 而**绝不能**返回 `skeleton`（webview 的呼吸灰条不会自己结束，见
 * `docs/notes/commander-open-issues.md` §34.3）。
 *
 * 错误分类交给 `deepFailureToLayerState`（纯函数）：`GatewayError` 用它的
 * `toUserMessage()`，`SymbolNotFoundError` 单独说明，其余给一句非空中文。
 * 日志只记层号与错误消息，**不记 prompt 全文或令牌**。
 */
export function createDeepLayerRequester(
  deps: DeepLayerDeps,
): (symbol: PanelSymbol, layer: 'L2' | 'L3', signal: AbortSignal) => Promise<LayerState> {
  const run = deps.explainDeep ?? explainDeep;

  return async (symbol, layer, signal): Promise<LayerState> => {
    const ref = symbolRefOf(symbol);

    const source = await deps.source(ref);
    if (source === null) {
      deps.logger.warn('panel.layer.sourceUnavailable', { layer, relPath: symbol.relPath });
      return { kind: 'failed', message: '读不到该文件的内容（可能不在当前工作区）' };
    }

    const syntax = await deps.syntax();
    if (syntax === null) {
      deps.logger.warn('panel.layer.syntaxUnavailable', { layer });
      return { kind: 'failed', message: '代码解析器初始化失败，无法抽取符号' };
    }

    const snapshot = deps.getConfig();
    const token = await deps.getToken(snapshot);
    if (token === null) {
      // 与 hover 不同，面板这里要说清「是缺令牌」而不是「生成失败」，因为面板没有
      // hover 的 `hasToken` 闸门会在请求前给出引导卡。
      deps.logger.warn('panel.layer.noToken', { layer });
      return { kind: 'failed', message: '未配置 AI 连接：运行「Hover AI: 配置 AI 连接」后重试' };
    }

    // 额度判定：所有「发不出去」的前置条件都过了，再判一次额度。不允许就返回 failed，
    // 原因文案与悬停卡片同源（`budgetBlockedMessage`），用户看到的是同一句话。
    // 这次失败是「额度」而不是「网关」，因此**不**走 `deepFailureToLayerState`。
    if (deps.budget !== undefined) {
      const verdict = deps.budget.check('interactive');
      if (!verdict.allowed) {
        deps.logger.warn('panel.layer.budgetBlocked', { layer, reason: verdict.reason ?? null });
        return { kind: 'failed', message: new BudgetExhaustedError(verdict).message };
      }
    }

    const { glossary, versions } = deps.glossary(ref);
    const tagIndex = deps.tagIndexFor?.(ref) ?? deps.tagIndex;
    const crossFileCallers = deps.crossFileCallersFor?.(ref) ?? deps.crossFileCallers;
    // 前置条件全部通过，`run` 一定会到达网关：记账点放在这里（「真的发出去才记」）。
    deps.budget?.record('interactive');
    let result: ExplainDeepResult;
    try {
      result = await run(
        ref,
        source,
        {
          syntax,
          client: deps.createClient?.(snapshot, token) ?? new LlmClient(snapshot.runtime, token),
          config: snapshot.runtime,
          logger: deps.logger,
          glossary,
          versions,
          projectProfile: projectProfileFor(ref),
          prev: deps.prev.get(panelExplanationKey(symbol, snapshot)),
          ...(tagIndex !== undefined ? { tagIndex } : {}),
          ...(crossFileCallers !== undefined ? { crossFileCallers } : {}),
        },
        { layer, signal },
      );
    } catch (err) {
      // 只记层号与错误消息（`explainDeep` 已单独记过 `llm.call ok:false` 的结构化字段）。
      deps.logger.warn('panel.layer.deepFailed', { layer, error: messageOf(err) });
      return deepFailureToLayerState(err);
    }

    const body = formatDeepFields(layer, result.fields, result.truncatedFields);
    if (body === null) {
      // 解析成功但一个字段都没有可展示内容：这是模型/解析口径的问题，不是「不支持」。
      deps.logger.warn('panel.layer.deepEmpty', { layer });
      return { kind: 'failed', message: '模型没有返回可展示的内容，请点「重试」' };
    }

    // 术语脚注。L2/L3 的 prompt 一直在要 `terms`（`core/prompt/deep.ts` 的模板里
    // 有 `"terms": [...]`），解析层也一直在读（`core/explain-deep.ts` 的
    // `parsed.terms`），只有这一处没接上——正文照常出现，术语段被静默丢掉。
    //
    // 为什么在这一层（`adapters.ts`）而不是 `formatDeepFields` 里拼：
    // 1. `formatDeepFields` 在 `src/core/` 下，签名里加术语就等于让它认识 glossary
    //    条目结构，把「字段排版」与「术语表查询」两件事耦在一起；
    // 2. 排版口径只允许有一份实现（`withTermFootnotes` / `termFootnotes`），它就在
    //    本文件下方，直接串联即可，不必再传一层参数。
    //
    // 为什么必须先判 `body === null`：`formatDeepFields` 用一个字段都没有时返回
    // `null` 作为「该失败」的信号；若先拼脚注再判空，`null` 会被模板字面量变成字符串
    // `"null"`，失败就悄悄变成了「正文写着 null、末尾挂着术语」的 content。
    //
    // 模型给的是术语 **id**（与 L0/L1 同一口径），`resolveTerms` 负责对照术语表换成
    // `{term, oneLine, analogy}`；查不到的 id 按既有口径静默跳过（见 `resolveTerms`
    // 注释：少一条脚注，不让整层内容失败）。`result.terms` 缺省/非数组时按空处理——
    // 测试里的假 `explainDeep` 只造 `fields`/`truncatedFields`，不该因此抛异常。
    const resolvedTerms = resolveTerms(Array.isArray(result.terms) ? result.terms : [], glossary);
    // `withTermFootnotes` 在术语为空/全部被裁光时**原样返回** body（逐字节相同），
    // 所以无术语的层与改前完全一致，零影响。
    const text = withTermFootnotes(body, resolvedTerms);

    deps.logger.info('panel.layer.deep', {
      layer,
      truncatedFields: result.truncatedFields.length,
      // 记术语条数（resolved 之后）：用来观察模型实际产出 `terms` 的频率，
      // 为空时说明 prompt 里那个字段没被模型填，修复走近乎无收益。
      terms: resolvedTerms.length,
    });
    // `truncated` 固定 false：截断说明已经写进 text 末尾（`formatDeepFields`），
    // 再置 true 会让 webview 额外追加一条「（内容过长，已截断）」，重复提示。
    return { kind: 'content', text, truncated: false };
  };
}

/**
 * 追问（L4）的符号抽取档位：与 `explain-deep.ts` 的 `DEEP_DETAIL` 取同一个值。
 *
 * 追问的 prompt 里要带函数体，读者问「为什么这么写」时需要看到实现；用 `'full'`
 * 才走 `04` §4.3 的四档截断拿到完整（截断后）的函数体。与 L2/L3 同档也意味着
 * 同一批符号在两层看到的 `code_body` 口径一致，读者不会在同一符号上读到两种长度。
 */
const FOLLOWUP_DETAIL = 'full' as const;

/**
 * L1 两段的固定标题（`what` / `why`）。
 *
 * 与 `core/render.ts` 的 `WHAT_PREFIX` / `WHY_PREFIX`（`'**做什么**：'` /
 * `'**为什么**：'`，未导出）同源：追问 prompt 只用「标题」不用正文，告诉模型
 * 读者已经看过 L1 的那两段。标题固定才能让 prompt 的「已看过」块稳定，模型
 * 不会以为读者看过一段并不存在的结构。
 */
const L1_SECTION_TITLES: readonly string[] = Object.freeze(['做什么', '为什么']);

/**
 * 阅读路径的来源 → 给模型看的中文说法。
 *
 * **唯一来源在 `core/project/anchor.ts`**（`ANCHOR_SOURCE_LABELS`）：同一个来源在阅读
 * 路径里和在追问锚点里必须叫同一个名字，否则模型会把「从悬停卡片打开」和「hover」
 * 当成两回事。原来这里自己有一份，`panel` 的文案已经漂移过（「从命令或链接打开」与
 * 「从讲解面板打开」），本次合并成一份。
 */
const TRAIL_FROM_LABELS: Readonly<Record<TrailFrom, string>> = ANCHOR_SOURCE_LABELS;

/** `langFromPath` 的 `lang` → prompt 的 `languageId` 标签（`prompt/followup.ts` 的 `LANGUAGE_LABELS` 认这套值）。 */
const LANGUAGE_ID_BY_LANG: Readonly<Record<'cpp' | 'c' | 'ets' | 'ts', string>> = Object.freeze({
  cpp: 'cpp',
  c: 'c',
  ets: 'arkts',
  ts: 'typescript',
});

/**
 * 按 `relPath` 的扩展名给出 `languageId`。
 *
 * 为什么不用 `document.languageId`：`PanelSymbol` 里没有它，而 `symbolRefOf` 又把
 * `languageId` 固定成空串（L0–L3 的抽取不读它）。追问 prompt 的「语言」行只用于给
 * 模型一个语言机制的提示，按扩展名判定（`04` §2.2.1，与缓存键同一口径）足够且确定。
 * 判定不出时给空串：`prompt/followup.ts` 会原样显示，不编造一个语言名。
 */
function languageIdOf(relPath: string): string {
  const lang = langFromPath(relPath);
  return lang === null ? '' : LANGUAGE_ID_BY_LANG[lang];
}

/** 追问请求器的依赖。每一项都是窄接口，测试可以整组替换（不启动 VS Code）。 */
export interface FollowupRequesterDeps {
  /** For a trusted, already-open anchor only; never resolve a model-provided path. */
  readingTools?: (symbol: PanelSymbol, enabled: () => boolean) => AgentTooling | undefined;

  createClient?: CreateLlmClient;
  /** 取源码；返回 null 表示读不到（不在工作区 / 文件被删）。 */
  source(ref: SymbolRef): Promise<string | null>;
  /** 懒初始化的 tree-sitter 句柄；null 表示初始化失败。 */
  syntax(): Promise<SyntaxHandle | null>;
  getConfig(): HoverAiConfigSnapshot;
  getToken(snapshot: HoverAiConfigSnapshot): Promise<string | null>;
  logger: Logger;
  /**
   * 读者已看过的 L0/L1（`symbolId` 为键）。追问 prompt 用它填「已看过的一层内容」，
   * 让模型不重复解释读者刚读过的内容。与 L2/L3 共用同一份 store（`createPanelExplainer`
   * 的 `prev`）——它就是「读者看到了什么」的唯一来源。
   */
  prev: PrevLayersStore;
  /** 测试注入缝；缺省即真实的 `core/followup.ts`。 */
  run?: typeof runFollowup;
  /** 测试注入缝；缺省即真实的 `core/parse/extract.ts`（与 explain 同口径）。 */
  extract?: typeof extractSymbol;
  /**
   * 配额护栏（`05` §7.2）。判定点在**符号抽取成功之后、`runFollowup` 之前**；不允许时
   * 抛 `BudgetExhaustedError`（面板错误条显示原因），不发请求。允许时在调用 `runFollowup`
   * 之前记一笔——`runFollowup` 自身有三条不碰网关的早退，见记账点注释。
   * 缺省不做额度判定。
   */
  budget?: BudgetGuard;
  /**
   * 阅读路径：这次阅读里，**当前符号之前**看过的位置（从早到晚）。
   *
   * 追问时用它让模型知道「我们正在研究哪条路径」，而不是把每个新符号当孤立对象解释
   * （见 `core/project/trail.ts`）。返回空数组即「没有路径或当前符号是起点」——此时
   * prompt 与加入这一项之前逐字节相同。
   *
   * 为什么是查询函数而不是快照：阅读路径在面板生命周期里一直在变（每次 `showSymbol`
   * 都会走一步），而 `createFollowupRequester` 只建一次。传函数让它每次追问都读到
   * 当时的值，不必在每次切符号时重建请求器。
   */
  trailFor?: (symbol: PanelSymbol) => readonly TrailStepForPrompt[];
}

/**
 * 面板追问的请求器：`(symbol, question, history, signal) => Promise<string>`。
 *
 * 与 {@link createDeepLayerRequester} 同构：把 vscode 侧难单测的取源码 / 初始化
 * tree-sitter / 读令牌抽成窄依赖，配置与日志由调用方注入；真正的编排（prompt 组装、
 * 跑题判定、网关调用、清洗截断）全在 `core/followup.ts` 的 `runFollowup`，这里只做
 * 「面板事实 → core 输入」的翻译。
 *
 * **失败一律抛异常，不返回空串**：`runFollowup` 已经把错误翻成可直接显示的中文
 * `failed.message`，这里原样抛出交给 `PanelController.ask` 的 `onRequestFailure`
 * ——那条路径会把消息推给 webview 的错误条。若在这里吞成空串，webview 会渲染出一行
 * 光秃秃的「AI：」，用户以为模型答了个哑谜。
 *
 * 取消（`AbortError`）单独透出：`runFollowup` 在 `signal.aborted` 时返回
 * `failed('已取消追问。')`，若原样抛成普通 Error，面板会把它当成一次「请求失败」
 * 弹错误条。这里在 abort 时改抛 `AbortError`，面板的 `failureMessage` 会把它归一
 * 成 `'aborted'` 且不显示错误（用户主动点「停止」，不该看到红色提示）。
 */
function symbolReadingTools(symbol: PanelSymbol, enabled: () => boolean): AgentTooling | undefined {
  if (!enabled() || !symbol.documentUri || symbol.character === undefined || symbol.documentVersion === undefined) return;
  const document = findOpenDocument(symbol);
  if (!document || document.uri.scheme !== 'file' || document.version !== symbol.documentVersion) return;
  const line = symbol.line - 1;
  if (line < 0 || line >= document.lineCount) return;
  const pos = new vscode.Position(line, symbol.character);
  const range = document.getWordRangeAtPosition(pos);
  if (!range || document.getText(range) !== symbol.name.split('::').at(-1)) return;
  return createReadingTools({ document, version: document.version, range, enabled });
}

export function createFollowupRequester(
  deps: FollowupRequesterDeps,
): (symbol: PanelSymbol, question: string, history: readonly ChatTurn[], signal: AbortSignal) => Promise<string> {
  const run = deps.run ?? runFollowup;
  const extract = deps.extract ?? extractSymbol;

  return async (symbol, question, history, signal): Promise<string> => {
    const ref = symbolRefOf(symbol);

    const source = await deps.source(ref);
    if (source === null) {
      deps.logger.warn('panel.followup.sourceUnavailable', { relPath: symbol.relPath });
      throw new Error('读不到该文件的内容（可能不在当前工作区）');
    }

    const syntax = await deps.syntax();
    if (syntax === null) {
      deps.logger.warn('panel.followup.syntaxUnavailable', {});
      throw new Error('代码解析器初始化失败，无法抽取符号');
    }

    const snapshot = deps.getConfig();
    const token = await deps.getToken(snapshot);
    if (token === null) {
      // 缺令牌要在发请求之前说清「去设置令牌」，不能落到泛化的「请求失败」。
      deps.logger.warn('panel.followup.noToken', {});
      throw new Error('未配置 AI 连接：运行「Hover AI: 配置 AI 连接」后重试');
    }

    const ctx = extract(source, ref.relPath, ref.line, {
      detail: FOLLOWUP_DETAIL,
      syntax,
      word: ref.word,
      ...(ref.documentUri !== undefined ? { character: ref.character } : {}),
    });
    if (ctx === null) {
      deps.logger.warn('panel.followup.symbolNotFound', { relPath: symbol.relPath, line: symbol.line });
      throw new Error('在当前位置没有找到可解释的符号，可能代码已经改动');
    }

    const prev = deps.prev.get(panelExplanationKey(symbol, snapshot));
    const symbolInput: FollowupSymbolInput = {
      name: ctx.name,
      kind: ctx.kind,
      relPath: ref.relPath,
      line: ref.line,
      // 列号进锚点段：同名重载可能落在同一行，只有 `line:character` 一起才能和人
      // 在编辑器里看到的位置对上（`prompt/followup.ts` 的 `anchorLocationLine`）。
      ...(symbol.character !== undefined ? { character: symbol.character } : {}),
      languageId: languageIdOf(ref.relPath),
      signature: ctx.signature,
      codeBody: ctx.codeBody,
      l0: prev.l0,
      // 只有读者确实看过 L1 时才给标题：没看过却写「做什么、为什么」会让模型以为
      // 它需要承接一段并不存在的解释。
      l1Titles: prev.l1 === null ? [] : L1_SECTION_TITLES,
      symbolId: symbol.symbolId,
    };

    // `history` 是面板的 `ChatTurn`（带时间戳与 bodyHash），core 只要问答对；
    // 最近的 N 轮由面板 `recentTurnsForPrompt` 先筛过，这里全量搬运，core 再兜底截断。
    const turns: FollowupTurn[] = history.map((turn) => ({ question: turn.question, answer: turn.answer }));

    // 额度判定：符号抽取已成功、马上要 `runFollowup`（它会真的打网关），此时判一次。
    // 不允许就抛 `BudgetExhaustedError`，由 `PanelController.ask` 的错误条显示中文原因；
    // 不记账（请求没发出去）。
    if (deps.budget !== undefined) {
      const verdict = deps.budget.check('interactive');
      if (!verdict.allowed) throw new BudgetExhaustedError(verdict);
    }

    // 记账点：单轮路径下 `runFollowup` 内部还有三条「不碰网关」的早退（已取消 / 空问题 /
    // 跑题），它们也会被这一行记上一笔——严格说这三条并没有把请求发出去。
    //
    // 开了追问工具后，**额度判定与记账都改到循环里每轮一次**（`agent.beforeCall`）：
    // 一次追问可能是 1–5 次真实网关调用，只在入口记一笔会少记中间轮次；更糟的是，
    // 只在入口 `check` 一次意味着「前几轮把额度用光、后面照发」——护栏对最贵的入口
    // 形同虚设。`beforeCall` 里做与单轮路径逐字相同的 check + record，循环收到
    // `BudgetExhaustedError` 就收口，中文消息（点名配置项与重置时间）原样给用户。
    // 此时入口这一行必须跳过，否则第一轮会被记两次。判定用与建造 toolkit 同一个
    // `followupTools` 快照值，两处不会漂移。
    if (hasSensitiveReadingMaterial(ref.relPath, [ctx.signature, ctx.codeBody].join('\n')))
      throw new Error('为保护隐私，含敏感文件名或疑似凭据的代码不会发送给 AI。');
    const enabled = () => deps.getConfig().followupTools && vscode.workspace.isTrusted === true
      && !(symbol.documentUri && !symbol.documentUri.startsWith('file:'))
      && !isDiffEditor();
    const anchored = snapshot.followupTools && enabled() ? (deps.readingTools ?? symbolReadingTools)(symbol, enabled) : undefined;

    const agent: AgentTooling | undefined = anchored
      ? {
        ...anchored,
        ...(deps.budget !== undefined
          ? {
            beforeCall: () => {
              const verdict = deps.budget!.check('interactive');
              if (!verdict.allowed) throw new BudgetExhaustedError(verdict);
              deps.budget!.record('interactive');
            },
          }
          : {}),
      }
      : undefined;
    if (agent === undefined) deps.budget?.record('interactive');

    // 阅读路径：只取**当前符号之前**的步骤，并把 `from` 翻成中文说法（prompt 是给
    // 模型读的，「fuzzy」不如「模糊跳转」清楚）。空数组时不传键，`runFollowup` 与
    // `buildFollowupPrompt` 都会落到「没有路径」的分支。
    const trail: FollowupTrailStep[] = (deps.trailFor?.(symbol) ?? []).map((step) => ({
      name: step.name,
      relPath: step.relPath,
      line: step.line,
      // 符号身份必须随步骤一起传下去：prompt 层用它做最后一层防御——若某一步
      // 就是当前符号，说明调用方把锚点误放进了历史，该步会被丢弃（问题 4）。
      // 不含 `symbolId` 的步骤不会被过滤，所以缺字段等价于「不知道，保留」。
      ...(step.symbolId !== undefined ? { symbolId: step.symbolId } : {}),
      ...(step.from !== undefined ? { from: TRAIL_FROM_LABELS[step.from as TrailFrom] ?? step.from } : {}),
    }));

    const result = await run(
      {
        symbol: symbolInput,
        question,
        history: turns,
        signal,
        ...(trail.length > 0 ? { trail } : {}),
        ...(agent !== undefined ? { agent } : {}),
      },
      {
        complete: (options) => (deps.createClient?.(snapshot, token) ?? new LlmClient(snapshot.runtime, token)).complete(options),
        systemPrefix: buildExplainSystem(projectProfileFor(ref)),
        logger: deps.logger,
        config: snapshot.runtime,
      },
    );

    if (result.kind === 'failed') {
      if (signal.aborted) {
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      // `runFollowup` 的契约保证 `failed.message` 是可直接显示的中文（不含堆栈 /
      // `ECONNRESET` / 源码路径），原样抛出即可，无需二次清洗。
      throw new Error(result.message);
    }
    // `ok` 与 `off-topic` 都是可以 `appendTurn` 的一轮回答：前者是模型作答，
    // 后者是一句把用户引回当前符号的话术。面板一视同仁。
    return result.answer;
  };
}

/**
 * 跨文件调用方查找器的默认装配（面板 L2/L3 用）。
 *
 * 三个前置任缺其一就返回 `undefined`（= 不注入 → `explainDeep` 整段跳过、行为与
 * 落地前逐字段相同）：
 * 1. 调用方没有传 `tagIndex`：没有定义索引就无法做唯一性门禁，裸名扫描会混桶；
 * 2. 宿主没有打开工作区文件夹：`relPath` 没有基准；
 * 3. 解析器还没初始化成功（`currentSyntax() === null`）：查找器需要同步解析候选文件。
 *
 * 第 3 条是惰性的代价：进程刚启动、第一次 L2/L3 请求时 `ensureSyntax` 才被调用，
 * 而它在本次请求**之后**才会把成功结果写进 `readySyntax`。因此第一次请求不查跨文件
 * （仍给同文件结果），从第二次起才有。这个顺序是**刻意的**：绝不在请求路径上
 * 为了一次可选增强去等解析器初始化（冷启 13 秒级的 clangd 就是反面教材）。
 *
 * 查找器内部按「定义文件 + 名字」缓存扫描结果，所以这里建一次实例即可，重复悬停
 * 不会重扫。
 *
 * 参数 `currentSyntax` 是「取当前已热身的解析器」的同步读取函数，而不是直接拿
 * `ExplainerRuntime`：这样单测可以不建 runtime、不启动 VS Code，直接注入一个假读取器
 * 来验证本函数的装配分支（见 `deep-panel-wiring.test.ts` 最后三条）。
 * 之所以导出，唯一理由也是可测性——生产调用点只有 `createPanelExplainer` 一处。
 */
export function buildCrossFileCallers(
  opts: ExplainerOptions,
  currentSyntax: () => SyntaxHandle | null,
): ((self: SymbolContext) => CrossFileCallLookup) | undefined {
  if (opts.tagIndex === undefined) return undefined;
  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null;
  if (workspaceRoot === null) return undefined;
  const tagIndex = opts.tagIndex;

  return (self: SymbolContext): CrossFileCallLookup => {
    const syntax = currentSyntax();
    if (syntax === null) {
      // 解析器没热身：如实返回「没查成」，不是「没有调用方」。
      return { findCallers: async () => null };
    }
    return createCrossFileCallerLookup({
      workspaceRoot,
      syntax,
      tagIndex,
      logger: opts.logger,
    })(self);
  };
}

/**
 * 面板的 L0/L1 与 L2/L3 两个请求入口，**共用同一份** syntax / 术语表 / 配置缓存。
 *
 * 为什么不是两个独立的 `createHoverExplainer`（现状）：那会让面板为 L2/L3 再初始化
 * 一份 tree-sitter，既慢又占内存；更重要的是「初始化失败是否重试」两处会不一致。
 * 这里两个入口都从同一个 `createExplainerRuntime` 出发。
 *
 * 与悬停的共享：调用方通过 `opts.memory` 传入**与 `hover` 同一份** `MemoryLru`，L0/L1
 * 就会先查这份镜像，命中直接返回——这是「悬停拿到 L0/L1 后，打开面板不再重发」的落点。
 * runtime（tree-sitter / 术语表）仍是本函数私有：两处共享内容缓存不代表共享解析器状态，
 * 各自的生命周期与「初始化失败是否重试」的取舍保持独立，互不干扰。
 */
export function createPanelExplainer(opts: ExplainerOptions): {
  explain: HoverProviderDeps['explain'];
  explainDeep: ReturnType<typeof createDeepLayerRequester>;
  /** 追问（L4）入口；与 L0–L3 共用同一份 runtime 与 `prev`（读者已看过的层）。 */
  followup: ReturnType<typeof createFollowupRequester>;
  /** 供调用方在 L0/L1 成功后写入「读者已看过」的内容（键为 `PanelSymbol.symbolId`）。 */
  prev: PrevLayersStore;
} {
  const runtime = createExplainerRuntime(opts);

  // L0/L1：复用与 `createHoverExplainer` 完全相同的逻辑，但共用本函数新建的 runtime。
  // 若调用方传了 `opts.memory`（与悬停共享的同一份镜像），这里会先查、命中即返回、
  // 成功后合并回写——因此「悬停已拿到的 L0/L1」在面板里不再触发第二次网关请求。
  const explain = makeL0L1Explainer(
    runtime,
    opts.logger,
    opts.memory,
    opts.budget,
    opts.tagIndex,
    opts.tagIndexFor,
    opts.definitionLookup === true,
    opts.moduleRoleFor,
  );

  // L2/L3 与 L0/L1 共用同一份 prev 缓存：前者读、后者在成功后写（写入由调用方完成，
  // 因为只有 `PanelDeps.requestLayer` 拿得到 `PanelSymbol.symbolId`）。
  const prev = createPrevLayersStore();

  // L2/L3：同一 runtime，外包一层「失败 → failed」的翻译。
  //
  // 跨文件调用方查找器在这里建**一次**（不是每次请求建一次）：它内部按「定义文件 +
  // 名字」缓存扫描结果，同一符号的重复悬停不会重扫。工作区根取**第一个**文件夹，
  // 与 `createTagIndexSource` / `relativePathOf` / `resolveDocumentText` 同一口径
  // （多根工作区里 `relPath` 的实际基准跟随同一个限制，这里不另立一套）。
  //
  // 解析器是懒初始化的（`ensureSyntax` 返回 Promise），而构造查找器需要同步的
  // `SyntaxHandle`：所以先用缓存 `syntax`（`runtime.ensureSyntax` 成功过一次才有值），
  // 没有就等第一次 L2/L3 请求成功解析之后，在下一次请求时建好——**不在请求路径上
  // 等初始化**，也不会让「解析器还没热身」变成一次扫描失败。
  const crossFileCallers = buildCrossFileCallers(opts, () => runtime.currentSyntax());
  const explainDeep = createDeepLayerRequester({
    source: resolveDocumentText,
    syntax: runtime.ensureSyntax,
    glossary: runtime.glossaryDeps,
    getConfig: runtime.snapshot,
    getToken: runtime.token,
    createClient: runtime.createClient,
    logger: opts.logger,
    prev,
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
    ...(opts.tagIndex !== undefined ? { tagIndex: opts.tagIndex } : {}),
    ...(opts.tagIndexFor !== undefined ? {
      tagIndexFor: opts.tagIndexFor,
      crossFileCallersFor: (ref: SymbolRef) => {
        const workspaceRoot = workspaceRootOf(ref);
        const tagIndex = opts.tagIndexFor?.(ref);
        const syntax = runtime.currentSyntax();
        if (workspaceRoot === undefined || tagIndex === undefined || syntax === null) return undefined;
        return createCrossFileCallerLookup({ workspaceRoot, tagIndex, syntax, logger: opts.logger });
      },
    } : {}),
    // 跨文件调用方的默认装配：只有同时有 tags 索引与解析器时才建。
    // 两者任一缺失 → 不传这个键 → `explainDeep` 整段跳过，行为与落地前逐字段相同。
    ...(crossFileCallers !== undefined ? { crossFileCallers } : {}),
  });

  // L4 追问：同一份 runtime（解析器 / 术语表无须重建）与同一份 `prev`。追问之所以
  // 复用 `prev` 而不是自己再存一份，是因为 `prev` 表达的是「读者此刻已经看到过什么」，
  // L0/L1 的写入点只有 `requestLayer`；追问读它，就不会重复解释读者刚读过的内容。
  const followup = createFollowupRequester({
    source: resolveDocumentText,
    syntax: runtime.ensureSyntax,
    getConfig: runtime.snapshot,
    getToken: runtime.token,
    createClient: runtime.createClient,
    logger: opts.logger,
    prev,
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
    ...(opts.trailFor !== undefined ? { trailFor: opts.trailFor } : {}),
  });

  return { explain, explainDeep, followup, prev };
}

/**
 * `PanelSymbol` → `SymbolRef`（纯函数）。
 *
 * 与 `extension.ts` 里 L0/L1 路径原先手写的对象**逐字段相同**，抽出来是为了让 L2/L3
 * 用同一份构造，避免两处分叉：
 * - `languageId: ''`：`explain()` / `explainDeep()` 的抽取都不读它；空串不会命中
 *   `decide()` 的语言白名单（那条只在 hover 路径上），也不影响抽取（见
 *   `core/cache/key.ts` 的 `'arkts' | 'typescript'` 口径说明）。
 * - `documentVersion: -1`：让 `resolveDocumentText` 的 `find(d.version === -1)` 落空、
 *   退回 `opened[0]`，即「当前打开的这份文件」。
 */
export function symbolRefOf(symbol: PanelSymbol): SymbolRef {
  return {
    relPath: symbol.relPath,
    ...(symbol.documentUri !== undefined ? { documentUri: symbol.documentUri } : {}),
    ...(symbol.documentRevision !== undefined ? { documentRevision: symbol.documentRevision } : {}),
    languageId: '',
    line: symbol.line,
    character: symbol.character ?? 0,
    word: symbol.name,
    documentVersion: symbol.documentVersion ?? -1,
  };
}

/** 错误 → 可进日志的一行消息（不展开对象，避免把敏感字段带出来）。 */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * `HoverCached` 的某一层 → 面板的 `LayerState`（纯函数，`node --test` 可覆盖）。
 *
 * 为什么要这个翻译：`createHoverExplainer` 返回的是 hover 用的 `HoverCached`
 * （`l0: string | null`、`l1: { what, why } | null`），而面板的层状态是
 * `LayerState`（`content` / `failed` / `skeleton` / `unsupported`）。两个结构不同，
 * 在 `extension.ts` 里直接拼会掺进判断逻辑，所以抽成纯函数放在适配层。
 *
 * 两条硬约束：
 * 1. **`text` 是纯文本，不是 markdown**。`media/panel.js` 用 `body.textContent = text`
 *    渲染（不解析 markdown），所以 L1 只拼 `what` 与 `why`、用换行分隔，
 *    **不能**加 `**是什么**` 这类标记——否则面板上会原样显示星号。
 * 2. `null` 一律翻成 `failed` 而不是空内容：空 `content` 在面板上是一块空白，
 *    用户分不清「还没有」与「失败了」；`failed` 会显示原因并可重试。
 *
 * 术语脚注（`cached.terms`）也拼进 `text`，而不是另开字段：`LayerState` 是面板协议，
 * 为脚注加字段要同时改 webview 的渲染分支；而 `.panel-content` 是
 * `white-space: pre-wrap`，换行与缩进原样保留，纯文本足以表达「术语 + 解释」。
 * 排版口径**只由 `core/render.ts` 的 `termFootnotes` 决定**（最多 2 条、每条 ≤26 字、
 * 超长整条丢弃），这里不重复实现——两处各写一份字数上限必然漂移。
 */
export function hoverCachedToLayerState(layer: 'L0' | 'L1', cached: HoverCached): LayerState {
  if (layer === 'L0') {
    return cached.l0 === null
      // 文案用用户看的档位名（`SECTION_TITLE`），不写内部层号：面板协议 key 仍是
      // L0/L1，但「L0 内容」这种话对用户没有意义（`panel-model.ts` 的 `SECTION_TITLE`
      // 已经承诺「内部编号不给用户看」）。同一句也会进 `layerPlainText` 的复制文本。
      ? { kind: 'failed', message: `未能生成「${SECTION_TITLE.L0}」（检查网关与令牌）` }
      : { kind: 'content', text: withTermFootnotes(cached.l0, cached.terms), truncated: false };
  }
  return cached.l1 === null
    ? { kind: 'failed', message: `未能生成「${SECTION_TITLE.L1}」（检查网关与令牌）` }
    : {
      kind: 'content',
      text: withTermFootnotes(`${cached.l1.what}\n\n${cached.l1.why}`, cached.terms),
      truncated: false,
    };
}

/**
 * 术语脚注的标题行。
 *
 * 用 `──　术语　──` 这种分隔线而不是只写「术语」：面板是 `textContent` 渲染，CSS 无法
 * 单独给文本节点里的某一行上色（那需要新的 DOM 结构，而 `LayerState` 协议不归这里改），
 * 所以「视觉区分」只能落在字符上。与悬停侧的 `$(info)` 图标同理：webview 不认主题图标。
 */
const TERMS_HEADER = '── 术语 ──';

/**
 * 正文 + 术语脚注（纯文本）。
 *
 * 无术语时**原样返回** `text`（逐字节相同）：`terms` 缺省是「这一层没有可标注的术语」
 * 的既有形态，若也拼一个空标题，所有无术语的层都会平白多两行。
 *
 * 形态：空行 → 分隔标题 → 每条一行、两空格缩进 + `· ` 前缀。缩进与 `·` 都是给纯文本
 * 读者的层级线索；不用 `- `：`panel.js` 不解析 markdown，`- ` 只会被读成一串符号。
 */
function withTermFootnotes(text: string, terms: HoverCached['terms']): string {
  if (terms === undefined || terms.length === 0) return text;
  const footnotes = termFootnotes(terms);
  if (footnotes.length === 0) return text;
  return `${text}\n\n${TERMS_HEADER}\n${footnotes.map((line) => `  · ${line}`).join('\n')}`;
}

/**
 * `(document, position, 锚点, SymbolRef)` → `PanelSymbol`（纯函数）。
 *
 * `symbolId` 口径（裁定 B）：`${relPath}|${qualName ?? ''}|${name}`，`qualName` 固定空串
 * （理由见 `core/panel-model.ts` 的 `panelSymbolOfRef`）。公式已抽到 core：命令层从
 * `command:` 链接参数还原符号时用的是同一个 `panelSymbolOfRef`，两处若各写一份，
 * 从链接打开与从光标打开会得到不同的 `symbolId`，切符号/归档判定随之错位。
 *
 * `bodyHash` 置 `null`：命令入口不查持久缓存，拿不到可靠的 `bodyHash`；给 `null` 时
 * `needsStaleBadge` 只在当前也为 `null` 时才不标注（保守，不误报「已变更」）。
 */
export function panelSymbolOf(
  _document: vscode.TextDocument,
  _position: vscode.Position,
  _anchor: AnchorInDocument,
  ref: SymbolRef,
  extra: { kind?: SymbolKind; signature?: string | null } = {},
): PanelSymbol {
  return panelSymbolOfRef({
    ...ref,
    kind: extra.kind,
    signature: extra.signature,
  });
}
