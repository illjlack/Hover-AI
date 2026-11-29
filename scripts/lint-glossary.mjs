#!/usr/bin/env node
/**
 * 术语表静态检查（`docs/design/01-content-layers.md` §3.2 / §3.4 里「lint」那一半）。
 *
 * 为什么需要它：§3.4 明写「术语表由 lint + 人工共同维护」，但此前只有人工。
 * 一条 `one_line` 被写长、混进禁用词，或 `related` 指向已删除的 id，不会有任何提示，
 * 只会在用户悬停时看到一句糟糕的解释。本脚本把 §3.2 的字段约束变成可执行的闸。
 *
 * 口径来源（不另立标准）：
 *   - 必填字段 / `kind` / `verified` / `first_layer` 的取值，照抄
 *     `src/core/prompt/glossary.ts` 的 `validateEntry`；两处不一致时以那里为准，
 *     并同步改本文件的常量。
 *   - `one_line` 的字数、禁用词、`related` 引用，来自 01 §3.2 / §3.4 的 lint 清单。
 *
 * 两种跑法：
 *   node scripts/lint-glossary.mjs                 # 默认读 data/glossary.json
 *   node scripts/lint-glossary.mjs --json          # 机器可读，给测试/CI 断言
 *   node scripts/lint-glossary.mjs --skip-refs     # 不碰文件系统，无 L2 环境也能跑
 *
 * `source_refs` 有两类基准：OpenHarmony 图形栈（`rosen/...`，在 L2 的
 * `graphic_2d/` 下）与本仓库自身（`src/...`）。两者都要查，否则插件术语的
 * 合法引用会被误报成悬空。
 *
 * 退出码：有任何 ERROR 为 1；只有 WARN 或全过为 0。参数/读文件错误为 2。
 *
 * 对 `/home/developer/L2/` 只做只读 `existsSync`，绝不写、不改、不做 git 操作。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * `source_refs` 的图形栈基准目录（按顺序与 `REPO_ROOT` 一起尝试，命中任一即通过）。
 *
 * 1. 本值：设计文档里的 ref 形如 `rosen/modules/...`，而 `ls foundation/graphic`
 *    显示 `rosen/` 并不直接在 `graphic/` 下——它在 `graphic/graphic_2d/rosen/`。
 *    11 条图形栈 ref 全部在该基线下命中（2026-11-29 实测）。
 * 2. `REPO_ROOT`：插件自身的术语（`hoverai`/`budget` 等）`source_refs` 指向
 *    `src/extension.ts` 这类仓库内路径，属正常引用，不该被当成悬空。
 *
 * 换机器/换 SDK 布局时可用 `--refs-base` 覆盖图形栈基线，或用 `--skip-refs` 整体跳过。
 */
export const DEFAULT_REFS_BASE = '/home/developer/L2/source/foundation/graphic/graphic_2d';

/**
 * `source_refs` 的第二个 L2 基线：`docs/glossary-review-checklist.md` 的补齐记录用的是
 * 相对 `foundation/graphic` 的路径（如 `graphic_surface/interfaces/...`），而现存 11 条
 * 图形栈 ref 用 `rosen/...`（相对 `graphic_2d`）。两种约定都真实存在，故都试一遍。
 */
export const FOUNDATION_GRAPHIC_ROOT = '/home/developer/L2/source/foundation/graphic';

/** 必填的字符串字段（顺序与 01 §3.2 一致）。`kind`/`first_layer`/`version` 另行校验类型。 */
export const REQUIRED_STRING_FIELDS = Object.freeze([
  'id', 'term', 'one_line', 'analogy', 'detail', 'verified',
]);

/** 必填的字符串数组字段。 */
export const REQUIRED_ARRAY_FIELDS = Object.freeze([
  'aliases', 'forbidden_in_one_line', 'related', 'source_refs',
]);

/** 合法 `kind`（与 `glossary.ts` 的 `VALID_KINDS` 一致）。 */
export const VALID_KINDS = Object.freeze([
  'concept', 'class', 'mechanism', 'hardware', 'ipc', 'metric',
]);

