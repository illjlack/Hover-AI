/**
 * `PanelController`（`src/vscode/panel.ts`）的行为单测，覆盖四个已确认缺陷的修法。
 *
 * 为什么需要这个文件：`test/unit/panel-model.test.ts` 只测纯状态机，
 * `test/unit/panel-wiring.test.ts` 只测两个纯转换函数。控制器的**编排**部分
 * （在途请求、切符号、ready 握手、用户提示）此前没有任何测试，正是缺陷 1–4
 * 能长期存在的原因：它们全在编排层。
 *
 * 为什么可以用纯 Node 测：`PanelController` 只 import 了 vscode 的类型和三个运行时
 * 成员（`commands.executeCommand`、`Uri.file`、`Uri.joinPath`）。这里用 `register()`
 * 把 `'vscode'` 解析成一个最小桩模块（手法与 `panel-wiring.test.ts` 相同），
 * 再用一个假 `WebviewView` 驱动 `resolveWebviewView` → `ready` → 消息。
 * 测试断言全部落在**面板实际收到的 `state` 消息**上，而不是读控制器私有字段：
 * 用户看到的就是这份 payload，读私有字段会让「状态对了但没推出去」照样绿。
 *
 * 每个测试都必须让在途请求结算（resolve 或 abort 后 reject）：`withTimeout` 的 8s
 * 定时器与忙闲 `setInterval` 都会吊住事件循环。假请求层在收到 abort 时以
 * `AbortError` reject，与 `extension.ts` 里真实链路的行为一致。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import type { LayerState, PanelLayer, PanelSymbol } from '../../src/core/panel-model.ts';

/**
 * `'vscode'` 的最小运行时桩。
 *
 * 只实现控制器真正会碰到的成员：
 * - `commands.executeCommand`：`showSymbol` 在 view 未解析时用 `<viewId>.focus` 触发
 *   解析；本文件总是先 resolve 一个假视图，所以它实际不会被调用，但必须是函数，
 *   否则 `this.view === undefined` 分支会抛 `TypeError`。
 * - `Uri.file` / `Uri.joinPath`：`mediaUri()` 与 `renderHtml()` 用来拼 `media/panel.*`
 *   的资源 URI，`asWebviewUri` 桩把它原样返回、`toString()` 被写进 HTML。
 *
 * 不提供 `window.*`：这是**故意的**——`panel.ts` 不得直接弹通知，用户提示必须走
 * `deps.notify`。桩里没有 `window` 意味着任何绕过注入的写法都会在测试里立刻炸掉。
 */
const VSCODE_STUB = `export const commands = { executeCommand: async () => undefined };
export const Uri = {
  file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => 'file://' + p }),
  joinPath: (base, ...parts) => {
    const fsPath = [base.fsPath, ...parts].join('/');
    return { fsPath, path: fsPath, scheme: 'file', toString: () => 'file://' + fsPath };
  },
};
export default { commands, Uri };`;

/**
 * 把桩模块编成 data URL，再让解析钩子返回它。
 *
 * 这里**分两层编码**，踩过一次坑：直接把桩源码塞进钩子源码的 `encodeURIComponent`
 * 里时，内层 `joinPath` 的 `"/"` 会与外层模板的 `${}`/引号叠在一起，`url` 字段变成
 * 非法表达式，Node 报的是 `ERR_MODULE_NOT_FOUND`（看起来像钩子没生效），极难定位。
 * 先用 `JSON.stringify` 生成**字面量**再拼进钩子，两层互不干扰。
 */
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

// 与 panel-wiring.test.ts 同一理由：tsc 按 CommonJS 检查，顶层不能 await import。
// register() 已同步执行，这里的动态 import 在求值到本行时才发起，钩子必定先生效。
const panelPromise = import('../../src/vscode/panel.ts');

/* ------------------------------------------------------------------ */
/* 测试脚手架                                                          */
/* ------------------------------------------------------------------ */

