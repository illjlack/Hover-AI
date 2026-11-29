/**
 * 用**真实的 `PanelController.renderHtml()`** 生成 webview HTML。
 *
 * 为什么不用手抄的模板：执行测试的全部意义就是「`panel.js` 跑在 `panel.ts` 真实生成的
 * HTML 上」。手抄一份 HTML 只能证明「脚本能跑在我以为的结构上」，一旦 `renderHtml`
 * 改了（少了 `#root`、改了 meta 名、CSP 缺 nonce），测试照样绿。
 *
 * 做法：注册一个 `'vscode'` 桩（与 `panel-controller.test.ts` 同一手法），动态 import
 * `panel.ts`，造一个最小 `WebviewView`，在 `resolveWebviewView` 里把 `webview.html`
 * 抓出来。**不在这里断言 HTML 内容**——那是 `panel-html-contract.test.ts` 的事；本函数
 * 只负责「拿到真实产物」。
 */

import { register } from 'node:module';

const STUB = `export const commands = { executeCommand: async () => undefined };
export const Uri = {
  file: (p) => ({ fsPath: p, path: p, scheme: 'file', toString: () => 'file://' + p }),
  joinPath: (base, ...parts) => {
    const fsPath = [base.fsPath, ...parts].join('/');
    return { fsPath, path: fsPath, scheme: 'file', toString: () => 'file://' + fsPath };
  },
};
export default { commands, Uri };`;

const STUB_URL = 'data:text/javascript,' + encodeURIComponent(STUB);
const HOOK =
  'data:text/javascript,' +
  encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return { url: ${JSON.stringify(STUB_URL)}, shortCircuit: true, format: 'module' };
  }
  return nextResolve(specifier, context);
}`);

register(HOOK);

type RenderHtml = (
  webview: unknown,
  mediaUri: unknown,
) => string;

interface PanelControllerLike {
  resolveWebviewView(view: unknown, context: unknown, token: unknown): void;
}

let cached: { renderHtml: RenderHtml; PanelController: new (deps: unknown) => PanelControllerLike } | null = null;

/**
 * 取一次 `PanelController`（动态 import 只发起一次，后续复用）。
 *
 * 不把 `renderHtml` 的产物缓存起来：不同测试可能有不同的上下文，每次重新 resolve
 * 一次视图最直观，代价只是一次 HTML 字符串生成。
 */
async function loadPanel(): Promise<{
  renderHtml: RenderHtml;
  PanelController: new (deps: unknown) => PanelControllerLike;
}> {
  if (cached !== null) return cached;
  const mod = await import('../../../src/vscode/panel.ts');
  cached = {
    renderHtml: (webview, mediaUri) =>
      (mod.PanelController.prototype as unknown as { renderHtml: RenderHtml }).renderHtml.call(
        // `renderHtml` 是实例方法，但它只读入参、不读 `this` 的其它字段；用一个空壳即可。
        {},
        webview,
        mediaUri,
      ),
    PanelController: mod.PanelController as unknown as new (deps: unknown) => PanelControllerLike,
  };
  return cached;
}

/** 一个够 `renderHtml` 用的假 `Webview`（CSP、cspSource、asWebviewUri 三样）。 */
export function fakeWebview(): {
  cspSource: string;
  asWebviewUri(uri: unknown): { toString(): string };
} {
  return {
    cspSource: 'vscode-resource://test',
    asWebviewUri: (uri: unknown) => ({
      toString: () => `vscode-resource://test/${String((uri as { fsPath?: string }).fsPath ?? '')}`,
    }),
  };
}

/** 直接调 `renderHtml` 生成面板 HTML（与 `resolveWebviewView` 走同一段）。 */
export async function renderPanelHtml(): Promise<string> {
  const { renderHtml } = await loadPanel();
  const mediaUri = { fsPath: '/ext/media', path: '/ext/media', scheme: 'file', toString: () => 'file:///ext/media' };
  return renderHtml(fakeWebview(), mediaUri);
}
