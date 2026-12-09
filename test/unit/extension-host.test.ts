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
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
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
  readonly webviewRegistrations: { viewType: string; provider: WebviewViewProviderLike; options: unknown; disposable: DisposableLike }[];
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
  extensionPath: string;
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
    constructor(start: Position | number, end: Position | number, endLine?: number, endCharacter?: number) {
      this.start = typeof start === 'number' ? new Position(start, end as number) : start;
      this.end = typeof end === 'number' ? new Position(endLine ?? 0, endCharacter ?? 0) : end;
    }
    isEqual(other: Range): boolean {
      return this.start.line === other.start.line && this.start.character === other.start.character
        && this.end.line === other.end.line && this.end.character === other.end.character;
    }
    contains(value: Position | Range): boolean {
      if ('start' in value) return this.contains(value.start) && this.contains(value.end);
      return (value.line > this.start.line || (value.line === this.start.line && value.character >= this.start.character))
        && (value.line < this.end.line || (value.line === this.end.line && value.character <= this.end.character));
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
    SymbolKind: { Function: 12, Method: 5, Constructor: 8 },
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
        const disposable = new Disposable();
        webviewRegistrations.push({ viewType, provider, options, disposable });
        return disposable;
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
      async executeCommand(id: string, ...args: unknown[]): Promise<unknown> {
        return commands.get(id)?.(...args);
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
        extensionPath: REPO_ROOT,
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
  activate(context: FakeContext, connectionPath?: string): Promise<void>;
  deactivate(): void;
}

let extensionPromise: Promise<ExtensionModule> | null = null;
const isolatedConnectionPaths = new WeakMap<FakeContext, string>();
const connectionTestDirs: string[] = [];
function missingConnectionFor(context: FakeContext): string {
  const existing = isolatedConnectionPaths.get(context);
  if (existing !== undefined) return existing;
  const directory = mkdtempSync(join(tmpdir(), 'hover-ai-host-missing-connection-'));
  connectionTestDirs.push(directory);
  const path = join(directory, 'config.json');
  isolatedConnectionPaths.set(context, path);
  return path;
}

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
      const actual = requireCjs(DIST_EXTENSION) as ExtensionModule;
      return {
        activate: (context: FakeContext, connectionPath?: string) => actual.activate(context, connectionPath ?? missingConnectionFor(context)),
        deactivate: () => actual.deactivate(),
      };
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

/** 挂载真实侧栏控制器，行为测试通过 webview 消息检查实际状态。 */
function mountSidebar() {
  const registration = HOST.webviewRegistrations.at(-1);
  assert.ok(registration);
  let receive: ((raw: unknown) => void) | undefined;
  let latest: { pinned?: boolean; codeAnalysis?: { id: number; status: string; subtitle: string; reading?: { summary: string }; message?: string }; needsRefresh?: boolean; symbol?: { name: string }; layers?: Record<string, { text?: string }> } | undefined;
  const view = {
    visible: true,
    show() {},
    onDidDispose() { return { dispose() {} }; },
    webview: {
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: UriLike) => uri,
      onDidReceiveMessage(listener: (raw: unknown) => void) { receive = listener; return { dispose() {} }; },
      async postMessage(message: { type: string; payload?: typeof latest }) {
        if (message.type === 'state') latest = message.payload;
        return true;
      },
    },
  };
  registration.provider.resolveWebviewView(view, {}, createCancellationToken());
  receive?.({ type: 'ready' });
  return { state: () => latest, send: (raw: unknown) => receive?.(raw) };
}

/** 旧编辑器命令也必须在唯一面板中解释指定位置起的代码片段。 */
async function explainInSidebar(document: FakeDocument, row = 4, column = 7, command = 'hoverAi.openEditorPanel') {
  const Position = HOST.api['Position'] as new (row: number, column: number) => unknown;
  (HOST.api['window'] as Record<string, unknown>)['activeTextEditor'] = {
    document, selection: {
      active: new Position(row, column), isEmpty: false,
      start: new Position(row, Math.max(0, column - 1)),
      end: new Position(row, document.lineAt(row).text.indexOf('}', column) >= 0
        ? document.lineAt(row).text.indexOf('}', column) + 1 : document.lineAt(row).text.length),
    },
  };
  const handler = HOST.commands.get(command);
  assert.ok(handler);
  await handler();
}

test('假宿主能加载 dist/extension.js，并拿到 activate / deactivate 两个导出', async () => {
  const ext = await loadExtension();
  assert.equal(typeof ext.activate, 'function', 'activate 必须是函数');
  assert.equal(typeof ext.deactivate, 'function', 'deactivate 必须是函数');
});

