/**
 * 兼容悬停卡片的符号参数序列化，以及旧讲解命令转入当前选区的行为。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的缺陷
 * ─────────────────────────────────────────────────────────────────────────
 * 卡片上的「打开讲解面板 / 深入解释 / 查看调用关系」原先 `args: []`，命令体
 * （`commands.ts` 的 `m5Handler`）只能读 `cursorAnchorDetailed()`，也就是**点击那一刻**
 * 的光标。真实后果有两类：
 *   1. 用户悬停后移动了光标（或卡片是从别处生成、仍停留着），点链接打开的是**另一个**
 *      符号；
 *   2. 光标此刻不在任何符号上，直接弹「光标处没有可展示的符号」——用户明明正看着一个
 *      符号的卡片。
 * 历史链接仍保留符号身份（`relPath` + `line` + `name`）的纯转换能力；单面板版本中，
 * 命令只调用当前选区分析，不能用旧参数重新打开符号面板。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 测试分两层
 * ─────────────────────────────────────────────────────────────────────────
 * - 纯 core：`contentLinks` 生成带身份的参数、`renderHoverModel` 把它编码进 URI、
 *   `parseHoverLinkSymbol` 能原样解析回来；`setToken` 这类无身份链接的 URI 不变。
 * - 命令层：用 `module.register` 把 `'vscode'` 换成最小桩（手法同 `panel-wiring.test.ts`），
 *   真的调 `registerCommands` 拿到的兼容处理器，验证只发一次选区请求，不再消费旧符号。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/* ------------------------------------------------------------------ */
/* 0. vscode 最小桩                                                     */
/* ------------------------------------------------------------------ */

/**
 * 假 `vscode` 模块。
 *
 * - `commands.registerCommand` 把处理器收进 `__handlers`，测试据此直接调用（与宿主
 *   行为一致：宿主把 `?<JSON 数组>` 的元素作为实参传给回调）。
 * - `window.activeTextEditor` 可在用例里改成假编辑器或 `undefined`，用来制造「光标
 *   在别处 / 不在符号上」这两种真实场景。
 * - `workspace.getWorkspaceFolder` 让 `relativePathOf` 能算出相对路径（workspace 固定在
 *   根 `/ws`），这样「读光标」的退路也能在用例里被真正驱动。
 *
 * 用 data: URL 承载，测试不往仓库落临时文件；同一 URL 在进程内是同一个模块实例，测试
 * 里 `await import('vscode')` 拿到的就是 commands 侧看到的那一份，可以就地改状态。
 */
const VSCODE_STUB_URL =
  'data:text/javascript,' +
  encodeURIComponent(`
export const __handlers = new Map();
export const commands = {
  registerCommand(id, handler) {
    __handlers.set(id, handler);
    return { dispose() {} };
  },
  executeCommand: async () => undefined,
};
export const window = {
  activeTextEditor: undefined,
  showInformationMessage: async () => undefined,
  showInputBox: async () => undefined,
};
// relativePathOf 用 path.relative(folder.fsPath, uri.fsPath) 算相对路径，
// 所以 workspace 根必须是 uri.fsPath 的真实前缀，否则会算出 ../.. 之类。
export const workspace = {
  getWorkspaceFolder: () => ({ uri: { fsPath: '/' } }),
};
export const Uri = { file: (p) => ({ fsPath: p, toString: () => 'file://' + p }) };
export default { __handlers, commands, window, workspace, Uri };
`);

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

/** 延迟 import（tsconfig 按 CJS 检查，顶层 await 会报 TS1309；register() 已先执行）。 */
const corePromise = import('../../src/core/hover-state.ts');
const renderPromise = import('../../src/core/render.ts');
const commandsPromise = import('../../src/vscode/commands.ts');

/**
 * 桩模块的运行时形状（TS 只认识 `@types/vscode`，这里按实际桩成员收窄）。
 */
interface VscodeStub {
  __handlers: Map<string, (...args: unknown[]) => unknown>;
  window: { activeTextEditor: unknown };
}

/* ------------------------------------------------------------------ */
/* 1. 工具                                                              */
/* ------------------------------------------------------------------ */

/** 悬停卡片生成时的符号（`SymbolRef` 是纯数据，直接构造）。 */
const CARD_REF = {
  relPath: 'render_service/core/rs_main_thread.cpp',
  languageId: 'cpp',
  line: 268,
  character: 8,
  word: 'ConsumeFrozenSurfaceBuffers',
  documentVersion: 3,
};

const CARD_IDENTITY = {
  relPath: 'render_service/core/rs_main_thread.cpp',
  line: 268,
  name: 'ConsumeFrozenSurfaceBuffers',
};

