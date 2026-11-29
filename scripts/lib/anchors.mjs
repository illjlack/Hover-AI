#!/usr/bin/env node
/**
 * 锚点重算的公共实现，供两个入口共用：
 *   - `scripts/wait-build-then-capture.mjs`（等构建结束 → 重抓全部副本 → 回填锚点）
 *   - `scripts/reanchor-from-fixtures.mjs`（副本已是权威快照，只让 JSON 追上副本）
 *
 * 为什么抽出来而不是各写一份：两个脚本的**判定口径必须逐字相同**。裁定 39 的第 1 条把
 * 「`line` / `symbolKind` / `scope` / `bodyLines` / `hasBody` 由 `findSymbolByName(rangeHint)`
 * 在**该样本自己的副本**内重算」定为唯一口径；两份拷贝一旦漂移，`capture-report.json`
 * 与 `reanchor` 的结论就会互相矛盾，而人类无法判断该信哪个。同源实现才不会打架。
 *
 * 几条容易踩的坑（都对应下面的代码）：
 *
 * 1. **`findSymbolByName` 只返回一个符号**（`RawSymbol | null`，按 `startLine` 升序取第一个）。
 *    对「前向声明 + 类定义同名」（`class PhoneNumber;` … `class PhoneNumber {`）、
 *    「重载/声明与定义同名」（`virtual void UnMapImageFromSurfaceBuffer(...)` 与类内联定义）
 *    这类写法，它返回的是**最早出现的那一个**，未必是样本原本指向的那个。
 *    实测 100 条里有 16 条存在同名多符号。所以这里以 `findSymbolByName` 为基准，再枚举
 *    同名候选（逐行 `findSymbolAt` 扫全文件），若多于一个则**取距样本当前行最近的候选**，
 *    并在报告里标 `ambiguous` + 列出全部候选行号——绝不能静默把锚点挪到前向声明上。
 *
 * 2. **同名候选的枚举只能靠逐行扫描**。`cpp.ts` 的 `isNameableSymbol()` 没有导出，
 *    自己重写一份名字抽取等于复制 200 行解析逻辑，必然漂移。`findSymbolAt(row)` 在每一行
 *    给出「该行第一个非空白 token 所属的最内层具名符号」，把 `startLine === row` 的去重
 *    收起来就是「所有定义/声明起始行」的枚举，与 `findSymbolByName` 同源同口径。
 *
 * 3. **`bodyLines` 必须有可复现的定义**。旧 `candidates.json` 里的 `bodyLines` 是三次并发
 *    写入混出来的（`docs/notes/m2-sampling-report.md` §7.2），没有任何一个公式能 100% 复现
 *    （最好的公式也只对 91/100）。这里的定义写死为：
 *      - 宏（`#define`）→ `endLine - startLine + 1`（预处理定义的行区间就是体）；
 *      - 有 `{` 的符号（函数体 / 类体 / 枚举体 / 命名空间体）→ 两个花括号之间、**不含花括号
 *        所在行**的行数：`max(0, endLine - openLine - 1)`；
 *      - 无花括号（纯声明、字段、typedef）→ 0。
 *    这个口径机械可复现，新旧差异一律进报告，不做「看起来差不多就不改」的裁剪。
 *
 * 4. **`hasBody` 取 `RawSymbol.isDefinition`**（契约：有实体 = 函数有体 / 类有成员列表）。
 *    实测它与当前 JSON 一致 94/100；用 `body !== null` 只对 78/100（类/宏会被判成无体，
 *    而旧数据把它们记成有体）。剩下的 6 条差异是旧数据的错（如 `constant` 被记成有体），
 *    由报告列出、`--write` 时一并纠正。
 *
 * 时区：`capturedAt` 固定东八区 `+08:00`，由 UTC 毫秒手工换算，**不读进程 TZ**——
 * 同一份数据在不同 TZ 的机器上跑必须给出同一个字符串。
 */
import { createHash } from 'node:crypto';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { findSymbolAt, findSymbolByName } from '../../src/core/parse/cpp.ts';

/** 仓库根（`scripts/lib/` 的上两级）。 */
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 东八区偏移（分钟）。所有 `capturedAt` 都用它，与 `docs/notes/m2-status.md` 裁定 39 一致。 */
export const TZ_OFFSET_MINUTES = 8 * 60;