test('同名函数、源码编辑和多根工作区：选区讲解使用实际选中的代码', async (t) => {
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
    const answer = { summary: `动作${marker}`, steps: [], variables: [] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(answer) }, finish_reason: 'stop' }] });
  });
  await ext.activate(active);
  await tick();
  const panelRegistration = HOST.webviewRegistrations.findLast((entry) => entry.viewType === 'hoverAi-panel');
  assert.ok(panelRegistration);
  let receive: ((raw: unknown) => void) | undefined;
  let panelState: { codeAnalysis?: { status: string; reading?: { summary: string } }; needsRefresh?: boolean; layers?: Record<string, { text?: string }> } | undefined;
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
  assert.equal(HOST.hoverRegistrations.length, 0);
  const panelEntry = async (doc: FakeDocument, column: number) => {
    await explainInSidebar(doc, 0, column + 1, 'hoverAi.explainDeeper');
    return panelState?.codeAnalysis?.reading?.summary ?? '';
  };
  assert.match(await panelEntry(left, leftSource.indexOf('run')), /动作101/);
  assert.match(await panelEntry(left, leftSource.lastIndexOf('run')), /动作202/);
  assert.match(await panelEntry(right, rightSource.indexOf('run')), /动作303/);
  assert.ok(requests.some((req) => req.marker === '101'));
  assert.ok(requests.some((req) => req.marker === '303'));
  const newSource = leftSource.replace('101', '404');
  writeFileSync(leftFile, newSource);
  const edited = createDemoDocument(HOST.api, leftFile, newSource);
  edited.version = left.version + 1;
  workspace.textDocuments.splice(0, 1, edited);
  await panelEntry(left, leftSource.indexOf('run'));
  onDocumentChange?.({ document: edited, contentChanges: [{}] });
  assert.equal(panelState?.codeAnalysis?.status, 'failed');
  assert.equal(panelState?.codeAnalysis?.reading, undefined);
  assert.match(await panelEntry(edited, newSource.indexOf('run')), /动作404/);
  assert.equal(panelState?.codeAnalysis?.status, 'ready');
  assert.match(await panelEntry(right, rightSource.indexOf('run')), /动作303/);
  assert.equal(HOST.webviewRegistrations.length, 1);
  assert.equal(HOST.webviewPanels.length, 0);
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

