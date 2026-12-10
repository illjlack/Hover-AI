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
  assert.equal(ui.byId('related'), null);
  assert.match(ui.byId('notes').textContent, /相关笔记/);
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

test('loading explanations keep notes, pin and connection settings available', async () => {
  const ui = await start();
  await ui.push({ codeAnalysis: { id: 3, kind: 'selection', subtitle: 'demo.cpp:8–12', status: 'loading', sourceLine: 8, canShowCalls: true } });
  assert.equal(ui.byId('related'), null);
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
});
