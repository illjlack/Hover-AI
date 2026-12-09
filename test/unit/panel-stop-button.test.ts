/**
 * 面板「慢速提示可达」与「停止按钮」的行为单测。
 *
 * 要修的两个缺陷（都先复核实证，不是推测）：
 *
 * 1. **8 秒慢速提示永远不可见**。`panel-model.ts` 的 `elapsedLabelOf` 判据是
 *    `busyElapsedMs > 8000`（严格大于），而 `withTimeout` 在**恰好** 8000ms 时 abort，
 *    随后 `endRequest` 把 `busyElapsedMs` 归零。计时器 500ms 一跳，推给 webview 的
 *    最大值约 7500（本文件第一条测试把这个序列原样打印并断言），`> 8000` 永不成立。
 *    修法：新增阈值 3000ms 的 `slowHint` 通道（`SLOW_HINT_MS`），超时仍是 8000。
 *
 * 2. **面板没有「停止」按钮**，而 `PanelState.busy` 的注释早已承诺它。
 *    修法三侧：`panel-model.ts` 加 `{type:'stop'}` 与 `markStopped()`；`panel.ts` 的
 *    `dispatch` 加 `case 'stop'` → `stopAll()`；`media/panel.js` 出按钮并 post 消息。
 *
 * 另一个顺手修掉的、更严重的缺陷（本文件第 2 条测试钉住）：`withTimeout` 里
 * `controller.abort()` 会让底层请求**同步**以 `AbortError` 落定，`Promise.race`
 * 拿到的往往是它而不是 `PanelTimeoutError`，于是 8s 超时被翻译成英文 `aborted`
 * 写进层里——用户看到的不是「已超 8 秒未返回」。
 *
 * 为什么能用纯 Node 测：与 `panel-controller.test.ts` 同一手法——把 `'vscode'`
 * 解析成最小桩模块，用假 `WebviewView` 驱动 `resolveWebviewView` → `ready` → 消息，
 * 断言全部落在**面板实际收到的 state 消息**上。真实 DOM / 视觉呈现测不到（见文件末）。
 *
 * 计时用 `node:test` 的 `mock.timers`（Node 22 实验特性，v22.23.2 实测可用）：
 * 它同时接管 `setTimeout` / `setInterval` 与 `Date`，于是 `beginRequest` 里
 * `Date.now()` 与 `setInterval` 的 500ms 节拍能一起推进。不用真实等待——那会让
 * 这个文件跑 8 秒以上，且时序不稳定。
 */

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  initialState,
  markStopped,
  parseInboundMessage,
  SLOW_HINT_MS,
  SLOW_HINT_TEXT,
  STOPPED_MESSAGE,
  toRenderTree,
  type LayerState,
  type PanelLayer,
  type PanelSymbol,
} from '../../src/core/panel-model.ts';

/* ------------------------------------------------------------------ */
/* `'vscode'` 桩（与 panel-controller.test.ts 同构）                    */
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

/** 两层编码（理由见 panel-controller.test.ts：直接内嵌会被引号/`${}` 叠坏）。 */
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
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

/** 排空微任务（`setImmediate` 不被 mock.timers 接管，仍能正常推进）。 */
async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface FakeView {
  readonly view: unknown;
  readonly posted: { type: string; payload?: unknown; message?: string }[];
  send(raw: unknown): void;
  latestState(): Record<string, unknown> | undefined;
}

