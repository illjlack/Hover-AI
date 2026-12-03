/**
 * 「假 VS Code 宿主」集成测试：把构建产物 `dist/extension.js` **真实执行一遍**。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 一、为什么需要这个文件
 * ─────────────────────────────────────────────────────────────────────────
 * 本仓库不随包安装 `vscode`（它由宿主注入），此前所有 `src/vscode/**` 与
 * `src/extension.ts` 的测试都只测「不含 vscode 运行时依赖」的纯函数。于是
 * `activate()` 到底会不会抛、18 条命令是否真被注册、`hoverAi.enabled=false` 是否
 * 真的**不注册** provider —— 全部是**未验证**状态。这个文件补上这一段：
 * 用假的 `vscode` 模块替换真实宿主，加载并执行产物，逐条对照 `package.json` 与设计
 * 文档 03 §6 的 C-7 / 裁定 A 验证。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 二、为什么要两套钩子（`module.register` + `module.registerHooks`）
 * ─────────────────────────────────────────────────────────────────────────
 * 任务要求用 `module.register` + `data:text/javascript` 伪造 `vscode`。实测
 * （Node v22.23.2）：
 *   - `module.register`（异步定制钩子）**只作用于 ESM**，对 CJS 的
 *     `require('vscode')` 不生效 —— 而 `dist/extension.js` 是 esbuild 打出的 CJS，
 *     全文 7 处 `require("vscode")`；
 *   - `module.registerHooks`（同步定制钩子，v22.15+）**对 CJS 与 ESM 都生效**，
 *     且 `load` 钩子可以直接返回 `{ format:'commonjs', source }`，无需落盘临时文件。
 * 所以两套都注册：`module.register` 保留任务指定的 data: URL 形态（覆盖 ESM 路径，
 * 也证明该手法本身可用），`module.registerHooks` 负责真正让 CJS 产物拿到假模块。
 * 假模块源码用 `data:text/javascript;base64,` 承载，内容只有一行
 * `module.exports = globalThis.__HOVER_AI_FAKE_VSCODE__;` —— 假对象本体仍写在
 * 本文件里，便于类型检查与阅读（若把整个假对象内联进 data URL，它会是不可读的
 * 编码串，也无法被 `tsc` 检查）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三、离线保证：绝不打真实网关
 * ─────────────────────────────────────────────────────────────────────────
 * 全局 `fetch` 被替换成一个「记录并抛错」的陷阱。若被测代码走到真实网络路径，
 * 测试会立刻失败并记录调用，而不是静默消耗配额。`hoverAi` 的离线路径依赖
 * 「无令牌 → `decide()` 返回 offline」，假 `secrets.get` 恒返回 `undefined`。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 四、这个文件**证明不了**什么（与报告里的「诚实缺口」一一对应）
 * ─────────────────────────────────────────────────────────────────────────
 * 假宿主不是真宿主：webview 没有真实 DOM，`asWebviewUri` 不做真实路径解析，
 * `node:sqlite` 在本进程可用不代表扩展宿主可用，真实宿主的扩展级 disposable
 * 自动回收、provider 的 `_time` 排序、hover 卡片渲染等都没有覆盖。详见报告。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { register, registerHooks, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/* ------------------------------------------------------------------ */
/* 0. 仓库定位（与 architecture.test.ts 同法，避开 import.meta 的 TS1470） */
/* ------------------------------------------------------------------ */

function findRepoRoot(startDir: string = process.cwd()): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'src', 'core'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`找不到含 src/core 的仓库根（从 ${startDir} 向上查找到文件系统根）`);
    }
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot();
const DIST_EXTENSION = join(REPO_ROOT, 'dist', 'extension.js');
const PACKAGE_JSON = join(REPO_ROOT, 'package.json');

/** `authMode=configFile` 端到端用例用的假令牌（绝不写真实 token）。 */
const FILE_TOKEN_E2E = 'file-token-not-real-e2e-0003';
/** 切换用例里 SecretStorage 通道的假令牌。 */
const SECRET_TOKEN_E2E = 'secret-token-not-real-e2e-0004';

/* ------------------------------------------------------------------ */
/* 1. 假 vscode 的形态                                                */
/* ------------------------------------------------------------------ */

/**
 * 假宿主里可被断言的状态。
 *
 * 只暴露测试真正要核对的东西：注册表（hover / webview / command）、配置存储、
 * 密钥存储、`deactivate` 后待检查的 Disposable。其余一律留在闭包里。
 */
interface FakeHost {
  /** 所有 `registerHoverProvider` 调用，按注册顺序。 */
  readonly hoverRegistrations: {
    selector: unknown;
    provider: HoverProviderLike;
    disposable: DisposableLike;
  }[];
  /** 所有 `registerWebviewViewProvider` 调用。 */
  readonly webviewRegistrations: { viewType: string; provider: WebviewViewProviderLike; options: unknown }[];
  /**
   * 所有 `window.createWebviewPanel` 调用（编辑器区面板）。
   *
   * 假宿主此前没有这个成员：`activate` 路径从不碰它时无所谓，但 `hoverAi.openEditorPanel`
   * 一旦真的打开编辑器面板，缺了它就会以「`createWebviewPanel` is not a function」炸掉。
   */
  readonly webviewPanels: { viewType: string; title: string; showOptions: unknown; panel: WebviewPanelLike }[];
  /** 命令 id → handler。 */
  readonly commands: Map<string, (...args: unknown[]) => unknown>;
  /** 假配置：`section` → `key` → 值。`undefined` 表示「未设置」，走 core 默认值。 */
  readonly config: Record<string, Record<string, unknown>>;
  /** 假 SecretStorage。 */
  readonly secrets: Map<string, string>;
  /** `createOutputChannel` 得到的唯一通道（记录 appendLine）。 */
  readonly output: OutputChannelLike;
  /** 已注册的配置变更监听器（`onDidChangeConfiguration`）。 */
  readonly configListeners: ((event: { affectsConfiguration(section: string): boolean }) => void)[];
  /** 假宿主的 `activate` 上下文工厂（每次调用返回新的 subscriptions 数组）。 */
  createContext(): FakeContext;
  /** 清空全部注册表与配置，回到「刚启动」的状态。 */
  reset(): void;
  /** `vscode` 模块本体（与 `require('vscode')` 返回同一个对象）。 */
  readonly api: Record<string, unknown>;
}

interface DisposableLike {
  dispose(): void;
  readonly disposed?: boolean;
}

interface HoverProviderLike {
  provideHover(
    document: unknown,
    position: unknown,
    token?: unknown,
  ): unknown;
}

interface WebviewViewProviderLike {
  resolveWebviewView(view: unknown, context: unknown, token: unknown): void;
}

/** 假 `WebviewPanel`：与 `vscode.WebviewPanel` 的结构子集一致。 */
interface WebviewPanelLike {
  readonly viewType: string;
  title: string;
  readonly webview: unknown;
  reveal(column?: unknown, preserveFocus?: boolean): void;
  onDidDispose(cb: () => void): DisposableLike;
  dispose(): void;
  disposed: boolean;
  readonly posted: unknown[];
  readonly revealCalls: unknown[];
}

interface OutputChannelLike extends DisposableLike {
  readonly lines: string[];
  appendLine(line: string): void;
  show(): void;
}

interface FakeContext {
  subscriptions: DisposableLike[];
  extensionUri: UriLike;
  globalStorageUri: UriLike;
  globalState: { get<T>(key: string): T | undefined; update(key: string, value: unknown): Promise<void> };
  secrets: { get(key: string): Promise<string | undefined>; store(key: string, value: string): Promise<void> };
}

interface UriLike {
  query?: string;
  scheme: string;
  path: string;
  fsPath: string;
  toString(): string;
  with(change: { path?: string }): UriLike;
}

/* ------------------------------------------------------------------ */
/* 2. 构造假 vscode                                                   */
/* ------------------------------------------------------------------ */

/**
 * 构造假 `vscode`。只实现被测代码实际触碰的成员（见 `src/vscode/**` 的
 * `vscode.xxx` 引用清单）：Uri / Position / Range / Selection / MarkdownString /
 * Hover / Disposable / StatusBarAlignment / TextEditorRevealType，以及
 * workspace / window / languages / commands / env。
 *
 * 刻意不实现的东西：`workspace.fs.stat` 恒抛（没有真实文件系统语义）、
 * `showTextDocument` 恒抛（不覆盖定位）、`activeTextEditor` 为 undefined。
 * 这些路径的测试需要另一套夹具，本文件不假装覆盖。
 */
function createFakeHost(): FakeHost {
  const hoverRegistrations: FakeHost['hoverRegistrations'] = [];
  const webviewRegistrations: FakeHost['webviewRegistrations'] = [];
  const webviewPanels: FakeHost['webviewPanels'] = [];
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const config: Record<string, Record<string, unknown>> = {};
  const secrets = new Map<string, string>();
  const globalState = new Map<string, unknown>();
  const configListeners: FakeHost['configListeners'] = [];
  const outputLines: string[] = [];

  /** 每个 Disposable 自己记录是否已 dispose，供 deactivate 用例核对。 */
  class Disposable implements DisposableLike {
    disposed = false;
    private readonly fn: (() => void) | undefined;
    constructor(fn?: () => void) {
      this.fn = fn;
    }
    dispose(): void {
      if (this.disposed) return;
      this.disposed = true;
      this.fn?.();
    }
    static from(...items: (DisposableLike | undefined)[]): Disposable {
      return new Disposable(() => {
        for (const item of items) item?.dispose();
      });
    }
  }

  // 注意：Node 22 的 `--experimental-strip-types` 只剥离类型、不做转换，
  // **不支持** TypeScript 的参数属性（`constructor(readonly x: T)`）。这里全部
  // 显式赋值，保证测试文件能被 `node --test` 直接执行。
  class Uri implements UriLike {
    readonly scheme: string;
    readonly path: string;
    readonly fsPath: string;
    constructor(scheme: string, path: string, fsPath: string) {
      this.scheme = scheme;
      this.path = path;
      this.fsPath = fsPath;
    }
    toString(): string {
      return `${this.scheme}:${this.path}`;
    }
    with(change: { path?: string }): Uri {
      const next = change.path ?? this.path;
      return new Uri(this.scheme, next, next);
    }
    static file(fsPath: string): Uri {
      return new Uri('file', fsPath, fsPath);
    }
    static joinPath(uri: UriLike, ...segments: string[]): Uri {
      // 真实宿主**保留原 scheme**（`vscode.Uri.joinPath(vscode.Uri.file(x), 'y')` 仍是
      // `file`，`joinPath(vscode-userdata:…)` 仍是 `vscode-userdata`）。早先这里硬编码成
      // `Uri.file()`，会让 `logDirOf()` 在非 file scheme 的上下文里算出错误的落点。
      return new Uri(uri.scheme, join(uri.path, ...segments), join(uri.fsPath, ...segments));
    }
  }

  class TabInputTextDiff {
    readonly original: UriLike;
    readonly modified: UriLike;
    constructor(original: UriLike, modified: UriLike) {
      this.original = original;
      this.modified = modified;
    }
  }

  class Position {
    readonly line: number;
    readonly character: number;
    constructor(line: number, character: number) {
      this.line = line;
      this.character = character;
    }
  }

  class Range {
    readonly start: Position;
    readonly end: Position;
    constructor(start: Position, end: Position) {
      this.start = start;
      this.end = end;
    }
  }

  class Selection extends Range {}

  class MarkdownString {
    value: string;
    isTrusted = false;
    supportThemeIcons = false;
    constructor(value = '') {
      this.value = value;
    }
    appendMarkdown(chunk: string): this {
      this.value += chunk;
      return this;
    }
    appendText(chunk: string): this {
      this.value += chunk;
      return this;
    }
  }

  class Hover {
    readonly contents: MarkdownString[];
    readonly range: Range | undefined;
    constructor(contents: MarkdownString | MarkdownString[], range?: Range) {
      this.contents = Array.isArray(contents) ? contents : [contents];
      this.range = range;
    }
  }


  /** 状态栏项 / 输出通道共用的「可释放 + 可记录」对象。 */
  function makeItem(): {
    text: string;
    tooltip: unknown;
    name: string;
    disposed: boolean;
    show(): void;
    dispose(): void;
  } {
    return {
      text: '',
      tooltip: undefined,
      name: '',
      disposed: false,
      show(): void {},
      dispose(): void {
        this.disposed = true;
      },
    };
  }

  const output: OutputChannelLike = {
    lines: outputLines,
    appendLine(line: string): void {
      outputLines.push(line);
    },
    show(): void {},
    disposed: false,
    dispose(): void {
      (this as { disposed: boolean }).disposed = true;
    },
  };

  const api: Record<string, unknown> = {
    Uri,
    TabInputTextDiff,
    Position,
    Range,
    Selection,
    MarkdownString,
    Hover,
    Disposable,
    StatusBarAlignment: { Left: 1, Right: 2 },
    TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
    ProgressLocation: { Notification: 15 },
    TextEditorRevealType: { InCenter: 2 },
    /** 编辑器区面板的打开位置（`hoverAi.openEditorPanel` 用 `ViewColumn.Beside`）。 */
    ViewColumn: { Active: -1, Beside: -2, One: 1 },
    workspace: {
      getConfiguration(section: string) {
        const values = config[section] ??= {};
        return {
          get: (key: string) => values[key],
          inspect: (key: string) => ({ globalValue: values[key] }),
          async update() {
            throw new Error('此宿主拒绝写入编辑器用户设置');
          },
        };
      },
      onDidChangeConfiguration(cb: FakeHost['configListeners'][number]) {
        configListeners.push(cb);
        return new Disposable(() => {
          const index = configListeners.indexOf(cb);
          if (index !== -1) configListeners.splice(index, 1);
        });
      },
      textDocuments: [] as unknown[],
      workspaceFolders: undefined as unknown,
      getWorkspaceFolder(): undefined {
        return undefined;
      },
      fs: {
        async stat(): Promise<never> {
          throw new Error('假宿主没有真实文件系统');
        },
      },
      async openTextDocument(): Promise<never> {
        throw new Error('假宿主不打开磁盘文档');
      },
    },
    window: {
      createOutputChannel() {
        return output;
      },
      createStatusBarItem() {
        return makeItem();
      },
      showInformationMessage() {
        return Promise.resolve(undefined);
      },
      showErrorMessage(_message: string) {
        return Promise.resolve(undefined);
      },
      showQuickPick(_choices: readonly unknown[]) {
        return Promise.resolve(undefined);
      },
      withProgress(_options: unknown, run: (progress: unknown, token: unknown) => Promise<unknown>) {
        // 真实宿主总是给一个 `CancellationToken`（至少要有 `onCancellationRequested`）。
        // 早先这里不带参数调用，`askProject` 的「等待建图」分支会以
        // 「Cannot read properties of undefined (reading 'onCancellationRequested')」炸掉。
        return run(
          { report() {} },
          { isCancellationRequested: false, onCancellationRequested() { return new Disposable(); } },
        );
      },
      showInputBox() {
        return Promise.resolve(undefined);
      },
      registerWebviewViewProvider(
        viewType: string,
        provider: WebviewViewProviderLike,
        options: unknown,
      ) {
        webviewRegistrations.push({ viewType, provider, options });
        return new Disposable();
      },
      /**
       * 编辑器区面板（`hoverAi.openEditorPanel`）。
       *
       * 只实现控制器真正用到的那几项：`webview`（html / options / asWebviewUri /
       * postMessage / onDidReceiveMessage）、`reveal`、`onDidDispose`、`dispose`、`title`。
       * `viewType` 原样记录，测试据此核对「开的是编辑器区而不是侧栏」。
       */
      createWebviewPanel(
        viewType: string,
        title: string,
        showOptions: unknown,
        _options: unknown,
      ): WebviewPanelLike {
        const posted: unknown[] = [];
        const revealCalls: unknown[] = [];
        const disposables: Disposable[] = [];
        let onMessage: ((raw: unknown) => void) | undefined;
        let onDispose: (() => void) | undefined;
        const webview = {
          options: undefined as unknown,
          html: '',
          cspSource: 'vscode-resource:',
          asWebviewUri(uri: UriLike) {
            return uri;
          },
          postMessage(message: unknown) {
            posted.push(message);
            return Promise.resolve(true);
          },
          onDidReceiveMessage(cb: (raw: unknown) => void) {
            onMessage = cb;
            const d = new Disposable(() => {
              onMessage = undefined;
            });
            disposables.push(d);
            return d;
          },
        };
        const panel: WebviewPanelLike & {
          __send(raw: unknown): void;
          __userClose(): void;
        } = {
          viewType,
          title,
          webview,
          posted,
          revealCalls,
          disposed: false,
          reveal(column?: unknown, preserveFocus?: boolean) {
            revealCalls.push({ column, preserveFocus });
          },
          onDidDispose(cb: () => void) {
            onDispose = cb;
            const d = new Disposable(() => {
              onDispose = undefined;
            });
            disposables.push(d);
            return d;
          },
          dispose() {
            if (panel.disposed) return;
            panel.disposed = true;
            const fn = onDispose;
            onDispose = undefined;
            fn?.();
            for (const d of disposables.slice()) d.dispose();
          },
          __send(raw: unknown) {
            onMessage?.(raw);
          },
          __userClose() {
            panel.dispose();
          },
        };
        webviewPanels.push({ viewType, title, showOptions, panel });
        return panel;
      },
      activeTextEditor: undefined,
      async showTextDocument(): Promise<never> {
        throw new Error('假宿主不展示编辑器');
      },
    },
    languages: {
      registerHoverProvider(selector: unknown, provider: HoverProviderLike) {
        // 把注册返回的 Disposable 一并记下：用于核对「撤销注册 / deactivate 是否真的释放了它」
        // （缺口已修，见末尾对应用例：它现在会进 context.subscriptions 并在停用时被释放）。
        const disposable = new Disposable();
        hoverRegistrations.push({ selector, provider, disposable });
        return disposable;
      },
    },
    commands: {
      registerCommand(id: string, handler: (...args: unknown[]) => unknown) {
        commands.set(id, handler);
        return new Disposable();
      },
      async executeCommand(): Promise<undefined> {
        return undefined;
      },
    },
    env: {
      clipboard: {
        async writeText(): Promise<void> {},
      },
    },
  };

  return {
    hoverRegistrations,
    webviewRegistrations,
    webviewPanels,
    commands,
    config,
    secrets,
    output,
    configListeners,
    api,
    createContext(): FakeContext {
      const ctx: FakeContext = {
        subscriptions: [],
        extensionUri: Uri.file(REPO_ROOT),
        // 全局存储目录指到系统临时目录：`activate` 会在这里建 `logs/` 并写 JSONL，
        // 写到仓库里会污染工作区（任务约束：除 /tmp 外不许往项目目录外/内乱写）。
        globalStorageUri: Uri.file(join(tmpdir(), 'hover-ai-host-test')),
        globalState: {
          get<T>(key: string): T | undefined {
            return globalState.get(key) as T | undefined;
          },
          async update(key: string, value: unknown) {
            globalState.set(key, value);
          },
        },
        secrets: {
          async get(key: string) {
            return secrets.get(key);
          },
          async store(key: string, value: string) {
            secrets.set(key, value);
          },
        },
      };
      return ctx;
    },
    reset(): void {
      hoverRegistrations.length = 0;
      webviewRegistrations.length = 0;
      webviewPanels.length = 0;
      commands.clear();
      configListeners.length = 0;
      outputLines.length = 0;
      for (const key of Object.keys(config)) delete config[key];
      secrets.clear();
      globalState.clear();
    },
  };
}

