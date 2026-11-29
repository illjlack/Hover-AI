/**
 * tree-sitter wasm 初始化与语言注册（契约见 `docs/notes/m1-contracts.md` §3.1）。
 *
 * 加载方式的两条硬约束（05 §2.2 / §0.5，已实测）：
 *
 * 1. **运行时模块必须走 `createRequire(anchor)`**，anchor 指向随包的
 *    `<baseDir>/dist/vendor/tree-sitter.cjs`。不能写裸 `require(...)`：
 *    `node --test` 跑 `.ts` 用的是原生 ESM（没有 `require`），裸写必
 *    `ReferenceError`；而真实宿主加载的是 esbuild 的 CJS 产物，两者环境不同。
 * 2. **`web-tree-sitter` 只允许 `import type`**（架构约束 D5：
 *    `test/unit/architecture.test.ts` 会断言 `src/core/**` 里不出现非
 *    `import type` 形式的 `web-tree-sitter` 引用；value import 会让 esbuild
 *    在产物里留下 `require("web-tree-sitter")`，宿主加载即崩）。
 *
 * 文件名与锁定版本一致：`web-tree-sitter@0.25.10` 的包内文件是
 * `tree-sitter.cjs` / `tree-sitter.wasm`（0.27.x 已改名，不要用新名）。
 *
 * 契约扩展说明（m1-contracts §3.1 允许在返回值里标注 fallback）：
 * `SyntaxHandle` 增加可选只读字段 `usedFallback`——当运行时 cjs 或任一 wasm
 * 来自 `node_modules/`（测试路径）而不是 `dist/vendor/` + `media/`（生产路径）
 * 时为 `true`，调用方应打一条 warn 日志。生产环境恒为 `false`。
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { existsSync } from 'node:fs';
import type { Language as TSLanguage, Node, Parser as TSParser, Tree } from 'web-tree-sitter';
// TODO(T2 已产出)：langFromPath 现由 src/core/cache/key.ts 提供，是 04 §2.2.1 映射表的唯一权威。
// 这里直接复用，不再维护第二份扩展名表。
import { langFromPath } from '../cache/key.ts';

/** 本项目解析层支持的四种 lang（02 §1.3 的取值域）。 */
type Lang = 'cpp' | 'c' | 'ets' | 'ts';

/**
 * wasm 运行时模块的结构类型。运行时对象由 `createRequire` 取得，
 * 类型从 `web-tree-sitter` 的 `import type` 派生（零 value import）。
 */
interface TreeSitterRuntime {
  Parser: typeof TSParser;
  Language: typeof TSLanguage;
}

export interface SyntaxHandle {
  /** 按文件名扩展名选语言；未支持的扩展名返回 null */
  parse(source: string, relPath: string): Tree | null;
  /** 释放（M1 不强制调用） */
  dispose(): void;
  /**
   * 契约扩展（m1-contracts §3.1 允许）：运行资源是否来自 node_modules 回退路径。
   * 生产（dist/vendor + media/）恒为 false；测试路径为 true，应记 warn。
   */
  readonly usedFallback?: boolean;
}

/** lang → grammar wasm 文件名（三个包都只在 npm 包根目录带一个 `.wasm`）。 */
const WASM_BY_LANG: Readonly<Record<Lang, string>> = {
  cpp: 'tree-sitter-cpp.wasm',
  c: 'tree-sitter-c.wasm',
  ts: 'tree-sitter-typescript.wasm',
  // `.ets` 用 TypeScript grammar（04 §1.8.3 实测错误率 0.7%，够用）。
  ets: 'tree-sitter-typescript.wasm',
};

/** wasm 文件名 → npm 包名（`media/` 缺失时的回退来源）。 */
const PACKAGE_BY_WASM: Readonly<Record<string, string>> = {
  'tree-sitter.wasm': 'web-tree-sitter',
  'tree-sitter-cpp.wasm': 'tree-sitter-cpp',
  'tree-sitter-c.wasm': 'tree-sitter-c',
  'tree-sitter-typescript.wasm': 'tree-sitter-typescript',
};

/**
 * 类头里夹在 `class` / `struct` / `union` 与**类名**之间的 C/C++ 导出宏。
 *
 * 三组：① 关键字；② 一个以上全大写宏名（`[A-Z][A-Z0-9_]*`，中间可隔空白，支持
 * `class V8_EXPORT V8_NODISCARD Scope` 这类连挂两个宏）；③ 类名标识符。
 */
const CLASS_HEAD_MACRO_RE = /\b(class|struct|union)(\s+(?:[A-Z][A-Z0-9_]*\s+)+)([A-Za-z_]\w*)/g;