/**
 * @typedef {import('../../src/core/parse/cpp.ts').RawSymbol} RawSymbol
 * @typedef {import('../../src/core/parse/treesitter.ts').SyntaxHandle} SyntaxHandle
 * @typedef {NonNullable<ReturnType<SyntaxHandle['parse']>>} Tree
 */

/**
 * `eval/candidates.json` 的 `files[]` 条目。
 * @typedef {Object} ManifestFileEntry
 * @property {string} sourceFile 相对 `sourceRoot` 的 POSIX 路径
 * @property {string} fixtureFile `eval/fixtures/samples/` 下的文件名
 * @property {number} bytes
 * @property {number} lines `content.split('\n').length`，即换行符数 + 1
 * @property {string} [tree] 取样时的来源标记（`live` / 旧快照名），仅供人读
 * @property {string} [capturedSourceSha256] 抓取时刻源文件的 sha256（= 副本 sha256）
 * @property {string} [capturedAt] 抓取时刻（ISO 8601 带 +08:00）
 */

/**
 * `samples[].origin` 里与文件体量直接相关的字段。抓取后必须跟着 `files[]` 一起变，
 * 否则「副本 5315 行 / origin.lineCount 5297」这种自相矛盾会一直留在数据里。
 * `refCount` / `macroDensity` / `commentRatio` 是**选样时对当时那棵树**的测量值，
 * 抓取脚本没有它们的生产者，保持不动（改动它们等于凭空发明指标）。
 * @typedef {Object} OriginFileMetrics
 * @property {number} lineCount `content.split('\n').length`，与 `files[].lines` 同口径
 * @property {number} fileSizeBytes 字节数，与 `files[].bytes` 同口径
 */

/**
 * `eval/candidates.json` 的 `samples[]` 条目（只声明本模块读写的字段，其余原样保留）。
 * @typedef {Object} ManifestSample
 * @property {string} id
 * @property {string} fixtureFile 该样本**自己的**副本文件名（`.h`/`.cpp` 不混用）
 * @property {string} file 相对仓库根的副本路径
 * @property {number} line 副本里的行号（1-based）
 * @property {number} column
 * @property {string} rangeHint 符号裸名
 * @property {string|null} scope
 * @property {number} bodyLines
 * @property {boolean} hasBody
 * @property {string} symbolKind
 * @property {OriginFileMetrics & { sourceFile: string, sourceTree: string, refCount: number, macroDensity: number, commentRatio: number }} [origin]
 *   取样时记下的来源信息。`lineCount` / `fileSizeBytes` 由抓取脚本随 `files[]` 一起刷新。
 */

/**
 * @typedef {Object} Candidates
 * @property {string} generatedAt
 * @property {string} sourceRoot
 * @property {string} note
 * @property {Record<string, number>} counts
 * @property {ManifestFileEntry[]} files
 * @property {ManifestSample[]} samples
 */

/**
 * 由解析器实测出来的锚点字段。
 * @typedef {Object} AnchorFields
 * @property {number} line
 * @property {string} symbolKind
 * @property {string|null} scope
 * @property {number} bodyLines
 * @property {boolean} hasBody
 */

/**
 * 单条样本的重算结果。
 * @typedef {Object} AnchorResult
 * @property {'ok'|'missing'} status
 * @property {AnchorFields|null} fields
 * @property {RawSymbol|null} symbol
 * @property {string|null} reason 找不到符号时的中文原因
 * @property {boolean} ambiguous 同名候选多于一个
 * @property {number[]} candidateLines 全部同名候选的起始行（升序）
 * @property {string|null} previousLineSymbol 样本当前行现在指向的符号名（null = 该行无符号）
 */

/**
 * 一处锚点字段差异。`from` / `to` 的联合类型覆盖本模块会比对的全部字段。
 * @typedef {Object} AnchorChange
 * @property {'line'|'symbolKind'|'scope'|'bodyLines'|'hasBody'} field
 * @property {string|number|boolean|null} from
 * @property {string|number|boolean|null} to
 */

