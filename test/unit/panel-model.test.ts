/**
 * `src/core/panel-model.ts` 单测。
 *
 * 重点不在「函数能跑」，而在 `03-extension-arch.md` §4.2 / §4.4 里那几条**一旦
 * 失效也不会报错、只会悄悄变差**的规则：
 * - 切符号不丢历史（归档不删除）；
 * - 刷新不许把已显示的内容清成骨架（闪空）；
 * - 追问历史不裁剪，裁剪只发生在「发给模型」那一步；
 * - 非法 webview 消息必须返回 null 而不是抛错；
 * - 8s 进度提示的边界（05 §M5 的 U14，不是 hover 的 2500ms）；
 * - `toRenderTree` 只产出纯数据，绝不产出 HTML。
 *
 * 本文件不 import vscode、不打任何真实网关。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PANEL_NARROW_BREAKPOINT_PX,
  appendTurn,
  clearChat,
  initialState,
  needsStaleBadge,
  panelSymbolOfRef,
  parseInboundMessage,
  recentTurnsForPrompt,
  setLayer,
  setPresets,
  switchSymbol,
  toRenderTree,
  type ChatTurn,
  type LayerState,
  type PanelLayer,
  type PanelState,
  type PanelSymbol,
} from '../../src/core/panel-model.ts';
import { KIND_NOUNS, presetInputOf } from '../../src/core/prompt/presets.ts';
import { MAX_QUERY_CHARS } from '../../src/core/fuzzy.ts';

/* ------------------------------------------------------------------ */
/* 工具                                                                 */
/* ------------------------------------------------------------------ */

function symbol(overrides: Partial<PanelSymbol> = {}): PanelSymbol {
  return {
    symbolId: 'rs_main_thread.cpp:268:ConsumeFrozenSurfaceBuffers',
    name: 'ConsumeFrozenSurfaceBuffers',
    subtitle: '函数 · rs_main_thread.cpp:268',
    relPath: 'render_service/core/rs_main_thread.cpp',
    line: 268,
    bodyHash: 'hash-a',
    ...overrides,
  };
}

function turn(overrides: Partial<ChatTurn> = {}): ChatTurn {
  return {
    question: '为什么用快照的值？',
    answer: '因为冻结期间实时值会变。',
    at: 1_700_000_000_000,
    bodyHash: 'hash-a',
    ...overrides,
  };
}

const CONTENT_A: LayerState = { kind: 'content', text: 'L2 正文 A', truncated: false };
const CONTENT_B: LayerState = { kind: 'content', text: 'L2 正文 B', truncated: true };
const SKELETON: LayerState = { kind: 'skeleton' };

/** 直接拼一份有内容的 state，省去重复 setup。 */
function stateWithSymbol(target: PanelSymbol = symbol()) {
  return switchSymbol(initialState(), target);
}

/* ------------------------------------------------------------------ */
/* initialState                                                        */
/* ------------------------------------------------------------------ */

test('initialState：四层都是骨架，无符号，无历史，不忙', () => {
  const state = initialState();
  assert.equal(state.symbol, null);
  assert.deepEqual(state.turns, []);
  assert.deepEqual(state.archived, []);
  assert.deepEqual(state.presets, []);
  assert.equal(state.busy, false);
  assert.equal(state.busyElapsedMs, 0);
  const layers: PanelLayer[] = ['L0', 'L1', 'L2', 'L3'];
  for (const layer of layers) {
    assert.deepEqual(state.layers[layer], { kind: 'skeleton' });
  }
});

test('initialState：每次返回独立对象（修改一份不影响下一次）', () => {
  const a = initialState();
  const b = initialState();
  assert.notEqual(a, b);
  assert.notEqual(a.layers, b.layers);
});

/* ------------------------------------------------------------------ */
/* switchSymbol                                                        */
/* ------------------------------------------------------------------ */

