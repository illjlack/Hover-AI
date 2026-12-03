/**
 * `package.json` 清单守卫：命令数、配置项数、激活事件、键位、版本号。
 *
 * 为什么是**纯文本 / 纯 JSON 扫描**而不是 import 扩展代码：本测试必须在
 * 纯 Node 下跑（`npm test` 不启动 VS Code），而 `src/extension.ts` 与
 * `src/vscode/**` 都 import `'vscode'`，一 import 就抛。所以这里只读 `package.json`，
 * 不触碰任何扩展源码。
 *
 * 设计依据：
 * - 原有命令和 AI 连接命令，以及 03 §0.2 的五个激活事件；
 * - 原有配置和 OpenAI 连接配置；
 * - 03 §1.3 / §0.2 与 PROGRESS U3 的硬裁定：`activationEvents` 改成 `[]` 会让
 *   悬停永远不激活扩展——这是「provider 注册了但没人调用」这类假绿的最大来源；
 * - 05 §2.2（键位表）与 05 §2.3 / §3.5（版本号 M3 = 0.3.0）。
 *
 * 与 `test/unit/architecture.test.ts` 同一思路：判据写成数据表，逐项断言，
 * 错误消息里带实际值，失败时不用再去翻文件。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * 仓库根目录（含 `package.json` 与 `src/core` 的那一层）。
 *
 * 与 `architecture.test.ts` 的 `findRepoRoot` 同构：从 cwd 逐级向上找，
 * 不用 `import.meta.url`（主 tsconfig 按 CommonJS 检查，`import.meta` 会报 TS1470）。
 */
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
const PACKAGE_JSON = join(REPO_ROOT, 'package.json');

/** 清单的最小结构。字段按需声明，不用 `any` 也不假装是 `vscode` 的类型。 */
interface CommandContribution {
  command?: string;
  title?: string;
  category?: string;
}

interface ConfigurationProperty {
  type?: string;
  default?: unknown;
  description?: string;
  markdownDescription?: string;
  minimum?: number;
  maximum?: number;
  /**
   * 配置作用域（VS Code contribution points 的 `configuration.properties.*.scope`）。
   *
   * 只在本文件末尾的「发送面必须是 application」那条守卫里用到。之所以要显式声明它：
   * `baseUrl` / `authMode` 是决定**令牌与源码片段发往何处**的两个键，允许工作区覆盖
   * 等于「打开一个仓库就可能把令牌送出去」。不加这个字段，那条守卫只能写成 `any`，
   * 一旦后来有人把 `scope` 拼错成 `scopes`，断言会静默通过——那正是这类安全守卫
   * 最不该有的失效方式。
   */
  scope?: string;
}

/**
 * `contributes.viewsContainers` 里的容器描述符（03 §4.1，schema 的 `required` 含 `icon`）。
 * 索引签名用 `Record<string, …[] | undefined>` 是因为主 tsconfig 开了
 * `noUncheckedIndexedAccess`：取任意键都可能是 `undefined`，测试里必须显式断言。
 */
interface ViewContainerDescriptor {
  id?: string;
  title?: string;
  icon?: string;
}

/** `contributes.views` 里的 view 描述符（03 §4.1，`required` 同样含 `icon`）。 */
interface ViewDescriptor {
  id?: string;
  name?: string;
  type?: string;
  icon?: string;
  /**
   * view 的可见性条件（`contributes.views.*[].when`，1.96 起由 viewsExtensionPoint 支持）。
   *
   * 本扩展用它把面板入口跟 `hoverAi.enabled` 绑在一起：开关关掉时 provider 已被撤销，
   * 若 view 仍显示，用户点开就是一块空白——比看不见入口更糟。
   */
  when?: string;
}

/** `contributes.menus` 里的一条菜单项。 */
interface MenuItemContribution {
  command?: string;
  when?: string;
  group?: string;
}

interface Manifest {
  version?: string;
  main?: string;
  extensionKind?: string[];
  activationEvents?: string[];
  contributes?: {
    commands?: CommandContribution[];
    keybindings?: { command?: string; key?: string; mac?: string }[];
    menus?: Record<string, MenuItemContribution[] | undefined>;
    viewsContainers?: Record<string, ViewContainerDescriptor[] | undefined>;
    views?: Record<string, ViewDescriptor[] | undefined>;
    configuration?: {
      title?: string;
      properties?: Record<string, ConfigurationProperty>;
    };
  };
}

