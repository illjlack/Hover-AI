/**
 * 问题 3 的行为验收：调用图的中心、清单与证据必须绑定**实际查询的那个符号**。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 原始形态
 * ─────────────────────────────────────────────────────────────────────────
 * 先打开函数 A 的讲解，再选中函数 B 查看调用关系。结果图中心仍是 A，边却取自 B。
 * 两处根因，本文件各钉一条：
 *
 * 1. **图中心从 `state.symbol` 反推**。查询可能来自编辑器选区里的 B（代码分析路径），
 *    而 `state.symbol` 还停在 A。修复后主体由 `CallRelationships.subject` 随结果回来，
 *    `buildCallGraph` 只认它，拿不到就不画图（而不是画一个错中心）。
 * 2. **在途请求被静默丢弃**。旧实现在 `callRequest !== undefined` 时直接 `return`，
 *    于是「A 的调用请求还没回来，用户又对 B 点了调用关系」会被吃掉，最后落地的是 A。
 *    修复后按 `(来源, 主体, 版本)` 组键：同键去重，异键**抢占**——abort 旧的、发新的，
 *    旧请求晚到的结果靠 controller 身份比对丢弃。
 *
 * 测试手法与 `panel-controller.test.ts` 相同：`'vscode'` 解析成最小桩，假视图收集
 * 出站 `state` 消息。断言只看出站 payload（用户看到的就是它），不读私有字段。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import type { PanelSymbol } from '../../src/core/panel-model.ts';
import type { CallRelationships } from '../../src/vscode/call-hierarchy.ts';
import type { ReadingGraph } from '../../src/core/project/types.ts';

const VSCODE_STUB = `export const commands = { executeCommand: async () => undefined };
export const Uri = {
  file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => 'file://' + p }),
  joinPath: (base, ...parts) => {
    const fsPath = [base.fsPath, ...parts].join('/');
    return { fsPath, path: fsPath, scheme: 'file', toString: () => 'file://' + fsPath };
  },
};
// \`relativePathOf\` 靠它把绝对路径折成相对工作区根；桩必须给同一个根，否则图里的
// 证据路径与地图、阅读路径的口径对不上。
export const workspace = {
  getWorkspaceFolder: (uri) => (uri.fsPath.startsWith('/ws/')
    ? { uri: { fsPath: '/ws', path: '/ws', scheme: 'file', toString: () => 'file:///ws' } }
    : undefined),
};
export default { commands, Uri, workspace };`;

const VSCODE_STUB_URL = 'data:text/javascript,' + encodeURIComponent(VSCODE_STUB);
const VSCODE_STUB_HOOK =
  'data:text/javascript,' +
  encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: ${JSON.stringify(VSCODE_STUB_URL)}, shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`);

register(VSCODE_STUB_HOOK);

const panelPromise = import('../../src/vscode/panel.ts');

/* ------------------------------------------------------------------ */
/* 脚手架                                                              */
/* ------------------------------------------------------------------ */

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

