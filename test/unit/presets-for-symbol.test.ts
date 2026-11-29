/**
 * 任务 B「预置问题真正生成并显示」的测试，分两层：
 *
 * 1. **纯逻辑**（`presets.ts` 的 `presetInputOf` / `kindFromSubtitle` / `presetsForSymbol`）：
 *    数据缺失时退化到「基于名字与种类的通用问题」，且**不伪造**调用方、参数名这类不存在的
 *    上下文——伪造会让用户以为有调用关系、以为名里带锁。
 * 2. **生产接线**（`PanelController.showSymbol` 不传 `opts.presets` 时）：面板实际发出的
 *    `state` 消息里 `presets` 必须是「推荐：」能渲染的非空数组。此前 `generatePresets`
 *    生产零调用方，`switchSymbol` 又把 `presets` 重置成 `[]`，于是「推荐：」一行从不出现
 *    ——这条接线测试就是那个缺陷的回归守卫。
 *
 * 第 2 层沿用 `panel-controller.test.ts` 的手法：把 `'vscode'` 解析成最小桩，用假视图
 * 驱动 `resolveWebviewView` → `ready` → `showSymbol`，断言落在**面板实际收到的 state
 * 消息**上（用户看到的就是这份 payload），而不是读控制器私有字段。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

import {
  kindFromSubtitle,
  presetInputOf,
  presetsForSymbol,
  generatePresets,
} from '../../src/core/prompt/presets.ts';
import type { PanelSymbol } from '../../src/core/panel-model.ts';

/* ------------------------------------------------------------------ */
/* 第 1 层：纯逻辑                                                     */
/* ------------------------------------------------------------------ */

test('kindFromSubtitle：从「函数 · path:line」解析种类；读不出返回 null', () => {
  assert.equal(kindFromSubtitle('函数 · a.cpp:1'), 'function');
  assert.equal(kindFromSubtitle('结构体 · a.h:1'), 'struct');
  // 别名：副标题偶尔写「成员函数」，等价于 C++ 的 method。
  assert.equal(kindFromSubtitle('成员函数 · a.h:1'), 'method');
  // 生产值（adapters.ts 的 panelSymbolOf 写「符号 · …」）读不出种类。
  assert.equal(kindFromSubtitle('符号 · a.cpp:1'), null);
  assert.equal(kindFromSubtitle(''), null);
  assert.equal(kindFromSubtitle(undefined), null);
});

test('presetInputOf：拿不到的字段一律填 null/空数组，绝不伪造', () => {
  const input = presetInputOf({ name: 'MarkNodeDirty' });
  assert.equal(input.trap, null, 'trap 来自 L1，面板打开那一刻还没回来');
  assert.equal(input.callerCount, null, '调用方索引存在性未知，不能假装有');
  assert.equal(input.returnType, null);
  assert.deepEqual(input.paramNames, [], '参数名从名字取不到，不能编一个 mutex 出来');
  assert.equal(input.name, 'MarkNodeDirty');
  assert.equal(input.kind, 'unknown', '没有种类线索时明确退到 unknown');
});

test('presetInputOf：kind 优先取字段，其次从副标题反推', () => {
  assert.equal(presetInputOf({ name: 'x', kind: 'class' }).kind, 'class');
  assert.equal(presetInputOf({ name: 'x', subtitle: '宏 · a.h:1' }).kind, 'macro');
  // kind 是空白串时不算有效字段，退到副标题。
  assert.equal(presetInputOf({ name: 'x', kind: '  ', subtitle: '枚举 · a.h:1' }).kind, 'enum');
});

test('presetsForSymbol：任何符号都至少产出 1 条（兜底那条永远在）', () => {
  // 六条来源里只有兜底是「无条件参与」的，所以最差输入也必须非空。
  for (const name of ['', 'x', 'RSMainThread::Init', 'Freeze']) {
    const presets = presetsForSymbol({ name });
    assert.ok(presets.length >= 1, `符号 ${JSON.stringify(name)} 应至少有兜底问题`);
    assert.ok(presets.length <= 3, '最多 3 条');
  }
});

test('presetsForSymbol：线程命名触发「跑在哪个线程」；种类让兜底措辞变准', () => {
  const thread = presetsForSymbol({ name: 'RSMainThread::Init' });
  assert.ok(
    thread.includes('它跑在哪个线程？会不会阻塞？'),
    `线程命名应产出线程问题，实际 ${JSON.stringify(thread)}`,
  );

  // 兜底那条按种类具体化：function→函数、method→方法、struct→结构体。
  assert.ok(presetsForSymbol({ name: 'Foo', kind: 'function' }).includes('如果我要改这个函数，要注意什么？'));
  assert.ok(presetsForSymbol({ name: 'Foo', kind: 'method' }).includes('如果我要改这个方法，要注意什么？'));
  assert.ok(
    presetsForSymbol({ name: 'Foo', subtitle: '结构体 · a.h:1' }).includes('如果我要改这个结构体，要注意什么？'),
  );
});