/* ------------------------------------------------------------------ */
/* 3. 安装钩子（必须在 require 产物之前）                              */
/* ------------------------------------------------------------------ */

const HOST = createFakeHost();

/**
 * 假 `vscode` 模块的源码。只有一行：把预置的假对象交给所有 require 方。
 *
 * 为什么不把整个假对象塞进 data URL：它会变成不可读的编码串，且逃过 `tsc`。
 * 这里用 `globalThis` 传递是安全的——测试文件与产物在同一个进程里。
 */
const VSCODE_STUB_SOURCE = 'module.exports = globalThis.__HOVER_AI_FAKE_VSCODE__;';
(globalThis as Record<string, unknown>)['__HOVER_AI_FAKE_VSCODE__'] = HOST.api;

/** 任务指定的异步钩子形态：`module.register` + `data:text/javascript`（覆盖 ESM 路径）。 */
register(
  'data:text/javascript,' +
    encodeURIComponent(`
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'vscode') {
    return {
      url: 'data:text/javascript,export default globalThis.__HOVER_AI_FAKE_VSCODE__;',
      shortCircuit: true,
      format: 'module',
    };
  }
  return nextResolve(specifier, context);
}`),
);

/** CJS 路径：`dist/extension.js` 的 7 处 `require("vscode")` 只有同步钩子拦得住。 */
const STUB_URL = 'data:text/javascript;base64,' + Buffer.from(VSCODE_STUB_SOURCE, 'utf8').toString('base64');
const syncHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'vscode') {
      return { url: STUB_URL, format: 'commonjs', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === STUB_URL) {
      return { format: 'commonjs', source: VSCODE_STUB_SOURCE, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

/* ------------------------------------------------------------------ */
/* 4. 加载构建产物                                                     */
/* ------------------------------------------------------------------ */

interface ExtensionModule {
  activate(context: FakeContext): Promise<void>;
  deactivate(): void;
}

let extensionPromise: Promise<ExtensionModule> | null = null;

/**
 * 是否需要重新构建 `dist/extension.js`。
 *
 * 只判「存在」会引入**假绿**：产物是旧的、源码已经改了却没重编时，测试仍在
 * 验证上一版产物——这正是「测试通过 ≠ 当前源码正确」。所以再比一次 mtime：
 * `dist/extension.js` 比 `src/` 下任一 `.ts` 旧就重编。
 *
 * 只作「过期则重建」用，不会无条件重建；`npm test` 不该每次都跑一次打包。
 */
function distIsStale(): boolean {
  let distMtime: number;
  try {
    distMtime = statSync(DIST_EXTENSION).mtimeMs;
  } catch {
    return true;
  }
  const newest = newestSourceMtime(join(REPO_ROOT, 'src'));
  return newest === null || newest > distMtime;
}

/** 递归找目录下最新的 `.ts` 文件 mtime；没有文件返回 null。 */
function newestSourceMtime(dir: string): number | null {
  let newest: number | null = null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = newestSourceMtime(full);
      if (nested !== null && (newest === null || nested > newest)) newest = nested;
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      const mtime = statSync(full).mtimeMs;
      if (newest === null || mtime > newest) newest = mtime;
    }
  }
  return newest;
}

/**
 * 确保 `dist/extension.js` 存在、且不比源码旧，然后加载它。
 *
 * 构建产物被 `.gitignore` 忽略，全新 clone 后不存在；源码改动后也可能没人重编。
 * 这两种情况都用与 `esbuild.mjs` **相同的选项**就地构建一次（只构建扩展入口，
 * 不复制 wasm / vendor —— 离线悬停路径需要的是 `media/` 与 `dist/vendor/`，
 * 二者由源码仓库追踪/本地构建提供）。产物是最新的则**不重建**，避免每次
 * `npm test` 都白跑一次打包。
 */
async function loadExtension(): Promise<ExtensionModule> {
  if (extensionPromise === null) {
    extensionPromise = (async () => {
      if (distIsStale()) {
        const esbuild = await import('esbuild');
        const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as { version: string };
        await esbuild.build({
          entryPoints: [join(REPO_ROOT, 'src', 'extension.ts')],
          outfile: DIST_EXTENSION,
          bundle: true,
          platform: 'node',
          target: 'node22',
          format: 'cjs',
          sourcemap: false,
          external: ['vscode', 'web-tree-sitter'],
          define: { __HOVER_AI_VERSION__: JSON.stringify(pkg.version) },
          logLevel: 'silent',
        });
      }
      const requireCjs = createRequire(join(REPO_ROOT, 'package.json'));
      return requireCjs(DIST_EXTENSION) as ExtensionModule;
    })();
  }
  return extensionPromise;
}

/* ------------------------------------------------------------------ */
/* 5. 夹具：一个可被真实 tree-sitter 解析的 .cpp 文档                   */
/* ------------------------------------------------------------------ */

const DEMO_SOURCE = [
  '#include <cstdio>',
  '',
  'static int g_counter = 0;',
  '',
  'void log_write(const char* message) {',
  '  std::printf("%s\\n", message);',
  '  ++g_counter;',
  '}',
  '',
].join('\n');

interface FakeDocument {
  uri: UriLike;
  fileName: string;
  languageId: string;
  version: number;
  lineCount: number;
  lineAt(line: number): { text: string };
  offsetAt(position: { line: number; character: number }): number;
  positionAt(offset: number): { line: number; character: number };
  getText(range?: { start: { line: number; character: number }; end: { line: number; character: number } }): string;
  getWordRangeAtPosition(position: { line: number; character: number }, pattern: RegExp): unknown;
}

/**
 * `getWordRangeAtPosition` 的最小实现：在当前行上找包含 `character` 的位置的
 * 单词（用被测代码传入的同一个 `WORD_PATTERN`）。不实现跨行。
 */
function createDemoDocument(
  api: Record<string, unknown>,
  filePath = join(REPO_ROOT, 'src', 'demo.cpp'),
  source = DEMO_SOURCE,
): FakeDocument {
  const Uri = api['Uri'] as { file(p: string): UriLike };
  const Range = api['Range'] as new (s: unknown, e: unknown) => unknown;
  const Position = api['Position'] as new (line: number, character: number) => { line: number; character: number };
  const lines = source.split('\n');
  const uri = Uri.file(filePath);

  return {
    uri,
    fileName: uri.fsPath,
    languageId: 'cpp',
    version: 7,
    lineCount: lines.length,
    lineAt(line) { return { text: lines[line] ?? '' }; },
    offsetAt({ line, character }) {
      return lines.slice(0, line).reduce((offset, text) => offset + text.length + 1, character);
    },
    positionAt(offset) {
      const preceding = source.slice(0, offset).split('\n');
      return new Position(preceding.length - 1, preceding.at(-1)!.length);
    },
    getText(range) {
      if (range === undefined) return source;
      const start = range.start;
      const end = range.end;
      if (start.line === end.line) {
        return (lines[start.line] ?? '').slice(start.character, end.character);
      }
      return source;
    },
    getWordRangeAtPosition(position, pattern) {
      const line = lines[position.line] ?? '';
      const re = new RegExp(pattern.source, 'g');
      for (const match of line.matchAll(re)) {
        const start = match.index ?? 0;
        const end = start + match[0].length;
        if (position.character >= start && position.character <= end) {
          return new Range(new Position(position.line, start), new Position(position.line, end));
        }
      }
      return undefined;
    },
  };
}

/** 假 `CancellationToken`：只实现 `provideHover` 用到的一个成员。 */
function createCancellationToken(): { onCancellationRequested(cb: () => void): DisposableLike; isCancellationRequested: boolean } {
  return {
    onCancellationRequested(): DisposableLike {
      return { dispose(): void {} };
    },
    isCancellationRequested: false,
  };
}

/** 等一次事件循环，让 `activate` 里不 await 的探针跑完。 */
function tick(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ */
/* 6. 全局网络陷阱                                                     */
/* ------------------------------------------------------------------ */

const fetchCalls: string[] = [];
const originalFetch = globalThis.fetch;

/**
 * 在测试期间把 `fetch` 换成陷阱：任何调用都会记录并抛错，从而保证
 * **离线路径**、不消耗网关配额，同时让「误走网络」立刻暴露而不是静默通过。
 */
function installFetchTrap(): () => void {
  globalThis.fetch = ((input: unknown) => {
    fetchCalls.push(String(input));
    throw new Error(`测试禁止访问网络：${String(input)}`);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = originalFetch;
  };
}

/** 每个用例前的统一准备：清空假宿主注册表、清空网络调用记录。 */
function freshHost(): void {
  HOST.reset();
  fetchCalls.length = 0;
}

/*===================================================================*/
/* 用例                                                               */
/*===================================================================*/

test('假宿主能加载 dist/extension.js，并拿到 activate / deactivate 两个导出', async () => {
  const ext = await loadExtension();
  assert.equal(typeof ext.activate, 'function', 'activate 必须是函数');
  assert.equal(typeof ext.deactivate, 'function', 'deactivate 必须是函数');
});

test('同名函数、源码编辑和多根工作区：悬停与侧栏使用对应文档和项目背景', async (t) => {
  freshHost();
  const folder = mkdtempSync(join(tmpdir(), 'hover-ai-projects-'));
  const ext = await loadExtension();
  t.after(() => { ext.deactivate(); rmSync(folder, { recursive: true, force: true }); });
  const roots = [join(folder, 'plain'), join(folder, 'ohos')];
  for (const root of roots) mkdirSync(root, { recursive: true });
  const leftFile = join(roots[0] as string, 'counter.cpp');
  const rightFile = join(roots[1] as string, 'counter.cpp');
  const leftSource = 'namespace A { int run() { return 101; } } namespace B { int run() { return 202; } }';
  const rightSource = 'int run() { return 303; }';
  writeFileSync(leftFile, leftSource);
  writeFileSync(rightFile, rightSource);
  const left = createDemoDocument(HOST.api, leftFile, leftSource);
  const right = createDemoDocument(HOST.api, rightFile, rightSource);
  const workspace = HOST.api['workspace'] as {
    textDocuments: FakeDocument[];
    workspaceFolders?: { uri: UriLike }[];
    getWorkspaceFolder(uri: UriLike): { uri: UriLike } | undefined;
    getConfiguration(section: string, uri?: UriLike): { get(key: string): unknown };
    onDidChangeTextDocument?(listener: (change: unknown) => void): DisposableLike;
  };
  const Uri = HOST.api['Uri'] as { file(path: string): UriLike };
  const previousFolders = workspace.workspaceFolders;
  workspace.workspaceFolders = roots.map((root) => ({ uri: Uri.file(root) }));
  t.after(() => { workspace.workspaceFolders = previousFolders; });
  let onDocumentChange: ((change: unknown) => void) | undefined;
  workspace.onDidChangeTextDocument = (listener) => {
    onDocumentChange = listener;
    return { dispose() {} };
  };
  t.after(() => { delete workspace.onDidChangeTextDocument; });
  t.mock.method(workspace, 'getWorkspaceFolder', (uri: UriLike) => {
    const root = roots.find((dir) => uri.fsPath === dir || dirname(uri.fsPath) === dir);
    return root === undefined ? undefined : { uri: Uri.file(root) };
  });
  const originalSettings = workspace.getConfiguration.bind(workspace);
  t.mock.method(workspace, 'getConfiguration', (section: string, uri?: UriLike) => {
    const settings = originalSettings(section, uri);
    if (uri?.fsPath !== rightFile) return settings;
    return { ...settings, get: (key: string) => key === 'projectProfile' ? 'openharmony' : settings.get(key) };
  });
  workspace.textDocuments.push(left, right);
  t.after(() => { workspace.textDocuments.length = 0; });
  HOST.secrets.set('hoverAi.token', 'general-fixture-key');
  const active = HOST.createContext();
  active.globalStorageUri = Uri.file(join(folder, 'storage'));
  const requests: { system: string; user: string; marker: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    if (typeof init?.body !== 'string') return Response.json({ data: [] });
    const { messages } = JSON.parse(init.body) as { messages: { content: string }[] };
    const system = messages[0]?.content ?? '';
    const user = messages[1]?.content ?? '';
    const marker = /return (101|202|303|404);/.exec(user)?.[1] ?? 'missing';
    requests.push({ system, user, marker });
    const answer = { text: `解释标记${marker}`, what: `动作${marker}`, why: '来自当前文件', trap: '检查输入', note: '直接返回', terms: [] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: 'stop' }] });
  });
  await ext.activate(active);
  await tick();
  const panelRegistration = HOST.webviewRegistrations.findLast((entry) => entry.viewType === 'hoverAi-panel');
  assert.ok(panelRegistration);
  let receive: ((raw: unknown) => void) | undefined;
  let panelState: { needsRefresh?: boolean; layers?: Record<string, { text?: string }> } | undefined;
  const view = {
    visible: true,
    show() {},
    onDidDispose() { return { dispose() {} }; },
    webview: {
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: UriLike) => uri,
      onDidReceiveMessage(listener: (raw: unknown) => void) { receive = listener; return { dispose() {} }; },
      async postMessage(message: { type: string; payload?: typeof panelState }) {
        if (message.type === 'state') panelState = message.payload;
        return true;
      },
    },
  };
  panelRegistration.provider.resolveWebviewView(view, {}, createCancellationToken());
  receive?.({ type: 'ready' });
  const Position = HOST.api['Position'] as new (row: number, column: number) => unknown;
  let hoverProvider = HOST.hoverRegistrations.at(-1)?.provider;
  assert.ok(hoverProvider);
  const hover = async (doc: FakeDocument, column: number) => {
    const value = await hoverProvider?.provideHover(doc, new Position(0, column + 1), createCancellationToken());
    const result = value as { contents: { value: string }[] } | undefined;
    return result?.contents.map(({ value }) => value).join('\n') ?? '';
  };
  const first = await hover(left, leftSource.indexOf('run'));
  const second = await hover(left, leftSource.lastIndexOf('run'));
  const other = await hover(right, rightSource.indexOf('run'));
  assert.match(first, /解释标记101/);
  assert.match(second, /解释标记202/);
  assert.match(other, /解释标记303/);
  assert.ok(requests.some((req) => req.marker === '101' && !req.system.includes('OpenHarmony')));
  assert.ok(requests.some((req) => req.marker === '303' && req.system.includes('OpenHarmony')));

  const getLink = (text: string) => {
    // 默认走极简悬停：卡片里唯一的命令链接是「展开」，身份参数与 `openPanel` 同源
    // （`renderHoverCompact` 复用 `contentLinks` 挂在 `openPanel` 上的 args）。
    // 点「展开」在**分级视图已接好**前等价于打开面板，因此这里直接取出它携带的身份，
    // 交给线下面板命令。
    const expand = /command:hoverAi\.(?:openEditorPanel|openPanel)\?([^\s)]+)/.exec(text);
    assert.ok(expand, text);
    return (JSON.parse(decodeURIComponent(expand[1] ?? '')) as unknown[])[0] as { documentUri: string };
  };
  const panelEntry = HOST.commands.get('hoverAi.explainDeeper');
  assert.ok(panelEntry);
  const panelRequestOffset = requests.length;
  await panelEntry(getLink(other));
  assert.ok(requests.slice(panelRequestOffset).some((req) => req.marker === '303' && req.system.includes('OpenHarmony')));
  assert.match(panelState?.layers?.L2?.text ?? '', /动作303/);
  assert.equal(getLink(other).documentUri, right.uri.toString());

  await panelEntry(getLink(first));
  assert.match(panelState?.layers?.L2?.text ?? '', /动作101/);
  const newSource = leftSource.replace('101', '404');
  writeFileSync(leftFile, newSource);
  const edited = createDemoDocument(HOST.api, leftFile, newSource);
  edited.version = left.version + 1;
  workspace.textDocuments.splice(0, 1, edited);
  onDocumentChange?.({ document: edited, contentChanges: [{}] });
  assert.equal(panelState?.needsRefresh, true);
  assert.equal(panelState?.layers?.L2?.text, undefined);
  const beforeStaleLink = requests.filter((req) => req.user.includes('为什么这样写')).length;
  await panelEntry(getLink(first));
  assert.equal(panelState?.needsRefresh, true);
  assert.equal(requests.filter((req) => req.user.includes('为什么这样写')).length, beforeStaleLink);
  const afterEdit = await hover(edited, newSource.indexOf('run'));
  assert.match(afterEdit, /解释标记404/);
  await panelEntry(getLink(afterEdit));
  assert.notEqual(panelState?.needsRefresh, true);
  assert.match(panelState?.layers?.L2?.text ?? '', /动作404/);
  assert.match(await hover(right, rightSource.indexOf('run')), /解释标记303/);
  await tick(50);

  ext.deactivate();
  const reloaded = HOST.createContext();
  reloaded.globalStorageUri = active.globalStorageUri;
  // 编辑器重开时，版本号可能重置，持久缓存仍按真实内容匹配。
  edited.version = left.version;
  await ext.activate(reloaded);
  await tick();
  hoverProvider = HOST.hoverRegistrations.at(-1)?.provider;
  assert.ok(hoverProvider);
  const beforeCache = requests.length;
  assert.match(await hover(edited, newSource.indexOf('run')), /解释标记404/);
  assert.match(await hover(right, rightSource.indexOf('run')), /解释标记303/);
  assert.equal(requests.length, beforeCache, '两个工作区应各自命中持久缓存');
});

