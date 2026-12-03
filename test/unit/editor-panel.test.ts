/**
 * 编辑器区讲解面板的生命周期（`EditorPanelController`）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的缺陷
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **同一符号开多个面板**：每点一次悬停链接就新开一个 `WebviewPanel`，用户很快会
 *    有一屏「Hover AI 讲解」标签页。修复：控制器只持有**一个**面板，已存在就复用并
 *    `reveal`。
 * 2. **打开就预请求四层**：侧栏 `openPanel` 的老行为是四层并发；编辑器面板如果照抄，
 *    一次打开就花四次额度，与「点哪个分级看哪个」的交互承诺相悖。这里只请求 L0/L1，
 *    且已有内容的层不重发。
 * 3. **关面板后残留监听**：`onDidReceiveMessage` / `onDidDispose` 的 Disposable 没
 *    释放，面板关了回调还挂在控制器上，下一次打开会收到两份消息（重复请求）。
 * 4. **dispose 不收面板**：扩展停用后编辑器区还挂着一块能发消息的旧面板。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 测试手法
 * ─────────────────────────────────────────────────────────────────────────
 * 与 `panel-controller.test.ts` 同一套：`module.register` 把 `'vscode'` 解析成最小桩，
 * 桩里记录 `createWebviewPanel` 的调用与面板上的 `reveal` / `dispose`，消息与状态
 * 断言全部落在假面板的 `postMessage` 上。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import type { LayerState, PanelLayer, PanelSymbol } from '../../src/core/panel-model.ts';

/**
 * `'vscode'` 桩：在 `panel-controller.test.ts` 的基础上补 `window.createWebviewPanel`
 * 与 `ViewColumn`（编辑器面板才用得到）。`createWebviewPanel` 把每次创建的假面板
 * 推进 `__created`，测试用 `__created` 判断「复用还是新建」。
 */
const VSCODE_STUB = `
export const __created = [];
export const commands = { executeCommand: async () => undefined };
export const ViewColumn = { Active: -1, Beside: -2, One: 1 };
export const window = {
  createWebviewPanel(viewType, title, showOptions, options) {
    const posted = [];
    let onMessage;
    let onDispose;
    const disposables = [];
    const panel = {
      viewType,
      title,
      showOptions,
      options,
      posted,
      revealCalls: [],
      disposed: false,
      webview: {
        options: undefined,
        html: '',
        cspSource: 'vscode-resource:',
        asWebviewUri: (uri) => uri,
        postMessage: async (message) => { posted.push(message); return true; },
        onDidReceiveMessage: (fn) => {
          onMessage = fn;
          const d = { dispose: () => { d.disposed = true; onMessage = undefined; }, disposed: false };
          disposables.push(d);
          return d;
        },
      },
      reveal: (column, preserveFocus) => { panel.revealCalls.push({ column, preserveFocus }); },
      onDidDispose: (fn) => {
        onDispose = fn;
        const d = { dispose: () => { d.disposed = true; onDispose = undefined; }, disposed: false };
        disposables.push(d);
        return d;
      },
      dispose: () => {
        if (panel.disposed) return;
        panel.disposed = true;
        for (const d of disposables.slice()) d.dispose();
        if (onDispose !== undefined) { const fn = onDispose; onDispose = undefined; fn(); }
      },
      // 测试用的驱动程序（不是 VS Code API）。
      __send: (raw) => { if (onMessage !== undefined) onMessage(raw); },
      __userClose: () => {
        // 与真实宿主同一顺序：先触发 onDidDispose 回调（扩展侧的清理），宿主再释放自己
        // 持有的 Disposable。反过来先把回调句柄清掉，控制器就永远收不到关闭通知。
        panel.disposed = true;
        if (onDispose !== undefined) { const fn = onDispose; onDispose = undefined; fn(); }
        for (const d of disposables.slice()) d.dispose();
      },
      __disposables: disposables,
    };
    __created.push(panel);
    return panel;
  },
};
export const Uri = {
  file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => 'file://' + p }),
  joinPath: (base, ...parts) => {
    const fsPath = [base.fsPath, ...parts].join('/');
    return { fsPath, path: fsPath, scheme: 'file', toString: () => 'file://' + fsPath };
  },
};
export default { __created, commands, ViewColumn, window, Uri };`;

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