/** 从一组 markdown 块里找出指向 `command` 的那条链接的目标串（`](...)` 里那段）。 */
function targetOf(blocks: readonly string[], command: string): string {
  const marker = `](command:${command}`;
  for (const block of blocks) {
    // 一条链接行里有多个 `](...)`，必须从**该命令**的起点往后截到第一个 `)`，
    // 不能用「第一段链接」——否则链接顺序一变（或只查 openPanel）就取错目标。
    const start = block.indexOf(marker);
    if (start === -1) continue;
    const end = block.indexOf(')', start);
    assert.ok(end !== -1, `链接缺少结束括号：${block}`);
    return block.slice(start + 2, end); // 跳过 `](`
  }
  assert.fail(`块里找不到指向 ${command} 的链接：${JSON.stringify(blocks)}`);
}

/** 按 VS Code 的语义把 `command:id?<JSON数组>` 还原成命令实参（数组元素逐个传）。 */
function argsOf(target: string): unknown[] {
  const queryAt = target.indexOf('?');
  if (queryAt === -1) return [];
  const parsed: unknown = JSON.parse(decodeURIComponent(target.slice(queryAt + 1)));
  assert.ok(Array.isArray(parsed), '命令参数必须是 JSON 数组');
  return parsed;
}

/** 构造一个能被 `cursorAnchorDetailed` 读通的假编辑器（光标落在 `src/foo.cpp:5`）。 */
function fakeEditorAt(word: string, line1Based: number): unknown {
  const wordRange = {
    start: { line: line1Based - 1, character: 0 },
    end: { line: line1Based - 1, character: word.length },
  };
  return {
    document: {
      uri: { fsPath: '/src/foo.cpp', toString: () => 'file:///src/foo.cpp' },
      languageId: 'cpp',
      version: 1,
      getWordRangeAtPosition: () => wordRange,
      getText: () => word,
    },
    selection: { active: { line: line1Based - 1, character: 2 } },
  };
}

/** 记录式假依赖：只实现 M5 命令真正会碰到的成员。 */
interface Harness {
  statuses: { status: string; detail: string | undefined }[];
  analyses: string[];
  // 记录面板真正收到的**完整** `PanelSymbol`：`subtitle` / `kind` 是「链接参数透传到
  // 面板副标题」这条链路的唯一观测点，只记四个字段会看不到它们。
  opened: { name: string; relPath: string; line: number; symbolId: string; subtitle?: string; kind?: string }[];
  stub: VscodeStub;
  /** 取某条命令已注册的处理器并调用它。 */
  invoke(command: string, args: unknown[]): Promise<void>;
  /** 每个用例前复位：清记录、把光标置成「没有编辑器」。 */
  reset(): void;
}

