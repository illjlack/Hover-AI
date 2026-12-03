/**
 * 面板 Webview 两处已确认缺陷的**源码文本级**回归守卫。
 *
 * 背景（两条缺陷都已逐条核对过源码，不是推测）：
 *
 * 1. **L2/L3 永久呼吸灰条**：`openPanel` 只请求 L0/L1；`media/panel.js` 的 skeleton
 *    分支只画三条灰条、没有任何文字或点击入口；`panel-model.ts` 的 `setLayer` 对
 *    skeleton→skeleton 是空操作。于是没人请求的层永远停在灰条里，用户无法自救。
 *    修法两面都做了：`openPanel` 补齐 L2/L3（走 `unsupported` 分支给出明确文案），
 *    同时 skeleton 分支带一个兜底「重试」按钮。
 *
 * 2. **折叠对 skeleton / failed / unsupported 无效**：CSS 只藏 `.panel-content`，
 *    而其余三种状态的根元素分别是 `.panel-skeleton` / `.panel-failed` /
 *    `.panel-unsupported`；toggle 按钮文案还恒为「调用关系」，铺在 L0/L1 上名不副实
 *    （设计文档 `docs/design/03-extension-arch.md` §4.3 的示意图里 `[调用关系]`
 *    只属于 L3）。
 *
 * 为什么是读源码文本而不是跑 DOM：`media/panel.js` 是浏览器侧脚本（顶层就调用
 * `acquireVsCodeApi()`），`node --test` 里没有 DOM，也没有 VS Code webview 宿主。
 * 与 `test/unit/panel-constants-drift.test.ts` 同样的取舍：只钉住**结构契约**，
 * 不假装验证渲染行为。真正的视觉/交互效果只能人工在扩展宿主里验证（见交付说明）。
 *
 * 提取失败时必须**让测试失败并给出提示**，绝不静默跳过——静默跳过等于守卫不存在。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/* ------------------------------------------------------------------ */
/* 仓库定位与读取                                                       */
/* ------------------------------------------------------------------ */

/** 与 `panel-constants-drift.test.ts` 同构：从 cwd 向上找含 `src/core` 的目录。 */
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
const PANEL_JS_SOURCE = readFileSync(join(REPO_ROOT, 'media', 'panel.js'), 'utf8');
const PANEL_CSS_SOURCE = readFileSync(join(REPO_ROOT, 'media', 'panel.css'), 'utf8');
const EXTENSION_TS_SOURCE = readFileSync(join(REPO_ROOT, 'src', 'extension.ts'), 'utf8');

/** 提取失败时的统一提示。 */
const EXTRACT_HINT = '若确实要改写法，请同步更新本测试（test/unit/panel-webview-guards.test.ts）';

/* ------------------------------------------------------------------ */
/* 提取器                                                              */
/* ------------------------------------------------------------------ */

/**
 * 截取 `renderLayerState()` 里 skeleton 分支的源码。
 *
 * 边界用「下一个分支的判定」而不是花括号配平：这段是扁平 if 链，函数体里没有嵌套
 * 的同名判定，截到 `layerState.kind === 'content'` 为止足够稳，也不会被别处的
 * 括号干扰。
 */
function skeletonBranchOf(source: string): string {
  const start = source.indexOf("layerState.kind === 'skeleton'");
  const end = source.indexOf("layerState.kind === 'content'");
  assert.ok(start !== -1, `在 media/panel.js 里找不到 skeleton 分支。${EXTRACT_HINT}`);
  assert.ok(end !== -1 && end > start, `找不到 skeleton 分支的结束边界（content 分支）。${EXTRACT_HINT}`);
  return source.slice(start, end);
}

/**
 * 截取 `extension.ts` 里 `openPanel` 钩子的实现体。
 *
 * 从 `openPanel: (symbol) =>` 截到 `}),`（钩子对象成员的结束）。同文件其它钩子
 * （`explainDeeper` / `showRelations` …）都在它之后，所以第一个 `}),` 就是边界。
 */
