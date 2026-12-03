/**
 * 编辑器区面板的分级切换（`PanelState.mode === 'editor'` + `set-level` 协议）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的缺陷
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **点哪个只请求哪个**：分级条点 L2 时，扩展侧只能为 L2 发一次 `requestLayer`。
 *    预请求（或「点 L2 顺便把 L3 也发了」）会让一次点击变成多次计费，违反任务里
 *    「不预请求」的硬要求。
 * 2. **已有内容不重发**：该层已经是 `content` 时，再点它只切 `activeLevel`，不能
 *    再打一次网关（否则反复点同一级会反复扣额度）。
 * 3. **非法消息静默丢弃**：`{type:'set-level', level:'L0'}` / `level:'X'` / 缺字段
 *    一律由 `parseInboundMessage` 返回 null，控制器不请求、不改状态——webview 是
 *    不可信输入，协议层必须严格。
 * 4. **编辑器模式才显示分级条**：侧栏（`mode:'sidebar'`）的 DOM 里分级条必须保持
 *    `hidden`，并且不渲染归档区；否则侧栏 UI 会被这次改动悄悄改掉。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么两类测试放在一起
 * ─────────────────────────────────────────────────────────────────────────
 * 上半部分执行**真实的 `media/panel.js`**（mini-dom），证明「分级条长出来、点击发出
 * `set-level`、侧栏不显示」；下半部分用最小 vscode 桩驱动**真实的 `PanelController`**，
 * 证明「收到 `set-level` 之后只请求对应层」。两半各守协议的一端，缺一半就只剩
 * 「发得出去」或「收得进来」。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { register } from 'node:module';

import { parseInboundMessage, type LayerState, type PanelLayer, type PanelState, type PanelSymbol } from '../../src/core/panel-model.ts';
import { createWebviewEnv, emptyPanelState, executePanel } from './helpers/mini-dom.ts';
import { renderPanelHtml } from './helpers/panel-html.ts';

/* ------------------------------------------------------------------ */
/* 0. 仓库定位 + 读取真实脚本                                           */
/* ------------------------------------------------------------------ */

function findRepoRoot(startDir: string = process.cwd()): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'src', 'core'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`找不到含 src/core 的仓库根（从 ${startDir} 向上）`);
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot();
const PANEL_JS = readFileSync(join(REPO_ROOT, 'media', 'panel.js'), 'utf8');

/* ------------------------------------------------------------------ */
/* 一、纯函数：set-level 的严格解析                                     */
/* ------------------------------------------------------------------ */

test('parseInboundMessage(set-level)：L1/L2/L3 合法，L0 与未知值一律 null', () => {
  for (const level of ['L1', 'L2', 'L3'] as const) {
    assert.deepEqual(parseInboundMessage({ type: 'set-level', level }), { type: 'set-level', level });
  }
  // L0 是「一句话」，不参与分级切换（`PanelLevel` 的定义）。
  assert.equal(parseInboundMessage({ type: 'set-level', level: 'L0' }), null, 'L0 不是合法分级');
  assert.equal(parseInboundMessage({ type: 'set-level', level: 'L4' }), null, 'L4 属于对话，不是分级');
  assert.equal(parseInboundMessage({ type: 'set-level', level: 'l2' }), null, '大小写必须精确');
  assert.equal(parseInboundMessage({ type: 'set-level', level: 2 }), null, '数字不是分级');
  assert.equal(parseInboundMessage({ type: 'set-level' }), null, '缺 level');
  assert.equal(parseInboundMessage({ type: 'set-level', level: null }), null);
  assert.equal(parseInboundMessage({ type: 'set-level', level: ['L2'] }), null);
  // 不抛错：webview 是不可信输入，解析器只返回 null。
  assert.equal(parseInboundMessage({ type: 'set-level', level: { toString: () => 'L2' } }), null);
});

/* ------------------------------------------------------------------ */
/* 二、真实 panel.js：编辑器模式的分级条                                */
/* ------------------------------------------------------------------ */

interface PanelHarness {
  document: ReturnType<typeof createWebviewEnv>['document'];
  posted: ReturnType<typeof createWebviewEnv>['posted'];
  push(state: Partial<PanelState>): Promise<void>;
  byId(id: string): NonNullable<ReturnType<typeof createWebviewEnv>['document']['getElementById']> extends never
    ? never
    : import('./helpers/mini-dom.ts').MiniNode;
}

