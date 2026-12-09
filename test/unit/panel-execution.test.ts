/**
 * `media/panel.js` 的**真实执行**测试。
 *
 * 在此之前，`media/panel.js` 从未被执行过任何一次：它跑在 `vscode-webview://` 里，
 * 而本仓库的 `node --test` 没有 DOM、没有宿主。既有的两份守卫
 * （`panel-constants-drift.test.ts` / `panel-webview-guards.test.ts`）只读源码文本、
 * 用正则钉结构契约——**它们不能证明脚本能跑**：一个引用了不存在 id 的 `querySelector`、
 * 一个拼错的字段名、一个在语句外面少写的括号，文本守卫全都看不见。
 *
 * 本文件的做法：
 * 1. HTML 来自**真实的** `PanelController.renderHtml()`（不是手抄模板，见
 *    `helpers/panel-html.ts`）；
 * 2. `media/panel.js` 在 `node:vm` 沙箱里**原样执行**（`helpers/mini-dom.ts`），沙箱只给
 *    `document` / `window` / `acquireVsCodeApi`；
 * 3. 断言落在「投递 `state` 消息之后 DOM 真的变了」与「用户点击真的发出了协议消息」上。
 *
 * 保真度边界（手写 DOM，不是 jsdom；细节见 `helpers/mini-dom.ts` 文件头）：
 * - 解析器只认「显式闭合、属性带引号、无实体」的 HTML —— 正是 `panel.ts` 模板与
 *   `panel.js` 骨架的形状；它不实现 HTML5 的隐含标签补全。
 * - 没有 CSS 布局：`hidden` / `is-collapsed` / `<details open>` 只按属性与类判断，
 *   相当于把 `.panel-section.is-collapsed .panel-layer-body { display:none }` 这条
 *   规则换成「断言类是否存在」。
 * - 没有事件冒泡/捕获、没有焦点语义、没有真实的 `matchMedia` 测量（宽度由测试注入）。
 *
 * 也就是说：本文件证明的是「脚本能在真实 HTML 结构上执行并产出正确的 DOM 结构与出站
 * 消息」，**不**证明像素级外观与真实浏览器里的滚动/焦点行为。后者仍需要人眼在扩展
 * 宿主里看一次——但「跑都跑不起来」这一类缺陷从此有了机器守卫。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';

import { initialState, parseInboundMessage, type PanelState } from '../../src/core/panel-model.ts';
import { createWebviewEnv, emptyPanelState, executePanel, type ExecutedPanel, type MiniNode, type WebviewEnv } from './helpers/mini-dom.ts';
import { renderPanelHtml } from './helpers/panel-html.ts';

/* ------------------------------------------------------------------ */
/* 脚手架                                                              */
/* ------------------------------------------------------------------ */

/** 与既有守卫同构的仓库定位：从 cwd 向上找含 `src/core` 的目录。 */
function findRepoRoot(startDir: string = process.cwd()): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'src', 'core'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`找不到含 src/core 的仓库根（从 ${startDir} 向上）`);
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot();
const PANEL_JS = readFileSync(join(REPO_ROOT, 'media', 'panel.js'), 'utf8');

interface Harness {
  env: WebviewEnv;
  panel: ExecutedPanel;
  /** 投递一份 `PanelState`（按 `panel-model.ts` 的真实形状补齐）。 */
  pushState(patch?: Partial<PanelState>): Promise<void>;
  /** 便利：按 id 取元素，取不到直接让测试失败并给出 id（而不是 `null` 上的 TypeError）。 */
  byId(id: string): MiniNode;
}

/** 起一个已执行完 `panel.js` 的沙箱；宽度默认 400（宽视图）。 */
async function startPanel(width = 400): Promise<Harness> {
  const env = createWebviewEnv(await renderPanelHtml());
  env.setWidth(width);
  const panel = executePanel(PANEL_JS, env);
  return {
    env,
    panel,
    async pushState(patch: Partial<PanelState> = {}) {
      const state = { ...(emptyPanelState() as unknown as PanelState), ...patch };
      await panel.post({ type: 'state', payload: state });
    },
    byId(id: string) {
      const getById = env.document.getElementById;
      assert.ok(getById !== undefined, '测试脚手架的 document 缺 getElementById');
      const node = getById(id);
      assert.ok(node !== null, `DOM 里没有 #${id}：panel.js 引用的结构没建出来`);
      return node;
    },
  };
}

/** 一个符号；`subtitle` 固定带「函数」前缀，用来验证 kinds 从副标题反推。 */
function sym(overrides: Partial<{ symbolId: string; name: string; bodyHash: string | null }> = {}) {
  const name = overrides.name ?? 'RSMainThread::Init';
  return {
    symbolId: overrides.symbolId ?? `src/rs_main_thread.cpp||${name}`,
    name,
    subtitle: `函数 · src/rs_main_thread.cpp:268`,
    relPath: 'src/rs_main_thread.cpp',
    line: 268,
    bodyHash: overrides.bodyHash === undefined ? 'hash-1' : overrides.bodyHash,
  };
}

/** 某层在 DOM 里的容器（`#sections > [data-layer]`）。 */
function sectionOf(h: Harness, layer: string) {
  const sections = h.byId('sections');
  const host = sections.children.find((child) => child.getAttribute('data-layer') === layer);
  assert.ok(host !== undefined, `#sections 里没有 ${layer} 分区`);
  return host;
}

/** 递归收集某节点下所有按钮的文本（按文档顺序）。 */
function buttonLabels(node: MiniNode): string[] {
  const out: string[] = [];
  const walk = (n: MiniNode): void => {
    if (n.tagName === 'BUTTON') out.push(n.textContent);
    for (const child of n.children) walk(child);
  };
  walk(node);
  return out;
}

/* ------------------------------------------------------------------ */
/* 一、启动：脚本能在 panel.ts 真实 HTML 上跑起来                      */
/* ------------------------------------------------------------------ */