test('switchSymbol：旧会话进 archived 而不是删除（03 §4.4）', () => {
  const first = symbol({ symbolId: 's1', name: 'A' });
  let state = stateWithSymbol(first);
  state = appendTurn(state, turn({ question: 'q1' }));
  state = appendTurn(state, turn({ question: 'q2', at: 2 }));

  const before = state.turns.length;
  const next = switchSymbol(state, symbol({ symbolId: 's2', name: 'B' }));

  // 当前 turns 清空
  assert.equal(next.turns.length, 0);
  // 旧会话进了归档，轮数一条不少
  assert.equal(next.archived.length, 1);
  const archived = next.archived[0];
  assert.ok(archived);
  assert.equal(archived.symbol.symbolId, 's1');
  assert.equal(archived.turns.length, before);
  assert.deepEqual(
    archived.turns.map((t) => t.question),
    ['q1', 'q2']
  );
});

test('switchSymbol：新符号层内容重置为骨架（旧符号的 L2 不能挂到新符号上）', () => {
  let state = stateWithSymbol(symbol({ symbolId: 's1' }));
  state = setLayer(state, 'L2', CONTENT_A);
  const next = switchSymbol(state, symbol({ symbolId: 's2' }));
  assert.deepEqual(next.layers.L2, { kind: 'skeleton' });
});

test('switchSymbol：预设问题清空（属于旧符号）', () => {
  const state: PanelState = {
    ...stateWithSymbol(symbol({ symbolId: 's1' })),
    presets: ['问一个'],
  };
  const next = switchSymbol(state, symbol({ symbolId: 's2' }));
  assert.deepEqual(next.presets, []);
});

test('switchSymbol：切回已归档的符号会恢复其会话，且从 archived 移除', () => {
  let state = stateWithSymbol(symbol({ symbolId: 's1', name: 'A' }));
  state = appendTurn(state, turn({ question: '只在 s1 里' }));
  // s1 -> s2，s1 被归档
  state = switchSymbol(state, symbol({ symbolId: 's2', name: 'B' }));
  assert.equal(state.archived.length, 1);
  // s2 -> s1，应恢复
  const back = switchSymbol(state, symbol({ symbolId: 's1', name: 'A' }));
  assert.equal(back.turns.length, 1);
  assert.equal(back.turns[0]?.question, '只在 s1 里');
  assert.equal(back.archived.length, 0);
});

test('switchSymbol：切到同一 symbolId 只更新元数据，不归档不丢 turns', () => {
  let state = stateWithSymbol(symbol({ symbolId: 's1', line: 1, bodyHash: 'h1' }));
  state = appendTurn(state, turn());
  const next = switchSymbol(state, symbol({ symbolId: 's1', line: 99, bodyHash: 'h2' }));
  assert.equal(next.turns.length, 1);
  assert.equal(next.archived.length, 0);
  assert.equal(next.symbol?.line, 99);
  assert.equal(next.symbol?.bodyHash, 'h2');
});

test('switchSymbol：没有对话的旧符号不产生空归档条目', () => {
  const state = stateWithSymbol(symbol({ symbolId: 's1' }));
  const next = switchSymbol(state, symbol({ symbolId: 's2' }));
  assert.deepEqual(next.archived, []);
});

test('switchSymbol：busy 归零（切符号后旧请求的时长不应挂在新符号上）', () => {
  const state = {
    ...stateWithSymbol(symbol({ symbolId: 's1' })),
    busy: true,
    busyElapsedMs: 5000,
  };
  const next = switchSymbol(state, symbol({ symbolId: 's2' }));
  assert.equal(next.busy, false);
  assert.equal(next.busyElapsedMs, 0);
});

/* ------------------------------------------------------------------ */
/* setLayer                                                            */
/* ------------------------------------------------------------------ */

test('setLayer：拒绝 content→skeleton（刷新不许闪空）', () => {
  let state = stateWithSymbol();
  state = setLayer(state, 'L2', CONTENT_A);
  const after = setLayer(state, 'L2', SKELETON);
  assert.deepEqual(after.layers.L2, CONTENT_A);
  // 返回的是同一个 state 引用（什么都没变）
  assert.equal(after, state);
});

test('setLayer：允许 skeleton→content', () => {
  const state = stateWithSymbol();
  const after = setLayer(state, 'L2', CONTENT_A);
  assert.deepEqual(after.layers.L2, CONTENT_A);
});

test('setLayer：允许 content→content（更新文本与截断位）', () => {
  let state = stateWithSymbol();
  state = setLayer(state, 'L2', CONTENT_A);
  const after = setLayer(state, 'L2', CONTENT_B);
  assert.deepEqual(after.layers.L2, CONTENT_B);
});

