/**
 * 缓存键（`content_key`）与 `body_hash` 的唯一实现。
 *
 * 公式来源（唯一权威，本文不另立公式）：
 * - 十段 key：`docs/design/02-cache-and-data.md` §2.2
 * - `body_hash`：`02` §2.4（体定位 → 归一化 → sha256 取前 16 字节）
 * - 扩展名 → `lang`：`docs/design/04-symbol-resolution.md` §2.2.1
 *
 * 接口签名：`docs/notes/m1-contracts.md` §2（一个不多一个不少）。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`（契约 §0.1），
 * 只用 Node 内置 `node:crypto`。
 */

import { createHash } from 'node:crypto';

/** 段分隔符：Unit Separator（02 §2.2）。路径、限定名、hex 串里都不会出现它。 */
const UNIT_SEP = '\u001f';

/** key 公式自身版本（02 §2.2：R2 已从 1 加到 2，硬编码，不进输入）。 */
const KEY_VERSION = 2;

/** 占位符里用来包住字面量索引的字符（源码里不会出现的控制字符）。 */
const NUL = '\u0000';

/**
 * 字面量占位符：`"` + NUL + 索引 + NUL + `"`。
 * 引号保留（02 §2.4 第二步规则 0），内容换成索引；占位符本身不含空白、
 * 不含 `//` 与 `/*`，因此不会被后续的折叠空白 / 去注释破坏。
 */
const PLACEHOLDER = /"\u0000(\d+)\u0000"/g;

/** 契约 §2 的 key 输入。行号**不在**其中：行号平移不得让 key 变（02 §2.2 P3）。 */
export interface ContentKeyInput {
  layer: number; // 0..2 在用
  promptVersion: number; // 该层整数
  lang: 'cpp' | 'c' | 'ets' | 'ts';
  relPath: string; // 相对工作区根，POSIX
  qualName: string | null; // 含自身；null 时内部走 '!' ‖ name
  name: string;
  ordinal: number;
  signature: string; // 原始（未归一化）
  body: string; // 原始（未归一化）
  glossaryVersion: number;
  projectCtxVersion: number;
  explanationIdentity?: string;
}

/** sha256(utf8(text)) 的**前 16 字节**，输出 32 字符小写 hex（02 §2.3）。 */
function sha256Hex16(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest().subarray(0, 16).toString('hex');
}

/**
 * 02 §2.2：`qual_seg = qual_name IS NOT NULL ? qual_name : ('!' ‖ name)`。
 *
 * 不能写成 `''`（会和"名为空"混淆），也不能写成字符串 `"null"`（会和真的
 * 名叫 `null` 的符号相撞）。`!` 开头的段不可能与真实的 C++ 限定名冲突。
 */
export function qualSeg(qualName: string | null, name: string): string {
  return qualName ?? '!' + name;
}

/**
 * 02 §2.4 第二步：签名段与体段共用的归一化。
 *
 * 顺序（颠倒任何一步都会让字符串字面量被错误处理，02 §2.4 实测三类错误）：
 *   0. 字面量占位（把 `"..."` / `'...'` 连内部转义整体换成占位符，原文存数组）
 *   1. 去注释 → 折叠空白（空格/Tab/CR/LF → 单个空格）→ trim
 *   2. 把占位符换回原文
 *
 * 为什么把「占位」与「去注释」放在同一遍扫描里：要正确认出注释里出现的
 * `'`（`// don't ...`）就必须先认得注释边界，否则一个引号会把后面整段代码
 * 当成字面量。同一遍中"先判定字面量起点、再丢弃注释"，等价于「先占位、
 * 再剥注释」，但顺带修好了「块注释里含行注释标记」这类输入
 * （纯正则链会先被 `//` 吃掉块注释的结尾）。
 * 「折叠空白」仍然在占位**之后**做，这是 P7（字符串内空白不折叠）的关键。
 */
export function normalize(text: string): string {
  const { masked, literals } = maskLiteralsAndComments(text);
  // 折叠空白并 trim：CR（`\r\n`）在这里被吞掉，所以 Win/Unix 换行归一。
  const folded = masked.replace(/\s+/g, ' ').trim();
  // 最后把占位符换回原文：字面量内部的空白、`//`、`/*` 都原样保留。
  return folded.replace(PLACEHOLDER, (whole: string, rawIndex: string): string => {
    const index = Number.parseInt(rawIndex, 10);
    return literals[index] ?? whole;
  });
}

/** 一遍扫描：把字面量换成占位符，同时丢弃注释（见 `normalize` 的顺序说明）。 */
function maskLiteralsAndComments(text: string): { masked: string; literals: string[] } {
  const literals: string[] = [];
  const chunks: string[] = [];
  const length = text.length;
  let i = 0;

  while (i < length) {
    const ch = text.charAt(i);
    const next = text.charAt(i + 1);

    if (ch === '/' && next === '/') {
      // 行注释：丢到行尾，保留换行给后续折叠（避免把两行粘成一个 token）。
      const newline = text.indexOf('\n', i + 2);
      i = newline === -1 ? length : newline;
      chunks.push(' ');
      continue;
    }

    if (ch === '/' && next === '*') {
      // 块注释：丢到 `*/`；未闭合时丢到文末（与正则 `[\s\S]*?` 的行为不同，
      // 但未闭合的块注释本来就吞掉后续所有代码，丢掉更接近真实语义）。
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? length : end + 2;
      chunks.push(' ');
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < length) {
        const c = text.charAt(j);
        if (c === '\\') {
          // 转义：连同被转义字符一起整体保留在字面量内。
          j += 2;
          continue;
        }
        j += 1;
        if (c === quote) break;
      }
      const end = Math.min(j, length);
      literals.push(text.slice(i, end));
      chunks.push('"' + NUL + String(literals.length - 1) + NUL + '"');
      i = end;
      continue;
    }

    chunks.push(ch);
    i += 1;
  }

  return { masked: chunks.join(''), literals };
}

