/**
 * 状态栏项（05 §2.2 的 M3 交付物；03 §1.3 第 4 步、§7.3 的 clamp 提示出口）。
 *
 * 只负责「把一句状态显示出来」，不判断该显示什么——状态机在 `extension.ts` 与
 * 后续的查询路径里，这里保持成薄壳，便于以后换成假的实现做测试。
 *
 * 文案固定为 05 §2.2 的三个词：就绪 / 查询中 / 离线；启动中与索引未建立是
 * 03 §1.3 / §6.3 额外要求的状态，也必须各有对应文案，否则用户会看到空白的
 * 状态栏项却以为扩展没生效。
 *
 * `tooltip` 必须能显示 `detail`：03 §7.3 要求「配置项越界被 clamp 时，在状态栏
 * tooltip 里记录一次『配置项 X 超出范围，已按 Y 使用』」。这条提示不能弹通知
 * 刷屏，只能走 tooltip，所以 `set()` 的第二个参数是它唯一的入口。
 */

import * as vscode from 'vscode';

/** 状态栏可显示的状态。 */
export type HoverAiStatus = 'starting' | 'ready' | 'querying' | 'unverified' | 'offline' | 'indexMissing';

export interface StatusBar {
  /**
   * 更新状态项。
   * `detail` 是给 tooltip 的补充说明（例如 clamp 提示、离线原因），为空则不显示第二行。
   */
  set(status: HoverAiStatus, detail?: string): void;
  dispose(): void;
}

/**
 * 状态 → 显示文本。图标用内置 codicon：
 * 查询中/启动中用 `sync~spin`（转圈表示在做异步工作），就绪用 `check`，离线用 `cloud-offline`，
 * 索引未建立用 `database`。全部是 VS Code 自带图标，不需要随包资源。
 */
const STATUS_TEXT: Readonly<Record<HoverAiStatus, string>> = {
  starting: '$(sync~spin) HoverAI: 启动中',
  ready: '$(check) HoverAI: 就绪',
  querying: '$(sync~spin) HoverAI: 查询中',
  unverified: '$(question) HoverAI: 连接待确认',
  offline: '$(cloud-offline) HoverAI: 离线',
  indexMissing: '$(database) HoverAI: 索引未建立',
};

/** tooltip 里给每个状态配一句人话，避免只有图标时看不出含义。 */
const STATUS_HINT: Readonly<Record<HoverAiStatus, string>> = {
  starting: '正在读取配置并探测网关。',
  ready: '选中 C/C++ 代码即可在讲解面板查看解释。',
  querying: '正在为选中代码生成解释。',
  unverified: '后台连接检查未通过。读代码时仍可尝试生成讲解。',
  offline: '当前无法生成新讲解。已有讲解可以继续查看。',
  indexMissing: '本地符号索引尚未建立，部分符号可能只有骨架信息。',
};

export function createStatusBar(): StatusBar {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  // 无障碍名称：读屏时不会读出 codicon 语法。
  item.name = 'Hover AI 状态';

  return {
    set(status: HoverAiStatus, detail?: string): void {
      item.text = STATUS_TEXT[status];

      const tooltip = new vscode.MarkdownString();
      tooltip.appendMarkdown(`**Hover AI**\n\n${STATUS_HINT[status]}`);
      if (detail !== undefined && detail.length > 0) {
        // appendText 会转义 Markdown 特殊字符，detail 里出现的 `_`、`*` 不会破坏排版。
        tooltip.appendMarkdown('\n\n');
        tooltip.appendText(detail);
      }
      item.tooltip = tooltip;
      item.show();
    },

    dispose(): void {
      item.dispose();
    },
  };
}
