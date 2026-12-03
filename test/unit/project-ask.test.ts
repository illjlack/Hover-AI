/**
 * 「问项目」的**端到端编排**测试（问题 1）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么必须有这一层测试
 * ─────────────────────────────────────────────────────────────────────────
 * `scope.ts` / `symbols.ts` / `prompt.ts` 的单测可以全绿，而真实用户依然看不到
 * `RSRenderNode`——只要 `askProject` 忘了把这一问的原话传给符号扫描器。这不是假设：
 * 接线处曾把 `query: ''` 写死，于是所有符号同分，排序退化成文件路径字典序，在真实
 * `graphic_2d` 上 `RSRenderNode` 被挤出前 12。**单测覆盖不到「谁把什么传给了谁」**，
 * 所以这里从 `askProject` 的入口驱动整条链路。
 *
 * 手法：`'vscode'` 解析成最小桩（与 `panel-calls.test.ts` 同法），地图服务用真实的
 * `ProjectMapService` + 真实临时目录建图，模型换成脚本化的假 `complete`，QuickPick
 * 换成脚本化的假选择。断言落在**发给模型的 prompt** 与**发给 QuickPick 的条目**上——
 * 这两样就是用户能感知的全部。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* ------------------------------------------------------------------ */
/* vscode 桩                                                           */
/* ------------------------------------------------------------------ */

/**
 * 桩里 `showQuickPick` 与 `showInputBox` 都由测试通过 `__ui` 注入行为：
 * `__quickPick` 收到 items 与 options，返回被选中的 item（或 undefined）。
 */
const VSCODE_STUB = `
export const __ui = {
  quickPick: async () => undefined,
  inputBox: async () => undefined,
  progress: async (_opts, task) => task({ report: () => {} }, { onCancellationRequested: () => ({ dispose() {} }) }),
  info: [],
};
export const window = {
  activeTextEditor: undefined,
  showQuickPick: (items, options) => __ui.quickPick(items, options),
  showInputBox: (options) => __ui.inputBox(options),
  showInformationMessage: async (message) => { __ui.info.push(message); },
  withProgress: (opts, task) => __ui.progress(opts, task),
};
export const ProgressLocation = { Notification: 15, Window: 10, SourceControl: 1 };
export const Uri = {
  file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => 'file://' + p }),
  joinPath: (base, ...parts) => {
    const fsPath = [base.fsPath, ...parts].join('/');
    return { fsPath, path: fsPath, scheme: 'file', toString: () => 'file://' + fsPath };
  },
};
export const RelativePattern = class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } };
export const workspace = {
  workspaceFolders: undefined,
  getWorkspaceFolder: (uri) => (uri.fsPath.startsWith('/ws/') ? { uri: { fsPath: '/ws' } } : undefined),
  findFiles: async () => [],
  fs: { readFile: async () => new Uint8Array(), stat: async () => ({}) },
};
export default { window, Uri, workspace, ProgressLocation };
`;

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

const projectMapPromise = import('../../src/vscode/project-map.ts');
const servicePromise = import('../../src/core/project/service.ts');
const scopePromise = import('../../src/core/project/scope.ts');
type ProjectScope = import('../../src/core/project/scope.ts').ProjectScope;

/* ------------------------------------------------------------------ */
/* 临时项目                                                            */
/* ------------------------------------------------------------------ */

const tempDirs: string[] = [];

test.after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFile(root: string, relPath: string, content: string): void {
  const abs = join(root, relPath);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, content);
}

/** 测试内建树时统一的写文件入口（参数顺序：根、相对路径、内容）。 */
function put(root: string, relPath: string, content: string): void {
  writeFile(root, relPath, content);
}

/**
 * 造一个与真实 `graphic_2d` 同构的小项目：
 * 一个组件目录（有 README，所以进地图）、它下面的两个渲染类、一个应用示例目录。
 */
function makeProject(): string {
  const root = mkdtempSync(join(tmpdir(), 'hover-ai-askproject-'));
  tempDirs.push(root);
  put(root, 'foundation/graphic/graphic_2d/README_zh.md', '# 图形 2D\n\n2D 渲染组件。\n');
  put(
    root,
    'foundation/graphic/graphic_2d/rosen/modules/render_service_base/include/pipeline/rs_render_node.h',
    'class RSB_EXPORT RSRenderNode : public RSNode { };\n',
  );
  put(
    root,
    'foundation/graphic/graphic_2d/rosen/modules/render_service_base/include/pipeline/rs_canvas_render_node.h',
    'class RSCanvasRenderNode : public RSRenderNode { };\n',
  );
  put(root, 'applications/app_samples/demo/README.md', '# Demo\n\n应用示例。\n');
  return root;
}

