/**
 * 扩展宿主探针（05 §4.4 的验证路线）。
 *
 * 为什么需要它：服务器无 xvfb / 无 sudo / 无 DISPLAY，`@vscode/test-electron` 跑不起来，
 * 所以「扩展宿主里到底能做什么」只能靠一个最小的探针扩展实测，把结果落到
 * `/tmp/hv-probe.json`，再由人读文件下结论（05 §4.4 第 2 步）。
 *
 * 分组：
 *   A. M3 F4 的三件事（05 §F4 第 21 条）
 *      (a) cpp 语言上 HoverProvider 是否真的被调用（clangd 也注册了 hover）
 *      (b) MarkdownString 里的 `command:` 链接在悬停框里是否可点击
 *      (c) `editor.hover.delay` 与 `hoverAi.hoverDelayMs` 叠加后的等待是否可接受
 *   B. 环境事实（05 §4.4 第 1 条列的那组）
 *      宿主 Node 版本、node:sqlite、wasm 可达、网关连通、globalStorage 可写、
 *      源码树可读、child_process.spawn 可用
 *
 * 约束（照抄 05 §4.4 注意事项）：
 *   - 结果只写 `/tmp/hv-probe.json`，绝不写进项目目录（否则污染 git 状态）。
 *   - 每个 item 独立 try/catch，单点失败不能让整个探针崩。
 *   - 不记录任何令牌、文件内容、HTTP 响应体；只记长度、状态码、耗时。
 *   - 每写完一个 item 立即整文件重写一次：探针可能被中途关窗，内存里的结果就丢了。
 *
 * 构建：`npm run probe:build` → `test/probe/out/probe.js`（esbuild.mjs 的 `--probe` 入口）。
 * 打包与安装步骤见同目录 `README.md`；本文件不执行任何安装动作。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import * as vscode from 'vscode';
import { resolveCredentials } from '../../src/core/credentials.ts';

/** 结果文件固定名。放 /tmp 是因为项目目录里的任何写入都会污染 git 状态。 */
const RESULT_PATH = '/tmp/hv-probe.json';

/**
 * 网关地址回退值。取自 `src/core/config.ts` 的 `DEFAULT_CONFIG.baseUrl`。
 * 探针自己的 package.json 没有 declares `hoverAi.baseUrl`，所以
 * `getConfiguration('hoverAi').get('baseUrl')` 此刻拿不到值，只能硬编码回退，
 * 并在 detail 里注明来源（05 §4.4 允许这么做）。
 */
const FALLBACK_BASE_URL = 'http://gateway.example.invalid';

/**
 * 组 A(b) 的哨兵词：在 cpp 文件里写一个 `HOVER_AI_PROBE` 再悬停它，
 * provider 才会返回带 `command:` 链接的卡片；其余情况一律 return undefined，
 * 不干扰正常悬停（05 §F4 第 21 条 a：探针不能改变被观测行为）。
 */
const DEMO_SENTINEL = 'HOVER_AI_PROBE';

/** `command:` 链接的目标命令。必须真的 registerCommand，否则链接是死链。 */
const CLICK_COMMAND = 'hvProbe.clicked';

/** 05 §4.4 结果格式的版本号，格式变更时自增。 */
const PROBE_VERSION = '1';

/** 只读源码树探测用的已知文件（04 的实测环境就是这台机器）。 */
const SOURCE_TREE_SAMPLE = '/home/developer/L2/source/build.sh';

/** 一个探测项。`detail` 永远是人类可读字符串，且不得含令牌/文件内容/响应体。 */
interface ProbeItem {
  id: string;
  ok: boolean;
  detail: string;
}

/** 组 A(a) 的悬停回调记录，字段与 05 §4.4 的结果格式一致。 */
interface HoverCallbackRecord {
  invoked: boolean;
  languageId: string | null;
  word: string | null;
  at: string | null;
}

/** `/tmp/hv-probe.json` 的整体形状。 */
interface ProbeState {
  probeVersion: string;
  startedAt: string;
  finishedAt: string | null;
  extensionHostNode: string;
  items: ProbeItem[];
  hoverCallback: HoverCallbackRecord;
  /** 组 A(b) 需要人点卡片里的链接；点之前一直为 true。 */
  awaitingUserClick: boolean;
  /** 会话里实际存在的、与本插件相关的语言 ID（04 §2.2 降级路径的依据）。 */
  languageIds: string[];
}

