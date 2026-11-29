/**
 * `hoverAi.diagnose` 命令的接线守卫。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的缺陷
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **命令退回桩**：`hoverAi.diagnose` 是第 18 条命令，也是最后一条 `notYetAvailable`。
 *    它在 `M5_HANDLERS` 里有条目、在 `COMMAND_SPECS` 里漏写 `factory` 时，`registerCommands`
 *    会静默注册成「将在 M5 提供」——用户点下去只看到这句废话，编译期不会报错（在
 *    `CommandSpec` 里 M5 的 `factory` 从可选改必填之前是这样）。这条测试直接调处理器，
 *    断言 `deps.diagnose` 被调用。
 * 2. **钩子没注入时静默**：`deps.diagnose === undefined` 必须写状态栏一句人话，
 *    不能什么都不做（用户会以为命令坏了）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么能纯 Node 测
 * ─────────────────────────────────────────────────────────────────────────
 * 与 `hover-links-carry-symbol.test.ts` 同一手法：`module.register` 把 `'vscode'`
 * 解析成最小桩，然后真调 `registerCommands`，从桩的 `__handlers` 取处理器。
 * 被测的只是「命令层有没有把球传出去」——`buildDiagnoseReport` 的措辞另有
 * `diagnose.test.ts` 的 20 条测试覆盖，不在本文件重复。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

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
export const workspace = {
  getWorkspaceFolder: () => ({ uri: { fsPath: '/' } }),
};
export const Uri = { file: (p) => ({ fsPath: p, toString: () => 'file://' + p }) };
export default { __handlers, commands, window, workspace, Uri };
`);

register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: ${JSON.stringify(VSCODE_STUB_URL)}, shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`),
);

const commandsPromise = import('../../src/vscode/commands.ts');

/** 记录式假依赖：只实现 `diagnose` 命令会用到的成员。 */
function makeDeps(opts: { withHook: boolean }): {
  deps: Record<string, unknown>;
  statuses: { status: string; detail: string | undefined }[];
  calls: { diagnose: number };
} {
  const statuses: { status: string; detail: string | undefined }[] = [];
  const calls = { diagnose: 0 };
  const deps: Record<string, unknown> = {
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
  };
  if (opts.withHook) {
    deps['diagnose'] = async () => {
      calls.diagnose += 1;
    };
  }
  return { deps, statuses, calls };
}

/** 走真实注册流程，返回某条命令的处理器。 */
async function handlerOf(
  deps: Record<string, unknown>,
  id: string,
): Promise<(...args: unknown[]) => unknown> {
  const { registerCommands } = await commandsPromise;
  registerCommands(deps as never);
  const stub = (await import('vscode')) as unknown as {
    __handlers: Map<string, (...args: unknown[]) => unknown>;
  };
  const handler = stub.__handlers.get(id);
  assert.ok(handler !== undefined, `${id} 没有注册`);
  return handler;
}

test('hoverAi.diagnose：注册的是真实现，不是「将在 M5 提供」的桩', async () => {
  const { deps, calls } = makeDeps({ withHook: true });
  const handler = await handlerOf(deps, 'hoverAi.diagnose');
  await handler();
  assert.equal(calls.diagnose, 1, '命令必须真的调用注入的 diagnose 钩子');
});

test('hoverAi.diagnose：钩子未注入时写状态栏人话，不静默、不抛错', async () => {
  const { deps, statuses } = makeDeps({ withHook: false });
  const handler = await handlerOf(deps, 'hoverAi.diagnose');
  await handler();
  assert.equal(statuses.length, 1, '必须给一条反馈');
  assert.match(String(statuses[0]?.detail), /诊断/, '反馈里要说清楚是诊断没接上');
});

test('命令总表：注册普通选区和历史提交讲解', async () => {
  const { deps } = makeDeps({ withHook: false });
  await handlerOf(deps, 'hoverAi.explainSelection');
  await handlerOf(deps, 'hoverAi.explainSelectionHistory');
  const stub = (await import('vscode')) as unknown as { __handlers: Map<string, unknown> };
  assert.equal(stub.__handlers.has('hoverAi.explainDiff'), false);
  assert.equal(stub.__handlers.has('hoverAi.enableCodexDiffNotes'), false);
});