async function flush(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

interface FakeView {
  readonly view: unknown;
  readonly posted: { type: string; payload?: unknown }[];
  send(raw: unknown): void;
  disconnect(): void;
  latestState(): Record<string, unknown> | undefined;
}

function makeView(): FakeView {
  const posted: { type: string; payload?: unknown }[] = [];
  let onMessage: ((raw: unknown) => void) | undefined;
  let onDispose: (() => void) | undefined;
  const view = {
    visible: true,
    webview: {
      options: {}, html: '', cspSource: 'vscode-resource:',
      asWebviewUri: (uri: unknown) => uri,
      postMessage: async (message: { type: string; payload?: unknown }) => { posted.push(message); return true; },
      onDidReceiveMessage: (fn: (raw: unknown) => void) => { onMessage = fn; return { dispose: () => {} }; },
    },
    onDidDispose: (fn: () => void) => { onDispose = fn; return { dispose: () => {} }; },
    onDidChangeVisibility: () => ({ dispose: () => {} }),
    show: () => {},
  };
  return {
    view,
    posted,
    disconnect: () => onDispose?.(),
    send: (raw) => {
      assert.ok(onMessage !== undefined, '视图尚未注册 onDidReceiveMessage');
      onMessage(raw);
    },
    latestState: () => {
      for (let i = posted.length - 1; i >= 0; i -= 1) {
        const entry = posted[i];
        if (entry !== undefined && entry.type === 'state') return entry.payload as Record<string, unknown>;
      }
      return undefined;
    },
  };
}

function sym(id: string, name = id, line = 10): PanelSymbol {
  return {
    symbolId: id,
    name,
    subtitle: `方法 · ${name}.cpp:${line}`,
    relPath: `src/${name}.cpp`,
    line,
    bodyHash: null,
    languageId: 'cpp',
  };
}

/** 一个调用点 id：与真实链路一样是随机的，测试只关心它能不能翻回位置。 */
function siteId(name: string, line: number): string {
  return `${name}@${line}`;
}

/** 造一份「查询命中 A」的调用关系。响应文件是 A.cpp，调用点在 A.cpp:20。 */
function relationships(
  subject: { id: string; name: string; relPath: string; line: number; character?: number },
  incomingSites: readonly { id: string; relPath: string; line: number }[],
): CallRelationships {
  // 只造 `callGraph` 真正会读的字段（`uri` 用于 `relativePathOf`，`range.start` 用于
  // 行号），完整 Uri/Position 的其余成员与本缺陷无关，用 `as never` 过类型。
  const locations = new Map<string, CallRelationships['locations'] extends ReadonlyMap<string, infer L> ? L : never>();
  for (const site of incomingSites) {
    locations.set(site.id, {
      uri: vscodeUri(site.relPath),
      range: { start: { line: site.line - 1, character: 4 }, end: { line: site.line - 1, character: 10 } },
    } as never);
  }
  return {
    subject: {
      symbolId: subject.id,
      name: subject.name,
      relPath: subject.relPath,
      line: subject.line,
      character: subject.character ?? 4,
      source: 'panel',
    },
    incoming: {
      kind: 'ready',
      groups: incomingSites.length === 0 ? [] : [{
        name: `${subject.name}_caller`,
        sites: incomingSites.map((site) => ({ id: site.id, label: `${site.relPath}:${site.line}`, column: 5 })),
      }],
    },
    outgoing: { kind: 'ready', groups: [] },
    locations,
  };
}

/** 与 `relativePathOf` 同形状的绝对 Uri 桩；工作区根由 `deps` 里的 `workspaceRoot` 决定。 */
function vscodeUri(relPath: string): { fsPath: string; path: string; scheme: string; toString(): string } {
  const fsPath = `/ws/${relPath}`;
  return { fsPath, path: fsPath, scheme: 'file', toString: () => `file://${fsPath}` };
}

interface Harness {
  controller: {
    resolveWebviewView(view: unknown, ctx: unknown, token: unknown): void;
    showSymbol(s: PanelSymbol, o: { preserveFocus: boolean; showCallRelationships?: boolean }): Promise<void>;
    postProposals: import('../../src/vscode/panel.ts').PanelController['postProposals'];
    dispose(): void;
  };
  view: FakeView;
  calls: { symbolId: string; signal: AbortSignal }[];
  logs: { event: string; data?: Record<string, unknown> }[];
}

async function setup(findCalls: (symbol: PanelSymbol, signal: AbortSignal) => Promise<CallRelationships>, extra: Partial<import('../../src/vscode/panel.ts').PanelDeps> = {}): Promise<Harness> {
  const { PanelController } = await panelPromise;
  const calls: { symbolId: string; signal: AbortSignal }[] = [];
  const logs: { event: string; data?: Record<string, unknown> }[] = [];
  const controller = new PanelController({
    requestLayer: async () => ({ kind: 'message', message: 'n/a' }) as never,
    requestFollowup: async () => '',
    locate: async () => {},
    copy: async () => {},
    log: (event, data) => logs.push({ event, ...(data === undefined ? {} : { data }) }),
    findCalls: (symbol, signal) => {
      calls.push({ symbolId: symbol.symbolId, signal });
      return findCalls(symbol, signal);
    },
    ...extra,
    panelTimeoutMs: 2000,
    extensionUri: { fsPath: '/ext', path: '/ext', scheme: 'file', toString: () => 'file:///ext' } as never,
  });
  const view = makeView();
  controller.resolveWebviewView(view.view as never, {} as never, {} as never);
  view.send({ type: 'ready' });
  await flush(1);
  return { controller: controller as unknown as Harness['controller'], view, calls, logs };
}

function graphOf(state: Record<string, unknown> | undefined): ReadingGraph | undefined {
  const graph = state?.['callGraph'] as { kind?: string; graph?: ReadingGraph } | undefined;
  return graph?.kind === 'ready' ? graph.graph : undefined;
}

/* ------------------------------------------------------------------ */
/* 问题 3（上半）：图中心 = 实际查询的符号                              */
/* ------------------------------------------------------------------ */

test('问题3：图中心名字与行号来自查询结果的主体，不取自面板里残留的旧符号', async () => {
  // 面板里先展示 A（state.symbol = A）。随后查询的是 B（代码分析路径的形态），
  // 结果主体也是 B。旧实现会拿 state.symbol 画中心 → 中心是 A。
  const h = await setup(async (symbol) => relationships(
    { id: symbol.symbolId, name: 'B', relPath: 'src/B.cpp', line: 42 },
    [{ id: siteId('A', 20), relPath: 'src/B.cpp', line: 20 }],
  ));
  // 先用 A 建立面板状态（不带调用关系）。
  await h.controller.showSymbol(sym('A'), { preserveFocus: true });
  await flush(2);

  // 再查询 B——注意这里查询用的符号本身就是 B，面板状态随 showSymbol 切到 B。
  await h.controller.showSymbol(sym('B'), { preserveFocus: true, showCallRelationships: true });
  await flush(6);

  const graph = graphOf(h.view.latestState());
  assert.ok(graph !== undefined, '有证据的边就该画出图');
  const root = graph.nodes.find((node) => node.id === graph.root);
  assert.equal(root?.name, 'B', '图中心必须是查询命中的 B，不能是 `state.symbol` 里的残留');
  assert.equal(root?.line, 42);
});

test('问题3：结果没有主体时不出图（宁可空着，也不画一个错中心的图）', async () => {
  const h = await setup(async () => ({
    incoming: { kind: 'ready', groups: [] },
    outgoing: { kind: 'ready', groups: [] },
    locations: new Map(),
  }));
  await h.controller.showSymbol(sym('B'), { preserveFocus: true, showCallRelationships: true });
  await flush(6);
  assert.equal(graphOf(h.view.latestState()), undefined);
});

test('问题3：证据链接绑定到本次查询的调用点（点击后停在对应文件与行）', async () => {
  const h = await setup(async (symbol) => relationships(
    { id: symbol.symbolId, name: 'B', relPath: 'src/B.cpp', line: 42 },
    [{ id: siteId('caller', 77), relPath: 'src/caller.cpp', line: 77 }],
  ));
  await h.controller.showSymbol(sym('B'), { preserveFocus: true, showCallRelationships: true });
  await flush(6);

  const graph = graphOf(h.view.latestState());
  assert.ok(graph !== undefined);
  const edge = graph.edges.find((candidate) => candidate.evidence !== undefined);
  assert.ok(edge !== undefined, '有调用点就该有带证据的边');
  assert.equal(edge.evidence?.path, 'src/caller.cpp', '证据路径必须是调用点所在文件');
  assert.equal(edge.evidence?.line, 77, '证据行号必须是调用点所在行');
});

/* ------------------------------------------------------------------ */
/* 问题 3（下半）：A 的旧请求晚于 B 返回                                */
/* ------------------------------------------------------------------ */

test('问题3：A 的旧查询晚于 B 返回时不覆盖 B（旧结果按 controller 身份丢弃）', async () => {
  const pendingA = deferred<CallRelationships>();
  const pendingB = deferred<CallRelationships>();

  const h = await setup((symbol) => {
    // 后发的请求（B）后 settle；先发的请求（A）故意最后才 settle。
    return symbol.symbolId === 'A' ? pendingA.promise : pendingB.promise;
  });

  // 注意：`showSymbol` 会在最后 `await loadCalls()`，请求在途时**不能 await 它**，
  // 否则测试会卡在请求上。`void` 让它在后台推进，用 `flush` 走到发请求那一步。
  void h.controller.showSymbol(sym('A'), { preserveFocus: true, showCallRelationships: true });
  await flush(2);
  assert.deepEqual(h.calls.map((call) => call.symbolId), ['A']);

  // 用户发现看错符号，立刻对 B 点调用关系：B 必须真正发出去，而不是被静默丢弃。
  void h.controller.showSymbol(sym('B'), { preserveFocus: true, showCallRelationships: true });
  await flush(2);
  assert.deepEqual(h.calls.map((call) => call.symbolId), ['A', 'B'], 'B 的查询必须发出去（旧实现会吃掉它）');
  assert.equal(h.calls[0]?.signal.aborted, true, 'A 的在途请求应被抢占并 abort');

  // B 先回来 → 落地 B。
  pendingB.resolve(relationships(
    { id: 'B', name: 'B', relPath: 'src/B.cpp', line: 42 },
    [{ id: siteId('bCaller', 33), relPath: 'src/b_caller.cpp', line: 33 }],
  ));
  await flush(6);
  let graph = graphOf(h.view.latestState());
  assert.ok(graph !== undefined);
  assert.equal(graph.nodes.find((node) => node.id === graph?.root)?.name, 'B');

  // A 的旧结果姗姗来迟：必须被丢弃，面板仍是 B。
  pendingA.resolve(relationships(
    { id: 'A', name: 'A', relPath: 'src/A.cpp', line: 10 },
    [{ id: siteId('aCaller', 99), relPath: 'src/a_caller.cpp', line: 99 }],
  ));
  await flush(6);
  graph = graphOf(h.view.latestState());
  assert.equal(graph?.nodes.find((node) => node.id === graph.root)?.name, 'B', 'A 的晚到结果不得把图中心换回 A');
  assert.ok(!graph?.edges.some((edge) => edge.evidence?.path === 'src/a_caller.cpp'), 'A 的证据不得混进来');
});

test('问题3：同一符号的调用查询在途时重复点「刷新」不重复发请求', async () => {
  const pending = deferred<CallRelationships>();
  const h = await setup(() => pending.promise);
  void h.controller.showSymbol(sym('B'), { preserveFocus: true, showCallRelationships: true });
  await flush(2);
  assert.equal(h.calls.length, 1);

  // 在途时再点刷新：主体与文档版本都没变 → 同一个键，直接返回。
  h.view.send({ type: 'refresh-calls' });
  await flush(4);
  assert.equal(h.calls.length, 1, '同一主体、同一版本的重复刷新在途时应直接返回');

  pending.resolve(relationships({ id: 'B', name: 'B', relPath: 'src/B.cpp', line: 42 }, []));
  await flush(4);

  // 查询结束后再刷新是**新查询**（用户点刷新就是要重查），应当真的发出去。
  const second = deferred<CallRelationships>();
  h.view.send({ type: 'refresh-calls' });
  await flush(4);
  assert.equal(h.calls.length, 2);
  second.resolve(relationships({ id: 'B', name: 'B', relPath: 'src/B.cpp', line: 42 }, []));
  await flush(4);
});

test('问题3：同 symbolId 仅文档版本变化时，旧的在途请求必须被真正 abort', async () => {
  // 这条覆盖的是**抢占分支**本身。上一条用例的 abort 来自 `enterSymbol → resetCalls`，
  // 所以「抢占时忘了 abort」不会被它发现（旧实现正是这样，旧查询与 8s 定时器会空跑）。
  // 这里让 symbolId 不变、只改 documentVersion，逼请求走「异键 → 抢占」这条路。
  const pendingV1 = deferred<CallRelationships>();
  const pendingV2 = deferred<CallRelationships>();
  const h = await setup((symbol) => (symbol.documentVersion === 2 ? pendingV2.promise : pendingV1.promise));

  const v1 = { ...sym('B'), documentVersion: 1 };
  const v2 = { ...sym('B'), documentVersion: 2 };
  void h.controller.showSymbol(v1, { preserveFocus: true, showCallRelationships: true });
  await flush(2);
  assert.equal(h.calls.length, 1);

  void h.controller.showSymbol(v2, { preserveFocus: true, showCallRelationships: true });
  await flush(2);
  assert.equal(h.calls.length, 2, '版本变化必须发出新查询');
  assert.equal(h.calls[0]?.signal.aborted, true, '旧版本的在途请求必须被 abort，不能只靠身份守卫丢弃结果');

  pendingV2.resolve(relationships(
    { id: 'B', name: 'B', relPath: 'src/B.cpp', line: 42 },
    [{ id: siteId('callerV2', 42), relPath: 'src/caller.cpp', line: 42 }],
  ));
  await flush(6);
  pendingV1.resolve(relationships(
    { id: 'B', name: 'B', relPath: 'src/B.cpp', line: 1 },
    [{ id: siteId('callerV1', 1), relPath: 'src/old.cpp', line: 1 }],
  ));
  await flush(6);
  const finalGraph = graphOf(h.view.latestState());
  const root = finalGraph?.nodes.find((node) => node.id === finalGraph?.root);
  assert.equal(root?.line, 42, '落地的是新版本的结果');
  assert.ok(!finalGraph?.edges.some((edge) => edge.evidence?.path === 'src/old.cpp'), '旧版本的证据不得混进来');
});

test('explicit AI related-links ranking annotates issued targets, restores locally and discards stale completion', async () => {
  let ranks = 0, jumped = '', staleSignal: AbortSignal | undefined;
  const late = deferred<import('../../src/core/search-filter.ts').SearchFilterResult>();
  const h = await setup(async symbol => relationships(
    { id: symbol.symbolId, name: symbol.name, relPath: 'src/subject.cpp', line: 42 },
    [{ id: 'alpha', relPath: 'src/first.cpp', line: 3 }, { id: 'beta', relPath: 'src/second.cpp', line: 9 }]), {
    filterProposals: async (_query, items, signal) => {
      ranks++;
      assert.deepEqual(items.map(row => row.targetId), ['alpha', 'beta']);
      if (ranks === 2) { staleSignal = signal; return late.promise; }
      return { status: 'filtered', items: [items[1]!], reasons: { beta: 'AI 推荐：入口调用' } };
    },
    revealCall: async loc => { jumped = loc.uri.path + ':' + loc.range.start.line + ':' + loc.range.start.character; },
  });
  try {
    await h.controller.showSymbol(sym('A'), { preserveFocus: true, showCallRelationships: true });
    assert.equal(ranks, 0);
    h.view.send({ type: 'filter-related' }); await flush(3);
    const ranking = h.view.latestState()?.['relatedRanking'] as { links: {id:string; reason:string}[] };
    assert.deepEqual(ranking.links.map(l => [l.id, l.reason]), [['beta', 'AI 推荐：入口调用'], ['alpha', '本地候选 · 未获 AI 推荐']]);
    h.view.send({ type: 'jump-to-call', id: ranking.links[0]!.id }); await flush(2);
    assert.equal(jumped, '/ws/src/second.cpp:8:4');
    h.view.send({ type: 'restore-related' }); await flush(1);
    assert.equal(h.view.latestState()?.['relatedRanking'], undefined);
    assert.equal(ranks, 1);
    h.view.send({ type: 'filter-related' }); await flush(1);
    await h.controller.showSymbol(sym('B'), { preserveFocus: true });
    assert.equal(staleSignal?.aborted, true);
    late.resolve({status:'filtered', items: []}); await flush(2);
    assert.equal(h.view.latestState()?.['relatedRanking'], undefined);
  } finally { h.controller.dispose(); }
});

test('stop or last webview disconnect cancels the related-rank generation even if the API resolves late', async () => {
  for (const close of [false, true]) {
    const late = deferred<import('../../src/core/search-filter.ts').SearchFilterResult>();
    let signal: AbortSignal | undefined;
    const h = await setup(async s => relationships({id:s.symbolId, name:s.name, relPath:'one.cpp', line:4},
      [{id:'selected', relPath:'two.cpp', line:3}]), {filterProposals: async (_q, _r, sig) => {signal=sig; return late.promise;}});
    try {
      await h.controller.showSymbol(sym('A'), {preserveFocus:true, showCallRelationships:true});
      h.view.send({type:'filter-related'}); await flush(1);
      assert.equal(signal?.aborted, false);
      if (close) h.view.disconnect(); else h.view.send({type:'stop'});
      assert.equal(signal?.aborted, true);
      const count = h.view.posted.length;
      late.resolve({status:'filtered',items:[]}); await flush(2);
      assert.equal(h.view.posted.length, count);
    } finally {h.controller.dispose();}
  }
});

test('智能搜索只在最终本地快照发起一次自动推荐；定义优先，换查询取消旧排序', async () => {
  const options = (targetId:string, name:string, kind:string) => ({
    targetId,name,kind,path:'src/a.cpp',line:10,signature:'',usage:kind==='usage',
  });
  const rows=[options('impl','ReadConfig','function'),options('decl','ReadConfig','declaration'),
    options('use','ReadConfig','usage'),options('other','ReadConfigExtra','function')];
  const calls:{query:string; signal:AbortSignal; metadata?:boolean}[]=[];
  const late=deferred<import('../../src/core/search-filter.ts').SearchFilterResult>();
  const panel = await setup(async s => relationships({id:s.symbolId,name:s.name,relPath:'src/a.cpp',line:1},[]),{
    findProposals:()=>({abort(){}}),
    autoRecommendProposals:()=>true,
    filterProposals:async(query,_items,signal,metadata)=>{
      calls.push({query,signal,metadata});
      if(query==='Slow') return late.promise;
      return {status:'filtered',items:[rows[2]!,rows[3]!],reasons:{other:'AI 推荐：读取附加配置',use:'AI 推荐：调用配置读取函数'}};
    },
  });
  try {
    panel.view.send({type:'find-proposals',query:'ReadConfig'});
    panel.controller.postProposals({query:'ReadConfig',status:'ready',items:rows});
    assert.equal(calls.length,0,'中间候选不占用 API');
    panel.controller.postProposals({query:'ReadConfig',status:'ready',items:rows,final:true});
    await flush(3);
    assert.equal(calls.length,1);
    assert.equal(calls[0]?.metadata,true);
    const applied=panel.view.posted.filter(m=>m.type==='find-proposals').at(-1) as unknown as {
      filter:string;items:typeof rows;filterReasons:Record<string,string>;
    };
    assert.equal(applied.filter,'applied');
    assert.deepEqual(applied.items.map(r=>r.targetId),['impl','other','decl','use']);
    assert.equal(applied.filterReasons.other,'AI 推荐：读取附加配置');
    panel.view.send({type:'restore-proposals',query:'ReadConfig'});
    assert.equal(calls.length,1,'恢复本地不是再次调用模型');
    panel.view.send({type:'find-proposals',query:'Slow'});
    panel.controller.postProposals({query:'Slow',status:'ready',items:rows,final:true});
    assert.equal(calls[1]?.signal.aborted,false);
    panel.view.send({type:'find-proposals',query:'New'});
    assert.equal(calls[1]?.signal.aborted,true);
    const count=panel.view.posted.length;
    late.resolve({status:'filtered',items:[rows[0]!]});
    await flush(3);
    assert.equal(panel.view.posted.length,count);
  } finally { panel.controller.dispose(); }
});
