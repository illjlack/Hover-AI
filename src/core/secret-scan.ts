/**
 * 分发包（`.vsix`）凭据扫描——**纯函数**，不 import vscode、不读文件系统。
 *
 * 为什么放在 `src/core` 而不是直接写在脚本里：
 *   1. 脚本 `scripts/check-vsix-secrets.mjs` 与单测必须共用同一套判定，规则只能有
 *      一份，否则 CLI 报绿、测试报红（或反过来）时无从判断哪边对；
 *   2. 纯函数才能被单测直接喂文本，不必造 6MB 的 zip；
 *   3. `architecture.test.ts` 会扫 `src/core/**` 的模块引用，把判定放进 core 就等于
 *      让「不得依赖 vscode / 不读文件系统」这条闸也覆盖到它。
 *
 * 背景：用户 2026-11-28 把网关令牌放在仓库根（`./key`，51 字节、无扩展名、以 `sk-`
 * 开头），已进 `.gitignore` 与 `.vscodeignore`。当时 0.3.3 的包里恰好没有它是
 * **巧合**——vsce 默认不打包无扩展名文件；改名成 `api-key.txt` 或 `.env` 就会被
 * 放行。本模块把「包里不许有凭据」从巧合变成可断言的事实。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 判定规则（文件名规则 + 内容规则，两条防线都要有）
 * ─────────────────────────────────────────────────────────────────────────
 * A. 文件名规则（大小写不敏感，只看 basename）：
 *    - 恰好等于 `key` / `token` / `secret` / `credentials`；
 *    - 扩展名属于 `.key` / `.pem` / `.p12` / `.pfx` / `.token` / `.secret`；
 *    - 恰好等于 `config.json`：`src/core/credentials.ts` 的 `defaultConfigPath()`
 *      返回的就是名为 `config.json` 的文件，仓库里没有正当理由把它打进分发包；
 *    - 以 `.env` 开头（`.env`、`.env.local`、`.env.production`）。
 *    文件名规则对 `text === null` 的二进制文件同样生效——名字本身就是证据。
 *
 * B. 内容规则（只在 `text !== null` 时跑）：
 *    1. 含 `sk-` 后跟至少 20 个 `[A-Za-z0-9_-]` → 「内容含疑似网关令牌」。
 *       前面加否定回顾 `(?<![A-Za-z0-9_-])`：`task-abcdefghij…` 里的 `sk-` 段
 *       不是令牌前缀，不加边界会把它当成命中。
 *    2. 含 `"token"\s*:\s*"[^"]{20,}"` → 「内容含疑似明文 token 字段」。
 *       这是 `credentials.ts` 配置文件的结构；正常代码里不会出现这么长的字面量值。
 *    3. 某一行含 `ANTHROPIC_AUTH_TOKEN`，且同行有「值」意义上的长串
 *       → 「内容含明文环境变量凭据」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 规则 3 的口径，以及为什么不能照字面「同行有 20 位以上的非空白串」
 * ─────────────────────────────────────────────────────────────────────────
 * `dist/extension.js` / `dist/cli.js` 里必然出现 `ANTHROPIC_AUTH_TOKEN` 这个**字面量**
 * （读环境变量、打印错误提示），这是代码，不是泄露。按「同行还有 20 位以上非空白串」
 * 的字面口径去扫，实测 0.3.3 的真实产物会误报，来源有三类：
 *   - `process.env["ANTHROPIC_AUTH_TOKEN"]` 这类**对变量本身的引用**（整条引用就是
 *     一个 30+ 字符的非空白串）；
 *   - esbuild 把中文提示语转成 `\\uXXXX` 转义后，与相邻内容拼成的长串（如
 *     `ANTHROPIC_AUTH_TOKEN\\uFF0C\\u6216`）——转义里的 `uFF0C` 也是字母数字；
 *   - 提示语中的**文件路径** `~/.config/hover-ai/config.json`（23 个字母数字）。
 * 这三类都不是「变量名 + 值」，共同点是：把它们按 `/`、`.`、空格、引号切开后，
 * **没有任何一段连续 20 位以上的令牌字符**。所以「值」的定义收紧为：
 *
 *   先把行内的 `\\uXXXX` 转义整体删掉，再删掉 `ANTHROPIC_AUTH_TOKEN` 本身，
 *   剩下的文本里存在一段连续 `[A-Za-z0-9_-]{20,}` 才算命中。
 *
 * 为什么安全（而不是把泄露漏掉）：
 *   - 真实泄露一定是「变量名 + 值」，而令牌值本身就是连续的 `[A-Za-z0-9_-]`
 *     （`sk-` 开头，长度 51），必然满足这条；
 *   - 被排除的三类（裸引用、转义中文提示、路径）根本没有值；
 *   - 这条白名单**不放宽到「跳过所有 .js」**：`.js` 里真的写了
 *     `process.env["ANTHROPIC_AUTH_TOKEN"] = "sk-…"` 或 `"ANTHROPIC_AUTH_TOKEN":"<长值>"`
 *     照样命中（有 `secrets` 测试钉住）。
 *
 * evidence 必须脱敏（硬约束）
 * ─────────────────────────────────────────────────────────────────────────
 * 返回值会进日志、进 CI 输出、进交接报告。所以 `evidence` 只写「前缀 + 长度 + 行号」，
 * **绝不回显命中内容本身**：`sk- 开头，共 51 字符（已脱敏）`。单测里有一条断言
 * 专门钉住这一点（`evidence` 不含完整令牌）。
 */

