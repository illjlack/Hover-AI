/**
 * C/C++ 符号抽取：tree-sitter AST → `RawSymbol`。
 *
 * 契约：`docs/notes/m1-contracts.md` §3.2；判定规则：`docs/design/04-symbol-resolution.md`
 * §2.2 / §2.2.1 / §2.2.2 / §2.2.4；kind 取值域：`docs/design/02-cache-and-data.md` §1.10。
 *
 * 几条**必须**遵守、且很容易写错的地方（都在代码里有对应注释）：
 *
 * 1. **kind 判定顺序**（04 §2.2.2）：头文件里 385 个 `field_declaration` 有 202 个（52%）
 *    其实是成员函数声明（`void CalcOcclusion();`）。判定顺序是「先看有没有
 *    function_declarator，再看是不是 field_declaration，最后才按节点类型映射」，
 *    **不是**按节点类型直接查表（见 `classify()`）。
 * 2. **`scope` 是外层作用域（不含自身）**（04 §2.2.1 坑 ①）：`qual_name` 由调用方拼成
 *    `scope ? scope + '::' + name : null`。这里**绝不**把自身名字写进 `scope`，也绝不在
 *    没有外层作用域时给空字符串（给 `null`）。
 * 3. **签名 = `src.slice(declStartIndex, bodyStartIndex).trim()`，且剥块注释**（04 §2.2.4，
 *    实测样例 `static int <BLOCK_COMMENT> gif_read_lzw(...)`）。
 * 4. **`union_specifier` → `union`，不是 `struct`**（02 §1.10 的 kind=6）。
 * 5. **不以 `root.hasError` 作为「解析成功」的判据**。实测基准文件
 *    `rs_main_thread.cpp`（5315 行）解析后 `hasError === true`，5 处 ERROR 全在
 *    `"..." PRIu64 "..."` 这种宏拼接字符串上，是 grammar 对 C 整型格式宏的固有误判。
 *    本文件只按节点类型与行号范围定位，不看 `hasError`。
 *
 * 字面量保护的分工（契约明确）：本层**只剥块注释**，不做字符串字面量保护——
 * 形如 `"http://x"` 的文本在本层可能被误处理，最终归一是 `src/core/cache/key.ts` 的
 * `normalize()` 的职责（02 §2.4）。
 */

import type { Node } from 'web-tree-sitter';
import type { SymbolKind } from '../types.ts';

/**
 * 一个抽取出来的符号（契约 §3.2）。
 *
 * 只给「原料」：`uid` / `gkey` / `ordinal` / `body_hash` 等数值由 doc 02 的公式算出，
 * 本文件不提供（02 §1.10 的「由本文档的公式算出，不由 04 提供」）。
 */
export interface RawSymbol {
  /** 裸名，不含 `::`（限定 declarator 按最后一个 `::` 切开，前段进 `scope`）。 */
  name: string;
  /**
   * **外层**作用域（不含自身），命名空间 / 类 / 结构体 / 联合体逐级用 `::` 拼接。
   * 无外层作用域时为 `null`（**不是空字符串**，04 §2.2.1 坑 ①）。
   * 调用方拼 `qual_name = scope ? scope + '::' + name : null`。
   */
  scope: string | null;
  /** 04 §2.2.2 判定顺序之后的标签（02 §1.10 的 13 个字符串标签之一）。 */
  kindTag: SymbolKind;
  /** 是否有实体（函数 = 有体；类/结构体/联合体/枚举 = 有成员列表）。 */
  isDefinition: boolean;
  /** 1-based 起始行（定义首行，不是注释行）。 */
  startLine: number;
  /** 1-based 结束行；无体（纯声明）时等于 `startLine`（04 §2.2.1）。 */
  endLine: number;
  /**
   * 定义首字符偏移到 body `{` 之前，已 trim、已剥块注释。
   * 契约类型是非空 `string`；取不到内容时为空串（04 §2.2.4 的「取不到给 null」
   * 由上层在 `SymbolContext.signature` 处表达）。
   */
  signature: string;
  /**
   * **函数体**内部文本（`{` 与 `}` 之间，不含花括号本身）。无函数体为 `null`。
   * 类/结构体/联合体/枚举的成员列表不是函数体，按 04 §4.4 归 `nonFunctionBody` 处理，
   * 这里同样给 `null`。
   */
  body: string | null;
  /**
   * 是否处于**类 / 结构体 / 联合体**的直接作用域内（`classify()` 判 function / method 用）。
   *
   * 这是与 `scope` **正交**的一个维度，不能从 `scope` 推导：
   * `namespace OHOS::Rosen { static int64_t SystemTime(); }` 的 `scope` 非空（含命名空间）
   * 但 `inClassScope === false`（自由函数）；`class C { void f(); }` 的 `scope` 也非空
   * 但 `inClassScope === true`（成员函数）。
   *
   * 限定 declarator（`C::f`）本身已说明是对某个类的成员定义，同样记 `true`。
   * 匿名结构体 / 联合体也算类作用域（成员仍是成员函数），只是不贡献 `scope` 层级。
   */
  inClassScope: boolean;
  /**
   * body `{` 的绝对字符偏移（offset，不是字节）。节点本身没有任何 `{` 体时为 `null`；
   * 类/枚举这类非函数体也会给出它们成员列表的 `{`（供上层切片用），但此时 `body` 为
   * `null`。
   */
  bodyOpenOffset: number | null;
}

/**
 * 剥块注释的正则（04 §2.2.4）。
 *
 * **只剥块注释，不剥行注释**：行注释标记可能出现在字符串字面量里
 * （`"http://a/x"`），在这一层做无保护的删除会吃掉代码。设计上把字面量保护
 * 留给 `key.ts` 的 `normalize()`（02 §2.4 的「先保护字面量、再剥注释」）。
 */
const BLOCK_COMMENT_RE = /\/\*[\s\S]*?\*\//g;

/**
 * 块注释 → 单个空格，再把被注释撑开的连续空格/制表符折叠成一个。
 *
 * 只折叠**空格与制表符**，**不动换行**：跨行签名是 04 §2.2.4 明确要保留的特性
 * （「跨行签名会自动带上，这正是 ctags 做不到的」）。剥完后
 * `static int   gif_read_lzw(...)` 折叠成 `static int gif_read_lzw(...)`，
 * 与 04 §2.2.4 的实测样例一致。
 */
function stripBlockComments(text: string): string {
  return text.replace(BLOCK_COMMENT_RE, ' ').replace(/[ \t]{2,}/g, ' ');
}

/** 匿名命名空间在 `scope` 里的表示（04 §8.2 第 6 行要求标注）。 */
const ANONYMOUS_NAMESPACE = '<anonymous>';

/** 能直接贡献名字的节点类型（`node.text` 就是名字本身）。 */
const SIMPLE_NAME_TYPES: ReadonlySet<string> = new Set([
  'identifier',
  'field_identifier',
  'type_identifier',
  'namespace_identifier',
  'statement_identifier',
]);

/**
 * 「包装」型 declarator：名字在里层 declarator 上，递归向内。
 *
 * `function_declarator` / `abstract_function_declarator` 也在其中——函数符号的名字在
 * `function_declarator.declarator` 里（`void Foo(int)` 的 `Foo`），把它当命名节点只会
 * 拿到 `null`，是最容易漏的一层。
 *
 * 注意：**这里的四类并不都有 `declarator` 字段**（见 `declaratorChild()`）。
 */
const DECLARATOR_WRAPPER_TYPES: ReadonlySet<string> = new Set([
  'parenthesized_declarator',
  'reference_declarator',
  'pointer_declarator',
  'array_declarator',
  'init_declarator',
  'function_declarator',
  'abstract_function_declarator',
  'abstract_reference_declarator',
  'abstract_parenthesized_declarator',
  'attributed_declarator',
]);

/** 能直接吐出名字的节点类型（`nodeName()` 的覆盖域，供 declarator 子节点判别用）。 */
const NAME_NODE_TYPES: ReadonlySet<string> = new Set([
  ...SIMPLE_NAME_TYPES,
  'qualified_identifier',
  'qualified_field_identifier',
  'qualified_type_identifier',
  'destructor_name',
  'operator_name',
  'operator_cast',
  'template_type',
  'template_method',
  'template_function',
]);

/** 这个类型的节点是否可能是一个 declarator（用于无字段包装节点的子节点回退）。 */
function isDeclaratorLike(type: string): boolean {
  return type.endsWith('declarator') || NAME_NODE_TYPES.has(type);
}

/**
 * 取 declarator 的下级 declarator。
 *
 * 大多数包装节点有 `declarator` 字段（`pointer_declarator` / `function_declarator` /
 * `array_declarator` / `init_declarator` / `abstract_function_declarator`）。但
 * tree-sitter-cpp 0.23.4 里 `reference_declarator` / `parenthesized_declarator` /
 * `attributed_declarator` / `abstract_*_declarator` **没有该字段**——grammar 写的是
 * `seq(choice('&', '&&'), $._declarator)`（`node-types.json` 的 `fields` 为空）。
 * 此时退回「第一个像 declarator 的具名子节点」。
 *
 * 这条回退不是可选项。实测样本
 * `render_service_base/src/pipeline/rs_occlusion_config.cpp:19`
 * （`RSOcclusionConfig& RSOcclusionConfig::GetInstance()`）的 declarator 链是
 * `reference_declarator → function_declarator → qualified_identifier`，其中
 * `reference_declarator` 没有字段。漏了回退就取不到名字，`toRawSymbol` 返回 `null`，
 * `findSymbolAt` 一路往上把外层 `namespace Rosen` 当成符号返回（kind=namespace、
 * endLine=文件末行），模型会读到整段无关代码。
 */
function declaratorChild(node: Node): Node | null {
  const field = node.childForFieldName('declarator');
  if (field !== null) return field;
  for (const child of node.namedChildren) {
    if (child !== null && isDeclaratorLike(child.type)) return child;
  }
  return null;
}

/**
 * 取 `namespace_definition` 的 `name` 字段展开成的层级列表。
 *
 * C++17 的嵌套命名空间写法 `namespace OHOS::Rosen { ... }` 在 tree-sitter-cpp 里是
 * `nested_namespace_specifier`（字段 `name` 指向它，而它自己**没有** `name` 字段，
 * 子节点是逐级的 `namespace_identifier` / 内层 `nested_namespace_specifier`）。
 * `nodeName()` 对这种节点返回 `null`——如果只认 `namespace_identifier`，整条
 * `OHOS::Rosen` 会从 `scope` 里凭空消失。
 *
 * 实测样本：`rs_main_thread.h:64` 就是 `namespace OHOS::Rosen {`，只用 `nodeName`
 * 会让 `RSMainThread::Init` 的 `scope` 变成 `'RSMainThread'`（应为
 * `'OHOS::Rosen::RSMainThread'`），`qual_name` 随之少两级。
 */
function namespaceParts(nameNode: Node | null): string[] {
  if (nameNode === null) return [];
  if (nameNode.type !== 'nested_namespace_specifier') {
    const text = nodeName(nameNode);
    return text === null ? [] : [text];
  }
  const parts: string[] = [];
  for (const child of nameNode.namedChildren) {
    if (child === null) continue;
    parts.push(...namespaceParts(child));
  }
  return parts;
}

/**
 * 从一个节点取「裸名」。按节点类型取不同字段，取不到返回 `null`。
 *
 * 覆盖：identifier 家族、`destructor_name`（`~C`）、`operator_name`、
 * `operator_cast`（`operator bool`）、`template_*`（取 `name` 字段里的裸名）、
 * 以及 `qualified_identifier`（取最后一个 `::` 之后的名字）。
 */
function nodeName(node: Node | null): string | null {
  if (node === null) return null;

  if (SIMPLE_NAME_TYPES.has(node.type)) return node.text;

  switch (node.type) {
    case 'destructor_name':
    case 'operator_name':
      // `~C` / `operator+`：文本原样（含波浪号 / operator 关键字），与源码一致。
      return node.text;
    case 'operator_cast': {
      // `operator bool() const`：只取到目标类型为止，不含参数列表与限定符。
      const target = node.childForFieldName('type');
      return target === null ? 'operator' : `operator ${target.text}`;
    }
    case 'template_type':
    case 'template_method':
    case 'template_function': {
      const inner = node.childForFieldName('name');
      return inner === null ? null : nodeName(inner);
    }
    case 'qualified_identifier':
    case 'qualified_field_identifier':
    case 'qualified_type_identifier': {
      // 限定名按**最后一个** `::` 切开，后段才是裸名（04 §2.2.1 / 02 §1.10）。
      const inner = node.childForFieldName('name');
      return inner === null ? null : nodeName(inner);
    }
    case 'attributed_declarator': {
      // 这个节点在 cpp grammar 里没有 field，用 declarator 子节点回退（见 declaratorChild）。
      return nodeName(declaratorChild(node));
    }
    default:
      return null;
  }
}