function makeView(): FakeView {
  const posted: { type: string; payload?: unknown; message?: string }[] = [];
  let onMessage: ((raw: unknown) => void) | undefined;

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
    onDidDispose: () => ({ dispose: () => {} }),
    show: () => {},
  };

  return {
    view,
    posted,
    send: (raw) => {
      assert.ok(onMessage !== undefined, '视图尚未注册 onDidReceiveMessage');
      onMessage(raw);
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

function sym(symbolId: string, name = symbolId): PanelSymbol {
  return {
    symbolId,
    name,
    subtitle: `函数 · ${name}.cpp:1`,
    relPath: `src/${name}.cpp`,
    line: 1,
    bodyHash: null,
  };
}

interface Harness {
  controller: {
    showSymbol(s: PanelSymbol, o: { preserveFocus: boolean; autoLayer?: PanelLayer }): Promise<void>;
    retry(layer: PanelLayer): Promise<void>;
    dispose(): void;
  };
  readonly view: FakeView;
  send(raw: unknown): void;
  layerCalls: { symbolId: string; layer: PanelLayer; signal: AbortSignal }[];
}

/**
 * 建一个已 ready 的控制器。
 *
 * `requestLayerImpl` 由各测试给：默认实现会挂到 abort 才 reject（模拟守规矩的底层）。
 * `panelTimeoutMs` 默认用真实的 8000 —— 本文件要验证的正是「8s 超时下提示是否可达」，
 * 调小它会让那条推理失去意义。
 */
async function setup(
  options: {
    requestLayer?: (symbol: PanelSymbol, layer: PanelLayer, signal: AbortSignal) => Promise<LayerState>;
    panelTimeoutMs?: number;
  } = {}
): Promise<Harness> {
  const { PanelController } = await panelPromise;
  const layerCalls: { symbolId: string; layer: PanelLayer; signal: AbortSignal }[] = [];

  const controller = new PanelController({
    // 注意这里**不是 async**：`async` 会让返回值被一层新的 promise 采纳，abort 的
    // 同步 reject 要多经过一个微任务才到达 `Promise.race`，从而掩盖超时竞态
    // （见下面「超时」测试的说明）。同步返回注入实现，才能忠实复现裸 promise 的时序。
    requestLayer: (symbol, layer, signal) => {
      layerCalls.push({ symbolId: symbol.symbolId, layer, signal });
      if (options.requestLayer !== undefined) return options.requestLayer(symbol, layer, signal);
      return new Promise<LayerState>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    },
    requestFollowup: async () => '回答',
    locate: async () => {},
    copy: async () => {},
    log: () => {},
    panelTimeoutMs: options.panelTimeoutMs ?? 8000,
    extensionUri: { fsPath: '/ext', path: '/ext', scheme: 'file', toString: () => 'file:///ext' } as never,
  });

  const view = makeView();
  controller.resolveWebviewView(view.view as never, {} as never, {} as never);
  view.send({ type: 'ready' });
  await flush(1);

  return {
    controller: controller as unknown as Harness['controller'],
    view,
    send: (raw) => view.send(raw),
    layerCalls,
  };
}

/** 收尾：把 mock.timers 与控制器都还原，避免假定时器吊住进程。 */
function teardown(h: Harness): void {
  h.controller.dispose();
  mock.timers.reset();
}

/* ------------------------------------------------------------------ */
/* 1. 慢速提示可达性（本轮修复的核心证据）                              */
/* ------------------------------------------------------------------ */

test('慢速提示：8000ms 超时下推给 webview 的 busyElapsedMs 会越过 3000 阈值', async () => {
  // 假时钟同时接管 Date.now 与 500ms 的计时器节拍。
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const h = await setup();
  try {
    // 永不 resolve 的请求：只有超时能结束它，与真实网关挂死的表现一致。
    void h.controller.showSymbol(sym('A'), { preserveFocus: true, autoLayer: 'L0' });
    await flush();

    const elapsed: { busy: boolean; ms: number }[] = [];
    // 推进 10 秒，每秒 2 跳，覆盖「超时前后」两段。
    for (let i = 0; i < 20; i += 1) {
      mock.timers.tick(500);
      await flush();
      const state = h.view.latestState();
      assert.ok(state !== undefined, '每一步都应收到 state');
      elapsed.push({ busy: state['busy'] === true, ms: Number(state['busyElapsedMs']) });
    }

    // 证据 1：忙碌期间确实出现了 > SLOW_HINT_MS 的值——这就是「提示可达」。
    // 修复前不存在这条通道（`elapsedLabelOf` 只在 > 8000 时给文案），本断言会红。
    const busyValues = elapsed.filter((e) => e.busy).map((e) => e.ms);
    assert.ok(busyValues.length > 0, `忙碌期间应有点击量；实际序列：${JSON.stringify(elapsed)}`);
    assert.ok(
      busyValues.some((ms) => ms > SLOW_HINT_MS),
      `忙碌期间必须出现 > ${SLOW_HINT_MS}ms 的计数，否则慢速提示不可达。实际：${JSON.stringify(busyValues)}`,
    );

    // 证据 2：超时前的最大值确实到不了 8000（这是「原阈值不可达」的实证，
    // 写进断言是为了防止有人把 SLOW_HINT_MS 改回 8000 后却没被这条测试发现）。
    assert.ok(
      Math.max(...busyValues) <= 8000,
      `超时前 busyElapsedMs 不应超过 8000；实际最大值 ${Math.max(...busyValues)}`,
    );

    // 证据 3：纯函数在同一个数值上确实给出文案，而不只是「数字够大」。
    const sample = Math.max(...busyValues);
    const tree = toRenderTree({ ...initialState(), busy: true, busyElapsedMs: sample });
    assert.equal(tree.chat.slowHint, SLOW_HINT_TEXT);
  } finally {
    teardown(h);
  }
});

test('慢速提示：阈值小于面板超时是硬前提（3000 < 8000）', () => {
  // 一旦有人把 SLOW_HINT_MS 调到 >= 8000，提示就重新变成死代码。
  // 这里不引用 panel.ts 的私有常量（它没导出），改为直接钉住设计约束：
  // 提示必须发生在超时之前，而超时是按 U14 固定的 8000。
  assert.ok(SLOW_HINT_MS < 8000, `SLOW_HINT_MS=${SLOW_HINT_MS} 必须小于面板超时 8000，否则提示不可达`);
  assert.ok(SLOW_HINT_MS > 0, 'SLOW_HINT_MS 必须为正');
});

test('慢速提示：busy=false 时即使 elapsed 超阈值也不给文案', () => {
  const tree = toRenderTree({ ...initialState(), busy: false, busyElapsedMs: 99_999 });
  assert.equal(tree.chat.slowHint, null, '已结束的面板不该继续显示「还在生成…」');
});

/* ------------------------------------------------------------------ */
/* 2. 超时后的文案                                                     */
/* ------------------------------------------------------------------ */

test('超时：8s 到点后该层是 failed，文案含「8 秒」而不是英文 aborted', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 2_000_000 });
  // 故意用一个**返回裸 pending promise 的同步函数**（不包 async）。
  //
  // 这不是随手写法，是本条测试的关键：`withTimeout` 的 `Promise.race` 在
  // `controller.abort()` 与 `reject(PanelTimeoutError)` 同时发生时，拿到哪一个取决于
  // 被 abort 的 promise 的执行上下文。实测两种形状：
  // - `async () => new Promise(...)`（生产链路 `extension.ts` 的形状，内部有 await）：
  //   race 拿到的是 PanelTimeoutError → 文案本来就正确；
  // - `() => new Promise(...)`（同步返回裸 promise）：abort 的 AbortError **同步**入队，
  //   race 拿到它 → 文案变成英文 `aborted`。
  // 后者就是真实存在的暴露面（任何注入给 `requestLayer` 的同步实现都会踩到），
  // `withTimeout` 的 `timedOut` 归一必须让两种形状都给超时文案。
  const h = await setup({
    requestLayer: (_symbol, _layer, signal) =>
      new Promise<LayerState>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(abortError()), { once: true });
      }),
  });
  try {
    void h.controller.showSymbol(sym('A'), { preserveFocus: true, autoLayer: 'L1' });
    await flush();

    // 推进到 8000ms：withTimeout 的 setTimeout 这一跳触发。
    for (let i = 0; i < 16; i += 1) {
      mock.timers.tick(500);
      await flush();
    }
    // 让 abort → reject → finally 整条链走完。
    await flush(8);

    const state = h.view.latestState();
    assert.ok(state !== undefined);
    const layers = state['layers'] as Record<string, Record<string, unknown>>;
    const l1 = layers['L1'];
    assert.ok(l1 !== undefined);
    assert.equal(l1['kind'], 'failed', `超时后 L1 应为 failed，实际 ${JSON.stringify(l1)}`);

    const message = String(l1['message'] ?? '');
    assert.notEqual(message, '', '超时后必须给用户一句可见的文案，不能空白');
    assert.match(
      message,
      /8 秒/,
      `超时文案必须说明「8 秒」；实际是 ${JSON.stringify(message)}` +
        '（修复前这里是英文 aborted：Promise.race 拿到的是 abort 抛的 AbortError）',
    );
    assert.doesNotMatch(message, /^aborted$/, '超时不得被翻译成英文 aborted');
  } finally {
    teardown(h);
  }
});

