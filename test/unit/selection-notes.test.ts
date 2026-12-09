import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createSelectionNotesStore, SELECTION_NOTE_MAX_CHARS,
  type SelectionNoteAnchor,
} from '../../src/core/selection-notes.ts';

const anchor: SelectionNoteAnchor = {
  uri: 'file:///workspace/source/main.cpp', startLine: 10, endLine: 14, code: 'void main() {\n  start();\n}',
};

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'hover-ai-selection-notes-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'notes.json');
  return { directory, file, store: createSelectionNotesStore(file) };
}

test('笔记保存到磁盘，新实例能读回并保留准确选区和正文', async (t) => {
  const { file, directory, store } = await fixture(t);
  assert.deepEqual(await store.list(anchor), []);
  assert.deepEqual(await readdir(directory), [], '读取空库不创建文件');
  const saved = await store.save(anchor, '调用开始前先完成状态设置。');
  assert.match(saved.id, /^[0-9a-f-]{36}$/);
  assert.equal(saved.text, '调用开始前先完成状态设置。');
  assert.deepEqual(saved.anchor, anchor);
  assert.ok(Number.isFinite(Date.parse(saved.updatedAt)));
  assert.deepEqual(await createSelectionNotesStore(file).list(anchor), [saved]);
  assert.deepEqual(await readdir(directory), ['notes.json'], '原子写完成后没有残留临时文件');
});

test('按完整文件身份与相交选区关联，文件名相同的其它根不会混入', async (t) => {
  const { store } = await fixture(t);
  const saved = await store.save(anchor, '同文件的选区笔记');
  assert.deepEqual(await store.list({ ...anchor, startLine: 14, endLine: 18, code: 'different();' }), [saved]);
  assert.deepEqual(await store.list({ ...anchor, startLine: 3, endLine: 10, code: 'different();' }), [saved]);
  assert.deepEqual(await store.list({ ...anchor, startLine: 15, endLine: 18, code: 'different();' }), []);
  assert.deepEqual(await store.list({ ...anchor, uri: 'file:///another-root/source/main.cpp' }), []);
});

test('仅相同文本不直接关联到同文件另一位置，位置追踪交由全文同步', async (t) => {
  const { store } = await fixture(t);
  await store.save(anchor, '跟随这段代码的笔记');
  assert.deepEqual(await store.list({ ...anchor, startLine: 80, endLine: 84 }), [], '不能凭同文本把不同位置的笔记混入');
});

test('编辑保留笔记身份，删除结果持久化，未知编辑标识不隐式创建', async (t) => {
  const { store, file } = await fixture(t);
  const first = await store.save(anchor, '初稿');
  const edited = await store.save(first.anchor, '补充调用前提', first.id);
  assert.equal(edited.id, first.id);
  assert.deepEqual(await store.list(anchor), [edited]);
  await assert.rejects(store.save(anchor, '不存在的条目', randomUUID()), /不存在/);
  assert.deepEqual(await store.list(anchor), [edited]);
  await store.remove(first.id);
  assert.deepEqual(await createSelectionNotesStore(file).list(anchor), []);
  const bytes = await readFile(file, 'utf8');
  await store.remove(randomUUID());
  assert.equal(await readFile(file, 'utf8'), bytes, '删除不存在的条目不重写文件');
});

test('并发保存和删除顺序执行，不丢失已接受的笔记', async (t) => {
  const { store, file } = await fixture(t);
  const notes = await Promise.all(Array.from({ length: 24 }, (_, index) => store.save(anchor, `笔记 ${index}`)));
  assert.equal(new Set(notes.map((note) => note.id)).size, 24);
  assert.equal((await createSelectionNotesStore(file).list(anchor)).length, 24);
  const removed = notes.filter((_, index) => index % 2 === 0);
  await Promise.all(removed.map((note) => store.remove(note.id)));
  const remaining = await store.list(anchor);
  assert.equal(remaining.length, 12);
  assert.deepEqual(new Set(remaining.map((note) => note.id)), new Set(notes.filter((_, index) => index % 2 === 1).map((note) => note.id)));
});

test('读写返回独立副本，调用者修改不会污染保存内容', async (t) => {
  const { store } = await fixture(t);
  const selection = { ...anchor };
  const saving = store.save(selection, '原始笔记');
  selection.uri = 'file:///wrong.cpp';
  const saved = await saving;
  const stableId = saved.id;
  saved.anchor.uri = 'file:///changed.cpp';
  saved.text = '外部修改';
  const first = (await store.list(anchor))[0]!;
  assert.equal(first.id, stableId);
  assert.equal(first.anchor.uri, anchor.uri);
  assert.equal(first.text, '原始笔记');
  first.anchor.code = 'mutated();';
  assert.equal((await store.list(anchor))[0]?.anchor.code, anchor.code);
});