/** 一个可手动结算的 Promise。 */
interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 造一个 `AbortError`，形状与 Node 的 `AbortController.abort()` 一致。 */
function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * 排空微任务队列。
 *
 * `setImmediate` 会让出到下一轮事件循环，足以让 `withTimeout` → `requestLayer` → `finally`
 * 这条链上的所有 `await` 走完。链最深处有 3 层 await（executeCommand、race、pushState），
 * 所以默认连做 4 轮；不用固定次数的 `Promise.resolve()`，那种写法在链长变化时会假绿。
 */
async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** 假视图：捕获消息处理器与 dispose 处理器，收集所有 `postMessage`。 */
interface FakeView {
  /** 传给 `resolveWebviewView` 的对象；结构对上即可，测试里 `as never` 过类型。 */
  readonly view: unknown;
  /** 收到的全部出站消息（按顺序）。 */
  readonly posted: { type: string; payload?: unknown; message?: string }[];
  /** 模拟 webview 脚本发消息。 */
  send(raw: unknown): void;
  setVisible(visible: boolean): void;
  /** 模拟 `view.onDidDispose` 触发。 */
  dispose(): void;
  /** 最近一条 `state` 消息的 payload；没有则为 undefined。 */
  latestState(): Record<string, unknown> | undefined;
}

function makeView(): FakeView {
  const posted: { type: string; payload?: unknown; message?: string }[] = [];
  let onMessage: ((raw: unknown) => void) | undefined;
  let onDispose: (() => void) | undefined;
  let onVisibility: (() => void) | undefined;

  const view = {
    visible: true,
    webview: {
      options: {},
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: unknown) => uri,
      postMessage: async (message: { type: string; payload?: unknown; message?: string }) => {
        posted.push(message);
        return true;
      },
      onDidReceiveMessage: (fn: (raw: unknown) => void) => {
        onMessage = fn;
        return { dispose: () => {} };
      },
    },
    onDidDispose: (fn: () => void) => {
      onDispose = fn;
      return { dispose: () => {} };
    },
    onDidChangeVisibility: (fn: () => void) => {
      onVisibility = fn;
      return { dispose: () => {} };
    },
    show: () => {},
  };

  return {
    view,
    posted,
    send: (raw) => {
      assert.ok(onMessage !== undefined, '视图尚未注册 onDidReceiveMessage');
      onMessage(raw);
    },
    setVisible: (visible) => {
      view.visible = visible;
      onVisibility?.();
    },
    dispose: () => {
      assert.ok(onDispose !== undefined, '视图尚未注册 onDidDispose');
      onDispose();
    },
    latestState: () => {
      for (let i = posted.length - 1; i >= 0; i -= 1) {
        const entry = posted[i];
        if (entry !== undefined && entry.type === 'state') {
          return entry.payload as Record<string, unknown>;
        }
      }
      return undefined;
    },
  };
}

/** 一个符号；`bodyHash` 固定 `null`，与本文件断言无关。 */
function sym(symbolId: string, name = symbolId, languageId?: string): PanelSymbol {
  return {
    symbolId,
    name,
    subtitle: `函数 · ${name}.cpp:1`,
    relPath: `src/${name}.cpp`,
    line: 1,
    bodyHash: null,
    ...(languageId === undefined ? {} : { languageId }),
  };
}

/** 记录一条层请求的调用现场，供断言「谁拿到了哪一层」。 */
interface LayerCall {
  symbolId: string;
  layer: PanelLayer;
  signal: AbortSignal;
}

/** `PanelController` 的最小依赖集合；每个测试只覆盖自己关心的那几项。 */
interface HarnessDeps {
  requestLayer?: (symbol: PanelSymbol, layer: PanelLayer, signal: AbortSignal) => Promise<LayerState>;
  requestFollowup?: (symbol: PanelSymbol, question: string) => Promise<string>;
  locate?: (symbol: PanelSymbol) => Promise<void>;
  copy?: (text: string) => Promise<void>;
  notify?: (message: string, level: 'info' | 'warning') => void;
}

