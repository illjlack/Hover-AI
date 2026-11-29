/**
 * 凭据解析。
 *
 * 背景（见 docs/design/05-engineering.md 0.1）：实测扩展宿主环境里
 * ANTHROPIC_AUTH_TOKEN 和 ANTHROPIC_BASE_URL 都是 absent，所以不能只靠
 * 环境变量。CLI 场景下环境变量通常有，扩展里要靠 SecretStorage 或配置文件。
 *
 * 解析顺序：显式参数 → 环境变量 → 配置文件 → 报错提示怎么配。
 */

import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Credentials {
  baseUrl: string;
  token: string;
  /** 令牌来源，用于日志与诊断，不含令牌本身 */
  source: 'arg' | 'env' | 'file';
}

export interface CredentialOverrides {
  baseUrl?: string;
  token?: string;
  /** 覆盖默认配置文件路径，测试用 */
  configPath?: string;
}

/** 默认配置文件路径。权限必须是 0600，否则拒绝读取。 */
export function defaultConfigPath(): string {
  return join(homedir(), '.config', 'hover-ai', 'config.json');
}

/** 配置文件不可用的机器可读类别（扩展侧日志只记它，不记 `message`，见 {@link readConfigFileToken}）。 */
export type ConfigFileFailure = 'missing' | 'unreadable' | 'permissions' | 'invalid-json' | 'no-token';

export class CredentialError extends Error {
  /**
   * 失败类别。人类可读的 `message` 只适合 CLI 直接打印；扩展侧要写日志时必须用
   * 这个类别——见 {@link readConfigFileToken} 的安全说明。
   */
  readonly reason: ConfigFileFailure | undefined;

  constructor(message: string, reason?: ConfigFileFailure) {
    super(message);
    this.name = 'CredentialError';
    this.reason = reason;
  }
}

interface FileConfig {
  baseUrl?: string;
  token?: string;
}

/** 读取配置文件，顺带检查权限位。 */
function readConfigFile(path: string): FileConfig {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new CredentialError(`凭据配置文件不存在：${path}`, 'missing');
    }
    throw new CredentialError(`无法读取凭据配置文件 ${path}：${(err as Error).message}`, 'unreadable');
  }

  // 权限检查：只允许属主读写。Windows 上 statSync 的 mode 不可靠，跳过。
  if (process.platform !== 'win32') {
    const mode = statSync(path).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new CredentialError(
        `凭据配置文件权限过宽（${mode.toString(8)}），必须为 600。` +
          `请执行：chmod 600 ${path}`,
        'permissions',
      );
    }
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('顶层不是对象');
    }
    return parsed as FileConfig;
  } catch (err) {
    throw new CredentialError(`凭据配置文件 ${path} 不是合法 JSON：${(err as Error).message}`, 'invalid-json');
  }
}

/**
 * 只读文件里的 `token` 字段，给扩展侧的 `authMode === 'configFile'` 用。
 *
 * 与 {@link resolveCredentials} **共用同一个 `readConfigFile`**（同一套 0600 权限规则，
 * 不另写一份），差别只在失败形态：这里不抛错，而是返回 `null` + 一个类别。
 *
 * **安全**：绝不把 `error.message` 交回调用方。`JSON.parse` 的错误消息所带的原文片段
 * 随 Node 版本而变（本机 v22 实测只有 `... at position 64 (line 1 column 65)`，
 * 不含原文；但旧版与其它引擎会带 `Unexpected token ...` 附近的字符），配置文件里紧挨
 * 着 `token` 的字符因此有可能被带进日志。所以这里只返回结构化类别，调用方写固定文案。
 */
export function readConfigFileToken(
  configPath: string = defaultConfigPath(),
): { token: string | null; failure: ConfigFileFailure | null } {
  try {
    const file = readConfigFile(configPath);
    const token = file.token;
    if (typeof token !== 'string' || token === '') {
      // 文件可读、JSON 合法，但没有可用的 token：与「读不到」同一出口。
      return { token: null, failure: 'no-token' };
    }
    return { token, failure: null };
  } catch (err) {
    if (err instanceof CredentialError && err.reason !== undefined) {
      return { token: null, failure: err.reason };
    }
    return { token: null, failure: 'unreadable' };
  }
}

/**
 * 按优先级解析凭据。
 *
 * 参数优先级最高，便于测试与临时覆盖；环境变量次之（CLI 常用）；
 * 配置文件最后（扩展宿主里唯一可靠的来源）。
 */
export function resolveCredentials(overrides: CredentialOverrides = {}): Credentials {
  const envBaseUrl = process.env['ANTHROPIC_BASE_URL'];
  const envToken = process.env['ANTHROPIC_AUTH_TOKEN'];

  // 1. 显式参数
  if (overrides.token) {
    return {
      baseUrl: overrides.baseUrl ?? envBaseUrl ?? readConfigFile(overrides.configPath ?? defaultConfigPath()).baseUrl ?? '',
      token: overrides.token,
      source: 'arg',
    };
  }

  // 2. 环境变量（两个都有才算数）
  if (envToken && envBaseUrl) {
    return { baseUrl: envBaseUrl, token: envToken, source: 'env' };
  }

  // 3. 配置文件
  const configPath = overrides.configPath ?? defaultConfigPath();
  const file = readConfigFile(configPath);

  const baseUrl = overrides.baseUrl ?? envBaseUrl ?? file.baseUrl;
  const token = envToken ?? file.token;

  if (!baseUrl) {
    throw new CredentialError(
      '缺少网关地址。请设置环境变量 ANTHROPIC_BASE_URL，' +
        `或在 ${configPath} 里写 {"baseUrl": "http://..."}`,
    );
  }
  if (!token) {
    throw new CredentialError(
      '缺少网关令牌。请设置环境变量 ANTHROPIC_AUTH_TOKEN，' +
        `或在 ${configPath} 里写 {"token": "sk-..."}（权限 600）`,
    );
  }

  return { baseUrl, token, source: 'file' };
}