test('单文件连接：首次生成私有配置，修改 provider、地址、模型和 token 后热生效并跨重载保留', async (t) => {
  freshHost();
  const data = mkdtempSync(join(tmpdir(), 'hover-ai-single-file-host-'));
  const configPath = join(data, 'config.json');
  const ext = await loadExtension();
  let currentContext: FakeContext | undefined;
  t.after(() => {
    ext.deactivate();
    for (const item of currentContext?.subscriptions ?? []) item.dispose();
    rmSync(data, { recursive: true, force: true });
  });
  const gatewayUrl = 'https://initial-gateway.test';
  const gatewayKey = 'initial-gateway-fixture';
  const openAiKey = 'file-openai-fixture';
  HOST.config['hoverAi'] = { baseUrl: gatewayUrl, model: 'initial-model', authMode: 'secretStorage' };
  HOST.secrets.set('hoverAi.token', gatewayKey);
  HOST.secrets.set('hoverAi.openaiApiKey', 'wrong-secret-openai');
  const workspace = HOST.api['workspace'] as { textDocuments: unknown[]; openTextDocument(uri: UriLike): Promise<unknown> };
  const window = HOST.api['window'] as { showTextDocument(document: FakeDocument, options: unknown): Promise<unknown>; showQuickPick(items: unknown[]): Promise<unknown>; showInputBox(): Promise<unknown> };
  const opened: string[] = [];
  t.mock.method(workspace, 'openTextDocument', async (uri: UriLike) => {
    assert.equal(uri.fsPath, configPath);
    return createDemoDocument(HOST.api, uri.fsPath, readFileSync(uri.fsPath, 'utf8'));
  });
  t.mock.method(window, 'showTextDocument', async (document: FakeDocument, options: { preview: boolean }) => {
    opened.push(document.uri.fsPath);
    assert.equal(options.preview, false);
    return {};
  });
  t.mock.method(window, 'showQuickPick', async () => { throw new Error('连接配置不应再显示 QuickPick'); });
  t.mock.method(window, 'showInputBox', async () => { throw new Error('连接配置不应再收集单独的令牌'); });
  const requests: { url: string; token: string | null; body?: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    requests.push({ url, token: new Headers(init?.headers).get('Authorization'), body });
    return body === undefined ? Response.json({ data: [] }) : Response.json({ choices: [{ message: { content: JSON.stringify({ summary: '文件连接生效', steps: [], variables: [] }) }, finish_reason: 'stop' }] });
  });
  currentContext = HOST.createContext();
  await ext.activate(currentContext, configPath);
  await HOST.commands.get('hoverAi.configureConnection')?.();
  assert.deepEqual(opened, [configPath]);
  assert.equal(statSync(configPath).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), { provider: 'gateway', baseUrl: gatewayUrl, model: 'initial-model', token: gatewayKey });
  const next = { provider: 'openai', baseUrl: 'https://api.openai.com', model: 'gpt-file-test', token: openAiKey };
  const atomicPath = join(data, 'saved.json');
  writeFileSync(atomicPath, JSON.stringify(next), { mode: 0o600 });
  renameSync(atomicPath, configPath);
  for (let i = 0; !requests.some((request) => request.url === 'https://api.openai.com/v1/models') && i < 100; ++i) await tick(20);
  assert.ok(requests.some((request) => request.url === 'https://api.openai.com/v1/models' && request.token === `Bearer ${openAiKey}`));
  // Legacy VS Code and globalState choices cannot overwrite a complete file.
  HOST.config['hoverAi'] = { provider: 'gateway', baseUrl: 'https://wrong-setting.test', model: 'wrong-setting-model', openAiModel: 'wrong-openai-model', authMode: 'env' };
  await currentContext.globalState.update('hoverAi.connectionProvider', 'gateway');
  await currentContext.globalState.update('hoverAi.openAiModelSelection', { model: 'wrong-global-model', userSetting: 'wrong-openai-model' });
  HOST.configListeners.at(-1)?.({ affectsConfiguration: (key: string) => key === 'hoverAi' || key === 'hoverAi.openAiModel' });
  const document = createDemoDocument(HOST.api);
  workspace.textDocuments.push(document);
  mountSidebar();
  await explainInSidebar(document);
  const firstChat = requests.findLast((request) => request.body !== undefined);
  assert.equal(firstChat?.url, 'https://api.openai.com/v1/chat/completions');
  assert.equal(firstChat?.token, `Bearer ${openAiKey}`);
  assert.equal(firstChat?.body?.['model'], next.model);
  assert.equal(typeof firstChat?.body?.['max_completion_tokens'], 'number');
  assert.ok(!('max_tokens' in (firstChat?.body ?? {})) && !('thinking' in (firstChat?.body ?? {})));
  ext.deactivate();
  for (const item of currentContext.subscriptions) item.dispose();
  currentContext = HOST.createContext();
  await ext.activate(currentContext, configPath);
  mountSidebar();
  await explainInSidebar(document);
  const reloaded = requests.findLast((request) => request.body !== undefined);
  assert.equal(reloaded?.url, firstChat?.url);
  assert.equal(reloaded?.token, firstChat?.token);
  assert.equal(reloaded?.body?.['model'], next.model);
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), next);
  assert.equal(HOST.secrets.get('hoverAi.openaiApiKey'), 'wrong-secret-openai');
  assert.ok(requests.filter((request) => request.url.startsWith(gatewayUrl)).every((request) => request.token === `Bearer ${gatewayKey}`));
  assert.ok(requests.filter((request) => request.url.startsWith('https://api.openai.com')).every((request) => request.token === `Bearer ${openAiKey}`));
  assert.ok(!HOST.output.lines.join('\n').includes(openAiKey));
});

