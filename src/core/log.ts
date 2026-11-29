/**
 * JSONL 日志（设计 `05` §6.1 / §6.2）。
 *
 * 契约见 `docs/notes/m1-contracts.md` §5。本文件只负责落盘与脱敏，
 * 不依赖 vscode（`src/core/**` 的硬约束，见契约 §0.1）。
 *
 * 落盘规则：
 * - `<dir>/hover-ai-YYYYMMDD.jsonl`，一天一个文件，每行一条 JSON；
 * - 保留 14 天，`createLogger` 时清理更旧的文件；
 * - `dir === null` 时只写 `process.stderr`（CLI 的 `--quiet` 用）；
 * - 低于当前级别的不写（`level` 缺省 `info`）。
 *
 * 安全约束（`05` §6.1）：绝不记录 token 明文，只记前 6 位 + `…`；
 * 不记录完整文件内容（本模块不做专门拦截，由调用方只传路径/行号/哈希）。
 *
 * 扩展说明：`redact` 是对契约的**额外导出**（契约 §5 只要求 `createLogger`）。
 * 加它只是为了让脱敏逻辑能被单测直接覆盖，语义不变。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

/** 级别高低；只有 >= 当前阈值才写。 */
const LEVEL_ORDER: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/** 设计 `05` §6.1：JSONL 保留 14 天（超过即删）。 */
const RETENTION_DAYS = 14;

/** `05` §6.1：token / 授权 / 密码类键名一律脱敏。 */
const SENSITIVE_KEY = /token|authorization|secret|password/i;

const FILE_PREFIX = 'hover-ai-';
const FILE_SUFFIX = '.jsonl';
const FILE_NAME_RE = /^hover-ai-(\d{4})(\d{2})(\d{2})\.jsonl$/;

/** 保留 `Bearer ` 这类前缀，只遮住后面的凭据本体。 */
const BEARER_PREFIX_RE = /^(\s*bearer\s+)([\s\S]*)$/i;

/** 递归深度上限，防止异常深/带环的对象把日志卡住。 */
const MAX_REDACT_DEPTH = 5;

/** 掩码：前 6 位 + `…`；不足 6 位全换成 `…`（`05` §6.1）。 */
function maskSecret(secret: string): string {
  return secret.length < 6 ? '…' : `${secret.slice(0, 6)}…`;
}

/** 单值脱敏；`Bearer xxx` 保留前缀，`xxx` 部分照常掩码。 */
function redactString(value: string): string {
  const bearer = BEARER_PREFIX_RE.exec(value);
  if (bearer) {
    const prefix = bearer[1] ?? '';
    const rest = bearer[2] ?? '';
    return prefix + maskSecret(rest);
  }
  return maskSecret(value);
}

function redactObject(obj: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    out[key] = redactField(key, value, depth);
  }
  return out;
}

function redactField(key: string, value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    return SENSITIVE_KEY.test(key) ? redactString(value) : value;
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_REDACT_DEPTH) return value;
    const sensitive = SENSITIVE_KEY.test(key);
    return value.map((item) => {
      // 敏感键下的字符串数组也要逐项脱敏，否则 `tokens: ['a','b']` 会漏明文。
      if (sensitive && typeof item === 'string') return redactString(item);
      if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        return redactObject(item as Record<string, unknown>, depth + 1);
      }
      return item;
    });
  }
  if (typeof value === 'object' && value !== null) {
    if (depth >= MAX_REDACT_DEPTH) return value;
    return redactObject(value as Record<string, unknown>, depth + 1);
  }
  return value;
}

/**
 * 把键名匹配 `/token|authorization|secret|password/i` 的字符串值换成
 * 「前 6 位 + `…`」，不足 6 位换成 `…`；`Bearer xxx` 保留 `Bearer ` 前缀。
 * 其余值原样；嵌套对象/数组也会递归处理。不修改入参，返回新对象。
 */
export function redact(fields: Record<string, unknown>): Record<string, unknown> {
  return redactObject(fields, 0);
}