/** 全局可变状态。探针是单例，不放 class（erasableSyntaxOnly 禁构造参数属性，也没必要）。 */
const state: ProbeState = {
  probeVersion: PROBE_VERSION,
  startedAt: new Date().toISOString(),
  finishedAt: null,
  extensionHostNode: process.version,
  items: [],
  hoverCallback: { invoked: false, languageId: null, word: null, at: null },
  awaitingUserClick: true,
  languageIds: [],
};

/** 把 unknown 错误转成可读文本，保留 errno code（排查 ENOENT/EPERM 全靠它）。 */
function errorText(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return code ? `${code}: ${err.message}` : `${err.name}: ${err.message}`;
  }
  return String(err);
}

/**
 * 整文件重写结果。
 * 用同步写：探针随时可能被关窗，异步写可能来不及落盘；文件只有几 KB，同步不心疼。
 * 写失败只打 console，不再抛——落盘失败不能让已经拿到的探测结果消失。
 */
function writeResult(): void {
  try {
    fs.writeFileSync(RESULT_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.error(`[hv-probe] 写 ${RESULT_PATH} 失败：${errorText(err)}`);
  }
}

/** 新增或替换一个 item（同 id 只保留最新一条，避免悬停反复调用把文件撑大），立刻落盘。 */
function upsertItem(id: string, ok: boolean, detail: string): void {
  const index = state.items.findIndex((item) => item.id === id);
  const next: ProbeItem = { id, ok, detail };
  if (index >= 0) {
    state.items[index] = next;
  } else {
    state.items.push(next);
  }
  writeResult();
}

/** 跑一个同步探测项；异常转成 `ok:false` + 错误原文。 */
function recordItem(id: string, run: () => string): void {
  try {
    upsertItem(id, true, run());
  } catch (err) {
    upsertItem(id, false, errorText(err));
  }
}

/** 跑一个异步探测项；语义同上。 */
async function recordItemAsync(id: string, run: () => Promise<string>): Promise<void> {
  try {
    upsertItem(id, true, await run());
  } catch (err) {
    upsertItem(id, false, errorText(err));
  }
}

/**
 * 组 B：扩展宿主的 Node 版本。
 * `process.version` 与 `process.versions.node` 在扩展宿主里通常相同，但 settings 文档里
 * 两者都出现过，一起记下免得后面各引一个数。
 */
function probeNodeVersion(): string {
  return `process.version=${process.version}，process.versions.node=${process.versions.node}，` +
    `process.versions.v8=${process.versions.v8 ?? '未知'}`;
}

/** `node:sqlite` 的可用性：先 getBuiltinModule，再 require 兜底，最后真开一个 :memory: 库。 */
function probeSqlite(): string {
  let sqlite: unknown;
  let via = '';

  if (typeof process.getBuiltinModule === 'function') {
    try {
      sqlite = process.getBuiltinModule('node:sqlite');
      via = 'process.getBuiltinModule';
    } catch (err) {
      throw new Error(`process.getBuiltinModule('node:sqlite') 抛错：${errorText(err)}`);
    }
  }

  // 扩展是 CJS 产物，require 在这里合法（05 §4.4 组 B 的明确说明）
  if (sqlite === undefined) {
    try {
      sqlite = require('node:sqlite');
      via = 'require';
    } catch (err) {
      throw new Error(`require('node:sqlite') 抛错：${errorText(err)}`);
    }
  }

  const maybe = sqlite as { DatabaseSync?: unknown } | undefined;
  if (typeof maybe?.DatabaseSync !== 'function') {
    throw new Error(`模块已加载（${via}）但没有 DatabaseSync 导出`);
  }

  // 只验证 API 形状与最小读写，不建表结构、不碰用户数据
  type DatabaseLike = { exec(sql: string): void; close(): void };
  const DatabaseCtor = maybe.DatabaseSync as new (location: string) => DatabaseLike;
  const db = new DatabaseCtor(':memory:');
  try {
    db.exec('CREATE TABLE probe(x INTEGER); INSERT INTO probe VALUES (1);');
  } finally {
    db.close();
  }
  return `可加载（${via}），DatabaseSync 在 :memory: 上建表/写入/关闭均成功`;
}

/**
 * 组 B：wasm 可达性。只确认文件在扩展目录里、大小正确，**不 init Parser**
 * （加载与解析是 src/core 的职责，05 §4.4 只要求确认文件可达）。
 */
function probeWasmAssets(extensionPath: string): string {
  const mediaDir = path.join(extensionPath, 'media');
  const names = ['tree-sitter.wasm', 'tree-sitter-c.wasm', 'tree-sitter-cpp.wasm', 'tree-sitter-typescript.wasm'];
  const missing: string[] = [];
  const sizes: string[] = [];

  for (const name of names) {
    const file = path.join(mediaDir, name);
    if (!fs.existsSync(file)) {
      missing.push(name);
      continue;
    }
    sizes.push(`${name}=${fs.statSync(file).size}B`);
  }

  if (missing.length > 0) {
    throw new Error(
      `${mediaDir} 缺少：${missing.join('、')}。` +
        '探针 vsix 不会自动带 wasm，先按 test/probe/README.md 把 media/*.wasm 拷到 test/probe/media/ 再打包。',
    );
  }
  return `${mediaDir}：${sizes.join('，')}`;
}

/** 组 B：从环境变量 / 凭据文件解析网关地址与令牌。令牌只留在本函数内，绝不进结果文件。 */
function resolveGateway(): { baseUrl: string; token: string | null; origin: string } {
  const envBase = process.env['ANTHROPIC_BASE_URL'];
  const envToken = process.env['ANTHROPIC_AUTH_TOKEN'];
  if (envBase && envToken) {
    return { baseUrl: envBase, token: envToken, origin: '环境变量 ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN' };
  }

  // 复用 src/core/credentials.ts，避免探针自己再抄一遍配置文件路径与权限规则
  try {
    const creds = resolveCredentials();
    return { baseUrl: creds.baseUrl, token: creds.token, origin: `凭据（来源 ${creds.source}）` };
  } catch (err) {
    return {
      baseUrl: envBase ?? FALLBACK_BASE_URL,
      token: envToken ?? null,
      origin: `硬编码回退 ${FALLBACK_BASE_URL}（未读到凭据：${errorText(err)}）`,
    };
  }
}

/**
 * 组 B：网关连通。带 2s 超时；只记状态码与耗时。
 * 拿不到令牌时不发带鉴权的请求（05 §4.4 组 B 的要求），401 本身就能证明链路通。
 */
async function probeGateway(): Promise<string> {
  const config = vscode.workspace.getConfiguration('hoverAi');
  const configured: unknown = config.get('baseUrl');
  const configuredBase = typeof configured === 'string' && configured.length > 0 ? configured : undefined;

  const gateway = resolveGateway();
  const baseUrl = (configuredBase ?? gateway.baseUrl).replace(/\/+$/, '');
  const origin = configuredBase ? 'hoverAi.baseUrl 配置项' : gateway.origin;

  const headers: Record<string, string> = {};
  if (gateway.token) {
    headers['Authorization'] = `Bearer ${gateway.token}`;
  }

  const startedAt = Date.now();
  const response = await fetch(`${baseUrl}/v1/models`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(2000),
  });
  const elapsedMs = Date.now() - startedAt;
  const auth = gateway.token ? '已带鉴权（令牌不落盘）' : '未带鉴权';

  // 2xx/401/403 都说明「有 HTTP 服务应答」；5xx 交给代理/网关排查，不能算链路通
  if (response.status >= 500) {
    throw new Error(`GET ${baseUrl}/v1/models -> HTTP ${response.status}，耗时 ${elapsedMs}ms；baseUrl 来源=${origin}；${auth}`);
  }
  return `GET ${baseUrl}/v1/models -> HTTP ${response.status}，耗时 ${elapsedMs}ms；baseUrl 来源=${origin}；${auth}`;
}