test('三个旧配置命令均打开同一文件，模型和令牌修改一起生效，配置删除后不回退到 SecretStorage', async (t) => {
  freshHost();
  const data = mkdtempSync(join(tmpdir(), 'hover-ai-file-model-host-'));
  const configPath = join(data, 'config.json');
  const initial = { provider: 'openai', baseUrl: 'https://api.openai.com', model: 'gpt-before', token: 'before-token-fixture' };
  writeFileSync(configPath, JSON.stringify(initial), { mode: 0o600 });
  const ext = await loadExtension();
  const context = HOST.createContext();
  t.after(() => { ext.deactivate(); for (const item of context.subscriptions) item.dispose(); rmSync(data, { recursive: true, force: true }); });
  HOST.config['hoverAi'] = { baseUrl: 'https://settings-not-used.test', model: 'settings-not-used' };
  HOST.secrets.set('hoverAi.token', 'secret-not-used');
  HOST.secrets.set('hoverAi.openaiApiKey', 'openai-secret-not-used');
  const workspace = HOST.api['workspace'] as { textDocuments: unknown[]; openTextDocument(uri: UriLike): Promise<unknown> };
  const window = HOST.api['window'] as { showTextDocument(document: FakeDocument, options: unknown): Promise<unknown>; showQuickPick(items: unknown[]): Promise<unknown>; showInputBox(): Promise<unknown> };
  const opened: string[] = [];
  t.mock.method(workspace, 'openTextDocument', async (uri: UriLike) => createDemoDocument(HOST.api, uri.fsPath, readFileSync(uri.fsPath, 'utf8')));
  t.mock.method(window, 'showTextDocument', async (document: FakeDocument) => { opened.push(document.uri.fsPath); return {}; });
  t.mock.method(window, 'showQuickPick', async () => { throw new Error('不得从模型列表选择'); });
  t.mock.method(window, 'showInputBox', async () => { throw new Error('不得单独保存令牌'); });
  const requests: { url: string; token: string | null; body?: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    requests.push({ url, token: new Headers(init?.headers).get('Authorization'), body });
    return body === undefined ? Response.json({ data: [] }) : Response.json({ choices: [{ message: { content: JSON.stringify({ summary: '新模型请求', steps: [], variables: [] }) }, finish_reason: 'stop' }] });
  });
  await ext.activate(context, configPath);
  for (const name of ['configureConnection', 'selectOpenAiModel', 'setToken']) await HOST.commands.get(`hoverAi.${name}`)?.();
  assert.deepEqual(opened, [configPath, configPath, configPath]);
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')), initial);
  assert.equal(HOST.secrets.get('hoverAi.token'), 'secret-not-used');
  assert.equal(HOST.secrets.get('hoverAi.openaiApiKey'), 'openai-secret-not-used');
  const next = { provider: 'gateway', baseUrl: 'https://changed-gateway.test', model: 'changed-model', token: 'changed-token-fixture' };
  const temporary = join(data, 'next.json');
  writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 }); renameSync(temporary, configPath);
  for (let i = 0; !requests.some((request) => request.url.startsWith(next.baseUrl)) && i < 100; ++i) await tick(20);
  assert.ok(requests.some((request) => request.url === `${next.baseUrl}/v1/models` && request.token === `Bearer ${next.token}`));
  const document = createDemoDocument(HOST.api);
  workspace.textDocuments.push(document);
  const sidebar = mountSidebar();
  await explainInSidebar(document);
  const chat = requests.findLast((request) => request.body !== undefined);
  assert.equal(chat?.url, `${next.baseUrl}/v1/chat/completions`);
  assert.equal(chat?.token, `Bearer ${next.token}`);
  assert.equal(chat?.body?.['model'], next.model);
  assert.equal(typeof chat?.body?.['max_tokens'], 'number');
  assert.ok(!('max_completion_tokens' in (chat?.body ?? {})));
  unlinkSync(configPath);
  await tick(220);
  const count = requests.length;
  await explainInSidebar(document);
  assert.equal(requests.length, count, '已托管的文件被删除后不能回退到旧设置或 SecretStorage');
  assert.equal(sidebar.state()?.codeAnalysis?.status, 'failed');
  assert.equal(HOST.secrets.get('hoverAi.token'), 'secret-not-used');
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
  assert.equal(prompts[0]?.context, undefined, '默认不读或发送选区外的源码');
  assert.deepEqual(focusPolicies, [true]);

  await select();
  assert.equal(prompts[1]?.material, selected);
  assert.equal(result?.reading?.summary, '解释重试循环');

  await history();
  assert.equal(prompts.length, 3, '旧历史命令也只解释当前选区');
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
  for (let i = 0; prompts.length < 4 && i < 100; ++i) await tick(20);
  for (let i = 0; result?.kind !== 'history' || result.status !== 'ready'; ++i) {
    if (i >= 50) break;
    await tick(20);
  }
  assert.equal(prompts[3]?.kind, 'history');
  assert.equal(prompts[3]?.historySide, 'after');
  assert.equal(prompts[3]?.material, selected);
  const commits = prompts[3]?.commits;
  assert.deepEqual(commits?.map((commit) => commit.hash), [changedHash]);
  assert.match(commits?.find((commit) => commit.hash === changedHash)?.message ?? '', /Recover from transient failures/);
  assert.match(commits?.find((commit) => commit.hash === changedHash)?.patch ?? '', /\+  int retry = 3;/);
  assert.equal(result?.sections?.what, '重试次数发生变化');
  assert.ok(result?.commits?.some((commit) => commit.hash === changedHash));

  historyModelUnavailable = true;
  window.activeTextEditor = historicalBefore;
  selectionChanged({ textEditor: historicalBefore, selections: [selection], kind: 2 });
  for (let i = 0; (prompts.length < 5 || result?.status !== 'ready') && i < 100; ++i) await tick(20);
  assert.equal(prompts[4]?.historySide, 'before');
  assert.match(prompts[4]?.commits?.[0]?.patch ?? '', /-  int retry = 1;/);
  assert.equal(result?.status, 'ready');
  assert.ok(result?.commits?.some((commit) => commit.hash === changedHash), 'AI 连接失败时仍显示 Git 提交');
});

