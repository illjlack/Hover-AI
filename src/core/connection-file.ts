import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, type Stats } from 'node:fs';
import { chmod, link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { defaultConfigPath } from './credentials.ts';

export interface ConnectionFile {
  provider: 'gateway' | 'openai';
  baseUrl: string;
  model: string;
  token: string;
  upstreamUrl?: string;
}

export type ConnectionFileResult = { kind: 'ready'; connection: ConnectionFile }
  | { kind: 'missing' | 'legacy' | 'invalid'; reason: string };

type FileFailure = { kind: 'missing'; reason: string } | { kind: 'invalid'; reason: string };
type ParsedFile = { kind: 'ready'; connection: ConnectionFile; raw: string; data: Record<string, unknown> }
  | { kind: 'legacy'; reason: string; raw: string; data: Record<string, unknown> }
  | FileFailure;

const REASON = {
  missing: 'AI 连接配置文件不存在。',
  path: 'AI 连接配置必须使用可信的本机绝对路径。',
  permissions: 'AI 连接配置必须是当前用户拥有的普通文件，权限为 600。',
  unreadable: '无法读取 AI 连接配置文件。',
  json: 'AI 连接配置不是有效的 JSON 对象。',
  schema: 'AI 连接配置字段不完整或无效。',
  legacy: '检测到旧版 AI 令牌配置，需要补齐连接类型、地址和模型。',
  large: 'AI 连接配置文件过大。',
} as const;

const MAX_FILE_BYTES = 1_048_576;
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function own(data: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(data, key);
}
function trustedPath(path: string): boolean {
  return typeof path === 'string' && isAbsolute(path) && !path.includes('\0');
}
function secureFile(stat: Stats): boolean {
  return stat.isFile() && (process.platform === 'win32'
    || ((stat.mode & 0o777) === 0o600 && (process.getuid === undefined || stat.uid === process.getuid())));
}
function safeUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value === '' || value.trim() !== value || value.includes('#')
    || /[\u0000-\u0020\u007f\\]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== ''
      && url.username === '' && url.password === '' && !/^[a-z]+:\/\/[^/?#]*@/i.test(value);
  } catch { return false; }
}
function token(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 65_536 && !/[\u0000-\u001f\u007f]/.test(value);
}
function connectionOf(data: Record<string, unknown>): ConnectionFile | undefined {
  if ((data.provider !== 'gateway' && data.provider !== 'openai') || !safeUrl(data.baseUrl)
    || typeof data.model !== 'string' || data.model.trim() !== data.model || data.model === '' || data.model.length > 256
    || /[\u0000-\u001f\u007f]/.test(data.model) || !token(data.token)
    || (own(data, 'upstreamUrl') && !safeUrl(data.upstreamUrl))) return undefined;
  return { provider: data.provider, baseUrl: data.baseUrl, model: data.model, token: data.token,
    ...(typeof data.upstreamUrl === 'string' ? { upstreamUrl: data.upstreamUrl } : {}) };
}

/** Never expose OS/JSON errors: their messages can contain file contents, URLs, or credential fragments. */
function privateContents(path: string): { kind: 'read'; raw: string } | FileFailure {
  if (!trustedPath(path)) return { kind: 'invalid', reason: REASON.path };
  let descriptor: number | undefined;
  try {
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink() || !secureFile(metadata)) return { kind: 'invalid', reason: REASON.permissions };
    descriptor = openSync(path, constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW));
    const actual = fstatSync(descriptor);
    if (!secureFile(actual)) return { kind: 'invalid', reason: REASON.permissions };
    if (actual.size > MAX_FILE_BYTES) return { kind: 'invalid', reason: REASON.large };
    const raw = readFileSync(descriptor, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_FILE_BYTES) return { kind: 'invalid', reason: REASON.large };
    return { kind: 'read', raw };
  } catch (error) {
    return record(error) && error.code === 'ENOENT'
      ? { kind: 'missing', reason: REASON.missing } : { kind: 'invalid', reason: REASON.unreadable };
  } finally {
    if (descriptor !== undefined) { try { closeSync(descriptor); } catch { /* Never leak cleanup errors. */ } }
  }
}

