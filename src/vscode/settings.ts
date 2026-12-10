/**
 * 扩展侧设置（`hoverAi.*`）的 vscode 薄适配层。
 *
 * 设计约束（本次任务的铁律）：
 * - 本文件**只做翻译**，不含任何判断逻辑——类型校验、越界 clamp、枚举回退全部在
 *   `src/core/config.ts` 的 `normalizeHoverSettings` / `computeHoverMaxLines` 里，
 *   因为那里是纯函数，可以脱离 VS Code 单测（03 §7.3 的「必须做的边界校验」）。
 * - 只 `import type * as vscode`：本层要拿的只有 `WorkspaceConfiguration` 的类型，
 *   不引用任何运行时值。这样即使将来有人误把本文件当 core 模块用，也不会拉进运行时依赖。
 */

import type * as vscode from 'vscode';

import {
  DEFAULT_CONFIG,
  normalizeHoverSettings,
  makeConfig,
} from '../core/config.ts';
import type { ClampNotice, HoverSettings, RuntimeConfig } from '../core/config.ts';

/**
 * 把 `WorkspaceConfiguration` 翻译成 `HoverSettings`。
 *
 * 只负责读：每个键都按 `hoverAi.<key>` 读一次，`undefined`（没设置）原样交给
 * core 层，core 会回退默认值且**不记录 notice**。
 *
 * 为什么不在这里用 `cfg.get<T>(key, default)` 直接带默认值：那样 core 层就再也分不清
 * 「用户没设」与「用户设了默认值」，notice 的语义会漂。默认值的唯一落点是
 * `DEFAULT_HOVER_SETTINGS`。
 */
export function readHoverSettings(cfg: vscode.WorkspaceConfiguration): {
  settings: HoverSettings;
  notices: ClampNotice[];
} {
  // 发送面（baseUrl / authMode）走 `readSendSurfaceSetting`：它们在 package.json 里已声明
  // `scope: "application"`，但**不把安全完全押在清单上**——见该函数的注释。
  const sendNotices: ClampNotice[] = [];
  const baseUrl = readSendSurfaceSetting(cfg, 'baseUrl', sendNotices);
  const authMode = readSendSurfaceSetting(cfg, 'authMode', sendNotices);

  // 逐键读为 unknown：这里的类型契约是「读到什么交什么」，校验在 core。
  const { settings, notices } = normalizeHoverSettings({
    enabled: cfg.get<unknown>('enabled'),
    followupTools: cfg.get<unknown>('followupTools'),
    selectionContextTools: cfg.get<unknown>('selectionContextTools'),
    enabledLanguages: cfg.get<unknown>('enabledLanguages'),
    baseUrl,
    model: cfg.get<unknown>('model'),
    authMode,
    maxOutputTokens: cfg.get<unknown>('maxOutputTokens'),
    temperature: cfg.get<unknown>('temperature'),
    hoverDelayMs: cfg.get<unknown>('hoverDelayMs'),
    hardTimeoutMs: cfg.get<unknown>('hardTimeoutMs'),
    hoverMaxLines: cfg.get<unknown>('hoverMaxLines'),
    hoverCompact: cfg.get<unknown>('hoverCompact'),
    prefetchDelayMs: cfg.get<unknown>('prefetchDelayMs'),
    dailyCallLimit: cfg.get<unknown>('dailyCallLimit'),
    monthlyCallLimit: cfg.get<unknown>('monthlyCallLimit'),
    warmupConcurrency: cfg.get<unknown>('warmupConcurrency'),
    warmupIntervalMs: cfg.get<unknown>('warmupIntervalMs'),
    logLevel: cfg.get<unknown>('logLevel'),
    cacheTtlDays: cfg.get<unknown>('cacheTtlDays'),
    cacheMaxMb: cfg.get<unknown>('cacheMaxMb'),
  });
  return { settings, notices: [...sendNotices, ...notices] };
}