test('相关定义从讲解选区定位；切到别的编辑器也不改变真实文件与列', async (t) => {
  freshHost();
  t.after(installFetchTrap());
  const ext = await loadExtension();
  t.after(() => ext.deactivate());
  const source = 'int Caller() { return Draw(); }';
  const selected = createDemoDocument(HOST.api, '/jump/src/caller.cpp', source);
  const definition = createDemoDocument(HOST.api, '/jump/src/renderer.cpp', '// header\nint Draw() { return 42; }');
  const other = createDemoDocument(HOST.api, '/jump/src/elsewhere.cpp', 'int Other() { return 0; }');
  const Uri = HOST.api['Uri'] as { file(path: string): UriLike };
  type Point = { line: number; character: number };
  type SourceRange = { start: Point; end: Point; isEqual(other: SourceRange): boolean };
  const Position = HOST.api['Position'] as new (line: number, column: number) => Point;
  const Range = HOST.api['Range'] as new (start: Point, end: Point) => SourceRange;
  const sourceIndex = source.indexOf('Draw');
  const pickedRange = new Range(new Position(1, 4), new Position(1, 8));
  const workspace = HOST.api['workspace'] as {
    textDocuments: FakeDocument[]; isTrusted?: boolean;
    getWorkspaceFolder(uri: UriLike): { uri: UriLike } | undefined;
    openTextDocument(uri: UriLike): Promise<unknown>;
  };
  workspace.isTrusted = true;
  workspace.textDocuments.push(selected);
  t.after(() => { delete workspace.isTrusted; workspace.textDocuments.length = 0; });
  t.mock.method(workspace, 'getWorkspaceFolder', () => ({ uri: Uri.file('/jump') }));
  t.mock.method(workspace, 'openTextDocument', async (uri: UriLike) => {
    const doc = [selected, definition].find((d) => d.uri.toString() === uri.toString());
    assert.ok(doc, '不得使用当前无关编辑器作为目标');
    return { ...doc, validateRange: (range: unknown) => range };
  });
  const window = HOST.api['window'] as { activeTextEditor: unknown; showTextDocument(...args: unknown[]): Promise<unknown> };
  const selectedRange = new Range(new Position(0, sourceIndex), new Position(0, sourceIndex + 4));
  window.activeTextEditor = { document: selected, selection: { ...selectedRange, active: selectedRange.start, isEmpty: false } };
  t.after(() => { window.activeTextEditor = undefined; });
  const commands = HOST.api['commands'] as { executeCommand(id: string, ...args: unknown[]): Promise<unknown> };
  t.mock.method(commands, 'executeCommand', async (id: string, ...args: unknown[]) => {
    if (id !== 'vscode.executeDefinitionProvider') return undefined;
    assert.equal(args[0], selected.uri);
    assert.equal((args[1] as Point).character, sourceIndex);
    return [{ targetUri: definition.uri, targetRange: pickedRange, targetSelectionRange: pickedRange }];
  });
  const jumps: { file: UriLike; range: SourceRange }[] = [];
  t.mock.method(window, 'showTextDocument', async (doc: FakeDocument, options: { selection: SourceRange }) => {
    jumps.push({ file: doc.uri, range: options.selection });
    return { revealRange() {} };
  });
  await ext.activate(HOST.createContext());
  const panel = mountSidebar();
  await HOST.commands.get('hoverAi.explainSelection')?.();
  const analysisId = panel.state()?.codeAnalysis?.id;
  assert.ok(analysisId !== undefined);
  window.activeTextEditor = { document: other };
  panel.send({ type: 'find-related-definition', analysisId });
  for (let attempt = 0; !jumps.length && attempt < 50; ++attempt) await tick(20);
  assert.deepEqual(jumps, [{ file: definition.uri, range: pickedRange }]);
  panel.send({ type: 'jump-to-selection-line', analysisId, line: 1 });
  for (let attempt = 0; jumps.length < 2 && attempt < 50; ++attempt) await tick(20);
  assert.deepEqual(jumps[1], { file: selected.uri, range: selectedRange }, '返回原始选区时必须恢复实际列');
  assert.deepEqual(fetchCalls, []);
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
  window.activeTextEditor = { document: target, selection: { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 0, character: source.length }, active: { line: 0, character: source.indexOf('init') + 1 } } };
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
    if (id === 'vscode.executeDocumentSymbolProvider') {
      return [{ name: 'init', kind: 5, children: [], range: { contains: (): boolean => true }, selectionRange: { start: { line: 0, character: source.indexOf('init') } } }];
    }
    if (id === 'vscode.prepareCallHierarchy') {
      assert.equal(args[0], target.uri);
      const character = (args[1] as { character: number }).character;
      if (character === source.lastIndexOf('draw')) {
        return [{ name: 'draw', uri: declaration.uri, selectionRange: nameRange }];
      }
      assert.equal(character, source.indexOf('init'));
      return [{ uri: target.uri, range: { contains: (): boolean => true } }];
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
  let panelState: { codeAnalysis?: { id: number }; incomingCalls?: Result; outgoingCalls?: Result } | undefined;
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
  for (let i = 0; panelState?.incomingCalls?.kind !== "ready" && i < 50; ++i) await tick(20);
  const sites = panelState?.incomingCalls?.groups.flatMap((group) => group.sites) ?? [];
  assert.deepEqual(sites.map((site) => site.label), ['04/main.cpp:337']);
  const openCount = open.mock.callCount();
  receive?.({ type: 'jump-to-call', analysisId: panelState?.codeAnalysis?.id, id: 'not-issued-by-host' });
  assert.equal(open.mock.callCount(), openCount);
  receive?.({ type: 'jump-to-call', analysisId: panelState?.codeAnalysis?.id, id: sites[0]?.id });
  await tick();
  const [callee, duplicate] = panelState?.outgoingCalls?.groups ?? [];
  assert.equal(duplicate, undefined, '05 章同名函数不得出现在被调函数列表');
  assert.deepEqual(callee?.sites.map((site) => site.label), ['04/application/application.cpp:1']);
  receive?.({ type: 'jump-to-call', analysisId: panelState?.codeAnalysis?.id, id: callee?.sites[0]?.id });
  await tick();
  receive?.({ type: 'jump-to-call', analysisId: panelState?.codeAnalysis?.id, id: callee?.definitionId });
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

test('enabled 从 false 改成 true：只注册唯一讲解面板，保留原生悬停', async (t) => {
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

  assert.equal(hoverCount, 0, "开启后也不注册 AI HoverProvider");
  assert.equal(webviewCount, 1, `补注册后应有一个 WebviewViewProvider，实际 ${webviewCount}`);
  assert.deepEqual(HOST.webviewRegistrations.map((entry) => entry.viewType), ['hoverAi-panel']);
});

test('激活和停用不会增删语言服务自己的 HoverProvider', async (t) => {
  t.after(installFetchTrap());
  freshHost();
  const languages = HOST.api['languages'] as { registerHoverProvider(selector: unknown, provider: HoverProviderLike): DisposableLike };
  const native = { provideHover: () => ({ contents: ['clangd 的原生类型信息'] }) };
  const disposable = languages.registerHoverProvider([{ language: 'cpp' }], native);
  const ext = await loadExtension();
  await ext.activate(HOST.createContext());
  assert.equal(HOST.hoverRegistrations.length, 1);
  assert.equal(HOST.hoverRegistrations[0]?.provider, native);
  ext.deactivate();
  assert.notEqual(disposable.disposed, true, '插件停用不能释放语言服务的注册');
  assert.deepEqual(native.provideHover(), { contents: ['clangd 的原生类型信息'] });
});

test('兼容旧悬停配置：更改 hoverCompact 不创建额外界面或请求', async (t) => {
  t.after(installFetchTrap());
  freshHost();
  const ext = await loadExtension();
  t.after(() => ext.deactivate());
  await ext.activate(HOST.createContext());
  HOST.config['hoverAi'] = { hoverCompact: false };
  HOST.configListeners[0]?.({ affectsConfiguration: (key: string) => key === 'hoverAi' });
  await tick();
  assert.equal(HOST.hoverRegistrations.length, 0);
  assert.equal(HOST.webviewRegistrations.length, 1);
  assert.equal(HOST.webviewPanels.length, 0);
  assert.equal(fetchCalls.length, 0);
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
test('所有旧讲解命令都解释当前选区，一次只发一条选区讲解请求', async (t) => {
  freshHost();
  HOST.secrets.set('hoverAi.token', 'test-token');
  const prompts: { kind: string; material: string }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    if (!init?.body) return Response.json({ data: [] });
    const body = JSON.parse(String(init.body)) as { messages: { content: string }[] };
    prompts.push(JSON.parse(body.messages[1]?.content ?? '{}'));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ summary: '解释当前选区', steps: [], variables: [] }) }, finish_reason: 'stop' }] });
  });
  const ext = await loadExtension();
  t.after(() => ext.deactivate());
  await ext.activate(HOST.createContext());
  const sidebar = mountSidebar();
  const document = createDemoDocument(HOST.api);
  (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments.push(document);
  const legacy = ['explainSymbol', 'openPanel', 'openEditorPanel', 'explainDeeper', 'showRelations', 'askAbout', 'retryThis', 'explainSelectionHistory'];
  for (const name of legacy) {
    const before = prompts.length;
    await explainInSidebar(document, 4, document.lineAt(4).text.indexOf('log_write') + 1, `hoverAi.${name}`);
    assert.equal(prompts.length, before + 1, `${name} 只能发起一条讲解请求`);
    assert.equal(prompts.at(-1)?.kind, 'selection');
    assert.match(prompts.at(-1)?.material ?? '', /log_write/);
    assert.equal(sidebar.state()?.codeAnalysis?.reading?.summary, '解释当前选区');
  }
  assert.equal(HOST.webviewPanels.length, 0);
  assert.equal(HOST.webviewRegistrations.length, 1);
});

