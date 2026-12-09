import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SelectionNotesStore } from '../core/selection-notes.ts';

interface GitRepository {
  rootUri: vscode.Uri;
  state: { HEAD?: { commit?: string }; onDidChange: vscode.Event<void> };
}
interface GitApi {
  repositories: readonly GitRepository[];
  onDidOpenRepository: vscode.Event<GitRepository>;
  onDidCloseRepository?: vscode.Event<GitRepository>;
}
interface GitExports { getAPI(version: 1): GitApi }

export interface NoteTracker extends vscode.Disposable {
  refresh(): Promise<void>;
}
export interface NoteTrackingDeps {
  store: SelectionNotesStore;
  log(event: string, data?: Record<string, unknown>): void;
  onUpdated?(uri: string): void | Promise<void>;
  debounceMs?: number;
}

/** Observe only files which have notes; never scan or poll the whole workspace. */
export function startNoteTracking(deps: NoteTrackingDeps, host: typeof vscode = vscode): NoteTracker {
  let disposed = false;
  const subscriptions: vscode.Disposable[] = [];
  const watchers = new Map<string, vscode.FileSystemWatcher>();
  const repositories = new Map<GitRepository, { head: string | undefined; subscription: vscode.Disposable }>();
  const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; text?: string; gitCommit?: string }>();
  const revisions = new Map<string, number>();
  let tracked = new Set<string>();
  let refreshing: Promise<void> = Promise.resolve();

  function fail(error: unknown): void {
    deps.log('notes.tracking.failed', { error: error instanceof Error ? error.message : String(error) });
  }
  function within(uri: vscode.Uri, root: vscode.Uri): boolean {
    let filePath = uri.fsPath;
    let rootPath = root.fsPath;
    try { filePath = realpathSync.native(filePath); } catch { /* A deleted file still has an identity. */ }
    try { rootPath = realpathSync.native(rootPath); } catch { /* Use the declared Git root. */ }
    const relative = path.relative(rootPath, filePath);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }
  function headFor(uri: vscode.Uri): string | undefined {
    return [...repositories.keys()].filter((repository) => within(uri, repository.rootUri))
      .sort((a, b) => b.rootUri.fsPath.length - a.rootUri.fsPath.length)[0]?.state.HEAD?.commit;
  }
  async function synchronize(uriString: string, text?: string, gitCommit?: string, revision = revisions.get(uriString)): Promise<void> {
    if (disposed || !tracked.has(uriString)) return;
    const uri = host.Uri.parse(uriString);
    if (uri.scheme !== 'file') return;
    if (text === undefined) {
      const dirty = host.workspace.textDocuments?.find((document) => document.uri.toString() === uriString && document.isDirty);
      if (dirty !== undefined) text = dirty.getText();
      else {
        try { text = new TextDecoder().decode(await host.workspace.fs.readFile(uri)); }
        catch (error) {
          if ((error as { code?: string }).code === 'FileNotFound' || (error as { code?: string }).code === 'ENOENT') text = '';
          else throw error;
        }
      }
    }
    if (disposed || revision !== revisions.get(uriString)) return;
    const changed = await deps.store.syncDocument({ uri: uriString, text, gitCommit: gitCommit ?? headFor(uri) });
    if (changed && !disposed) await deps.onUpdated?.(uriString);
  }
  function schedule(uri: vscode.Uri, text?: string, gitCommit?: string): void {
    const key = uri.toString();
    if (disposed || uri.scheme !== 'file' || !tracked.has(key)) return;
    const revision = (revisions.get(key) ?? 0) + 1;
    revisions.set(key, revision);
    const previous = pending.get(key);
    if (previous !== undefined) clearTimeout(previous.timer);
    const next = { text, gitCommit: gitCommit ?? previous?.gitCommit, timer: setTimeout(() => {
      pending.delete(key);
      void synchronize(key, next.text, next.gitCommit, revision).catch(fail);
    }, deps.debounceMs ?? 250) };
    pending.set(key, next);
  }
  function observeRepository(repository: GitRepository): void {
    if (disposed || repositories.has(repository)) return;
    const entry = { head: repository.state.HEAD?.commit, subscription: repository.state.onDidChange(() => {
      const commit = repository.state.HEAD?.commit;
      if (entry.head === commit) return;
      entry.head = commit;
      for (const key of tracked) {
        const uri = host.Uri.parse(key);
        if (within(uri, repository.rootUri)) schedule(uri, undefined, commit);
      }
    }) };
    repositories.set(repository, entry);
    for (const key of tracked) {
      const uri = host.Uri.parse(key);
      if (within(uri, repository.rootUri)) schedule(uri, undefined, entry.head);
    }
  }
  const tracker: NoteTracker = {
    refresh() {
      const task = refreshing.then(async () => {
        if (disposed) return;
        const documents = await deps.store.trackedDocuments();
        if (disposed) return;
        tracked = new Set(documents.map((document) => document.uri));
        for (const [key, watcher] of watchers) {
          if (!tracked.has(key)) { watcher.dispose(); watchers.delete(key); }
        }
        for (const key of tracked) {
          const uri = host.Uri.parse(key);
          if (uri.scheme !== 'file') continue;
          if (!watchers.has(key) && typeof host.workspace.createFileSystemWatcher === 'function') {
            // Escape glob metacharacters in an actual filename.
            const basename = path.basename(uri.fsPath).replace(/[?*\[\]{}]/g, (character) => '[' + character + ']');
            const watcher = host.workspace.createFileSystemWatcher(new host.RelativePattern(path.dirname(uri.fsPath), basename));
            watcher.onDidChange(() => schedule(uri));
            watcher.onDidCreate(() => schedule(uri));
            watcher.onDidDelete(() => schedule(uri));
            watchers.set(key, watcher);
          }
          const previous = pending.get(key);
          if (previous !== undefined) { clearTimeout(previous.timer); pending.delete(key); }
          const revision = (revisions.get(key) ?? 0) + 1;
          revisions.set(key, revision);
          await synchronize(key, undefined, undefined, revision);
        }
      });
      refreshing = task.catch(fail);
      return task;
    },
    dispose() {
      disposed = true;
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
      for (const watcher of watchers.values()) watcher.dispose();
      watchers.clear();
      for (const entry of repositories.values()) entry.subscription.dispose();
      repositories.clear();
      for (const subscription of subscriptions) subscription.dispose();
    },
  };
  function scheduleDocument(document: vscode.TextDocument): void {
    if (!disposed && document.uri.scheme === 'file' && tracked.has(document.uri.toString())) {
      schedule(document.uri, document.getText());
    }
  }
  if (typeof host.workspace.onDidChangeTextDocument === 'function') subscriptions.push(host.workspace.onDidChangeTextDocument((event) => {
    if (event.contentChanges.length) scheduleDocument(event.document);
  }));
  if (typeof host.workspace.onDidOpenTextDocument === 'function') subscriptions.push(host.workspace.onDidOpenTextDocument(scheduleDocument));
  if (typeof host.workspace.onDidSaveTextDocument === 'function') subscriptions.push(host.workspace.onDidSaveTextDocument(scheduleDocument));
  void tracker.refresh().catch(fail);
  void (async () => {
    const extension = host.extensions?.getExtension<GitExports>('vscode.git');
    if (extension === undefined) return;
    const api = extension.isActive ? extension.exports.getAPI(1) : (await extension.activate()).getAPI(1);
    if (disposed) return;
    for (const repository of api.repositories) observeRepository(repository);
    subscriptions.push(api.onDidOpenRepository(observeRepository));
    if (api.onDidCloseRepository !== undefined) subscriptions.push(api.onDidCloseRepository((repository) => {
      repositories.get(repository)?.subscription.dispose();
      repositories.delete(repository);
    }));
    await tracker.refresh();
  })().catch(fail);
  return tracker;
}