test('activate：不抛异常，且在合理时间内 resolve（正文同步段为主）', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();
  const ext = await loadExtension();
  const context = HOST.createContext();

  const started = Date.now();
  await ext.activate(context);
  const elapsed = Date.now() - started;

  ext.deactivate();
  assert.ok(elapsed < 2000, `activate 应在 2s 内 resolve，实际 ${elapsed}ms`);
  assert.ok(context.subscriptions.length > 0, 'activate 必须往 subscriptions 里放东西');
});

test('activate 后：package.json contributes.commands 的每一条命令都被真实注册（逐条比对，不手抄）', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();

  const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as {
    contributes?: { commands?: { command?: string }[] };
  };
  const declared = (pkg.contributes?.commands ?? [])
    .map((entry) => entry.command)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
  assert.ok(declared.length >= 18, `package.json 声明的命令数异常：${declared.length}`);

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);

  const missing = declared.filter((id) => !HOST.commands.has(id));
  const registered = [...HOST.commands.keys()];
  const extra = registered.filter((id) => !declared.includes(id));
  ext.deactivate();

  assert.deepEqual(missing, [], `package.json 声明但未注册的命令：${missing.join(', ')}`);
  assert.deepEqual(extra, [], `注册了但 package.json 未声明的命令：${extra.join(', ')}`);
  assert.equal(declared.length, registered.length, '两边的命令条数必须一致');
});