test('启动：panel.js 在 panel.ts 生成的 HTML 上执行完毕，搭出骨架并发 {type:"ready"}', async () => {
  const h = await startPanel();

  // 骨架的每一块都由 buildSkeleton() 建出来；少一个，cacheDom() 就会取到 null，
  // 后续任何一次 render() 都会抛 TypeError（真实缺陷的表现是面板一片空白）。
  for (const id of [
    'header',
    'title',
    'subtitle',
    'tools',
    'body',
    'sections',
    'callers',
    'callees',
    'chat-title',
    'send',
    'stop',
    'elapsed',
    'slow',
    'input',
    'presets',
    'archived',
    'turns',
    'footer',
  ]) {
    h.byId(id);
  }

  // 握手：03 §4.2 第 1 点要求脚本加载完立刻发 ready，扩展侧收到前不发数据。
  assert.deepEqual(
    h.env.posted,
    [{ type: 'ready' }],
    `启动后应当只发一条 ready；实际：${JSON.stringify(h.env.posted)}`,
  );
});

test('调用者卡片：按调用点显示，点击只发送当前调用点的 ID', async () => {
  const h = await startPanel();
  await h.pushState({
    symbol: sym(),
    incomingCalls: { kind: 'ready', groups: [{ name: 'main', sites: [
      { id: 'site-1', label: '04/main.cpp:337', column: 17 },
      { id: 'site-2', label: '04/main.cpp:338', column: 12 },
    ] }] },
  });
  const calls = h.byId('callers');
  assert.match(calls.textContent, /相关用法 · 谁调用它/);
  assert.match(calls.textContent, /main/);
  assert.deepEqual(buttonLabels(calls), ['刷新', '04/main.cpp:337:17', '04/main.cpp:338:12']);
  calls.querySelector('.panel-call-site')?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'jump-to-call', id: 'site-1' });
});

test('被调函数的调用点与定义分别发送不同的定位 ID', async () => {
  const h = await startPanel();
  await h.pushState({
    symbol: sym(),
    outgoingCalls: { kind: 'ready', groups: [{ name: 'Application::init', definitionId: 'definition', sites: [
      { id: 'site', label: '04/main.cpp:337', column: 17 },
    ] }] },
  });
  const section = h.byId('callees');
  assert.match(section.textContent, /它用到的函数/);
  assert.deepEqual(buttonLabels(section), ['跳到定义', '04/main.cpp:337:17']);
  section.querySelector('.panel-definition-link')?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'jump-to-call', id: 'definition' });
  section.querySelector('.panel-caller-sites')?.querySelector('.panel-call-site')?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'jump-to-call', id: 'site' });
});

test('选区和提交历史在侧栏显示对应的标题及 Git 证据', async () => {
  const h = await startPanel();
  const sections = { what: '增加瞬时故障的重试机会', before: '最多重试一次', after: '最多重试三次', behavior: '从暂时性错误中恢复', impact: '失败返回可能更晚' };
  await h.pushState({ symbol: sym(), codeAnalysis: {
    id: 1, kind: 'history', subtitle: 'run.cpp:7–10', status: 'ready', sections,
    commits: [{ hash: '0123456789abcdef', message: '避免瞬时错误' }],
  } });
  assert.equal(h.byId('title').textContent, '提交改动讲解');
  assert.equal(h.byId('sections').hidden, true);
  assert.equal(h.byId('composer').hidden, true);
  const review = h.byId('code-analysis');
  assert.match(h.byId('subtitle').textContent, /01234567/);
  assert.match(review.textContent, /增加瞬时故障的重试机会.*改动前最多重试一次.*改动后最多重试三次.*为什么改/);
  assert.match(review.textContent, /原始提交说明.*0123456789abcdef.*避免瞬时错误/);
  assert.equal(review.querySelector('.panel-history-evidence')?.open, false);
  await h.pushState({ codeAnalysis: {
    id: 2, kind: 'history', subtitle: 'run.cpp:12', status: 'ready',
    sections: { what: '新增测试', after: '验证 `expected(8)`', behavior: '覆盖整数格式化', impact: '验证数字形式' },
  } });
  assert.doesNotMatch(review.textContent, /改动前/);
  assert.match(review.textContent, /改动后验证 expected\(8\)/);
  assert.equal(review.querySelector('.panel-history-code')?.textContent, 'expected(8)');
  h.byId('tools').children[0]?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'close-code-analysis', analysisId: 2 });
  await h.pushState({ symbol: sym(), codeAnalysis: {
    id: 3, kind: 'selection', subtitle: 'run.cpp:7–10', sourceLine: 7, status: 'ready',
    canShowCalls: true, chat: { turns: [], busy: false },
    reading: {
      title: 'run', summary: '优先展示的结论',
      steps: [{ start: 8, end: 9, explanation: '短暂错误时重试' }],
      variables: [{ name: 'retry', purpose: '剩余重试次数' }],
    },
  } });
  assert.equal(h.byId('title').textContent, 'run');
  const reading = h.byId('code-analysis');
  assert.match(reading.textContent, /优先展示的结论.*关键代码.*短暂错误时重试.*变量速查/);
  assert.equal(reading.querySelector('.panel-reading-variables')?.open, false);
  reading.querySelector('.panel-reading-step')?.querySelector('.panel-reading-line')?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'jump-to-selection-line', line: 8, analysisId: 3 });
  assert.doesNotMatch(reading.textContent, /为什么改过|原始提交说明/);
  assert.equal(h.byId('composer').hidden, false);
  assert.equal(h.byId('related').tagName, 'SECTION', '相关跳转在正文后常驻，不设折叠入口');
  assert.equal(h.byId('related').hidden, false);
  assert.equal(h.byId('tools').children[0]?.textContent, '×', '关闭选区不再返回符号讲解');
  h.byId('related-actions').children[1]?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'refresh-calls', analysisId: 3 });
});