test('setLayer：content→failed 允许（重试失败可覆盖）', () => {
  let state = stateWithSymbol();
  state = setLayer(state, 'L2', CONTENT_A);
  const after = setLayer(state, 'L2', { kind: 'failed', message: 'timeout' });
  assert.deepEqual(after.layers.L2, { kind: 'failed', message: 'timeout' });
});

test('setLayer：同种同值的 content 返回原引用（避免无意义重渲染）', () => {
  let state = stateWithSymbol();
  state = setLayer(state, 'L2', CONTENT_A);
  const again = setLayer(state, 'L2', { kind: 'content', text: 'L2 正文 A', truncated: false });
  assert.equal(again, state);
});

test('setLayer：不可变——不改入参、不影响其它层', () => {
  const state = stateWithSymbol();
  const after = setLayer(state, 'L2', CONTENT_A);
  assert.deepEqual(state.layers.L2, { kind: 'skeleton' });
  assert.deepEqual(after.layers.L2, CONTENT_A);
  assert.deepEqual(after.layers.L0, { kind: 'skeleton' });
  assert.notEqual(after.layers, state.layers);
});

test('setLayer：failed→content 允许（重试成功）', () => {
  let state = stateWithSymbol();
  state = setLayer(state, 'L3', { kind: 'failed', message: 'x' });
  const after = setLayer(state, 'L3', CONTENT_A);
  assert.deepEqual(after.layers.L3, CONTENT_A);
});

/* ------------------------------------------------------------------ */
/* appendTurn                                                          */
/* ------------------------------------------------------------------ */

test('appendTurn：不裁剪历史（50 轮全留）', () => {
  let state = stateWithSymbol();
  for (let i = 0; i < 50; i++) {
    state = appendTurn(state, turn({ question: `q${i}`, at: i }));
  }
  assert.equal(state.turns.length, 50);
});

test('appendTurn：保持时间正序（追加在末尾）', () => {
  let state = stateWithSymbol();
  state = appendTurn(state, turn({ question: 'first', at: 1 }));
  state = appendTurn(state, turn({ question: 'second', at: 2 }));
  assert.deepEqual(state.turns.map((t) => t.question), ['first', 'second']);
});

test('appendTurn：连点两次完全相同的轮次只留一条（去重）', () => {
  const one = turn({ question: '重试', at: 123 });
  let state = stateWithSymbol();
  state = appendTurn(state, one);
  state = appendTurn(state, { ...one });
  assert.equal(state.turns.length, 1);
});

test('appendTurn：同问题但不同时间戳算两轮（用户真的问了两次）', () => {
  let state = stateWithSymbol();
  state = appendTurn(state, turn({ question: '同一个问题', at: 1 }));
  state = appendTurn(state, turn({ question: '同一个问题', at: 2 }));
  assert.equal(state.turns.length, 2);
});

test('appendTurn：不可变（不改入参 turns 数组）', () => {
  const state = stateWithSymbol();
  const after = appendTurn(state, turn());
  assert.equal(state.turns.length, 0);
  assert.equal(after.turns.length, 1);
});

/* ------------------------------------------------------------------ */
/* recentTurnsForPrompt                                                */
/* ------------------------------------------------------------------ */

test('recentTurnsForPrompt：默认只取最近 2 轮（03 §4.4）', () => {
  const turns = [turn({ question: 'q1' }), turn({ question: 'q2' }), turn({ question: 'q3' })];
  const recent = recentTurnsForPrompt(turns);
  assert.deepEqual(recent.map((t) => t.question), ['q2', 'q3']);
});

test('recentTurnsForPrompt：历史不足 2 轮时全给', () => {
  assert.deepEqual(recentTurnsForPrompt([turn({ question: 'only' })]).map((t) => t.question), ['only']);
  assert.deepEqual(recentTurnsForPrompt([]), []);
});

test('recentTurnsForPrompt：恰好 2 轮时全给且顺序不变', () => {
  const turns = [turn({ question: 'a' }), turn({ question: 'b' })];
  assert.deepEqual(recentTurnsForPrompt(turns).map((t) => t.question), ['a', 'b']);
});