async function makeHarness(): Promise<Harness> {
  const commands = await commandsPromise;
  const handlers = new Map<string, (...args: unknown[]) => unknown>();

  const statuses: Harness['statuses'] = [];
  const analyses: string[] = [];
  const opened: Harness['opened'] = [];

  // 用模块桩里的真实 `registerCommands` 走一遍注册流程，处理器从桩的 __handlers 取。
  // 桩的 `commands.registerCommand` 收的就是这些处理器；这里同时保留一份便于断言。
  const deps = {
    getConfig: () => ({}) as never,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    statusBar: {
      set: (status: string, detail?: string) => {
        statuses.push({ status, detail });
      },
      dispose() {},
    },
    secrets: {} as never,
    output: {} as never,
    analyzeCode: async (kind: string) => { analyses.push(kind); },
    openPanel: async (symbol: Harness['opened'][number]) => {
      opened.push({
        name: symbol.name,
        relPath: symbol.relPath,
        line: symbol.line,
        symbolId: symbol.symbolId,
        subtitle: symbol.subtitle,
        kind: symbol.kind,
      });
    },
  };

  commands.registerCommands(deps as never);

  // 桩模块是同一实例：命令体读的是**它**导出的 `window`，不是本地的 `stub` 对象。
  // 用例要改光标，必须改真正那一份，否则「读光标」分支永远看到 undefined。
  const stubModule = (await import('vscode')) as unknown as VscodeStub;
  const liveHandlers = stubModule.__handlers;
  assert.ok(liveHandlers instanceof Map, '桩模块必须暴露 __handlers');
  // registerCommands 已把处理器写进桩里的 Map；把它挪进本地 Map，避免两份状态。
  for (const [id, handler] of liveHandlers as Map<string, (...args: unknown[]) => unknown>) {
    handlers.set(id, handler);
  }

  return {
    statuses,
    analyses,
    opened,
    stub: { __handlers: handlers, window: stubModule.window },
    async invoke(command, args) {
      const handler = handlers.get(command);
      assert.ok(handler !== undefined, `${command} 没有注册`);
      await handler(...args);
    },
    reset() {
      statuses.length = 0;
      analyses.length = 0;
      opened.length = 0;
      // 改的是桩模块真正导出的 `window`——命令体读的就是它（见上方注释）。
      stubModule.window.activeTextEditor = undefined;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 2. core：链接带身份、URI 编码可逆                                    */
/* ------------------------------------------------------------------ */

test('contentLinks：每条命令链接都带生成卡片时的符号身份', async () => {
  const { contentLinks } = await corePromise;
  const links = contentLinks(CARD_REF);
  assert.deepEqual(
    links.map((link) => link.command),
    ['hoverAi.openPanel', 'hoverAi.openEditorPanel', 'hoverAi.explainDeeper', 'hoverAi.showRelations', 'hoverAi.askAbout'],
  );
  for (const link of links) {
    assert.deepEqual(link.args, [CARD_IDENTITY], `${link.command} 的参数必须是卡片符号身份`);
  }
});

test('contentLinks：符号名为空时退化为空 args（命令回到读光标的老路）', async () => {
  const { contentLinks } = await corePromise;
  const links = contentLinks({ ...CARD_REF, word: null });
  for (const link of links) {
    assert.deepEqual(link.args, [], `${link.command} 在无名符号上不应塞假身份`);
  }
});

test('contentViewModel → renderHoverModel：openPanel 的 URI 精确编码了符号身份', async () => {
  const { contentViewModel } = await corePromise;
  const { renderHoverModel } = await renderPromise;
  const vm = contentViewModel(CARD_REF, { l0: '一句话解释', l1: null }, '函数');
  const blocks = renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 });

  // 逐字对照编码结果，不只看「包含 openPanel」：这样编码方式一改就红。
  const expected =
    'command:hoverAi.openPanel?' +
    encodeURIComponent(JSON.stringify([CARD_IDENTITY]))
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29');
  assert.equal(targetOf(blocks, 'hoverAi.openPanel'), expected);
});

test('解析回来能还原同一个符号（relPath + line + name）', async () => {
  const { contentViewModel, parseHoverLinkSymbol } = await corePromise;
  const { renderHoverModel } = await renderPromise;
  const vm = contentViewModel(CARD_REF, { l0: '一句话解释', l1: null }, '函数');
  const blocks = renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 });

  for (const command of ['hoverAi.openPanel', 'hoverAi.openEditorPanel', 'hoverAi.explainDeeper', 'hoverAi.showRelations', 'hoverAi.askAbout']) {
    const parsed = parseHoverLinkSymbol(argsOf(targetOf(blocks, command)));
    assert.deepEqual(parsed, CARD_IDENTITY, `${command} 的参数解析后应还原卡片符号`);
  }
});

test('parseHoverLinkSymbol：空参数 / 非对象 / 缺字段 / 非法行号一律返回 null', async () => {
  const { parseHoverLinkSymbol } = await corePromise;
  assert.equal(parseHoverLinkSymbol([]), null, '命令面板触发：空 args');
  assert.equal(parseHoverLinkSymbol([null]), null);
  assert.equal(parseHoverLinkSymbol(['x']), null);
  assert.equal(parseHoverLinkSymbol([{ relPath: 'a.cpp', line: 1 }]), null, '缺 name');
  assert.equal(parseHoverLinkSymbol([{ relPath: '', line: 1, name: 'f' }]), null, '空路径');
  assert.equal(parseHoverLinkSymbol([{ relPath: 'a.cpp', line: 0, name: 'f' }]), null, '行号必须 ≥1');
  assert.equal(parseHoverLinkSymbol([{ relPath: 'a.cpp', line: 1.5, name: 'f' }]), null, '行号必须整数');
});

/* ------------------------------------------------------------------ */
/* 2b. kind / signature 透传（§67.3 的遗留缺口）                        */
/* ------------------------------------------------------------------ */

const CARD_IDENTITY_WITH_FACTS = {
  relPath: 'render_service/core/rs_main_thread.cpp',
  line: 268,
  name: 'ConsumeFrozenSurfaceBuffers',
  kind: 'method',
  signature: 'void RSMainThread::ConsumeFrozenSurfaceBuffers(int timeout)',
};

