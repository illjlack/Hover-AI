/**
 * agentic 追问的**工具实现**：把「读文件 / 查定义 / 查调用者 / 列符号」接到 VS Code
 * 与语言服务上。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么单独一个文件
 * ─────────────────────────────────────────────────────────────────────────
 * 协议与循环在 `src/core/agent/**`，那里不能 import vscode（`architecture.test.ts`
 * 逐文件扫描）。工具要 `workspace.openTextDocument`、`executeDefinitionProvider`、
 * 调用层级与文档符号，所以只能落在 `src/vscode/**`。接缝是 core 的 `ToolExecutor`：
 * 循环只认「名字 + 参数 → `{ok, text}`」，不认任何具体工具。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 四条共同要求（缺一条都会变成一个用户可见的失败）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **越界即拒绝**。`path` 是相对工作区的路径，拒绝绝对路径、`..`、盘符与反斜杠；
 *    解析出的 URI 还必须落在某个工作区文件夹内。否则模型一句 `read_file
 *    {"path":"/etc/passwd"}` 就能把主机上的任意文件送进 prompt。
 * 2. **未信任工作区一律拒绝**。VS Code 的 Restricted Mode 下扩展不应读工作区文件；
 *    `crossFileSelectionDefinitions` 已经按同一条规则提早退，这里保持同一口径。
 * 3. **缺参数用中文说清缺哪个、格式是什么**。模型据此改一次参数就能成功，比收到
 *    英文 `undefined is not a string` 后再瞎猜强。
 * 4. **绝不抛异常**。失败的路径（文件不存在、语言服务没索引、用户取消）全部翻成
 *    `{ok:false, text}`；唯一例外是用户取消——此时把 `AbortError` 原样抛出去，让
 *    `runAgentLoop` 立刻收口（它已经区分「工具失败」与「用户取消」）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 事实来源必须诚实
 * ─────────────────────────────────────────────────────────────────────────
 * `find_callers` / `find_definition` 的答案来自语言服务（clangd）。调用关系查询
 * 不可用时**返回失败说明**，绝不用文本启发式（正则扫名字）冒充调用者：那会把
 * 「同名不同函数」当成调用关系，比「查不到」更误导读者。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 输出去向与长度
 * ─────────────────────────────────────────────────────────────────────────
 * 工具文本会原样进入下一轮 prompt（`runAgentLoop` 再用 `maxToolChars` 兜底）。所以
 * 这里不拼标题、不补空行、不重复文件头：每多一行都花 token。列表类结果分别封顶
 * 80 行 / 10 条 / 40 行 / 60 条，并在截断时用一句话说明「还有多少没返回」。
 */

import path from 'node:path';
import * as vscode from 'vscode';
import type { ToolExecutor, ToolResult, ToolSpec } from '../core/agent/types.ts';
import type { SyntaxHandle } from '../core/parse/treesitter.ts';
import { definitionsAt, findCallRelationshipsAt } from './call-hierarchy.ts';

/** `read_file` 单次最多返回的行数。 */
export const MAX_READ_LINES = 80;

/** `find_definition` 最多返回的候选定义数。 */
export const MAX_DEFINITIONS = 10;

/** `find_callers` 最多返回的调用点行数。 */
export const MAX_CALL_SITES = 40;

/** `list_symbols` 最多返回的符号条数。 */
export const MAX_SYMBOLS = 60;

/**
 * 四个工具的规格。顺序是 prompt 里出现的顺序，按「最常用 → 最专用」排：
 * 先读代码，再看定义，再看谁调用它，最后才需要整份符号表。
 */
const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'read_file',
    description: '读取工作区内某个文件的源码片段，单次最多 80 行。行号从 1 开始。',
    parameters: {
      path: '相对工作区的文件路径，例如 src/main.cpp',
      start: '起始行号（1-based）',
      end: '结束行号（1-based，含）',
    },
  },
  {
    name: 'find_definition',
    description: '用语言服务查某个位置上符号的定义（可跨文件）。只在有 clangd 索引时有结果。',
    parameters: {
      path: '相对工作区的文件路径',
      line: '符号所在行号（1-based）',
      character: '可选，符号所在列号（0-based），缺省为 0',
    },
  },
  {
    name: 'find_callers',
    description: '用语言服务查某个位置上的函数/方法的直接调用者。依赖 clangd 的调用层级，不可用时如实返回失败。',
    parameters: {
      path: '相对工作区的文件路径',
      line: '函数定义（签名行）所在行号（1-based）',
    },
  },
  {
    name: 'list_symbols',
    description: '列出某个文件里的符号（名字、种类、行号），最多 60 条，用于先看文件结构再决定读哪一段。',
    parameters: {
      path: '相对工作区的文件路径',
    },
  },
];