test('配置 AI 连接：用户设置不可写时沿用已保存的 Key，重载后仍用所选连接', async (t) => {
  freshHost();
  const gatewayUrl = 'http://gateway.test';
  const openAiUrl = 'https://api.openai.com';
  const gatewayKey = 'internal-test-token';
  const gptKey = 'openai-fixture-key';
  HOST.config['hoverAi'] = { baseUrl: gatewayUrl, model: 'internal-test-model' };
  HOST.secrets.set('hoverAi.token', gatewayKey);

  let selection = 0;
  let quotaAvailable = false;
  let pastedKey = gptKey;
  const errors: string[] = [];
  const window = HOST.api['window'] as {
    showQuickPick(choices: readonly unknown[]): Promise<unknown>;
    showInputBox(): Promise<unknown>;
    showErrorMessage(message: string): Promise<unknown>;
  };
  t.mock.method(window, 'showQuickPick', async (choices: readonly unknown[]) => choices[selection]);
  const input = t.mock.method(window, 'showInputBox', async () => pastedKey);
  t.mock.method(window, 'showErrorMessage', async (message: string) => { errors.push(message); });
  const requests: { url: string; key: string | null; body?: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const key = new Headers(init?.headers).get('Authorization');
    if (typeof init?.body !== 'string') {
      requests.push({ url: input, key });
      return Response.json({ data: [{ id: 'gpt-4.1-mini' }] });
    }
    const body = JSON.parse(init.body) as Record<string, unknown>;
    requests.push({ url: input, key, body });
    if (!quotaAvailable) {
      return Response.json({ error: { code: 'insufficient_quota', message: gptKey } }, { status: 429 });
    }
    const messages = body['messages'] as { content: string }[];
    const content = messages[0]?.content.startsWith('Return only this JSON object')
      ? { ok: true }
      : { text: '记录一行日志', terms: [] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: 'stop' }] });
  });

  const ext = await loadExtension();
  t.after(() => ext.deactivate());
  const context = HOST.createContext();
  const data = mkdtempSync(join(tmpdir(), 'hover-ai-openai-host-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  context.globalStorageUri = (HOST.api['Uri'] as { file(path: string): UriLike }).file(data);
  await ext.activate(context);
  await tick();

  const configure = HOST.commands.get('hoverAi.configureConnection');
  assert.ok(configure);
  await configure();
  assert.match(errors[0] ?? '', /额度不足/);
  assert.ok(!errors[0]?.includes(gptKey));
  assert.equal(HOST.config['hoverAi']?.['provider'], undefined);
  assert.equal(context.globalState.get('hoverAi.connectionProvider'), undefined);
  assert.equal(HOST.secrets.get('hoverAi.openaiApiKey'), undefined);

  quotaAvailable = true;
  // 模拟旧版验证成功、已保存 Key，但写入用户设置时失败。
  HOST.secrets.set('hoverAi.openaiApiKey', gptKey);
  pastedKey = '';
  const inputCount = input.mock.callCount();
  await configure();
  assert.equal(input.mock.callCount(), inputCount + 1);
  assert.equal(context.globalState.get('hoverAi.connectionProvider'), 'openai');
  assert.equal(HOST.config['hoverAi']?.['provider'], undefined);
  assert.equal(HOST.secrets.get('hoverAi.openaiApiKey'), gptKey);
  await tick();

  const document = createDemoDocument(HOST.api);
  (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments.push(document);
  const Position = HOST.api['Position'] as new (line: number, character: number) => unknown;
  const contentProvider = HOST.hoverRegistrations[1]?.provider;
  assert.ok(contentProvider);
  const countBeforeHover = requests.length;
  await contentProvider.provideHover(document, new Position(4, 7), createCancellationToken());
  await tick(50);
  assert.ok(requests.slice(countBeforeHover).some((request) => request.body !== undefined));

  ext.deactivate();
  const reloaded = HOST.createContext();
  reloaded.globalStorageUri = context.globalStorageUri;
  await ext.activate(reloaded);
  await tick();
  assert.equal(requests.at(-1)?.url, `${openAiUrl}/v1/models`);

  selection = 1;
  const configureAfterReload = HOST.commands.get('hoverAi.configureConnection');
  assert.ok(configureAfterReload);
  await configureAfterReload();
  await tick();
  assert.equal(reloaded.globalState.get('hoverAi.connectionProvider'), 'gateway');
  assert.equal(HOST.secrets.get('hoverAi.token'), gatewayKey);
  assert.equal(HOST.config['hoverAi']?.['model'], 'internal-test-model');
  assert.equal(requests.at(-1)?.url, `${gatewayUrl}/v1/models`);

  HOST.secrets.delete('hoverAi.openaiApiKey');
  selection = 0;
  pastedKey = gptKey;
  await configureAfterReload();
  await tick();
  assert.equal(HOST.secrets.get('hoverAi.openaiApiKey'), gptKey);
  assert.equal(reloaded.globalState.get('hoverAi.connectionProvider'), 'openai');

  for (const request of requests) {
    if (request.url.startsWith(openAiUrl)) {
      assert.equal(request.key, `Bearer ${gptKey}`);
      if (request.body !== undefined) {
        assert.equal(request.body['model'], 'gpt-4.1-mini');
        assert.equal(typeof request.body['max_completion_tokens'], 'number');
        assert.ok(!('thinking' in request.body) && !('max_tokens' in request.body));
      }
    } else {
      assert.ok(request.url.startsWith(gatewayUrl));
      assert.equal(request.key, `Bearer ${gatewayKey}`);
    }
  }
});

test('选择 OpenAI 模型：从已保存 Key 加载列表，验证后切换，手动设置仍可覆盖', async (t) => {
  freshHost();
  const ext = await loadExtension();
  t.after(() => ext.deactivate());
  const context = HOST.createContext();
  const key = 'fixture-openai-key';
  HOST.secrets.set('hoverAi.openaiApiKey', key);
  await context.globalState.update('hoverAi.connectionProvider', 'openai');
  HOST.config['hoverAi'] = { openAiModel: 'gpt-4.1-mini' };

  let selection: string | undefined;
  const optionsSeen: { label: string; description?: string }[][] = [];
  const errors: string[] = [];
  const window = HOST.api['window'] as {
    showQuickPick(items: readonly unknown[]): Promise<unknown>;
    showInputBox(): Promise<unknown>;
    showErrorMessage(message: string): Promise<unknown>;
  };
  const inputBox = t.mock.method(window, 'showInputBox', async () => undefined);
  t.mock.method(window, 'showQuickPick', async (items: { label: string; description?: string }[]) => {
    optionsSeen.push(items);
    return items.find((item) => item.label === selection);
  });
  t.mock.method(window, 'showErrorMessage', async (message: string) => { errors.push(message); });
  const testedModels: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    assert.ok(input.startsWith('https://api.openai.com/v1/'));
    assert.equal(new Headers(init?.headers).get('Authorization'), `Bearer ${key}`);
    if (input.endsWith('/models')) {
      return Response.json({ data: ['gpt-4.1-mini', 'gpt-4.1', 'gpt-not-allowed', 'gpt-realtime-test', 'gpt-image-test', 'embedding-test', 'gpt-4.1'].map((id) => ({ id })) });
    }
    const body = JSON.parse(String(init?.body)) as { model: string; messages: { content: string }[] };
    testedModels.push(body.model);
    if (body.model === 'gpt-not-allowed') {
      return Response.json({ error: { code: 'model_not_found', message: 'unavailable' } }, { status: 404 });
    }
    const content = body.messages.some((message) => message.content.includes('Return only this JSON object'))
      ? { ok: true } : { text: '新版模型讲解', what: '新版模型讲解', why: '用于验证', terms: [] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(content) }, finish_reason: 'stop' }] });
  });

  await ext.activate(context);
  await tick();
  const choose = HOST.commands.get('hoverAi.selectOpenAiModel');
  assert.ok(choose);
  await choose();
  assert.deepEqual(testedModels, [], '取消选择不发起生成请求');
  const options = optionsSeen[0] ?? [];
  assert.equal(options[0]?.label, 'gpt-4.1-mini');
  assert.equal(options[0]?.description, '当前 OpenAI 模型');
  assert.deepEqual(options.map((item) => item.label).sort(), ['gpt-4.1', 'gpt-4.1-mini', 'gpt-not-allowed']);

  selection = 'gpt-not-allowed';
  await choose();
  assert.equal(context.globalState.get('hoverAi.openAiModelSelection'), undefined);
  assert.match(errors.at(-1) ?? '', /无权调用/);

  selection = 'gpt-4.1';
  await choose();
  await tick();
  assert.deepEqual(context.globalState.get('hoverAi.openAiModelSelection'), {
    model: 'gpt-4.1', userSetting: 'gpt-4.1-mini',
  });
  assert.equal(inputBox.mock.callCount(), 0);

  const document = createDemoDocument(HOST.api);
  const workspace = HOST.api['workspace'] as { textDocuments: unknown[] };
  workspace.textDocuments.push(document);
  t.after(() => { workspace.textDocuments.length = 0; });
  const Position = HOST.api['Position'] as new (row: number, column: number) => unknown;
  const contentProvider = HOST.hoverRegistrations.at(-1)?.provider;
  assert.ok(contentProvider);
  const callCount = testedModels.length;
  await contentProvider.provideHover(document, new Position(4, 7), createCancellationToken());
  assert.equal(testedModels[callCount], 'gpt-4.1');

  ext.deactivate();
  await ext.activate(HOST.createContext());
  await tick();
  selection = undefined;
  await HOST.commands.get('hoverAi.selectOpenAiModel')?.();
  assert.equal(optionsSeen.at(-1)?.[0]?.label, 'gpt-4.1');

  HOST.config['hoverAi']['openAiModel'] = 'gpt-manual';
  HOST.configListeners.at(-1)?.({ affectsConfiguration: (key: string) => key === 'hoverAi' || key === 'hoverAi.openAiModel' });
  await tick();
  assert.equal(context.globalState.get('hoverAi.openAiModelSelection'), undefined);
});

test('普通选区自动讲解，提交比较的红绿选区只引用当前提交', async (t) => {
  freshHost();
  const ext = await loadExtension();
  t.after(() => ext.deactivate());
  const repo = mkdtempSync(join(tmpdir(), 'hover-ai-selection-history-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test Author');
  git('config', 'user.email', 'test@example.test');
  const location = join(repo, 'run.cpp');
  const code = (retry: number) => `bool run() {\n  int retry = ${retry};\n  while (retry--) tryAgain();\n}\n`;
  writeFileSync(location, code(1));
  git('add', 'run.cpp');
  git('commit', '-qm', 'Initial implementation');
  const initialHash = git('rev-parse', 'HEAD');
  writeFileSync(location, code(3));
  git('commit', '-qam', 'Allow two extra retries', '-m', 'Recover from transient failures.');
  const changedHash = git('rev-parse', 'HEAD');
  const after = createDemoDocument(HOST.api, location, code(3));
  const baseGetText = after.getText.bind(after);
  const selected = '  int retry = 3;\n  while (retry--) tryAgain();\n';
  after.getText = (range) => range === undefined ? baseGetText() : selected;
  type SelectionEvent = { textEditor: unknown; selections: unknown[]; kind: number };
  let selectionChanged: ((event: SelectionEvent) => void) | undefined;
  const window = HOST.api['window'] as {
    activeTextEditor: unknown;
    tabGroups?: { activeTabGroup: { activeTab?: { input: unknown; label?: string } } };
    createStatusBarItem(): { text: string };
    onDidChangeTextEditorSelection?: (listener: (event: SelectionEvent) => void) => { dispose(): void };
  };
  const statusItem = window.createStatusBarItem();
  t.mock.method(window, 'createStatusBarItem', () => statusItem);
  const selection = {
    isEmpty: false, start: { line: 1, character: 0 }, end: { line: 3, character: 0 },
    isEqual(other: unknown) { return this === other; },
  };
  const editor = { document: after, selection };
  window.activeTextEditor = editor;
  window.tabGroups = { activeTabGroup: {} };
  window.onDidChangeTextEditorSelection = (listener) => {
    selectionChanged = listener;
    return { dispose() {} };
  };
  t.after(() => {
    delete window.tabGroups;
    delete window.onDidChangeTextEditorSelection;
    window.activeTextEditor = undefined;
  });
  HOST.secrets.set('hoverAi.token', 'fixture-analysis');
  const prompts: { kind: string; historySide?: string; material: string; context?: { before: string[]; after: string[] }; commits?: { hash: string; message: string; patch: string }[] }[] = [];
  let historyModelUnavailable = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/models')) return new Response('Model list unavailable', { status: 503 });
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer fixture-analysis');
    const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
    const input = JSON.parse(body.messages[1]?.content ?? '{}') as (typeof prompts)[number];
    prompts.push(input);
    if (input.kind === 'history' && historyModelUnavailable) return new Response('Unavailable', { status: 400 });
    return Response.json({
      choices: [{ message: { content: JSON.stringify(input.kind === 'selection' ? {
        summary: '解释重试循环', steps: [{ start: 2, end: 3, explanation: '最多重试三次' }],
        variables: [{ name: 'retry', purpose: '剩余重试次数' }],
      } : {
        what: '重试次数发生变化',
        behavior: '执行过程', impact: '影响',
      }) }, finish_reason: 'stop' }],
    });
  });

  await ext.activate(HOST.createContext());
  for (let i = 0; !statusItem.text.includes('连接待确认') && i < 20; ++i) await tick(20);
  assert.match(statusItem.text, /连接待确认/);
  const registration = HOST.webviewRegistrations.findLast((entry) => entry.viewType === 'hoverAi-panel');
  assert.ok(registration);
  let receive: ((raw: unknown) => void) | undefined;
  let result: { kind: string; status: string; reading?: { summary: string }; sections?: { what: string }; commits?: { hash: string; message: string }[] } | undefined;
  const focusPolicies: boolean[] = [];
  registration.provider.resolveWebviewView({
    visible: true,
    show(preserveFocus: boolean) { focusPolicies.push(preserveFocus); },
    onDidDispose() { return { dispose() {} }; },
    webview: {
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: UriLike) => uri,
      onDidReceiveMessage(listener: (raw: unknown) => void) { receive = listener; return { dispose() {} }; },
      async postMessage(message: { type: string; payload?: { codeAnalysis?: typeof result } }) {
        if (message.type === 'state') result = message.payload?.codeAnalysis;
        return true;
      },
    },
  }, {}, createCancellationToken());
  receive?.({ type: 'ready' });
  const select = HOST.commands.get('hoverAi.explainSymbol');
  const history = HOST.commands.get('hoverAi.explainSelectionHistory');
  assert.ok(select && history);
  assert.ok(selectionChanged);
  const initialSelection = { ...selection, end: { line: 2, character: 0 } };
  editor.selection = initialSelection;
  selectionChanged({ textEditor: editor, selections: [initialSelection], kind: 2 });
  editor.selection = selection;
  selectionChanged({ textEditor: editor, selections: [selection], kind: 2 });
  assert.equal(prompts.length, 0, '拖选期间不发请求');
  for (let i = 0; result?.status !== 'ready' && i < 50; ++i) await tick(20);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]?.material, selected);
  assert.equal(result?.reading?.summary, '解释重试循环');
  assert.match(statusItem.text, /就绪/, '实际生成成功后更新共享连接状态');
  assert.equal(prompts[0]?.context?.before[0], 'bool run() {');
  assert.deepEqual(focusPolicies, [true]);

  await select();
  assert.equal(prompts[1]?.material, selected);
  assert.equal(result?.reading?.summary, '解释重试循环');

  await history();
  assert.equal(prompts.length, 2, '普通编辑器选区不会按历史提交解释');
  const revision = (ref: string, retry: number) => {
    const document = createDemoDocument(HOST.api, location, code(retry));
    document.uri = { ...document.uri, scheme: 'git', query: JSON.stringify({ path: location, ref }), toString: () => `git:${location}?${ref}` };
    document.getText = () => `  int retry = ${retry};\n  while (retry--) tryAgain();\n`;
    return document;
  };
  const historicalAfter = { document: revision(changedHash, 3), selection };
  const historicalBefore = { document: revision(initialHash, 1), selection };
  window.tabGroups.activeTabGroup.activeTab = { input: undefined, label: `${changedHash.slice(0, 8)} - Allow two extra retries (1 file)` };
  window.activeTextEditor = historicalAfter;
  selectionChanged({ textEditor: historicalAfter, selections: [selection], kind: 2 });
  for (let i = 0; prompts.length < 3 && i < 100; ++i) await tick(20);
  for (let i = 0; result?.kind !== 'history' || result.status !== 'ready'; ++i) {
    if (i >= 50) break;
    await tick(20);
  }
  assert.equal(prompts[2]?.kind, 'history');
  assert.equal(prompts[2]?.historySide, 'after');
  assert.equal(prompts[2]?.material, selected);
  const commits = prompts[2]?.commits;
  assert.deepEqual(commits?.map((commit) => commit.hash), [changedHash]);
  assert.match(commits?.find((commit) => commit.hash === changedHash)?.message ?? '', /Recover from transient failures/);
  assert.match(commits?.find((commit) => commit.hash === changedHash)?.patch ?? '', /\+  int retry = 3;/);
  assert.equal(result?.sections?.what, '重试次数发生变化');
  assert.ok(result?.commits?.some((commit) => commit.hash === changedHash));

  historyModelUnavailable = true;
  window.activeTextEditor = historicalBefore;
  selectionChanged({ textEditor: historicalBefore, selections: [selection], kind: 3 });
  await history();
  assert.equal(prompts[3]?.historySide, 'before');
  assert.match(prompts[3]?.commits?.[0]?.patch ?? '', /-  int retry = 1;/);
  assert.equal(result?.status, 'ready');
  assert.ok(result?.commits?.some((commit) => commit.hash === changedHash), 'AI 连接失败时仍显示 Git 提交');
});