/**
 * 取 `qualified_identifier` 链里的限定前缀（`A::B::C::f` → `['A', 'B', 'C']`）。
 *
 * tree-sitter-cpp 把 `A::B::C::f` 表示成左嵌套：
 * `qualified_identifier(scope: ns A, name: qualified_identifier(scope: ns B,
 * name: qualified_identifier(scope: ns C, name: f)))`。
 * 逐级下钻，同时收集每级的 `scope`。
 */
function qualifiedParts(node: Node): string[] {
  const parts: string[] = [];
  let cur: Node | null = node;
  while (cur !== null && cur.type === 'qualified_identifier') {
    const scope = cur.childForFieldName('scope');
    if (scope !== null) {
      const scopeName = nodeName(scope);
      if (scopeName !== null) parts.push(scopeName);
    }
    cur = cur.childForFieldName('name');
  }
  return parts;
}

/**
 * 把一个 declarator 拆成 `{ qualifiers, name }`。
 *
 * `A::B::C::f` → `{ qualifiers: ['A','B','C'], name: 'f' }`；
 * `*p` → `{ qualifiers: [], name: 'p' }`；
 * `f` → `{ qualifiers: [], name: 'f' }`。
 */
function splitDeclarator(node: Node | null): { qualifiers: string[]; name: string } | null {
  if (node === null) return null;

  // 剥包装 declarator，直到拿到命名节点。引用/指针/数组/初始化器都只是包装。
  let cur: Node = node;
  for (;;) {
    if (!DECLARATOR_WRAPPER_TYPES.has(cur.type)) break;
    const inner = declaratorChild(cur);
    if (inner === null) break;
    cur = inner;
  }

  if (cur.type === 'qualified_identifier') {
    const qualifiers = qualifiedParts(cur);
    const name = nodeName(cur);
    return name === null ? null : { qualifiers, name };
  }

  const name = nodeName(cur);
  return name === null ? null : { qualifiers: [], name };
}

/**
 * 节点里是否含「真正的」函数声明器（04 §2.2.2 第 1 条的判据）。
 *
 * 直接是 `function_declarator` 算；`pointer_declarator → function_declarator`、
 * `reference_declarator → function_declarator` 这类链也算（递归即可覆盖）。
 * **函数指针变量不算**（`bool (*cb)();` 的指针压在名字上，见
 * `isPointerToFunctionDeclarator()`）。**只扫 declarator 子树**，且不进入
 * `compound_statement`——否则函数体里的 lambda 会被误算成这个符号的声明器。
 */
function hasFunctionDeclarator(node: Node): boolean {
  return findFunctionDeclarator(node) !== null;
}

/**
 * 「函数名外面还包着一层指针」→ 这是**指向函数的指针变量**，不是函数声明（04 §2.2.2）。
 *
 * 判定方法是沿 `function_declarator` 的**名字链**往下走，看名字之前有没有
 * `pointer_declarator`：「名字被指针指着」就是指针变量；「指针指着整个函数声明器」才是函数。
 * 两种写法在 AST 上嵌套方向相反，正好可以区分：
 *
 * - 指针**夹在名字与** `function_declarator` **之间**（`function_declarator → (… * name …)`）
 *   → 变量，返回 `true`；
 * - 指针**包着**函数声明器（`pointer_declarator → function_declarator`）→ 函数，返回 `false`。
 *
 * 逐条对照实测 AST（`test/unit/parse/funcptr.test.ts` 有对应断言）：
 *
 * | 源码 | declarator 链 | 判定 |
 * |---|---|---|
 * | `void CalcOcclusion();` | `function_declarator → field_identifier` | 函数 |
 * | `void (f)();` | `function_declarator → parenthesized → field_identifier` | 函数（多余括号） |
 * | `void (*cb)();` | `function_declarator → parenthesized → pointer → field_identifier` | 变量 |
 * | `bool (*arr[3])();` | `function_declarator → parenthesized → pointer → array → name` | 变量（函数指针数组） |
 * | `void ((*f))();` | `function_declarator → parenthesized → parenthesized → pointer → name` | 变量（多层括号） |
 * | `void (*getHandler())(int);` | 外层 `function_declarator → parenthesized → pointer → **内层 function_declarator → name**` | **函数**（返回函数指针） |
 * | `int *f();` | `pointer_declarator → function_declarator → name` | 函数（返回指针） |
 *
 * 判据落在「名字那条链上有没有指针」，而不是「`parenthesized_declarator` 的直接子节点
 * 是不是指针」——后者会被多层括号 `void ((*f))();` 绕过。
 *
 * 注意 `void (*getHandler())(int);` 的**外层** `function_declarator` 也满足「名字前有指针」，
 * 但它声明的不是变量：名字 `getHandler` 在**里层**那个 `function_declarator` 上，里层的
 * 名字链是干净的。所以 `findFunctionDeclarator()` 遇到本函数返回 `true` 的声明器时**不能
 * 直接放弃**，必须继续往 `declarator` 子树里找里层那个真正的函数声明器（见该函数注释）。
 *
 * 只沿**名字链**向下（`declaratorChild()`），不扫 `parameters`：参数里写成函数指针
 * （`void f(void (*cb)());`）不影响 `f` 本身是函数。
 *
 * 成员函数指针 `void (B::*pmf)();` 的同层子节点是 `ERROR(B ::)` + `pointer_declarator`，
 * 按本判据仍判成变量——语法上它确实是「指向成员的指针变量」，语义正确。
 */
function isPointerToFunctionDeclarator(functionDecl: Node): boolean {
  let cur: Node | null = declaratorChild(functionDecl);
  while (cur !== null) {
    switch (cur.type) {
      case 'pointer_declarator':
      case 'reference_declarator':
        // 名字被指针/引用包着 → 指针变量（如 `bool (*cb)();`）。
        return true;
      case 'parenthesized_declarator':
      case 'array_declarator':
      case 'init_declarator':
      case 'attributed_declarator':
        // 纯包装：继续沿名字链向下（`((*f))` / `(*arr[3])`）。
        cur = declaratorChild(cur);
        break;
      case 'function_declarator':
        // 里层还有函数声明器：名字在那一层，本层的指针修饰的是「返回的函数指针」。
        return false;
      default:
        // 走到 `identifier` / `field_identifier` / `qualified_identifier` 等命名节点。
        return false;
    }
  }
  // 名字链断了（正常不会发生）：保守按「不是函数指针变量」处理，保住原有函数判定。
  return false;
}

/**
 * 在 declarator 子树里找**真正的函数声明器**，找不到返回 `null`。
 *
 * 与 `isPointerToFunctionDeclarator()` 配合，把「含 function_declarator → 函数类别」这条
 * 规则收紧成「含 function_declarator **且不是函数指针变量**」。**只扫 declarator 子树**，
 * 且不进入 `compound_statement`（理由同 `hasFunctionDeclarator()`）。
 *
 * `pointer_declarator → function_declarator`（`int *f();`，返回指针的函数）照常算函数：
 * 指针在函数声明器外层，名字本身没有被指针包着。
 *
 * **函数指针变量里可能还藏着真函数声明器**：`void (*getHandler())(int);` 的外层
 * `function_declarator` 被判成「名字前有指针」，但它 `declarator` 里的里层
 * `function_declarator` 才是名字 `getHandler` 所在的那一层，声明的确实是函数。所以判定为
 * 「指针变量」时不能直接 `return null`，必须继续往 **`declarator`** 子树（不往
 * `parameters`，避免把参数里的函数类型当成这个符号的声明器）里找。
 * `void (*cb)();` 那条链里没有第二个 `function_declarator`，自然仍是 `null`。
 */
function findFunctionDeclarator(node: Node): Node | null {
  if (node.type === 'compound_statement') return null;
  if (node.type === 'function_declarator') {
    if (!isPointerToFunctionDeclarator(node)) return node;
    const inner = declaratorChild(node);
    return inner === null ? null : findFunctionDeclarator(inner);
  }
  for (const child of node.namedChildren) {
    if (child === null) continue;
    const found = findFunctionDeclarator(child);
    if (found !== null) return found;
  }
  return null;
}

/** 取节点的 declarator 字段（`function_definition` / `declaration` / `field_declaration`）。 */
function declaratorOf(node: Node): Node | null {
  return node.childForFieldName('declarator');
}

/**
 * declarator 链上是否有**转换运算符**（`operator T()`）。
 *
 * 转换运算符在 tree-sitter-cpp 0.23.4 里的形态是 `operator_cast`，它的 `declarator`
 * 是 `abstract_function_declarator`（**没有名字字段**，名字由 `operator_cast` 自己
 * 的 `operator` + `type` 拼出来）——这是它与普通函数声明唯一的区别，也是
 * `findFunctionDeclarator()` 扫不到它的原因。
 *
 * 实测四种写法（`class Widget { ... };`）的 declarator 字段**完全相同**，都是
 * `operator_cast`，差异只在父节点与额外子节点：
 *
 * | 源码 | 父节点 | 额外子节点 |
 * |---|---|---|
 * | `operator bool() const;` | `declaration` | — |
 * | `operator bool() const { … }` | `function_definition` | `body` |
 * | `virtual operator double() const = 0;` | `declaration` | `default_value: number_literal(0)` |
 * | `explicit operator int() const;` | `declaration` | `explicit_function_specifier` |
 * | `operator long() const = delete;` | `declaration` | `default_value: delete_expression` |
 *
 * 所以判据只需看 `operator_cast` 本身，不必逐写法分支。
 *
 * 只走 declarator 链（`declaratorChild()` 递归），不扫参数表：
 * `void f(operator bool x);` 这类非法/模板情形不应把 `f` 变成转换运算符。
 * `operator=` / `operator()` 的节点是 `operator_name`（在 `function_declarator` 下），
 * **不会**命中本判据。
 */
function hasConversionOperatorDeclarator(node: Node): boolean {
  if (node.type === 'operator_cast') return true;
  if (node.type === 'compound_statement') return false;
  // 只沿名字链向下：包装类 declarator 走 `declaratorChild()`；`abstract_function_declarator`
  // 的 `declarator` 字段在转换运算符里为空，递归自然终止。
  const inner = declaratorChild(node);
  if (inner !== null) return hasConversionOperatorDeclarator(inner);
  return false;
}

/**
 * 取节点 `body` 字段里的 `{` 令牌。
 *
 * 只认 `body` 字段的**第一个子节点**，**不找「第一个 `{`」**——默认参数 `= {}`、
 * 初始化列表、参数里的 lambda 都可能先遇到 `{`（02 §2.4 第一步：天真定位错 506 例）。
 * 支持 `try_statement` 体（`void f() try { ... } catch (...)`）。
 */
function openBraceToken(node: Node): Node | null {
  const body = node ? node.childForFieldName('body') : null;
  if (body === null) return null;

  if (body.type === 'try_statement') {
    // try 体的 compound_statement 是 try_statement 的第一个具名子节点。
    const inner = body.namedChildren.find((c): c is Node => c !== null && c.type === 'compound_statement');
    if (inner === undefined) return null;
    const first = inner.firstChild;
    return first !== null && first.type === '{' ? first : null;
  }

  const first = body.firstChild;
  return first !== null && first.type === '{' ? first : null;
}

/** 节点是否有函数体（`compound_statement`，或 `try_statement` 里包着的那一个）。 */
function functionBodyNode(node: Node): Node | null {
  const body = node.childForFieldName('body');
  if (body === null) return null;
  if (body.type === 'compound_statement') return body;
  if (body.type === 'try_statement') {
    const inner = body.namedChildren.find((c): c is Node => c !== null && c.type === 'compound_statement');
    return inner ?? null;
  }
  return null;
}

/** `compound_statement` 的内部文本（不含花括号本身）。 */
function bodyInnerText(bodyNode: Node, source: string): string {
  const first = bodyNode.firstChild;
  const last = bodyNode.lastChild;
  if (first !== null && last !== null && first.type === '{' && last.type === '}') {
    return source.slice(first.endIndex, last.startIndex);
  }
  // 兜底（正常不会走到）：按首尾字符切。
  const text = bodyNode.text;
  return text.length >= 2 ? text.slice(1, text.length - 1) : '';
}

