/**
 * 单面板入口与兼容 Webview 渲染器的源码结构回归守卫。
 *
 * 背景（两条缺陷都已逐条核对过源码，不是推测）：
 *
 * 1. 讲解已统一到当前选区。旧命令链接仍可执行，但必须转入选区讲解，不能重新
 *    打开符号讲解或编辑器区面板。兼容渲染器的 skeleton 仍保留兜底重试。
 *
 * 2. **折叠对 skeleton / failed / unsupported 无效**：CSS 只藏 `.panel-content`，
 *    而其余三种状态的根元素分别是 `.panel-skeleton` / `.panel-failed` /
 *    `.panel-unsupported`；toggle 按钮文案还恒为「调用关系」，铺在 L0/L1 上名不副实
 *    （设计文档 `docs/design/03-extension-arch.md` §4.3 的示意图里 `[调用关系]`
 *    只属于 L3）。
 *
 * 这里只钉住入口与样式结构。DOM 实际执行另见 panel-execution 与 panel-notes 测试；
 * 这些测试都不替代实际扩展宿主中的布局检查。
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
const COMMANDS_TS_SOURCE = readFileSync(join(REPO_ROOT, 'src', 'vscode', 'commands.ts'), 'utf8');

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
/* 单面板：兼容入口只解释当前选区                                       */
/* ------------------------------------------------------------------ */

test('扩展兼容讲解钩子：旧入口统一读取当前选区', () => {
  const code = stripLineComments(EXTENSION_TS_SOURCE);
  for (const hook of ['openPanel', 'openEditorPanel', 'explainDeeper', 'showRelations', 'askAbout']) {
    assert.match(code, new RegExp(`\\b${hook}\\s*:\\s*\\(\\s*\\)\\s*=>\\s*analyzeSelection\\(\\s*\\)`),
      `${hook} 必须直接转入选区讲解，不能恢复独立符号面板。${EXTRACT_HINT}`);
  }
});

test('命令工厂：旧讲解命令统一发送 selection 分析请求', () => {
  const code = stripLineComments(COMMANDS_TS_SOURCE);
  for (const command of ['explainSymbol', 'retryThis', 'openPanel', 'openEditorPanel', 'explainDeeper', 'showRelations', 'askAbout']) {
    assert.match(code,
      new RegExp(`'hoverAi\\.${command}'\\s*:\\s*\\(deps\\)\\s*=>\\s*async\\s*\\(\\)\\s*=>\\s*\\{\\s*await\\s+deps\\.analyzeCode\\('selection'${command === 'showRelations' ? ',\\s*true' : ''}\\);?\\s*\\}`),
      `${command} 不能通过旧符号参数或编辑器面板入口绕过选区。${EXTRACT_HINT}`);
  }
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

/* ------------------------------------------------------------------ */
/* 常驻「按名字找定义」：结构与样式必须成套                             */
/* ------------------------------------------------------------------ */

test('常驻找定义：骨架里有输入框与按钮，且 render 不隐藏该区块', () => {
  // 骨架固定存在（webview 唯一写 innerHTML 的地方），空面板时也因此可见。
  assert.match(PANEL_JS_SOURCE, /id="find-input"/, `骨架里没有 #find-input。${EXTRACT_HINT}`);
  assert.match(PANEL_JS_SOURCE, /id="find-go"/, `骨架里没有 #find-go。${EXTRACT_HINT}`);
  assert.match(PANEL_JS_SOURCE, /query:\s*query\s*\}\s*\);/, `没有按名字找定义的出站消息。${EXTRACT_HINT}`);
  // 不能被并进底部 composer：那个区块在 idle 时整体 hidden（见 render()），
  // 挪进去就等于「面板空着时看不到输入框」，正好废掉这个功能。
  const findBlock = /id="find"[\s\S]*?<\/section>/.exec(PANEL_JS_SOURCE)?.[0] ?? '';
  assert.ok(findBlock.length > 0, '找不到常驻输入区的骨架');
  assert.ok(!findBlock.includes('id="composer"'), '常驻输入区不该嵌进底部 composer');
});

