import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createWebviewEnv, emptyPanelState, executePanel, type MiniNode } from './helpers/mini-dom.ts';
import { renderPanelHtml } from './helpers/panel-html.ts';
import type { PanelState } from '../../src/core/panel-model.ts';
import type { SelectionNoteAnchor } from '../../src/core/selection-notes.ts';

const source = readFileSync('media/panel.js', 'utf8');
const anchor = { uri: 'file:///repo/demo.cpp', startLine: 8, endLine: 12, code: 'void first() {}' };
const other = { ...anchor, startLine: 30, endLine: 35, code: 'void second() {}' };
const keyOf = (value: SelectionNoteAnchor) => JSON.stringify([value.uri, value.startLine, value.endLine, value.code]);

test('detached notes remain readable and label their old location explicitly', async () => {
  const ui = await start();
  await ui.push({ notes: { anchor, items: [{ id: 'existing', anchor, text: '需要保留的原笔记', updatedAt: '',
    locationStatus: 'detached', locationMessage: '原代码已删除，位置待确认。' }], status: 'ready' } });
  assert.match(ui.byId('notes').textContent, /原代码已删除/);
  assert.match(ui.byId('notes').textContent, /原位置/);
  assert.match(ui.byId('notes').textContent, /需要保留的原笔记/);
});
async function start() {
  const env = createWebviewEnv(await renderPanelHtml());
  const panel = executePanel(source, env);
  let state = { ...emptyPanelState(), codeAnalysis: { id: 3, kind: 'selection', status: 'failed', subtitle: 'demo.cpp:8–12', sourceLine: 8, message: 'AI offline', canShowCalls: true }, notes: { anchor, items: [], status: 'ready' } } as unknown as PanelState;
  async function push(patch: Partial<PanelState> = {}) { state = { ...state, ...patch }; await panel.post({ type: 'state', payload: state }); }
  await push();
  return { ...env, push, byId: (id: string) => env.document.getElementById!(id) as MiniNode };
}

test('notes remain available when AI explanation fails and treat markup as text', async () => {
  const ui = await start();
  assert.equal(ui.byId('notes').hidden, false);
  await ui.push({ notes: { anchor, items: [{ id: 'existing', anchor, text: '<img src=x onerror=alert(1)>', updatedAt: '2026-12-03T08:00:00Z' }], status: 'ready' } });
  assert.match(ui.byId('notes').textContent, /<img/);
  assert.equal(ui.byId('notes').querySelector('img'), null);
  assert.equal(ui.byId('related').tagName, 'SECTION');
  assert.equal(ui.byId('related').hidden, false);
  assert.match(ui.byId('notes').textContent, /相关笔记/);
  ui.byId('related-actions').querySelectorAll('button')[1]!.click();
  assert.equal(ui.posted.at(-1)!.type, 'refresh-calls');
  assert.equal(ui.posted.at(-1)!.analysisId, 3);
});

test('saving retains the editor DOM and adopts the new id for later edits', async () => {
  const ui = await start();
  ui.byId('notes').querySelector('.panel-notes-head')!.querySelector('button')!.click();
  const input = ui.byId('note-input');
  input.value = 'first note';
  input.dispatchEvent({ type: 'input' });
  ui.byId('notes').querySelector('.panel-note-save')!.click();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.posted.at(-1))), { type: 'save-note', anchorKey: keyOf(anchor), text: 'first note', analysisId: 3 });
  await ui.push({ notes: { anchor, items: [], status: 'saving' } });
  assert.equal(ui.byId('note-input'), input);
  input.value = 'continued typing';
  input.dispatchEvent({ type: 'input' });
  await ui.push({ notes: { anchor, items: [{ id: 'new-1', anchor, text: 'first note', updatedAt: '2026-12-03T08:00:00Z' }], status: 'ready' } });
  assert.equal(ui.byId('note-input'), input);
  assert.equal(input.value, 'continued typing');
  ui.byId('notes').querySelector('.panel-note-save')!.click();
  assert.equal(ui.posted.at(-1)!.id, 'new-1');
  assert.equal(ui.posted.at(-1)!.text, 'continued typing');
});