/** 一条命中。字段含义与「必须脱敏」的约束见文件头。 */
export interface SecretFinding {
  /** vsix 内的相对路径（POSIX 风格，例如 `extension/config.json`） */
  path: string;
  /** 命中的原因，中文短语，例如「文件名像凭据」「内容含网关令牌前缀」 */
  reason: string;
  /** 命中位置的证据片段，**必须已脱敏**：只保留前缀与长度，绝不能是完整令牌 */
  evidence: string;
}

/** 调用方喂给 `scanEntries` 的一个包内文件。 */
export interface ScanInputEntry {
  path: string;
  /** UTF-8 文本内容；二进制文件可以是 null（调用方用扩展名或魔数判断） */
  text: string | null;
  byteLength: number;
}

/**
 * 文件名规则的 reason 前缀。CLI 用它把命中分成「文件名规则 / 内容规则」两组，
 * 分类与判定共用同一个常量，避免两边各写一套字符串后漂移。
 */
export const FILENAME_REASON_PREFIX = '文件名像凭据';

/** 无扩展名、出现即视为凭据的固定文件名（不含 config.json，见下）。 */
const EXACT_SECRET_NAMES: readonly string[] = ['key', 'token', 'secret', 'credentials'];

/** 出现即视为凭据容器的扩展名（大小写不敏感比较）。 */
const SECRET_EXTENSIONS: readonly string[] = ['.key', '.pem', '.p12', '.pfx', '.token', '.secret'];

/** dotenv 系列：以 `.env` 开头的 basename 一律命中。 */
const DOTENV_PREFIX = '.env';

/** `defaultConfigPath()` 的文件名（`src/core/credentials.ts`）。 */
const CONFIG_JSON_NAME = 'config.json';

/** 网关令牌前缀 + 至少 20 位令牌字符。前边界防止 `task-…` 里的 `sk-` 误命中。 */
const GATEWAY_TOKEN_RE = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/;

/** 明文 token 字段：`"token": "<20 位以上>"`。 */
const PLAIN_TOKEN_FIELD_RE = /"token"\s*:\s*"([^"]{20,})"/;

/** 明文环境变量凭据的变量名（规则 3）。 */
const ENV_CREDENTIAL_NAME = 'ANTHROPIC_AUTH_TOKEN';

/**
 * 规则 3 里「值」的判定：去掉转义与变量名后，剩余的连续令牌字符段必须 ≥20 位。
 * 前面加边界，避免从 `abc…` 这种中间截一段出来（`\b` 在 `_` 处不成立，故用显式边界）。
 */
const ENV_VALUE_RUN_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/;

/** `\uXXXX` 转义；esbuild 会把非 ASCII 提示语转义成这种形态。 */
const UNICODE_ESCAPE_RE = /\\u[0-9a-fA-F]{4}/g;

/** 取 POSIX 风格路径的最后一段（同时容忍 Windows 分隔符，防御性处理）。 */
function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const slashAt = normalized.lastIndexOf('/');
  return slashAt === -1 ? normalized : normalized.slice(slashAt + 1);
}