test('启动：无选区时只提示选择代码并提供连接配置入口', async () => {
  const h = await startPanel();

  // 先钉死脚手架喂的状态与真实模型同形：否则「默认状态」用例可能在喂一份模型里
  // 根本不存在的形状，测出来的绿没有意义。
  assert.deepEqual(
    emptyPanelState(),
    initialState() as unknown as Record<string, unknown>,
    'helpers 里的 emptyPanelState 与 panel-model 的 initialState 形状漂移了',
  );

  await h.pushState();

  assert.equal(h.byId('sections').hidden, true);
  assert.equal(h.byId('sections').children.length, 0, '无选区时不渲染无人请求的骨架');
  assert.equal(h.byId('levels').hidden, true);
  assert.equal(h.byId('composer').hidden, true);
  assert.equal(h.byId('related').hidden, true);
  assert.equal(h.byId('notes').hidden, true);
  assert.equal(h.byId('empty-selection').hidden, false);
  assert.match(h.byId('empty-selection').textContent, /选择一段代码/);
  assert.equal(h.byId('title').textContent, '解释选中代码');
  assert.equal(h.byId('subtitle').textContent, '');
  assert.deepEqual(buttonLabels(h.byId('tools')), ['⚙']);
  h.byId('tools').children[0]?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'configure-connection' });
});

test('同一选区的独立进度更新：解释未完成即可查询调用关系，固定按钮双向切换', async () => {
  const h = await startPanel();
  const loading = { id: 9, kind: 'selection', subtitle: 'run.cpp:7–10', sourceLine: 7, status: 'loading' } as const;
  await h.pushState({ codeAnalysis: loading });
  assert.doesNotMatch(h.byId('related-actions').textContent, /查看调用关系/);
  assert.match(h.byId('code-analysis').textContent, /正在解释/);
  const pin = h.byId('tools').querySelector('.panel-pin');
  assert.ok(pin);
  assert.equal(pin.getAttribute('aria-pressed'), 'false');
  pin.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'toggle-pin', analysisId: 9 });

  await h.pushState({ pinned: true, codeAnalysis: { ...loading, canShowCalls: true } });
  assert.match(h.byId('code-analysis').textContent, /正在解释/, '独立进度不应将AI结果误标为完成');
  const calls = h.byId('related-actions').children.find((child) => child.textContent === '查看调用关系');
  assert.ok(calls, '同一分析id/status的进度更新必须立即呈现调用查询入口');
  calls.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'refresh-calls', analysisId: 9 });
  const pinned = h.byId('tools').querySelector('.panel-pin');
  assert.ok(pinned);
  assert.equal(pinned.getAttribute('aria-pressed'), 'true');
  assert.equal(pinned.classList.contains('is-active'), true);
  pinned.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'toggle-pin', analysisId: 9 });
  await h.pushState({ pinned: false, codeAnalysis: { ...loading, canShowCalls: true } });
  assert.equal(h.byId('tools').querySelector('.panel-pin')?.getAttribute('aria-pressed'), 'false');
});

/* ------------------------------------------------------------------ */
/* 二、四种层状态：DOM 真的按期望变化                                   */
/* ------------------------------------------------------------------ */

test('层状态 skeleton：三条灰条 + 兜底「重试」按钮，点击发 {type:"retry", layer}', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });

  const host = sectionOf(h, 'L0');
  const body = host.querySelector('.panel-layer-body');
  assert.ok(body !== null, '每层内容必须包在 .panel-layer-body 里（折叠作用于它）');

  // 三条 .panel-skeleton-line（相同时刻 3 条），且**没有**「加载中」文字（03 §4.3 要点 3）。
  const lineCount = body.querySelectorAll('.panel-skeleton-line').length;
  assert.equal(lineCount, 3, `骨架应有 3 条灰条，实际 ${lineCount}`);
  assert.doesNotMatch(body.textContent, /加载中/);

  // 兜底自救入口：灰条本身不可点，必须有一个真的按钮。
  const retry = body.querySelector('.panel-retry');
  assert.ok(retry !== null, 'skeleton 分支必须有「重试」按钮，否则扩展侧漏请求时用户被永久困住');
  assert.equal(retry.textContent, '重试');

  retry.click();
  assert.deepEqual(
    h.env.posted.at(-1),
    { type: 'retry', layer: 'L0' },
    `点骨架的重试应发 {type:'retry',layer:'L0'}；实际 ${JSON.stringify(h.env.posted.at(-1))}`,
  );
});

test('层状态 content：正文按纯文本出现；truncated 时追加截断标注', async () => {
  const h = await startPanel();
  await h.pushState({
    symbol: sym(),
    layers: {
      L0: { kind: 'content', text: '在主线程消费并更新所有图层节点。', truncated: false },
      L1: { kind: 'content', text: '它是渲染流水线的驱动器。', truncated: true },
      L2: { kind: 'skeleton' },
      L3: { kind: 'skeleton' },
    } as PanelState['layers'],
  });

  const l0 = sectionOf(h, 'L0');
  assert.equal(l0.querySelector('.panel-content')?.textContent, '在主线程消费并更新所有图层节点。');
  assert.equal(l0.querySelector('.panel-truncated'), null, '未截断的层不该有截断标注');

  const l1 = sectionOf(h, 'L1');
  assert.match(l1.textContent, /它是渲染流水线的驱动器。/);
  assert.match(l1.textContent, /（内容过长，已截断）/, 'truncated:true 时必须显示截断标注');
});

test('层状态 failed：显示失败原因 + 「重试」，点击发对应层的 retry', async () => {
  const h = await startPanel();
  await h.pushState({
    symbol: sym(),
    layers: {
      L0: { kind: 'content', text: '一句话', truncated: false },
      L1: { kind: 'skeleton' },
      L2: { kind: 'failed', message: '已超 8 秒未返回，点「重试」再试一次' },
      L3: { kind: 'skeleton' },
    } as PanelState['layers'],
  });

  const l2 = sectionOf(h, 'L2');
  assert.match(l2.textContent, /已超 8 秒未返回/);
  const retry = l2.querySelector('.panel-retry');
  assert.ok(retry !== null, 'L2 失败后必须出现「重试」按钮');
  retry.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'retry', layer: 'L2' });
});

test('层状态 unsupported：显示置灰文案，不出现「重试」按钮', async () => {
  const h = await startPanel();
  await h.pushState({
    symbol: sym(),
    layers: {
      L0: { kind: 'skeleton' },
      L1: { kind: 'skeleton' },
      L2: { kind: 'skeleton' },
      L3: { kind: 'unsupported', message: 'ArkTS 暂不提供调用关系' },
    } as PanelState['layers'],
  });

  const l3 = sectionOf(h, 'L3');
  const unsupported = l3.querySelector('.panel-unsupported');
  assert.ok(unsupported !== null, 'unsupported 必须用 .panel-unsupported 渲染');
  assert.equal(unsupported.textContent, 'ArkTS 暂不提供调用关系');
  assert.equal(l3.querySelector('.panel-retry'), null, 'unsupported 不是失败，不该给重试');
});