/** 组 B：globalStorage 可写。写一个小文件再删，只记字节数与是否删除成功。 */
function probeGlobalStorage(globalStoragePath: string): string {
  fs.mkdirSync(globalStoragePath, { recursive: true });
  const file = path.join(globalStoragePath, 'probe-write-test.txt');
  const payload = `hv-probe ${Date.now()}`;
  fs.writeFileSync(file, payload, 'utf8');
  const size = fs.statSync(file).size;
  fs.unlinkSync(file);
  return `${globalStoragePath} 可创建目录、写入并删除（写 ${size}B，删除后 exists=${fs.existsSync(file)}）`;
}

/** 组 B：只读源码树。读已知文件的前 100 字节，只记字节数，不记内容。 */
function probeSourceTree(): string {
  const fd = fs.openSync(SOURCE_TREE_SAMPLE, 'r');
  try {
    const buffer = Buffer.alloc(100);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return `${SOURCE_TREE_SAMPLE} 可读，前 ${read} 字节读取成功（内容不记录）`;
  } finally {
    fs.closeSync(fd);
  }
}

/** 组 B：child_process.spawn 可用。spawn 一个 `node -e "console.log(1)"`，记 stdout。 */
function probeSpawn(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', 'console.log(1)'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('spawn 超时（3s），已 SIGKILL'));
    }, 3000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(`exit=0，stdout=${stdout.trim()}（stderr ${stderr.trim().length} 字符）`);
      } else {
        reject(new Error(`exit=${String(code)}，stderr=${stderr.trim()}`));
      }
    });
  });
}

