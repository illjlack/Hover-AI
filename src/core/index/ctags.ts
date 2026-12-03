/**
 * Universal Ctags `tags` 文件的只读索引（`.codeindex/*.tags`）。
 *
 * 设计依据（唯一权威，本文不另立字段表）：
 * - `docs/design/04-symbol-resolution.md` §1.3（格式实测与三条硬伤）、§7.3.2（行号漂移的
 *   检测与纠偏）、§6.2（头/实现配对，本模块不实现）、§8.1（`CallEdge` 的字段口径）；
 * - `docs/design/02-cache-and-data.md` §2.1（`rel_path` 相对工作区根）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 这个索引能回答什么、不能回答什么（读代码前先看这段）
 * ─────────────────────────────────────────────────────────────────────────
 * **能**：给定符号名，返回它在哪个文件的第几行，以及 ctags 已经算好的 `class:` /
 * `namespace:` / `typeref:` 扩展字段。这是 tags 的全部信息。
 *
 * **不能**：「谁调用了它」。tags **只含定义、不含引用**——本仓库实测
 * `grep -c "roles:" graphic.tags` 为 0，u-ctags 未开启 `--extras=+r` 输出引用标签，
 * 也没有 `extras:` 字段。`findCallees` 因此**不返回调用关系**（语义见该方法自己的说明）。
 * 调用关系由 `src/core/parse/extract.ts` 用 tree-sitter 就地解析当前文件得到，
 * 不经过本模块。**任何把 tags 当引用来源的实现都是错的**（04 §1.3 的横幅与 §1.3.2）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么自己做流式读取，而不是 `readFileSync` + `split('\n')`
 * ─────────────────────────────────────────────────────────────────────────
 * 机器上**没有 ctags / cscope 二进制**（`command -v ctags cscope` 均为空，04 §1.3.4），
 * 所以只能自己解析文本。实测两个索引的体积：
 *
 * | 文件 | 行数 | 体积 | 全量顺扫 |
 * |---|---|---|---|
 * | `graphic.tags` | 202,231 | 42 MB | ~67 ms |
 * | `all.tags` | 941,728 | 213 MB | ~357 ms |
 *
 * `readFileSync` 后 `split('\n')` 会把 213 MB 的字符串再加 94 万个字符串对象全部常驻，
 * 一次查询就付这个代价是不可接受的。本模块的做法：
 *
 * 1. **打开文件后不读内容**，只 `fstat` 拿大小、读头 16 KB 判 `_TAG_FILE_SORTED`；
 * 2. **二分查找**：tags 是**按字节序排好序**的（实测 `graphic.tags` / `all.tags`
 *    各 0 行乱序），用「文件偏移 + 读单行」做 lowerBound，一次查询 ~log2(94 万) ≈ 20
 *    次 `readSync`，实测 7 次查询共 4 ms；
 * 3. 排序信息缺失（`_TAG_FILE_SORTED` 为 0 或没有该头）时退化为**按需顺扫 + 按名缓存**，
 *    只缓存被查过的名字，不把全库装进内存。
 *
 * 反过来说：`stats()` 需要全量扫一遍（04 §1.3 的 kind 分布就是这么数出来的），
 * 所以它**懒执行且只跑一次**——不要放在高频路径上。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 行号的可信度（04 §7.3.2）
 * ─────────────────────────────────────────────────────────────────────────
 * tags 是某个时刻的快照。实测全库抽样 2,000 条：**96.5% 的行号就是定义行**，剩下
 * 3.5% 漂了（上游 `repo sync` / 本地补丁都会让行号整体移动，且漂移通常 ≥3 行、
 * 不会小幅抖动）。本模块的默认行为是**原样返回索引里的行号**（快速、无 IO）；
 * 需要「真实定义位置」时传 `correctDrift: true`，按 §7.3.2 的算法：先看索引行是否
 * 还含符号名，否则在 ±`driftWindow`（默认 200）行内交替向两侧找，找到就改行号，
 * **窗口内找不到就返回 `null`**——给一个错的函数位置比不给更糟。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`；不做任何写操作（**只读**打开）。
 */

import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';

