import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import * as vscode from 'vscode';
import type { CallGroup, CallSectionState, CallSite, PanelSymbol } from '../core/panel-model.ts';
import type { CodeAnalysisInput } from '../core/code-analysis.ts';
import { langFromPath } from '../core/cache/key.ts';
import { findSymbolAt, type RawSymbol } from '../core/parse/cpp.ts';
import type { SyntaxHandle } from '../core/parse/treesitter.ts';
import { relativePathOf, resolveDocumentText, symbolRefOf, workspaceDocumentUri } from './adapters.ts';
import { CLANGD_EXTENSION_ID, clangdActive, workspaceHasCompileDatabase } from './definition.ts';

type CallTarget = Pick<vscode.CallHierarchyItem, 'name' | 'uri' | 'selectionRange'>;
interface SourceSnapshot { document: vscode.TextDocument; version: number }
interface OutgoingGroup {
  to: CallTarget;
  fromUri: vscode.Uri;
  fromRanges: vscode.Range[];
  callerSnapshot?: SourceSnapshot;
  definitionSnapshot?: SourceSnapshot;
}

export interface CallLocation {
  uri: vscode.Uri;
  range: vscode.Range;
  snapshot?: SourceSnapshot;
  definition?: {
    scope: vscode.Uri;
    target: CallTarget;
    snapshot?: SourceSnapshot;
  };
}

export interface CallRelationships {
  /**
   * 本次查询实际命中的符号（clangd 解析出的 `target`）。
   *
   * 为什么结果必须自带主体：调用图原来从 `panel.state.symbol` 反推中心，而查询可能
   * 来自编辑器选区里的**另一个**符号，于是图中心是 A、边却来自 B。身份随结果一起
   * 回来，调用方就再也拿不到「别处的主体」。`unavailable()` 不填它——没有可确认的
   * 主体时不该造图。
   */
  subject?: CallSubject;
  incoming: CallSectionState;
  outgoing: CallSectionState;
  locations: ReadonlyMap<string, CallLocation>;
}

/** 查询来源：侧栏符号（`state.symbol`）还是编辑器选区（代码分析）。 */
export type CallQuerySource = 'panel' | 'code-analysis';

/** 一次调用查询的主体身份。与 `PanelSymbol` 的 `symbolId` 同公式，便于比较。 */
export interface CallSubject {
  symbolId: string;
  name: string;
  /** 相对工作区根的路径。 */
  relPath: string;
  /** 1-based 行号。 */
  line: number;
  /** 0-based 列号。 */
  character: number;
  /** 这个主体是怎么被查到的。 */
  source: CallQuerySource;
  kind?: string;
}

/**
 * 由语言服务返回的 `CallHierarchyItem` 构造主体（纯函数，便于单测）。
 *
 * 用**语言服务解析出的** `target` 而不是用户输入的坐标：同名重载时，图与调用列表
 * 必须与语言服务口径一致，否则图中心是「用户以为的那个」，边是「服务解析到的那个」，
 * 又回到缺陷本身。
 *
 * 三处防御，任何一处不成立都返回 `undefined`（调用方据此不画图，而不是画一个
 * 「名字空、位置 0」的中心）：
 * - 名字：`item.name` 优先，退回调用方给的名称；
 * - 位置：`selectionRange`（真正的符号名所在）→ `range` → 调用方查询所用的位置；
 *   语言服务在部分场景只给 `range`，甚至什么都不给（测试里的最小假件就是这样）。
 */
export function callSubjectOf(
  item: { uri: vscode.Uri; name?: string; kind?: vscode.SymbolKind; selectionRange?: vscode.Range; range?: vscode.Range },
  source: CallQuerySource,
  fallback: { name?: string; line: number; character: number },
): CallSubject | undefined {
  const name = item.name ?? fallback.name ?? '';
  if (name === '') return undefined;
  const focus = item.selectionRange ?? item.range;
  const line = focus === undefined ? fallback.line : focus.start.line + 1;
  const character = focus === undefined ? fallback.character : focus.start.character;
  const relPath = relativePathOf(item.uri);
  return {
    symbolId: JSON.stringify([item.uri.toString(), line, character, name]),
    name,
    relPath,
    line,
    character,
    source,
    ...(item.kind === undefined ? {} : { kind: callHierarchyKindLabel(item.kind) }),
  };
}

/** `vscode.SymbolKind` → 与 `PanelSymbol.kind` 同值域的字符串。 */
function callHierarchyKindLabel(kind: vscode.SymbolKind): string {
  const map: Record<number, string> = {
    [vscode.SymbolKind.Function]: 'function',
    [vscode.SymbolKind.Method]: 'method',
    [vscode.SymbolKind.Constructor]: 'method',
    [vscode.SymbolKind.Class]: 'class',
    [vscode.SymbolKind.Struct]: 'struct',
    [vscode.SymbolKind.Interface]: 'interface',
    [vscode.SymbolKind.Namespace]: 'namespace',
  };
  return map[kind] ?? 'symbol';
}

/** Scope both the selected declaration and its callers to the same build project. */
function isWithin(root: vscode.Uri, file: vscode.Uri): boolean {
  if (root.scheme !== file.scheme || root.authority !== file.authority) return false;
  return isPathWithin(root.fsPath, file.fsPath);
}