/** 只读的工具规格表（`runAgentLoop` 的 `tools` 与 prompt 的 `renderToolCatalog` 都读它）。 */
export const AGENT_TOOL_SPECS: readonly ToolSpec[] = Object.freeze(TOOL_SPECS);

/** `createAgentTools` 的依赖。`syntax` 与面板其它调用共用同一份懒初始化句柄。 */
export interface AgentToolsDeps {
  /** tree-sitter 句柄；`find_callers` 用它校验调用点，null 表示解析器不可用。 */
  syntax: () => Promise<SyntaxHandle | null>;
}

/** 工具集合：规格给 prompt，执行器给循环。 */
export interface AgentToolkit {
  tools: readonly ToolSpec[];
  execute: ToolExecutor;
}

/* ------------------------------------------------------------------ */
/* 一、参数与小工具                                                     */
/* ------------------------------------------------------------------ */

/** 一个解析成功的工作区文件。 */
interface ResolvedFile {
  uri: vscode.Uri;
  /** 统一成 POSIX 分隔符的相对路径（与 `relativePathOf` 同口径）。 */
  rel: string;
}

/** 失败结果的构造器：少写几十次 `{ ok: false, text }`。 */
function fail(text: string): ToolResult {
  return { ok: false, text };
}

/** 成功结果的构造器（同上的理由）。 */
function pass(text: string): ToolResult {
  return { ok: true, text };
}

/** 未信任工作区时给模型的一句话。 */
const UNTRUSTED_TEXT = '当前工作区未受信任（Restricted Mode），Hover AI 不读取工作区文件。请让用户在窗口顶部信任该工作区后重试。';

/** 没有工作区时的说明。 */
const NO_WORKSPACE_TEXT = '当前没有打开工作区文件夹，无法解析相对路径。';

/**
 * 把模型给的路径规范化成安全的工作区相对路径。
 *
 * 拒绝的五种写法都不是洁癖：绝对路径与盘符会跳出工作区，`..` 会跳出工作区，
 * 反斜杠在 POSIX 与 Windows 上含义不同、混用会让「看起来相对」的路径解析到别处。
 * 返回 `null` 表示这一条不可接受，由调用方给出中文原因。
 */
function normalizeRelative(raw: string): string | null {
  const unified = raw.trim().replace(/\\/g, '/');
  if (unified === '') return null;
  if (unified.startsWith('/')) return null;
  if (/^[A-Za-z]:/.test(unified)) return null;
  if (unified.split('/').includes('..')) return null;
  const normalized = path.posix.normalize(unified);
  if (normalized === '.' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) return null;
  return normalized;
}