/** 合法 `verified`（与 `glossary.ts` 的 `VALID_VERIFIED` 一致）。 */
export const VALID_VERIFIED = Object.freeze(['human', 'model_draft']);

/**
 * 合法 `first_layer`。
 *
 * 这里比 `validateEntry`（0–4）更严：术语只注入 L0–L3（01 §3.3 第 4 步的数量上限表
 * 只到 L3），L4 是追问路径、不调 `buildGlossaryBlock`。`first_layer = 4` 的条目
 * 永远选不中，属于写错了层级，按 ERROR 报出而不是静默接受。
 */
export const VALID_FIRST_LAYERS = Object.freeze([0, 1, 2, 3]);

/** `one_line` 的字数上限（01 §3.2）。 */
export const MAX_ONE_LINE = 20;

/** `id` 允许的字符集。 */
const ID_PATTERN = /^[a-z0-9_]+$/;

/**
 * @typedef {{ level: 'ERROR'|'WARN'; id: string; field: string; message: string }} Finding
 * @typedef {{
 *   skipRefs?: boolean;
 *   refsBase?: string;
 *   repoRoot?: string;
 *   fileExists?: (p: string) => boolean;
 * }} LintOptions
 * @typedef {{
 *   total: number;
 *   findings: Finding[];
 *   errorCount: number;
 *   warnCount: number;
 * }} LintResult
 * @typedef {{
 *   file: string | null;
 *   json: boolean;
 *   skipRefs: boolean;
 *   refsBase: string;
 * }} CliOptions
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string[]}
 */
function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * 跑全部规则，返回逐条发现。
 *
 * 纯函数：不读文件、不打印。`opts.fileExists` 可注入，测试用它证明
 * `skipRefs` 时**一次都没有**碰文件系统。
 *
 * @param {unknown[]} entries 已解析的术语表（顶层数组）
 * @param {LintOptions} [opts]
 * @returns {LintResult}
 */