/**
 * 读一个**会往外发送东西**的配置项（`baseUrl` = 令牌与源码片段发往何处；
 * `authMode` = 令牌从哪里取），并**运行期丢弃工作区级来源的值**。
 *
 * ## 为什么清单里的 `scope: "application"` 还不够
 *
 * `scope` 是声明式的，由 VS Code 自己执行。它应当能阻止 `.vscode/settings.json`
 * 覆盖这两个键——但**本仓库没有任何真实宿主上的实测证据**证明 1.148 无例外地做到了
 * 这件事（`docs/VERIFIED-FACTS.md` 里没有这一条）。而这个失效模式的代价是不对称的：
 * 工作区覆盖一旦成功，用户只要打开一个仓库、悬停一个符号，令牌与源码片段就会被
 * POST 到仓库自带的地址。**在这种代价下，「清单大概能拦住」不是一个可接受的前提。**
 *
 * ## 为什么用 `inspect()` 而不是「相信 `cfg.get()` 返回的是用户设置的值」
 *
 * `cfg.get()` 返回的是**合并后**的值，不带来源信息——用户设置与工作区覆盖在它眼里
 * 没有区别。`inspect()` 才有 `workspaceValue` / `workspaceFolderValue` 这两个字段，
 * 能判断「这个值是不是工作区给的」。所以这里逐个检查来源字段，而不是读合并值。
 *
 * ## 丢弃时的行为
 *
 * 返回 `undefined`（= 「用户没设」），让 core 回退到 `DEFAULT_HOVER_SETTINGS`。
 * **不采用工作区那个值、也不采用 `globalValue`**：如果用户确实设了全局值，下一次
 * `inspect()` 里它会出现在 `globalValue` 而 `workspaceValue` 为空，届时正常生效。
 * 只有「工作区确实覆盖了」这一种情况下才走到丢弃分支。
 *
 * 同时记一条 `ClampNotice`：这不是静默失败——状态栏与日志会显示「工作区试图覆盖
 * 网关地址，已忽略」，用户可以据此判断自己打开的仓库是否可疑。
 *
 * @returns 可交给 `normalizeHoverSettings` 的原始值；被丢弃时返回 `undefined`。
 */
function readSendSurfaceSetting(
  cfg: vscode.WorkspaceConfiguration,
  key: 'baseUrl' | 'authMode',
  notices: ClampNotice[],
): unknown {
  const value = cfg.get<unknown>(key);

  // `inspect` **不是** `WorkspaceConfiguration` 的必需成员：真实宿主上有它，但
  // 测试里的假宿主（`extension-host.test.ts` 用纯对象模拟）与某些极旧宿主可能没有。
  // 早先这行写成 `cfg.inspect(...)` 直接调用，在假宿主上抛 `cfg.inspect is not a function`，
  // 把 16 条端到端测试一起打红——这正是「不要假设宿主实现了可选 API」的实例。
  // 缺失时退化为原行为（采用 `get` 的值）：没有来源信息就无从判断，
  // 而宁可不拦也不能让整个扩展在 activate 阶段崩掉。
  if (typeof cfg.inspect !== 'function') return value;
  const inspected = cfg.inspect<unknown>(key);
  if (inspected === undefined) return value;

  // 两个工作区级来源任一非空即视为「工作区试图覆盖」。`workspaceFolderValue` 对应
  // 多根工作区里某个 folder 的 `.vscode/settings.json`，`workspaceValue` 对应单根
  // 工作区的那份——两者都要拦，只拦前者会让多根场景漏过去。
  const workspaceAttempted = inspected.workspaceValue !== undefined || inspected.workspaceFolderValue !== undefined;
  if (!workspaceAttempted) return value;

  // 工作区没有真正胜出（用户同时设了全局值，且 VS Code 已经按优先级采用了全局值）时
  // 不算覆盖成功，不记 notice——否则每次开这种仓库都刷一条假警告。
  const effective = value;
  const workspaceWon =
    effective === inspected.workspaceValue || effective === inspected.workspaceFolderValue;
  if (!workspaceWon) return value;

  notices.push({
    key,
    given: effective,
    used: inspected.globalValue ?? inspected.defaultValue,
    reason:
      `${key} 只能由用户设置或远程机器设置指定，工作区内的 .vscode/settings.json 改了它，已忽略。` +
      `原因：这一项决定令牌与源码片段发往何处，允许工作区覆盖等于「打开一个仓库就可能把令牌送出去」。`,
  });
  // 用全局值（可能为 undefined → core 回退默认值）；绝不返回工作区那个值。
  return inspected.globalValue;
}

/**
 * `HoverSettings` → `RuntimeConfig`（经 `makeConfig` 合并默认值）。
 *
 * 只传 4 项——`RuntimeConfig` 的其余字段在扩展侧没有对应设置项：
 * - `baseUrl` / `model` / `temperature`：直接一一对应；
 * - `maxOutputTokens`：设置项语义就是**全局 cap**（03 §7.3 / 01 §2.0），
 *   所以原样传下去，不在这里再和 `layerMaxTokens` 取 min——那是
 *   `core/llm/client.ts` 的 `effectiveMaxTokens` 的职责，在这里算会让同一规则有两份实现；
 * - `timeoutMs` 保持 `DEFAULT_CONFIG.timeoutMs`（20s 传输层超时）：悬停的 2.5s 上限由
 *   `hardTimeoutMs` 在 provider 侧用 `Promise.race` 管，两者是不同口径（05 §6.1 末行），
 *   不要混用——把 `timeoutMs` 设成 2500 会把背景层的 L1/L2 也一起掐断。
 */
export function toRuntimeConfig(s: HoverSettings): RuntimeConfig {
  return makeConfig({
    baseUrl: s.baseUrl,
    model: s.model,
    maxOutputTokens: s.maxOutputTokens,
    temperature: s.temperature,
  });
}