/**
 * kind 判定（04 §2.2.2 的三条顺序），返回 `{ kindTag, isDefinition }`。
 *
 * **顺序不可调换**：
 * 1. 含**真正的** `function_declarator`（或 pointer/reference 链）→ 函数类别（function / method）。
 *    有函数体 → `isDefinition = true`；无体 → `false` 且 `endLine = startLine`。
 * 2. **不含** `function_declarator` 的 `field_declaration` → `field`。
 * 3. 其余按节点类型映射（`class_specifier` → class、`union_specifier` → union、…）。
 *
 * 第 1 条必须在第 2 条之前：`rs_main_thread.h` 的 385 个 `field_declaration` 里 202 个
 * （52%）是成员函数声明（`void CalcOcclusion();`），先查 field 会把它们全标成字段。
 *
 * **第 1 条的「含 function_declarator」不等于「子树里有 function_declarator」**：函数指针
 * 成员变量 `bool (*ComponentHybridSwitch)();` 的名字链同样是 `function_declarator → (…)`，
 * 但它声明的是**变量**。判据见 `isPointerToFunctionDeclarator()`——名字被指针包着就是变量，
 * 落到第 2 条判 `field`；namespace / 文件作用域的同形态 `void (*handler)(int);` 是
 * `declaration`，落到第 3 条判 `constant`。
 *
 * **function / method 的判据是 `inClassScope`，不是「scope 字符串是否为空」**
 * （04 §2.2.4「`function` vs `method` 靠 scope 是否为空」在实现层落成这样一条判据）。
 * `scope` 字段必须保留 namespace（`qual_name` 要完整限定名，04 §2.2.1 坑 ①），所以
 * 在 `namespace OHOS::Rosen { ... }` 里的自由函数 `scope = 'OHOS::Rosen'`——非空。
 * 若拿「scope 非空」当 method 判据，OpenHarmony 里**绝大多数自由函数**都会被标成
 * method（实测 `rs_main_thread.cpp:300 static int64_t SystemTime()`、
 * `:307 bool Compare(...)`、`:270 ConsumeFrozenSurfaceBuffers(...)`，
 * 都在匿名 namespace 里，都是自由函数）。真正的判据只有一条：
 * **作用域链里有没有类 / 结构体 / 联合体**。
 */
function classify(
  node: Node,
  inClassScope: boolean,
): { kindTag: SymbolKind; isDefinition: boolean } {
  const functionKind: SymbolKind = inClassScope ? 'method' : 'function';

  // —— 第 0 条：`type_definition` 声明的是**类型名**，永远不是函数 ——
  // `typedef void Callback();` 是「函数类型别名」，名字链上是 `function_declarator →
  // type_identifier`，按第 1 条会被判成 `function`。声明出来的是类型，不是可调用的函数，
  // 04 §2.2.2 要的是 `typedef`。`typedef void (*Callback)();` 同理。
  // （`using X = ...` 是 `alias_declaration`，本来就没有 declarator 字段，不受影响。）
  if (node.type === 'type_definition') {
    return { kindTag: 'typedef', isDefinition: false };
  }

  // —— 第 1 条：含 function_declarator → 函数类别 ——
  const decl = declaratorOf(node);
  if (decl !== null && hasFunctionDeclarator(decl)) {
    const isDefinition = functionBodyNode(node) !== null;
    return { kindTag: functionKind, isDefinition };
  }

  // —— 第 1b 条：转换运算符（`operator bool()`）→ 函数类别 ——
  // 转换运算符的声明器不是 `function_declarator`，而是
  // `operator_cast → abstract_function_declarator`（tree-sitter-cpp 0.23.4 实测），
  // 所以第 1 条扫不到。**有体**时节点是 `function_definition`，第 3 条能兜住；
  // **无体**时是 `declaration`（不是 `field_declaration`！），会一路落到第 3 条的
  // `declaration → constant`，把成员函数标成常量。
  // `explicit` / `virtual` / `= 0` / `= delete` 都不改 declarator 结构，同一条判据覆盖。
  // 注意 `operator=` / `operator()` 是 `operator_name`，走的是 `function_declarator`，
  // 由第 1 条处理，与这里无关。
  if (decl !== null && hasConversionOperatorDeclarator(decl)) {
    const isDefinition = functionBodyNode(node) !== null;
    return { kindTag: functionKind, isDefinition };
  }

  // —— 第 2 条：不含 function_declarator 的 field_declaration → field ——
  if (node.type === 'field_declaration') {
    return { kindTag: 'field', isDefinition: false };
  }

  // —— 第 3 条：其余按节点类型映射 ——
  switch (node.type) {
    case 'function_definition':
      // 走到这里说明 declarator 里没有 function_declarator（如 `operator bool()`）。
      return { kindTag: functionKind, isDefinition: true };
    case 'class_specifier':
      return { kindTag: 'class', isDefinition: node.childForFieldName('body') !== null };
    case 'struct_specifier':
      return { kindTag: 'struct', isDefinition: node.childForFieldName('body') !== null };
    case 'union_specifier':
      // 02 §1.10 明确要求补 union（kind=6），**不得**归并到 struct。
      return { kindTag: 'union', isDefinition: node.childForFieldName('body') !== null };
    case 'enum_specifier':
      return { kindTag: 'enum', isDefinition: node.childForFieldName('body') !== null };
    case 'enumerator':
      return { kindTag: 'enumerator', isDefinition: false };
    case 'type_definition':
    case 'alias_declaration':
      return { kindTag: 'typedef', isDefinition: false };
    case 'preproc_def':
    case 'preproc_function_def':
      return { kindTag: 'macro', isDefinition: true };
    case 'namespace_definition':
      return { kindTag: 'namespace', isDefinition: true };
    case 'namespace_alias_definition':
      // 别名声明不是「命名空间定义」：没有 `{ }` 体，也没有子符号的 scope 挂在它下面
      // （`scopeOf()` 只认 `namespace_definition`）。`isDefinition: false` 让 `endLine`
      // 停在声明行（见 `toRawSymbol` 末尾的 `isDefinition ? endRow + 1 : startLine`），
      // 与 `alias_declaration`（`using X = …`）的 `isDefinition: false` 同一口径。
      return { kindTag: 'namespace', isDefinition: false };
    case 'declaration':
      // 变量 / 常量：本层统一给 `constant`（02 §1.10 里 `variable` 与 `constant` 同为
      // kind=8，区分它们对缓存与展示都没有影响）。
      return { kindTag: 'constant', isDefinition: false };
    default:
      return { kindTag: 'unknown', isDefinition: false };
  }
}

/** 能作为「具名符号」被返回的节点类型（匿名 lambda 与纯表达式不在其中）。 */
const NAMEABLE_TYPES: ReadonlySet<string> = new Set([
  'function_definition',
  'class_specifier',
  'struct_specifier',
  'union_specifier',
  'enum_specifier',
  'enumerator',
  'type_definition',
  'alias_declaration',
  'preproc_def',
  'preproc_function_def',
  'namespace_definition',
  // 命名空间别名 `namespace skt = skia::textlayout;`（C++ 的 `namespace_alias_definition`）。
  //
  // 为什么加进来：这行**本身就是一条可引用的声明**，名字就是 `skt`。不把它当具名符号时，
  // `findSymbolAt` 的祖先上溯会越过它、撞到外层真命名空间，把 `namespace SPText`
  // （甚至它上面的 `OHOS::Rosen`）当成悬停结果返回——那是**错答**：用户悬停在 `skt`
  // 上，却被告知这是外层命名空间。实测 `graphic_2d` 4 个文件都是这个形态
  // （`paragraph_impl.h:41` / `run_impl.cpp:24` / `text_font_utils.h:31` 在外层
  // `SPText` 里，`paragraph_path_test.cpp:33` 在外层 `txt` 里）。
  //
  // 冷门类型（全树 0 处的 `namespace_alias_definition` 不会自己冒出来）——只在光标
  // 正好落在这行时才会被 `descendantForPosition` 命中，所以不会影响别的路径。
  'namespace_alias_definition',
  'field_declaration',
  'declaration',
]);

/**
 * 类/结构体/联合体/枚举说明符的 `NAMEABLE_TYPES` 子集（缺陷二：返回类型 ≠ 类型定义）。
 *
 * `NAMEABLE_TYPES` 里的这四个 specifier 有两种身份，AST 上的区别是**有没有 `body` 字段**：
 *
 * - **类型定义**（`struct Foo { … };` / `enum class Color : int { … };`）：`body` 字段
 *   指向成员列表，节点自己就是那个符号——悬停应返回它；
 * - **返回类型 / 变量类型**（`struct Region::Rect* GetRegionRect(…)` 的
 *   `struct Region::Rect`、`struct Foo* p;` 的 `struct Foo`）：没有 `body`，它只是
 *   外层 `declaration` / `field_declaration` / `function_definition` 的 `type` 字段。
 *   光标落在行首的 `struct` 关键字时，`descendantForPosition` 命中的正是它；就地返回
 *   会得到 `struct "Rect"`——**语法合法但答错了对象**（用户问的是函数/变量，不是那个
 *   返回类型）。
 *
 * 所以无 `body` 的这四类，在 `findSymbolAt` 里**不就地返回**，交由外层声明节点判定
 * （见 `isReturnTypeSpecifier()` 与 `findSymbolAt` 的注释）。
 */
const BODY_SPECIFIER_TYPES: ReadonlySet<string> = new Set([
  'class_specifier',
  'struct_specifier',
  'union_specifier',
  'enum_specifier',
]);

/** 带名字的类/结构体/联合体/枚举说明符（可作为 `declaration` / `field_declaration` 的 type）。 */
const NAMED_SPECIFIER_TYPES: ReadonlySet<string> = new Set([
  'class_specifier',
  'struct_specifier',
  'union_specifier',
  'enum_specifier',
]);

/**
 * 节点类型能否作为具名符号（`lambda_expression` / `template_declaration` 等不算）。
 *
 * 有一类 `field_declaration` 要排除：`union Ctx { ... };` / `enum Color { ... };` 这种
 * **没有 declarator、type 就是个具名 specifier** 的成员声明。它声明的是类型 `Ctx`，
 * 不是字段——真正的符号是那个 `union_specifier` / `enum_specifier` 子节点（kind=union /
 * enum）。若把外层 `field_declaration` 也算成符号，按 02 §1.10 会被错标成 field。
 */
function isNameableSymbol(node: Node): boolean {
  if (!NAMEABLE_TYPES.has(node.type)) return false;
  if (node.type !== 'field_declaration') return true;
  if (node.childForFieldName('declarator') !== null) return true;
  const typeNode = node.childForFieldName('type');
  return typeNode === null || !NAMED_SPECIFIER_TYPES.has(typeNode.type);
}

/**
 * 从祖先链拼出外层作用域（不含自身，04 §2.2.1 坑 ①），并顺带给出
 * 「祖先链里有没有类 / 结构体 / 联合体」——`classify()` 判 function / method 用。
 *
 * 只取 `class_specifier` / `struct_specifier` / `union_specifier` / `namespace_definition`
 * ——这四类才真正形成限定名。04 §6.3.3 要求「只取包含目标类的那条路径」：沿 `parent`
 * 链往上走天然就是那条路径，不会把旁边无关的 `Detail` 命名空间带进来。
 *
 * 匿名命名空间记作 `<anonymous>`（04 §8.2 第 6 行）。匿名结构体/联合体没有名字，
 * 不贡献作用域层级（也就不会产生 `::` 空段）；**但它们仍然是"类作用域"**——在
 * `struct { void f() {} } x;` 里定义的 `f` 是成员函数，所以 `inClass` 只按节点类型
 * 判，不要求有名字。
 *
 * `extraQualifiers` 是限定 declarator 的前缀（`A::B::C::f` 的 `A::B::C`），排在
 * 祖先链之后——外层是 `A::B::C`，自身是 `f`。限定前缀本身就是类名（qualified
 * declarator 只对成员出现），所以含 `extraQualifiers` 也算类作用域。
 *
 * 一次遍历同时产出两个结果：`classify()` 需要的 `inClass` 不该再单独走一遍祖先链。
 */
function scopeOf(
  node: Node,
  extraQualifiers: readonly string[],
): { scope: string | null; inClass: boolean } {
  const parts: string[] = [];
  let inClass = false;
  let cur: Node | null = node.parent;
  while (cur !== null) {
    switch (cur.type) {
      case 'class_specifier':
      case 'struct_specifier':
      case 'union_specifier': {
        inClass = true;
        const nameNode = cur.childForFieldName('name');
        const text = nameNode === null ? null : nodeName(nameNode);
        if (text !== null) parts.push(text);
        break;
      }
      case 'namespace_definition': {
        const nameNode = cur.childForFieldName('name');
        if (nameNode === null) {
          parts.push(ANONYMOUS_NAMESPACE);
        } else {
          const nested = namespaceParts(nameNode);
          // 祖先链是「从内到外」收集、最后整体 reverse 的；同一层命名空间内部的
          // 顺序（OHOS → Rosen）在 reverse 后会被翻转，所以这里先自身反序压入。
          for (let i = nested.length - 1; i >= 0; i--) {
            const part = nested[i];
            if (part !== undefined) parts.push(part);
          }
        }
        break;
      }
      default:
        break;
    }
    cur = cur.parent;
  }

  // 祖先链是从内到外收集的，反序后才是 `A::B::C`（外层在前）。
  parts.reverse();
  parts.push(...extraQualifiers);

  return { scope: parts.length === 0 ? null : parts.join('::'), inClass: inClass || extraQualifiers.length > 0 };
}