/**
 * 类名之后允许出现的「这类写法是**定义/前向声明**」的证据：`{`、基类子句 `:`、
 * 前向声明的 `;`、`final`、注释，或字符串结尾。
 *
 * **不**接受 `=` / `[` / `,` / `)`：那几种后面跟的是变量名/初值/数组维度
 * （`struct TYPE NAME = { … }` 出现在宏体里、`struct AABB A, *PA;`），
 * 属于「类型 + 变量名」而不是「宏 + 类名」。
 *
 * `final` 放在这里不会让 `class FOO final {` 误伤：那一条里正则的「类名」位置
 * 落到的正是 `final` 本身，已被 NOT_A_CLASS_NAME 拒绝。
 */
const CLASS_DEFINITION_CONTINUATION = /^\s*(?:[{:;]|final\b|\/\*|\/\/|$)/;

/**
 * 小写开头的类名只在**确定是定义**时才遮蔽（`{` / `:`）；
 * 不接受 `;` 与 `final`：
 * - `;`：在小写名上更像 C 的「类型 + 变量名」（`struct HAL_UART_CFG_T config;`），
 *   那是变量声明不是「宏 + 类名」，遮蔽会把它误解析成类定义；
 * - `final`：`class FOO final {` 里的 `FOO` 是**类名本身**（全大写命名也不算罕见），
 *   不是导出宏——被当成宏遮蔽后类会变成无名类。
 */
const CLASS_DEFINITION_ONLY_CONTINUATION = /^\s*[{:]/;

/** 出现在类名位置上、实为关键字的 token（不能被当成「宏名之后的类名」）。 */
const NOT_A_CLASS_NAME: ReadonlySet<string> = new Set(['final', 'override', 'sealed']);

/** 遮蔽 `mid` 里的宏名（`mid` 只由空白与全大写宏名组成）。 */
function blankMacroTokens(mid: string): string {
  return mid.replace(/[A-Z][A-Z0-9_]*/g, (m) => ' '.repeat(m.length));
}

/**
 * `mid` 里是否含与类名**同名**的全大写 token。
 *
 * `struct ITTAPI ITTAPI;` / `class SENS SENS;` 是 `typedef struct X X;` 的写法（类型名与
 * 标签名相同），不是「宏 + 类名」。把前者当宏遮蔽会让类型名消失，所以这类整条放过。
 */
function macroTokenEqualsName(mid: string, name: string): boolean {
  for (const m of mid.matchAll(/[A-Z][A-Z0-9_]*/g)) {
    if (m[0] === name) return true;
  }
  return false;
}

/**
 * 把 C/C++ 类头里的导出宏名等长替换成空格，返回**长度与换行位置都完全相同**的文本。
 *
 * 背景（tree-sitter-cpp 0.23.4 实测）：`class DRAWING_API Matrix44 { … };` 这种写法会被
 * 解析成走「类定义 + 声明器」产生式，整个类体变成 `compound_statement`：
 *
 * ```text
 * (function_definition
 *   type: (class_specifier name: (type_identifier))   ← 整个 class_specifier 被吸进 type 位
 *   declarator: (identifier)                          ← DRAWING_API 后面的名字成了“函数名”
 *   body: (compound_statement (labeled_statement ...))) ; public: 变成 label
 * ```
 *
 * 后果：类体内所有成员都**不在** `class_specifier` 下，`scopeOf()` 拿不到类作用域，
 * 成员被判成 `function`（应为 `method`），`operator T()` 这类转换运算符甚至抽不到。
 * `root.hasError` 仍是 `false`，所以不能靠 hasError 拦（实测）。
 *
 * 缺陷根源在「喂给 tree-sitter 的文本」，`classify()` 里再怎么判都救不回来（类体压根不在
 * `class_specifier` 里），所以修复放在 `parse()` 这一层。
 *
 * 判据（全部满足才替换）：
 * 1. 关键字是 `class` / `struct` / `union`；
 * 2. 关键字与类名之间是**一个以上全大写宏名**（见 CLASS_HEAD_MACRO_RE）；
 * 3. 类名是标识符（且不是 `final` 这类关键字），其后有「定义 / 前向声明」的证据：
 *    类名大写开头时接受 `{` / `:` / `;` / `final` / 注释 / 文本结尾
 *    （`class DRAWING_API Foo;` 是前向声明）；类名小写开头时只接受 `{` / `:`
 *    （见 CLASS_DEFINITION_ONLY_CONTINUATION）。
 *
 * **等长是这个函数成立的前提**：`toRawSymbol()` 的 `bodyOpenOffset`、`findSymbolAt()` 的
 * 「行首非空白列」都拿**原始** `source` 做切片/定位，tree 的坐标必须与原始文本逐字节一致。
 * 改动此函数时必须继续满足「长度不变、换行位置不变」。
 *
 * 为什么不会被常见的误伤形态命中：
 * - `class A : public B {`：`A` 之前没有宏 → 第 2 组不匹配；
 * - `class Foo final {`：`Foo` 之前没有宏；`class FOO final {` 的 `FOO` 之后是关键字
 *   `final`（NOT_A_CLASS_NAME）→ 不遮蔽，`FOO` 仍是类名；
 * - `class __attribute__((...)) Foo {`：`__attribute__` 以小写/下划线开头，不满足宏形态；
 * - `struct POINT pt;` / `struct HAL_UART_CFG_T config;`：`pt`/`config` 小写开头，
 *   其后是 `;` 而非定义证据 → 不遮蔽（这是 C 里的「类型 + 变量名」，不是宏 + 类名）；
 * - `struct AABB A, …` / `struct AABB A)`：`A` 后是 `,` / `)`，不在允许集合里；
 * - `template <typename T> class RSB_EXPORT Box {`：只匹配到 `class` 这一段，照常遮蔽。
 *
 * 注释与字符串字面量里出现同形文本时**无害**：正则不看上下文会照样替换，但被替换的
 * 只是宏名那几个字符（等长空格）；注释/字面量内部本就不会被解析成声明，行号与偏移也不变。
 * 真正要防的是「把真实代码改坏」，由第 3 条（必须有定义/前向声明证据）与小写名规则兜住。
 *
 * 只对 `cpp` / `c` 生效：`.ts` / `.ets` 的 grammar 与语义完全不同（TypeScript 的
 * `class` 后面跟装饰器/泛型），一行都不能动。
 */
export function maskExportMacrosInClassHeads(source: string, lang: Lang): string {
  if (lang !== 'cpp' && lang !== 'c') return source;
  return source.replace(
    CLASS_HEAD_MACRO_RE,
    (match: string, keyword: string, mid: string, name: string, offset: number) => {
      if (NOT_A_CLASS_NAME.has(name)) return match;
      if (macroTokenEqualsName(mid, name)) return match;
      const rest = source.slice(offset + match.length);
      const continuation = isUpperStart(name)
        ? CLASS_DEFINITION_CONTINUATION
        : CLASS_DEFINITION_ONLY_CONTINUATION;
      if (!continuation.test(rest)) return match;
      const masked = blankMacroTokens(mid);
      // 等长断言：长度变了会让 bodyOpenOffset / 行号错位，宁可放弃遮蔽也不能错位。
      if (masked.length !== mid.length) return match;
      return keyword + masked + name;
    },
  );
}

/** 类名是否大写开头（决定用哪条 continuation 判据）。 */
function isUpperStart(name: string): boolean {
  const code = name.charCodeAt(0);
  return code >= 0x41 && code <= 0x5a;
}

// ---------------------------------------------------------------------------
// 条件编译块里漏掉闭合 `}`：让 AST 收缩回真实函数体
// ---------------------------------------------------------------------------

/** 一个待中和的开括号位置（0-based 行、列）。 */
export interface BracePatch {
  readonly line: number;
  readonly column: number;
}

/**
 * 扫描源码，找出条件编译块内部「只开不闭」的开括号。
 *
 * 背景（2026-11-29 实测，`rs_render_node.cpp:719` 的 `ReleaseNodeMem`）：
 *
 * ```cpp
 * void RSRenderNode::ReleaseNodeMem()
 * {
 * #ifdef RS_ENABLE_MEMORY_DOWNTREE
 *     if (drawableVec_) {          // ← 少一个闭合 `}`
 *         drawableVec_.reset();
 *         drawableVecStatus_ = 0;
 * #endif                            // ← 有 #endif，只是花括号没配对
 * }
 * ```
 *
 * tree-sitter 不做预处理，看到 `#ifdef` 就开一个 `preproc_ifdef` 节点，并把
 * 「到配对 `#endif` 为止」的内容当它的子节点。但**花括号是 grammar 的硬边界**，
 * 所以那个未闭合的 `{` 会一直吃到文件末尾的 `}`——实测 `ReleaseNodeMem` 的
 * `function_definition` 从 719 行延伸到 5473 行（全文件 5474 行），
 * `preproc_ifdef` 子树吞掉 4750 行，里面嵌了 290 个 `function_definition`。
 * 后果是正文只剩截断标记、被调方/调用方全部是别的函数。
 *
 * 修法：把这些「条件块内漏掉的 `{`」等长中和成 `;`（不插入/删除字符，行号与
 * 字符偏移逐字节不变，`bodyOpenOffset` 与签名切片仍然对齐原始 source）。
 *
 * # 为什么要管「带 `#else` 的块」（2026-11-29 实测修正）
 *
 * 早期版本刻意跳过带 `#else`/`#elif` 的块，理由是两个分支各开一个函数体、共用一个
 * 闭合是**合法**写法（`native_buffer_utils.cpp:287`）。但这个理由已被实测推翻：
 * 恰恰是这种写法让 tree-sitter 把后面 9 个函数吞进前一个函数体——对
 * `native_buffer_utils.cpp`，原始文本 nested=9、errors=10、`GetYcbcrInfo` 跨到
 * 288–631 行。tree-sitter 不预处理，会把块内**所有分支**的 `{` 同时计入，
 * 「4 开 2 闭」于是把后续函数全吸进外层 compound_statement。
 *
 * 合法写法的跨块配对（`extern "C" {` / `#endif` … `#ifdef __cplusplus }`）仍会命中
 * 本扫描器；靠 `parse()` 里的健康度闸门拒绝（实测 `rs_vulkan_header_ext.h:19`，
 * 原始文本 nested=0 / ERROR=0，闸门在 `nestedBefore === 0` 处直接返回 false）。
 * 同理，「两个分支各开一个函数体、共用一个闭合」的合法写法也是靠这道闸门兜住的
 * （原始 nested=0 → 拒绝），而不是靠本函数跳过 `#else` 块。
 *
 * # 判据（一段话）
 *
 * 对每个 `#if` 块（`#if` 到配对 `#endif`），**按第一个分支**（`#if`…第一个
 * `#else`/`#elif`）逐字符累计花括号净值；块结束时第一个分支仍有开括号没闭合，
 * 就把其中**最早**的那个 `{` 报为候选。
 *
 * 为什么必须按「第一个分支」而不是整块：`rs_uni_render_engine.cpp:61-68` 两个分支
 * 各净 +1（整块 +2），但块内第一个分支的 `} else {` 在块结束前从未闭合，
 * tree-sitter 只看它就会把剩下的函数全吞进去。
 *
 * 为什么只报最早的一个而不是全部：实测 `native_buffer_utils.cpp` 只中和 289 的
 * `{` → nested 0 / errors 3；289+290 都中和 → 同样的 0 / 3（等价，无额外收益）；
 * 而只中和 290（较晚的 `= {`）→ nested 反而从 9 抬到 10。中和位置错会变糟，
 * 中和多没有收益，所以取「最早」这一个最小改动。
 *
 * # 扫描必须跳过的东西
 *
 * 1. 行注释 / 块注释：`// {` 里的花括号不算；
 * 2. 字符串 / 字符字面量：`"{"`、`'{'` 不算（含 `\"` 转义）；
 * 3. 预处理指令行本身（以及 `\` 续行）：`#if defined(X)` 里没有代码；
 * 4. 宏体里的花括号：`#define F(X) { X }` 已由第 3 条排除。
 *
 * 注意这**不是**完整 C++ 词法分析：原始字符串字面量 `R"(…)"` 与三字符组都没处理。
 * 代价可接受——本函数的结果还要过 `parse()` 里的健康度闸门（见 `parse()`），
 * 误判只会被拒绝，不会落到调用方。闸门只在「原始文本已有嵌套函数」时才可能接受
 * 修补（`nestedBefore === 0` 直接返回 false），所以凡是原始文本就干净的合法写法，
 * 无论本扫描器报什么都落不到调用方。
 */
export function findConditionalBraceImbalance(text: string): BracePatch[] {
  const lines = text.split('\n');
  const patches: BracePatch[] = [];
  /**
   * 条件栈。`base` 是开 `#if` 时的花括号深度；`inFirstBranch` 表示尚未遇到
   * 第一个 `#else`/`#elif`——只有这期间开出的 `{` 才可能算「第一个分支内」的候选。
   */
  const frames: { base: number; inFirstBranch: boolean }[] = [];
  /**
   * 当前仍存活的开括号。`firstOf` 记录开它时有哪些条件块仍处在第一个分支；
   * 只有「到该块 `#endif` 时仍存活」的那些才是第一分支里没闭合的开括号。
   */
  let stack: {
    line: number;
    column: number;
    firstOf: { base: number; inFirstBranch: boolean }[];
  }[] = [];
  let mode: 'code' | 'blockcomment' | 'string' | 'char' = 'code';
  let inDirective = false;

  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln] ?? '';

    // 指令续行：整行属于上一条预处理指令。
    if (inDirective) {
      if (!line.trimEnd().endsWith('\\')) inDirective = false;
      continue;
    }

    let directive: string | null = null;
    if (mode === 'code') {
      const m = /^[ \t]*#[ \t]*(\w+)/.exec(line);
      if (m !== null) {
        directive = m[1] ?? null;
        if (line.trimEnd().endsWith('\\')) inDirective = true;
      }
    }

    if (directive !== null) {
      if (directive === 'if' || directive === 'ifdef' || directive === 'ifndef') {
        frames.push({ base: stack.length, inFirstBranch: true });
      } else if (directive === 'else' || directive === 'elif') {
        // 第一个分支到此为止：之后开出的 `{` 不再属于该块的第一分支。
        const top = frames[frames.length - 1];
        if (top !== undefined) top.inFirstBranch = false;
      } else if (directive === 'endif') {
        const top = frames.pop();
        // 第一个分支里「到 `#endif` 仍未闭合」的开括号，按出现顺序排。
        // 只有它们可能让第一分支净值为正（在分支内已闭合的已被 `}` 弹出，不在栈里）。
        const unclosedFirst =
          top === undefined
            ? []
            : stack.slice(top.base).filter((b) => b.firstOf.includes(top));
        if (top !== undefined && unclosedFirst.length > 0) {
          // 只中和**最早**的一个：实测 289 单独中和与 289+290 都中和结果等价
          // （nested 0 / errors 3），而只中和第一个分支里更靠后的 `= {` 反而把
          // nested 从 9 抬到 10。多中和没有收益，少中和/中和错位置会变糟。
          const first = unclosedFirst[0];
          if (first !== undefined) patches.push({ line: first.line, column: first.column });
          // 把整个块视为已消化：后续代码按「深度回到 base」继续配对，避免未中和的
          // 剩余开括号在后续块里继续污染栈深度（实测全目录无新增 errors）。
          stack = stack.slice(0, top.base);
        }
      }
      continue;
    }

    for (let j = 0; j < line.length; ) {
      const ch = line[j];
      if (mode === 'code') {
        if (ch === '/' && line[j + 1] === '/') break;
        if (ch === '/' && line[j + 1] === '*') {
          mode = 'blockcomment';
          j += 2;
          continue;
        }
        if (ch === '"') {
          mode = 'string';
          j += 1;
          continue;
        }
        if (ch === "'") {
          mode = 'char';
          j += 1;
          continue;
        }
        if (ch === '{') {
          // 记录开括号时有哪些条件块把它算作「第一分支内」，供 #endif 时筛选。
          const firstOf: { base: number; inFirstBranch: boolean }[] = [];
          for (const frame of frames) {
            if (frame.inFirstBranch) firstOf.push(frame);
          }
          stack.push({ line: ln, column: j, firstOf });
        } else if (ch === '}') {
          stack.pop();
        }
        j += 1;
      } else if (mode === 'blockcomment') {
        if (ch === '*' && line[j + 1] === '/') {
          mode = 'code';
          j += 2;
        } else {
          j += 1;
        }
      } else if (mode === 'string') {
        if (ch === '\\') j += 2;
        else {
          if (ch === '"') mode = 'code';
          j += 1;
        }
      } else {
        // char
        if (ch === '\\') j += 2;
        else {
          if (ch === "'") mode = 'code';
          j += 1;
        }
      }
    }
    // 行注释在行尾自然结束：上面遇到 `//` 直接 break，不切换 mode
    // （块注释/字符串可以跨行，必须保持原状态）。
  }

  return patches;
}