async function startPanel(): Promise<PanelHarness> {
  const env = createWebviewEnv(await renderPanelHtml());
  env.setWidth(400);
  const panel = executePanel(PANEL_JS, env);
  return {
    document: env.document,
    posted: env.posted,
    async push(patch: Partial<PanelState>) {
      const state = { ...(emptyPanelState() as unknown as PanelState), ...patch };
      await panel.post({ type: 'state', payload: state });
    },
    byId(id: string) {
      const getById = env.document.getElementById;
      assert.ok(getById !== undefined, '测试脚手架缺 getElementById');
      const node = getById(id);
      assert.ok(node !== null, `DOM 里没有 #${id}`);
      return node;
    },
  };
}

function symbol(): PanelSymbol {
  return {
    symbolId: 'src/a.cpp||f',
    name: 'f',
    subtitle: '函数 · src/a.cpp:3',
    relPath: 'src/a.cpp',
    line: 3,
    bodyHash: null,
  };
}

test('webview：编辑器模式下顶部渲染 L1/L2/L3 三个分级按钮，当前级高亮', async () => {
  const h = await startPanel();
  await h.push({ mode: 'editor', activeLevel: 'L2', symbol: symbol() });

  const levels = h.byId('levels');
  assert.equal(levels.hidden, false, '编辑器模式必须显示分级条');
  const buttons = levels.children.filter((node) => node.tagName === 'BUTTON');
  assert.deepEqual(
    buttons.map((b) => b.getAttribute('data-level')),
    ['L1', 'L2', 'L3'],
    '分级条只列 L1/L2/L3（L0 不参与切换）',
  );
  assert.deepEqual(buttons.map((b) => b.textContent), ['详细解释', '深入解释', '相关调用']);
  const active = buttons.filter((b) => b.className.includes('is-active'));
  assert.equal(active.length, 1, '同一时刻只有一个当前级');
  assert.equal(active[0]?.getAttribute('data-level'), 'L2');
  assert.equal(active[0]?.getAttribute('aria-current'), 'true');
});

test('webview：点击非当前级只发一条 set-level，点当前级不发消息', async () => {
  const h = await startPanel();
  await h.push({ mode: 'editor', activeLevel: 'L1', symbol: symbol() });

  const buttons = h.byId('levels').children.filter((node) => node.tagName === 'BUTTON');
  const l1 = buttons.find((b) => b.getAttribute('data-level') === 'L1');
  const l3 = buttons.find((b) => b.getAttribute('data-level') === 'L3');
  assert.ok(l1 !== undefined && l3 !== undefined);

  // 点当前级：不发消息（扩展侧会自己判断，但前端不该制造空转）。
  l1.click();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(h.posted.filter((m) => m['type'] === 'set-level'), [], '点当前级不应发 set-level');

  l3.click();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const messages = h.posted.filter((m) => m['type'] === 'set-level');
  assert.equal(messages.length, 1, '点一次只发一条');
  assert.deepEqual(messages[0], { type: 'set-level', level: 'L3' });
});

test('webview：侧栏模式不显示分级条，也不渲染归档区（侧栏 UI 不能被这次改动改变）', async () => {
  const h = await startPanel();
  // 故意给一条归档：侧栏应当照常渲染它（下面只断言分级条 hidden）。
  await h.push({
    mode: 'sidebar',
    activeLevel: 'L1',
    symbol: symbol(),
    archived: [{ symbol: { ...symbol(), symbolId: 'src/b.cpp||g', name: 'g' }, turns: [] }],
  });

  assert.equal(h.byId('levels').hidden, true, '侧栏不显示分级条');
  assert.equal(h.byId('levels').children.length, 0, '侧栏不渲染分级按钮（不是仅隐藏）');
  assert.equal(h.byId('archived').hidden, false, '侧栏仍应显示归档区');
});