/**
 * 这个 `declaration` 是不是函数体内的局部声明。
 *
 * `findSymbolAt` 用：悬停在函数体里的一行时，04 §1.5.3 的语义是「往上找所在函数」，
 * 而不是把局部变量当成悬停目标。文件 / 命名空间 / 类作用域里的 `declaration`
 * （如全局 `constexpr int kMax = 16;`）不受影响，仍会作为 `constant` 返回。
 */
function isLocalDeclaration(node: Node): boolean {
  if (node.type !== 'declaration') return false;
  let cur: Node | null = node.parent;
  while (cur !== null) {
    if (cur.type === 'function_definition' || cur.type === 'lambda_expression') return true;
    cur = cur.parent;
  }
  return false;
}

/**
 * 把一个 AST 节点转成 `RawSymbol`。节点不可具名（匿名、无名字）时返回 `null`。
 *
 * `findSymbolAt` / `findSymbolByName` 共用的唯一转换入口。
 */
function toRawSymbol(node: Node, source: string): RawSymbol | null {
  if (!isNameableSymbol(node)) return null;

  // —— 名字与限定前缀 ——
  let name: string | null = null;
  let qualifiers: string[] = [];

  switch (node.type) {
    case 'function_definition':
    case 'field_declaration':
    case 'declaration': {
      const split = splitDeclarator(declaratorOf(node));
      // `declaration` 偶尔没有 declarator（如只有类型说明符）：退到类型里的具名 specifier。
      const fromType = split === null ? typeSpecifierName(node) : null;
      name = split?.name ?? fromType;
      qualifiers = split?.qualifiers ?? [];
      break;
    }
    case 'type_definition': {
      const split = splitDeclarator(declaratorOf(node));
      name = split?.name ?? null;
      break;
    }
    case 'namespace_definition': {
      // C++17 嵌套写法 `namespace OHOS::Rosen {` 的 `name` 字段是
      // `nested_namespace_specifier`，`nodeName()` 对它返回 null——必须在这里走
      // `namespaceParts()` 展开（与 `scopeOf()` 同一个函数，避免两条路径口径分叉）。
      //
      // **名字取展开后的完整路径**（`OHOS::Rosen`），不取最后一段 `Rosen`：
      // `scopeOf()` 只拼**祖先链**（不含自身），顶层 `namespace OHOS::Rosen` 的
      // `scope` 是 null。若取最后一段，`OHOS` 这一级就只剩在 `scope` 里才看得到，
      // 而这个节点的 `scope` 里根本没有它；三层写法 `OHOS::Text::ANI` 更会只剩
      // `ANI`。取全路径也不会与 `scope` 重复（它不参与自身 `scope` 的拼接），
      // 所以不会出现 `OHOS::Rosen::Rosen`。
      //
      // 匿名 `namespace {` 没有 `name` 字段，`namespaceParts(null) === []`，
      // `join` 得到空串，被下面的 `name === ''` 拦成 null——**这是有意的**：
      // 匿名命名空间没有可引用的名字，匿名语义由 `scopeOf()` 在子符号的 `scope`
      // 上标成 `<anonymous>`，不该再伪造一个符号给它。`namespace-nested.test.ts`
      // 用例 4 钉住这个 null。
      const parts = namespaceParts(node.childForFieldName('name'));
      name = parts.length === 0 ? null : parts.join('::');
      break;
    }
    case 'namespace_alias_definition': {
      // `namespace skt = skia::textlayout;`：名字在 `name` 字段（`namespace_identifier «skt»`）。
      // AST 实测：
      //   namespace_alias_definition
      //     namespace «namespace»
      //     namespace_identifier «skt»   [field:name]
      //     = «=»
      //     nested_namespace_specifier «skia::textlayout»
      //     ; «;»
      //
      // 取 `skt`（别名本身），**不取右侧 `skia::textlayout`**：用户想查的是「`skt` 是什么」，
      // 那是这条声明引入的新名字；右侧的 `skia::textlayout` 是被指向的原命名空间。
      // 这里也**不走 `namespaceParts()`**——它是为 `namespace_definition` 的 C++17
      // 嵌套 `name`（`nested_namespace_specifier`）准备的，别名的 `name` 恒为单个
      // `namespace_identifier`，`nodeName()` 足够。
      //
      // `kindTag` 只能复用 `'namespace'`：`SymbolKind`（`types.ts`）没有「命名空间别名」
      // 这一档，`KIND_NOUNS`（`prompt/presets.ts`）里最贴切的也只有「命名空间」。
      // 评估结论见测试文件顶部注释与本次回执：`namespace` 在展示层是「命名空间」，
      // 对零基础读者的解释是「这个名字指向一个命名空间」——不精确但不撒谎；比原先
      // 错报外层 `SPText` 好得多。
      const nameNode = node.childForFieldName('name');
      name = nameNode === null ? null : nodeName(nameNode);
      break;
    }
    case 'class_specifier':
    case 'struct_specifier':
    case 'union_specifier':
    case 'enum_specifier':
    case 'alias_declaration':
    case 'preproc_def':
    case 'preproc_function_def':
    case 'enumerator': {
      const nameNode = node.childForFieldName('name');
      name = nameNode === null ? null : nodeName(nameNode);
      break;
    }
    default:
      name = null;
      break;
  }

  if (name === null || name === '') return null;

  // —— 作用域（外层，不含自身）与「是否类作用域」——
  const { scope, inClass } = scopeOf(node, qualifiers);
  const { kindTag, isDefinition } = classify(node, inClass);

  return assembleRawSymbol({
    name,
    scope,
    inClass,
    kindTag,
    isDefinition,
    source,
    // 签名 / 体 / 行号的取值口径完全按节点本身：导出宏碎片恢复时把这条假节点的
    // `startIndex` 换成同条源码行里更靠前的那个真实 token（见 `rawSymbolFromFragments`），
    // 让签名覆盖整行而不是只剩 `NATIVEEXPORT uint32_t` 那一小段。
    startIndexOverride: null,
    node,
  });
}

/** `assembleRawSymbol()` 的输入：已判定好的名字 / 作用域 / kind + 取值来源节点。 */
interface RawSymbolParts {
  name: string;
  scope: string | null;
  inClass: boolean;
  kindTag: SymbolKind;
  isDefinition: boolean;
  source: string;
  /**
   * 非 null 时用它替代 `node.startIndex` 作为**签名起点**。
   *
   * 目前恒为 null：导出宏碎片恢复走的是「节点自己有正确坐标」的那条路
   * （形态 B/C 的假节点本来就从宏名开始，形态 A 在恢复处显式换掉了签名），
   * 保留该参数是为了让 `signatureEnd`/`startLine` 的算法只有一份、且将来若出现
   * 「真正需要换起点」的节点时不必再改一次。
   */
  startIndexOverride: number | null;
  /** 签名 / 体 / 行号的几何来源。 */
  node: Node;
}

/**
 * 把「名字 + 作用域 + kind」拼成 `RawSymbol`。
 *
 * 抽出来是为了给**导出宏碎片恢复**（`rawSymbolFromFragments`）复用同一套「体 / 签名 /
 * endLine」口径：那一路径没有单个节点能代表整条声明，但签名、`bodyOpenOffset`、
 * `endLine` 的算法必须与常规路径逐字一致，否则同一份符号会因为「有没有导出宏」
 * 出现两套签名（缓存 key 也就跟着分叉）。
 *
 * 下面每一行都来自原 `toRawSymbol()` 尾部，语义未改；唯一的新参数是
 * `startIndexOverride`（见其说明）。
 */
function assembleRawSymbol(parts: RawSymbolParts): RawSymbol {
  const { name, scope, inClass, kindTag, isDefinition, source, startIndexOverride, node } = parts;

  // —— 体与签名 ——
  const open = openBraceToken(node);
  const fnBody = functionBodyNode(node);
  const body = fnBody === null ? null : bodyInnerText(fnBody, source);
  const bodyOpenOffset = open === null ? null : open.startIndex;

  const startIndex = startIndexOverride ?? node.startIndex;

  // 签名：定义首字符到 body 的 `{` 之前（04 §2.2.4）；没有 `{` 就取到节点末尾。
  const sigEnd = bodyOpenOffset === null ? node.endIndex : bodyOpenOffset;
  const signature = stripBlockComments(source.slice(startIndex, sigEnd)).trim();

  const startLine = node.startPosition.row + 1;
  // 无体（纯声明）时 endLine = startLine（04 §2.2.1）。
  //
  // 有体时用 endPosition 的行号，但宏定义（`preproc_def` / `preproc_function_def`）的
  // `endPosition` 落在**下一行的 column 0**（grammar 把换行算进了 preproc 节点），
  // 直接 +1 会多算一行。`endPosition.column === 0` 且多行时回退一行。
  const endPos = node.endPosition;
  const endRow =
    endPos.column === 0 && endPos.row > node.startPosition.row ? endPos.row - 1 : endPos.row;
  const endLine = isDefinition ? endRow + 1 : startLine;

  return {
    name,
    scope,
    inClassScope: inClass,
    kindTag,
    isDefinition,
    startLine,
    endLine,
    signature,
    body,
    bodyOpenOffset,
  };
}


/** `declaration` 没有 declarator 时，从 `type` 字段里的具名 specifier 取名字。 */
function typeSpecifierName(node: Node): string | null {
  const typeNode = node.childForFieldName('type');
  if (typeNode === null) return null;
  if (typeNode.type !== 'class_specifier' && typeNode.type !== 'struct_specifier' &&
      typeNode.type !== 'union_specifier' && typeNode.type !== 'enum_specifier') {
    return null;
  }
  const nameNode = typeNode.childForFieldName('name');
  return nameNode === null ? null : nodeName(nameNode);
}

/**
 * 这个类/结构体/联合体/枚举 specifier 是不是**某个外层声明节点的类型**（缺陷二）。
 *
 * 形态判定用 AST 字段而不是文本：`parent.childForFieldName('type')` 指向它就是
 * 「作为类型使用」——覆盖 `declaration` / `field_declaration` / `function_definition`
 * / `parameter_declaration`（实测后三者 `type` 字段都会指向 specifier）。
 *
 * **有没有 `body` 才是「定义 vs 返回类型」的真正判据**，不是这个函数：
 * `struct Foo { … } x;` 的 `struct Foo { … }` 同样是 `declaration.type`，但它有 `body`、
 * 自身就是用户想查的类型。所以 `findSymbolAt` 只在 `!hasBody` 时才因本条跳过。
 *
 * 实测（2026-11-29，`swapchain_layer.cpp:1133`）：
 * `struct Region::Rect* GetRegionRect(…)` 的光标落在行首 `struct` 时，
 * `descendantForPosition` 命中 `struct_specifier`（`declaration.type`），
 * 就地返回会得到 `struct "Rect"`——应为 `function "GetRegionRect"`。
 */
function isTypeFieldOfParent(node: Node): boolean {
  const typeNode = node.parent === null ? null : node.parent.childForFieldName('type');
  return typeNode !== null && typeNode.id === node.id;
}

/** 这个 specifier 是不是有成员体的类型**定义**（`struct Foo { … };`）。 */
function specifierHasBody(node: Node): boolean {
  return BODY_SPECIFIER_TYPES.has(node.type) && node.childForFieldName('body') !== null;
}

// ===========================================================================
// 导出宏夹在返回类型前面的成员声明（真实源码里最常见的「假 field」）
// ===========================================================================
//
// 缺陷形态（tree-sitter-cpp 0.23.4，`root.hasError` 多为 false，不能靠它拦）：
//
//     class PixelMap {
//         NATIVEEXPORT uint32_t GetCapacity();
//     };
//
// `NATIVEEXPORT` 是无参数宏，grammar 不认识，把它当成了**第一个类型名**，于是这一行
// 被切成两个兄弟节点：
//
//     field_declaration  «NATIVEEXPORT uint32_t»   ← type_identifier(NATIVEEXPORT)
//                                                    field_identifier(uint32_t)  · 假节点
//     declaration        «GetCapacity();»          ← function_declarator(identifier)  · 真节点
//
// 光标落在行首 → `descendantForPosition` 命中那个假 `field_declaration` →
// 返回 `field "uint32_t"`（`pixel_map.h:124` 的真实错答）。
//
// **三种碎片形态**（全树 60 个失败行全部落在这里面）：区别只在于 tree-sitter 把函数
// 名埋在哪一层。`type_identifier(宏)` 之后还有 `<` / `:` 等无法解析的字符时，它会把
// 剩下的部分塞进 `bitfield_clause`（`::` 的冒号被当成位域冒号）：
//
// | # | AST 形态 | 例子 | 名字在哪 |
// |---|---|---|---|
// | A | 假 `field_declaration` + 同行 `declaration` / `function_definition` 兄弟 | `NATIVEEXPORT uint32_t GetCapacity();` | 右侧兄弟 |
// | B | 假 `field_declaration` / `function_definition` 自带 `bitfield_clause` | `NATIVEEXPORT std::shared_ptr<X> G();` | bitfield 里的 `call_expression` |
// | C | 同理，但 `call_expression` 藏在 `ERROR` 里 | `NATIVEEXPORT OHOS::X G();` | 同上，下钻到底 |
//
// 修复方向是**向右取兄弟节点（或同节点内的后段）**。这与 `findSymbolAt` 里
// `isContainer`（`template_declaration` / `linkage_specification`）那一段**方向相反**、
// 语义也不同：
// - `isContainer`：容器本身不具名，真名在**子节点**里（向下）；
// - 这里：光标所在的节点是语法碎片的**假货**，真声明在同一行的**右侧**（向右）。
//
// 两者不可合并：合并后判据要同时表达两个方向，任一条的误判都会污染另一条；而且
// `extern "C" int f()` 那种形态根本不产生假 field，两条判据的输入域不重叠。