/**
 * 把 `findConditionalBraceImbalance` 给出的开括号原地中和成 `;`。
 *
 * **等长是硬约束**：`parse()` 返回的 Tree 坐标必须与调用方手里的**原始** `source`
 * 逐字节一致（`cpp.ts` 的 `bodyOpenOffset`、`extract.ts` 的切片全用原始文本）。
 * 所以这里只替换单个字符，绝不插入或删除。`;` 而不是空格：`if (cond) ;` 仍是合法
 * 语句，空格会变成 `if (cond) drawableVec_.reset();`——把下一行吸进 if，结构更错。
 */
export function applyBraceNeutralization(text: string, patches: readonly BracePatch[]): string {
  if (patches.length === 0) return text;
  const lines = text.split('\n');
  // 从后往前改：同一行多个补丁时列号不互相影响。
  const sorted = [...patches].sort((a, b) => b.line - a.line || b.column - a.column);
  for (const p of sorted) {
    const line = lines[p.line];
    if (line === undefined || line[p.column] !== '{') continue;
    lines[p.line] = line.slice(0, p.column) + ';' + line.slice(p.column + 1);
  }
  return lines.join('\n');
}

/**
 * 「候选修补后的树是否比原始树更健康」——`parse()` 的验收闸门。
 *
 * 判据：**嵌套函数数下降，且 `ERROR` 节点数不增加**。
 *
 * - 嵌套函数 = `function_definition` 的祖先链上还有 `function_definition`。
 *   C++ 语法里不存在这种结构（函数内不能定义函数；lambda 是 `lambda_expression`，
 *   局部类里的成员函数挂在 `class_specifier` 下）。出现它 = tree-sitter 被未闭合
 *   的 `{` 带跑，把后面整个文件的函数都收进了前一个函数体。
 * - `ERROR` 不增加：防止「为了消掉嵌套而制造新的语法错误」。
 *
 * 不把 `MISSING` 计入：它是零宽节点，`descendantsOfType` 按类型名取不到
 * （实测 MISSING `}` 与 MISSING `#endif` 共 2 个，`descendantsOfType('MISSING')`
 * 返回 0），要统计它只能整树手写遍历，代价换不来额外保护。
 *
 * 也不用 `root.hasError` 当判据（与 `cpp.ts` 头部注释同一理由）：基准文件
 * `rs_main_thread.cpp` 解析后本来就是 `hasError === true`，ERROR 来自
 * `"..." PRIu64 "..."` 这种宏拼接串，属于 grammar 固有误判。
 *
 * 实现用 `descendantsOfType`（wasm 侧原生遍历，5474 行实测 2.6ms）+ 每个命中
 * 节点沿 parent 上溯；比手写整树递归（同文件 15.6ms）快 5 倍以上。
 */
