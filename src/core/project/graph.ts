/**
 * 小图：把一条调用路径画成「谁调用谁」的三五节点图。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么值得画
 * ─────────────────────────────────────────────────────────────────────────
 * 有些关系用文字写反而更长：「`A::run` 调用 `B::dispatch`，`B::dispatch` 再调用
 * `C::consume`」这句话读者要在脑子里重新排一遍顺序；一张三层的小图一眼就看出来。
 * 但图只在**层级关系比句式清楚**时才值钱——超过十几个节点，图本身就成了迷宫，所以
 * 本模块只收一条路径上的节点，不上限地「把相关类都画出来」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 只画有证据的边
 * ─────────────────────────────────────────────────────────────────────────
 * 每条边都指向**支撑它的那一行代码**（clangd 给的调用点，或同文件内的调用表达式）。
 * 没有证据的边不画：读者点一下就该能核对「谁调用谁」不是模型编的。如果一条证据都
 * 没有（缺 clangd、没有符号索引），返回 `null` 而不是一张只有节点的空图——那种图
 * 传达不了任何关系，只是把同一份清单换了个排版。
 *
 * 本模块是纯函数：输入是面板已经拿到的调用关系（`CallSectionState`）与当前符号，
 * 输出是 `ReadingGraph`。不 import vscode、不解析源码、不发请求。
 */

import type { CallGroup, CallSectionState } from '../panel-model.ts';
import { MAX_GRAPH_EDGES, MAX_GRAPH_NODES } from './types.ts';
import type { GraphEdge, GraphNode, ReadingGraph } from './types.ts';

/** 造图用的当前符号（只取画图要的四样）。 */
export interface GraphSubject {
  symbolId: string;
  name: string;
  relPath: string;
  line: number;
  kind?: string;
}

/**
 * 调用点的位置。与面板的 `CallLocation` 结构兼容，但只取本模块要的两样。
 *
 * 为什么不让调用方先转成「relPath + line」：那份转换要用 `vscode.Uri`，属于 vscode
 * 层的事。core 只要一个能显示位置的字符串。
 */
export interface GraphCallSite {
  /** 相对工作区根的路径。 */
  relPath: string;
  /** 1-based 行号。 */
  line: number;
}

/** `siteIds` → 位置；没有的就当没有证据。 */
export type GraphSiteLookup = (id: string) => GraphCallSite | null;

/** 造图输入。 */
export interface ReadingGraphInput {
  subject: GraphSubject;
  /** 「谁调用了它」。 */
  incoming?: CallSectionState | undefined;
  /** 「它调用谁」。 */
  outgoing?: CallSectionState | undefined;
  /** 把面板的 site id 翻成位置；缺省时所有边都没有证据。 */
  site?: GraphSiteLookup;
  /** 图标题（调用方给，通常是符号名）；缺省用符号名。 */
  title?: string;
}

/** 一条候选边（还没做上限裁剪）。 */
interface PendingEdge {
  from: string;
  to: string;
  label: string;
  evidence?: { path: string; line: number };
}

/** 取一个 `ready` 分区的所有调用组；非 `ready` 视为该方向没有数据。 */
function groupsOf(state: CallSectionState | undefined): CallGroup[] {
  return state !== undefined && state.kind === 'ready' ? state.groups : [];
}

/** 节点 id：用「文件:行:名字」而不是组名——同名函数在不同文件里是两个节点。 */
function nodeIdOf(relPath: string, line: number, name: string): string {
  return `${relPath}:${line}:${name}`;
}

/**
 * 造一张小图。没有可用证据时返回 `null`（见文件头最后一段）。
 *
 * 边的方向统一成「调用者 → 被调用者」：
 * - 入边（`incoming` 的组）是 `调用者 → 当前符号`，证据是那个调用点；
 * - 出边（`outgoing` 的组）是 `当前符号 → 被调用者`，证据是当前符号里的调用点。
 */
export function toReadingGraph(input: ReadingGraphInput): ReadingGraph | null {
  const lookup = input.site ?? (() => null);
  const subject = input.subject;
  const rootId = nodeIdOf(subject.relPath, subject.line, subject.name);

  const nodes = new Map<string, GraphNode>();
  const edges: PendingEdge[] = [];

  const addNode = (node: GraphNode): void => {
    if (!nodes.has(node.id)) nodes.set(node.id, node);
  };
  addNode({
    id: rootId,
    name: subject.name,
    path: subject.relPath,
    line: subject.line,
    kind: subject.kind ?? 'function',
  });

  // 入边：调用者 → 当前符号。调用者节点的位置取它的**调用点**——那是我们在源码里
  // 真正能跳过去的一行；调用者自己的定义在不在这里，这份材料里没有。
  for (const group of groupsOf(input.incoming)) {
    for (const site of group.sites) {
      const at = lookup(site.id);
      if (at === null) continue;
      const id = nodeIdOf(at.relPath, at.line, group.name);
      addNode({ id, name: group.name, path: at.relPath, line: at.line, kind: 'function' });
      edges.push({ from: id, to: rootId, label: '调用', evidence: { path: at.relPath, line: at.line } });
    }
  }

  // 出边：当前符号 → 被调用者。证据是当前符号里的调用点（`site`），被调用者的位置
  // 优先用它自己的定义（`definitionId`），拿不到就落在调用点所在行。
  for (const group of groupsOf(input.outgoing)) {
    const definition = group.definitionId === undefined ? null : lookup(group.definitionId);
    for (const site of group.sites) {
      const at = lookup(site.id);
      if (at === null && definition === null) continue;
      const target = definition ?? (at as GraphCallSite);
      const id = nodeIdOf(target.relPath, target.line, group.name);
      addNode({ id, name: group.name, path: target.relPath, line: target.line, kind: 'function' });
      edges.push({
        from: rootId,
        to: id,
        label: '调用',
        ...(at !== null ? { evidence: { path: at.relPath, line: at.line } } : {}),
      });
    }
  }

  // 一条边都没有 → 没有可画的关系（见文件头）。只有节点不算图。
  if (edges.length === 0) return null;

  // 上限：先按「离当前符号近的优先」保留。入边与出边已经按组顺序收集，这里保持
  // 那个顺序，只在总量上截断——不做「重要性」排序，因为本模块拿不到调用次数。
  const keptEdges: GraphEdge[] = [];
  const used = new Set<string>([rootId]);
  for (const pending of edges) {
    if (keptEdges.length >= MAX_GRAPH_EDGES) break;
    if (!used.has(pending.from) && !used.has(pending.to)) {
      // 两个端点都不在图里——理论上不会发生（上面每加一条边都先 addNode），
      // 留着这条判断是为了将来加「跨两跳」时不撑破节点上限。
      if (used.size >= MAX_GRAPH_NODES) break;
    }
    used.add(pending.from);
    used.add(pending.to);
    keptEdges.push({
      from: pending.from,
      to: pending.to,
      label: pending.label,
      ...(pending.evidence !== undefined ? { evidence: pending.evidence } : {}),
    });
  }

  // 节点只保留被留下的边用到的那些，外加根节点。
  const keptNodes = [...nodes.values()].filter((node) => used.has(node.id)).slice(0, MAX_GRAPH_NODES);
  if (keptNodes.length === 0) return null;

  const withEvidence = keptEdges.filter((edge) => edge.evidence !== undefined).length;
  return {
    title: input.title ?? subject.name,
    root: rootId,
    nodes: keptNodes,
    edges: keptEdges,
    evidence: withEvidence === keptEdges.length ? 'static' : withEvidence === 0 ? 'none' : 'partial',
  };
}