test('空白、超限文本和非法位置拒绝保存，合法上限和多行文本原样保留', async (t) => {
  const { store } = await fixture(t);
  for (const text of ['', ' \n\t', 'x'.repeat(SELECTION_NOTE_MAX_CHARS + 1)]) {
    await assert.rejects(store.save(anchor, text), /内容不能为空/);
  }
  for (const invalid of [
    { ...anchor, uri: 'main.cpp' }, { ...anchor, startLine: 0 }, { ...anchor, startLine: 1.5 },
    { ...anchor, endLine: 9 }, { ...anchor, code: '  ' },
    { ...anchor, startCharacter: -1 }, { ...anchor, endCharacter: 0.5 },
    { ...anchor, startLine: 10, endLine: 10, startCharacter: 8, endCharacter: 2 },
  ]) {
    await assert.rejects(store.save(invalid, '内容'), /位置无效/);
    await assert.rejects(store.list(invalid), /位置无效/);
  }
  await assert.rejects(store.save(anchor, '内容', 'untrusted-id'), /标识无效/);
  await assert.rejects(store.remove('untrusted-id'), /标识无效/);
  assert.deepEqual(await store.list(anchor), []);
  const maximum = await store.save(anchor, 'x'.repeat(SELECTION_NOTE_MAX_CHARS));
  assert.equal(maximum.text.length, SELECTION_NOTE_MAX_CHARS);
  const multiline = '  前提\n    细节\n';
  assert.equal((await store.save(anchor, multiline)).text, multiline);
});

test('损坏或格式错误的文件阻止读写且保留原字节，修正文件后队列仍可使用', async (t) => {
  const { store, file } = await fixture(t);
  const note = await store.save(anchor, '原记录');
  const invalidDocuments = [
    '{ broken json', JSON.stringify([]), JSON.stringify({ version: 2, notes: [] }),
    JSON.stringify({ version: 2, notes: [note], documents: [{ uri: anchor.uri, text: 1 }] }),
    JSON.stringify({ version: 2, notes: [note], documents: [{ uri: anchor.uri, text: '' }, { uri: anchor.uri, text: '' }] }),
    JSON.stringify({ version: 2, notes: [{ ...note, locationStatus: 'unknown' }], documents: [] }),
    JSON.stringify({ version: 1, notes: [{ ...note, text: '' }] }),
    JSON.stringify({ version: 1, notes: [{ ...note, anchor: { ...anchor, endLine: -1 } }] }),
    JSON.stringify({ version: 1, notes: [{ ...note, updatedAt: 'never' }] }),
    JSON.stringify({ version: 1, notes: [note, note] }),
  ];
  for (const bytes of invalidDocuments) {
    await writeFile(file, bytes);
    await assert.rejects(store.list(anchor), /文件.*(损坏|格式无效)/);
    await assert.rejects(store.save(anchor, '不能覆盖原文件'), /文件.*(损坏|格式无效)/);
    await assert.rejects(store.remove(note.id), /文件.*(损坏|格式无效)/);
    await assert.rejects(store.syncDocument({ uri: anchor.uri, text: '' }), /文件.*(损坏|格式无效)/);
    await assert.rejects(store.trackedDocuments(), /文件.*(损坏|格式无效)/);
    assert.equal(await readFile(file, 'utf8'), bytes);
  }
  await writeFile(file, JSON.stringify({ version: 1, notes: [note] }));
  assert.equal((await store.save(anchor, '修正后仍可保存')).text, '修正后仍可保存');
  assert.equal((await store.list(anchor)).length, 2);
});

test('父目录按需建立，读取错误不作为空库吞掉', async (t) => {
  const { file, directory } = await fixture(t);
  const nested = createSelectionNotesStore(join(directory, 'deep', 'nested', 'notes.json'));
  const saved = await nested.save(anchor, '深层目录');
  assert.deepEqual(await nested.list(anchor), [saved]);
  await writeFile(file, 'a regular file');
  const unusable = createSelectionNotesStore(join(file, 'notes.json'));
  await assert.rejects(unusable.list(anchor));
  await assert.rejects(unusable.save(anchor, '不会覆盖普通文件'));
  assert.equal(await readFile(file, 'utf8'), 'a regular file');
});