/** 读一行时首次分配的窗口；超长行按 2 倍扩，直到 `LINE_CHUNK_MAX`。 */
const LINE_CHUNK_START = 512;
const LINE_CHUNK_MAX = 4 * 1024 * 1024;

/** 二分查找时读名字的窗口（tags 行首字段是符号名，实测平均 27 字符）。 */
const NAME_PROBE_BYTES = 1024;

/** 头区读取窗口（伪标签行只有 11 行、每行 < 120 字节；16 KB 足够且不用怀疑）。 */
const HEADER_BYTES = 16 * 1024;

/** `_TAG_FILE_SORTED` 的取值（tags 文件头第 2 个字段）。 */
export type TagSortOrder = 0 | 1 | 2;

/** 扩展字段里能给出作用域的五种键（ctags 对枚举值用 `enum:`，对成员用 `class:` 等）。 */
export type TagScopeKind = 'class' | 'struct' | 'union' | 'namespace' | 'enum' | null;

/**
 * 一条 tag（一个符号的**一处定义**）。
 *
 * 注意 `line` 的取值域：ctags 用 `--excmd=number` 时地址栏是 `347;"`，一定有行号；
 * 但若有人用 `--excmd=pattern` 重新生成，地址栏会变成 `/^...$/;"`，此时 `line`
 * 取 `0` 表示**未知**（ctags 不会产出第 0 行，所以 0 不会与真实行号冲突）。
 */
export interface TagEntry {
  /** 符号名。**可能带限定前缀**（ctags 对同一符号会同时输出裸名与限定名两条）。 */
  name: string;
  /** 定义所在文件的**绝对路径**（tags 里的第 2 字段原样，POSIX 分隔符）。 */
  file: string;
  /** 定义行号，1-based；`0` = 未知（见上）。 */
  line: number;
  /** ctags 的 kind 单字母：`f`/`m`/`c`/`s`/`u`/`n`/`e`/`v`/`d`/`t`/`g`；缺失为空串。 */
  kind: string;
  /** 外层作用域（`class:` / `namespace:` 等的值），**不含自身**；无作用域为 `null`。 */
  scope: string | null;
  /** 作用域来自哪个扩展字段（决定 `scope` 是类还是命名空间）。 */
  scopeKind: TagScopeKind;
  /** `typeref:typename:bool` 去掉前缀后的 `bool`；没有该字段为 `null`。 */
  typeref: string | null;
  /** 是否带 `file:` 标记（C/C++ 里的文件内可见符号，ctags 用空值标记）。 */
  fileScope: boolean;
  /** 原始行文本（调试与测试比对用，不参与任何判断）。 */
  raw: string;
}

/** `findDefinition` 的选项。 */
export interface FindDefinitionOptions {
  /**
   * 优先返回的定义文件：**绝对路径**或**相对工作区根**的路径都接受。
   *
   * 为什么需要它：C++ 的同名函数非常常见（`Instance` 在 `graphic.tags` 里有 **67** 条
   * 定义），同一个名字在多个类里各有一份。调用方已经知道「我在看哪个文件」，
   * 同文件优先是唯一不靠猜的收敛策略（04 §2.5 的「按 receiver 过滤」未验证，本模块不做）。
   */
  preferredFile?: string;
  /**
   * 是否按 04 §7.3.2 纠偏行号（先看索引行是否含符号名，否则在 ±`driftWindow` 内找）。
   * 默认 `false`：不读源文件，纯索引查询；纠偏结果仍然对不上时返回 `null`。
   */
  correctDrift?: boolean;
}