interface Harness {
  controller: Pick<Awaited<typeof panelPromise>['PanelController']['prototype'], 'showCodeAnalysis' | 'selectionChanged'> & {
    resolveWebviewView(view: unknown, ctx: unknown, token: unknown, viewType?: 'hoverAi-panel'): void;
    showSymbol(s: PanelSymbol, o: { preserveFocus: boolean; autoLayer?: PanelLayer }): Promise<void>;
    retry(layer: PanelLayer): Promise<void>;
    dispose(): void;
  };
  /** 当前（或下一个）假视图；`recreateView()` 后指向新视图。 */
  view: FakeView;
  /** 重建视图：先 dispose 旧的，再 resolve 一个新的并等待 ready。 */
  recreateView(): Promise<void>;
  layerCalls: LayerCall[];
  logs: { event: string; data?: Record<string, unknown> }[];
  notices: { message: string; level: 'info' | 'warning' }[];
  send(raw: unknown): void;
}

/**
 * 建一个已 resolve、已 ready 的控制器。
 *
 * `ready` 一旦发过，`post()` 就会真往假视图写，后续断言可以直接看 `view.posted`。
 */
async function setup(overrides: HarnessDeps = {}): Promise<Harness> {
  const { PanelController } = await panelPromise;

  const layerCalls: LayerCall[] = [];
  const logs: { event: string; data?: Record<string, unknown> }[] = [];
  const notices: { message: string; level: 'info' | 'warning' }[] = [];

  const controller = new PanelController({
    // 默认实现：收到 abort 就以 AbortError reject，模拟一个守规矩的底层请求。
    requestLayer: async (symbol, layer, signal) => {
      layerCalls.push({ symbolId: symbol.symbolId, layer, signal });
      if (overrides.requestLayer !== undefined) return overrides.requestLayer(symbol, layer, signal);
      return new Promise<LayerState>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    },
    requestFollowup: async (symbol, question, _history, signal) => {
      if (overrides.requestFollowup !== undefined) return overrides.requestFollowup(symbol, question);
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    },
    locate: overrides.locate ?? (async () => {}),
    copy: overrides.copy ?? (async () => {}),
    // 默认把提示收进 `notices` 供断言；调用方另给 `notify` 时再转一手，互不覆盖。
    // 少见的是「什么都不收」——那时测试自己传 `notify: () => {}`。
    notify: (message, level) => {
      notices.push({ message, level });
      overrides.notify?.(message, level);
    },
    log: (event, data) => logs.push({ event, ...(data === undefined ? {} : { data }) }),
    // 不用默认 8000：本文件所有在途请求都会结算，但调小可让「忘了结算」的测试
    // 快速失败而不是挂 8 秒。
    panelTimeoutMs: 500,
    // 显式给 extensionUri，避免 mediaUri() 走 `__dirname` 兜底（测试环境没有扩展根）。
    // 用 `as never` 过类型：`vscode.Uri` 是带方法的完整类，假对象只需要 `fsPath` 与
    // `toString()`（`panel.ts` 对它的全部用法），造一个完整 Uri 只会淹没测试意图。
    extensionUri: { fsPath: '/ext', path: '/ext', scheme: 'file', toString: () => 'file:///ext' } as never,
  });

  // 运行时假视图用 `as never` 过 `vscode.WebviewView`：结构对得上即可，
  // 断言全部落在消息上（见文件头）。
  let view = makeView();
  controller.resolveWebviewView(view.view as never, {} as never, {} as never);
  view.send({ type: 'ready' });
  await flush(1);

  const harness: Harness = {
    controller: controller as unknown as Harness['controller'],
    get view() {
      return view;
    },
    async recreateView() {
      view.dispose();
      await flush(1);
      view = makeView();
      controller.resolveWebviewView(view.view as never, {} as never, {} as never);
      view.send({ type: 'ready' });
      await flush(1);
    },
    layerCalls,
    logs,
    notices,
    send: (raw) => view.send(raw),
  };
  // `view` getter 与可变闭包变量的组合在对象字面量里无法直接声明，这里补上。
  return harness;
}