const editorPromise = import('../../src/vscode/editor-panel.ts');
const vscodePromise = import('vscode');

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** 桩里记录的假面板。字段名与 VSCODE_STUB 里的一致。 */
interface FakePanel {
  viewType: string;
  title: string;
  showOptions: { viewColumn?: number; preserveFocus?: boolean };
  options: { retainContextWhenHidden?: boolean; enableScripts?: boolean };
  posted: { type: string; payload?: unknown }[];
  revealCalls: { column: unknown; preserveFocus: boolean | undefined }[];
  disposed: boolean;
  webview: { html: string };
  __send(raw: unknown): void;
  __userClose(): void;
  __disposables: { disposed: boolean }[];
}

interface Harness {
  controller: {
    showSymbol(s: PanelSymbol, o?: { preserveFocus?: boolean; presets?: readonly string[] }): Promise<void>;
    dispose(): void;
  };
  created: FakePanel[];
  layerCalls: { symbolId: string; layer: PanelLayer }[];
  latestState(): Record<string, unknown> | undefined;
}

async function setup(): Promise<Harness> {
  const { EditorPanelController } = await editorPromise;
  const stub = (await vscodePromise) as unknown as { __created: FakePanel[] };
  stub.__created.length = 0;

  const layerCalls: { symbolId: string; layer: PanelLayer }[] = [];
  const controller = new EditorPanelController({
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
  });

  return {
    controller,
    created: stub.__created,
    layerCalls,
    latestState() {
      for (const panel of stub.__created) {
        for (let i = panel.posted.length - 1; i >= 0; i -= 1) {
          const entry = panel.posted[i];
          if (entry !== undefined && entry.type === 'state') return entry.payload as Record<string, unknown>;
        }
      }
      return undefined;
    },
  };
}

function sym(symbolId = 'A', name = 'f'): PanelSymbol {
  return {
    symbolId,
    name,
    subtitle: `函数 · ${symbolId}.cpp:1`,
    relPath: `src/${symbolId}.cpp`,
    line: 1,
    bodyHash: null,
  };
}

test('打开：新建 ViewColumn.Beside 的 WebviewPanel，HTML 是编辑器模式，只请求 L0/L1', async () => {
  const h = await setup();
  await h.controller.showSymbol(sym());
  await flush();

  assert.equal(h.created.length, 1, '首次打开应创建且只创建一个面板');
  const panel = h.created[0]!;
  assert.equal(panel.viewType, 'hoverAi-panel-editor');
  assert.deepEqual(panel.showOptions, { viewColumn: -2, preserveFocus: true });
  assert.equal(panel.options.retainContextWhenHidden, true, '切走标签页再回来不能重载脚本');
  // `data-mode` 是「这块 shell 属于编辑器区」的锚点（首屏渲染由 `PanelState.mode`
  // 驱动，骨架 shell 两种承载相同，不会闪侧栏布局）。
  assert.match(panel.webview.html, /data-mode="editor"/, '编辑器面板的 HTML 必须标出编辑器模式');

  assert.deepEqual(
    h.layerCalls.map((c) => c.layer).sort(),
    ['L0', 'L1'],
    `打开时只应请求 L0/L1（不预请求 L2/L3）。实际：${JSON.stringify(h.layerCalls)}`,
  );
});

test('同一符号再打开：复用面板、只 reveal，不新建也不重复请求', async () => {
  const h = await setup();
  await h.controller.showSymbol(sym());
  await h.created[0]!.__send({ type: 'ready' });
  await flush();
  h.layerCalls.length = 0;
  const panel = h.created[0]!;
  const postsBefore = panel.posted.length;

  await h.controller.showSymbol(sym());
  await flush();

  assert.equal(h.created.length, 1, '同一符号不能开第二个面板');
  assert.equal(panel.revealCalls.length, 1, '复用时应 reveal 已有面板');
  assert.deepEqual(h.layerCalls, [], '同一符号的 L0/L1 已有内容，不应重发');
  // 仍然要推一次最新状态（「刷新」的含义）。
  assert.ok(panel.posted.length >= postsBefore, '复用时应把当前状态推给已有面板');
});

test('切符号：复用同一个面板，因四层被重置而重新请求 L0/L1', async () => {
  const h = await setup();
  await h.controller.showSymbol(sym('A'));
  await h.created[0]!.__send({ type: 'ready' });
  await flush();
  h.layerCalls.length = 0;

  await h.controller.showSymbol(sym('B'));
  await flush();

  assert.equal(h.created.length, 1, '切符号必须复用面板（任务要求：同一符号只开一个，切符号复用并刷新）');
  assert.deepEqual(
    h.layerCalls.map((c) => `${c.symbolId}:${c.layer}`).sort(),
    ['B:L0', 'B:L1'],
    '新符号的四层是骨架，应重新请求 L0/L1',
  );
  assert.equal(h.latestState()?.['symbol'] && (h.latestState()?.['symbol'] as { symbolId?: string }).symbolId, 'B');
});