function readManifest(): Manifest {
  return JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as Manifest;
}

/**
 * 从 `src/vscode/panel.ts` 的源码文本抽出 `PANEL_VIEW_TYPE` 的字面量值。
 *
 * 为什么不 `import`：`src/vscode/**` 都写了 `import * as vscode from 'vscode'`，
 * 纯 Node 下没有这个模块，`npm test` 会直接失败。所以用正则读文本——
 * 只认 `export const PANEL_VIEW_TYPE = '…'` 这一种写法，改写成 `as const` 以外的
 * 形式（例如从别处 import 或三元表达式）会让下面的断言在「抽不到」时先失败，
 * 而不是悄悄变成空字符串比较。
 */
function readPanelViewType(): string {
  const source = readFileSync(PANEL_SOURCE, 'utf8');
  const match = /export const PANEL_VIEW_TYPE\s*=\s*['"]([^'"]+)['"]/.exec(source);
  assert.ok(match, `在 ${PANEL_SOURCE} 里找不到 "export const PANEL_VIEW_TYPE = '…'"`);
  return match[1] as string;
}

/**
 * 03 §3.4 的原有命令与 AI 连接命令。
 * 这张表是唯一事实来源；`package.json` 与 `src/vscode/commands.ts` 都必须与它一致。
 */
const EXPECTED_COMMAND_IDS: readonly string[] = [
  'hoverAi.explainSymbol',
  'hoverAi.explainSelection',
  'hoverAi.explainSelectionHistory',
  'hoverAi.openPanel',
  'hoverAi.openEditorPanel',
  'hoverAi.setToken',
  'hoverAi.configureConnection',
  'hoverAi.selectOpenAiModel',
  'hoverAi.clearCache',
  'hoverAi.cacheStats',
  'hoverAi.showLog',
  'hoverAi.diagnose',
  'hoverAi.warmFile',
  'hoverAi.warmFolder',
  'hoverAi.rebuildIndex',
  'hoverAi.explainDeeper',
  'hoverAi.showRelations',
  'hoverAi.askAbout',
  'hoverAi.clearChat',
  'hoverAi.retryThis',
  'hoverAi.editNote',
  'hoverAi.searchNotes',
  'hoverAi.exportNotes',
  'hoverAi.gotoFuzzy',
  'hoverAi.askProject',
];

/**
 * 03 §7.3 的原有配置、按层输出上限和 OpenAI 连接配置。
 */
const EXPECTED_PROPERTY_KEYS: readonly string[] = [
  'hoverAi.projectProfile',
  'hoverAi.enabled',
  'hoverAi.autoExplainSelection',
  'hoverAi.followupTools',
  'hoverAi.enabledLanguages',
  'hoverAi.provider',
  'hoverAi.openAiModel',
  'hoverAi.baseUrl',
  'hoverAi.model',
  'hoverAi.authMode',
  'hoverAi.maxOutputTokens',
  'hoverAi.layerMaxTokens',
  'hoverAi.temperature',
  'hoverAi.hoverDelayMs',
  'hoverAi.hardTimeoutMs',
  'hoverAi.hoverMaxLines',
  'hoverAi.hoverCompact',
  'hoverAi.prefetchDelayMs',
  'hoverAi.dailyCallLimit',
  'hoverAi.monthlyCallLimit',
  'hoverAi.warmupConcurrency',
  'hoverAi.warmupIntervalMs',
  'hoverAi.logLevel',
  'hoverAi.cacheTtlDays',
  'hoverAi.cacheMaxMb',
  'hoverAi.noteAutosaveDebounceMs',
  'hoverAi.noteMaxChars',
  'hoverAi.noteExportDir',
];

/** 03 §0.2 的五事件：`activationEvents` 不得为空，且必须显式列出它们。 */
const REQUIRED_ACTIVATION_EVENTS: readonly string[] = [
  'onLanguage:cpp',
  'onLanguage:c',
  'onLanguage:arkts',
  'onLanguage:typescript',
  'onStartupFinished',
];

