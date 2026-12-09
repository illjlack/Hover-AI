import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { trackAnchor } from './note-tracking.ts';

/** A file URI keeps identically named files in different workspace roots separate. */
export interface SelectionNoteAnchor {
  uri: string;
  startLine: number;
  endLine: number;
  /** UTF-16 offsets, 0-based; the end is exclusive, like vscode.Range. */
  startCharacter?: number;
  endCharacter?: number;
  code: string;
}

export interface SelectionNote {
  id: string;
  anchor: SelectionNoteAnchor;
  text: string;
  updatedAt: string;
  locationStatus?: 'attached' | 'detached';
  locationMessage?: string;
}

export interface SelectionNoteSnapshot {
  uri: string;
  text: string;
  gitCommit?: string;
}

export interface SelectionNotesStore {
  list(anchor: SelectionNoteAnchor): Promise<SelectionNote[]>;
  save(anchor: SelectionNoteAnchor, text: string, id?: string, snapshot?: SelectionNoteSnapshot): Promise<SelectionNote>;
  remove(id: string): Promise<void>;
  syncDocument(snapshot: SelectionNoteSnapshot): Promise<boolean>;
  trackedDocuments(): Promise<{ uri: string; gitCommit?: string }[]>;
}

interface NotesDatabase {
  version: 2;
  notes: SelectionNote[];
  documents: SelectionNoteSnapshot[];
  /** Original v1 bytes are kept only until the first successful v2 write. */
  legacyBytes?: Uint8Array;
}

export const SELECTION_NOTE_MAX_CHARS = 20_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) return false;
  try { new URL(value); return true; } catch { return false; }
}