/** 组 A(c)：读 `editor.hover.delay` 与本插件 `hoverAi.hoverDelayMs` 的实际生效值。 */
function probeHoverDelay(): string {
  const editorConfig = vscode.workspace.getConfiguration('editor');
  const editorInspect = editorConfig.inspect<number>('hover.delay');
  const editorEffective = editorConfig.get<number>('hover.delay');

  const pluginConfig = vscode.workspace.getConfiguration('hoverAi');
  const pluginInspect = pluginConfig.inspect<number>('hoverDelayMs');
  const pluginEffective = pluginConfig.get<number>('hoverDelayMs');

  const editorPart =
    `editor.hover.delay 生效=${String(editorEffective)}` +
    `（默认 ${String(editorInspect?.defaultValue)}，用户 ${String(editorInspect?.globalValue)}，工作区 ${String(editorInspect?.workspaceValue)}）`;
  const pluginPart = pluginEffective === undefined
    ? 'hoverAi.hoverDelayMs 尚未注册（探针未 declares），按 03 §7.2 默认 0'
    : `hoverAi.hoverDelayMs 生效=${pluginEffective}（默认 ${String(pluginInspect?.defaultValue)}）`;

  // 叠加无法从扩展侧实测（触发时机由编辑器控制），只把两个数放在一起供人工判断
  return `${editorPart}；${pluginPart}。叠加后的首次可见等待 ≈ hover.delay + hoverDelayMs，需人工判断是否可接受`;
}

/** 组 B：语言 ID 列表。04 §2.2 的降级路径依赖 cpp/c/arkts/typescript 是否存在。 */
async function probeLanguages(): Promise<string> {
  const all = await vscode.languages.getLanguages();
  const interesting = ['cpp', 'c', 'arkts', 'typescript', 'javascript'];
  const present = interesting.filter((id) => all.includes(id));
  state.languageIds = present;
  writeResult();

  const absent = interesting.filter((id) => !all.includes(id));
  return `getLanguages() 共 ${all.length} 个；存在：${present.join('、') || '无'}；` +
    `缺失：${absent.join('、') || '无'}`;
}

/** 组 A 的周边事实：clangd 是否在场、`clangd.enableHover` 的生效值（F4 第 22 条要用）。 */
function probeClangd(): string {
  const clangdExtensions = vscode.extensions.all
    .map((extension) => extension.id)
    .filter((id) => id.toLowerCase().includes('clangd'));
  const clangdConfig = vscode.workspace.getConfiguration('clangd');
  const inspect = clangdConfig.inspect<boolean>('enableHover');
  const effective = clangdConfig.get<boolean>('enableHover');

  return `clangd 扩展：${clangdExtensions.join('、') || '未安装'}；` +
    `clangd.enableHover 生效=${String(effective)}（默认 ${String(inspect?.defaultValue)}）`;
}

/** 组 A(b) 的悬停卡片：唯一一张带 `command:` 链接的 MarkdownString。 */
function buildDemoHover(range: vscode.Range | undefined): vscode.Hover {
  const markdown = new vscode.MarkdownString();
  // 只放行这一个命令，比 isTrusted: true 收得更紧（正式扩展的 ALLOWED_COMMANDS 同理）
  markdown.isTrusted = { enabledCommands: [CLICK_COMMAND] };
  markdown.appendMarkdown('**hv-probe：command 链接可点击性验证**\n\n');
  markdown.appendMarkdown('[点我](command:hvProbe.clicked "点击后写入 /tmp/hv-probe.json")\n\n');
  markdown.appendMarkdown(`若点击后仍显示 \`awaitingUserClick: true\`，说明悬停框里命令链接不可用。`);
  return range ? new vscode.Hover(markdown, range) : new vscode.Hover(markdown);
}

