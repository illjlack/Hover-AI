/*
 * 追问面板的 webview 脚本（vanilla JS，无框架）。
 *
 * 设计出处：`docs/design/03-extension-arch.md` §4.3（第 1491–1535 行）的面板结构。
 *
 * 协议：扩展侧 `src/vscode/panel.ts` 发来的 `{type:'state', payload}` 里
 * `payload` 是 `src/core/panel-model.ts` 的 **`PanelState`**（不是渲染树）。
 * webview 不能 import TS，所以这里直接按 `PanelState` 渲染；分区标题、`collapsed`
 * 默认值、stale 判定、8s 提示这些口径必须与 `panel-model.ts` 保持同步：
 * - 分区顺序与标题：`SECTION_TITLE`（一句话概括 / 详细解释 / 深入解释 / 相关调用）；
 * - L3 默认折叠（`DEFAULT_COLLAPSED`）；
 * - stale：`turn.bodyHash !== symbol.bodyHash`；
 * - 8s 提示：`busyElapsedMs > 8000`（05 §M5 的 U14，不是 hover 的 2500ms）。
 *
 * 安全约束（任务硬要求）：
 * - **所有文本一律 `textContent` / `createTextNode`**，绝不 `innerHTML` 拼用户或模型内容。
 *   模型输出按纯文本显示，不解析 Markdown。
 * - 唯一允许写进 `innerHTML` 的是 `buildSkeleton()` 里写死的固定骨架（不含任何数据）。
 * - CSP 已禁 `unsafe-inline`，所以这里不写任何内联 `style=` / `<style>`。
 */