function isPathWithin(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

export async function buildProjectOf(uri: vscode.Uri, workspace: vscode.Uri, signal: AbortSignal): Promise<vscode.Uri> {
  let folder = uri.with({ path: path.posix.dirname(uri.path) });
  while (isWithin(workspace, folder)) {
    signal.throwIfAborted();
    try {
      const cmake = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder, 'CMakeLists.txt'));
      // Subdirectories containing only add_library/add_subdirectory share the enclosing project.
      if (/^\s*project\s*\(/im.test(new TextDecoder().decode(cmake))) return folder;
    } catch {
      // This directory has no readable CMake file. Continue up to the workspace root.
    }
    const parent = path.posix.dirname(folder.path);
    if (parent === folder.path) break;
    folder = folder.with({ path: parent });
  }
  return workspace;
}

function unavailable(message: string): CallRelationships {
  const state = { kind: 'message', message } as const;
  return { incoming: state, outgoing: state, locations: new Map() };
}

function unqualifiedName(name: string): string {
  return name.slice(name.lastIndexOf('::') < 0 ? 0 : name.lastIndexOf('::') + 2);
}

function callTokenAt(tree: NonNullable<ReturnType<SyntaxHandle['parse']>>, position: vscode.Position): boolean {
  const token = tree.rootNode.descendantForPosition({ row: position.line, column: position.character });
  for (let node = token; node !== null; node = node.parent) {
    if (node.type !== 'call_expression' && node.type !== 'new_expression') continue;
    const callee = node.childForFieldName(node.type === 'new_expression' ? 'type' : 'function');
    return token !== null && callee !== null && token.startIndex >= callee.startIndex && token.endIndex <= callee.endIndex;
  }
  return false;
}

async function verifyOutgoingSites(
  caller: vscode.CallHierarchyItem,
  outgoing: readonly vscode.CallHierarchyOutgoingCall[],
  root: vscode.Uri,
  getSyntax: () => Promise<SyntaxHandle | null>,
  signal: AbortSignal,
): Promise<OutgoingGroup[] | null> {
  if (outgoing.length === 0) return [];
  const syntax = await getSyntax();
  signal.throwIfAborted();
  if (syntax === null) return null;
  const document = await vscode.workspace.openTextDocument(caller.uri);
  signal.throwIfAborted();
  const version = document.version;
  const tree = syntax.parse(document.getText(), caller.uri.fsPath);
  if (tree === null) return null;
  const candidates = new Map<string, { range: vscode.Range; name: string }>();
  try {
    for (const { to, fromRanges } of outgoing) {
      if (!isWithin(root, to.uri)) continue;
      const name = unqualifiedName(to.name);
      for (const range of fromRanges) {
        if (!caller.range.contains(range) || !document.validateRange(range).isEqual(range)) continue;
        // A merged clangd index can attach coordinates from another CMake project to this item.
        if (unqualifiedName(document.getText(range).trim()) !== name || !callTokenAt(tree, range.start)) continue;
        candidates.set(JSON.stringify([range.start.line, range.start.character, name]), { range, name });
      }
    }
  } finally {
    tree.delete();
  }

  // Resolve each surviving coordinate against the actual source. The call-site symbol is
  // authoritative when an index offers other overloads or an identically named target.
  const sites = [...candidates.values()];
  const groups = new Map<string, { to: vscode.CallHierarchyItem; fromRanges: vscode.Range[] }>();
  for (let start = 0; start < sites.length; start += 8) {
    signal.throwIfAborted();
    const batch = await Promise.all(sites.slice(start, start + 8).map(async ({ range, name }) => {
      const prepared = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
        'vscode.prepareCallHierarchy', caller.uri, range.start,
      );
      const matched = (prepared ?? []).filter((target) =>
        isWithin(root, target.uri) && unqualifiedName(target.name) === name,
      );
      return matched.length === 1 ? { to: matched[0], range } : null;
    }));
    for (const match of batch) {
      if (match === null || match.to === undefined) continue;
      const { to, range } = match;
      const key = JSON.stringify([to.uri.toString(), to.selectionRange.start.line, to.selectionRange.start.character]);
      const group = groups.get(key);
      if (group === undefined) groups.set(key, { to, fromRanges: [range] });
      else group.fromRanges.push(range);
    }
  }
  if (document.version !== version) return null;
  return [...groups.values()].map((g) => ({ ...g, fromUri: caller.uri, callerSnapshot: {document, version} }));
}

const MAX_SYNTAX_TEXT = 1_000_000;
const MAX_FALLBACK_SITES = 12;
const SKIP_CALL_SUBTREES = new Set([
  'lambda_expression', 'function_definition', 'class_specifier', 'struct_specifier',
  'sizeof_expression', 'alignof_expression', 'decltype', 'noexcept_expression', 'requires_expression',
  'typeid_expression', 'static_assert_declaration',
]);

function live(snapshot: SourceSnapshot): boolean {
  return !snapshot.document.isClosed && snapshot.document.version === snapshot.version;
}