test('C++ 调用关系区分调用点和真定义，过滤其他 CMake 项目的同名函数', async (t) => {
  freshHost();
  t.after(installFetchTrap());
  const ext = await loadExtension();
  t.after(() => ext.deactivate());
  const source = 'bool Application::init() { auto reference = &draw; return draw(); }';
  const target = createDemoDocument(HOST.api, '/study/04/application/application.cpp', source);
  const caller = createDemoDocument(HOST.api, '/study/04/main.cpp');
  const other = createDemoDocument(HOST.api, '/study/05/main.cpp');
  const declaration = createDemoDocument(HOST.api, '/study/04/application/renderer.hpp', 'bool draw();');
  const definition = createDemoDocument(HOST.api, '/study/04/application/renderer.cpp', 'bool draw() { return true; }');
  const unrelatedDefinition = createDemoDocument(HOST.api, '/study/05/application/renderer.cpp', 'bool draw() { return false; }');
  const Uri = HOST.api['Uri'] as { file(path: string): UriLike };
  const workspace = HOST.api['workspace'] as {
    textDocuments: FakeDocument[];
    getWorkspaceFolder(uri: UriLike): { uri: UriLike } | undefined;
    openTextDocument(uri: UriLike): Promise<unknown>;
    fs: { readFile?: (uri: UriLike) => Promise<Buffer> };
  };
  workspace.textDocuments.push(target);
  t.after(() => { workspace.textDocuments.length = 0; });
  t.mock.method(workspace, 'getWorkspaceFolder', () => ({ uri: Uri.file('/study') }));
  workspace.fs.readFile = async (uri) => {
    const file = uri.fsPath.replace(/\\/g, '/');
    if (file.endsWith('/04/application/CMakeLists.txt')) return Buffer.from('add_library(app application.cpp)');
    if (file.endsWith('/04/CMakeLists.txt')) return Buffer.from('project(opengl_study_04)');
    throw new Error('no CMake file');
  };
  t.after(() => { delete workspace.fs.readFile; });
  const window = HOST.api['window'] as { activeTextEditor: unknown; showTextDocument(...args: unknown[]): Promise<unknown> };
  window.activeTextEditor = { document: target, selection: { active: { line: 0, character: source.indexOf('init') + 1 } } };
  t.after(() => { window.activeTextEditor = undefined; });
  function rangeAt(line: number, character: number) {
    const range = {
      start: { line, character }, end: { line, character: character + 4 },
      isEqual: (otherRange: unknown) => otherRange === range,
    };
    return range;
  }
  const calledRange = rangeAt(336, 16);
  const outgoingRange = rangeAt(0, source.lastIndexOf('draw'));
  const referenceRange = rangeAt(0, source.indexOf('draw'));
  const nameRange = rangeAt(0, 5);
  const commands = HOST.api['commands'] as { executeCommand(id: string, ...args: unknown[]): Promise<unknown> };
  t.mock.method(commands, 'executeCommand', async (id: string, ...args: unknown[]) => {
    if (id === 'vscode.prepareCallHierarchy') {
      assert.equal(args[0], target.uri);
      const character = (args[1] as { character: number }).character;
      if (character === source.lastIndexOf('draw')) {
        return [{ name: 'draw', uri: declaration.uri, selectionRange: nameRange }];
      }
      assert.equal(character, source.indexOf('init'));
      return [{ uri: target.uri, range: { contains: () => true } }];
    }
    if (id === 'vscode.provideIncomingCalls') return [
      { from: { name: 'main', uri: other.uri }, fromRanges: [{ start: { line: 341, character: 16 } }] },
      { from: { name: 'main', uri: caller.uri }, fromRanges: [calledRange, calledRange] },
    ];
    if (id === 'vscode.provideOutgoingCalls') return [
      { to: { name: 'draw', uri: unrelatedDefinition.uri, selectionRange: nameRange }, fromRanges: [outgoingRange] },
      { to: { name: 'draw', uri: declaration.uri, selectionRange: nameRange }, fromRanges: [outgoingRange, referenceRange, rangeAt(5, 16)] },
    ];
    if (id === 'vscode.executeDefinitionProvider') {
      assert.equal(args[0], target.uri);
      assert.equal(args[1], outgoingRange.start);
      return [
        { uri: unrelatedDefinition.uri, range: nameRange },
        { uri: declaration.uri, range: nameRange },
        { targetUri: definition.uri, targetRange: rangeAt(0, 0), targetSelectionRange: nameRange },
      ];
    }
    return undefined;
  });
  const open = t.mock.method(workspace, 'openTextDocument', async (uri: UriLike) => {
    const document = [caller, target, declaration, definition].find((doc) => doc.uri === uri);
    assert.ok(document, `打开了非 04 章文档：${uri.toString()}`);
    return { ...document, validateRange: (range: unknown) => range };
  });
  const navigation: { file: UriLike; selection: unknown }[] = [];
  t.mock.method(window, 'showTextDocument', async (doc: FakeDocument, options: { selection: unknown }) => {
    navigation.push({ file: doc.uri, selection: options.selection });
    return { revealRange: () => {} };
  });
  await ext.activate(HOST.createContext());
  const registration = HOST.webviewRegistrations.findLast((entry) => entry.viewType === 'hoverAi-panel');
  assert.ok(registration);
  let receive: ((raw: unknown) => void) | undefined;
  type Result = { kind: string; groups: { sites: { id: string; label: string }[]; definitionId?: string }[] };
  let panelState: { incomingCalls?: Result; outgoingCalls?: Result } | undefined;
  registration.provider.resolveWebviewView({
    visible: true,
    show() {},
    onDidDispose() { return { dispose() {} }; },
    webview: {
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: UriLike) => uri,
      onDidReceiveMessage(listener: (raw: unknown) => void) { receive = listener; return { dispose() {} }; },
      async postMessage(message: { type: string; payload?: typeof panelState }) {
        if (message.type === 'state') panelState = message.payload;
        return true;
      },
    },
  }, {}, createCancellationToken());
  receive?.({ type: 'ready' });
  const showRelations = HOST.commands.get('hoverAi.showRelations');
  assert.ok(showRelations);
  await showRelations();
  const sites = panelState?.incomingCalls?.groups.flatMap((group) => group.sites) ?? [];
  assert.deepEqual(sites.map((site) => site.label), ['04/main.cpp:337']);
  const openCount = open.mock.callCount();
  receive?.({ type: 'jump-to-call', id: 'not-issued-by-host' });
  assert.equal(open.mock.callCount(), openCount);
  receive?.({ type: 'jump-to-call', id: sites[0]?.id });
  await tick();
  const [callee, duplicate] = panelState?.outgoingCalls?.groups ?? [];
  assert.equal(duplicate, undefined, '05 章同名函数不得出现在被调函数列表');
  assert.deepEqual(callee?.sites.map((site) => site.label), ['04/application/application.cpp:1']);
  receive?.({ type: 'jump-to-call', id: callee?.sites[0]?.id });
  await tick();
  receive?.({ type: 'jump-to-call', id: callee?.definitionId });
  await tick(100);
  assert.deepEqual(navigation, [
    { file: caller.uri, selection: calledRange },
    { file: target.uri, selection: outgoingRange },
    { file: definition.uri, selection: nameRange },
  ]);
  assert.deepEqual(fetchCalls, [], '查调用者无需发模型请求');
});

test('hoverAi.enabled === false：不注册 HoverProvider、不注册 WebviewViewProvider（03 §6 C-7 / 裁定 A）', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();
  HOST.config['hoverAi'] = { enabled: false };

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);

  const hoverCount = HOST.hoverRegistrations.length;
  const webviewCount = HOST.webviewRegistrations.length;
  const commandCount = HOST.commands.size;
  ext.deactivate();

  assert.equal(hoverCount, 0, `enabled=false 时不得注册 HoverProvider，实际注册了 ${hoverCount} 个`);
  assert.equal(webviewCount, 0, `enabled=false 时不得注册 WebviewViewProvider（裁定 A），实际 ${webviewCount} 个`);
  assert.ok(commandCount >= 18, 'enabled=false 时命令仍必须全部注册（03 §1.3 第 2 步）');
});

test('enabled 从 false 改成 true：配置事件触发后补上 HoverProvider 与 WebviewViewProvider 注册', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();
  HOST.config['hoverAi'] = { enabled: false };

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);

  assert.equal(HOST.hoverRegistrations.length, 0, '前置条件：false 时没有 hover 注册');
  assert.equal(HOST.webviewRegistrations.length, 0, '前置条件：false 时没有 webview 注册');
  assert.equal(HOST.configListeners.length, 1, 'activate 必须订阅 onDidChangeConfiguration');

  // 模拟用户勾上开关：改配置后宿主派发一次 hoverAi 的配置变更事件。
  HOST.config['hoverAi'] = { enabled: true };
  const listener = HOST.configListeners[0];
  assert.ok(listener, '配置监听器必须存在');
  listener({ affectsConfiguration: (section: string) => section === 'hoverAi' });
  await tick();

  const hoverCount = HOST.hoverRegistrations.length;
  const webviewCount = HOST.webviewRegistrations.length;
  ext.deactivate();

  assert.ok(hoverCount >= 2, `补注册后应有两个 HoverProvider（符号块 + 内容块），实际 ${hoverCount}`);
  assert.equal(webviewCount, 1, `补注册后应有一个 WebviewViewProvider，实际 ${webviewCount}`);
  assert.deepEqual(HOST.webviewRegistrations.map((entry) => entry.viewType), ['hoverAi-panel']);
});

test('HoverProvider 可从真实注册表取到：对 .cpp 文档 provideHover 返回非空 Hover（离线路径，零网络）', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();

  const ext = await loadExtension();
  // 这一组断言钉的是**两个 provider 的累加契约**（03 §2.3）：同一位置各自返回、
  // 共用同一个 range。但极简悬停（`hoverAi.hoverCompact`，默认开）下符号块会主动
  // 让位（见 `hover.ts` 的 `symbolProvider`），那时只剩内容块，累加语义无从检验。
  // 所以这里显式关掉极简模式——被钉住的是两种形态共用的注册与 range 契约，
  // 极简形态本身由 `hover-compact.test.ts` 逐条覆盖。
  HOST.config['hoverAi'] = { hoverCompact: false };
  const context = HOST.createContext();
  await ext.activate(context);
  // 等探针落定：无令牌时 hasTokenFlag 变 false，悬停走 offline 分支。
  await tick();

  const document = createDemoDocument(HOST.api);
  const docBag = (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments;
  docBag.push(document);

  const Position = HOST.api['Position'] as new (line: number, character: number) => { line: number; character: number };
  // 第 5 行（0-based 4）的 log_write
  const position = new Position(4, 7);

  assert.equal(HOST.hoverRegistrations.length, 2, '启用时应注册两个 HoverProvider（符号块 + 内容块）');
  const symbolProvider = HOST.hoverRegistrations[0]?.provider;
  const contentProvider = HOST.hoverRegistrations[1]?.provider;
  assert.ok(symbolProvider, '注册表里必须有符号块 provider');
  assert.ok(contentProvider, '注册表里必须有内容块 provider');

  // 两个 provider 必须用同一个选择器（03 §2.1），否则块顺序会抖。
  const selectors = HOST.hoverRegistrations.map((r) => JSON.stringify(r.selector));
  assert.equal(selectors[0], selectors[1], '符号块与内容块必须用同一选择器');
  assert.deepEqual(
    JSON.parse(selectors[0] as string),
    [{ language: 'cpp' }, { language: 'c' }],
    '选择器必须来自 hoverAi.enabledLanguages 的默认值（cpp, c）',
  );

  const token = createCancellationToken();
  const symbolHover = symbolProvider.provideHover(document, position, token);
  const contentHover = await contentProvider.provideHover(document, position, token);

  ext.deactivate();

  assert.ok(symbolHover, '符号块 provider 应返回非空 Hover');
  assert.ok(contentHover, '内容块 provider 应返回非空 Hover（无令牌时是离线提示块）');
  const hover = contentHover as { contents: { value: string }[]; range?: unknown };
  assert.ok(Array.isArray(hover.contents), 'Hover.contents 必须是数组');
  const text = hover.contents.map((c) => c.value).join('\n');
  assert.ok(text.length > 0, 'Hover 内容不得为空');
  assert.ok(hover.range !== undefined, 'Hover 必须带 range（两个 provider 共用同一 wordRange）');

  // 证明走的是**离线 / 未配置令牌**分支，而不是「随便返回了一个空壳 Hover」：
  // 无令牌时 decide() 应落到 offline，文案是 03 §6.1 的那句引导。
  assert.ok(text.includes('log_write'), `Hover 标题必须含光标处符号名，实际：${text}`);
  assert.ok(
    text.includes('尚未配置 AI 连接'),
    `Hover 必须给出离线引导文案（未走网络但也不是空白），实际：${text}`,
  );

  // 两个 provider 的 range 必须逐字符相同（03 §2.3），否则微移鼠标会让后到的块被过滤。
  const symbolRange = (symbolHover as { range?: { start: { line: number; character: number }; end: { line: number; character: number } } }).range;
  const contentRange = (hover as { range?: { start: { line: number; character: number }; end: { line: number; character: number } } }).range;
  assert.ok(symbolRange && contentRange, '两个 provider 都必须带 range');
  assert.deepEqual(contentRange, symbolRange, '符号块与内容块的 range 必须完全相同');

  assert.equal(fetchCalls.length, 0, `离线路径不得访问网络，实际发起了：${fetchCalls.join(', ')}`);
});

test('极简悬停（默认）：符号块让位，悬停只剩内容块，总计 3 行正文', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  await tick();

  const document = createDemoDocument(HOST.api);
  const docBag = (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments;
  docBag.push(document);

  const Position = HOST.api['Position'] as new (line: number, character: number) => { line: number; character: number };
  const position = new Position(4, 7);
  const token = createCancellationToken();

  const symbolProvider = HOST.hoverRegistrations[0]?.provider;
  const contentProvider = HOST.hoverRegistrations[1]?.provider;
  assert.ok(symbolProvider);
  assert.ok(contentProvider);

  // 让位：符号块返回 undefined。VS Code 的累加语义下，它若仍返回三行，
  // 用户看到的就是「符号块 3 行 + 极简卡 3 行」，标题与位置各重复一遍。
  // 断言用 `?? null` 兼容「返回 undefined」与「同步返回空值」两种写法。
  const symbolHover = symbolProvider.provideHover(document, position, token);
  assert.equal(await symbolHover ?? null, null, '极简模式下符号块必须让位（返回 undefined）');

  const contentHover = await contentProvider.provideHover(document, position, token);
  const hover = contentHover as { contents: { value: string }[] } | undefined;
  assert.ok(hover, '内容块仍必须返回');
  const text = hover.contents.map((entry) => entry.value).join('\n');
  // 离线块必须自包含（03 §6.1）：让位后它是悬停里唯一的一块，不能是空白。
  assert.ok(text.includes('log_write'), `离线块必须仍带符号名，实际：${text}`);

  ext.deactivate();
});