test('webview：编辑器模式隐藏归档区（面板只服务当前符号的讲解）', async () => {
  const h = await startPanel();
  await h.push({
    mode: 'editor',
    activeLevel: 'L1',
    symbol: symbol(),
    archived: [{ symbol: { ...symbol(), symbolId: 'src/b.cpp||g', name: 'g' }, turns: [] }],
  });
  assert.equal(h.byId('archived').hidden, true, '编辑器面板不显示「其他符号的对话」');
});

test('webview：编辑器面板只画 L0 与当前分级，切分级后正文随之换层', async () => {
  const h = await startPanel();
  const layers = (): string[] => h
    .byId('sections')
    .children.map((node) => node.getAttribute('data-layer'))
    .filter((layer): layer is string => layer !== null);

  await h.push({ mode: 'editor', activeLevel: 'L1', symbol: symbol() });
  assert.deepEqual(layers(), ['L0', 'L1'], 'L1 选中时只画 L0 与 L1（L0 是公共入口）');

  await h.push({ mode: 'editor', activeLevel: 'L3', symbol: symbol() });
  assert.deepEqual(layers(), ['L0', 'L3'], '点 L3 后正文应只剩 L0 与 L3');
  // L3 在侧栏默认折叠；编辑器面板必须展开，否则点一次分级只看到折叠标题。
  const l3 = h.byId('sections').children.find((node) => node.getAttribute('data-layer') === 'L3');
  assert.ok(l3 !== undefined);
  assert.ok(!l3.className.includes('is-collapsed'), '编辑器面板的当前级必须是展开的');
});

test('webview：侧栏仍画全部四层（编辑器分支不能改变侧栏的正文）', async () => {
  const h = await startPanel();
  await h.push({ mode: 'sidebar', activeLevel: 'L1', symbol: symbol() });
  const layers = h
    .byId('sections')
    .children.map((node) => node.getAttribute('data-layer'))
    .filter((layer): layer is string => layer !== null);
  assert.deepEqual(layers, ['L0', 'L1', 'L2', 'L3']);
});

test('webview：选区讲解时隐藏分级条（codeAnalysis 没有分层概念）', async () => {
  const h = await startPanel();
  await h.push({
    mode: 'editor',
    activeLevel: 'L2',
    symbol: symbol(),
    codeAnalysis: { id: 1, kind: 'selection', subtitle: '选中 3 行', status: 'loading' } as unknown as PanelState['codeAnalysis'],
  });
  assert.equal(h.byId('levels').hidden, true);
});

/* ------------------------------------------------------------------ */
/* 三、真实 PanelController：收到 set-level 后只请求对应层              */
/* ------------------------------------------------------------------ */

const VSCODE_STUB = `export const commands = { executeCommand: async () => undefined };
export const Uri = {
  file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => 'file://' + p }),
  joinPath: (base, ...parts) => {
    const fsPath = [base.fsPath, ...parts].join('/');
    return { fsPath, path: fsPath, scheme: 'file', toString: () => 'file://' + fsPath };
  },
};
export default { commands, Uri };`;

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

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface LayerCall {
  symbolId: string;
  layer: PanelLayer;
}

interface ControllerHarness {
  controller: {
    showSymbol(s: PanelSymbol, o: { preserveFocus: boolean; autoLayer?: PanelLayer }): Promise<void>;
    retry(layer: PanelLayer): Promise<void>;
    resolveWebviewView(view: unknown, ctx: unknown, token: unknown, viewType?: 'hoverAi-panel'): void;
    dispose(): void;
  };
  posted: { type: string; payload?: unknown }[];
  layerCalls: LayerCall[];
  send(raw: unknown): void;
  latestState(): Record<string, unknown> | undefined;
}

/**
 * 建一个已 ready 的侧栏控制器。
 *
 * 默认 `requestLayer` 立即返回 `content`：本文件关心的是「**发了几次、发的是哪层**」，
 * 不是请求本身的结果形状；立刻结算还能避免 8s 定时器吊住事件循环。
 */