/** `path.relative` 判定「file 在 root 之下」；与 `call-hierarchy.ts` 的 `isPathWithin` 同口径。 */
function isPathWithin(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

/** 当前工作区文件夹列表。 */
function workspaceFolders(): readonly vscode.WorkspaceFolder[] {
  return vscode.workspace.workspaceFolders ?? [];
}

/**
 * 相对工作区根的 POSIX 路径。
 *
 * 不 import `adapters.ts` 的 `relativePathOf`：本文件已被 `adapters.ts` 的追问请求器
 * import，反向再引 `adapters` 会形成一个只靠调用时序才安全的环。这里只有三行，
 * 口径与 `relativePathOf` 相同（`path.relative` + 统一分隔符）。
 */
function relativePathOf(uri: vscode.Uri): string {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (folder === undefined) return path.basename(uri.fsPath).split(path.sep).join('/');
  return path.relative(folder.uri.fsPath, uri.fsPath).split(path.sep).join('/');
}

/** 这个 URI 是否落在某个工作区文件夹内。 */
function isWithinWorkspace(uri: vscode.Uri): boolean {
  return workspaceFolders().some((folder) => folder.uri.scheme === uri.scheme
    && folder.uri.authority === uri.authority
    && isPathWithin(folder.uri.fsPath, uri.fsPath));
}

/**
 * 解析 `path` 参数：校验相对路径、优先级取「文件真实存在的那个工作区文件夹」。
 *
 * 多根工作区里同一个相对路径可能只存在于其中一个文件夹。逐个 `stat` 一次比猜更有用，
 * 而且 `stat` 的失败同时回答了「文件是否存在」——所以不存在时也返回失败，不会走到
 * `openTextDocument` 再抛一个英文异常。
 */
async function resolveFile(raw: string): Promise<ResolvedFile | ToolResult> {
  const relative = normalizeRelative(raw);
  if (relative === null) {
    return fail(`参数 path 不合法（${JSON.stringify(raw)}）：只接受工作区内的相对路径，例如 src/main.cpp；不接受绝对路径、盘符或 ..。`);
  }
  const folders = workspaceFolders();
  if (folders.length === 0) return fail(NO_WORKSPACE_TEXT);
  let joined: vscode.Uri | undefined;
  for (const folder of folders) {
    const candidate = vscode.Uri.joinPath(folder.uri, ...relative.split('/'));
    if (!isPathWithin(folder.uri.fsPath, candidate.fsPath)) continue;
    try {
      await vscode.workspace.fs.stat(candidate);
      joined = candidate;
      break;
    } catch {
      // 这个文件夹下没有该文件，继续看下一个。
    }
  }
  if (joined === undefined) {
    return fail(`工作区里找不到文件 ${relative}。请先确认路径（区分大小写），或用 list_symbols 查看目录内文件。`);
  }
  return { uri: joined, rel: relative };
}

/** 读取一个必填字符串参数；缺失或类型不对时返回中文说明。 */
function requireString(args: Readonly<Record<string, unknown>>, key: string, format: string): string | ToolResult {
  const value = args[key];
  if (typeof value !== 'string' || value.trim() === '') {
    return fail(`缺少参数 ${key}：应为${format}。请按该格式重新给出完整参数。`);
  }
  return value;
}

/** 读取一个必填整数参数（1-based 行号）；类型不对时返回中文说明。 */
function requireLine(args: Readonly<Record<string, unknown>>, key: string, format: string): number | ToolResult {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return fail(`缺少参数 ${key}：应为整数，表示${format}。`);
  }
  if (value < 1) return fail(`参数 ${key} 必须 ≥ 1（行号从 1 开始），收到 ${value}。`);
  return value;
}

/** 区分「工具结果」与「参数值」：参数值永远不是对象。 */
function isFailure(value: unknown): value is ToolResult {
  return typeof value === 'object' && value !== null && 'ok' in value;
}