test('recentTurnsForPrompt：显式 limit 覆盖默认值', () => {
  const turns = [turn({ question: 'q1' }), turn({ question: 'q2' }), turn({ question: 'q3' })];
  assert.deepEqual(recentTurnsForPrompt(turns, 1).map((t) => t.question), ['q3']);
  assert.deepEqual(recentTurnsForPrompt(turns, 5).map((t) => t.question), ['q1', 'q2', 'q3']);
});

test('recentTurnsForPrompt：limit<=0 或非有限值返回空', () => {
  const turns = [turn()];
  assert.deepEqual(recentTurnsForPrompt(turns, 0), []);
  assert.deepEqual(recentTurnsForPrompt(turns, -3), []);
  assert.deepEqual(recentTurnsForPrompt(turns, Number.NaN), []);
  assert.deepEqual(recentTurnsForPrompt(turns, Number.POSITIVE_INFINITY), []);
});

test('recentTurnsForPrompt：返回新数组，不改入参', () => {
  const turns = [turn({ question: 'a' }), turn({ question: 'b' })];
  const recent = recentTurnsForPrompt(turns, 2);
  assert.notEqual(recent, turns);
  recent.pop();
  assert.equal(turns.length, 2);
});

/* ------------------------------------------------------------------ */
/* clearChat                                                           */
/* ------------------------------------------------------------------ */

test('clearChat：清空当前符号对话', () => {
  let state = stateWithSymbol();
  state = appendTurn(state, turn({ question: 'q1' }));
  state = appendTurn(state, turn({ question: 'q2', at: 2 }));
  const after = clearChat(state);
  assert.deepEqual(after.turns, []);
});

test('clearChat：不动 archived（别的符号的会话是用户资产）', () => {
  let state = stateWithSymbol(symbol({ symbolId: 's1' }));
  state = appendTurn(state, turn({ question: 's1 的对话' }));
  state = switchSymbol(state, symbol({ symbolId: 's2' }));
  state = appendTurn(state, turn({ question: 's2 的对话' }));
  const after = clearChat(state);
  assert.deepEqual(after.turns, []);
  assert.equal(after.archived.length, 1);
  assert.equal(after.archived[0]?.symbol.symbolId, 's1');
});

test('clearChat：本来为空时返回原引用', () => {
  const state = stateWithSymbol();
  assert.equal(clearChat(state), state);
});

/* ------------------------------------------------------------------ */
/* setPresets                                                          */
/* ------------------------------------------------------------------ */

test('setPresets：设置预置问题，最多 3 条，空字符串被剔除', () => {
  const state = stateWithSymbol();
  const after = setPresets(state, ['一', '', '二', '三', '四']);
  assert.deepEqual(after.presets, ['一', '二', '三']);
});

test('setPresets：空数组清空；内容相同返回原引用', () => {
  const withPresets = setPresets(stateWithSymbol(), ['a', 'b']);
  assert.deepEqual(withPresets.presets, ['a', 'b']);
  assert.equal(setPresets(withPresets, ['a', 'b']), withPresets);
  assert.deepEqual(setPresets(withPresets, []).presets, []);
  assert.notEqual(setPresets(withPresets, ['a']), withPresets);
});

/* ------------------------------------------------------------------ */
/* needsStaleBadge                                                     */
/* ------------------------------------------------------------------ */

test('needsStaleBadge：bodyHash 相同不打标注', () => {
  assert.equal(needsStaleBadge(turn({ bodyHash: 'h1' }), 'h1'), false);
});

test('needsStaleBadge：bodyHash 不同打标注', () => {
  assert.equal(needsStaleBadge(turn({ bodyHash: 'h1' }), 'h2'), true);
});

test('needsStaleBadge：两边都是 null 视为没变', () => {
  assert.equal(needsStaleBadge(turn({ bodyHash: null }), null), false);
});

test('needsStaleBadge：一边 null 一边有值打标注（无法证明没变）', () => {
  assert.equal(needsStaleBadge(turn({ bodyHash: null }), 'h1'), true);
  assert.equal(needsStaleBadge(turn({ bodyHash: 'h1' }), null), true);
});