test('drafts are isolated between anchors and retained after save errors', async () => {
  const ui = await start();
  ui.byId('notes').querySelector('.panel-notes-head')!.querySelector('button')!.click();
  ui.byId('note-input').value = 'unsaved first';
  ui.byId('note-input').dispatchEvent({ type: 'input' });
  await ui.push({ notes: { anchor: other, items: [], status: 'ready' } });
  assert.equal(ui.byId('note-input'), null);
  ui.byId('notes').querySelector('.panel-notes-head')!.querySelector('button')!.click();
  assert.equal(ui.byId('note-input').value, '');
  ui.byId('note-input').value = 'unsaved second';
  ui.byId('note-input').dispatchEvent({ type: 'input' });
  await ui.push({ notes: { anchor, items: [], status: 'error', error: 'disk unavailable' } });
  assert.equal(ui.byId('note-input').value, 'unsaved first');
  assert.match(ui.byId('notes').textContent, /disk unavailable/);
  ui.byId('notes').querySelector('.panel-note-save')!.click();
  assert.equal(ui.posted.at(-1)!.anchorKey, keyOf(anchor));
});

test('successful deletion closes its editor only after confirmation', async () => {
  const ui = await start();
  const item = { id: 'existing', anchor, text: 'saved note', updatedAt: '2026-12-03T08:00:00Z' };
  await ui.push({ notes: { anchor, items: [item], status: 'ready' } });
  ui.byId('notes').querySelectorAll('.panel-note-action')[0]!.click();
  ui.byId('notes').querySelectorAll('.panel-note-action')[1]!.click();
  assert.equal(ui.posted.at(-1)!.type, 'delete-note');
  assert.equal(ui.byId('notes').querySelector('.panel-note-editor')!.hidden, false);
  await ui.push({ notes: { anchor, items: [], status: 'ready' } });
  assert.equal(ui.byId('notes').querySelector('.panel-note-editor')!.hidden, true);
});

test('oversized notes show a character limit error without discarding the draft', async () => {
  const ui = await start();
  ui.byId('notes').querySelector('.panel-notes-head')!.querySelector('button')!.click();
  const input = ui.byId('note-input');
  assert.equal(input.getAttribute('maxlength'), '20000');
  input.value = 'a'.repeat(20001);
  input.dispatchEvent({ type: 'input' });
  const count = ui.posted.length;
  const save = ui.byId('notes').querySelector('.panel-note-save')!;
  assert.equal(save.disabled, true);
  save.click();
  assert.equal(ui.posted.length, count, 'oversized text must never be posted to the extension');
  assert.match(ui.byId('notes').textContent, /超过/);
  await ui.push({ notes: { anchor, items: [], status: 'ready' } });
  assert.equal(ui.byId('note-input'), input);
  assert.equal(input.value.length, 20001);
});

test('loading explanations keep navigation, notes, pin and connection settings available', async () => {
  const ui = await start();
  await ui.push({ codeAnalysis: { id: 3, kind: 'selection', subtitle: 'demo.cpp:8–12', status: 'loading', sourceLine: 8, canShowCalls: true } });
  assert.equal(ui.byId('related').hidden, false);
  assert.equal(ui.byId('notes').hidden, false);
  const pin = ui.byId('tools').querySelector('.panel-pin')!;
  assert.equal(pin.getAttribute('aria-pressed'), 'false');
  pin.click();
  assert.equal(ui.posted.at(-1)!.type, 'toggle-pin');
  assert.equal(ui.posted.at(-1)!.analysisId, 3);
  await ui.push({ pinned: true } as Partial<PanelState>);
  const activePin = ui.byId('tools').querySelector('.panel-pin')!;
  assert.equal(activePin.getAttribute('aria-pressed'), 'true');
  assert.match(activePin.title, /取消固定/);
  ui.byId('tools').querySelector('.panel-connection')!.click();
  assert.equal(ui.posted.at(-1)!.type, 'configure-connection');
  assert.equal(ui.posted.at(-1)!.analysisId, 3);
  ui.byId('related-actions').querySelectorAll('button')[1]!.click();
  assert.equal(ui.posted.at(-1)!.type, 'refresh-calls');
});