/* ------------------------------------------------------------------ */
/* 3. 停止按钮                                                         */
/* ------------------------------------------------------------------ */

test('停止：abort 在途请求，骨架层变「已停止」，已有内容的层原样保留', async () => {
  // L0 立即给内容，L1 挂死——模拟「一句话已经读到、第二层还在生成」的中途状态。
  const pending = deferred<LayerState>();
  const h = await setup({
    requestLayer: async (_symbol, layer) => {
      if (layer === 'L0') return { kind: 'content', text: '已经拿到的一句话', truncated: false };
      return pending.promise;
    },
  });
  try {
    await h.controller.showSymbol(sym('A'), { preserveFocus: true, autoLayer: 'L0' });
    await flush();
    assert.deepEqual(
      (h.view.latestState()?.['layers'] as Record<string, unknown>)['L0'],
      { kind: 'content', text: '已经拿到的一句话', truncated: false },
      '前置条件：L0 应已有内容',
    );

    // L1 挂起，制造在途请求。
    void h.controller.retry('L1');
    await flush();
    const l1Call = h.layerCalls.find((c) => c.layer === 'L1');
    assert.ok(l1Call !== undefined, 'L1 请求应已发出');
    assert.equal(l1Call.signal.aborted, false, '点「停止」前不应 abort');

    // 用户点「停止」。
    h.send({ type: 'stop' });
    await flush(8);

    // (a) 在途请求被 abort。
    assert.equal(l1Call.signal.aborted, true, '停止必须 abort 在途请求');

    const state = h.view.latestState();
    assert.ok(state !== undefined);
    const layers = state['layers'] as Record<string, LayerState>;
    // (b) 仍是骨架的层 → failed('已停止')。
    assert.deepEqual(layers['L1'], { kind: 'failed', message: STOPPED_MESSAGE });
    assert.deepEqual(layers['L2'], { kind: 'failed', message: STOPPED_MESSAGE });
    // (c) 已有内容的层必须原样保留，不能被「停止」抹成失败。
    assert.deepEqual(layers['L0'], { kind: 'content', text: '已经拿到的一句话', truncated: false });

    // 忙闲必须归零，否则面板一直转圈。
    assert.equal(state['busy'], false);
    assert.equal(state['busyElapsedMs'], 0);
    // 「停止」按钮的可见性跟着 busy 走（webview 侧读这个字段）。
    assert.equal(toRenderTree({ ...initialState(), busy: false }).chat.busy, false);
  } finally {
    h.controller.dispose();
  }
});

