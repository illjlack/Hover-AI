import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type * as vscode from 'vscode';
import { createSelectionNotesStore, type SelectionNoteAnchor } from '../../src/core/selection-notes.ts';

register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s,c,n){
  if(s==='vscode')return {url:'data:text/javascript,export const unused = 0;',shortCircuit:true};
  return n(s,c);
}`));
const modulePromise = import('../../src/vscode/note-tracking.ts');

function event<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    subscribe: (listener: (value: T) => void) => { listeners.add(listener); return { dispose: () => { listeners.delete(listener); } }; },
    fire: (value: T) => { for (const listener of listeners) listener(value); },
  };
}
function uri(value: string) {
  return { fsPath: fileURLToPath(value), scheme: 'file', path: fileURLToPath(value), toString: () => value };
}
async function fixture(t: { after(action: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'hover-notes-tracking-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'main.cpp');
  const key = pathToFileURL(file).toString();
  const before = 'head\nrun();\ntail\n';
  await writeFile(file, before);
  const store = createSelectionNotesStore(join(directory, 'notes.json'));
  const anchor: SelectionNoteAnchor = { uri: key, startLine: 2, endLine: 2, startCharacter: 0, endCharacter: 6, code: 'run();' };
  await store.save(anchor, '跟随调用的位置', undefined, { uri: key, text: before, gitCommit: 'A' });
  const change = event<unknown>();
  const open = event<unknown>();
  const save = event<unknown>();
  const gitChange = event<void>();
  const repository = { rootUri: uri(pathToFileURL(directory).toString()), state: { HEAD: { commit: 'A' }, onDidChange: gitChange.subscribe } };
  const api = { repositories: [repository], onDidOpenRepository: event<unknown>().subscribe };
  const documents: { uri: ReturnType<typeof uri>; isDirty: boolean; getText(): string }[] = [];
  const watchers: { change: ReturnType<typeof event<void>>; deleted: ReturnType<typeof event<void>>; disposed: boolean }[] = [];
  const reads: string[] = [];
  const host = {
    Uri: { parse: uri }, RelativePattern: class { constructor(_base: string, _pattern: string) {} },
    extensions: { getExtension: () => ({ isActive: true, exports: { getAPI: () => api } }) },
    workspace: {
      textDocuments: documents,
      fs: { readFile: async (target: ReturnType<typeof uri>) => { reads.push(target.toString()); return readFile(target.fsPath); } },
      onDidChangeTextDocument: change.subscribe, onDidOpenTextDocument: open.subscribe, onDidSaveTextDocument: save.subscribe,
      createFileSystemWatcher: () => {
        const watcher = { change: event<void>(), deleted: event<void>(), disposed: false };
        watchers.push(watcher);
        return { onDidChange: watcher.change.subscribe, onDidCreate: event<void>().subscribe,
          onDidDelete: watcher.deleted.subscribe, dispose: () => { watcher.disposed = true; } };
      },
    },
  } as unknown as typeof vscode;
  const { startNoteTracking } = await modulePromise;
  const errors: unknown[] = [];
  const tracker = startNoteTracking({ store, log: (_event, data) => errors.push(data), debounceMs: 5 }, host);
  t.after(async () => tracker.dispose());
  await tracker.refresh();
  return { tracker, store, key, file, anchor, before, change, documents, repository, gitChange, watchers, reads, errors, host };
}
async function until(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 1500;
  while (!(await check())) {
    if (Date.now() > deadline) assert.fail('跟踪事件未在限定时间内落盘');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('实时编辑会更新笔记行号和选区内容，未带笔记的文件不会被扫描', async (t) => {
  const h = await fixture(t);
  let text = 'added\n' + h.before;
  const document = { uri: uri(h.key), isDirty: true, getText: () => text };
  h.documents.push(document);
  h.change.fire({ document, contentChanges: [{}] });
  const query = { ...h.anchor, startLine: 3, endLine: 3 };
  await until(async () => (await h.store.list(query))[0]?.anchor.startLine === 3);
  text = text.replace('run();', 'runFast();');
  h.change.fire({ document, contentChanges: [{}] });
  await until(async () => (await h.store.list(query))[0]?.anchor.code === 'runFast();');
  assert.ok(h.reads.every((key) => key === h.key));
  assert.deepEqual(h.errors, []);
});

test('新提交重核磁盘内容，内容相同的下一次提交只更新HEAD而不会重复移动行号', async (t) => {
  const h = await fixture(t);
  await writeFile(h.file, 'first\nsecond\n' + h.before);
  h.repository.state.HEAD.commit = 'B';
  h.gitChange.fire();
  await until(async () => (await h.store.trackedDocuments())[0]?.gitCommit === 'B');
  const query = { ...h.anchor, startLine: 4, endLine: 4 };
  assert.equal((await h.store.list(query))[0]?.anchor.startLine, 4);
  h.repository.state.HEAD.commit = 'C';
  h.gitChange.fire();
  await until(async () => (await h.store.trackedDocuments())[0]?.gitCommit === 'C');
  assert.equal((await h.store.list(query))[0]?.anchor.startLine, 4);
  assert.deepEqual(h.errors, []);
});

test('外部文件删除保留笔记并标记待定位，释放后停止监听', async (t) => {
  const h = await fixture(t);
  await rm(h.file);
  h.watchers[0]!.deleted.fire();
  await until(async () => (await h.store.list(h.anchor))[0]?.locationStatus === 'detached');
  assert.equal((await h.store.list(h.anchor))[0]?.text, '跟随调用的位置');
  h.tracker.dispose();
  assert.ok(h.watchers.every((watcher) => watcher.disposed));
  assert.deepEqual(h.errors, []);
});

test('迟到的旧磁盘读取不会将已经跟随新编辑的笔记移回旧行号', async (t) => {
  const h = await fixture(t);
  let started = false;
  let resolveRead!: (bytes: Uint8Array) => void;
  t.mock.method(h.host.workspace.fs, 'readFile', () => {
    started = true;
    return new Promise<Uint8Array>((resolve) => { resolveRead = resolve; });
  });
  h.watchers[0]!.change.fire();
  await until(async () => started);
  const document = { uri: uri(h.key), isDirty: true, getText: () => 'new\n' + h.before };
  h.documents.push(document);
  h.change.fire({ document, contentChanges: [{}] });
  const query = { ...h.anchor, startLine: 3, endLine: 3 };
  await until(async () => (await h.store.list(query))[0]?.anchor.startLine === 3);
  resolveRead(new TextEncoder().encode(h.before));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal((await h.store.list(query))[0]?.anchor.startLine, 3);
  assert.deepEqual(h.errors, []);
});