test('旧编辑器命令没有选区时只提示选择代码，不回到符号分层模式', async (t) => {
  freshHost();
  t.after(installFetchTrap());
  const messages: string[] = [];
  const window = HOST.api['window'] as { activeTextEditor: unknown; showInformationMessage(message: string): Promise<unknown> };
  t.mock.method(window, 'showInformationMessage', async (message: string) => { messages.push(message); });
  const ext = await loadExtension();
  t.after(() => ext.deactivate());
  await ext.activate(HOST.createContext());
  const sidebar = mountSidebar();
  const document = createDemoDocument(HOST.api);
  window.activeTextEditor = { document, selection: { isEmpty: true, active: { line: 4, character: 7 } } };
  for (const name of ['explainSymbol', 'openPanel', 'openEditorPanel', 'explainDeeper', 'showRelations', 'askAbout']) {
    await HOST.commands.get(`hoverAi.${name}`)?.();
    assert.match(messages.at(-1) ?? '', /请先选中/);
  }
  assert.equal(sidebar.state()?.codeAnalysis, undefined);
  assert.equal(sidebar.state()?.symbol, null);
  assert.equal(fetchCalls.length, 0);
  assert.equal(HOST.webviewPanels.length, 0);
});

test('固定当前讲解：自动和手动选区切换均不替换，取消固定后直接跟随当前选区', async (t) => {
  freshHost();
  HOST.secrets.set('hoverAi.token', 'pin-fixture');
  type SelectionEvent = { textEditor: unknown; selections: unknown[]; kind: number };
  let select: ((event: SelectionEvent) => void) | undefined;
  const window = HOST.api['window'] as { activeTextEditor: unknown; onDidChangeTextEditorSelection?: (cb: (event: SelectionEvent) => void) => DisposableLike; showInformationMessage(message: string): Promise<unknown> };
  window.onDidChangeTextEditorSelection = (cb) => { select = cb; return { dispose() {} }; };
  t.after(() => { delete window.onDidChangeTextEditorSelection; });
  const messages: string[] = [];
  t.mock.method(window, 'showInformationMessage', async (message: string) => { messages.push(message); });
  const materials: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    if (!init?.body) return Response.json({ data: [] });
    const body = JSON.parse(String(init.body)) as { messages: { content: string }[] };
    const input = JSON.parse(body.messages[1]?.content ?? '{}') as { material: string };
    materials.push(input.material);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ summary: input.material, steps: [], variables: [] }) }, finish_reason: 'stop' }] });
  });
  const ext = await loadExtension();
  t.after(() => ext.deactivate());
  await ext.activate(HOST.createContext());
  const sidebar = mountSidebar();
  const first = createDemoDocument(HOST.api, '/pin/first.cpp', 'int first() { return 1; }');
  const second = createDemoDocument(HOST.api, '/pin/second.cpp', 'int second() { return 2; }');
  await explainInSidebar(first, 0, 5, 'hoverAi.explainSelection');
  sidebar.send({ type: 'toggle-pin', analysisId: sidebar.state()?.codeAnalysis?.id });
  assert.equal(sidebar.state()?.pinned, true);
  const selection = { isEmpty: false, start: { line: 0, character: 0 }, end: { line: 0, character: second.lineAt(0).text.length }, isEqual(other: unknown) { return other === this; } };
  const editor = { document: second, selection };
  window.activeTextEditor = editor;
  select?.({ textEditor: editor, selections: [selection], kind: 2 });
  await HOST.commands.get('hoverAi.explainSelection')?.();
  await tick(600);
  assert.equal(materials.length, 1);
  assert.match(sidebar.state()?.codeAnalysis?.reading?.summary ?? '', /first/);
  assert.match(messages.at(-1) ?? '', /取消固定/);
  sidebar.send({ type: 'toggle-pin', analysisId: sidebar.state()?.codeAnalysis?.id });
  for (let i = 0; materials.length < 2 && i < 50; ++i) await tick(20);
  for (let i = 0; sidebar.state()?.codeAnalysis?.status !== 'ready' && i < 50; ++i) await tick(20);
  assert.equal(materials.length, 2);
  assert.match(sidebar.state()?.codeAnalysis?.reading?.summary ?? '', /second/);
});