/* ------------------------------------------------------------------ */
/* parseInboundMessage                                                 */
/* ------------------------------------------------------------------ */

test('parseInboundMessage：接受全部七种合法消息', () => {
  assert.deepEqual(parseInboundMessage({ type: 'ready' }), { type: 'ready' });
  assert.deepEqual(parseInboundMessage({ type: 'ask', question: '为什么？' }), {
    type: 'ask',
    question: '为什么？',
  });
  assert.deepEqual(parseInboundMessage({ type: 'retry', layer: 'L2' }), {
    type: 'retry',
    layer: 'L2',
  });
  assert.deepEqual(parseInboundMessage({ type: 'locate' }), { type: 'locate' });
  assert.deepEqual(parseInboundMessage({ type: 'copy' }), { type: 'copy' });
  assert.deepEqual(parseInboundMessage({ type: 'clear-chat' }), { type: 'clear-chat' });
  assert.deepEqual(parseInboundMessage({ type: 'expand-archived', symbolId: 's1' }), {
    type: 'expand-archived',
    symbolId: 's1',
  });
});

test('parseInboundMessage：去掉问题首尾空白', () => {
  const parsed = parseInboundMessage({ type: 'ask', question: '  为什么？  \n' });
  assert.deepEqual(parsed, { type: 'ask', question: '为什么？' });
});

test('parseInboundMessage：非对象一律 null（null / undefined / 字符串 / 数字 / 数组）', () => {
  assert.equal(parseInboundMessage(null), null);
  assert.equal(parseInboundMessage(undefined), null);
  assert.equal(parseInboundMessage('ready'), null);
  assert.equal(parseInboundMessage(42), null);
  assert.equal(parseInboundMessage([]), null);
  assert.equal(parseInboundMessage([{ type: 'ready' }]), null);
});

test('parseInboundMessage：空对象 / 缺 type / type 非字符串 → null', () => {
  assert.equal(parseInboundMessage({}), null);
  assert.equal(parseInboundMessage({ question: 'x' }), null);
  assert.equal(parseInboundMessage({ type: 1 }), null);
  assert.equal(parseInboundMessage({ type: null }), null);
});

test('parseInboundMessage：未知 type → null', () => {
  assert.equal(parseInboundMessage({ type: 'delete-everything' }), null);
  assert.equal(parseInboundMessage({ type: '' }), null);
});

test("parseInboundMessage：ask 的 question 为空 / 纯空白 / 非字符串 → null", () => {
  assert.equal(parseInboundMessage({ type: 'ask', question: '' }), null);
  assert.equal(parseInboundMessage({ type: 'ask', question: '   ' }), null);
  assert.equal(parseInboundMessage({ type: 'ask' }), null);
  assert.equal(parseInboundMessage({ type: 'ask', question: 123 }), null);
  assert.equal(parseInboundMessage({ type: 'ask', question: null }), null);
});

test("parseInboundMessage：retry 的 layer 必须是 L0–L3 之一", () => {
  for (const layer of ['L0', 'L1', 'L2', 'L3']) {
    assert.deepEqual(parseInboundMessage({ type: 'retry', layer }), { type: 'retry', layer });
  }
  assert.equal(parseInboundMessage({ type: 'retry', layer: 'L9' }), null);
  assert.equal(parseInboundMessage({ type: 'retry', layer: 'l2' }), null);
  assert.equal(parseInboundMessage({ type: 'retry', layer: 2 }), null);
  assert.equal(parseInboundMessage({ type: 'retry' }), null);
});

test('parseInboundMessage：expand-archived 需要非空 symbolId', () => {
  assert.equal(parseInboundMessage({ type: 'expand-archived', symbolId: '' }), null);
  assert.equal(parseInboundMessage({ type: 'expand-archived', symbolId: '  ' }), null);
  assert.equal(parseInboundMessage({ type: 'expand-archived' }), null);
  assert.equal(parseInboundMessage({ type: 'expand-archived', symbolId: 7 }), null);
});

