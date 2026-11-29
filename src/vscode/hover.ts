/**
 * 两个 HoverProvider（`03` §2.5「两条 provider 的分工」）。本文件是**薄壳**：
 * 取 `SymbolRef` → 调 core → `renderHoverModel` → 包成 `Hover`；一切判断在 `src/core/`
 * （`03` §1.4：本文件超过 120 行就该质疑）。
 *
 * `createHoverProvider` 内部注册 `symbolProvider`，把 `contentProvider` 作为
 * `handle.provider` 返回，由 `registerHover` 用**同一个 `hoverSelector` 数组**注册，
 * 两个 provider 的 `Hover.range` 因此逐字符相同（`03` §2.3）。core 依赖经可选 `core`
 * 字段注入；未注入 `explain` 时内容块仍返回 `undefined`、只剩符号块（兜底供单测）。
 */

import * as vscode from 'vscode';
import { createMemoryLru, type MemoryLru } from '../core/cache/memory.ts';
import { computeHoverMaxLines } from '../core/config.ts';
import type { GatewayState, HoverCoreOverrides, HoverProviderDeps } from '../core/hover-state.ts';
import {
  createAnchorLru, createInteractionGate, resolveContentHover, shouldAbortOnCancel,
  symbolFactsMarkdown, type AnchorLru, type HoverCached,
} from '../core/hover-state.ts';
import { ALLOWED_COMMANDS, renderHoverModel } from '../core/render.ts';
import type { Logger } from '../core/log.ts';
import {
  createAnchorCache, createCoreDeps, definitionUriOf, documentRevisionOf, editorFontSize, explanationRef, hoverFromLines, rememberAnchor,
} from './adapters.ts';
import type { HoverAiConfigSnapshot } from './config.ts';
import type { StatusBar } from './statusbar.ts';

/** `extension.ts` 的接口：两个 provider 共用同一个选择器（`03` §2.1）。 */
export function hoverSelector(languages: readonly string[]): vscode.DocumentSelector {
  return languages.map((language) => ({ language }));
}

/** `03` §2.4 的 hover 宽度上限（`--vscode-hover-maxWidth` 默认 500px）。 */
const HOVER_MAX_WIDTH_PX = 500;

export interface HoverProviderInput {
  getConfig(): HoverAiConfigSnapshot;
  logger: Logger;
  statusBar: StatusBar;
  /** `memory` 收窄成 `MemoryLru`：句柄要 `clear()`，而 core 的 `MemoryLike` 没有它。 */
  core?: Omit<HoverCoreOverrides, 'memory'> & { memory?: MemoryLru<HoverCached> };
}

/** 句柄：`provider` 是内容块（交给 `registerHover` 注册）；`disposable` 管符号块与清理。 */
export interface HoverProviderHandle {
  readonly provider: vscode.HoverProvider;
  readonly disposable: vscode.Disposable;
  dispose(): void;
  readonly anchors: AnchorLru;
  readonly memory: MemoryLru<HoverCached>; // 供清空缓存命令 `clear()`
}

export function createHoverProvider(deps: HoverProviderInput): HoverProviderHandle {
  const anchors = deps.core?.anchors ?? createAnchorLru(16);
  const memory = deps.core?.memory ?? createMemoryLru<HoverCached>({ capacity: 500 });
  const gate = deps.core?.gate ?? createInteractionGate();
  const explainFn = deps.core?.explain;
  const anchorCache = createAnchorCache(8); // 两个 provider 共用：同一个 wordRange 实例（03 §2.3）
  // 装配在 adapters（无判断）；`settings` 用每次 provideHover 开头那一份快照，与 maxLines 同源。
  // 未注入解释器时为 null：内容块直接返回 undefined（只保留符号块），不进 core。
  const coreDeps = explainFn === undefined ? null : (snapshot: HoverAiConfigSnapshot): HoverProviderDeps =>
    createCoreDeps({
      settings: snapshot,
      memory,
      gate,
      explain: explainFn,
      logger: deps.logger,
      gateway: deps.core?.gateway ?? ((): GatewayState => 'online'),
      hasToken: deps.core?.hasToken ?? ((): boolean => true),
      // 配额护栏必须透传到 core：`decide()` 与 L0/L1 重查靠它判额度；漏传则悬停
      // 这条最常用路径完全不记账、不设上限。
      budget: deps.core?.budget,
      statusBar: deps.statusBar,
    });

  // 符号块：不 await 任何 IO，只陈述恒定事实，绝无「正在解释/加载中」（03 §2.3）。
  const symbolProvider: vscode.HoverProvider = {
    provideHover(document, position) {
      const built = anchorCache.at(document, position);
      if (built === null) return undefined;
      rememberAnchor(anchors, document, position, built.anchor, built.ref);
      const { word, relPath, line } = built.ref;
      const lines = symbolFactsMarkdown(word ?? '', relPath, line, definitionUriOf(document, line), null);
      return hoverFromLines(lines, built.anchor.wordRange, ALLOWED_COMMANDS);
    },
  };

  // 内容块：唯一允许 await 的 provider；超时/取消/缓存/离线全在 core（03 §2.5 S2/S4）。
  const contentProvider: vscode.HoverProvider = {
    async provideHover(document, position, token) {
      const built = anchorCache.at(document, position);
      if (built === null) return undefined;
      rememberAnchor(anchors, document, position, built.anchor, built.ref);
      if (coreDeps === null) return undefined; // 未注入解释器：只保留符号块（兜底）
      // 本次悬停只读一次配置：core 的 settings 与下面的 maxLines 用同一份快照。
      const snapshot = deps.getConfig();
      const controller = new AbortController();
      // 03 §2.5 S4：L0 可 abort，L1 必须保留（L1 的 controller 在 core 内，不受此处影响）。
      token.onCancellationRequested(() => {
        if (shouldAbortOnCancel('L0')) controller.abort();
      });
      const ref = explanationRef(built.ref, snapshot);
      const result = await resolveContentHover(ref, coreDeps(snapshot), controller.signal);
      if (result === null || documentRevisionOf(document) !== ref.documentRevision
        || explanationRef(ref, deps.getConfig()).cacheScope !== ref.cacheScope) return undefined;
      // 03 §7.2：`hoverMaxLines === 0` 表示「按编辑器字号自动算」，由 core/config.ts 的
      // `computeHoverMaxLines` 给出（`render.ts` 的 `<= 0` 只是不限行的兜底）。
      const opt = {
        maxLines: computeHoverMaxLines(snapshot.hoverMaxLines, editorFontSize()),
        maxWidthPx: HOVER_MAX_WIDTH_PX,
      };
      return hoverFromLines(renderHoverModel(result.vm, opt), built.anchor.wordRange, ALLOWED_COMMANDS);
    },
  };

  // 只在此处注册 symbolProvider；contentProvider 由 extension.ts 用同一选择器注册（C-7）。
  const disposable = vscode.Disposable.from(
    vscode.languages.registerHoverProvider(hoverSelector(deps.getConfig().enabledLanguages), symbolProvider),
    new vscode.Disposable(() => {
      anchors.clear(); // deactivate 清空 anchorKey Map（§3.3）
      anchorCache.clear();
    }),
  );
  return { provider: contentProvider, disposable, dispose: () => disposable.dispose(), anchors, memory };
}
