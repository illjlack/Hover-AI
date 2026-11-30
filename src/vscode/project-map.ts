/**
 * 「问项目」的 vscode 层：自然语言 → 模块 → 两三个入口，以及工作区地图的生命周期。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 一次「问项目」在做什么
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **本地检索**（`core/project/search.ts`）：把用户的一句话拆成中文 n-gram 与
 *    标识符，在倒排索引里找候选目录。这一路只能做字面匹配。
 * 2. **结构清单**（`core/project/prompt.ts` 的 `outlineTree`）：真实仓库上实测过，
 *    中文说法「图形子框架」在字面上只能命中 README 的中文段落，`foundation/graphic/
 *    graphic_2d` 的元数据全是英文，检索永远找不到它。所以额外给模型一份**完整的两层
 *    目录树**（实测 1952 字符），让它在树上认领用户说的那块。
 * 3. **模型挑选**（`core/project/prompt.ts`）：模型只能从两组候选的 id 里选，编造的
 *    id 一律丢弃——这是「不会跳到不存在的入口」的硬保证。
 * 4. **QuickPick + 跳转**：用户选一个入口，打开它（目录 → 打开其 README / 第一个
 *    构建目标；文件 → 直接打开）。用户的选择会被记为 `learned`，下次同一说法优先
 *    沿用。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 索引未完成时怎么办
 * ─────────────────────────────────────────────────────────────────────────
 * 地图扫描是后台的、可取消的（`core/project/service.ts` 分步执行）。用户随时可以
 * 按「问项目」：有地图就检索 + 结构树，没有地图就只用结构树（`outlineTree` 需要地图
 * 条目，此时退化为一句话提示「索引还在建，先按目录名问」）。扫描在后台继续，
 * **不阻塞**悬停、讲解、跳转等既有功能。
 *
 * 本文件属于 `src/vscode/**`，允许 import vscode。
 */

import * as vscode from 'vscode';

import { budgetBlockedMessage } from '../core/budget-port.ts';
import type { BudgetGuard } from '../core/budget-port.ts';
import type { LlmClient } from '../core/llm/client.ts';
import type { Logger } from '../core/log.ts';
import {
  buildProjectPrompt,
  candidateId,
  candidateIndex,
  outlineCandidates,
  drillOutline,
  parseProjectPicks,
} from '../core/project/prompt.ts';
import type { OutlineLine, ProjectAnswer } from '../core/project/prompt.ts';
import type { ProjectMapService, ProjectMapStatus } from '../core/project/service.ts';
import { ProjectMapService as ConcreteService } from '../core/project/service.ts';
import type { MapEntry } from '../core/project/types.ts';
import type { StatusBar } from './statusbar.ts';
import { relativePathOf } from './adapters.ts';

/** 送给模型的输出上限。答案是一段 JSON（3 个入口 + 职责 + 不确定项），700 token 留足余量。 */
const PROJECT_MAX_OUTPUT_TOKENS = 700;

/** 模型挑选的时限（含客户端自身重试）。超时降级到本地检索结果。 */
const PROJECT_MODEL_TIMEOUT_MS = 20_000;

/** 「问项目」主流程依赖（全部注入，便于不启动编辑器时测）。 */
export interface AskProjectDeps {
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  statusBar: Pick<StatusBar, 'set'>;
  /** 地图服务。`null` 表示当前工作区拿不到地图（没有打开文件夹等）。 */
  service: ProjectMapService | null;
  /**
   * 取一个可用的 `complete`。返回 `null` 表示没有 AI 连接——此时降级为
   * 「只显示本地检索结果」，不报错、不假装成功。
   */
  createComplete?: () => Promise<LlmClient['complete'] | null>;
  /** 配额护栏；缺省不做额度判定。 */
  budget?: BudgetGuard;
  /** 术语表（可选）：让「渲染节点」这类说法能借 `source_refs` 定位到模块。 */
  glossary?: readonly import('../core/prompt/glossary.ts').GlossaryEntry[];
  /** 项目概况（例如「OpenHarmony 源码，43 个子系统」）；没有就省略。 */
  projectShape?: string;
}