/** 用真实服务对临时目录建图。 */
async function makeService(root: string) {
  const { ProjectMapService } = await servicePromise;
  const service = new ProjectMapService({ root, file: join(root, '.hover-map.json') });
  await service.build();
  assert.equal(service.ready, true, '前置：地图必须建起来');
  return service;
}

/* ------------------------------------------------------------------ */
/* 依赖与驱动                                                          */
/* ------------------------------------------------------------------ */

interface Captured {
  prompts: string[];
  quickPicks: { items: unknown[]; options: Record<string, unknown> }[];
}

/**
 * 建一份 `askProject` 的依赖。
 *
 * `modelReply` 是模型（或 null 模拟「没有 AI」）；`pick` 指定用户在 QuickPick 里
 * 选哪一项（按 `label` 前缀匹配）。
 */
async function setup(options: {
  root: string;
  modelReply?: (user: string) => string | null;
  pick?: (items: { label: string; entry?: { path: string } }[]) => number;
}) {
  const { askProject } = await projectMapPromise;
  const captured: Captured = { prompts: [], quickPicks: [] };
  const service = await makeService(options.root);
  const store: { value: unknown } = { value: null };

  const vscodeStub = await import('vscode') as unknown as {
    __ui: {
      quickPick: (items: unknown[], opts: unknown) => Promise<unknown>;
      inputBox: () => Promise<unknown>;
    };
  };

  const deps = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    statusBar: { set: () => {} },
    service,
    createComplete: async () => {
      if (options.modelReply === undefined) return null;
      return async (request: { messages: { role: string; content: string }[] }) => {
        const user = request.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '';
        captured.prompts.push(user);
        const reply = options.modelReply?.(user);
        // `pickWithModel` 只接受 `{ text }`；返回 `null` 模拟「模型不可用」。
        return reply === null || reply === undefined ? null : { text: reply };
      };
    },
    scopeStore: {
      get: () => store.value as never,
      set: (scope: unknown) => { store.value = scope; },
    },
    symbolFiles: async (scopePath: string) => ({
      listFiles: async (scope: string) => {
        const prefix = scope === '' ? '' : `${scope}/`;
        const out: string[] = [];
        const walk = (rel: string): void => {
          const abs = join(options.root, rel);
          let names: string[] = [];
          try { names = readdirSync(abs); } catch { return; }
          for (const name of names) {
            const child = rel === '' ? name : `${rel}/${name}`;
            if (/\.[A-Za-z0-9]+$/u.test(name)) out.push(child);
            else walk(child);
          }
        };
        void prefix;
        walk(scopePath);
        return out;
      },
      readFile: async (relPath: string) => {
        try { return readFileSync(join(options.root, relPath), 'utf8'); } catch { return null; }
      },
    }),
    symbolScanBudgetMs: 5_000,
  };

  const run = async (query: string) => {
    vscodeStub.__ui.quickPick = async (items, opts) => {
      const list = items as { label: string }[];
      captured.quickPicks.push({ items, options: opts as Record<string, unknown> });
      if (options.pick === undefined) return undefined;
      const index = options.pick(list as never);
      return list[index];
    };
    return askProject(deps as never, { query });
  };

  return { run, captured, store, service };
}


/* ------------------------------------------------------------------ */
/* 问题 1：两次问答                                                 */
/* ------------------------------------------------------------------ */