test('独立窗口实例并发写入同一文件不丢失笔记，删除与保存共同受锁保护', async (t) => {
  const { store, file, directory } = await fixture(t);
  const otherWindow = createSelectionNotesStore(file);
  const notes = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    (index % 2 ? store : otherWindow).save(anchor, `窗口笔记 ${index}`)));
  assert.equal((await createSelectionNotesStore(file).list(anchor)).length, 20);
  await Promise.all([
    store.remove(notes[0]!.id), otherWindow.save(anchor, '另一窗口追加'),
    otherWindow.remove(notes[1]!.id), store.save(anchor, '本窗口追加'),
  ]);
  const remaining = await otherWindow.list(anchor);
  assert.equal(remaining.length, 20);
  assert.ok(!remaining.some((note) => note.id === notes[0]!.id || note.id === notes[1]!.id));
  assert.deepEqual(await readdir(directory), ['notes.json']);
});

test('未知写锁超时后保留原锁和数据，释放锁后可重试', async (t) => {
  const { store, file } = await fixture(t);
  const original = await store.save(anchor, '原笔记');
  const bytes = await readFile(file, 'utf8');
  await writeFile(`${file}.lock`, 'another window owns this lock');
  await assert.rejects(store.save(anchor, '不能越过写锁'), /其他窗口正在保存/);
  await assert.rejects(store.remove(original.id), /其他窗口正在保存/);
  assert.equal(await readFile(file, 'utf8'), bytes);
  assert.equal(await readFile(`${file}.lock`, 'utf8'), 'another window owns this lock');
  await rm(`${file}.lock`);
  await store.save(anchor, '释放后保存成功');
  assert.equal((await store.list(anchor)).length, 2);
});

const trackedSource = [
  '// heading',
  'int first = 1;',
  'void run() {',
  '  start();',
  '}',
  'void finish() {',
  '  stop();',
  '}',
].join('\n');
const runAnchor: SelectionNoteAnchor = {
  uri: anchor.uri, startLine: 3, endLine: 5, code: 'void run() {\n  start();\n}',
};
const finishAnchor: SelectionNoteAnchor = {
  uri: anchor.uri, startLine: 6, endLine: 8, code: 'void finish() {\n  stop();\n}',
};
const broadAnchor: SelectionNoteAnchor = { ...runAnchor, startLine: 1, endLine: 100, code: trackedSource };

test('v1笔记原样读取，首次源码同步升级v2并重新定位，不丢正文和身份', async (t) => {
  const { store, file } = await fixture(t);
  const legacy = {
    id: randomUUID(), anchor: { ...runAnchor, startLine: 80, endLine: 82 },
    text: '旧版保存的理解', updatedAt: '2026-12-03T06:00:00Z',
  };
  const original = JSON.stringify({ version: 1, notes: [legacy] });
  await writeFile(file, original);
  assert.deepEqual(await store.trackedDocuments(), [{ uri: runAnchor.uri }]);
  assert.equal(await readFile(file, 'utf8'), original, '只读不会改写旧文件');
  assert.equal(await store.syncDocument({ uri: runAnchor.uri, text: trackedSource, gitCommit: 'commit-1' }), true);
  const [note] = await store.list(broadAnchor);
  assert.equal(note?.id, legacy.id);
  assert.equal(note?.text, legacy.text);
  assert.equal(note?.updatedAt, legacy.updatedAt);
  assert.equal(note?.locationStatus, 'attached');
  assert.equal(note?.anchor.startLine, 3);
  const disk = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(disk.version, 2);
  assert.equal(disk.notes.length, 1);
  assert.equal(await readFile(`${file}.v1.bak`, 'utf8'), original, '迁移备份保留v1原字节');
  await store.save(note!.anchor, '迁移后编辑', note!.id);
  assert.equal(await readFile(`${file}.v1.bak`, 'utf8'), original, '后续写入不覆盖旧版备份');
  assert.deepEqual(disk.documents, [{ uri: runAnchor.uri, text: trackedSource, gitCommit: 'commit-1' }]);
});