/** 1-based 行号：统计 `index` 之前出现过的换行符个数。 */
function lineNumberAt(text: string, index: number): number {
  const end = Math.min(index, text.length);
  let line = 1;
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/** 文件名规则。命中返回 reason + evidence；不命中返回 null。 */
function filenameFinding(
  filePath: string,
  byteLength: number
): { reason: string; evidence: string } | null {
  const file = basenameOf(filePath);
  const lower = file.toLowerCase();
  const evidence = `路径末段为「${file}」，共 ${byteLength} 字节，未读取内容`;

  if (EXACT_SECRET_NAMES.includes(lower)) {
    return { reason: `${FILENAME_REASON_PREFIX}（固定文件名 ${lower}）`, evidence };
  }
  if (lower === CONFIG_JSON_NAME) {
    return {
      reason: `${FILENAME_REASON_PREFIX}（${CONFIG_JSON_NAME} 是扩展默认凭据配置文件名）`,
      evidence,
    };
  }
  for (const ext of SECRET_EXTENSIONS) {
    if (lower.endsWith(ext)) {
      return { reason: `${FILENAME_REASON_PREFIX}（扩展名 ${ext}）`, evidence };
    }
  }
  if (lower.startsWith(DOTENV_PREFIX)) {
    return { reason: `${FILENAME_REASON_PREFIX}（dotenv 文件）`, evidence };
  }
  return null;
}

/**
 * 规则 3：找第一处「含 ANTHROPIC_AUTH_TOKEN 且同行有长值」的行。
 *
 * 判定步骤（详见文件头「规则 3 的口径」）：
 *   1. 删掉行内所有 `\uXXXX` 转义（esbuild 转义的中文提示会与相邻内容拼成长串）；
 *   2. 删掉变量名 `ANTHROPIC_AUTH_TOKEN` 本身（`process.env["…"]` 是引用，不是值）；
 *   3. 剩余文本里存在一段连续 ≥20 位 `[A-Za-z0-9_-]` 才算命中。
 * 返回行号与值长度（只用于 evidence，不含值本身）。
 */
function findEnvCredential(text: string): { line: number; valueLength: number } | null {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!line.includes(ENV_CREDENTIAL_NAME)) continue;
    const residue = line
      .replace(UNICODE_ESCAPE_RE, '')
      .split(ENV_CREDENTIAL_NAME)
      .join('');
    const value = ENV_VALUE_RUN_RE.exec(residue);
    if (value !== null) {
      return { line: i + 1, valueLength: (value[0] ?? '').length };
    }
  }
  return null;
}

/** 内容规则（三条各最多报一条，避免同一个文件刷屏）。 */
function contentFindings(filePath: string, text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];

  const gateway = GATEWAY_TOKEN_RE.exec(text);
  if (gateway !== null) {
    const matched = gateway[0] ?? '';
    findings.push({
      path: filePath,
      reason: '内容含疑似网关令牌',
      evidence: `第 ${lineNumberAt(text, gateway.index)} 行的 sk- 开头串，共 ${matched.length} 字符（已脱敏）`,
    });
  }

  const tokenField = PLAIN_TOKEN_FIELD_RE.exec(text);
  if (tokenField !== null) {
    const value = tokenField[1] ?? '';
    findings.push({
      path: filePath,
      reason: '内容含疑似明文 token 字段',
      evidence: `第 ${lineNumberAt(text, tokenField.index)} 行的 "token" 字段，值 ${value.length} 字符（已脱敏）`,
    });
  }

  const envCredential = findEnvCredential(text);
  if (envCredential !== null) {
    findings.push({
      path: filePath,
      reason: '内容含明文环境变量凭据',
      evidence:
        `第 ${envCredential.line} 行的 ${ENV_CREDENTIAL_NAME}，` +
        `同行有 ${envCredential.valueLength} 位字母数字的长值（已脱敏）`,
    });
  }

  return findings;
}

/**
 * 扫描一组包内文件，返回全部命中。
 *
 * 判定顺序：先跑文件名规则（不看内容，`text === null` 也跑），再跑内容规则。
 * 同一个文件最多产出 4 条（文件名 1 条 + 内容 3 条），每条规则只报第一处命中。
 */
export function scanEntries(entries: readonly ScanInputEntry[]): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const entry of entries) {
    const named = filenameFinding(entry.path, entry.byteLength);
    if (named !== null) {
      findings.push({ path: entry.path, reason: named.reason, evidence: named.evidence });
    }
    if (entry.text !== null) {
      findings.push(...contentFindings(entry.path, entry.text));
    }
  }
  return findings;
}
