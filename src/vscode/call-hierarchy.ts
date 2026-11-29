import path from 'node:path';
import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { CallGroup, CallSectionState, CallSite, PanelSymbol } from '../core/panel-model.ts';
import { findSymbolAt } from '../core/parse/cpp.ts';
import type { SyntaxHandle } from '../core/parse/treesitter.ts';
import { relativePathOf, resolveDocumentText, symbolRefOf, workspaceDocumentUri } from './adapters.ts';

export interface CallLocation {
  uri: vscode.Uri;
  range: vscode.Range;
  definition?: {
    scope: vscode.Uri;
    target: vscode.CallHierarchyItem;
  };
}

export interface CallRelationships {
  incoming: CallSectionState;
  outgoing: CallSectionState;
  locations: ReadonlyMap<string, CallLocation>;
}

/** Scope both the selected declaration and its callers to the same build project. */
function isWithin(root: vscode.Uri, file: vscode.Uri): boolean {
  if (root.scheme !== file.scheme || root.authority !== file.authority) return false;
  const relative = path.relative(root.fsPath, file.fsPath);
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
  const workspace = vscode.workspace.getWorkspaceFolder(uri)?.uri;
  if (workspace === undefined) return unavailable('请打开包含这个 C++ 文件的工作区，再查询调用关系。');
  const root = await buildProjectOf(uri, workspace, signal);

  signal.throwIfAborted();
  // Hover treats Application::init as one word. clangd needs the function token, not Application.
  const qualifier = ref.word?.lastIndexOf('::') ?? -1;
  const nameOffset = qualifier < 0 ? 0 : qualifier + 2;
  const name = ref.word?.slice(nameOffset) ?? '';
  const position = new vscode.Position(ref.line - 1, ref.character + nameOffset + (name.startsWith('~') ? 1 : 0));
  const prepared = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
    'vscode.prepareCallHierarchy', uri, position,
  );
  signal.throwIfAborted();
  const candidates = (prepared ?? []).filter((item) => isWithin(root, item.uri));
  if (candidates.length === 0) {
    const clangd = vscode.extensions.getExtension('llvm-vs-code-extensions.vscode-clangd');
    return unavailable(clangd?.isActive === true
      ? 'clangd 未能解析当前符号。请检查编译数据库，等待项目索引完成后刷新。'
      : '当前符号没有可用的 C++ 调用层级。请启用 clangd 扩展并等待项目索引。');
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
  };
}

async function resolveDefinition(
  location: CallLocation,
  { scope, target }: NonNullable<CallLocation['definition']>,
  syntax: SyntaxHandle,
): Promise<CallLocation> {
  const results = await vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
    'vscode.executeDefinitionProvider', location.uri, location.range.start,
  );
  const candidates = (results ?? []).map((entry): CallLocation => 'targetUri' in entry
    ? { uri: entry.targetUri, range: entry.targetSelectionRange ?? entry.targetRange }
    : { uri: entry.uri, range: entry.range });
  const expected = unqualifiedName(target.name);
  const verified = new Map<string, CallLocation>();
  async function check(candidate: CallLocation): Promise<void> {
    if (!isWithin(scope, candidate.uri)) return;
    const document = await vscode.workspace.openTextDocument(candidate.uri);
    const source = document.getText();
    const tree = syntax.parse(source, candidate.uri.fsPath);
    if (tree === null) return;
    try {
      const { line, character } = candidate.range.start;
      const symbol = findSymbolAt(tree.rootNode, source, line + 1, character);
      if (symbol?.isDefinition && symbol.name === expected
        && (symbol.kindTag === 'function' || symbol.kindTag === 'method')) {
        verified.set(JSON.stringify([candidate.uri.toString(), line, character]), candidate);
      }
    } finally {
      tree.delete();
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