/**
 * @typedef {Object} AnchorContext
 * @property {(fixtureFile: string, text: string) => void} put 注册某副本的文本（覆盖旧值）
 * @property {(sample: ManifestSample) => AnchorResult} anchor 重算一条样本的锚点
 * @property {() => void} dispose 释放解析器
 */

/**
 * 小写十六进制 sha256。
 * @param {Buffer|string} input
 * @returns {string}
 */
export function sha256(input) {
  return createHash('sha256').update(input).digest('hex');
}

/**
 * ISO 8601 带固定偏移（默认 `+08:00`），由 UTC 毫秒手工换算，不依赖进程时区。
 * @param {Date} date
 * @param {number} [offsetMinutes]
 * @returns {string} 形如 `2026-11-27T21:45:17+08:00`
 */
export function isoWithOffset(date, offsetMinutes = TZ_OFFSET_MINUTES) {
  const shifted = new Date(date.getTime() + offsetMinutes * 60_000);
  /** @param {number} n @param {number} [width] */
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  return (
    `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` +
    `T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/**
 * 「行数」口径：`content.split('\n').length`，也就是换行符数 + 1。
 * 与 `candidates.json` 的 `files[].lines` 现有口径一致（比 `wc -l` 大 1）。
 * @param {string} text
 * @returns {number}
 */
export function countLines(text) {
  return text.split('\n').length;
}

/**
 * 字符偏移 → 1-based 行号。
 * @param {string} source
 * @param {number} offset
 * @returns {number}
 */
export function lineOfOffset(source, offset) {
  const limit = Math.max(0, Math.min(offset, source.length));
  let line = 1;
  for (let i = 0; i < limit; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * `bodyLines` 的唯一口径（见文件头第 3 条）。
 * @param {RawSymbol} symbol
 * @param {string} source
 * @returns {number}
 */
export function computeBodyLines(symbol, source) {
  // 宏：`#define` 的行区间就是它的体，没有花括号可数。
  if (symbol.kindTag === 'macro') return symbol.endLine - symbol.startLine + 1;
  if (symbol.bodyOpenOffset === null) return 0;
  const openLine = lineOfOffset(source, symbol.bodyOpenOffset);
  return Math.max(0, symbol.endLine - openLine - 1);
}

/**
 * 读 `eval/candidates.json`。JSON 是外部可改的数据，形状不受类型系统保护：
 * 先按 `unknown` 收下再逐项校验，字段不对时给出中文错误而不是 `undefined` 到处飘。
 * @param {string} file
 * @returns {Candidates}
 */
export function loadCandidates(file) {
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (cause) {
    throw new Error(
      `读取 ${file} 失败：${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${file} 的顶层不是对象。`);
  }
  const obj = /** @type {Partial<Candidates>} */ (parsed);
  if (typeof obj.sourceRoot !== 'string' || obj.sourceRoot === '') {
    throw new Error(`${file} 缺少 sourceRoot 字段（B 检查与抓取都依赖它）。`);
  }
  if (!Array.isArray(obj.files) || obj.files.length === 0) {
    throw new Error(`${file} 的 files[] 为空。`);
  }
  if (!Array.isArray(obj.samples) || obj.samples.length === 0) {
    throw new Error(`${file} 的 samples[] 为空。`);
  }
  return /** @type {Candidates} */ (obj);
}

/**
 * 写回 `eval/candidates.json`：2 空格缩进、**结尾不加换行**（与现有文件逐字节同格式，
 * 避免一次无关的整文件 diff）。
 *
 * **内容没变就不写**（返回 `false`）：保持文件 mtime 不动，脚本才是幂等的——
 * 「再跑一次确认没有变化」不会因为一次无意义的写入而永远显示「有改动」。
 * @param {string} file
 * @param {Candidates} manifest
 * @returns {boolean} 是否真的写了盘
 */
export function saveCandidates(file, manifest) {
  const next = JSON.stringify(manifest, null, 2);
  /** @type {string|null} */
  let previous = null;
  try {
    previous = readFileSync(file, 'utf8');
  } catch {
    previous = null;
  }
  if (previous === next) return false;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, next);
  return true;
}