test('kind 透传：卡片链接带 kind/signature，解析后逐字段还原', async () => {
  const { contentLinks, parseHoverLinkSymbol } = await corePromise;
  const links = contentLinks(CARD_REF, {
    kind: 'method',
    signature: 'void RSMainThread::ConsumeFrozenSurfaceBuffers(int timeout)',
  });
  for (const link of links) {
    assert.deepEqual(link.args, [CARD_IDENTITY_WITH_FACTS], `${link.command} 应带上 kind 与 signature`);
  }
  assert.deepEqual(parseHoverLinkSymbol([CARD_IDENTITY_WITH_FACTS]), CARD_IDENTITY_WITH_FACTS);
});

test('kind 透传：向后兼容——老格式（无 kind/signature）照常解析，不抛错', async () => {
  const { parseHoverLinkSymbol } = await corePromise;
  assert.deepEqual(parseHoverLinkSymbol([CARD_IDENTITY]), CARD_IDENTITY, '老链接不该多出字段');
  // 字段值不合法时只丢该字段，不连累身份。
  const badKind = parseHoverLinkSymbol([{ ...CARD_IDENTITY, kind: 'not-a-kind', signature: 42 }]);
  assert.deepEqual(badKind, CARD_IDENTITY, '非法 kind/signature 被丢弃，身份照常还原');
  // 空 signature 不算「带了」。
  assert.deepEqual(parseHoverLinkSymbol([{ ...CARD_IDENTITY, signature: '   ' }]), CARD_IDENTITY);
});

test('kind 透传：contentViewModel 把镜像里的 kind/signature 编进链接 URI', async () => {
  const { contentViewModel } = await corePromise;
  const { renderHoverModel } = await renderPromise;
  const vm = contentViewModel(
    CARD_REF,
    {
      l0: '一句话解释',
      l1: null,
      kind: 'method',
      signature: 'void RSMainThread::ConsumeFrozenSurfaceBuffers(int timeout)',
    },
    '方法',
  );
  const blocks = renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 });
  const expected =
    'command:hoverAi.openPanel?' +
    encodeURIComponent(JSON.stringify([CARD_IDENTITY_WITH_FACTS]))
      .replace(/\(/g, '%28')
      .replace(/\)/g, '%29');
  assert.equal(targetOf(blocks, 'hoverAi.openPanel'), expected);
});

test('kind 透传：symbolId 公式不含 kind/signature（卡片点开与光标打开一致）', async () => {
  const { contentViewModel, parseHoverLinkSymbol } = await corePromise;
  const { renderHoverModel } = await renderPromise;
  const { panelSymbolOfRef } = await import('../../src/core/panel-model.ts');
  const vm = contentViewModel(CARD_REF, { l0: 'x', l1: null, kind: 'method', signature: 'void F()' }, '方法');
  const blocks = renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 });
  const parsed = parseHoverLinkSymbol(argsOf(targetOf(blocks, 'hoverAi.openPanel')));
  assert.ok(parsed !== null);
  const fromLink = panelSymbolOfRef({
    relPath: parsed.relPath,
    line: parsed.line,
    word: parsed.name,
    kind: parsed.kind,
    signature: parsed.signature,
  });
  const fromCursor = panelSymbolOfRef({ relPath: CARD_REF.relPath, line: CARD_REF.line, word: CARD_REF.word });
  assert.equal(fromLink.symbolId, fromCursor.symbolId, '身份只由路径与名字构成');
});

/* ------------------------------------------------------------------ */
/* 2c. 签名与真定义透传到渲染模型（「一张卡」的数据接线）                  */
/* ------------------------------------------------------------------ */

test('一张卡：contentViewModel 把镜像里的 signature / definition 映射进渲染模型', async () => {
  const { contentViewModel } = await corePromise;
  const { renderHoverModel } = await renderPromise;
  const definition = { path: 'src/rs_main_thread.cpp', line: 268, uri: 'file:///w/src/rs_main_thread.cpp' };

  const vm = contentViewModel(
    CARD_REF,
    { l0: '一句话解释', l1: null, signature: 'void Reset()', definition },
    '方法',
  );
  assert.equal(vm.signature, 'void Reset()');
  assert.deepEqual(vm.definition, definition);

  // clangd 的两项事实与 AI 的一句话同框，且定义是可点击的 file: 链接。
  const blocks = renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 });
  const signatureIndex = blocks.indexOf('`void Reset()`');
  const definitionIndex = blocks.findIndex((b) => b.includes('[定义：src/rs_main_thread.cpp:268]'));
  assert.ok(signatureIndex > 0, '签名行必须在');
  assert.ok(definitionIndex > signatureIndex, '真定义紧随签名');
  assert.ok(
    blocks[definitionIndex]?.includes('file:///w/src/rs_main_thread.cpp#L268'),
    '定义链接触发到宿主校验过的位置（带行锚点）',
  );
});

