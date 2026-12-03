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

export interface CallLocation {
  uri: vscode.Uri;
  range: vscode.Range;
  definition?: {
    scope: vscode.Uri;
    target: vscode.CallHierarchyItem;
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

async function buildProjectOf(uri: vscode.Uri, workspace: vscode.Uri, signal: AbortSignal): Promise<vscode.Uri> {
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
): Promise<{ to: vscode.CallHierarchyItem; fromRanges: vscode.Range[] }[] | null> {
  if (outgoing.length === 0) return [];
  const syntax = await getSyntax();
  if (syntax === null) return null;
  const document = await vscode.workspace.openTextDocument(caller.uri);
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
  return [...groups.values()];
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
    vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>('vscode.provideIncomingCalls', target),
    (async () => {
      const calls = await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', target);
      signal.throwIfAborted();
      return calls == null ? null : verifyOutgoingSites(target, calls, root, getSyntax, signal);
    })(),
  ]);
  signal.throwIfAborted();

  const locations = new Map<string, CallLocation>();
  const queryId = randomUUID();
  function register(location: CallLocation): string {
    const id = `${queryId}-${locations.size}`;
    locations.set(id, location);
    return id;
  }

  function collectSites(file: vscode.Uri, ranges: readonly vscode.Range[], seen: Set<string>): CallSite[] {
    const label = relativePathOf(file);
    return ranges.flatMap((range) => {
      const key = JSON.stringify([file.toString(), range.start.line, range.start.character]);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{
        id: register({ uri: file, range }),
        label: `${label}:${range.start.line + 1}`,
        column: range.start.character + 1,
      }];
    });
  }

  const upstream: CallGroup[] = [];
  const downstream: CallGroup[] = [];
  const seenIncoming = new Set<string>();
  if (incoming.status === 'fulfilled' && incoming.value != null) {
    for (const { from, fromRanges } of incoming.value) {
      if (!isWithin(root, from.uri)) continue;
      const sites = collectSites(from.uri, fromRanges, seenIncoming);
      if (sites.length > 0) upstream.push({ name: from.name, sites });
    }
  }
  if (outgoing.status === 'fulfilled' && outgoing.value != null) {
    for (const { to, fromRanges } of outgoing.value) {
      const first = fromRanges[0];
      if (first === undefined) continue;
      const sites = collectSites(target.uri, fromRanges, new Set());
      const definitionId = register({
        uri: target.uri,
        range: first,
        definition: { scope: root, target: to },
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
    outgoing: section(downstream, outgoing.status === 'fulfilled' && outgoing.value != null, '当前项目里没有找到被直接调用的函数。'),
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
    const symbol = findSymbolAt(tree.rootNode, source, position.line + 1, position.character);
    if (symbol?.isDefinition && symbol.name === expected && (symbol.kindTag === 'function' || symbol.kindTag === 'method')) return symbol;
  } finally {
    tree.delete();
  }
}

export async function selectionFunctionPosition(document: vscode.TextDocument, range: vscode.Range): Promise<vscode.Position | undefined> {
  if (vscode.workspace.getWorkspaceFolder(document.uri) === undefined) return undefined;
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
      verified.set(JSON.stringify([candidate.uri.toString(), line, character]), candidate);
    }
  }

  for (const candidate of candidates) await check(candidate);
  if (verified.size === 0) await check({ uri: target.uri, range: target.selectionRange });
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
  let { uri, range } = location;
  if (location.definition !== undefined) {
    const syntax = await getSyntax();
    if (syntax === null) throw new Error('代码解析器暂不可用，无法确认函数定义。');
    ({ uri, range } = await resolveDefinition(location, location.definition, syntax));
  }
  signal.throwIfAborted();
  const doc = await vscode.workspace.openTextDocument(uri);
  signal.throwIfAborted();
  const selection = doc.validateRange(range);
  if (!selection.isEqual(range)) throw new Error('调用位置已变化，请刷新调用关系。');
  const editor = await vscode.window.showTextDocument(doc, { preview: false, selection });
  editor.revealRange(selection, vscode.TextEditorRevealType.InCenter);
}