/**
 * 独立的活动栏容器，也支持 Cursor 使用的 VS Code 1.105 API。
 *
 * - 容器 id 不能带点（schema `pattern` 是 `^[a-zA-Z0-9_-]+$`，硬约束 1）；
 * - `views` 的键必须与容器 id 逐字符相等（硬约束 3），对不上只会 `warn` 后落到 Explorer；
 * - 容器与 view 两个描述符的 `required` 都含 `icon`（硬约束 4），都指向 `media/panel.svg`。
 */
const VIEW_CONTAINER_SLOT = 'activitybar';
const PANEL_CONTAINER_ID = 'hoverAi-panel-container';
const PANEL_ICON = 'media/panel.svg';

/** `src/vscode/panel.ts`（读文本，不 import：它会 import 'vscode'，node:test 里一 import 就抛）。 */
const PANEL_SOURCE = join(REPO_ROOT, 'src', 'vscode', 'panel.ts');

/* ------------------------------------------------------------------ */
/* 1. contributes.commands                                              */
/* ------------------------------------------------------------------ */

test('清单：contributes.commands 包括原有命令与 AI 连接命令', () => {
  const commands = readManifest().contributes?.commands;
  assert.ok(Array.isArray(commands), 'package.json 缺少 contributes.commands');
  assert.equal(commands.length, EXPECTED_COMMAND_IDS.length);

  const actual = commands.map((c) => c.command ?? '');
  assert.deepEqual(
    [...actual].sort(),
    [...EXPECTED_COMMAND_IDS].sort(),
    `命令 id 集合与 03 §3.4 不一致：实际 ${JSON.stringify([...actual].sort())}`,
  );
});

test('清单：每条命令都有非空 title，category 一律 Hover AI，title 不重复 category', () => {
  const commands = readManifest().contributes?.commands ?? [];
  for (const command of commands) {
    const id = command.command ?? '<缺 command>';
    assert.equal(typeof command.title, 'string', `${id} 缺少 title`);
    assert.ok((command.title ?? '').length > 0, `${id} 的 title 为空`);
    assert.equal(command.category, 'Hover AI', `${id} 的 category 应为 Hover AI`);
    // title 前不重复 category（避免命令面板显示成「Hover AI: Hover AI: xxx」）。
    assert.ok(!(command.title ?? '').startsWith('Hover AI'), `${id} 的 title 重复了 category`);
  }
});

/* ------------------------------------------------------------------ */
/* 2. contributes.configuration                                         */
/* ------------------------------------------------------------------ */

test('清单：contributes.configuration 包括原有设置与 OpenAI 连接设置', () => {
  const configuration = readManifest().contributes?.configuration;
  assert.ok(configuration !== undefined, 'package.json 缺少 contributes.configuration');
  assert.equal(configuration.title, 'Hover AI', 'configuration.title 应为 Hover AI');

  const properties = configuration.properties;
  assert.ok(properties !== undefined, 'configuration 缺少 properties');
  const actualKeys = Object.keys(properties);
  assert.equal(actualKeys.length, EXPECTED_PROPERTY_KEYS.length);
  assert.deepEqual(
    [...actualKeys].sort(),
    [...EXPECTED_PROPERTY_KEYS].sort(),
    `properties 键集合与 03 §7.3 不一致：实际 ${JSON.stringify([...actualKeys].sort())}`,
  );
});

test('清单：每个配置项都有真实说明（description 或 markdownDescription 长度 ≥ 10）', () => {
  const properties = readManifest().contributes?.configuration?.properties ?? {};
  for (const [key, property] of Object.entries(properties)) {
    // 03 §7.3 要求「每一项都要在 description 里说清『改了会怎样』」，不能只写「这是什么」。
    // 长度阈值 10 只拦一句空话（例如「日志级别」本身），不判断语义质量。
    const text = property.description ?? property.markdownDescription ?? '';
    assert.equal(typeof text, 'string', `${key} 的 description 不是字符串`);
    assert.ok(
      text.length >= 10,
      `${key} 的 description 太短（${text.length} 字）：${JSON.stringify(text)}；应写清改了会怎样`,
    );
  }
});