/**
 * 写盘前置检查（2026-11-27 指挥官把 `eval/candidates.json` 冻结成 444 后的硬要求）。
 *
 * 为什么要先查：`writeFileSync` 在只读文件上抛 `EACCES`，堆栈里只有 `fs` 的内部帧，
 * 看不出「这是我故意冻结的」。这里在**动任何文件之前**把不可写的目标一次列全，
 * 让执行人看到的是「文件已冻结，请先 chmod 644」而不是一个 errno。
 *
 * 判据两条：目标已存在 → 需要文件本身可写；目标不存在 → 需要父目录可写（要新建）。
 * @param {Array<{ path: string, what: string }>} targets
 * @returns {string[]} 不可写目标的说明；空数组表示全部可写
 */
export function unwritableTargets(targets) {
  /** @type {string[]} */
  const problems = [];
  for (const target of targets) {
    try {
      if (existsSync(target.path)) {
        accessSync(target.path, constants.W_OK);
      } else {
        accessSync(path.dirname(target.path), constants.W_OK);
      }
    } catch (cause) {
      const code = cause instanceof Error && 'code' in cause ? String(cause.code) : 'EACCES';
      problems.push(`${target.what} 不可写（${target.path}，${code}）`);
    }
  }
  return problems;
}

/**
 * 用抓取结果刷新 `samples[].origin` 里与文件体量绑定的两个字段。
 *
 * 不刷新的后果是身份锁自相矛盾：`files[]` 记 5315 行、样本的 `origin.lineCount` 还写
 * 5297 行，`verify-fixtures` 与任何按 `origin` 展示体量的地方都会给出两个答案。
 * 为 null 的 `origin`（理论上不该有）直接跳过，不凭空造一个半截对象。
 * @param {Candidates} manifest
 * @param {Map<string, { bytes: number, lines: number }>} capturedByFixture
 * @returns {number} 值**真的变了**的样本条数（已一致的不计，便于判断幂等）
 */
export function refreshOriginMetrics(manifest, capturedByFixture) {
  let updated = 0;
  for (const sample of manifest.samples) {
    const captured = capturedByFixture.get(sample.fixtureFile);
    if (captured === undefined) continue;
    const origin = sample.origin;
    if (origin === undefined || origin === null) continue;
    if (origin.lineCount === captured.lines && origin.fileSizeBytes === captured.bytes) continue;
    origin.lineCount = captured.lines;
    origin.fileSizeBytes = captured.bytes;
    updated++;
  }
  return updated;
}

/**
 * 刷新 `files[]` 的体量与身份锁，返回**实际被改动**的条目数。
 *
 * `capturedAt` 只在副本身份变化（sha 变了或原本没有）时才重写：否则每跑一次 `--write`
 * 都会把 50 个时间戳全换一遍，文件内容随之改变——脚本就不再是幂等的，任何「再跑一次看
 * 有没有变化」的验证都会永远显示有变化。
 * @param {Candidates} manifest
 * @param {Map<string, { bytes: number, lines: number, sha256: string, capturedAt: string }>} capturedByFixture
 * @returns {number}
 */
export function refreshFileEntries(manifest, capturedByFixture) {
  let updated = 0;
  for (const entry of manifest.files) {
    const captured = capturedByFixture.get(entry.fixtureFile);
    if (captured === undefined) continue;
    const identityStale = entry.capturedSourceSha256 !== captured.sha256 || entry.capturedAt === undefined;
    const sizeStale = entry.bytes !== captured.bytes || entry.lines !== captured.lines;
    if (!identityStale && !sizeStale) continue;
    entry.bytes = captured.bytes;
    entry.lines = captured.lines;
    if (identityStale) {
      entry.capturedSourceSha256 = captured.sha256;
      entry.capturedAt = captured.capturedAt;
    }
    updated++;
  }
  return updated;
}

/**
 * dry-run 用的元数据漂移检查：找出「副本内容没变、但 `files[]` / `origin` 与副本对不上」
 * 的条目。没有这一步，dry-run 会只看副本 sha 与锚点，把「`capturedSourceSha256` 全缺」
 * 报成「无需改动」——而那正是裁定 37 的身份锁缺口。
 * @param {Candidates} manifest
 * @param {Map<string, { bytes: number, lines: number, sha256: string, capturedAt: string }>} capturedByFixture
 * @returns {string[]} 每项一句中文说明；空数组表示元数据一致
 */