test('常驻找定义：样式走 VS Code 主题变量，不写死颜色', () => {
  assert.match(PANEL_CSS_SOURCE, /\.panel-find-input\s*\{[^}]*var\(--vscode-input-background\)/, '输入框底色要取主题变量');
  assert.match(PANEL_CSS_SOURCE, /\.panel-find-input\s*\{[^}]*var\(--vscode-input-foreground\)/, '输入框文字色要取主题变量');
  assert.match(PANEL_CSS_SOURCE, /\.panel-find-row\s*\{[^}]*flex-wrap:\s*wrap/, '窄侧栏里输入框与按钮要能换行');
  assert.doesNotMatch(
    PANEL_CSS_SOURCE,
    /\.panel-find[^{]*\{[^}]*#[0-9a-fA-F]{3,8}\b/,
    '常驻找定义区块里出现了写死的十六进制颜色',
  );
});

/* ------------------------------------------------------------------ */
/* 相关跳转里的按名字实时搜索：结构、样式与协议成套                     */
/* ------------------------------------------------------------------ */

test('按名字实时搜：骨架里有常驻输入框、状态行与列表', () => {
  for (const id of ['propose-input', 'propose-status', 'propose-list']) {
    assert.match(PANEL_JS_SOURCE, new RegExp(`id="${id}"`), `骨架里没有 #${id}。${EXTRACT_HINT}`);
  }
  // The search is accessible without a selection, above the contextual links.
  const search = /<section class="panel-proposals"[^>]*>[\s\S]*?<\/section>/.exec(PANEL_JS_SOURCE)?.[0] ?? '';
  assert.ok(search.includes('id="propose-input"'), '常驻智能搜索区必须有输入框');
  assert.doesNotMatch(search.split('>')[0]!, /\bhidden\b/);
  assert.ok(PANEL_JS_SOURCE.indexOf('id="propose-input"') < PANEL_JS_SOURCE.indexOf('id="related"'));
});

test('按名字实时搜：候选行同时渲染名字与 `path:line`，不许只给名字', () => {
  // 用户明确反馈过「没有文件路径」：同名定义遍布全仓时，没有路径就分不清哪条是目标。
  assert.match(PANEL_JS_SOURCE, /item\.path\s*\+\s*['"]:['"]\s*\+\s*item\.line/,
    `候选行没有拼出 path:line。${EXTRACT_HINT}`);
  assert.match(PANEL_JS_SOURCE, /type:\s*['"]open-proposal['"]/,
    `点候选没有发出 open-proposal 消息。${EXTRACT_HINT}`);
});

test('按名字实时搜：样式走主题变量，长列表限高可滚', () => {
  assert.match(PANEL_CSS_SOURCE, /\.panel-proposal-list\s*\{[^}]*max-height:\s*\d+px/, '候选列表要限高');
  assert.match(PANEL_CSS_SOURCE, /\.panel-proposal-list\s*\{[^}]*overflow-y:\s*auto/, '候选列表要能滚动');
  assert.doesNotMatch(
    PANEL_CSS_SOURCE,
    /\.panel-proposal[^{]*\{[^}]*#[0-9a-fA-F]{3,8}\b/,
    '候选列表里出现了写死的十六进制颜色',
  );
});

test('按名字实时搜：输入框与列表都带 aria，状态行可播报', () => {
  assert.match(PANEL_JS_SOURCE, /id="propose-input"[^>]*aria-label=/, '候选输入框要有 aria-label');
  assert.match(PANEL_JS_SOURCE, /id="propose-list"[^>]*aria-label=/, '候选列表要有 aria-label');
  assert.match(PANEL_JS_SOURCE, /id="propose-status"[^>]*role="status"/, '状态行要能播报');
});
