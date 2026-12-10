// Reading tools are capabilities for one captured selection, not a filesystem API.
// The model may choose a relation or a selected identifier, never a path or line number.
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import * as vscode from 'vscode';
import type { AgentTooling, ToolResult } from '../core/agent/types.ts';
import { scanEntries } from '../core/secret-scan.ts';
import type { CallUsageInput } from '../core/call-usage.ts';
import type { CallRelationships } from './call-hierarchy.ts';
import { definitionsAt, selectionFunctionPosition } from './call-hierarchy.ts';

const MAX_FILE_BYTES = 1_000_000;
const MAX_EVIDENCE = 2600;
const TOOL_MS = 2000;
const sourceExtension = /\.(?:c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|h\+\+|inc|inl|ipp|tpp)$/i;
const riskyPath = /(?:^|[/_.-])(?:secrets?|credentials?|passwords?|private[-_]?keys?|api[-_]?keys?|tokens?|node_modules)(?:$|[/_.-])/i;
// Decline whole snippets rather than replacing an apparent credential and accidentally
// supplying a continuation. These are common literal shapes, not a general secret detector.
const secretText = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[\w]{12,}|AKIA[A-Z0-9]{16}|(?:sk|xox[baprs])-[\w-]{10,}|AIza[\w-]{20,})|\bBearer\s+[\w.~+\/-]{8,}|(?:passw(?:or)?d|token|secret|api[_-]?key|private[_-]?key|authorization)["']?\s*(?:[:=(]|\s)\s*(?:(?:std::)?string\s*\()?["'][^"'\n]{3,}/i;

export function hasSensitiveReadingMaterial(relativePath: string, text: string): boolean {
  const rel = relativePath.replaceAll('\\', '/');
  return rel.split('/').some(s => s.startsWith('.')) || riskyPath.test(rel) || secretText.test(text)
    || scanEntries([{path:rel, text, byteLength:Buffer.byteLength(text)}]).length > 0;
}

export function isSafeReadingSnippet(relativePath: string, text: string): boolean {
  const rel = relativePath.replaceAll('\\', '/');
  return rel.length <= 380 && !rel.split('/').some(s => !s || s.startsWith('.'))
    && !/[:\x00-\x1f]/.test(rel) && sourceExtension.test(rel) && !riskyPath.test(rel)
    && !hasSensitiveReadingMaterial(rel, text);
}

function relative(root: string, target: string): string | undefined {
  const result = path.relative(root, target);
  if (!result || path.isAbsolute(result) || result === '..' || result.startsWith('..' + path.sep)) return;
  return result.split(path.sep).join('/');
}
function denied(): ToolResult { return { ok: false, text: '在允许的项目源码范围内没有可核实的片段。' }; }
type Anchor = { document: vscode.TextDocument; version: number; range: vscode.Range; enabled?: () => boolean };

function bounded(text: string, bytes = MAX_EVIDENCE): string {
  let left = bytes, out = '';
  for (const char of text) {
    left -= Buffer.byteLength(char); if (left < 0) break; out += char;
  }
  return out;
}