test('保存首条笔记建立全文基线，保留精确列，读取结果不可改动基线', async (t) => {
  const { store, file } = await fixture(t);
  const exact = { ...runAnchor, startCharacter: 0, endCharacter: 1 };
  const source = { uri: exact.uri, text: trackedSource, gitCommit: 'commit-1' };
  const saving = store.save(exact, '精确范围笔记', undefined, source);
  source.text = '调用方后改的内容';
  const saved = await saving;
  assert.deepEqual(saved.anchor, exact);
  assert.equal(saved.locationStatus, 'attached');
  assert.deepEqual((await createSelectionNotesStore(file).list(exact))[0]?.anchor, exact);
  const documents = await store.trackedDocuments();
  assert.deepEqual(documents, [{ uri: exact.uri, gitCommit: 'commit-1' }]);
  documents[0]!.uri = 'file:///changed.cpp';
  assert.deepEqual(await store.trackedDocuments(), [{ uri: exact.uri, gitCommit: 'commit-1' }]);
  const disk = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(disk.documents[0].text, trackedSource);
  await assert.rejects(store.save(exact, '错误快照', undefined, { uri: 'file:///different.cpp', text: trackedSource }), /同一文件/);
});

test('全文编辑一次更新所有对应笔记，保留id和正文时间，其它文件不变', async (t) => {
  const { store } = await fixture(t);
  const first = await store.save(runAnchor, '启动流程', undefined, { uri: runAnchor.uri, text: trackedSource, gitCommit: 'commit-1' });
  const second = await store.save(finishAnchor, '收尾流程', undefined, { uri: runAnchor.uri, text: trackedSource });
  const other = await store.save({ ...runAnchor, uri: 'file:///other/main.cpp' }, '其它文件');
  const after = '// inserted\n' + trackedSource;
  assert.equal(await store.syncDocument({ uri: runAnchor.uri, text: after }), true);
  const notes = await store.list(broadAnchor);
  const moved = new Map(notes.map((note) => [note.id, note]));
  assert.equal(moved.get(first.id)?.anchor.startLine, 4);
  assert.equal(moved.get(first.id)?.anchor.endLine, 6);
  assert.equal(moved.get(second.id)?.anchor.startLine, 7);
  assert.equal(moved.get(second.id)?.anchor.endLine, 9);
  assert.equal(moved.get(first.id)?.updatedAt, first.updatedAt);
  assert.equal(moved.get(second.id)?.updatedAt, second.updatedAt);
  assert.equal(moved.get(first.id)?.text, '启动流程');
  assert.deepEqual(await store.list(other.anchor), [other]);
  assert.deepEqual(await store.trackedDocuments(), [
    { uri: runAnchor.uri, gitCommit: 'commit-1' }, { uri: other.anchor.uri },
  ]);
});

test('新提交内容不变也更新提交记录，同一快照重复同步不漂移、不重写', async (t) => {
  const { store, file } = await fixture(t);
  const first = await store.save(runAnchor, '保持身份', undefined, { uri: runAnchor.uri, text: trackedSource, gitCommit: 'commit-1' });
  const after = '// inserted\n' + trackedSource;
  assert.equal(await store.syncDocument({ uri: runAnchor.uri, text: after, gitCommit: 'commit-2' }), true);
  assert.equal(await store.syncDocument({ uri: runAnchor.uri, text: after, gitCommit: 'commit-3' }), true);
  const [moved] = await store.list(broadAnchor);
  assert.equal(moved?.id, first.id);
  assert.equal(moved?.anchor.startLine, 4);
  assert.equal(moved?.updatedAt, first.updatedAt);
  assert.deepEqual(await store.trackedDocuments(), [{ uri: runAnchor.uri, gitCommit: 'commit-3' }]);
  const bytes = await readFile(file, 'utf8');
  assert.equal(await store.syncDocument({ uri: runAnchor.uri, text: after, gitCommit: 'commit-3' }), false);
  assert.equal(await store.syncDocument({ uri: runAnchor.uri, text: after }), false, '缺省commit不抹去已知HEAD');
  assert.equal(await readFile(file, 'utf8'), bytes);
  assert.equal((await store.list(broadAnchor))[0]?.anchor.startLine, 4);
});

test('删除被注释代码时保留笔记并标记待定位，不当成新代码上的附着笔记', async (t) => {
  const { store, file } = await fixture(t);
  const original = await store.save(runAnchor, '不能丢失的理解', undefined, { uri: runAnchor.uri, text: trackedSource });
  const after = '// heading\nint first = 1;\nvoid finish() {\n  stop();\n}';
  await store.syncDocument({ uri: runAnchor.uri, text: after, gitCommit: 'after-delete' });
  const [detached] = await store.list({ ...runAnchor, startLine: 1, endLine: 1, code: '// heading' });
  assert.equal(detached?.id, original.id);
  assert.equal(detached?.text, original.text);
  assert.equal(detached?.updatedAt, original.updatedAt);
  assert.equal(detached?.locationStatus, 'detached');
  assert.ok(detached?.locationMessage);
  assert.deepEqual(await store.list({ ...broadAnchor, uri: 'file:///other/main.cpp' }), []);
  const reopened = createSelectionNotesStore(file);
  assert.equal((await reopened.list(broadAnchor))[0]?.locationStatus, 'detached');
  const edited = await reopened.save(original.anchor, '编辑待定位笔记的正文', original.id);
  assert.equal(edited.locationStatus, 'detached', '编辑正文不能擅自附回旧行号');
});