/** `createTagIndex` 的选项。 */
export interface TagIndexOptions {
  /**
   * 工作区根的绝对路径，用于把 tag 的绝对路径换成 `SymbolContext.relPath`（02 §2.1）。
   *
   * **不给就返回 `null`**：`_TAG_PROC_CWD` 是 ctags 运行时的 cwd（实测
   * `/home/developer/`），不是工作区根，拿它当 `rel_path` 基准会得到一个看起来
   * 对、其实错的相对路径。宁可 null——「绝不猜」是 04 §8.2 第 14 行的原话。
   */
  rootDir?: string;
  /** 纠偏窗口（行）。04 §7.3.2 取 ±200；`0` 表示只检查索引行本身。 */
  driftWindow?: number;
  /**
   * tags 里 `file` 字段是**相对路径**时的基准目录（绝对路径）。
   *
   * 两种索引的 `file` 字段形态不同，必须区分：
   * - 本仓库自建的 `.codeindex/*.tags`：**绝对路径**
   *   （实测 `/home/developer/L2/source/...`，见文件头与 04 §1.3.1）；
   * - `ohos-wsl-reading` 生成的 `.reading-index/<scope>/generations/<gen>/tags`：
   *   **相对路径**，基准是头部的 `_TAG_PROC_CWD`（实测 `/srv/projects/L2/`）。
   *
   * 不传时按「绝对路径」处理（`entry.file` 原样），与旧行为逐字节一致。
   * 传了就把相对路径拼到这个目录下，得到绝对路径——上层
   * （`cross-file-callers` 的 `relativePath`、纠偏时的 `readFileSync`）都按绝对路径用。
   */
  baseDir?: string;
}

/** `stats()` 的结果（全量扫一遍得到，懒执行）。 */
export interface TagIndexStats {
  /** 数据行数（不含 `!` 开头的伪标签行）。 */
  entries: number;
  /** 去重后的文件数。 */
  files: number;
}

/** tags 索引的只读句柄。 */
export interface TagIndex {
  /** 索引文件路径（调试与日志用）。 */
  readonly tagsPath: string;
  /** 文件头声明的排序方式：`1` 字节序已排序、`2` 忽略大小写已排序、`0` 未声明/未排序。 */
  readonly sortOrder: TagSortOrder;
  /** 按名字查**一处**定义（排序规则见实现里的 `scoreEntry`）。查不到返回 `null`。 */
  findDefinition(name: string, opts?: FindDefinitionOptions): TagEntry | null;
  /** 按名字查**全部**定义（同名多文件时用来判「是否唯一」）。 */
  findDefinitions(name: string): TagEntry[];
  /**
   * 反查「定义在 `filePath:line` 的这个符号自己」的 tag 元数据。
   *
   * **这不是「它调用了谁」。** tags 不含引用关系（见文件头），`CallEdge` 的 callees
   * 由 `extract.ts` 的 AST 扫描得出。本方法等价于「这个位置在索引里登记的是哪个符号
   * 的哪条定义」，用于交叉校验与调试；实现需要一次全量顺扫（`graphic.tags` ~67 ms），
   * 所以**不要放在悬停路径上**。找不到返回 `[]`（确实没有登记）。
   */
  findCallees(filePath: string, line: number): TagEntry[];
  /** 数据行数与文件数；懒执行一次全量扫描并缓存。 */
  stats(): TagIndexStats;
  /** 绝对路径 → 相对工作区根（POSIX）；不在根下或未声明 `rootDir` 时返回 `null`。 */
  relativePath(absPath: string): string | null;
  /** 关闭文件描述符。重复调用安全。 */
  close(): void;
}

// ---------------------------------------------------------------------------
// 单行解析
// ---------------------------------------------------------------------------

/**
 * 解析一行 tag。伪标签行（`!` 开头，如 `!_TAG_FILE_FORMAT`）、空行、字段不足的行
 * 一律返回 `null`——调用方不需要区分「元数据」与「坏行」，两者都不该进索引。
 *
 * 格式（04 §1.3.1，`--output-format=u-ctags --excmd=number`）：
 *
 * ```text
 * AccessibilityObserver\t<绝对路径>\t347;"\tc\tline:347\tnamespace:OHOS::Rosen\tfile:
 * ^name                 ^file        ^地址   ^kind ^扩展字段……
 * ```
 *
 * 三个容易写错的地方：
 * 1. **地址栏带 `;"` 后缀**，直接 `Number()` 会得到 `NaN`；
 * 2. **`file:` 是空值标记**（`file:` 后面没有内容），不是「文件扩展字段」；
 * 3. 符号名**可能含空格**（`Math::Vec4::operator -`），所以不能按空白切分，
 *    必须按制表符切（tags 保证字段之间只有 `\t`）。
 */