/**
 * 组 A(a)：cpp 上的 HoverProvider。
 * 每次调用都记下时刻/语言/单词/位置并立刻落盘；只有哨兵词才返回卡片（A(b) 用），
 * 其余一律 undefined，保证不改变正常悬停行为。
 */
function provideHover(
  document: vscode.TextDocument,
  position: vscode.Position,
): vscode.ProviderResult<vscode.Hover> {
  const range = document.getWordRangeAtPosition(position);
  const word = range ? document.getText(range) : '';
  const at = new Date().toISOString();

  state.hoverCallback = { invoked: true, languageId: document.languageId, word, at };
  writeResult();

  // 位置也记进 item，方便人工核对「悬停的是不是预期那个词」
  const previous = state.items.find((item) => item.id === 'hover-provider-called');
  const count = previous ? Number.parseInt(previous.detail.match(/第 (\d+) 次/)?.[1] ?? '0', 10) + 1 : 1;
  upsertItem(
    'hover-provider-called',
    true,
    `第 ${count} 次调用；languageId=${document.languageId}；单词=${word || '(空)'}；` +
      `position=line ${position.line}, char ${position.character}；at=${at}`,
  );

  if (word === DEMO_SENTINEL) {
    return buildDemoHover(range);
  }
  return undefined;
}

/** 组 A(b) 的落点：命令被点击时追加记录。 */
function onCommandClicked(): void {
  state.awaitingUserClick = false;
  writeResult();
  const previous = state.items.find((item) => item.id === 'command-link-clicked');
  const count = previous ? Number.parseInt(previous.detail.match(/第 (\d+) 次/)?.[1] ?? '0', 10) + 1 : 1;
  upsertItem('command-link-clicked', true, `第 ${count} 次；at=${new Date().toISOString()}；悬停框 command: 链接可点击`);
  void vscode.window.showInformationMessage('hv-probe：command 链接被点击，结果已写入 /tmp/hv-probe.json');
}

/** 跑完全部探测项。任何单项失败都只体现在 items 里，不影响其它项。 */
async function runProbes(context: vscode.ExtensionContext): Promise<void> {
  // 先落一次盘：窗口一起就能看到文件，哪怕后面某一步把宿主搞挂也有个起点
  writeResult();

  recordItem('node-version', probeNodeVersion);
  recordItem('sqlite-available', probeSqlite);
  recordItem('wasm-assets', () => probeWasmAssets(context.extensionPath));
  recordItem('global-storage-writable', () => probeGlobalStorage(context.globalStorageUri.fsPath));
  recordItem('source-tree-readable', probeSourceTree);
  recordItem('editor-hover-delay', probeHoverDelay);
  recordItem('clangd-hover-setting', probeClangd);

  await recordItemAsync('child-process-spawn', probeSpawn);
  await recordItemAsync('gateway-models', probeGateway);
  await recordItemAsync('languages', probeLanguages);

  state.finishedAt = new Date().toISOString();
  writeResult();
  console.log(`[hv-probe] 探测完成，结果见 ${RESULT_PATH}`);
}

/** 扩展激活：注册 hover provider、点击命令，然后异步跑探测。 */
export function activate(context: vscode.ExtensionContext): void {
  // activationEvents 为 ["*"]，一定激活；先登记 provider，保证 A(a) 从激活那一刻起就能观测
  context.subscriptions.push(
    vscode.languages.registerHoverProvider({ language: 'cpp' }, { provideHover }),
  );
  context.subscriptions.push(vscode.commands.registerCommand(CLICK_COMMAND, onCommandClicked));

  void runProbes(context).catch((err: unknown) => {
    // runProbes 内部已逐项 try/catch，这里只兜「写盘本身把整体带崩」的极端情况
    upsertItem('run-probes', false, errorText(err));
    state.finishedAt = new Date().toISOString();
    writeResult();
  });
}

/** 扩展停用。探针不注册定时器、不占端口，无需释放资源。 */
export function deactivate(): void {
  // 空实现。
}