test('presetsForSymbol：缺数据时不生成「谁调用它」「锁关系」这类需要上下文的条目', () => {
  // callerCount 恒 null → 不出现调用方那条（否则等于告诉用户「已知有调用方」）。
  const presets = presetsForSymbol({ name: 'MarkNodeDirty' });
  assert.ok(!presets.includes('谁调用它？在什么时机？'), '没查过调用方就不该问调用方');

  // paramNames 为空 → 即使名字带 Freeze，锁那条也整个跳过（避免「它和 undefined 的锁」）。
  const freeze = presetsForSymbol({ name: 'RSSurfaceFreeze' });
  assert.ok(
    !freeze.some((q) => q.includes('的锁是什么关系')),
    `没参数时不能生成锁关系问题，实际 ${JSON.stringify(freeze)}`,
  );
});

test('presetsForSymbol 与直接调 generatePresets 等价（同一个默认输入构造器）', () => {
  const symbol = { name: 'RSMainThread::Init', kind: 'method' as const };
  assert.deepEqual(presetsForSymbol(symbol), generatePresets(presetInputOf(symbol)));
});

/* ------------------------------------------------------------------ */
/* 第 1b 层：signature 驱动 paramNames/returnType（§67.3）            */
/* ------------------------------------------------------------------ */

test('presetInputOf：从 signature 解析出参数名与返回类型', () => {
  const input = presetInputOf({
    name: 'ConsumeFrozenSurfaceBuffers',
    kind: 'method',
    signature: 'void RSMainThread::ConsumeFrozenSurfaceBuffers(int timeout)',
  });
  assert.deepEqual(input.paramNames, ['timeout']);
  assert.equal(input.returnType, 'void');
});

test('presetInputOf：签名解析不出时退回空/ null，不抛错、不猜', () => {
  for (const signature of ['', '   ', 'void (*getHandler())(int)', 'void Foo(int a, const char* p']) {
    const input = presetInputOf({ name: 'Foo', signature });
    assert.deepEqual(input.paramNames, [], `signature=${JSON.stringify(signature)} 应退到空参数`);
    assert.equal(input.returnType, null, `signature=${JSON.stringify(signature)} 应退到 null 返回类型`);
  }
});

test('presetsForSymbol：有签名后「返回值是 bool」那条规则能命中', () => {
  const presets = presetsForSymbol({
    name: 'MarkNodeDirty',
    kind: 'function',
    signature: 'bool MarkNodeDirty(int node)',
  });
  assert.ok(
    presets.includes('失败时会发生什么？谁处理错误？'),
    `bool 返回应产出错误处理问题，实际 ${JSON.stringify(presets)}`,
  );
});

test('presetsForSymbol：有签名后「锁关系」那条规则填入真实参数名', () => {
  const presets = presetsForSymbol({
    name: 'SurfaceFreeze',
    kind: 'method',
    signature: 'void SurfaceFreeze(Mutex& mutex, int timeout)',
  });
  assert.ok(
    presets.includes('它和 mutex 的锁是什么关系？'),
    `Freeze + 参数 mutex 应产出锁关系问题，实际 ${JSON.stringify(presets)}`,
  );
});

test('presetsForSymbol：从签名同时命中多条规则时最多 3 条，且顺序按表格优先级', () => {
  // 线程命名（第 3 条）+ bool 返回（第 4 条）+ 兜底（第 6 条）→ 三条都该出现。
  // 再加一个 Freeze 命名（第 5 条）会超过 3 条，被 MAX_PRESETS 截断后只剩前三条。
  const presets = presetsForSymbol({
    name: 'MessageTaskFreeze',
    kind: 'method',
    signature: 'bool MessageTaskFreeze(Mutex& lock)',
  });
  assert.equal(presets.length, 3, `最多三条，实际 ${JSON.stringify(presets)}`);
  assert.deepEqual(presets, [
    '它跑在哪个线程？会不会阻塞？',
    '失败时会发生什么？谁处理错误？',
    '它和 lock 的锁是什么关系？',
  ]);
});

test('presetInputOf：kind 既在字段又在副标题时以字段为准（不因副标题前缀改写）', () => {
  // 字段 kind 是权威来源；副标题只在字段缺失时兜底。
  assert.equal(presetInputOf({ name: 'x', kind: 'macro', subtitle: '函数 · a.h:1' }).kind, 'macro');
});