test('停止：被 abort 的请求迟到落定后，文案仍是「已停止」而不是 aborted', async () => {
  // 这条覆盖异步顺序：`stopAll()` 同步写「已停止」，随后被 abort 的请求在微任务里
  // 走 `onRequestFailure`，把该层写成 failed('aborted')；`endRequest` 收尾时归一。
  const h = await setup();
  try {
    void h.controller.showSymbol(sym('A'), { preserveFocus: true, autoLayer: 'L0' });
    await flush();

    h.send({ type: 'stop' });
    // 多轮 flush：确保 abort reject → catch → finally 全部走完。
    await flush(12);

    const state = h.view.latestState();
    assert.ok(state !== undefined);
    const l0 = (state['layers'] as Record<string, LayerState>)['L0'];
    assert.deepEqual(l0, { kind: 'failed', message: STOPPED_MESSAGE }, `实际 ${JSON.stringify(l0)}`);
  } finally {
    h.controller.dispose();
  }
});

test('停止：没有在途请求时也幂等，不抛错、不破坏已有内容', async () => {
  const h = await setup({
    requestLayer: async () => ({ kind: 'content', text: '已有内容', truncated: false }),
  });
  try {
    await h.controller.showSymbol(sym('A'), { preserveFocus: true, autoLayer: 'L0' });
    await flush();

    h.send({ type: 'stop' });
    await flush();

    const layers = h.view.latestState()?.['layers'] as Record<string, LayerState> | undefined;
    assert.ok(layers !== undefined);
    assert.deepEqual(layers['L0'], { kind: 'content', text: '已有内容', truncated: false });
    // 骨架层同样收尾（用户看到的是明确的「已停止」而不是永不结束的灰条）。
    assert.deepEqual(layers['L3'], { kind: 'failed', message: STOPPED_MESSAGE });
  } finally {
    h.controller.dispose();
  }
});