/** 异常 → 可给模型看的一行（不带堆栈）。 */
function errorLine(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/* ------------------------------------------------------------------ */
/* 二、四个工具                                                         */
/* ------------------------------------------------------------------ */

/** `read_file`：按 1-based 行号读一段，最多 80 行。 */
async function readFile(args: Readonly<Record<string, unknown>>): Promise<ToolResult> {
  const rawPath = requireString(args, 'path', '相对工作区的文件路径，例如 src/main.cpp');
  if (isFailure(rawPath)) return rawPath;
  const start = requireLine(args, 'start', '起始行号（1-based）');
  if (isFailure(start)) return start;
  const end = requireLine(args, 'end', '结束行号（1-based，含）');
  if (isFailure(end)) return end;
  if (end < start) return fail(`参数 end（${end}）必须不小于 start（${start}）。`);

  const resolved = await resolveFile(rawPath);
  if (isFailure(resolved)) return resolved;
  const { uri, rel } = resolved;

  let document: vscode.TextDocument;
  try {
    document = await vscode.workspace.openTextDocument(uri);
  } catch (err) {
    return fail(`读不到文件 ${rel}：${errorLine(err)}`);
  }

  if (start > document.lineCount) {
    return fail(`起始行 ${start} 超出文件范围：${rel} 共 ${document.lineCount} 行。`);
  }
  const last = Math.min(end, document.lineCount, start + MAX_READ_LINES - 1);
  const lines: string[] = [];
  for (let line = start; line <= last; line += 1) {
    lines.push(document.lineAt(line - 1).text);
  }
  const header = `${rel}:${start}-${last}`;
  const note = last < end
    ? `\n…（本次只返回前 ${last - start + 1} 行；要继续请把 start 设为 ${last + 1}）`
    : '';
  return pass(`${header}\n${lines.join('\n')}${note}`);
}

/** `find_definition`：语言服务的定义位置，过滤到工作区内。 */
async function findDefinition(args: Readonly<Record<string, unknown>>): Promise<ToolResult> {
  const rawPath = requireString(args, 'path', '相对工作区的文件路径，例如 src/main.cpp');
  if (isFailure(rawPath)) return rawPath;
  const line = requireLine(args, 'line', '符号所在行号（1-based）');
  if (isFailure(line)) return line;
  const rawCharacter = args['character'];
  let character = 0;
  if (rawCharacter !== undefined) {
    if (typeof rawCharacter !== 'number' || !Number.isInteger(rawCharacter) || rawCharacter < 0) {
      return fail('参数 character 应为 ≥ 0 的整数（列号从 0 开始）。');
    }
    character = rawCharacter;
  }

  const resolved = await resolveFile(rawPath);
  if (isFailure(resolved)) return resolved;
  const { uri, rel } = resolved;

  const candidates = await definitionsAt(uri, new vscode.Position(line - 1, character));
  const unique = new Map<string, { file: string; line: number; character: number }>();
  for (const candidate of candidates) {
    if (!isWithinWorkspace(candidate.uri)) continue;
    const key = `${candidate.uri.toString()}:${candidate.range.start.line}:${candidate.range.start.character}`;
    unique.set(key, {
      file: relativePathOf(candidate.uri),
      line: candidate.range.start.line + 1,
      character: candidate.range.start.character + 1,
    });
  }
  const found = [...unique.values()].slice(0, MAX_DEFINITIONS);
  if (found.length === 0) {
    return fail(`语言服务没有在 ${rel}:${line}:${character} 返回工作区内的定义。可能项目索引尚未就绪（clangd 需要 compile_commands.json），或该位置不是符号。`);
  }
  const more = unique.size > found.length ? `\n…（还有 ${unique.size - found.length} 处未列出）` : '';
  return pass(`定义位置：\n${found.map((item) => `${item.file}:${item.line}:${item.character}`).join('\n')}${more}`);
}

/** `find_callers`：直接调用者来自语言服务的调用层级，不用文本启发式。 */
async function findCallers(
  args: Readonly<Record<string, unknown>>,
  deps: AgentToolsDeps,
  signal: AbortSignal,
): Promise<ToolResult> {
  const rawPath = requireString(args, 'path', '相对工作区的文件路径，例如 src/main.cpp');
  if (isFailure(rawPath)) return rawPath;
  const line = requireLine(args, 'line', '函数定义（签名行）所在行号（1-based）');
  if (isFailure(line)) return line;

  const resolved = await resolveFile(rawPath);
  if (isFailure(resolved)) return resolved;
  const { uri, rel } = resolved;

  const relationships = await findCallRelationshipsAt(uri, new vscode.Position(line - 1, 0), deps.syntax, signal);
  const incoming = relationships.incoming;
  if (incoming.kind === 'message') {
    // call-hierarchy 用同一种形态表达「没有调用者」与「语言服务没返回」。前者是事实，
    // 后者是失败——把它们混成失败会让模型声称「查不到调用者」，即使用力查过。
    if (incoming.message.includes('没有找到直接调用者')) return pass(incoming.message);
    return fail(incoming.message);
  }
  // `loading` 不会出现在 `findCallRelationshipsAt` 的返回值里（它同步算完才返回），
  // 但类型上仍在联合里；按「查不到」处理，不假装拿到了空清单。
  if (incoming.kind !== 'ready') return fail('语言服务的调用层级查询没有返回结果，请等待项目索引后重试。');
  const rows: string[] = [];
  for (const group of incoming.groups) {
    for (const site of group.sites) {
      if (rows.length >= MAX_CALL_SITES) break;
      rows.push(`${group.name}：${site.label}`);
    }
    if (rows.length >= MAX_CALL_SITES) break;
  }
  if (rows.length === 0) return pass(`当前项目里没有找到 ${rel}:${line} 的直接调用者。`);
  const more = rows.length >= MAX_CALL_SITES ? `\n…（调用点较多，仅列出前 ${MAX_CALL_SITES} 条）` : '';
  return pass(`直接调用者（调用点）：\n${rows.join('\n')}${more}`);
}

/**
 * `SymbolKind` 的中文名。用**数字下标**而不是 `vscode.SymbolKind.Function` 做键：
 * 本模块在单测里会被导入 `vscode` 桩模块，桩没有 `SymbolKind`；在模块顶层读它会在
 * import 阶段就抛。数字值是 VS Code 稳定 API（`File=0 … TypeParameter=25`）。
 */
const SYMBOL_KIND_NAMES: readonly string[] = Object.freeze([
  '文件', '模块', '命名空间', '包', '类', '方法', '属性', '字段', '构造函数', '枚举',
  '接口', '函数', '变量', '常量', '字符串', '数字', '布尔', '数组', '对象', '键',
  '空', '枚举成员', '结构体', '事件', '运算符', '类型参数',
]);

/** 一个符号的中文种类名；未知值给「符号」。 */
function symbolKindName(kind: number): string {
  return SYMBOL_KIND_NAMES[kind] ?? '符号';
}

/** `list_symbols`：文档符号的最简清单。 */
async function listSymbols(args: Readonly<Record<string, unknown>>): Promise<ToolResult> {
  const rawPath = requireString(args, 'path', '相对工作区的文件路径，例如 src/main.cpp');
  if (isFailure(rawPath)) return rawPath;

  const resolved = await resolveFile(rawPath);
  if (isFailure(resolved)) return resolved;
  const { uri, rel } = resolved;

  let document: vscode.TextDocument;
  try {
    document = await vscode.workspace.openTextDocument(uri);
  } catch (err) {
    return fail(`读不到文件 ${rel}：${errorLine(err)}`);
  }
  const symbols = await vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[]>(
    'vscode.executeDocumentSymbolProvider', document.uri,
  );
  if (symbols === undefined || symbols.length === 0) {
    return fail(`语言服务没有返回 ${rel} 的文档符号。可能项目索引尚未就绪，或该文件不受语言服务支持。`);
  }

  const rows: string[] = [];
  const visit = (entries: readonly (vscode.DocumentSymbol | vscode.SymbolInformation)[], depth: number): void => {
    for (const symbol of entries) {
      if (rows.length >= MAX_SYMBOLS) return;
      const start = 'selectionRange' in symbol ? symbol.selectionRange.start : symbol.location.range.start;
      rows.push(`${'  '.repeat(depth)}${symbol.name} ${symbolKindName(symbol.kind)} ${start.line + 1}`);
      if ('children' in symbol && Array.isArray(symbol.children) && symbol.children.length > 0) {
        visit(symbol.children, depth + 1);
      }
    }
  };
  visit(symbols, 0);

  const more = rows.length >= MAX_SYMBOLS ? `\n…（符号较多，仅列出前 ${MAX_SYMBOLS} 条）` : '';
  return pass(`符号（名字 种类 行号）：\n${rows.join('\n')}${more}`);
}

/* ------------------------------------------------------------------ */
/* 三、装配                                                             */
/* ------------------------------------------------------------------ */

/**
 * 造一组工具。返回值直接给 `runAgentLoop` 的 `{ tools, execute }`。
 *
 * 执行器是**无状态**的：每次调用现解析路径、现读文档，不缓存文件内容——追问期间
 * 用户可能刚改过代码，缓存只会让模型引用旧行。取消由 `signal` 透传给语言服务与
 * 各自的 `throwIfAborted`。
 */
export function createAgentTools(deps: AgentToolsDeps): AgentToolkit {
  const execute: ToolExecutor = async (name, args, signal): Promise<ToolResult> => {
    try {
      if (vscode.workspace.isTrusted === false) return fail(UNTRUSTED_TEXT);
      if (signal.aborted) signal.throwIfAborted();
      switch (name) {
        case 'read_file':
          return await readFile(args);
        case 'find_definition':
          return await findDefinition(args);
        case 'find_callers':
          return await findCallers(args, deps, signal);
        case 'list_symbols':
          return await listSymbols(args);
        default:
          return fail(`没有名为 ${JSON.stringify(name)} 的动作。可选动作只有：read_file、find_definition、find_callers、list_symbols。`);
      }
    } catch (err) {
      // 用户取消必须原样抛：循环据此立刻收口，不当成「这个工具失败了」继续下一轮。
      if (signal.aborted) throw err;
      return fail(`动作 ${name} 执行失败：${errorLine(err)}`);
    }
  };
  return { tools: AGENT_TOOL_SPECS, execute };
}