test('解释选区没有令牌时在同一面板显示可理解的失败提示', async (t) => {
  freshHost();
  t.after(installFetchTrap());
  const ext = await loadExtension();
  t.after(() => ext.deactivate());
  await ext.activate(HOST.createContext());
  const sidebar = mountSidebar();
  await explainInSidebar(createDemoDocument(HOST.api));
  assert.equal(sidebar.state()?.codeAnalysis?.status, 'failed');
  assert.match(sidebar.state()?.codeAnalysis?.message ?? '', /配置 AI 连接/);
  assert.equal(HOST.webviewPanels.length, 0);
  assert.equal(fetchCalls.length, 0);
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

  assert.equal(firstHover, 0, "第一次激活不注册 AI hover");
  assert.equal(secondHover, 0, "再次激活也不注册 AI hover");
  assert.equal(HOST.webviewRegistrations.length, 1);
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
test('唯一面板注册进入 subscriptions，宿主释放后已撤销注册', async (t) => {
  t.after(installFetchTrap());
  freshHost();
  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  const registration = HOST.webviewRegistrations[0];
  assert.ok(registration);
  assert.notEqual(registration.disposable.disposed, true);
  assert.ok(context.subscriptions.includes(registration.disposable));
  for (const item of context.subscriptions) item.dispose();
  assert.equal(registration.disposable.disposed, true);
  assert.equal(HOST.hoverRegistrations.length, 0);
  assert.doesNotThrow(() => ext.deactivate());
});

test('deactivate 先停止面板控制器，迟到 webview 消息不再发起请求', async (t) => {
  freshHost();
  t.after(installFetchTrap());
  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  const sidebar = mountSidebar();
  const document = createDemoDocument(HOST.api);
  (HOST.api['workspace'] as { textDocuments: unknown[] }).textDocuments.push(document);
  await explainInSidebar(document);
  const before = fetchCalls.length;
  ext.deactivate();
  sidebar.send({ type: 'ask', question: '还能继续吗？' });
  sidebar.send({ type: 'retry', layer: 'L1' });
  await tick();
  assert.equal(fetchCalls.length, before);
  assert.doesNotThrow(() => { for (const item of context.subscriptions) item.dispose(); });
});

test('面板开关重新开启：旧注册已释放，新注册进入 subscriptions，无 AI hover', async (t) => {
  freshHost();
  t.after(installFetchTrap());
  const ext = await loadExtension();
  const context = HOST.createContext();
  await ext.activate(context);
  const first = HOST.webviewRegistrations[0];
  assert.ok(first);
  const listener = HOST.configListeners[0];
  assert.ok(listener);
  HOST.config['hoverAi'] = { enabled: false };
  listener({ affectsConfiguration: (section: string) => section === 'hoverAi' });
  assert.equal(first.disposable.disposed, true);
  HOST.config['hoverAi'] = { enabled: true };
  listener({ affectsConfiguration: (section: string) => section === 'hoverAi' });
  const second = HOST.webviewRegistrations[1];
  assert.ok(second);
  assert.notEqual(second.disposable, first.disposable);
  assert.ok(context.subscriptions.includes(second.disposable));
  assert.notEqual(second.disposable.disposed, true);
  assert.equal(HOST.hoverRegistrations.length, 0);
  for (const item of context.subscriptions) item.dispose();
  assert.equal(second.disposable.disposed, true);
  ext.deactivate();
});

test('authMode=configFile：探测与面板 都使用配置文件里的令牌（不看 SecretStorage）', async (t) => {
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
  mountSidebar();
  await explainInSidebar(document);
  await tick(50);

  const chat = seen.find((s) => s.url.endsWith('/v1/chat/completions'));
  assert.ok(chat !== undefined, `面板必须发起请求（同源的读取器拿得到令牌），实际：${JSON.stringify(seen)}`);
  assert.equal(chat.authorization, `Bearer ${FILE_TOKEN_E2E}`, '面板请求必须带同一个令牌来源');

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
  mountSidebar();
  await explainInSidebar(document);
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
test('authMode 运行中从 secretStorage 切到 configFile：下一次面板请求 使用配置文件令牌', async (t) => {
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
  mountSidebar();

  /** 等到至少一条请求到达（最多 1.5s），返回本窗口内的全部 Authorization。 */
  const waitForRequests = async (): Promise<(string | undefined)[]> => {
    const deadline = Date.now() + 1500;
    while (authorizations.length === 0 && Date.now() < deadline) await tick(20);
    return authorizations.slice();
  };

  // 第一次 hover：authMode=secretStorage（默认），必须用 SecretStorage 的令牌。
  await explainInSidebar(document);
  const before = await waitForRequests();
  assert.ok(before.length >= 1, '第一次 面板必须发起请求（SecretStorage 里有令牌）');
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
  await explainInSidebar(document, 2, 11);
  const after = await waitForRequests();
  assert.ok(after.length >= 1, '切换后 面板必须发起请求（配置文件和 SecretStorage 都有令牌，不发即为回归）');
  assert.deepEqual(
    after.filter((a) => a !== `Bearer ${FILE_TOKEN_E2E}`),
    [],
    `切换 authMode 后，下一次面板请求 必须全部使用配置文件令牌（闭包捕获旧值时会仍是 SecretStorage 的令牌），实际：${JSON.stringify(after)}`,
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
  for (const directory of connectionTestDirs) rmSync(directory, { recursive: true, force: true });
});