test('parseInboundMessage：find-definition 需要非空 query，并去掉首尾空白', () => {
  // 面板常驻输入框：用户手输的查询走这条，不依赖编辑器选区。
  assert.deepEqual(parseInboundMessage({ type: 'find-definition', query: 'UIAbility::OnBackground' }), {
    type: 'find-definition',
    query: 'UIAbility::OnBackground',
  });
  assert.deepEqual(parseInboundMessage({ type: 'find-definition', query: '  ReadConfig \n' }), {
    type: 'find-definition',
    query: 'ReadConfig',
  });
  // 空 / 纯空白 / 非字符串 / 缺字段一律拒绝：空查询在扩展侧只会变成一次「请输入」提示，
  // 在协议层就挡掉，省得 webview 契约松动后每敲一个空格都发一条消息。
  assert.equal(parseInboundMessage({ type: 'find-definition', query: '' }), null);
  assert.equal(parseInboundMessage({ type: 'find-definition', query: '   ' }), null);
  assert.equal(parseInboundMessage({ type: 'find-definition' }), null);
  assert.equal(parseInboundMessage({ type: 'find-definition', query: 42 }), null);
  assert.equal(parseInboundMessage({ type: 'find-definition', query: null }), null);
});

test('parseInboundMessage：find-definition 的超长查询按 MAX_QUERY_CHARS 截断', () => {
  const parsed = parseInboundMessage({ type: 'find-definition', query: 'x'.repeat(MAX_QUERY_CHARS + 50) });
  assert.ok(parsed !== null);
  assert.equal(parsed.type, 'find-definition');
  assert.equal(parsed.query.length, MAX_QUERY_CHARS, '超长粘贴不该把整段内容送进索引/扫描');
});

test('parseInboundMessage：多余字段被忽略（不抛错、不夹带）', () => {
  const parsed = parseInboundMessage({ type: 'locate', extra: 'x', nested: { a: 1 } });
  assert.deepEqual(parsed, { type: 'locate' });
});

test('parseInboundMessage：jump-to-graph-node 只接受工作区内相对路径与正整数行号', () => {
  assert.deepEqual(parseInboundMessage({ type: 'jump-to-graph-node', path: 'src/a.cpp', line: 12 }), {
    type: 'jump-to-graph-node',
    path: 'src/a.cpp',
    line: 12,
  });
  // 绝对路径、反斜杠、盘符/协议冒号、`..` 段一律拒绝——这些都是拼 `Uri` 时能指到
  // 工作区之外的写法。
  for (const path of ['/etc/passwd', 'src\\a.cpp', 'C:/a.cpp', 'file:///a.cpp', '../a.cpp', 'src/../a.cpp', '', '  ']) {
    assert.equal(parseInboundMessage({ type: 'jump-to-graph-node', path, line: 1 }), null, path);
  }
  for (const line of [0, -1, 1.5, '12', null, undefined]) {
    assert.equal(parseInboundMessage({ type: 'jump-to-graph-node', path: 'src/a.cpp', line }), null, String(line));
  }
  assert.equal(parseInboundMessage({ type: 'jump-to-graph-node', path: 'src/a.cpp' }), null);
});

/* ------------------------------------------------------------------ */
/* toRenderTree                                                        */
/* ------------------------------------------------------------------ */

test('toRenderTree：无符号时头部用占位标题，副标题为空', () => {
  const tree = toRenderTree(initialState());
  assert.equal(tree.header.title, '讲解');
  assert.equal(tree.header.subtitle, '');
  assert.deepEqual(
    tree.header.tools.map((t) => t.id),
    ['locate', 'copy']
  );
});

test('toRenderTree：头部标题/副标题来自当前符号', () => {
  const tree = toRenderTree(stateWithSymbol(symbol({ name: 'Foo', subtitle: '函数 · a.cpp:1' })));
  assert.equal(tree.header.title, 'Foo');
  assert.equal(tree.header.subtitle, '函数 · a.cpp:1');
});

test('toRenderTree：四个分区按 L0–L3 顺序，标题来自固定 schema', () => {
  const tree = toRenderTree(stateWithSymbol());
  assert.deepEqual(
    tree.sections.map((s) => s.key),
    ['L0', 'L1', 'L2', 'L3']
  );
  assert.deepEqual(
    tree.sections.map((s) => s.title),
    ['一句话概括', '详细解释', '深入解释', '相关调用']
  );
  // L3 默认折叠，其余展开（03 §4.3 示意图）
  assert.deepEqual(
    tree.sections.map((s) => s.collapsed),
    [false, false, false, true]
  );
});