test('WebviewViewProvider.resolveWebviewView 不抛，ready 后 postMessage 的初始消息结构合法', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);

  const registration = HOST.webviewRegistrations[0];
  assert.ok(registration, '启用时必须注册 WebviewViewProvider');
  assert.equal(registration.viewType, 'hoverAi-panel', 'viewType 必须与 package.json 的 views id 逐字符一致');

  const posted: unknown[] = [];
  let receive: ((raw: unknown) => void) | undefined;
  const webview = {
    options: undefined as unknown,
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri(uri: UriLike) {
      // 注意：真实宿主返回带 vscode-resource 方案与随机 authority 的 URI；
      // 假宿主只回显原 URI。路径解析本身不被覆盖（见报告）。
      return uri;
    },
    postMessage(message: unknown) {
      posted.push(message);
      return Promise.resolve(true);
    },
    onDidReceiveMessage(cb: (raw: unknown) => void) {
      receive = cb;
      return { dispose(): void {} };
    },
  };
  const view = {
    webview,
    visible: true,
    show(): void {},
    onDidDispose() {
      return { dispose(): void {} };
    },
  };

  let resolveError: unknown = null;
  try {
    registration.provider.resolveWebviewView(view, {}, createCancellationToken());
  } catch (err) {
    resolveError = err;
  }

  const html = webview.html;
  // 模拟 webview 脚本加载完发来 ready 握手，触发 pendingState flush。
  receive?.({ type: 'ready' });
  await tick(0);

  ext.deactivate();

  assert.equal(resolveError, null, `resolveWebviewView 不得抛错：${String(resolveError)}`);
  assert.ok(html.includes('Content-Security-Policy'), 'webview HTML 必须带 CSP');
  assert.ok(html.includes('panel.css') && html.includes('panel.js'), 'webview HTML 必须引用 media/panel.*');
  assert.ok(posted.length >= 1, 'ready 握手后必须 postMessage 至少一条初始消息');

  const first = posted[0] as { type?: unknown; payload?: unknown };
  assert.equal(typeof first.type, 'string', '初始消息必须有字符串 type 字段');
  assert.equal(first.type, 'state', '握手后的第一条消息应是整份 state');
  // JSON 可序列化：prompt / state 里不能混进函数、循环引用、BigInt。
  const serialized = JSON.stringify(first);
  assert.ok(serialized.length > 0, '初始消息必须 JSON 可序列化');
  const roundTrip = JSON.parse(serialized) as { type: string };
  assert.equal(roundTrip.type, 'state', '序列化往返后 type 必须保持');
  assert.ok(first.payload !== undefined, 'state 消息必须带 payload');
});

/**
 * `hoverAi.openPanel` 必须**并发**发起四层，而不是逐层 await。
 *
 * 缺陷：旧实现是
 *   `await showSymbol(autoLayer:'L0')` → `await retry('L1')` → `await retry('L2')` → …，
 * 而 `requestLayer` 会等到该层请求真正完成或超时才返回（面板上限 8s）。于是 L1 必须
 * 等 L0 整个跑完才发得出去，最坏 L0+L1 各 8s = 16s。用户体感是「点开面板后『在这里的
 * 角色』迟迟不动」。
 *
 * 为什么这一条必须**端到端**（跑 `dist/extension.js`，而不是只测 `PanelController`）：
 * 串行是 `extension.ts` 里 `openPanel` 这一块的写法造成的，`PanelController` 本身完全
 * 支持并发。只测控制器的话，把 `openPanel` 改回逐层 await 测试照样绿——那就不算守住了
 * 这个缺陷。这里通过真实的命令钩子驱动，观察真实 `fetch` 的时序。
 *
 * 断言方式：网关 `fetch` 被替换成一个「先记账、但**不结算**」的桩。四层并发发起时，
 * L0 与 L1 的两条 `/v1/chat/completions` 都会在**任何一条被结算之前**到达；串行实现下
 * 第二条（L1）在 L0 结算前根本不会发出。用 `max_tokens` 区分层：L0=66、L1=158
 * （`core/config.ts` 的 `layerMaxTokens`，`client.effectiveMaxTokens` 取 min(cap=800)）。
 *
 * L2/L3 走 `extension.ts` 的 `unsupported` 分支、不碰网络，所以「同时在飞」只对 L0/L1
 * 可观察；但它们的发起同样在同一个循环里，L0/L1 并发成立即证明四层不再互相阻塞。
 */
