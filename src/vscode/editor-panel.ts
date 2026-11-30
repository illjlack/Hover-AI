/**
 * 编辑器区的讲解面板（`WebviewPanel`，`ViewColumn.Beside`）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么要单独一个文件
 * ─────────────────────────────────────────────────────────────────────────
 * 编辑器面板与侧栏面板的**内容、层请求、追问、重试、定位完全同一套**，差别只有
 * 「谁来承载」：侧栏是 `WebviewView`（要 `show()` / 有 `visible`），编辑器区是
 * `WebviewPanel`（要自己 `reveal()`、可被用户随手关掉）。所以这里只做装配：
 * `EditorPanelController extends PanelController`，复用父类的消息解析、状态机与
 * 请求编排，自己只负责「创建/复用/销毁 `WebviewPanel`」与「打开时请求哪几层」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 两条与侧栏**刻意不同**的行为（都来自任务要求）
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **同一符号只开一个面板**：已经开着就往里刷状态并 `reveal`，不新开。判断依据是
 *    父类的状态本身——控制器永远只服务「当前符号」这一个面板，所以只要面板还活着，
 *    它就是那个符号的面板；符号变了也只是把新状态推进去。
 * 2. **打开时不预请求 L2/L3**：只请求 L0/L1（首屏要有可读内容），L2/L3 等用户点顶部
 *    分级条。这与侧栏 `openPanel`「一次并发发四层」的老行为不同——那条路径是「用户
 *    点了命令，愿意等全部」，编辑器面板的交互承诺是「点哪个看哪个」，预请求会让一次
 *    打开变成 4 次计费。L1 在已有内容时也不重发（层还是 `content` 就跳过）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 生命周期
 * ─────────────────────────────────────────────────────────────────────────
 * - 面板的「活着」只由控制器的 `editor` 槽位表达（父类 `attachEditorWebview` 挂载、
 *   `onEditorDisposed` 摘除）；子类只额外存一个标题后缀（`titleSuffix`），它只是
 *   显示用的字符串，不参与「面板是否还活着」的判断。
 * - 用户关面板 → `onDidDispose` → 父类摘槽位、释放消息与销毁订阅、abort 在途请求。
 *   子类不需要再清一遍：它没有额外的监听器或定时器。
 * - 控制器 `dispose()`（扩展停用 / `hoverAi.enabled` 关掉）→ 父类关闭面板句柄，
 *   `onDidDispose` 同步走一遍同样的清理。
 */

import * as vscode from 'vscode';
import type { PanelLayer, PanelSymbol } from '../core/panel-model.ts';
import { PanelController } from './panel.ts';
import type { PanelDeps } from './panel.ts';

/** 控制器对外暴露的打开选项（与侧栏 `showSymbol` 的选项取交集 + 打开位置）。 */
export interface EditorPanelOpenOptions {
  /**
   * 打开时不抢焦点（默认 true）。
   *
   * 编辑器区面板一打开就会把编辑器挤到旁边；从悬停卡片点进来时用户的注意力还在
   * 代码上，默认 `preserveFocus: true` 与侧栏 `openPanel` 同一口径。
   */
  preserveFocus?: boolean;
  /** 预置问题（有 L1 trap 时调用方可以给一版更贴切的）。 */
  presets?: readonly string[];
}

export class EditorPanelController extends PanelController {
  /** 面板标题里的符号名。`WebviewPanel.title` 是面板环境的唯一头衔，随符号刷新。 */
  private titleSuffix: string | null = null;

  constructor(deps: Omit<PanelDeps, 'mode'>) {
    super({ ...deps, mode: 'editor' });
  }