/**
 * 02 §2.4 的唯一公式：`sha256(normalize(sig) ‖ 0x1F ‖ normalize(body))[0..16]`。
 *
 * 拼接用 `0x1F` 而不是空串：否则 `sig="ab", body="c"` 与 `sig="a", body="bc"`
 * 会得到同一个 hash。
 */
export function bodyHash(signature: string, body: string): string {
  return sha256Hex16(normalize(signature) + UNIT_SEP + normalize(body));
}

/**
 * 02 §2.2 的十段公式，返回前 16 字节的 hex（32 字符）。
 *
 * 段序：key_version、layer、prompt_version、lang、rel_path、qual_seg、
 *       ordinal、body_hash_hex、glossary_version、project_ctx_version。
 * 十进制整数按 `String(n)` 拼，不做补零（口径固定，测试里逐段钉死）。
 */
export function contentKey(input: ContentKeyInput): string {
  const segments = [
    String(KEY_VERSION),
    String(input.layer),
    String(input.promptVersion),
    input.lang,
    input.relPath,
    qualSeg(input.qualName, input.name),
    String(input.ordinal),
    bodyHash(input.signature, input.body),
    String(input.glossaryVersion),
    String(input.projectCtxVersion),
  ];
  if (input.explanationIdentity !== undefined) segments.push(input.explanationIdentity);
  return sha256Hex16(segments.join(UNIT_SEP));
}

/** 04 §2.2.1 的扩展名 → lang 映射表（唯一权威，本文逐条照抄，不增不减）。 */
const EXTENSION_TO_LANG: Readonly<Record<string, 'cpp' | 'c' | 'ets' | 'ts'>> = {
  '.cpp': 'cpp',
  '.cc': 'cpp',
  '.cxx': 'cpp',
  '.c++': 'cpp',
  '.hpp': 'cpp',
  '.hxx': 'cpp',
  '.hh': 'cpp',
  '.h++': 'cpp',
  '.ipp': 'cpp',
  '.c': 'c',
  // `.h` 判 cpp 不判 c：理由见 04 §2.2.1 的「`.h` 为什么判 cpp」块。
  '.h': 'cpp',
  '.ets': 'ets',
  '.ts': 'ts',
  '.mts': 'ts',
  '.cts': 'ts',
};

/**
 * 04 §2.2.1：按文件名扩展名判定 `lang`，无法判定返回 `null`。
 *
 * 只按扩展名，**绝不从 VS Code 的 `languageId` 转换**（04 §2.2.1 的 W32）：
 * 这样 CLI 与扩展两个入口对同一文件得到同一个 `lang`。
 */
export function langFromPath(relPath: string): 'cpp' | 'c' | 'ets' | 'ts' | null {
  const lastSlash = Math.max(relPath.lastIndexOf('/'), relPath.lastIndexOf('\\'));
  const base = relPath.slice(lastSlash + 1);
  const dot = base.lastIndexOf('.');
  // `dot <= 0`：没有扩展名，或文件名本身以 `.` 开头且没有第二个点（`.cpp`）。
  if (dot <= 0) return null;
  const ext = base.slice(dot).toLowerCase();
  return EXTENSION_TO_LANG[ext] ?? null;
}

/**
 * 02 §2.4 第一步：括号深度感知定位函数体。
 *
 * 从 `searchFrom` 起线性扫描，**同时**跟踪圆括号/方括号深度 `pd`：
 * - `(` `[` → `pd++`
 * - `)` `]` → `pd = max(0, pd - 1)`（夹到 0：lambda 捕获列表等场景下
 *   从表达式中间起算时 `]` 会先把 `pd` 减成负数，见 02 §2.4 的实测 4 例）
 * - `{` 且 `pd === 0` → 函数体起点
 * - `;` 且 `pd === 0` → 纯声明，返回 null
 *
 * 不能"找第一个 `{`"：默认参数里的 `= {}` / `= {1,2,3}` / `std::array<int,3>{}`
 * 的花括号深度同样是 0，但在参数列表的圆括号内部（实测 570 个定义被误判）。
 *
 * 从该 `{` 起做花括号计数，深度归零处即 `}`。找不到闭合返回 null。
 */
export function locateBody(
  source: string,
  searchFrom: number,
): { open: number; close: number } | null {
  const start = Math.max(0, Math.min(searchFrom, source.length));
  let pd = 0;
  let open = -1;

  for (let i = start; i < source.length; i += 1) {
    const ch = source.charAt(i);
    if (ch === '(' || ch === '[') {
      pd += 1;
    } else if (ch === ')' || ch === ']') {
      pd = pd > 0 ? pd - 1 : 0;
    } else if (ch === '{' && pd === 0) {
      open = i;
      break;
    } else if (ch === ';' && pd === 0) {
      return null;
    }
  }

  if (open === -1) return null;

  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    const ch = source.charAt(i);
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { open, close: i };
    }
  }

  return null;
}
