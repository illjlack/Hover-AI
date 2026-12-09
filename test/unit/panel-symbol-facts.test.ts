/**
 * 兼容面板符号的「代码已变更」纯模型，以及旧命令转入当前选区的行为。
 *
 * 要防的缺陷（都已核实存在过）：
 * 1. `panelSymbolOfRef` 里 `bodyHash` 硬编码成 `null`，于是 `toRenderTree` 的
 *    `currentBodyHash` 永远为 null，`needsStaleBadge` 只有在旧 turn 也为 null 时才
 *    不标——「代码已变更」在真实使用里要么永不出现，要么把老会话全标红。
 *    这里把「传了 bodyHash 就写入、不传保持 null」与「symbolId 不随 bodyHash 变」
 *    两条钉死（03 §4.4：bodyHash 不进主键）。
 * 2. ArkTS 的 L3 置灰（01 §6.5）没有任何代码把它映射成 `{kind:'unsupported'}`。
 *    这里只验证**纯映射函数**：ArkTS/TS 的 L3 → unsupported，C/C++ 的 L3 → 不置灰。
 *
 * 本文件**不修改** `test/unit/panel-model.test.ts` 的既有断言：那份文件正被并行改动，
 * 新增用例集中放在这里，避免与别人的 kind/副标题用例互相踩。
 *
 * 命令层用最小 vscode 桩真实执行 registerCommands。单面板版本不再从旧符号参数或
 * 光标构造符号讲解；这些入口只能委托当前选区分析，不能带回旧符号状态。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

/* ------------------------------------------------------------------ */
/* 0. vscode 最小桩（只服务命令层用例）                                 */
/* ------------------------------------------------------------------ */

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
// relativePathOf 用 path.relative(folder.fsPath, uri.fsPath)；根固定成 '/'。
export const workspace = {
  getWorkspaceFolder: () => ({ uri: { fsPath: '/' } }),
  textDocuments: [],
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

// tsconfig 按 CJS 检查，顶层 await 会报 TS1309；register() 已先同步执行，这里只返回 Promise。
const commandsPromise = import('../../src/vscode/commands.ts');

interface VscodeStub {
  __handlers: Map<string, (...args: unknown[]) => unknown>;
  window: { activeTextEditor: unknown };
  workspace: { textDocuments: unknown[] };
}

/* ------------------------------------------------------------------ */
/* 1. 纯模型：panelSymbolOfRef 的 bodyHash 与 symbolId                   */
/* ------------------------------------------------------------------ */

/** 延迟导入 core（core 不依赖 vscode，但仍保持与命令层测试同一加载顺序）。 */
const modelPromise = import('../../src/core/panel-model.ts');

test('panelSymbolOfRef：传入非空 bodyHash 原样写入', async () => {
  const { panelSymbolOfRef } = await modelPromise;
  const symbol = panelSymbolOfRef({ relPath: 'a.cpp', line: 7, word: 'Foo', bodyHash: 'abc' });
  assert.equal(symbol.bodyHash, 'abc');
});

test('panelSymbolOfRef：不传 / null / 空串 → bodyHash 为 null（不编造）', async () => {
  const { panelSymbolOfRef } = await modelPromise;
  assert.equal(panelSymbolOfRef({ relPath: 'a.cpp', line: 7, word: 'Foo' }).bodyHash, null);
  assert.equal(panelSymbolOfRef({ relPath: 'a.cpp', line: 7, word: 'Foo', bodyHash: null }).bodyHash, null);
  assert.equal(panelSymbolOfRef({ relPath: 'a.cpp', line: 7, word: 'Foo', bodyHash: '   ' }).bodyHash, null);
});

test('panelSymbolOfRef：bodyHash 变化时 symbolId 保持相同（主键稳定，03 §4.4）', async () => {
  const { panelSymbolOfRef } = await modelPromise;
  const withA = panelSymbolOfRef({ relPath: 'a.cpp', line: 7, word: 'Foo', bodyHash: 'hash-a' });
  const withB = panelSymbolOfRef({ relPath: 'a.cpp', line: 7, word: 'Foo', bodyHash: 'hash-b' });
  const bare = panelSymbolOfRef({ relPath: 'a.cpp', line: 7, word: 'Foo' });
  assert.equal(withA.bodyHash, 'hash-a');
  assert.equal(withB.bodyHash, 'hash-b');
  assert.equal(withA.symbolId, withB.symbolId, 'bodyHash 不得进入 symbolId');
  assert.equal(withA.symbolId, bare.symbolId, '带不带 bodyHash 都必须是同一个身份');
  assert.equal(withA.symbolId, 'a.cpp||Foo');
});

/* ------------------------------------------------------------------ */
/* 2. 「代码已变更」判定：当前 bodyHash 非 null 时真的生效               */
/* ------------------------------------------------------------------ */

test('needsStaleBadge：同一会话 bodyHash 变了 → true；恰好相同 → false', async () => {
  const { needsStaleBadge } = await modelPromise;
  const turn = { question: 'q', answer: 'a', at: 1, bodyHash: 'hash-a' };
  assert.equal(needsStaleBadge(turn, 'hash-b'), true, '改了代码应标「代码已变更」');
  assert.equal(needsStaleBadge(turn, 'hash-a'), false, '没改不标');
});

test('toRenderTree：当前 bodyHash 非 null 时，旧 turn 会被标 stale', async () => {
  const { initialState, switchSymbol, toRenderTree } = await modelPromise;
  const symbol = {
    symbolId: 'a.cpp||Foo',
    name: 'Foo',
    subtitle: '函数 · a.cpp:7',
    relPath: 'a.cpp',
    line: 7,
    bodyHash: 'hash-new',
  };
  const turn = { question: 'q', answer: 'a', at: 1, bodyHash: 'hash-old' };
  const state = { ...switchSymbol(initialState(), symbol), turns: [turn] };
  assert.deepEqual(
    toRenderTree(state).chat.turns.map((t) => t.stale),
    [true],
  );
});

test('旧会话（symbol 与 turn 的 bodyHash 都为 null）不得被标「已变更」', async () => {
  const { initialState, switchSymbol, toRenderTree } = await modelPromise;
  // 旧会话：既没有当前哈希，历史轮次也没有——两边都对不上「变更」的证据，
  // 必须保持不标，否则老用户一打开面板全是红字。
  const symbol = {
    symbolId: 'a.cpp||Foo',
    name: 'Foo',
    subtitle: '函数 · a.cpp:7',
    relPath: 'a.cpp',
    line: 7,
    bodyHash: null,
  };
  const turn = { question: 'q', answer: 'a', at: 1, bodyHash: null };
  const state = { ...switchSymbol(initialState(), symbol), turns: [turn] };
  assert.deepEqual(
    toRenderTree(state).chat.turns.map((t) => t.stale),
    [false],
    '两边都没有 bodyHash 时不能误标「代码已变更」',
  );
});

/* ------------------------------------------------------------------ */
/* 3. unsupported 映射：L3 + ArkTS 类语言                                */
/* ------------------------------------------------------------------ */

test('layerStateForUnsupported：ArkTS / ets 的 L3 → unsupported', async () => {
  const { layerStateForUnsupported } = await modelPromise;
  for (const languageId of ['arkts', 'ets', 'typescript', 'ts']) {
    const state = layerStateForUnsupported('L3', languageId);
    assert.ok(state !== null, `${languageId} 的 L3 应置灰`);
    assert.equal(state?.kind, 'unsupported');
    assert.equal(state?.message, '当前语言暂不支持调用关系');
  }
});

test('layerStateForUnsupported：C / C++ 的 L3 不是 unsupported（绝不误伤 L3）', async () => {
  const { layerStateForUnsupported } = await modelPromise;
  for (const languageId of ['cpp', 'c']) {
    assert.equal(layerStateForUnsupported('L3', languageId), null, `${languageId} 的 L3 必须正常请求`);
  }
});

test('layerStateForUnsupported：非 L3 层永不置灰（ArkTS 的 L0/L1/L2 仍可用）', async () => {
  const { layerStateForUnsupported } = await modelPromise;
  for (const layer of ['L0', 'L1', 'L2'] as const) {
    assert.equal(layerStateForUnsupported(layer, 'arkts'), null);
  }
});

test('layerStateForUnsupported：拿不到 languageId（null / 空串）→ null，保持现状不猜', async () => {
  const { layerStateForUnsupported } = await modelPromise;
  assert.equal(layerStateForUnsupported('L3', null), null);
  assert.equal(layerStateForUnsupported('L3', undefined), null);
  assert.equal(layerStateForUnsupported('L3', ''), null);
});

/* ------------------------------------------------------------------ */
/* 4. 命令层：旧符号事实不得绕过统一选区入口                            */
/* ------------------------------------------------------------------ */

interface FakeDocOptions {
  lines: string[];
  languageId: string;
  word: string;
  line0: number;
  fsPath?: string;
}

/**
 * 构造一个能被 `buildAnchor` + `bodyHashAtLine` 读通的假文档。
 * `lineAt` / `lineCount` 是 bodyHash 近似口径要用到的成员，hover 路径不需要。
 */
function fakeDocument(opts: FakeDocOptions): Record<string, unknown> {
  const { lines, languageId, word, line0 } = opts;
  const fsPath = opts.fsPath ?? '/src/foo.cpp';
  return {
    uri: { fsPath, toString: () => 'file://' + fsPath },
    languageId,
    version: 1,
    lineCount: lines.length,
    lineAt: (n: number) => ({ text: lines[n] ?? '' }),
    getWordRangeAtPosition: () => ({
      start: { line: line0, character: 0 },
      end: { line: line0, character: word.length },
    }),
    getText: (range?: unknown) => range === undefined ? lines.join('\n') : word,
  };
}

interface Harness {
  stub: VscodeStub;
  analyses: string[];
  opened: { symbolId: string; bodyHash: string | null; languageId?: string; relPath: string }[];
  relations: { symbolId: string; bodyHash: string | null }[];
  statuses: { status: string; detail: string | undefined }[];
  invoke(command: string, args: unknown[]): Promise<void>;
  setEditor(editor: unknown): void;
}

async function makeHarness(): Promise<Harness> {
  const { registerCommands } = await commandsPromise;
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const opened: Harness['opened'] = [];
  const relations: Harness['relations'] = [];
  const analyses: string[] = [];
  const statuses: Harness['statuses'] = [];

  const stubModule = (await import('vscode')) as unknown as VscodeStub;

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
    openPanel: (symbol: { symbolId: string; bodyHash: string | null; languageId?: string; relPath: string }) => {
      opened.push({
        symbolId: symbol.symbolId,
        bodyHash: symbol.bodyHash,
        languageId: symbol.languageId,
        relPath: symbol.relPath,
      });
    },
    showRelations: (symbol: { symbolId: string; bodyHash: string | null }) => {
      relations.push({ symbolId: symbol.symbolId, bodyHash: symbol.bodyHash });
    },
  };

  registerCommands(deps as never);
  const liveHandlers = stubModule.__handlers;
  for (const [id, handler] of liveHandlers) handlers.set(id, handler);

  return {
    stub: stubModule,
    analyses,
    opened,
    relations,
    statuses,
    async invoke(command, args) {
      const handler = handlers.get(command);
      assert.ok(handler !== undefined, `${command} 没有注册`);
      await handler(...args);
    },
    setEditor(editor: unknown) {
      stubModule.window.activeTextEditor = editor;
    },
  };
}