test('toRenderTree：追问轮次带 stale 标注（与当前 bodyHash 比较）', () => {
  let state = stateWithSymbol(symbol({ bodyHash: 'new' }));
  state = {
    ...state,
    turns: [turn({ question: '旧', bodyHash: 'old' }), turn({ question: '新', bodyHash: 'new', at: 2 })],
  };
  const tree = toRenderTree(state);
  assert.deepEqual(
    tree.chat.turns.map((t) => t.stale),
    [true, false]
  );
});

test('toRenderTree：elapsedLabel 在 8000/8001 的边界（05 §M5 U14）', () => {
  // 7999：不提示
  assert.equal(toRenderTree({ ...initialState(), busyElapsedMs: 7999 }).chat.elapsedLabel, null);
  // 8000：刚好 8 秒，还不提示
  assert.equal(toRenderTree({ ...initialState(), busyElapsedMs: 8000 }).chat.elapsedLabel, null);
  // 8001：已超 8 秒，提示
  assert.equal(
    toRenderTree({ ...initialState(), busyElapsedMs: 8001 }).chat.elapsedLabel,
    '已超 8 秒，可继续等待或重试'
  );
});

test('toRenderTree：busy 与 presets 透传', () => {
  const state = { ...stateWithSymbol(), busy: true, presets: ['问题一', '问题二'] };
  const tree = toRenderTree(state);
  assert.equal(tree.chat.busy, true);
  assert.deepEqual(tree.chat.presets, ['问题一', '问题二']);
});

test('toRenderTree：纯数据——JSON 可序列化，且不含任何 HTML 标记拼接', () => {
  // 模型输出里塞入 HTML：渲染树必须原样当文本带回，不得被转义或拼成标签。
  const evil = '<img src=x onerror=alert(1)>';
  let state = stateWithSymbol(symbol({ name: evil, bodyHash: 'h' }));
  state = setLayer(state, 'L2', { kind: 'content', text: evil, truncated: false });
  state = appendTurn(state, turn({ question: evil, answer: evil, bodyHash: 'h' }));

  const tree = toRenderTree(state);
  // 文本原样保留（未转义、未包裹 HTML）——webview 侧用 textContent 渲染。
  assert.equal(tree.header.title, evil);
  const l2 = tree.sections.find((s) => s.key === 'L2');
  assert.deepEqual(l2?.state, { kind: 'content', text: evil, truncated: false });
  assert.equal(tree.chat.turns[0]?.question, evil);

  // 整棵树的 JSON 里也不应出现被转义后的形态（证明我们没做 HTML 转义）。
  const json = JSON.stringify(tree);
  assert.ok(!json.includes('&lt;'), '渲染树不应包含 HTML 转义实体');
  // 且每个字段都是可序列化的原语/对象（无函数、无 DOM 引用）。
  assert.doesNotThrow(() => JSON.parse(json));
});

test('toRenderTree：返回的 tools/presets 是新数组，改它不影响模块常量', () => {
  const state = { ...stateWithSymbol(), presets: ['a'] };
  const tree = toRenderTree(state);
  tree.header.tools.push({ id: 'x', label: 'x' });
  tree.chat.presets.push('b');
  const again = toRenderTree(state);
  assert.equal(again.header.tools.length, 2);
  assert.deepEqual(again.chat.presets, ['a']);
});

test('toRenderTree：skeleton / failed / unsupported 状态原样透出', () => {
  let state = stateWithSymbol();
  state = setLayer(state, 'L3', { kind: 'unsupported', message: '当前语言暂不支持调用关系' });
  state = setLayer(state, 'L1', { kind: 'failed', message: '网关不可达' });
  const tree = toRenderTree(state);
  assert.deepEqual(tree.sections.find((s) => s.key === 'L3')?.state, {
    kind: 'unsupported',
    message: '当前语言暂不支持调用关系',
  });
  assert.deepEqual(tree.sections.find((s) => s.key === 'L1')?.state, {
    kind: 'failed',
    message: '网关不可达',
  });
  assert.deepEqual(tree.sections.find((s) => s.key === 'L2')?.state, { kind: 'skeleton' });
});