/* ------------------------------------------------------------------ */
/* 第 2 层：PanelController 接线                                        */
/* ------------------------------------------------------------------ */

/** `'vscode'` 的最小运行时桩（与 `panel-controller.test.ts` 同一份，见那里的说明）。 */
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

// tsc 按 CommonJS 检查，顶层不能 await import（同 `panel-controller.test.ts` 的说明）。
const panelPromise = import('../../src/vscode/panel.ts');

/** 排空微任务（同 `panel-controller.test.ts`）。 */
async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface FakeView {
  readonly view: unknown;
  readonly posted: { type: string; payload?: unknown }[];
  send(raw: unknown): void;
  latestState(): Record<string, unknown> | undefined;
}

function makeView(): FakeView {
  const posted: { type: string; payload?: unknown }[] = [];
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

/** 建一个已 resolve、已 ready 的控制器（依赖尽量空，只关心 presets）。 */
async function readyController(): Promise<{ showSymbol: (s: PanelSymbol, o: { preserveFocus: boolean }) => Promise<void>; view: FakeView }> {
  const { PanelController } = await panelPromise;
  const controller = new PanelController({
    // 层请求永挂到 abort：本文件不关心层内容，只要它不结算、不抢推送即可。
    requestLayer: (_symbol, _layer, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      }),
    requestFollowup: (_s, _q, _h, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      }),
    locate: async () => {},
    copy: async () => {},
    notify: () => {},
    log: () => {},
    panelTimeoutMs: 500,
    extensionUri: { fsPath: '/ext', path: '/ext', scheme: 'file', toString: () => 'file:///ext' } as never,
  });
  const view = makeView();
  controller.resolveWebviewView(view.view as never, {} as never, {} as never);
  view.send({ type: 'ready' });
  await flush(1);
  return {
    showSymbol: (s, o) => (controller as unknown as { showSymbol: (s: PanelSymbol, o: unknown) => Promise<void> }).showSymbol(s, o),
    view,
  };
}

function sym(overrides: Partial<PanelSymbol> = {}): PanelSymbol {
  return {
    symbolId: overrides.symbolId ?? 'src/rs.cpp||RSMainThread::Init',
    name: overrides.name ?? 'RSMainThread::Init',
    subtitle: overrides.subtitle ?? '符号 · src/rs.cpp:1',
    relPath: 'src/rs.cpp',
    line: 1,
    bodyHash: null,
    ...(overrides.kind === undefined ? {} : { kind: overrides.kind }),
  };
}

test('接线：showSymbol 不传 presets 时，state.presets 非空且已落到切换后的新符号', async () => {
  const { showSymbol, view } = await readyController();

  await showSymbol(sym(), { preserveFocus: true });
  await flush();

  const state = view.latestState();
  assert.ok(state !== undefined, '没有收到 state 消息');
  const presets = state['presets'];
  assert.ok(Array.isArray(presets), 'state.presets 必须是数组');
  assert.ok(
    (presets as unknown[]).length >= 1,
    `showSymbol 后 presets 不能为空（否则「推荐：」一行永远不出现），实际 ${JSON.stringify(presets)}`,
  );
  // 线程命名 → 应该有那条线程问题；证明用的是当前符号的名字而非空输入。
  assert.ok(
    (presets as string[]).includes('它跑在哪个线程？会不会阻塞？'),
    `RSMainThread::Init 应产出线程问题，实际 ${JSON.stringify(presets)}`,
  );
});

test('接线：切到新符号后 presets 按新符号重算（不被上一次的残留）', async () => {
  const { showSymbol, view } = await readyController();

  await showSymbol(sym({ symbolId: 'A', name: 'RSMainThread::Init' }), { preserveFocus: true });
  await flush();
  const first = view.latestState()?.['presets'] as string[];
  assert.ok(first.includes('它跑在哪个线程？会不会阻塞？'));

  // 切到一个不带线程命名的普通函数：旧的线程问题必须消失，只剩兜底那条。
  await showSymbol(sym({ symbolId: 'B', name: 'MarkNodeDirty' }), { preserveFocus: true });
  await flush();
  const second = view.latestState()?.['presets'] as string[];
  assert.ok(!second.includes('它跑在哪个线程？会不会阻塞？'), '切符号后不能残留上一个符号的推荐');
  assert.deepEqual(second, ['如果我要改它，要注意什么？'], `实际 ${JSON.stringify(second)}`);
});

test('接线：显式传 opts.presets 时以它为准（不被默认生成覆盖）', async () => {
  const { showSymbol, view } = await readyController();

  await showSymbol(sym(), { preserveFocus: true, presets: ['自定义问题？'] } as { preserveFocus: boolean });
  await flush();

  assert.deepEqual(view.latestState()?.['presets'], ['自定义问题？']);
});