function openPanelBodyOf(source: string): string {
  const start = source.indexOf('openPanel: (symbol) =>');
  assert.ok(start !== -1, `在 src/extension.ts 里找不到 openPanel 钩子。${EXTRACT_HINT}`);
  const end = source.indexOf('}),', start);
  assert.ok(end !== -1, `找不到 openPanel 钩子的结束边界。${EXTRACT_HINT}`);
  return source.slice(start, end);
}

/**
 * 某段源码里 `panel.retry(...)` 依次请求的层号。
 *
 * 只认**发起请求**的实参，不认别处的层号字面量（例如失败日志里的 `layer: 'L0'`）：
 * 后者与请求顺序无关，收进来会把 `['L0','L0','L1','L1',…]` 误判成顺序错误。
 */
function layerOrderOf(snippet: string): string[] {
  const order: string[] = [];
  const re = /panel\.retry\('(L[0-3])'\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(snippet)) !== null) order.push(m[1] as string);
  return order;
}

/**
 * 去掉整行 `//` 注释。断言只该看代码本身：注释里提到「加载中」是在解释
 * 为什么不用它，不该被当成违规。
 */
function stripLineComments(source: string): string {
  return source
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
}

/* ------------------------------------------------------------------ */
/* 缺陷 1：openPanel 必须请求全部四层                                   */
/* ------------------------------------------------------------------ */

test('openPanel：请求 L0 → L1 → L2 → L3 四层，一层都不能漏，且是并发发起而不是逐层 await', () => {
  const body = openPanelBodyOf(EXTENSION_TS_SOURCE);
  const code = stripLineComments(body);

  // 四层都请求：少请求任何一层，那一层就永久停在呼吸灰条（缺陷 1）。
  for (const layer of ['L0', 'L1', 'L2', 'L3']) {
    assert.match(
      code,
      new RegExp(`panel\\.retry\\('${layer}'\\)`),
      `openPanel 没有请求 ${layer}，该层会永久停在骨架（缺陷 1 复发）。${EXTRACT_HINT}`,
    );
  }

  // 顺序必须确定：L0 最先发出（日志与推送顺序），即源码里层的字面量顺序就是 L0→L1→L2→L3。
  assert.deepEqual(layerOrderOf(code), ['L0', 'L1', 'L2', 'L3'], 'openPanel 的层请求顺序不是 L0→L1→L2→L3');

  // **并发**：每一次 retry 都是 `void … `（不 await）。逐层 await 会让 L1 等 L0 整个
  // 跑完（`requestLayer` await 到完成或 8s 超时），最坏 16s 才显示完——这正是要修的缺陷。
  for (const layer of ['L0', 'L1', 'L2', 'L3']) {
    assert.match(
      code,
      new RegExp(`void\\s+panel\\.retry\\('${layer}'\\)`),
      `openPanel 对 ${layer} 不是并发发起（应为 void panel.retry(...)），逐层 await 会串行阻塞。${EXTRACT_HINT}`,
    );
    assert.doesNotMatch(
      code,
      new RegExp(`await\\s+panel\\.retry\\('${layer}'\\)`),
      `openPanel 仍在 await ${layer}，四层重新变成串行。${EXTRACT_HINT}`,
    );
  }

  // `showSymbol` 不得再带 `autoLayer`：它的实现是 `await this.requestLayer(autoLayer)`，
  // 会把 L0 的整个等待重新串到其余层前面，本次修复就失效了。
  assert.match(code, /showSymbol\(symbol,\s*\{\s*preserveFocus:\s*true\s*\}\)/, `openPanel 的 showSymbol 参数形状变了。${EXTRACT_HINT}`);
  assert.doesNotMatch(
    code,
    /autoLayer/,
    `openPanel 仍在 showSymbol 里传 autoLayer：它内部 await 整层请求，会让 L0 阻塞其余三层。${EXTRACT_HINT}`,
  );

  // 顺序约束：`showSymbol` 必须先完成（它内部 switchSymbol 把四层重置成 skeleton 并
  // abort 旧符号在途请求），再发起四层；否则请求基于旧符号状态、还会被紧接着的 abort 取消。
  const showIndex = code.indexOf('await panel.showSymbol');
  assert.ok(showIndex !== -1, `openPanel 必须 await showSymbol。${EXTRACT_HINT}`);
  for (const layer of ['L0', 'L1', 'L2', 'L3']) {
    const retryIndex = code.indexOf(`panel.retry('${layer}')`);
    assert.ok(retryIndex > showIndex, `${layer} 的请求必须在 await showSymbol 之后发起。${EXTRACT_HINT}`);
  }
});