/** 导出宏名形态：全大写标识符（`NATIVEEXPORT` / `RSC_EXPORT` / …）。 */
const EXPORT_MACRO_NAME_RE = /^[A-Z][A-Z0-9_]*$/;

/**
 * 这个节点是不是「导出宏被当成类型名」产生的假节点。
 *
 * 判据只有一条——**本节点的 `type` 字段是不是一个全大写标识符**：
 *
 * - 真类型名不会全大写：`std::shared_ptr` 的 `type` 是 `qualified_identifier`、
 *   `uint32_t` 是 `primitive_type`、`SomeType` 是 `type_identifier` 但不是全大写；
 * - 全大写标识符出现在 `type` 位，在 C++ 里只可能是宏（或 `struct FOO` 这类全大写
 *   类型名——那时 `field_declaration` / `declaration` 的后续形态是完整声明、
 *   `declarator` 正常，走不到本函数的恢复路径）。
 *
 * 注意**不**用「有没有 `initializer` / `bitfield_clause`」当判据：形态 B/C 里
 * tree-sitter 会把 `::` 误判成位域冒号，假节点反而**带** `bitfield_clause`
 * （`NATIVEEXPORT std::shared_ptr<X> G();` 实测如此）。
 */
function typeFieldIsExportMacro(node: Node): boolean {
  const typeNode = node.childForFieldName('type');
  if (typeNode === null) return false;
  if (typeNode.type !== 'type_identifier' && typeNode.type !== 'identifier') return false;
  return EXPORT_MACRO_NAME_RE.test(typeNode.text);
}

/**
 * 这个节点是否位于类体（含 `#ifdef` 包裹）里，**不在函数体里**。
 *
 * 为什么要一路往上找而不是只看父节点：实测（`pixel_map.h:160-169`）类体里的
 * `#ifdef` 会把它的分支内容收进一个 `preproc_ifdef` 节点，于是里面的成员声明是
 * `preproc_ifdef` 的子节点、**不再**是 `field_declaration_list` 的直接子节点。
 * 只看父节点会漏掉这一类（`pixel_map.h:163` / `:164` 就是如此）。
 *
 * **文件作用域不算**：那里 `NATIVEEXPORT void FreeFunc();` 是一个完整 `declaration`，
 * 修复前就正确（`function «FreeFunc»`）。`preproc_ifdef` 在文件作用域也会出现，所以
 * 必须确认祖先链上**真的**有 `field_declaration_list`。
 *
 * **函数体里的不算**：`#ifdef` 也可能出现在方法体内部，那里面的是局部声明，
 * 按 04 §1.5.3 应上溯到所在函数，不该被编成成员函数。
 */
function insideClassBody(node: Node): boolean {
  let cur: Node | null = node.parent;
  while (cur !== null) {
    // 函数体里的 `#ifdef` 也算「进了函数」，局部声明不该被当作成员函数。
    if (cur.type === 'function_definition' || cur.type === 'compound_statement') return false;
    if (cur.type === 'field_declaration_list') return true;
    cur = cur.parent;
  }
  return false;
}

/**
 * 假节点所在成员列表里，**同一行**右侧那个真正声明成员函数的节点。
 *
 * 「同一行」用起点行号判（`startPosition.row`）：被切碎的碎片与真声明必然落在同一
 * 源码行；跨行布局（`NATIVEEXPORT static std::shared_ptr<X>\n    Create(int a);`）的
 * 碎片自己就包住了两行，此时右侧没有同行兄弟，由 `callExpressionInFakeField()` 兜底。
 *
 * 只认 `declaration` / `function_definition` / `field_declaration` 三种（同一行写两条
 * 声明时 `int a; int f();` 的 `f` 就落在 `field_declaration` 上）。`access_specifier` /
 * `comment` 之类不具名，直接跳过。
 */
function sameLineSiblingDecl(node: Node): Node | null {
  for (let s = node.nextNamedSibling; s !== null; s = s.nextNamedSibling) {
    if (s.startPosition.row !== node.startPosition.row) break;
    if (s.type === 'declaration' || s.type === 'function_definition' || s.type === 'field_declaration') {
      return s;
    }
  }
  return null;
}

/**
 * 形态 B/C：假节点自己把整条声明吞进 `bitfield_clause`，函数名在里面的
 * `call_expression.function`（`identifier`）上。
 *
 * 为什么认 `call_expression` 而不是「`bitfield_clause` 里的第一个 `identifier`」：
 * `bitfield_clause` 里先是**返回类型**（`shared_ptr` / `ColorManager` 那几段），
 * 函数名在 `call_expression` 的 `function` 字段上，位置明确。
 *
 * 两条排除，都是为了不误伤「真的用了宏作位宽的位域」：
 *
 * 1. **有 `=` 初始化器就不算**——`NATIVEEXPORT uint32_t field_ = 3;` 也是这个形态
 *    （`field_identifier(uint32_t)` + `ERROR(field_)` + `number_literal`），但它声明的是
 *    **字段**，真名是 `field_`，不该被读成一个叫 `uint32_t` 的函数；
 * 2. **`bitfield_clause` 必须从本行开始**，且里面的 `call_expression.function` 必须是
 *    裸 `identifier`。`int y : ALIGN(4);` 的 `ALIGN(4)` 也是 `call_expression`，但那是
 *    位宽表达式——本节点没有导出宏（`typeFieldIsExportMacro` 已挡）。
 *
 * 返回 `null` 表示「不是这个形态」，调用方继续走上溯。
 */
function callExpressionInFakeField(node: Node): Node | null {
  // 有初始化器 → 被切碎的真字段（`NATIVEEXPORT uint32_t x = 3;`），不是函数。
  for (const child of node.children) {
    if (child !== null && child.type === '=') return null;
  }

  for (const bitfield of node.descendantsOfType('bitfield_clause')) {
    if (bitfield === null) continue;
    if (bitfield.startPosition.row !== node.startPosition.row) continue;
    for (const call of bitfield.descendantsOfType('call_expression')) {
      if (call === null) continue;
      const fn = call.childForFieldName('function');
      if (fn === null || fn.type !== 'identifier') continue;
      return call;
    }
  }
  return null;
}

/**
 * 从导出宏碎片里恢复出真正的成员函数符号；不是这个形态时返回 `null`。
 *
 * 参数 `fake` 是光标命中的那个假节点（`field_declaration`，或形态 B 带函数体时的
 * `function_definition`——`pixel_map.h:124` 的 `GetCapacity()` 有体，就是后者）。
 *
 * 判据（全满足才恢复）：
 *
 * 1. **在类体内**（`insideClassBody`，含 `#ifdef` 包裹；函数体里的不算）；
 * 2. **`type` 字段是全大写宏名**（`typeFieldIsExportMacro`）；
 * 3. 能取到**函数名**：优先同一行的兄弟声明（形态 A），否则 `bitfield_clause` 里的
 *    `call_expression`（形态 B/C）。
 *
 * 形态 A 的兄弟节点交给 `toRawSymbol()` 判定，并断言它给的是 `method` +
 * `inClassScope === true`——这正是「兄弟节点层级取对了」的自检：若取到的是
 * `function` 或 `scope` 里没有类名，说明拿错了节点，这里宁可返回 `null` 也不返回错答。
 * 同时要求兄弟的 declarator 含真 `function_declarator`（`hasFunctionDeclarator`），
 * 排除 `field_declaration«field_»` 这种只有类型没有 declarator 的碎片、以及纯字段。
 *
 * 形态 B/C 的名字另有一条保险：**不能等于本节点除宏以外第一个类型 token 的文本**
 * （`std` / `OHOS` / `uint32_t`）。`NATIVEEXPORT uint32_t field_;` 这类被切碎的真字段
 * 在形态上与本缺陷几乎一样，区别就在这里。
 */
function rawSymbolFromFragments(fake: Node, source: string): RawSymbol | null {
  // 先判 `type` 字段（一次字段查找），再判「在不在类体内」（要走上溯链）：
  // 顺序反过来会让**每一个**普通 field_declaration 都白走一遍祖先链。
  if (!typeFieldIsExportMacro(fake)) return null;
  if (!insideClassBody(fake)) return null;

  // —— 形态 A：同行右侧就是真声明 ——
  const sibling = sameLineSiblingDecl(fake);
  if (sibling !== null) {
    const decl = declaratorOf(sibling);
    const raw = decl === null || !hasFunctionDeclarator(decl) ? null : toRawSymbol(sibling, source);
    if (raw !== null && raw.inClassScope && raw.kindTag === 'method') {
      // 签名与首行取**假节点起点**：用户看到的整行是一个声明，签名也应是整行
      // （`NATIVEEXPORT uint32_t GetCapacity()`），不是右边那半截（`GetCapacity()`）。
      return {
        ...raw,
        startLine: fake.startPosition.row + 1,
        signature: stripBlockComments(source.slice(fake.startIndex, signatureEndOf(sibling))).trim(),
      };
    }
  }

  // —— 形态 B/C（函数）：整条声明被吞进本节点的 `bitfield_clause` ——
  const call = callExpressionInFakeField(fake);
  if (call !== null) {
    const fn = call.childForFieldName('function');
    const name = fn === null ? null : fn.text;
    if (name === null || EXPORT_MACRO_NAME_RE.test(name)) return null;
    const typePart = fake.namedChildren.find((c): c is Node => c !== null && !isMacroTypeChild(c));
    if (typePart !== undefined && typePart.text === name) return null;

    // 作用域与 kind 走常规判据：`scopeOf(fake)` 只取祖先链（类名在这里），不自己拼一套。
    const { scope } = scopeOf(fake, []);
    return assembleRawSymbol({
      name,
      scope,
      inClass: true,
      kindTag: 'method',
      // 带函数体的形态（`function_definition`）有 `body`；纯声明没有。
      isDefinition: functionBodyNode(fake) !== null,
      source,
      startIndexOverride: fake.startIndex,
      node: fake,
    });
  }

  // —— 形态 D（真字段）：`RSB_EXPORT static std::map<K, V> name_;` ——
  // 形态 A 的兄弟声明、形态 B/C 的函数调用都没有出现时，才可能是被切碎的**字段**。
  // 顺序有意：函数判定在前，字段兜底在后，二者互不重叠（真字段不产生 `call_expression`）。
  return fieldSymbolFromFragments(fake, source);
}

/** 签名终点：有 `{` 体取 `{` 之前，否则取声明末尾（与 `assembleRawSymbol` 同一口径）。 */
function signatureEndOf(node: Node): number {
  const open = openBraceToken(node);
  return open === null ? node.endIndex : open.startIndex;
}

/**
 * 形态 D：被切碎的**字段**（`RSB_EXPORT static std::map<K, V> name_;`）的名字恢复。
 *
 * 与形态 B/C 的差别只在于「尾部有没有 `call_expression`」：B/C 的 `bitfield_clause`
 * 尾巴是函数调用表达式，D 的尾巴是**字段的 declarator**——
 * `identifier(name_)`、`subscript_expression(arr[4])`、`binary_expression(string* ptr_)`、
 * `assignment_expression(x_ = 3)` 四种形态（全树实测）。
 *
 * 取名字的办法是「**最靠右者胜**」，而不是只看某一个位置：
 * - 候选 1：本节点的 `declarator`（常规路径给的名字）；
 * - 候选 2：最后一个 `bitfield_clause` 尾巴上的标识符；
 * - 候选 3：直接子级 `ERROR` 尾巴上的标识符。
 *
 * 两种真实形态分别由不同候选给出正确答案：
 * - `RSB_EXPORT static bool testing_;` → declarator `testing_` 在 `ERROR«bool»` **之后**，
 *   最靠右就是它（若只看碎片会拿到返回类型 `bool`）；
 * - `RSB_EXPORT static std::atomic<int> flag : 3;` → declarator 是类型残片 `std`，
 *   真名 `flag` 在 `ERROR«::atomic<int> flag»` 尾巴上、位置更靠右。
 *
 * 最靠右候选恰好等于 declarator 时返回 `null`——常规路径本来就对，不抢。
 *
 * 排除项：
 * 1. 自带 `function_declarator` 的是**函数**（`NATIVEEXPORT bool IsBlack(…)`），不归这里；
 * 2. **有 `,` 的多声明**（`RSB_EXPORT static int a, b;`）不恢复——用户可能悬停任一名字，
 *    单挑一个都是猜；修复前返回 `int`（类型名），修复后保持原样，留给后续单独处理；
 * 3. 取到的名字是**导出宏名**时不恢复。
 *
 * 取到名字后直接按字段口径组装 `RawSymbol`（`kindTag: 'field'`、非定义、签名取整行、
 * `scope` 走 `scopeOf()` 祖先链）——`toRawSymbol(fake)` 会给错名，不能复用它的名字。
 */