// A project() starts a separately owned build beneath a multi-project workspace.
// Never follow a marker symlink or read an unbounded CMakeLists into memory.
async function projectFor(file: string, workspace: string, check: () => void): Promise<string> {
  for (let dir = path.dirname(file), depth = 0; depth < 32; dir = path.dirname(dir), depth++) {
    check();
    if (dir !== workspace && !relative(workspace, dir)) break;
    // A nested checkout or independently manifested project is not part of its parent.
    for (const markerName of ['.git', 'meson.build', 'Cargo.toml', 'package.json']) {
      check();
      try {
        const found = await lstat(path.join(dir, markerName));
        check();
        if (found.isSymbolicLink()) throw new Error('无法安全判断工程边界');
        return dir;
      } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    }
    const marker = path.join(dir, 'CMakeLists.txt');
    let info;
    try { info = await lstat(marker); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err; }
    check();
    if (info) {
      if (!info.isFile() || info.size > 128 * 1024) throw new Error('无法安全判断工程边界');
      const handle = await open(marker, 'r');
      try {
        const now = await handle.stat();
        check();
        if (!now.isFile() || now.dev !== info.dev || now.ino !== info.ino || now.size !== info.size)
          throw new Error('工程边界已变化');
        const buf = Buffer.alloc(info.size + 1);
        let used = 0;
        while (used < buf.length) {
          check(); const n = (await handle.read(buf, used, buf.length - used, null)).bytesRead;
          if (!n) break; used += n;
        }
        check();
        if (used !== info.size) throw new Error('工程边界已变化');
        if (/^\s*project\s*\(/im.test(buf.toString('utf8', 0, used))) return dir;
      } finally { await handle.close(); }
    }
    if (dir === workspace) return dir;
  }
  throw new Error('无法判断工程边界');
}


type SourceLink = { id: string; label: string };
type SourceTarget = SourceLink & { document: vscode.TextDocument; range: vscode.Range };
function readingSession({ document, version, range, enabled }: Anchor, includeLinks = false) {
  const folder = vscode.workspace.getWorkspaceFolder(document.uri)?.uri;
  if (enabled?.() === false || !vscode.workspace.isTrusted || !folder || folder.scheme !== 'file' || document.uri.scheme !== 'file'
    || document.uri.authority !== folder.authority || !isSafeReadingSnippet(relative(folder.fsPath, document.uri.fsPath) ?? '', '')) return;
  const snapshots = new Map<vscode.TextDocument, number>([[document, version]]);
  function assertCurrent(): void {
    if (enabled?.() === false || !vscode.workspace.isTrusted || vscode.workspace.getWorkspaceFolder(document.uri)?.uri.toString() !== folder?.toString()
      || [...snapshots].some(([doc, v]) => doc.isClosed || doc.version !== v)) {
      throw new Error('关联源码或工作区已变更，请重新选择要解释的代码。');
    }
  }
  async function reader(signal: AbortSignal) {
    function check() { signal.throwIfAborted(); assertCurrent(); }
    check(); if (!folder) throw new Error('没有工程');
    const workspace = await realpath(folder.fsPath);
    // Verify physical containment before any build marker lookup, including the anchor.
    async function workspaceFile(uri: vscode.Uri): Promise<{ file: string; rel: string } | undefined> {
      if (uri.scheme !== 'file' || uri.authority !== folder!.authority
        || vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder!.toString()) return;
      const rel = relative(folder!.fsPath, uri.fsPath);
      if (!rel || !isSafeReadingSnippet(rel, '')) return;
      check(); const file = await realpath(uri.fsPath); check();
      const canonicalRel = relative(workspace, file);
      // Refuse even internal symlink aliases: the lexical project may not own the physical file.
      if (canonicalRel !== rel) return;
      const info = await stat(file); if (!info.isFile() || info.size > MAX_FILE_BYTES) return;
      signal.throwIfAborted(); assertCurrent();
      return { file, rel };
    }
    const anchor = await workspaceFile(document.uri);
    if (!anchor) throw new Error('当前文件不在安全范围内');
    const physicalRoot = await projectFor(anchor.file, workspace, check);
    async function slice(uri: vscode.Uri, line: number, before: number, after: number,
      expected?: { token: string; character: number }) {
      const allowed = await workspaceFile(uri);
      if (!allowed || !relative(physicalRoot, allowed.file)) return;
      if (await projectFor(allowed.file, workspace, check) !== physicalRoot) return;
      signal.throwIfAborted(); assertCurrent();
      const doc = uri.toString() === document.uri.toString() ? document : await vscode.workspace.openTextDocument(uri);
      signal.throwIfAborted(); assertCurrent();
      // VS Code may return a dirty buffer or await a provider; recheck containment after opening.
      if (!(await workspaceFile(uri)) || Buffer.byteLength(doc.uri.toString()) > 4096) return;
      if (!Number.isInteger(line) || line < 0 || line >= doc.lineCount) return;
      if (expected && doc.lineAt(line).text.slice(expected.character, expected.character + expected.token.length) !== expected.token) return;
      const from = Math.max(0, line - before), to = Math.min(doc.lineCount - 1, line + after);
      const lines: string[] = [];
      for (let i = from; i <= to; i++) {
        const full = doc.lineAt(i).text;
        if (full.length > 1400 || !isSafeReadingSnippet(allowed.rel, full)) return;
        lines.push(`${i + 1}: ${full.slice(0, 230)}`);
      }
      const text = lines.join('\n');
      if (!isSafeReadingSnippet(allowed.rel, text)) return;
      check();
      snapshots.set(doc, doc.version);
      return { file: allowed.rel, document: doc, version: doc.version, text: bounded(`${allowed.rel}:${from + 1}-${to + 1}\n${text}`) };

    }
    return slice;
  }
  const sourceLinks = new Map<string, SourceTarget>();
  function citation(sample: { file: string; document: vscode.TextDocument; text: string }, location: vscode.Range): string {
    if (!includeLinks || !sample.document.validateRange(location).isEqual(location)) return sample.text;
    const id = randomBytes(10).toString('hex');
    const label = `${sample.file}:${location.start.line + 1}`;
    sourceLinks.set(id, { id, label, document: sample.document, range: location });
    return `[[src:${id}]] ${sample.text}`;
  }
  function linksFor(answer: string): SourceLink[] {
    return [...sourceLinks.values()].filter(({ id }) => answer.includes(`[[src:${id}]]`)).map(({ id, label }) => ({ id, label }));
  }
  async function openLink(id: string): Promise<void> {
    const target = sourceLinks.get(id);
    if (!target) throw new Error('没有这个源码位置。');
    assertCurrent();
    const signal = AbortSignal.timeout(TOOL_MS);
    const slice = await reader(signal);
    if (!await slice(target.document.uri, target.range.start.line, 0, 0)) throw new Error('该源码位置已不可用。');
    assertCurrent(); signal.throwIfAborted();
    if (!target.document.validateRange(target.range).isEqual(target.range)) throw new Error('该源码位置已变更。');
    const editor = await vscode.window.showTextDocument(target.document, { preview: false, selection: target.range });
    editor.revealRange(target.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }
  async function collect(name: string, args: Readonly<Record<string, unknown>>, signal: AbortSignal): Promise<ToolResult> {
    const slice = await reader(signal);
    signal.throwIfAborted(); assertCurrent();
    const snippets: string[] = [];
    if (name === 'selection_context' && !Object.keys(args).length) {
      // The first prompt contains only selected material; ask for its immediate neighbours.
      const before = range.start.line - 1;
      const after = range.end.line + (range.end.character === 0 && range.end.line > range.start.line ? 0 : 1);
      if (before >= 0) {
        const s = await slice(document.uri, before, 7, 0);
        if (s) snippets.push(citation(s, new vscode.Range(new vscode.Position(before, 0), new vscode.Position(before, 0))));
      }
      if (after < document.lineCount) {
        const s = await slice(document.uri, after, 0, 7);
        if (s) snippets.push(citation(s, new vscode.Range(new vscode.Position(after, 0), new vscode.Position(after, 0))));
      }
    } else if (name === 'selection_definition' && Object.keys(args).length === 1 && typeof args.symbol === 'string'
      && /^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(args.symbol)) {
      const chosen = args.symbol;
      if (document.offsetAt(range.end) - document.offsetAt(range.start) > 10000) return denied();
      const source = document.getText(range);
      if (source.length > 10000) return denied();
      const match = [...source.matchAll(new RegExp('\\b' + chosen + '\\b', 'g'))];
      // Repeated spellings can denote different bindings; don't pick one at random.
      if (match.length !== 1 || !match[0]) return denied();
      const at = document.positionAt(document.offsetAt(range.start) + match[0].index);
      const locations = await definitionsAt(document.uri, at);
      signal.throwIfAborted(); assertCurrent();
      if (locations.length === 0 || (!includeLinks && locations.length !== 1)) return denied();
      const seen = new Set<string>();
      const candidates: string[] = [];
      for (const { uri, range: dest } of locations.slice(0, 4)) {
        const key = `${uri.toString()}:${dest.start.line}:${dest.start.character}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const s = await slice(uri, dest.start.line, 1, 8, { token: chosen, character: dest.start.character });
        if (!s) continue;
        const evidence = citation(s, new vscode.Range(dest.start,
          new vscode.Position(dest.start.line, dest.start.character + chosen.length)));
        candidates.push(locations.length > 1 ? bounded(evidence, 1150) : evidence);
        if (candidates.length === 2) break;
      }
      if (candidates.length && locations.length > 1) {
        snippets.push('语言服务返回多个位置。以下是已核实的候选，请展示候选供选择，不要擅自确定目标。');
      }
      snippets.push(...candidates);
    } else if (name === 'selection_callers' && !Object.keys(args).length) {
      const position = await selectionFunctionPosition(document, range);
      signal.throwIfAborted(); assertCurrent();
      if (!position) return denied();
      const targets = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', document.uri, position);
      signal.throwIfAborted(); assertCurrent();
      const matching = targets?.filter(t => t.uri.toString() === document.uri.toString() && t.selectionRange.contains(position));
      if (matching?.length !== 1) return denied();
      const callers = await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>('vscode.provideIncomingCalls', matching[0]);
      signal.throwIfAborted(); assertCurrent();
      for (const call of (callers ?? []).slice(0, 4)) {
        const site = call.fromRanges[0]; if (!site) continue;
        const s = await slice(call.from.uri, site.start.line, 2, 2);
        if (s) snippets.push(citation(s, site));
        if (snippets.length === 2) break;
      }
    }
    signal.throwIfAborted(); assertCurrent();
    if (!snippets.length) return denied();
    return { ok: true, text: bounded(snippets.join('\n\n')) };
  }
  const agent: AgentTooling = {
    maxRounds: 2, maxToolChars: MAX_EVIDENCE, assertCurrent,
    tools: [
      { name: 'selection_definition', parameters: { symbol: '选区内只出现一次的标识符' }, description: includeLinks ? '查询语言服务的声明/定义位置；有多个结果时返回可核实候选。仅函数体能证明实现。' : '查询语言服务给出的唯一声明/定义位置，并读取带行号的源码；仅函数体能证明实现。' },
      { name: 'selection_callers', parameters: {}, description: '查询选区所属函数的直接调用点，最多两个源码片段。' },
      { name: 'selection_context', parameters: {}, description: '补读同一文件紧邻选区的前后各八行。' },
    ],
    execute: async (name, args, parent) => {
      parent.throwIfAborted(); assertCurrent();
      const signal = AbortSignal.any([parent, AbortSignal.timeout(TOOL_MS)]);
      let stop!: () => void;
      const interrupted = new Promise<ToolResult>((resolve) => { stop = () => resolve(denied()); signal.addEventListener('abort', stop, { once: true }); });
      try {
        const result = await Promise.race([interrupted, collect(name, args, signal).catch(denied)]);
        parent.throwIfAborted(); assertCurrent(); return result;
      } finally { signal.removeEventListener('abort', stop); }
    },
  };

  return { agent, reader, assertCurrent, linksFor, openLink };
}

export function createReadingTools(anchor: Anchor): AgentTooling | undefined {
  return readingSession(anchor)?.agent;
}

/** A turn-scoped reader that can cite only successfully verified tool evidence. */
export function createFollowupReadingTools(anchor: Anchor) {
  const session = readingSession(anchor, true);
  if (session) return { agent: session.agent, linksFor: session.linksFor, openLink: session.openLink };
}

// Optional AI annotations on host-generated call links follow exactly the same policy as tools.
export async function readCallUsageContext(anchor: Anchor, calls: CallRelationships,
  versions: Map<string, {document: vscode.TextDocument; version: number}>, parent: AbortSignal): Promise<CallUsageInput[]> {
  const session = readingSession(anchor);
  if (!session || calls.incoming.kind !== 'ready') return [];
  const groups = calls.incoming.groups;
  const signal = AbortSignal.any([parent, AbortSignal.timeout(TOOL_MS)]);
  const work = async () => {
    const read = await session.reader(signal);
    const out: CallUsageInput[] = [];
    let attempts = 0, left = MAX_EVIDENCE;
    for (const group of groups) for (const site of group.sites) {
      if (++attempts > 8 || out.length >= 5 || left < 64) return out;
      const loc = calls.locations.get(site.id);
      if (!loc || (loc.snapshot && (loc.snapshot.document.version !== loc.snapshot.version || loc.snapshot.document.isClosed))) continue;
      const sample = await read(loc.uri, loc.range.start.line, 3, 3);
      if (!sample) continue;
      signal.throwIfAborted(); session.assertCurrent();
      const source = bounded(sample.text, left);
      left -= Buffer.byteLength(source);
      versions.set(loc.uri.toString(), {document: sample.document, version: sample.version});
      out.push({id:site.id, caller:group.name, file:sample.file, line:loc.range.start.line + 1, source});
    }
    return out;
  };
  let stop!: () => void;
  const timeout = new Promise<CallUsageInput[]>(resolve => { stop = () => resolve([]); signal.addEventListener('abort',stop,{once:true}); });
  try {
    const result = await Promise.race([work().catch(() => []), timeout]);
    parent.throwIfAborted(); session.assertCurrent(); return result;
  } finally { signal.removeEventListener('abort', stop); }
}