export function metadataDrift(manifest, capturedByFixture) {
  /** @type {string[]} */
  const issues = [];
  for (const entry of manifest.files) {
    const captured = capturedByFixture.get(entry.fixtureFile);
    if (captured === undefined) continue;
    if (entry.capturedSourceSha256 !== captured.sha256) {
      issues.push(
        `${entry.fixtureFile}: capturedSourceSha256 ${
          entry.capturedSourceSha256 === undefined ? '缺失' : `${entry.capturedSourceSha256.slice(0, 16)}…`
        } → ${captured.sha256.slice(0, 16)}…`,
      );
    } else if (entry.capturedAt === undefined) {
      issues.push(`${entry.fixtureFile}: capturedAt 缺失`);
    }
    if (entry.bytes !== captured.bytes || entry.lines !== captured.lines) {
      issues.push(
        `${entry.fixtureFile}: files[] ${entry.lines ?? '?'}L/${entry.bytes ?? '?'}B → ${captured.lines}L/${captured.bytes}B`,
      );
    }
  }
  for (const sample of manifest.samples) {
    const captured = capturedByFixture.get(sample.fixtureFile);
    const origin = sample.origin;
    if (captured === undefined || origin === undefined || origin === null) continue;
    if (origin.lineCount !== captured.lines || origin.fileSizeBytes !== captured.bytes) {
      issues.push(
        `${sample.id}: origin ${origin.lineCount}L/${origin.fileSizeBytes}B → ${captured.lines}L/${captured.bytes}B`,
      );
    }
  }
  return issues;
}

/**
 * 建锚点上下文。`syntax` 由调用方 `initSyntax(REPO_ROOT)` 得到（解析器初始化是异步的，
 * 本模块不做顶层 await，避免被 import 时产生意料之外的副作用）。
 * @param {SyntaxHandle} syntax
 * @returns {AnchorContext}
 */