/** `latestState()` 的层状态；缺失或类型不对时 AssertionError 直接指出层号。 */
function layerOf(state: Record<string, unknown> | undefined, layer: PanelLayer): Record<string, unknown> {
  assert.ok(state !== undefined, '没有收到任何 state 消息');
  const layers = state['layers'] as Record<string, Record<string, unknown>> | undefined;
  assert.ok(layers !== undefined, 'state 里没有 layers');
  const entry = layers[layer];
  assert.ok(entry !== undefined, `state.layers 里没有 ${layer}`);
  return entry;
}

/* ------------------------------------------------------------------ */
/* 缺陷 1：层请求必须绑定符号                                          */
/* ------------------------------------------------------------------ */

test('缺陷1：切符号后，旧符号迟到的层结果被丢弃，不污染新符号', async () => {
  const pending = deferred<LayerState>();
  const h = await setup({ requestLayer: () => pending.promise });

  // A 的 L0 在途（不 await：它会一直挂到我们手动结算）。
  void h.controller.showSymbol(sym('A'), { preserveFocus: true, autoLayer: 'L0' });
  await flush();

  // 切到 B。修复前：A 的请求不会被 abort，`applyLayer` 也不校验符号。
  await h.controller.showSymbol(sym('B'), { preserveFocus: true });
  assert.equal(h.view.latestState()?.['symbol'] !== null, true, '切到 B 后 state.symbol 必须是 B');

  // A 的结果现在才回来——这是 abort 也拦不住的那类竞态（结果已在 abort 前入队）。
  pending.resolve({ kind: 'content', text: 'A 的一句话原文', truncated: false });
  await flush();

  const state = h.view.latestState();
  const current = state?.['symbol'] as { symbolId?: string } | null | undefined;
  assert.equal(current?.symbolId, 'B', '当前符号必须仍是 B');
  assert.deepEqual(
    layerOf(state, 'L0'),
    { kind: 'skeleton' },
    'A 的 L0 结果绝不能写进 B 的层状态（修复前这里会是 A 的 content）'
  );
  // 丢弃必须留痕，否则线上再出现同类串台时没有任何线索。
  assert.ok(
    h.logs.some((entry) => entry.event === 'panel.layer.stale'),
    `应记录 panel.layer.stale，实际日志：${h.logs.map((e) => e.event).join(',')}`
  );
});

test('缺陷1：切符号会 abort 旧符号的全部在途请求', async () => {
  const h = await setup();
  void h.controller.showSymbol(sym('A'), { preserveFocus: true, autoLayer: 'L0' });
  await flush();

  const call = h.layerCalls.find((c) => c.symbolId === 'A' && c.layer === 'L0');
  assert.ok(call !== undefined, '应已向 A 发起 L0');
  assert.equal(call.signal.aborted, false, '切符号前不该 abort');

  await h.controller.showSymbol(sym('B'), { preserveFocus: true });
  await flush();

  assert.equal(call.signal.aborted, true, '切符号后旧符号的在途请求必须被 abort（修复前完全不会）');
});

