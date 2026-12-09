/**
 * `src/core/project/graph.ts` 的单元测试。
 *
 * 钉住的是「一张图什么时候该画、什么时候不该画」——不是 SVG 或布局：
 *
 * 1. **没有证据就不画**：缺 clangd 时调用关系是一句「暂无」，此时返回 `null`，
 *    而不是画一张只有节点、没有任何关系的空图（那只是把清单换个排版）。
 * 2. **边指回证据行**：每条边都带支撑它的代码位置，读者点一下能核对。
 * 3. **上限生效**：超过 `MAX_GRAPH_EDGES` 的边被截掉，不撑爆面板。
 * 4. **证据等级如实**：全部边有证据是 `static`，部分有是 `partial`。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { toReadingGraph } from '../../src/core/project/graph.ts';
import type { GraphCallSite } from '../../src/core/project/graph.ts';
import { MAX_GRAPH_EDGES, MAX_GRAPH_NODES } from '../../src/core/project/types.ts';
import type { CallGroup, CallSectionState } from '../../src/core/panel-model.ts';

const SUBJECT = { symbolId: 's', name: 'Dispatch', relPath: 'src/dispatch.cpp', line: 40 };

/** 一张 id → 位置的表，模拟面板的 `callLocations`。 */
function sites(table: Record<string, GraphCallSite>) {
  return (id: string): GraphCallSite | null => table[id] ?? null;
}

function ready(groups: CallGroup[]): CallSectionState {
  return { kind: 'ready', groups };
}

test('toReadingGraph：没有任何调用关系时返回 null（不画空图）', () => {
  const graph = toReadingGraph({
    subject: SUBJECT,
    incoming: { kind: 'message', message: '暂无调用者' },
    outgoing: { kind: 'message', message: '暂无被调用' },
  });
  assert.equal(graph, null);
});

test('toReadingGraph：只有调用组但没有位置证据时也返回 null', () => {
  // 分组存在，但 site id 查不到位置——等于没有证据。
  const graph = toReadingGraph({
    subject: SUBJECT,
    incoming: ready([{ name: 'Loop', sites: [{ id: 'x', label: 'a.cpp:1', column: 1 }] }]),
    site: () => null,
  });
  assert.equal(graph, null);
});

test('toReadingGraph：入边方向是「调用者 → 当前符号」，带证据行', () => {
  const graph = toReadingGraph({
    subject: SUBJECT,
    incoming: ready([{ name: 'Loop', sites: [{ id: 'i1', label: 'main.cpp:88', column: 3 }] }]),
    site: sites({ i1: { relPath: 'src/main.cpp', line: 88 } }),
  });
  assert.ok(graph !== null);
  assert.equal(graph.evidence, 'static');
  const edge = graph.edges[0];
  assert.equal(edge?.label, '调用');
  assert.equal(edge?.navigationId, 'i1');
  assert.deepEqual(edge?.evidence, { id: 'i1', path: 'src/main.cpp', line: 88 });
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  assert.equal(byId.get(edge!.from)?.name, 'Loop');
  assert.equal(byId.get(edge!.to)?.name, 'Dispatch');
});

test('toReadingGraph：出边方向是「当前符号 → 被调用者」，优先落在被调用者定义上', () => {
  const graph = toReadingGraph({
    subject: SUBJECT,
    outgoing: ready([{
      name: 'Consume',
      sites: [{ id: 'o1', label: 'dispatch.cpp:52', column: 5 }],
      definitionId: 'd1',
    }]),
    site: sites({
      o1: { relPath: 'src/dispatch.cpp', line: 52 },
      d1: { relPath: 'src/consume.cpp', line: 12 },
    }),
  });
  assert.ok(graph !== null);
  const edge = graph.edges[0];
  const target = graph.nodes.find((node) => node.id === edge!.to);
  assert.equal(target?.name, 'Consume');
  // 节点落在定义位置，边仍指回调用点。
  assert.equal(target?.path, 'src/consume.cpp');
  assert.equal(edge?.navigationId, 'd1');
  assert.deepEqual(edge?.evidence, { id: 'o1', path: 'src/dispatch.cpp', line: 52 });
});

test('toReadingGraph：部分边有证据时等级为 partial', () => {
  const graph = toReadingGraph({
    subject: SUBJECT,
    incoming: ready([{ name: 'Loop', sites: [{ id: 'i1', label: 'main.cpp:1', column: 1 }] }]),
    outgoing: ready([{
      name: 'Consume',
      sites: [{ id: 'o1', label: 'dispatch.cpp:52', column: 5 }],
      definitionId: 'd1',
    }]),
    // 只给 d1，不给 o1：出边就没有证据了。
    site: sites({
      i1: { relPath: 'src/main.cpp', line: 1 },
      d1: { relPath: 'src/consume.cpp', line: 12 },
    }),
  });
  assert.ok(graph !== null);
  assert.equal(graph.evidence, 'partial');
});

test('toReadingGraph：当前符号节点始终在图里，且只有一份', () => {
  const graph = toReadingGraph({
    subject: SUBJECT,
    incoming: ready([
      { name: 'A', sites: [{ id: 'a', label: 'a.cpp:1', column: 1 }] },
      { name: 'B', sites: [{ id: 'b', label: 'b.cpp:2', column: 1 }] },
    ]),
    site: sites({ a: { relPath: 'src/a.cpp', line: 1 }, b: { relPath: 'src/b.cpp', line: 2 } }),
  });
  assert.ok(graph !== null);
  const roots = graph.nodes.filter((node) => node.name === 'Dispatch');
  assert.equal(roots.length, 1);
});

test('toReadingGraph：超过边上限时截断，节点数不超过边用到的集合', () => {
  const groups: CallGroup[] = [];
  const table: Record<string, GraphCallSite> = {};
  for (let at = 0; at < MAX_GRAPH_EDGES + 5; at += 1) {
    table[`s${at}`] = { relPath: `src/f${at}.cpp`, line: at + 1 };
    groups.push({ name: `F${at}`, sites: [{ id: `s${at}`, label: `f${at}.cpp:${at + 1}`, column: 1 }] });
  }
  const graph = toReadingGraph({ subject: SUBJECT, incoming: ready(groups), site: sites(table) });
  assert.ok(graph !== null);
  assert.equal(graph.edges.length, Math.min(MAX_GRAPH_EDGES, MAX_GRAPH_NODES - 1));
  const ids = new Set(graph.nodes.map((node) => node.id));
  assert.ok(graph.edges.every((edge) => ids.has(edge.from) && ids.has(edge.to)));
  // 每个节点都被至少一条留下的边引用。
  const referenced = new Set(graph.edges.flatMap((edge) => [edge.from, edge.to]));
  for (const node of graph.nodes) assert.ok(referenced.has(node.id), `节点 ${node.id} 没有边`);
});

test('toReadingGraph：标题缺省用符号名', () => {
  const graph = toReadingGraph({
    subject: SUBJECT,
    incoming: ready([{ name: 'Loop', sites: [{ id: 'i1', label: 'm.cpp:1', column: 1 }] }]),
    site: sites({ i1: { relPath: 'src/main.cpp', line: 1 } }),
  });
  assert.equal(graph?.title, 'Dispatch');
});
