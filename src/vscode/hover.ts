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
import { ALLOWED_COMMANDS, renderHoverCompact, renderHoverModel } from '../core/render.ts';
import type { Logger } from '../core/log.ts';
import {
  createAnchorCache, createCoreDeps, confidenceFromMemory, definitionFromMemory, definitionUriOf,
  documentRevisionOf,
  editorFontSize, explanationRef, hoverFromLines, rememberAnchor,
} from './adapters.ts';
import type { HoverAiConfigSnapshot } from './config.ts';
import { clangdActive, resolveHoverSymbolRange } from './definition.ts';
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
      // 本次悬停只读一次配置：让位判定与镜像键的 cacheScope 用同一份快照。
      const snapshot = deps.getConfig();
      // 极简模式下**让位**：VS Code 对同一位置的多个 HoverProvider 是累加语义
      // （03 §2.3）。符号块自身最多三行（标题 / 种类·位置 / 定义或定位到本行），叠在
      // 极简卡（最多 5 行，按显示行数算，见 `render.ts` 的 `COMPACT_MAX_LINES`）之上
      // 会让悬停高度接近翻倍，标题与位置还各重复一遍。
      //
      // 让位是安全的：极简卡自带标题、种类与定义位置，「详细解释」链接携带完整符号
      // 身份，展开后什么都不会少。完整版（关掉 `hoverAi.hoverCompact`）里符号块原样保留。
      //
      // `coreDeps === null` 时不让位：那时内容块永远返回 undefined（`:94`），让位会让
      // 悬停变成空白，比重复更糟。
      if (coreDeps !== null && snapshot.hoverCompact) return undefined;
      const built = anchorCache.at(document, position);
      if (built === null) return undefined;
      rememberAnchor(anchors, document, position, built.anchor, built.ref);
      const { word, relPath, line } = built.ref;
      // 符号块是同步路径，拿不到本次探测；能拿到的只有「同一符号已有抽取结果」时
      // 镜像里的那份真定义与置信度（内容块写入）。取不到就传 null，第三行退回「定位到本行」。
      const definition = definitionFromMemory(memory, built.ref, snapshot);
      const confidence = confidenceFromMemory(memory, built.ref, snapshot);
      const lines = symbolFactsMarkdown(
        word ?? '', relPath, line, definitionUriOf(document, line), null, confidence, definition,
      );
      return hoverFromLines(lines, built.anchor.wordRange, ALLOWED_COMMANDS);
    },
  };

  // 内容块：唯一允许 await 的 provider；超时/取消/缓存/离线全在 core（03 §2.5 S2/S4）。
  const contentProvider: vscode.HoverProvider = {
    async provideHover(document, position, token) {
      const built = anchorCache.at(document, position);
      if (built === null) return undefined;
      // 文档符号纠正（`Application::init` 这类被正则整段吞掉的限定名）。
      //
      // 时序约束：符号块 provider 是**同步**的、先于本函数运行并已用当前缓存的
      // `wordRange` 构造了 `Hover`。若这里直接换掉范围，同一次悬停里两个 `Hover.range`
      // 就会不同（`03` §2.3 的硬失败模式：框内微移鼠标时后到的块被静默过滤）。
      // 所以本次只做两件事，都不改本次渲染用的范围：
      // 1. 把纠正结果写回缓存——同一 `(文档, 版本, 行, 列)` 的后续悬停，两个 provider
      //    读到的就是纠正后的范围，仍然逐字符相同；
      // 2. 用纠正后的**名字**去解释（`ref.word` / `ref.character`），这是读者真正要看
      //    的那个符号。
      // clangd 不在场时 `clangdActive()` 同步返回 false，不 await 任何东西，行为与
      // 改造前逐字节相同。
      //
      // 只在**正则确实多吞了东西**时查符号树：`[\w:~]+` 会把 `Application::init`
      // 整段当成一个词，而读者停在 `init` 上时该解释的是 `init`。普通单词（`init`）
      // 的取词结果与符号树的选中范围一致，查一次只会多付一次最多 150ms 的命令往返，
      // 换不来任何差别——悬停是高频动作，这一类查询必须按需发生。
      // 定义探测（`probeDefinition`）会另做一次 150ms 的命令查询，但它与令牌/客户端
      // 准备并发，且只在真正发请求（L0/L1）时发生，不是每次悬停都付。
      let hoverRef = built.ref;
      if (clangdActive() && built.ref.word !== null && built.ref.word.includes('::')) {
        const refined = await resolveHoverSymbolRange(document, position);
        if (refined !== null) {
          anchorCache.refine(document, position, refined);
          if (refined.word !== null && refined.word !== hoverRef.word) {
            // 只换名字与列，其余身份字段（文档版本、快照指纹）保持首次构造时的值。
            // 与 `refine` 往缓存里写的那一份保持同一口径（它也只在这两个字段上换），
            // 否则内容块写镜像用的键与符号块读镜像用的键会差一个字符。
            hoverRef = {
              ...hoverRef,
              word: refined.word,
              character: refined.wordRange.start.character,
            };
          }
        }
      }
      rememberAnchor(anchors, document, position, built.anchor, hoverRef);
      if (coreDeps === null) return undefined; // 未注入解释器：只保留符号块（兜底）
      // 本次悬停只读一次配置：core 的 settings 与下面的 maxLines 用同一份快照。
      const snapshot = deps.getConfig();
      const controller = new AbortController();
      // 03 §2.5 S4：L0 可 abort，L1 必须保留（L1 的 controller 在 core 内，不受此处影响）。
      token.onCancellationRequested(() => {
        if (shouldAbortOnCancel('L0')) controller.abort();
      });
      const ref = explanationRef(hoverRef, snapshot);
      const result = await resolveContentHover(ref, coreDeps(snapshot), controller.signal);
      if (result === null || documentRevisionOf(document) !== ref.documentRevision
        || explanationRef(ref, deps.getConfig()).cacheScope !== ref.cacheScope) return undefined;
      // 03 §7.2：`hoverMaxLines === 0` 表示「按编辑器字号自动算」，由 core/config.ts 的
      // `computeHoverMaxLines` 给出（`render.ts` 的 `<= 0` 只是不限行的兜底）。
      const opt = {
        maxLines: computeHoverMaxLines(snapshot.hoverMaxLines, editorFontSize()),
        maxWidthPx: HOVER_MAX_WIDTH_PX,
      };
      // 极简形态是默认（`hoverAi.hoverCompact`，默认 true）：它自带 5 行硬上限（按显示
      // 行数算，见 `render.ts` 的 `COMPACT_MAX_LINES`），与 `hoverMaxLines`（6–14 行）
      // 是两套预算，所以不把 `opt` 传进去。关掉开关时逐字节回到完整版，
      // `hoverMaxLines` 照旧生效。
      const lines = snapshot.hoverCompact
        ? renderHoverCompact(result.vm, { allowedCommands: ALLOWED_COMMANDS })
        : renderHoverModel(result.vm, opt);
      return hoverFromLines(lines, built.anchor.wordRange, ALLOWED_COMMANDS);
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