/* ------------------------------------------------------------------ */
/* 三、请求在进行中：停止按钮、慢速提示、输入禁用                       */
/* ------------------------------------------------------------------ */

test('忙碌：可以输入草稿、停止替代发送，超过 3000ms 显示慢速提示', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym(), busy: true, busyElapsedMs: 0 });

  assert.equal(h.byId('stop').hidden, false, '请求进行中「停止」按钮必须可见');
  assert.equal(h.byId('input').disabled, false, '忙碌时可以输入草稿');
  assert.equal(h.byId('send').hidden, true);

  // 只推进计时的推送（signature 相同）走 updateElapsed 快路径——验证这条路径也真的更新 DOM。
  await h.panel.post({
    type: 'state',
    payload: {
      ...(emptyPanelState() as unknown as PanelState),
      symbol: sym(),
      busy: true,
      busyElapsedMs: 3500,
    },
  });
  assert.equal(h.byId('slow').hidden, false, '忙碌超过 3000ms 必须出现慢速提示');
  assert.match(h.byId('slow').textContent, /还在生成/);
  assert.equal(h.byId('stop').hidden, false, '慢速提示出现时停止按钮仍应在');

  // 带内容、结束忙碌：停止按钮与慢速提示都应消失，输入框恢复可用。
  await h.pushState({
    symbol: sym(),
    busy: false,
    busyElapsedMs: 0,
    layers: {
      L0: { kind: 'content', text: '完成了', truncated: false },
      L1: { kind: 'skeleton' },
      L2: { kind: 'skeleton' },
      L3: { kind: 'skeleton' },
    } as PanelState['layers'],
  });
  assert.equal(h.byId('stop').hidden, true, '请求结束后「停止」按钮必须消失');
  assert.equal(h.byId('send').hidden, false);
  assert.equal(h.byId('slow').hidden, true, '请求结束后慢速提示必须消失');
  assert.equal(h.byId('input').disabled, false, '请求结束后输入框必须恢复');

  // 点「停止」发独立的消息类型（扩展侧 dispatch 的 case 'stop'）。
  await h.pushState({ symbol: sym(), busy: true, busyElapsedMs: 0 });
  h.byId('stop').click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'stop' });
});

test('源码已改动：显示重新选择提示，隐藏旧讲解并停止接收追问', async () => {
  const h = await startPanel();
  const layers = {
    L0: { kind: 'content', text: '修改前的讲解', truncated: false },
    L1: { kind: 'skeleton' },
    L2: { kind: 'skeleton' },
    L3: { kind: 'skeleton' },
  } as PanelState['layers'];
  await h.pushState({ symbol: sym(), layers });
  assert.match(h.byId('sections').textContent, /修改前的讲解/);
  await h.pushState({ symbol: sym(), layers, needsRefresh: true });
  assert.doesNotMatch(h.byId('sections').textContent, /修改前的讲解/);
  assert.match(h.byId('sections').textContent, /重新悬停/);
  assert.equal(h.byId('input').disabled, true);
});

/* ------------------------------------------------------------------ */
/* 四、切符号：旧内容必须被整体替换                                     */
/* ------------------------------------------------------------------ */

test('切符号：新的 state 推送把旧符号的标题与正文替换成新符号的骨架', async () => {
  const h = await startPanel();
  await h.pushState({
    symbol: sym({ symbolId: 'A', name: 'Alpha' }),
    layers: {
      L0: { kind: 'content', text: 'A 的一句话原文', truncated: false },
      L1: { kind: 'content', text: 'A 的角色', truncated: false },
      L2: { kind: 'skeleton' },
      L3: { kind: 'skeleton' },
    } as PanelState['layers'],
  });
  assert.equal(h.byId('title').textContent, 'Alpha');
  assert.match(h.byId('body').textContent, /A 的一句话原文/);

  await h.pushState({ symbol: sym({ symbolId: 'B', name: 'Beta' }) });

  assert.equal(h.byId('title').textContent, 'Beta', '标题必须切到新符号');
  const bodyText = h.byId('body').textContent;
  assert.doesNotMatch(bodyText, /A 的一句话原文/, '旧符号的正文绝不能残留');
  assert.doesNotMatch(bodyText, /A 的角色/);
  // 新符号四层回到骨架，每层都有兜底重试按钮。
  assert.equal(h.byId('sections').querySelectorAll('.panel-retry').length, 4, '切符号后四层都应是骨架（各带一个重试）');
});

/* ------------------------------------------------------------------ */
/* 五、预置问题（任务 B）：渲染 + 点击即发问                            */
/* ------------------------------------------------------------------ */

test('预置问题：state.presets 非空时渲染出「推荐：」与每条按钮', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym(), presets: ['谁调用它？在什么时机？', '如果我要改这个函数，要注意什么？'] });

  const presets = h.byId('presets');
  assert.match(presets.textContent, /推荐：/);
  // 「推荐：」是 <span> 标签，不是按钮；按钮只有两条问题本身。
  assert.deepEqual(buttonLabels(presets), [
    '谁调用它？在什么时机？',
    '如果我要改这个函数，要注意什么？',
  ]);
});

test('预置问题：点击按钮等同于发问（发 {type:"ask"}），而不是只把文字填进输入框', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym(), presets: ['谁调用它？在什么时机？'] });

  const chip = h.byId('presets').children.find((child) => child.tagName === 'BUTTON');
  assert.ok(chip !== undefined, '预置问题按钮没渲染出来');
  chip.click();

  assert.deepEqual(
    h.env.posted.at(-1),
    { type: 'ask', question: '谁调用它？在什么时机？' },
    `点预置问题必须直接发问；实际 ${JSON.stringify(h.env.posted.at(-1))}`,
  );
  // 出站消息必须能通过扩展侧的真实协议解析，否则发出去也会被丢弃。
  assert.deepEqual(parseInboundMessage(h.env.posted.at(-1)), {
    type: 'ask',
    question: '谁调用它？在什么时机？',
  });
});