test('一张卡：镜像里没有 signature / definition 时不凭空多出键', async () => {
  const { contentViewModel } = await corePromise;
  const vm = contentViewModel(CARD_REF, { l0: '一句话解释', l1: null }, '方法');
  assert.equal('signature' in vm, false, '缺省即无键，深比较不会凭空多字段');
  assert.equal('definition' in vm, false);
});

test('命令层：忽略旧链接的 kind/signature，只分析当前选区一次', async () => {
  const harness = await makeHarness();
  harness.reset();
  await harness.invoke('hoverAi.openPanel', [CARD_IDENTITY_WITH_FACTS]);
  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.opened, [], '旧符号元数据不能打开独立讲解');
});

test('命令层：无 kind 的老链接同样转入当前选区', async () => {
  const harness = await makeHarness();
  harness.reset();
  await harness.invoke('hoverAi.openPanel', [CARD_IDENTITY]);
  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.opened, []);
});

test('空 args：配置连接链接的 URI 不带 `?`', async () => {
  const { offlineViewModel } = await corePromise;
  const { renderHoverModel } = await renderPromise;
  // 配置入口没有符号参数，本地调用关系入口仍应携带符号身份。
  const vm = offlineViewModel(CARD_REF, 'no-token', null);
  assert.deepEqual(vm.links.map((link) => link.command), ['hoverAi.configureConnection', 'hoverAi.showRelations']);
  const blocks = renderHoverModel(vm, { maxLines: 0, maxWidthPx: 500 });
  const block = blocks.find((b) => b.includes('](command:hoverAi.configureConnection'));
  assert.ok(block !== undefined, '离线块里应有设置令牌链接');
  assert.ok(block.includes('[配置 AI 连接](command:hoverAi.configureConnection)'));
  assert.ok(!block.includes('command:hoverAi.configureConnection?'), '配置命令不得携带参数');
});

/* ------------------------------------------------------------------ */
/* 3. 命令层：参数和光标符号均不能绕过当前选区                          */
/* ------------------------------------------------------------------ */

test('旧链接点击：没有光标符号时也只委托选区分析', async () => {
  const harness = await makeHarness();
  harness.reset(); // activeTextEditor = undefined，模拟「光标不在符号上」

  // 卡片链接在 VS Code 里传回来的实参：JSON 数组的元素逐个传入。
  await harness.invoke('hoverAi.openPanel', [CARD_IDENTITY]);

  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.opened, []);
  assert.deepEqual(harness.statuses, [], '选择有效性的反馈由统一选区入口负责');
});

test('旧链接点击：光标移到其它符号也不能消费旧符号参数', async () => {
  const harness = await makeHarness();
  harness.reset();
  harness.stub.window.activeTextEditor = fakeEditorAt('cursorOnlySymbol', 5);

  await harness.invoke('hoverAi.openPanel', [CARD_IDENTITY]);

  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.opened, [], '既不能打开卡片符号，也不能恢复光标符号面板');
});

test('无参数（命令面板）：只触发一次当前选区分析', async () => {
  const harness = await makeHarness();
  harness.reset();
  harness.stub.window.activeTextEditor = fakeEditorAt('cursorOnlySymbol', 5);

  await harness.invoke('hoverAi.openPanel', []);

  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.opened, []);
});

test('无参数且没有编辑器：委托统一选区入口处理提示', async () => {
  const harness = await makeHarness();
  harness.reset(); // activeTextEditor = undefined

  await harness.invoke('hoverAi.openPanel', []);

  assert.deepEqual(harness.opened, []);
  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.statuses, []);
});

for (const command of ['openPanel', 'openEditorPanel', 'explainDeeper', 'showRelations', 'askAbout']) {
  test(`兼容命令 ${command}：旧metadata不可读时仍只调用一次选区分析`, async () => {
    const harness = await makeHarness();
    harness.reset();
    const oldMetadata = {
      get relPath(): never { return assert.fail('兼容入口不能读取旧符号路径'); },
      get line(): never { return assert.fail('兼容入口不能读取旧符号行号'); },
      get name(): never { return assert.fail('兼容入口不能读取旧符号名'); },
    };
    await harness.invoke(`hoverAi.${command}`, [oldMetadata]);
    assert.deepEqual(harness.analyses, ['selection']);
    assert.deepEqual(harness.opened, []);
    assert.deepEqual(harness.statuses, []);
  });
}