test('旧界面编辑正文保留DB已追踪的位置，保存新快照会先迁移原有笔记', async (t) => {
  const { store } = await fixture(t);
  const original = await store.save(runAnchor, '初稿', undefined, { uri: runAnchor.uri, text: trackedSource });
  const after = '// inserted\n' + trackedSource;
  const edited = await store.save(original.anchor, '旧界面提交的正文', original.id, { uri: runAnchor.uri, text: after });
  assert.equal(edited.id, original.id);
  assert.equal(edited.anchor.startLine, 4);
  const stale = await store.save(original.anchor, '再次编辑', original.id);
  assert.equal(stale.anchor.startLine, 4);
  const newAnchor = { ...finishAnchor, startLine: 8, endLine: 10 };
  const newer = '// another\n' + after;
  const fresh = await store.save(newAnchor, '新位置新笔记', undefined, { uri: runAnchor.uri, text: newer });
  assert.equal(fresh.anchor.startLine, 8);
  assert.equal((await store.list(broadAnchor)).find((note) => note.id === original.id)?.anchor.startLine, 5);
});

test('只追踪有笔记的文件，删除最后一条后清理全文快照', async (t) => {
  const { store, file } = await fixture(t);
  assert.equal(await store.syncDocument({ uri: runAnchor.uri, text: trackedSource }), false);
  await assert.rejects(readFile(file, 'utf8'), /ENOENT/);
  const note = await store.save(runAnchor, '唯一笔记', undefined, { uri: runAnchor.uri, text: trackedSource, gitCommit: 'commit-1' });
  await store.remove(note.id);
  assert.deepEqual(await store.trackedDocuments(), []);
  const disk = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(disk.documents, []);
  assert.equal(await store.syncDocument({ uri: runAnchor.uri, text: '// new\n' + trackedSource }), false);
});

test('多窗口同步与新增共用写锁，重复更新不会丢笔记或移动两次', async (t) => {
  const { store, file } = await fixture(t);
  const original = await store.save(runAnchor, '第一窗口笔记', undefined, { uri: runAnchor.uri, text: trackedSource });
  const otherWindow = createSelectionNotesStore(file);
  const after = '// inserted\n' + trackedSource;
  const nextAnchor = { ...finishAnchor, startLine: 7, endLine: 9 };
  const [, created] = await Promise.all([
    store.syncDocument({ uri: runAnchor.uri, text: after, gitCommit: 'commit-2' }),
    otherWindow.save(nextAnchor, '第二窗口笔记', undefined, { uri: runAnchor.uri, text: after, gitCommit: 'commit-2' }),
  ]);
  await Promise.all(Array.from({ length: 8 }, (_, index) => (index % 2 ? store : otherWindow)
    .syncDocument({ uri: runAnchor.uri, text: after, gitCommit: 'commit-2' })));
  const notes = await createSelectionNotesStore(file).list(broadAnchor);
  assert.equal(notes.length, 2);
  assert.equal(notes.find((note) => note.id === original.id)?.anchor.startLine, 4);
  assert.equal(notes.find((note) => note.id === created.id)?.anchor.startLine, 7);
  assert.deepEqual(await store.trackedDocuments(), [{ uri: runAnchor.uri, gitCommit: 'commit-2' }]);
});
test('已有v1备份不覆盖，迁移前验证失败不会生成备份', async (t) => {
  const { store, file } = await fixture(t);
  await writeFile(file, '{ invalid json');
  await assert.rejects(store.save(runAnchor, '不可覆盖'), /损坏/);
  await assert.rejects(readFile(`${file}.v1.bak`), /ENOENT/);
  const legacy = { id: randomUUID(), anchor: runAnchor, text: '原笔记', updatedAt: '2026-12-03T06:00:00Z' };
  await writeFile(file, JSON.stringify({ version: 1, notes: [legacy] }));
  await writeFile(`${file}.v1.bak`, 'earlier backup bytes');
  await store.syncDocument({ uri: runAnchor.uri, text: trackedSource });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).version, 2);
  assert.equal(await readFile(`${file}.v1.bak`, 'utf8'), 'earlier backup bytes');
});