test('清单：所有数值型配置项都带 minimum 与 maximum', () => {
  const properties = readManifest().contributes?.configuration?.properties ?? {};
  for (const [key, property] of Object.entries(properties)) {
    if (property.type !== 'number') continue;
    assert.equal(typeof property.minimum, 'number', `${key} 缺少 minimum`);
    assert.equal(typeof property.maximum, 'number', `${key} 缺少 maximum`);
    assert.ok(
      (property.minimum ?? 0) <= (property.maximum ?? 0),
      `${key} 的 minimum 大于 maximum`,
    );
    const defaultValue = property.default;
    assert.equal(typeof defaultValue, 'number', `${key} 的 default 不是 number`);
    assert.ok(
      (defaultValue as number) >= (property.minimum as number) &&
        (defaultValue as number) <= (property.maximum as number),
      `${key} 的 default=${String(defaultValue)} 落在 [${String(property.minimum)}, ${String(property.maximum)}] 之外`,
    );
  }
});

test('清单：layerMaxTokens 是 object，默认值为 01 §2.0 的五层数值', () => {
  const layerMaxTokens = readManifest().contributes?.configuration?.properties?.['hoverAi.layerMaxTokens'];
  assert.ok(layerMaxTokens !== undefined, '缺少 hoverAi.layerMaxTokens');
  assert.equal(layerMaxTokens.type, 'object');
  assert.deepEqual(layerMaxTokens.default, { L0: 66, L1: 158, L2: 388, L3: 710, L4: 365 });
  // 01 §2.0 是数值的权威，这里只做展示与覆盖——描述里必须写明这一分工。
  assert.match(layerMaxTokens.description ?? '', /01 §2\.0/);
});

/* ------------------------------------------------------------------ */
/* 3. activationEvents（03 §0.2 / PROGRESS U3 的硬裁定）                */
/* ------------------------------------------------------------------ */

test('清单：activationEvents 不为空，且含 cpp/c/onStartupFinished', () => {
  const events = readManifest().activationEvents;
  assert.ok(Array.isArray(events), 'package.json 缺少 activationEvents');
  // 改成 `[]` 会让悬停永远不激活扩展（03 §0.2）：命令能被自动推导出 onCommand，
  // 悬停不会触发任何命令，而 HoverProvider 必须先 activate 才能注册。
  assert.notEqual(events.length, 0, 'activationEvents 不得为空数组（03 §0.2 / PROGRESS U3）');
  for (const required of REQUIRED_ACTIVATION_EVENTS) {
    assert.ok(events.includes(required), `activationEvents 缺少 ${required}：实际 ${JSON.stringify(events)}`);
  }
});

/* ------------------------------------------------------------------ */
/* 4. keybindings                                                       */
/* ------------------------------------------------------------------ */

test('清单：explainSymbol 的键位是 ctrl+alt+h（mac 为 cmd+alt+h），且只有这一条', () => {
  const keybindings = readManifest().contributes?.keybindings;
  assert.ok(Array.isArray(keybindings), 'package.json 缺少 contributes.keybindings');
  // 05 §2.2 只规定了 Ctrl+Alt+H 一个键位；03 §3.4 明确 retryThis / showLog 不绑默认键。
  assert.equal(keybindings.length, 1, `keybindings 只应有 explainSymbol 一条，实际 ${keybindings.length} 条`);

  const entry = keybindings[0];
  assert.equal(entry?.command, 'hoverAi.explainSymbol');
  assert.equal(entry?.key, 'ctrl+alt+h');
  assert.equal(entry?.mac, 'cmd+alt+h');
});

/* ------------------------------------------------------------------ */
/* 5. contributes.viewsContainers / contributes.views（03 §4.1）        */
/* ------------------------------------------------------------------ */