export function createAnchorContext(syntax) {
  /** @type {Map<string, { text: string, tree: Tree }>} */
  const parsed = new Map();
  /** @type {Map<string, RawSymbol[]>} */
  const declarations = new Map();

  /**
   * @param {string} fixtureFile
   * @returns {{ text: string, tree: Tree }}
   */
  function fixture(fixtureFile) {
    const hit = parsed.get(fixtureFile);
    if (hit === undefined) {
      throw new Error(
        `副本 ${fixtureFile} 尚未注册文本：请先调用 put()（抓取模式传入源文本，` +
          'reanchor 模式传入副本文件内容）。',
      );
    }
    return hit;
  }

  /**
   * 枚举某个副本里所有「定义/声明起始行」上的具名符号（见文件头第 2 条）。
   * 只扫 `startLine === row` 的，避免把外层容器重复收进来。
   * @param {string} fixtureFile
   * @returns {RawSymbol[]}
   */
  function declarationsOf(fixtureFile) {
    const cached = declarations.get(fixtureFile);
    if (cached !== undefined) return cached;
    const { text, tree } = fixture(fixtureFile);
    const total = countLines(text);
    /** @type {RawSymbol[]} */
    const out = [];
    /** @type {Set<string>} */
    const seen = new Set();
    for (let row = 1; row <= total; row++) {
      const at = findSymbolAt(tree.rootNode, text, row);
      if (at === null || at.startLine !== row) continue;
      const key = `${at.startLine}|${at.name}|${at.kindTag}|${at.scope ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(at);
    }
    declarations.set(fixtureFile, out);
    return out;
  }

  return {
    put(fixtureFile, text) {
      const tree = syntax.parse(text, fixtureFile);
      if (tree === null) {
        throw new Error(
          `副本 ${fixtureFile} 的语言不受支持（按扩展名判不出来），无法重算锚点。`,
        );
      }
      parsed.set(fixtureFile, { text, tree });
      declarations.delete(fixtureFile);
    },

    anchor(sample) {
      const { text, tree } = fixture(sample.fixtureFile);
      /**
       * @type {AnchorResult}
       */
      const missing = {
        status: 'missing',
        fields: null,
        symbol: null,
        reason: '',
        ambiguous: false,
        candidateLines: [],
        previousLineSymbol: null,
      };

      const byName = findSymbolByName(tree.rootNode, text, sample.rangeHint);
      const sameName = declarationsOf(sample.fixtureFile).filter(
        (s) => s.name === sample.rangeHint,
      );
      // findSymbolByName 的结果可能在逐行枚举里因去重键不同而缺席（例如同一行既有声明
      // 又有嵌套定义）；补进去，保证「候选集 ⊇ 基准结果」。
      if (byName !== null && !sameName.some((s) => s.startLine === byName.startLine)) {
        sameName.push(byName);
      }
      sameName.sort((a, b) => a.startLine - b.startLine);

      const previous = findSymbolAt(tree.rootNode, text, sample.line);
      const previousLineSymbol = previous === null ? null : previous.name;

      if (sameName.length === 0) {
        missing.reason =
          byName === null
            ? `rangeHint「${sample.rangeHint}」在副本 ${sample.fixtureFile} 里找不到同名符号`
            : `rangeHint「${sample.rangeHint}」只有 findSymbolByName 命中但没有可枚举的起始行`;
        missing.previousLineSymbol = previousLineSymbol;
        return missing;
      }

      // 选择顺序：① 样本当前行仍指向同名符号 → 就是它（旧锚点指明的是哪一个重载/定义）；
      // ② 否则取距旧行最近的；③ 距离相同则优先「有实体」的（定义优先于前向声明）；
      // ④ 再相同取行号小的。
      const atPreviousLine = sameName.find((s) => s.startLine === previous?.startLine);
      const chosen =
        atPreviousLine ??
        [...sameName].sort((a, b) => {
          const da = Math.abs(a.startLine - sample.line);
          const db = Math.abs(b.startLine - sample.line);
          if (da !== db) return da - db;
          if (a.isDefinition !== b.isDefinition) return a.isDefinition ? -1 : 1;
          return a.startLine - b.startLine;
        })[0];

      if (chosen === undefined) {
        missing.reason = `rangeHint「${sample.rangeHint}」的候选集非空但选不出锚点（内部错误）`;
        missing.previousLineSymbol = previousLineSymbol;
        return missing;
      }

      return {
        status: 'ok',
        fields: {
          line: chosen.startLine,
          symbolKind: chosen.kindTag,
          scope: chosen.scope,
          bodyLines: computeBodyLines(chosen, text),
          hasBody: chosen.isDefinition,
        },
        symbol: chosen,
        reason: null,
        ambiguous: sameName.length > 1,
        candidateLines: sameName.map((s) => s.startLine),
        previousLineSymbol,
      };
    },

    dispose() {
      parsed.clear();
      declarations.clear();
      syntax.dispose();
    },
  };
}

/**
 * 逐字段比对，返回**不一致**的字段（顺序固定，报告里好读）。
 * @param {ManifestSample} sample
 * @param {AnchorFields} fields
 * @returns {AnchorChange[]}
 */
export function diffAnchor(sample, fields) {
  /** @type {AnchorChange[]} */
  const changes = [];
  /** @param {AnchorChange['field']} field @param {AnchorChange['from']} from @param {AnchorChange['to']} to */
  const push = (field, from, to) => {
    if (from !== to) changes.push({ field, from, to });
  };
  push('line', sample.line, fields.line);
  push('symbolKind', sample.symbolKind, fields.symbolKind);
  push('scope', sample.scope, fields.scope);
  push('bodyLines', sample.bodyLines, fields.bodyLines);
  push('hasBody', sample.hasBody, fields.hasBody);
  return changes;
}

/**
 * 把一处字段差异渲染成一行人类可读文本（两个脚本共用同一措辞）。
 * @param {string} id
 * @param {string} rangeHint
 * @param {AnchorChange} change
 * @returns {string}
 */
export function formatChange(id, rangeHint, change) {
  /** @param {AnchorChange['from']} value */
  const show = (value) => (typeof value === 'string' ? JSON.stringify(value) : String(value));
  return `${id} :: ${rangeHint}  ${change.field} ${show(change.from)} → ${show(change.to)}`;
}