function fieldSymbolFromFragments(fake: Node, source: string): RawSymbol | null {
  // 自带 `function_declarator` 的是**函数**（`NATIVEEXPORT bool IsBlack(…)`），
  // 常规路径能认对，这里不能抢（否则会从 `ERROR«bool»` 里读出一个叫 `bool` 的字段）。
  if (hasFunctionDeclarator(fake)) return null;
  // 多声明不处理（见上面第 2 条）。
  for (const child of fake.children) {
    if (child !== null && child.type === ',') return null;
  }

  const decl = declaratorOf(fake);
  const declName =
    decl !== null && (decl.type === 'field_identifier' || decl.type === 'identifier') ? decl.text : null;
  const declStart = decl === null ? fake.startIndex : decl.startIndex;

  // 候选名字 = 「本节点的 declarator」+「碎片（ERROR / bitfield_clause）尾巴上的标识符」，
  // 取**源码位置最靠右**的那个。
  //
  // 为什么不无条件相信碎片：`RSB_EXPORT static bool testing_;` 的碎片尾巴是 ERROR 里的
  // `bool`（返回类型），而 declarator `testing_` 才是真名——它位于所有碎片之后。反过来，
  // `RSB_EXPORT static std::atomic<int> flag : 3;` 的 declarator 是 `std`（类型被当成了
  // 名字），真名 `flag` 在 ERROR 尾巴上、位置更靠右。「最靠右者胜」这两种情形都对。
  const candidates: { name: string; index: number }[] = [];
  if (declName !== null && decl !== null) candidates.push({ name: declName, index: declStart });
  candidates.push(...fragmentTailNames(fake));
  const best = candidates.reduce<{ name: string; index: number } | null>(
    (acc, c) => (acc === null || c.index > acc.index ? c : acc),
    null,
  );
  // 最靠右的候选就是 declarator 本身 → 常规路径已经是对的，返回 null 不抢。
  if (best === null || best.name === declName) return null;
  if (EXPORT_MACRO_NAME_RE.test(best.name)) return null;

  const { scope } = scopeOf(fake, []);
  return assembleRawSymbol({
    name: best.name,
    scope,
    inClass: true,
    kindTag: 'field',
    isDefinition: false,
    source,
    startIndexOverride: fake.startIndex,
    node: fake,
  });
}

/**
 * 碎片里可能藏着字段名的位置（每条只给**一个**候选，取该碎片里最靠右的标识符）。
 *
 * 1. **`bitfield_clause` 的尾巴**——`::` 被当成位域冒号时，整段 `::Type name` 被吞进
 *    `bitfield_clause`，declarator 是它的最后一个具名子节点（见 `declaratorTailName()`）；
 * 2. **直接子级 `ERROR` 的尾巴**——`static std::atomic<int> flag : 3;` 这类「真位域 +
 *    `::` 类型」的形态里，`flag` 落在 `ERROR«::atomic<int> flag»` 末尾，而**最后的**
 *    `bitfield_clause«: 3»` 只是位宽（尾巴是 `number_literal`，不是名字）。
 */
function fragmentTailNames(fake: Node): { name: string; index: number }[] {
  const out: { name: string; index: number }[] = [];

  const bitfields = fake.descendantsOfType('bitfield_clause');
  const lastBitfield = bitfields.length === 0 ? undefined : bitfields[bitfields.length - 1];
  const bitfieldTail =
    lastBitfield === undefined || lastBitfield === null
      ? null
      : lastBitfield.namedChildren[lastBitfield.namedChildren.length - 1] ?? null;
  if (bitfieldTail !== null) {
    const name = declaratorTailName(bitfieldTail);
    if (name !== null) out.push({ name, index: bitfieldTail.startIndex });
  }

  for (const child of fake.children) {
    if (child === null || child.type !== 'ERROR') continue;
    const tail = child.namedChildren[child.namedChildren.length - 1];
    if (tail === null || tail === undefined) continue;
    if (tail.type === 'identifier' || tail.type === 'field_identifier') {
      out.push({ name: tail.text, index: tail.startIndex });
    }
  }
  return out;
}

/** 把 `fieldDeclaratorName()` 里那张表的「尾巴节点」映射成名字。 */
function declaratorTailName(tail: Node): string | null {
  switch (tail.type) {
    case 'identifier':
    case 'field_identifier':
      return tail.text;
    case 'subscript_expression':
      return tail.childForFieldName('argument')?.text ?? null;
    case 'binary_expression':
      return tail.childForFieldName('right')?.text ?? null;
    case 'assignment_expression':
      return tail.childForFieldName('left')?.text ?? null;
    default:
      return null;
  }
}

/** 这个子节点是不是「被当成类型名的那个导出宏」。 */
function isMacroTypeChild(child: Node): boolean {
  if (child.type !== 'type_identifier' && child.type !== 'identifier') return false;
  return EXPORT_MACRO_NAME_RE.test(child.text);
}

/**
 * 找出覆盖 `line` 的最内层「具名」符号（契约 §3.2）。
 *
 * - `line` 是 **1-based**；tree-sitter 的 `row` 是 **0-based**，内部统一 `line - 1`。
 * - 匿名 lambda 跳过：`lambda_expression` 不可具名，会一路往上找到外层具名函数。
 * - 函数体内的局部 `declaration` 跳过（04 §1.5.3：位置反查要找的是所在函数）。
 * - **不看 `root.hasError`**：基准文件解析后有 ERROR 节点，但函数定义仍可正常定位。
 * - 返回值的 `startLine` / `endLine` 是 **1-based**（`row + 1`）。
 */
export function findSymbolAt(root: Node, source: string, line: number, character?: number): RawSymbol | null {
  // 语法家族分派：TypeScript / ArkTS（grammar 根是 `program`）走 ts 家族的节点映射表，
  // 其余（`translation_unit`）仍走本文件既有的 C++ 实现。见本文件末尾「TS/ets 语法家族」。
  if (isTypeScriptProgram(root)) return findSymbolAtTs(root, source, line);
  if (!Number.isFinite(line)) return null;
  const row = Math.trunc(line) - 1;
  if (row < 0) return null;
  // 行号越界（空文件、文件末尾之后）：没有符号。
  if (row > root.endPosition.row) return null;

  // `descendantForPosition` 给的是「覆盖该点的最小节点」。
  //
  // 用**该行第一个非空白字符**而不是列 0：列 0 常常落在上一行的缩进/空白间隙里，
  // 会被外层容器节点吞掉（例如整个 `class` 的 `{`），从而错返回容器而不是成员。
  // 行首非空白字符正是一个「真实 token」，从这里上溯最内层具名符号才符合
  // 「光标在这一行」的语义。
  const column = character ?? firstNonBlankColumn(source, row);
  const start = root.descendantForPosition({ row, column });
  let cur: Node | null = start === null ? root : start;

  while (cur !== null) {
    // 导出宏被当成类型名而产生的「假 field」（`NATIVEEXPORT uint32_t GetCapacity();`）：
    // 在按常规路径判定**之前**先尝试恢复，因为常规路径会把这个假节点当成字段
    // （`field "uint32_t"`）。
    //
    // 这里是**向右取兄弟节点**，与下面 `isContainer` 的**向下取子节点**方向相反、
    // 语义也不同，所以单独一处、不和它合并：
    // - `isContainer`（`template_declaration` / `linkage_specification`）：容器自己
    //   不具名，真名在**子节点**里；
    // - 这里：光标所在的节点是语法碎片的**假货**，真声明是同一行的**右侧兄弟**。
    //   两者若合并，判据要同时表达两个方向，任一方向的误判都会污染另一条
    //   （而且 `extern "C" int f()` 那种形态根本不产生假 field）。
    if (cur.type === 'field_declaration' || cur.type === 'function_definition') {
      const recovered = rawSymbolFromFragments(cur, source);
      if (recovered !== null) return recovered;
    }

    // 缺陷二（`struct Region::Rect* GetRegionRect(…)` 的返回类型）：无 `body` 且是外层
    // 声明 `type` 字段的类/结构体/联合体/枚举 specifier，**不就地返回**——它不是用户
    // 要查的符号，只是返回类型/变量类型的一部分。继续上溯到外层
    // `declaration` / `field_declaration` / `function_definition` 会得到函数或变量。
    //
    // 真定义（`struct Foo { … };`）有 `body`，`specifierHasBody()` 为真，照旧就地返回。
    // 匿名 specifier（`struct { … }* F();`）本来就没有名字，`toRawSymbol` 返回 null、
    // 自然继续上溯，无需特判。
    const isReturnTypeSpecifier = isTypeFieldOfParent(cur) && !specifierHasBody(cur);
    if (!isReturnTypeSpecifier && isNameableSymbol(cur) && !isLocalDeclaration(cur)) {
      const raw = toRawSymbol(cur, source);
      if (raw !== null) return raw;
    }
    // `template <typename T>` 这一行落在 `template_declaration` 的头部，不在内层
    // function_definition / class_specifier 的范围内；向下取第一个具名子节点，
    // 让悬停模板头也能定位到真正的符号。
    //
    // `extern "C"` 同样的形态：光标落在行首的 `extern` token 上，它属于
    // `linkage_specification`（[extern, string_literal, function_definition]），
    // 而 `linkage_specification` 本身不具名，上溯到 `translation_unit` 就断了。
    // 实测（2026-11-29，graphic_2d 抽样 1500 文件）这是**最高频的真实失败形态**：
    // 111 个返回 null、3 个错返回外层命名空间，占全部失败的 93.4%。
    // 注意不要写成「只认 extern」：`extern "C" { int G() {} }` 这种块式写法里，
    // `extern` 那一行下方没有 function_definition 兄弟，向下取子节点会落空并自然
    // 继续上溯——不影响既有正确行为。
    const isContainer = cur.type === 'template_declaration' || cur.type === 'linkage_specification';
    const inner = isContainer ? firstNameableChild(cur) : null;
    if (inner !== null) {
      const raw = toRawSymbol(inner, source);
      if (raw !== null) return raw;
    }
    cur = cur.parent;
  }
  return null;
}

/** `template_declaration` 里第一个可作为符号的子节点（`< T >` 本身不具名）。 */
function firstNameableChild(node: Node): Node | null {
  for (const child of node.namedChildren) {
    if (child !== null && isNameableSymbol(child)) return child;
  }
  return null;
}

/** 第 `row`（0-based）行的第一个非空白字符列号；整行空白时返回 0。 */
function firstNonBlankColumn(source: string, row: number): number {
  let lineStart = 0;
  for (let r = 0; r < row; r++) {
    const nl = source.indexOf('\n', lineStart);
    if (nl < 0) return 0;
    lineStart = nl + 1;
  }
  let col = 0;
  while (lineStart + col < source.length && source[lineStart + col] !== '\n') {
    const ch = source[lineStart + col];
    if (ch !== ' ' && ch !== '\t' && ch !== '\r') break;
    col++;
  }
  return col;
}

/**
 * 按名字精确找（`--symbol` 路径用；契约 §3.2）。
 *
 * - `name` 是**裸名**，不含 `::`。传 `RSNode::SetVisible` 不匹配（调用方先按最后一个
 *   `::` 切开）。
 * - 同名多个时按 `startLine` 升序取第一个（契约原文）。
 */
export function findSymbolByName(root: Node, source: string, name: string): RawSymbol | null {
  // 语法家族分派（同 `findSymbolAt`）：TypeScript / ArkTS 走 ts 家族。
  if (isTypeScriptProgram(root)) return findSymbolByNameTs(root, source, name);
  if (name === '') return null;

  const found: RawSymbol[] = [];
  const visit = (node: Node): void => {
    if (isNameableSymbol(node)) {
      const raw = toRawSymbol(node, source);
      if (raw !== null && raw.name === name) found.push(raw);
    }
    for (const child of node.namedChildren) {
      if (child !== null) visit(child);
    }
  };
  visit(root);

  found.sort((a, b) => a.startLine - b.startLine);
  return found[0] ?? null;
}