function readParsed(path: string): ParsedFile {
  const input = privateContents(path);
  if (input.kind !== 'read') return input;
  let data: unknown;
  try { data = JSON.parse(input.raw); } catch { return { kind: 'invalid', reason: REASON.json }; }
  if (!record(data)) return { kind: 'invalid', reason: REASON.json };
  if (own(data, 'provider') && own(data, 'baseUrl') && own(data, 'model')) {
    const connection = connectionOf(data);
    return connection === undefined ? { kind: 'invalid', reason: REASON.schema }
      : { kind: 'ready', connection, raw: input.raw, data };
  }
  // A partially edited new schema must not be silently overwritten as a legacy credentials file.
  if (own(data, 'provider') || own(data, 'model') || (!own(data, 'token') && !own(data, 'baseUrl'))
    || (own(data, 'token') && !token(data.token)) || (own(data, 'baseUrl') && !safeUrl(data.baseUrl))) {
    return { kind: 'invalid', reason: REASON.schema };
  }
  return { kind: 'legacy', reason: REASON.legacy, raw: input.raw, data };
}

/** path is a trusted caller override (for example a test fixture); do not pass a workspace setting here. */
export function readConnectionFile(path: string = defaultConfigPath()): ConnectionFileResult {
  const result = readParsed(path);
  return result.kind === 'ready' ? { kind: 'ready', connection: { ...result.connection } }
    : { kind: result.kind, reason: result.reason };
}

class SafeConnectionError extends Error {}
function fail(message: string): never { throw new SafeConnectionError(message); }
function errorCode(error: unknown): unknown { return record(error) ? error.code : undefined; }

async function writePrivate(path: string, content: string): Promise<void> {
  const handle = await open(path, 'wx', 0o600);
  try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
  finally { await handle.close(); }
}

async function prepareDirectory(path: string): Promise<void> {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const metadata = await lstat(directory);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()
    || (process.platform !== 'win32' && process.getuid !== undefined && metadata.uid !== process.getuid())) {
    fail('AI 连接配置目录必须由当前用户拥有。');
  }
  if (process.platform !== 'win32') await chmod(directory, 0o700);
}

async function withLock(path: string, action: () => Promise<void>): Promise<void> {
  const lockPath = `${path}.lock`;
  const deadline = performance.now() + 2000;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  while (handle === undefined) {
    try { handle = await open(lockPath, 'wx', 0o600); }
    catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      if (performance.now() >= deadline) fail('其它窗口正在更新 AI 连接配置，请稍后重试。');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try { await action(); }
  finally {
    try { await handle.close(); } finally { await unlink(lockPath).catch(() => undefined); }
  }
}

/** Create a private, complete file or migrate a valid legacy file; a complete/invalid file is never rewritten. */
export async function ensureConnectionFile(seed: ConnectionFile, path: string = defaultConfigPath()): Promise<void> {
  const initial = record(seed) ? connectionOf(seed as unknown as Record<string, unknown>) : undefined;
  if (initial === undefined) fail('初始 AI 连接配置无效。');
  if (!trustedPath(path)) fail(REASON.path);
  try {
    await prepareDirectory(path);
    await withLock(path, async () => {
      const current = readParsed(path);
      if (current.kind === 'ready') return;
      if (current.kind === 'invalid') fail(current.reason);
      let content: string;
      if (current.kind === 'legacy') {
        const migrated = { ...current.data, ...initial,
          baseUrl: current.data.baseUrl ?? initial.baseUrl, token: current.data.token ?? initial.token,
          ...(own(current.data, 'upstreamUrl') ? { upstreamUrl: current.data.upstreamUrl } : {}) };
        if (connectionOf(migrated) === undefined) fail(REASON.schema);
        const backupPath = `${path}.legacy.bak`;
        try { await writePrivate(backupPath, current.raw); }
        catch (error) {
          if (errorCode(error) !== 'EEXIST') throw error;
          const backup = privateContents(backupPath);
          if (backup.kind !== 'read' || backup.raw !== current.raw) fail('旧版 AI 配置备份已存在且内容不同，已保留原文件。');
        }
        content = `${JSON.stringify(migrated, null, 2)}\n`;
      } else content = `${JSON.stringify(initial, null, 2)}\n`;
      const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
      try {
        await writePrivate(temporary, content);
        if (current.kind === 'missing') {
          // link is an atomic no-replace publication; readers never see a half-written JSON file.
          try { await link(temporary, path); }
          catch (error) {
            if (errorCode(error) !== 'EEXIST') throw error;
            if (readParsed(path).kind !== 'ready') fail('AI 连接配置在创建时发生变化，请重试。');
          }
        } else {
          const latest = privateContents(path);
          if (latest.kind !== 'read' || latest.raw !== current.raw) fail('AI 连接配置在迁移时发生变化，请重试。');
          await rename(temporary, path);
        }
      } finally { await unlink(temporary).catch(() => undefined); }
    });
  } catch (error) {
    if (error instanceof SafeConnectionError) throw error;
    fail('无法创建或迁移 AI 连接配置，已有文件未被主动覆盖。');
  }
}