test('markStopped：只改骨架与 aborted 失败态，content / unsupported / 真实错误不动', () => {
  const state = {
    ...initialState(),
    busy: true,
    busyElapsedMs: 4200,
    layers: {
      L0: { kind: 'content', text: '保留我', truncated: false },
      L1: { kind: 'skeleton' },
      L2: { kind: 'unsupported', message: '尚未接入' },
      L3: { kind: 'failed', message: '网关 500' },
    } as Record<PanelLayer, LayerState>,
  };

  const next = markStopped(state);
  assert.deepEqual(next.layers.L0, { kind: 'content', text: '保留我', truncated: false });
  assert.deepEqual(next.layers.L1, { kind: 'failed', message: STOPPED_MESSAGE });
  assert.deepEqual(next.layers.L2, { kind: 'unsupported', message: '尚未接入' });
  assert.deepEqual(next.layers.L3, { kind: 'failed', message: '网关 500' }, '真实错误的原因不能被「已停止」覆盖');
  assert.equal(next.busy, false);
  assert.equal(next.busyElapsedMs, 0);
  // 不可变：入参不被修改。
  assert.equal(state.layers.L1.kind, 'skeleton');
  assert.equal(state.busy, true);
});

/* ------------------------------------------------------------------ */
/* 4. 消息协议                                                         */
/* ------------------------------------------------------------------ */

test("parseInboundMessage：{type:'stop'} 是合法消息", () => {
  assert.deepEqual(parseInboundMessage({ type: 'stop' }), { type: 'stop' });
  // 带多余字段也接受（webview 可能顺手带上别的；协议只认 type）。
  assert.deepEqual(parseInboundMessage({ type: 'stop', extra: 1 }), { type: 'stop' });
  // 仍然拒绝未知类型（防止把 stop 的加入写成「未知 type 一律放行」）。
  assert.equal(parseInboundMessage({ type: 'stopp' }), null);
});

/* ------------------------------------------------------------------ */
/* 5. webview 侧文本守卫（无法在 Node 里执行媒体脚本，只能钉结构契约）  */
/* ------------------------------------------------------------------ */

function findRepoRoot(startDir: string = process.cwd()): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'src', 'core'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`找不到含 src/core 的仓库根（从 ${startDir} 起）`);
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot();
const PANEL_JS_SOURCE = readFileSync(join(REPO_ROOT, 'media', 'panel.js'), 'utf8');
const PANEL_CSS_SOURCE = readFileSync(join(REPO_ROOT, 'media', 'panel.css'), 'utf8');