test('预置问题：忙碌时不渲染推荐行（避免点了一个正在被禁用的入口）', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym(), busy: true, presets: ['谁调用它？在什么时机？'] });
  assert.equal(h.byId('presets').children.length, 0, '忙碌时不应渲染预置问题');
});

/* ------------------------------------------------------------------ */
/* 六、追问历史、stale、归档                                           */
/* ------------------------------------------------------------------ */

test('追问历史：渲染问答对；bodyHash 与当前符号不同时标「代码已变更」', async () => {
  const h = await startPanel();
  await h.pushState({
    symbol: sym({ bodyHash: 'hash-2' }),
    turns: [
      { question: '这是什么？', answer: '这是驱动器。', at: 1, bodyHash: 'hash-1' },
      { question: '有什么关系？', answer: '它驱动所有图层。', at: 2, bodyHash: 'hash-2' },
    ],
  });

  const turns = h.byId('turns');
  assert.equal(turns.querySelector('.panel-question')?.textContent, '这是什么？');
  assert.equal(turns.querySelector('.panel-answer-label')?.textContent, 'Hover AI');
  assert.equal(turns.querySelector('.panel-answer')?.textContent, '这是驱动器。');

  const stale = turns.querySelectorAll('.panel-stale').length;
  assert.equal(stale, 1, `只有 bodyHash 不一致的那一轮该打标注，实际 ${stale} 条`);
});

test('选区对话展示上下文、当前问题和代码样式，失败后可保留草稿重试', async () => {
  const h = await startPanel();
  const review = { id: 22, kind: 'selection', status: 'ready', subtitle: 'src/retry.cpp:8–10', sourceLine: 8 } as const;
  const turn = { question: '什么时候退出？', answer: '看 `retry`。\n```cpp\nreturn retry;\n```', at: 1, bodyHash: null };
  const reading = { summary: '检查重试次数', steps: [], variables: [{ name: 'retry', purpose: '剩余重试次数' }] };
  await h.pushState({ codeAnalysis: { ...review, reading, chat: { turns: [turn], busy: true, pendingQuestion: '为什么减一？' } } });
  const context = h.byId('composer-context');
  assert.equal(context.textContent, '上下文retry.cpp:8–10');
  context.querySelector('button')?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'jump-to-selection-line', line: 8, analysisId: 22 });
  const turns = h.byId('turns');
  assert.match(turns.textContent, /为什么减一？.*正在回答/);
  assert.equal(turns.querySelector('.panel-history-code')?.textContent, 'retry');
  assert.equal(turns.querySelector('.panel-answer-code')?.textContent, 'return retry;');
  assert.equal(h.byId('stop').hidden, false);

  const input = h.byId('input');
  input.value = '保留这条草稿';
  const variables = h.byId('code-analysis').querySelector('.panel-reading-variables');
  assert.ok(variables);
  variables.open = true;
  await h.pushState({ codeAnalysis: { ...review, reading, chat: { turns: [turn], busy: false, pendingQuestion: '为什么减一？', error: '追问超时。' } } });
  assert.equal(h.byId('code-analysis').querySelector('.panel-reading-variables')?.open, true);
  const retry = turns.querySelectorAll('button').find((button) => button.textContent === '重试');
  assert.ok(retry);
  retry.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'ask', question: '为什么减一？', analysisId: 22 });
  assert.equal(input.value, '保留这条草稿');
  h.byId('chat-clear').click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'clear-chat', analysisId: 22 });
});

test('归档：archived 非空时显示「关于 XXX 的对话（N 轮）」，点击发 expand-archived', async () => {
  const h = await startPanel();
  await h.pushState({
    symbol: sym({ symbolId: 'cur', name: 'Current' }),
    archived: [
      {
        symbol: {
          symbolId: 'old',
          name: 'Old',
          subtitle: '函数 · old.cpp:1',
          relPath: 'old.cpp',
          line: 1,
          bodyHash: null,
        },
        turns: [{ question: 'q', answer: 'a', at: 1, bodyHash: null }],
      },
    ],
  });

  const archived = h.byId('archived');
  assert.equal(archived.hidden, false);
  assert.match(archived.textContent, /关于 Old 的对话（1 轮）/);

  archived.querySelector('.panel-archived-item')?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'expand-archived', symbolId: 'old' });
});

test('归档：archived 为空时整块 hidden，不占空间', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });
  assert.equal(h.byId('archived').hidden, true);
});

/* ------------------------------------------------------------------ */
/* 七、错误条：显示后一旦有新的 state 推送就必须复位（回归）            */
/* ------------------------------------------------------------------ */

test('错误条：收到 {type:"error"} 显示；随后任何 state 推送都要把它收掉', async () => {
  const h = await startPanel();

  await h.panel.post({ type: 'error', message: '请求失败：网关 500' });
  assert.equal(h.byId('footer').hidden, false, '错误条必须显示');
  assert.equal(h.byId('footer').textContent, '请求失败：网关 500');

  // 用户点「重试」成功后扩展推送新状态：错误条若不复位，红字会一直挂在底部，
  // 看起来像新内容的结论。修复前 render() 完全不碰 footer，这条会红。
  await h.pushState({ symbol: sym(), layers: {
    L0: { kind: 'content', text: '重试成功', truncated: false },
    L1: { kind: 'skeleton' },
    L2: { kind: 'skeleton' },
    L3: { kind: 'skeleton' },
  } as PanelState['layers'] });

  assert.equal(h.byId('footer').hidden, true, '新的 state 推送后错误条必须收起');
  assert.equal(h.byId('footer').textContent, '');
});

/* ------------------------------------------------------------------ */
/* 八、输入与焦点                                                       */
/* ------------------------------------------------------------------ */