test('openPanel：四层并发发起——L1 的网关请求在 L0 结算之前就已发出', async (t) => {
  freshHost();
  // 有令牌才会真的走到网关（无令牌时 `createHoverExplainer` 直接返回空内容，
  // 两条请求都不会发出，测试会变成空转）。
  HOST.secrets.set('hoverAi.token', 'test-token');

  /** 一条挂起的网关请求；`settle` 之后才返回响应体。 */
  interface PendingChat {
    layer: 'L0' | 'L1';
    /** 到达套接字的时刻（`Date.now()`），只用于日志与失败信息，不做时序比较。 */
    at: number;
    settle(payload: unknown): void;
    resolved: boolean;
  }
  const chats: PendingChat[] = [];
  let probeCalls = 0;

  const okResponse = (body: unknown): unknown => ({
    ok: true,
    status: 200,
    async text(): Promise<string> {
      return JSON.stringify(body);
    },
    async json(): Promise<unknown> {
      return body;
    },
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    // 激活时的网关探测（`listModels`）直接放通：本用例只关心面板的聊天请求。
    if (url.endsWith('/v1/models')) {
      probeCalls += 1;
      return Promise.resolve(okResponse({ data: [{ id: 'fake-model' }] }));
    }
    if (!url.endsWith('/v1/chat/completions')) {
      throw new Error(`本用例只允许 /v1/models 与 /v1/chat/completions，实际：${url}`);
    }
    const raw = typeof init?.body === 'string' ? init.body : '{}';
    const maxTokens = (JSON.parse(raw) as { max_tokens?: number }).max_tokens;
    // 判层只认客户端实际注入的 max_tokens：这样断言的是「真的发了两条不同层的请求」，
    // 而不是我们自己在桩里贴的标签。
    const layer = maxTokens === 66 ? 'L0' : maxTokens === 158 ? 'L1' : null;
    assert.ok(layer !== null, `未知的 max_tokens=${String(maxTokens)}，无法判定层号`);
    return new Promise<unknown>((resolve) => {
      chats.push({
        layer,
        at: Date.now(),
        resolved: false,
        settle(payload: unknown) {
          if (this.resolved) return;
          this.resolved = true;
          resolve(okResponse(payload));
        },
      });
    });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);

  // 面板先真实 resolve 一次并 ready：这样 `showSymbol` 不必走 `<viewId>.focus`，
  // 且后续每次 `pushState` 都能被观察到。
  const registration = HOST.webviewRegistrations[0];
  assert.ok(registration, '启用时必须注册 WebviewViewProvider');
  const posted: { type?: string; payload?: unknown }[] = [];
  let receive: ((raw: unknown) => void) | undefined;
  const webview = {
    options: undefined as unknown,
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri(uri: UriLike) {
      return uri;
    },
    postMessage(message: { type?: string; payload?: unknown }) {
      posted.push(message);
      return Promise.resolve(true);
    },
    onDidReceiveMessage(cb: (raw: unknown) => void) {
      receive = cb;
      return { dispose(): void {} };
    },
  };
  const view = {
    webview,
    visible: true,
    show(): void {},
    onDidDispose() {
      return { dispose(): void {} };
    },
  };
  registration.provider.resolveWebviewView(view, {}, createCancellationToken());
  receive?.({ type: 'ready' });
  await tick(0);

  // 光标放在 `log_write` 上，让 `hoverAi.openPanel` 取到符号。
  const document = createDemoDocument(HOST.api);
  const docBag = (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments;
  docBag.push(document);
  const Position = HOST.api['Position'] as new (line: number, character: number) => unknown;
  (HOST.api['window'] as Record<string, unknown>)['activeTextEditor'] = {
    document,
    selection: { active: new Position(4, 7) },
  };
  await tick();

  const handler = HOST.commands.get('hoverAi.openPanel');
  assert.ok(handler !== undefined, 'hoverAi.openPanel 必须已注册');
  // **不 await**：命令体在 `showSymbol` 之后只是「发起」四层，本身不等结果。
  void handler();

  // 等两条请求到达。给足余量（串行实现下第二条永远不会到，最终由下面的断言报错，
  // 不会在这里空等：超时后 `chats` 保持 1 条，断言直接失败）。
  const deadline = Date.now() + 3000;
  while (chats.length < 2 && Date.now() < deadline) {
    await tick(20);
  }

  const layersSeen = chats.map((c) => c.layer);
  assert.deepEqual(
    layersSeen.slice(0, 2),
    ['L0', 'L1'],
    `四层必须并发发起：在 L0 结算之前 L1 就应发出。实际到达的请求：${JSON.stringify(layersSeen)}`
  );
  // 核心断言：两条都还没结算——即「同时在飞」，而不是 L0 完成后才发 L1。
  assert.deepEqual(
    chats.slice(0, 2).map((c) => c.resolved),
    [false, false],
    'L1 请求必须发生在 L0 结算之前（两者同时在飞）；串行实现下此时只会有一条请求'
  );

  // 结算两条请求，确认四层最终都落到面板上（并发没有把结果弄丢）。
  for (const chat of chats) {
    if (chat.layer === 'L0') {
      chat.settle({
        choices: [{ message: { content: JSON.stringify({ text: '记录一行日志并累加计数', terms: [] }) }, finish_reason: 'stop' }],
        usage: {},
        model: 'fake-model',
      });
    } else {
      chat.settle({
        choices: [
          {
            message: { content: JSON.stringify({ what: '把消息写到标准输出', why: '让调用者能看到运行痕迹', terms: [] }) },
            finish_reason: 'stop',
          },
        ],
        usage: {},
        model: 'fake-model',
      });
    }
  }
  await tick(100);

  const latest = [...posted].reverse().find((m) => m.type === 'state');
  assert.ok(latest !== undefined, '结算后必须推送新的 state');
  const layers = (latest.payload as { layers?: Record<string, { kind?: string; text?: string }> }).layers;
  assert.ok(layers !== undefined, 'state 必须带 layers');
  assert.equal(layers['L0']?.kind, 'content', `L0 应拿到内容，实际：${JSON.stringify(layers['L0'])}`);
  assert.equal(layers['L1']?.kind, 'content', `L1 应拿到内容，实际：${JSON.stringify(layers['L1'])}`);
  assert.ok(probeCalls >= 1, '前置条件：激活时应探测过一次网关');

  ext.deactivate();
});

/**
 * `hoverAi.openEditorPanel`：编辑器区面板真的被创建，且不预请求 L2/L3。
 *
 * 这条必须端到端（跑 `dist/extension.js`）：编辑器面板的创建只发生在命令钩子里，
 * 而「打开时只请求 L0/L1」是 `EditorPanelController.showSymbol` 的取舍，
 * 命令层与控制器各占一半。只测控制器时，命令若把它接到 `explainDeeper` 之类的
 * 路径上去，测试照样绿。
 *
 * 断言方式与上面的 `openPanel` 用例相同：`fetch` 换成记账桩，用 `max_tokens`
 * 区分层。打开后只允许出现 L0（66）与 L1（158）两条请求。
 */
test('openEditorPanel：创建 ViewColumn.Beside 的编辑器面板，且只请求 L0/L1（不预请求）', async (t) => {
  freshHost();
  HOST.secrets.set('hoverAi.token', 'test-token');

  const layers: ('L0' | 'L1' | 'other')[] = [];
  const okResponse = (body: unknown): unknown => ({
    ok: true,
    status: 200,
    async text(): Promise<string> {
      return JSON.stringify(body);
    },
    async json(): Promise<unknown> {
      return body;
    },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: { body?: unknown }) => {
    const url = String(input);
    if (url.endsWith('/v1/models')) {
      return Promise.resolve(okResponse({ data: [{ id: 'fake-model' }] }));
    }
    if (!url.endsWith('/v1/chat/completions')) throw new Error(`只允许 /v1/models 与 /v1/chat/completions，实际：${url}`);
    const raw = typeof init?.body === 'string' ? init.body : '{}';
    const maxTokens = (JSON.parse(raw) as { max_tokens?: number }).max_tokens;
    layers.push(maxTokens === 66 ? 'L0' : maxTokens === 158 ? 'L1' : 'other');
    const body = maxTokens === 66
      ? { text: '记录一行日志并累加计数', terms: [] }
      : { what: '把消息写到标准输出', why: '让调用者能看到运行痕迹', terms: [] };
    return Promise.resolve(okResponse({ choices: [{ message: { content: JSON.stringify(body) }, finish_reason: 'stop' }], usage: {}, model: 'fake-model' }));
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  await tick();

  const document = createDemoDocument(HOST.api);
  const docBag = (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments;
  docBag.push(document);
  const Position = HOST.api['Position'] as new (line: number, character: number) => unknown;
  (HOST.api['window'] as Record<string, unknown>)['activeTextEditor'] = {
    document,
    selection: { active: new Position(4, 7) },
  };
  await tick();

  const handler = HOST.commands.get('hoverAi.openEditorPanel');
  assert.ok(handler !== undefined, 'hoverAi.openEditorPanel 必须已注册');
  await handler();
  const deadline = Date.now() + 3000;
  while (layers.length < 2 && Date.now() < deadline) await tick(20);
  await tick(50);

  assert.equal(HOST.webviewPanels.length, 1, '应创建且只创建一个编辑器区面板');
  const created = HOST.webviewPanels[0]!;
  assert.equal(created.viewType, 'hoverAi-panel-editor');
  assert.deepEqual(created.showOptions, { viewColumn: -2, preserveFocus: true }, '必须开在 ViewColumn.Beside 且不抢焦点');
  assert.match((created.panel.webview as { html: string }).html, /data-mode="editor"/);
  assert.deepEqual(
    layers.slice().sort(),
    ['L0', 'L1'],
    `打开编辑器面板只应请求 L0/L1，实际：${JSON.stringify(layers)}`,
  );

  ext.deactivate();
  assert.equal(created.panel.disposed, true, '扩展停用必须收掉编辑器区面板（否则留下一块仍能发消息的 webview）');
});

test('openEditorPanel：命令再点一次同一符号复用面板，不新建第二个', async (t) => {
  freshHost();
  HOST.secrets.set('hoverAi.token', 'test-token');
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  await tick();

  const document = createDemoDocument(HOST.api);
  const docBag = (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments;
  docBag.push(document);
  const Position = HOST.api['Position'] as new (line: number, character: number) => unknown;
  (HOST.api['window'] as Record<string, unknown>)['activeTextEditor'] = {
    document,
    selection: { active: new Position(4, 7) },
  };
  await tick();

  const handler = HOST.commands.get('hoverAi.openEditorPanel');
  assert.ok(handler !== undefined);
  await handler();
  await handler();
  await tick(50);

  assert.equal(HOST.webviewPanels.length, 1, '同一符号连续点两次只能有一个编辑器面板');
  const created = HOST.webviewPanels[0]!;
  assert.ok(created.panel.revealCalls.length >= 1, '复用时应 reveal 已有面板');

  ext.deactivate();
});

test('deactivate：同步完成（不返回 thenable），且 context.subscriptions 的 Disposable 全部可 dispose 并置为已释放', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);

  const subscriptions = context.subscriptions.slice();
  assert.ok(subscriptions.length > 0, 'subscriptions 不得为空');

  const deactivateResult = ext.deactivate();
  assert.equal(deactivateResult, undefined, 'deactivate 必须同步返回 undefined（不得返回 Promise）');
  assert.equal(
    typeof (deactivateResult as { then?: unknown } | undefined)?.then,
    'undefined',
    'deactivate 的返回值不得是 thenable',
  );

  // 真实宿主在扩展停用后会 dispose context.subscriptions；这里模拟宿主的这一步。
  // **这不是 deactivate() 的职责**（03 §1.3 末段：逐项 dispose 由宿主完成），
  // 本用例验证的是「每一项都确实可释放，且释放后状态可观察」。
  const disposableLike = subscriptions.filter(
    (item): item is DisposableLike => typeof item?.dispose === 'function',
  );
  assert.equal(disposableLike.length, subscriptions.length, 'subscriptions 里每一项都必须有 dispose()');
  for (const item of disposableLike) {
    assert.doesNotThrow(() => item.dispose(), '每个 Disposable 的 dispose 不得抛错');
    assert.doesNotThrow(() => item.dispose(), '重复 dispose 必须幂等');
  }

  assert.ok(HOST.output.disposed === true, '输出通道应被释放');
});

test('deactivate 之后可以再次 activate（宿主 Reload Window 不保证新进程）', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();

  const ext = await loadExtension();
  const first = HOST.createContext();
  await ext.activate(first);
  const firstHover = HOST.hoverRegistrations.length;
  ext.deactivate();
  for (const item of first.subscriptions) item.dispose();

  freshHost();
  const second = HOST.createContext();
  await ext.activate(second);
  const secondHover = HOST.hoverRegistrations.length;
  const secondCommands = HOST.commands.size;
  ext.deactivate();

  assert.ok(firstHover >= 2, `第一次激活应注册 hover provider，实际 ${firstHover}`);
  assert.ok(secondHover >= 2, `第二次激活应重新注册 hover provider，实际 ${secondHover}`);
  assert.ok(secondCommands >= 18, `第二次激活应重新注册全部命令，实际 ${secondCommands}`);
});

/**
 * HoverProvider 的注册 Disposable 必须进入 `context.subscriptions`，并在停用后被释放。
 *
 * 【缺口已修】本用例原先是「已知缺口」用例，断言的是**旧行为**：`registerHover` 是
 * `void`、把两个 provider 的注册合成 `stateRef.hoverRegistration` 却不返回，两个调用点
 * 都丢弃返回值，于是它从未进 `context.subscriptions`，`deactivate()` 也不释放它——
 * 每次 activate/deactivate 循环泄漏一组 provider 注册。
 *
 * 修复后 `registerHover` 返回它创建的 Disposable，两个调用点都 push 进 subscriptions；
 * `deactivate()` 另外同步兜底 dispose 一次。于是本用例断言：
 *   1. 刚激活时 hover 注册尚未被释放（前置条件，避免「假绿」于一次没注册成功）；
 *   2. **只模拟宿主清理 subscriptions、不调用 `deactivate()`**，两个 provider 的注册也
 *      必须被释放 —— 这是「它确实进了 subscriptions」的证据（deactivate 单独调用也会
 *      释放，所以只看 deactivate 后变绿，无法区分是哪条路修好的）；
 *   3. 之后再调 `deactivate()` 不抛错（同一对象被第二条路重复 dispose，必须幂等）。
 */
test('hover 注册的 Disposable 进入 subscriptions，停用后被释放（缺口已修）', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  assert.equal(HOST.hoverRegistrations.length, 2, '启用时应注册两个 HoverProvider');

  // 每个 provider 的注册都是通过 `vscode.languages.registerHoverProvider` 拿到一个
  // Disposable；`registerHover` 把它们与内容块合成一个 Disposable 后 push 进 subscriptions。
  const hoverDisposables = HOST.hoverRegistrations.map((r) => r.disposable);
  assert.deepEqual(
    hoverDisposables.filter((d) => d.disposed === true),
    [],
    '前置条件：刚激活时 hover 注册不得已被释放',
  );

  // 只模拟宿主：停用时逐项 dispose subscriptions，**不调用 ext.deactivate()**。
  assert.doesNotThrow(() => {
    for (const item of context.subscriptions) item.dispose();
  }, '宿主逐项 dispose subscriptions 不得抛错');

  assert.deepEqual(
    hoverDisposables.filter((d) => d.disposed !== true),
    [],
    'hover 注册必须随 subscriptions 一起释放（缺口已修：此前它不在 subscriptions 里，会泄漏）',
  );

  // 第二条路（deactivate 的显式兜底）对已释放的同一对象再 dispose：必须幂等。
  assert.doesNotThrow(() => ext.deactivate(), 'deactivate 对已释放的 hover 注册重复 dispose 必须幂等');
});

/**
 * **不依赖宿主清理 subscriptions**，`deactivate()` 单独也要释放 hover 注册。
 *
 * 为什么单独立一条：C-7 要求「撤销后悬停行为与未安装一致」在停用路径上成立。
 * `deactivate()` 执行 `state = null` 后句柄就丢了，所以释放必须在置 null 之前；
 * 本用例锁住这个顺序——若有人把 dispose 挪到 `state = null` 之后（或删掉），
 * 它立刻变红。做法：调用 deactivate 后**不清 subscriptions**，直接核对释放状态。
 */
test('deactivate 自身同步释放 hover 注册（不依赖宿主清理 subscriptions）', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  assert.equal(HOST.hoverRegistrations.length, 2, '启用时应注册两个 HoverProvider');

  const hoverDisposables = HOST.hoverRegistrations.map((r) => r.disposable);
  ext.deactivate();

  assert.deepEqual(
    hoverDisposables.filter((d) => d.disposed !== true),
    [],
    'deactivate 返回后 hover 注册必须已释放（同步、且发生在 state = null 之前）',
  );
  // 宿主随后照常清理 subscriptions：已释放对象再 dispose 必须幂等。
  assert.doesNotThrow(() => {
    for (const item of context.subscriptions) item.dispose();
  }, 'deactivate 已释放过的 hover 注册，宿主再 dispose 不得抛错');
  ext.deactivate();
});

/**
 * 配置变更补注册后，push 进 subscriptions 的是**新**的 Disposable，不是已 dispose 的旧对象。
 *
 * 这是修复里最容易写错的一点：补注册路径先说 `hoverRegistration?.dispose()` 再置 null，
 * 再调 `registerHover`，所以它必然新建一份。若 `registerHover` 幂等早退时返回的是
 * 旧对象（或调用点误把旧的 push 进去），上一次的 hover 注册就会永远不被释放。
 *
 * 做法：订阅列表里必须存在一个「尚未释放、且 dispose 后能释放第 2 组注册」的 Disposable。
 * 直接核对：按 registerHoverProvider 的时机分组——补注册前的两条（旧）与补注册后的两条（新）。
 * `hoverAi.enabled` 从 false 起，activate 时没有 hover 注册，第一次补注册是「从无到有」，
 * 所以这里改用「开 → 关 → 开」：关的那次旧注册被 dispose 且不再需要释放；开的那次新注册
 * 必须进 subscriptions 且仍存活。
 */
test('配置变更补注册：新注册的 Disposable 进入 subscriptions，且不是已 dispose 的旧对象', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();
  HOST.config['hoverAi'] = { enabled: false };

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  assert.equal(HOST.hoverRegistrations.length, 0, '前置条件：enabled=false 时没有 hover 注册');

  const listener = HOST.configListeners[0];
  assert.ok(listener, '配置监听器必须存在');

  // 开：补注册一组（第 1 组）。
  HOST.config['hoverAi'] = { enabled: true };
  listener({ affectsConfiguration: (section: string) => section === 'hoverAi' });
  await tick();
  assert.equal(HOST.hoverRegistrations.length, 2, '开启后应注册一组两个 HoverProvider');
  const firstGroup = HOST.hoverRegistrations.slice(0, 2).map((r) => r.disposable);

  // 关：撤销第 1 组。
  HOST.config['hoverAi'] = { enabled: false };
  listener({ affectsConfiguration: (section: string) => section === 'hoverAi' });
  await tick();
  assert.deepEqual(
    firstGroup.filter((d) => d.disposed !== true),
    [],
    '关闭开关后第 1 组注册必须被撤销',
  );

  // 再开：重建一组（第 2 组）。
  HOST.config['hoverAi'] = { enabled: true };
  listener({ affectsConfiguration: (section: string) => section === 'hoverAi' });
  await tick();
  assert.equal(HOST.hoverRegistrations.length, 4, '再次开启后应重建一组两个 HoverProvider');
  const secondGroup = HOST.hoverRegistrations.slice(2).map((r) => r.disposable);
  assert.deepEqual(
    secondGroup.filter((d) => d.disposed === true),
    [],
    '前置条件：第 2 组注册刚建、不得已释放',
  );

  // 关键：只靠宿主清理 subscriptions（不再触发任何配置事件），第 2 组也必须被释放。
  for (const item of context.subscriptions) item.dispose();
  assert.deepEqual(
    secondGroup.filter((d) => d.disposed !== true),
    [],
    '补注册产生的新 Disposable 必须进了 subscriptions；否则第 2 组会泄漏（push 了旧的已 dispose 对象时正是如此）',
  );
  ext.deactivate();
});

/* ================================================================== */
/* authMode 三通道端到端（`03` §6.1）                                  */
/* ================================================================== */

/**
 * `hoverAi.authMode = configFile` 时，令牌必须来自 `~/.config/hover-ai/config.json`，
 * 且**探测与 hover 走同一条路**。
 *
 * 为什么必须端到端：单测只能证明 `core/token-source.ts` 的分派正确；「扩展入口有没有
 * 真的把两处调用收敛到那个读取器」只有跑产物才能证明。这里断言两件事：
 *   1. 激活时的网关探测带的是配置文件里的令牌（不是 SecretStorage：它是空的）；
 *   2. hover 发起的 L0 请求也带同一个令牌——若 hover 仍直读 SecretStorage，它拿不到
 *      令牌，`decide()` 会落到 offline、**一个请求都不会发**，本用例因此变红。
 *
 * `home` 用临时目录：配置文件路径由 `os.homedir()` 派生，测试里改 `HOME`
 * （Linux 上 homedir 读它）即可把默认路径指到临时文件，不碰真实用户配置。
 */