function validCharacter(value: unknown): boolean {
  return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function validAnchor(value: unknown): value is SelectionNoteAnchor {
  if (!isRecord(value) || !validUri(value.uri)) return false;
  return typeof value.startLine === 'number' && Number.isSafeInteger(value.startLine) && value.startLine > 0
    && typeof value.endLine === 'number' && Number.isSafeInteger(value.endLine) && value.endLine >= value.startLine
    && validCharacter(value.startCharacter) && validCharacter(value.endCharacter)
    && !(value.startLine === value.endLine && typeof value.startCharacter === 'number'
      && typeof value.endCharacter === 'number' && value.endCharacter < value.startCharacter)
    && typeof value.code === 'string' && value.code.trim() !== '';
}

function anchorCopy(anchor: SelectionNoteAnchor): SelectionNoteAnchor {
  if (!validAnchor(anchor)) throw new Error('代码笔记的位置无效。');
  return {
    uri: anchor.uri, startLine: anchor.startLine, endLine: anchor.endLine, code: anchor.code,
    ...(anchor.startCharacter === undefined ? {} : { startCharacter: anchor.startCharacter }),
    ...(anchor.endCharacter === undefined ? {} : { endCharacter: anchor.endCharacter }),
  };
}

function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && value.length <= SELECTION_NOTE_MAX_CHARS;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function validNote(value: unknown): value is SelectionNote {
  return isRecord(value) && validId(value.id) && validAnchor(value.anchor) && validText(value.text)
    && typeof value.updatedAt === 'string' && Number.isFinite(Date.parse(value.updatedAt))
    && (value.locationStatus === undefined || value.locationStatus === 'attached' || value.locationStatus === 'detached')
    && (value.locationMessage === undefined || typeof value.locationMessage === 'string');
}

function validSnapshot(value: unknown): value is SelectionNoteSnapshot {
  return isRecord(value) && validUri(value.uri) && typeof value.text === 'string'
    && (value.gitCommit === undefined || (typeof value.gitCommit === 'string'
      && value.gitCommit.trim() !== '' && !value.gitCommit.includes('\0')));
}

function snapshotCopy(snapshot: SelectionNoteSnapshot): SelectionNoteSnapshot {
  if (!validSnapshot(snapshot)) throw new Error('代码笔记的源码快照无效。');
  return { uri: snapshot.uri, text: snapshot.text, ...(snapshot.gitCommit === undefined ? {} : { gitCommit: snapshot.gitCommit }) };
}

function clone(note: SelectionNote): SelectionNote {
  return {
    id: note.id, anchor: anchorCopy(note.anchor), text: note.text, updatedAt: note.updatedAt,
    ...(note.locationStatus === undefined ? {} : { locationStatus: note.locationStatus }),
    ...(note.locationMessage === undefined ? {} : { locationMessage: note.locationMessage }),
  };
}

function related(note: SelectionNote, target: SelectionNoteAnchor): boolean {
  return note.anchor.uri === target.uri && (note.locationStatus === 'detached'
    || (note.anchor.startLine <= target.endLine && target.startLine <= note.anchor.endLine));
}

/** Update all notes before accepting a new baseline; never apply the same edit twice. */
function applySnapshot(database: NotesDatabase, snapshot: SelectionNoteSnapshot): boolean {
  const index = database.documents.findIndex((document) => document.uri === snapshot.uri);
  const previous = database.documents[index];
  const gitCommit = snapshot.gitCommit ?? previous?.gitCommit;
  const next = { uri: snapshot.uri, text: snapshot.text, ...(gitCommit === undefined ? {} : { gitCommit }) };
  if (previous?.text === next.text && previous.gitCommit === next.gitCommit) return false;
  if (previous?.text !== next.text) {
    database.notes = database.notes.map((note) => {
      if (note.anchor.uri !== snapshot.uri) return note;
      const location = trackAnchor(note.anchor, previous?.text, next.text);
      return {
        ...note, anchor: anchorCopy(location.anchor), locationStatus: location.status,
        locationMessage: location.message,
      };
    });
  }
  if (index < 0) database.documents.push(next);
  else database.documents[index] = next;
  return true;
}

/** Local JSON storage; failed reads never replace an existing file with an empty database. */
export function createSelectionNotesStore(filePath: string): SelectionNotesStore {
  let pending: Promise<unknown> = Promise.resolve();
  function serial<T>(action: () => Promise<T>): Promise<T> {
    const task = pending.then(action);
    pending = task.catch(() => undefined);
    return task;
  }

  // VS Code windows may share globalStorage but have separate extension-host processes.
  async function withWriteLock<T>(action: () => Promise<T>): Promise<T> {
    await mkdir(dirname(filePath), { recursive: true });
    const lockPath = `${filePath}.lock`;
    const deadline = performance.now() + 2000;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    while (handle === undefined) {
      try {
        handle = await open(lockPath, 'wx', 0o600);
      } catch (error) {
        if (!isRecord(error) || error.code !== 'EEXIST') throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error('其他窗口正在保存代码笔记，请稍后重试；已有笔记未被覆盖。');
        await new Promise((resolve) => setTimeout(resolve, Math.min(25, remaining)));
      }
    }
    try {
      return await action();
    } finally {
      try { await handle.close(); }
      finally { await unlink(lockPath); }
    }
  }

  async function load(): Promise<NotesDatabase> {
    let original: Buffer;
    try {
      original = await readFile(filePath);
    } catch (error) {
      if (isRecord(error) && error.code === 'ENOENT') return { version: 2, notes: [], documents: [] };
      throw error;
    }
    let data: unknown;
    try { data = JSON.parse(original.toString('utf8')); } catch {
      throw new Error('代码笔记文件损坏，已保留原文件。');
    }
    if (!isRecord(data) || (data.version !== 1 && data.version !== 2)
      || !Array.isArray(data.notes) || !data.notes.every(validNote)
      || new Set(data.notes.map((note) => note.id)).size !== data.notes.length
      || (data.version === 2 && (!Array.isArray(data.documents) || !data.documents.every(validSnapshot)
        || new Set(data.documents.map((document) => document.uri)).size !== data.documents.length))) {
      throw new Error('代码笔记文件格式无效，已保留原文件。');
    }
    return {
      version: 2, notes: data.notes.map(clone),
      ...(data.version === 1 ? { legacyBytes: original } : {}),
      documents: data.version === 1 ? [] : (data.documents as SelectionNoteSnapshot[]).map(snapshotCopy),
    };
  }

  async function persist(database: NotesDatabase): Promise<void> {
    if (database.legacyBytes !== undefined) {
      await writeFile(`${filePath}.v1.bak`, database.legacyBytes, { mode: 0o600, flag: 'wx' }).catch((error: unknown) => {
        if (!isRecord(error) || error.code !== 'EEXIST') throw error;
      });
    }
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ version: 2, notes: database.notes, documents: database.documents }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, filePath);
    } finally {
      await unlink(temporary).catch((error: unknown) => {
        if (!isRecord(error) || error.code !== 'ENOENT') throw error;
      });
    }
  }

  return {
    async list(anchor) {
      const target = anchorCopy(anchor);
      return serial(async () => (await load()).notes.filter((note) => related(note, target))
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).map(clone));
    },
    async save(anchor, text, id, snapshot) {
      const target = anchorCopy(anchor);
      const source = snapshot === undefined ? undefined : snapshotCopy(snapshot);
      if (source !== undefined && source.uri !== target.uri) throw new Error('代码笔记和源码快照必须来自同一文件。');
      if (!validText(text)) throw new Error(`笔记内容不能为空，且不能超过 ${SELECTION_NOTE_MAX_CHARS} 个字符。`);
      if (id !== undefined && !validId(id)) throw new Error('代码笔记标识无效。');
      return serial(() => withWriteLock(async () => {
        const database = await load();
        const index = id === undefined ? -1 : database.notes.findIndex((note) => note.id === id);
        if (id !== undefined && index < 0) throw new Error('这条代码笔记已不存在，请重新选择代码。');
        if (index >= 0 && database.notes[index]?.anchor.uri !== target.uri) throw new Error('不能将已有笔记改绑到另一文件。');
        if (source !== undefined) applySnapshot(database, source);
        // An older UI may still send the original range after another window moved the note.
        const existing = database.notes[index];
        const note: SelectionNote = {
          ...existing, id: id ?? randomUUID(), anchor: existing?.anchor ?? target, text, updatedAt: new Date().toISOString(),
          locationStatus: existing?.locationStatus ?? 'attached',
        };
        if (index >= 0) database.notes[index] = note;
        else database.notes.push(note);
        await persist(database);
        return clone(note);
      }));
    },
    async remove(id) {
      if (!validId(id)) throw new Error('代码笔记标识无效。');
      return serial(() => withWriteLock(async () => {
        const database = await load();
        const remaining = database.notes.filter((note) => note.id !== id);
        if (remaining.length === database.notes.length) return;
        database.notes = remaining;
        const uris = new Set(remaining.map((note) => note.anchor.uri));
        database.documents = database.documents.filter((document) => uris.has(document.uri));
        await persist(database);
      }));
    },
    async syncDocument(snapshot) {
      const source = snapshotCopy(snapshot);
      return serial(() => withWriteLock(async () => {
        const database = await load();
        if (!database.notes.some((note) => note.anchor.uri === source.uri)) return false;
        if (!applySnapshot(database, source)) return false;
        await persist(database);
        return true;
      }));
    },
    async trackedDocuments() {
      return serial(async () => {
        const database = await load();
        const documents = new Map(database.documents.map((document) => [document.uri, document]));
        return [...new Set(database.notes.map((note) => note.anchor.uri))].map((uri) => {
          const gitCommit = documents.get(uri)?.gitCommit;
          return { uri, ...(gitCommit === undefined ? {} : { gitCommit }) };
        });
      });
    },
  };
}