export function lintGlossary(entries, opts = {}) {
  /** @type {Finding[]} */
  const findings = [];
  /** 记录 id 第一次出现的位置，用于重复检测。 */
  /** @type {Map<string, number>} */
  const seenIds = new Map();

  /**
   * @param {'ERROR'|'WARN'} level
   * @param {string} id
   * @param {string} field
   * @param {string} message
   */
  const push = (level, id, field, message) => {
    findings.push({ level, id, field, message });
  };

  const skipRefs = opts.skipRefs === true;
  const refsBase = opts.refsBase ?? DEFAULT_REFS_BASE;
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const fileExists = opts.fileExists ?? existsSync;
  // ref 解析顺序：图形栈基线（`graphic_2d` 与 `foundation/graphic` 两个都试），再本仓库。
  // 任一存在即可；全都不存在（没装 L2）时只提示一次，避免把每条 ref 都误报成 ERROR。
  // 该判定在循环外做，也让 `skipRefs` 时可以完全绕过文件系统。
  /** @type {string[]} */
  const l2Bases = [];
  let missingBaseWarned = false;
  if (!skipRefs) {
    for (const base of [refsBase, FOUNDATION_GRAPHIC_ROOT]) {
      if (fileExists(base)) l2Bases.push(base);
    }
    if (l2Bases.length === 0) {
      missingBaseWarned = true;
      push(
        'WARN', '-', 'source_refs',
        `基准目录不存在：${refsBase}，本次跳过全部 ref 检查（可用 --skip-refs 静默）`,
      );
    }
  }
  // 仓库自身基线必定存在（就是脚本所在处），始终参与解析。
  const refBases = [...l2Bases, repoRoot];
  // 全表 id 集合只算一次。`related` 可能指向后面才出现的条目，不能只看「已遍历过的」。
  const allIds = idsOf(entries);

  for (const [index, entry] of entries.entries()) {
    const label = isRecord(entry) && typeof entry.id === 'string' && entry.id.length > 0
      ? entry.id
      : `#${index + 1}`;

    if (!isRecord(entry)) {
      push('ERROR', label, '(entry)', '条目不是对象（01 §3.2 要求每条是 JSON 对象）');
      continue;
    }

    // ── 规则 1：必填字段齐全、类型正确 ────────────────────────────────
    for (const field of REQUIRED_STRING_FIELDS) {
      if (typeof entry[field] !== 'string') {
        push('ERROR', label, field, '必填字段缺失或不是字符串');
      }
    }
    for (const field of REQUIRED_ARRAY_FIELDS) {
      if (!isStringArray(entry[field])) {
        push('ERROR', label, field, '必填字段缺失或不是字符串数组');
      }
    }
    if (typeof entry.kind !== 'string') {
      push('ERROR', label, 'kind', '必填字段缺失或不是字符串');
    } else if (!VALID_KINDS.includes(entry.kind)) {
      push('ERROR', label, 'kind', `不是 ${VALID_KINDS.join(' / ')} 之一，实际「${entry.kind}」`);
    }
    if (typeof entry.first_layer !== 'number') {
      push('ERROR', label, 'first_layer', '必填字段缺失或不是数字');
    } else if (!Number.isInteger(entry.first_layer)) {
      push('ERROR', label, 'first_layer', `必须是整数，实际 ${entry.first_layer}`);
    } else if (!VALID_FIRST_LAYERS.includes(entry.first_layer)) {
      push(
        'ERROR', label, 'first_layer',
        `必须是 ${VALID_FIRST_LAYERS.join('/')} 之一，实际 ${entry.first_layer}`,
      );
    }
    if (typeof entry.version !== 'number') {
      push('ERROR', label, 'version', '必填字段缺失或不是数字');
    }

    // ── 规则 4：id 唯一且只含 [a-z0-9_] ──────────────────────────────
    if (typeof entry.id === 'string') {
      if (!ID_PATTERN.test(entry.id)) {
        push('ERROR', label, 'id', '只能包含小写字母、数字、下划线（[a-z0-9_]）');
      }
      const firstIndex = seenIds.get(entry.id);
      if (firstIndex !== undefined) {
        push('ERROR', label, 'id', `与第 ${firstIndex + 1} 条重复（id 必须唯一）`);
      } else {
        seenIds.set(entry.id, index);
      }
    }

    // ── 规则 2：one_line ≤20 字（按码点算，代理对不会被算成 2） ───────
    if (typeof entry.one_line === 'string') {
      const length = Array.from(entry.one_line).length;
      if (length > MAX_ONE_LINE) {
        push('ERROR', label, 'one_line', `长度 ${length} 超过 ${MAX_ONE_LINE} 字：「${entry.one_line}」`);
      }
    }

    // ── 规则 3：one_line 不得含 forbidden_in_one_line 里的词 ─────────
    // 大小写不敏感的子串匹配：有人写「Buffer」而黑名单是「buffer」时也要抓到。
    if (typeof entry.one_line === 'string' && isStringArray(entry.forbidden_in_one_line)) {
      const haystack = entry.one_line.toLowerCase();
      for (const word of entry.forbidden_in_one_line) {
        if (word.length === 0) continue;
        if (haystack.includes(word.toLowerCase())) {
          push('ERROR', label, 'one_line', `含禁用词「${word}」（forbidden_in_one_line）`);
        }
      }
    }

    // ── 规则 5 / 6：related 必须存在、不得指向自身 ────────────────────
    if (isStringArray(entry.related)) {
      const selfId = typeof entry.id === 'string' ? entry.id : null;
      for (const ref of entry.related) {
        if (selfId !== null && ref === selfId) {
          push('ERROR', label, 'related', '不能包含自身 id');
        } else if (!allIds.has(ref)) {
          push('ERROR', label, 'related', `指向不存在的 id「${ref}」`);
        }
      }
    }

    // ── 规则 7：source_refs 指向的文件必须存在（只读检查，可跳过） ────
    if (isStringArray(entry.source_refs)) {
      if (entry.source_refs.length === 0) {
        push('WARN', label, 'source_refs', '为空数组（允许，但建议补上可核对的源码位置）');
      } else if (!skipRefs && !missingBaseWarned) {
        for (const ref of entry.source_refs) {
          // 绝对路径原样查；相对路径依次试图形栈基线与仓库根，任一命中即通过。
          const candidates = path.isAbsolute(ref)
            ? [ref]
            : refBases.map((base) => path.join(base, ref));
          if (!candidates.some((abs) => fileExists(abs))) {
            push('ERROR', label, 'source_refs', `ref 不存在：${ref}（已试 ${refBases.join(' / ')}）`);
          }
        }
      }
    }

    // ── 规则 8：verified 只能是 human / model_draft ──────────────────
    if (typeof entry.verified === 'string' && !VALID_VERIFIED.includes(entry.verified)) {
      push(
        'ERROR', label, 'verified',
        `只能是 ${VALID_VERIFIED.join(' / ')}，实际「${entry.verified}」`,
      );
    }
  }

  const errorCount = findings.filter((f) => f.level === 'ERROR').length;
  const warnCount = findings.length - errorCount;
  return { total: entries.length, findings, errorCount, warnCount };
}