/* ------------------------------------------------------------------ */
/* 窄面板断点常量                                                      */
/* ------------------------------------------------------------------ */

test('PANEL_NARROW_BREAKPOINT_PX：与 03 §4.3 要点 5 的 320 一致', () => {
  assert.equal(PANEL_NARROW_BREAKPOINT_PX, 320);
});

/* ------------------------------------------------------------------ */
/* panelSymbolOfRef：kind / signature 透传与副标题（03 §2.5）          */
/* ------------------------------------------------------------------ */

test('panelSymbolOfRef：symbolId 只由路径与名字构成，kind/signature 不参与', () => {
  const bare = panelSymbolOfRef({ relPath: 'a.cpp', line: 7, word: 'Foo' });
  const rich = panelSymbolOfRef({
    relPath: 'a.cpp',
    line: 7,
    word: 'Foo',
    kind: 'method',
    signature: 'void Foo(int a)',
  });
  assert.equal(bare.symbolId, 'a.cpp||Foo');
  assert.equal(rich.symbolId, bare.symbolId, '多带 kind/signature 不能改变身份');
});

test('panelSymbolOfRef：有 kind 时副标题写成「函数 · path:line」', () => {
  const fn = panelSymbolOfRef({ relPath: 'a.cpp', line: 7, word: 'Foo', kind: 'function' });
  assert.equal(fn.subtitle, '函数 · a.cpp:7');
  assert.equal(fn.kind, 'function');

  const macro = panelSymbolOfRef({ relPath: 'a.h', line: 2, word: 'DECLARE', kind: 'macro' });
  assert.equal(macro.subtitle, '宏 · a.h:2');
});

test('panelSymbolOfRef：缺 kind / unknown / 不在词表 → 副标题退回中性的「符号」', () => {
  // 缺省
  assert.equal(panelSymbolOfRef({ relPath: 'a.cpp', line: 1, word: 'x' }).subtitle, '符号 · a.cpp:1');
  // 显式 unknown：KIND_NOUNS 里没有它，不能硬拼成「unknown · …」
  const unknown = panelSymbolOfRef({ relPath: 'a.cpp', line: 1, word: 'x', kind: 'unknown' });
  assert.equal(unknown.subtitle, '符号 · a.cpp:1');
  assert.equal(unknown.kind, 'unknown', 'kind 字段本身保留，只是副标题不显示');
  // 不在词表里的自造值
  assert.equal(panelSymbolOfRef({ relPath: 'a.cpp', line: 1, word: 'x', kind: 'frobnicator' }).subtitle, '符号 · a.cpp:1');
});

test('panelSymbolOfRef：空 signature 不写入；非空 signature 原样写入', () => {
  assert.equal(panelSymbolOfRef({ relPath: 'a.cpp', line: 1, word: 'x', signature: '   ' }).signature, undefined);
  assert.equal(
    panelSymbolOfRef({ relPath: 'a.cpp', line: 1, word: 'x', signature: 'void Foo(int a)' }).signature,
    'void Foo(int a)',
  );
});

test('panelSymbolOfRef 与 presetInputOf 的种类一致：副标题说「函数」，预置问题也说「函数」', () => {
  // 这条防的是「副标题写函数、预置问题写宏」的事故：副标题经 KIND_NOUNS 转中文，
  // presetInputOf 又从同一份词表（经 kind 字段或副标题前缀）反查回 kind，两者必须对得上。
  for (const kind of Object.keys(KIND_NOUNS)) {
    const symbol = panelSymbolOfRef({ relPath: 'a.cpp', line: 3, word: 'Foo', kind });
    assert.equal(
      presetInputOf(symbol).kind,
      kind,
      `kind=${kind} 经 panelSymbolOfRef → presetInputOf 后应保持一致，副标题=${symbol.subtitle}`,
    );
  }
});

test('panelSymbolOfRef：不带 kind 时 presetInputOf 退回 unknown（副标题也是中性「符号」）', () => {
  const symbol = panelSymbolOfRef({ relPath: 'a.cpp', line: 3, word: 'Foo' });
  assert.equal(presetInputOf(symbol).kind, 'unknown');
});