test('清单：Hover AI 有独立的活动栏容器，容器 id 不含点', () => {
  const viewsContainers = readManifest().contributes?.viewsContainers;
  assert.ok(viewsContainers !== undefined, 'package.json 缺少 contributes.viewsContainers');

  const slots = Object.keys(viewsContainers);
  assert.equal(slots.length, 1, `viewsContainers 只应有 1 个位置键，实际 ${JSON.stringify(slots)}`);
  assert.equal(
    slots[0],
    VIEW_CONTAINER_SLOT,
    `viewsContainers 的位置键应为 ${VIEW_CONTAINER_SLOT}，实际 ${String(slots[0])}`,
  );

  const containers = viewsContainers[VIEW_CONTAINER_SLOT];
  assert.ok(Array.isArray(containers), `viewsContainers.${VIEW_CONTAINER_SLOT} 不是数组`);
  // 只允许一个容器。早期版本另有一个镜像容器（`hoverAi-panel-left-container`）用来
  // 「并排看两份」，但它与主视图共享同一个 `PanelController`，多出来的是活动栏里
  // 第二个 Hover AI 图标和一份重复入口，不是第二个会话。
  assert.deepEqual(containers.map((entry) => entry.id), [PANEL_CONTAINER_ID]);
  assert.ok(containers.every((entry) => /^[a-zA-Z0-9_-]+$/.test(entry.id ?? '')));

  const container = containers[0];
  assert.ok(container !== undefined, '容器描述符缺失');
  assert.equal(
    container.id,
    PANEL_CONTAINER_ID,
    `容器 id 应为 ${PANEL_CONTAINER_ID}，实际 ${String(container.id)}`,
  );
  // 硬约束 1：schema 的 pattern 是 ^[a-zA-Z0-9_-]+$，用点连接会被静默拒绝。
  assert.match(
    container.id ?? '',
    /^[a-zA-Z0-9_-]+$/,
    `容器 id 只允许 [A-Za-z0-9_-]，实际 ${JSON.stringify(container.id)}`,
  );
  assert.equal(container.title, 'Hover AI', '容器 title 应为 Hover AI');
});

test('清单：容器描述符带 icon 且 media/panel.svg 在磁盘上存在', () => {
  const container = readManifest().contributes?.viewsContainers?.[VIEW_CONTAINER_SLOT]?.[0];
  assert.ok(container !== undefined, '容器描述符缺失');
  // 硬约束 4：schema 的 required 含 icon。缺了运行时能过，但 schema 标红、图标退化。
  assert.equal(container.icon, PANEL_ICON, `容器 icon 应为 ${PANEL_ICON}，实际 ${String(container.icon)}`);
  // icon 指向不存在的文件时 VS Code 只静默不显示图标，所以这里同时校验文件真实存在。
  const iconPath = join(REPO_ROOT, PANEL_ICON);
  assert.ok(existsSync(iconPath), `icon 指向的文件不存在：${iconPath}`);
  assert.ok(statSync(iconPath).size > 0, `icon 文件是空文件：${iconPath}`);
});

test('清单：views 的键逐字符等于容器 id，view 描述符齐备且带 icon', () => {
  const contributes = readManifest().contributes;
  const containerId = contributes?.viewsContainers?.[VIEW_CONTAINER_SLOT]?.[0]?.id;
  assert.ok(containerId !== undefined, '取不到容器 id，无法比对 views 的键');

  const views = contributes?.views;
  assert.ok(views !== undefined, 'package.json 缺少 contributes.views');

  assert.deepEqual(Object.keys(views), [containerId], 'views 只应有主视图一个键（不再有 mirror 容器）');

  const descriptors = views[containerId];
  assert.ok(Array.isArray(descriptors), `views[${JSON.stringify(containerId)}] 不是数组`);
  assert.equal(descriptors.length, 1, `该容器下应恰好 1 个 view，实际 ${descriptors.length}`);

  const view = descriptors[0];
  assert.ok(view !== undefined, 'view 描述符缺失');
  assert.equal(view.type, 'webview', `view type 应为 webview，实际 ${String(view.type)}`);
  assert.equal(view.name, '讲解', `view name 应为 讲解，实际 ${String(view.name)}`);
  // 硬约束 4：两个描述符的 required 都含 icon（03 §4.1「两处都要给」）。
  assert.equal(view.icon, PANEL_ICON, `view icon 应为 ${PANEL_ICON}，实际 ${String(view.icon)}`);
});