test('输入框：Enter 发送、Shift+Enter 不发送、组字中 Enter 不发送、空白不发；发送后清空', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });
  const input = h.byId('input');

  const askCount = () => h.env.posted.filter((m) => m.type === 'ask').length;
  const pressEnter = (extra: Record<string, unknown>) =>
    input.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: false, isComposing: false, preventDefault() {}, ...extra });

  input.value = '   ';
  pressEnter({});
  assert.equal(askCount(), 0, '纯空白不该发问');

  // Shift+Enter 是换行，不能发问。
  input.value = '换行';
  pressEnter({ shiftKey: true });
  assert.equal(askCount(), 0, 'Shift+Enter 不该发问');

  // 输入法组字中的 Enter（确认候选词）不能发问。
  input.value = '组字';
  pressEnter({ isComposing: true });
  assert.equal(askCount(), 0, '组字中的 Enter 不该发问');

  input.value = '为什么用快照？';
  pressEnter({});
  assert.deepEqual(h.env.posted.at(-1), { type: 'ask', question: '为什么用快照？' });
  assert.equal(input.value, '', '发送后输入框必须清空');
});

test('focus-input：把焦点放进输入框', async () => {
  const h = await startPanel();
  await h.panel.post({ type: 'focus-input', presets: [] });
  assert.equal(h.byId('input').focused, true, 'focus-input 必须让输入框获得焦点');
});

/* ------------------------------------------------------------------ */
/* 九、窄视图：<details> 与默认折叠                                      */
/* ------------------------------------------------------------------ */

test('窄视图（<320px）：分区变成 <details>，L3 默认折叠、L0–L2 展开', async () => {
  const h = await startPanel(300);
  await h.pushState({ symbol: sym() });

  const sections = h.byId('sections');
  assert.deepEqual(
    sections.children.map((child) => child.tagName),
    ['DETAILS', 'DETAILS', 'DETAILS', 'DETAILS'],
    '窄视图下每层都应是 <details>',
  );
  // 第一个子节点是 <summary>（标题），L3 的 open=false。
  assert.equal(sectionOf(h, 'L0').children[0]?.tagName, 'SUMMARY');
  assert.equal((sectionOf(h, 'L0') as unknown as { open: boolean }).open, true);
  assert.equal((sectionOf(h, 'L3') as unknown as { open: boolean }).open, false, 'L3 默认折叠');
});

/* ------------------------------------------------------------------ */
/* 十、协议一致性：webview 发出的每一种消息都能被扩展侧解析              */
/* ------------------------------------------------------------------ */

test('小图：渲染调用者与端点，点函数名和证据分别发送宿主 ID', async () => {
  const h = await startPanel();
  await h.pushState({
    symbol: sym(),
    callGraph: { kind: 'ready', graph: {
      title: 'RSMainThread::Init',
      root: 'src/rs_main_thread.cpp:268:RSMainThread::Init',
      nodes: [
        { id: 'src/rs_main_thread.cpp:268:RSMainThread::Init', name: 'RSMainThread::Init', path: 'src/rs_main_thread.cpp', line: 268, kind: 'function' },
        { id: 'src/main.cpp:40:main', name: 'main', path: 'src/main.cpp', line: 40, kind: 'function' },
        { id: 'src/loop.cpp:12:Loop::Run', name: 'Loop::Run', path: 'src/loop.cpp', line: 12, kind: 'function' },
      ],
      edges: [
        { from: 'src/main.cpp:40:main', to: 'src/rs_main_thread.cpp:268:RSMainThread::Init', label: '调用', navigationId: 'call-1', evidence: { id: 'call-1', path: 'src/main.cpp', line: 44 } },
        { from: 'src/rs_main_thread.cpp:268:RSMainThread::Init', to: 'src/loop.cpp:12:Loop::Run', label: '调用', navigationId: 'definition-2', evidence: { id: 'call-2', path: 'src/rs_main_thread.cpp', line: 300 } },
      ],
      evidence: 'static',
    } },
  });
  const graph = h.byId('graph');
  assert.equal(graph.hidden, false);
  assert.match(graph.textContent, /RSMainThread::Init/);
  assert.match(graph.textContent, /main/);
  assert.match(graph.textContent, /Loop::Run/);

  // 证据按钮：点击把「支撑这条关系的代码位置」传回扩展侧。
  graph.querySelector('.panel-graph-evidence')?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'jump-to-call', id: 'call-1' });
  graph.querySelectorAll('.panel-graph-edge')[1]?.querySelector('.panel-graph-name')?.click();
  assert.deepEqual(h.env.posted.at(-1), { type: 'jump-to-call', id: 'definition-2' });
});

test('小图：没有可画的关系时整块 hidden，不占空间', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });
  assert.equal(h.byId('graph').hidden, true, '没有 callGraph 时不应显示图区');
});

/* ------------------------------------------------------------------ */
/* 相关跳转里的按名字实时搜索                                          */
/* ------------------------------------------------------------------ */

/** 等防抖窗口过去（`media/panel.js` 的 `PROPOSE_DEBOUNCE_MS` 是 200ms，留余量）。 */
function waitDebounce(ms = 260): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 一份候选，字段与 `core/panel-model.ts` 的 `ProposalItem` 同形。 */
function proposal(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    name: 'ConsumeFrozenSurfaceBuffers',
    targetId: 'proposal-1',
    path: 'core/pipeline/main_thread/rs_main_thread.cpp',
    line: 270,
    signature: 'bool ConsumeFrozenSurfaceBuffers(RSSurfaceHandler& surfaceHandler)',
    kind: 'function',
    usage: false,
    ...overrides,
  };
}

test('按名字实时搜：敲字后防抖发一条 find-proposals，Enter 立刻发、Escape 清空', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });
  const requests = () => h.env.posted.filter((m) => m.type === 'find-proposals');
  const input = h.byId('propose-input');

  input.value = 'Consume';
  input.dispatchEvent({ type: 'input' });
  assert.equal(requests().length, 0, '防抖窗口内不该发消息');
  await waitDebounce();
  assert.deepEqual(requests().at(-1), { type: 'find-proposals', query: 'Consume' });

  // Enter 跳过防抖：用户已经决定要搜这个名字，不必再等 200ms。
  input.value = 'ConsumeFrozen';
  input.dispatchEvent({ type: 'input' });
  input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, preventDefault() {} });
  assert.deepEqual(requests().at(-1), { type: 'find-proposals', query: 'ConsumeFrozen' });
  const afterEnter = requests().length;
  await waitDebounce();
  assert.equal(requests().length, afterEnter, 'Enter 之后挂起的防抖定时器必须被清掉，不能再发一次');

  // 组字中的 Enter 不发（输入法确认候选词）。
  input.value = 'ConsumeFrozenBuffers';
  input.dispatchEvent({ type: 'input' });
  input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, preventDefault() {} });
  assert.equal(requests().length, afterEnter, '组字中的 Enter 不该发起搜索');

  // Escape 清空输入并撤掉候选。
  input.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, preventDefault() {} });
  assert.equal(input.value, '');
  assert.deepEqual(requests().at(-1), { type: 'find-proposals', query: '' });
  assert.equal(h.byId('propose-list').hidden, true);
});