test('问题1：第一问确认 graphic_2d 后，第二问「渲染节点这块呢」把 RSRenderNode 送进模型与 QuickPick', async () => {
  const root = makeProject();
  const prompts: string[] = [];
  const quickPicks: { items: { label: string; description?: string }[] }[] = [];
  const answers: (string | null)[] = [
    JSON.stringify({
      module: 'graphic_2d',
      scope: 'foundation/graphic/graphic_2d',
      responsibility: '2D 渲染',
      picks: [{ id: 'foundation/graphic/graphic_2d#graphic_2d', why: '从模块 README 开始' }],
      uncertain: [],
    }),
    // 第二问：模型只挑了目录——真正的验收是「即使模型没挑，QuickPick 里也有符号」。
    JSON.stringify({
      module: 'graphic_2d',
      scope: 'foundation/graphic/graphic_2d',
      responsibility: '渲染节点',
      picks: [{ id: 'foundation/graphic/graphic_2d#graphic_2d', why: '还在这个组件' }],
      uncertain: [],
    }),
  ];
  let turn = 0;

  const h = await setup({
    root: (() => { void prompts; void quickPicks; return root; })(),
    modelReply: (user) => {
      prompts.push(user);
      const reply = answers[Math.min(turn, answers.length - 1)] ?? null;
      return reply;
    },
    pick: () => 0,
  });

  void quickPicks;

  // 第一问：确认模块（也把范围写进 store）。
  const first = await h.run('图形子框架从哪开始读');
  assert.equal(first.chosen?.path, 'foundation/graphic/graphic_2d');
  assert.equal(prompts.length, 1);

  // 第二问：范围必须被继承。
  turn = 1;
  const second = await h.run('渲染节点这块呢');
  assert.equal(prompts.length, 2, '第二问必须也问模型');

  const secondPrompt = prompts[1] ?? '';
  assert.ok(secondPrompt.includes('【当前会话范围】foundation/graphic/graphic_2d'),
    `第二问的 prompt 必须带上第一问确认的范围，实际：\n${secondPrompt}`);
  assert.ok(secondPrompt.includes('rs_render_node.h#RSRenderNode'),
    `第二问的 prompt 必须列出符号候选，实际：\n${secondPrompt}`);
  assert.ok(secondPrompt.includes('rs_render_node.h#RSRenderNode | class |'),
    '符号候选必须带 kind，模型才知道这是类定义');

  // QuickPick：即使模型只挑了目录，用户也能直接点到类定义。
  const allItems = h.captured.quickPicks.at(-1)?.items as { label: string; entry?: { path: string } }[] | undefined;
  assert.ok(allItems !== undefined);
  const symbolItem = allItems.find((item) => item.entry?.path.endsWith('rs_render_node.h'));
  assert.ok(symbolItem !== undefined, 'QuickPick 里必须有 RSRenderNode 的类定义');
  assert.ok(String(symbolItem.label).includes('RSRenderNode'));

  void second;
});

test('问题1：用户说「整个项目」时不沿用上一问的范围（且不扫符号）', async () => {
  const root = makeProject();
  const prompts: string[] = [];
  const h = await setup({
    root,
    modelReply: () => JSON.stringify({ module: 'x', scope: '', responsibility: '', picks: [], uncertain: [] }),
    pick: () => 0,
  });
  // 第一问建立范围。
  await h.run('图形子框架');
  const before = h.captured.prompts.length;
  void prompts;

  // 第二问明确要求看整个项目。
  await h.run('整个项目里搜一下 render_node');
  const secondPrompt = h.captured.prompts.at(-1) ?? '';
  assert.equal(h.captured.prompts.length, before + 1);
  assert.ok(!secondPrompt.includes('【当前会话范围】'), '释放后不得再带范围段');
  assert.ok(!secondPrompt.includes('rs_render_node.h#RSRenderNode'),
    '没有范围时不该扫符号（全仓扫描代价不可接受）');
});

test('问题1：没有 AI 时仍能在 QuickPick 里给出范围内符号（降级不丢功能）', async () => {
  const root = makeProject();
  const h = await setup({ root, pick: () => 0 });
  // 没有模型 → 第一问只列本地检索；先把范围手工放进去（模拟之前确认过）。
  h.store.value = {
    path: 'foundation/graphic/graphic_2d',
    name: 'graphic_2d',
    summary: '2D 渲染组件',
    source: 'user-confirm',
    phrase: '图形子框架',
    confirmedAt: Date.now(),
  };
  const outcome = await h.run('渲染节点这块呢');
  const items = h.captured.quickPicks.at(-1)?.items as { label: string; entry?: { path: string } }[] | undefined;
  assert.ok(items !== undefined);
  assert.ok(items.some((item) => item.entry?.path.endsWith('rs_render_node.h')),
    `没有模型时符号也必须出现在候选里（实际：${items.map((i) => i.label).join(' | ')}）`);
  assert.equal(outcome.answer, null);
});