test('清单：面板 view 的 when 绑定 config.hoverAi.enabled，且容器本身不加 when', () => {
  const contributes = readManifest().contributes;
  const containerId = contributes?.viewsContainers?.[VIEW_CONTAINER_SLOT]?.[0]?.id;
  assert.ok(containerId !== undefined, '取不到容器 id');

  const view = contributes?.views?.[containerId]?.[0];
  assert.ok(view !== undefined, 'view 描述符缺失');

  // 为什么必须是这个**裸键**而不是 `config.hoverAi.enabled == true`：
  // 当 `==` 右侧不是引号串时，when 解析器会把它优化成「键是否存在」的 Defined 表达式
  // （vscode 1.96 `src/vs/platform/contextkey/common/contextkey.ts` 中
  //  `ContextKeyExpr.deserialize` 的 `case 'true': return ContextKeyExpr.has(key)`），
  // 而 Defined 求值只做 `!!context.getValue(key)`。`config.*` 的值是布尔，
  // 关掉开关时取到 `false` → 求值为假 → view 隐藏，语义正确。
  // 反例：若写成带引号的 `config.hoverAi.enabled == 'true'`，全局配置里该项无用户值时
  // 取到的是布尔 `true`，`true == 'true'` 为 false，会**默认隐藏面板**——这是最危险的
  // 静默退化，所以这里逐字符锁死，禁止加引号。
  assert.equal(
    view.when,
    'config.hoverAi.enabled',
    `面板 view 的 when 应为 config.hoverAi.enabled（不加引号、不写 ==），实际 ${JSON.stringify(view.when)}`,
  );

  // 为什么容器描述符不能有 when：`viewsContainers` 的 JSON schema 只声明 id/title/icon
  // 三个属性（vscode 1.96 `viewsExtensionPoint.ts` 的 `viewsContainerSchema`），
  // 没有任何消费 when 的代码——写了也只是被忽略的垃圾字段（1.148 起该 schema 还加了
  // `additionalProperties: false`，会直接标红）。容器收不收得掉是 VS Code 的固有行为，
  // 不在这里修。
  const container = contributes?.viewsContainers?.[VIEW_CONTAINER_SLOT]?.[0];
  assert.ok(container !== undefined, '容器描述符缺失');
  assert.ok(
    !Object.hasOwn(container, 'when'),
    '容器描述符不支持 when（viewsContainers schema 只有 id/title/icon），不要试图在这里修容器图标',
  );
});

test('清单：views 里的 view id 逐字符等于 panel.ts 的 PANEL_VIEW_TYPE', () => {
  // 03 §4.1 硬约束 3 的唯一自动化防线：manifest 与源码常量对不上时，
  // registerWebviewViewProvider 静默不生效，运行时没有任何醒目报错。
  const viewType = readPanelViewType();
  const manifest = readManifest();
  const actualContainerId = manifest.contributes?.viewsContainers?.[VIEW_CONTAINER_SLOT]?.[0]?.id;
  assert.ok(actualContainerId !== undefined, '取不到容器 id');

  const viewId = manifest.contributes?.views?.[actualContainerId]?.[0]?.id;
  assert.ok(viewId !== undefined, `取不到 views[${JSON.stringify(actualContainerId)}][0].id`);
  assert.match(viewId, /^[a-zA-Z0-9_-]+$/, `view id 只允许 [A-Za-z0-9_-]，实际 ${JSON.stringify(viewId)}`);
  assert.equal(
    viewId,
    viewType,
    `views 的 view id 必须逐字符等于 src/vscode/panel.ts 的 PANEL_VIEW_TYPE：` +
      `源码 ${JSON.stringify(viewType)}，manifest ${JSON.stringify(viewId)}`,
  );
});

/* ------------------------------------------------------------------ */
/* 6. 入口与版本号                                                      */
/* ------------------------------------------------------------------ */

test('清单：main 指向 ./dist/extension.js', () => {
  assert.equal(readManifest().main, './dist/extension.js');
});