test('缺陷1：切符号后，新符号的同层请求不会被旧符号的 inFlight 挡住', async () => {
  // 每个请求各自挂起，互不影响；重点是「B 的 L0 有没有真的到达依赖层」。
  const h = await setup();
  void h.controller.showSymbol(sym('A'), { preserveFocus: true, autoLayer: 'L0' });
  await flush();
  await h.controller.showSymbol(sym('B'), { preserveFocus: true });
  await flush();

  // B 自己也要 L0。修复前：inFlight 以裸层号 'L0' 为键，A 的条目还在（A 的请求被
  // abort 后若无 finally 就不会删键），`inFlight.has('L0')` 为 true，这次请求被静默
  // 丢弃——B 的 L0 永远发不出去。
  void h.controller.retry('L0');
  await flush();

  assert.ok(
    h.layerCalls.some((c) => c.symbolId === 'B' && c.layer === 'L0'),
    `B 的 L0 请求必须真正发出。实际调用：${h.layerCalls.map((c) => `${c.symbolId}:${c.layer}`).join(',')}`
  );
});

test('缺陷1：切符号后旧符号的请求失败，不会写成新符号的失败态', async () => {
  const pending = deferred<LayerState>();
  const h = await setup({ requestLayer: () => pending.promise });
  void h.controller.showSymbol(sym('A'), { preserveFocus: true, autoLayer: 'L1' });
  await flush();
  await h.controller.showSymbol(sym('B'), { preserveFocus: true });
  await flush();

  // A 的 L1 以失败结束（比如超时）。修复前：`onRequestFailure` 直接拿当前 state 的
  // L1 置 failed，于是 B 的面板上出现一条用户从没发过的错误。
  pending.reject(new Error('网关 500'));
  await flush();

  const state = h.view.latestState();
  assert.deepEqual(layerOf(state, 'L1'), { kind: 'skeleton' }, 'B 的 L1 必须保持骨架，而不是 failed');
  assert.ok(
    h.logs.some((entry) => entry.event === 'panel.request.stale'),
    '陈旧失败也应留日志（panel.request.stale）'
  );
});

test('缺陷1：切符号后旧符号的追问答案不追加到新符号的对话', async () => {
  const pending = deferred<string>();
  const h = await setup({ requestFollowup: () => pending.promise });
  await h.controller.showSymbol(sym('A'), { preserveFocus: true });
  await flush();

  h.send({ type: 'ask', question: '这个函数做什么？' });
  await flush();

  await h.controller.showSymbol(sym('B'), { preserveFocus: true });
  await flush();

  pending.resolve('这是关于 A 的回答');
  await flush();

  const state = h.view.latestState();
  assert.equal((state?.['symbol'] as { symbolId?: string } | undefined)?.symbolId, 'B');
  assert.deepEqual(state?.['turns'], [], 'A 的追问答案绝不能出现在 B 的对话历史里');
  assert.ok(
    h.logs.some((entry) => entry.event === 'panel.followup.stale'),
    '丢弃的追问应记录 panel.followup.stale'
  );
});

/* ------------------------------------------------------------------ */
/* 支持面：L3 在 ArkTS/TS 上置灰，不白付一次网关                        */
/* ------------------------------------------------------------------ */

test('支持面：ArkTS 符号请求 L3 → 直接置 unsupported，依赖层一次都没被调用', async () => {
  const h = await setup();
  // autoLayer: 'L3' 走的是与「相关调用」链接同一条 `showSymbol` → `requestLayer` 路径。
  await h.controller.showSymbol(sym('A', 'A', 'arkts'), { preserveFocus: true, autoLayer: 'L3' });
  await flush();

  assert.deepEqual(layerOf(h.view.latestState(), 'L3'), {
    kind: 'unsupported',
    message: '当前语言暂不支持调用关系',
  });
  assert.ok(
    h.layerCalls.every((call) => call.layer !== 'L3'),
    `L3 不应到达依赖层（实际调用：${h.layerCalls.map((c) => c.layer).join(',')}）`,
  );
  assert.ok(h.logs.some((entry) => entry.event === 'panel.layer.unsupported'));
});