test('related usages show source and jump links before AI purpose explanations arrive', async () => {
  const ui = await start();
  const preview = 'void Caller::Run() {\n  target("<img src=x onerror=alert(1)>");\n}';
  const calls = { kind: 'ready' as const, explanationStatus: 'loading' as const,
    groups: [{ name: 'Caller::Run', definitionId: 'caller-definition', sites: [
      { id: 'usage-1', label: 'src/caller.cpp:42', column: 3, preview },
    ] }] };
  await ui.push({ codeAnalysis: { id: 3, kind: 'selection', subtitle: 'demo.cpp:8–12', status: 'loading' }, incomingCalls: calls });
  const section = ui.byId('callers');
  assert.equal(section.hidden, false);
  assert.match(section.textContent, /相关用法 · 谁调用它/);
  assert.match(section.textContent, /正在解释这些调用的用途/);
  assert.equal(section.querySelector('.panel-call-preview')!.querySelector('code')!.textContent, preview);
  assert.equal(section.querySelector('img'), null, 'actual source excerpts are always displayed as text');
  section.querySelector('.panel-caller-sites')!.querySelector('.panel-call-site')!.click();
  assert.equal(ui.posted.at(-1)!.type, 'jump-to-call');
  assert.equal(ui.posted.at(-1)!.id, 'usage-1');
  assert.equal(ui.posted.at(-1)!.analysisId, 3);
  const explained = { ...calls, explanationStatus: 'ready' as const,
    groups: [{ ...calls.groups[0]!, sites: [{ ...calls.groups[0]!.sites[0]!, explanation: '启动过程中调用 target，准备后续资源。<script>unsafe()</script>' }] }] };
  await ui.push({ incomingCalls: explained });
  assert.equal(section.querySelector('.panel-usage-progress'), null);
  assert.match(section.querySelector('.panel-call-explanation')!.textContent, /启动过程中调用 target/);
  assert.equal(section.querySelector('script'), null);
  assert.equal(section.querySelector('.panel-call-preview')!.textContent, preview);
  assert.match(ui.byId('code-analysis').textContent, /正在解释/, 'usage progress must not depend on or finish the main explanation');
});

test('purpose explanation failure preserves every source excerpt and navigation target', async () => {
  const ui = await start();
  const failed = { kind: 'ready' as const, explanationStatus: 'failed' as const, explanationMessage: '用途说明服务暂不可用。',
    groups: [{ name: 'Caller', sites: [{ id: 'usage-2', label: 'caller.cpp:7', column: 4, preview: '  target();' }] }] };
  await ui.push({ incomingCalls: failed });
  const section = ui.byId('callers');
  assert.match(section.textContent, /用途说明服务暂不可用/);
  assert.equal(section.querySelector('.panel-call-preview')!.textContent, '  target();');
  section.querySelector('.panel-call-site')!.click();
  assert.equal(ui.posted.at(-1)!.id, 'usage-2');
  assert.equal(section.querySelector('.panel-usage-progress'), null);
});

test('related usages explicitly report empty/error results and support outgoing previews too', async () => {
  const ui = await start();
  await ui.push({ incomingCalls: { kind: 'ready', groups: [] } });
  assert.match(ui.byId('callers').textContent, /未找到当前项目中的相关用法/);
  assert.equal(ui.byId('callers').querySelector('.panel-callers-groups'), null);
  const outgoing = { kind: 'ready' as const, explanationStatus: 'ready' as const,
    groups: [{ name: 'Prepare', definitionId: 'prepare-definition', sites: [
      { id: 'prepare-call', label: 'demo.cpp:9', column: 2, preview: '  Prepare();', explanation: '先准备后续需要的资源。' },
    ] }] };
  await ui.push({ incomingCalls: { kind: 'message', message: '源码索引暂不可用，请稍后刷新。' }, outgoingCalls: outgoing });
  assert.match(ui.byId('callers').textContent, /源码索引暂不可用/);
  const section = ui.byId('callees');
  assert.match(section.textContent, /它用到的函数/);
  assert.equal(section.querySelector('.panel-call-preview')!.textContent, '  Prepare();');
  assert.equal(section.querySelector('.panel-call-explanation')!.textContent, '先准备后续需要的资源。');
  section.querySelector('.panel-definition-link')!.click();
  assert.equal(ui.posted.at(-1)!.id, 'prepare-definition');
  section.querySelector('.panel-caller-sites')!.querySelector('.panel-call-site')!.click();
  assert.equal(ui.posted.at(-1)!.id, 'prepare-call');
  await ui.push({ outgoingCalls: { kind: 'ready', groups: [] } });
  assert.match(section.textContent, /未找到它用到的函数/);
});