function isHealthier(candidate: Node, baseline: Node): boolean {
  // 先算基线：只有候选的嵌套函数数**严格更少**才算改善。
  // 基线在命中候选补丁时才算一次（427 个文件里 3 个），常规解析走不到这里。
  const nestedBefore = countNestedFunctions(baseline);
  if (nestedBefore === 0) {
    // 基线本来就没有嵌套函数，说明这处「只开不闭」不是缺陷
    // （典型：`extern "C" {` 跨两个条件块开合）。一律拒绝。
    return false;
  }
  const nestedAfter = countNestedFunctions(candidate);
  if (nestedAfter >= nestedBefore) return false;
  return countErrors(candidate) <= countErrors(baseline);
}

/** 子树里「函数体内又有函数定义」的节点数（见 `isHealthier` 的说明）。 */
function countNestedFunctions(root: Node): number {
  let nested = 0;
  for (const fn of root.descendantsOfType('function_definition')) {
    if (fn === null) continue;
    let cur = fn.parent;
    while (cur !== null) {
      if (cur.type === 'function_definition') {
        nested += 1;
        break;
      }
      cur = cur.parent;
    }
  }
  return nested;
}

/** 子树里的 `ERROR` 节点数。 */
function countErrors(root: Node): number {
  return root.descendantsOfType('ERROR').length;
}