export function parseTagLine(rawLine: string): TagEntry | null {
  if (rawLine === '' || rawLine.startsWith('!')) return null;
  const text = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  const fields = text.split('\t');
  if (fields.length < 3) return null;

  const name = fields[0];
  const file = fields[1];
  if (name === undefined || name === '' || file === undefined || file === '') return null;

  // kind：ctags 的 kind 是单字母；`--fields=+K` 会给长名（如 `function`），两种都收。
  const kindField = fields[3] ?? '';
  const kind = /^[A-Za-z]$/.test(kindField) ? kindField : '';

  // 扩展字段：`key:value`；`file:` 的 value 是空串。kind 字段本身没有冒号，跳过。
  let extScope: string | null = null;
  let extScopeKind: TagScopeKind = null;
  let typeref: string | null = null;
  let fileScope = false;
  for (let i = 3; i < fields.length; i++) {
    const field = fields[i];
    if (field === undefined || field === '') continue;
    const colon = field.indexOf(':');
    if (colon < 0) continue;
    const key = field.slice(0, colon);
    const value = field.slice(colon + 1);
    if (key === 'file') {
      fileScope = true;
      continue;
    }
    if (key === 'typeref' && value !== '') {
      // ctags 写的是 `typeref:typename:bool`，前面那层是类型语法的种类（typename/struct/…）。
      const innerColon = value.indexOf(':');
      typeref = innerColon >= 0 ? value.slice(innerColon + 1) : value;
      continue;
    }
    if (key === 'class' || key === 'struct' || key === 'union' || key === 'namespace' || key === 'enum') {
      // 优先级即此处的先后顺序：类作用域比命名空间更能说明「这个符号属于谁」。
      // 一条 tag 一般只带其中一种；万一多带，取更具体的那一种。
      if (extScope === null || extScopeKind === 'namespace') {
        extScope = value === '' ? null : value;
        extScopeKind = extScope === null ? null : key;
      }
    }
  }

  // 行号：`line:` 扩展字段是权威；没有就退到地址栏（`347;"`）。
  let line = 0;
  const lineField = readLineField(text);
  if (lineField !== null) {
    line = lineField;
  } else {
    const address = (fields[2] ?? '').replace(/;"$/, '');
    if (/^\d+$/.test(address)) line = Number(address);
  }

  return {
    name,
    file,
    line,
    kind,
    scope: extScope,
    scopeKind: extScopeKind,
    typeref,
    fileScope,
    raw: text,
  };
}

/** 从原始行里取 `line:` 扩展字段的数值；没有或不是数字返回 `null`。 */
function readLineField(text: string): number | null {
  const match = /(?:^|\t)line:(\d+)(?:\t|$)/.exec(text);
  if (match === null) return null;
  const value = match[1];
  return value === undefined ? null : Number(value);
}

// ---------------------------------------------------------------------------
// 文件读取原语（只用 fd + readSync，绝不整文件读进内存）
// ---------------------------------------------------------------------------

/** 从 `from` 读最多 `length` 字节（latin1：字节与字符一一对应，符号名可以按字符比较）。 */
function readAt(fd: number, size: number, from: number, length: number): string {
  const want = Math.max(0, Math.min(length, size - from));
  if (want === 0) return '';
  const buf = Buffer.allocUnsafe(want);
  let got = 0;
  while (got < want) {
    const n = readSync(fd, buf, got, want - got, from + got);
    if (n <= 0) break;
    got += n;
  }
  return buf.toString('latin1', 0, got);
}

/** `from` 处或之后第一个换行符的**绝对偏移**；没有返回 -1。 */
function indexOfNewline(fd: number, size: number, from: number): number {
  let pos = from;
  while (pos < size) {
    const chunk = readAt(fd, size, pos, 64 * 1024);
    if (chunk === '') return -1;
    const nl = chunk.indexOf('\n');
    if (nl >= 0) return pos + nl;
    pos += chunk.length;
  }
  return -1;
}

/** `offset` 之后（含）的第一行行首偏移。`offset` 本身不是行首时返回下一行行首。 */
function lineStartAtOrAfter(fd: number, size: number, offset: number): number {
  if (offset <= 0) return 0;
  if (readAt(fd, size, offset - 1, 1) === '\n') return offset;
  const nl = indexOfNewline(fd, size, offset);
  return nl < 0 ? size : nl + 1;
}

/** 行首偏移 `lineStart` 的下一行行首；文件末尾返回 `size`。 */
function nextLineStart(fd: number, size: number, lineStart: number): number {
  const nl = indexOfNewline(fd, size, lineStart);
  return nl < 0 ? size : nl + 1;
}

/** 读 `offset`（必须是行首）开始的一整行（不含换行符），并给出下一行行首。 */
function readLineAt(fd: number, size: number, offset: number): { text: string; next: number } {
  let length = LINE_CHUNK_START;
  for (;;) {
    const chunk = readAt(fd, size, offset, length);
    const nl = chunk.indexOf('\n');
    if (nl >= 0) return { text: chunk.slice(0, nl), next: offset + nl + 1 };
    if (offset + chunk.length >= size) return { text: chunk, next: size };
    if (length >= LINE_CHUNK_MAX) return { text: chunk, next: offset + chunk.length };
    length *= 2;
  }
}

/** 读文件头：排序声明 + 首个数据行的偏移（伪标签行 `!` 开头）。 */
function readHeader(fd: number, size: number): { sortOrder: TagSortOrder; dataStart: number } {
  const head = readAt(fd, size, 0, HEADER_BYTES);
  if (head === '') return { sortOrder: 0, dataStart: 0 };
  let sortOrder: TagSortOrder = 0;
  let offset = 0;
  for (const line of head.split('\n')) {
    const next = offset + line.length + 1;
    if (line.startsWith('!')) {
      const fields = line.split('\t');
      if (fields[0] === '!_TAG_FILE_SORTED') {
        const declared = Number(fields[1]);
        sortOrder = declared === 1 || declared === 2 ? declared : 0;
      }
      offset = Math.min(next, size);
      continue;
    }
    return { sortOrder, dataStart: Math.min(offset, size) };
  }
  // 整个头区都是伪标签行（空文件 / 只有 11 行头）：数据从 head 之后开始。
  return { sortOrder, dataStart: Math.min(offset, size) };
}

// ---------------------------------------------------------------------------
// 候选排序
// ---------------------------------------------------------------------------

/** 匿名命名空间在 ctags 里的两种写法：`__anonxxxx`（libclang/ctags 内部名）与 `(anonymous …)`。 */
function isAnonymousScope(scope: string | null): boolean {
  if (scope === null) return false;
  return scope.includes('__anon') || scope.includes('anonymous');
}

/** 文件扩展名的「实现 > 声明」序：查定义位置时 `.cpp` 优先于 `.h`（04 §6.2 规则 1 的排序方向）。 */
function extensionRank(file: string): number {
  const lower = file.toLowerCase();
  if (/\.(?:cpp|cc|cxx|c\+\+)$/.test(lower)) return 0;
  if (/\.(?:h|hpp|hh|hxx)$/.test(lower)) return 10;
  return 20;
}

/** 两个路径是否指向同一文件；`preferred` 允许是相对工作区根的路径（`02` §2.1）。 */
function sameFile(tagFile: string, preferred: string): boolean {
  const a = tagFile.replace(/\\/g, '/');
  const b = preferred.replace(/\\/g, '/');
  if (a === b) return true;
  return a.endsWith(b.startsWith('/') ? b : `/${b}`);
}

/**
 * 给候选定义打分（**越小越优先**）。排序理由是 04 §2.5 / §7.3 的收敛观：
 * 1. 同文件（`preferredFile`）——调用方已经知道自己在哪个文件，同名函数里只有这一条
 *    是不用猜的；
 * 2. 非匿名命名空间——匿名 namespace 里的符号每个 TU 各有一份，跨文件引用它必然是
 *    巧合（本机实测 `SystemTime` 的 5 条定义里 4 条在各文件的匿名 namespace 里）；
 * 3. 函数 / 方法优先于类 / 变量 / 宏（查定义位置时前者的概率最高）；
 * 4. `.cpp` 优于 `.h`（看的是实现，不是声明）；
 * 5. 行号小者优先（稳定、可重复）。
 */
function scoreEntry(entry: TagEntry, preferredFile: string | undefined): number {
  let score = 0;
  if (preferredFile !== undefined && sameFile(entry.file, preferredFile)) score -= 1000;
  if (isAnonymousScope(entry.scope)) score += 500;
  if (entry.kind === 'f' || entry.kind === 'm') score -= 50;
  score += extensionRank(entry.file);
  return score;
}

/** 取符号名最后一段（`Math::Vec4::operator -` → `operator -`），纠偏时用来比对行文本。 */
function bareName(name: string): string {
  const cut = name.lastIndexOf('::');
  return cut < 0 ? name : name.slice(cut + 2);
}

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------

/**
 * 打开一个 tags 文件并建立索引句柄。**文件必须存在**，否则抛 `Error`——调用方应先
 * `existsSync`；本模块不把「索引缺失」伪装成「查无此符号」（那是两种事实，04 §7.3.3）。
 *
 * 打开时只读文件头 16 KB，不做任何全量扫描；查询时才按偏移读单行。
 */
export function createTagIndex(tagsPath: string, opts: TagIndexOptions = {}): TagIndex {
  const fd = openSync(tagsPath, 'r');
  let size: number;
  try {
    size = fstatSync(fd).size;
  } catch (err) {
    closeSync(fd);
    throw err;
  }

  const { sortOrder, dataStart } = readHeader(fd, size);
  const rootDir = opts.rootDir === undefined ? null : opts.rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const driftWindow = opts.driftWindow ?? 200;
  /** 相对 `file` 的基准目录（绝对、POSIX、无尾斜杠）；`null` = 索引里记的是绝对路径。 */
  const baseDir = opts.baseDir === undefined ? null : opts.baseDir.replace(/\\/g, '/').replace(/\/+$/, '');
  /** 把 tag 的 `file` 归一成绝对路径；索引里本来就是绝对路径时原样返回。 */
  const absoluteFile = (file: string): string => {
    if (baseDir === null) return file;
    const normalized = file.replace(/\\/g, '/');
    if (normalized.startsWith('/')) return normalized;
    return `${baseDir}/${normalized}`;
  };

  let closed = false;
  /** 已查过的名字（排序信息缺失时的顺扫缓存；有序路径也用它省掉重复二分）。 */
  const definitionsCache = new Map<string, TagEntry[]>();
  let statsCache: TagIndexStats | null = null;

  /** 有序文件：二分定位到名字相等的连续区间，再逐行收集。 */
  function scanSorted(name: string): TagEntry[] {
    const fold = sortOrder === 2;
    const target = fold ? name.toLowerCase() : name;

    // lowerBound：第一个 `key >= target` 的行首偏移。
    let lo = dataStart;
    let hi = size;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      const start = lineStartAtOrAfter(fd, size, mid);
      if (start >= hi) {
        // 中点在最后一行内部且已越过 `hi`：收窄右界，避免死循环。
        hi = mid;
        continue;
      }
      const probe = readAt(fd, size, start, NAME_PROBE_BYTES);
      const tab = probe.indexOf('\t');
      const probeName = tab < 0 ? '' : probe.slice(0, tab);
      const key = fold ? probeName.toLowerCase() : probeName;
      if (key === '' || key < target) {
        lo = nextLineStart(fd, size, start);
      } else {
        hi = start;
      }
    }

    const found: TagEntry[] = [];
    let pos = lo;
    while (pos < size) {
      const { text, next } = readLineAt(fd, size, pos);
      const entry = parseTagLine(text);
      if (entry === null) {
        // 坏行 / 伪标签行：不中断扫描，但也不参与比较。
        pos = next;
        continue;
      }
      const key = fold ? entry.name.toLowerCase() : entry.name;
      if (key !== target) break;
      found.push(entry);
      pos = next;
    }
    return found;
  }

  /** 未排序文件：顺扫全库，只留下名字相等的行（结果按名字缓存，避免重复 67–357 ms 扫描）。 */
  function scanLinear(name: string): TagEntry[] {
    const found: TagEntry[] = [];
    let pos = dataStart;
    while (pos < size) {
      const { text, next } = readLineAt(fd, size, pos);
      const entry = parseTagLine(text);
      if (entry !== null && entry.name === name) found.push(entry);
      pos = next;
    }
    return found;
  }

  function findDefinitions(name: string): TagEntry[] {
    if (closed || name === '') return [];
    const cached = definitionsCache.get(name);
    if (cached !== undefined) return cached;
    const scanned = sortOrder === 0 ? scanLinear(name) : scanSorted(name);
    // 相对路径索引在这里一次性折成绝对路径：下游（打分、纠偏、relativePath）都按
    // 绝对路径写，折一次比在每个调用点判断更不容易漏。
    const found = baseDir === null ? scanned : scanned.map((entry) => (
      entry.file.startsWith('/') ? entry : { ...entry, file: absoluteFile(entry.file) }
    ));
    definitionsCache.set(name, found);
    return found;
  }

  /**
   * 按 04 §7.3.2 纠偏：索引行还含符号名 → 原样用；否则在 ±window 内交替向两侧找。
   * 窗口内找不到返回 `null`（宁可不给位置，也不给另一个函数的位置）。
   */
  function correctDrift(entry: TagEntry): TagEntry | null {
    let lines: string[];
    try {
      lines = readFileSync(entry.file, 'utf8').split('\n');
    } catch {
      // 源文件读不到（工作区不在本机）：无法验证，按「索引行就是答案」处理。
      return entry;
    }
    const needle = bareName(entry.name);
    const index = entry.line - 1;
    const contains = (row: number): boolean => {
      const text = lines[row];
      return text !== undefined && text.includes(needle);
    };
    if (index >= 0 && index < lines.length && contains(index)) return entry;
    for (let distance = 1; distance <= driftWindow; distance++) {
      const after = index + distance;
      if (after >= 0 && after < lines.length && contains(after)) {
        return { ...entry, line: after + 1 };
      }
      const before = index - distance;
      if (before >= 0 && before < lines.length && contains(before)) {
        return { ...entry, line: before + 1 };
      }
    }
    return null;
  }

  return {
    tagsPath,
    sortOrder,
    findDefinitions,
    findDefinition(name, findOpts: FindDefinitionOptions = {}): TagEntry | null {
      const candidates = findDefinitions(name);
      if (candidates.length === 0) return null;

      let best: TagEntry | null = null;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const entry of candidates) {
        const score = scoreEntry(entry, findOpts.preferredFile);
        if (score < bestScore) {
          bestScore = score;
          best = entry;
        }
      }
      if (best === null) return null;
      if (findOpts.correctDrift === true) return correctDrift(best);
      return best;
    },
    findCallees(filePath: string, line: number): TagEntry[] {
      if (closed) return [];
      const found: TagEntry[] = [];
      let pos = dataStart;
      while (pos < size) {
        const { text, next } = readLineAt(fd, size, pos);
        const entry = parseTagLine(text);
        if (entry !== null && entry.line === line && sameFile(absoluteFile(entry.file), filePath)) {
          found.push(baseDir === null ? entry : { ...entry, file: absoluteFile(entry.file) });
        }
        pos = next;
      }
      return found;
    },
    stats(): TagIndexStats {
      if (statsCache !== null) return statsCache;
      let entries = 0;
      const files = new Set<string>();
      let pos = dataStart;
      while (pos < size) {
        const { text, next } = readLineAt(fd, size, pos);
        const entry = parseTagLine(text);
        if (entry !== null) {
          entries++;
          files.add(entry.file);
        }
        pos = next;
      }
      statsCache = { entries, files: files.size };
      return statsCache;
    },
    relativePath(absPath: string): string | null {
      if (rootDir === null) return null;
      const normalized = absPath.replace(/\\/g, '/');
      if (!normalized.startsWith(`${rootDir}/`)) return null;
      return normalized.slice(rootDir.length + 1);
    },
    close(): void {
      if (closed) return;
      closed = true;
      definitionsCache.clear();
      closeSync(fd);
    },
  };
}