/**
 * 全表 id 集合（含重复项）。从 entries 现算，不依赖遍历顺序：`related` 可以指向
 * 后面才出现的条目。
 *
 * @param {unknown[]} entries
 * @returns {Set<string>}
 */
function idsOf(entries) {
  /** @type {Set<string>} */
  const ids = new Set();
  for (const entry of entries) {
    if (isRecord(entry) && typeof entry.id === 'string' && entry.id.length > 0) {
      ids.add(entry.id);
    }
  }
  return ids;
}

/**
 * 一行汇总，格式固定，测试直接断言。
 *
 * @param {LintResult} result
 * @returns {string}
 */
export function summarize(result) {
  return `术语表 lint：${result.total} 条，ERROR ${result.errorCount}，WARN ${result.warnCount}`;
}

/**
 * @param {string[]} argv
 * @returns {CliOptions}
 */
function parseArgs(argv) {
  /** @type {CliOptions} */
  const opts = { file: null, json: false, skipRefs: false, refsBase: DEFAULT_REFS_BASE };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--skip-refs') opts.skipRefs = true;
    else if (arg === '--refs-base') {
      const value = argv[i + 1];
      if (value === undefined) throw new Error('--refs-base 后面缺少目录');
      opts.refsBase = value;
      i += 1;
    } else if (arg !== undefined && arg.startsWith('-')) {
      throw new Error(`未知参数：${arg}`);
    } else if (opts.file === null && arg !== undefined) {
      opts.file = arg;
    } else {
      throw new Error(`只能指定一个术语表文件，多余参数：${arg}`);
    }
  }
  return opts;
}

function main() {
  /** @type {CliOptions} */
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR - args: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  const file = opts.file ?? path.join(REPO_ROOT, 'data', 'glossary.json');
  /** @type {unknown[]} */
  let entries;
  try {
    const parsed = /** @type {unknown} */ (JSON.parse(readFileSync(file, 'utf8')));
    if (!Array.isArray(parsed)) {
      throw new Error('顶层必须是数组（见 01 §3.2）');
    }
    entries = parsed;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (opts.json) {
      console.log(JSON.stringify({ file, error: message }, null, 2));
    } else {
      console.error(`ERROR - glossary: 读取/解析失败：${file}\n  ${message}`);
    }
    process.exit(2);
  }

  const result = lintGlossary(entries, {
    skipRefs: opts.skipRefs,
    refsBase: opts.refsBase,
  });

  if (opts.json) {
    console.log(JSON.stringify({
      file,
      total: result.total,
      skippedRefs: opts.skipRefs,
      errors: result.findings.filter((f) => f.level === 'ERROR'),
      warnings: result.findings.filter((f) => f.level === 'WARN'),
      summary: { errors: result.errorCount, warnings: result.warnCount },
    }, null, 2));
  } else {
    // 每条一行：`LEVEL <id> <字段>: 说明`，id 与字段都在行首附近，便于 grep 定位。
    for (const f of result.findings) {
      console.log(`${f.level} ${f.id} ${f.field}: ${f.message}`);
    }
    console.log(summarize(result));
  }

  process.exit(result.errorCount > 0 ? 1 : 0);
}

// 只在直接执行时跑 CLI；被测试 import 时不读文件、不 exit。
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