async function setupController(): Promise<ControllerHarness> {
  const { PanelController } = await panelPromise;
  const layerCalls: LayerCall[] = [];
  const posted: { type: string; payload?: unknown }[] = [];

  const controller = new PanelController({
    requestLayer: async (symbol, layer): Promise<LayerState> => {
      layerCalls.push({ symbolId: symbol.symbolId, layer });
      return { kind: 'content', text: `${layer} 内容`, truncated: false };
    },
    requestFollowup: async () => '回答',
    locate: async () => {},
    copy: async () => {},
    notify: () => {},
    log: () => {},
    panelTimeoutMs: 500,
    extensionUri: { fsPath: '/ext', path: '/ext', scheme: 'file', toString: () => 'file:///ext' } as never,
    // 编辑器承载：首屏状态必须是 `mode:'editor'`，分级条才会渲染。
    mode: 'editor',
  });

  let onMessage: ((raw: unknown) => void) | undefined;
  const view = {
    visible: true,
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: unknown) => uri,
      postMessage: async (message: { type: string; payload?: unknown }) => {
        posted.push(message);
        return true;
      },
      onDidReceiveMessage: (fn: (raw: unknown) => void) => {
        onMessage = fn;
        return { dispose: () => {} };
      },
    },
    onDidDispose: () => ({ dispose: () => {} }),
    onDidChangeVisibility: () => ({ dispose: () => {} }),
    show: () => {},
  };
  controller.resolveWebviewView(view as never, {} as never, {} as never);
  assert.ok(onMessage !== undefined);
  onMessage({ type: 'ready' });
  await flush(1);

  return {
    controller: controller as unknown as ControllerHarness['controller'],
    posted,
    layerCalls,
    send: (raw) => {
      assert.ok(onMessage !== undefined, '视图尚未注册消息处理器');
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

function sym(symbolId = 'A'): PanelSymbol {
  return {
    symbolId,
    name: symbolId,
    subtitle: `函数 · ${symbolId}.cpp:1`,
    relPath: `src/${symbolId}.cpp`,
    line: 1,
    bodyHash: null,
  };
}

test('控制器：set-level 只请求被点的那一层，不预请求其余层', async () => {
  const h = await setupController();
  await h.controller.showSymbol(sym(), { preserveFocus: true });
  await flush();
  h.layerCalls.length = 0;

  h.send({ type: 'set-level', level: 'L2' });
  await flush();

  assert.deepEqual(
    h.layerCalls.map((c) => c.layer),
    ['L2'],
    `点 L2 只应发 L2。实际：${JSON.stringify(h.layerCalls)}`,
  );
  assert.equal(h.latestState()?.['activeLevel'], 'L2', '当前分级应切到 L2');
});

test('控制器：已有内容的层不重发，只切 activeLevel', async () => {
  const h = await setupController();
  await h.controller.showSymbol(sym(), { preserveFocus: true, autoLayer: 'L1' });
  await flush();
  assert.ok(h.layerCalls.some((c) => c.layer === 'L1'), '前置：L1 应已有内容');
  h.layerCalls.length = 0;

  h.send({ type: 'set-level', level: 'L1' });
  await flush();

  assert.deepEqual(h.layerCalls, [], 'L1 已是 content，再点它不能重发请求');
  assert.equal(h.latestState()?.['activeLevel'], 'L1');
});

test('控制器：L0 与非法 level 的消息被丢弃，不发请求、不改分级', async () => {
  const h = await setupController();
  await h.controller.showSymbol(sym(), { preserveFocus: true });
  await flush();
  h.layerCalls.length = 0;
  const before = h.latestState()?.['activeLevel'];
  const postsBefore = h.posted.length;

  for (const raw of [
    { type: 'set-level', level: 'L0' },
    { type: 'set-level', level: 'L4' },
    { type: 'set-level', level: 'l3' },
    { type: 'set-level', level: 3 },
    { type: 'set-level' },
  ]) {
    h.send(raw);
  }
  await flush();

  assert.deepEqual(h.layerCalls, [], '非法消息不得触发任何层请求');
  assert.equal(h.latestState()?.['activeLevel'], before, '非法消息不得改变当前分级');
  assert.equal(h.posted.length, postsBefore, '非法消息不得推任何新状态');
});

test('控制器：没有符号时 set-level 只切分级，不发请求', async () => {
  const h = await setupController();
  h.layerCalls.length = 0;
  h.send({ type: 'set-level', level: 'L3' });
  await flush();
  assert.deepEqual(h.layerCalls, [], '符号为 null 时不能请求任何层');
  assert.equal(h.latestState()?.['activeLevel'], 'L3', '分级仍应切换（用户点得动）');
});