/** 「问项目」的结果，供测试与上层观察。 */
export interface AskProjectOutcome {
  /** 用户最终选中的条目（取消或没有候选时为 `null`）。 */
  chosen: MapEntry | null;
  /** 模型回答（未调模型或失败时为 `null`）。 */
  answer: ProjectAnswer | null;
  /** 本地检索命中的条数（未走本地检索时为 0）。 */
  localHits: number;
}

/** 失败路径的统一提示（状态栏 + 一条信息框）。 */
function notify(deps: AskProjectDeps, message: string): void {
  deps.statusBar.set('offline', message);
  void vscode.window.showInformationMessage(`Hover AI · ${message}`);
}

/** QuickPick 的一项。`entry` 是最终要打开的条目。 */
interface ProjectPickItem extends vscode.QuickPickItem {
  entry: MapEntry;
}

/**
 * 条目的「所属模块」提示：往上找最近的、自己有摘要的目录。
 *
 * 为什么不直接用 `entry.moduleId`：它取路径前三段（`scan.ts` 的 `moduleIdOf`），
 * 对 OpenHarmony 恰好是组件目录，但对普通 CMake 项目（`src/`、`lib/`、`app/`）
 * 得到的是毫无意义的前缀。而「最近的带摘要祖先」在任何布局下都成立：摘要来自
 * README / bundle，正是作者写下的「这块是什么」。
 *
 * 找不到就返回 `''`，不编一个占位。
 */
function ownerIndex(service: ProjectMapService | null): ReadonlySet<string> {
  const withSummary = new Set<string>();
  if (service === null) return withSummary;
  for (const candidate of service.entries) {
    if (candidate.kind === 'dir' && candidate.summary !== '') withSummary.add(candidate.path);
  }
  return withSummary;
}

/** 从已建好的「带摘要目录集合」往上找最近的祖先；没有返回 `''`。 */
function ownerOf(path: string, withSummary: ReadonlySet<string>): string {
  let dir = path.slice(0, path.lastIndexOf('/'));
  while (dir !== '') {
    if (withSummary.has(dir)) return dir;
    const at = dir.lastIndexOf('/');
    if (at <= 0) return '';
    dir = dir.slice(0, at);
  }
  return '';
}

/** 条目在界面上的副标题：路径 + 种类（深层文件再补一句「属于哪个模块」）。 */
function describeEntry(entry: MapEntry, withSummary: ReadonlySet<string>): string {
  const kind = entry.kind === 'dir' ? '目录' : entry.kind === 'bundle' ? '组件清单'
    : entry.kind === 'readme' ? 'README' : '构建目标';
  const owner = entry.kind === 'dir' ? '' : ownerOf(entry.path, withSummary);
  const suffix = owner === '' ? '' : ` · 属于 ${owner}`;
  const line = entry.line === undefined ? '' : ` 第 ${entry.line} 行`;
  return `${entry.path}${line} · ${kind}${suffix}`;
}

/** 把地图候选映射成 QuickPick 条目（摘要作为 detail 一行）。 */
function toPickItems(
  entries: readonly MapEntry[],
  answer: ProjectAnswer | null,
  withSummary: ReadonlySet<string> = new Set(),
): ProjectPickItem[] {
  const whys = new Map<string, string>();
  if (answer !== null) {
    for (const pick of answer.picks) whys.set(pick.id, pick.why);
  }
  return entries.map((entry) => ({
    label: entry.name !== '' ? entry.name : entry.path,
    description: describeEntry(entry, withSummary),
    detail: whys.get(candidateId(entry)) ?? (entry.summary !== '' ? entry.summary : undefined),
    entry,
  }));
}

/**
 * 把模型的整体结论挂到第一条候选的 `detail` 上。
 *
 * 为什么不做成独立的一行「说明项」：那会占掉一个可选中的位置，用户按回车就选中了
 * 一段说明文字。挂在第一条上则既可见、又不改变「选中的永远是真实入口」。
 *
 * 内容顺序刻意与「事实 / 推断 / 不确定」对齐：`scope` 是仓库里真实存在的路径
 * （事实），`responsibility` 是模型基于摘要的推断，`uncertain` 是它自己承认拿不准的。
 */