const BODY_LINES = ['void Foo() {', '  int x = 1;', '}', '', 'int other;'];

test('命令层（光标路径）：openPanel 不读取旧符号事实，只委托选区一次', async () => {
  const harness = await makeHarness();
  const doc = fakeDocument({ lines: BODY_LINES, languageId: 'cpp', word: 'Foo', line0: 0 });
  doc.getWordRangeAtPosition = () => assert.fail('兼容命令不能再解析光标符号');
  harness.setEditor({ document: doc, selection: { active: { line: 0, character: 2 } } });

  await harness.invoke('hoverAi.openPanel', []);

  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.opened, []);
});

test('命令层：旧链接的符号与源码指纹不会参与选区目标选择', async () => {
  const harness = await makeHarness();
  const staleFacts = {
    get relPath(): never { return assert.fail('不能读取旧路径'); },
    get name(): never { return assert.fail('不能读取旧名称'); },
    get bodyHash(): never { return assert.fail('不能读取旧源码指纹'); },
  };
  await harness.invoke('hoverAi.openPanel', [staleFacts]);
  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.opened, []);
});

test('命令层（链接路径）：文件已打开也不会恢复旧符号讲解', async () => {
  const harness = await makeHarness();
  const doc = fakeDocument({ lines: BODY_LINES, languageId: 'cpp', word: 'Foo', line0: 0 });
  doc.lineAt = () => assert.fail('兼容命令不能读取旧链接文件来计算源码指纹');
  harness.stub.workspace.textDocuments.length = 0;
  harness.stub.workspace.textDocuments.push(doc);

  await harness.invoke('hoverAi.openPanel', [{ relPath: 'src/foo.cpp', line: 1, name: 'Foo' }]);

  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.opened, []);
});