test('按名字实时搜：候选带 `路径:行号`，点一条只回传宿主 ID', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });
  const input = h.byId('propose-input');
  input.value = 'ConsumeFrozenSurfaceBuffers';
  input.dispatchEvent({ type: 'input' });
  await waitDebounce();

  await h.panel.post({
    type: 'find-proposals',
    query: 'ConsumeFrozenSurfaceBuffers',
    status: 'ready',
    items: [
      proposal(),
      proposal({ line: 1630, usage: true, signature: 'comsumeResult = ConsumeFrozenSurfaceBuffers(*surfaceHandler)' }),
    ],
  });

  const list = h.byId('propose-list');
  assert.equal(list.hidden, false, '有候选时列表可见');
  // 用户反馈过「没有文件路径」：路径与行号必须逐字出现，否则同名定义无法区分。
  assert.match(list.textContent, /core\/pipeline\/main_thread\/rs_main_thread\.cpp:270/);
  assert.match(list.textContent, /core\/pipeline\/main_thread\/rs_main_thread\.cpp:1630/);
  const rows = list.querySelectorAll('.panel-proposal');
  assert.equal(rows.length, 2);
  assert.equal(rows[1]?.querySelector('.panel-proposal-tag')?.textContent, '引用', '使用点要标「引用」');
  assert.equal(rows[0]?.querySelector('.panel-proposal-tag')?.textContent, '定义');
  assert.match(rows[0]?.querySelector('.panel-proposal-desc')?.textContent ?? '', /函数定义位置/);

  rows[0]?.querySelector('.panel-proposal-open')?.click();
  assert.deepEqual(h.env.posted.at(-1), {
    type: 'open-proposal',
    targetId: 'proposal-1',
  });
});

test('双击候选补全并加空格锁定，取消单击跳转；保留中文说明', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });
  const input = h.byId('propose-input');
  input.value = 'CFS';
  input.dispatchEvent({ type: 'input' });
  await waitDebounce();
  await h.panel.post({type:'find-proposals', query:'CFS',status:'ready',filter:'applied',
    items:[proposal()], filterReasons:{'proposal-1':'AI 推荐：处理冻结的表面缓冲区'}});
  const button = h.byId('propose-list').querySelector('.panel-proposal-open')!;
  assert.match(button.textContent, /处理冻结的表面缓冲区/);
  button.dispatchEvent({type:'click', detail:1});
  button.dispatchEvent({type:'click', detail:2});
  button.dispatchEvent({type:'dblclick',detail:2});
  const query = 'ConsumeFrozenSurfaceBuffers ';
  assert.equal(input.value, query);
  assert.deepEqual(h.env.posted.at(-1), {type:'find-proposals',query});
  assert.deepEqual(parseInboundMessage(h.env.posted.at(-1)), {type:'find-proposals',query});
  await waitDebounce(450);
  assert.ok(!h.env.posted.some(m => m.type === 'open-proposal'));
  await h.panel.post({type:'find-proposals',query,status:'ready',items:[proposal()]});
  h.byId('propose-list').querySelector('.panel-proposal-open')!.dispatchEvent({type:'click',detail:1});
  await waitDebounce(450);
  assert.deepEqual(h.env.posted.at(-1), {type:'open-proposal',targetId:'proposal-1'});
});

test('按名字实时搜：迟到的旧结果被丢弃，不会盖掉新输入', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });
  const input = h.byId('propose-input');
  input.value = 'Read';
  input.dispatchEvent({ type: 'input' });
  await waitDebounce();
  input.value = 'ReadConfig';
  input.dispatchEvent({ type: 'input' });

  await h.panel.post({ type: 'find-proposals', query: 'Read', status: 'ready', items: [proposal({ name: 'Read' })] });
  assert.equal(h.byId('propose-list').querySelectorAll('.panel-proposal').length, 0,
    '旧查询的结果不该渲染到当前输入下');

  await waitDebounce(); // The host cannot answer until the newer debounced request is sent.
  await h.panel.post({ type: 'find-proposals', query: 'ReadConfig', status: 'ready', items: [proposal({ name: 'ReadConfig' })] });
  assert.equal(h.byId('propose-list').querySelectorAll('.panel-proposal').length, 1);
});

test('实时搜索：中文组字不搜半成品；超长查询与宿主回包一致', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });
  const input = h.byId('propose-input');
  input.value = '渲';
  input.dispatchEvent({ type: 'input', isComposing: true });
  await waitDebounce();
  assert.equal(h.env.posted.some((message) => message.type === 'find-proposals'), false);
  input.value = '渲染'.repeat(205);
  input.dispatchEvent({ type: 'compositionend' });
  await waitDebounce();
  const query = '渲染'.repeat(200);
  assert.deepEqual(h.env.posted.at(-1), { type: 'find-proposals', query });
  await h.panel.post({ type: 'find-proposals', query, status: 'ready',
    items: [proposal({ kind: 'text', usage: true })] });
  assert.equal(h.byId('propose-list').querySelector('.panel-proposal-tag')?.textContent, '文本');
});