function attachAnswerSummary(items: ProjectPickItem[], answer: ProjectAnswer): void {
  const first = items[0];
  if (first === undefined) return;
  const lines: string[] = [];
  if (answer.scope !== '') lines.push(`范围：${answer.scope}`);
  if (answer.responsibility !== '') lines.push(answer.responsibility);
  if (answer.uncertain.length > 0) lines.push(`拿不准：${answer.uncertain.join('；')}`);
  if (lines.length === 0) return;
  const own = first.detail === undefined ? '' : `${first.detail}\n\n`;
  first.detail = `${own}${lines.join('\n')}`;
}

/**
 * 打开一个地图条目。
 *
 * - 目录 → 优先打开目录里的 README（作者写的职责说明，最值得先读）；没有就打开它的
 *   `bundle.json`；再没有就在资源管理器里聚焦该目录。
 * - 文件（README / bundle / 构建目标）→ 直接打开。
 *
 * 为什么目录不「展开文件树」：VS Code 没有稳定的「在资源管理器里展开并滚动到某目录」
 * API 能跨版本使用，而把文件写进编辑器区会把用户的布局打乱。README 是仓库作者自己
 * 推荐的入口，打开它比打开一个空编辑器更接近「从这里开始读」。
 */
async function openEntry(entry: MapEntry): Promise<void> {
  const dir = entry.kind === 'dir' ? entry.path : entry.path.slice(0, entry.path.lastIndexOf('/'));
  // 目录条目：在它下面找 README / bundle。用 `findFiles` 限定在该目录内（`relative` 已带前缀）。
  const candidates = [`${dir}/README.md`, `${dir}/README`, `${dir}/README.txt`, `${dir}/bundle.json`]
    .filter((path) => path !== '/README.md');
  for (const relPath of candidates) {
    const uri = uriForRelPath(relPath);
    if (uri === undefined) continue;
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.type & vscode.FileType.File) {
        const document = await vscode.workspace.openTextDocument(uri);
        await vscode.window.showTextDocument(document, { preview: false });
        return;
      }
    } catch {
      // 不存在就试下一个；这不是错误。
    }
  }
  if (entry.kind !== 'dir') {
    const uri = uriForRelPath(entry.path);
    if (uri !== undefined) {
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document, { preview: false });
      // 构建目标条目带行号：同一个 `BUILD.gn` 里可能有十几个目标，不跳行的话
      // 用户还得自己在文件里找那个名字。
      if (entry.line !== undefined && entry.line > 0) {
        const line = Math.min(entry.line - 1, Math.max(0, document.lineCount - 1));
        const position = new vscode.Position(line, 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
      return;
    }
  }
  // 没有任何可打开的文件：在资源管理器里聚焦该目录，让用户自己看。
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder !== undefined) {
    const uri = vscode.Uri.joinPath(folder.uri, ...dir.split('/').filter((segment) => segment !== ''));
    await vscode.commands.executeCommand('revealInExplorer', uri);
  }
}

/** 相对路径 → 工作区第一个文件夹里的 Uri。没有工作区或路径为空时返回 `undefined`。 */
function uriForRelPath(relPath: string): vscode.Uri | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder === undefined || relPath === '' || relPath.startsWith('/')) return undefined;
  const segments = relPath.split('/').filter((segment) => segment !== '');
  return segments.length === 0 ? folder.uri : vscode.Uri.joinPath(folder.uri, ...segments);
}

/**
 * 把模型选的 id 还原成条目。
 *
 * 白名单里既有检索命中，也有结构树展开的「纯目录」。结构树里那些没有地图条目的目录
 * 由 `outlineCandidates` 补成了空摘要 `dir` 条目——它们仍然可跳转，只是没有摘要。
 */