test('问题1：工作区根范围（path 为空）不触发符号扫描（全仓扫描代价不可接受）', async () => {
  const root = makeProject();
  const { ProjectMapService } = await servicePromise;
  const service = new ProjectMapService({ root, file: join(root, '.hover-map.json') });
  await service.build();
  const { askProject } = await projectMapPromise;

  // 直接断言「列文件没有被调用」：根范围若不拦住，这里会收到 `path === ''`。
  let listedScope: string | null = null;
  const store = {
    value: {
      path: '', name: '', summary: '', source: 'user-confirm' as const,
      phrase: '整个项目', confirmedAt: Date.now(),
    } as never,
  };
  const vscodeStub = await import('vscode') as unknown as { __ui: { quickPick: unknown } };
  vscodeStub.__ui.quickPick = async () => undefined;

  await askProject({
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    statusBar: { set: () => {} },
    service,
    createComplete: async () => null,
    scopeStore: { get: () => store.value, set: (scope: unknown) => { store.value = scope as never; } },
    symbolFiles: async (scopePath: string) => {
      listedScope = scopePath;
      return { listFiles: async () => [], readFile: async () => null };
    },
  } as never, { query: '处理请求的入口' });

  assert.equal(listedScope, null, '根范围（path 为空）不得触发全仓符号扫描');
});

/* ------------------------------------------------------------------ */
/* 复核补丁：释放句的剩余文本与符号选中后的范围                       */
/* ------------------------------------------------------------------ */

test('问题1（复核）：说「换个模块，看看音频」时，「换个模块」不参与检索', async () => {
  const root = makeProject();
  const h = await setup({ root, modelReply: () => null });
  // 先确认过 graphic_2d，再显式换范围。
  h.store.value = {
    path: 'foundation/graphic/graphic_2d',
    name: 'graphic_2d',
    summary: '2D 渲染组件',
    source: 'user-confirm',
    phrase: '图形子框架',
    confirmedAt: Date.now(),
  };
  await h.run('换个模块，看看音频');
  const prompt = h.captured.prompts.at(-1) ?? '';
  assert.ok(prompt.includes('用户问题：看看音频'), `模型只该看到剥离噪声后的句子，实际：\n${prompt}`);
  assert.ok(!prompt.includes('换个模块'), '「换个模块」是对话噪声，不该进 prompt');
  assert.ok(!prompt.includes('【当前会话范围】'), '显式换范围后不得再带旧范围段');
});

test('问题1（复核）：选中源码符号后，下一问仍沿用范围并能再扫出符号', async () => {
  const root = makeProject();
  const h = await setup({
    root,
    modelReply: () => JSON.stringify({ module: 'graphic_2d', scope: '', responsibility: '', picks: [], uncertain: [] }),
    pick: (items) => items.findIndex((item) => (item as { entry?: { kind?: string } }).entry?.kind === 'symbol'),
  });
  h.store.value = {
    path: 'foundation/graphic/graphic_2d',
    name: 'graphic_2d',
    summary: '2D 渲染组件',
    source: 'user-confirm',
    phrase: '图形子框架',
    confirmedAt: Date.now(),
  };
  const { scopeStillValid } = await scopePromise;
  const first = await h.run('渲染节点这块呢');
  assert.equal(first.chosen?.kind, 'symbol', '前置：这一问选中了源码符号');

  // 选中的符号父目录（include/pipeline）不在地图里；范围若被写成它，下一问就丢了。
  // 具体停在哪个已收录祖先取决于夹具目录（`rosen` 本身有 marker 也就够了），
  // 判据是「这个路径确实在地图里」而不是某个固定值。
  const established = h.store.value as ProjectScope | null;
  assert.ok(established !== null);
  assert.ok(established.path.startsWith('foundation/graphic/graphic_2d'),
    `范围不应跳出刚确认的模块，实际：${established.path}`);
  assert.ok(!established.path.endsWith('include/pipeline'), '不能把范围写成地图里不存在的目录');
  assert.equal(scopeStillValid(established, { entries: h.service.entries, now: established.confirmedAt + 1000 }), true,
    `范围必须在地图里仍然有效，实际：${established.path}`);

  const before = h.captured.prompts.length;
  await h.run('它的调用者呢');
  const prompt = h.captured.prompts.at(-1) ?? '';
  assert.equal(h.captured.prompts.length, before + 1);
  assert.ok(prompt.includes('【当前会话范围】foundation/graphic/graphic_2d'),
    `选中符号后的下一问必须仍带范围，实际：\n${prompt}`);
  const items = h.captured.quickPicks.at(-1)?.items as { entry?: { path: string } }[] | undefined;
  assert.ok(items?.some((item) => item.entry?.path.endsWith('rs_render_node.h')),
    '下一问仍应扫出范围内符号');
});