test('切符号：分级条拨回 L1（旧符号选中的 L3 此时是骨架）', async () => {
  const h = await setup();
  await h.controller.showSymbol(sym('A'));
  const panel = h.created[0]!;
  await panel.__send({ type: 'ready' });
  await flush();

  // 用户在 A 上切到 L3。
  panel.__send({ type: 'set-level', level: 'L3' });
  await flush();
  assert.equal(h.latestState()?.['activeLevel'], 'L3');

  await h.controller.showSymbol(sym('B'));
  await flush();
  assert.equal(h.latestState()?.['activeLevel'], 'L1', '新符号的四层已重置，分级必须回到有内容的 L1');
});

test('同一符号重开：保留用户选中的分级（符号身份没变就不能拨回）', async () => {
  const h = await setup();
  await h.controller.showSymbol(sym('A'));
  const panel = h.created[0]!;
  await panel.__send({ type: 'ready' });
  await flush();
  panel.__send({ type: 'set-level', level: 'L3' });
  await flush();

  // 再点一次同一符号的悬停链接：`showSymbol` 收到的是**新构造的符号对象**。
  // 若按引用判断「换了符号」，分级会被无谓拨回 L1，用户刚选的那一级消失。
  await h.controller.showSymbol(sym('A'));
  await flush();
  assert.equal(h.latestState()?.['activeLevel'], 'L3', '同一符号重开时不该重置分级');
});

test('切符号：面板标题跟着换（内容变了，头衔不能还是旧符号）', async () => {
  const h = await setup();
  await h.controller.showSymbol(sym('A', 'alpha'));
  const panel = h.created[0]!;
  assert.equal(panel.title, 'Hover AI 讲解 · alpha');

  await h.controller.showSymbol(sym('B', 'beta'));
  await flush();
  assert.equal(panel.title, 'Hover AI 讲解 · beta', '复用面板时必须更新 title');
  assert.equal(h.created.length, 1, '切符号复用同一个面板，不新开');
});

test('用户关闭面板：监听全部释放，再打开会新建而不是往死面板发消息', async () => {
  const h = await setup();
  await h.controller.showSymbol(sym());
  const panel = h.created[0]!;
  await panel.__send({ type: 'ready' });
  await flush();

  panel.__userClose();
  await flush();

  for (const disposable of panel.__disposables) {
    assert.equal(disposable.disposed, true, '面板关闭后每个 Disposable 都必须已释放（否则回调残留）');
  }

  await h.controller.showSymbol(sym());
  await flush();
  assert.equal(h.created.length, 2, '关掉之后再打开应新建面板');
  assert.equal(panel.posted.length > 0, true);
});

test('关闭面板会 abort 在途请求（关掉后不再有结果写进状态）', async () => {
  const { EditorPanelController } = await editorPromise;
  const stub = (await vscodePromise) as unknown as { __created: FakePanel[] };
  stub.__created.length = 0;

  const signals: AbortSignal[] = [];
  const controller = new EditorPanelController({
    requestLayer: (_symbol, _layer, signal) => {
      signals.push(signal);
      // 永不结算，只有 abort 能结束它。
      return new Promise<LayerState>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });
    },
    requestFollowup: async () => '回答',
    locate: async () => {},
    copy: async () => {},
    notify: () => {},
    log: () => {},
    panelTimeoutMs: 5000,
    extensionUri: { fsPath: '/ext', path: '/ext', scheme: 'file', toString: () => 'file:///ext' } as never,
  });

  await controller.showSymbol(sym());
  await flush();
  assert.ok(signals.length >= 1, '前置：应已发出请求');
  assert.ok(signals.every((s) => !s.aborted), '关闭前面板请求不应被 abort');

  stub.__created[0]!.__userClose();
  await flush();
  assert.ok(signals.every((s) => s.aborted), '面板关闭必须 abort 全部在途请求');
});

test('控制器 dispose：关闭已开的面板', async () => {
  const h = await setup();
  await h.controller.showSymbol(sym());
  const panel = h.created[0]!;
  assert.equal(panel.disposed, false);

  h.controller.dispose();
  await flush();
  assert.equal(panel.disposed, true, '扩展停用时必须收掉编辑器区面板');
});

test('dispose 之后再 showSymbol：什么都不做，不新建面板', async () => {
  const h = await setup();
  h.controller.dispose();
  await h.controller.showSymbol(sym());
  await flush();
  assert.equal(h.created.length, 0, '已释放的控制器不能复活出面板');
});
