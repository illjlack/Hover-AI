/**
 * 三通道令牌读取器（设计依据：`03` §6.1 的 authMode 表格、`05` §9 的 R3 缓解措施）。
 *
 * 背景：`hoverAi.authMode` 早已是 `package.json` 暴露的设置项、也被
 * `core/config.ts` 归一化，但扩展侧此前**没有任何运行时消费方**——令牌只有
 * SecretStorage 一条路。R3（扩展宿主拿不到令牌）的缓解措施正是「三通道」，
 * 本模块是它的唯一落点。
 *
 * 三个通道：
 * - `secretStorage`（默认）：由调用方注入的 `readSecret()` 读（扩展侧是
 *   `context.secrets.get('hoverAi.token')`），行为与改造前**逐字一致**；
 * - `configFile`：`~/.config/hover-ai/config.json` 的 `token` 字段，与 CLI
 *   （`core/credentials.ts` 的 `resolveCredentials`）**共用同一个 `readConfigFile`**，
 *   因此 0600 权限规则不会在这里出现第二份实现；
 * - `env`：`process.env.ANTHROPIC_AUTH_TOKEN`，空串视同未设置。
 *
 * **本模块只做分派，不判断「该用哪条通道」**——`getAuthMode()` 由调用方提供，
 * 扩展侧传的是 `() => stateRef.config.authMode`（每次取当前快照）。
 */

import { defaultConfigPath, readConfigFileToken } from './credentials.ts';
import type { Logger } from './log.ts';

/** `hoverAi.authMode` 的三种取值（与 `core/config.ts` 的 `AUTH_MODES` 同型）。 */
export type AuthMode = 'secretStorage' | 'configFile' | 'env';

/** 读取器契约。探测路径与 hover 路径都只依赖这一个方法。 */
export interface TokenReader {
  getToken(authMode?: AuthMode): Promise<string | null>;
}

export interface AuthTokenReaderDeps {
  /**
   * 当前 authMode。**每次 `getToken` 都会调用**（不是构造时读一次）：
   * 扩展侧用户改设置后由 `onDidChangeConfiguration` 重建快照，读时再取才能生效。
   */
  getAuthMode(): AuthMode;
  /** `secretStorage` 通道。允许抛错：读取失败与「没有令牌」在调用方是两种处置。 */
  readSecret(): Promise<string | null>;
  /** 只用来记录通道降级的原因；**不记录令牌**。 */
  logger: Pick<Logger, 'warn'>;
  /** 配置文件路径，缺省 `~/.config/hover-ai/config.json`；测试可指向临时文件。 */
  configPath?: string;
  /** 环境变量表，缺省 `process.env`；测试可注入固定表，避免污染宿主环境。 */
  env?: Record<string, string | undefined>;
}

/**
 * 构造三通道读取器。
 *
 * **authMode 每次都现读**（`deps.getAuthMode()` 在 `getToken` 内调用），而不是在
 * 构造时闭包捕获成常量：本读取器在 `activate` 时创建一次、整个激活期复用，若把
 * mode 捕获成常量，用户把 `hoverAi.authMode` 从 `secretStorage` 改成 `configFile`
 * 后仍然会走旧通道——这类「改配置不生效」的问题在 UI 上只表现为「令牌明明放对了
 * 却仍显示离线」，极难排查。现读的代价只是一次属性访问，故不做「配置变更时重建
 * 读取器」的第二种路径（两种机制并存反而会让「到底哪一份在生效」说不清）。
 *
 * 所有失败一律返回 `null`（调用方按「没有令牌」处置），并记一条只有
 * `path` / `reason` 的 warn——**不传任何令牌字符串或片段**。
 */
export function createAuthTokenReader(deps: AuthTokenReaderDeps): TokenReader {
  const configPath = deps.configPath ?? defaultConfigPath();
  const env = deps.env ?? process.env;

  return {
    async getToken(authMode = deps.getAuthMode()): Promise<string | null> {
      switch (authMode) {
        case 'secretStorage': {
          const value = await deps.readSecret();
          // 与改造前 `context.secrets.get(...)` 的判定完全相同：空串视同未设置。
          return value === undefined || value === null || value === '' ? null : value;
        }
        case 'configFile': {
          const { token, failure } = readConfigFileToken(configPath);
          if (token !== null) return token;
          // `failure` 是机器可读类别，不是异常 message：解析错误消息在不同 Node 版本里
          // 可能带上出错位置附近的原文，配置文件里紧挨 token 的字符会因此进日志。
          deps.logger.warn('auth.config-file-unusable', {
            path: configPath,
            reason: failure ?? 'unreadable',
          });
          return null;
        }
        case 'env': {
          const value = env['ANTHROPIC_AUTH_TOKEN'];
          return typeof value === 'string' && value !== '' ? value : null;
        }
        default: {
          // 正常路径到不了这里：core/config.ts 的 normalizeEnum 已把非法值归一成默认值。
          // 手写扩展或测试绕过快照时才可能出现，按「没有令牌」处置并留一条线索。
          deps.logger.warn('auth.unknown-mode', {});
          return null;
        }
      }
    },
  };
}