function warnToStderr(message: string): void {
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // stderr 都写不了时无计可施，静默即可。
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 本地日期 `YYYYMMDD`（文件名与清理口径一致，都按本地日历天）。 */
function localDateStamp(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

/**
 * 扫描目录里 `hover-ai-*.jsonl`，删掉超过 14 天的。
 * 文件名里的日期不合法则跳过；任何失败只记 stderr warn，不抛。
 *
 * 天数按 UTC 日历日计算（不用毫秒差），这样夏令时切换的 23/25 小时日
 * 不会被 `Math.round` 抹成同一天。
 */
function cleanupOldLogs(dir: string): void {
  try {
    const today = new Date();
    const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    for (const name of fs.readdirSync(dir)) {
      const m = FILE_NAME_RE.exec(name);
      if (!m) continue;
      const [, ys, ms, ds] = m;
      if (ys === undefined || ms === undefined || ds === undefined) continue;
      const y = Number(ys);
      const mo = Number(ms);
      const d = Number(ds);
      const stamp = Date.UTC(y, mo - 1, d);
      // Date.UTC 会把 20261399 之类滚到下个月，回读校验一次。
      const probe = new Date(stamp);
      if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) {
        continue;
      }
      if (!Number.isFinite(stamp)) continue;
      const ageDays = Math.round((todayUtc - stamp) / 86_400_000);
      if (ageDays > RETENTION_DAYS) {
        fs.unlinkSync(path.join(dir, name));
      }
    }
  } catch (err) {
    warnToStderr(`hover-ai: 清理旧日志失败（忽略）：${errorMessage(err)}`);
  }
}

function serialize(record: Record<string, unknown>): string {
  try {
    return JSON.stringify(record);
  } catch (err) {
    // 循环引用 / BigInt 等：退化成最小可分析记录，绝不因为日志把主流程打挂。
    return JSON.stringify({
      ts: record['ts'],
      level: record['level'],
      event: record['event'],
      error: `serialize-failed: ${errorMessage(err)}`,
    });
  }
}

function buildRecord(
  level: LogLevel,
  event: string,
  fields?: Record<string, unknown>,
): Record<string, unknown> {
  const record: Record<string, unknown> = {
    ts: new Date().toISOString(),
    level,
    event,
  };
  if (fields !== undefined) {
    const safe = redact(fields);
    // ts/level/event 是固定槽位，不让 fields 覆盖。
    delete safe['ts'];
    delete safe['level'];
    delete safe['event'];
    for (const [key, value] of Object.entries(safe)) {
      record[key] = value;
    }
  }
  return record;
}

/**
 * 把一个日志事件同时投给两个 Logger（JSONL 落盘 + 人读的输出通道）。
 *
 * 两侧**互相独立**：任何一侧抛错都不影响另一侧，也不把错误抛回调用方——日志本身
 * 失败不该让主流程（悬停、网关探测）跟着失败。所以每个方法对每一侧各自 try/catch
 * 吞掉错误，而不是「先 try 住整个方法体」：后者会让先抛的那一侧把后一侧也带走。
 *
 * 不做任何转换或脱敏：脱敏是 `createLogger` 的职责，`createChannelLogger` 只打印
 * string/number/boolean 字段；本函数只转发，不解读 `fields`。
 */
export function teeLogger(primary: Logger, secondary: Logger): Logger {
  const forward = (
    target: Logger,
    level: LogLevel,
    event: string,
    fields?: Record<string, unknown>,
  ): void => {
    try {
      target[level](event, fields);
    } catch {
      // 单个出口失败：忽略。另一侧仍由 `tee` 继续投递。
    }
  };

  const tee =
    (level: LogLevel) =>
    (event: string, fields?: Record<string, unknown>): void => {
      forward(primary, level, event, fields);
      forward(secondary, level, event, fields);
    };

  return { debug: tee('debug'), info: tee('info'), warn: tee('warn'), error: tee('error') };
}

/** JSONL 落盘（05 §6.1）；`dir` 为 null 时只写 stderr（CLI 的 `--quiet` 用）。 */
export function createLogger(opts: { dir: string | null; level?: LogLevel }): Logger {
  const dir = opts.dir;
  const threshold = LEVEL_ORDER[opts.level ?? 'info'];

  if (dir !== null) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      warnToStderr(`hover-ai: 创建日志目录失败（继续尝试写入）：${errorMessage(err)}`);
    }
    cleanupOldLogs(dir);
  }

  const write = (level: LogLevel, event: string, fields?: Record<string, unknown>): void => {
    if (LEVEL_ORDER[level] < threshold) return;
    const line = `${serialize(buildRecord(level, event, fields))}\n`;
    if (dir === null) {
      warnToStderr(line.slice(0, -1));
      return;
    }
    try {
      const file = path.join(dir, `${FILE_PREFIX}${localDateStamp(new Date())}${FILE_SUFFIX}`);
      fs.appendFileSync(file, line, 'utf8');
    } catch (err) {
      // 落盘失败不抛，退回 stderr，至少不丢这条日志。
      warnToStderr(`hover-ai: 日志写入失败，改投 stderr：${errorMessage(err)}`);
      warnToStderr(line.slice(0, -1));
    }
  };

  return {
    debug: (event, fields) => write('debug', event, fields),
    info: (event, fields) => write('info', event, fields),
    warn: (event, fields) => write('warn', event, fields),
    error: (event, fields) => write('error', event, fields),
  };
}