/** `Parser.init()` 是进程级的，只允许成功调用一次。 */
let parserInitDone: Promise<void> | null = null;

/**
 * 解析运行时的绝对路径。生产路径优先，缺失时回退到 node_modules（仅测试路径）。
 * 返回 null 表示两处都没有。
 */
function resolveFile(candidates: readonly string[]): string | null {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * 定位一个随包资源：先 `<baseDir>/media/<name>`，再 `node_modules/<pkg>/<name>`。
 * 两处都没有时抛出中文错误，说明缺哪个文件、怎么修。
 */
function resolveAsset(
  baseDir: string,
  name: string,
  missingHint: string,
): { file: string; fallback: boolean } {
  const mediaFile = path.join(baseDir, 'media', name);
  if (existsSync(mediaFile)) return { file: mediaFile, fallback: false };

  const pkg = PACKAGE_BY_WASM[name];
  if (pkg !== undefined) {
    const nodeModulesFile = path.join(baseDir, 'node_modules', pkg, name);
    if (existsSync(nodeModulesFile)) return { file: nodeModulesFile, fallback: true };
  }

  throw new Error(
    `[hover-ai] 找不到 tree-sitter 资源「${name}」：\n` +
      `  已尝试：${mediaFile}\n` +
      (pkg === undefined
        ? ''
        : `  已尝试：${path.join(baseDir, 'node_modules', pkg, name)}\n`) +
      `  ${missingHint}\n` +
      `  修复方式：在仓库根执行 \`npm run build\`（esbuild.mjs 的 copyAssets() ` +
      `会把 4 个 wasm 与 dist/vendor/tree-sitter.cjs 复制到位）。`,
  );
}

/** 加载并校验运行时 cjs 模块。 */
function loadRuntime(baseDir: string): { ts: TreeSitterRuntime; fallback: boolean } {
  const vendorFile = path.join(baseDir, 'dist', 'vendor', 'tree-sitter.cjs');
  const fallbackFile = path.join(baseDir, 'node_modules', 'web-tree-sitter', 'tree-sitter.cjs');
  const file = resolveFile([vendorFile, fallbackFile]);
  if (file === null) {
    throw new Error(
      '[hover-ai] 找不到 tree-sitter 运行时模块 tree-sitter.cjs：\n' +
        `  已尝试：${vendorFile}\n` +
        `  已尝试：${fallbackFile}\n` +
        '  缺少 web-tree-sitter@0.25.10 的运行时副本（随包文件名是 tree-sitter.cjs）。\n' +
        '  修复方式：在仓库根执行 `npm run build`（会把 node_modules/web-tree-sitter/' +
        'tree-sitter.cjs 复制到 dist/vendor/）。',
    );
  }

  let mod: unknown;
  try {
    // anchor 用绝对路径：同一份代码在原生 ESM（测试）与 CJS 产物（宿主）下都能跑。
    mod = createRequire(file)(file);
  } catch (cause) {
    throw new Error(
      `[hover-ai] 加载 tree-sitter 运行时失败：${file}\n` +
        '  文件存在但无法作为模块载入，可能已损坏。' +
        '  修复方式：在仓库根执行 `npm run build` 重新复制运行时副本。\n' +
        `  原始错误：${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const runtime = mod as TreeSitterRuntime;
  if (
    typeof runtime?.Parser?.init !== 'function' ||
    typeof runtime?.Language?.load !== 'function'
  ) {
    throw new Error(
      `[hover-ai] tree-sitter 运行时模块结构异常：${file}\n` +
        '  缺少 Parser.init 或 Language.load，可能版本不对（本仓库锁定 web-tree-sitter@0.25.10）。\n' +
        '  修复方式：核对 package.json 的版本并执行 `npm install && npm run build`。',
    );
  }

  return { ts: runtime, fallback: file !== vendorFile };
}

/**
 * 初始化 wasm。baseDir 是含 media/ 的目录（构建后是扩展根，测试时是仓库根）。
 *
 * 生产路径：`<baseDir>/dist/vendor/tree-sitter.cjs` + `<baseDir>/media/*.wasm`。
 * 测试回退：`<baseDir>/node_modules/web-tree-sitter/tree-sitter.cjs` +
 * `<baseDir>/node_modules/<grammar 包>/*.wasm`（不需要先跑构建脚本即可测）。
 * 任一资源来自回退路径时，返回的 handle 上 `usedFallback === true`。
 */
export async function initSyntax(baseDir: string): Promise<SyntaxHandle> {
  const runtime = loadRuntime(baseDir);

  // 先解析四个 wasm 的实际路径（缺失时抛中文错误，不让 emscripten 抛原生 ENOENT）。
  const wasmFiles = new Map<string, string>();
  let usedFallback = runtime.fallback;

  const runtimeWasm = resolveAsset(
    baseDir,
    'tree-sitter.wasm',
    '缺少 tree-sitter 运行时 wasm（Parser.init 必需）。',
  );
  wasmFiles.set('tree-sitter.wasm', runtimeWasm.file);
  usedFallback ||= runtimeWasm.fallback;

  const grammarFiles = new Map<Lang, string>();
  for (const lang of Object.keys(WASM_BY_LANG) as Lang[]) {
    const name = WASM_BY_LANG[lang];
    // 同一个 wasm 可能被多个 lang 共用（ts / ets 都用 typescript），只解析一次。
    const existing = wasmFiles.get(name);
    if (existing !== undefined) {
      grammarFiles.set(lang, existing);
      continue;
    }
    const resolved = resolveAsset(baseDir, name, `缺少 ${lang} 语言的 grammar wasm。`);
    usedFallback ||= resolved.fallback;
    wasmFiles.set(name, resolved.file);
    grammarFiles.set(lang, resolved.file);
  }

  // `Parser.init` 只调一次（进程级）；locateFile 按 basename 查已解析的绝对路径。
  if (parserInitDone === null) {
    const { Parser } = runtime.ts;
    parserInitDone = Parser.init({
      locateFile: (file: string): string => wasmFiles.get(path.basename(file)) ?? file,
    });
  }
  try {
    await parserInitDone;
  } catch (cause) {
    // 初始化失败后允许重试（例如文件被补齐后）。
    parserInitDone = null;
    throw new Error(
      '[hover-ai] tree-sitter 运行时初始化失败（Parser.init）。\n' +
        '  通常意味着 tree-sitter.wasm 缺失或与 tree-sitter.cjs 版本不匹配。\n' +
        '  修复方式：在仓库根执行 `npm run build`。\n' +
        `  原始错误：${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  // `parse` 按契约是同步的，所以语言必须在 init 阶段全量加载（惰性加载需要 async parse）。
  const languages = new Map<Lang, TSLanguage>();
  const loadedByFile = new Map<string, TSLanguage>();
  try {
    for (const [lang, file] of grammarFiles) {
      let language = loadedByFile.get(file);
      if (language === undefined) {
        language = await runtime.ts.Language.load(file);
        loadedByFile.set(file, language);
      }
      languages.set(lang, language);
    }
  } catch (cause) {
    throw new Error(
      '[hover-ai] tree-sitter grammar 加载失败（Language.load）。\n' +
        '  grammar wasm 可能与 web-tree-sitter@0.25.10 的 ABI 不兼容（本仓库实测 c=15 / ' +
        'cpp=14 / typescript=14 均可加载）。\n' +
        '  修复方式：核对 package-lock.json 的三个 grammar 版本并执行 `npm run build`。\n' +
        `  原始错误：${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const parsers = new Map<Lang, TSParser>();
  let disposed = false;

  return {
    usedFallback,
    parse(source: string, relPath: string): Tree | null {
      if (disposed) return null;
      const lang = langFromPath(relPath);
      if (lang === null) return null;

      const language = languages.get(lang);
      if (language === undefined) return null;

      let parser = parsers.get(lang);
      if (parser === undefined) {
        parser = new runtime.ts.Parser();
        // ABI 不兼容时 setLanguage 会抛错；抛给调用方，不静默返回 null。
        parser.setLanguage(language);
        parsers.set(lang, parser);
      }
      // reset：每次都是新文档，不做增量解析，避免沿用上一次的取消状态。
      parser.reset();
      // 类头导出宏遮蔽（见 maskExportMacrosInClassHeads 的说明）。**必须是等长替换**：
      // 返回的 Tree 的索引坐标（行号、字符偏移）要对得上调用方手里的**原始** source，
      // 因为 cpp.ts 的 bodyOpenOffset / 签名切片、extract.ts 的 nonFunctionBody 全用原始
      // source 做切片。等长保证了两套坐标逐字节一致；`.ts`/`.ets` 直接原样返回。
      const text = maskExportMacrosInClassHeads(source, lang);
      const tree = parser.parse(text);
      if (tree === null || (lang !== 'cpp' && lang !== 'c')) return tree;

      // 条件编译块里漏掉闭合 `}` 的修复（见 findConditionalBraceImbalance）。
      //
      // 性能闸门：`findConditionalBraceImbalance` 是一次 O(n) 文本扫描（5474 行实测
      // 1.2ms），`parser.parse` 是 20.8ms，所以**不用**额外的「先看 hasError」判断，
      // 直接扫更省（少一次全树遍历）。没有候选补丁时零改动返回——实测
      // `render_service_base/src` 427 个文件里只有 3 个命中。
      const patches = findConditionalBraceImbalance(text);
      if (patches.length === 0) return tree;

      // 健康度闸门：只有在「嵌套函数变少且 ERROR 不增加」时才接受修补。
      //
      // **为什么必须验收**：`extern "C" {` / `#endif` … `#ifdef __cplusplus }` 这种
      // 跨两个条件块配对的合法写法也会被 `findConditionalBraceImbalance` 报成
      // 「块内只开不闭」（实测 `rs_vulkan_header_ext.h:19`，31 个 `drawing_*.h` 同形态）。
      // 盲目中和会让它更糟（ERROR 1 → 2）。而一旦出现「函数体里嵌函数体」，就是
      // tree-sitter 被未闭合 `{` 带跑了的铁证——合法 C++ 里不存在
      // `function_definition` 直接落在另一个函数体内（lambda 是
      // `lambda_expression`，不是 `function_definition`）。
      //
      // 代价：命中候选时多一次 parse（20.8ms，5474 行）+ 两次 `descendantsOfType`
      // （各 2.6ms）。命中率实测 3/427，摊薄后对常规解析无影响。
      const repaired = applyBraceNeutralization(text, patches);
      parser.reset();
      const candidate = parser.parse(repaired);
      if (candidate === null) return tree;
      if (isHealthier(candidate.rootNode, tree.rootNode)) {
        tree.delete();
        return candidate;
      }
      candidate.delete();
      return tree;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const parser of parsers.values()) parser.delete();
      parsers.clear();
      languages.clear();
      loadedByFile.clear();
      wasmFiles.clear();
    },
  };
}