test('openPanel 顺序守卫自检：把 L2/L3 换位后顺序断言必须失败', () => {
  // 证明上面的顺序断言不是空转：拿真实源码做一次「换位」变异，提取结果必须变化。
  const body = stripLineComments(openPanelBodyOf(EXTENSION_TS_SOURCE));
  const swapped = body
    .replace("void panel.retry('L2')", '__SWAP__')
    .replace("void panel.retry('L3')", "void panel.retry('L2')")
    .replace('__SWAP__', "void panel.retry('L3')");
  assert.notEqual(swapped, body, `自检失败：没能换位 L2/L3 的 retry 调用。${EXTRACT_HINT}`);
  assert.notDeepEqual(
    layerOrderOf(swapped),
    ['L0', 'L1', 'L2', 'L3'],
    '自检失败：换位后顺序断言仍判定一致——层顺序守卫没有生效',
  );
});

/* ------------------------------------------------------------------ */
/* 缺陷 1：骨架态必须有兜底自救入口                                     */
/* ------------------------------------------------------------------ */

test('骨架：skeleton 分支带可点的「重试」按钮，点击发 {type:"retry", layer}', () => {
  const branch = stripLineComments(skeletonBranchOf(PANEL_JS_SOURCE));

  // 必须是真实按钮 + addEventListener（CSP 禁内联 onclick，事件委托也不在现有风格里）。
  assert.match(branch, /button\(/, `skeleton 分支没有创建按钮，用户无法自救。${EXTRACT_HINT}`);
  assert.match(branch, /addEventListener\('click'/, `skeleton 分支的重试按钮没有绑定 click。${EXTRACT_HINT}`);
  // 消息协议必须与 `panel-model.ts` 的 `parseInboundMessage` 的 retry 分支一致。
  assert.match(
    branch,
    /vscode\.postMessage\(\{\s*type:\s*'retry',\s*layer:\s*layer\s*\}\)/,
    `skeleton 分支的重试没有按协议发送 {type:'retry', layer}。${EXTRACT_HINT}`,
  );

  // 灰条本身仍是动画骨架，不是「加载中」文字（03 §4.3 要点 3）。
  assert.match(branch, /panel-skeleton-line/, 'skeleton 分支不再画灰条');
  assert.doesNotMatch(branch, /加载中/, 'skeleton 分支出现「加载中」文字，违反 03 §4.3 要点 3');
});

/* ------------------------------------------------------------------ */
/* 缺陷 2：折叠要作用于整层内容，不能只认 .panel-content                 */
/* ------------------------------------------------------------------ */

test('折叠：CSS 隐藏的是整层内容容器 .panel-layer-body，不是只认 .panel-content', () => {
  // 必须存在一条把整层内容藏起来的规则（标题与开关在容器外，不受影响）。
  assert.match(
    PANEL_CSS_SOURCE,
    /\.panel-section\.is-collapsed\s+\.panel-layer-body\s*\{[^}]*display:\s*none/,
    `panel.css 没有折叠 .panel-layer-body：skeleton/failed/unsupported 对折叠无反应。${EXTRACT_HINT}`,
  );
  // 回归点：旧的 `.is-collapsed .panel-content` 规则必须消失，否则两种折叠目标并存，
  // 以后有人只改一边就会出现「正文藏了、灰条还在」的半成品状态。
  assert.doesNotMatch(
    PANEL_CSS_SOURCE,
    /\.panel-section\.is-collapsed\s+\.panel-content/,
    `panel.css 仍保留旧的 .is-collapsed .panel-content 规则。${EXTRACT_HINT}`,
  );
});

test('折叠：panel.js 把每种层状态都包进 .panel-layer-body', () => {
  // 直接挂到 section 上的旧结构会让 `.panel-layer-body` 规则失效。
  assert.match(
    PANEL_JS_SOURCE,
    /layerBody\.appendChild\(renderLayerState\(layer,\s*next\.layers\[layer\]\)\)/,
    `panel.js 没有把 renderLayerState 的结果包进 .panel-layer-body。${EXTRACT_HINT}`,
  );
  assert.doesNotMatch(
    PANEL_JS_SOURCE,
    /host\.appendChild\(renderLayerState\(/,
    `panel.js 仍把层状态直接挂在 section 上，折叠规则匹配不到。${EXTRACT_HINT}`,
  );
  assert.match(PANEL_JS_SOURCE, /'panel-layer-body'/, `找不到 .panel-layer-body 的创建。${EXTRACT_HINT}`);
});

/* ------------------------------------------------------------------ */
/* 缺陷 2：折叠按钮文案不能与分区标题撞词                              */
/* ------------------------------------------------------------------ */

test('折叠按钮：所有层的折叠态文案统一「展开」，不再单独给 L3 一个专属词', () => {
  // 历史：L3 曾单独写「调用关系」，那时分区标题叫「关联与数据流」，两个词不同才有区分。
  // 标题改成「相关调用」后，按钮再写一遍就变成 `相关调用「相关调用」`（可见按钮与
  // aria-label 都会撞词），所以统一回「展开」。
  assert.match(
    PANEL_JS_SOURCE,
    /function\s+toggleLabelOf\s*\(\)\s*\{\s*return\s+'展开'\s*;\s*\}/,
    `折叠按钮文案又按层分叉了；分区标题已改叫「相关调用」，专属词必须一并去掉。${EXTRACT_HINT}`,
  );
  // aria-label 是 `toggleLabelOf(...) + '「' + SECTION_TITLE[layer] + '」'`，只有按钮文案
  // 不再是「相关调用」时，才拼不出 `相关调用「相关调用」` 这种撞词。
  const toggleBody = /function\s+toggleLabelOf[\s\S]*?\n\s*\}/.exec(PANEL_JS_SOURCE)?.[0] ?? '';
  assert.ok(!toggleBody.includes('相关调用'), `toggleLabelOf 的文案与分区标题撞词。${EXTRACT_HINT}`);
  // 按钮初始化必须走 toggleLabelOf，而不是固定字符串。
  assert.match(
    PANEL_JS_SOURCE,
    /button\(open\s*\?\s*'收起'\s*:\s*toggleLabelOf\(layer\)/,
    `折叠按钮的初始文案没有走 toggleLabelOf。${EXTRACT_HINT}`,
  );
});

test('折叠按钮：只给需要折叠的层（默认折叠的 L3 或已被用户折叠的层）', () => {
  // 依据同上：L0/L1 首屏常显，给它们挂按钮只会挤占空间且文案无话可说。
  assert.match(
    PANEL_JS_SOURCE,
    /DEFAULT_COLLAPSED\[layer\]\s*===\s*true\s*\|\|\s*!open/,
    `面板没有按「默认折叠 / 当前已折叠」限制折叠按钮的出现。${EXTRACT_HINT}`,
  );
});