(function () {
  'use strict';

  var vscode = acquireVsCodeApi();

  /** 当前 `PanelState`。 */
  var state = null;
  /** 上一次整页渲染的「除忙碌时长外」的签名，用于避免每 500ms 计时都重画。 */
  var lastSignature = null;
  /** 窄面板断点，从 `<meta name="hover-ai-narrow">` 读，默认 320（03 §4.3 要点 5）。 */
  var narrowPx = readNarrowBreakpoint();

  /** 与 `panel-model.ts` 的 `SECTION_TITLE` 逐字一致（用户可见文案；层号只是内部 key）。 */
  var SECTION_TITLE = {
    L0: '一句话概括',
    L1: '详细解释',
    L2: '深入解释',
    L3: '相关调用',
  };
  /** 与 `panel-model.ts` 的 `PANEL_LAYERS` 顺序一致。 */
  var LAYER_ORDER = ['L0', 'L1', 'L2', 'L3'];
  /**
   * 编辑器面板顶部分级条的顺序与文案（`panel-model.ts` 的 `PanelLevel` 只含
   * L1/L2/L3；L0 是公共头部，不参与切换，所以这里也没有 L0）。
   *
   * 文案与 `SECTION_TITLE` 的分区标题**逐字相同**（详细解释 / 深入解释 / 相关调用）：
   * 分级条就是这四个分区的开关，按钮和它要展开的分区叫同一个名字，读者不用做第二次
   * 映射。早先这里用「角色 / 原因 / 关系」三个短词，省下的宽度不足一行，却让同一个
   * 分区在按钮上和标题上各叫一个名字。
   */
  var LEVEL_ORDER = ['L1', 'L2', 'L3'];
  var LEVEL_LABELS = { L1: '详细解释', L2: '深入解释', L3: '相关调用' };
  /** 与 `panel-model.ts` 的 `DEFAULT_COLLAPSED` 一致：只有 L3 默认折叠。 */
  var DEFAULT_COLLAPSED = { L0: false, L1: false, L2: false, L3: true };
  /** 与 `panel-model.ts` 的 `PANEL_TOOLS` 一致。 */
  var TOOLS = [
    { id: 'locate', label: '定位' },
    { id: 'copy', label: '复制' },
  ];
  /** 与 `panel-model.ts` 的 `ELAPSED_HINT_MS` 一致。 */
  var ELAPSED_HINT_MS = 8000;
  /** 与 `panel-model.ts` 的 `ELAPSED_HINT_TEXT` 一致。 */
  var ELAPSED_HINT_TEXT = '已超 8 秒，可继续等待或重试';
  /** 与 `panel-model.ts` 的 `SLOW_HINT_MS` 一致（必须 < 扩展侧 8000ms 超时）。 */
  var SLOW_HINT_MS = 3000;
  /** 与 `panel-model.ts` 的 `SLOW_HINT_TEXT` 一致。 */
  var SLOW_HINT_TEXT = '还在生成…（可点「停止」）';

  /**
   * 分区展开态，以 `symbolId|层号` 为索引，`true` = 展开。
   *
   * **必须放在模块级**：`render()` 每次都会把 `#sections` 整个清掉重建，
   * 展开态只记在 DOM 上的话，下一次 `state` 推送（或窄 ↔ 宽视图切换触发
   * 的 `render(state, true)`）就会把用户手点展开的 L3 折回去。
   * 没记录过的 key 按 `DEFAULT_COLLAPSED` 取默认值。
   */
  var openStateByKey = {};

  // 草稿跟随代码选区保存，切换代码不会把未保存的文字写到另一处。
  var noteDraftsByAnchor = Object.create(null);
  var notesViewKey = null;
  var notesView = null;
  var notesListSignature = null;
  var noteEditor = null;
  var NOTE_MAX_CHARS = 20000;

  /** DOM 句柄，首次渲染时创建。 */
  var dom = null;

  /* ---------------------------------------------------------------- */
  /* 一、固定骨架                                                      */
  /* ---------------------------------------------------------------- */

  /** 读窄面板断点（与 `panel.ts` 写进 meta 的值同源）。 */
  function readNarrowBreakpoint() {
    var meta = document.querySelector('meta[name="hover-ai-narrow"]');
    var value = meta ? parseInt(meta.getAttribute('content') || '', 10) : NaN;
    return isNaN(value) || value <= 0 ? 320 : value;
  }

  /**
   * 创建固定骨架。**这是本文件唯一写 `innerHTML` 的地方**，内容是写死的、
   * 不含任何外部数据的标签结构；所有可变文本在渲染函数里用 `textContent` 填。
   */
  function buildSkeleton(root) {
    root.innerHTML =
      '<header class="panel-header" id="header">' +
      '  <h1 class="panel-title" id="title"></h1>' +
      '  <div class="panel-subtitle" id="subtitle"></div>' +
      '  <div class="panel-tools" id="tools"></div>' +
      '</header>' +
      // 编辑器面板顶部的分级条（详细解释 / 深入解释 / 相关调用）。侧栏模式下一直
      // hidden（`render()` 控制），
      // 因此侧栏布局与引入分级条之前完全一致——多出的空 `<nav>` 不占高度。
      '<nav class="panel-levels" id="levels" hidden aria-label="讲解分级"></nav>' +
      '<main class="panel-body" id="body">' +
      '  <p class="panel-empty-selection" id="empty-selection" hidden>选择一段代码，即可在这里查看解释、相关跳转和笔记。</p>' +
      '  <section class="panel-proposals" aria-labelledby="propose-title">' +
      '    <h2 class="panel-section-title" id="propose-title">智能搜索与跳转</h2>' +
      '      <div class="panel-find-row">' +
      '        <input class="panel-find-input" id="propose-input" type="text" autocomplete="off" spellcheck="false"' +
      ' aria-label="模糊搜索，完整符号名加空格精确匹配" placeholder="模糊搜符号，末尾空格精确匹配">' +
      '      </div>' +
      '      <div class="panel-proposal-status" id="propose-status" hidden role="status"></div>' +
      '      <div class="panel-find-row"><button type="button" class="panel-button" id="propose-filter" hidden title="向你配置的 AI 服务发送符号名、候选类型和文件名">AI 推荐</button>' +
      '<button type="button" class="panel-button" id="propose-restore" hidden>恢复本地排序</button></div>' +
      '      <ul class="panel-proposal-list" id="propose-list" hidden aria-label="跳转候选"></ul>' +
      '  </section>' +
      // 按名字找定义：不依赖编辑器选区，也不依赖面板里已经有符号。放在正文最前面、
      // 且不在 `render()` 里参与 hidden 切换，所以空面板时也常驻可见。
      '  <section class="panel-find" id="find" aria-labelledby="find-title">' +
      '    <h2 class="panel-section-title" id="find-title">按名字找定义</h2>' +
      '    <div class="panel-find-row">' +
      '      <input class="panel-find-input" id="find-input" type="text" autocomplete="off" spellcheck="false"' +
      ' aria-label="输入符号名或限定名，回车查找定义" placeholder="例如 UIAbility::OnBackground">' +
      '      <button class="panel-button panel-find-go" id="find-go" type="button" disabled>查找定义</button>' +
      '    </div>' +
      '  </section>' +
      '  <section id="code-analysis" hidden aria-live="polite"></section>' +
      '  <section class="panel-sections" id="sections"></section>' +
      '  <section class="panel-related" id="related" hidden aria-labelledby="related-title">' +
      '    <h2 class="panel-section-title" id="related-title">相关跳转</h2>' +
      '    <div class="panel-related-actions" id="related-actions"></div>' +
      '    <section class="panel-callers panel-graph" id="graph" hidden aria-label="调用关系图"></section>' +
      '    <section class="panel-callers" id="callers" hidden aria-label="相关用法 · 谁调用它"></section>' +
      '    <section class="panel-callers" id="callees" hidden aria-label="它用到的函数"></section>' +
      '  </section>' +
      '  <section class="panel-notes" id="notes" hidden aria-label="这段代码的笔记"></section>' +
      '  <section class="panel-chat" aria-labelledby="chat-title">' +
      '    <div class="panel-chat-head" id="chat-head" hidden>' +
      '      <h2 class="panel-chat-title" id="chat-title">追问</h2>' +
      '      <button class="panel-button panel-chat-clear" id="chat-clear" type="button" hidden>清空对话</button>' +
      '    </div>' +
      '    <div class="panel-presets" id="presets"></div>' +
      '    <div class="panel-archived" id="archived" hidden></div>' +
      '    <div class="panel-turns" id="turns"></div>' +
      '  </section>' +
      '</main>' +
      '<footer class="panel-composer" id="composer">' +
      '  <div class="panel-footer" id="footer" role="alert" hidden></div>' +
      '  <div class="panel-elapsed" id="elapsed" hidden></div>' +
      '  <div class="panel-slow" id="slow" hidden></div>' +
      '  <div class="panel-composer-frame">' +
      '    <div id="composer-context" hidden></div>' +
      '    <div class="panel-composer-row">' +
      '      <textarea class="panel-input" id="input" rows="2" aria-label="向 Hover AI 提问" title="Enter 发送，Shift+Enter 换行" placeholder="先选择一个代码符号" disabled></textarea>' +
      '      <button class="panel-button panel-send" id="send" type="button" aria-label="发送提问" title="发送 · Enter" disabled>↑</button>' +
      '      <button class="panel-button panel-stop" id="stop" type="button" aria-label="停止正在进行的请求" title="停止回答" hidden>■</button>' +
      '    </div>' +
      '  </div>' +
      '</footer>';
  }

  /** 按 id 取元素。骨架一变这里就取不到，能立刻暴露。 */
  function cacheDom(root) {
    dom = {
      root: root,
      body: root.querySelector('#body'),
      header: root.querySelector('.panel-header'),
      title: root.querySelector('#title'),
      subtitle: root.querySelector('#subtitle'),
      tools: root.querySelector('#tools'),
      levels: root.querySelector('#levels'),
      sections: root.querySelector('#sections'),
      codeAnalysis: root.querySelector('#code-analysis'),
      emptySelection: root.querySelector('#empty-selection'),
      find: root.querySelector('#find'),
      findInput: root.querySelector('#find-input'),
      findGo: root.querySelector('#find-go'),
      proposeInput: root.querySelector('#propose-input'),
      proposeStatus: root.querySelector('#propose-status'),
      proposeFilter: root.querySelector('#propose-filter'),
      proposeRestore: root.querySelector('#propose-restore'),
      proposeList: root.querySelector('#propose-list'),
      chat: root.querySelector('.panel-chat'),
      chatHead: root.querySelector('#chat-head'),
      chatClear: root.querySelector('#chat-clear'),
      composer: root.querySelector('#composer'),
      composerContext: root.querySelector('#composer-context'),
      callers: root.querySelector('#callers'),
      callees: root.querySelector('#callees'),
      graph: root.querySelector('#graph'),
      related: root.querySelector('#related'),
      relatedActions: root.querySelector('#related-actions'),
      notes: root.querySelector('#notes'),
      send: root.querySelector('#send'),
      stop: root.querySelector('#stop'),
      elapsed: root.querySelector('#elapsed'),
      slow: root.querySelector('#slow'),
      input: root.querySelector('#input'),
      presets: root.querySelector('#presets'),
      archived: root.querySelector('#archived'),
      turns: root.querySelector('#turns'),
      footer: root.querySelector('#footer'),
    };
  }

  /* ---------------------------------------------------------------- */
  /* 二、DOM 小工具                                                    */
  /* ---------------------------------------------------------------- */

  /** 建元素并设置文本。全部走 `textContent`，杜绝 HTML 注入。 */
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /** 建按钮。 */
  function button(label, className) {
    var b = el('button', className || 'panel-button', label);
    b.type = 'button';
    return b;
  }

  function postAction(message) {
    if (state && state.codeAnalysis) message.analysisId = state.codeAnalysis.id;
    vscode.postMessage(message);
  }

  /* ---------------------------------------------------------------- */
  /* 三、由 PanelState 派生视图信息                                     */
  /* ---------------------------------------------------------------- */

  /** 某轮回答是否要打「代码已变更」标注（与 `needsStaleBadge` 同规则）。 */
  function isStale(turn, currentBodyHash) {
    return turn.bodyHash !== currentBodyHash;
  }

  /** `busyElapsedMs` → 提示；**超过** 8000 才提示（与 `panel-model.ts` 一致）。 */
  function elapsedLabelOf(ms) {
    return typeof ms === 'number' && ms > ELAPSED_HINT_MS ? ELAPSED_HINT_TEXT : null;
  }

  /**
   * 慢速提示：忙碌且**超过** 3000ms 才出（与 `panel-model.ts` 的 `slowHintOf` 一致）。
   *
   * 为什么阈值不是 8000：8000 恰好等于扩展侧超时，到点就 abort 并归零，webview
   * 观测到的最大值约 7500，`> 8000` 永远不成立（见 `panel-model.ts` 的 `SLOW_HINT_MS`）。
   */
  function slowHintOf(busy, ms) {
    if (busy !== true) return null;
    return typeof ms === 'number' && ms > SLOW_HINT_MS ? SLOW_HINT_TEXT : null;
  }

  /**
   * 分区展开态的索引键：`symbolId|层号`。
   *
   * 带上 `symbolId` 而不是只用层号：切换符号后 L3 应当回到默认折叠，
   * 而不是继承上一个符号的展开状态。没有符号（`symbol === null`）时用固定前缀，
   * 各符号之间也不会串。
   */
  function sectionKeyOf(next, layer) {
    var symbolId = next.symbol && typeof next.symbol.symbolId === 'string' ? next.symbol.symbolId : '';
    return symbolId + '|' + layer;
  }

  /** 某分区当前是否展开：有记录用记录，没记录用 `DEFAULT_COLLAPSED`。 */
  function isSectionOpen(next, layer) {
    var key = sectionKeyOf(next, layer);
    if (Object.prototype.hasOwnProperty.call(openStateByKey, key)) return openStateByKey[key];
    return !DEFAULT_COLLAPSED[layer];
  }

  /**
   * 折叠开关在「折叠态」下的文案，一律「展开」。
   *
   * 曾经 L3 单独写「调用关系」：那时分区标题叫「关联与数据流」，两者不同词才有区分。
   * 标题改成「相关调用」后按钮再写一遍就成了「相关调用「相关调用」」，所以统一回「展开」。
   */
  function toggleLabelOf() {
    return '展开';
  }

  /**
   * 记录某分区的展开态。`render()` 换掉 DOM 前先用它把旧 DOM 的当前状态存下来，
   * `renderSections()` 再读回来，于是窄 ↔ 宽切换、`state` 推送都不会折回用户的展开。
   */
  function rememberSectionOpen(next, layer, open) {
    openStateByKey[sectionKeyOf(next, layer)] = open === true;
  }

  /**
   * 除忙碌时长外的签名：忙碌计时每 500ms 推一次 state，若其余数据没变就只更新
   * 计时文案，避免整页重画（重画会打断用户的展开/滚动）。
   */
  function signatureOf(next) {
    return JSON.stringify({
      header: next.symbol,
      needsRefresh: next.needsRefresh,
      codeAnalysis: next.codeAnalysis,
      notes: next.notes,
      relatedRanking: next.relatedRanking,
      incomingCalls: next.incomingCalls,
      outgoingCalls: next.outgoingCalls,
      // 图由调用关系派生，但 `callGraph` 是独立字段：将来加「跨两跳」时它会在调用
      // 分组没变的情况下变化，不进签名就会永远显示旧图。
      callGraph: next.callGraph,
      layers: next.layers,
      turns: next.turns,
      // 归档区也是可见数据：切符号/展开归档时即使 turns 恰好没变也要重画。
      archived: next.archived,
      presets: next.presets,
      busy: next.busy,
      // 编辑器模式与当前分级会改变顶栏与可见分区：必须进签名，否则只切分级时
      // 计时轮询会把它当成「只差忙碌时长」的推送而跳过整页重画。
      mode: next.mode,
      activeLevel: next.activeLevel,
      pinned: next.pinned === true,
    });
  }

  /* ---------------------------------------------------------------- */
  /* 四、渲染                                                          */
  /* ---------------------------------------------------------------- */

  /**
   * 整页渲染。`preserveUi=true` 时保留已展开的分区与滚动位置。
   *
   * 「保留展开态」不靠 DOM 读回：`renderSections()` 会把 `#sections` 整个清空重建，
   * 窄视图的 `<details>` 和宽视图的 `<section>` 是两类元素（旧实现只读 `<details>`，
   * 导致宽视图永远拿不到展开态）。现在统一走 {@link rememberSectionOpen} /
   * {@link isSectionOpen} 的模块级表，两种视图用同一份数据。
   */
  function render(next, preserveUi) {
    // 记录展开态必须用**重画前**的那份 state：`#sections` 里现在显示的是上一次
    // 渲染的符号，若用 `next` 取键，切符号时会把旧符号的展开态记到新符号名下。
    var previous = state;
    state = next;
    if (!dom) return;

    if (preserveUi && previous !== null) rememberSectionsFromDom(previous);
    var scrollTop = preserveUi ? dom.body.scrollTop : 0;

    renderHeader(next);
    var analyzing = Boolean(next.codeAnalysis);
    var idle = !analyzing && !next.symbol;
    dom.emptySelection.hidden = !idle;
    var changedAnalysis = previous && next.codeAnalysis?.id !== previous.codeAnalysis?.id;
    if (changedAnalysis) dom.input.value = '';
    renderLevels(next, analyzing);
    if (idle) dom.levels.hidden = true;
    renderCallSection(dom.callers, next.incomingCalls, '相关用法 · 谁调用它', true);
    renderCallSection(dom.callees, next.outgoingCalls, '它用到的函数', false);
    renderCallGraph(next.callGraph);
    renderNavigation(next);
    // The permanent live search is separate; only contextual links use this section.
    dom.related.hidden = !dom.relatedActions.childNodes.length
      && dom.callers.hidden && dom.callees.hidden && dom.graph.hidden;
    dom.sections.hidden = analyzing || idle;
    dom.chat.hidden = idle || (analyzing && !next.codeAnalysis.chat);
    dom.composer.hidden = dom.chat.hidden;
    if (!previous || changedAnalysis || next.codeAnalysis?.status !== previous.codeAnalysis?.status) {
      renderCodeAnalysis(next.codeAnalysis);
    }
    if (!analyzing && !idle) renderSections(next);
    else if (idle) dom.sections.textContent = '';
    renderNotes(idle ? undefined : next.notes);
    if (!dom.chat.hidden) renderChat(next);
    // 错误条只在**失败那一刻**出现，任何新的整页状态都应把它收掉：
    // 否则用户重试成功、或切到另一个符号之后，底部那条红字还挂着上一次的失败，
    // 看起来像新内容的结论（`error` 是独立消息，`state` 推送是它唯一的清除时机）。
    clearFooterError();

    var arrivedAnswer = previous && (analyzing
      ? !changedAnalysis && (next.codeAnalysis.chat?.turns.length || 0) > (previous.codeAnalysis?.chat?.turns.length || 0)
      : previous.symbol && next.symbol && previous.symbol.symbolId === next.symbol.symbolId && next.turns.length > previous.turns.length);
    var sentQuestion = analyzing && !changedAnalysis && next.codeAnalysis.chat?.busy && !previous?.codeAnalysis?.chat?.busy;
    var callersOpened = next.incomingCalls && next.incomingCalls.kind === 'loading'
      && !(previous && previous.incomingCalls && previous.incomingCalls.kind === 'loading');
    dom.body.scrollTop = arrivedAnswer || sentQuestion ? dom.body.scrollHeight : changedAnalysis || callersOpened ? 0 : scrollTop;
    lastSignature = signatureOf(next);
  }

  function renderCallSection(section, result, title, canRefresh) {
    section.hidden = !result;
    section.textContent = '';
    if (!result) return;
    var header = el('div', 'panel-callers-head');
    header.appendChild(el('h2', 'panel-section-title', title));
    if (canRefresh && result.kind !== 'loading') {
      var refresh = button('刷新');
      refresh.addEventListener('click', function () {
        postAction({ type: 'refresh-calls' });
      });
      header.appendChild(refresh);
    }
    section.appendChild(header);
    if (result.kind !== 'ready') {
      section.appendChild(el('p', 'panel-callers-status',
        result.kind === 'loading' ? (canRefresh ? '正在查找使用这段代码的位置…' : '正在查询它用到的函数…')
          : result.message || '调用关系暂不可用，可稍后刷新重试。'));
      return;
    }
    if (result.explanationStatus === 'loading') {
      var progress = el('p', 'panel-callers-status panel-usage-progress', '正在解释这些调用的用途…');
      progress.setAttribute('role', 'status');
      section.appendChild(progress);
    } else if (result.explanationStatus === 'failed') {
      var failure = el('p', 'panel-callers-status panel-usage-failed',
        result.explanationMessage || '调用用途说明暂不可用，可先查看源码并跳转。');
      failure.setAttribute('role', 'status');
      section.appendChild(failure);
    }
    if (!result.groups.length) {
      section.appendChild(el('p', 'panel-callers-status', canRefresh
        ? '未找到当前项目中的相关用法。' : '未找到它用到的函数。'));
      return;
    }
    var groups = el('ul', 'panel-callers-groups');
    for (var group of result.groups) {
      var entry = el('li', 'panel-caller');
      var callerHeading = el('div', 'panel-caller-heading');
      callerHeading.appendChild(el('div', 'panel-caller-name', group.name));
      if (group.definitionId) {
        var definition = button('跳到定义', 'panel-call-site panel-definition-link');
        definition.setAttribute('aria-label', '跳到 ' + group.name + ' 的定义');
        definition.addEventListener('click', jumpToCallSite(group.definitionId));
        callerHeading.appendChild(definition);
      }
      entry.appendChild(callerHeading);
      var sites = el('ul', 'panel-caller-sites');
      for (var site of group.sites) {
        var row = el('li', 'panel-call-site-item');
        var link = button(site.label + ':' + site.column, 'panel-call-site');
        link.title = '跳到实际调用点';
        link.addEventListener('click', jumpToCallSite(site.id));
        row.appendChild(link);
        if (typeof site.preview === 'string' && site.preview.trim() !== '') {
          var preview = el('pre', 'panel-call-preview');
          preview.appendChild(el('code', '', site.preview));
          row.appendChild(preview);
        }
        if (typeof site.explanation === 'string' && site.explanation.trim() !== '') {
          row.appendChild(el('p', 'panel-call-explanation', site.explanation));
        }
        sites.appendChild(row);
      }
      if (!group.sites.length) {
        sites.appendChild(el('li', 'panel-callers-status', '该函数的具体调用位置暂不可用。'));
      }
      entry.appendChild(sites);
      groups.appendChild(entry);
    }
    section.appendChild(groups);
  }

  function jumpToCallSite(id) {
    return function () {
      postAction({ type: 'jump-to-call', id: id });
    };
  }

  /**
   * 小图渲染（`core/project/graph.ts` 的 `ReadingGraph`）。
   *
   * 不画 SVG：窄到 320px 的侧栏里坐标布局只剩几像素的呼吸空间，而「谁调用谁」本来
   * 就是有方向的几层列表——用缩进 + 箭头字符表达方向，比在 canvas 里算布局更稳，
   * 也没有 `createElementNS` 的兼容问题（测试用的 mini-dom 就没有）。
   *
   * 结构：
   * - 上游（调用者）一层，每条边一行「调用者 ——调用→ 当前符号」，行首按钮跳调用点；
   * - 当前符号一行，加粗；
   * - 下游（被调用者）一层，每条边一行「当前符号 ——调用→ 被调用者」。
   *
   * 证据等级不是 `static` 时在标题旁写一句，避免读者把推断的边当成 clangd 的事实。
   */
  function renderCallGraph(graph) {
    if (!dom || !dom.graph) return;
    var section = dom.graph;
    section.textContent = '';
    section.hidden = !graph || graph.kind !== 'ready';
    if (section.hidden) return;
    var data = graph.graph;
    if (!data || !Array.isArray(data.edges) || data.edges.length === 0) {
      section.hidden = true;
      return;
    }

    var header = el('div', 'panel-callers-head');
    header.appendChild(el('h2', 'panel-section-title', '调用关系图'));
    if (data.evidence !== 'static') {
      header.appendChild(el('span', 'panel-graph-badge',
        data.evidence === 'partial' ? '部分边为推断' : '关系为推断'));
    }
    section.appendChild(header);

    var byId = {};
    for (var node of data.nodes || []) byId[node.id] = node;

    var upstream = el('ul', 'panel-graph-list');
    var downstream = el('ul', 'panel-graph-list');
    for (var edge of data.edges) {
      if (edge.to === data.root) upstream.appendChild(graphEdgeRow(edge, byId, true));
      else if (edge.from === data.root) downstream.appendChild(graphEdgeRow(edge, byId, false));
    }

    var root = byId[data.root];
    if (upstream.childNodes.length > 0) {
      section.appendChild(el('div', 'panel-graph-label', '调用者'));
      section.appendChild(upstream);
    }
    if (root) {
      var rootRow = el('div', 'panel-graph-root');
      rootRow.appendChild(el('span', 'panel-graph-name', root.name));
      section.appendChild(rootRow);
    }
    if (downstream.childNodes.length > 0) {
      section.appendChild(el('div', 'panel-graph-label', '被调用'));
      section.appendChild(downstream);
    }
  }

  /** 一行边：端点名字 + 方向 + 证据位置按钮（没有证据就只写推断）。 */
  function graphEdgeRow(edge, byId, incoming) {
    var row = el('li', 'panel-graph-edge');
    var other = byId[incoming ? edge.from : edge.to];
    var targetName = other ? other.name : (incoming ? edge.from : edge.to);
    var isDefinition = !incoming && (!edge.evidence || edge.navigationId !== edge.evidence.id);
    var name = edge.navigationId
      ? button(targetName, 'panel-call-site panel-graph-name')
      : el('span', 'panel-graph-name', targetName);
    name.title = (isDefinition ? '跳到定义' : '跳到调用点') + (other ? ' · ' + other.path + ':' + other.line : '');
    if (edge.navigationId) name.addEventListener('click', jumpToCallSite(edge.navigationId));
    row.appendChild(name);
    row.appendChild(el('span', 'panel-graph-verb', edge.label || '调用'));
    if (edge.evidence && edge.evidence.id) {
      var link = button(edge.evidence.path + ':' + edge.evidence.line, 'panel-call-site panel-graph-evidence');
      link.title = '跳到支撑这条关系的代码';
      link.addEventListener('click', jumpToCallSite(edge.evidence.id));
      row.appendChild(link);
    }
    return row;
  }

  /**
   * 编辑器面板顶部的分级条（详细解释 / 深入解释 / 相关调用）。侧栏模式
   * （`next.mode !== 'editor'`）一直 hidden，
   * 侧栏 DOM 与引入分级条之前逐字相同。
   *
   * 只做两件事：把当前级别标成 `aria-current`（给样式与读屏器），以及点击时发
   * `{type:'set-level', level}`。**不在本地改状态**：状态归扩展侧，点击后等 `state`
   * 推送回来再重画（与其它按钮同一口径，避免本地状态与扩展侧状态分叉）。
   *
   * 选区/历史讲解（`codeAnalysis`）没有分层概念，分级条在这时也隐藏。
   */
  function renderLevels(next, analyzing) {
    var editor = next.mode === 'editor';
    dom.levels.textContent = '';
    dom.levels.hidden = !editor || analyzing;
    if (dom.levels.hidden) return;
    var active = next.activeLevel || 'L1';
    for (var i = 0; i < LEVEL_ORDER.length; i++) {
      (function (level) {
        var b = button(LEVEL_LABELS[level], 'panel-button panel-level');
        b.setAttribute('data-level', level);
        if (level === active) {
          b.className += ' is-active';
          b.setAttribute('aria-current', 'true');
        } else {
          b.setAttribute('aria-current', 'false');
        }
        b.addEventListener('click', function () {
          if (level === active) return;
          // 只发消息，不预请求：扩展侧只请求被点的那一层，已有内容则复用。
          vscode.postMessage({ type: 'set-level', level: level });
        });
        dom.levels.appendChild(b);
      })(LEVEL_ORDER[i]);
    }
  }

  function renderHeader(next) {
    var symbol = next.symbol;
    dom.header.className = next.codeAnalysis || !symbol ? 'panel-header panel-reading-header' : 'panel-header';
    if (next.codeAnalysis) {
      var review = next.codeAnalysis;
      dom.title.textContent = review.kind === 'history' ? '提交改动讲解' : (review.reading?.title || '选区讲解');
      dom.subtitle.textContent = review.sourceLine ? '' : review.subtitle;
      if (review.sourceLine) dom.subtitle.appendChild(selectionLineButton(review.subtitle, review.sourceLine));
      var commit = review.kind === 'history' ? review.commits?.[0] : undefined;
      if (commit) {
        var reference = el('code', 'panel-history-reference', commit.hash.slice(0, 8));
        reference.title = commit.hash;
        dom.subtitle.appendChild(reference);
      }
      dom.tools.textContent = '';
      var close = button('×', 'panel-button panel-reading-dismiss');
      close.setAttribute('aria-label', '关闭选区讲解');
      close.addEventListener('click', function () {
        postAction({ type: 'close-code-analysis' });
      });
      dom.tools.appendChild(close);
      var pin = button('📌', 'panel-button panel-pin' + (next.pinned ? ' is-active' : ''));
      pin.title = next.pinned ? '取消固定，恢复跟随选区' : '固定当前讲解，选择其他代码时保持内容';
      pin.setAttribute('aria-label', next.pinned ? '取消固定当前讲解' : '固定当前讲解');
      pin.setAttribute('aria-pressed', next.pinned ? 'true' : 'false');
      pin.addEventListener('click', function () { postAction({ type: 'toggle-pin' }); });
      dom.tools.appendChild(pin);
      appendConnectionButton();
      if (next.codeAnalysis.status === 'loading') {
        var stop = button('停止');
        stop.addEventListener('click', function () {
          postAction({ type: 'stop' });
        });
        dom.tools.appendChild(stop);
      }
      return;
    }
    dom.title.textContent = symbol ? symbol.name : '解释选中代码';
    dom.subtitle.textContent = symbol ? symbol.subtitle : '';

    dom.tools.textContent = '';
    if (!symbol) {
      appendConnectionButton();
      return;
    }
    for (var i = 0; i < TOOLS.length; i++) {
      (function (tool) {
        var b = button(tool.label, 'panel-button panel-tool');
        b.setAttribute('data-tool', tool.id);
        b.addEventListener('click', function () {
          vscode.postMessage({ type: tool.id });
        });
        dom.tools.appendChild(b);
      })(TOOLS[i]);
    }
  }

  function appendConnectionButton() {
    var configure = button('⚙', 'panel-button panel-connection');
    configure.title = '配置 AI 连接';
    configure.setAttribute('aria-label', '配置 AI 连接');
    configure.addEventListener('click', function () { postAction({ type: 'configure-connection' }); });
    dom.tools.appendChild(configure);
  }

  function selectionLineButton(label, line) {
    var link = button(label, 'panel-reading-line');
    link.title = '跳到源码第 ' + line + ' 行';
    link.addEventListener('click', function () { postAction({ type: 'jump-to-selection-line', line: line }); });
    return link;
  }

  /** 相关跳转紧接讲解正文，按内容高度常驻显示。 */
  function renderNavigation(next) {
    var review = next.codeAnalysis;
    dom.relatedActions.textContent = '';
    if (review?.sourceLine) {
      dom.relatedActions.appendChild(selectionLineButton('回到这段代码', review.sourceLine));
    } else if (!review && next.symbol && !next.needsRefresh) {
      var locate = button('回到这段代码');
      locate.addEventListener('click', function () { postAction({ type: 'locate' }); });
      dom.relatedActions.appendChild(locate);
    }
    var canShowCalls = review ? review.canShowCalls : Boolean(next.symbol && !next.needsRefresh);
    if (canShowCalls && !next.incomingCalls) {
      var calls = button('查看调用关系');
      calls.addEventListener('click', function () { postAction({ type: 'refresh-calls' }); });
      dom.relatedActions.appendChild(calls);
    }
    if (review || next.notes || next.symbol) {
      var definition = button('跳到相关定义…');
      definition.addEventListener('click', function () { postAction({ type: 'find-related-definition' }); });
      dom.relatedActions.appendChild(definition);
      if (!review || review.kind !== 'history') {
        var rankDefinitions = button('AI 推荐相关定义…');
        rankDefinitions.addEventListener('click', function () { postAction({ type: 'rank-related-definition' }); });
        dom.relatedActions.appendChild(rankDefinitions);
      }
    }
    if ([next.incomingCalls, next.outgoingCalls].some(function (section) {
      return section && section.kind === 'ready' && section.groups.some(function (group) { return group.definitionId || group.sites.length; });
    })) {
      var ranked = next.relatedRanking;
      if (!ranked || ranked.status === 'fallback') {
        var rankCalls = button('AI 筛选相关跳转');
        rankCalls.addEventListener('click', function () { postAction({ type: 'filter-related' }); });
        dom.relatedActions.appendChild(rankCalls);
      } else {
        var restore = button('恢复本地相关跳转');
        restore.addEventListener('click', function () { postAction({ type: 'restore-related' }); });
        dom.relatedActions.appendChild(restore);
      }
      if (ranked && ranked.status === 'running') dom.relatedActions.appendChild(el('span', '', 'AI 正在排序…'));
      if (ranked && ranked.note) dom.relatedActions.appendChild(el('span', '', ranked.note));
      if (ranked && ranked.links) {
        var list = el('ol', 'panel-related-recommendations');
        ranked.links.forEach(function (item) {
          var row = el('li', 'panel-call-site-item');
          var link = button(item.label, 'panel-call-site');
          link.addEventListener('click', jumpToCallSite(item.id));
          row.appendChild(link);
          row.appendChild(el('span', 'panel-call-explanation', item.reason));
          list.appendChild(row);
        });
        dom.relatedActions.appendChild(list);
      }
    }
    // 显隐统一由 render() 裁决：空面板整块藏起来（顶部已有「按名字找定义」），
    // 有内容时按高度常驻。这里只负责填按钮，不碰 hidden。
  }

  function notesAnchorKey(anchor) {
    return JSON.stringify([anchor.uri, anchor.startLine, anchor.endLine, anchor.code]);
  }

  function noteDrafts(key) {
    if (!noteDraftsByAnchor[key]) noteDraftsByAnchor[key] = { active: null, entries: Object.create(null) };
    return noteDraftsByAnchor[key];
  }

  function noteLineLabel(anchor) {
    return anchor.startLine === anchor.endLine ? '第 ' + anchor.startLine + ' 行'
      : '第 ' + anchor.startLine + '–' + anchor.endLine + ' 行';
  }

  function openNoteEditor(key, note) {
    var drafts = noteDrafts(key);
    var id = note ? note.id : 'new';
    drafts.active = id;
    if (!drafts.entries[id]) drafts.entries[id] = {
      text: note ? note.text : '', baseline: note ? note.text : '', submitted: null,
    };
    syncNoteEditor(key, state.notes);
    noteEditor.input.focus();
  }

  /** 笔记编辑器不参与整页清空；调用关系/追问/保存状态更新都保留输入和光标。 */
  function syncNoteEditor(key, notes) {
    var drafts = noteDrafts(key);
    var active = drafts.active;
    if (active === null) {
      notesView.editor.hidden = true;
      noteEditor = null;
      return;
    }
    var draft = drafts.entries[active];
    if (!noteEditor || noteEditor.key !== key || noteEditor.id !== active) {
      notesView.editor.textContent = '';
      var label = el('label', 'panel-note-editor-label', active === 'new' ? '记下对这段代码的理解' : '编辑笔记');
      var input = el('textarea', 'panel-note-input');
      input.id = 'note-input';
      input.rows = 5;
      input.setAttribute('maxlength', String(NOTE_MAX_CHARS));
      input.value = draft.text;
      input.placeholder = '例如：这里为什么先改变状态，再请求刷新…';
      input.setAttribute('aria-label', '代码笔记');
      label.setAttribute('for', input.id);
      var actions = el('div', 'panel-note-editor-actions');
      var save = button('保存笔记', 'panel-button panel-note-save');
      var cancel = button('收起');
      var status = el('span', 'panel-note-draft-status');
      status.setAttribute('role', 'status');
      notesView.editor.appendChild(label);
      notesView.editor.appendChild(input);
      actions.appendChild(save);
      actions.appendChild(cancel);
      actions.appendChild(status);
      notesView.editor.appendChild(actions);
      noteEditor = { key: key, id: active, draft: draft, input: input, save: save, status: status };
      input.addEventListener('input', function () {
        draft.text = input.value;
        draft.saved = false;
        syncNoteEditor(key, state.notes);
      });
      save.addEventListener('click', function () {
        if (!state.notes || notesAnchorKey(state.notes.anchor) !== key || state.notes.status === 'saving') return;
        var current = noteDrafts(key).active;
        if (!draft.text.trim() || draft.text === draft.baseline) return;
        if (draft.text.length > NOTE_MAX_CHARS) {
          status.textContent = '笔记超过 ' + NOTE_MAX_CHARS + ' 字，请缩短后再保存；草稿已保留。';
          return;
        }
        draft.submitted = draft.text;
        draft.existingIds = (state.notes.items || []).map(function (item) { return item.id; });
        var message = { type: 'save-note', anchorKey: key, text: draft.text };
        if (current !== 'new') message.id = current;
        postAction(message);
      });
      cancel.addEventListener('click', function () {
        drafts.active = null;
        syncNoteEditor(key, state.notes);
      });
    }
    notesView.editor.hidden = false;
    var saving = notes.status === 'saving';
    var tooLong = draft.text.length > NOTE_MAX_CHARS;
    noteEditor.save.disabled = saving || tooLong || !draft.text.trim() || draft.text === draft.baseline;
    noteEditor.save.textContent = saving ? '保存中…' : '保存笔记';
    noteEditor.status.textContent = (tooLong ? '超过字数上限，请缩短后保存' : draft.text !== draft.baseline ? '未保存' : draft.saved ? '已保存' : '')
      + ' · ' + draft.text.length + '/' + NOTE_MAX_CHARS;
  }

  function renderNotes(notes) {
    dom.notes.hidden = !notes;
    if (!notes) return;
    var key = notesAnchorKey(notes.anchor);
    var drafts = noteDrafts(key);
    if (notesViewKey !== key) {
      notesViewKey = key;
      notesListSignature = null;
      noteEditor = null;
      dom.notes.textContent = '';
      var head = el('div', 'panel-notes-head');
      var title = el('h2', 'panel-section-title', '相关笔记');
      var add = button('添加笔记');
      add.addEventListener('click', function () { openNoteEditor(key, null); });
      head.appendChild(title);
      head.appendChild(add);
      var status = el('p', 'panel-note-status');
      status.setAttribute('role', 'status');
      var list = el('div', 'panel-note-list');
      var editor = el('div', 'panel-note-editor');
      dom.notes.appendChild(head);
      dom.notes.appendChild(status);
      dom.notes.appendChild(list);
      dom.notes.appendChild(editor);
      notesView = { title: title, status: status, list: list, editor: editor, add: add };
    }
    var items = Array.isArray(notes.items) ? notes.items : [];
    // 成功回读之后才确认保存；若用户在请求期间继续打字，只更新保存基线。
    if (notes.status === 'ready') Object.keys(drafts.entries).forEach(function (id) {
      var draft = drafts.entries[id];
      if (draft.submitted === null) return;
      var saved = items.find(function (item) {
        return item.text === draft.submitted && (id === 'new'
          ? !(draft.existingIds || []).includes(item.id) : item.id === id);
      });
      if (!saved) return;
      draft.baseline = draft.submitted;
      draft.submitted = null;
      draft.saved = true;
      if (id === 'new') {
        delete drafts.entries.new;
        drafts.entries[saved.id] = draft;
        if (drafts.active === 'new') drafts.active = saved.id;
        // 复用同一个 textarea，避免保存确认把光标跳到编辑器末尾。
        if (noteEditor?.key === key && noteEditor.id === 'new') noteEditor.id = saved.id;
      }
    });
    if (notes.status === 'ready' && drafts.pendingDelete
      && !items.some(function (item) { return item.id === drafts.pendingDelete; })) {
      delete drafts.entries[drafts.pendingDelete];
      if (drafts.active === drafts.pendingDelete) drafts.active = null;
      drafts.pendingDelete = null;
    }
    notesView.title.textContent = '相关笔记' + (items.length ? ' · ' + items.length : '');
    notesView.add.disabled = notes.status === 'saving';
    notesView.status.hidden = notes.status !== 'loading' && notes.status !== 'error';
    notesView.status.className = notes.status === 'error' ? 'panel-note-status panel-failed-text' : 'panel-note-status';
    notesView.status.textContent = notes.status === 'loading' ? '正在读取相关笔记…' : notes.error || '笔记保存失败，请重试。';
    var signature = JSON.stringify([items, notes.status === 'saving']);
    if (signature !== notesListSignature) {
      notesView.list.textContent = '';
      if (!items.length && notes.status !== 'loading') {
        notesView.list.appendChild(el('p', 'panel-note-empty', '这段代码还没有笔记。保存后，再选择相关代码即可看到。'));
      }
      items.forEach(function (note) {
        var entry = el('article', 'panel-note');
        if (note.locationStatus === 'detached') {
          entry.appendChild(el('p', 'panel-failed-text', note.locationMessage || '原代码位置无法确认，笔记已保留。'));
        }
        entry.appendChild(el('p', 'panel-note-text', note.text));
        var meta = el('div', 'panel-note-meta');
        if (note.anchor) meta.appendChild(el('span', '', (note.locationStatus === 'detached' ? '原位置 · ' : '') + noteLineLabel(note.anchor)));
        var edit = button('编辑', 'panel-button panel-note-action');
        edit.addEventListener('click', function () { openNoteEditor(key, note); });
        var remove = button('删除', 'panel-button panel-note-action');
        remove.disabled = notes.status === 'saving';
        remove.addEventListener('click', function () {
          drafts.pendingDelete = note.id;
          postAction({ type: 'delete-note', anchorKey: key, id: note.id });
        });
        meta.appendChild(edit);
        meta.appendChild(remove);
        entry.appendChild(meta);
        notesView.list.appendChild(entry);
      });
      notesListSignature = signature;
    }
    syncNoteEditor(key, notes);
  }

  function renderCodeAnalysis(review) {
    dom.codeAnalysis.hidden = !review;
    dom.codeAnalysis.textContent = '';
    if (!review) return;
    if (review.status === 'loading') {
      dom.codeAnalysis.appendChild(el('p', 'panel-callers-status', '正在解释…'));
      return;
    }
    if (review.status === 'failed') {
      dom.codeAnalysis.appendChild(el('p', 'panel-failed-text', review.message));
      if (review.canRetry) {
        var retry = button('重试');
        retry.addEventListener('click', function () { postAction({ type: 'retry-code-analysis' }); });
        dom.codeAnalysis.appendChild(retry);
      }
      return;
    }
    if (review.reading) {
      renderSelectionReading(review);
      return;
    }
    if (review.kind === 'history') renderHistoryReading(review);
  }

  function historyText(tag, className, text) {
    var parts = text.split(/`([^`\n]+)`/);
    if (parts.length === 1) return el(tag, className, text);
    var node = el(tag, className);
    parts.forEach(function (part, index) {
      if (part) node.appendChild(index % 2 ? el('code', 'panel-history-code', part) : el('span', '', part));
    });
    return node;
  }

  function renderHistoryReading(review) {
    var content = el('div', 'panel-history-reading');
    if (review.notice) content.appendChild(el('p', 'panel-callers-status', review.notice));
    var sections = review.sections;
    if (sections) {
      content.appendChild(historyText('p', 'panel-reading-summary panel-history-summary', sections.what));
      if (sections.before || sections.after) {
        var compare = el('dl', 'panel-history-compare');
        [['改动前', sections.before], ['改动后', sections.after]].forEach(function (entry) {
          if (!entry[1]) return;
          var row = el('div', 'panel-history-compare-row');
          row.appendChild(el('dt', '', entry[0]));
          row.appendChild(historyText('dd', '', entry[1]));
          compare.appendChild(row);
        });
        content.appendChild(compare);
      }
      [['为什么改', sections.behavior], ['行为与影响', sections.impact]].forEach(function (entry) {
        var group = el('section', 'panel-history-detail');
        group.appendChild(el('h2', 'panel-section-title', entry[0]));
        group.appendChild(historyText('p', '', entry[1]));
        content.appendChild(group);
      });
    }
    if (review.commits?.length) {
      var evidence = el('details', 'panel-history-evidence');
      evidence.appendChild(el('summary', '', '原始提交说明'));
      for (var commit of review.commits) {
        evidence.appendChild(el('code', 'panel-history-full-hash', commit.hash));
        evidence.appendChild(el('div', 'panel-content', commit.message || '无提交说明'));
      }
      content.appendChild(evidence);
    }
    dom.codeAnalysis.appendChild(content);
  }

  function renderSelectionReading(review) {
    var reading = review.reading;
    dom.codeAnalysis.appendChild(el('p', 'panel-reading-summary', reading.summary));
    if (reading.steps.length) {
      var steps = el('section', 'panel-reading-section');
      steps.appendChild(el('h2', 'panel-section-title', '关键代码'));
      for (var step of reading.steps) {
        var row = el('div', 'panel-reading-step');
        var label = step.start === step.end ? String(step.start) : step.start + '–' + step.end;
        row.appendChild(selectionLineButton(label, step.start));
        row.appendChild(el('p', 'panel-reading-explanation', step.explanation));
        steps.appendChild(row);
      }
      dom.codeAnalysis.appendChild(steps);
    }
    if (reading.variables.length) {
      var variables = el('details', 'panel-reading-section panel-reading-variables');
      variables.appendChild(el('summary', 'panel-section-title', '变量速查（' + reading.variables.length + '）'));
      var list = el('dl', 'panel-reading-variable-list');
      for (var variable of reading.variables) {
        var term = el('dt');
        term.appendChild(el('code', 'panel-reading-name', variable.name));
        list.appendChild(term);
        list.appendChild(el('dd', '', variable.purpose));
      }
      variables.appendChild(list);
      dom.codeAnalysis.appendChild(variables);
    }
  }

  /**
   * 把当前 DOM 里的展开态存进模块级表（重画前调用）。
   *
   * 窄视图的分区是 `<details>`，展开态在 `node.open`；宽视图是 `<section>`，
   * 折叠态是 `is-collapsed` 类。两种都要读——这是旧实现 `collectOpenKeys()`
   * 只认 `DETAILS` 的那处缺陷的修法本身，不只是补一个分支。
   */
  function rememberSectionsFromDom(next) {
    var nodes = dom.sections.children;
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var layer = node.getAttribute('data-layer');
      if (!layer) continue;
      if (node.tagName === 'DETAILS') {
        rememberSectionOpen(next, layer, node.open === true);
      } else {
        rememberSectionOpen(next, layer, !node.classList.contains('is-collapsed'));
      }
    }
  }

  /**
   * 渲染 L0–L3。窄面板（<320px）时每段是 `<details>`（03 §4.3 要点 5）；
   * 宽视图里按设计只有 L3 需要折叠开关（判定见下方的 `DEFAULT_COLLAPSED[layer]`）。
   *
   * 展开/折叠一律先在 {@link isSectionOpen} 里取值（模块级表优先、默认值兜底），
   * 用户切换后立刻写回 {@link rememberSectionOpen}，于是 `state` 推送与视图切换
   * 都不会把用户的展开重置掉。
   *
   * 折叠的作用对象是包裹整层内容的 `.panel-layer-body`（见 {@link renderLayerState}
   * 的调用点），不是某个具体状态的根元素：骨架 / 失败 / 不支持都不是 `.panel-content`，
   * 只藏 `.panel-content` 时点折叠只有按钮文字在变、内容纹丝不动。
   */
  function renderSections(next) {
    dom.sections.textContent = '';
    if (next.needsRefresh) {
      dom.sections.appendChild(el('p', 'panel-stale', '代码或讲解配置已变更。请重新悬停并打开讲解。'));
      return;
    }
    var narrow = window.matchMedia('(max-width: ' + (narrowPx - 1) + 'px)').matches;
    // 编辑器面板：只画顶部选中的那一级，外加公共的 L0（一句话概括是讲解的入口，任何
    // 分级下都显示）。侧栏（`mode !== 'editor'`）仍画全部四层——侧栏没有分级条，
    // 藏掉任何一层都会让内容凭空消失。没有这一条时，编辑器面板点 L2 只是把顶部
    // 按钮换了个高亮，正文四层照旧全铺，与「点哪个看哪个」的交互承诺不符。
    var editor = next.mode === 'editor';
    var activeLevel = next.activeLevel || 'L1';

    for (var i = 0; i < LAYER_ORDER.length; i++) {
      (function (layer) {
        if (editor && layer !== 'L0' && layer !== activeLevel) return;
        // 编辑器面板里这两层必须展开：L3 的默认折叠（`DEFAULT_COLLAPSED`）是为侧栏
        // 四层并排设计的，搬到「只画一级」的编辑器面板上会让用户点完 L3 只看到一行
        // 折叠标题，还要再点一次才见内容。侧栏保持原有展开态语义。
        var open = editor ? true : isSectionOpen(next, layer);
        var host = narrow ? document.createElement('details') : el('section', 'panel-section');
        host.className = 'panel-section';
        host.setAttribute('data-layer', layer);

        if (narrow) {
          host.open = open;
          // 用户点 `<summary>` 折叠/展开时同步记录（`toggle` 事件不冒泡到别处，
          // 直接绑在 `<details>` 上）。
          host.addEventListener('toggle', function () {
            rememberSectionOpen(next, layer, host.open === true);
          });
        } else if (!open) {
          host.className += ' is-collapsed';
        }

        var title = el(narrow ? 'summary' : 'h2', 'panel-section-title', SECTION_TITLE[layer]);
        host.appendChild(title);

        // 折叠开关只给默认折叠的层（即 L3 相关调用）：03 §4.3 的示意图里
        // `[调用关系]` 只属于「相关调用」一行，L0/L1 本来就在首屏、给它挂个按钮只会
        // 挤占一行且文案无话可说（「相关调用」铺在「一句话概括」上就是文不对题）。
        // 用户手动折叠过的层也保留开关，否则折起来就再也打不开了。
        if (!narrow && (DEFAULT_COLLAPSED[layer] === true || !open)) {
          // 按钮文案统一「展开」/「收起」。曾经 L3 单独写「调用关系」，标题改成
          // 「相关调用」后两者撞词，于是统一回「展开」（见 `toggleLabelOf`）。
          var toggle = button(open ? '收起' : toggleLabelOf(layer), 'panel-button panel-toggle');
          // 无障碍：按钮名「收起」单看不知道收的是哪一层。
          var toggleLabel = function (isOpen) {
            return (isOpen ? '收起' : toggleLabelOf(layer)) + '「' + SECTION_TITLE[layer] + '」';
          };
          toggle.setAttribute('aria-label', toggleLabel(open));
          toggle.addEventListener('click', function () {
            var nextOpen = host.classList.contains('is-collapsed');
            if (nextOpen) host.classList.remove('is-collapsed');
            else host.classList.add('is-collapsed');
            toggle.textContent = nextOpen ? '收起' : toggleLabelOf(layer);
            toggle.setAttribute('aria-label', toggleLabel(nextOpen));
            rememberSectionOpen(next, layer, nextOpen);
          });
          host.appendChild(toggle);
        }

        // 所有状态都包一层 `.panel-layer-body`：折叠直接作用在它身上，于是骨架 /
        // 失败 / 不支持 / 正文四种状态都能被折叠（旧实现只藏 `.panel-content`，
        // 其它三种状态对折叠完全无反应）。标题与开关留在外层，折叠时始终可见。
        var layerBody = el('div', 'panel-layer-body');
        layerBody.appendChild(renderLayerState(layer, next.layers[layer]));
        host.appendChild(layerBody);
        dom.sections.appendChild(host);
      })(LAYER_ORDER[i]);
    }
  }

  /** 清掉底部错误条（`render()` 每次整页重画后调用）。 */
  function clearFooterError() {
    dom.footer.textContent = '';
    dom.footer.hidden = true;
  }

  /** 按层状态出内容：骨架 / 正文 / 失败（带重试）/ 不支持（置灰）。 */
  function renderLayerState(layer, layerState) {
    if (layerState.kind === 'skeleton') {
      // 03 §4.3 要点 3：骨架用 CSS 动画（呼吸灰条），**不用「加载中」文字**。
      var skeleton = el('div', 'panel-skeleton');
      // `aria-busy` 只挂在灰条组上，不挂到外层的重试按钮：把可操作控件包进
      // busy 区域会让读屏器一直播报「忙碌」，反而遮住入口。
      var lines = el('div', 'panel-skeleton-lines');
      lines.setAttribute('aria-busy', 'true');
      for (var i = 0; i < 3; i++) lines.appendChild(el('div', 'panel-skeleton-line'));
      skeleton.appendChild(lines);
      // 兜底自救：灰条本身没有任何点击入口，一旦扩展侧哪条路径漏掉某层请求，
      // 用户就会被永久困在灰条里（`setLayer` 对 skeleton→skeleton 是空操作，
      // 灰条不会自己结束）。给一个和「失败」态同款的重试按钮，用户点一下就能
      // 主动发出该层的请求；扩展侧没有 promise 也没关系，`:retry` 是幂等重发。
      // 按钮文本用「重试」而不是「加载中」：后者仍然是在暗示请求已在进行。
      var actions = el('div', 'panel-skeleton-actions');
      var retry = button('重试', 'panel-button panel-retry');
      retry.setAttribute('aria-label', '重新请求' + SECTION_TITLE[layer]);
      retry.addEventListener('click', function () {
        vscode.postMessage({ type: 'retry', layer: layer });
      });
      actions.appendChild(retry);
      skeleton.appendChild(actions);
      return skeleton;
    }

    if (layerState.kind === 'content') {
      var body = el('div', 'panel-content');
      body.textContent = layerState.text;
      if (layerState.truncated) body.appendChild(el('div', 'panel-truncated', '（内容过长，已截断）'));
      return body;
    }

    if (layerState.kind === 'failed') {
      var failed = el('div', 'panel-failed');
      failed.appendChild(el('div', 'panel-failed-text', layerState.message));
      var retry = button('重试', 'panel-button panel-retry');
      retry.addEventListener('click', function () {
        vscode.postMessage({ type: 'retry', layer: layer });
      });
      failed.appendChild(retry);
      return failed;
    }

    // unsupported：ArkTS 的 L3 置灰（01 §6.5 第 3 条）。
    return el('div', 'panel-unsupported', layerState.message);
  }

  /** 渲染追问区：忙闲、历史、预置问题。 */
  function renderChat(next) {
    var chat = next.codeAnalysis?.chat;
    var busy = chatBusy(next);
    dom.input.disabled = chat ? false : !next.symbol || next.needsRefresh === true;
    dom.input.placeholder = chat ? (next.codeAnalysis.kind === 'history' ? '问这次提交的改动…' : '问这段代码…')
      : dom.input.disabled ? '先选择一个代码符号' : '问这个符号…';
    dom.send.hidden = busy;
    renderComposerContext(next);
    updateSendButton();
    updateElapsed(chat ? 0 : next.busyElapsedMs, busy);

    var currentBodyHash = next.symbol ? next.symbol.bodyHash : null;

    dom.presets.textContent = '';
    if (!chat && next.presets.length > 0 && !busy && !next.needsRefresh) {
      dom.presets.appendChild(el('span', 'panel-presets-label', '推荐：'));
      for (var i = 0; i < next.presets.length; i++) {
        (function (question) {
          var chip = button(question, 'panel-button panel-preset');
          chip.addEventListener('click', function () {
            // 点预置问题**等同于直接发问**，而不是只把文字填进输入框：
            // 设计里这一行是「追问」的快捷入口，只填不发用户还得再按一次回车，
            // 面板又不会提示「已填入」，看起来像按钮没反应。空问题与忙碌态由
            // `askQuestion` 统一挡掉（与手动输入同一条规则）。
            askQuestion(question);
          });
          dom.presets.appendChild(chip);
        })(next.presets[i]);
      }
    }

    dom.turns.textContent = '';
    var turns = chat ? chat.turns : next.turns;
    var pending = chat && chat.pendingQuestion;
    dom.chatHead.hidden = !turns.length && !pending;
    dom.chatClear.hidden = dom.chatHead.hidden || busy;
    dom.chat.className = dom.chatHead.hidden && !dom.presets.textContent && (chat || !next.archived.length)
      ? 'panel-chat panel-chat-empty' : 'panel-chat';
    for (var t = 0; t < turns.length; t++) {
      (function (turn) {
        var wrap = chatTurn(turn.question);
        var response = chatResponse();
        response.appendChild(renderAnswerText(turn.answer));
        wrap.appendChild(response);
        if (!chat && isStale(turn, currentBodyHash)) {
          // 03 §4.4：bodyHash 变更只做标注，历史不删。
          wrap.appendChild(el('div', 'panel-stale', '代码已变更'));
        }
        dom.turns.appendChild(wrap);
      })(turns[t]);
    }
    if (pending) {
      var current = chatTurn(pending);
      var response = chatResponse();
      if (busy) {
        var status = el('p', 'panel-answer-status', '正在回答…');
        status.setAttribute('role', 'status');
        response.appendChild(status);
      } else if (chat.error) {
        response.appendChild(el('p', 'panel-failed-text panel-answer-status', chat.error));
        var retry = button('重试');
        retry.addEventListener('click', function () { postAction({ type: 'ask', question: pending }); });
        response.appendChild(retry);
      }
      current.appendChild(response);
      dom.turns.appendChild(current);
    }
    // 归档区是侧栏专属：编辑器面板在侧栏里本来也看不到它，显示只会让人以为
    // 「这个 panel 也能切到别的符号的会话」。`renderArchived` 内部同样会检查
    // `mode`，两处都挡是为了 `chat` 分支不走后者时也不会残留上一次的可见状态。
    if (chat || next.mode === 'editor') dom.archived.hidden = true;
    else renderArchived(next);
  }

  function chatTurn(question) {
    var turn = el('article', 'panel-turn');
    var bubble = el('div', 'panel-question', question);
    bubble.setAttribute('aria-label', '你的提问');
    turn.appendChild(bubble);
    return turn;
  }

  function chatResponse() {
    var response = el('div', 'panel-answer-region');
    response.appendChild(el('div', 'panel-answer-label', 'Hover AI'));
    return response;
  }

  function renderAnswerText(answer) {
    var body = el('div', 'panel-answer');
    answer.split(/```[^\n]*\n([\s\S]*?)```/).forEach(function (part, index) {
      if (!part) return;
      if (index % 2) {
        var block = el('pre', 'panel-answer-code');
        block.appendChild(el('code', '', part.trimEnd()));
        body.appendChild(block);
      } else {
        var prose = part.trim();
        if (prose) body.appendChild(historyText('div', 'panel-answer-prose', prose));
      }
    });
    return body;
  }

  function renderComposerContext(next) {
    var analysis = next.codeAnalysis;
    var full = analysis?.subtitle || next.symbol?.subtitle || next.symbol?.name;
    dom.composerContext.textContent = '';
    dom.composerContext.hidden = !full;
    if (!full) return;
    var action;
    if (analysis?.sourceLine) action = { type: 'jump-to-selection-line', line: analysis.sourceLine };
    else if (!analysis && next.symbol && !next.needsRefresh) action = { type: 'locate' };
    var chip = action ? button('', 'panel-composer-context') : el('span', 'panel-composer-context');
    chip.title = full;
    chip.appendChild(el('span', '', '上下文'));
    chip.appendChild(el('code', '', full.split(/[\\/]/).pop()));
    if (action) chip.addEventListener('click', function () { postAction(action); });
    dom.composerContext.appendChild(chip);
  }

  /**
   * 渲染归档会话列表（03 §4.4 第 1592–1593 行：「关于 XXX 的对话（N 轮）可展开」）。
   *
   * `PanelState.archived` 一直是 `{ symbol, turns }[]`，但此前 webview 从不读它，
   * 归档会话在 UI 上完全不可见。这里每一项出一个按钮：
   * - 文案 `关于 {symbol.name} 的对话（{turns.length} 轮）`；
   * - 点击发 `{type:'expand-archived', symbolId: symbol.symbolId}`
   *   （字段名是 `symbolId`，与 `panel-model.ts` 的 `parseInboundMessage` 一致）；
   * - 按钮上的 `title` 给 `symbol.subtitle`，副标题为空时不设。
   *
   * 全部文本走 `textContent`（`el()` / `button()`），不拼 HTML，也不写内联 style。
   * 空列表时整个区块 `hidden`，不占空间。
   */
  function renderArchived(next) {
    var entries = Array.isArray(next.archived) ? next.archived : [];
    dom.archived.textContent = '';
    // 编辑器面板不显示归档区（侧栏专属）。先清空再判：否则从侧栏切到编辑器模式时，
    // 上一次渲染留下的按钮会继续挂在隐藏区里，切回时可能显示过期条目。
    if (next.mode === 'editor' || entries.length === 0) {
      dom.archived.hidden = true;
      return;
    }

    dom.archived.hidden = false;
    dom.archived.appendChild(el('div', 'panel-archived-title', '其他符号的对话'));
    for (var i = 0; i < entries.length; i++) {
      (function (entry) {
        var symbol = entry && entry.symbol ? entry.symbol : null;
        var turns = entry && Array.isArray(entry.turns) ? entry.turns : [];
        if (symbol === null || typeof symbol.symbolId !== 'string') return;
        var name = typeof symbol.name === 'string' && symbol.name !== '' ? symbol.name : symbol.symbolId;
        var label = '关于 ' + name + ' 的对话（' + turns.length + ' 轮）';
        var b = button(label, 'panel-button panel-archived-item');
        if (typeof symbol.subtitle === 'string' && symbol.subtitle !== '') {
          b.title = symbol.subtitle;
        }
        b.setAttribute('data-symbol-id', symbol.symbolId);
        b.addEventListener('click', function () {
          vscode.postMessage({ type: 'expand-archived', symbolId: symbol.symbolId });
        });
        dom.archived.appendChild(b);
      })(entries[i]);
    }
  }

  /**
   * 只更新计时相关的三样东西（用于每 500ms 的忙碌计时，不整页重画）：
   * 慢速提示、最终警告、以及「停止」按钮的可见性。
   *
   * `busy` 必须一起传：`slowHintOf` 用它把「已结束但还带着旧 elapsed」的组合挡掉。
   */
  function updateElapsed(ms, busy) {
    var slow = slowHintOf(busy, ms);
    if (slow) {
      dom.slow.textContent = slow;
      dom.slow.hidden = false;
    } else {
      dom.slow.textContent = '';
      dom.slow.hidden = true;
    }

    // > 8000 的最终警告正常情况下到不了（超时会先 abort），保留是为了时序极端
    // （例如一次 tick 落在 8000 之后）时仍有文案，不会出现「什么都没说就失败」。
    var label = elapsedLabelOf(ms);
    if (label) {
      dom.elapsed.textContent = label;
      dom.elapsed.hidden = false;
    } else {
      dom.elapsed.textContent = '';
      dom.elapsed.hidden = true;
    }

    dom.stop.hidden = busy !== true;
  }

  /**
   * 发送一个问题。加载时可以先写草稿，准备好后再发送。
   *
   * 回车、发送按钮和预置问题共用相同规则。
   */
  function chatBusy(next) {
    return next.codeAnalysis ? next.codeAnalysis.chat?.busy === true : next.busy === true;
  }

  function askQuestion(question) {
    var text = typeof question === 'string' ? question.trim() : '';
    if (text === '' || !state || dom.composer.hidden || dom.input.disabled || chatBusy(state)) return;
    postAction({ type: 'ask', question: text });
    dom.input.value = '';
    updateSendButton();
    dom.input.focus();
  }

  function updateSendButton() {
    dom.send.disabled = !state || dom.input.disabled || chatBusy(state) || dom.input.value.trim() === '';
  }

  /** 发送当前输入。空内容不发。 */
  function send() {
    askQuestion(dom.input.value);
  }

  /** 「查找定义」按钮的可用态：只要求输入非空，与面板当前有没有符号无关。 */
  function updateFindButton() {
    dom.findGo.disabled = dom.findInput.value.trim() === '';
  }

  /**
   * 把常驻输入框里的查询发给扩展侧去查找定义。
   *
   * 空内容不发；也不清空输入（用户常改一个字符再查一次，清掉反而碍事）。
   * 这里**不**碰 `state`：输入框是独立入口，面板处于空态时同样可用。
   */
  function findDefinition() {
    var query = dom.findInput.value.trim();
    if (query === '') return;
    postAction({ type: 'find-definition', query: query });
  }

  /* ---------------------------------------------------------------- */
  /* 五、消息接收                                                      */
  /* ---------------------------------------------------------------- */

  window.addEventListener('message', function (event) {
    var message = event.data;
    if (!message || typeof message !== 'object') return;

    switch (message.type) {
      case 'state': {
        var next = message.payload;
        if (!next || typeof next !== 'object') return;
        // 只有忙碌时长变化的推送：不整页重画。
        if (state !== null && lastSignature !== null && signatureOf(next) === lastSignature) {
          state = next;
          updateElapsed(next.codeAnalysis ? 0 : next.busyElapsedMs, chatBusy(next));
          return;
        }
        render(next, state !== null);
        break;
      }
      case 'append': {
        // 单层更新：覆盖到当前 state 后重画（扩展侧随后也会推整份 state）。
        if (state === null) return;
        var merged = Object.assign({}, state);
        merged.layers = Object.assign({}, state.layers);
        merged.layers[message.layer] = message.payload;
        render(merged, true);
        break;
      }
      case 'focus-input':
        dom.input.focus();
        break;
      case 'find-proposals':
        // 扩展侧推回的候选：只更新候选区，不整页重画（整页重画会让输入框失焦）。
        renderProposals(message);
        break;
      case 'error':
        // 错误只显示在底部条，不弹窗、不阻塞输入。
        dom.footer.textContent = message.message;
        dom.footer.hidden = false;
        break;
      default:
        break;
    }
  });

  /* ---------------------------------------------------------------- */
  /* 六、事件绑定与启动                                                */
  /* ---------------------------------------------------------------- */

  function bindInput() {
    dom.input.addEventListener('input', updateSendButton);
    dom.send.addEventListener('click', send);
    dom.input.addEventListener('keydown', function (event) {
      // Enter 发送、Shift+Enter 换行；输入法组字中的 Enter 不发送。
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        send();
      }
    });

    // 常驻「按名字找定义」：单行输入，Enter 即查（组字中的 Enter 不查）。
    dom.findInput.addEventListener('input', updateFindButton);
    dom.findGo.addEventListener('click', findDefinition);
    dom.findInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        findDefinition();
      }
    });

    // 相关跳转输入框：输入即搜（防抖在下面 requestProposals 里），Enter 立刻搜。
    // 组字中的 Enter 不触发——输入法确认候选词不该发起搜索。
    dom.proposeInput.addEventListener('input', function (event) {
      if (!event.isComposing) requestProposals();
    });
    dom.proposeInput.addEventListener('compositionend', requestProposals);
    dom.proposeFilter.addEventListener('click', function () {
      if (proposeTimer === null && proposeQuery === currentProposalQuery())
        postAction({ type: 'filter-proposals', query: proposeQuery });
    });
    dom.proposeRestore.addEventListener('click', function () {
      if (proposeTimer === null && proposeQuery === currentProposalQuery())
        postAction({ type: 'restore-proposals', query: proposeQuery });
    });
    dom.proposeInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        requestProposalsNow();
      }
      if (event.key === 'Escape' && !event.isComposing) {
        event.preventDefault();
        dom.proposeInput.value = '';
        requestProposals();
      }
    });
    updateFindButton();
  }

  /* ---------------------------------------------------------------- */
  /* 相关跳转里的按名字搜                                              */
  /* ---------------------------------------------------------------- */

  /**
   * 防抖窗口：敲键停下来再发搜，避免每按一个字母都起一个 ripgrep 子进程。
   * 扩展侧不做防抖（它只负责取消上一次搜索），所以这个值是唯一的一处。
   */
  var PROPOSE_DEBOUNCE_MS = 200;
  /** 产生当前列表的查询：用来丢弃迟到的旧结果。 */
  var proposeQuery = '';
  var proposeTimer = null;
  var proposalClick = null;

  function currentProposalQuery() {
    // Match the host protocol; preserve a single trailing space only for a whole symbol.
    var raw = dom.proposeInput.value;
    var trimmed = raw.trim();
    var query = Array.from(trimmed).slice(0, 400).join('');
    return query === trimmed && / $/.test(raw) && isProposalName(query) ? query + ' ' : query;
  }

  function isProposalName(name) {
    return /^(?:~?[A-Za-z_]\w*)(?:(?:::|\.)~?[A-Za-z_]\w*)*$/.test(name);
  }

  function cancelProposalClick() {
    if (proposalClick !== null) clearTimeout(proposalClick.timer);
    proposalClick = null;
  }

  /** 清空候选列表与状态行。 */
  function clearProposals() {
    cancelProposalClick();
    dom.proposeFilter.hidden = true;
    dom.proposeRestore.hidden = true;
    dom.proposeList.textContent = '';
    dom.proposeList.hidden = true;
    dom.proposeStatus.textContent = '';
    dom.proposeStatus.hidden = true;
  }

  /**
   * 渲染扩展侧推回来的候选。
   *
   * 三种状态：
   * - `loading`：保留已有列表（避免相邻两次搜索之间闪空白），只改状态行；
   * - `ready`：`items` 为空时给一句「没找到」，否则按序渲染；
   * - `failed`：说明没有可用的搜索工具，**不能**说成「没找到」——那会让用户以为
   *   符号不存在。
   *
   * 迟到的旧结果直接丢弃：`query` 与当前输入不一致就 return，否则用户已经改成
   * 别的名字，列表会被上一轮的结果盖掉。
   */
  function renderProposals(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (proposeTimer !== null || payload.query !== proposeQuery || payload.query !== currentProposalQuery()) return;

    var status = payload.status;
    var items = Array.isArray(payload.items) ? payload.items : [];

    if (status === 'loading') {
      dom.proposeFilter.hidden = true;
      dom.proposeRestore.hidden = true;
      dom.proposeStatus.textContent = '搜索中…';
      dom.proposeStatus.hidden = false;
      return;
    }

    dom.proposeList.textContent = '';
    if (status === 'failed') {
      clearProposals();
      dom.proposeStatus.textContent = '没有可用的搜索工具，无法按名字搜索。';
      dom.proposeStatus.hidden = false;
      return;
    }
    if (status === 'no-scope') {
      // 与 `failed` 分开：这里是「没有可搜索的范围」，不是「工具坏了」。
      clearProposals();
      dom.proposeStatus.textContent = '先在编辑器里打开一个文件或工作区，再按名字搜索。';
      dom.proposeStatus.hidden = false;
      return;
    }
    if (!items.length) {
      clearProposals();
      dom.proposeStatus.textContent = proposeQuery === '' ? '' : (/ $/.test(proposeQuery) ? '没有完全匹配的符号；移除末尾空格可重新模糊匹配。' : '没有匹配的符号，试试缩短名称或输入首字母。');
      dom.proposeStatus.hidden = dom.proposeStatus.textContent === '';
      return;
    }

    var running = payload.filter === 'running';
    var filtered = payload.filter === 'applied';
    dom.proposeFilter.hidden = filtered;
    dom.proposeFilter.disabled = running;
    dom.proposeRestore.hidden = !filtered && !running;
    var mode = / $/.test(proposeQuery) ? '精确符号名 · ' : '';
    dom.proposeStatus.textContent = mode + (running ? 'AI 推荐中，本地结果仍可使用…'
      : (payload.filterNote || ((filtered ? 'AI 推荐 · ' : '') + items.length + ' 条结果 · 单击跳转，双击补全')));
    dom.proposeStatus.hidden = false;
    for (var i = 0; i < items.length; i++) {
      dom.proposeList.appendChild(proposalRow(items[i], payload.filterReasons && payload.filterReasons[items[i].targetId]));
    }
    dom.proposeList.hidden = false;
  }

  /**
   * 一条候选：`名字  path:line`，`usage`（调用点）用弱化样式区分。
   *
   * 路径必须显示出来——只给名字的列表在「同名定义遍布全仓」时无法判断哪条是目标，
   * 这正是用户反馈「不是目标/没有文件路径」的问题。
   */
  function proposalRow(item, reason) {
    var renderedQuery = proposeQuery;
    var row = el('li', 'panel-proposal' + (item.usage === true ? ' is-usage' : ''));
    var open = el('button', 'panel-proposal-open');
    open.type = 'button';
    open.setAttribute('aria-label', '跳到 ' + item.name + ' 的 ' + item.path + ':' + item.line);
    open.appendChild(el('span', 'panel-proposal-name', item.name));
    open.appendChild(el('span', 'panel-proposal-path', item.path + ':' + item.line));
    var role = item.kind === 'declaration' ? '声明' : item.kind === 'text' ? '文本' : item.usage === true ? '引用' : '定义';
    var label = item.kind === 'function' ? '函数' : item.kind === 'method' ? '方法' :
      item.kind === 'class' ? '类' : item.kind === 'enum' ? '枚举' : item.kind === 'macro' ? '宏' : '';
    open.appendChild(el('span', 'panel-proposal-tag', role));
    var localDescription = role === '文本' ? '源码中的文字匹配' : item.name + ' 的' + (role === '定义' ? label : '') + role + '位置';
    var description = /^AI 推荐：/.test(reason || '') ? reason : localDescription;
    open.appendChild(el('span', 'panel-proposal-desc', description));
    if (item.signature) open.appendChild(el('span', 'panel-proposal-sig', item.signature));
    open.title = '单击跳转；双击补全符号';
    function current() {
      return typeof item.targetId === 'string' && proposeTimer === null && currentProposalQuery() === renderedQuery;
    }
    function complete() {
      if (!current() || !isProposalName(item.name) || item.kind === 'text') return;
      cancelProposalClick();
      dom.proposeInput.value = item.name + ' ';
      dom.proposeInput.focus();
      requestProposalsNow();
    }
    open.addEventListener('click', function (event) {
      if (!current()) return;
      // Keyboard activation is immediate. Pair pointer clicks even if a late AI
      // annotation re-renders this row between the two clicks.
      if (!event.detail || item.kind === 'text' || !isProposalName(item.name)) {
        postAction({ type: 'open-proposal', targetId: item.targetId });
        return;
      }
      if (proposalClick !== null && proposalClick.id === item.targetId && proposalClick.query === renderedQuery) {
        complete();
        return;
      }
      cancelProposalClick();
      proposalClick = {
        id: item.targetId, query: renderedQuery,
        timer: setTimeout(function () {
          proposalClick = null;
          if (current()) postAction({ type: 'open-proposal', targetId: item.targetId });
        }, 420)
      };
    });
    open.addEventListener('dblclick', function (event) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      complete();
    });
    row.appendChild(open);
    return row;
  }

  /** 输入变化：防抖后发 `find-proposals`。空输入立刻发（把列表撤掉）。 */
  function requestProposals() {
    cancelProposalClick();
    var query = currentProposalQuery();
    proposeQuery = query;
    if (proposeTimer !== null) {
      clearTimeout(proposeTimer);
      proposeTimer = null;
    }
    if (query === '') {
      clearProposals();
      postAction({ type: 'find-proposals', query: '' });
      return;
    }
    // 先清掉旧结果：新查询的候选还没回来，继续显示上一批名字会让人点错。
    dom.proposeList.textContent = '';
    dom.proposeList.hidden = true;
    dom.proposeFilter.hidden = true;
    dom.proposeRestore.hidden = true;
    dom.proposeStatus.textContent = '搜索中…';
    dom.proposeStatus.hidden = false;
    var pending = query;
    proposeTimer = setTimeout(function () {
      proposeTimer = null;
      if (pending !== proposeQuery) return;
      postAction({ type: 'find-proposals', query: pending });
    }, PROPOSE_DEBOUNCE_MS);
  }

  /** 输入框的 Enter：立刻搜一次（跳过防抖），光标留在输入框里。 */
  function requestProposalsNow() {
    var query = currentProposalQuery();
    if (query === '') return;
    proposeQuery = query;
    if (proposeTimer !== null) {
      clearTimeout(proposeTimer);
      proposeTimer = null;
    }
    clearProposals();
    postAction({ type: 'find-proposals', query: query });
  }

  function start() {
    var root = document.getElementById('root');
    if (!root) return;
    buildSkeleton(root);
    cacheDom(root);
    bindInput();

    // 「停止」：发一条独立类型的出站消息，扩展侧 `dispatch` 的 `case 'stop'` 接住
    // （`panel-model.ts` 的 `PanelInboundMessage` 已加 `{type:'stop'}`）。
    dom.stop.addEventListener('click', function () {
      postAction({ type: 'stop' });
    });
    dom.chatClear.addEventListener('click', function () {
      postAction({ type: 'clear-chat' });
    });

    // 宽度变化时重画一次：决定 L0–L3 用 `<details>` 还是普通 `<section>`。
    var query = window.matchMedia('(max-width: ' + (narrowPx - 1) + 'px)');
    var onChange = function () {
      if (state) render(state, true);
    };
    if (query.addEventListener) query.addEventListener('change', onChange);
    else if (query.addListener) query.addListener(onChange);

    // 03 §4.2 第 1 点：脚本加载完立刻握手；扩展侧收到 ready 前不发数据。
    vscode.postMessage({ type: 'ready' });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