// ===========================================================================
// TS/ets 语法家族（tree-sitter-typescript）
// ===========================================================================
//
// 背景与裁定见 `docs/notes/m1-status.md` 裁定 6：`langFromPath` 已把 `.ts`/`.tsx`/
// `.mts`/`.cts` → `ts`、`.ets` → `ets`，`treesitter.ts` 也已加载
// `tree-sitter-typescript.wasm`（ArkTS 是 TS 超集，`.ets` 用同一 grammar），解析
// 本身是成功的；缺的只是「节点名不认识」——本文件原先只认 C++ 的
// `function_definition` / `class_specifier` / `namespace_definition` 等。
//
// 契约约束（`docs/notes/m1-contracts.md` §3.2）：`findSymbolAt` / `findSymbolByName`
// 是仅有的两个导出、`RawSymbol` 字段不能改，所以**不新开 `ts.ts`**、也不让上层
// 分派；族判定在本文件内部完成（根节点 `program` = ts 家族，`translation_unit` =
// C++）。C++ 一侧的实现（`classify()` / `scopeOf()` / `toRawSymbol()` …）**原样不动**，
// 这里是一套与之平行、只服务 TS 的实现，避免改动那段正被并发维护的 C++ 逻辑。
//
// 下表全部来自**实测 AST dump**（tree-sitter-typescript@0.23.2 的
// `typescript/` grammar，即 `media/tree-sitter-typescript.wasm`），不是照 C++ 猜的。
// 与 C++ 的可见差异见各表注释；与任务书所给表的出入也逐处标注。
//
// ---------------------------------------------------------------------------

/**
 * 根节点是否 TypeScript / ArkTS（`program`）而非 C/C++（`translation_unit`）。
 *
 * 只看根节点类型即可，不需要扩展名：调用方拿到的本来就是某一种 grammar 解析出的树。
 */
function isTypeScriptProgram(root: Node): boolean {
  return root.type === 'program';
}

/** TS 家族里「函数定义（有体）」的节点类型。 */
const TS_FUNCTION_DEFINITION_TYPES: ReadonlySet<string> = new Set([
  'function_declaration',
  'method_definition',
  'generator_function_declaration',
]);

/** TS 家族里「函数声明（无体）」的节点类型。 */
const TS_FUNCTION_SIGNATURE_TYPES: ReadonlySet<string> = new Set([
  'method_signature',
  'abstract_method_signature',
  'function_signature',
]);

/**
 * TS 家族里「类作用域」的节点类型（贡献 scope、并让成员判成 method）。
 *
 * `interface_declaration` **按 class 处理**：
 * - 接口的方法（`method_signature`）语义上就是「某类型必须实现的方法」，悬停时应
 *   判 `method` 而非 `function`，`scope` 也应是接口名——用 class 语义最贴近。
 * - `RawSymbol` 的 `kindTag` 取值域（02 §1.10）里**没有 interface**，最接近的容器
 *   标签是 `class`；若按 `struct`（C++ 的 struct 是「无访问控制的类」）也可，但
 *   interface 比 struct 更抽象，`class` 更符合「一组必须实现的方法」的语义。
 * - 独立判定 `interface_body`（见 `TS_CLASS_BODY_TYPES`）以识别其方法/字段成员。
 *
 * `class`（类表达式，`x = class Inner {}` 里那个节点）也算类作用域：它的方法仍是
 * 成员方法，与 C++ 的匿名 `struct {} x;` 同理。
 *
 * `.ets` 的 `struct`（ArkTS 组件）**不是独立节点**：tree-sitter-typescript 没有
 * `struct_declaration`，实测 `@Component struct X {}` 会落成 `ERROR` 子树里的碎片
 * （`identifier "struct"` + `identifier "X"` + …）。因此 ArkTS 组件的**成员方法可定位**
 * （`build()` 等落在 `object` 的 `method_definition` 上），但 `struct` 本身不成符号——
 * 这是 grammar 限制，不在本层强行修补（补了也只会产出误导性的假符号）。
 */
const TS_CLASS_TYPES: ReadonlySet<string> = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'interface_declaration',
  'class',
]);

/** TS 家族的类体节点（用来识别「直接成员」与类内空行定位）。 */
const TS_CLASS_BODY_TYPES: ReadonlySet<string> = new Set([
  'class_body',
  'interface_body',
]);

/**
 * TS 家族里「命名空间」的节点类型。
 *
 * - `internal_module`：`namespace X { }` / `module X { }`（非 `declare module`）。
 * - `module`：`declare module "mymod" { }`（名字是字符串字面量）。
 *
 * 与 C++ `namespace_definition` 对应，`scope` 用 `::` 拼接（沿用 C++ 口径）。
 */
const TS_NAMESPACE_TYPES: ReadonlySet<string> = new Set([
  'internal_module',
  'module',
]);

/**
 * TS 家族里「成员字段（声明）」的节点类型。
 *
 * - `public_field_definition`：类体里的字段（`value: number = 0;`）。**实测** grammar
 *   里**没有** `property_definition`（任务书表格里列了它，但 typescript / tsx 两份
 *   `node-types.json` 都是 0 命中）——这里**故意不收**该名字，避免误判。
 * - `property_signature`：`interface` 体里的字段（`baz: number;`）。
 *
 * 构造函数的参数属性（`constructor(private x: number)`）**不单独成符号**：实测它是
 * `required_parameter` / `optional_parameter`，且是 `formal_parameters` 的直接子节点。
 * 把它也算字段会让「构造函数的参数」与「类字段」在同一层并列，而按 TS 语义它确实
 * 声明了一个同名字段——但符号定位的主要语义是「光标处的方法/函数」，参数属性悬停
 * 落在 `method_definition(constructor)` 上更符合直觉。**取最小可行**：不单独成符号
 * （如需，后续在 `findSymbolAt` 的祖先上溯里能自然落到构造方法）。
 */
const TS_FIELD_TYPES: ReadonlySet<string> = new Set([
  'public_field_definition',
  'property_signature',
]);

/**
 * TS 家族里「变量声明」的节点类型（`const`/`let`/`var`）。
 *
 * `lexical_declaration` = `const` / `let`；`variable_declaration` = `var`。
 * 名字在 `variable_declarator` 的 `name` 字段上——**箭头函数**（`const f = () => {}`）
 * 的 `value` 是个 `arrow_function`，**不单独成符号**：它没有自己的名字，语义上的符号
 * 是外层那个变量 `f`。所以这里把 `variable_declarator` 当作可具名节点（见
 * `TS_NAMEABLE_TYPES`），`arrow_function` / `function_expression` 都**不在**其中，
 * 悬停到箭头函数体会经祖先链落到外层变量（`constant`）或外层函数。
 */
const TS_VARIABLE_DECLARATION_TYPES: ReadonlySet<string> = new Set([
  'lexical_declaration',
  'variable_declaration',
]);

/**
 * TS 家族里「可具名符号」的节点类型（`findSymbolAt` 上溯与 `findSymbolByName` 走查用）。
 *
 * 与 C++ 的 `NAMEABLE_TYPES` 一一对应，差异：
 * - 函数定义 / 声明按「有体 / 无体」两类都在；
 * - 类、接口、命名空间、枚举、typedef、字段、变量声明；
 * - 枚举成员 `enum_assignment` 与裸 `property_identifier`（枚举体里的无值成员）——
 *   见 `TS_ENUM_MEMBER_TYPES`；
 * - **不含** `arrow_function` / `function_expression` / `generator_function`（匿名，
 *   不算符号）；**不含** `variable_declarator` 之外的表达式。
 *
 * `variable_declarator` 与其容器 `lexical_declaration` / `variable_declaration` 的取舍：
 * 名字实际在 `variable_declarator.name` 上（`declaration` 本身没有 `name` 字段）。为
 * **避免 `a, b` 多声明只取到第一个**，这里具名节点取 `variable_declarator`，而容器
 * 类型只用来判 kind（见 `classifyTs`）与局部声明判定。
 */
const TS_NAMEABLE_TYPES: ReadonlySet<string> = new Set([
  ...TS_FUNCTION_DEFINITION_TYPES,
  ...TS_FUNCTION_SIGNATURE_TYPES,
  ...TS_CLASS_TYPES,
  ...TS_NAMESPACE_TYPES,
  ...TS_FIELD_TYPES,
  'enum_declaration',
  'enum_assignment',
  'type_alias_declaration',
  'variable_declarator',
]);

/**
 * TS 家族里「枚举成员」的节点类型。
 *
 * **实测**：`enum E { A, B = 2 }` 的 `enum_body` 子节点是——
 * - 无值的 `A`：裸 `property_identifier`（**不是** `enum_assignment`，任务书里
 *   「`enum_assignment` 或 `property_identifier`」两种都列了，这里确认两种都会出现）；
 * - 有值的 `B = 2`：`enum_assignment`（`name` 字段是 `property_identifier`）。
 *
 * 裸 `property_identifier` 同时出现在**很多**地方（成员访问 `this.value`、方法名等），
 * 不能全局把它当枚举成员。所以只在「父节点是 `enum_body`」时才把它当枚举成员——
 * 这个判断放在 `toRawSymbolTs` 里做，而不是放进 `TS_NAMEABLE_TYPES`（放进去会让
 * 方法名、成员访问也变成符号）。
 */
const TS_ENUM_MEMBER_TYPE = 'enum_assignment';
const TS_ENUM_BODY_TYPE = 'enum_body';

/** TS 家族的函数体节点（`{ ... }`）。 */
const TS_BLOCK_TYPES: ReadonlySet<string> = new Set([
  'statement_block',
]);

/** TS 家族的「typedef」节点（`type X = ...`）。 */
const TS_TYPEDEF_TYPES: ReadonlySet<string> = new Set([
  'type_alias_declaration',
]);

/**
 * TS 家族的 kind 判定，返回 `{ kindTag, isDefinition }`。
 *
 * **不像 C++ 那样「先看 declarator 里有没有 function_declarator」**——TS 没有
 * 那种声明器形态，函数/方法/字段/变量是**不同的节点类型**，按节点类型直接映射即可。
 * **method vs function 的判据是 `inClassScope`**（作用域链里有没有类/接口），与 C++ 同口径：
 * - 类/接口里（`inClassScope === true`）的函数定义/声明 → `method`；
 * - 其余 → `function`。
 * 注意 `method_definition` **一定**在类体里，`function_declaration` **一定**不在（除
 * 非嵌在类里——TS 允许类里写函数声明吗？不允许，故二者天然互斥；但这里仍统一按
 * `inClassScope` 判，与 C++ 保持同一判据，避免两套逻辑）。
 */
function classifyTs(
  node: Node,
  inClassScope: boolean,
): { kindTag: SymbolKind; isDefinition: boolean } {
  const functionKind: SymbolKind = inClassScope ? 'method' : 'function';

  if (TS_FUNCTION_DEFINITION_TYPES.has(node.type)) {
    // 有体即定义；`function_declaration` 在 `declare` 环境里无体（会落成
    // `function_signature`，不会到这里）。
    return { kindTag: functionKind, isDefinition: blockOfTs(node) !== null };
  }
  if (TS_FUNCTION_SIGNATURE_TYPES.has(node.type)) {
    // 纯声明：`bar(x): string;` / `abstract run(): void;` / `declare function f(): void;`。
    return { kindTag: functionKind, isDefinition: false };
  }
  if (TS_FIELD_TYPES.has(node.type)) {
    return { kindTag: 'field', isDefinition: false };
  }
  if (TS_CLASS_TYPES.has(node.type)) {
    // 类/接口：有 body 即定义。`class`（类表达式）同理。
    return { kindTag: 'class', isDefinition: node.childForFieldName('body') !== null };
  }
  if (TS_NAMESPACE_TYPES.has(node.type)) {
    return { kindTag: 'namespace', isDefinition: node.childForFieldName('body') !== null };
  }
  if (node.type === 'enum_declaration') {
    return { kindTag: 'enum', isDefinition: node.childForFieldName('body') !== null };
  }
  if (node.type === TS_ENUM_MEMBER_TYPE) {
    return { kindTag: 'enumerator', isDefinition: false };
  }
  // 枚举体里的**裸成员**（`enum E { A }` 的无值项，节点是裸 `property_identifier`）：
  // 只有父节点是 `enum_body` 时才算 enumerator（否则方法名、成员访问的
  // `property_identifier` 会被一起误判）。
  if (node.type === 'property_identifier' && node.parent?.type === TS_ENUM_BODY_TYPE) {
    return { kindTag: 'enumerator', isDefinition: false };
  }
  if (TS_TYPEDEF_TYPES.has(node.type)) {
    return { kindTag: 'typedef', isDefinition: false };
  }
  if (node.type === 'variable_declarator') {
    // 变量 / 常量：与 C++ 的 `declaration` 同口径，统一给 `constant`（02 §1.10 里
    // `variable` 与 `constant` 同为 kind=8，对缓存与展示无影响）。
    return { kindTag: 'constant', isDefinition: false };
  }
  return { kindTag: 'unknown', isDefinition: false };
}