test('支持面：C++ 符号的 L3 照常请求（绝不误伤支持的语言）', async () => {
  // 默认 `requestLayer` 会挂起直到 abort；这里只要证明请求真的到了依赖层。
  const h = await setup();
  void h.controller.showSymbol(sym('A', 'A', 'cpp'), { preserveFocus: true, autoLayer: 'L3' });
  await flush();

  assert.ok(h.layerCalls.some((call) => call.layer === 'L3'), 'cpp 的 L3 必须正常发出');
  assert.equal(layerOf(h.view.latestState(), 'L3').kind, 'skeleton', '请求在途时应是骨架');
  assert.ok(!h.logs.some((entry) => entry.event === 'panel.layer.unsupported'));
});

test('支持面：拿不到 languageId 时照常请求（不猜）', async () => {
  const h = await setup();
  void h.controller.showSymbol(sym('A'), { preserveFocus: true, autoLayer: 'L3' });
  await flush();
  assert.ok(h.layerCalls.some((call) => call.layer === 'L3'), '无 languageId 时保守地走正常请求');
});

test('支持面：L3 已有内容时不被 unsupported 覆盖（不抹掉读者正在读的讲解）', async () => {
  // 真实时序：符号一开始拿不到 languageId（`layerStateForUnsupported` 对空串按支持处理），
  // 请求已经成功、L3 是 content；之后同一次会话里 languageId 才补上（例如文档语言被
  // 重新识别），用户点「相关调用」触发 `requestLayer`。此时若直接置 unsupported，
  // 读者眼前的讲解会被换成一句置灰提示——状态变化抹掉了已经拿到的东西。
  const h = await setup({
    requestLayer: async (_symbol, layer) => (
      layer === 'L3'
        ? { kind: 'content', text: 'Foo 被 Bar 调用', truncated: false }
        : { kind: 'content', text: '一句话', truncated: false }
    ),
  });
  await h.controller.showSymbol(sym('A', 'A', 'cpp'), { preserveFocus: true, autoLayer: 'L3' });
  await flush();
  assert.equal(layerOf(h.view.latestState(), 'L3').kind, 'content', '前置条件：L3 已有内容');

  // 同一符号、语言变成 arkts 后再请求一次 L3（模拟 languageId 后来才判定出来）。
  await h.controller.showSymbol(sym('A', 'A', 'arkts'), { preserveFocus: true, autoLayer: 'L3' });
  await flush();

  assert.deepEqual(
    layerOf(h.view.latestState(), 'L3'),
    { kind: 'content', text: 'Foo 被 Bar 调用', truncated: false },
    '已有内容的 L3 不得被 unsupported 覆盖',
  );
  assert.ok(
    h.logs.some((entry) => entry.event === 'panel.layer.unsupported.kept'),
    '保留旧内容时应记一条 kept 日志，便于排查「为什么点进去还是旧内容」',
  );
});

/* ------------------------------------------------------------------ */
/* 缺陷 2：视图销毁后重建，状态必须重新推送                            */
/* ------------------------------------------------------------------ */

test('缺陷2：视图重建后 ready 会补发内存中的符号与对话历史', async () => {
  // 追问要**真的结算**：默认实现会一直挂到 abort，而这里不切符号、不 dispose 控制器，
  // 消息里的 `ask` 是 `void` 调用，结算前不会追加 turn（`appendTurn` 在 await 之后）。
  const h = await setup({ requestFollowup: async () => '因为它跑在主线程上' });

  await h.controller.showSymbol(sym('target', 'rs_main_thread'), { preserveFocus: true });
  await flush();
  h.send({ type: 'ask', question: '为什么叫这个名字？' });
  await flush();
  // 先确认第一份视图真的拿到了内容，否则下面的断言可能因为「本来就没内容」而假绿。
  const first = h.view.latestState();
  assert.equal((first?.['turns'] as unknown[] | undefined)?.length, 1, '前置条件：对话应有 1 轮');

  // dispose → 重建 → ready。修复前：onViewDisposed 清掉 pendingState，resolve 不再
  // seed，onReady 见 pendingState 为 undefined 就什么都不发 → 新视图永远停在空壳。
  await h.recreateView();

  const state = h.view.latestState();
  assert.ok(state !== undefined, '重建后的视图必须收到 state（修复前一条都收不到）');
  assert.equal(
    (state['symbol'] as { symbolId?: string } | null | undefined)?.symbolId,
    'target',
    '标题必须回到原符号，而不是「讲解」'
  );
  assert.equal((state['turns'] as unknown[] | undefined)?.length, 1, '对话历史必须还在');
});