test('webview：panel.js 有「停止」按钮并 post {type:"stop"}', () => {
  // 按钮必须在骨架里（CSP 禁内联 onclick，所以必须是真实元素 + addEventListener）。
  assert.match(PANEL_JS_SOURCE, /class="panel-button panel-stop" id="stop"/, '骨架里找不到「停止」按钮');
  assert.match(
    PANEL_JS_SOURCE,
    /postAction\(\{\s*type:\s*'stop'\s*\}\)/,
    '「停止」按钮没有按协议发送 {type:"stop"}',
  );
  assert.match(PANEL_JS_SOURCE, /dom\.stop\.addEventListener\('click'/, '「停止」按钮没有绑定 click');
  // 显隐跟随 busy，用 hidden 切换而不是重建 DOM。
  assert.match(PANEL_JS_SOURCE, /dom\.stop\.hidden\s*=\s*busy\s*!==\s*true/, '「停止」按钮的显隐没有跟随 busy');
});

test('webview：panel.js 的慢速阈值与文案与 panel-model 一致', () => {
  const ms = /var\s+SLOW_HINT_MS\s*=\s*(\d+)\s*;/.exec(PANEL_JS_SOURCE);
  assert.ok(ms, '找不到 var SLOW_HINT_MS');
  assert.equal(Number(ms[1]), SLOW_HINT_MS, 'panel.js 与 panel-model.ts 的慢速阈值漂移');

  const text = /var\s+SLOW_HINT_TEXT\s*=\s*(['"])(.*?)\1\s*;/.exec(PANEL_JS_SOURCE);
  assert.ok(text, '找不到 var SLOW_HINT_TEXT');
  assert.equal(text[2], SLOW_HINT_TEXT, 'panel.js 与 panel-model.ts 的慢速文案漂移');
});

test('webview：两侧出站消息类型一一对应（每次 postMessage 都必须有解析分支）', () => {
  // 这是「协议双刃剑」的守卫：webview 发了一个扩展侧不认识的 type，用户点了没反应，
  // 且不会报错。从源码文本里抽出所有 `postMessage({ type: 'x' })` 的字面量
  // （动态 type 的 `tool.id`、`message.layer` 另行放行，它们在既有守卫里各自钉过）。
  const types = new Set<string>();
  const re = /(?:postMessage|postAction)\(\{\s*type:\s*'([a-z-]+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(PANEL_JS_SOURCE)) !== null) types.add(m[1] as string);

  // 前置条件：至少抽到若干个，避免正则失效后「空集合全通过」的假绿。
  assert.ok(types.size >= 4, `只抽到 ${JSON.stringify([...types])}，提取器可能已失效`);

  for (const type of types) {
    const sample = type === 'ask' ? { type, question: 'q' }
      : type === 'retry' ? { type, layer: 'L0' }
      : type === 'expand-archived' ? { type, symbolId: 's' }
      : type === 'jump-to-call' ? { type, id: 'call-site' }
      : type === 'jump-to-selection-line' ? { type, line: 7 }
      : type === 'set-level' ? { type, level: 'L2' }
      : type === 'find-definition' ? { type, query: 'UIAbility::OnBackground' }
      // `find-proposals` 的查询**可以是空串**（用户清空输入、要撤掉候选列表），
      // 所以样例给空串才能证明「空串也合法」，给非空串反而测不到那条口径。
      : type === 'find-proposals' ? { type, query: '' }
      : type === 'filter-proposals' || type === 'restore-proposals' ? { type, query: 'report_system_error' }
      : type === 'open-proposal' ? { type, targetId: 'test-id' }
      : type === 'save-note' ? { type, anchorKey: 'selected-source', text: 'note' }
      : type === 'delete-note' ? { type, anchorKey: 'selected-source', id: 'note-id' }
      : { type };
    assert.notEqual(
      parseInboundMessage(sample),
      null,
      `webview 会发 {type:'${type}'}，但 parseInboundMessage 不认它——点击会静默失效`,
    );
  }
  // 反向：新增的 stop 必须真的在 webview 侧被发出，否则按钮永远不生效。
  assert.ok(types.has('stop'), 'webview 没有发出 stop 消息');
});

test('webview：panel.css 为「停止」按钮与慢速提示提供了样式', () => {
  assert.match(PANEL_CSS_SOURCE, /\.panel-stop\s*\{/, 'panel.css 没有 .panel-stop 样式');
  // 停止按钮隐藏时不占输入区的空间。
  assert.match(
    PANEL_CSS_SOURCE,
    /\.panel-stop\[hidden\]\s*\{[^}]*display:\s*none/,
    '.panel-stop[hidden] 没有还原 display:none，不忙碌时按钮仍会占位',
  );
  assert.match(PANEL_CSS_SOURCE, /\.panel-slow\s*\{/, 'panel.css 没有 .panel-slow 样式');
});