test('命令层（链接路径）：文件未打开也只委托当前选区', async () => {
  const harness = await makeHarness();
  harness.stub.workspace.textDocuments.length = 0;
  await harness.invoke('hoverAi.openPanel', [{ relPath: 'src/foo.cpp', line: 1, name: 'Foo' }]);
  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.opened, []);
});

test('命令层：旧 showRelations 的语言判定由统一选区入口负责', async () => {
  const harness = await makeHarness();
  harness.setEditor({
    document: fakeDocument({
      lines: BODY_LINES,
      languageId: 'arkts',
      word: 'Foo',
      line0: 0,
      fsPath: '/src/foo.ets',
    }),
    selection: { active: { line: 0, character: 2 } },
  });

  await harness.invoke('hoverAi.showRelations', []);

  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.relations, [], '不能恢复旧的独立L3讲解');
  assert.deepEqual(harness.statuses, []);
});

test('命令层：C++ 的旧 showRelations 也只触发当前选区分析一次', async () => {
  const harness = await makeHarness();
  harness.setEditor({
    document: fakeDocument({ lines: BODY_LINES, languageId: 'cpp', word: 'Foo', line0: 0 }),
    selection: { active: { line: 0, character: 2 } },
  });

  await harness.invoke('hoverAi.showRelations', []);

  assert.deepEqual(harness.analyses, ['selection']);
  assert.deepEqual(harness.relations, []);
});