  /**
   * 打开（或复用）编辑器面板并展示某个符号。
   *
   * 流程与侧栏 `showSymbol` 的差别只在「展示」这一步，本地状态变更全部交给父类的
   * `enterSymbol`：
   * 1. `enterSymbol(symbol, presets)`：清旧选区讲解、切符号、按需 abort 旧符号在途请求、
   *    重算预置问题；
   * 2. 没有面板 → 创建并挂载；有面板 → 只 `reveal`；
   * 3. 把新状态推给 webview（父类 `refresh()` 内部就是 `pushState`）；
   * 4. 只对**仍是骨架**的 L0/L1 发请求（不碰 L2/L3，也不重发已有内容）。
   *
   * 第 4 步用 `retry` 而不是 `setLevel`：`retry` 是无条件的「重新请求这一层」，
   * 适合「这个符号刚切过来、四层全被重置成骨架」的场景；`setLevel` 会同时改顶部
   * 分级条的选中态，而打开面板时用户并没有点任何一级。
   */
  override async showSymbol(symbol: PanelSymbol, opts: EditorPanelOpenOptions = {}): Promise<void> {
    if (this.isDisposed()) return;
    // 与父类 `showSymbol` 同一口径地清掉选区讲解：本控制器目前只被 `showSymbol` 驱动
    // （编辑器区不承载选区/历史讲解），这一步当前是防御性的，但两条入口的「切到这个
    // 符号之前先收尾上一种展示」必须一致，否则以后给编辑器区接选区讲解时会串。
    this.resetCodeAnalysis();
    const previous = this.enterSymbol(symbol, opts.presets);
    // 换了符号：分级条拨回 L1，与下面请求的 L0/L1 对齐（旧符号选中的 L2/L3 此时
    // 已是骨架，留着会让正文显示一层没人请求过的灰条）。同一符号重开则保留用户的选择。
    if (previous !== null) this.resetActiveLevel();
    this.titleSuffix = symbol.name;
    if (!this.hasEditorWebview()) {
      this.createPanel(opts.preserveFocus ?? true);
    } else {
      // 复用面板时标题必须跟着符号改：内容换了而头衔没换，读者会以为点了没反应。
      this.setEditorTitle(this.titleOf(symbol));
      this.revealEditor(opts.preserveFocus ?? true);
    }
    // 父类的 `refresh()` 是「扩展侧主动推一次 state」，这里正好需要它：
    // 新面板也许还没握手（`post` 会跳过未 ready 的承载，`onReady` 时补发），
    // 已握手的面板立刻拿到切换后的标题与骨架。
    this.refresh();
    const pending: PanelLayer[] = [];
    for (const layer of ['L0', 'L1'] as const) {
      if (this.layerIsSkeleton(layer)) pending.push(layer);
    }
    // 并发发起，理由与侧栏 `openPanel` 相同：逐层 await 会把两层的等待时间相加。
    for (const layer of pending) {
      void this.retry(layer).catch((err: unknown) => {
        // `retry` 内部已吞掉请求异常，这里只兜「同步投递状态本身抛错」这种极端情况；
        // 不在这里弹通知，避免两条错误出口。
        this.logEditor('panel.editor.layerFailed', { layer, error: err instanceof Error ? err.message : String(err) });
      });
    }
    this.logEditor('panel.editor.showSymbol', { symbolId: symbol.symbolId, requested: pending });
  }

  /**
   * 创建编辑器面板。`preserveFocus` 只影响首帧焦点；后续 `reveal` 由调用方决定。
   *
   * `viewType` 用一个**独立**的 id，不与侧栏的 `hoverAi-panel` 共用：单测与真实宿主
   * 都按这个 id 区分「哪块区域」，共用会让 `createWebviewPanel` 的会话恢复（`setState`）
   * 与侧栏视图撞车。
   */
  private createPanel(preserveFocus: boolean): void {
    const panel = vscode.window.createWebviewPanel(
      EDITOR_PANEL_VIEW_TYPE,
      this.titleOf(),
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus },
      {
        // 与侧栏的 `registrationOptions` 同一理由：切到别的标签页再回来不应重载脚本。
        retainContextWhenHidden: true,
        enableScripts: true,
      },
    );
    this.attachEditorWebview(panel, preserveFocus);
  }

  /** 面板标题。符号名里可能带 `::`，直接拼即可，不额外转义（VS Code 原样显示）。 */
  private titleOf(symbol?: PanelSymbol): string {
    const name = symbol?.name ?? this.titleSuffix;
    return name === null ? 'Hover AI 讲解' : `Hover AI 讲解 · ${name}`;
  }

  /** 子类拿不到父类的 `deps`（它是私有字段），日志统一从这里转发一次。 */
  private logEditor(event: string, data?: Record<string, unknown>): void {
    this.log(event, data);
  }
}

/**
 * 编辑器面板的 `WebviewPanel.viewType`。
 *
 * 与侧栏的 `hoverAi-panel` / `hoverAi-panel-left` 区分开：它**不**出现在
 * `package.json` 的 `contributes.views` 里（那是侧栏的注册表），只是一个运行期标识，
 * 用来在宿主里认出「这是讲解面板」，也是单测核对「开的是编辑器区而不是侧栏」的锚点。
 */
export const EDITOR_PANEL_VIEW_TYPE = 'hoverAi-panel-editor' as const;