/**
 * TS 节点能否作为「具名符号」（对应 C++ 的 `isNameableSymbol`）。
 *
 * 除了类型集合，还要放行**枚举体里的裸成员**（`enum E { A }` 的 `A` 是裸
 * `property_identifier`，父节点是 `enum_body`）——这一类不在 `TS_NAMEABLE_TYPES`
 * 里，单独判。
 */
function isNameableSymbolTs(node: Node): boolean {
  if (TS_NAMEABLE_TYPES.has(node.type)) return true;
  if (node.type === 'property_identifier') {
    const parent = node.parent;
    return parent !== null && parent.type === TS_ENUM_BODY_TYPE;
  }
  return false;
}

/**
 * 取 TS 符号的裸名（对应 C++ 的 `nodeName` + `splitDeclarator`）。
 *
 * 不同节点名字所在字段不同（实测）：
 * - 函数/方法/类/接口/命名空间/枚举/type alias：都用 `name` 字段；
 * - `variable_declarator`：`name` 字段（可能是 `identifier`，也可能是解构
 *   `object_pattern` / `array_pattern`——解构取不到单一名字，返回 `null`）；
 * - `enum_assignment`：`name` 字段；
 * - 枚举体里的裸 `property_identifier`：就是它自己；
 * - `declare module "mymod"`：`name` 是字符串，去掉引号后作为名字。
 *
 * **箭头函数 / 函数表达式不在这里**（它们的名字属于外层变量）。
 */
function tsSymbolName(node: Node): string | null {
  if (node.type === 'property_identifier') return node.text;

  const nameNode = node.childForFieldName('name');
  if (nameNode === null) return null;

  switch (nameNode.type) {
    case 'identifier':
    case 'property_identifier':
    case 'type_identifier':
      return nameNode.text;
    case 'string': {
      // `declare module "mymod"`：名字是 `"mymod"` 字符串字面量，取内部文本。
      const frag = nameNode.namedChildren.find(
        (c): c is Node => c !== null && c.type === 'string_fragment',
      );
      return frag === undefined ? nameNode.text.replace(/^['"]|['"]$/g, '') : frag.text;
    }
    case 'nested_identifier': {
      // `namespace A.B { }`：名字是 `nested_identifier`（`identifier` `.` `property_identifier`）。
      // 取完整文本 `A.B`，与 C++ 的 `OHOS::Rosen` 层级一致（截取时上层再按需展开）。
      return nameNode.text;
    }
    case 'object_pattern':
    case 'array_pattern':
      // 解构声明（`const { a, b } = …` / `const [c, d] = …`）：没有单一名字。
      return null;
    default:
      return nameNode.text;
  }
}

/**
 * 逐级拼接 TS 的外层作用域（对应 C++ 的 `scopeOf`），并给出 `inClassScope`。
 *
 * 规则与 C++ 完全一致（04 §2.2.1 坑 ①「`scope` 是外层作用域、不含自身、逐级 `::` 拼接」）：
 * - 类 / 接口 / 类表达式 → 贡献类名层级，并置 `inClass = true`；
 * - 命名空间（`internal_module` / `module`）→ 贡献命名空间层级，**不**置 `inClass`；
 * - 匿名的类表达式（`class { }` 无名字）不贡献层级，但**仍算类作用域**（成员是 method）；
 * - `nested_identifier` 名字（`A.B`）按 `.` 拆成多级（`namespace A.B` → `A::B`）。
 *
 * 只沿 `parent` 链走「包含目标的那条路径」，不会带进同级无关命名空间（04 §6.3.3）。
 */
function scopeOfTs(node: Node): { scope: string | null; inClass: boolean } {
  const parts: string[] = [];
  let inClass = false;
  let cur: Node | null = node.parent;
  while (cur !== null) {
    if (TS_CLASS_TYPES.has(cur.type)) {
      inClass = true;
      const nameNode = cur.childForFieldName('name');
      const text = nameNode === null ? null : tsSymbolName(cur);
      if (text !== null) parts.push(text);
    } else if (TS_NAMESPACE_TYPES.has(cur.type)) {
      const text = tsSymbolName(cur);
      if (text !== null) {
        // `A.B` 拆成 `A` / `B` 两级（与 C++ `OHOS::Rosen` 等价）。
        for (const part of text.split('.')) {
          if (part !== '') parts.push(part);
        }
      }
    }
    cur = cur.parent;
  }
  // 祖先链从内到外收集，反序后外层在前。
  parts.reverse();
  return { scope: parts.length === 0 ? null : parts.join('::'), inClass };
}

/** 取 TS 节点的函数体 `statement_block`（`body` 字段且类型是块）；没有则 `null`。 */
function blockOfTs(node: Node): Node | null {
  const body = node.childForFieldName('body');
  if (body === null) return null;
  return TS_BLOCK_TYPES.has(body.type) ? body : null;
}

/**
 * `statement_block` 的内部文本（不含花括号本身），对应 C++ 的 `bodyInnerText`。
 *
 * 与 C++ 的 `compound_statement` 同理：`firstChild`/`lastChild` 是 `{` / `}` 时按
 * 字符偏移切；否则按首尾字符兜底。
 */
function blockInnerTextTs(bodyNode: Node, source: string): string {
  const first = bodyNode.firstChild;
  const last = bodyNode.lastChild;
  if (first !== null && last !== null && first.type === '{' && last.type === '}') {
    return source.slice(first.endIndex, last.startIndex);
  }
  const text = bodyNode.text;
  return text.length >= 2 ? text.slice(1, text.length - 1) : '';
}

/**
 * TS 节点转 `RawSymbol`（对应 C++ 的 `toRawSymbol`）。不可具名时返回 `null`。
 *
 * 与 C++ 的差异：
 * - 名字直接取（无 declarator 链）；
 * - `bodyOpenOffset` 取类体 / 函数体的 `{` 位置（供上层切片）；无 `{` 为 `null`；
 * - 签名 = 定义首字符到 body `{` 之前，剥块注释后 trim（沿用 C++ 04 §2.2.4 口径）。
 */
function toRawSymbolTs(node: Node, source: string): RawSymbol | null {
  if (!isNameableSymbolTs(node)) return null;

  const name = tsSymbolName(node);
  if (name === null || name === '') return null;

  const { scope, inClass } = scopeOfTs(node);
  const { kindTag, isDefinition } = classifyTs(node, inClass);

  // 体：函数体走 statement_block；类/接口/枚举/命名空间的 body 不是「函数体」，
  // `body` 给 `null`（与 C++ 对类/枚举的处理一致：成员列表不算函数体）。
  const block = blockOfTs(node);
  const body = block === null ? null : blockInnerTextTs(block, source);

  // `bodyOpenOffset`：有函数体时取函数体 `{`；否则若有 `body` 字段（类体/接口体/
  // 枚举体/命名空间体）取该体的第一个 `{`；都没有为 `null`。`class` 表达式与
  // `public_field_definition` 里的 `class` 也按此口径。
  let bodyOpenOffset: number | null = null;
  if (block !== null) {
    bodyOpenOffset = block.startIndex;
  } else {
    const bodyField = node.childForFieldName('body');
    if (bodyField !== null) {
      const first = bodyField.firstChild;
      bodyOpenOffset = first !== null && first.type === '{' ? first.startIndex : null;
    }
  }

  // 签名：定义首字符到 body 的 `{` 之前（04 §2.2.4）；没有 `{` 取到节点末尾。
  const sigEnd = bodyOpenOffset === null ? node.endIndex : bodyOpenOffset;
  const signature = stripBlockComments(source.slice(node.startIndex, sigEnd)).trim();

  const startLine = node.startPosition.row + 1;
  const endPos = node.endPosition;
  const endRow =
    endPos.column === 0 && endPos.row > node.startPosition.row ? endPos.row - 1 : endPos.row;
  // 无体（纯声明）时 endLine = startLine（04 §2.2.1）；有体取末行。
  const endLine = isDefinition ? endRow + 1 : startLine;

  return {
    name,
    scope,
    inClassScope: inClass,
    kindTag,
    isDefinition,
    startLine,
    endLine,
    signature,
    body,
    bodyOpenOffset,
  };
}

/**
 * TS 的局部声明判定（对应 C++ 的 `isLocalDeclaration`）。
 *
 * 悬停在函数体里的一行时，04 §1.5.3 的语义是「往上找所在函数」，不把局部变量当目标。
 * TS 的局部变量是 `variable_declarator`；只要它的祖先里有函数体（`statement_block`
 * 或匿名函数），就是局部声明。文件 / 类 / 命名空间作用域的变量不受影响。
 */
function isLocalDeclarationTs(node: Node): boolean {
  if (node.type !== 'variable_declarator') return false;
  let cur: Node | null = node.parent;
  while (cur !== null) {
    if (
      TS_BLOCK_TYPES.has(cur.type) ||
      cur.type === 'arrow_function' ||
      cur.type === 'function_expression' ||
      cur.type === 'generator_function'
    ) {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * TS 版 `findSymbolAt`（对应 C++ 同名逻辑）：找出覆盖 `line` 的最内层可具名符号。
 *
 * 定位方式与 C++ 一致：取该行第一个非空白字符所在的最内层节点，向上找第一个
 * 「可具名且非局部声明」的祖先。`descendantForPosition` 对 TS 同样可用。
 */
function findSymbolAtTs(root: Node, source: string, line: number): RawSymbol | null {
  if (!Number.isFinite(line)) return null;
  const row = Math.trunc(line) - 1;
  if (row < 0) return null;
  if (row > root.endPosition.row) return null;

  const column = firstNonBlankColumn(source, row);
  const start = root.descendantForPosition({ row, column });
  let cur: Node | null = start === null ? root : start;

  while (cur !== null) {
    if (isNameableSymbolTs(cur) && !isLocalDeclarationTs(cur)) {
      const raw = toRawSymbolTs(cur, source);
      if (raw !== null) return raw;
    }
    // `export class X` / `export function f` / `declare function g` 这一行落在
    // `export_statement` / `ambient_declaration` 的头部（`export` / `declare` 关键字），
    // 二者本身不可具名——向下取第一个可具名子节点，让悬停导出/声明行也能定位到真正的符号。
    // 与 C++ 对 `template_declaration` 的处理同理。
    const inner = isTsDeclarationWrapper(cur) ? firstNameableChildTs(cur) : null;
    if (inner !== null && !isLocalDeclarationTs(inner)) {
      const raw = toRawSymbolTs(inner, source);
      if (raw !== null) return raw;
    }
    cur = cur.parent;
  }
  return null;
}

/** 只是「包裹」一层声明、自身不具名的 TS 节点（`export` / `declare` 前缀，以及变量声明容器）。 */
function isTsDeclarationWrapper(node: Node): boolean {
  return (
    node.type === 'export_statement' ||
    node.type === 'ambient_declaration' ||
    // `const a = 1;` / `let b` / `var c`：名字在 `variable_declarator` 子节点上，
    // 容器自身不可具名。不带这一步时，悬停在声明行（关键字 token）会一路跳过变量。
    TS_VARIABLE_DECLARATION_TYPES.has(node.type)
  );
}

/** 声明包裹节点里第一个可作为符号的子节点（`export` / `declare` 关键字本身不具名）。 */
function firstNameableChildTs(node: Node): Node | null {
  // `export_statement` 的声明在 `declaration` 字段上（`export { … }` 这类命名导出没有）。
  const declaration = node.childForFieldName('declaration');
  if (declaration !== null && isNameableSymbolTs(declaration)) return declaration;
  for (const child of node.namedChildren) {
    if (child !== null && isNameableSymbolTs(child)) return child;
  }
  return null;
}

/**
 * TS 版 `findSymbolByName`（对应 C++ 同名逻辑）：按裸名精确找，`startLine` 升序取第一个。
 *
 * 名字匹配用 TS 版的裸名口径（`tsSymbolName`）。解构声明的名字为 `null`，自然不参与。
 */
function findSymbolByNameTs(root: Node, source: string, name: string): RawSymbol | null {
  if (name === '') return null;

  const found: RawSymbol[] = [];
  const visit = (node: Node): void => {
    if (isNameableSymbolTs(node)) {
      const raw = toRawSymbolTs(node, source);
      if (raw !== null && raw.name === name) found.push(raw);
    }
    for (const child of node.namedChildren) {
      if (child !== null) visit(child);
    }
  };
  visit(root);

  found.sort((a, b) => a.startLine - b.startLine);
  return found[0] ?? null;
}
