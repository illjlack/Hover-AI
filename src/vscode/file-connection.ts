import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { defaultConfigPath } from '../core/credentials.ts';
import { readConnectionFile, type ConnectionFileResult } from '../core/connection-file.ts';
import type { HoverAiConfigSnapshot } from './config.ts';

/** Keep credentials tied to the same immutable snapshot as the destination and model. */
export class FileConnection {
  readonly path: string;
  private authoritative = false;
  private tokens = new WeakMap<HoverAiConfigSnapshot, string | null>();
  private watcher: FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private failure: string | undefined;

  constructor(path = defaultConfigPath(), previouslyManaged = false) {
    this.path = path;
    this.authoritative = previouslyManaged;
  }

  apply(base: HoverAiConfigSnapshot): HoverAiConfigSnapshot {
    const file = readConnectionFile(this.path);
    if (file.kind !== 'ready' && file.kind !== 'invalid' && !this.authoritative) return base;
    this.authoritative = true;
    const connection = file.kind === 'ready' ? file.connection : undefined;
    this.failure = file.kind === 'ready' ? undefined : file.reason;
    const noticeDetails = base.noticeDetails.filter((notice) => !['baseUrl', 'authMode', 'model', 'provider', 'openAiModel'].includes(notice.key));
    const baseUrl = connection?.baseUrl ?? 'http://gateway.example.invalid';
    const model = connection?.model ?? base.model;
    const config: HoverAiConfigSnapshot = {
      ...base, baseUrl, model, authMode: 'configFile',
      openAiModel: connection?.provider === 'openai' ? model : base.openAiModel,
      runtime: { ...base.runtime, baseUrl, model, provider: connection?.provider === 'openai' ? 'openai' : undefined },
      noticeDetails,
      notices: [...noticeDetails.map((notice) => `配置项 hoverAi.${notice.key} ${notice.reason}`),
        ...(this.failure === undefined ? [] : [this.failure + ' 请从面板右上角打开连接配置文件修正。'])],
    };
    this.tokens.set(config, connection?.token.trim() ? connection.token : null);
    return config;
  }

  tokenFor(config: HoverAiConfigSnapshot): { managed: boolean; token: string | null } {
    return { managed: this.tokens.has(config), token: this.tokens.get(config) ?? null };
  }

  read(): ConnectionFileResult { return readConnectionFile(this.path); }

  /** Watch the directory so editor saves by atomic rename continue to be observed. */
  observe(onChange: () => void, onFailure?: () => void): void {
    if (this.disposed) return;
    this.watcher?.close();
    try {
      this.watcher = watch(dirname(this.path), { persistent: false }, (_event, filename) => {
        if (filename !== null && filename.toString() !== basename(this.path)) return;
        if (this.timer !== undefined) clearTimeout(this.timer);
        this.timer = setTimeout(() => { this.timer = undefined; if (!this.disposed) onChange(); }, 150);
      });
      this.watcher.on('error', () => onFailure?.());
    } catch { onFailure?.(); }
  }

  dispose(): void {
    this.disposed = true;
    this.watcher?.close();
    if (this.timer !== undefined) clearTimeout(this.timer);
  }
}