test('按名字实时搜：候选出现后整页重画不会把列表连同区块一起藏起来', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });
  const input = h.byId('propose-input');
  input.value = 'Consume';
  input.dispatchEvent({ type: 'input' });
  await waitDebounce();
  await h.panel.post({ type: 'find-proposals', query: 'Consume', status: 'ready', items: [proposal()] });
  assert.equal(h.byId('propose-list').hidden, false, '候选无需等待选区即可显示');

  // 讲解被关掉、面板回到空态：`#related-actions` 里不再有按钮，也没有调用关系与图。
  // 按旧公式 `#related` 会被重新藏起来，刚搜出来的候选跟着消失，用户看到列表闪一下。
  await h.pushState();
  assert.equal(h.byId('related').hidden, true, '无上下文跳转时不必展开独立区块');
  assert.equal(h.byId('propose-list').hidden, false, '重画后候选列表必须仍然可见');
  assert.equal(h.byId('propose-list').querySelectorAll('.panel-proposal').length, 1);
});

test('按名字实时搜：三种空结果的状态文案互不混用', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym() });
  const input = h.byId('propose-input');
  input.value = 'Nope';
  input.dispatchEvent({ type: 'input' });
  await waitDebounce();

  const status = h.byId('propose-status');
  await h.panel.post({ type: 'find-proposals', query: 'Nope', status: 'ready', items: [] });
  assert.match(status.textContent, /没有匹配的符号/);

  await h.panel.post({ type: 'find-proposals', query: 'Nope', status: 'failed', items: [] });
  assert.match(status.textContent, /没有可用的搜索工具/);

  // 「没打开工作区」不能报成「工具坏了」——两者的下一步动作完全不同。
  await h.panel.post({ type: 'find-proposals', query: 'Nope', status: 'no-scope', items: [] });
  assert.match(status.textContent, /打开一个文件或工作区/);
  assert.doesNotMatch(status.textContent, /搜索工具/);
});

test('常驻「按名字找定义」：空面板也可见，Enter/按钮发出 find-definition，空输入不发', async () => {
  const h = await startPanel();
  // 骨架建好、还没收到任何 state 时，常驻输入区就在：它不依赖面板状态。
  assert.equal(h.byId('find').hidden, false, '收到 state 前常驻输入区就应可见');
  // 空态：`#empty-selection` 显示、底部追问框隐藏，常驻输入区仍然可见——这正是它与
  // 底部追问框分开的理由。
  await h.pushState();
  assert.equal(h.byId('empty-selection').hidden, false, '前提：空态提示应可见');
  assert.equal(h.byId('composer').hidden, true, '前提：底部追问框在空态是隐藏的');
  assert.equal(h.byId('find').hidden, false, '按名字找定义不依赖 state，空态也必须可见');

  const input = h.byId('find-input');
  const go = h.byId('find-go');
  const found = () => h.env.posted.filter((m) => m.type === 'find-definition');
  const pressEnter = (extra: Record<string, unknown> = {}) =>
    input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, preventDefault() {}, ...extra });

  assert.equal(go.disabled, true, '空输入时按钮禁用');

  input.value = '   ';
  input.dispatchEvent({ type: 'input' });
  pressEnter();
  go.click();
  assert.equal(found().length, 0, '纯空白不发消息');

  input.value = ' UIAbility::OnBackground ';
  input.dispatchEvent({ type: 'input' });
  assert.equal(go.disabled, false, '输入非空后按钮可用');
  pressEnter();
  assert.deepEqual(found().at(-1), { type: 'find-definition', query: 'UIAbility::OnBackground' });
  assert.equal(input.value, ' UIAbility::OnBackground ', '查询保留在输入框里，方便改一个字符再查');

  // 组字中的 Enter（确认候选词）不发；按钮点击任何时候都能发。
  pressEnter({ isComposing: true });
  assert.equal(found().length, 1, '组字中的 Enter 不该发消息');
  go.click();
  assert.equal(found().length, 2, '按钮点击应发出查询');
  assert.equal(found().at(-1)?.query, 'UIAbility::OnBackground');

  // 空态收到的 state 推送也不该把它藏起来。
  await h.pushState({ symbol: sym() });
  assert.equal(h.byId('find').hidden, false, '有符号时同样常驻');
});

test('协议：面板发出的全部消息都能被 parseInboundMessage 接受', async () => {
  const h = await startPanel();
  await h.pushState({ symbol: sym(), busy: true, busyElapsedMs: 0 });

  h.byId('tools').children.find((b) => b.getAttribute('data-tool') === 'locate')?.click();
  h.byId('stop').click();
  sectionOf(h, 'L0').querySelector('.panel-retry')?.click();
  h.byId('find-input').value = 'UIAbility::OnBackground';
  h.byId('find-go').click();

  for (const [index, message] of h.env.posted.entries()) {
    assert.ok(
      parseInboundMessage(message) !== null,
      `第 ${index} 条出站消息 ${JSON.stringify(message)} 不被扩展侧协议接受`,
    );
  }
});

test('AI 推荐注释随相关链接渲染并仅使用宿主 ID；未点击筛选不发送请求', async () => {
  const h = await startPanel();
  const patch: Partial<PanelState> = { symbol: sym(), outgoingCalls: { kind: 'ready', groups: [
    { name: 'Draw', definitionId: 'definition-01', sites: [{ id: 'site-02', label: 'main.cpp:13', column: 7 }] },
  ] } };
  await h.pushState(patch);
  assert.equal(h.env.posted.some(m => m.type === 'filter-related' || m.type === 'rank-related-definition'), false);
  const actions = h.byId('related-actions');
  actions.querySelectorAll('button').find(x => x.textContent === 'AI 筛选相关跳转')!.click();
  assert.deepEqual(h.env.posted.at(-1), {type: 'filter-related'});
  await h.pushState({ ...patch, relatedRanking: { status: 'ready', links: [
    { id:'site-02', label:'Draw · main.cpp:13:7', reason:'AI 推荐：查看入口调用' },
    { id:'definition-01', label:'Draw · 定义', reason:'本地候选 · 未获 AI 推荐' },
  ] } });
  assert.match(actions.querySelector('.panel-related-recommendations')!.textContent, /main.cpp:13:7.*查看入口调用.*定义.*未获 AI 推荐/);
  actions.querySelector('.panel-related-recommendations')!.querySelector('button')!.click();
  assert.deepEqual(h.env.posted.at(-1), {type:'jump-to-call', id:'site-02'});
  actions.querySelectorAll('button').find(x => x.textContent === '恢复本地相关跳转')!.click();
  assert.deepEqual(h.env.posted.at(-1), {type: 'restore-related'});
});