/**
 * `extensionKind` 必须显式声明为 `["workspace"]`，且**只含 workspace**。
 *
 * 为什么这条值得单独守（它没有任何代码引用，改错了没人会发现）：
 *
 * 本扩展的实际使用场景是 **Remote-SSH 连接远程主机**。
 * 它要做的事全部依赖「工作区侧」的能力：
 * - `workspace.fs` / `workspace.textDocuments` 读 `L2/source/` 的源码；
 * - `registerWebviewViewProvider` 的 `viewsContainers` 也是 workspace 侧；
 * - `context.globalStorageUri` 要落在远端（日志、将来的 SQLite）。
 *
 * 不声明时 VS Code 按能力推断，通常也会装到 remote；但**推断不是契约**——
 * 某些连接方式或以后的推断规则变化可能让它落到 UI 侧，那时 `workspace.fs`
 * 读到的是**客户端**的文件系统，而 `L2/source/` 在远程主机上，于是源码一律读不到。
 * 表现是「悬停只出符号块、内容块永远空」，日志里还没有错误——极难排查。
 *
 * 断言写成「数组且恰好等于 ['workspace']」而不是 `includes('workspace')`：
 * 写成 `['workspace', 'ui']` 时 VS Code 允许两端都装，反而更容易装错一侧。
 */
test('清单：extensionKind 恰好是 ["workspace"]（Remote 场景下必须装在远端）', () => {
  const kind = readManifest().extensionKind;
  assert.ok(kind !== undefined, 'package.json 缺少 extensionKind；Remote-SSH 场景下必须显式声明，否则可能装到 UI 侧而读不到 L2/source/');
  assert.deepEqual(kind, ['workspace'], `extensionKind 必须恰为 ["workspace"]，实际 ${JSON.stringify(kind)}`);
});

test('清单：version 属于 M3（0.3.x，05 §2.3 的 0.M.0 规则 + §3.5 同里程碑 patch 重打包）', () => {
  // 05 §2.3 规定里程碑号进次版本位（M3 = 0.3.0）；§3.5 允许同一里程碑内用 patch 重打包
  // （0.3.0 → 0.3.1）。package.sh 第 5 步默认就是 patch，所以这里不能钉死 patch 位，
  // 否则每次重打包都会让这条断言失败。守住「主/次版本 = 0.3」这个里程碑口径即可。
  const version = readManifest().version;
  assert.ok(version !== undefined, 'package.json 缺少 version 字段');
  assert.match(version, /^0\.3\.\d+(?:\+\d{8}\.\d+)?$/, `version 必须属于 M3（0.3.x），实际 ${JSON.stringify(version)}`);
});

/**
 * 安全：**会发令牌和代码片段的两个配置项必须是 `application` 作用域**。
 *
 * ## 这条测试防的是什么
 *
 * `hoverAi.baseUrl` 决定「令牌发往哪里、代码片段发往哪里」；`hoverAi.authMode`
 * 决定「令牌从哪里取」。两者的默认作用域是 `window`，意味着仓库里的
 * `.vscode/settings.json` 可以覆盖它们——而这恰恰是最危险的一条路：
 *
 * 用户 clone 一个仓库、打开、悬停一个符号，插件就会把网关令牌 POST 到仓库
 * 自带的 `baseUrl` 指向的地址，同时把源码片段一起送过去。**用户不需要做错任何事，
 * 只是打开了一个仓库。**
 *
 * `scope: "application"` 让这两个键只能由**用户设置**或**远程机器设置**指定，
 * 工作区级配置改不动它们（VS Code 官方 contribution points 文档的 scope 表：
 * `application` = 「可在用户设置中配置，且仅在远程场景下可在远程机器设置中配置」）。
 *
 * ## 为什么用 application 而不是 machine
 *
 * 这个插件主要在 Remote-SSH 下跑（`extensionKind: ["workspace"]`）。`machine` 作用域
 * 在远程场景下**只能**写在机器级设置里，用户在本机改不了，而本项目实测的用法正是
 * 「本机开跳板、Remote 侧指向它」——`machine` 会把这条已经跑通的路径堵死。
 * `application` 保留了远程机器设置这条能力，只砍掉工作区覆盖，正好是需要的边界。
 *
 * 服务选择和 OpenAI 模型也只能由用户设置指定。
 */