test('同一视图重复 resolve 不会重复挂载，也没有第二个可解析的 id', async () => {
  const h = await setup();
  // 早期版本另有一个镜像视图（`hoverAi-panel-left`）与主视图并行显示。现在只剩一个
  // 视图，重复 resolve 必须被忽略——否则同一个 id 会挂着两份 attachment，每条消息
  // 都推两遍、每份请求都被发两次。
  const extra = makeView();
  h.controller.resolveWebviewView(extra.view, {}, {}, 'hoverAi-panel');
  await h.controller.showSymbol(sym('shared'), { preserveFocus: true });
  assert.equal(extra.latestState(), undefined, '重复 resolve 的视图不应被挂载');
  assert.ok(h.view.latestState() !== undefined, '已挂载的那个视图照常收到 state');
  h.controller.dispose();
});

test('选区追问：同一条消息重复投递只算一次，切换、停止和关闭时丢弃迟到的答案', async () => {
  const h = await setup();
  const mirror = h.view;
  const calls: { signal: AbortSignal; result: Deferred<string> }[] = [];
  async function show(selection: string) {
    await h.controller.showCodeAnalysis({ kind: 'selection', subtitle: selection }, [], async () => ({
      reading: { summary: selection, steps: [], variables: [] },
    }), { selection, actions: {
      ask: ({ reading }, _question, _history, signal) => {
        assert.equal(reading?.summary, selection);
        const result = deferred<string>();
        calls.push({ signal, result });
        return result.promise;
      },
    } });
    return review()?.id;
  }
  function review() {
    return mirror.latestState()?.['codeAnalysis'] as { id: number; chat?: { turns: { answer: string }[]; busy: boolean } } | undefined;
  }
  const first = await show('A');
  const ask = (analysisId: number | undefined) => ({ type: 'ask', question: '值在哪里使用？', analysisId });
  h.send(ask(first));
  mirror.send(ask(first));
  assert.equal(calls.length, 1);
  assert.deepEqual(h.view.latestState(), mirror.latestState());
  h.controller.selectionChanged('B');
  assert.equal(calls[0]?.signal.aborted, true);
  const second = await show('B');
  mirror.send(ask(first));
  assert.equal(calls.length, 1, '替换前的消息不得触发新选区请求');
  h.send(ask(second));
  mirror.send({ type: 'stop', analysisId: second });
  assert.equal(calls[1]?.signal.aborted, true);
  h.send(ask(second));
  // 第二个视图在早期版本里是并列的镜像；现在同一个 webview 可能把同一条消息送两次
  // （例如重放），去重必须让它只产生一次请求。
  mirror.send(ask(second));
  assert.equal(calls.length, 3, '重复投递不得再发一次请求');
  assert.equal(calls[2]?.signal.aborted, false);
  calls[0]?.result.resolve('A 的迟到答案');
  calls[1]?.result.resolve('B 的已停止答案');
  calls[2]?.result.resolve('B 的当前答案');
  await flush();
  assert.deepEqual(review()?.chat?.turns.map(({ answer }) => answer), ['B 的当前答案']);
  mirror.send(ask(second));
  mirror.send({ type: 'close-code-analysis', analysisId: second });
  assert.equal(calls[3]?.signal.aborted, true);
  const third = await show('C');
  calls[3]?.result.resolve('B 的已关闭答案');
  await flush();
  assert.deepEqual(review()?.chat?.turns, []);
  mirror.send(ask(third));
  mirror.setVisible(false);
  assert.equal(calls[4]?.signal.aborted, true);
  mirror.setVisible(true);
  mirror.send(ask(third));
  mirror.dispose();
  assert.equal(calls[5]?.signal.aborted, true);
  h.controller.dispose();
});