function entriesForPicks(answer: ProjectAnswer, allowed: ReadonlyMap<string, MapEntry>): MapEntry[] {
  const out: MapEntry[] = [];
  for (const pick of answer.picks) {
    const entry = allowed.get(pick.id);
    if (entry !== undefined) out.push(entry);
  }
  return out;
}

/**
 * 「问项目」主流程。
 *
 * 1. 取用户的一句话（QuickPick 输入框，也可以先选中一段文字直接带进来）。
 * 2. 有地图：本地检索 + 结构树 → 模型挑 2–3 个入口；模型不可用时直接列本地结果。
 *    没有地图：只用结构树（此时功能仍可用，只是候选少）。
 * 3. QuickPick 展示（模型选的排前面）。
 * 4. 用户选中 → 打开入口，把「这句话 = 这个目录」记进 `learned`。
 *
 * 任何失败都只写中文提示并降级，不抛异常。
 */
export async function askProject(
  deps: AskProjectDeps,
  options: { query?: string } = {},
): Promise<AskProjectOutcome> {
  const editor = vscode.window.activeTextEditor;
  const presetQuery = options.query ?? (editor === undefined ? '' : selectionOrWord(editor));
  const query = presetQuery.trim() !== ''
    ? presetQuery.trim()
    : await vscode.window.showInputBox({
      title: 'Hover AI · 问项目',
      prompt: '用一句话说自己想看哪一块，例如「图形子框架」「渲染节点这块」「处理请求的入口」',
      placeHolder: '想看什么？',
      ignoreFocusOut: true,
    });
  if (query === undefined || query.trim() === '') return { chosen: null, answer: null, localHits: 0 };
  const question = query.trim();

  const service = deps.service;
  if (service === null) {
    notify(deps, '当前没有打开的项目文件夹，无法建立项目地图。');
    return { chosen: null, answer: null, localHits: 0 };
  }

  // 第一次问项目时地图可能还在后台扫。**等它扫完**，而不是把用户打发走：
  // 扫描是分步的（`core/project/service.ts`），等待期间编辑器照常可用，进度条
  // 也走得动。只有用户主动取消才放弃。
  if (!service.ready && service.scanning) {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Hover AI · 正在建立项目地图', cancellable: true },
      async (progress, token) => {
        const abort = new AbortController();
        token.onCancellationRequested(() => abort.abort());
        await service.whenIdle(abort.signal);
        progress.report({ message: '完成' });
      },
    );
    if (!service.ready) {
      notify(deps, '项目地图没能建起来（可能是工作区太大或读取失败），请在输出通道查看日志。');
      return { chosen: null, answer: null, localHits: 0 };
    }
  }

  // 本地检索 + 结构树。没有地图时 `search` 返回空结果，结构树也为空——此时给出
  // 「索引还在建」的明确提示，而不是一个空 QuickPick。
  const search = service.ready
    ? service.search(question, { glossary: deps.glossary })
    : { query: question, entries: [], considered: 0, dropped: 0 };
  const outcome: AskProjectOutcome = { chosen: null, answer: null, localHits: search.entries.length };
  if (!service.ready) {
    notify(deps, '项目地图还在建立中，稍等片刻再问一次。');
    return outcome;
  }

  // 结构树：两层全景 + 按检索命中数多展开一层。下钻是「用户说的那块到底叫什么」
  // 的关键——实测「图形子框架」的两层树里根本没有 `graphic_2d`，模型只能凭目录名猜。
  const drill = drillOutline(service.entries, search);
  const outline = drill.lines;
  const outlineEntries = outlineCandidates(outline);
  // 白名单 = 检索命中 ∪ 结构树展开的目录。模型只能从这些 id 里选。
  const allowed = candidateIndex([...search.entries, ...outlineEntries]);

  const answer = await pickWithModel(deps, question, search, outline, outlineEntries, drill.roots);
  outcome.answer = answer;

  // 排序：模型选的在前（按模型给的顺序），其余是本检索结果。
  const ordered = answer === null ? [...search.entries] : [
    ...entriesForPicks(answer, allowed),
    ...search.entries.filter((entry) => !answer.picks.some((pick) => pick.id === candidateId(entry))),
  ];
  const seen = new Set<string>();
  const unique = ordered.filter((entry) => {
    const id = candidateId(entry);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  if (unique.length === 0) {
    notify(deps, '没有找到相关的目录。换一种说法，或先在资源管理器里确认项目已经打开。');
    return outcome;
  }

  const items = toPickItems(unique, answer, ownerIndex(service));
  // 模型的职责判断与不确定点**不能塞进 placeHolder**：它会被截断，而且用户一敲
  // 键盘做筛选就消失。放进 QuickPick 的 `detail`（支持多行、可滚动）挂到第一条
  // 上——用户往下翻时它仍然在，读到的也是原句。
  if (answer !== null) attachAnswerSummary(items, answer);
  const picked = await vscode.window.showQuickPick(items, {
    title: answer === null ? 'Hover AI · 项目入口' : `Hover AI · ${answer.module !== '' ? answer.module : '相关模块'}`,
    placeHolder: answer === null
      ? `「${question}」的本地检索结果`
      : `「${question}」· ${unique.length} 个候选`,
    matchOnDescription: true,
    matchOnDetail: true,
    ignoreFocusOut: true,
  });
  if (picked === undefined) return outcome;

  // 用户确认了这个说法对应这个目录：记下来，下次同一说法优先沿用。
  service.learn(question, picked.entry.path);
  deps.logger.info('command.askProject.goto', {
    queryChars: question.length,
    path: picked.entry.path,
    kind: picked.entry.kind,
    modelPicks: answer?.picks.length ?? 0,
  });
  try {
    await openEntry(picked.entry);
  } catch (err) {
    deps.logger.warn('command.askProject.open-failed', {
      path: picked.entry.path,
      error: err instanceof Error ? err.message : 'unknown',
    });
    notify(deps, '打开这个入口失败，文件可能已被移动或删除。');
  }
  outcome.chosen = picked.entry;
  return outcome;
}

/** 选区全文或光标处的词（与 `fuzzy.ts` 同口径：空选区取光标词）。 */
function selectionOrWord(editor: vscode.TextEditor): string {
  if (!editor.selection.isEmpty) return editor.document.getText(editor.selection);
  const range = editor.document.getWordRangeAtPosition(editor.selection.active, WORD_FOR_PROJECT);
  return range === undefined ? '' : editor.document.getText(range);
}

/** 光标取词用的正则：含中文，因为用户可能把光标放在中文注释里的词上。 */
const WORD_FOR_PROJECT = /[A-Za-z0-9_㐀-鿿]+/u;

/**
 * 调一次模型做挑选。
 *
 * 任何失败（没有 AI 连接、额度用完、网关错误、模型输出无有效 id）都返回 `null`，
 * 调用方据此只显示本地检索结果。**不弹第二个对话框**：`null` 的语义是「没有模型
 * 意见」，不是「失败」，提示已经在下面的 `notify` 里给过了。
 */
async function pickWithModel(
  deps: AskProjectDeps,
  query: string,
  search: import('../core/project/types.ts').MapSearchResult,
  outline: readonly OutlineLine[],
  outlineEntries: readonly MapEntry[],
  outlineRoots: readonly string[] = [],
): Promise<ProjectAnswer | null> {
  if (deps.createComplete === undefined) return null;
  let complete: LlmClient['complete'] | null;
  try {
    complete = await deps.createComplete();
  } catch (err) {
    deps.logger.warn('command.askProject.token-failed', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    return null;
  }
  if (complete === null) {
    deps.logger.info('command.askProject.no-ai', {});
    return null;
  }
  if (deps.budget !== undefined) {
    const verdict = deps.budget.check('interactive');
    if (!verdict.allowed) {
      notify(deps, budgetBlockedMessage(verdict));
      return null;
    }
  }

  const prompt = buildProjectPrompt({
    query,
    search,
    outline,
    outlineRoots,
    projectShape: deps.projectShape,
    learned: learnedEntries(deps.service),
  });
  const allowed = candidateIndex([...search.entries, ...outlineEntries]);

  let raw: string;
  try {
    deps.budget?.record('interactive');
    const result = await complete({
      messages: [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      layerId: 'L4',
      maxTokens: PROJECT_MAX_OUTPUT_TOKENS,
      temperature: 0,
      jsonMode: true,
      signal: AbortSignal.timeout(PROJECT_MODEL_TIMEOUT_MS),
    });
    raw = result.text;
  } catch (err) {
    deps.logger.warn('command.askProject.model-failed', {
      error: err instanceof Error ? err.message : 'unknown',
    });
    notify(deps, 'AI 挑选失败，已改用本地检索结果。');
    return null;
  }

  const answer = parseProjectPicks(raw, allowed);
  if (answer === null) {
    deps.logger.warn('command.askProject.unparsable', { rawChars: raw.length });
    notify(deps, 'AI 没有返回可用的入口，已改用本地检索结果。');
    return null;
  }
  deps.logger.info('command.askProject.modelPicks', {
    picks: answer.picks.length,
    uncertain: answer.uncertain.length,
    listed: prompt.meta.listed,
    outlineListed: prompt.meta.outlineListed,
    drilled: prompt.meta.drilled.length,
  });
  return answer;
}

/**
 * 把 `learned` 里的路径还原成地图条目（给 prompt 用）。
 *
 * `learned` 存的是「说法 → 路径」；prompt 需要摘要与种类，所以要回到地图里查。
 * 查不到的路径直接跳过——`pruneLearned` 会定期清掉它们，这里不额外处理。
 */
function learnedEntries(service: ProjectMapService | null): MapEntry[] {
  if (service === null) return [];
  const byPath = new Map<string, MapEntry>();
  for (const entry of service.entries) {
    if (entry.kind === 'dir' && !byPath.has(entry.path)) byPath.set(entry.path, entry);
  }
  const out: MapEntry[] = [];
  for (const paths of service.learnedMap.values()) {
    for (const path of paths) {
      const entry = byPath.get(path);
      if (entry !== undefined && !out.includes(entry)) out.push(entry);
    }
  }
  return out.slice(0, 5);
}

/* ------------------------------------------------------------------ */
/* 地图的进程级持有                                                   */
/* ------------------------------------------------------------------ */

/**
 * 一个工作区一个地图服务。键是工作区根的 `fsPath`。
 *
 * 为什么放模块级 Map 而不是 `ExtensionState`：地图是**纯缓存**，跨激活重建的代价只是
 * 重新读盘（几十毫秒）；而 `ExtensionState` 在 `deactivate` 时整份丢弃，地图服务跟着
 * 丢掉后重新读盘即可，语义一致。保留进程级 Map 让「关掉再打开同一工作区」能直接复用
 * 已加载的索引（18 万条目建索引 0.9s）。
 */
const services = new Map<string, ProjectMapService>();

/** 取（或创建）某个工作区的地图服务。`cacheFile` 由调用方给出（`<globalStorage>/project-map-<hash>.json`）。 */
export function projectMapServiceFor(
  root: string,
  cacheFile: string,
  options: { onProgress?: (status: ProjectMapStatus) => void } = {},
): ProjectMapService {
  const existing = services.get(root);
  if (existing !== undefined) return existing;
  const service = new ConcreteService({ root, file: cacheFile, onProgress: options.onProgress });
  services.set(root, service);
  return service;
}

/** 当前工作区根（第一个文件夹）。多根工作区只服务第一个，与既有索引口径一致。 */
export function workspaceRootForMap(): string | null {
  const folders = vscode.workspace.workspaceFolders;
  if (folders === undefined || folders.length === 0 || folders[0] === undefined) return null;
  return folders[0].uri.fsPath;
}

/** `relativePathOf` 的薄封装：把当前编辑器文件转成地图里的相对路径。 */
export function activeRelativePath(): string | null {
  const editor = vscode.window.activeTextEditor;
  if (editor === undefined) return null;
  return relativePathOf(editor.document.uri);
}

/** 清空进程级缓存（`deactivate` / 测试用）。 */
export function resetProjectMapServices(): void {
  services.clear();
}