/** Query providers cannot be cancelled by VS Code's executeCommand API. Late answers do no UI work. */
async function untilAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let rejectCancelled!: (reason: unknown) => void;
  const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject; });
  const abort = () => rejectCancelled(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try { return await Promise.race([work(), cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}

function definitionNode(root: SyntaxNode, position: vscode.Position, expected: string): SyntaxNode | null {
  const point = { row: position.line, column: position.character };
  for (let node = root.descendantForPosition(point); node; node = node.parent) {
    if (node.type !== 'function_definition') continue;
    const name = localFunctionName(node);
    // findSymbolAt alone also accepts a *use* of the same name anywhere in the function body.
    if (name?.text !== expected || name.startPosition.row !== point.row) return null;
    const delta = point.column - name.startPosition.column;
    return delta === 0 || (delta === 1 && expected.startsWith('~')) ? node : null;
  }
  return null;
}

interface ProbeDefinition {
  target: CallTarget;
  snapshot: SourceSnapshot;
  sites: { name: string; range: vscode.Range }[];
}

async function fallbackOutgoing(
  caller: vscode.CallHierarchyItem, root: vscode.Uri, workspace: vscode.Uri,
  getSyntax: () => Promise<SyntaxHandle | null>, signal: AbortSignal,
): Promise<OutgoingGroup[]> {
  if (!vscode.workspace.isTrusted || !caller.name || !caller.selectionRange) return [];
  const syntax = await getSyntax();
  if (!syntax) return [];
  const documents = new Map<string, Promise<SourceSnapshot | undefined>>();
  function currentDocument(uri: vscode.Uri) {
    const key = uri.toString();
    let pending = documents.get(key);
    if (!pending) {
      pending = (async () => {
        if (!isWithin(root, uri)) return;
        const lang = langFromPath(uri.path);
        if (lang !== 'c' && lang !== 'cpp') return;
        if ((await buildProjectOf(uri, workspace, signal)).toString() !== root.toString()) return;
        signal.throwIfAborted();
        const document = await vscode.workspace.openTextDocument(uri);
        return { document, version: document.version };
      })();
      documents.set(key, pending);
    }
    return pending;
  }
  async function probe(location: CallLocation, name: string, scan: boolean, active: AbortSignal): Promise<ProbeDefinition | undefined> {
    active.throwIfAborted();
    const snap = await currentDocument(location.uri);
    active.throwIfAborted();
    if (!snap || !live(snap)) return;
    const source = snap.document.getText();
    if (source.length > MAX_SYNTAX_TEXT) return;
    const tree = syntax!.parse(source, location.uri.fsPath);
    if (!tree) return;
    try {
      const fn = definitionNode(tree.rootNode, location.range.start, name);
      const token = fn && localFunctionName(fn);
      const body = fn?.childForFieldName('body');
      if (!token || !body) return;
      const found: ProbeDefinition = { target: { name, uri: location.uri, selectionRange: nodeRange(token) }, snapshot: snap, sites: [] };
      if (!scan) return found;
      // Bounded depth-first traversal of the actual body. Do not attribute calls inside a
      // nested lambda/local class/function to the enclosing function.
      const todo: SyntaxNode[] = [body];
      for (let visited = 0; todo.length && visited < 5000 && found.sites.length < MAX_FALLBACK_SITES; visited++) {
        const node = todo.pop()!;
        if (SKIP_CALL_SUBTREES.has(node.type)) continue;
        if (node.type === 'call_expression') {
          const callName = calleeName(node.childForFieldName('function'));
          if (callName) found.sites.push({ name: callName.text, range: nodeRange(callName) });
        }
        // Avoid constructing an unbounded child array for generated source.
        for (let i = Math.min(node.namedChildCount, 5000 - visited - todo.length) - 1; i >= 0; i--) {
          const child = node.namedChild(i);
          if (child) todo.push(child);
        }
      }
      return found;
    } finally { tree.delete(); }
  }
  async function semantic(uri: vscode.Uri, pos: vscode.Position, name: string, scan: boolean, active: AbortSignal) {
    active.throwIfAborted();
    const locations = await definitionsAt(uri, pos);
    active.throwIfAborted();
    // Even a single implementation + a different declaration can denote two overloads.
    // Do not turn an ambiguous provider answer into a 'unique' one by dropping the latter.
    if (locations.length > 12) return;
    const unique = new Map(locations.map((loc) => [locationKey(loc.uri, loc.range), loc]));
    const only = unique.size === 1 ? unique.values().next().value : undefined;
    return only && probe(only, name, scan, active);
  }
  const name = unqualifiedName(caller.name);
  const body = await probe({ uri: caller.uri, range: caller.selectionRange }, name, true, signal)
    ?? await semantic(caller.uri, caller.selectionRange.start, name, true, signal);
  if (!body || !live(body.snapshot)) return [];
  const groups = new Map<string, OutgoingGroup>();
  for (let i = 0; i < body.sites.length; i += 4) {
    signal.throwIfAborted();
    const batch = await Promise.all(body.sites.slice(i, i + 4).map(async (site) => {
      const limit = AbortSignal.any([signal, AbortSignal.timeout(450)]);
      const match = await untilAbort(limit, () => semantic(body.target.uri, site.range.start, site.name, false, limit)).catch(() => undefined);
      return match && { site, match };
    }));
    for (const hit of batch) if (hit) {
      const { site, match } = hit;
      const key = locationKey(match.target.uri, match.target.selectionRange);
      let group = groups.get(key);
      if (!group) {
        group = { to: match.target, fromUri: body.target.uri, fromRanges: [],
          callerSnapshot: body.snapshot, definitionSnapshot: match.snapshot };
        groups.set(key, group);
      }
      group.fromRanges.push(site.range);
    }
  }
  return live(body.snapshot) ? [...groups.values()].filter((g) => live(g.definitionSnapshot!)) : [];
}

function locationKey(uri: vscode.Uri, range: vscode.Range): string {
  return JSON.stringify([uri.toString(), range.start.line, range.start.character]);
}

async function outgoingFor(
  caller: vscode.CallHierarchyItem, root: vscode.Uri, workspace: vscode.Uri,
  getSyntax: () => Promise<SyntaxHandle | null>, signal: AbortSignal,
): Promise<OutgoingGroup[]> {
  const nativeSignal = AbortSignal.any([signal, AbortSignal.timeout(1400)]);
  const verified = await untilAbort(nativeSignal, async () => {
    const rows = await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', caller);
    nativeSignal.throwIfAborted();
    return rows?.length ? verifyOutgoingSites(caller, rows, root, getSyntax, nativeSignal) : undefined;
  }).catch(() => undefined);
  signal.throwIfAborted();
  if (verified?.length) return verified;
  // An empty array can mean "method not found" (-32601) normalized by the VS Code adapter.
  // Keep incoming independent, including when this fallback/provider hangs.
  const fallbackSignal = AbortSignal.any([signal, AbortSignal.timeout(2100)]);
  return untilAbort(fallbackSignal, () => fallbackOutgoing(caller, root, workspace, getSyntax, fallbackSignal)).catch(() => []);
}

export async function findCallRelationships(
  symbol: PanelSymbol,
  getSyntax: () => Promise<SyntaxHandle | null>,
  signal: AbortSignal,
): Promise<CallRelationships> {
  const ref = symbolRefOf(symbol);
  const uri = workspaceDocumentUri(ref);
  if (uri === undefined || await resolveDocumentText(ref) === null) {
    return unavailable('无法读取该符号的当前源码，请重新悬停后查询。');
  }
  // Hover treats Application::init as one word. clangd needs the function token, not Application.
  const qualifier = ref.word?.lastIndexOf('::') ?? -1;
  const nameOffset = qualifier < 0 ? 0 : qualifier + 2;
  const name = ref.word?.slice(nameOffset) ?? '';
  const position = new vscode.Position(ref.line - 1, ref.character + nameOffset + (name.startsWith('~') ? 1 : 0));
  return findCallRelationshipsAt(uri, position, getSyntax, signal, 'panel');
}

/** A native provider range is not a durable locator. Bind each incoming site to the
 * version we inspected, or don't publish a clickable coordinate for it. */
async function incomingFor(target: vscode.CallHierarchyItem, root: vscode.Uri, signal: AbortSignal) {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
  // A document may be opened/edited between dispatch and the provider response.
  // VS Code does not version provider rows, so invalidate files changed in that window.
  const changed = new Set<string>();
  const listener = vscode.workspace.onDidChangeTextDocument?.(event => changed.add(event.document.uri.toString()));
  return untilAbort(budget, async () => {
    const rows = await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>('vscode.provideIncomingCalls', target);
    budget.throwIfAborted();
    if (rows == null) return undefined;
    const docs = new Map<string, Promise<vscode.TextDocument>>();
    const groups = [];
    for (const {from, fromRanges} of rows.slice(0,256)) {
      if (!isWithin(root, from.uri)) continue;
      const key = from.uri.toString();
      if (!docs.has(key)) {
        if (docs.size >= 48) continue;
        docs.set(key, Promise.resolve(vscode.workspace.openTextDocument(from.uri)));
      }
      const doc = await docs.get(key)!.catch(() => undefined);
      budget.throwIfAborted();
      if (!doc || doc.isClosed || changed.has(key)) continue;
      const name = target.name && unqualifiedName(target.name);
      const ranges = fromRanges.slice(0,128).filter(r => doc.validateRange(r).isEqual(r) &&
        (!name || unqualifiedName(doc.getText(r).trim()) === name));
      if (ranges.length) groups.push({from, fromRanges:ranges, snapshot:{document:doc, version:doc.version}});
    }
    return groups;
  }).finally(() => listener?.dispose());
}

export async function findCallRelationshipsAt(
  uri: vscode.Uri,
  position: vscode.Position,
  getSyntax: () => Promise<SyntaxHandle | null>,
  signal: AbortSignal,
  source: CallQuerySource = 'panel',
): Promise<CallRelationships> {
  const workspace = vscode.workspace.getWorkspaceFolder(uri)?.uri;
  if (workspace === undefined) return unavailable('请打开包含这个 C/C++ 文件的工作区，再查询调用关系。');
  const root = await buildProjectOf(uri, workspace, signal);
  signal.throwIfAborted();
  const prepared = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
    'vscode.prepareCallHierarchy', uri, position,
  );
  signal.throwIfAborted();
  const candidates = (prepared ?? []).filter((item) => isWithin(root, item.uri));
  if (candidates.length === 0) {
    // 措辞只按**查证过的事实**分三种，不把「没装 clangd」与「装了但没编译库」说成一件事：
    // - 扩展不在场：直接说明调用关系/定义位置需要它；
    // - 扩展在、工作区没有编译数据库：语言服务无从索引，给补救办法；
    // - 两者都在却仍空：索引还没建完或符号确实不可解析。
    if (!clangdActive()) {
      return unavailable(`当前符号没有可用的 C++ 调用层级：调用关系与「定义位置」依赖 clangd，请安装 clangd 扩展（${CLANGD_EXTENSION_ID}）。`);
    }
    const hasCompileDb = await workspaceHasCompileDatabase(workspace).catch(() => false);
    return unavailable(hasCompileDb
      ? 'clangd 未能解析当前符号。请等待项目索引完成后刷新。'
      : '调用关系可能不完整：工作区没有 compile_commands.json，clangd 无从建立索引。建议配置 compile_commands.json（CMake 用 CMAKE_EXPORT_COMPILE_COMMANDS=ON，或用 Bear 等工具）后刷新。');
  }

  let target = candidates[0];
  if (candidates.length > 1) {
    const exact = candidates.filter((item) =>
      item.uri.toString() === uri.toString() && item.selectionRange.contains(position),
    );
    if (exact.length !== 1) return unavailable('找到多个符号，请把鼠标停在要查询的函数定义上。');
    target = exact[0];
  }
  if (target === undefined) return unavailable('请把鼠标停在要查询的函数定义上。');

  const [incoming, outgoing] = await Promise.allSettled([
    incomingFor(target, root, signal),
    outgoingFor(target, root, workspace, getSyntax, signal),
  ]);
  signal.throwIfAborted();

  const locations = new Map<string, CallLocation>();
  const queryId = randomUUID();
  function register(location: CallLocation): string {
    const id = `${queryId}-${locations.size}`;
    locations.set(id, location);
    return id;
  }

  function collectSites(file: vscode.Uri, ranges: readonly vscode.Range[], seen: Set<string>, snapshot?: SourceSnapshot): CallSite[] {
    const label = relativePathOf(file);
    return ranges.flatMap((range) => {
      const key = JSON.stringify([file.toString(), range.start.line, range.start.character]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{
        id: register({ uri: file, range, ...(snapshot && { snapshot }) }),
        label: `${label}:${range.start.line + 1}`,
        column: range.start.character + 1,
      }];
    });
  }

  const upstream: CallGroup[] = [];
  const downstream: CallGroup[] = [];
  const seenIncoming = new Set<string>();
  if (incoming.status === 'fulfilled' && incoming.value != null) {
    for (const { from, fromRanges, snapshot } of incoming.value) {
      if (!isWithin(root, from.uri)) continue;
      const sites = collectSites(from.uri, fromRanges, seenIncoming, snapshot);
      if (sites.length > 0) upstream.push({ name: from.name, sites });
    }
  }
  if (outgoing.status === 'fulfilled' && outgoing.value != null) {
    for (const { to, fromUri, fromRanges, callerSnapshot, definitionSnapshot } of outgoing.value) {
      const first = fromRanges[0];
      if (first === undefined) continue;
      const sites = collectSites(fromUri, fromRanges, new Set(), callerSnapshot);
      const definitionId = register({
        uri: fromUri, range: first, ...(callerSnapshot && { snapshot: callerSnapshot }),
        definition: { scope: root, target: to, ...(definitionSnapshot && { snapshot: definitionSnapshot }) },
      });
      downstream.push({ name: to.name, sites, definitionId });
    }
  }

  function section(groups: CallGroup[], available: boolean, emptyMessage: string): CallSectionState {
    if (groups.length > 0) return { kind: 'ready', groups };
    return {
      kind: 'message',
      message: available ? emptyMessage : '语言服务暂未返回这一方向的调用结果，请等待索引后刷新。',
    };
  }

  return {
    incoming: section(upstream, incoming.status === 'fulfilled' && incoming.value != null, '当前项目里没有找到直接调用者。'),
    outgoing: downstream.length ? { kind: 'ready', groups: downstream } : { kind: 'message',
      message: '未能确认项目内的被调函数。语言服务可能不支持出调用，或当前函数体没有可解析的直接调用。' },
    locations,
    // 主体随结果回来：调用方（`panel.ts`）不再从 `state.symbol` 反推图中心。
    // 语言服务只给 `range` 或什么都不给时，用**调用方查询所用的坐标**兜底——
    // 「图中心是用户点的那个位置」在任何情况下都比「没有中心」更接近真相。
    ...((): { subject?: CallSubject } => {
      const subject = callSubjectOf(target, source, { line: position.line + 1, character: position.character });
      return subject === undefined ? {} : { subject };
    })(),
  };
}

/**
 * 某个位置上语言服务给出的定义位置。
 *
 * 导出是因为追问的工具（`agent-tools.ts` 的 `find_definition`）要复用**同一条**
 * 定义查询：两处各写一次 `executeDefinitionProvider` 只会在参数形态（`Location`
 * 与 `LocationLink`）上慢慢分叉。本函数只做形状归一，不校验是否落在工作区内——
 * 那是调用方的事（`crossFileSelectionDefinitions` 与工具执行器各有自己的边界）。
 */
export async function definitionsAt(uri: vscode.Uri, position: vscode.Position): Promise<CallLocation[]> {
  const results = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
    'vscode.executeDefinitionProvider', uri, position,
  );
  return (results ?? []).map((entry) => 'targetUri' in entry
    ? { uri: entry.targetUri, range: entry.targetSelectionRange ?? entry.targetRange }
    : { uri: entry.uri, range: entry.range });
}

function functionDefinition(document: vscode.TextDocument, position: vscode.Position, expected: string, syntax: SyntaxHandle): RawSymbol | undefined {
  const source = document.getText();
  const tree = syntax.parse(source, document.uri.fsPath);
  if (tree === null) return undefined;
  try {
    if (!definitionNode(tree.rootNode, position, expected)) return undefined;
    const symbol = findSymbolAt(tree.rootNode, source, position.line + 1, position.character);
    if (symbol?.isDefinition && symbol.name === expected && (symbol.kindTag === 'function' || symbol.kindTag === 'method')) return symbol;
  } finally {
    tree.delete();
  }
}

export async function selectionFunctionPosition(document: vscode.TextDocument, range: vscode.Range): Promise<vscode.Position | undefined> {
  if (vscode.workspace.getWorkspaceFolder(document.uri) === undefined) return undefined;
  // A line selection commonly ends at column 0 of the *next* line, outside the symbol.
  // Ignore only surrounding whitespace; a selection spanning two functions remains ambiguous.
  const selectionText = document.getText(range);
  if (selectionText && selectionText.trim() && selectionText.trim() !== selectionText) {
    const base = document.offsetAt(range.start);
    range = new vscode.Range(document.positionAt(base + selectionText.length - selectionText.trimStart().length),
      document.positionAt(base + selectionText.trimEnd().length));
  }
  const symbols = await vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>(
    'vscode.executeDocumentSymbolProvider', document.uri,
  );
  const functions = [vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor];
  function search(entries: readonly (vscode.DocumentSymbol | vscode.SymbolInformation)[]): vscode.Position[] {
    return entries.flatMap((symbol) => {
      if (!('selectionRange' in symbol) || !symbol.range.contains(range.end)) return [];
      const nested = search(symbol.children);
      if (nested.length) return nested;
      if (!functions.includes(symbol.kind)) return [];
      if (symbol.range.contains(range.start)) return [symbol.selectionRange.start];
      // Some providers start the symbol after the template parameter list.
      const prefix = document.getText(new vscode.Range(range.start, symbol.range.start));
      return range.contains(symbol.selectionRange) && /^template\s*<[\s\S]*>\s*$/.test(prefix) ? [symbol.selectionRange.start] : [];
    });
  }
  const positions = new Map(search(symbols ?? []).map((position) => [`${position.line}:${position.character}`, position]));
  if (positions.size === 1) return positions.values().next().value;
}

export interface SelectionNavigationTarget {
  name: string;
  document: vscode.TextDocument;
  version: number;
  range: vscode.Range;
  /** Local syntax matches are suggestions, not resolved call bindings. */
  source: 'provider' | 'local';
}

type SyntaxNode = import('web-tree-sitter').Node;
function nodeRange(node: SyntaxNode): vscode.Range {
  return new vscode.Range(node.startPosition.row, node.startPosition.column, node.endPosition.row, node.endPosition.column);
}

function calleeName(node: SyntaxNode | null): SyntaxNode | null {
  while (node) {
    if (['identifier', 'field_identifier', 'property_identifier', 'destructor_name', 'operator_name'].includes(node.type)) return node;
    const field = ({ qualified_identifier: 'name', field_expression: 'field', member_expression: 'property',
      template_function: 'name', template_method: 'name' } as Record<string, string>)[node.type];
    if (!field) return null;
    node = node.childForFieldName(field);
  }
  return null;
}

function localFunctionName(node: SyntaxNode): SyntaxNode | null {
  if (node.type !== 'function_definition') return calleeName(node.childForFieldName('name'));
  let decl = node.childForFieldName('declarator');
  while (decl && ['function_declarator', 'pointer_declarator', 'reference_declarator',
    'parenthesized_declarator', 'attributed_declarator'].includes(decl.type)) {
    decl = decl.childForFieldName('declarator') ?? decl.lastNamedChild;
  }
  return calleeName(decl);
}

/**
 * Navigation is anchored in the captured selection (never the active editor). Unlike AI evidence
 * extraction, local jumps need no snippet, external AI, or full enclosing function; same-file
 * targets and an explicitly selected type/variable are useful destinations too.
 */
export async function selectionNavigationTargets(
  document: vscode.TextDocument, selection: vscode.Range,
  getSyntax: () => Promise<SyntaxHandle | null>, signal: AbortSignal,
): Promise<SelectionNavigationTarget[]> {
  return untilAbort(signal, () => collectSelectionTargets(document, selection, getSyntax, signal));
}

async function collectSelectionTargets(
  document: vscode.TextDocument, selection: vscode.Range,
  getSyntax: () => Promise<SyntaxHandle | null>, signal: AbortSignal,
): Promise<SelectionNavigationTarget[]> {
  signal.throwIfAborted();
  const version = document.version;
  const workspace = vscode.workspace.getWorkspaceFolder(document.uri)?.uri;
  if (workspace === undefined || !vscode.workspace.isTrusted) return [];
  const selected = document.getText(selection);
  if (!selected.trim() || selected.length > 32_000) return [];
  const sites: { name: string; range: vscode.Range }[] = [];
  const addSite = (name: string, range: vscode.Range) => {
    if (sites.length < 8 && !sites.some((s) => s.range.isEqual(range))) sites.push({ name, range });
  };
  // A selected identifier / C++ qualified name doesn't require a parser or call expression.
  const match = /^\s*(?:(?:[\p{ID_Start}_$][\p{ID_Continue}$]*)(?:::|\.))*(~?[\p{ID_Start}_$][\p{ID_Continue}$]*)\s*$/u.exec(selected);
  if (match?.[1]) {
    const offset = document.offsetAt(selection.start) + selected.trimEnd().length - match[1].length;
    addSite(match[1], new vscode.Range(document.positionAt(offset), document.positionAt(offset + match[1].length)));
  }

  const syntax = await getSyntax().catch(() => null);
  signal.throwIfAborted();
  const local: SelectionNavigationTarget[] = [];
  // Avoid a whole-file synchronous parse on generated megafiles just to answer a click.
  const source = document.getText();
  const tree = source.length <= MAX_SYNTAX_TEXT ? syntax?.parse(source, document.uri.fsPath) : undefined;
  if (tree) {
    try {
      const point = (pos: vscode.Position) => ({ row: pos.line, column: pos.character });
      for (const call of tree.rootNode.descendantsOfType('call_expression', point(selection.start), point(selection.end))) {
        const name = call && calleeName(call.childForFieldName('function'));
        if (name) {
          const range = nodeRange(name);
          if (selection.contains(range)) addSite(name.text, range);
        }
        if (sites.length === 8) break;
      }
      const names = new Set(sites.map((s) => s.name));
      if (names.size) {
        for (const node of tree.rootNode.descendantsOfType(['function_definition', 'function_declaration', 'method_definition'])) {
          if (!node) continue;
          const name = localFunctionName(node);
          if (!name || !names.has(name.text)) continue;
          const range = nodeRange(name);
          if (!sites.some((s) => s.range.isEqual(range))) local.push({ name: name.text, document, version, range, source: 'local' });
          if (local.length === 24) break;
        }
      }
    } finally { tree.delete(); }
  }
  if (!sites.length || document.version !== version) return [];
  const root = await buildProjectOf(document.uri, workspace, signal);
  const targets = new Map<string, SelectionNavigationTarget>();
  const resolved = new Set<string>();
  const checks = await Promise.all(sites.map(async (site) => {
    // The VS Code command has no cancellation parameter. Keep a stalled provider from hiding
    // available local candidates; late replies never write to the panel or the returned list.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let locations: CallLocation[];
    try {
      locations = await Promise.race([
        definitionsAt(document.uri, site.range.start),
        new Promise<CallLocation[]>((resolve) => { timer = setTimeout(() => resolve([]), 900); }),
      ]);
    } catch { locations = []; }
    finally { clearTimeout(timer); }
    const found: SelectionNavigationTarget[] = [];
    for (const location of locations.slice(0, 12)) {
      signal.throwIfAborted();
      if (!isWithin(root, location.uri)) continue;
      const same = location.uri.toString() === document.uri.toString();
      if (!same && (await buildProjectOf(location.uri, workspace, signal)).toString() !== root.toString()) continue;
      const target = same ? document : await vscode.workspace.openTextDocument(location.uri);
      const start = location.range.start;
      const range = new vscode.Range(start, new vscode.Position(start.line, start.character + site.name.length));
      if (!target.validateRange(range).isEqual(range) || target.getText(range) !== site.name) continue;
      const text = target.lineAt(start.line).text;
      if (/[\p{ID_Continue}$]/u.test(text[start.character - 1] ?? '')
        || /[\p{ID_Continue}$]/u.test(text[range.end.character] ?? '')) continue;
      if (same && range.isEqual(site.range)) continue;
      found.push({ name: site.name, document: target, version: target.version, range, source: 'provider' });
    }
    return found;
  }).map((task) => task.catch(() => [] as SelectionNavigationTarget[])));
  signal.throwIfAborted();
  if (document.version !== version) return [];
  const key = (t: SelectionNavigationTarget) => JSON.stringify([t.document.uri.toString(), t.range.start.line, t.range.start.character]);
  for (const found of checks) for (const t of found) { targets.set(key(t), t); resolved.add(t.name); }
  for (const t of local) if (!resolved.has(t.name)) targets.set(key(t), t);
  return [...targets.values()].filter((t) => t.version === t.document.version);
}

export async function crossFileSelectionDefinitions(
  document: vscode.TextDocument,
  range: vscode.Range,
  getSyntax: () => Promise<SyntaxHandle | null>,
  signal: AbortSignal,
): Promise<{ evidence: NonNullable<CodeAnalysisInput['definitions']>[number]; document: vscode.TextDocument; version: number }[]> {
  const workspace = vscode.workspace.getWorkspaceFolder(document.uri)?.uri;
  if (workspace === undefined || !vscode.workspace.isTrusted) return [];
  const syntax = await getSyntax();
  signal.throwIfAborted();
  if (syntax === null) return [];
  const tree = syntax.parse(document.getText(), document.uri.fsPath);
  if (tree === null) return [];
  const sites: { name: string; position: vscode.Position }[] = [];
  try {
    const calls = tree.rootNode.descendantsOfType('call_expression',
      { row: range.start.line, column: range.start.character }, { row: range.end.line, column: range.end.character });
    for (const call of calls) {
      let name = call?.childForFieldName('function');
      while (name && ['qualified_identifier', 'field_expression', 'template_function', 'template_method'].includes(name.type)) {
        name = name.childForFieldName(name.type === 'field_expression' ? 'field' : 'name');
      }
      if (name == null || (name.type !== 'identifier' && name.type !== 'field_identifier')) continue;
      const position = new vscode.Position(name.startPosition.row, name.startPosition.column);
      const end = new vscode.Position(name.endPosition.row, name.endPosition.column);
      if (!range.contains(new vscode.Range(position, end))) continue;
      sites.push({ name: name.text, position });
      if (sites.length === 6) break;
    }
  } finally {
    tree.delete();
  }
  if (!sites.length) return [];

  const root = await buildProjectOf(document.uri, workspace, signal);
  const [canonicalRoot, canonicalWorkspace] = await Promise.all([
    realpath(root.fsPath).catch(() => undefined),
    realpath(workspace.fsPath).catch(() => undefined),
  ]);
  if (canonicalRoot === undefined || canonicalWorkspace === undefined || !isPathWithin(canonicalWorkspace, canonicalRoot)) return [];
  const matches = await Promise.allSettled(sites.map(async ({ name, position }) => {
    signal.throwIfAborted();
    const candidates = await definitionsAt(document.uri, position);
    const unique = new Map(candidates.map((candidate) =>
      [JSON.stringify([candidate.uri.toString(), candidate.range.start.line, candidate.range.start.character]), candidate]));
    if (unique.size !== 1) return;
    const candidate = unique.values().next().value;
    if (candidate === undefined) return;
    const lang = langFromPath(candidate.uri.path);
    if (candidate.uri.toString() === document.uri.toString() || !isWithin(root, candidate.uri) || (lang !== 'cpp' && lang !== 'c')) return;
    signal.throwIfAborted();
    if ((await buildProjectOf(candidate.uri, workspace, signal)).toString() !== root.toString()) return;
    const canonical = await realpath(candidate.uri.fsPath).catch(() => undefined);
    if (canonical === undefined || !isPathWithin(canonicalRoot, canonical)) return;
    signal.throwIfAborted();
    const target = await vscode.workspace.openTextDocument(candidate.uri);
    signal.throwIfAborted();
    const version = target.version;
    const symbol = functionDefinition(target, candidate.range.start, name, syntax);
    if (symbol === undefined) return;
    const lines: string[] = [];
    let length = 0;
    for (let line = symbol.startLine; line <= Math.min(symbol.endLine, symbol.startLine + 19); line++) {
      const source = target.lineAt(line - 1).text;
      length += source.length + 1;
      if (length > 1100) break;
      lines.push(source);
    }
    if (!lines.length) return;
    return {
      key: JSON.stringify([candidate.uri.toString(), symbol.startLine]),
      evidence: { call: name, callLine: position.line + 1, file: relativePathOf(candidate.uri),
        start: symbol.startLine, end: symbol.startLine + lines.length - 1, source: lines.join('\n') },
      document: target,
      version,
    };
  }));
  signal.throwIfAborted();
  const unique = new Map(matches.flatMap((match) =>
    match.status === 'fulfilled' && match.value ? [[match.value.key, match.value] as const] : []));
  return [...unique.values()].slice(0, 3);
}

async function resolveDefinition(
  location: CallLocation,
  { scope, target }: NonNullable<CallLocation['definition']>,
  syntax: SyntaxHandle,
): Promise<CallLocation> {
  const candidates = await definitionsAt(location.uri, location.range.start);
  const expected = unqualifiedName(target.name);
  const verified = new Map<string, CallLocation>();
  async function check(candidate: CallLocation): Promise<void> {
    if (!isWithin(scope, candidate.uri)) return;
    const document = await vscode.workspace.openTextDocument(candidate.uri);
    const { line, character } = candidate.range.start;
    if (functionDefinition(document, candidate.range.start, expected, syntax) !== undefined) {
      verified.set(JSON.stringify([candidate.uri.toString(), line, character]), {...candidate, snapshot:{document,version:document.version}});
    }
  }

  for (const candidate of candidates) await check(candidate);
  // No result from this call site means no proof: the provider's old target range
  // can now belong to a different same-name overload. Never reopen that coordinate.
  if (verified.size > 1) throw new Error('找到多个项目内定义，请在调用点使用编辑器选择。');
  const definition = verified.values().next().value;
  if (definition === undefined) throw new Error('当前项目里没有找到可跳转的函数定义。');
  return definition;
}

export async function revealCallLocation(
  location: CallLocation,
  getSyntax: () => Promise<SyntaxHandle | null>,
  signal: AbortSignal,
): Promise<void> {
  const checkSnapshots = () => {
    if ((location.snapshot && !live(location.snapshot)) || (location.definition?.snapshot && !live(location.definition.snapshot))) {
      throw new Error('调用位置已变化，请刷新调用关系。');
    }
  };
  checkSnapshots();
  let { uri, range } = location;
  let resolvedSnapshot: SourceSnapshot | undefined;
  if (location.definition?.snapshot) {
    // This location was already resolved from this exact call and AST-verified; changing
    // either document invalidates it rather than rebinding to a different same-name method.
    uri = location.definition.target.uri;
    range = location.definition.target.selectionRange;
  } else if (location.definition !== undefined) {
    const syntax = await getSyntax();
    if (syntax === null) throw new Error('代码解析器暂不可用，无法确认函数定义。');
    ({ uri, range, snapshot: resolvedSnapshot } = await resolveDefinition(location, location.definition, syntax));
  }
  signal.throwIfAborted();
  const doc = await vscode.workspace.openTextDocument(uri);
  signal.throwIfAborted();
  checkSnapshots();
  if (resolvedSnapshot && !live(resolvedSnapshot)) throw new Error('定义位置已变化，请刷新调用关系。');
  const selection = doc.validateRange(range);
  if (!selection.isEqual(range)) throw new Error('调用位置已变化，请刷新调用关系。');
  const editor = await vscode.window.showTextDocument(doc, { preview: false, selection });
  editor.revealRange(selection, vscode.TextEditorRevealType.InCenter);
}