test('authMode=configFile：探测与 hover 都使用配置文件里的令牌（不看 SecretStorage）', async (t) => {
  freshHost();
  const home = mkdtempSync(join(tmpdir(), 'hover-ai-home-'));
  const savedHome = process.env['HOME'];
  t.after(() => {
    if (savedHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = savedHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env['HOME'] = home;
  mkdirSync(join(home, '.config', 'hover-ai'), { recursive: true });
  const configPath = join(home, '.config', 'hover-ai', 'config.json');
  writeFileSync(configPath, JSON.stringify({ token: FILE_TOKEN_E2E }), 'utf8');
  chmodSync(configPath, 0o600);

  HOST.config['hoverAi'] = { authMode: 'configFile' };

  /** 记下每条请求的 Authorization 头，按路径分类。 */
  const seen: { url: string; authorization: string | undefined }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: { headers?: Record<string, string> }) => {
    const url = String(input);
    seen.push({ url, authorization: init?.headers?.['Authorization'] });
    const body = url.endsWith('/v1/models')
      ? { data: [{ id: 'fake-model' }] }
      : {
          choices: [{ message: { content: JSON.stringify({ text: '记录一行日志', terms: [] }) }, finish_reason: 'stop' }],
          usage: {},
          model: 'fake-model',
        };
    // 只实现被测客户端会碰的四个字段；断言的是请求头与路径，不是 Response 的其它语义。
    return Promise.resolve({
      ok: true,
      status: 200,
      async text(): Promise<string> {
        return JSON.stringify(body);
      },
      async json(): Promise<unknown> {
        return body;
      },
    } as unknown as Response);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  await tick();

  assert.ok(
    HOST.secrets.size === 0,
    '前置条件：SecretStorage 必须为空，否则证明不了令牌来自配置文件',
  );
  const probe = seen.find((s) => s.url.endsWith('/v1/models'));
  assert.ok(probe !== undefined, `激活后必须探测网关，实际请求：${JSON.stringify(seen)}`);
  assert.equal(
    probe.authorization,
    `Bearer ${FILE_TOKEN_E2E}`,
    '网关探测必须使用配置文件里的令牌（authMode=configFile 未生效时会因无令牌而不发请求）',
  );

  // hover 路径：与探测同一个读取器，因此也拿得到令牌并发请求。
  const document = createDemoDocument(HOST.api);
  (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments.push(document);
  const Position = HOST.api['Position'] as new (line: number, character: number) => unknown;
  const contentProvider = HOST.hoverRegistrations[1]?.provider;
  assert.ok(contentProvider, '启用时应注册内容块 provider');
  await contentProvider.provideHover(document, new Position(4, 7), createCancellationToken());
  await tick(50);

  const chat = seen.find((s) => s.url.endsWith('/v1/chat/completions'));
  assert.ok(chat !== undefined, `hover 必须发起请求（同源的读取器拿得到令牌），实际：${JSON.stringify(seen)}`);
  assert.equal(chat.authorization, `Bearer ${FILE_TOKEN_E2E}`, 'hover 请求必须带同一个令牌来源');

  ext.deactivate();
});

/**
 * 默认 `secretStorage` 下，已存在的配置文件**不得**被读取（回归底线）。
 *
 * 这条锁住「默认可行为完全不变」：即便用户碰巧有 CLI 的 0600 配置文件，
 * authMode=secretStorage 时也不能拿它去发请求。
 */
test('authMode 默认 secretStorage：有配置文件、SecretStorage 为空时仍然不发请求', async (t) => {
  freshHost();
  const home = mkdtempSync(join(tmpdir(), 'hover-ai-home-'));
  const savedHome = process.env['HOME'];
  t.after(() => {
    if (savedHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = savedHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env['HOME'] = home;
  mkdirSync(join(home, '.config', 'hover-ai'), { recursive: true });
  const configPath = join(home, '.config', 'hover-ai', 'config.json');
  writeFileSync(configPath, JSON.stringify({ token: FILE_TOKEN_E2E }), 'utf8');
  chmodSync(configPath, 0o600);

  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  await tick();

  const document = createDemoDocument(HOST.api);
  (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments.push(document);
  const Position = HOST.api['Position'] as new (line: number, character: number) => unknown;
  const contentProvider = HOST.hoverRegistrations[1]?.provider;
  assert.ok(contentProvider, '启用时应注册内容块 provider');
  await contentProvider.provideHover(document, new Position(4, 7), createCancellationToken());
  await tick(50);

  ext.deactivate();
  assert.deepEqual(fetchCalls, [], `默认 secretStorage 下不得读配置文件或访问网络，实际：${fetchCalls.join(', ')}`);
});

/**
 * 运行中把 `hoverAi.authMode` 从 secretStorage 切到 configFile：**下一次** hover
 * 就必须用新通道（`03` §6.1 / 本次任务的第 3 条要求）。
 *
 * 这条专门打「把 authMode 在 activate 时闭包成常量」的错法：那种实现下配置事件
 * 改了快照，但读取器仍看旧值，本用例的第二次 hover 会继续用 SecretStorage 的令牌。
 */
test('authMode 运行中从 secretStorage 切到 configFile：下一次 hover 使用配置文件令牌', async (t) => {
  freshHost();
  const home = mkdtempSync(join(tmpdir(), 'hover-ai-home-'));
  const savedHome = process.env['HOME'];
  t.after(() => {
    if (savedHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = savedHome;
    rmSync(home, { recursive: true, force: true });
  });
  process.env['HOME'] = home;
  mkdirSync(join(home, '.config', 'hover-ai'), { recursive: true });
  const configPath = join(home, '.config', 'hover-ai', 'config.json');
  writeFileSync(configPath, JSON.stringify({ token: FILE_TOKEN_E2E }), 'utf8');
  chmodSync(configPath, 0o600);

  // SecretStorage 里放一个不同的令牌：切换前应看到它，切换后不应再看到它。
  HOST.secrets.set('hoverAi.token', SECRET_TOKEN_E2E);

  const authorizations: (string | undefined)[] = [];
  const originalFetch = globalThis.fetch;
  /** 假响应；只实现被测客户端会碰的 `ok` / `status` / `text` / `json`。 */
  const okResponse = (body: unknown): Response => ({
    ok: true,
    status: 200,
    async text(): Promise<string> {
      return JSON.stringify(body);
    },
    async json(): Promise<unknown> {
      return body;
    },
  }) as unknown as Response;
  globalThis.fetch = ((input: unknown, init?: { headers?: Record<string, string> }) => {
    const url = String(input);
    // 激活时的探测：直接放通，不参与本用例断言。
    if (!url.endsWith('/v1/chat/completions')) {
      return Promise.resolve(okResponse({ data: [{ id: 'fake-model' }] }));
    }
    authorizations.push(init?.headers?.['Authorization']);
    return Promise.resolve(
      okResponse({
        choices: [{ message: { content: JSON.stringify({ text: '记录一行日志', terms: [] }) }, finish_reason: 'stop' }],
        usage: {},
        model: 'fake-model',
      }),
    );
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  // 先排空：前序用例可能还有后台 L1 预取在飞行（`prefetchDelayMs` 500ms），
  // 不排空会把它们的请求算进本用例的窗口。
  await tick(800);
  authorizations.length = 0;

  const document = createDemoDocument(HOST.api);
  (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments.push(document);
  const Position = HOST.api['Position'] as new (line: number, character: number) => unknown;
  const contentProvider = HOST.hoverRegistrations[1]?.provider;
  assert.ok(contentProvider, '启用时应注册内容块 provider');

  /** 等到至少一条请求到达（最多 1.5s），返回本窗口内的全部 Authorization。 */
  const waitForRequests = async (): Promise<(string | undefined)[]> => {
    const deadline = Date.now() + 1500;
    while (authorizations.length === 0 && Date.now() < deadline) await tick(20);
    return authorizations.slice();
  };

  // 第一次 hover：authMode=secretStorage（默认），必须用 SecretStorage 的令牌。
  await contentProvider.provideHover(document, new Position(4, 7), createCancellationToken());
  const before = await waitForRequests();
  assert.ok(before.length >= 1, '第一次 hover 必须发起请求（SecretStorage 里有令牌）');
  assert.deepEqual(
    before.filter((a) => a !== `Bearer ${SECRET_TOKEN_E2E}`),
    [],
    `切换前必须全部使用 SecretStorage 的令牌，实际：${JSON.stringify(before)}`,
  );

  // 用户改设置：把 authMode 改为 configFile，宿主派发一次 hoverAi 变更事件。
  HOST.config['hoverAi'] = { authMode: 'configFile' };
  const listener = HOST.configListeners[0];
  assert.ok(listener, '配置监听器必须存在');
  listener({ affectsConfiguration: (section: string) => section === 'hoverAi' });
  await tick();
  authorizations.length = 0;

  // 第二次 hover：必须换成配置文件里的令牌（同一份快照被替换，读取器现读现用）。
  // 换一个符号（`g_counter`，第 3 行）避开进程内镜像缓存——同一符号第二次悬停会命中
  // `memoryKeyOf`（relPath#word）缓存而不发请求，那样就测不到令牌来源了。
  await contentProvider.provideHover(document, new Position(2, 11), createCancellationToken());
  const after = await waitForRequests();
  assert.ok(after.length >= 1, '切换后 hover 必须发起请求（配置文件和 SecretStorage 都有令牌，不发即为回归）');
  assert.deepEqual(
    after.filter((a) => a !== `Bearer ${FILE_TOKEN_E2E}`),
    [],
    `切换 authMode 后，下一次 hover 必须全部使用配置文件令牌（闭包捕获旧值时会仍是 SecretStorage 的令牌），实际：${JSON.stringify(after)}`,
  );

  ext.deactivate();
});

/**
 * `hoverAi.authMode = env`：令牌来自 `ANTHROPIC_AUTH_TOKEN`（`03` §6.1 第三档）。
 *
 * 扩展与测试同进程，所以直接设置 `process.env` 就能驱动真实的读取器；测试结束还原，
 * 且断言时只看「探测请求带的 Authorization」，不把环境变量的值写进任何断言消息。
 */
test('authMode=env：探测使用 ANTHROPIC_AUTH_TOKEN 环境变量', async (t) => {
  freshHost();
  const savedEnv = process.env['ANTHROPIC_AUTH_TOKEN'];
  const envToken = 'env-token-not-real-e2e-0005';
  process.env['ANTHROPIC_AUTH_TOKEN'] = envToken;
  t.after(() => {
    if (savedEnv === undefined) delete process.env['ANTHROPIC_AUTH_TOKEN'];
    else process.env['ANTHROPIC_AUTH_TOKEN'] = savedEnv;
  });

  HOST.config['hoverAi'] = { authMode: 'env' };

  const seen: { url: string; authorization: string | undefined }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: unknown, init?: { headers?: Record<string, string> }) => {
    seen.push({ url: String(input), authorization: init?.headers?.['Authorization'] });
    const body = { data: [{ id: 'fake-model' }] };
    return Promise.resolve({
      ok: true,
      status: 200,
      async text(): Promise<string> {
        return JSON.stringify(body);
      },
      async json(): Promise<unknown> {
        return body;
      },
    } as unknown as Response);
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  await tick();
  ext.deactivate();

  const probe = seen.find((s) => s.url.endsWith('/v1/models'));
  assert.ok(probe !== undefined, `authMode=env 时必须用环境变量的令牌探测网关，实际请求：${JSON.stringify(seen.map((s) => s.url))}`);
  assert.equal(probe.authorization, `Bearer ${envToken}`, 'authMode=env 必须使用 ANTHROPIC_AUTH_TOKEN');
});

/**
 * 本地桌面窗口的 `globalStorageUri.scheme` 是 `vscode-userdata`（实测 VS Code 1.148.0）。
 *
 * 回归：`globalStorageFilePath()` 曾只认 `'file'`，于是本地桌面窗口里「问项目」永远
 * 回「当前没有打开的项目文件夹，无法建立项目地图。」，持久缓存也永久降级——而
 * Remote-SSH 下 scheme 是 `file`，该缺陷在真机日常使用中完全不可见。
 *
 * 断言点在**日志**上：`projectMap.attached` 只有 `ensureProjectMap()` 成功建出服务
 * 后才写，`askProject` 之后还会写 `command.askProject.goto`（用户取消 QuickPick 时
 * 没有）。两个事件同时出现，就证明「地图服务被建起来了、命令没有走空服务分支」。
 */
test('globalStorageUri 是 vscode-userdata（本地桌面窗口）：问项目仍能建立项目地图', async (t) => {
  const restoreFetch = installFetchTrap();
  t.after(restoreFetch);
  freshHost();
  const folder = mkdtempSync(join(tmpdir(), 'hover-ai-userdata-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  // 与真实 `graphic_2d` 同构：一个带 README 的组件目录，问「图形子框架」时检索命中它。
  mkdirSync(join(folder, 'foundation/graphic/graphic_2d'), { recursive: true });
  writeFileSync(join(folder, 'foundation/graphic/graphic_2d/README_zh.md'), '# 图形 2D\n\n2D 渲染组件。\n');
  const workspace = HOST.api['workspace'] as {
    workspaceFolders?: { uri: UriLike }[];
  };
  const UriApi = HOST.api['Uri'] as { file(path: string): UriLike };
  const previousFolders = workspace.workspaceFolders;
  workspace.workspaceFolders = [{ uri: UriApi.file(folder) }];
  t.after(() => { workspace.workspaceFolders = previousFolders; });
  // 假宿主的 `activeTextEditor` 是 `undefined`；但 `askProject` 会先看它有没有选区。
  // 保留为 undefined 会走到 `delete editSessions` 之外的另一条崩溃路径，这里只让
  // 输入框给出问题（而不是编辑器选区）。
  (HOST.api['window'] as Record<string, unknown>)['activeTextEditor'] = undefined;

  const ext = await loadExtension();
  const storage = join(folder, 'storage');
  // 关键：把 scheme 换成桌面窗口真实用的那一个，fsPath 仍是可写本地路径。
  const context = HOST.createContext();
  context.globalStorageUri = {
    scheme: 'vscode-userdata',
    path: join(storage, 'globalStorage', 'liushisheng.hover-ai'),
    fsPath: join(storage, 'globalStorage', 'liushisheng.hover-ai'),
    toString: () => `vscode-userdata:${join(storage, 'globalStorage', 'liushisheng.hover-ai')}`,
    with: (change: { path?: string }) => {
      const next = change.path ?? '';
      return { scheme: 'vscode-userdata', path: next, fsPath: next, toString: () => `vscode-userdata:${next}`, with: () => { throw new Error('不需要'); } };
    },
  };
  await ext.activate(context);
  t.after(() => ext.deactivate());

  const handler = HOST.commands.get('hoverAi.askProject');
  assert.equal(typeof handler, 'function', '前置：askProject 命令必须已注册');
  // 输入框返回一句话；QuickPick 选第一项——走到 `learn` / `scopeFromAnswer` / `openEntry`
  // 这一整段，日志里才会出现 `command.askProject.goto`。
  t.mock.method(HOST.api['window'] as { showInputBox(): unknown }, 'showInputBox', async () => '图形子框架');
  t.mock.method(
    HOST.api['window'] as { showQuickPick(items: readonly unknown[]): unknown },
    'showQuickPick',
    async (items: readonly unknown[]) => items[0],
  );
  await handler?.();

  const logDir = join(context.globalStorageUri.fsPath, 'logs');
  const logFile = readdirSync(logDir).filter((name) => name.endsWith('.jsonl')).pop();
  assert.ok(logFile !== undefined, `必须写出日志文件，实际目录：${logDir}`);
  const events = readFileSync(join(logDir, logFile), 'utf8')
    .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as { event: string });
  const names = events.map((entry) => entry.event);
  assert.ok(names.includes('projectMap.attached'),
    `vscode-userdata 下也必须建出项目地图服务（日志事件：${names.join(',')}）`);
  assert.ok(names.includes('command.askProject.goto'),
    `地图建起来后命令必须走到「打开入口」那一步（日志事件：${names.join(',')}）`);
  assert.ok(!names.includes('command.askProject.no-hook'), '前置：钩子必须已注入');
});

/* 钩子只在进程内注册一次；测试结束注销，避免影响同进程后续加载。 */
test.after(() => {
  syncHooks.deregister();
});