test('清单：连接相关配置必须是 application 作用域', () => {
  const properties: Record<string, ConfigurationProperty> | undefined =
    readManifest().contributes?.configuration?.properties;
  assert.ok(properties !== undefined, 'package.json 缺少 contributes.configuration.properties');
  const APP_SETTINGS = ['hoverAi.baseUrl', 'hoverAi.authMode', 'hoverAi.provider', 'hoverAi.openAiModel'];

  for (const key of APP_SETTINGS) {
    const prop: ConfigurationProperty | undefined = properties[key];
    assert.ok(prop !== undefined, `package.json 缺少配置项 ${key}`);
    assert.equal(
      prop.scope,
      'application',
      `${key} 的 scope 必须是 "application"（当前 ${JSON.stringify(prop.scope)}）。` +
        `默认的 window 作用域允许仓库内 .vscode/settings.json 覆盖它，` +
        `这会让「打开一个恶意仓库」变成「把令牌和源码片段发给任意地址」；` +
        `改成 machine 又会堵死 Remote-SSH 下的本机跳板用法。`,
    );
  }

  // 反向：不能有人顺手把别的配置项也设成 application（会无谓缩小用户可配置面）
  const others = Object.entries(properties)
    .filter(([key]) => !APP_SETTINGS.includes(key) && key !== 'hoverAi.projectProfile')
    .filter(([, prop]: [string, ConfigurationProperty]) => prop.scope !== undefined);
  assert.deepEqual(
    others.map(([key]) => key),
    [],
    `除 ${APP_SETTINGS.join(' / ')} 外不应有其他配置项声明 scope，实际多出：${others.map(([k]) => k).join(', ')}`,
  );
  assert.equal(properties['hoverAi.projectProfile']?.scope, 'resource');
});

/* ------------------------------------------------------------------ */
/* 7. 自检：扫描管线本身有效                                             */
/* ------------------------------------------------------------------ */

test('自检：命令和配置清单没有重复项', () => {
  assert.equal(new Set(EXPECTED_COMMAND_IDS).size, EXPECTED_COMMAND_IDS.length, '命令 id 表里有重复项');
  assert.equal(new Set(EXPECTED_PROPERTY_KEYS).size, EXPECTED_PROPERTY_KEYS.length, '配置键表里有重复项');
  assert.ok(
    EXPECTED_PROPERTY_KEYS.every((key) => key.startsWith('hoverAi.')),
    '配置键必须全部挂在 hoverAi. 下',
  );
});

/* ------------------------------------------------------------------ */
/* 8. 右键菜单：阅读入口与「解释选中代码」放在一起                         */
/* ------------------------------------------------------------------ */

test('清单：右键菜单把「跳到相关定义」和「解释选中代码」放在同一组', () => {
  const contextMenu = readManifest().contributes?.menus?.['editor/context'] ?? [];
  const byCommand = new Map(contextMenu.map((item) => [item.command, item]));

  const goto = byCommand.get('hoverAi.gotoFuzzy');
  const explain = byCommand.get('hoverAi.explainSelection');
  assert.ok(goto !== undefined, '右键菜单里缺少 hoverAi.gotoFuzzy：跳转只能从命令面板进，\n' +
    '这与「选中代码 → 右键 → 解释」的既有手势不一致。');
  assert.ok(explain !== undefined, '右键菜单里缺少 hoverAi.explainSelection');

  // 两条必须在同一个分组前缀下，否则 VS Code 会在它们之间插入别的扩展的菜单项。
  const groupOf = (item: MenuItemContribution): string => (item.group ?? '').split('@')[0] ?? '';
  assert.equal(
    groupOf(goto),
    groupOf(explain),
    `两条右键菜单项必须同组（实际 goto=${goto.group}，explain=${explain.group}）`,
  );

  // 跳转不需要选区：`queryTextFrom` 在空选区时取光标下的词，所以当条件里不能有
  // `editorHasSelection`——否则「只在词上右键」时菜单项会消失，而那是更常见的用法。
  assert.ok(
    !/editorHasSelection/.test(goto.when ?? ''),
    `gotoFuzzy 的 when 不应要求 editorHasSelection（实际 ${JSON.stringify(goto.when)}）：` +
      '空选区时光标下的词就是查询文本，要求选区会让常见用法看不到菜单项。',
  );
  assert.ok(
    /config\.hoverAi\.enabled/.test(goto.when ?? ''),
    `gotoFuzzy 的 when 必须跟随 hoverAi.enabled（实际 ${JSON.stringify(goto.when)}）`,
  );
  assert.ok(
    /\^\(cpp\|c\)\$/.test(goto.when ?? ''),
    `gotoFuzzy 的 when 必须限制在 cpp/c（实际 ${JSON.stringify(goto.when)}）`,
  );
});