test('缺陷2：首次 resolve（无符号、无对话）仍推送一份空状态，语义不变', async () => {
  // 防止修复 2 被写成「只在有符号时才 seed」——那会让首次打开的面板什么都不发，
  // webview 的初始渲染依赖这份 state 建立骨架。
  const h = await setup();
  const state = h.view.latestState();
  assert.ok(state !== undefined, '首次 ready 必须收到了 state');
  assert.equal(state['symbol'], null);
  assert.deepEqual(state['turns'], []);
});

/* ------------------------------------------------------------------ */
/* 缺陷 3：「定位」失败必须有用户可见反馈                              */
/* ------------------------------------------------------------------ */

test('缺陷3：定位失败时给出带原因的 warning 提示', async () => {
  const h = await setup({
    locate: async () => {
      throw new Error('该文件不在当前工作区中（src/foo.cpp）');
    },
  });
  await h.controller.showSymbol(sym('foo'), { preserveFocus: true });
  await flush();

  h.send({ type: 'locate' });
  await flush();

  assert.equal(h.notices.length, 1, '定位失败必须提示一次（修复前零提示）');
  const notice = h.notices[0];
  assert.ok(notice !== undefined);
  assert.equal(notice.level, 'warning');
  assert.match(notice.message, /定位失败/);
  assert.match(notice.message, /不在当前工作区/, '文案要说清原因，而不是只写「失败」');
  // 日志仍是可检索的一手线索，提示不是它的替代品。
  assert.ok(h.logs.some((entry) => entry.event === 'panel.locate.failed'));
});

test('缺陷3：面板里没有符号时点定位也提示，而不是静默返回', async () => {
  const h = await setup();
  h.send({ type: 'locate' });
  await flush();

  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0]?.level, 'warning');
});

test('缺陷3：定位成功时不打扰用户', async () => {
  const h = await setup();
  await h.controller.showSymbol(sym('foo'), { preserveFocus: true });
  await flush();
  h.send({ type: 'locate' });
  await flush();
  assert.deepEqual(h.notices, [], '成功路径不该弹任何提示');
});

/* ------------------------------------------------------------------ */
/* 缺陷 4：「复制」成功也要有反馈                                      */
/* ------------------------------------------------------------------ */

test('缺陷4：复制成功给一条 info 提示，并真的写入剪贴板', async () => {
  const copied: string[] = [];
  const h = await setup({ copy: async (text) => { copied.push(text); } });
  await h.controller.showSymbol(sym('foo'), { preserveFocus: true });
  await flush();

  h.send({ type: 'copy' });
  await flush();

  assert.equal(copied.length, 1, '应写一次剪贴板');
  assert.match(copied[0] ?? '', /foo/, '复制内容应含当前符号');
  assert.equal(h.notices.length, 1, '复制成功必须提示（修复前什么都没有）');
  assert.equal(h.notices[0]?.level, 'info');
  assert.match(h.notices[0]?.message ?? '', /已复制/);
});

test('缺陷4：复制失败给 warning，而不是只写日志', async () => {
  const h = await setup({
    copy: async () => {
      throw new Error('剪贴板不可用');
    },
  });
  await h.controller.showSymbol(sym('foo'), { preserveFocus: true });
  await flush();

  h.send({ type: 'copy' });
  await flush();

  assert.equal(h.notices.length, 1);
  assert.equal(h.notices[0]?.level, 'warning');
  assert.match(h.notices[0]?.message ?? '', /复制失败/);
  assert.ok(h.logs.some((entry) => entry.event === 'panel.copy.failed'));
});
